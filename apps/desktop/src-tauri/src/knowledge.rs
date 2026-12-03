//! Primind（WeKnora）知识库服务的薄 HTTP 请求桥与账号鉴权。
//!
//! - 前端运行在受 CSP 限制的 WebView2 内（`connect-src 'self' ipc:`），经 `knowledge_request` 由薄壳代发 `/api/v1/*` 请求。
//! - 账号密码登录调用 `POST /api/v1/auth/login`，访问令牌（`account:token`）与刷新令牌（`account:refresh-token`）
//!   仅加密存入 DPAPI 保险库，密码绝不落盘；非敏感展示信息与自定义服务地址存入 `users/<SID>/app/knowledge.json`。
//! - 鉴权默认开启（`KNOWLEDGE_AUTH_ENABLED = true`），可通过 `PRIMUS_KNOWLEDGE_AUTH_ENABLED=0` 关闭联调；
//!   收到 `401` 且保险库有刷新令牌时自动调用 `POST /api/v1/auth/refresh` 刷新并重试一次。

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use futures_util::StreamExt;
use reqwest::Method;
use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE};
use serde::{Deserialize, Serialize};

use crate::paths::DataPaths;
use crate::vault::{self, Vault};

/// 默认知识库服务地址（开发阶段指向 172.16.16.154:45002，后续切公网 HTTPS 域名只改此常量）。
pub(crate) const DEFAULT_BASE_URL: &str = "http://172.16.16.154:45002";

/// 可选覆盖上游地址的环境变量（便于本地/测试联调）。
pub(crate) const BASE_URL_ENV: &str = "PRIMUS_KNOWLEDGE_UPSTREAM";

/// 是否在知识库请求头附加鉴权凭证（默认开启）。
pub(crate) const KNOWLEDGE_AUTH_ENABLED: bool = true;

/// 可选覆盖鉴权开关的环境变量（`"1"` 开启 / `"0"` 关闭）。
pub(crate) const AUTH_ENABLED_ENV: &str = "PRIMUS_KNOWLEDGE_AUTH_ENABLED";

const CONFIG_FILE: &str = "knowledge.json";
const REFRESH_TOKEN_ARG: &str = "--refresh-knowledge-token";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
const LOGOUT_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_RESPONSE_BYTES: usize = 8 * 1024 * 1024;

/// 账号状态代次锁：登录、退出与令牌刷新共用同一临界区，防止过期刷新写回旧账号令牌。
static AUTH_EPOCH: Mutex<u64> = Mutex::new(0);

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

fn env_base_url() -> Option<String> {
    std::env::var(BASE_URL_ENV)
        .ok()
        .and_then(|v| validate_base_url(&v).ok())
}

/// 落盘在 `users/<SID>/app/knowledge.json` 的非敏感配置（绝不存密码与令牌）。
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct KnowledgeConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    base_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    email: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    username: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    tenant_name: Option<String>,
}

/// 返回给前端的知识库账号状态（绝不含密码与令牌）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KnowledgeAuthStatus {
    pub logged_in: bool,
    pub base_url: String,
    pub default_base_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tenant_name: Option<String>,
}

/// 前端提交的知识库账号登录参数（密码仅用于本次登录请求，不落盘）。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KnowledgeLoginInput {
    pub email: String,
    pub password: String,
    #[serde(default)]
    pub base_url: Option<String>,
}

fn config_path(app_dir: &Path) -> PathBuf {
    app_dir.join(CONFIG_FILE)
}

fn load_config(app_dir: &Path) -> KnowledgeConfig {
    let Ok(bytes) = fs::read(config_path(app_dir)) else {
        return KnowledgeConfig::default();
    };
    serde_json::from_slice(&bytes).unwrap_or_default()
}

fn save_config(app_dir: &Path, cfg: &KnowledgeConfig) -> Result<(), String> {
    fs::create_dir_all(app_dir).map_err(|e| format!("创建配置目录失败：{e}"))?;
    let path = config_path(app_dir);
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

/// 校验并规范化知识库服务根地址（仅允许 http / https，不允许携带用户名或密码）。
pub(crate) fn validate_base_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err("知识库服务地址不能为空".into());
    }
    let parsed = reqwest::Url::parse(trimmed).map_err(|_| "知识库服务地址无效".to_owned())?;
    if !matches!(parsed.scheme(), "http" | "https")
        || parsed.host_str().is_none()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err("知识库服务地址仅支持标准 http / https 根地址".into());
    }
    Ok(trimmed.to_owned())
}

/// 当前生效的知识库服务根地址（不带末尾 `/`）：环境变量 > 用户保存配置 > 默认地址。
pub(crate) fn effective_base_url(app_dir: &Path) -> String {
    if let Some(env_url) = env_base_url() {
        return env_url;
    }
    let cfg = load_config(app_dir);
    if let Some(saved) = cfg
        .base_url
        .as_deref()
        .and_then(|v| validate_base_url(v).ok())
    {
        return saved;
    }
    DEFAULT_BASE_URL.to_owned()
}

/// 当前是否开启请求头鉴权。
pub(crate) fn auth_enabled() -> bool {
    match std::env::var(AUTH_ENABLED_ENV)
        .ok()
        .as_deref()
        .map(str::trim)
    {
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

fn parse_method(method: &str) -> Result<Method, String> {
    match method.trim().to_ascii_uppercase().as_str() {
        "GET" => Ok(Method::GET),
        "POST" => Ok(Method::POST),
        "PUT" => Ok(Method::PUT),
        "DELETE" => Ok(Method::DELETE),
        _ => Err(format!("不支持的请求方法：{method}")),
    }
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
        return msg.to_owned();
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

async fn send_json_once(
    upstream_base: &str,
    method: Method,
    clean_path: &str,
    token: Option<&str>,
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

    let client = http_client()?;
    let mut req = client
        .request(method, target_url)
        .header(ACCEPT, "application/json");
    if let Some(timeout) = timeout_override {
        req = req.timeout(timeout);
    }
    if let Some(tok) = token {
        req = attach_token(req, tok);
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

async fn try_refresh_token(upstream_base: &str, vault_dir: &Path) -> Option<String> {
    let (start_epoch, refresh) = {
        let epoch = lock_auth_epoch();
        let refresh = Vault::new(vault_dir)
            .get(vault::ACCOUNT_REFRESH_TOKEN_ID)
            .ok()
            .flatten()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())?;
        (*epoch, refresh)
    };

    let payload = serde_json::json!({ "refreshToken": refresh });
    let (status, bytes) = send_json_once(
        upstream_base,
        Method::POST,
        "/api/v1/auth/refresh",
        None,
        Some(&payload),
        None,
    )
    .await
    .ok()?;
    let json = decode_json_response(status, &bytes).ok()?;
    let new_token = first_str(
        &json,
        &[
            "/access_token",
            "/token",
            "/data/access_token",
            "/data/token",
        ],
    )?;
    let new_refresh = first_str(
        &json,
        &[
            "/refresh_token",
            "/refreshToken",
            "/data/refresh_token",
            "/data/refreshToken",
        ],
    );

    let epoch = lock_auth_epoch();
    if *epoch != start_epoch {
        return None;
    }
    let vault = Vault::new(vault_dir);
    let prev_token = vault.get(vault::ACCOUNT_TOKEN_ID).ok().flatten();
    if vault.set(vault::ACCOUNT_TOKEN_ID, &new_token).is_err() {
        return None;
    }
    if let Some(ref next_refresh) = new_refresh
        && vault
            .set(vault::ACCOUNT_REFRESH_TOKEN_ID, next_refresh)
            .is_err()
    {
        restore_secret(&vault, vault::ACCOUNT_TOKEN_ID, prev_token.as_deref());
        return None;
    }
    Some(new_token)
}

fn restore_secret(vault: &Vault, id: &str, previous: Option<&str>) {
    match previous {
        Some(val) => {
            let _ = vault.set(id, val);
        }
        None => {
            let _ = vault.remove(id);
        }
    }
}

/// Core 扩展遇到 401 时的受控令牌刷新入口（`Primus.exe --refresh-knowledge-token`）：
/// 仅限本 App 的 Core 作业内调用，不创建窗口、不暴露刷新令牌，成功时把新访问令牌写到 stdout。
pub(crate) fn run_refresh_token_mode() -> vault::SecretExit {
    let user_dir = match vault::verify_core_job_user_dir() {
        Ok(dir) => dir,
        Err(code) => return code,
    };
    let app_dir = user_dir.join("app");
    let vault_dir = user_dir.join("vault");
    let base = effective_base_url(&app_dir);
    let Ok(rt) = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    else {
        return vault::SecretExit::Failed;
    };
    let Some(new_token) = rt.block_on(try_refresh_token(&base, &vault_dir)) else {
        return vault::SecretExit::NotFound;
    };
    let mut out = std::io::stdout().lock();
    if out
        .write_all(new_token.as_bytes())
        .and_then(|()| out.flush())
        .is_err()
    {
        return vault::SecretExit::Failed;
    }
    vault::SecretExit::Ok
}

pub(crate) async fn request(
    paths: &DataPaths,
    method: &str,
    path: &str,
    body: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let base = effective_base_url(&paths.app_dir());
    request_with(
        &base,
        auth_enabled(),
        &paths.vault_dir(),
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
    method: &str,
    path: &str,
    body: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let http_method = parse_method(method)?;
    let clean_path = validate_api_path(path)?;

    let token = if require_auth {
        let tok = Vault::new(vault_dir)
            .get(vault::ACCOUNT_TOKEN_ID)
            .map_err(|e| format!("读取鉴权凭证失败：{e}"))?
            .map(|t| t.trim().to_owned())
            .filter(|t| !t.is_empty())
            .ok_or_else(|| "尚未登录知识库账号，请点击右上角设置进行配置".to_owned())?;
        Some(tok)
    } else {
        None
    };

    let (status, bytes) = send_json_once(
        upstream_base,
        http_method.clone(),
        clean_path,
        token.as_deref(),
        body.as_ref(),
        None,
    )
    .await?;

    if status == reqwest::StatusCode::UNAUTHORIZED
        && require_auth
        && !clean_path.starts_with("/api/v1/auth/")
        && let Some(refreshed) = try_refresh_token(upstream_base, vault_dir).await
    {
        let (retry_status, retry_bytes) = send_json_once(
            upstream_base,
            http_method,
            clean_path,
            Some(&refreshed),
            body.as_ref(),
            None,
        )
        .await?;
        return decode_json_response(retry_status, &retry_bytes);
    }

    if status == reqwest::StatusCode::UNAUTHORIZED && require_auth {
        return Err("知识库登录已过期或凭证无效，请点击右上角设置重新登录".into());
    }

    decode_json_response(status, &bytes)
}

/// 查询当前知识库账号连接状态（绝不返回密码与令牌）。
pub(crate) fn auth_status(paths: &DataPaths) -> KnowledgeAuthStatus {
    auth_status_at(&paths.app_dir(), &paths.vault_dir())
}

fn auth_status_at(app_dir: &Path, vault_dir: &Path) -> KnowledgeAuthStatus {
    let cfg = load_config(app_dir);
    let logged_in = Vault::new(vault_dir)
        .get(vault::ACCOUNT_TOKEN_ID)
        .ok()
        .flatten()
        .is_some_and(|t| !t.trim().is_empty());
    let base_url = effective_base_url(app_dir);
    KnowledgeAuthStatus {
        logged_in,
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
    let target_base = env_override
        .or_else(|| custom_base.clone())
        .unwrap_or_else(|| effective_base_url(app_dir));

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

    // 若登录响应未附带完整用户或租户名，顺手查一次 /api/v1/auth/me 补齐（失败不阻塞登录）
    if (username.is_none() || tenant_name.is_none())
        && let Ok((me_status, me_bytes)) = send_json_once(
            &target_base,
            Method::GET,
            "/api/v1/auth/me",
            Some(&token),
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

    let mut cfg = load_config(app_dir);
    if let Some(url) = custom_base {
        cfg.base_url = if url == DEFAULT_BASE_URL {
            None
        } else {
            Some(url)
        };
    }
    cfg.email = Some(resolved_email);
    cfg.username = username;
    cfg.tenant_name = tenant_name;

    {
        let mut epoch = lock_auth_epoch();
        *epoch = epoch.wrapping_add(1);
        let vault = Vault::new(vault_dir);
        let prev_token = vault.get(vault::ACCOUNT_TOKEN_ID).ok().flatten();
        let prev_refresh = vault.get(vault::ACCOUNT_REFRESH_TOKEN_ID).ok().flatten();

        vault
            .set(vault::ACCOUNT_TOKEN_ID, &token)
            .map_err(|e| format!("保存知识库凭证失败：{e}"))?;
        let refresh_res = match &refresh_token {
            Some(refresh) => vault
                .set(vault::ACCOUNT_REFRESH_TOKEN_ID, refresh)
                .map_err(|e| format!("保存刷新凭证失败：{e}")),
            None => vault
                .remove(vault::ACCOUNT_REFRESH_TOKEN_ID)
                .map_err(|e| format!("清理旧刷新凭证失败：{e}")),
        };
        if let Err(e) = refresh_res {
            restore_secret(&vault, vault::ACCOUNT_TOKEN_ID, prev_token.as_deref());
            restore_secret(
                &vault,
                vault::ACCOUNT_REFRESH_TOKEN_ID,
                prev_refresh.as_deref(),
            );
            return Err(e);
        }
        if let Err(e) = save_config(app_dir, &cfg) {
            restore_secret(&vault, vault::ACCOUNT_TOKEN_ID, prev_token.as_deref());
            restore_secret(
                &vault,
                vault::ACCOUNT_REFRESH_TOKEN_ID,
                prev_refresh.as_deref(),
            );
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
    if let Ok(Some(token)) = vault.get(vault::ACCOUNT_TOKEN_ID)
        && !token.trim().is_empty()
    {
        let empty = serde_json::json!({});
        let _ = send_json_once(
            &base,
            Method::POST,
            "/api/v1/auth/logout",
            Some(token.trim()),
            Some(&empty),
            Some(LOGOUT_TIMEOUT),
        )
        .await;
    }

    {
        let mut epoch = lock_auth_epoch();
        *epoch = epoch.wrapping_add(1);
        vault
            .remove(vault::ACCOUNT_TOKEN_ID)
            .map_err(|e| format!("清除知识库凭证失败：{e}"))?;
        vault
            .remove(vault::ACCOUNT_REFRESH_TOKEN_ID)
            .map_err(|e| format!("清除刷新凭证失败：{e}"))?;

        let mut cfg = load_config(app_dir);
        cfg.email = None;
        cfg.username = None;
        cfg.tenant_name = None;
        save_config(app_dir, &cfg)?;
    }

    Ok(auth_status_at(app_dir, vault_dir))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::supervisor::tests::TempDir;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    async fn spawn_one_shot_server(
        status_line: &'static str,
        response_body: &'static str,
    ) -> (String, tokio::task::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 4096];
            let n = stream.read(&mut buf).await.unwrap();
            let req = String::from_utf8_lossy(&buf[..n]).into_owned();
            let reply = format!(
                "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response_body}",
                response_body.len()
            );
            stream.write_all(reply.as_bytes()).await.unwrap();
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
                let mut buf = vec![0u8; 4096];
                let n = stream.read(&mut buf).await.unwrap();
                requests.push(String::from_utf8_lossy(&buf[..n]).into_owned());
                let reply = format!(
                    "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                stream.write_all(reply.as_bytes()).await.unwrap();
            }
            requests
        });
        (format!("http://{addr}"), handle)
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
        for bad_url in [
            "",
            "ftp://example.com",
            "http://user:pass@example.com",
            "http://example.com?a=1",
        ] {
            assert!(validate_base_url(bad_url).is_err(), "{bad_url}");
        }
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
    }

    #[tokio::test]
    async fn forwards_without_auth_when_disabled() {
        let tmp = TempDir::new();
        let (base, server) = spawn_one_shot_server(
            "200 OK",
            r#"{"success":true,"data":[{"id":"kb-1","name":"产品文档"}]}"#,
        )
        .await;

        let res = request_with(&base, false, &tmp.0, "GET", "/api/v1/knowledge-bases", None)
            .await
            .unwrap();
        let raw_req = server.await.unwrap();
        assert!(raw_req.starts_with("GET /api/v1/knowledge-bases HTTP/1.1\r\n"));
        assert!(!raw_req.to_ascii_lowercase().contains("authorization:"));
        assert!(!raw_req.to_ascii_lowercase().contains("x-api-key:"));
        assert_eq!(res["data"][0]["id"], "kb-1");
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn attaches_auth_header_when_enabled_and_rejects_missing_token() {
        let tmp = TempDir::new();
        let err = request_with(
            "http://127.0.0.1:9",
            true,
            &tmp.0,
            "GET",
            "/api/v1/knowledge-bases",
            None,
        )
        .await
        .unwrap_err();
        assert!(err.contains("尚未登录知识库账号"), "{err}");

        Vault::new(&tmp.0)
            .set(vault::ACCOUNT_TOKEN_ID, "jwt-sample-token")
            .unwrap();
        let (base, server) = spawn_one_shot_server("200 OK", r#"{"success":true,"data":[]}"#).await;
        let res = request_with(&base, true, &tmp.0, "GET", "/api/v1/knowledge-bases", None)
            .await
            .unwrap();
        let raw_req = server.await.unwrap();
        assert!(
            raw_req
                .to_ascii_lowercase()
                .contains("authorization: bearer jwt-sample-token\r\n"),
            "{raw_req}"
        );
        assert_eq!(res["success"], true);
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn refreshes_token_and_retries_on_401() {
        let tmp = TempDir::new();
        let vault = Vault::new(&tmp.0);
        vault.set(vault::ACCOUNT_TOKEN_ID, "expired-jwt").unwrap();
        vault
            .set(vault::ACCOUNT_REFRESH_TOKEN_ID, "refresh-jwt-1")
            .unwrap();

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

        let res = request_with(&base, true, &tmp.0, "GET", "/api/v1/knowledge-bases", None)
            .await
            .unwrap();
        let reqs = server.await.unwrap();
        assert_eq!(reqs.len(), 3);
        assert!(reqs[1].starts_with("POST /api/v1/auth/refresh HTTP/1.1\r\n"));
        assert!(
            reqs[2]
                .to_ascii_lowercase()
                .contains("authorization: bearer fresh-jwt\r\n")
        );
        assert_eq!(res["data"][0]["id"], "kb-2");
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

    #[cfg(windows)]
    #[tokio::test]
    async fn login_stores_tokens_and_logout_clears_them() {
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
        assert!(status.logged_in);
        assert_eq!(status.email.as_deref(), Some("u@example.com"));
        assert_eq!(status.username.as_deref(), Some("Alice"));
        assert_eq!(status.tenant_name.as_deref(), Some("研发部"));
        assert_eq!(status.base_url, base);

        // 配置文件中绝不包含密码与令牌
        let saved_raw = fs::read_to_string(config_path(&app_dir)).unwrap();
        assert!(!saved_raw.contains("secret-password"));
        assert!(!saved_raw.contains("tok-1"));
        assert!(!saved_raw.contains("ref-1"));

        let after_logout = auth_logout_at(&app_dir, &vault_dir).await.unwrap();
        assert!(!after_logout.logged_in);
        assert!(after_logout.email.is_none());
        assert_eq!(after_logout.base_url, base);
        assert!(
            Vault::new(&vault_dir)
                .get(vault::ACCOUNT_TOKEN_ID)
                .unwrap()
                .is_none()
        );
        assert!(
            Vault::new(&vault_dir)
                .get(vault::ACCOUNT_REFRESH_TOKEN_ID)
                .unwrap()
                .is_none()
        );

        let reqs = server.await.unwrap();
        assert_eq!(reqs.len(), 2);
        assert!(reqs[0].starts_with("POST /api/v1/auth/login HTTP/1.1\r\n"));
        assert!(reqs[1].starts_with("POST /api/v1/auth/logout HTTP/1.1\r\n"));
    }

    #[tokio::test]
    async fn surfaces_upstream_error_message_object_and_string() {
        let tmp = TempDir::new();
        let (base, _server) = spawn_one_shot_server(
            "403 Forbidden",
            r#"{"error":{"message":"无权访问该知识库"}}"#,
        )
        .await;
        let err = request_with(&base, false, &tmp.0, "GET", "/api/v1/knowledge-bases", None)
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
            "GET",
            "/api/v1/knowledge-bases",
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(err2, "Unauthorized: missing authentication");
    }
}
