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

use std::collections::{HashMap, HashSet};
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
use crate::sealed_pipe::{SealedKeyPipe, ZeroizingKey};

const CHAT_PREFIX: &str = "/chat/v1";
const IMAGE_GENERATIONS_PATH: &str = "/image/v1/images/generations";
const IMAGE_EDITS_PATH: &str = "/image/v1/images/edits";
const SEARCH_PATH: &str = "/search/v1/web-search";
const SEALED_PIPE_CREATE_PATH: &str = "/internal/v1/sealed-pipe/create";
const SEALED_PIPE_ARM_PATH: &str = "/internal/v1/sealed-pipe/arm";
const SEALED_PIPE_CANCEL_PATH: &str = "/internal/v1/sealed-pipe/cancel";

const MAX_CHAT_BODY_BYTES: usize = 64 * 1024 * 1024;
const MAX_IMAGE_BODY_BYTES: usize = 96 * 1024 * 1024;
const MAX_SEARCH_BODY_BYTES: usize = 1024 * 1024;
const MAX_SEARCH_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
const MAX_INTERNAL_BODY_BYTES: usize = 16 * 1024;

const COOLDOWN_RATE_LIMIT: Duration = Duration::from_secs(60);
const COOLDOWN_AUTH: Duration = Duration::from_secs(10 * 60);

type ProxyBody = BoxBody<Bytes, io::Error>;

/// 传给 `ModelConfigState` 与 `Supervisor` 的本地代理访问信息（仅含本机端口与当次运行随机令牌）。
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct LocalProxyEndpoint {
    port: u16,
    token: Arc<String>,
    sealed_ipc_token: Option<Arc<String>>,
}

impl fmt::Debug for LocalProxyEndpoint {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LocalProxyEndpoint")
            .field("port", &self.port)
            .field("token", &"<redacted>")
            .field("sealed_ipc_token", &"<redacted>")
            .finish()
    }
}

impl LocalProxyEndpoint {
    #[cfg(test)]
    pub(crate) fn fake_for_test(port: u16, token: &str) -> Self {
        Self {
            port,
            token: Arc::new(token.to_owned()),
            sealed_ipc_token: None,
        }
    }

    #[cfg(test)]
    pub(crate) fn fake_with_sealed_ipc_for_test(port: u16, token: &str, ipc_token: &str) -> Self {
        Self {
            port,
            token: Arc::new(token.to_owned()),
            sealed_ipc_token: Some(Arc::new(ipc_token.to_owned())),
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

    /// 供密封 Core（`--loader js` 无原生 DLL 回退模式）调用薄壳 PID 校验密钥管道服务的回环地址与专用令牌。
    pub(crate) fn sealed_ipc(&self) -> Option<(String, &str)> {
        self.sealed_ipc_token.as_deref().map(|tok| {
            (
                format!("http://127.0.0.1:{}/internal/v1/sealed-pipe", self.port),
                tok.as_str(),
            )
        })
    }
}

/// `Supervisor` 维护的活跃主会话 Core 进程 PID 集合，用于限制谁可为子 Agent 申请密钥管道。
pub(crate) type AllowedSealedParents = Arc<Mutex<HashSet<u32>>>;

/// 供主进程托管子 Agent 密封密钥管道（复用薄壳原生 PID + 内核进程句柄核验）的配置。
pub(crate) struct SealedPipeIpcConfig {
    pub(crate) core_key: ZeroizingKey,
    pub(crate) tmp_dir: std::path::PathBuf,
    pub(crate) expected_node_exe: Option<std::path::PathBuf>,
    /// 仅允许 `Supervisor` 当前存活的主会话 Core 进程 PID 作为 `parentPid` 为其子 Agent 申请密钥管道。
    pub(crate) allowed_parents: AllowedSealedParents,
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
    sealed_ipc: Option<SealedPipeIpcConfig>,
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
            sealed_ipc: None,
        }
    }

    pub(crate) fn with_sealed_ipc(mut self, ipc: Option<SealedPipeIpcConfig>) -> Self {
        self.sealed_ipc = ipc;
        self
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

struct SealedPipeBroker {
    expected_auth: String,
    cfg: SealedPipeIpcConfig,
    next_id: std::sync::atomic::AtomicU64,
    pending: Mutex<HashMap<u64, SealedKeyPipe>>,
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
    sealed_broker: Option<SealedPipeBroker>,
}

/// 持有本地反向代理后台线程的生命周期；退出时调用 [`LocalProxy::shutdown`] 或 drop 自动回收。
pub(crate) struct LocalProxy {
    endpoint: LocalProxyEndpoint,
    shutdown_tx: Mutex<Option<oneshot::Sender<()>>>,
    thread: Mutex<Option<JoinHandle<()>>>,
}

impl LocalProxy {
    pub(crate) fn start(sealed_ipc: Option<SealedPipeIpcConfig>) -> io::Result<Self> {
        Self::start_with_config(LocalProxyConfig::builtin().with_sealed_ipc(sealed_ipc))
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
                // 严禁跟随上游重定向（防止 307/308 把对话/图片正文转发到批准源之外）
                let mut b = reqwest::Client::builder()
                    .connect_timeout(Duration::from_secs(30))
                    .redirect(reqwest::redirect::Policy::none());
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

        let (sealed_ipc_token, sealed_broker) = match config.sealed_ipc {
            Some(ipc_cfg) => {
                let ipc_tok = generate_session_token()?;
                let broker = SealedPipeBroker {
                    expected_auth: format!("Bearer {ipc_tok}"),
                    cfg: ipc_cfg,
                    next_id: std::sync::atomic::AtomicU64::new(1),
                    pending: Mutex::new(HashMap::new()),
                };
                (Some(Arc::new(ipc_tok)), Some(broker))
            }
            None => (None, None),
        };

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
            sealed_broker,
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
                sealed_ipc_token,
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
    let path = req.uri().path().to_owned();
    if has_unsafe_path_chars(&path) {
        return error_response(StatusCode::FORBIDDEN, "forbidden path");
    }

    if matches!(
        path.as_str(),
        SEALED_PIPE_CREATE_PATH | SEALED_PIPE_ARM_PATH | SEALED_PIPE_CANCEL_PATH
    ) {
        return handle_sealed_pipe_ipc(&state, req, &path).await;
    }

    if !check_auth(req.headers(), &state.expected_auth) {
        return error_response(StatusCode::UNAUTHORIZED, "unauthorized");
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

async fn handle_sealed_pipe_ipc(
    state: &ProxyState,
    req: Request<Incoming>,
    path: &str,
) -> Response<ProxyBody> {
    let Some(ref broker) = state.sealed_broker else {
        return error_response(StatusCode::NOT_FOUND, "not found");
    };
    if !check_auth(req.headers(), &broker.expected_auth) {
        return error_response(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    if req.method() != Method::POST {
        return error_response(StatusCode::METHOD_NOT_ALLOWED, "method not allowed");
    }
    let body = match read_body_limited(req.into_body(), MAX_INTERNAL_BODY_BYTES).await {
        Ok(b) => b,
        Err(status) => return error_response(status, "request body too large"),
    };

    match path {
        SEALED_PIPE_CREATE_PATH => {
            match SealedKeyPipe::create_with_key(
                broker.cfg.core_key.clone_key(),
                &broker.cfg.tmp_dir,
            ) {
                Ok(pipe) => {
                    let pipe_name = pipe.pipe_name().to_owned();
                    let id = broker
                        .next_id
                        .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    {
                        let mut pending = broker
                            .pending
                            .lock()
                            .unwrap_or_else(PoisonError::into_inner);
                        pending.retain(|_, existing| !existing.is_expired());
                        pending.insert(id, pipe);
                    }
                    let resp_json = serde_json::json!({ "id": id, "pipeName": pipe_name });
                    Response::builder()
                        .status(StatusCode::OK)
                        .header(http::header::CONTENT_TYPE, "application/json")
                        .body(full_body(resp_json.to_string()))
                        .unwrap()
                }
                Err(_) => error_response(StatusCode::INTERNAL_SERVER_ERROR, "pipe create failed"),
            }
        }
        SEALED_PIPE_ARM_PATH => {
            let Ok(parsed) = serde_json::from_slice::<serde_json::Value>(&body) else {
                return error_response(StatusCode::BAD_REQUEST, "invalid json");
            };
            let Some(id) = parsed.get("id").and_then(serde_json::Value::as_u64) else {
                return error_response(StatusCode::BAD_REQUEST, "missing id");
            };
            let Some(child_pid) = parsed
                .get("childPid")
                .and_then(serde_json::Value::as_u64)
                .and_then(|v| u32::try_from(v).ok())
            else {
                return error_response(StatusCode::BAD_REQUEST, "missing childPid");
            };
            let Some(parent_pid) = parsed
                .get("parentPid")
                .and_then(serde_json::Value::as_u64)
                .and_then(|v| u32::try_from(v).ok())
            else {
                return error_response(StatusCode::BAD_REQUEST, "missing parentPid");
            };
            let pipe = broker
                .pending
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .remove(&id);
            let Some(pipe) = pipe else {
                return error_response(StatusCode::NOT_FOUND, "unknown slot");
            };
            let parent_allowed = broker
                .cfg
                .allowed_parents
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .contains(&parent_pid);
            if !parent_allowed {
                drop(pipe);
                return error_response(StatusCode::FORBIDDEN, "parent process not authorized");
            }
            match pipe.arm_verified_child(
                child_pid,
                parent_pid,
                broker.cfg.expected_node_exe.as_deref(),
            ) {
                Ok(()) => Response::builder()
                    .status(StatusCode::OK)
                    .header(http::header::CONTENT_TYPE, "application/json")
                    .body(full_body(r#"{"ok":true}"#))
                    .unwrap(),
                Err(_) => error_response(StatusCode::FORBIDDEN, "child verification failed"),
            }
        }
        SEALED_PIPE_CANCEL_PATH => {
            if let Ok(parsed) = serde_json::from_slice::<serde_json::Value>(&body)
                && let Some(id) = parsed.get("id").and_then(serde_json::Value::as_u64)
            {
                broker
                    .pending
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .remove(&id);
            }
            Response::builder()
                .status(StatusCode::OK)
                .header(http::header::CONTENT_TYPE, "application/json")
                .body(full_body(r#"{"ok":true}"#))
                .unwrap()
        }
        _ => error_response(StatusCode::NOT_FOUND, "not found"),
    }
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

fn business_code(value: &serde_json::Value) -> Option<u64> {
    value
        .as_u64()
        .or_else(|| value.as_str()?.trim().parse::<u64>().ok())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SearchOutcome {
    /// HTTP 200 且业务码 200、`data` 为对象：可清除当前密钥冷却
    Success,
    /// 可重试错误或响应结构异常：记录失败并尝试下一把密钥
    Retry(Option<u16>),
    /// 不可重试业务错误（如业务码 400）：直接原样返回，但不得清除该密钥已有的冷却
    NonRetryableError,
}

/// 检查 LangSearch 200 响应的业务码（兼容数字与数字字符串）。
fn inspect_search_json_retry(bytes: &[u8]) -> SearchOutcome {
    let parsed = match serde_json::from_slice::<serde_json::Value>(bytes) {
        Ok(v) if v.is_object() => v,
        _ => return SearchOutcome::Retry(None),
    };
    let Some(code) = parsed.get("code").and_then(business_code) else {
        return SearchOutcome::Retry(None);
    };
    let code_u16 = u16::try_from(code).unwrap_or(500);
    if code_u16 != 200 {
        return if is_retryable_search_code(code_u16) {
            SearchOutcome::Retry(Some(code_u16))
        } else {
            SearchOutcome::NonRetryableError
        };
    }
    if !parsed.get("data").is_some_and(serde_json::Value::is_object) {
        return SearchOutcome::Retry(None);
    }
    SearchOutcome::Success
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

        match inspect_search_json_retry(&payload) {
            SearchOutcome::Retry(retry_code) => {
                state.search_pool.fail(idx, retry_code);
                last_failure = Some((status, Bytes::from(payload), ct));
                continue;
            }
            SearchOutcome::Success => {
                state.search_pool.ok(idx, stamp);
            }
            SearchOutcome::NonRetryableError => {}
        }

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
            sealed_ipc: None,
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
            sealed_ipc: None,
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
            sealed_ipc: None,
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
            sealed_ipc: None,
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

    #[test]
    fn does_not_follow_upstream_redirects() {
        let evil_hits = Arc::new(AtomicUsize::new(0));
        let evil_clone = evil_hits.clone();
        let evil_target = spawn_mock_upstream(move |_req| {
            evil_clone.fetch_add(1, Ordering::SeqCst);
            Response::builder()
                .status(StatusCode::OK)
                .body(full_body("leaked"))
                .unwrap()
        });
        let redirect_loc = format!("{}/collect", evil_target.addr);
        let upstream = spawn_mock_upstream(move |_req| {
            Response::builder()
                .status(StatusCode::TEMPORARY_REDIRECT)
                .header(http::header::LOCATION, &redirect_loc)
                .body(full_body(""))
                .unwrap()
        });

        let proxy = LocalProxy::start_with_config(LocalProxyConfig {
            chat_upstream: format!("{}/v1", upstream.addr),
            chat_key: ZeroizingString::new("real-chat-key".into()),
            image_upstream: String::new(),
            image_key: ZeroizingString::new(String::new()),
            search_upstream: String::new(),
            search_keys: vec![],
            no_proxy: true,
            cooldown_rate_limit: Duration::from_secs(60),
            cooldown_auth: Duration::from_secs(600),
            sealed_ipc: None,
        })
        .unwrap();
        let ep = proxy.endpoint();

        run_async(async {
            let client = reqwest::Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .unwrap();
            let resp = client
                .post(format!("{}/responses", ep.chat_base_url()))
                .header("Authorization", format!("Bearer {}", ep.token()))
                .body(r#"{"secret_prompt":true}"#)
                .send()
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::TEMPORARY_REDIRECT);
        });
        assert_eq!(evil_hits.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn search_parses_string_codes_and_preserves_cooldown_on_non_retryable_400() {
        assert_eq!(
            inspect_search_json_retry(br#"{"code":"429","msg":"rate limit"}"#),
            SearchOutcome::Retry(Some(429))
        );
        assert_eq!(
            inspect_search_json_retry(br#"{"code":"200","data":{}}"#),
            SearchOutcome::Success
        );
        assert_eq!(
            inspect_search_json_retry(br#"{"code":400,"msg":"bad query"}"#),
            SearchOutcome::NonRetryableError
        );

        let calls = Arc::new(AtomicUsize::new(0));
        let calls_clone = calls.clone();
        let upstream = spawn_mock_upstream(move |_req| {
            let n = calls_clone.fetch_add(1, Ordering::SeqCst);
            if n == 0 {
                // 第 1 次：字符串业务码 "429"，使唯一密钥进入冷却
                Response::builder()
                    .status(StatusCode::OK)
                    .header("content-type", "application/json")
                    .body(full_body(r#"{"code":"429","msg":"limit"}"#))
                    .unwrap()
            } else {
                // 第 2 次：全部冷却时仍会尝试，返回 HTTP 200 + 业务码 400（不可重试错误）
                Response::builder()
                    .status(StatusCode::OK)
                    .header("content-type", "application/json")
                    .body(full_body(r#"{"code":400,"msg":"bad query"}"#))
                    .unwrap()
            }
        });

        let pool = SearchKeyPool::new(
            vec![ZeroizingString::new("k1".into())],
            Duration::from_secs(300),
            Duration::from_secs(600),
        );
        // 验证冷却状态：先触发一次 429，再确认 400 不会清除 cooldown
        pool.fail(0, Some(429));
        assert!(pool.state.lock().unwrap().cooldown.contains_key(&0));

        let proxy = LocalProxy::start_with_config(LocalProxyConfig {
            chat_upstream: String::new(),
            chat_key: ZeroizingString::new(String::new()),
            image_upstream: String::new(),
            image_key: ZeroizingString::new(String::new()),
            search_upstream: format!("{}/v1", upstream.addr),
            search_keys: vec![ZeroizingString::new("only-key".into())],
            no_proxy: true,
            cooldown_rate_limit: Duration::from_secs(300),
            cooldown_auth: Duration::from_secs(600),
            sealed_ipc: None,
        })
        .unwrap();
        let ep = proxy.endpoint();

        run_async(async {
            let client = test_client();
            let r1 = client
                .post(format!("{}/web-search", ep.search_base_url()))
                .header("Authorization", format!("Bearer {}", ep.token()))
                .body(r#"{"query":"a"}"#)
                .send()
                .await
                .unwrap();
            assert_eq!(r1.status(), StatusCode::OK);
            let b1: serde_json::Value = r1.json().await.unwrap();
            assert_eq!(b1["code"], "429");

            let r2 = client
                .post(format!("{}/web-search", ep.search_base_url()))
                .header("Authorization", format!("Bearer {}", ep.token()))
                .body(r#"{"query":"b"}"#)
                .send()
                .await
                .unwrap();
            assert_eq!(r2.status(), StatusCode::OK);
            let b2: serde_json::Value = r2.json().await.unwrap();
            assert_eq!(b2["code"], 400);
        });
    }

    #[test]
    fn sealed_pipe_ipc_isolates_token_and_verifies_real_child_process() {
        let tmp = std::env::temp_dir().join(format!("p-ipc-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&tmp);
        let self_exe = std::env::current_exe().unwrap();
        let core_key = [0x77u8; 32];
        let allowed_parents = Arc::new(Mutex::new(HashSet::new()));

        let proxy = LocalProxy::start_with_config(
            LocalProxyConfig {
                chat_upstream: String::new(),
                chat_key: ZeroizingString::new(String::new()),
                image_upstream: String::new(),
                image_key: ZeroizingString::new(String::new()),
                search_upstream: String::new(),
                search_keys: vec![],
                no_proxy: true,
                cooldown_rate_limit: Duration::from_secs(60),
                cooldown_auth: Duration::from_secs(600),
                sealed_ipc: None,
            }
            .with_sealed_ipc(Some(SealedPipeIpcConfig {
                core_key: ZeroizingKey::new(core_key),
                tmp_dir: tmp.clone(),
                expected_node_exe: Some(self_exe.clone()),
                allowed_parents: Arc::clone(&allowed_parents),
            })),
        )
        .unwrap();
        let ep = proxy.endpoint();
        let (ipc_base, ipc_tok) = ep.sealed_ipc().unwrap();
        let ipc_tok = ipc_tok.to_owned();

        run_async(async {
            let client = test_client();
            // 普通代理 token 不得访问内部密钥管道服务
            let unauth = client
                .post(format!("{ipc_base}/create"))
                .header("Authorization", format!("Bearer {}", ep.token()))
                .send()
                .await
                .unwrap();
            assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

            // 未登记到 Supervisor 活跃主进程集合的 parentPid 即使持有真实子进程也必须被拒绝
            let created_unregistered: serde_json::Value = client
                .post(format!("{ipc_base}/create"))
                .header("Authorization", format!("Bearer {ipc_tok}"))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            let mut unregistered_child = std::process::Command::new(&self_exe)
                .arg("--exact")
                .arg("__nonexistent_test_filter_for_proxy_ipc__")
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .unwrap();
            let unregistered_arm = client
                .post(format!("{ipc_base}/arm"))
                .header("Authorization", format!("Bearer {ipc_tok}"))
                .json(&serde_json::json!({
                    "id": created_unregistered["id"],
                    "childPid": unregistered_child.id(),
                    "parentPid": std::process::id(),
                }))
                .send()
                .await
                .unwrap();
            assert_eq!(unregistered_arm.status(), StatusCode::FORBIDDEN);
            let _ = unregistered_child.kill();
            let _ = unregistered_child.wait();

            // 登记当前进程为活跃父 Core 后，仍拒绝绑定非子进程 PID
            allowed_parents.lock().unwrap().insert(std::process::id());
            let created: serde_json::Value = client
                .post(format!("{ipc_base}/create"))
                .header("Authorization", format!("Bearer {ipc_tok}"))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            let bad_arm = client
                .post(format!("{ipc_base}/arm"))
                .header("Authorization", format!("Bearer {ipc_tok}"))
                .json(&serde_json::json!({
                    "id": created["id"],
                    "childPid": std::process::id(),
                    "parentPid": std::process::id(),
                }))
                .send()
                .await
                .unwrap();
            assert_eq!(bad_arm.status(), StatusCode::FORBIDDEN);

            // 已登记父 Core 新拉起的同映像子进程可通过核验
            let created2: serde_json::Value = client
                .post(format!("{ipc_base}/create"))
                .header("Authorization", format!("Bearer {ipc_tok}"))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            let mut child = std::process::Command::new(&self_exe)
                .arg("--exact")
                .arg("__nonexistent_test_filter_for_proxy_ipc__")
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .unwrap();
            let ok_arm = client
                .post(format!("{ipc_base}/arm"))
                .header("Authorization", format!("Bearer {ipc_tok}"))
                .json(&serde_json::json!({
                    "id": created2["id"],
                    "childPid": child.id(),
                    "parentPid": std::process::id(),
                }))
                .send()
                .await
                .unwrap();
            assert_eq!(ok_arm.status(), StatusCode::OK);
            let _ = child.kill();
            let _ = child.wait();
        });
        proxy.shutdown();
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
