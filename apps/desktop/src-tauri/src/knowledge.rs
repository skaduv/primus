//! Primind（WeKnora）知识库服务的薄 HTTP 请求桥与请求头鉴权开关。
//!
//! - 前端运行在受 CSP 限制的 WebView2 内（`connect-src 'self' ipc:`），经 `knowledge_request` 由薄壳代发 `/api/v1/*` 请求。
//! - 鉴权仅在 HTTP 请求头层通过 `KNOWLEDGE_AUTH_ENABLED` 控制（默认关闭 `false`）：
//!   关闭时不读取凭证、不附加鉴权头；开启后从 DPAPI 保险库读取 `account:token` 挂上请求头。

use std::path::Path;
use std::sync::OnceLock;
use std::time::Duration;

use futures_util::StreamExt;
use reqwest::Method;
use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE};

use crate::vault::{self, Vault};

/// 默认知识库服务地址（开发阶段指向 172.16.16.154:45002，后续切公网 HTTPS 域名只改此常量）。
pub(crate) const DEFAULT_BASE_URL: &str = "http://172.16.16.154:45002";

/// 可选覆盖上游地址的环境变量（便于本地/测试联调）。
pub(crate) const BASE_URL_ENV: &str = "PRIMUS_KNOWLEDGE_UPSTREAM";

/// 是否在知识库请求头附加鉴权凭证（当前默认不开启）。
pub(crate) const KNOWLEDGE_AUTH_ENABLED: bool = false;

/// 可选覆盖鉴权开关的环境变量（`"1"` 开启 / `"0"` 关闭）。
pub(crate) const AUTH_ENABLED_ENV: &str = "PRIMUS_KNOWLEDGE_AUTH_ENABLED";

const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_RESPONSE_BYTES: usize = 8 * 1024 * 1024;

/// 当前生效的知识库服务根地址（不带末尾 `/`）。
pub(crate) fn base_url() -> String {
    std::env::var(BASE_URL_ENV)
        .ok()
        .map(|v| v.trim().trim_end_matches('/').to_owned())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| DEFAULT_BASE_URL.to_owned())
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
            .or_else(|| json.get("message").and_then(serde_json::Value::as_str))
            .map(str::trim)
            .filter(|s| !s.is_empty())
    {
        return msg.to_owned();
    }
    format!("知识库服务请求失败（HTTP {}）", status.as_u16())
}

pub(crate) async fn request(
    vault_dir: &Path,
    method: &str,
    path: &str,
    body: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    request_with(&base_url(), auth_enabled(), vault_dir, method, path, body).await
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
    let full = format!("{}{clean_path}", upstream_base.trim_end_matches('/'));
    let target_url = reqwest::Url::parse(&full).map_err(|_| "知识库服务地址无效".to_owned())?;
    if !matches!(target_url.scheme(), "http" | "https")
        || !target_url.username().is_empty()
        || target_url.password().is_some()
    {
        return Err("知识库服务地址不受支持".into());
    }

    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }

    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    let client = CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .user_agent(concat!("Primus/", env!("CARGO_PKG_VERSION")))
                .timeout(REQUEST_TIMEOUT)
                // JSON API 不跟随重定向，防止跨源重定向泄露 X-API-Key 等请求头
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .map_err(|e| format!("初始化网络客户端失败：{e}"))
        })
        .as_ref()
        .map_err(Clone::clone)?;

    let mut req = client
        .request(http_method, target_url)
        .header(ACCEPT, "application/json");

    if require_auth {
        let token = Vault::new(vault_dir)
            .get(vault::ACCOUNT_TOKEN_ID)
            .map_err(|e| format!("读取鉴权凭证失败：{e}"))?
            .map(|t| t.trim().to_owned())
            .filter(|t| !t.is_empty())
            .ok_or_else(|| "缺少知识库鉴权凭证".to_owned())?;
        if token.starts_with("sk-") {
            req = req.header("X-API-Key", token);
        } else {
            req = req.header(AUTHORIZATION, format!("Bearer {token}"));
        }
    }

    if let Some(payload) = body {
        let encoded = serde_json::to_vec(&payload).map_err(|e| format!("序列化请求体失败：{e}"))?;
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

    if !status.is_success() {
        return Err(extract_error_message(status, &bytes));
    }
    if bytes.is_empty() {
        return Ok(serde_json::Value::Null);
    }
    serde_json::from_slice(&bytes).map_err(|_| "知识库服务返回的不是有效 JSON".into())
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

    #[test]
    fn validates_paths_and_defaults() {
        const { assert!(!KNOWLEDGE_AUTH_ENABLED) };
        assert!(!auth_enabled());
        assert_eq!(
            validate_api_path("/api/v1/knowledge-bases?page=1").unwrap(),
            "/api/v1/knowledge-bases?page=1"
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
        assert!(err.contains("缺少知识库鉴权凭证"), "{err}");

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

    #[tokio::test]
    async fn surfaces_upstream_error_message() {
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
    }
}
