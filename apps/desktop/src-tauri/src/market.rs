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
//! - 放置：先解到 `<用户根>/tmp/market-stage/<编号>/root`，写入 `install.json`，再整体改名到 `<用户根>/skills/<名>`
//!   （同一卷，原子）；已有的旧版本先改名为 `.` 开头（Core 不加载）的临时名，新版本就位后删除，失败时改回。
//!   目标已存在却不是市场安装的（没有匹配的 `install.json`）时拒绝，不覆盖用户自己的文件。
//! - M1 只支持技能（`kind = skill`）；MCP 与插件在 M2 / M3 加入。

use std::fmt;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::builtin::{MARKET_BASE_URL, MARKET_INDEX_FILE};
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

/// 市场用到的目录（都在 `users/<SID>/` 之下，同一卷）。
#[derive(Debug, Clone)]
pub(crate) struct MarketDirs {
    /// `app/market`：缓存
    pub(crate) cache: PathBuf,
    /// `<用户根>/skills`：已安装的技能
    pub(crate) skills: PathBuf,
    /// `tmp`：暂存
    pub(crate) tmp: PathBuf,
}

impl MarketDirs {
    pub(crate) fn new(paths: &crate::paths::DataPaths) -> Self {
        Self {
            cache: paths.market_cache_dir(),
            skills: paths.market_skills_dir(),
            tmp: paths.tmp_dir(),
        }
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
    Ok(format!("{MARKET_BASE_URL}/{name}"))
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

// ---------- 安装 ----------

/// 安装时要用的安装包信息（从缓存的索引里读出）。
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub(crate) struct PackageRef {
    pub(crate) file: String,
    pub(crate) size: u64,
    pub(crate) sha256: String,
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
    package: PackageRef,
}

/// 在索引原文中找到条目某个版本的安装包。
pub(crate) fn find_package(
    index: &[u8],
    kind: &str,
    name: &str,
    version: &str,
) -> Result<PackageRef, MarketError> {
    let index: IndexLite =
        serde_json::from_slice(index).map_err(|e| invalid(format!("缓存的索引无法读取：{e}")))?;
    let pkg = index
        .entries
        .into_iter()
        .filter(|e| e.kind == kind && e.name == name)
        .flat_map(|e| e.versions)
        .find(|v| v.version == version)
        .map(|v| v.package)
        .ok_or_else(|| invalid(format!("索引中没有 {name} {version}，请刷新市场后重试")))?;
    let hex = pkg.sha256.len() == 64
        && pkg
            .sha256
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
    if !valid_asset_name(&pkg.file) || !pkg.file.ends_with(".zip") || !hex {
        return Err(invalid("索引中的安装包信息无效"));
    }
    if pkg.size == 0 || pkg.size > skill_archive::MAX_ARCHIVE_BYTES {
        return Err(invalid("安装包大小超出限制"));
    }
    Ok(pkg)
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
}

/// 已安装列表中的一项（`market_installed_list`）。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InstalledEntry {
    #[serde(flatten)]
    pub(crate) record: InstallRecord,
    pub(crate) dir: String,
    /// 目录里缺了技能文件（被手动改动过）
    pub(crate) broken: bool,
}

fn read_record(dir: &Path) -> Option<InstallRecord> {
    serde_json::from_slice(&fs::read(dir.join(INSTALL_FILE)).ok()?).ok()
}

pub(crate) fn check_kind(kind: &str, name: &str) -> Result<(), MarketError> {
    if kind != "skill" {
        return Err(MarketError::Unsupported(
            "当前版本只能从市场安装技能，MCP 与插件将在后续版本提供".into(),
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
    let dir = tmp.join("market-stage").join(format!(
        "{}-{nanos:x}-{}",
        std::process::id(),
        COUNTER.fetch_add(1, Ordering::Relaxed)
    ));
    fs::create_dir_all(&dir)?;
    Ok(dir)
}

/// 校验并安装技能包到 `<用户根>/skills/<name>`，返回安装后的条目。
pub(crate) fn install_skill(
    dirs: &MarketDirs,
    name: &str,
    version: &str,
    pkg: &PackageRef,
    data: &[u8],
) -> Result<InstalledEntry, MarketError> {
    check_kind("skill", name)?;
    if semver::Version::parse(version).is_err() {
        return Err(invalid(format!("版本号无效：{version}")));
    }
    verify(data, pkg)?;
    let stage = stage_dir(&dirs.tmp)?;
    let result = place(dirs, &stage, name, version, pkg, data);
    let _ = fs::remove_dir_all(&stage);
    result
}

fn place(
    dirs: &MarketDirs,
    stage: &Path,
    name: &str,
    version: &str,
    pkg: &PackageRef,
    data: &[u8],
) -> Result<InstalledEntry, MarketError> {
    let root = stage.join("root");
    fs::create_dir(&root)?;
    skill_archive::extract_zip(data, &root)?;
    if !root.join("SKILL.md").is_file() {
        return Err(invalid("安装包的根目录里没有 SKILL.md"));
    }
    let record = InstallRecord {
        kind: "skill".into(),
        name: name.into(),
        version: version.into(),
        sha256: pkg.sha256.clone(),
        installed_at: now_secs(),
        source: "official".into(),
    };
    let json = serde_json::to_vec_pretty(&record).map_err(io::Error::other)?;
    let _ = fs::remove_file(root.join(INSTALL_FILE));
    fs::write(root.join(INSTALL_FILE), json)?;
    fs::create_dir_all(&dirs.skills)?;
    let target = dirs.skills.join(name);
    let exists = fs::symlink_metadata(&target).is_ok();
    let owned = !crate::skills::is_link(&target)
        && read_record(&target).is_some_and(|r| r.kind == "skill" && r.name == name);
    if exists && !owned {
        return Err(MarketError::Exists(name.into()));
    }
    let stage_id = stage.file_name().unwrap_or_default().to_string_lossy();
    let old = dirs.skills.join(format!(".{name}.replaced-{stage_id}"));
    if exists {
        fs::rename(&target, &old)?;
    }
    if let Err(e) = fs::rename(&root, &target) {
        if exists && let Err(re) = fs::rename(&old, &target) {
            return Err(invalid(format!(
                "安装失败（{e}），原来的版本也没能恢复，已保留在 {}（{re}）",
                old.display()
            )));
        }
        return Err(e.into());
    }
    if exists && let Err(e) = fs::remove_dir_all(&old) {
        eprintln!("[market] 删除旧版本失败（{}）：{e}", old.display());
    }
    Ok(InstalledEntry {
        dir: target.to_string_lossy().into_owned(),
        record,
        broken: false,
    })
}

/// 卸载：只删市场安装的目录（有匹配的 `install.json`，且不是链接）。
pub(crate) fn uninstall(dirs: &MarketDirs, kind: &str, name: &str) -> Result<(), MarketError> {
    check_kind(kind, name)?;
    let target = dirs.skills.join(name);
    if fs::symlink_metadata(&target).is_err() {
        return Err(invalid(format!("{name} 没有安装")));
    }
    let owned = !crate::skills::is_link(&target)
        && read_record(&target).is_some_and(|r| r.kind == kind && r.name == name);
    if !owned {
        return Err(invalid(format!(
            "{name} 不是从市场安装的，请在技能页签中管理"
        )));
    }
    fs::remove_dir_all(&target)?;
    Ok(())
}

/// 已安装的市场条目（M1：`<用户根>/skills` 下带 `install.json` 的目录），按名字排序。
pub(crate) fn installed(dirs: &MarketDirs) -> Vec<InstalledEntry> {
    let Ok(read) = fs::read_dir(&dirs.skills) else {
        return Vec::new();
    };
    let mut out: Vec<InstalledEntry> = read
        .flatten()
        .filter(|e| !e.file_name().to_string_lossy().starts_with('.'))
        .map(|e| e.path())
        .filter(|p| p.is_dir() && !crate::skills::is_link(p))
        .filter_map(|dir| {
            let record = read_record(&dir)?;
            let dir_name = dir.file_name()?.to_string_lossy().into_owned();
            (record.name == dir_name && record.kind == "skill").then(|| InstalledEntry {
                broken: !dir.join("SKILL.md").is_file(),
                dir: dir.to_string_lossy().into_owned(),
                record,
            })
        })
        .collect();
    out.sort_by(|a, b| a.record.name.cmp(&b.record.name));
    out
}

#[cfg(test)]
mod tests;
