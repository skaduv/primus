//! 定时任务的计时与执行（ADR 0030）。文件格式与计划计算见 `schedules`。
//!
//! - 后台线程每 15 秒检查一次（命令修改任务后立即唤醒）：到期的任务先把这次触发写进 `state.json`（最多执行一次），
//!   再排进队列；`<id>.trigger`（立即运行）同样排队。窗口隐藏到托盘时 WebView 会冻结，计时与执行都不经前端。
//! - 同一时间只跑一个定时任务；同一任务已在排队或运行时，新的触发记为跳过；排队超过 30 分钟也跳过。
//! - 执行：薄壳自己开一个新会话（`Sessions::open_scheduled`：只用空闲名额，不淘汰用户的会话），
//!   事件经一个由 Rust 接收的 Channel 送回这里；设模型与会话名、发 prompt、等 `agent_settled`（最长 60 分钟，超时 abort），
//!   取最后一条回复作摘要，关闭会话，发系统通知。运行中遇到需要回答的扩展对话框一律回“取消”（guard 在定时运行中本就不询问）。
//! - 启动时把上次没跑完（queued / running）的记为 interrupted，不重跑。

use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use chrono::{Local, Utc};
use serde_json::{Value, json};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Manager};

use crate::paths::DataPaths;
use crate::rpc_bridge::CoreBatch;
use crate::schedules::{self, Run, Task};
use crate::sessions::{AppSessions, SessionError};
use crate::supervisor::{Supervisor, SupervisorError};
use crate::workspaces::Workspaces;

const TICK: Duration = Duration::from_secs(15);
const QUEUE_LIMIT: Duration = Duration::from_secs(30 * 60);
const RUN_LIMIT: Duration = Duration::from_secs(60 * 60);
const ABORT_GRACE: Duration = Duration::from_secs(30);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
const POLL: Duration = Duration::from_secs(2);

type Listener = Box<dyn Fn() + Send + Sync>;

struct Queued {
    task_id: String,
    run_id: String,
    due: String,
    /// 领取时任务的最后修改时间：到点触发的排队期间任务被改了就不用旧触发跑新内容（立即运行不受影响）
    version: Option<String>,
    since: Instant,
}

struct Active {
    task_id: String,
    session_key: Option<String>,
    /// 还没发出 prompt 时用户点了停止：发 prompt 前检查，不再开始
    cancelled: bool,
}

#[derive(Default)]
struct Inner {
    queue: VecDeque<Queued>,
    active: Option<Active>,
}

pub(crate) struct Scheduler {
    dir: PathBuf,
    inner: Mutex<Inner>,
    wake: Mutex<Option<Sender<()>>>,
    listener: Mutex<Option<Listener>>,
    enabled: AtomicUsize,
    next_run: AtomicU64,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Scheduler {
    pub(crate) fn new(paths: &DataPaths) -> Self {
        let dir = schedules::schedules_dir(paths);
        let enabled = schedules::load_tasks(&dir)
            .iter()
            .filter(|t| t.enabled)
            .count();
        Self {
            dir,
            inner: Mutex::new(Inner::default()),
            wake: Mutex::new(None),
            listener: Mutex::new(None),
            enabled: AtomicUsize::new(enabled),
            next_run: AtomicU64::new(0),
        }
    }

    pub(crate) fn dir(&self) -> &std::path::Path {
        &self.dir
    }

    /// 启用中的任务数（托盘：关闭窗口时是否留在托盘、提示文字）。
    pub(crate) fn enabled_count(&self) -> usize {
        self.enabled.load(Ordering::Acquire)
    }

    /// 订阅任务或运行的变化（`schedule_watch`）：再次订阅替换旧的。
    pub(crate) fn set_listener(&self, listener: impl Fn() + Send + Sync + 'static) {
        *lock(&self.listener) = Some(Box::new(listener));
    }

    /// 任务或运行有变化：刷新启用数、通知界面、唤醒计时线程。
    pub(crate) fn changed(&self) {
        let enabled = schedules::load_tasks(&self.dir)
            .iter()
            .filter(|t| t.enabled)
            .count();
        self.enabled.store(enabled, Ordering::Release);
        if let Some(listener) = lock(&self.listener).as_ref() {
            listener();
        }
        if let Some(tx) = lock(&self.wake).as_ref() {
            let _ = tx.send(());
        }
    }

    fn notify_listener(&self) {
        if let Some(listener) = lock(&self.listener).as_ref() {
            listener();
        }
    }

    /// 正在运行的任务 id。
    pub(crate) fn running_task(&self) -> Option<String> {
        lock(&self.inner).active.as_ref().map(|a| a.task_id.clone())
    }

    /// 排队中的任务 id。
    pub(crate) fn queued_tasks(&self) -> Vec<String> {
        lock(&self.inner)
            .queue
            .iter()
            .map(|q| q.task_id.clone())
            .collect()
    }

    /// 停止正在运行的这个任务（发 `abort`）；它不在运行时从队列中移除。
    pub(crate) fn stop(&self, app: &AppHandle, task_id: &str) -> bool {
        let key = {
            let mut inner = lock(&self.inner);
            let before = inner.queue.len();
            let removed: Vec<Queued> = {
                let (matched, keep): (Vec<_>, Vec<_>) =
                    inner.queue.drain(..).partition(|q| q.task_id == task_id);
                inner.queue = keep.into();
                matched
            };
            if before != inner.queue.len() {
                drop(inner);
                for q in removed {
                    self.record(
                        &q.task_id,
                        &q.run_id,
                        &q.due,
                        "skipped",
                        None,
                        Some("已取消".into()),
                    );
                }
                self.notify_listener();
                return true;
            }
            let Some(active) = inner.active.as_mut().filter(|a| a.task_id == task_id) else {
                return false;
            };
            // 发 prompt 之前（正在打开会话）也能停：标记取消，发 prompt 前检查；已发出的再发 abort
            active.cancelled = true;
            active.session_key.clone()
        };
        let Some(key) = key else {
            return true;
        };
        let sessions = app.state::<AppSessions>();
        let supervisor = app.state::<Supervisor>();
        sessions
            .send(&supervisor, &key, &json!({ "type": "abort" }))
            .is_ok()
    }

    fn record(
        &self,
        task_id: &str,
        run_id: &str,
        due: &str,
        state: &str,
        session_file: Option<String>,
        summary: Option<String>,
    ) {
        self.record_in(task_id, run_id, due, state, session_file, None, summary);
    }

    #[allow(clippy::too_many_arguments)]
    fn record_in(
        &self,
        task_id: &str,
        run_id: &str,
        due: &str,
        state: &str,
        session_file: Option<String>,
        workspace: Option<String>,
        summary: Option<String>,
    ) {
        let run = Run {
            run_id: run_id.to_owned(),
            schedule_id: task_id.to_owned(),
            due: due.to_owned(),
            state: state.to_owned(),
            at: schedules::iso(Utc::now().timestamp_millis()),
            session_file,
            workspace,
            summary,
        };
        if let Err(e) = schedules::append_run(&self.dir, &run) {
            eprintln!("[scheduler] 写运行记录失败：{e}");
        }
    }

    fn new_run_id(&self) -> String {
        let n = self.next_run.fetch_add(1, Ordering::Relaxed);
        format!("r{}-{n}", Utc::now().timestamp_millis())
    }

    /// 把一次触发排进队列；同一任务已在排队或运行时记为跳过。
    fn enqueue(&self, task: &Task, due_ms: i64, manual: bool) {
        let run_id = self.new_run_id();
        let due = schedules::iso(due_ms);
        let busy = {
            let inner = lock(&self.inner);
            inner.active.as_ref().is_some_and(|a| a.task_id == task.id)
                || inner.queue.iter().any(|q| q.task_id == task.id)
        };
        if busy {
            self.record(
                &task.id,
                &run_id,
                &due,
                "skipped",
                None,
                Some("上一次运行还没结束".into()),
            );
            return;
        }
        self.record(&task.id, &run_id, &due, "queued", None, None);
        lock(&self.inner).queue.push_back(Queued {
            task_id: task.id.clone(),
            run_id,
            due,
            version: (!manual).then(|| task.updated_at.clone()),
            since: Instant::now(),
        });
    }

    /// 检查到期任务与立即运行的请求，排队后尝试开始下一个。
    fn tick(self: &Arc<Self>, app: &AppHandle) {
        // 读不了任务目录时这一轮什么都不做：不能当作任务都删了而清掉领取记录
        let tasks = match schedules::try_load_tasks(&self.dir) {
            Ok(tasks) => tasks,
            Err(e) => {
                eprintln!("[scheduler] 读取任务失败：{e}");
                self.pump(app);
                return;
            }
        };
        let now = Utc::now();
        // 读不了领取状态时这一轮不领取（立即运行的请求也留到下一轮）
        let mut state = match schedules::load_state(&self.dir) {
            Ok(state) => state,
            Err(e) => {
                eprintln!("[scheduler] 读取状态失败：{e}");
                self.pump(app);
                return;
            }
        };
        let before = state.last_due.len();
        state.last_due.retain(|id, _| {
            tasks.iter().any(|t| &t.id == id) || schedules::task_exists(&self.dir, id)
        });
        let mut dirty = state.last_due.len() != before;
        let mut fire = Vec::new();
        for task in &tasks {
            if let Some((due, fresh)) =
                schedules::due_now(task, state.last_due.get(&task.id).copied(), now, &Local)
            {
                state.last_due.insert(task.id.clone(), due);
                dirty = true;
                if fresh {
                    fire.push((task, due));
                }
            }
        }
        // 先记下这次已领取，再排队：崩溃后不会重跑同一次触发；记不下来就这次不跑
        if dirty && let Err(e) = schedules::save_state(&self.dir, &state) {
            eprintln!("[scheduler] 保存状态失败：{e}");
            fire.clear();
        }
        let triggers = schedules::take_triggers(&self.dir);
        let changed = !fire.is_empty() || !triggers.is_empty();
        for (task, due) in fire {
            self.enqueue(task, due, false);
        }
        // 触发文件可能比上面的任务列表新（刚建的任务马上“立即运行”）：按 id 重新读
        for id in triggers {
            if let Some(task) = schedules::load_task(&self.dir, &id) {
                self.enqueue(&task, now.timestamp_millis(), true);
            }
        }
        // 用最新的任务计数（扫描期间可能刚启用了任务），免得托盘按旧快照决定关窗即退出
        self.enabled.store(
            schedules::load_tasks(&self.dir)
                .iter()
                .filter(|t| t.enabled)
                .count(),
            Ordering::Release,
        );
        self.pump(app);
        if changed {
            self.notify_listener();
        }
    }

    /// 没有任务在跑时取出队首开始运行；任务已删除或排队太久的跳过。
    fn pump(self: &Arc<Self>, app: &AppHandle) {
        // 本次因暂时读不了而放到队尾的个数：全都读不了时停下，等下一轮
        let mut deferred = 0usize;
        loop {
            // 取出队首并在同一次加锁内占住“运行中”：计时线程与运行线程同时调用时只会开始一个
            let next = {
                let mut inner = lock(&self.inner);
                if inner.active.is_some() {
                    return;
                }
                let Some(q) = inner.queue.pop_front() else {
                    return;
                };
                inner.active = Some(Active {
                    task_id: q.task_id.clone(),
                    session_key: None,
                    cancelled: false,
                });
                q
            };
            let skip = |reason: &str| {
                lock(&self.inner).active = None;
                self.record(
                    &next.task_id,
                    &next.run_id,
                    &next.due,
                    "skipped",
                    None,
                    Some(reason.into()),
                );
            };
            if next.since.elapsed() > QUEUE_LIMIT {
                skip("排队超过 30 分钟");
                continue;
            }
            let Some(task) = schedules::load_task(&self.dir, &next.task_id) else {
                if schedules::task_exists(&self.dir, &next.task_id) {
                    // 文件还在但暂时读不了：放到队尾，下一轮再试（仍受 30 分钟期限约束），不挡后面的任务
                    let mut inner = lock(&self.inner);
                    let stopped = inner.active.as_ref().is_some_and(|a| a.cancelled);
                    inner.active = None;
                    if !stopped {
                        inner.queue.push_back(next);
                        deferred += 1;
                        if deferred >= inner.queue.len() {
                            return;
                        }
                        continue;
                    }
                    drop(inner);
                    skip("已停止");
                    continue;
                }
                skip("任务已删除");
                continue;
            };
            if next.version.as_ref().is_some_and(|v| v != &task.updated_at) {
                skip("排队期间任务已修改");
                continue;
            }
            let this = Arc::clone(self);
            let handle = app.clone();
            let run_id = next.run_id.clone();
            let due = next.due.clone();
            let spawned = std::thread::Builder::new()
                .name("primus-schedule-run".into())
                .spawn(move || {
                    this.execute(&handle, &task, &run_id, &due);
                    lock(&this.inner).active = None;
                    this.pump(&handle);
                    this.notify_listener();
                });
            if spawned.is_err() {
                skip("无法启动运行线程");
                return;
            }
            self.notify_listener();
            return;
        }
    }

    fn execute(&self, app: &AppHandle, task: &Task, run_id: &str, due: &str) {
        let workspace = Some(task.workspace.clone());
        self.record_in(
            &task.id,
            run_id,
            due,
            "running",
            None,
            workspace.clone(),
            None,
        );
        self.notify_listener();
        let outcome = self.run_session(app, task);
        let (state, title) = match &outcome.result {
            Ok(()) => ("done", "已完成"),
            Err(_) => (
                "error",
                if outcome.session_file.is_some() {
                    "运行出错"
                } else {
                    "未运行"
                },
            ),
        };
        let summary = match &outcome.result {
            Ok(()) => outcome.summary.clone(),
            Err(e) => Some(schedules::clamp_summary(e)),
        };
        self.record_in(
            &task.id,
            run_id,
            due,
            state,
            outcome.session_file.clone(),
            workspace,
            summary.clone(),
        );
        notify(app, task, title, summary.as_deref().unwrap_or(""), run_id);
    }

    fn run_session(&self, app: &AppHandle, task: &Task) -> Outcome {
        let mut out = Outcome::default();
        let paths = app.state::<DataPaths>();
        let sessions = app.state::<AppSessions>();
        let supervisor = app.state::<Supervisor>();
        let workspaces = app.state::<Workspaces>();
        if !task.workspace.is_empty() && !std::path::Path::new(&task.workspace).is_dir() {
            out.result = Err(format!("工作区不存在：{}", task.workspace));
            return out;
        }
        // 信任按 workspaces.json 判定（同 session_open）：未信任时照常运行，只是不加载项目级扩展、技能与 MCP
        let approve = !task.workspace.is_empty() && workspaces.approved(&task.workspace);
        let (tx, rx) = mpsc::channel::<Value>();
        let sink: Channel<CoreBatch> = Channel::new(move |body| {
            if let InvokeResponseBody::Json(text) = body {
                forward_records(&text, &tx);
            }
            Ok(())
        });
        let key = match sessions.open_scheduled(
            &supervisor,
            &paths,
            &task.workspace,
            approve,
            &task.permission_mode,
            sink,
        ) {
            Ok(key) => key,
            Err(SessionError::Supervisor(SupervisorError::LimitReached(_))) => {
                out.result = Err("同时运行的内核已满，本次未运行".into());
                return out;
            }
            Err(e) => {
                out.result = Err(format!("打开会话失败：{e}"));
                return out;
            }
        };
        if let Some(active) = lock(&self.inner).active.as_mut() {
            active.session_key = Some(key.clone());
        }
        let mut conv = Conversation {
            sessions: &sessions,
            supervisor: &supervisor,
            key: &key,
            rx,
            next_id: 0,
            settled: false,
            summary: None,
            error: None,
            aborted: false,
        };
        let cancelled = || {
            lock(&self.inner)
                .active
                .as_ref()
                .is_some_and(|a| a.cancelled)
        };
        out.result = conv.drive(task, &cancelled);
        out.summary = conv.summary.clone();
        if let Ok(state) = conv.request(json!({ "type": "get_state" }), REQUEST_TIMEOUT) {
            out.session_file = state
                .pointer("/data/sessionFile")
                .and_then(Value::as_str)
                .map(str::to_owned);
        }
        sessions.close(&supervisor, &key);
        out
    }
}

struct Outcome {
    result: Result<(), String>,
    session_file: Option<String>,
    summary: Option<String>,
}

impl Default for Outcome {
    fn default() -> Self {
        Self {
            result: Ok(()),
            session_file: None,
            summary: None,
        }
    }
}

/// 从一批 Core 记录里挑出这里关心的几类（response、agent_settled、assistant 的 message_end、扩展对话框）。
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
            "response" | "agent_settled" | "extension_ui_request" => true,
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

/// 需要用户回答的扩展对话框（其余如 notify、setStatus 不需要回答）。
const DIALOG_METHODS: &[&str] = &["select", "confirm", "input", "editor"];

struct Conversation<'a> {
    sessions: &'a AppSessions,
    supervisor: &'a Supervisor,
    key: &'a str,
    rx: Receiver<Value>,
    next_id: u64,
    settled: bool,
    summary: Option<String>,
    error: Option<String>,
    aborted: bool,
}

impl Conversation<'_> {
    fn send(&self, record: &Value) -> Result<(), String> {
        self.sessions
            .send(self.supervisor, self.key, record)
            .map_err(|e| e.to_string())
    }

    /// 处理一条非 response 的记录。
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
                    self.summary = Some(schedules::clamp_summary(&text));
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

    /// 等下一条记录；进程已不在时报错。
    fn next(&mut self, deadline: Instant) -> Result<Option<Value>, String> {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Ok(None);
        }
        match self.rx.recv_timeout(left.min(POLL)) {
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

    /// 发一条命令并等同 id 的 response（其间照常处理其他记录）。
    fn request(&mut self, mut command: Value, timeout: Duration) -> Result<Value, String> {
        self.next_id += 1;
        let id = format!("sched-{}", self.next_id);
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

    fn drive(&mut self, task: &Task, cancelled: &dyn Fn() -> bool) -> Result<(), String> {
        if let Some((provider, model)) = task.model.split_once('/') {
            self.request(
                json!({ "type": "set_model", "provider": provider, "modelId": model }),
                REQUEST_TIMEOUT,
            )
            .map_err(|e| format!("切换模型失败：{e}"))?;
        }
        let name = format!("⏱ {} · {}", task.name, Local::now().format("%m-%d %H:%M"));
        let _ = self.request(
            json!({ "type": "set_session_name", "name": name }),
            REQUEST_TIMEOUT,
        );
        if cancelled() {
            return Err("已停止".into());
        }
        let response = self.request(
            json!({ "type": "prompt", "message": task.prompt }),
            REQUEST_TIMEOUT,
        )?;
        // 停止与发 prompt 交错（停止时发的 abort 早于 prompt 到达）：这里补发一次
        if cancelled() {
            let _ = self.send(&json!({ "type": "abort" }));
        }
        if response
            .pointer("/data/disposition")
            .and_then(Value::as_str)
            != Some("started")
        {
            self.settled = true;
        }
        if !self.wait_settled(Instant::now() + RUN_LIMIT)? {
            let _ = self.send(&json!({ "type": "abort" }));
            self.wait_settled(Instant::now() + ABORT_GRACE)?;
            return Err(format!(
                "运行超过 {} 分钟，已停止",
                RUN_LIMIT.as_secs() / 60
            ));
        }
        if let Some(e) = self.error.take() {
            return Err(e);
        }
        if self.aborted {
            return Err("已停止".into());
        }
        Ok(())
    }
}

/// 运行结束的系统通知：遵守“任务完成”的通知设置（从不 / 在后台时 / 始终；定时运行没有人在看，后两者都通知）。
/// 点击时交回前端的 tag 是 `schedule:<runId>`（Toast 的 tag 最长 64 字符，放不下会话路径），前端按运行记录打开会话。
fn notify(app: &AppHandle, task: &Task, what: &str, body: &str, run_id: &str) {
    let paths = app.state::<DataPaths>();
    let settings = crate::notifications::NotificationSettings::load(
        &crate::notifications::settings_file(&paths),
    )
    .unwrap_or_default();
    if settings.turn_complete == crate::notifications::TurnComplete::Never {
        return;
    }
    let title: String = format!("⏱ {} · {what}", task.name)
        .chars()
        .take(80)
        .collect();
    let body: String = body.chars().take(300).collect();
    let tag = format!("schedule:{run_id}");
    let handle = app.clone();
    let click_tag = tag.clone();
    let _ = crate::platform::toast::show(&title, &body, &tag, move || {
        crate::tray::show_main_window(&handle);
        if let Some(hub) = handle.try_state::<Arc<crate::notifications::NotificationHub>>() {
            hub.activate(click_tag.clone());
        }
    });
}

/// 启动计时线程（setup 中、会话表与监管器都已注册之后调用）。
pub(crate) fn start(app: &AppHandle) {
    let Some(scheduler) = app.try_state::<Arc<Scheduler>>() else {
        return;
    };
    let scheduler = Arc::clone(&scheduler);
    // 上次没跑完的：记为中断，不重跑
    for run in schedules::read_runs(scheduler.dir()) {
        if !run.is_final() {
            scheduler.record(
                &run.schedule_id,
                &run.run_id,
                &run.due,
                "interrupted",
                run.session_file.clone(),
                Some("应用退出时还没有运行完".into()),
            );
        }
    }
    let (tx, rx) = mpsc::channel::<()>();
    *lock(&scheduler.wake) = Some(tx);
    let handle = app.clone();
    let spawned = std::thread::Builder::new()
        .name("primus-scheduler".into())
        .spawn(move || {
            loop {
                scheduler.tick(&handle);
                match rx.recv_timeout(TICK) {
                    Ok(()) | Err(RecvTimeoutError::Timeout) => {}
                    Err(RecvTimeoutError::Disconnected) => return,
                }
                // 一次唤醒可能跟着好几条，合并处理
                while rx.try_recv().is_ok() {}
            }
        });
    if let Err(e) = spawned {
        eprintln!("[scheduler] 计时线程启动失败：{e}");
    }
}
