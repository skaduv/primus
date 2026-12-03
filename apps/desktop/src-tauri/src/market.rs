//! 能力市场（ADR 0024）：拉取官方索引与附件、下载并校验安装包、安全解压与原子放置、卸载与已安装列表。
//!
//! - 官方源只有 [`crate::builtin::MARKET_BASE_URL`] 一个 Release：索引、安装包、图标、README 都是它的平铺附件。
//!   只走 https，重定向只允许到 GitHub 发布下载的主机（[`ALLOWED_HOSTS`]），系统代理，15 秒超时，每类有大小上限。
//! - 缓存：`<用户根>/app/market/`。索引与附件按 ETag 条件请求；新鲜期内不联网；联网失败时返回缓存并带上原因
//!   （断网时照常浏览），没有缓存才报错。
//! - 薄壳不理解索引的业务含义：索引原文交给前端校验（`@primus/protocol`）。安装时只读出所需的
//!   `entries[].name / kind / versions[].version / package` 几个字段定位安装包。
//! - 校验只有一项（ADR 0024 第 7.1 节）：下载的字节数与 SHA-256 必须与索引一致，否则不安装。解压沿用
//!   [`crate::skill_archive`] 的安全规则（拒绝绝对路径、`..`、设备名、链接，校验 CRC 与上限）。
//! - 放置：先解到 `<用户根>/tmp/market-stage/<编号>/root`，写入 `install.json`，再整体改名到 `<用户根>/<类>/<名>`
//!   （同一卷，原子）；已有的旧版本先改名为 `.` 开头（Core 不加载）的临时名，新版本就位后删除，失败时改回。
//!   目标已存在却不是市场安装的（没有匹配的 `install.json`）时拒绝，不覆盖用户自己的文件。
//! - 安装、卸载与已安装列表在 `market/install.rs`；MCP 的 `env.json` 与启动对账在 `market/mcp.rs`；
//!   Core 的插件注册与启停在 `market/plugin.rs`。

use std::fmt;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::builtin::{MARKET_INDEX_FILE, market_base_url};
use crate::skill_archive::{self, ArchiveError};

/// 重定向只允许到这些主机（GitHub 发布附件的下载地址）。
const ALLOWED_HOSTS: [&str; 3] = [
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
];
const MAX_REDIRECTS: usize = 5;
/// 索引、图标、README 的请求超时；安装包另有总时长上限（连接与读取停滞仍按 15 秒）。
const TIMEOUT: Duration = Duration::from_secs(15);
const PACKAGE_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const INDEX_MAX_BYTES: u64 = 4 * 1024 * 1024;
const ICON_MAX_BYTES: u64 = 512 * 1024;
const README_MAX_BYTES: u64 = 1024 * 1024;
/// 新鲜期：在此之内直接用缓存、不联网（`force` 除外）。
const INDEX_FRESH: Duration = Duration::from_secs(10 * 60);
const ASSET_FRESH: Duration = Duration::from_secs(24 * 60 * 60);
/// 已安装条目目录里的安装记录。
pub(crate) const INSTALL_FILE: &str = "install.json";

/// 市场操作错误；`code` 供界面区分处理，文案可直接显示。
#[derive(Debug)]
pub(crate) enum MarketError {
    /// 网络不可达、超时、HTTP 错误
    Network(String),
    /// 参数、索引或安装包内容不合法
    Invalid(String),
    /// 下载的安装包大小或 SHA-256 与索引不符
    Integrity,
    /// 目标目录已存在且不是市场安装的
    Exists(String),
    /// 本版本还不支持的类别
    Unsupported(String),
    Archive(ArchiveError),
    Io(io::Error),
}

impl MarketError {
    pub(crate) fn code(&self) -> Option<&'static str> {
        match self {
            Self::Network(_) => Some("network"),
            Self::Integrity => Some("integrity"),
            Self::Exists(_) => Some("exists"),
            Self::Unsupported(_) => Some("unsupported"),
            _ => None,
        }
    }
}

impl fmt::Display for MarketError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Network(m) => write!(f, "市场暂时无法访问：{m}"),
            Self::Invalid(m) | Self::Unsupported(m) => f.write_str(m),
            Self::Integrity => f.write_str("安装包校验失败：大小或 SHA-256 与索引不符，已放弃安装"),
            Self::Exists(n) => write!(f, "已有同名目录“{n}”且不是从市场安装的，未覆盖"),
            Self::Archive(e) => e.fmt(f),
            Self::Io(e) => write!(f, "{e}"),
        }
    }
}

impl From<io::Error> for MarketError {
    fn from(e: io::Error) -> Self {
        Self::Io(e)
    }
}

impl From<ArchiveError> for MarketError {
    fn from(e: ArchiveError) -> Self {
        Self::Archive(e)
    }
}

fn invalid(m: impl Into<String>) -> MarketError {
    MarketError::Invalid(m.into())
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or_default()
}

/// 暂存目录（`<用户根>/tmp/market-stage`）。
const STAGE_DIR: &str = "market-stage";
/// 替换或卸载时正式目录先改成的临时名：`.<名>.old-<操作编号>`（`.` 开头，Core 不加载、列表不显示）。
/// 是恢复还是删除只看 `<缓存>/ops/` 里的操作记录（ADR 0024 第 14 节状态机）；没有记录的就是待删的残留。
const OLD_MARK: &str = ".old-";
/// 进行中的替换 / 卸载记录所在目录（`<缓存>/ops/<类>-<名>.json`）。
const OPS_DIR: &str = "ops";

/// 单测注入的故障：在命名的步骤上返回错误（`FAIL`），或模拟进程在这一步之前崩溃（`CRASH`，panic 后由测试接住）。
#[cfg(test)]
pub(super) mod fault {
    use std::cell::{Cell, RefCell};
    /// 专用模拟崩溃载荷，供测试只捕获指定故障点的恐慌，不吞掉其他意外恐慌。
    pub(crate) struct CrashPoint(pub(crate) &'static str);
    thread_local! {
        pub(crate) static FAIL: RefCell<Vec<&'static str>> = const { RefCell::new(Vec::new()) };
        pub(crate) static CRASH: Cell<Option<&'static str>> = const { Cell::new(None) };
    }
    pub(crate) fn step(point: &str) -> std::io::Result<()> {
        if let Some(expected) = CRASH.with(Cell::get)
            && expected == point
        {
            CRASH.with(|c| c.set(None));
            std::panic::panic_any(CrashPoint(expected));
        }
        if FAIL.with(|f| f.borrow().contains(&point)) {
            return Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied));
        }
        Ok(())
    }
}

/// 状态机里一个可能失败或中断的步骤（单测按名字注入故障；正式构建什么也不做）。
fn step(point: &str) -> io::Result<()> {
    #[cfg(test)]
    fault::step(point)?;
    let _ = point;
    Ok(())
}

/// 市场用到的目录与内置运行时（目录都在 `users/<SID>/` 之下，同一卷）。
#[derive(Debug, Clone)]
pub(crate) struct MarketDirs {
    /// `app/market`：缓存与 `env.json`
    pub(crate) cache: PathBuf,
    /// `<用户根>/skills`：已安装的技能
    pub(crate) skills: PathBuf,
    /// `<用户根>/mcp`：已安装的 MCP
    pub(crate) mcp: PathBuf,
    /// `<用户根>/plugins`：已安装的 Core 插件包
    pub(crate) plugins: PathBuf,
    /// Core 用户目录（用户级 `mcp.json` 所在）
    pub(crate) core: PathBuf,
    /// `tmp`：暂存
    pub(crate) tmp: PathBuf,
    /// 内置 `node.exe`（开发模式下非 Windows 为 PATH 中的 `node`）
    pub(crate) node: PathBuf,
    /// 内置 `python.exe`
    pub(crate) python: PathBuf,
}

impl MarketDirs {
    pub(crate) fn new(paths: &crate::paths::DataPaths) -> Self {
        // MCP 用安装目录里的内置运行时（ADR 0024 第 7.3 节），不用电脑上装的 Node（与 Core 的选择不同）
        let layout = crate::supervisor::CoreLayout::resolve(
            cfg!(debug_assertions),
            &crate::paths::exe_dir().unwrap_or_default(),
            &crate::paths::repo_root(),
        );
        Self {
            cache: paths.market_cache_dir(),
            skills: paths.market_skills_dir(),
            mcp: paths.market_mcp_dir(),
            plugins: paths.market_plugins_dir(),
            core: paths.core_dir(),
            tmp: paths.tmp_dir(),
            python: layout.python_exe(),
            node: layout.node,
        }
    }

    /// 运行时的绝对路径（写进 `mcp.json` 的 `command`）；运行时不存在时为 None。裸命令名（开发模式）原样返回。
    pub(crate) fn runtime_command(&self, runtime: &str) -> Option<String> {
        let exe = match runtime {
            "node" => &self.node,
            "python" => &self.python,
            _ => return None,
        };
        let bare = exe.parent().is_none_or(|p| p.as_os_str().is_empty());
        (bare || exe.is_file()).then(|| exe.to_string_lossy().into_owned())
    }
}

// ---------- 名字与地址 ----------

/// 条目名：字母、数字、`-`、`_`，最长 64，不是 Windows 保留名（与索引规则一致）。
pub(crate) fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        && skill_archive::safe_parts(name).is_some_and(|p| p.len() == 1)
}

/// Release 附件名：一个安全的文件名（不含目录、`..`，不以点开头）。
pub(crate) fn valid_asset_name(name: &str) -> bool {
    let mut chars = name.chars();
    chars.next().is_some_and(|c| c.is_ascii_alphanumeric())
        && name.len() <= 128
        && !name.contains("..")
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

fn asset_url(name: &str) -> Result<String, MarketError> {
    if !valid_asset_name(name) {
        return Err(invalid(format!("附件名无效：{name}")));
    }
    let base = market_base_url();
    Ok(format!("{base}/{name}"))
}

/// 重定向目标是否允许：https、GitHub 发布下载的主机、默认端口。
pub(crate) fn allowed_url(url: &reqwest::Url) -> bool {
    url.scheme() == "https"
        && url.port().is_none()
        && url.host_str().is_some_and(|h| ALLOWED_HOSTS.contains(&h))
}

// ---------- 下载 ----------

enum Fetched {
    NotModified,
    Body { data: Vec<u8>, etag: Option<String> },
}

fn client(total: Duration) -> Result<reqwest::Client, MarketError> {
    // 与 updater 插件相同：rustls 未设默认加密实现时装上 ring
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    reqwest::Client::builder()
        .user_agent(concat!("Primus/", env!("CARGO_PKG_VERSION")))
        .timeout(total)
        .connect_timeout(TIMEOUT)
        .read_timeout(TIMEOUT)
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() < MAX_REDIRECTS && allowed_url(attempt.url()) {
                attempt.follow()
            } else {
                attempt.stop()
            }
        }))
        .build()
        .map_err(|_| MarketError::Network("无法创建网络客户端".into()))
}

fn request_error(e: &reqwest::Error) -> MarketError {
    MarketError::Network(if e.is_timeout() {
        "请求超时".into()
    } else if e.is_connect() {
        "无法连接到服务器，请检查网络".into()
    } else {
        "请求失败，请检查网络".into()
    })
}

/// GET `url`，边下边数字节，超过 `limit` 即停；带 `etag` 时做条件请求。
async fn get(
    client: &reqwest::Client,
    url: &str,
    limit: u64,
    etag: Option<&str>,
) -> Result<Fetched, MarketError> {
    let mut req = client.get(url);
    if let Some(tag) = etag {
        req = req.header(reqwest::header::IF_NONE_MATCH, tag);
    }
    let mut resp = req.send().await.map_err(|e| request_error(&e))?;
    let status = resp.status().as_u16();
    if status == 304 && etag.is_some() {
        return Ok(Fetched::NotModified);
    }
    if status != 200 {
        return Err(MarketError::Network(match status {
            404 => "找不到所需的文件（HTTP 404）".into(),
            300..=399 => "被重定向到了不受信任的地址".into(),
            _ => format!("HTTP {status}"),
        }));
    }
    let too_large = || invalid(format!("下载内容超过 {} KiB 上限", limit / 1024));
    if resp.content_length().is_some_and(|n| n > limit) {
        return Err(too_large());
    }
    let new_etag = resp
        .headers()
        .get(reqwest::header::ETAG)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let mut data = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|e| request_error(&e))? {
        if (data.len() + chunk.len()) as u64 > limit {
            return Err(too_large());
        }
        data.extend_from_slice(&chunk);
    }
    Ok(Fetched::Body {
        data,
        etag: new_etag,
    })
}

// ---------- 缓存 ----------

#[derive(Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct CacheMeta {
    etag: Option<String>,
    fetched_at: u64,
}

/// 一次读取的结果（`market_index_fetch` 返回给前端）。
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Cached {
    /// 内容（索引为 JSON 原文）
    pub(crate) text: String,
    /// 本次没有向服务器确认，用的是缓存（新鲜期内或联网失败）
    pub(crate) from_cache: bool,
    /// 上次从服务器取得或确认的时间（Unix 秒）
    pub(crate) fetched_at: u64,
    /// 联网失败、退回缓存时的原因
    pub(crate) error: Option<String>,
}

fn meta_path(file: &Path) -> PathBuf {
    let mut name = file.file_name().unwrap_or_default().to_os_string();
    name.push(".meta.json");
    file.with_file_name(name)
}

fn read_meta(file: &Path) -> CacheMeta {
    fs::read(meta_path(file))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

/// 先写临时文件再改名。
fn write_atomic(file: &Path, data: &[u8]) -> io::Result<()> {
    let dir = file.parent().ok_or_else(|| io::Error::other("路径无效"))?;
    fs::create_dir_all(dir)?;
    let name = file.file_name().unwrap_or_default().to_string_lossy();
    let tmp = dir.join(format!(".{name}.{}.tmp", std::process::id()));
    let result = fs::write(&tmp, data).and_then(|()| fs::rename(&tmp, file));
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

/// 创建目录并落盘承载其目录项的父目录，避免首次创建 `ops` 目录后同步父目录失败、重试时跳过同步。
fn create_dir_all_durable(dir: &Path) -> io::Result<()> {
    let mut created = Vec::new();
    let mut cur = dir;
    while !cur.exists() {
        created.push(cur.to_path_buf());
        match cur.parent() {
            Some(p) if !p.as_os_str().is_empty() => cur = p,
            _ => break,
        }
    }
    fs::create_dir_all(dir)?;
    let mut synced_direct_parent = false;
    for p in created.into_iter().rev() {
        if let Some(parent) = p.parent()
            && !parent.as_os_str().is_empty()
        {
            sync_dir(parent)?;
            if p == dir {
                synced_direct_parent = true;
            }
        }
    }
    // 即使目录已存在（如上次建目录成功但同步父目录失败），仍同步承载其目录项的父目录
    if !synced_direct_parent
        && let Some(parent) = dir.parent()
        && !parent.as_os_str().is_empty()
    {
        sync_dir(parent)?;
    }
    Ok(())
}

/// 先落盘再改名的写入：操作记录与安装记录用它，断电后要么是旧内容、要么是完整的新内容。
fn write_durable(file: &Path, data: &[u8]) -> io::Result<()> {
    let dir = file.parent().ok_or_else(|| io::Error::other("路径无效"))?;
    create_dir_all_durable(dir)?;
    let name = file.file_name().unwrap_or_default().to_string_lossy();
    let tmp = dir.join(format!(".{name}.{}.tmp", std::process::id()));
    let result = (|| {
        let mut f = fs::File::create(&tmp)?;
        io::Write::write_all(&mut f, data)?;
        f.sync_all()?;
        fs::rename(&tmp, file)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
        return result;
    }
    // 改名本身（目录项）也落盘：Unix 上 fsync 目录并向上传播失败；Windows 上 NTFS 的元数据日志按顺序提交，
    // 之后的目录改名不会先于这次改名生效，这里再尽力刷一次目录句柄（打不开或刷不了时不影响结果）
    sync_dir(dir)
}

#[cfg(unix)]
pub(super) fn sync_dir(dir: &Path) -> io::Result<()> {
    fs::File::open(dir).and_then(|d| d.sync_all())
}

#[cfg(windows)]
pub(super) fn sync_dir(dir: &Path) -> io::Result<()> {
    use std::os::windows::fs::OpenOptionsExt;
    // FILE_FLAG_BACKUP_SEMANTICS：打开目录句柄所必需
    let _ = fs::OpenOptions::new()
        .write(true)
        .custom_flags(0x0200_0000)
        .open(dir)
        .and_then(|d| d.sync_all());
    Ok(())
}

fn write_cache(file: &Path, data: &[u8], meta: &CacheMeta) -> io::Result<()> {
    write_atomic(file, data)?;
    write_atomic(
        &meta_path(file),
        &serde_json::to_vec(meta).unwrap_or_default(),
    )
}

pub(crate) fn is_fresh(fetched_at: u64, now: u64, fresh: Duration) -> bool {
    fetched_at <= now && now - fetched_at < fresh.as_secs()
}

/// 带缓存的读取：新鲜期内直接用缓存；否则条件请求；联网失败时退回缓存。`accept` 校验新内容（不合格不写缓存）。
async fn fetch_cached(
    name: &str,
    file: &Path,
    limit: u64,
    fresh: Duration,
    force: bool,
    accept: fn(&[u8]) -> bool,
) -> Result<(Vec<u8>, Cached), MarketError> {
    let url = asset_url(name)?;
    let meta = read_meta(file);
    let cached = fs::read(file).ok().filter(|d| accept(d));
    let hit = |data: Vec<u8>, from_cache, fetched_at, error| {
        let text = String::from_utf8_lossy(&data).into_owned();
        let info = Cached {
            text,
            from_cache,
            fetched_at,
            error,
        };
        (data, info)
    };
    if let Some(data) = &cached
        && !force
        && is_fresh(meta.fetched_at, now_secs(), fresh)
    {
        return Ok(hit(data.clone(), true, meta.fetched_at, None));
    }
    let etag = cached.as_ref().and(meta.etag.as_deref());
    let result = async { get(&client(TIMEOUT)?, &url, limit, etag).await }.await;
    let now = now_secs();
    let error = match result {
        Ok(Fetched::Body { data, etag }) if accept(&data) => {
            write_cache(
                file,
                &data,
                &CacheMeta {
                    etag,
                    fetched_at: now,
                },
            )?;
            return Ok(hit(data, false, now, None));
        }
        Ok(Fetched::NotModified) => None,
        Ok(Fetched::Body { .. }) => Some(invalid("服务器返回的内容无效")),
        Err(e) => Some(e),
    };
    match (cached, error) {
        // 304：缓存仍是最新的，只更新确认时间
        (Some(data), None) => {
            let meta = CacheMeta {
                etag: meta.etag,
                fetched_at: now,
            };
            let _ = write_atomic(
                &meta_path(file),
                &serde_json::to_vec(&meta).unwrap_or_default(),
            );
            Ok(hit(data, false, now, None))
        }
        (Some(data), Some(e)) => Ok(hit(data, true, meta.fetched_at, Some(e.to_string()))),
        (None, e) => Err(e.unwrap_or_else(|| invalid("服务器返回的内容无效"))),
    }
}

/// 索引原文是不是 JSON 对象（只防 HTML 错误页之类覆盖好的缓存，内容由前端校验）。
fn is_json_object(data: &[u8]) -> bool {
    serde_json::from_slice::<Value>(data).is_ok_and(|v| v.is_object())
}

/// 拉取索引（`market_index_fetch`）。
pub(crate) async fn fetch_index(dirs: &MarketDirs, force: bool) -> Result<Cached, MarketError> {
    let file = dirs.cache.join(MARKET_INDEX_FILE);
    fetch_cached(
        MARKET_INDEX_FILE,
        &file,
        INDEX_MAX_BYTES,
        INDEX_FRESH,
        force,
        is_json_object,
    )
    .await
    .map(|(_, c)| c)
}

/// 附件的种类：图标转成 `data:` URL，README 原样返回 UTF-8 文本。
fn asset_kind(name: &str) -> Option<(&'static str, u64)> {
    let ext = name.rsplit_once('.')?.1.to_ascii_lowercase();
    match ext.as_str() {
        "svg" => Some(("image/svg+xml", ICON_MAX_BYTES)),
        "png" => Some(("image/png", ICON_MAX_BYTES)),
        "md" => Some(("text/markdown", README_MAX_BYTES)),
        _ => None,
    }
}

/// 读取图标或 README（`market_asset`）：图标返回 `data:` URL，README 返回文本。
pub(crate) async fn fetch_asset(dirs: &MarketDirs, name: &str) -> Result<String, MarketError> {
    let (mime, limit) = asset_kind(name)
        .filter(|_| valid_asset_name(name) && name != MARKET_INDEX_FILE)
        .ok_or_else(|| invalid(format!("不支持的附件：{name}")))?;
    let file = dirs.cache.join("assets").join(name);
    let accept: fn(&[u8]) -> bool = if mime == "text/markdown" {
        |d| std::str::from_utf8(d).is_ok()
    } else {
        |d| !d.is_empty()
    };
    let (data, info) = fetch_cached(name, &file, limit, ASSET_FRESH, false, accept).await?;
    Ok(if mime == "text/markdown" {
        info.text
    } else {
        format!("data:{mime};base64,{}", STANDARD.encode(data))
    })
}

// ---------- 安装（market/install.rs）与 MCP（market/mcp.rs） ----------

mod connector;
mod install;
mod mcp;
pub(crate) mod plugin;

pub(crate) use install::{
    InstalledEntry, cached_index, check_kind, config_mark, current_arch, download, find_package,
    install, installed, uninstall,
};
pub(crate) use mcp::{Reconciled, env_check, env_get, env_set, reconcile};
#[cfg(test)]
pub(crate) use plugin::install_plugin;
pub(crate) use plugin::uninstall_plugin;

#[cfg(test)]
mod tests;
