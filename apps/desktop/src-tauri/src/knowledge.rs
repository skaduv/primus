//! Primind（WeKnora）知识库服务的薄 HTTP 请求桥与账号鉴权。
//!
//! - 前端运行在受 CSP 限制的 WebView2 内（`connect-src 'self' ipc:`），经 `knowledge_request` 由薄壳代发请求；
//!   薄壳只放行知识库界面实际用到的路由与方法（[`validate_frontend_route`]），`/api/v1/auth/*` 与租户接口一律拒绝。
//! - 账号密码登录调用 `POST /api/v1/auth/login`，访问令牌（`account:token`）、刷新令牌（`account:refresh-token`）
//!   与令牌签发方 origin（`account:token-origin`）在同一把保险库锁内一起写入 DPAPI 保险库，密码绝不落盘；
//!   非敏感展示信息与**登录时生效的服务地址**（含默认地址，显式写入 `baseUrl`）存入 `users/<SID>/app/knowledge.json`。
//! - 任何带令牌的请求发出前都校验目标 origin 与令牌签发 origin 一致，不一致直接拒绝（不发令牌）。
//! - 鉴权默认开启（`KNOWLEDGE_AUTH_ENABLED = true`），可通过 `PRIMUS_KNOWLEDGE_AUTH_ENABLED=0` 关闭联调；
//!   开关只认严格的 `1` / `true` / `0` / `false`（去首尾空白、区分大小写），与 primus-knowledge 扩展的解析规则一致。
//! - 收到 `401` 且保险库有刷新令牌时调用 `POST /api/v1/auth/refresh` 刷新并重试一次：进程内经 tokio 互斥锁单飞，
//!   跨进程（薄壳与 Core 拉起的 `--refresh-knowledge-token`）经保险库目录下的 `knowledge-refresh.lock` 文件锁串行；
//!   拿到锁后先重读保险库，令牌已被别人换新就直接用新令牌，不再重复刷新。刷新被服务端拒绝时在配置里标记 `needsRelogin`。
//! - `--refresh-knowledge-token` 只用登录时落盘的地址，不认 `PRIMUS_KNOWLEDGE_UPSTREAM` 等环境变量
//!   （该模式由 Core 拉起，环境变量可被模型经 bash 注入）。
//!
//! 已知限制（ADR 0028 后续）：Core 扩展仍经 `Primus.exe --secret account:token` 取访问令牌并在 Node 进程内存中使用，
//! 访问令牌因此会进入 `node.exe`；目前的收紧是令牌只在内存传递、不打印不落盘，primus-guard 拒绝模型在命令里调用
//! `--secret` / `--refresh-knowledge-token`，且令牌只会发往签发 origin。彻底方案是把知识库请求也改走 `local_proxy`
//! 的一次性 Bearer 回环代理（`/knowledge/v1/*` 由薄壳注入令牌并负责续期），届时删除 `--secret account:token`
//! 与 `--refresh-knowledge-token` 两个入口。

use std::fs;
use std::io::Write;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use reqwest::Method;
use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::paths::DataPaths;
use crate::vault::{self, Vault};

/// 默认知识库服务地址（开发阶段指向 172.16.16.154:45002，后续切公网 HTTPS 域名只改此常量）。
///
/// TODO(安全)：当前为内网明文 HTTP（私网地址按 [`validate_base_url`] 允许 http，状态里会带 `insecure: true`），
/// 正式发布前须切换为 HTTPS 域名，并同步 primus-knowledge 扩展与前端模拟数据中的默认值。
pub(crate) const DEFAULT_BASE_URL: &str = "http://172.16.16.154:45002";

/// 可选覆盖上游地址的环境变量（仅供薄壳本身联调；Core 子进程与刷新模式不认）。
pub(crate) const BASE_URL_ENV: &str = "PRIMUS_KNOWLEDGE_UPSTREAM";

/// 是否在知识库请求头附加鉴权凭证（默认开启）。
pub(crate) const KNOWLEDGE_AUTH_ENABLED: bool = true;

/// 可选覆盖鉴权开关的环境变量（只认 `1` / `true` 开启、`0` / `false` 关闭）。
pub(crate) const AUTH_ENABLED_ENV: &str = "PRIMUS_KNOWLEDGE_AUTH_ENABLED";

const CONFIG_FILE: &str = "knowledge.json";
const CONFIG_LOCK_FILE: &str = "knowledge.json.lock";
const REFRESH_TOKEN_ARG: &str = "--refresh-knowledge-token";
const REFRESH_LOCK_FILE: &str = "knowledge-refresh.lock";
const REFRESH_LOCK_WAIT: Duration = Duration::from_secs(30);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
const LOGOUT_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_RESPONSE_BYTES: usize = 8 * 1024 * 1024;
const MAX_ERROR_CHARS: usize = 300;

const MSG_NOT_LOGGED_IN: &str = "尚未登录知识库账号，请点击右上角设置进行配置";
const MSG_SESSION_EXPIRED: &str = "知识库登录已过期，请点击右上角设置重新登录";
const MSG_REFRESH_UNAVAILABLE: &str =
    "知识库登录凭证已失效且自动续期暂时失败，请稍后重试或重新登录";
const MSG_ORIGIN_MISMATCH: &str = "知识库服务地址与登录时不一致，请点击右上角设置重新登录";

/// 账号状态代次锁：登录、退出与令牌刷新共用同一临界区，防止过期刷新写回旧账号令牌。
static AUTH_EPOCH: Mutex<u64> = Mutex::new(0);

/// 进程内令牌刷新单飞：并发 401 只有一个请求真正调用刷新接口，其余等它结束后重读保险库。
static REFRESH_GATE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn lock_auth_epoch() -> std::sync::MutexGuard<'static, u64> {
    AUTH_EPOCH.lock().unwrap_or_else(|e| e.into_inner())
}

pub(crate) fn config_file_path(app_dir: &Path) -> PathBuf {
    app_dir.join(CONFIG_FILE)
}

pub(crate) fn has_refresh_token_arg<I>(args: I) -> bool
where
    I: IntoIterator,
    I::Item: Into<std::ffi::OsString>,
{
    args.into_iter().any(|a| a.into() == REFRESH_TOKEN_ARG)
}

/// `--refresh-knowledge-token <旧令牌 SHA-256 十六进制>`：调用方用来告知自己手里的过期令牌，
/// 保险库里的令牌已不是它时直接返回新令牌，不再重复刷新。只接受 64 位小写十六进制，其余忽略。
fn refresh_stale_fingerprint_arg<I>(args: I) -> Option<String>
where
    I: IntoIterator,
    I::Item: Into<std::ffi::OsString>,
{
    let mut it = args.into_iter().map(Into::into);
    it.by_ref().find(|a| a == REFRESH_TOKEN_ARG)?;
    let next = it.next()?.to_string_lossy().into_owned();
    (next.len() == 64
        && next
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
    .then_some(next)
}

/// 令牌指纹（SHA-256 十六进制），用于跨进程比较「是不是同一个令牌」而不传递令牌本身。
pub(crate) fn token_fingerprint(token: &str) -> String {
    let digest = Sha256::digest(token.trim().as_bytes());
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

fn env_base_url() -> Option<String> {
    std::env::var(BASE_URL_ENV)
        .ok()
        .and_then(|v| validate_base_url(&v).ok())
}

/// 落盘在 `users/<SID>/app/knowledge.json` 的非敏感配置（绝不存密码与令牌）。
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct KnowledgeConfig {
    /// 登录时生效的服务根地址（默认地址也显式写入）；primus-knowledge 扩展只读这里。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    base_url: Option<String>,
    /// 当前令牌签发方 origin 的镜像（权威值在保险库 `account:token-origin`），供扩展发请求前比对。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    token_origin: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    email: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    username: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    tenant_name: Option<String>,
    /// 刷新令牌被服务端拒绝或续期后仍 401：需要用户重新登录。
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    needs_relogin: bool,
}

/// 返回给前端的知识库账号状态（绝不含密码与令牌）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KnowledgeAuthStatus {
    pub logged_in: bool,
    pub base_url: String,
    pub default_base_url: String,
    /// 当前生效地址是明文 http（只有本机 / 内网地址允许），前端可据此提示。
    pub insecure: bool,
    /// 已登录但凭证失效（刷新被拒、续期后仍 401，或服务地址与令牌签发方不一致），需要重新登录。
    pub needs_relogin: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tenant_name: Option<String>,
}

/// 前端提交的知识库账号登录参数（密码仅用于本次登录请求，不落盘）。
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KnowledgeLoginInput {
    pub email: String,
    pub password: String,
    /// 显式传入的服务地址（传默认地址即恢复默认）；不传或为空时沿用当前生效地址。
    #[serde(default)]
    pub base_url: Option<String>,
}

impl std::fmt::Debug for KnowledgeLoginInput {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("KnowledgeLoginInput")
            .field("email", &self.email)
            .field("password", &"<redacted>")
            .field("base_url", &self.base_url)
            .finish()
    }
}

fn load_config(app_dir: &Path) -> KnowledgeConfig {
    let Ok(bytes) = fs::read(config_file_path(app_dir)) else {
        return KnowledgeConfig::default();
    };
    serde_json::from_slice(&bytes).unwrap_or_default()
}

fn save_config(app_dir: &Path, cfg: &KnowledgeConfig) -> Result<(), String> {
    fs::create_dir_all(app_dir).map_err(|e| format!("创建配置目录失败：{e}"))?;
    let path = config_file_path(app_dir);
    let tmp = app_dir.join(format!("{CONFIG_FILE}.{}.tmp", std::process::id()));
    let bytes = serde_json::to_vec_pretty(cfg).map_err(|e| format!("序列化知识库配置失败：{e}"))?;
    let res = (|| -> std::io::Result<()> {
        let mut f = fs::File::create(&tmp)?;
        f.write_all(&bytes)?;
        f.sync_all()?;
        drop(f);
        fs::rename(&tmp, &path)
    })();
    if let Err(e) = res {
        let _ = fs::remove_file(&tmp);
        return Err(format!("保存知识库配置失败：{e}"));
    }
    Ok(())
}

/// 在跨进程文件锁内读改写 `knowledge.json`（薄壳与刷新子进程都可能写 `needsRelogin`）。
fn update_config(app_dir: &Path, f: impl FnOnce(&mut KnowledgeConfig)) -> Result<(), String> {
    fs::create_dir_all(app_dir).map_err(|e| format!("创建配置目录失败：{e}"))?;
    let lock = vault::open_lock_file(&app_dir.join(CONFIG_LOCK_FILE))
        .and_then(|l| l.lock().map(|()| l))
        .map_err(|e| format!("锁定知识库配置失败：{e}"))?;
    let mut cfg = load_config(app_dir);
    let before = cfg.clone();
    f(&mut cfg);
    let res = if cfg == before {
        Ok(())
    } else {
        save_config(app_dir, &cfg)
    };
    drop(lock);
    res
}

fn mark_needs_relogin(app_dir: Option<&Path>) {
    if let Some(dir) = app_dir {
        let _ = update_config(dir, |cfg| cfg.needs_relogin = true);
    }
}

/// 本机回环、RFC 1918 私网、链路本地（IPv4 `169.254/16`、IPv6 `fe80::/10`）、IPv6 唯一本地（`fc00::/7`）
/// 与 `localhost`：只有这些地址允许明文 http。
pub(crate) fn is_local_network_host(host: &str) -> bool {
    let h = host.trim_start_matches('[').trim_end_matches(']');
    if h.eq_ignore_ascii_case("localhost") {
        return true;
    }
    let v4_local =
        |v4: std::net::Ipv4Addr| v4.is_loopback() || v4.is_private() || v4.is_link_local();
    match h.parse::<IpAddr>() {
        Ok(IpAddr::V4(v4)) => v4_local(v4),
        Ok(IpAddr::V6(v6)) => {
            let first = v6.segments()[0];
            v6.is_loopback()
                || (first & 0xfe00) == 0xfc00
                || (first & 0xffc0) == 0xfe80
                || v6.to_ipv4_mapped().is_some_and(v4_local)
        }
        Err(_) => false,
    }
}

/// 校验并规范化知识库服务根地址：仅允许 https，或本机 / 内网地址的 http；不允许携带用户名、密码、查询与片段。
pub(crate) fn validate_base_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err("知识库服务地址不能为空".into());
    }
    let parsed = reqwest::Url::parse(trimmed).map_err(|_| "知识库服务地址无效".to_owned())?;
    let Some(host) = parsed.host_str() else {
        return Err("知识库服务地址仅支持标准 http / https 根地址".into());
    };
    if !matches!(parsed.scheme(), "http" | "https")
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err("知识库服务地址仅支持标准 http / https 根地址".into());
    }
    if parsed.scheme() == "http" && !is_local_network_host(host) {
        return Err("公网知识库服务地址必须使用 https（仅本机与内网地址允许 http）".into());
    }
    Ok(trimmed.to_owned())
}

/// 地址的 origin（`scheme://host[:port]`，与浏览器 / WHATWG URL 的序列化一致）。
pub(crate) fn origin_of(url: &str) -> Option<String> {
    let origin = reqwest::Url::parse(url).ok()?.origin();
    origin.is_tuple().then(|| origin.ascii_serialization())
}

fn is_insecure_url(url: &str) -> bool {
    reqwest::Url::parse(url).is_ok_and(|u| u.scheme() == "http")
}

/// 登录时落盘的服务根地址（不认环境变量）：用户保存配置 > 默认地址。
pub(crate) fn saved_base_url(app_dir: &Path) -> String {
    load_config(app_dir)
        .base_url
        .as_deref()
        .and_then(|v| validate_base_url(v).ok())
        .unwrap_or_else(|| DEFAULT_BASE_URL.to_owned())
}

/// 薄壳当前生效的知识库服务根地址（不带末尾 `/`）：环境变量 > 登录时落盘地址 > 默认地址。
pub(crate) fn effective_base_url(app_dir: &Path) -> String {
    env_base_url().unwrap_or_else(|| saved_base_url(app_dir))
}

/// 当前是否开启请求头鉴权（严格解析：只认 `1` / `true` / `0` / `false`，其余按默认开启）。
pub(crate) fn auth_enabled() -> bool {
    parse_auth_flag(std::env::var(AUTH_ENABLED_ENV).ok().as_deref())
}

fn parse_auth_flag(raw: Option<&str>) -> bool {
    match raw.map(str::trim) {
        Some("1") | Some("true") => true,
        Some("0") | Some("false") => false,
        _ => KNOWLEDGE_AUTH_ENABLED,
    }
}

/// 校验前端或调用方传入的相对路径：仅允许 `/api/v1` 命名空间，禁止路径穿越、反斜杠与片段。
pub(crate) fn validate_api_path(path: &str) -> Result<&str, String> {
    let trimmed = path.trim();
    if !(trimmed == "/api/v1" || trimmed.starts_with("/api/v1/")) {
        return Err("知识库请求路径必须以 /api/v1/ 开头".into());
    }
    if trimmed.contains(['\\', '#']) || trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err("知识库请求路径包含非法字符".into());
    }
    let route_part = trimmed.split('?').next().unwrap_or(trimmed);
    let lower = route_part.to_ascii_lowercase();
    if lower.contains("%2e")
        || lower.contains("%2f")
        || lower.contains("%5c")
        || lower.contains("%00")
        || route_part.split('/').any(|seg| seg == "." || seg == "..")
    {
        return Err("知识库请求路径不允许包含相对路径段".into());
    }
    Ok(trimmed)
}

/// 知识库界面（`knowledge_request`）可调用的路由白名单，与 `features/knowledge` 里的实际调用一一对应：
/// 列表 / 新建 / 删除 / 置顶知识库、分页列文档、分页读分块、列模型。查询串只允许出现在 GET 上。
/// `/api/v1/auth/*`（登录、刷新、退出由薄壳自己调）与租户等其他接口一律拒绝。
pub(crate) fn validate_frontend_route(method: &Method, path: &str) -> Result<(), String> {
    let (route, query) = match path.split_once('?') {
        Some((r, q)) => (r, Some(q)),
        None => (path, None),
    };
    let denied = || format!("知识库界面不允许调用该接口：{} {route}", method.as_str());
    let rest = route.strip_prefix("/api/v1/").ok_or_else(denied)?;
    let segs: Vec<&str> = rest.split('/').collect();
    if segs.iter().any(|s| s.is_empty()) {
        return Err(denied());
    }
    let allowed = matches!(
        (method.as_str(), segs.as_slice()),
        ("GET" | "POST", ["knowledge-bases"])
            | ("GET" | "DELETE", ["knowledge-bases", _])
            | ("PUT", ["knowledge-bases", _, "pin"])
            | ("GET", ["knowledge-bases", _, "knowledge"])
            | ("GET", ["chunks", _])
            | ("GET", ["models"])
    );
    if !allowed || (query.is_some() && *method != Method::GET) {
        return Err(denied());
    }
    Ok(())
}

fn parse_method(method: &str) -> Result<Method, String> {
    match method.trim().to_ascii_uppercase().as_str() {
        "GET" => Ok(Method::GET),
        "POST" => Ok(Method::POST),
        "PUT" => Ok(Method::PUT),
        "DELETE" => Ok(Method::DELETE),
        _ => Err(format!(
            "不支持的请求方法：{}",
            truncate_chars(method, MAX_ERROR_CHARS)
        )),
    }
}

fn truncate_chars(s: &str, max: usize) -> String {
    let mut out: String = s.chars().take(max).collect();
    if s.chars().nth(max).is_some() {
        out.push('…');
    }
    out
}

fn extract_error_message(status: reqwest::StatusCode, bytes: &[u8]) -> String {
    if let Ok(json) = serde_json::from_slice::<serde_json::Value>(bytes)
        && let Some(msg) = json
            .pointer("/error/message")
            .and_then(serde_json::Value::as_str)
            .or_else(|| json.get("error").and_then(serde_json::Value::as_str))
            .or_else(|| json.get("message").and_then(serde_json::Value::as_str))
            .map(str::trim)
            .filter(|s| !s.is_empty())
    {
        return truncate_chars(msg, MAX_ERROR_CHARS);
    }
    format!("知识库服务请求失败（HTTP {}）", status.as_u16())
}

fn http_client() -> Result<&'static reqwest::Client, String> {
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }

    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .user_agent(concat!("Primus/", env!("CARGO_PKG_VERSION")))
                .timeout(REQUEST_TIMEOUT)
                // JSON API 不跟随重定向，防止跨源重定向泄露 Authorization / X-API-Key 请求头
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .map_err(|e| format!("初始化网络客户端失败：{e}"))
        })
        .as_ref()
        .map_err(Clone::clone)
}

fn non_empty_str(val: Option<&serde_json::Value>) -> Option<&str> {
    val.and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn first_str(json: &serde_json::Value, pointers: &[&str]) -> Option<String> {
    pointers
        .iter()
        .find_map(|p| non_empty_str(json.pointer(p)))
        .map(ToOwned::to_owned)
}

fn attach_token(req: reqwest::RequestBuilder, token: &str) -> reqwest::RequestBuilder {
    if token.starts_with("sk-") {
        req.header("X-API-Key", token)
    } else {
        req.header(AUTHORIZATION, format!("Bearer {token}"))
    }
}

/// 保险库里的访问令牌及其签发方 origin。
#[derive(Clone, PartialEq, Eq)]
struct Credentials {
    token: String,
    origin: String,
}

impl std::fmt::Debug for Credentials {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Credentials")
            .field("token", &"<redacted>")
            .field("origin", &self.origin)
            .finish()
    }
}

/// 读取访问令牌与签发 origin（同一把共享锁内）。旧版本登录的令牌没有记录 origin 时，
/// 按登录时落盘地址的 origin（`fallback_origin`）处理；两者都没有视为凭证不可用。
fn load_credentials(
    vault_dir: &Path,
    fallback_origin: Option<&str>,
) -> Result<Option<Credentials>, String> {
    let [token, origin] = Vault::new(vault_dir)
        .get_many([vault::ACCOUNT_TOKEN_ID, vault::ACCOUNT_TOKEN_ORIGIN_ID])
        .map_err(|e| format!("读取鉴权凭证失败：{e}"))?;
    let Some(token) = token.map(|t| t.trim().to_owned()).filter(|t| !t.is_empty()) else {
        return Ok(None);
    };
    let origin = origin
        .map(|o| o.trim().to_owned())
        .filter(|o| !o.is_empty())
        .or_else(|| fallback_origin.map(ToOwned::to_owned))
        .ok_or_else(|| MSG_ORIGIN_MISMATCH.to_owned())?;
    Ok(Some(Credentials { token, origin }))
}

async fn send_json_once(
    upstream_base: &str,
    method: Method,
    clean_path: &str,
    token: Option<&Credentials>,
    body: Option<&serde_json::Value>,
    timeout_override: Option<Duration>,
) -> Result<(reqwest::StatusCode, Vec<u8>), String> {
    let full = format!("{}{clean_path}", upstream_base.trim_end_matches('/'));
    let target_url = reqwest::Url::parse(&full).map_err(|_| "知识库服务地址无效".to_owned())?;
    if !matches!(target_url.scheme(), "http" | "https")
        || !target_url.username().is_empty()
        || target_url.password().is_some()
    {
        return Err("知识库服务地址不受支持".into());
    }
    // 令牌只发往签发它的 origin：地址被改动（配置、环境变量）时宁可失败也不把令牌带到别处
    if let Some(cred) = token
        && target_url.origin().ascii_serialization() != cred.origin
    {
        return Err(MSG_ORIGIN_MISMATCH.into());
    }

    let client = http_client()?;
    let mut req = client
        .request(method, target_url)
        .header(ACCEPT, "application/json");
    if let Some(timeout) = timeout_override {
        req = req.timeout(timeout);
    }
    if let Some(cred) = token {
        req = attach_token(req, &cred.token);
    }
    if let Some(payload) = body {
        let encoded = serde_json::to_vec(payload).map_err(|e| format!("序列化请求体失败：{e}"))?;
        req = req.header(CONTENT_TYPE, "application/json").body(encoded);
    }

    let resp = req
        .send()
        .await
        .map_err(|e| format!("无法连接知识库服务：{e}"))?;
    let status = resp.status();
    if resp
        .content_length()
        .is_some_and(|len| len > MAX_RESPONSE_BYTES as u64)
    {
        return Err("知识库响应内容过大".into());
    }

    let mut bytes = Vec::new();
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| format!("读取知识库响应失败：{e}"))?;
        if bytes.len() + chunk.len() > MAX_RESPONSE_BYTES {
            return Err("知识库响应内容过大".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok((status, bytes))
}

fn decode_json_response(
    status: reqwest::StatusCode,
    bytes: &[u8],
) -> Result<serde_json::Value, String> {
    if !status.is_success() {
        return Err(extract_error_message(status, bytes));
    }
    if bytes.is_empty() {
        return Ok(serde_json::Value::Null);
    }
    serde_json::from_slice(bytes).map_err(|_| "知识库服务返回的不是有效 JSON".into())
}

/// 一次令牌刷新的结果。
#[derive(Debug)]
enum RefreshOutcome {
    /// 拿到可用的新访问令牌（自己刷新的，或别的请求 / 进程已经换好的）。
    Refreshed(Credentials),
    /// 没有刷新令牌，或刷新令牌被服务端拒绝：需要重新登录。
    Rejected,
    /// 目标地址与令牌签发 origin 不一致，未发送刷新令牌。
    OriginMismatch,
    /// 网络错误、锁等待超时、期间账号已切换等暂时性失败。
    Unavailable,
}

async fn acquire_refresh_lock(vault: &Vault) -> Option<fs::File> {
    let deadline = Instant::now() + REFRESH_LOCK_WAIT;
    loop {
        match vault.try_lock_aux(REFRESH_LOCK_FILE) {
            Ok(Some(lock)) => return Some(lock),
            Ok(None) if Instant::now() < deadline => {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            _ => return None,
        }
    }
}

/// 保险库里的令牌已不是 `stale_fp` 指向的那个时返回当前凭证（别人已经刷新过）。
fn replaced_credentials(
    vault_dir: &Path,
    fallback_origin: Option<&str>,
    stale_fp: Option<&str>,
) -> Option<Credentials> {
    let stale_fp = stale_fp?;
    load_credentials(vault_dir, fallback_origin)
        .ok()
        .flatten()
        .filter(|c| token_fingerprint(&c.token) != stale_fp)
}

/// 刷新访问令牌：进程内单飞 + 跨进程文件锁；拿到锁后先重读保险库，令牌已换新就直接返回；
/// 刷新失败后再重读一次，期间若被别人更新也用新令牌。刷新令牌只发往令牌签发 origin。
async fn refresh_access_token(
    upstream_base: &str,
    vault_dir: &Path,
    fallback_origin: Option<&str>,
    stale_fp: Option<&str>,
) -> RefreshOutcome {
    let _gate = REFRESH_GATE.lock().await;
    let vault = Vault::new(vault_dir);
    let Some(_file_lock) = acquire_refresh_lock(&vault).await else {
        return replaced_credentials(vault_dir, fallback_origin, stale_fp)
            .map_or(RefreshOutcome::Unavailable, RefreshOutcome::Refreshed);
    };
    if let Some(current) = replaced_credentials(vault_dir, fallback_origin, stale_fp) {
        return RefreshOutcome::Refreshed(current);
    }

    let (start_epoch, creds, refresh) = {
        let epoch = lock_auth_epoch();
        let creds = match load_credentials(vault_dir, fallback_origin) {
            Ok(Some(c)) => c,
            Ok(None) => return RefreshOutcome::Rejected,
            Err(_) => return RefreshOutcome::Unavailable,
        };
        let refresh = match vault.get(vault::ACCOUNT_REFRESH_TOKEN_ID) {
            Ok(Some(r)) if !r.trim().is_empty() => r.trim().to_owned(),
            Ok(_) => return RefreshOutcome::Rejected,
            Err(_) => return RefreshOutcome::Unavailable,
        };
        (*epoch, creds, refresh)
    };
    if origin_of(upstream_base).as_deref() != Some(creds.origin.as_str()) {
        return RefreshOutcome::OriginMismatch;
    }

    let fallback_after_failure = |outcome: RefreshOutcome| {
        replaced_credentials(
            vault_dir,
            fallback_origin,
            Some(&token_fingerprint(&creds.token)),
        )
        .map_or(outcome, RefreshOutcome::Refreshed)
    };

    let payload = serde_json::json!({ "refreshToken": refresh });
    let (status, bytes) = match send_json_once(
        upstream_base,
        Method::POST,
        "/api/v1/auth/refresh",
        None,
        Some(&payload),
        None,
    )
    .await
    {
        Ok(v) => v,
        Err(_) => return fallback_after_failure(RefreshOutcome::Unavailable),
    };
    if matches!(status.as_u16(), 400 | 401 | 403) {
        return fallback_after_failure(RefreshOutcome::Rejected);
    }
    let Ok(json) = decode_json_response(status, &bytes) else {
        return fallback_after_failure(RefreshOutcome::Unavailable);
    };
    if json.get("success").and_then(serde_json::Value::as_bool) == Some(false) {
        return fallback_after_failure(RefreshOutcome::Rejected);
    }
    let Some(new_token) = first_str(
        &json,
        &[
            "/access_token",
            "/token",
            "/data/access_token",
            "/data/token",
        ],
    ) else {
        return fallback_after_failure(RefreshOutcome::Unavailable);
    };
    let new_refresh = first_str(
        &json,
        &[
            "/refresh_token",
            "/refreshToken",
            "/data/refresh_token",
            "/data/refreshToken",
        ],
    );

    let written = {
        let epoch = lock_auth_epoch();
        if *epoch != start_epoch {
            // 期间本进程发生了登录 / 退出：不把旧账号的刷新结果写回
            return RefreshOutcome::Unavailable;
        }
        vault.update(|secrets| {
            // 期间其他进程换了账号或令牌：放弃写入
            if secrets.get(vault::ACCOUNT_TOKEN_ID).map(|t| t.trim()) != Some(creds.token.as_str())
            {
                return Ok(false);
            }
            secrets.insert(vault::ACCOUNT_TOKEN_ID.to_owned(), new_token.clone());
            if let Some(next) = &new_refresh {
                secrets.insert(vault::ACCOUNT_REFRESH_TOKEN_ID.to_owned(), next.clone());
            }
            secrets
                .entry(vault::ACCOUNT_TOKEN_ORIGIN_ID.to_owned())
                .or_insert_with(|| creds.origin.clone());
            Ok(true)
        })
    };
    match written {
        Ok(true) => RefreshOutcome::Refreshed(Credentials {
            token: new_token,
            origin: creds.origin.clone(),
        }),
        _ => fallback_after_failure(RefreshOutcome::Unavailable),
    }
}

/// Core 扩展遇到 401 时的受控令牌刷新入口（`Primus.exe --refresh-knowledge-token [<旧令牌指纹>]`）：
/// 仅限本 App 的 Core 作业内调用，不创建窗口、不暴露刷新令牌，成功时把新访问令牌写到 stdout。
/// 只用登录时落盘的服务地址，不认任何环境变量覆盖（该进程的环境变量可被模型经命令注入）。
pub(crate) fn run_refresh_token_mode() -> vault::SecretExit {
    let user_dir = match vault::verify_core_job_user_dir() {
        Ok(dir) => dir,
        Err(code) => return code,
    };
    let app_dir = user_dir.join("app");
    let vault_dir = user_dir.join("vault");
    let base = saved_base_url(&app_dir);
    let fallback_origin = origin_of(&base);
    let stale_fp = refresh_stale_fingerprint_arg(std::env::args_os().skip(1));
    let Ok(rt) = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    else {
        return vault::SecretExit::Failed;
    };
    let outcome = rt.block_on(refresh_access_token(
        &base,
        &vault_dir,
        fallback_origin.as_deref(),
        stale_fp.as_deref(),
    ));
    let creds = match outcome {
        RefreshOutcome::Refreshed(c) => c,
        RefreshOutcome::Rejected => {
            mark_needs_relogin(Some(&app_dir));
            return vault::SecretExit::NotFound;
        }
        RefreshOutcome::OriginMismatch => return vault::SecretExit::Denied,
        RefreshOutcome::Unavailable => return vault::SecretExit::Failed,
    };
    let mut out = std::io::stdout().lock();
    if out
        .write_all(creds.token.as_bytes())
        .and_then(|()| out.flush())
        .is_err()
    {
        return vault::SecretExit::Failed;
    }
    vault::SecretExit::Ok
}

/// 知识库界面（`knowledge_request`）入口：在通用路径校验之外再按路由白名单放行。
pub(crate) async fn request(
    paths: &DataPaths,
    method: &str,
    path: &str,
    body: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let http_method = parse_method(method)?;
    let clean_path = validate_api_path(path)?;
    validate_frontend_route(&http_method, clean_path)?;
    let app_dir = paths.app_dir();
    let base = effective_base_url(&app_dir);
    request_with(
        &base,
        auth_enabled(),
        &paths.vault_dir(),
        Some(&app_dir),
        method,
        path,
        body,
    )
    .await
}

pub(crate) async fn request_with(
    upstream_base: &str,
    require_auth: bool,
    vault_dir: &Path,
    app_dir: Option<&Path>,
    method: &str,
    path: &str,
    body: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let http_method = parse_method(method)?;
    let clean_path = validate_api_path(path)?;
    let fallback_origin = app_dir.and_then(|d| origin_of(&saved_base_url(d)));

    let creds = if require_auth {
        Some(
            load_credentials(vault_dir, fallback_origin.as_deref())?
                .ok_or_else(|| MSG_NOT_LOGGED_IN.to_owned())?,
        )
    } else {
        None
    };

    let (status, bytes) = send_json_once(
        upstream_base,
        http_method.clone(),
        clean_path,
        creds.as_ref(),
        body.as_ref(),
        None,
    )
    .await?;

    let Some(creds) = creds else {
        return decode_json_response(status, &bytes);
    };
    if status != reqwest::StatusCode::UNAUTHORIZED || clean_path.starts_with("/api/v1/auth/") {
        return decode_json_response(status, &bytes);
    }

    let stale_fp = token_fingerprint(&creds.token);
    match refresh_access_token(
        upstream_base,
        vault_dir,
        fallback_origin.as_deref(),
        Some(&stale_fp),
    )
    .await
    {
        RefreshOutcome::Refreshed(fresh) => {
            let (retry_status, retry_bytes) = send_json_once(
                upstream_base,
                http_method,
                clean_path,
                Some(&fresh),
                body.as_ref(),
                None,
            )
            .await?;
            if retry_status == reqwest::StatusCode::UNAUTHORIZED {
                mark_needs_relogin(app_dir);
                return Err(MSG_SESSION_EXPIRED.into());
            }
            decode_json_response(retry_status, &retry_bytes)
        }
        RefreshOutcome::Rejected => {
            mark_needs_relogin(app_dir);
            Err(MSG_SESSION_EXPIRED.into())
        }
        RefreshOutcome::OriginMismatch => Err(MSG_ORIGIN_MISMATCH.into()),
        RefreshOutcome::Unavailable => Err(MSG_REFRESH_UNAVAILABLE.into()),
    }
}

/// 查询当前知识库账号连接状态（绝不返回密码与令牌）。
pub(crate) fn auth_status(paths: &DataPaths) -> KnowledgeAuthStatus {
    auth_status_at(&paths.app_dir(), &paths.vault_dir())
}

fn auth_status_at(app_dir: &Path, vault_dir: &Path) -> KnowledgeAuthStatus {
    let cfg = load_config(app_dir);
    let base_url = effective_base_url(app_dir);
    let fallback_origin = origin_of(&saved_base_url(app_dir));
    let creds = load_credentials(vault_dir, fallback_origin.as_deref())
        .ok()
        .flatten();
    let logged_in = creds.is_some();
    let origin_ok = creds
        .as_ref()
        .is_some_and(|c| origin_of(&base_url).as_deref() == Some(c.origin.as_str()));
    KnowledgeAuthStatus {
        logged_in,
        insecure: is_insecure_url(&base_url),
        needs_relogin: logged_in && (cfg.needs_relogin || !origin_ok),
        base_url,
        default_base_url: DEFAULT_BASE_URL.to_owned(),
        email: if logged_in { cfg.email } else { None },
        username: if logged_in { cfg.username } else { None },
        tenant_name: if logged_in { cfg.tenant_name } else { None },
    }
}

/// 使用 Primind（WeKnora）账号密码登录并把令牌加密写入保险库。
pub(crate) async fn auth_login(
    paths: &DataPaths,
    input: KnowledgeLoginInput,
) -> Result<KnowledgeAuthStatus, String> {
    auth_login_at(&paths.app_dir(), &paths.vault_dir(), input).await
}

async fn auth_login_at(
    app_dir: &Path,
    vault_dir: &Path,
    input: KnowledgeLoginInput,
) -> Result<KnowledgeAuthStatus, String> {
    let email = input.email.trim().to_owned();
    let password = input.password;
    if email.is_empty() {
        return Err("请输入账号邮箱".into());
    }
    if password.is_empty() {
        return Err("请输入密码".into());
    }

    let env_override = env_base_url();
    // 显式传入的地址（包括默认地址，即「恢复默认」）直接生效；不传沿用当前生效地址
    let custom_base = match input.base_url.as_deref().map(str::trim) {
        Some(raw) if !raw.is_empty() => Some(validate_base_url(raw)?),
        _ => None,
    };
    if let (Some(env_url), Some(custom_url)) = (&env_override, &custom_base)
        && env_url != custom_url
    {
        return Err(format!(
            "当前已由环境变量 {BASE_URL_ENV} 固定知识库地址（{env_url}），无法切换到其他地址"
        ));
    }
    let target_base = validate_base_url(
        &env_override
            .or(custom_base)
            .unwrap_or_else(|| effective_base_url(app_dir)),
    )?;
    let target_origin = origin_of(&target_base).ok_or_else(|| "知识库服务地址无效".to_owned())?;

    let payload = serde_json::json!({
        "email": email,
        "password": password,
    });
    let (status, bytes) = send_json_once(
        &target_base,
        Method::POST,
        "/api/v1/auth/login",
        None,
        Some(&payload),
        None,
    )
    .await?;
    let json = decode_json_response(status, &bytes)?;

    if json.get("success").and_then(serde_json::Value::as_bool) == Some(false) {
        return Err(extract_error_message(status, &bytes));
    }

    let token = first_str(
        &json,
        &[
            "/token",
            "/access_token",
            "/data/token",
            "/data/access_token",
        ],
    )
    .ok_or_else(|| "登录成功但服务端未返回访问令牌".to_owned())?;
    let refresh_token = first_str(
        &json,
        &[
            "/refresh_token",
            "/refreshToken",
            "/data/refresh_token",
            "/data/refreshToken",
        ],
    );

    let mut username = first_str(
        &json,
        &[
            "/user/username",
            "/user/name",
            "/data/user/username",
            "/data/user/name",
        ],
    );
    let mut tenant_name = first_str(
        &json,
        &[
            "/active_tenant/name",
            "/tenant/name",
            "/data/active_tenant/name",
            "/data/tenant/name",
        ],
    );
    let resolved_email = first_str(&json, &["/user/email", "/data/user/email"]).unwrap_or(email);
    let creds = Credentials {
        token: token.clone(),
        origin: target_origin.clone(),
    };

    // 若登录响应未附带完整用户或租户名，顺手查一次 /api/v1/auth/me 补齐（失败不阻塞登录）
    if (username.is_none() || tenant_name.is_none())
        && let Ok((me_status, me_bytes)) = send_json_once(
            &target_base,
            Method::GET,
            "/api/v1/auth/me",
            Some(&creds),
            None,
            Some(LOGOUT_TIMEOUT),
        )
        .await
        && let Ok(me_json) = decode_json_response(me_status, &me_bytes)
    {
        if username.is_none() {
            username = first_str(
                &me_json,
                &[
                    "/data/user/username",
                    "/data/user/name",
                    "/user/username",
                    "/user/name",
                ],
            );
        }
        if tenant_name.is_none() {
            tenant_name = first_str(
                &me_json,
                &[
                    "/data/active_tenant/name",
                    "/data/tenant/name",
                    "/active_tenant/name",
                    "/tenant/name",
                ],
            );
        }
    }

    {
        let mut epoch = lock_auth_epoch();
        *epoch = epoch.wrapping_add(1);
        let vault = Vault::new(vault_dir);
        let ids = [
            vault::ACCOUNT_TOKEN_ID,
            vault::ACCOUNT_REFRESH_TOKEN_ID,
            vault::ACCOUNT_TOKEN_ORIGIN_ID,
        ];
        // 令牌、刷新令牌与签发 origin 在同一把保险库锁内一起写入
        let previous = vault
            .update(|secrets| {
                let prev = ids.map(|id| secrets.get(id).cloned());
                secrets.insert(vault::ACCOUNT_TOKEN_ID.to_owned(), token.clone());
                match &refresh_token {
                    Some(r) => {
                        secrets.insert(vault::ACCOUNT_REFRESH_TOKEN_ID.to_owned(), r.clone());
                    }
                    None => {
                        secrets.remove(vault::ACCOUNT_REFRESH_TOKEN_ID);
                    }
                }
                secrets.insert(
                    vault::ACCOUNT_TOKEN_ORIGIN_ID.to_owned(),
                    target_origin.clone(),
                );
                Ok(prev)
            })
            .map_err(|e| format!("保存知识库凭证失败：{e}"))?;
        let saved = update_config(app_dir, |cfg| {
            cfg.base_url = Some(target_base.clone());
            cfg.token_origin = Some(target_origin.clone());
            cfg.email = Some(resolved_email);
            cfg.username = username;
            cfg.tenant_name = tenant_name;
            cfg.needs_relogin = false;
        });
        if let Err(e) = saved {
            let _ = vault.update(|secrets| {
                for (id, prev) in ids.iter().zip(previous) {
                    match prev {
                        Some(v) => secrets.insert((*id).to_owned(), v),
                        None => secrets.remove(*id),
                    };
                }
                Ok(())
            });
            return Err(e);
        }
    }

    Ok(auth_status_at(app_dir, vault_dir))
}

/// 退出知识库账号并从保险库清除令牌。
pub(crate) async fn auth_logout(paths: &DataPaths) -> Result<KnowledgeAuthStatus, String> {
    auth_logout_at(&paths.app_dir(), &paths.vault_dir()).await
}

async fn auth_logout_at(app_dir: &Path, vault_dir: &Path) -> Result<KnowledgeAuthStatus, String> {
    let vault = Vault::new(vault_dir);
    let base = effective_base_url(app_dir);
    let fallback_origin = origin_of(&saved_base_url(app_dir));
    if let Ok(Some(creds)) = load_credentials(vault_dir, fallback_origin.as_deref()) {
        // 尽量让服务端同时作废刷新令牌（接口不认该字段时忽略）；失败不阻塞本地退出
        let refresh = vault
            .get(vault::ACCOUNT_REFRESH_TOKEN_ID)
            .ok()
            .flatten()
            .map(|r| r.trim().to_owned())
            .filter(|r| !r.is_empty());
        let body = match &refresh {
            Some(r) => serde_json::json!({ "refresh_token": r, "refreshToken": r }),
            None => serde_json::json!({}),
        };
        let _ = send_json_once(
            &base,
            Method::POST,
            "/api/v1/auth/logout",
            Some(&creds),
            Some(&body),
            Some(LOGOUT_TIMEOUT),
        )
        .await;
    }

    {
        let mut epoch = lock_auth_epoch();
        *epoch = epoch.wrapping_add(1);
        vault
            .update(|secrets| {
                secrets.remove(vault::ACCOUNT_TOKEN_ID);
                secrets.remove(vault::ACCOUNT_REFRESH_TOKEN_ID);
                secrets.remove(vault::ACCOUNT_TOKEN_ORIGIN_ID);
                Ok(())
            })
            .map_err(|e| format!("清除知识库凭证失败：{e}"))?;
        update_config(app_dir, |cfg| {
            cfg.token_origin = None;
            cfg.email = None;
            cfg.username = None;
            cfg.tenant_name = None;
            cfg.needs_relogin = false;
        })?;
    }

    Ok(auth_status_at(app_dir, vault_dir))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::supervisor::tests::TempDir;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    /// 涉及令牌刷新 / 登录 / 退出的用例共用全局代次锁与刷新单飞锁，串行执行避免互相干扰
    static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    async fn read_http_request(stream: &mut TcpStream) -> String {
        let mut buf = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            let n = stream.read(&mut chunk).await.unwrap();
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&chunk[..n]);
            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                let head = String::from_utf8_lossy(&buf[..pos]).to_ascii_lowercase();
                let len = head
                    .lines()
                    .find_map(|l| l.strip_prefix("content-length:"))
                    .and_then(|v| v.trim().parse::<usize>().ok())
                    .unwrap_or(0);
                if buf.len() >= pos + 4 + len {
                    break;
                }
            }
        }
        String::from_utf8_lossy(&buf).into_owned()
    }

    async fn write_json(stream: &mut TcpStream, status_line: &str, body: &str) {
        let reply = format!(
            "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        stream.write_all(reply.as_bytes()).await.unwrap();
    }

    async fn spawn_one_shot_server(
        status_line: &'static str,
        response_body: &'static str,
    ) -> (String, tokio::task::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let req = read_http_request(&mut stream).await;
            write_json(&mut stream, status_line, response_body).await;
            req
        });
        (format!("http://{addr}"), handle)
    }

    async fn spawn_sequence_server(
        responses: Vec<(&'static str, &'static str)>,
    ) -> (String, tokio::task::JoinHandle<Vec<String>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            let mut requests = Vec::new();
            for (status_line, body) in responses {
                let (mut stream, _) = listener.accept().await.unwrap();
                requests.push(read_http_request(&mut stream).await);
                write_json(&mut stream, status_line, body).await;
            }
            requests
        });
        (format!("http://{addr}"), handle)
    }

    /// 动态服务端：`handler(请求原文) -> (状态行, 响应体)`，每个连接独立处理，可并发。
    async fn spawn_dynamic_server<F>(handler: F) -> String
    where
        F: Fn(String) -> (String, String) + Send + Sync + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handler = Arc::new(handler);
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    return;
                };
                let handler = handler.clone();
                tokio::spawn(async move {
                    let req = read_http_request(&mut stream).await;
                    let is_refresh = req.starts_with("POST /api/v1/auth/refresh ");
                    let (status, body) = handler(req);
                    if is_refresh {
                        // 让刷新请求慢一点，保证并发请求确实撞在一起
                        tokio::time::sleep(Duration::from_millis(150)).await;
                    }
                    write_json(&mut stream, &status, &body).await;
                });
            }
        });
        format!("http://{addr}")
    }

    fn seed_tokens(vault_dir: &Path, token: &str, refresh: Option<&str>, origin: &str) {
        let vault = Vault::new(vault_dir);
        vault.set(vault::ACCOUNT_TOKEN_ID, token).unwrap();
        if let Some(r) = refresh {
            vault.set(vault::ACCOUNT_REFRESH_TOKEN_ID, r).unwrap();
        }
        vault.set(vault::ACCOUNT_TOKEN_ORIGIN_ID, origin).unwrap();
    }

    fn bearer(req: &str) -> Option<String> {
        req.lines()
            .find_map(|l| {
                l.strip_prefix("authorization: Bearer ")
                    .or_else(|| l.strip_prefix("Authorization: Bearer "))
            })
            .map(|t| t.trim().to_owned())
    }

    #[test]
    fn validates_paths_urls_and_defaults() {
        const { assert!(KNOWLEDGE_AUTH_ENABLED) };
        assert!(auth_enabled());
        assert_eq!(
            validate_api_path("/api/v1/knowledge-bases?page=1").unwrap(),
            "/api/v1/knowledge-bases?page=1"
        );
        assert_eq!(
            validate_base_url("http://172.16.16.154:45002/").unwrap(),
            "http://172.16.16.154:45002"
        );
        assert!(
            validate_base_url(DEFAULT_BASE_URL).is_ok(),
            "默认地址必须能通过校验"
        );
        for good in [
            "https://kb.example.com",
            "https://kb.example.com/prefix",
            "http://127.0.0.1:8080",
            "http://localhost:3000",
            "http://10.0.0.8",
            "http://192.168.1.2:45002",
            "http://169.254.10.1",
            "http://[::1]:8080",
            "http://[fd12::1]",
            "http://[fe80::1]",
        ] {
            assert!(validate_base_url(good).is_ok(), "{good}");
        }
        for bad_url in [
            "",
            "ftp://example.com",
            "http://user:pass@example.com",
            "https://kb.example.com?a=1",
            "http://example.com",
            "http://8.8.8.8",
            "http://172.32.0.1",
            "http://[2001:db8::1]",
        ] {
            assert!(validate_base_url(bad_url).is_err(), "{bad_url}");
        }
        assert!(is_insecure_url("http://10.0.0.1") && !is_insecure_url("https://a.example"));
        assert_eq!(
            origin_of("http://10.0.0.1:45002/x").as_deref(),
            Some("http://10.0.0.1:45002")
        );
        assert_eq!(
            origin_of("https://kb.example.com:443/").as_deref(),
            Some("https://kb.example.com")
        );
        for bad in [
            "/api/v2/knowledge-bases",
            "/api/v1/../admin",
            "/api/v1/%2e%2e/admin",
            "/api/v1/a%2fb",
            "/api/v1/a\\b",
            "/api/v1/a#frag",
            "http://evil.com/api/v1/x",
        ] {
            assert!(validate_api_path(bad).is_err(), "{bad}");
        }
        assert!(parse_method("PATCH").is_err());

        // 鉴权开关严格解析，与扩展一致
        assert!(parse_auth_flag(None));
        assert!(parse_auth_flag(Some(" 1 ")) && parse_auth_flag(Some("true")));
        assert!(!parse_auth_flag(Some("0")) && !parse_auth_flag(Some(" false")));
        assert!(parse_auth_flag(Some("FALSE")) && parse_auth_flag(Some("off")));
    }

    #[test]
    fn frontend_route_whitelist_matches_ui_calls() {
        for (m, p) in [
            ("GET", "/api/v1/knowledge-bases"),
            ("POST", "/api/v1/knowledge-bases"),
            ("DELETE", "/api/v1/knowledge-bases/kb-1"),
            ("GET", "/api/v1/knowledge-bases/kb-1"),
            ("PUT", "/api/v1/knowledge-bases/kb-1/pin"),
            (
                "GET",
                "/api/v1/knowledge-bases/kb-1/knowledge?page=1&page_size=50",
            ),
            // 文档弹窗按名称筛选：服务端 keyword 查询参数（前端已 encodeURIComponent）
            (
                "GET",
                "/api/v1/knowledge-bases/kb-%E5%A4%A7/knowledge?page=1&page_size=50&keyword=%E6%8A%A5%E5%91%8A",
            ),
            ("GET", "/api/v1/chunks/doc-1?page=2&page_size=20"),
            ("GET", "/api/v1/models"),
        ] {
            let method = parse_method(m).unwrap();
            assert!(validate_frontend_route(&method, p).is_ok(), "{m} {p}");
        }
        for (m, p) in [
            ("POST", "/api/v1/auth/login"),
            ("POST", "/api/v1/auth/refresh"),
            ("GET", "/api/v1/auth/me"),
            ("GET", "/api/v1/tenants"),
            ("POST", "/api/v1/tenants/1/switch"),
            ("PUT", "/api/v1/knowledge-bases"),
            ("DELETE", "/api/v1/chunks/doc-1"),
            ("POST", "/api/v1/knowledge-bases?x=1"),
            ("GET", "/api/v1/knowledge-bases/"),
            ("GET", "/api/v1/knowledge-bases//knowledge"),
            ("GET", "/api/v1/knowledge-bases/kb-1/knowledge/extra"),
            ("GET", "/api/v1"),
        ] {
            let method = parse_method(m).unwrap();
            assert!(validate_frontend_route(&method, p).is_err(), "{m} {p}");
        }
    }

    #[test]
    fn refresh_arg_and_login_debug_never_leak_secrets() {
        let fp = token_fingerprint("tok");
        assert_eq!(fp.len(), 64);
        assert_eq!(
            refresh_stale_fingerprint_arg(["--refresh-knowledge-token", fp.as_str()]).as_deref(),
            Some(fp.as_str())
        );
        assert_eq!(
            refresh_stale_fingerprint_arg(["--refresh-knowledge-token"]),
            None
        );
        assert_eq!(
            refresh_stale_fingerprint_arg(["--refresh-knowledge-token", "not-a-hash"]),
            None
        );
        assert!(has_refresh_token_arg([
            "--refresh-knowledge-token",
            fp.as_str()
        ]));

        let input = KnowledgeLoginInput {
            email: "u@example.com".into(),
            password: "super-secret-pw".into(),
            base_url: None,
        };
        let dbg = format!("{input:?}");
        assert!(
            !dbg.contains("super-secret-pw") && dbg.contains("<redacted>"),
            "{dbg}"
        );
        let cred = Credentials {
            token: "tok-secret".into(),
            origin: "http://x".into(),
        };
        assert!(!format!("{cred:?}").contains("tok-secret"));
    }

    #[tokio::test]
    async fn forwards_without_auth_when_disabled() {
        let tmp = TempDir::new();
        let (base, server) = spawn_one_shot_server(
            "200 OK",
            r#"{"success":true,"data":[{"id":"kb-1","name":"产品文档"}]}"#,
        )
        .await;

        let res = request_with(
            &base,
            false,
            &tmp.0,
            None,
            "GET",
            "/api/v1/knowledge-bases",
            None,
        )
        .await
        .unwrap();
        let raw_req = server.await.unwrap();
        assert!(raw_req.starts_with("GET /api/v1/knowledge-bases HTTP/1.1\r\n"));
        assert!(!raw_req.to_ascii_lowercase().contains("authorization:"));
        assert!(!raw_req.to_ascii_lowercase().contains("x-api-key:"));
        assert_eq!(res["data"][0]["id"], "kb-1");
    }

    #[tokio::test]
    async fn attaches_auth_header_only_to_token_origin() {
        let tmp = TempDir::new();
        let err = request_with(
            "http://127.0.0.1:9",
            true,
            &tmp.0,
            None,
            "GET",
            "/api/v1/knowledge-bases",
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(err, MSG_NOT_LOGGED_IN);

        let (base, server) = spawn_one_shot_server("200 OK", r#"{"success":true,"data":[]}"#).await;
        seed_tokens(&tmp.0, "jwt-sample-token", None, &origin_of(&base).unwrap());
        let res = request_with(
            &base,
            true,
            &tmp.0,
            None,
            "GET",
            "/api/v1/knowledge-bases",
            None,
        )
        .await
        .unwrap();
        let raw_req = server.await.unwrap();
        assert_eq!(
            bearer(&raw_req).as_deref(),
            Some("jwt-sample-token"),
            "{raw_req}"
        );
        assert_eq!(res["success"], true);

        // 目标地址与令牌签发 origin 不一致：不发出请求、不带令牌，直接报错
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let other = format!("http://{}", listener.local_addr().unwrap());
        let err = request_with(
            &other,
            true,
            &tmp.0,
            None,
            "GET",
            "/api/v1/knowledge-bases",
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(err, MSG_ORIGIN_MISMATCH);
        let accepted = tokio::time::timeout(Duration::from_millis(100), listener.accept()).await;
        assert!(accepted.is_err(), "不应向不一致的 origin 建立连接");
    }

    #[tokio::test]
    async fn legacy_token_without_origin_is_bound_to_saved_base() {
        let tmp = TempDir::new();
        let app_dir = tmp.0.join("app");
        let vault_dir = tmp.0.join("vault");
        let (base, server) = spawn_one_shot_server("200 OK", r#"{"success":true}"#).await;
        save_config(
            &app_dir,
            &KnowledgeConfig {
                base_url: Some(base.clone()),
                ..KnowledgeConfig::default()
            },
        )
        .unwrap();
        Vault::new(&vault_dir)
            .set(vault::ACCOUNT_TOKEN_ID, "legacy-tok")
            .unwrap();
        request_with(
            &base,
            true,
            &vault_dir,
            Some(&app_dir),
            "GET",
            "/api/v1/models",
            None,
        )
        .await
        .unwrap();
        assert_eq!(
            bearer(&server.await.unwrap()).as_deref(),
            Some("legacy-tok")
        );

        // 没有落盘地址时旧令牌按默认地址处理：发往其他地址一律拒绝
        let err = request_with(
            "http://127.0.0.1:9",
            true,
            &vault_dir,
            Some(&tmp.0.join("no-app")),
            "GET",
            "/api/v1/models",
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(err, MSG_ORIGIN_MISMATCH);
    }

    #[tokio::test]
    async fn refreshes_token_and_retries_on_401() {
        let _serial = SERIAL.lock().await;
        let tmp = TempDir::new();
        let (base, server) = spawn_sequence_server(vec![
            (
                "401 Unauthorized",
                r#"{"error":"Unauthorized: token expired"}"#,
            ),
            (
                "200 OK",
                r#"{"success":true,"access_token":"fresh-jwt","refresh_token":"refresh-jwt-2"}"#,
            ),
            ("200 OK", r#"{"success":true,"data":[{"id":"kb-2"}]}"#),
        ])
        .await;
        seed_tokens(
            &tmp.0,
            "expired-jwt",
            Some("refresh-jwt-1"),
            &origin_of(&base).unwrap(),
        );

        let res = request_with(
            &base,
            true,
            &tmp.0,
            None,
            "GET",
            "/api/v1/knowledge-bases",
            None,
        )
        .await
        .unwrap();
        let reqs = server.await.unwrap();
        assert_eq!(reqs.len(), 3);
        assert!(reqs[1].starts_with("POST /api/v1/auth/refresh HTTP/1.1\r\n"));
        assert!(reqs[1].contains("refresh-jwt-1"));
        assert_eq!(bearer(&reqs[2]).as_deref(), Some("fresh-jwt"));
        assert_eq!(res["data"][0]["id"], "kb-2");
        let vault = Vault::new(&tmp.0);
        assert_eq!(
            vault.get(vault::ACCOUNT_TOKEN_ID).unwrap().as_deref(),
            Some("fresh-jwt")
        );
        assert_eq!(
            vault
                .get(vault::ACCOUNT_REFRESH_TOKEN_ID)
                .unwrap()
                .as_deref(),
            Some("refresh-jwt-2")
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn concurrent_401s_refresh_only_once_and_all_use_new_token() {
        let _serial = SERIAL.lock().await;
        let tmp = TempDir::new();
        let refresh_calls = Arc::new(AtomicUsize::new(0));
        let calls = refresh_calls.clone();
        let base = spawn_dynamic_server(move |req| {
            if req.starts_with("POST /api/v1/auth/refresh ") {
                let n = calls.fetch_add(1, Ordering::SeqCst) + 1;
                return (
                    "200 OK".into(),
                    format!(r#"{{"access_token":"fresh-{n}","refresh_token":"ref-{n}"}}"#),
                );
            }
            match bearer(&req).as_deref() {
                Some(t) if t.starts_with("fresh-") => {
                    ("200 OK".into(), format!(r#"{{"used":"{t}"}}"#))
                }
                _ => ("401 Unauthorized".into(), r#"{"error":"expired"}"#.into()),
            }
        })
        .await;
        seed_tokens(&tmp.0, "expired", Some("ref-0"), &origin_of(&base).unwrap());

        let tasks: Vec<_> = (0..6)
            .map(|_| {
                let base = base.clone();
                let dir = tmp.0.clone();
                tokio::spawn(async move {
                    request_with(&base, true, &dir, None, "GET", "/api/v1/models", None).await
                })
            })
            .collect();
        for t in tasks {
            let res = t.await.unwrap().unwrap();
            assert_eq!(
                res["used"], "fresh-1",
                "所有请求都应使用同一次刷新得到的新令牌"
            );
        }
        assert_eq!(
            refresh_calls.load(Ordering::SeqCst),
            1,
            "并发 401 只刷新一次"
        );
    }

    #[tokio::test]
    async fn failed_refresh_reuses_token_updated_by_another_writer() {
        let _serial = SERIAL.lock().await;
        let tmp = TempDir::new();
        let vault_dir = tmp.0.clone();
        let base = spawn_dynamic_server(move |req| {
            if req.starts_with("POST /api/v1/auth/refresh ") {
                // 模拟另一个进程抢先完成了刷新（旧刷新令牌随之作废）
                Vault::new(&vault_dir)
                    .set(vault::ACCOUNT_TOKEN_ID, "other-fresh")
                    .unwrap();
                return (
                    "401 Unauthorized".into(),
                    r#"{"error":"refresh revoked"}"#.into(),
                );
            }
            match bearer(&req).as_deref() {
                Some("other-fresh") => ("200 OK".into(), r#"{"ok":true}"#.into()),
                _ => ("401 Unauthorized".into(), r#"{"error":"expired"}"#.into()),
            }
        })
        .await;
        seed_tokens(
            &tmp.0,
            "expired",
            Some("ref-old"),
            &origin_of(&base).unwrap(),
        );
        let res = request_with(&base, true, &tmp.0, None, "GET", "/api/v1/models", None)
            .await
            .unwrap();
        assert_eq!(res["ok"], true);
    }

    #[tokio::test]
    async fn rejected_refresh_marks_needs_relogin_with_unified_message() {
        let _serial = SERIAL.lock().await;
        let tmp = TempDir::new();
        let app_dir = tmp.0.join("app");
        let vault_dir = tmp.0.join("vault");
        let (base, server) = spawn_sequence_server(vec![
            ("401 Unauthorized", r#"{"error":"expired"}"#),
            ("401 Unauthorized", r#"{"error":"refresh token expired"}"#),
        ])
        .await;
        save_config(
            &app_dir,
            &KnowledgeConfig {
                base_url: Some(base.clone()),
                email: Some("u@example.com".into()),
                ..KnowledgeConfig::default()
            },
        )
        .unwrap();
        seed_tokens(
            &vault_dir,
            "expired",
            Some("ref"),
            &origin_of(&base).unwrap(),
        );
        let err = request_with(
            &base,
            true,
            &vault_dir,
            Some(&app_dir),
            "GET",
            "/api/v1/models",
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(err, MSG_SESSION_EXPIRED);
        assert_eq!(server.await.unwrap().len(), 2);
        let status = auth_status_at(&app_dir, &vault_dir);
        assert!(status.logged_in && status.needs_relogin && status.insecure);

        // 刷新成功但重试仍 401：同样给统一提示
        let (base2, _s2) = spawn_sequence_server(vec![
            ("401 Unauthorized", r#"{"error":"expired"}"#),
            ("200 OK", r#"{"access_token":"new"}"#),
            ("401 Unauthorized", r#"{"error":"still"}"#),
        ])
        .await;
        let dir2 = tmp.0.join("vault2");
        seed_tokens(&dir2, "old", Some("ref"), &origin_of(&base2).unwrap());
        let err2 = request_with(&base2, true, &dir2, None, "GET", "/api/v1/models", None)
            .await
            .unwrap_err();
        assert_eq!(err2, MSG_SESSION_EXPIRED);
    }

    #[tokio::test]
    async fn login_stores_tokens_with_origin_and_logout_clears_them() {
        let _serial = SERIAL.lock().await;
        let tmp = TempDir::new();
        let app_dir = tmp.0.join("app");
        let vault_dir = tmp.0.join("vault");
        let (base, server) = spawn_sequence_server(vec![
            (
                "200 OK",
                r#"{"success":true,"token":"tok-1","refresh_token":"ref-1","user":{"email":"u@example.com","username":"Alice"},"tenant":{"name":"研发部"}}"#,
            ),
            ("200 OK", r#"{"success":true}"#),
        ])
        .await;
        update_config(&app_dir, |cfg| cfg.needs_relogin = true).unwrap();

        let status = auth_login_at(
            &app_dir,
            &vault_dir,
            KnowledgeLoginInput {
                email: "u@example.com".into(),
                password: "secret-password".into(),
                base_url: Some(base.clone()),
            },
        )
        .await
        .unwrap();
        assert!(status.logged_in && !status.needs_relogin && status.insecure);
        assert_eq!(status.email.as_deref(), Some("u@example.com"));
        assert_eq!(status.username.as_deref(), Some("Alice"));
        assert_eq!(status.tenant_name.as_deref(), Some("研发部"));
        assert_eq!(status.base_url, base);

        // 配置文件中绝不包含密码与令牌，但显式写入生效地址与令牌 origin
        let saved_raw = fs::read_to_string(config_file_path(&app_dir)).unwrap();
        assert!(!saved_raw.contains("secret-password"));
        assert!(!saved_raw.contains("tok-1"));
        assert!(!saved_raw.contains("ref-1"));
        let saved: serde_json::Value = serde_json::from_str(&saved_raw).unwrap();
        assert_eq!(saved["baseUrl"], base.as_str());
        assert_eq!(saved["tokenOrigin"], origin_of(&base).unwrap().as_str());
        assert!(saved.get("needsRelogin").is_none());
        assert_eq!(
            Vault::new(&vault_dir)
                .get(vault::ACCOUNT_TOKEN_ORIGIN_ID)
                .unwrap(),
            origin_of(&base)
        );

        let after_logout = auth_logout_at(&app_dir, &vault_dir).await.unwrap();
        assert!(!after_logout.logged_in && !after_logout.needs_relogin);
        assert!(after_logout.email.is_none());
        assert_eq!(after_logout.base_url, base);
        let vault = Vault::new(&vault_dir);
        for id in [
            vault::ACCOUNT_TOKEN_ID,
            vault::ACCOUNT_REFRESH_TOKEN_ID,
            vault::ACCOUNT_TOKEN_ORIGIN_ID,
        ] {
            assert!(vault.get(id).unwrap().is_none(), "{id}");
        }

        let reqs = server.await.unwrap();
        assert_eq!(reqs.len(), 2);
        assert!(reqs[0].starts_with("POST /api/v1/auth/login HTTP/1.1\r\n"));
        assert!(reqs[1].starts_with("POST /api/v1/auth/logout HTTP/1.1\r\n"));
        assert_eq!(bearer(&reqs[1]).as_deref(), Some("tok-1"));
        assert!(
            reqs[1].contains(r#""refresh_token":"ref-1""#),
            "{}",
            reqs[1]
        );
    }

    #[tokio::test]
    async fn login_with_explicit_base_switches_and_status_flags_origin_drift() {
        let _serial = SERIAL.lock().await;
        let tmp = TempDir::new();
        let app_dir = tmp.0.join("app");
        let vault_dir = tmp.0.join("vault");
        let login_ok = r#"{"token":"t","user":{"username":"A"},"tenant":{"name":"T"}}"#;
        let (base1, s1) = spawn_sequence_server(vec![("200 OK", login_ok)]).await;
        let (base2, s2) = spawn_sequence_server(vec![("200 OK", login_ok)]).await;
        for base in [&base1, &base2] {
            auth_login_at(
                &app_dir,
                &vault_dir,
                KnowledgeLoginInput {
                    email: "u@example.com".into(),
                    password: "pw".into(),
                    base_url: Some(format!("{base}/")),
                },
            )
            .await
            .unwrap();
        }
        s1.await.unwrap();
        s2.await.unwrap();
        assert_eq!(
            saved_base_url(&app_dir),
            base2,
            "显式传入的地址直接生效并落盘"
        );

        // 配置里的地址被改成别的 origin：状态提示需要重新登录，请求拒绝带令牌发出
        update_config(&app_dir, |cfg| cfg.base_url = Some(base1.clone())).unwrap();
        let status = auth_status_at(&app_dir, &vault_dir);
        assert!(status.logged_in && status.needs_relogin);
        let err = request_with(
            &base1,
            true,
            &vault_dir,
            Some(&app_dir),
            "GET",
            "/api/v1/models",
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(err, MSG_ORIGIN_MISMATCH);

        // 公网 http 地址登录直接拒绝
        let err = auth_login_at(
            &app_dir,
            &vault_dir,
            KnowledgeLoginInput {
                email: "u@example.com".into(),
                password: "pw".into(),
                base_url: Some("http://kb.example.com".into()),
            },
        )
        .await
        .unwrap_err();
        assert!(err.contains("https"), "{err}");
    }

    #[tokio::test]
    async fn surfaces_upstream_error_message_object_and_string() {
        let tmp = TempDir::new();
        let (base, _server) = spawn_one_shot_server(
            "403 Forbidden",
            r#"{"error":{"message":"无权访问该知识库"}}"#,
        )
        .await;
        let err = request_with(
            &base,
            false,
            &tmp.0,
            None,
            "GET",
            "/api/v1/knowledge-bases",
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(err, "无权访问该知识库");

        let (base2, _server2) = spawn_one_shot_server(
            "401 Unauthorized",
            r#"{"error":"Unauthorized: missing authentication"}"#,
        )
        .await;
        let err2 = request_with(
            &base2,
            false,
            &tmp.0,
            None,
            "GET",
            "/api/v1/knowledge-bases",
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(err2, "Unauthorized: missing authentication");
        let long = "x".repeat(2000);
        let msg = extract_error_message(
            reqwest::StatusCode::BAD_REQUEST,
            serde_json::json!({ "message": long })
                .to_string()
                .as_bytes(),
        );
        assert!(msg.chars().count() <= MAX_ERROR_CHARS + 1);
    }
}
