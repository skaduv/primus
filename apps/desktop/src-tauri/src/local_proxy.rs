//! 本地回环反向代理（ADR 0028）：隔离三组内置服务密钥（内置模型渠道 ioply、内置图片生成、内置联网搜索）。
//!
//! - 仅绑定 `127.0.0.1:0`（系统分配临时端口），不监听任何外部网卡。
//! - 每次启动由 `ring::rand::SystemRandom` 生成 256-bit 一次性随机 Bearer 令牌，所有请求经恒定时间比较鉴权。
//! - 仅放行三条白名单路径：
//!   - `/chat/v1/*`：透传方法、安全请求头与正文，替换为真实内置对话密钥后转发到上游，响应按块流式转发（支持 SSE）。
//!   - `/image/v1/images/generations` 与 `/image/v1/images/edits`：仅 POST，保留原始 `Content-Type`（含 multipart 边界）转发，
//!     替换为真实内置生图密钥。
//!   - `/search/v1/web-search`：仅 POST，固定 TLS 1.2 上限，在薄壳侧维护多把内置搜索密钥的轮换、冷却与故障切换。
//! - 三组真实内置密钥永远留在 `Primus.exe` 进程内存内，不写进 `secrets.bin`、`models.json`、环境变量或 Core 进程。

use std::collections::HashMap;
use std::convert::Infallible;
use std::fmt;
use std::io;
use std::net::TcpListener as StdTcpListener;
use std::sync::{Arc, Mutex, PoisonError};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use bytes::Bytes;
use futures_util::StreamExt;
use http::{HeaderMap, HeaderName, HeaderValue, Method, Request, Response, StatusCode};
use http_body_util::combinators::BoxBody;
use http_body_util::{BodyExt, Full, Limited, StreamBody};
use hyper::body::{Frame, Incoming};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use ring::rand::{SecureRandom, SystemRandom};
use tokio::net::TcpListener;
use tokio::sync::oneshot;

use crate::builtin::{self, ZeroizingString};

const CHAT_PREFIX: &str = "/chat/v1";
const IMAGE_GENERATIONS_PATH: &str = "/image/v1/images/generations";
const IMAGE_EDITS_PATH: &str = "/image/v1/images/edits";
const SEARCH_PATH: &str = "/search/v1/web-search";

const MAX_CHAT_BODY_BYTES: usize = 64 * 1024 * 1024;
const MAX_IMAGE_BODY_BYTES: usize = 96 * 1024 * 1024;
const MAX_SEARCH_BODY_BYTES: usize = 1024 * 1024;
const MAX_SEARCH_RESPONSE_BYTES: usize = 4 * 1024 * 1024;

const COOLDOWN_RATE_LIMIT: Duration = Duration::from_secs(60);
const COOLDOWN_AUTH: Duration = Duration::from_secs(10 * 60);

type ProxyBody = BoxBody<Bytes, io::Error>;

/// 传给 `ModelConfigState` 与 `Supervisor` 的本地代理访问信息（仅含本机端口与当次运行随机令牌）。
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct LocalProxyEndpoint {
    port: u16,
    token: Arc<String>,
}

impl fmt::Debug for LocalProxyEndpoint {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LocalProxyEndpoint")
            .field("port", &self.port)
            .field("token", &"<redacted>")
            .finish()
    }
}

impl LocalProxyEndpoint {
    #[cfg(test)]
    pub(crate) fn fake_for_test(port: u16, token: &str) -> Self {
        Self {
            port,
            token: Arc::new(token.to_owned()),
        }
    }

    pub(crate) fn chat_base_url(&self) -> String {
        format!("http://127.0.0.1:{}{CHAT_PREFIX}", self.port)
    }

    pub(crate) fn image_base_url(&self) -> String {
        format!("http://127.0.0.1:{}/image/v1", self.port)
    }

    pub(crate) fn search_base_url(&self) -> String {
        format!("http://127.0.0.1:{}/search/v1", self.port)
    }

    pub(crate) fn token(&self) -> &str {
        &self.token
    }
}

/// 代理上游配置（生产来自 `builtin`，单元测试可注入本地模拟服务）。
pub(crate) struct LocalProxyConfig {
    chat_upstream: String,
    chat_key: ZeroizingString,
    image_upstream: String,
    image_key: ZeroizingString,
    search_upstream: String,
    search_keys: Vec<ZeroizingString>,
    /// 单测连接 127.0.0.1 模拟上游时跳过系统代理；生产为 false（复用 reqwest 的 system-proxy）
    no_proxy: bool,
    /// 搜索冷却时长（单测可调短）
    cooldown_rate_limit: Duration,
    cooldown_auth: Duration,
}

impl LocalProxyConfig {
    pub(crate) fn builtin() -> Self {
        Self {
            chat_upstream: builtin::seed_base_url()
                .as_str()
                .trim_end_matches('/')
                .to_owned(),
            chat_key: builtin::api_key(),
            image_upstream: builtin::image_base_url()
                .as_str()
                .trim_end_matches('/')
                .to_owned(),
            image_key: builtin::image_api_key(),
            search_upstream: builtin::search_base_url()
                .as_str()
                .trim_end_matches('/')
                .to_owned(),
            search_keys: builtin::search_api_keys().into(),
            no_proxy: false,
            cooldown_rate_limit: COOLDOWN_RATE_LIMIT,
            cooldown_auth: COOLDOWN_AUTH,
        }
    }
}

/// 搜索密钥池：轮流使用、429 冷却 60 秒、401/403 冷却 10 分钟、全部冷却时仍按顺序再试一遍。
struct SearchKeyPool {
    keys: Vec<ZeroizingString>,
    cooldown_rate_limit: Duration,
    cooldown_auth: Duration,
    state: Mutex<PoolState>,
}

#[derive(Default)]
struct PoolState {
    next: usize,
    cooldown: HashMap<usize, Instant>,
    version: HashMap<usize, u64>,
}

impl SearchKeyPool {
    fn new(
        keys: Vec<ZeroizingString>,
        cooldown_rate_limit: Duration,
        cooldown_auth: Duration,
    ) -> Self {
        Self {
            keys,
            cooldown_rate_limit,
            cooldown_auth,
            state: Mutex::new(PoolState::default()),
        }
    }

    fn order(&self) -> Vec<(usize, u64)> {
        let n = self.keys.len();
        if n == 0 {
            return Vec::new();
        }
        let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        let start = st.next % n;
        st.next = (start + 1) % n;
        let now = Instant::now();
        let mut ready = Vec::with_capacity(n);
        let mut cooling = Vec::new();
        for offset in 0..n {
            let idx = (start + offset) % n;
            let ver = st.version.get(&idx).copied().unwrap_or(0);
            let until = st.cooldown.get(&idx).copied();
            if until.is_some_and(|t| t > now) {
                cooling.push((idx, ver));
            } else {
                ready.push((idx, ver));
            }
        }
        ready.extend(cooling);
        ready
    }

    fn key(&self, idx: usize) -> &str {
        self.keys[idx].as_str()
    }

    fn fail(&self, idx: usize, status: Option<u16>) {
        let duration = match status {
            Some(429) => self.cooldown_rate_limit,
            Some(401 | 403) => self.cooldown_auth,
            _ => return,
        };
        let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        let target = Instant::now() + duration;
        let merged = st
            .cooldown
            .get(&idx)
            .copied()
            .map_or(target, |prev| prev.max(target));
        st.cooldown.insert(idx, merged);
        let next_ver = st.version.get(&idx).copied().unwrap_or(0) + 1;
        st.version.insert(idx, next_ver);
    }

    fn ok(&self, idx: usize, stamp: u64) {
        let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        let current = st.version.get(&idx).copied().unwrap_or(0);
        if current == stamp {
            st.cooldown.remove(&idx);
        }
    }
}

struct ProxyState {
    expected_auth: String,
    chat_upstream: String,
    chat_key: ZeroizingString,
    image_upstream: String,
    image_key: ZeroizingString,
    search_upstream: String,
    search_pool: SearchKeyPool,
    chat_client: reqwest::Client,
    image_client: reqwest::Client,
    search_client: reqwest::Client,
}

/// 持有本地反向代理后台线程的生命周期；退出时调用 [`LocalProxy::shutdown`] 或 drop 自动回收。
pub(crate) struct LocalProxy {
    endpoint: LocalProxyEndpoint,
    shutdown_tx: Mutex<Option<oneshot::Sender<()>>>,
    thread: Mutex<Option<JoinHandle<()>>>,
}

impl LocalProxy {
    pub(crate) fn start() -> io::Result<Self> {
        Self::start_with_config(LocalProxyConfig::builtin())
    }

    pub(crate) fn start_with_config(config: LocalProxyConfig) -> io::Result<Self> {
        let token = generate_session_token()?;
        let std_listener = StdTcpListener::bind(("127.0.0.1", 0))?;
        let port = std_listener.local_addr()?.port();
        std_listener.set_nonblocking(true)?;

        if rustls::crypto::CryptoProvider::get_default().is_none() {
            let _ = rustls::crypto::ring::default_provider().install_default();
        }
        let build_client =
            |timeout: Option<Duration>, tls12_only: bool| -> io::Result<reqwest::Client> {
                let mut b = reqwest::Client::builder().connect_timeout(Duration::from_secs(30));
                if let Some(t) = timeout {
                    b = b.timeout(t);
                }
                if tls12_only {
                    b = b.max_tls_version(reqwest::tls::Version::TLS_1_2);
                }
                if config.no_proxy {
                    b = b.no_proxy();
                }
                b.build().map_err(io::Error::other)
            };
        let chat_client = build_client(None, false)?;
        let image_client = build_client(Some(Duration::from_secs(185)), false)?;
        let search_client = build_client(Some(Duration::from_secs(25)), true)?;

        let expected_auth = format!("Bearer {token}");
        let state = Arc::new(ProxyState {
            expected_auth,
            chat_upstream: config.chat_upstream,
            chat_key: config.chat_key,
            image_upstream: config.image_upstream,
            image_key: config.image_key,
            search_upstream: config.search_upstream,
            search_pool: SearchKeyPool::new(
                config.search_keys,
                config.cooldown_rate_limit,
                config.cooldown_auth,
            ),
            chat_client,
            image_client,
            search_client,
        });

        let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .thread_name("primus-proxy")
            .enable_all()
            .build()?;

        let handle = std::thread::Builder::new()
            .name("primus-proxy-accept".into())
            .spawn(move || {
                runtime.block_on(async move {
                    let listener = match TcpListener::from_std(std_listener) {
                        Ok(l) => l,
                        Err(e) => {
                            eprintln!("[local_proxy] 接管监听器失败：{e}");
                            return;
                        }
                    };
                    let mut shutdown = shutdown_rx;
                    loop {
                        tokio::select! {
                            _ = &mut shutdown => break,
                            accepted = listener.accept() => {
                                let (stream, _) = match accepted {
                                    Ok(pair) => pair,
                                    Err(_) => continue,
                                };
                                let io = TokioIo::new(stream);
                                let state = state.clone();
                                tokio::spawn(async move {
                                    let svc = service_fn(move |req| {
                                        let state = state.clone();
                                        async move { Ok::<_, Infallible>(handle_request(state, req).await) }
                                    });
                                    let _ = http1::Builder::new()
                                        .keep_alive(true)
                                        .serve_connection(io, svc)
                                        .await;
                                });
                            }
                        }
                    }
                });
                runtime.shutdown_timeout(Duration::from_millis(200));
            })?;

        Ok(Self {
            endpoint: LocalProxyEndpoint {
                port,
                token: Arc::new(token),
            },
            shutdown_tx: Mutex::new(Some(shutdown_tx)),
            thread: Mutex::new(Some(handle)),
        })
    }

    pub(crate) fn endpoint(&self) -> LocalProxyEndpoint {
        self.endpoint.clone()
    }

    pub(crate) fn shutdown(&self) {
        if let Some(tx) = self
            .shutdown_tx
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take()
        {
            let _ = tx.send(());
        }
        if let Some(handle) = self
            .thread
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take()
        {
            let _ = handle.join();
        }
    }
}

impl Drop for LocalProxy {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn generate_session_token() -> io::Result<String> {
    let mut raw = [0u8; 32];
    SystemRandom::new()
        .fill(&mut raw)
        .map_err(|_| io::Error::other("无法生成本地代理会话令牌"))?;
    let mut hex = String::with_capacity(64);
    for b in raw {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    Ok(hex)
}

fn full_body(bytes: impl Into<Bytes>) -> ProxyBody {
    Full::new(bytes.into())
        .map_err(|never| match never {})
        .boxed()
}

fn error_response(status: StatusCode, message: &'static str) -> Response<ProxyBody> {
    let body = format!(r#"{{"error":{{"message":"{message}"}}}}"#);
    Response::builder()
        .status(status)
        .header(http::header::CONTENT_TYPE, "application/json")
        .body(full_body(body))
        .unwrap()
}

fn stream_response(resp: reqwest::Response) -> Response<ProxyBody> {
    let status = resp.status();
    let mut builder = Response::builder().status(status);
    for (name, value) in resp.headers() {
        if !is_hop_by_hop_response_header(name) {
            builder = builder.header(name, value);
        }
    }
    let stream = resp.bytes_stream().map(|item| match item {
        Ok(chunk) => Ok(Frame::data(chunk)),
        Err(e) => Err(io::Error::other(e)),
    });
    let body: ProxyBody = BodyExt::boxed(StreamBody::new(stream));
    builder.body(body).unwrap()
}

fn is_hop_by_hop_request_header(name: &HeaderName) -> bool {
    matches!(
        name.as_str(),
        "host"
            | "authorization"
            | "connection"
            | "keep-alive"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "te"
            | "trailers"
            | "transfer-encoding"
            | "upgrade"
            | "content-length"
    )
}

fn is_hop_by_hop_response_header(name: &HeaderName) -> bool {
    matches!(
        name.as_str(),
        "connection"
            | "keep-alive"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "te"
            | "trailers"
            | "transfer-encoding"
            | "upgrade"
            | "content-length"
    )
}

/// 校验路径无目录穿越、双斜杠、反斜杠、userinfo `@`、编码穿越及控制字符。
fn has_unsafe_path_chars(path: &str) -> bool {
    if path.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return true;
    }
    if path.contains("..") || path.contains("//") || path.contains('\\') || path.contains('@') {
        return true;
    }
    let lower = path.to_ascii_lowercase();
    lower.contains("%2e") || lower.contains("%2f") || lower.contains("%5c")
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    std::hint::black_box(diff) == 0
}

fn check_auth(headers: &HeaderMap, expected: &str) -> bool {
    let Some(raw) = headers.get(http::header::AUTHORIZATION) else {
        return false;
    };
    let Ok(text) = raw.to_str() else {
        return false;
    };
    constant_time_eq(text.as_bytes(), expected.as_bytes())
}

async fn read_body_limited(body: Incoming, limit: usize) -> Result<Bytes, StatusCode> {
    Limited::new(body, limit)
        .collect()
        .await
        .map(|c| c.to_bytes())
        .map_err(|_| StatusCode::PAYLOAD_TOO_LARGE)
}

async fn handle_request(state: Arc<ProxyState>, req: Request<Incoming>) -> Response<ProxyBody> {
    if !check_auth(req.headers(), &state.expected_auth) {
        return error_response(StatusCode::UNAUTHORIZED, "unauthorized");
    }

    let path = req.uri().path().to_owned();
    if has_unsafe_path_chars(&path) {
        return error_response(StatusCode::FORBIDDEN, "forbidden path");
    }

    if let Some(subpath) = path.strip_prefix(CHAT_PREFIX)
        && (subpath.is_empty() || subpath.starts_with('/'))
    {
        return forward_chat(&state, req, subpath).await;
    }

    if path == IMAGE_GENERATIONS_PATH || path == IMAGE_EDITS_PATH {
        if req.method() != Method::POST {
            return error_response(StatusCode::METHOD_NOT_ALLOWED, "method not allowed");
        }
        let subpath = &path["/image/v1".len()..];
        return forward_image(&state, req, subpath).await;
    }

    if path == SEARCH_PATH {
        if req.method() != Method::POST {
            return error_response(StatusCode::METHOD_NOT_ALLOWED, "method not allowed");
        }
        return forward_search(&state, req).await;
    }

    error_response(StatusCode::NOT_FOUND, "not found")
}

async fn forward_chat(
    state: &ProxyState,
    req: Request<Incoming>,
    subpath: &str,
) -> Response<ProxyBody> {
    if state.chat_upstream.is_empty() || state.chat_key.as_str().is_empty() {
        return error_response(StatusCode::SERVICE_UNAVAILABLE, "chat upstream unavailable");
    }
    let query = req
        .uri()
        .query()
        .map(|q| format!("?{q}"))
        .unwrap_or_default();
    let target = format!("{}{subpath}{query}", state.chat_upstream);
    let method = req.method().clone();
    let headers = req.headers().clone();
    let body = match read_body_limited(req.into_body(), MAX_CHAT_BODY_BYTES).await {
        Ok(b) => b,
        Err(status) => return error_response(status, "request body too large"),
    };

    let mut upstream = state.chat_client.request(method, &target).header(
        http::header::AUTHORIZATION,
        format!("Bearer {}", state.chat_key.as_str()),
    );
    for (name, value) in &headers {
        if !is_hop_by_hop_request_header(name) {
            upstream = upstream.header(name, value);
        }
    }
    if !body.is_empty() {
        upstream = upstream.body(body);
    }

    match upstream.send().await {
        Ok(resp) => stream_response(resp),
        Err(_) => error_response(StatusCode::BAD_GATEWAY, "upstream chat error"),
    }
}

async fn forward_image(
    state: &ProxyState,
    req: Request<Incoming>,
    subpath: &str,
) -> Response<ProxyBody> {
    if state.image_upstream.is_empty() || state.image_key.as_str().is_empty() {
        return error_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "image upstream unavailable",
        );
    }
    let target = format!("{}{subpath}", state.image_upstream);
    let content_type = req.headers().get(http::header::CONTENT_TYPE).cloned();
    let accept = req.headers().get(http::header::ACCEPT).cloned();
    let body = match read_body_limited(req.into_body(), MAX_IMAGE_BODY_BYTES).await {
        Ok(b) => b,
        Err(status) => return error_response(status, "request body too large"),
    };

    let mut upstream = state
        .image_client
        .post(&target)
        .header(
            http::header::AUTHORIZATION,
            format!("Bearer {}", state.image_key.as_str()),
        )
        .body(body);
    if let Some(ct) = content_type {
        upstream = upstream.header(http::header::CONTENT_TYPE, ct);
    }
    if let Some(acc) = accept {
        upstream = upstream.header(http::header::ACCEPT, acc);
    }

    match upstream.send().await {
        Ok(resp) => stream_response(resp),
        Err(_) => error_response(StatusCode::BAD_GATEWAY, "upstream image error"),
    }
}

fn is_retryable_search_code(code: u16) -> bool {
    matches!(code, 401 | 403 | 429 | 500..=599)
}

/// 检查 LangSearch 200 响应的业务码：返回 `Some(retry_code)` 表示应换下一把密钥重试。
fn inspect_search_json_retry(bytes: &[u8]) -> Option<Option<u16>> {
    let parsed = match serde_json::from_slice::<serde_json::Value>(bytes) {
        Ok(v) if v.is_object() => v,
        _ => return Some(None),
    };
    if let Some(code) = parsed.get("code").and_then(serde_json::Value::as_u64) {
        let code_u16 = u16::try_from(code).unwrap_or(500);
        if code_u16 != 200 {
            return if is_retryable_search_code(code_u16) {
                Some(Some(code_u16))
            } else {
                None
            };
        }
    } else {
        return Some(None);
    }
    if !parsed.get("data").is_some_and(serde_json::Value::is_object) {
        return Some(None);
    }
    None
}

async fn read_reqwest_capped(mut resp: reqwest::Response, limit: usize) -> Result<Vec<u8>, ()> {
    let mut buf = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|_| ())? {
        if buf.len().saturating_add(chunk.len()) > limit {
            return Err(());
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(buf)
}

async fn forward_search(state: &ProxyState, req: Request<Incoming>) -> Response<ProxyBody> {
    let order = state.search_pool.order();
    if state.search_upstream.is_empty() || order.is_empty() {
        return error_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "search upstream unavailable",
        );
    }
    let body = match read_body_limited(req.into_body(), MAX_SEARCH_BODY_BYTES).await {
        Ok(b) => b,
        Err(status) => return error_response(status, "request body too large"),
    };
    let target = format!("{}/web-search", state.search_upstream);
    let mut last_failure: Option<(StatusCode, Bytes, Option<HeaderValue>)> = None;

    for (idx, stamp) in order {
        let key = state.search_pool.key(idx);
        let resp = match state
            .search_client
            .post(&target)
            .header(http::header::AUTHORIZATION, format!("Bearer {key}"))
            .header(http::header::CONTENT_TYPE, "application/json")
            .body(body.clone())
            .send()
            .await
        {
            Ok(r) => r,
            Err(_) => {
                last_failure = Some((
                    StatusCode::BAD_GATEWAY,
                    Bytes::from_static(br#"{"error":{"message":"upstream search error"}}"#),
                    None,
                ));
                continue;
            }
        };

        let status = resp.status();
        let ct = resp.headers().get(http::header::CONTENT_TYPE).cloned();
        if !status.is_success() {
            let code = status.as_u16();
            if is_retryable_search_code(code) {
                state.search_pool.fail(idx, Some(code));
                last_failure = Some((
                    status,
                    Bytes::from(format!(r#"{{"error":{{"message":"HTTP {code}"}}}}"#)),
                    None,
                ));
                continue;
            }
            let payload = read_reqwest_capped(resp, 64 * 1024)
                .await
                .unwrap_or_default();
            let mut builder = Response::builder().status(status);
            builder = builder.header(
                http::header::CONTENT_TYPE,
                ct.unwrap_or_else(|| HeaderValue::from_static("application/json")),
            );
            return builder.body(full_body(payload)).unwrap();
        }

        let payload = match read_reqwest_capped(resp, MAX_SEARCH_RESPONSE_BYTES).await {
            Ok(b) => b,
            Err(()) => {
                last_failure = Some((
                    StatusCode::BAD_GATEWAY,
                    Bytes::from_static(br#"{"error":{"message":"upstream search body failed"}}"#),
                    None,
                ));
                continue;
            }
        };

        if let Some(retry_code) = inspect_search_json_retry(&payload) {
            state.search_pool.fail(idx, retry_code);
            last_failure = Some((status, Bytes::from(payload), ct));
            continue;
        }

        state.search_pool.ok(idx, stamp);
        let mut builder = Response::builder().status(status);
        builder = builder.header(
            http::header::CONTENT_TYPE,
            ct.unwrap_or_else(|| HeaderValue::from_static("application/json")),
        );
        return builder.body(full_body(payload)).unwrap();
    }

    if let Some((status, payload, ct)) = last_failure {
        let mut builder = Response::builder().status(status);
        builder = builder.header(
            http::header::CONTENT_TYPE,
            ct.unwrap_or_else(|| HeaderValue::from_static("application/json")),
        );
        return builder.body(full_body(payload)).unwrap();
    }
    error_response(
        StatusCode::SERVICE_UNAVAILABLE,
        "search upstream unavailable",
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct MockUpstream {
        addr: String,
        shutdown: Option<oneshot::Sender<()>>,
        thread: Option<JoinHandle<()>>,
    }

    impl Drop for MockUpstream {
        fn drop(&mut self) {
            if let Some(tx) = self.shutdown.take() {
                let _ = tx.send(());
            }
            if let Some(h) = self.thread.take() {
                let _ = h.join();
            }
        }
    }

    fn spawn_mock_upstream<F>(handler: F) -> MockUpstream
    where
        F: Fn(Request<Bytes>) -> Response<ProxyBody> + Send + Sync + 'static,
    {
        let std_listener = StdTcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = std_listener.local_addr().unwrap().port();
        std_listener.set_nonblocking(true).unwrap();
        let (tx, mut rx) = oneshot::channel::<()>();
        let handler = Arc::new(handler);
        let thread = std::thread::spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            rt.block_on(async move {
                let listener = TcpListener::from_std(std_listener).unwrap();
                loop {
                    tokio::select! {
                        _ = &mut rx => break,
                        Ok((stream, _)) = listener.accept() => {
                            let io = TokioIo::new(stream);
                            let h = handler.clone();
                            tokio::spawn(async move {
                                let svc = service_fn(move |req: Request<Incoming>| {
                                    let h = h.clone();
                                    async move {
                                        let (parts, body) = req.into_parts();
                                        let bytes = body.collect().await.unwrap().to_bytes();
                                        let full = Request::from_parts(parts, bytes);
                                        Ok::<_, Infallible>(h(full))
                                    }
                                });
                                let _ = http1::Builder::new().serve_connection(io, svc).await;
                            });
                        }
                    }
                }
            });
        });
        MockUpstream {
            addr: format!("http://127.0.0.1:{port}"),
            shutdown: Some(tx),
            thread: Some(thread),
        }
    }

    fn test_client() -> reqwest::Client {
        reqwest::Client::builder().no_proxy().build().unwrap()
    }

    fn run_async<F: std::future::Future>(f: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(f)
    }

    #[test]
    fn rejects_missing_or_wrong_token_and_unsafe_paths() {
        let proxy = LocalProxy::start_with_config(LocalProxyConfig {
            chat_upstream: "http://127.0.0.1:1".into(),
            chat_key: ZeroizingString::new("real-chat-key".into()),
            image_upstream: "http://127.0.0.1:1".into(),
            image_key: ZeroizingString::new("real-image-key".into()),
            search_upstream: "http://127.0.0.1:1".into(),
            search_keys: vec![],
            no_proxy: true,
            cooldown_rate_limit: Duration::from_secs(60),
            cooldown_auth: Duration::from_secs(600),
        })
        .unwrap();
        let ep = proxy.endpoint();
        assert!(!format!("{ep:?}").contains(ep.token()), "Debug 不泄露令牌");

        run_async(async {
            let client = test_client();
            // 无令牌
            let r = client
                .post(format!("{}/responses", ep.chat_base_url()))
                .send()
                .await
                .unwrap();
            assert_eq!(r.status(), StatusCode::UNAUTHORIZED);

            // 错误令牌
            let r = client
                .post(format!("{}/responses", ep.chat_base_url()))
                .header("Authorization", "Bearer wrong-token")
                .send()
                .await
                .unwrap();
            assert_eq!(r.status(), StatusCode::UNAUTHORIZED);

            // 未知路径
            let r = client
                .get(format!("http://127.0.0.1:{}/unknown", ep.port))
                .header("Authorization", format!("Bearer {}", ep.token()))
                .send()
                .await
                .unwrap();
            assert_eq!(r.status(), StatusCode::NOT_FOUND);

            // 路径穿越（走原始 TCP 发包，避免 reqwest 客户端预先规范化 %2e%2e）
            let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", ep.port))
                .await
                .unwrap();
            let raw_req = format!(
                "POST /chat/v1/%2e%2e/admin HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                ep.port,
                ep.token()
            );
            tokio::io::AsyncWriteExt::write_all(&mut stream, raw_req.as_bytes())
                .await
                .unwrap();
            let mut resp_buf = Vec::new();
            tokio::io::AsyncReadExt::read_to_end(&mut stream, &mut resp_buf)
                .await
                .unwrap();
            let resp_text = String::from_utf8_lossy(&resp_buf);
            assert!(
                resp_text.starts_with("HTTP/1.1 403"),
                "期望 403，实际：{resp_text}"
            );
        });
        proxy.shutdown();
    }

    #[test]
    fn forwards_chat_sse_and_swaps_authorization_header() {
        let upstream = spawn_mock_upstream(|req| {
            assert_eq!(req.uri().path(), "/v1/responses");
            assert_eq!(req.uri().query(), Some("stream=1"));
            assert_eq!(
                req.headers()
                    .get("authorization")
                    .and_then(|v| v.to_str().ok()),
                Some("Bearer real-secret-chat-key")
            );
            assert_eq!(req.body().as_ref(), br#"{"model":"gpt-5.4"}"#);
            let chunks = vec![
                Ok::<_, io::Error>(Frame::data(Bytes::from_static(b"data: chunk1\n\n"))),
                Ok(Frame::data(Bytes::from_static(b"data: [DONE]\n\n"))),
            ];
            let stream = futures_util::stream::iter(chunks);
            Response::builder()
                .status(StatusCode::OK)
                .header("content-type", "text/event-stream")
                .body(BodyExt::boxed(StreamBody::new(stream)))
                .unwrap()
        });

        let proxy = LocalProxy::start_with_config(LocalProxyConfig {
            chat_upstream: format!("{}/v1", upstream.addr),
            chat_key: ZeroizingString::new("real-secret-chat-key".into()),
            image_upstream: String::new(),
            image_key: ZeroizingString::new(String::new()),
            search_upstream: String::new(),
            search_keys: vec![],
            no_proxy: true,
            cooldown_rate_limit: Duration::from_secs(60),
            cooldown_auth: Duration::from_secs(600),
        })
        .unwrap();
        let ep = proxy.endpoint();

        run_async(async {
            let client = test_client();
            let resp = client
                .post(format!("{}/responses?stream=1", ep.chat_base_url()))
                .header("Authorization", format!("Bearer {}", ep.token()))
                .header("Content-Type", "application/json")
                .body(r#"{"model":"gpt-5.4"}"#)
                .send()
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::OK);
            assert_eq!(
                resp.headers()
                    .get("content-type")
                    .and_then(|v| v.to_str().ok()),
                Some("text/event-stream")
            );
            let text = resp.text().await.unwrap();
            assert_eq!(text, "data: chunk1\n\ndata: [DONE]\n\n");
        });
    }

    #[test]
    fn forwards_image_json_and_multipart_with_real_key() {
        let upstream = spawn_mock_upstream(|req| {
            assert_eq!(
                req.headers()
                    .get("authorization")
                    .and_then(|v| v.to_str().ok()),
                Some("Bearer real-image-key")
            );
            let ct = req
                .headers()
                .get("content-type")
                .and_then(|v| v.to_str().ok())
                .unwrap_or_default()
                .to_owned();
            let body = format!(r#"{{"path":"{}","ct":"{ct}"}}"#, req.uri().path());
            Response::builder()
                .status(StatusCode::OK)
                .header("content-type", "application/json")
                .body(full_body(body))
                .unwrap()
        });

        let proxy = LocalProxy::start_with_config(LocalProxyConfig {
            chat_upstream: String::new(),
            chat_key: ZeroizingString::new(String::new()),
            image_upstream: format!("{}/v1", upstream.addr),
            image_key: ZeroizingString::new("real-image-key".into()),
            search_upstream: String::new(),
            search_keys: vec![],
            no_proxy: true,
            cooldown_rate_limit: Duration::from_secs(60),
            cooldown_auth: Duration::from_secs(600),
        })
        .unwrap();
        let ep = proxy.endpoint();

        run_async(async {
            let client = test_client();
            let resp = client
                .post(format!("{}/images/edits", ep.image_base_url()))
                .header("Authorization", format!("Bearer {}", ep.token()))
                .header("Content-Type", "multipart/form-data; boundary=BOUND")
                .body("--BOUND--\r\n")
                .send()
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::OK);
            let json: serde_json::Value = resp.json().await.unwrap();
            assert_eq!(json["path"], "/v1/images/edits");
            assert_eq!(json["ct"], "multipart/form-data; boundary=BOUND");
        });
    }

    #[test]
    fn search_rotates_keys_and_fails_over_on_rate_limit() {
        let calls = Arc::new(AtomicUsize::new(0));
        let seen = Arc::new(Mutex::new(Vec::<String>::new()));
        let seen_clone = seen.clone();
        let calls_clone = calls.clone();
        let upstream = spawn_mock_upstream(move |req| {
            let auth = req
                .headers()
                .get("authorization")
                .and_then(|v| v.to_str().ok())
                .unwrap_or_default()
                .to_owned();
            seen_clone.lock().unwrap().push(auth.clone());
            let n = calls_clone.fetch_add(1, Ordering::SeqCst);
            if n == 0 {
                // 第一把密钥触发限流（HTTP 429），应立刻切到第二把
                return Response::builder()
                    .status(StatusCode::TOO_MANY_REQUESTS)
                    .body(full_body(r#"{"code":429}"#))
                    .unwrap();
            }
            Response::builder()
                .status(StatusCode::OK)
                .header("content-type", "application/json")
                .body(full_body(format!(
                    r#"{{"code":200,"data":{{"webPages":{{"value":[]}}}},"used":"{auth}"}}"#
                )))
                .unwrap()
        });

        let proxy = LocalProxy::start_with_config(LocalProxyConfig {
            chat_upstream: String::new(),
            chat_key: ZeroizingString::new(String::new()),
            image_upstream: String::new(),
            image_key: ZeroizingString::new(String::new()),
            search_upstream: format!("{}/v1", upstream.addr),
            search_keys: vec![
                ZeroizingString::new("search-key-1".into()),
                ZeroizingString::new("search-key-2".into()),
            ],
            no_proxy: true,
            cooldown_rate_limit: Duration::from_secs(60),
            cooldown_auth: Duration::from_secs(600),
        })
        .unwrap();
        let ep = proxy.endpoint();

        run_async(async {
            let client = test_client();
            let resp = client
                .post(format!("{}/web-search", ep.search_base_url()))
                .header("Authorization", format!("Bearer {}", ep.token()))
                .header("Content-Type", "application/json")
                .body(r#"{"query":"rust"}"#)
                .send()
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::OK);
            let body: serde_json::Value = resp.json().await.unwrap();
            assert_eq!(body["used"], "Bearer search-key-2");

            // 第二次请求：key-1 仍在冷却，应直接用 key-2
            let resp2 = client
                .post(format!("{}/web-search", ep.search_base_url()))
                .header("Authorization", format!("Bearer {}", ep.token()))
                .header("Content-Type", "application/json")
                .body(r#"{"query":"tauri"}"#)
                .send()
                .await
                .unwrap();
            assert_eq!(resp2.status(), StatusCode::OK);
            let body2: serde_json::Value = resp2.json().await.unwrap();
            assert_eq!(body2["used"], "Bearer search-key-2");
        });

        assert_eq!(
            seen.lock().unwrap().as_slice(),
            &[
                "Bearer search-key-1".to_owned(),
                "Bearer search-key-2".to_owned(),
                "Bearer search-key-2".to_owned(),
            ]
        );
    }
}
