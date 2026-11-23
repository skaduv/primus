//! 市场条目的安装、卸载与已安装列表（ADR 0024 第 7.1、7.3 节）：技能进 `<用户根>/skills/<名>`，
//! MCP 进 `<用户根>/mcp/<名>`。下载的字节数与 SHA-256 必须与索引一致；先解到暂存目录、写好 `install.json`，
//! 再整体改名到目标（同一卷，原子）；已有的旧版本先改名为 `.` 开头的临时名，新版本就位后删除，失败时改回。
//! 目标已存在却不是市场安装的（没有匹配的 `install.json`）时拒绝，不覆盖用户自己的文件。
//! MCP 的 `mcp.json` 条目由前端合成并经 `mcp_config_write` 写入（薄壳不做业务逻辑）；这里只记下运行时与入口，
//! 供已安装列表给出内置运行时的绝对路径与“已损坏”判断。

use std::sync::atomic::{AtomicU64, Ordering};

use super::*;

/// MCP 包的解压上限（ADR 0024 第 7.1 节：256 MiB、20,000 个条目；依赖随包，单个原生模块可能较大）。
const MCP_LIMITS: skill_archive::Limits = skill_archive::Limits {
    archive: 256 * 1024 * 1024,
    entries: 20_000,
    file: 128 * 1024 * 1024,
    total: 512 * 1024 * 1024,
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
    #[serde(default)]
    packages: std::collections::BTreeMap<String, PackageRef>,
    mcp: Option<McpLite>,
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
        ..
    } = v;
    let pkg = match package {
        Some(p) => p,
        None if kind == "mcp" => packages.remove(arch).ok_or_else(|| {
            MarketError::Unsupported(format!(
                "{name} {version} 没有适用于本机架构（{arch}）的安装包"
            ))
        })?,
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
    let limit = if kind == "mcp" {
        MCP_LIMITS.archive
    } else {
        skill_archive::MAX_ARCHIVE_BYTES
    };
    if pkg.size == 0 || pkg.size > limit {
        return Err(invalid("安装包大小超出限制"));
    }
    let mcp = if kind == "mcp" {
        let m = mcp.ok_or_else(|| invalid("索引中的 MCP 缺少服务器模板"))?;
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
    Ok(Located { pkg, mcp })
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
}

pub(super) fn read_record(dir: &Path) -> Option<InstallRecord> {
    serde_json::from_slice(&fs::read(dir.join(INSTALL_FILE)).ok()?).ok()
}

/// 条目类别对应的安装目录。
pub(super) fn kind_dir<'a>(dirs: &'a MarketDirs, kind: &str) -> &'a Path {
    if kind == "mcp" {
        &dirs.mcp
    } else {
        &dirs.skills
    }
}

pub(crate) fn check_kind(kind: &str, name: &str) -> Result<(), MarketError> {
    if kind != "skill" && kind != "mcp" {
        return Err(MarketError::Unsupported(
            "当前版本只能从市场安装技能与 MCP，插件将在后续版本提供".into(),
        ));
    }
    if !valid_name(name) {
        return Err(invalid(format!("条目名无效：{name}")));
    }
    Ok(())
}

fn stage_dir(tmp: &Path) -> io::Result<PathBuf> {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or_default();
    let dir = tmp.join(STAGE_DIR).join(format!(
        "{}-{nanos:x}-{}",
        std::process::id(),
        COUNTER.fetch_add(1, Ordering::Relaxed)
    ));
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
    match &located.mcp {
        None => {
            skill_archive::extract_zip(data, &root)?;
            if !root.join("SKILL.md").is_file() {
                return Err(invalid("安装包的根目录里没有 SKILL.md"));
            }
        }
        Some(m) => {
            skill_archive::extract_zip_with(data, &root, &MCP_LIMITS)?;
            if !join_relative(&root, &m.entry).is_file() {
                return Err(invalid(format!("安装包里没有入口文件 {}", m.entry)));
            }
        }
    }
    let parent = kind_dir(dirs, kind);
    let target = parent.join(name);
    let record = InstallRecord {
        kind: kind.into(),
        name: name.into(),
        version: version.into(),
        sha256: located.pkg.sha256.clone(),
        installed_at: now_secs(),
        source: "official".into(),
        runtime: located.mcp.as_ref().map(|m| m.runtime.clone()),
        entry: located.mcp.as_ref().map(|m| m.entry.clone()),
        server: located.mcp.as_ref().map(|_| name.to_owned()),
        installed_dir: Some(target.to_string_lossy().into_owned()),
    };
    let json = serde_json::to_vec_pretty(&record).map_err(io::Error::other)?;
    let _ = fs::remove_file(root.join(INSTALL_FILE));
    fs::write(root.join(INSTALL_FILE), json)?;
    fs::create_dir_all(parent)?;
    let exists = fs::symlink_metadata(&target).is_ok();
    let owned = !crate::skills::is_link(&target)
        && read_record(&target).is_some_and(|r| r.kind == kind && r.name == name);
    if exists && !owned {
        return Err(MarketError::Exists(name.into()));
    }
    let stage_id = stage.file_name().unwrap_or_default().to_string_lossy();
    let old = parent.join(format!(".{name}{REPLACED_MARK}{stage_id}"));
    if exists {
        // 更早的替换留下、没能标记的旧版本先标记：替换中断时只有当前版本可被恢复；标记不了就不替换
        discard_superseded(parent, kind, name).map_err(busy)?;
        // Windows 上正在运行的 MCP 占用着目录里的文件时改名会失败：什么也没动，原样报错
        rename(&target, &old).map_err(busy)?;
    }
    if let Err(e) = rename(&root, &target) {
        if exists && let Err(re) = rename(&old, &target) {
            return Err(invalid(format!(
                "安装失败（{e}），原来的版本也没能恢复，已保留在 {}（{re}），重新启动乾元时会自动恢复",
                old.display()
            )));
        }
        return Err(e.into());
    }
    if exists {
        // 新版本已就位：先把旧版本持久标记为“已取代”再删，删到一半中断时对账只会删掉它，
        // 不会在用户之后卸载新版本时把残缺的旧版本当作中断的替换恢复回来；标记不成就整个留着，由对账再标记、清理
        let discarded = parent.join(format!(".{name}{DISCARDED_MARK}{stage_id}"));
        match mark_discarded(&old, discarded) {
            Ok(doomed) => {
                if let Err(e) = remove_record_last(&doomed) {
                    eprintln!("[market] 删除旧版本失败（{}）：{e}", doomed.display());
                }
            }
            Err(e) => eprintln!(
                "[market] 标记旧版本失败，原样保留（{}）：{e}",
                old.display()
            ),
        }
    }
    Ok(entry_for(dirs, target, record))
}

/// 把已被新版本取代的旧目录持久标记为“只删不恢复”：先改名为 `discarded`（`.<名>.discarded-<编号>`），
/// 改名不成（如文件被占用）就在目录里写入并落盘标记文件 [`DISCARDED_FILE`]。返回接下来要删的目录；
/// 两样都失败时返回错误，调用方不得开始删除（目录完整保留，对账下次仍按“新版本已就位”再标记）。
pub(super) fn mark_discarded(old: &Path, discarded: PathBuf) -> io::Result<PathBuf> {
    let renamed = match rename(old, &discarded) {
        Ok(()) => return Ok(discarded),
        Err(e) => e,
    };
    let marker = old.join(DISCARDED_FILE);
    let written = (|| {
        #[cfg(test)]
        if fault::hit(&marker) {
            return Err(io::Error::from(io::ErrorKind::PermissionDenied));
        }
        fs::File::create(&marker)?.sync_all()
    })();
    match written {
        Ok(()) => Ok(old.to_path_buf()),
        Err(e) => Err(io::Error::other(format!(
            "改名失败（{renamed}），写标记也失败（{e}）"
        ))),
    }
}

/// 正式目录是市场安装时，同名的 `.<名>.replaced-*`（带匹配的安装记录、还没标记的）都是已被取代的旧版本：
/// 逐个持久标记后删除（删不完的留给对账，它已标记，只删不恢复）。任何一个标记不了就返回错误。
fn discard_superseded(parent: &Path, kind: &str, name: &str) -> io::Result<()> {
    let prefix = format!(".{name}{REPLACED_MARK}");
    for item in fs::read_dir(parent)?.flatten() {
        let file_name = item.file_name().to_string_lossy().into_owned();
        let path = item.path();
        if !file_name.starts_with(&prefix)
            || !path.is_dir()
            || crate::skills::is_link(&path)
            || path.join(DISCARDED_FILE).exists()
            || !read_record(&path).is_some_and(|r| r.kind == kind && r.name == name)
        {
            continue;
        }
        let discarded = parent.join(file_name.replacen(REPLACED_MARK, DISCARDED_MARK, 1));
        let doomed = mark_discarded(&path, discarded)?;
        if let Err(e) = remove_record_last(&doomed) {
            eprintln!("[market] 删除旧版本失败（{}）：{e}", doomed.display());
        }
    }
    Ok(())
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
        invalid("文件正被使用（可能有会话正在运行这个 MCP），请关闭相关会话或重启乾元后再试")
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
    } else {
        (!dir.join("SKILL.md").is_file(), None)
    };
    InstalledEntry {
        dir: dir.to_string_lossy().into_owned(),
        record,
        broken,
        command,
        missing: false,
    }
}

/// 删除市场目录，`install.json` 最后删（“已取代”的标记在它之后）：删到一半中断（文件被占用、进程退出）时，
/// 留下的残余仍带着安装记录，启动对账能认出它是市场的目录并继续清理（没有记录的目录对账一律不碰）。
pub(super) fn remove_record_last(dir: &Path) -> io::Result<()> {
    for item in fs::read_dir(dir)? {
        let item = item?;
        if item.file_name() == INSTALL_FILE || item.file_name() == DISCARDED_FILE {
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
    for last in [INSTALL_FILE, DISCARDED_FILE] {
        match fs::remove_file(dir.join(last)) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
            _ => {}
        }
    }
    fs::remove_dir(dir)
}

/// 卸载：只删市场安装的目录（有匹配的 `install.json`，且不是链接）。MCP 同时删掉 `env.json` 里它的值；
/// 它在 `mcp.json` 里的条目由前端先删（目录已被手动删掉、只剩 `mcp.json` 条目时这里照常删 `env.json`）。
///
/// 顺序：先把目录整体改名为 `.<名>.removed-<时间>`（改名失败说明文件正被使用，安装与保存的值都原样保留），
/// 再清 `env.json`，最后删目录（`install.json` 最后删）。任何一步之后中断，改名后的目录都带着安装记录，
/// 启动对账据此补清 `env.json` 并删掉目录。
pub(crate) fn uninstall(dirs: &MarketDirs, kind: &str, name: &str) -> Result<(), MarketError> {
    check_kind(kind, name)?;
    // 与安装互斥：同名条目的卸载（改名 → 清值）与重新安装不会交错，卸载不会清掉重装刚保存的值
    let _ops = OPS.lock().unwrap_or_else(|p| p.into_inner());
    let parent = kind_dir(dirs, kind);
    let target = parent.join(name);
    match fs::symlink_metadata(&target) {
        Ok(_) => {}
        // MCP 的目录已被手动删掉（对账标出的 missing）：前端删掉 mcp.json 条目后在这里清掉 env.json，视为成功
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            if kind == "mcp" {
                return mcp::env_set(dirs, name, &Default::default());
            }
            return Err(invalid(format!("{name} 没有安装")));
        }
        // 读不出目录信息（如没有权限）：不能当作目录已不在去清值
        Err(e) => return Err(e.into()),
    }
    let owned = !crate::skills::is_link(&target)
        && read_record(&target).is_some_and(|r| r.kind == kind && r.name == name);
    if !owned {
        return Err(invalid(format!(
            "{name} 不是从市场安装的，请在{}页签中管理",
            if kind == "mcp" { " MCP " } else { "技能" }
        )));
    }
    // 新版本在位时，早先替换留下、没能标记的旧版本（`.replaced-`）都已被取代：先标记为只删不恢复，
    // 免得卸载后对账把它当作中断的替换恢复成正式安装；标记不了就不卸载（什么也没动）
    discard_superseded(parent, kind, name).map_err(busy)?;
    // 先整体改名再删：删到一半被占用时不会留下半个目录（改名失败说明文件正被使用，什么也没动）
    let trash = parent.join(format!(".{name}{REMOVED_MARK}{}", now_secs()));
    rename(&target, &trash).map_err(busy)?;
    if kind == "mcp" {
        // 失败时改名后的目录（带安装记录）留着，启动对账会再清一次
        mcp::env_set(dirs, name, &Default::default())?;
    }
    if let Err(e) = remove_record_last(&trash) {
        eprintln!(
            "[market] 删除 {} 未完成，下次启动时清理：{e}",
            trash.display()
        );
    }
    Ok(())
}

/// 已安装的市场条目：`<用户根>/skills` 与 `<用户根>/mcp` 下带 `install.json` 的目录，再加上 `mcp.json` 里
/// 指向 `<用户根>/mcp/<名>` 却已没有目录的条目（`missing`）；按类别、名字排序。
pub(crate) fn installed(dirs: &MarketDirs) -> Vec<InstalledEntry> {
    let mut out = Vec::new();
    for kind in ["skill", "mcp"] {
        let Ok(read) = fs::read_dir(kind_dir(dirs, kind)) else {
            continue;
        };
        out.extend(
            read.flatten()
                .filter(|e| !e.file_name().to_string_lossy().starts_with('.'))
                .map(|e| e.path())
                .filter(|p| p.is_dir() && !crate::skills::is_link(p))
                .filter_map(|dir| {
                    let record = read_record(&dir)?;
                    let dir_name = dir.file_name()?.to_string_lossy().into_owned();
                    (record.name == dir_name && record.kind == kind)
                        .then(|| entry_for(dirs, dir, record))
                }),
        );
    }
    out.extend(mcp::orphans(dirs));
    out.sort_by(|a, b| {
        (a.record.kind.as_str(), a.record.name.as_str())
            .cmp(&(b.record.kind.as_str(), b.record.name.as_str()))
    });
    out
}
