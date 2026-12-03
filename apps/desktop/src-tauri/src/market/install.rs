//! 市场条目的安装、卸载与已安装列表（ADR 0024 第 7.1、7.3 节）：技能进 `<用户根>/skills/<名>`，
//! MCP 和插件各进对应目录。下载的字节数与 SHA-256 必须与索引一致；先解到暂存目录、写好 `install.json`，
//! 再整体改名到目标（同一卷，原子）。目标已存在却不是市场安装的（没有匹配的 `install.json`）时拒绝，不覆盖用户自己的文件。
//!
//! 替换与卸载按同一个状态机（ADR 0024 第 14 节）：先落盘一份操作记录 `<缓存>/ops/<类>-<名>.json`，再把正式目录整体
//! 改名为 `.<名>.old-<编号>`，之后的每一步都交给 [`recover`]——它也是启动对账与同名下一次操作开头的收尾，按记录
//! 往前滚（新版本已就位就删旧目录；卸载就清值、删目录）或往回滚（新版本没就位就把旧目录改回），所以任何一步中断都
//! 由重试或对账幂等地补完。MCP 的 `mcp.json` 条目由前端合成并经 `mcp_config_write` 写入（薄壳不做业务逻辑）；
//! MCP 的安装记录带 `configPending`，前端写好 `mcp.json` 后经 [`config_mark`] 清掉，没清掉的在列表里标为待修复。

use std::sync::atomic::{AtomicU64, Ordering};

use super::*;

/// MCP 与插件包的解压上限（ADR 0024 第 7.1 节：256 MiB、20,000 个条目）。
const LARGE_LIMITS: skill_archive::Limits = skill_archive::Limits {
    archive: 256 * 1024 * 1024,
    entries: 20_000,
    file: 128 * 1024 * 1024,
    total: 256 * 1024 * 1024,
};

/// 本进程内放置与卸载目录的互斥（下载与校验不在锁内）。
static OPS: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// 安装时要用的安装包信息（从缓存的索引里读出）。
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub(crate) struct PackageRef {
    pub(crate) file: String,
    pub(crate) size: u64,
    pub(crate) sha256: String,
}

/// MCP 版本里薄壳需要的两个字段：运行时（`node` / `python`）与入口文件（安装目录内的相对路径）。
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub(crate) struct McpLaunch {
    pub(crate) runtime: String,
    pub(crate) entry: String,
}

/// 在索引里定位到的一个版本：安装包与（MCP 的）运行时信息。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Located {
    pub(crate) pkg: PackageRef,
    pub(crate) mcp: Option<McpLaunch>,
    pub(super) connector: Option<connector::Connector>,
    pub(super) channel: Option<connector::ChannelDecl>,
}

#[derive(Deserialize)]
struct IndexLite {
    entries: Vec<EntryLite>,
}
#[derive(Deserialize)]
struct EntryLite {
    name: String,
    kind: String,
    versions: Vec<VersionLite>,
}
#[derive(Deserialize)]
struct VersionLite {
    version: String,
    package: Option<PackageRef>,
    /// 架构 → 安装包：只解析本机架构那一项，未知架构的写法（新版索引）不影响安装
    #[serde(default)]
    packages: std::collections::BTreeMap<String, serde_json::Value>,
    mcp: Option<Value>,
    channel: Option<Value>,
}
#[derive(Deserialize)]
struct McpLite {
    transport: String,
    runtime: Option<String>,
    entry: Option<String>,
}

/// 当前进程的架构在索引里的写法（`x64` / `arm64`）；其他架构没有市场 MCP 包。
pub(crate) fn current_arch() -> &'static str {
    match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        other => other,
    }
}

/// 安装目录内的相对路径（`/` 分隔）是否安全：与解压规则相同。
fn safe_relative(path: &str) -> bool {
    path.len() <= 260 && skill_archive::safe_parts(path).is_some()
}

/// 在索引原文中找到条目某个版本的安装包（MCP 取 `arch` 的包）。
pub(crate) fn find_package(
    index: &[u8],
    kind: &str,
    name: &str,
    version: &str,
    arch: &str,
) -> Result<Located, MarketError> {
    let index: IndexLite =
        serde_json::from_slice(index).map_err(|e| invalid(format!("缓存的索引无法读取：{e}")))?;
    let v = index
        .entries
        .into_iter()
        .filter(|e| e.kind == kind && e.name == name)
        .flat_map(|e| e.versions)
        .find(|v| v.version == version)
        .ok_or_else(|| invalid(format!("索引中没有 {name} {version}，请刷新市场后重试")))?;
    let VersionLite {
        package,
        mut packages,
        mcp,
        channel,
        ..
    } = v;
    let connector = if kind == "plugin" {
        mcp.as_ref().map(connector::parse).transpose()?
    } else {
        None
    };
    let channel = if kind == "plugin" {
        if connector.is_some() && channel.is_some() {
            return Err(MarketError::Unsupported(
                "插件不能同时声明 mcp 与 channel".into(),
            ));
        }
        channel.as_ref().map(connector::parse_channel).transpose()?
    } else {
        None
    };
    let pkg = match package {
        Some(p) => p,
        None if kind == "mcp" => {
            let raw = packages.remove(arch).ok_or_else(|| {
                MarketError::Unsupported(format!(
                    "{name} {version} 没有适用于本机架构（{arch}）的安装包"
                ))
            })?;
            serde_json::from_value(raw).map_err(|_| invalid("索引中的安装包信息无效"))?
        }
        None => return Err(invalid("索引中的安装包信息无效")),
    };
    let hex = pkg.sha256.len() == 64
        && pkg
            .sha256
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
    if !valid_asset_name(&pkg.file) || !pkg.file.ends_with(".zip") || !hex {
        return Err(invalid("索引中的安装包信息无效"));
    }
    let limit = if kind == "skill" {
        skill_archive::MAX_ARCHIVE_BYTES
    } else {
        LARGE_LIMITS.archive
    };
    if pkg.size == 0 || pkg.size > limit {
        return Err(invalid("安装包大小超出限制"));
    }
    let mcp = if kind == "mcp" {
        let m: McpLite =
            serde_json::from_value(mcp.ok_or_else(|| invalid("索引中的 MCP 缺少服务器模板"))?)
                .map_err(|_| invalid("索引中的 MCP 模板无效"))?;
        match (m.transport.as_str(), m.runtime, m.entry) {
            ("stdio", Some(runtime), Some(entry))
                if matches!(runtime.as_str(), "node" | "python") && safe_relative(&entry) =>
            {
                Some(McpLaunch { runtime, entry })
            }
            _ => {
                return Err(MarketError::Unsupported(
                    "当前版本只能安装带内置运行时（Node / Python）的本地 MCP".into(),
                ));
            }
        }
    } else {
        None
    };
    Ok(Located {
        pkg,
        mcp,
        connector,
        channel,
    })
}

/// 读取缓存的索引原文（安装总按用户正在浏览的那份索引定位）。
pub(crate) fn cached_index(dirs: &MarketDirs) -> Result<Vec<u8>, MarketError> {
    fs::read(dirs.cache.join(MARKET_INDEX_FILE))
        .map_err(|_| invalid("还没有市场索引，请先打开市场页刷新"))
}

/// 下载安装包：字节数超过索引声明的大小即停。
pub(crate) async fn download(pkg: &PackageRef) -> Result<Vec<u8>, MarketError> {
    let url = asset_url(&pkg.file)?;
    match get(&client(PACKAGE_TIMEOUT)?, &url, pkg.size, None).await? {
        Fetched::Body { data, .. } => Ok(data),
        Fetched::NotModified => Err(MarketError::Integrity),
    }
}

/// 唯一的完整性检查：大小与 SHA-256 都与索引一致。
pub(crate) fn verify(data: &[u8], pkg: &PackageRef) -> Result<(), MarketError> {
    if data.len() as u64 != pkg.size || crate::updater::sha256_hex(data) != pkg.sha256 {
        return Err(MarketError::Integrity);
    }
    Ok(())
}

/// 已安装条目目录里的安装记录。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InstallRecord {
    pub(crate) kind: String,
    pub(crate) name: String,
    pub(crate) version: String,
    pub(crate) sha256: String,
    pub(crate) installed_at: u64,
    pub(crate) source: String,
    /// 插件：已安装版本的公开远端声明与本机归属标识，供离线、下架后的断开和卸载使用。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) connector: Option<connector::Connector>,
    /// 插件：已安装版本的消息渠道声明（runtime / entry / auth）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) channel: Option<connector::ChannelDecl>,
    /// MCP：运行时（`node` / `python`）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) runtime: Option<String>,
    /// MCP：入口文件（安装目录内的相对路径）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) entry: Option<String>,
    /// MCP：写进 `mcp.json` 的服务器名（与条目名相同）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) server: Option<String>,
    /// 安装时的目录（绝对路径）：App 换了安装位置、数据随之迁移后它仍是旧路径，前端据此认出 `mcp.json` 里
    /// 还指向旧目录的市场条目（迁移的依据只认这条记录，不按路径结构猜）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) installed_dir: Option<String>,
    /// 这次安装的唯一编号（每次 `market_install` 新生成，保存值、补写配置时不变）：前端据此确认排队期间没有被重装，
    /// [`config_mark`] 只认它
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub(crate) install_id: String,
    /// MCP：`mcp.json` 还没确认与这个安装一致（安装 / 更新后、保存值的过程中）。列表标为待修复，修复即补写配置
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub(crate) config_pending: bool,
    /// MCP：待写的只是保存值（[`config_mark`] 标记的；启动字段已是这个安装的），补写时只改 `env`。装好文件后的待写
    /// 为 false，补写按模板重建启动字段
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub(crate) config_env_only: bool,
    /// MCP：被这次安装取代的记录里的旧目录（迁移前的安装位置）；`mcp.json` 写好之前仍可能指向它们，
    /// 前端据此认领旧条目，确认写好（[`config_mark`]）时清空
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) previous_dirs: Vec<String>,
    /// 插件：新版本已就位、旧 API Key 备份尚未清除；启动对账会继续完成。
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub(super) connector_cleanup_pending: bool,
}

/// 已安装列表中的一项（`market_installed_list`）。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InstalledEntry {
    #[serde(flatten)]
    pub(crate) record: InstallRecord,
    pub(crate) dir: String,
    /// 目录里缺了必需的文件（技能的 SKILL.md、MCP 的入口文件或内置运行时），或目录已被删掉
    pub(crate) broken: bool,
    /// MCP：内置运行时的绝对路径（写进 `mcp.json` 的 `command`）；运行时缺失时为 None
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) command: Option<String>,
    /// 目录已不存在、只剩 `mcp.json` 里指向它的条目（启动对账发现，界面提供“移除”）
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub(crate) missing: bool,
    /// 插件：是否会被新启动的 Core 加载。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) enabled: Option<bool>,
}

pub(super) fn read_record(dir: &Path) -> Option<InstallRecord> {
    serde_json::from_slice(&fs::read(dir.join(INSTALL_FILE)).ok()?).ok()
}

/// 条目类别对应的安装目录。
pub(super) fn kind_dir<'a>(dirs: &'a MarketDirs, kind: &str) -> &'a Path {
    match kind {
        "mcp" => &dirs.mcp,
        "plugin" => &dirs.plugins,
        _ => &dirs.skills,
    }
}

pub(crate) fn check_kind(kind: &str, name: &str) -> Result<(), MarketError> {
    if !matches!(kind, "skill" | "mcp" | "plugin") {
        return Err(MarketError::Unsupported("市场条目类型不受支持".into()));
    }
    if !valid_name(name) {
        return Err(invalid(format!("条目名无效：{name}")));
    }
    Ok(())
}

fn stage_name() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or_default();
    format!(
        "{}-{nanos:x}-{}",
        std::process::id(),
        COUNTER.fetch_add(1, Ordering::Relaxed)
    )
}

fn stage_dir(tmp: &Path) -> io::Result<PathBuf> {
    let dir = tmp.join(STAGE_DIR).join(stage_name());
    fs::create_dir_all(&dir)?;
    Ok(dir)
}

/// 校验并安装到 `<用户根>/<类>/<name>`，返回安装后的条目。
pub(crate) fn install(
    dirs: &MarketDirs,
    kind: &str,
    name: &str,
    version: &str,
    located: &Located,
    data: &[u8],
) -> Result<InstalledEntry, MarketError> {
    check_kind(kind, name)?;
    if semver::Version::parse(version).is_err() {
        return Err(invalid(format!("版本号无效：{version}")));
    }
    if (kind == "mcp") != located.mcp.is_some() {
        return Err(invalid("索引中的 MCP 缺少服务器模板"));
    }
    // 目标版本要用的内置运行时必须在：缺了时装上也启动不了，更新还会先换掉能用的旧版本，所以在动任何文件前拒绝
    if let Some(m) = &located.mcp
        && dirs.runtime_command(&m.runtime).is_none()
    {
        return Err(invalid(format!(
            "这个版本需要的内置运行时（{}）缺失，未安装（已安装的版本原样保留）；请修复或重新安装乾元后再试",
            m.runtime
        )));
    }
    if let Some(ch) = &located.channel
        && dirs.runtime_command(&ch.runtime).is_none()
    {
        return Err(invalid(format!(
            "这个版本需要的内置运行时（{}）缺失，未安装（已安装的版本原样保留）；请修复或重新安装乾元后再试",
            ch.runtime
        )));
    }
    verify(data, &located.pkg)?;
    let _ops = OPS.lock().unwrap_or_else(|p| p.into_inner());
    let stage = stage_dir(&dirs.tmp)?;
    let result = place(dirs, &stage, kind, name, version, located, data);
    let _ = fs::remove_dir_all(&stage);
    result
}

fn place(
    dirs: &MarketDirs,
    stage: &Path,
    kind: &str,
    name: &str,
    version: &str,
    located: &Located,
    data: &[u8],
) -> Result<InstalledEntry, MarketError> {
    let root = stage.join("root");
    fs::create_dir(&root)?;
    if kind == "skill" {
        skill_archive::extract_zip(data, &root)?;
        if !root.join("SKILL.md").is_file() {
            return Err(invalid("安装包的根目录里没有 SKILL.md"));
        }
    } else {
        skill_archive::extract_zip_with(data, &root, &LARGE_LIMITS)?;
        for item in fs::read_dir(&root)? {
            if item?.file_name().eq_ignore_ascii_case(INSTALL_FILE) {
                return Err(invalid("安装包根目录的 install.json 为安装记录保留"));
            }
        }
        if let Some(m) = &located.mcp
            && !join_relative(&root, &m.entry).is_file()
        {
            return Err(invalid(format!("安装包里没有入口文件 {}", m.entry)));
        }
        if let Some(ch) = &located.channel
            && !join_relative(&root, &ch.entry).is_file()
        {
            return Err(invalid(format!("安装包里没有渠道入口文件 {}", ch.entry)));
        }
        if kind == "plugin" && !super::plugin::valid_layout(&root) {
            return Err(invalid(
                "插件包必须包含 Core 约定的资源或渠道入口，不支持自定义包清单或 MCP",
            ));
        }
    }
    let parent = kind_dir(dirs, kind);
    let target = parent.join(name);
    fs::create_dir_all(parent)?;
    // 同名上一次中断的替换 / 卸载先收尾；收不了尾就不动（正式目录的归属还说不清）
    recover(dirs, kind, name)?;
    reject_case_conflict(dirs, kind, name)?;
    let exists = present(&target)?;
    let old_record = owned_record(&target, kind, name);
    if exists && old_record.is_none() {
        return Err(MarketError::Exists(name.into()));
    }
    let install_id = stage
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned();
    let connector_cleanup_pending = kind == "plugin"
        && connector::clears_saved_credentials(
            old_record.as_ref().and_then(|r| r.connector.as_ref()),
            located.connector.as_ref(),
        );
    let connector = connector::installed_connector(
        dirs,
        located.connector.as_ref(),
        old_record.as_ref(),
        &install_id,
    )?;
    let record = InstallRecord {
        kind: kind.into(),
        name: name.into(),
        version: version.into(),
        sha256: located.pkg.sha256.clone(),
        installed_at: now_secs(),
        source: "official".into(),
        connector,
        channel: located.channel.clone(),
        runtime: located.mcp.as_ref().map(|m| m.runtime.clone()),
        entry: located.mcp.as_ref().map(|m| m.entry.clone()),
        server: located.mcp.as_ref().map(|_| name.to_owned()),
        installed_dir: Some(target.to_string_lossy().into_owned()),
        install_id,
        config_pending: located.mcp.is_some(),
        config_env_only: false,
        previous_dirs: if kind == "mcp" {
            old_record
                .as_ref()
                .map(|r| carried_dirs(r, &target))
                .unwrap_or_default()
        } else {
            Vec::new()
        },
        connector_cleanup_pending,
    };
    let json = serde_json::to_vec_pretty(&record).map_err(io::Error::other)?;
    let _ = fs::remove_file(root.join(INSTALL_FILE));
    fs::write(root.join(INSTALL_FILE), json)?;
    if !exists {
        step("install.new")?;
        fs::rename(&root, &target)?;
        return Ok(entry_for(dirs, target, record));
    }
    let id = stage.file_name().unwrap_or_default().to_string_lossy();
    let journal = pending_path(dirs, kind, name);
    let mut pending = Pending {
        op: PendingOp::Replace,
        id: id.into_owned(),
        old_record,
        committed: false,
    };
    write_pending(&journal, &pending, "replace.journal")?;
    let old = old_dir(parent, name, &pending.id);
    // Windows 上正在运行的 MCP 占用着目录里的文件时改名会失败：什么也没动，撤掉记录后原样报错
    if let Err(e) = step("replace.old").and_then(|()| fs::rename(&target, &old)) {
        let _ = remove_pending(&journal, "replace.unjournal");
        return Err(busy(e));
    }
    let moved = step("replace.new").and_then(|()| fs::rename(&root, &target));
    if moved.is_ok() {
        // 新版本已就位：记下“已提交”，之后中断也只删旧目录、不恢复（写不成时收尾按“正式目录是市场安装”同样判定）
        pending.committed = true;
        if let Err(e) = write_pending(&journal, &pending, "replace.commit") {
            eprintln!("[market] 记录 {name} 的替换已提交失败：{e}");
        }
    }
    // 其余（删旧目录，或新版本没就位时改回旧目录）与对账同一段代码
    let settled = recover(dirs, kind, name);
    match (moved, settled) {
        (Ok(()), Ok(_)) => Ok(entry_for(dirs, target, record)),
        (Ok(()), Err(e)) => {
            eprintln!("[market] {name} 已更新，旧版本的清理留到下次：{e}");
            Ok(entry_for(dirs, target, record))
        }
        (Err(e), Ok(_)) => Err(e.into()),
        (Err(e), Err(re)) => Err(invalid(format!(
            "安装失败（{e}），原来的版本也没能恢复（{re}），已记下，重新启动乾元或再次操作时会自动恢复"
        ))),
    }
}

/// 被取代的记录里、`mcp.json` 写好之前仍可能指向的旧目录：它记下的迁移前目录与更早没确认的旧目录（去掉当前目录、去重）。
fn carried_dirs(old: &InstallRecord, target: &Path) -> Vec<String> {
    let here = super::mcp::path_key(&target.to_string_lossy());
    let mut out: Vec<String> = Vec::new();
    for d in old.previous_dirs.iter().chain(old.installed_dir.as_ref()) {
        let key = super::mcp::path_key(d);
        if key != here && !out.iter().any(|o| super::mcp::path_key(o) == key) {
            out.push(d.clone());
        }
    }
    out
}

/// 路径上有没有东西；读不出信息（如没有权限）时报错，不当作不存在。
fn present(path: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e),
    }
}

/// 目录是这个条目的市场安装（不是链接、有类别与名字都对的 `install.json`）时返回它的记录。
pub(super) fn owned_record(dir: &Path, kind: &str, name: &str) -> Option<InstallRecord> {
    if crate::skills::is_link(dir) || crate::skills::is_link(&dir.join(INSTALL_FILE)) {
        return None;
    }
    read_record(dir).filter(|r| r.kind == kind && r.name == name)
}

/// 把同类别下与 `name` 仅大小写不同的未完成操作记录先收尾，再拒绝与既有市场安装仅大小写不同的安装，
/// 避免区分大小写文件系统上产生重复目录或跳过插件连接契约保护。
pub(super) fn reject_case_conflict(
    dirs: &MarketDirs,
    kind: &str,
    name: &str,
) -> Result<(), MarketError> {
    let prefix = format!("{kind}-");
    if let Ok(read) = fs::read_dir(dirs.cache.join(OPS_DIR)) {
        for item in read.flatten() {
            let Ok(file) = item.file_name().into_string() else {
                continue;
            };
            let Some(other) = file
                .strip_prefix(&prefix)
                .and_then(|s| s.strip_suffix(".json"))
            else {
                continue;
            };
            if other != name && other.eq_ignore_ascii_case(name) && valid_name(other) {
                recover(dirs, kind, other)?;
            }
        }
    }
    let parent = kind_dir(dirs, kind);
    let Ok(read) = fs::read_dir(parent) else {
        return Ok(());
    };
    for item in read.flatten() {
        let Ok(actual) = item.file_name().into_string() else {
            continue;
        };
        if actual == name || !actual.eq_ignore_ascii_case(name) {
            continue;
        }
        if let Some(conflict) = owned_record(&item.path(), kind, &actual) {
            if kind == "plugin" {
                connector::require_disconnected(dirs, &conflict)?;
            }
            return Err(invalid(format!(
                "已安装大小写不同的条目“{}”，请先卸载后再安装“{name}”",
                conflict.name
            )));
        }
    }
    Ok(())
}

// ---------- 操作记录与收尾（ADR 0024 第 14 节状态机） ----------

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum PendingOp {
    /// 用新版本替换正式目录
    Replace,
    /// 卸载
    Remove,
}

/// 进行中的替换 / 卸载（`<缓存>/ops/<类>-<名>.json`）。同名同一时刻最多一份：每个操作开头先 [`recover`]。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
struct Pending {
    op: PendingOp,
    /// 正式目录改成的临时名 `.<名>.old-<id>`
    id: String,
    /// 改名前的安装记录；包含安装编号，也能识别没有编号的旧版技能记录。
    #[serde(default)]
    old_record: Option<InstallRecord>,
    /// 替换：新版本已就位（旧目录只删不恢复）；卸载：原安装已移走（不再把正式路径视为未开始卸载）
    #[serde(default)]
    committed: bool,
}

pub(super) fn pending_path(dirs: &MarketDirs, kind: &str, name: &str) -> PathBuf {
    dirs.cache.join(OPS_DIR).join(format!("{kind}-{name}.json"))
}

/// 与 stage_name 的 PID-十六进制纳秒-计数格式一致，只允许一个路径分量。
fn valid_operation_id(id: &str) -> bool {
    let mut parts = id.split('-');
    let decimal =
        |p: &str, max| !p.is_empty() && p.len() <= max && p.bytes().all(|b| b.is_ascii_digit());
    parts.next().is_some_and(|p| decimal(p, 10))
        && parts.next().is_some_and(|p| {
            !p.is_empty()
                && p.len() <= 32
                && p.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        })
        && parts.next().is_some_and(|p| decimal(p, 20))
        && parts.next().is_none()
}

fn old_dir(parent: &Path, name: &str, id: &str) -> PathBuf {
    parent.join(format!(".{name}{OLD_MARK}{id}"))
}

fn write_pending(file: &Path, pending: &Pending, point: &str) -> io::Result<()> {
    step(point)?;
    write_durable(
        file,
        &serde_json::to_vec(pending).map_err(io::Error::other)?,
    )
}

fn remove_pending(file: &Path, point: &str) -> io::Result<()> {
    step(point)?;
    match fs::remove_file(file) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

/// 收尾的结果（供对账计数与卸载重试判定）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Settled {
    /// 没有进行中的操作
    Idle,
    /// 替换或卸载没完成：旧版本已改回正式目录，或卸载尚未移走原目录
    RolledBack,
    /// 替换已补完
    Replaced,
    /// 卸载已补完
    Removed,
}

/// 按操作记录把同名条目收尾到稳定状态（启动对账、同名的每个操作开头、替换与卸载自己的后半段都调用它；幂等）：
///
/// - 替换、旧目录不在：要么还没改名、要么已处理完，只删记录；
/// - 替换、未提交、正式目录不在：新版本没就位，把旧目录改回正式目录；
/// - 替换、未提交、正式目录在却不是市场安装：归属说不清，什么也不动、报错（下次再看）；
/// - 替换、已提交或正式目录是市场安装：新版本已就位，先记“已提交”再删旧目录（删不完的留作残留，对账只删不恢复）；
/// - 卸载、旧目录不在且正式目录仍在：卸载还没移走它，视为没有发生（只删记录）；
/// - 卸载、旧目录已存在或正式目录已移走：MCP 清掉 `env.json` 里的值，再删旧目录（不动原路径上用户新建的目录）。
///
/// 记录只在这些都做完后删除；任何一步失败都保留记录并报错，下次重试或启动时从头再走一遍。
pub(super) fn recover(dirs: &MarketDirs, kind: &str, name: &str) -> Result<Settled, MarketError> {
    let journal = pending_path(dirs, kind, name);
    let parent = kind_dir(dirs, kind);
    if kind == "plugin" && crate::skills::is_link(parent) {
        return Err(invalid("市场插件所在目录是链接，未修改"));
    }
    if crate::skills::is_link(&journal) {
        return Err(invalid(format!("{name} 的操作记录是链接，暂不收尾")));
    }
    let mut pending: Pending = match fs::read(&journal) {
        Ok(raw) => serde_json::from_slice(&raw).map_err(|_| {
            invalid(format!(
                "{name} 的操作记录已损坏（{}），请暂勿删除该文件以免清理仍可恢复的旧目录：先在 {} 中检查正式目录“{name}”与“.{name}{OLD_MARK}*”旧目录；若正式目录已丢失且存在旧目录，请先将旧目录改回“{name}”恢复，确认目录正常后再移除该操作记录并重试",
                journal.display(),
                parent.display()
            ))
        })?,
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            sweep_old(dirs, kind, name);
            return Ok(Settled::Idle);
        }
        Err(e) => return Err(e.into()),
    };
    if !valid_operation_id(&pending.id) {
        return Err(invalid(format!(
            "{name} 的操作编号无效，保留操作记录与目录"
        )));
    }
    let target = parent.join(name);
    let old = old_dir(parent, name, &pending.id);
    let has_old = present(&old)?;
    if has_old
        && (pending.old_record.is_none() || owned_record(&old, kind, name) != pending.old_record)
    {
        return Err(invalid(format!(
            "{name} 的旧目录无法确认归属，保留操作记录与目录"
        )));
    }
    let mut settled = match pending.op {
        PendingOp::Replace => Settled::Replaced,
        PendingOp::Remove => Settled::Removed,
    };
    match pending.op {
        PendingOp::Replace if has_old => {
            if !pending.committed && !present(&target)? {
                step("replace.restore")
                    .and_then(|()| fs::rename(&old, &target))
                    .map_err(busy)?;
                settled = Settled::RolledBack;
            } else {
                if !pending.committed {
                    if !owned_record(&target, kind, name)
                        .is_some_and(|r| r.install_id == pending.id)
                    {
                        return Err(invalid(format!(
                            "{name} 的正式目录无法确认归属，保留旧版本 {}",
                            old.display()
                        )));
                    }
                    pending.committed = true;
                    write_pending(&journal, &pending, "replace.commit")?;
                }
                delete_old(&old, "replace.delete");
            }
        }
        PendingOp::Replace => {}
        // 尚未确认移走且正式目录仍在、旧目录不在：卸载没来得及移走原安装，视为没有发生，只删记录；
        // 一旦旧目录已在或已持久记下 committed，原安装已移走（即使原路径出现用户新建目录），清值删旧目录，不动原路径
        PendingOp::Remove if !pending.committed && !has_old && present(&target)? => {
            settled = Settled::RolledBack
        }
        PendingOp::Remove => {
            if !pending.committed {
                pending.committed = true;
                write_pending(&journal, &pending, "remove.commit")?;
            }
            if kind == "mcp"
                || pending
                    .old_record
                    .as_ref()
                    .is_some_and(|r| r.connector.is_some())
            {
                step("remove.env")?;
                super::mcp::env_set(dirs, name, &Default::default())?;
            }
            if has_old {
                delete_old(&old, "remove.delete");
            }
        }
    }
    remove_pending(
        &journal,
        if pending.op == PendingOp::Remove {
            "remove.unjournal"
        } else {
            "replace.unjournal"
        },
    )?;
    sweep_old(dirs, kind, name);
    Ok(settled)
}

/// 没有操作记录时，同名的 `.<名>.old-*`（带匹配 `install.json`）都是处理完、没删干净的旧目录：删除，从不恢复；
/// 恰好同名的用户目录不碰。返回删掉的个数。
pub(super) fn sweep_old(dirs: &MarketDirs, kind: &str, name: &str) -> usize {
    let parent = kind_dir(dirs, kind);
    if kind == "plugin" && crate::skills::is_link(parent) {
        return 0;
    }
    let prefix = format!(".{name}{OLD_MARK}");
    let Ok(read) = fs::read_dir(parent) else {
        return 0;
    };
    // 读不出操作记录在不在（如没有权限）时不当作没有：旧目录可能还要恢复
    match present(&pending_path(dirs, kind, name)) {
        Ok(false) => {}
        Ok(true) => return 0,
        Err(e) => {
            eprintln!("[market] 读取 {name} 的操作记录失败，保留旧目录：{e}");
            return 0;
        }
    }
    let mut cleaned = 0;
    for item in read.flatten() {
        let path = item.path();
        let file_name = item.file_name().to_string_lossy().into_owned();
        if file_name.len() == prefix.len()
            || !file_name.starts_with(&prefix)
            || !path.is_dir()
            || owned_record(&path, kind, name).is_none()
        {
            continue;
        }
        match remove_record_last(&path) {
            Ok(()) => cleaned += 1,
            Err(e) => eprintln!("[market] 清理 {} 失败：{e}", path.display()),
        }
    }
    cleaned
}

/// 删除已不再需要的旧目录；删不完时留作残留（没有操作记录的 `.old-` 目录对账只删不恢复）。
fn delete_old(old: &Path, point: &str) {
    if let Err(e) = step(point).and_then(|()| remove_record_last(old)) {
        eprintln!(
            "[market] 删除 {} 未完成，下次启动时清理：{e}",
            old.display()
        );
    }
}

/// `dir` 下的相对路径（`/` 分隔）。
pub(super) fn join_relative(dir: &Path, relative: &str) -> PathBuf {
    let mut p = dir.to_path_buf();
    p.extend(relative.split('/'));
    p
}

/// 目录或其中的文件被占用（Windows 上运行中的 MCP）时给出可操作的提示。
fn busy(e: io::Error) -> MarketError {
    if e.kind() == io::ErrorKind::PermissionDenied {
        invalid("文件正被使用，请关闭相关会话或重启乾元后再试")
    } else {
        e.into()
    }
}

/// 由安装记录组成列表项：MCP 给出内置运行时路径，并检查入口文件与运行时是否还在。
pub(super) fn entry_for(dirs: &MarketDirs, dir: PathBuf, record: InstallRecord) -> InstalledEntry {
    let (broken, command) = if record.kind == "mcp" {
        let command = record
            .runtime
            .as_deref()
            .and_then(|r| dirs.runtime_command(r));
        let entry_ok = record
            .entry
            .as_deref()
            .is_some_and(|e| safe_relative(e) && join_relative(&dir, e).is_file());
        (!entry_ok || command.is_none(), command)
    } else if record.kind == "plugin" {
        let channel_ok = record.channel.as_ref().is_none_or(|ch| {
            safe_relative(&ch.entry)
                && join_relative(&dir, &ch.entry).is_file()
                && dirs.runtime_command(&ch.runtime).is_some()
        });
        (!super::plugin::valid_layout(&dir) || !channel_ok, None)
    } else {
        (!dir.join("SKILL.md").is_file(), None)
    };
    InstalledEntry {
        dir: dir.to_string_lossy().into_owned(),
        record,
        broken,
        command,
        missing: false,
        enabled: None,
    }
}

/// 删除市场目录，`install.json` 最后删：删到一半中断（文件被占用、进程退出）时，
/// 留下的残余仍带着安装记录，启动对账能认出它是市场的目录并继续清理（没有记录的目录对账一律不碰）。
pub(super) fn remove_record_last(dir: &Path) -> io::Result<()> {
    for item in fs::read_dir(dir)? {
        let item = item?;
        if item.file_name() == INSTALL_FILE {
            continue;
        }
        let path = item.path();
        if item.file_type()?.is_dir() && !crate::skills::is_link(&path) {
            fs::remove_dir_all(&path)?;
        } else if fs::remove_file(&path).is_err() {
            // Windows 上指向目录的链接（junction / 目录符号链接）要用 remove_dir 删，不跟随
            fs::remove_dir(&path)?;
        }
    }
    match fs::remove_file(dir.join(INSTALL_FILE)) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
        _ => {}
    }
    fs::remove_dir(dir)
}

/// 卸载：只删市场安装的目录（有匹配的 `install.json`，且不是链接）。MCP 同时删掉 `env.json` 里它的值；
/// 它在 `mcp.json` 里的条目由前端先删。
///
/// 先收尾同名上一次中断的操作（替换中断时旧版本先恢复，再按正常卸载走；收不了尾就报错，值原样保留）。正式目录
/// 不在（MCP 目录被手动删掉、只剩 `mcp.json` 条目）时只幂等地清 `env.json`。否则落盘卸载记录 → 正式目录整体改名
/// （失败说明文件正被使用：安装与值都原样保留）→ 其余（清值、删目录、删记录）交给 [`recover`]。
///
/// 操作记录先于目录改名落盘（`fsync` 后改名）：NTFS 的元数据日志按顺序恢复，断电后不会出现“目录已改名、记录却丢了”。
pub(crate) fn uninstall(dirs: &MarketDirs, kind: &str, name: &str) -> Result<(), MarketError> {
    check_kind(kind, name)?;
    let _ops = OPS.lock().unwrap_or_else(|p| p.into_inner());
    if recover(dirs, kind, name)? == Settled::Removed {
        return Ok(());
    }
    let parent = kind_dir(dirs, kind);
    let target = parent.join(name);
    if !present(&target)? {
        if kind == "mcp" {
            return mcp::env_set(dirs, name, &Default::default());
        }
        return Err(invalid(format!("{name} 没有安装")));
    }
    let old_record = owned_record(&target, kind, name)
        .ok_or_else(|| invalid(format!("{name} 不是从市场安装的，未移除")))?;
    let journal = pending_path(dirs, kind, name);
    let pending = Pending {
        op: PendingOp::Remove,
        id: unique_id(),
        old_record: Some(old_record),
        committed: false,
    };
    write_pending(&journal, &pending, "remove.journal")?;
    if let Err(e) =
        step("remove.old").and_then(|()| fs::rename(&target, old_dir(parent, name, &pending.id)))
    {
        // 撤不掉记录也无妨：正式目录还在，收尾只会把这次卸载当作没有发生
        let _ = remove_pending(&journal, "remove.unjournal");
        return Err(busy(e));
    }
    // 从这里起卸载已确定：失败时记录留着，启动对账或下一次操作补完
    recover(dirs, kind, name).map_err(|e| {
        invalid(format!(
            "{name} 已移除，但清理没有完成（{e}），重新启动乾元或再次操作时会继续"
        ))
    })?;
    Ok(())
}

/// 前端写好（或开始改写）MCP 的 `mcp.json` 条目时更新安装记录：`pending = true` 表示配置待写（保存值开始前），
/// `false` 表示 `mcp.json` 已与这个安装一致（同时清掉迁移前的旧目录）。`install_id` 须是当前安装的编号，
/// 不一致说明排队期间已被重装（即使同一个包），拒绝：只有发起配置的那次安装能清自己的标记。
pub(crate) fn config_mark(
    dirs: &MarketDirs,
    name: &str,
    install_id: &str,
    pending: bool,
) -> Result<InstalledEntry, MarketError> {
    check_kind("mcp", name)?;
    let _ops = OPS.lock().unwrap_or_else(|p| p.into_inner());
    recover(dirs, "mcp", name)?;
    let target = dirs.mcp.join(name);
    let mut record = owned_record(&target, "mcp", name)
        .filter(|r| !install_id.is_empty() && r.install_id == install_id)
        .ok_or_else(|| invalid(format!("{name} 的安装已变化，请刷新后重试")))?;
    // 标记待写只来自保存值（启动字段不动）；清除时连同迁移前的旧目录一起清
    record.config_pending = pending;
    record.config_env_only = pending;
    if !pending {
        record.previous_dirs.clear();
    }
    let json = serde_json::to_vec_pretty(&record).map_err(io::Error::other)?;
    step("config.write")?;
    write_durable(&target.join(INSTALL_FILE), &json)?;
    Ok(entry_for(dirs, target, record))
}

/// 清除插件连接契约变更留下的旧 API Key 备份，并把已完成状态写回安装记录。
pub(super) fn connector_cleanup_done(
    dirs: &MarketDirs,
    name: &str,
    install_id: &str,
) -> Result<InstallRecord, MarketError> {
    check_kind("plugin", name)?;
    let _ops = OPS.lock().unwrap_or_else(|p| p.into_inner());
    recover(dirs, "plugin", name)?;
    let target = dirs.plugins.join(name);
    let mut record = owned_record(&target, "plugin", name)
        .filter(|r| !install_id.is_empty() && r.install_id == install_id)
        .ok_or_else(|| invalid(format!("{name} 的安装已变化，请刷新后重试")))?;
    if !record.connector_cleanup_pending {
        return Ok(record);
    }
    record.connector_cleanup_pending = false;
    let json = serde_json::to_vec_pretty(&record).map_err(io::Error::other)?;
    step("plugin.connector.cleanup.mark")?;
    write_durable(&target.join(INSTALL_FILE), &json)?;
    Ok(record)
}

/// 本进程内唯一的操作编号（时间 + 进程号 + 计数）。
fn unique_id() -> String {
    stage_name()
}

/// 已安装的市场条目：`<用户根>/skills` 与 `<用户根>/mcp` 下带 `install.json` 的目录，再加上 `mcp.json` 里
/// 指向 `<用户根>/mcp/<名>` 却已没有目录的条目（`missing`）；按类别、名字排序。
pub(crate) fn installed(dirs: &MarketDirs) -> Vec<InstalledEntry> {
    let mut out = Vec::new();
    for kind in ["skill", "mcp", "plugin"] {
        let dir = kind_dir(dirs, kind);
        if kind == "plugin" && crate::skills::is_link(dir) {
            continue;
        }
        let Ok(read) = fs::read_dir(dir) else {
            continue;
        };
        out.extend(
            read.flatten()
                .filter(|e| !e.file_name().to_string_lossy().starts_with('.'))
                .map(|e| e.path())
                .filter(|p| p.is_dir() && !crate::skills::is_link(p))
                .filter_map(|dir| {
                    let dir_name = dir.file_name()?.to_string_lossy().into_owned();
                    if !valid_name(&dir_name) {
                        return None;
                    }
                    let record = owned_record(&dir, kind, &dir_name)?;
                    Some(entry_for(dirs, dir, record))
                }),
        );
    }
    out.extend(mcp::orphans(dirs));
    super::plugin::fill_enabled(dirs, &mut out);
    out.sort_by(|a, b| {
        (a.record.kind.as_str(), a.record.name.as_str())
            .cmp(&(b.record.kind.as_str(), b.record.name.as_str()))
    });
    out
}
