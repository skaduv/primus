//! 渠道插件宿主（ADR 0031）：托管市场安装的外部消息渠道插件（如微信 ClawBot），
//! 通过内置 `node.exe` + stdio JSONL 桥接外部消息与 Core 会话。
//!
//! - 薄壳不理解任何 IM 协议：扫码、长轮询、媒体加解密全在市场插件内完成；
//!   薄壳只负责子进程监管（独立 `Job::new_channel`，不授予 `--secret`）、
//!   数据目录隔离（`<用户根>/app/channels/<名>/`，约束 C2）、状态转发与 Core 会话桥接。
//! - 渠道消息在闲聊目录以无人值守 `edit` 模式运行（复用 `open_channel` 与 `primus-guard` 硬限制），
//!   每轮结束后立即关闭 Core 释放名额与文件锁，会话文件照常进会话列表，电脑端随时可打开续聊。
//! - 支持按 `conversationId` 隔离会话映射，支持文本与图片双向收发，以及 `/new`、`/stop` 两条内置快捷指令。

use std::collections::HashMap;
use std::fs;
use std::io::{self, BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender, SyncSender, TrySendError};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Manager};

use crate::attachments;
use crate::job::Job;
use crate::market::{MarketDirs, check_kind};
use crate::paths::DataPaths;
use crate::rpc_bridge::CoreBatch;
use crate::sessions::{AppSessions, SessionError};
use crate::supervisor::{Supervisor, SupervisorError};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
const TURN_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const ABORT_GRACE: Duration = Duration::from_secs(20);
const POLL_STEP: Duration = Duration::from_secs(1);
const STOP_WRITE_TIMEOUT: Duration = Duration::from_millis(500);
const INBOUND_QUEUE_CAP: usize = 32;
const MAX_LINE_BYTES: usize = 4 * 1024 * 1024;
const MAX_INBOUND_IMAGES: usize = 4;
const IMAGE_MAX_EDGE: u32 = 1568;
const CREDENTIALS_FILE: &str = "credentials.json";
const SESSION_FILE: &str = "session.json";
const MEDIA_DIR: &str = "media";
const DIALOG_METHODS: &[&str] = &["select", "confirm", "input", "editor"];

/// 推给前端的渠道连接状态（`channel_status` / `channel_watch`）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ChannelStatus {
    pub plugin: String,
    /// `disconnected` | `connecting` | `qr` | `scanned` | `need_pin` | `connected` | `expired` | `error`
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub qr_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

impl ChannelStatus {
    pub(crate) fn disconnected(plugin: &str) -> Self {
        Self {
            plugin: plugin.to_owned(),
            state: "disconnected".into(),
            qr_url: None,
            account: None,
            message: None,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InboundMessage {
    conversation_id: String,
    #[serde(default)]
    text: String,
    #[serde(default)]
    images: Vec<String>,
}

/// 按 `conversationId` 隔离的会话映射持久化文件（兼容读取旧单会话 `sessionFile` 字段）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionStore {
    #[serde(default)]
    conversations: HashMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    session_file: Option<String>,
}

type StatusListener = Box<dyn Fn(ChannelStatus) + Send + Sync>;

#[derive(Default)]
struct SessionGate {
    stopped: bool,
    active_session: Option<String>,
}

struct RunningPlugin {
    stdin: Arc<Mutex<Option<ChildStdin>>>,
    child: Arc<Mutex<Option<Child>>>,
    job: Arc<Mutex<Option<Job>>>,
    stop: Arc<AtomicBool>,
    session_gate: Arc<Mutex<SessionGate>>,
}

impl RunningPlugin {
    fn send_json(&self, value: &Value) -> io::Result<()> {
        let mut guard = lock(&self.stdin);
        let Some(stdin) = guard.as_mut() else {
            return Err(io::Error::new(io::ErrorKind::BrokenPipe, "渠道进程已关闭"));
        };
        let mut line = serde_json::to_vec(value).map_err(io::Error::other)?;
        line.push(b'\n');
        stdin.write_all(&line)?;
        stdin.flush()
    }

    /// 标记停止并取出当前活动会话键（与 `register_session` 共享同一把锁，杜绝断开后仍提交 prompt）。
    fn mark_stopped_and_take_session(&self) -> Option<String> {
        self.stop.store(true, Ordering::Release);
        let mut gate = lock(&self.session_gate);
        gate.stopped = true;
        gate.active_session.take()
    }

    /// 登记刚打开的 Core 会话；若停止已发生返回 `false`（调用方必须立即关闭会话且不提交 prompt）。
    fn register_session(&self, key: &str) -> bool {
        let mut gate = lock(&self.session_gate);
        if gate.stopped || self.stop.load(Ordering::Acquire) {
            return false;
        }
        gate.active_session = Some(key.to_owned());
        true
    }

    fn clear_session(&self, key: &str) {
        let mut gate = lock(&self.session_gate);
        if gate.active_session.as_deref() == Some(key) {
            gate.active_session = None;
        }
    }

    fn current_session(&self) -> Option<String> {
        lock(&self.session_gate).active_session.clone()
    }

    /// 幂等回收子进程与作业：不依赖获取 `stdin` 锁，确保阻塞写入或意外 EOF 都可彻底终止并 `wait` 回收。
    fn reap_process(&self) {
        self.stop.store(true, Ordering::Release);
        if let Some(job) = lock(&self.job).take() {
            let _ = job.terminate();
        }
        if let Some(mut child) = lock(&self.child).take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        if let Ok(mut guard) = self.stdin.try_lock() {
            drop(guard.take());
        }
    }

    /// 限时尝试发送协议停止命令（`logout` / `stop`），超时或管道阻塞时直接强杀回收，绝不卡死断开与退出流程。
    fn stop_process(&self, send_logout: bool) {
        self.mark_stopped_and_take_session();
        let cmd = if send_logout {
            json!({ "type": "logout" })
        } else {
            json!({ "type": "stop" })
        };
        let stdin_arc = Arc::clone(&self.stdin);
        let (done_tx, done_rx) = mpsc::sync_channel::<()>(1);
        let spawned = std::thread::Builder::new()
            .name("primus-ch-stop".into())
            .spawn(move || {
                if let Ok(mut guard) = stdin_arc.try_lock() {
                    if let Some(stdin) = guard.as_mut()
                        && let Ok(mut line) = serde_json::to_vec(&cmd)
                    {
                        line.push(b'\n');
                        let _ = stdin.write_all(&line);
                        let _ = stdin.flush();
                    }
                    drop(guard.take());
                }
                let _ = done_tx.try_send(());
            });
        if spawned.is_ok() {
            let _ = done_rx.recv_timeout(STOP_WRITE_TIMEOUT);
        }
        self.reap_process();
    }
}

#[derive(Default)]
struct Inner {
    statuses: HashMap<String, ChannelStatus>,
    running: HashMap<String, Arc<RunningPlugin>>,
    shutting_down: bool,
}

/// 渠道插件宿主，注册为 Tauri 托管状态。
pub(crate) struct ChannelHost {
    root: PathBuf,
    inner: Mutex<Inner>,
    listener: Mutex<Option<StatusListener>>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

impl ChannelHost {
    pub(crate) fn new(paths: &DataPaths) -> Self {
        Self {
            root: paths.app_dir().join("channels"),
            inner: Mutex::new(Inner::default()),
            listener: Mutex::new(None),
        }
    }

    pub(crate) fn data_dir(&self, name: &str) -> PathBuf {
        self.root.join(name)
    }

    pub(crate) fn is_running(&self, name: &str) -> bool {
        lock(&self.inner).running.contains_key(name)
    }

    pub(crate) fn set_listener(&self, listener: impl Fn(ChannelStatus) + Send + Sync + 'static) {
        *lock(&self.listener) = Some(Box::new(listener));
    }

    pub(crate) fn status(&self, name: &str) -> ChannelStatus {
        lock(&self.inner)
            .statuses
            .get(name)
            .cloned()
            .unwrap_or_else(|| ChannelStatus::disconnected(name))
    }

    /// 已连接（在线收发消息）的渠道数量，用于托盘保活与退出提示。
    pub(crate) fn connected_count(&self) -> usize {
        lock(&self.inner)
            .statuses
            .values()
            .filter(|s| s.state == "connected")
            .count()
    }

    fn emit_status(&self, status: ChannelStatus) {
        if let Some(listener) = lock(&self.listener).as_ref() {
            listener(status);
        }
    }

    fn update_status(&self, status: ChannelStatus) {
        let should_emit = {
            let mut inner = lock(&self.inner);
            let prev = inner.statuses.get(&status.plugin);
            if prev == Some(&status) {
                false
            } else {
                inner.statuses.insert(status.plugin.clone(), status.clone());
                true
            }
        };
        if should_emit {
            self.emit_status(status);
        }
    }

    /// 仅当 `proc` 仍是当前登记的渠道实例且宿主未退出时更新状态，防止已移除的旧进程覆盖当前状态。
    fn update_status_for(&self, proc: &Arc<RunningPlugin>, status: ChannelStatus) {
        let should_emit = {
            let mut inner = lock(&self.inner);
            let is_current = !inner.shutting_down
                && inner
                    .running
                    .get(&status.plugin)
                    .is_some_and(|p| Arc::ptr_eq(p, proc));
            if !is_current || inner.statuses.get(&status.plugin) == Some(&status) {
                false
            } else {
                inner.statuses.insert(status.plugin.clone(), status.clone());
                true
            }
        };
        if should_emit {
            self.emit_status(status);
        }
    }

    /// 清除渠道数据目录（明文凭据、游标与会话映射）；目录原本不存在或删除成功返回 `Ok(())`，否则返回可重试错误。
    pub(crate) fn clear_data(&self, name: &str) -> Result<(), String> {
        check_kind("plugin", name).map_err(|e| e.to_string())?;
        let dir = self.data_dir(name);
        if !dir.exists() {
            return Ok(());
        }
        if crate::skills::is_link(&dir) {
            return Err("渠道数据目录是符号链接，拒绝自动删除，请手动检查后重试".into());
        }
        fs::remove_dir_all(&dir).map_err(|e| format!("清除渠道凭据目录失败，请关闭占用后重试：{e}"))
    }

    /// 开始连接（扫码登录）：校验插件已安装且已启用，拉起渠道进程并发送 `auth_start`。
    pub(crate) fn connect(&self, app: &AppHandle, name: &str) -> Result<ChannelStatus, String> {
        self.launch(app, name, "auth_start")
    }

    /// 自动恢复已有凭据的渠道连接（启动时调用）。
    pub(crate) fn start_if_saved(&self, app: &AppHandle, name: &str) {
        if self.data_dir(name).join(CREDENTIALS_FILE).is_file()
            && let Err(e) = self.launch(app, name, "start")
        {
            eprintln!("[channels] 自动连接 {name} 失败：{e}");
        }
    }

    /// 提交手机端验证码（风控触发 `need_pin` 时）。
    pub(crate) fn auth_input(&self, name: &str, code: &str) -> Result<(), String> {
        check_kind("plugin", name).map_err(|e| e.to_string())?;
        let trimmed = code.trim();
        if trimmed.is_empty() || trimmed.len() > 32 {
            return Err("验证码无效".into());
        }
        let proc = lock(&self.inner)
            .running
            .get(name)
            .cloned()
            .ok_or_else(|| "渠道未在连接中，请重新点击连接".to_string())?;
        proc.send_json(&json!({ "type": "auth_submit", "code": trimmed }))
            .map_err(|e| format!("发送验证码失败：{e}"))
    }

    /// 断开渠道连接；`clear_data` 为真时清除本机明文凭据、游标与会话映射，删除失败时返回错误且保持已停止状态。
    pub(crate) fn disconnect(
        &self,
        app: &AppHandle,
        name: &str,
        clear_data: bool,
    ) -> Result<(), String> {
        check_kind("plugin", name).map_err(|e| e.to_string())?;
        let proc = lock(&self.inner).running.remove(name);
        if let Some(proc) = proc {
            if let Some(key) = proc.mark_stopped_and_take_session() {
                let sessions = app.state::<AppSessions>();
                let supervisor = app.state::<Supervisor>();
                let _ = sessions.send(&supervisor, &key, &json!({ "type": "abort" }));
            }
            proc.stop_process(clear_data);
        }
        self.update_status(ChannelStatus::disconnected(name));
        if clear_data {
            self.clear_data(name)?;
        }
        Ok(())
    }

    /// 应用退出时停止全部渠道子进程。
    pub(crate) fn shutdown(&self) {
        let running: Vec<Arc<RunningPlugin>> = {
            let mut inner = lock(&self.inner);
            inner.shutting_down = true;
            inner.running.drain().map(|(_, p)| p).collect()
        };
        for proc in running {
            proc.stop_process(false);
        }
    }

    fn rollback_launch(&self, name: &str, proc: &Arc<RunningPlugin>) {
        let removed = {
            let mut inner = lock(&self.inner);
            let same = inner
                .running
                .get(name)
                .is_some_and(|p| Arc::ptr_eq(p, proc));
            if same {
                inner.running.remove(name);
            }
            same
        };
        proc.reap_process();
        if removed {
            self.update_status(ChannelStatus::disconnected(name));
        }
    }

    fn launch(
        &self,
        app: &AppHandle,
        name: &str,
        initial_cmd: &str,
    ) -> Result<ChannelStatus, String> {
        check_kind("plugin", name).map_err(|e| e.to_string())?;
        if lock(&self.inner).shutting_down {
            return Err("应用正在退出".into());
        }
        let paths = app.state::<DataPaths>();
        let dirs = MarketDirs::new(&paths);
        let installed = crate::market::installed(&dirs)
            .into_iter()
            .find(|e| e.record.kind == "plugin" && e.record.name == name)
            .ok_or_else(|| format!("插件 {name} 未安装"))?;
        if installed.broken {
            return Err(format!("插件 {name} 文件不完整，请先重新安装"));
        }
        if installed.enabled != Some(true) {
            return Err(format!("请先启用插件 {name}"));
        }
        let decl = installed
            .record
            .channel
            .ok_or_else(|| format!("插件 {name} 不是消息渠道插件"))?;
        let node = dirs
            .runtime_command(&decl.runtime)
            .ok_or_else(|| "内置 Node 运行时缺失，请修复或重新安装乾元".to_string())?;
        let plugin_dir = PathBuf::from(&installed.dir);
        let entry_path =
            join_safe(&plugin_dir, &decl.entry).ok_or_else(|| "渠道入口路径无效".to_string())?;
        if !entry_path.is_file() || crate::skills::is_link(&entry_path) {
            return Err(format!("渠道入口文件不存在：{}", decl.entry));
        }

        // 先停掉旧进程，保证同一渠道只有一个长轮询实例
        if let Some(old) = lock(&self.inner).running.remove(name) {
            if let Some(key) = old.mark_stopped_and_take_session() {
                let sessions = app.state::<AppSessions>();
                let supervisor = app.state::<Supervisor>();
                let _ = sessions.send(&supervisor, &key, &json!({ "type": "abort" }));
            }
            old.stop_process(false);
        }

        let data_dir = self.data_dir(name);
        fs::create_dir_all(&data_dir).map_err(|e| format!("无法创建渠道数据目录：{e}"))?;
        if crate::skills::is_link(&data_dir) {
            return Err("渠道数据目录是链接，拒绝启动".into());
        }

        let job = Job::new_channel().map_err(|e| format!("无法创建渠道进程作业：{e}"))?;
        let tmp = paths.tmp_dir();
        let mut cmd = Command::new(&node);
        cmd.arg(&entry_path)
            .current_dir(&plugin_dir)
            .env_remove("NODE_OPTIONS")
            .env("PRIMUS_CHANNEL_DATA_DIR", &data_dir)
            .env("TEMP", &tmp)
            .env("TMP", &tmp)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("无法启动渠道插件进程：{e}"))?;
        if let Err(e) = job.assign(&child) {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("无法将渠道进程放入作业：{e}"));
        }
        let Some(stdin) = child.stdin.take() else {
            let _ = child.kill();
            let _ = child.wait();
            return Err("无法接管渠道进程标准输入".into());
        };
        let Some(stdout) = child.stdout.take() else {
            let _ = child.kill();
            let _ = child.wait();
            return Err("无法接管渠道进程标准输出".into());
        };
        let stderr = child.stderr.take();

        let proc = Arc::new(RunningPlugin {
            stdin: Arc::new(Mutex::new(Some(stdin))),
            child: Arc::new(Mutex::new(Some(child))),
            job: Arc::new(Mutex::new(Some(job))),
            stop: Arc::new(AtomicBool::new(false)),
            session_gate: Arc::new(Mutex::new(SessionGate::default())),
        });

        lock(&self.inner)
            .running
            .insert(name.to_owned(), Arc::clone(&proc));

        let status = ChannelStatus {
            plugin: name.to_owned(),
            state: "connecting".into(),
            qr_url: None,
            account: None,
            message: None,
        };
        self.update_status_for(&proc, status.clone());

        if let Some(stderr) = stderr {
            let plugin_name = name.to_owned();
            let _ = std::thread::Builder::new()
                .name(format!("primus-ch-err-{plugin_name}"))
                .spawn(move || {
                    let mut reader = BufReader::new(stderr);
                    let mut buf = Vec::new();
                    while read_line_capped(&mut reader, &mut buf, 16 * 1024).unwrap_or(0) > 0 {
                        let line = String::from_utf8_lossy(&buf);
                        let trimmed = line.trim_end_matches(['\r', '\n']);
                        if !trimmed.is_empty() {
                            eprintln!("[channel:{plugin_name}] {trimmed}");
                        }
                        buf.clear();
                    }
                });
        }

        // 有界入站队列：不阻塞 stdout 读线程，队列满时立即拒绝多余普通消息，确保 /stop 与状态事件即时送达
        let (msg_tx, msg_rx) = mpsc::sync_channel::<InboundMessage>(INBOUND_QUEUE_CAP);
        {
            let worker_app = app.clone();
            let worker_name = name.to_owned();
            let worker_proc = Arc::clone(&proc);
            let worker_data = data_dir.clone();
            if let Err(e) = std::thread::Builder::new()
                .name(format!("primus-ch-turn-{worker_name}"))
                .spawn(move || {
                    while let Ok(msg) = msg_rx.recv() {
                        if worker_proc.stop.load(Ordering::Acquire) {
                            break;
                        }
                        handle_inbound(&worker_app, &worker_name, &worker_data, &worker_proc, msg);
                    }
                })
            {
                self.rollback_launch(name, &proc);
                return Err(format!("无法创建渠道消息处理线程：{e}"));
            }
        }

        // stdout 读线程（严格按 \n 切分，超长帧整帧跳过）
        {
            let reader_app = app.clone();
            let reader_name = name.to_owned();
            let reader_proc = Arc::clone(&proc);
            let reader_data = data_dir.clone();
            if let Err(e) = std::thread::Builder::new()
                .name(format!("primus-ch-out-{reader_name}"))
                .spawn(move || {
                    let mut reader = BufReader::new(stdout);
                    let mut buf = Vec::new();
                    while let Ok(n) = read_line_capped(&mut reader, &mut buf, MAX_LINE_BYTES) {
                        if n == 0 {
                            break;
                        }
                        if n > MAX_LINE_BYTES {
                            eprintln!(
                                "[channel:{reader_name}] 跳过超长事件帧（{n} 字节 > 上限 {MAX_LINE_BYTES}）"
                            );
                            buf.clear();
                            continue;
                        }
                        let raw = trim_crlf(&buf);
                        if !raw.is_empty()
                            && let Ok(val) = serde_json::from_slice::<Value>(raw)
                        {
                            dispatch_plugin_event(
                                &reader_app,
                                &reader_name,
                                &reader_data,
                                &reader_proc,
                                &msg_tx,
                                val,
                            );
                        }
                        buf.clear();
                    }
                    drop(msg_tx);
                    // 幂等回收子进程（执行 wait，不依赖已断开的 stdin）
                    reader_proc.reap_process();
                    // 同一次加锁检查实例身份、移除映射并原子写入 EOF 错误状态
                    if let Some(host) = reader_app.try_state::<Arc<ChannelHost>>() {
                        let emit = {
                            let mut inner = lock(&host.inner);
                            let same = inner
                                .running
                                .get(&reader_name)
                                .is_some_and(|p| Arc::ptr_eq(p, &reader_proc));
                            if same {
                                inner.running.remove(&reader_name);
                            }
                            if same
                                && !inner.shutting_down
                                && !reader_proc.stop.load(Ordering::Acquire)
                            {
                                let prev = inner
                                    .statuses
                                    .get(&reader_name)
                                    .cloned()
                                    .unwrap_or_else(|| ChannelStatus::disconnected(&reader_name));
                                if prev.state != "expired" && prev.state != "disconnected" {
                                    let err_status = ChannelStatus {
                                        plugin: reader_name.clone(),
                                        state: "error".into(),
                                        qr_url: None,
                                        account: prev.account,
                                        message: Some("渠道连接已中断，请重新连接".into()),
                                    };
                                    inner
                                        .statuses
                                        .insert(reader_name.clone(), err_status.clone());
                                    Some(err_status)
                                } else {
                                    None
                                }
                            } else {
                                None
                            }
                        };
                        if let Some(st) = emit {
                            host.emit_status(st);
                        }
                    }
                })
            {
                self.rollback_launch(name, &proc);
                return Err(format!("无法创建渠道输出读取线程：{e}"));
            }
        }

        if let Err(e) = proc.send_json(&json!({ "type": initial_cmd })) {
            let _ = self.disconnect(app, name, false);
            return Err(format!("启动渠道命令失败：{e}"));
        }

        Ok(status)
    }
}

/// 启动时自动恢复已保存凭据且已启用的渠道插件（在 `lib.rs` setup 中调用）。
pub(crate) fn start(app: &AppHandle) {
    let Some(host) = app.try_state::<Arc<ChannelHost>>() else {
        return;
    };
    let paths = app.state::<DataPaths>();
    let dirs = MarketDirs::new(&paths);
    let installed = crate::market::installed(&dirs);
    for item in installed {
        if item.record.kind == "plugin"
            && item.record.channel.is_some()
            && item.enabled == Some(true)
            && !item.broken
        {
            host.start_if_saved(app, &item.record.name);
        }
    }
}

fn cleanup_inbound_images(data_dir: &Path, images: &[String]) {
    let media_dir = data_dir.join(MEDIA_DIR);
    for raw_path in images {
        let p = PathBuf::from(raw_path);
        if is_inside(&media_dir, &p) {
            let _ = fs::remove_file(&p);
        }
    }
}

fn dispatch_plugin_event(
    app: &AppHandle,
    name: &str,
    data_dir: &Path,
    proc: &Arc<RunningPlugin>,
    msg_tx: &SyncSender<InboundMessage>,
    val: Value,
) {
    let kind = val.get("type").and_then(Value::as_str).unwrap_or("");
    match kind {
        "status" => {
            let Some(host) = app.try_state::<Arc<ChannelHost>>() else {
                return;
            };
            let state = val
                .get("state")
                .and_then(Value::as_str)
                .unwrap_or("disconnected")
                .to_owned();
            let qr_url = val.get("qrUrl").and_then(Value::as_str).map(str::to_owned);
            let account = val
                .get("account")
                .and_then(Value::as_str)
                .map(str::to_owned);
            let message = val
                .get("message")
                .and_then(Value::as_str)
                .map(str::to_owned);
            host.update_status_for(
                proc,
                ChannelStatus {
                    plugin: name.to_owned(),
                    state,
                    qr_url,
                    account,
                    message,
                },
            );
        }
        "inbound" => {
            if let Ok(msg) = serde_json::from_value::<InboundMessage>(val) {
                let cmd = msg.text.trim();
                // /stop 不排队，立即尝试中止当前正在运行的 Core 会话
                if cmd == "/stop" {
                    let reply = if let Some(key) = proc.current_session() {
                        let sessions = app.state::<AppSessions>();
                        let supervisor = app.state::<Supervisor>();
                        match sessions.send(&supervisor, &key, &json!({ "type": "abort" })) {
                            Ok(()) => "已提交停止请求，正在中止当前回复…",
                            Err(_) => "当前回复已结束或无法停止。",
                        }
                    } else {
                        "当前没有正在进行的回复。"
                    };
                    let _ = proc.send_json(&json!({
                        "type": "send_reply",
                        "conversationId": msg.conversation_id,
                        "text": reply,
                        "images": [],
                    }));
                    return;
                }
                if let Err(TrySendError::Full(dropped)) = msg_tx.try_send(msg) {
                    cleanup_inbound_images(data_dir, &dropped.images);
                    let _ = proc.send_json(&json!({
                        "type": "send_reply",
                        "conversationId": dropped.conversation_id,
                        "text": "当前待处理消息较多，请稍后再发。",
                        "images": [],
                    }));
                }
            }
        }
        _ => {}
    }
}

fn handle_inbound(
    app: &AppHandle,
    name: &str,
    data_dir: &Path,
    proc: &Arc<RunningPlugin>,
    msg: InboundMessage,
) {
    let conv_id = msg.conversation_id.clone();
    let trimmed = msg.text.trim();
    if trimmed == "/new" {
        let reply = match remove_session_file(data_dir, &conv_id) {
            Ok(()) => "已开启新对话，可以直接发送问题或图片。",
            Err(e) => {
                eprintln!("[channel:{name}] 清除旧会话映射失败：{e}");
                "暂时无法开启新对话，请稍后重试。"
            }
        };
        let _ = proc.send_json(&json!({
            "type": "send_reply",
            "conversationId": conv_id,
            "text": reply,
            "images": [],
        }));
        return;
    }

    let media_dir = data_dir.join(MEDIA_DIR);
    let mut prompt_images = Vec::new();
    let mut image_errors = Vec::new();
    for raw_path in msg.images.iter().take(MAX_INBOUND_IMAGES) {
        let p = PathBuf::from(raw_path);
        if !is_inside(&media_dir, &p) || crate::skills::is_link(&p) {
            continue;
        }
        match attachments::read_image(&p, IMAGE_MAX_EDGE) {
            Ok(img) => prompt_images.push(json!({
                "type": "image",
                "data": img.data,
                "mimeType": img.mime_type,
            })),
            Err(e) => image_errors.push(e),
        }
    }
    // 读完内存即可清理临时入站图片，避免磁盘堆积
    cleanup_inbound_images(data_dir, &msg.images);

    if trimmed.is_empty() && prompt_images.is_empty() {
        let reply = if image_errors.is_empty() {
            "暂只支持文字和图片消息。".to_owned()
        } else {
            format!("图片无法处理：{}", image_errors[0])
        };
        let _ = proc.send_json(&json!({
            "type": "send_reply",
            "conversationId": conv_id,
            "text": reply,
            "images": [],
        }));
        return;
    }

    let prompt_text = if trimmed.is_empty() {
        "请查看图片并回复。".to_owned()
    } else {
        trimmed.to_owned()
    };

    let _ = proc.send_json(&json!({
        "type": "typing",
        "conversationId": conv_id,
        "active": true,
    }));

    let outcome = run_core_turn(
        app,
        name,
        data_dir,
        &conv_id,
        proc,
        &prompt_text,
        prompt_images,
    );

    let _ = proc.send_json(&json!({
        "type": "typing",
        "conversationId": conv_id,
        "active": false,
    }));

    if proc.stop.load(Ordering::Acquire) {
        return;
    }

    let (reply_text, reply_images) = match outcome {
        Ok(turn) => (turn.text, turn.images),
        Err(err) => (err, Vec::new()),
    };
    let final_text = if reply_text.trim().is_empty() && reply_images.is_empty() {
        "（已完成，无文本回复）".to_owned()
    } else {
        reply_text
    };
    let _ = proc.send_json(&json!({
        "type": "send_reply",
        "conversationId": conv_id,
        "text": final_text,
        "images": reply_images,
    }));
}

struct TurnResult {
    text: String,
    images: Vec<String>,
}

fn load_session_store(data_dir: &Path) -> SessionStore {
    let Ok(bytes) = fs::read(data_dir.join(SESSION_FILE)) else {
        return SessionStore::default();
    };
    serde_json::from_slice(&bytes).unwrap_or_default()
}

fn write_session_store(data_dir: &Path, store: &SessionStore) -> io::Result<()> {
    let target = data_dir.join(SESSION_FILE);
    if store.conversations.is_empty() && store.session_file.is_none() {
        return match fs::remove_file(&target) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e),
        };
    }
    let tmp = data_dir.join(format!("{SESSION_FILE}.{}.tmp", std::process::id()));
    let payload = serde_json::to_vec(store).map_err(io::Error::other)?;
    fs::write(&tmp, payload)?;
    if let Err(e) = fs::rename(&tmp, &target) {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    Ok(())
}

fn load_session_file(data_dir: &Path, conv_id: &str) -> Option<String> {
    let store = load_session_store(data_dir);
    let candidate = store.conversations.get(conv_id).cloned().or(
        // 仅在尚未迁入多会话映射表时兼容旧单会话文件
        if store.conversations.is_empty() {
            store.session_file
        } else {
            None
        },
    )?;
    Path::new(&candidate).is_file().then_some(candidate)
}

fn save_session_file(data_dir: &Path, conv_id: &str, session_file: &str) {
    let mut store = load_session_store(data_dir);
    store.session_file = None;
    store
        .conversations
        .insert(conv_id.to_owned(), session_file.to_owned());
    let _ = write_session_store(data_dir, &store);
}

fn remove_session_file(data_dir: &Path, conv_id: &str) -> io::Result<()> {
    let target = data_dir.join(SESSION_FILE);
    let bytes = match fs::read(&target) {
        Ok(b) => b,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e),
    };
    let mut store: SessionStore = match serde_json::from_slice(&bytes) {
        Ok(s) => s,
        Err(_) => {
            return match fs::remove_file(&target) {
                Ok(()) => Ok(()),
                Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
                Err(e) => Err(e),
            };
        }
    };
    store.conversations.remove(conv_id);
    if store.conversations.is_empty() {
        store.session_file = None;
    }
    write_session_store(data_dir, &store)
}

fn is_missing_or_corrupt_session(err: &SessionError, saved_path: Option<&str>) -> bool {
    if saved_path.is_some_and(|p| !Path::new(p).is_file()) {
        return true;
    }
    match err {
        SessionError::NotFound(_) => true,
        SessionError::Io(ioe) => {
            matches!(
                ioe.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::InvalidData
            )
        }
        _ => false,
    }
}

fn run_core_turn(
    app: &AppHandle,
    plugin_name: &str,
    data_dir: &Path,
    conv_id: &str,
    proc: &Arc<RunningPlugin>,
    message: &str,
    images: Vec<Value>,
) -> Result<TurnResult, String> {
    if proc.stop.load(Ordering::Acquire) {
        return Err("渠道已断开连接。".into());
    }

    let paths = app.state::<DataPaths>();
    let sessions = app.state::<AppSessions>();
    let supervisor = app.state::<Supervisor>();

    let saved = load_session_file(data_dir, conv_id);
    let (tx, rx) = mpsc::channel::<Value>();
    let sink: Channel<CoreBatch> = Channel::new(move |body| {
        if let InvokeResponseBody::Json(text) = body {
            forward_records(&text, &tx);
        }
        Ok(())
    });

    let (key, is_new) =
        match sessions.open_channel(&supervisor, &paths, saved.as_deref(), "edit", sink.clone()) {
            Ok(key) => (key, saved.is_none()),
            Err(SessionError::InUse(_)) => {
                return Err("当前对话正在电脑端打开，发 /new 可开启新对话。".into());
            }
            Err(SessionError::Updating) => {
                return Err("应用正在安装更新，请稍后再试。".into());
            }
            Err(SessionError::Quitting) => {
                return Err("应用正在退出。".into());
            }
            Err(SessionError::Supervisor(SupervisorError::LimitReached(_))) => {
                return Err("当前运行中的会话已达上限，请稍后再试。".into());
            }
            Err(ref e) if saved.is_some() && is_missing_or_corrupt_session(e, saved.as_deref()) => {
                // 仅在确认历史会话文件丢失或损坏时清除该会话映射并新开会话
                let _ = remove_session_file(data_dir, conv_id);
                let key = sessions
                    .open_channel(&supervisor, &paths, None, "edit", sink)
                    .map_err(|e| format!("无法打开对话：{e}"))?;
                (key, true)
            }
            Err(e) => return Err(format!("无法打开对话：{e}")),
        };

    // 打开会话后协调停止标志：若断开已在期间发生，立即关闭该会话并不提交 prompt
    if !proc.register_session(&key) {
        sessions.close(&supervisor, &key);
        return Err("渠道已断开连接。".into());
    }

    let mut conv = ChannelConv {
        sessions: &sessions,
        supervisor: &supervisor,
        key: &key,
        images_dir: paths.images_dir(),
        rx,
        next_id: 0,
        settled: false,
        aborted: false,
        text: String::new(),
        images: Vec::new(),
        error: None,
    };

    if is_new {
        let title = if plugin_name == "weixin" {
            "微信对话".to_owned()
        } else {
            format!("{plugin_name} 对话")
        };
        let _ = conv.request(
            json!({ "type": "set_session_name", "name": title }),
            REQUEST_TIMEOUT,
        );
    }

    let mut prompt_cmd = json!({
        "type": "prompt",
        "message": message,
    });
    if !images.is_empty() {
        prompt_cmd["images"] = Value::Array(images);
    }

    let result = (|| -> Result<TurnResult, String> {
        let resp = conv.request(prompt_cmd, REQUEST_TIMEOUT)?;
        if resp.pointer("/data/disposition").and_then(Value::as_str) != Some("started") {
            conv.settled = true;
        }
        if !conv.wait_settled(Instant::now() + TURN_TIMEOUT)? {
            let _ = conv.send(&json!({ "type": "abort" }));
            let _ = conv.wait_settled(Instant::now() + ABORT_GRACE);
            return Err("回复超时，已自动停止。".into());
        }
        if let Some(err) = conv.error.take() {
            return Err(format!("回复出错：{err}"));
        }
        if conv.aborted {
            return Err("已停止当前回复。".into());
        }
        Ok(TurnResult {
            text: conv.text.clone(),
            images: conv.images.clone(),
        })
    })();

    if let Ok(state) = conv.request(json!({ "type": "get_state" }), REQUEST_TIMEOUT)
        && let Some(file) = state.pointer("/data/sessionFile").and_then(Value::as_str)
        && !file.is_empty()
    {
        save_session_file(data_dir, conv_id, file);
    }

    proc.clear_session(&key);
    sessions.close(&supervisor, &key);
    result
}

fn forward_records(text: &str, tx: &Sender<Value>) {
    let Ok(batch) = serde_json::from_str::<Value>(text) else {
        return;
    };
    let Some(records) = batch.get("records").and_then(Value::as_array) else {
        return;
    };
    for record in records {
        let kind = record.get("type").and_then(Value::as_str).unwrap_or("");
        let keep = match kind {
            "response" | "agent_settled" | "extension_ui_request" | "tool_execution_end" => true,
            "message_end" => {
                record.pointer("/message/role").and_then(Value::as_str) == Some("assistant")
            }
            _ => false,
        };
        if keep {
            let _ = tx.send(record.clone());
        }
    }
}

struct ChannelConv<'a> {
    sessions: &'a AppSessions,
    supervisor: &'a Supervisor,
    key: &'a str,
    images_dir: PathBuf,
    rx: Receiver<Value>,
    next_id: u64,
    settled: bool,
    aborted: bool,
    text: String,
    images: Vec<String>,
    error: Option<String>,
}

impl ChannelConv<'_> {
    fn send(&self, record: &Value) -> Result<(), String> {
        self.sessions
            .send(self.supervisor, self.key, record)
            .map_err(|e| e.to_string())
    }

    fn observe(&mut self, record: &Value) {
        match record.get("type").and_then(Value::as_str) {
            Some("agent_settled") => {
                self.settled = true;
                self.aborted = record.get("aborted").and_then(Value::as_bool) == Some(true);
            }
            Some("message_end") => {
                let message = &record["message"];
                let text: String = message
                    .get("content")
                    .and_then(Value::as_array)
                    .map(|parts| {
                        parts
                            .iter()
                            .filter(|p| p.get("type").and_then(Value::as_str) == Some("text"))
                            .filter_map(|p| p.get("text").and_then(Value::as_str))
                            .collect::<Vec<_>>()
                            .join("\n")
                    })
                    .unwrap_or_default();
                if message.get("stopReason").and_then(Value::as_str) == Some("error") {
                    self.error = Some(
                        message
                            .get("errorMessage")
                            .and_then(Value::as_str)
                            .unwrap_or("模型调用出错")
                            .to_owned(),
                    );
                } else if !text.trim().is_empty() {
                    self.error = None;
                    self.text = text;
                }
            }
            Some("tool_execution_end") => {
                // 捕获 generate_image 生成的图片路径：仅允许位于生成图片目录内且非符号链接的普通文件
                if record.get("toolName").and_then(Value::as_str) == Some("generate_image")
                    && record
                        .pointer("/result/details/status")
                        .and_then(Value::as_str)
                        == Some("done")
                    && let Some(arr) = record
                        .pointer("/result/details/images")
                        .and_then(Value::as_array)
                {
                    for item in arr {
                        if let Some(p) = item.get("path").and_then(Value::as_str) {
                            let candidate = Path::new(p);
                            if !crate::skills::is_link(candidate)
                                && is_inside(&self.images_dir, candidate)
                                && candidate.is_file()
                                && !self.images.iter().any(|existing| existing == p)
                            {
                                self.images.push(p.to_owned());
                            }
                        }
                    }
                }
            }
            Some("extension_ui_request") => {
                let method = record.get("method").and_then(Value::as_str).unwrap_or("");
                if let Some(id) = record.get("id").and_then(Value::as_str)
                    && DIALOG_METHODS.contains(&method)
                {
                    let _ = self.send(&json!({
                        "type": "extension_ui_response",
                        "id": id,
                        "cancelled": true,
                    }));
                }
            }
            _ => {}
        }
    }

    fn next(&mut self, deadline: Instant) -> Result<Option<Value>, String> {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Ok(None);
        }
        match self.rx.recv_timeout(left.min(POLL_STEP)) {
            Ok(record) => Ok(Some(record)),
            Err(RecvTimeoutError::Timeout) => {
                if self.sessions.is_alive(self.supervisor, self.key) {
                    Ok(None)
                } else {
                    Err("内核意外退出".into())
                }
            }
            Err(RecvTimeoutError::Disconnected) => Err("内核意外退出".into()),
        }
    }

    fn request(&mut self, mut command: Value, timeout: Duration) -> Result<Value, String> {
        self.next_id += 1;
        let id = format!("chan-{}", self.next_id);
        command["id"] = json!(id);
        self.send(&command)?;
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            let Some(record) = self.next(deadline)? else {
                continue;
            };
            if record.get("type").and_then(Value::as_str) == Some("response") {
                if record.get("id").and_then(Value::as_str) == Some(id.as_str()) {
                    if record.get("success").and_then(Value::as_bool) == Some(true) {
                        return Ok(record);
                    }
                    return Err(record
                        .get("error")
                        .and_then(Value::as_str)
                        .unwrap_or("命令失败")
                        .to_owned());
                }
                continue;
            }
            self.observe(&record);
        }
        Err("内核没有响应".into())
    }

    fn wait_settled(&mut self, deadline: Instant) -> Result<bool, String> {
        while !self.settled {
            if Instant::now() >= deadline {
                return Ok(false);
            }
            if let Some(record) = self.next(deadline)? {
                self.observe(&record);
            }
        }
        Ok(true)
    }
}

fn join_safe(base: &Path, relative: &str) -> Option<PathBuf> {
    let parts = crate::skill_archive::safe_parts(relative)?;
    let mut out = base.to_path_buf();
    for p in parts {
        out.push(p);
    }
    Some(out)
}

fn is_inside(dir: &Path, candidate: &Path) -> bool {
    let Ok(base) = fs::canonicalize(dir) else {
        return false;
    };
    let Ok(target) = fs::canonicalize(candidate) else {
        return false;
    };
    target.starts_with(&base) && target != base
}

fn trim_crlf(buf: &[u8]) -> &[u8] {
    let mut end = buf.len();
    if end > 0 && buf[end - 1] == b'\n' {
        end -= 1;
    }
    if end > 0 && buf[end - 1] == b'\r' {
        end -= 1;
    }
    &buf[..end]
}

/// 严格按 `\n` 读一行，超长行丢弃余下字节防 OOM（AGENTS.md 第 5 节）。
/// 返回实际消耗的字节数；当返回值大于 `cap` 时表示该行已截断。
fn read_line_capped<R: BufRead>(
    reader: &mut R,
    buf: &mut Vec<u8>,
    cap: usize,
) -> io::Result<usize> {
    buf.clear();
    let mut total = 0usize;
    loop {
        let avail = reader.fill_buf()?;
        if avail.is_empty() {
            return Ok(total);
        }
        if let Some(pos) = avail.iter().position(|&b| b == b'\n') {
            let take = pos + 1;
            if buf.len() < cap {
                let keep = take.min(cap - buf.len());
                buf.extend_from_slice(&avail[..keep]);
            }
            reader.consume(take);
            total += take;
            return Ok(total);
        }
        let n = avail.len();
        if buf.len() < cap {
            let keep = n.min(cap - buf.len());
            buf.extend_from_slice(&avail[..keep]);
        }
        reader.consume(n);
        total += n;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn line_reader_splits_only_on_lf_and_reports_oversized_frames() {
        let data = b"{\"a\":\"hello\xe2\x80\xa8world\"}\r\n{\"b\":2}\n";
        let mut reader = Cursor::new(&data[..]);
        let mut buf = Vec::new();

        let n1 = read_line_capped(&mut reader, &mut buf, 1024).unwrap();
        assert!(n1 > 0 && n1 <= 1024);
        assert_eq!(trim_crlf(&buf), b"{\"a\":\"hello\xe2\x80\xa8world\"}");

        let n2 = read_line_capped(&mut reader, &mut buf, 1024).unwrap();
        assert!(n2 > 0 && n2 <= 1024);
        assert_eq!(trim_crlf(&buf), b"{\"b\":2}");

        assert_eq!(read_line_capped(&mut reader, &mut buf, 1024).unwrap(), 0);

        // 超长帧返回真实消耗字节数 > cap，调用方可据此整帧跳过
        let over = b"1234567890\nok\n";
        let mut reader2 = Cursor::new(&over[..]);
        assert!(read_line_capped(&mut reader2, &mut buf, 4).unwrap() > 4);
        let ok_n = read_line_capped(&mut reader2, &mut buf, 4).unwrap();
        assert_eq!(ok_n, 3);
        assert_eq!(trim_crlf(&buf), b"ok");
    }

    #[test]
    fn status_and_connected_count_track_state_changes() {
        let tmp = std::env::temp_dir().join(format!("primus-ch-test-{}", std::process::id()));
        let paths = DataPaths::new(
            crate::paths::DataRoot {
                path: tmp.clone(),
                source: crate::paths::DataRootSource::Dev,
            },
            "S-1-5-21-test",
        );
        let host = ChannelHost::new(&paths);
        assert_eq!(host.connected_count(), 0);
        assert_eq!(host.status("weixin").state, "disconnected");

        let seen = Arc::new(Mutex::new(Vec::<String>::new()));
        let seen_clone = Arc::clone(&seen);
        host.set_listener(move |s| lock(&seen_clone).push(s.state));

        host.update_status(ChannelStatus {
            plugin: "weixin".into(),
            state: "qr".into(),
            qr_url: Some("https://weixin.qq.com/x/demo".into()),
            account: None,
            message: None,
        });
        assert_eq!(host.connected_count(), 0);

        host.update_status(ChannelStatus {
            plugin: "weixin".into(),
            state: "connected".into(),
            qr_url: None,
            account: Some("bot@im.bot".into()),
            message: None,
        });
        assert_eq!(host.connected_count(), 1);
        assert_eq!(*lock(&seen), vec!["qr", "connected"]);

        let _ = fs::remove_dir_all(tmp);
    }

    #[test]
    fn session_store_isolates_conversations_and_preserves_on_temporary_errors() {
        let base = std::env::temp_dir().join(format!("primus-ch-sess-{}", std::process::id()));
        let _ = fs::create_dir_all(&base);
        let f1 = base.join("s1.jsonl");
        let f2 = base.join("s2.jsonl");
        fs::write(&f1, b"{}").unwrap();
        fs::write(&f2, b"{}").unwrap();

        save_session_file(&base, "conv-a", f1.to_str().unwrap());
        save_session_file(&base, "conv-b", f2.to_str().unwrap());
        assert_eq!(load_session_file(&base, "conv-a").as_deref(), f1.to_str());
        assert_eq!(load_session_file(&base, "conv-b").as_deref(), f2.to_str());

        // /new 只清除当前 conversationId，不影响其他会话
        remove_session_file(&base, "conv-a").unwrap();
        assert!(load_session_file(&base, "conv-a").is_none());
        assert_eq!(load_session_file(&base, "conv-b").as_deref(), f2.to_str());

        // 暂时性错误（如 Updating）不视为历史损坏
        assert!(!is_missing_or_corrupt_session(
            &SessionError::Updating,
            f2.to_str()
        ));
        assert!(is_missing_or_corrupt_session(
            &SessionError::NotFound("x".into()),
            f2.to_str()
        ));

        let _ = fs::remove_dir_all(base);
    }

    #[test]
    fn stale_plugin_instance_cannot_overwrite_current_status() {
        let tmp = std::env::temp_dir().join(format!("primus-ch-stale-{}", std::process::id()));
        let paths = DataPaths::new(
            crate::paths::DataRoot {
                path: tmp.clone(),
                source: crate::paths::DataRootSource::Dev,
            },
            "S-1-5-21-test",
        );
        let host = ChannelHost::new(&paths);
        let stale = Arc::new(RunningPlugin {
            stdin: Arc::new(Mutex::new(None)),
            child: Arc::new(Mutex::new(None)),
            job: Arc::new(Mutex::new(None)),
            stop: Arc::new(AtomicBool::new(false)),
            session_gate: Arc::new(Mutex::new(SessionGate::default())),
        });
        host.update_status_for(
            &stale,
            ChannelStatus {
                plugin: "weixin".into(),
                state: "connected".into(),
                qr_url: None,
                account: None,
                message: None,
            },
        );
        assert_eq!(host.status("weixin").state, "disconnected");
        assert_eq!(host.connected_count(), 0);
        let _ = fs::remove_dir_all(tmp);
    }

    #[test]
    fn is_inside_rejects_traversal_and_dir_itself() {
        let base = std::env::temp_dir().join(format!("primus-ch-in-{}", std::process::id()));
        let media = base.join("media");
        let _ = fs::create_dir_all(&media);
        let ok_file = media.join("pic.png");
        let outside = base.join("credentials.json");
        fs::write(&ok_file, b"x").unwrap();
        fs::write(&outside, b"secret").unwrap();

        assert!(is_inside(&media, &ok_file));
        assert!(!is_inside(&media, &media));
        assert!(!is_inside(&media, &outside));

        let _ = fs::remove_dir_all(base);
    }
}
