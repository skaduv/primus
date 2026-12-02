//! 定时任务的文件与计划计算（ADR 0030）。只依赖标准库、serde 与 chrono，执行见 `scheduler`。
//!
//! 目录 `users/<SID>/app/schedules/`：
//! - `<id>.json`：一个任务（界面经薄壳命令、AI 经 primus-schedule 写入，原子替换）。加载时按同一规则再校验，
//!   不合法的任务跳过、不运行。
//! - `state.json`：只由薄壳写，记每个任务最近一次已领取的触发时间（`lastDue`，毫秒）。到点先写它再开会话：
//!   最多执行一次，崩溃后不会重跑同一次触发。
//! - `runs.jsonl`：只由薄壳追加，每次运行的状态变化一行，同一 `runId` 取最后一行；不完整的行忽略；超过上限时压缩重写。
//! - `<id>.trigger`：请求立即运行一次（内容不读），薄壳读到后删除。
//!
//! 目录与文件都拒绝符号链接与目录联接（Windows 的 reparse point）。

use std::collections::HashMap;
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use chrono::{DateTime, Datelike, Duration, LocalResult, NaiveTime, TimeZone, Utc};

pub(crate) const RUNS_FILE: &str = "runs.jsonl";
pub(crate) const STATE_FILE: &str = "state.json";
pub(crate) const NAME_MAX: usize = 60;
pub(crate) const PROMPT_MAX: usize = 8000;
pub(crate) const MIN_INTERVAL: u32 = 15;
pub(crate) const MAX_INTERVAL: u32 = 7 * 24 * 60;
pub(crate) const MAX_TASKS: usize = 50;
/// 错过的触发只补 12 小时内的（启动、睡眠唤醒后）
pub(crate) const CATCH_UP_MS: i64 = 12 * 60 * 60 * 1000;
/// runs.jsonl 超过这么多行时压缩
const RUNS_MAX_LINES: usize = 500;
/// 压缩后保留的运行次数
const RUNS_KEEP: usize = 300;
/// 运行摘要的长度上限（字）
pub(crate) const SUMMARY_MAX: usize = 140;

/// 任务目录 `users/<SID>/app/schedules`。
pub(crate) fn schedules_dir(paths: &crate::paths::DataPaths) -> PathBuf {
    paths.app_dir().join("schedules")
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub(crate) enum Spec {
    Once {
        at: String,
    },
    Daily {
        time: String,
        #[serde(default)]
        weekdays: Vec<u32>,
    },
    Interval {
        minutes: u32,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Task {
    pub(crate) v: u32,
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) prompt: String,
    #[serde(default)]
    pub(crate) workspace: String,
    pub(crate) schedule: Spec,
    pub(crate) permission_mode: String,
    #[serde(default)]
    pub(crate) model: String,
    pub(crate) enabled: bool,
    pub(crate) created_by: String,
    pub(crate) created_at: String,
    pub(crate) updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Run {
    pub(crate) run_id: String,
    pub(crate) schedule_id: String,
    pub(crate) due: String,
    /// queued / running / done / error / skipped / interrupted
    pub(crate) state: String,
    pub(crate) at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) session_file: Option<String>,
    /// 运行时的工作区（任务之后可能改了工作区，打开旧会话要用当时的）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) workspace: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) summary: Option<String>,
}

impl Run {
    pub(crate) fn is_final(&self) -> bool {
        !matches!(self.state.as_str(), "queued" | "running")
    }
}

pub(crate) fn valid_id(id: &str) -> bool {
    id.len() == 10
        && id.starts_with("t_")
        && id[2..]
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
}

/// 生成新的任务 id（`t_` + 8 位小写字母数字）。
pub(crate) fn new_id() -> String {
    use std::hash::{BuildHasher, Hasher};
    const ALPHABET: &[u8] = b"abcdefghijklmnopqrstuvwxyz0123456789";
    let mut h = std::collections::hash_map::RandomState::new().build_hasher();
    h.write_u128(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or_default(),
    );
    let mut n = h.finish();
    let mut id = String::from("t_");
    for _ in 0..8 {
        id.push(ALPHABET[(n % 36) as usize] as char);
        n /= 36;
    }
    id
}

pub(crate) fn parse_time(s: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(s)
        .ok()
        .map(|d| d.with_timezone(&Utc))
}

fn parse_hm(s: &str) -> Option<NaiveTime> {
    if s.len() != 5 {
        return None;
    }
    NaiveTime::parse_from_str(s, "%H:%M").ok()
}

/// 校验任务（文件里读出的与界面提交的同一套规则）。`now` 给出时拒绝已过去的单次时间。
pub(crate) fn validate(task: &Task, now: Option<DateTime<Utc>>) -> Result<(), String> {
    if task.v != 1 {
        return Err("不支持的任务格式版本".into());
    }
    if !valid_id(&task.id) {
        return Err("无效的任务 id".into());
    }
    let name_len = task.name.trim().chars().count();
    if name_len == 0 || name_len > NAME_MAX {
        return Err(format!("名称应为 1 到 {NAME_MAX} 字"));
    }
    if task.prompt.trim().is_empty() || task.prompt.chars().count() > PROMPT_MAX {
        return Err(format!("提示词应为 1 到 {PROMPT_MAX} 字"));
    }
    if !task.workspace.is_empty() && !Path::new(&task.workspace).is_absolute() {
        return Err("工作区须为绝对路径".into());
    }
    if !matches!(task.permission_mode.as_str(), "ask" | "edit" | "full") {
        return Err("权限模式只能是 ask、edit 或 full".into());
    }
    if !task.model.is_empty() {
        let ok = task.model.split_once('/').is_some_and(|(p, m)| {
            !p.is_empty() && !m.is_empty() && !task.model.contains(char::is_whitespace)
        });
        if !ok {
            return Err("模型格式应为 provider/modelId".into());
        }
    }
    if parse_time(&task.created_at).is_none() || parse_time(&task.updated_at).is_none() {
        return Err("时间格式无效".into());
    }
    match &task.schedule {
        Spec::Once { at } => {
            let at = parse_time(at).ok_or("单次任务的时间无效")?;
            if now.is_some_and(|now| at <= now) {
                return Err("单次任务的时间已经过去".into());
            }
        }
        Spec::Daily { time, weekdays } => {
            parse_hm(time).ok_or("每天的时间格式应为 HH:MM")?;
            if weekdays.iter().any(|d| !(1..=7).contains(d)) {
                return Err("星期只能是 1（周一）到 7（周日）".into());
            }
        }
        Spec::Interval { minutes } => {
            if !(MIN_INTERVAL..=MAX_INTERVAL).contains(minutes) {
                return Err(format!("间隔应为 {MIN_INTERVAL} 到 {MAX_INTERVAL} 分钟"));
            }
        }
    }
    Ok(())
}

/// 每天的某个本地时间在某一天对应的时刻：夏令时跳过的时刻按跳过的时长往后顺延（02:30 → 03:30），
/// 重复的时刻取第一次。
fn resolve_local<Tz: TimeZone>(
    tz: &Tz,
    date: chrono::NaiveDate,
    time: NaiveTime,
) -> Option<DateTime<Tz>> {
    let mut naive = date.and_time(time);
    for _ in 0..4 {
        match tz.from_local_datetime(&naive) {
            LocalResult::Single(t) => return Some(t),
            LocalResult::Ambiguous(first, _) => return Some(first),
            LocalResult::None => naive += Duration::hours(1),
        }
    }
    None
}

fn weekday_ok(weekdays: &[u32], date: chrono::NaiveDate) -> bool {
    weekdays.is_empty() || weekdays.contains(&date.weekday().number_from_monday())
}

/// 不晚于 `now` 的最近一次触发时间（毫秒）；没有时为 None。间隔任务从 `anchor`（创建时间）起算，锚点本身不算。
pub(crate) fn latest_due<Tz: TimeZone>(
    spec: &Spec,
    anchor: DateTime<Utc>,
    now: DateTime<Utc>,
    tz: &Tz,
) -> Option<i64> {
    match spec {
        Spec::Once { at } => parse_time(at)
            .filter(|at| *at <= now)
            .map(|at| at.timestamp_millis()),
        Spec::Interval { minutes } => {
            let step = i64::from(*minutes) * 60_000;
            let elapsed = now.timestamp_millis() - anchor.timestamp_millis();
            (elapsed >= step).then(|| anchor.timestamp_millis() + elapsed / step * step)
        }
        Spec::Daily { time, weekdays } => {
            let t = parse_hm(time)?;
            let today = now.with_timezone(tz).date_naive();
            (0..9).find_map(|back| {
                let date = today - Duration::days(back);
                if !weekday_ok(weekdays, date) {
                    return None;
                }
                resolve_local(tz, date, t)
                    .map(|d| d.with_timezone(&Utc))
                    .filter(|d| *d <= now)
                    .map(|d| d.timestamp_millis())
            })
        }
    }
}

/// `now` 之后的下一次触发时间（毫秒），界面显示用。
pub(crate) fn next_due<Tz: TimeZone>(
    spec: &Spec,
    anchor: DateTime<Utc>,
    now: DateTime<Utc>,
    tz: &Tz,
) -> Option<i64> {
    match spec {
        Spec::Once { at } => parse_time(at)
            .filter(|at| *at > now)
            .map(|at| at.timestamp_millis()),
        Spec::Interval { minutes } => {
            let step = i64::from(*minutes) * 60_000;
            let elapsed = (now.timestamp_millis() - anchor.timestamp_millis()).max(0);
            Some(anchor.timestamp_millis() + (elapsed / step + 1) * step)
        }
        Spec::Daily { time, weekdays } => {
            let t = parse_hm(time)?;
            let today = now.with_timezone(tz).date_naive();
            (0..9).find_map(|ahead| {
                let date = today + Duration::days(ahead);
                if !weekday_ok(weekdays, date) {
                    return None;
                }
                resolve_local(tz, date, t)
                    .map(|d| d.with_timezone(&Utc))
                    .filter(|d| *d > now)
                    .map(|d| d.timestamp_millis())
            })
        }
    }
}

/// 现在该领取的触发：`baseline`（上次领取的触发、或任务最后修改时间，取较晚者）之后、不晚于 `now` 的最近一次。
/// 返回 `(触发时间, 是否还在补跑窗口内)`；过了 12 小时的只推进 lastDue、不运行。
pub(crate) fn due_now<Tz: TimeZone>(
    task: &Task,
    last_due: Option<i64>,
    now: DateTime<Utc>,
    tz: &Tz,
) -> Option<(i64, bool)> {
    if !task.enabled {
        return None;
    }
    let anchor = parse_time(&task.created_at)?;
    let updated = parse_time(&task.updated_at)?.timestamp_millis();
    let baseline = last_due.map_or(updated, |d| d.max(updated));
    let due = latest_due(&task.schedule, anchor, now, tz)?;
    (due > baseline).then(|| (due, now.timestamp_millis() - due <= CATCH_UP_MS))
}

pub(crate) fn iso(ms: i64) -> String {
    Utc.timestamp_millis_opt(ms)
        .single()
        .unwrap_or_default()
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

// ---------- 文件 ----------

/// 不是链接或目录联接的普通目录 / 文件（lstat）。
fn plain(meta: &fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return false;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return false;
        }
    }
    true
}

fn plain_dir(dir: &Path) -> bool {
    fs::symlink_metadata(dir).is_ok_and(|m| m.is_dir() && plain(&m))
}

fn plain_file(file: &Path) -> bool {
    fs::symlink_metadata(file).is_ok_and(|m| m.is_file() && plain(&m))
}

fn ensure_dir(dir: &Path) -> io::Result<()> {
    match fs::symlink_metadata(dir) {
        Ok(m) if m.is_dir() && plain(&m) => Ok(()),
        Ok(_) => Err(io::Error::other("定时任务目录不可用")),
        Err(e) if e.kind() == io::ErrorKind::NotFound => fs::create_dir_all(dir),
        Err(e) => Err(e),
    }
}

fn write_atomic(file: &Path, text: &str) -> io::Result<()> {
    let dir = file.parent().ok_or_else(|| io::Error::other("路径无效"))?;
    let name = file.file_name().unwrap_or_default().to_string_lossy();
    let tmp = dir.join(format!("{name}.{}.{}.tmp", std::process::id(), new_id()));
    let result = (|| {
        let mut f = fs::File::create_new(&tmp)?;
        f.write_all(text.as_bytes())?;
        f.sync_all()?;
        drop(f);
        fs::rename(&tmp, file)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

fn task_file(dir: &Path, id: &str) -> Option<PathBuf> {
    valid_id(id).then(|| dir.join(format!("{id}.json")))
}

/// 读出全部合法任务（按创建时间）；不合法的跳过，读不了时为空。
pub(crate) fn load_tasks(dir: &Path) -> Vec<Task> {
    try_load_tasks(dir).unwrap_or_default()
}

/// 同 [`load_tasks`]，但区分“目录不存在（没有任务）”与“读不了”：计时线程读不了时不能当作任务都删了。
pub(crate) fn try_load_tasks(dir: &Path) -> io::Result<Vec<Task>> {
    match fs::symlink_metadata(dir) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e),
        Ok(m) if !(m.is_dir() && plain(&m)) => return Err(io::Error::other("定时任务目录不可用")),
        Ok(_) => {}
    }
    let read = fs::read_dir(dir)?;
    let mut tasks: Vec<Task> = read
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            let id = name.strip_suffix(".json")?;
            load_task(dir, id)
        })
        .collect();
    tasks.sort_by(|a, b| a.created_at.cmp(&b.created_at).then(a.id.cmp(&b.id)));
    Ok(tasks)
}

pub(crate) fn load_task(dir: &Path, id: &str) -> Option<Task> {
    let file = task_file(dir, id)?;
    if !plain_dir(dir) || !plain_file(&file) {
        return None;
    }
    let task: Task = serde_json::from_slice(&fs::read(&file).ok()?).ok()?;
    (task.id == id && validate(&task, None).is_ok()).then_some(task)
}

/// 任务文件是否还在（读不了、内容不合法、查不了元数据都算在，只有确定不存在才算删了）：用来区分“已删除”与“暂时读不了”。
pub(crate) fn task_exists(dir: &Path, id: &str) -> bool {
    task_file(dir, id).is_some_and(
        |f| !matches!(fs::symlink_metadata(f), Err(e) if e.kind() == io::ErrorKind::NotFound),
    )
}

/// 磁盘上的任务仍与 `expected` 完全相同时才保存，返回是否保存；被改过或已删除时不覆盖。
/// 用于“读出—修改—写回”，避免把别处（设置页或 AI 工具）刚存的修改覆盖回旧内容、或复活已删的任务。
/// 比较与写入之间不加跨进程锁：两处在同一瞬间改同一个任务的窗口极小，不值得引入锁文件（ADR 0030）。
pub(crate) fn save_task_if(dir: &Path, task: &Task, expected: &Task) -> io::Result<bool> {
    let same = load_task(dir, &task.id).is_some_and(|cur| &cur == expected);
    if same {
        save_task(dir, task)?;
    }
    Ok(same)
}

pub(crate) fn save_task(dir: &Path, task: &Task) -> io::Result<()> {
    ensure_dir(dir)?;
    let file = task_file(dir, &task.id).ok_or_else(|| io::Error::other("无效的任务 id"))?;
    let text = serde_json::to_string_pretty(task).map_err(io::Error::other)?;
    write_atomic(&file, &format!("{text}\n"))
}

pub(crate) fn delete_task(dir: &Path, id: &str) -> io::Result<bool> {
    let Some(file) = task_file(dir, id) else {
        return Ok(false);
    };
    if !plain_dir(dir) {
        return Err(io::Error::other("定时任务目录不可用"));
    }
    let existed = plain_file(&file);
    if existed {
        fs::remove_file(&file)?;
    }
    let _ = fs::remove_file(dir.join(format!("{id}.trigger")));
    Ok(existed)
}

/// 取走全部立即运行的请求（删除触发文件），返回任务 id。
pub(crate) fn take_triggers(dir: &Path) -> Vec<String> {
    if !plain_dir(dir) {
        return Vec::new();
    }
    let Ok(read) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut ids: Vec<String> = read
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            let id = name.strip_suffix(".trigger")?.to_owned();
            let path = e.path();
            // 链接也删掉，但不当作请求；删不掉的留到下一轮（不能既保留文件又运行，否则会跑两次）
            let ok = valid_id(&id) && plain_file(&path);
            match fs::remove_file(&path) {
                Ok(()) => ok.then_some(id),
                Err(e) => {
                    eprintln!("[scheduler] 删除触发文件失败：{e}");
                    None
                }
            }
        })
        .collect();
    ids.sort();
    ids.dedup();
    ids
}

pub(crate) fn write_trigger(dir: &Path, id: &str) -> io::Result<()> {
    ensure_dir(dir)?;
    if !valid_id(id) {
        return Err(io::Error::other("无效的任务 id"));
    }
    write_atomic(&dir.join(format!("{id}.trigger")), &new_id())
}

#[derive(Debug, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct State {
    #[serde(default)]
    pub(crate) last_due: HashMap<String, i64>,
}

/// 读取领取状态：文件不存在时为空；读不了（目录不可用、读取出错）时报错，这一轮不领取任何触发，
/// 免得把已领取的当成没领取而重跑。内容损坏（不应发生：总是原子写）按空状态处理。
pub(crate) fn load_state(dir: &Path) -> io::Result<State> {
    if fs::symlink_metadata(dir).is_ok_and(|m| !(m.is_dir() && plain(&m))) {
        return Err(io::Error::other("定时任务目录不可用"));
    }
    let file = dir.join(STATE_FILE);
    match fs::symlink_metadata(&file) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(State::default()),
        Err(e) => return Err(e),
        Ok(m) if !(m.is_file() && plain(&m)) => return Err(io::Error::other("状态文件不可用")),
        Ok(_) => {}
    }
    let bytes = fs::read(&file)?;
    Ok(serde_json::from_slice(&bytes).unwrap_or_else(|e| {
        eprintln!("[scheduler] 状态文件损坏，按空状态处理：{e}");
        State::default()
    }))
}

pub(crate) fn save_state(dir: &Path, state: &State) -> io::Result<()> {
    ensure_dir(dir)?;
    let text = serde_json::to_string(state).map_err(io::Error::other)?;
    write_atomic(&dir.join(STATE_FILE), &text)
}

/// 追加一行运行记录并落盘；行数超过上限时压缩（每次运行只留最后一行、保留最近的若干次）。
pub(crate) fn append_run(dir: &Path, run: &Run) -> io::Result<()> {
    // 计时线程与运行线程都会追加：从追加到压缩替换整段持锁，压缩不会丢掉别人刚写入的一行
    static RUNS_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = RUNS_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    ensure_dir(dir)?;
    let file = dir.join(RUNS_FILE);
    if fs::symlink_metadata(&file).is_ok_and(|m| !plain(&m)) {
        return Err(io::Error::other("运行记录文件不可用"));
    }
    let mut line = serde_json::to_string(run).map_err(io::Error::other)?;
    line.push('\n');
    let lines = {
        let mut f = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&file)?;
        // 上次写到一半（崩溃）留下的残行：先补一个换行，新记录另起一行
        let len = f.metadata()?.len();
        if len > 0 {
            let mut last = [0u8; 1];
            use std::io::{Read, Seek, SeekFrom};
            let mut r = fs::File::open(&file)?;
            r.seek(SeekFrom::Start(len - 1))?;
            r.read_exact(&mut last)?;
            if last[0] != b'\n' {
                f.write_all(b"\n")?;
            }
        }
        f.write_all(line.as_bytes())?;
        f.sync_all()?;
        fs::read(&file)?.iter().filter(|&&b| b == b'\n').count()
    };
    if lines > RUNS_MAX_LINES {
        let mut runs = read_runs(dir);
        // 读不出来（不应发生，刚写过）时不压缩，免得用空内容替换掉日志
        if runs.is_empty() {
            return Ok(());
        }
        runs.truncate(RUNS_KEEP);
        runs.reverse();
        let text: String = runs
            .iter()
            .filter_map(|r| serde_json::to_string(r).ok())
            .map(|l| l + "\n")
            .collect();
        write_atomic(&file, &text)?;
    }
    Ok(())
}

/// 全部运行（同一 runId 取最后一行），新的在前。解析不了的行跳过。
pub(crate) fn read_runs(dir: &Path) -> Vec<Run> {
    let file = dir.join(RUNS_FILE);
    if !plain_dir(dir) || !plain_file(&file) {
        return Vec::new();
    }
    let Ok(bytes) = fs::read(&file) else {
        return Vec::new();
    };
    let mut order: Vec<String> = Vec::new();
    let mut latest: HashMap<String, Run> = HashMap::new();
    for line in bytes.split(|&b| b == b'\n') {
        let Ok(run) = serde_json::from_slice::<Run>(line) else {
            continue;
        };
        if latest.insert(run.run_id.clone(), run.clone()).is_some() {
            order.retain(|id| id != &run.run_id);
        }
        order.push(run.run_id);
    }
    order
        .into_iter()
        .rev()
        .filter_map(|id| latest.remove(&id))
        .collect()
}

pub(crate) fn clamp_summary(text: &str) -> String {
    let flat: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.chars().count() <= SUMMARY_MAX {
        flat
    } else {
        flat.chars().take(SUMMARY_MAX).collect::<String>() + "…"
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::FixedOffset;

    fn utc(s: &str) -> DateTime<Utc> {
        parse_time(s).unwrap()
    }

    fn task(spec: Spec) -> Task {
        Task {
            v: 1,
            id: "t_abcdefgh".into(),
            name: "日报".into(),
            prompt: "总结".into(),
            workspace: String::new(),
            schedule: spec,
            permission_mode: "full".into(),
            model: String::new(),
            enabled: true,
            created_by: "user".into(),
            created_at: "2026-12-01T00:00:00Z".into(),
            updated_at: "2026-12-01T00:00:00Z".into(),
        }
    }

    fn tmp() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("primus-sched-{}", new_id()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn validates_tasks() {
        let now = utc("2026-12-02T00:00:00Z");
        assert!(validate(&task(Spec::Interval { minutes: 30 }), Some(now)).is_ok());
        assert!(validate(&task(Spec::Interval { minutes: 5 }), Some(now)).is_err());
        let daily = |t: &str, w: Vec<u32>| {
            task(Spec::Daily {
                time: t.into(),
                weekdays: w,
            })
        };
        assert!(validate(&daily("09:00", vec![1, 5]), Some(now)).is_ok());
        assert!(validate(&daily("9:00", vec![]), Some(now)).is_err());
        assert!(validate(&daily("09:00", vec![0]), Some(now)).is_err());
        let once = |at: &str| task(Spec::Once { at: at.into() });
        assert!(validate(&once("2026-12-03T09:00:00+08:00"), Some(now)).is_ok());
        assert!(validate(&once("2026-12-01T09:00:00+08:00"), Some(now)).is_err());
        assert!(validate(&once("2026-12-01T09:00:00+08:00"), None).is_ok());
        let mut t = task(Spec::Interval { minutes: 30 });
        t.id = "../x".into();
        assert!(validate(&t, None).is_err());
        let mut t = task(Spec::Interval { minutes: 30 });
        t.workspace = "relative".into();
        assert!(validate(&t, None).is_err());
        let mut t = task(Spec::Interval { minutes: 30 });
        t.permission_mode = "root".into();
        assert!(validate(&t, None).is_err());
        assert!(valid_id(&new_id()));
    }

    #[test]
    fn daily_due_in_local_time() {
        let tz = FixedOffset::east_opt(8 * 3600).unwrap();
        let spec = Spec::Daily {
            time: "09:00".into(),
            weekdays: vec![],
        };
        let anchor = utc("2026-12-01T00:00:00Z");
        // 北京时间 12-02 10:00：最近一次是当天 09:00（01:00Z），下一次是 12-03 09:00
        let now = utc("2026-12-02T02:00:00Z");
        assert_eq!(
            latest_due(&spec, anchor, now, &tz),
            Some(utc("2026-12-02T01:00:00Z").timestamp_millis())
        );
        assert_eq!(
            next_due(&spec, anchor, now, &tz),
            Some(utc("2026-12-03T01:00:00Z").timestamp_millis())
        );
        // 只在周五（2026-12-04 是周五）
        let fri = Spec::Daily {
            time: "09:00".into(),
            weekdays: vec![5],
        };
        assert_eq!(
            next_due(&fri, anchor, now, &tz),
            Some(utc("2026-12-04T01:00:00Z").timestamp_millis())
        );
        assert_eq!(
            latest_due(&fri, anchor, now, &tz),
            Some(utc("2026-11-27T01:00:00Z").timestamp_millis())
        );
    }

    #[test]
    fn interval_is_anchored_to_creation() {
        let spec = Spec::Interval { minutes: 60 };
        let anchor = utc("2026-12-01T00:10:00Z");
        let now = utc("2026-12-01T02:30:00Z");
        assert_eq!(
            latest_due(&spec, anchor, now, &Utc),
            Some(utc("2026-12-01T02:10:00Z").timestamp_millis())
        );
        assert_eq!(
            next_due(&spec, anchor, now, &Utc),
            Some(utc("2026-12-01T03:10:00Z").timestamp_millis())
        );
        assert_eq!(
            latest_due(&spec, anchor, utc("2026-12-01T00:30:00Z"), &Utc),
            None
        );
    }

    #[test]
    fn due_now_fires_once_and_skips_stale() {
        let t = task(Spec::Interval { minutes: 60 });
        let now = utc("2026-12-01T03:05:00Z");
        let (due, fresh) = due_now(&t, None, now, &Utc).unwrap();
        assert_eq!(due, utc("2026-12-01T03:00:00Z").timestamp_millis());
        assert!(fresh);
        // 已领取：同一次不再触发（含时钟回拨到更早）
        assert_eq!(due_now(&t, Some(due), now, &Utc), None);
        assert_eq!(
            due_now(&t, Some(due), utc("2026-12-01T02:59:00Z"), &Utc),
            None
        );
        // 关机两天后启动：只领取最近的一次（5 分钟前，照常运行），中间错过的不逐个补跑
        let later = utc("2026-12-03T03:05:00Z");
        assert_eq!(due_now(&t, Some(due), later, &Utc).map(|d| d.1), Some(true));
        // 单次任务错过 13 小时：只推进，不运行
        let once = task(Spec::Once {
            at: "2026-12-01T10:00:00Z".into(),
        });
        assert_eq!(
            due_now(&once, None, utc("2026-12-01T23:30:00Z"), &Utc).map(|d| d.1),
            Some(false)
        );
        // 修改任务（含重新启用）之前的触发不补
        let mut edited = task(Spec::Interval { minutes: 60 });
        edited.updated_at = "2026-12-01T03:01:00Z".into();
        assert_eq!(due_now(&edited, None, now, &Utc), None);
        // 停用不触发
        let mut off = task(Spec::Interval { minutes: 60 });
        off.enabled = false;
        assert_eq!(due_now(&off, None, now, &Utc), None);
    }

    #[test]
    fn task_files_state_triggers_and_runs() {
        let dir = tmp();
        let t = task(Spec::Interval { minutes: 30 });
        save_task(&dir, &t).unwrap();
        assert_eq!(load_tasks(&dir), vec![t.clone()]);
        // 带快照保存：磁盘上已被改过就不覆盖
        let mut renamed = t.clone();
        renamed.name = "改名".into();
        let mut stale = t.clone();
        stale.enabled = false;
        assert!(save_task_if(&dir, &renamed, &t).unwrap());
        assert!(!save_task_if(&dir, &stale, &t).unwrap());
        assert_eq!(load_task(&dir, &t.id), Some(renamed));
        save_task(&dir, &t).unwrap();
        assert!(task_exists(&dir, &t.id));
        assert!(!task_exists(&dir, "t_00000000"));
        // 不合法的文件跳过
        fs::write(dir.join("t_zzzzzzzz.json"), "{").unwrap();
        fs::write(dir.join("notes.json"), "{}").unwrap();
        assert_eq!(load_tasks(&dir).len(), 1);

        write_trigger(&dir, &t.id).unwrap();
        fs::write(dir.join("bad.trigger"), "").unwrap();
        assert_eq!(take_triggers(&dir), vec![t.id.clone()]);
        assert!(take_triggers(&dir).is_empty());

        let mut st = load_state(&dir).unwrap();
        st.last_due.insert(t.id.clone(), 42);
        save_state(&dir, &st).unwrap();
        assert_eq!(load_state(&dir).unwrap().last_due.get(&t.id), Some(&42));
        assert!(
            load_state(&dir.join("missing"))
                .unwrap()
                .last_due
                .is_empty()
        );

        let run = |id: &str, state: &str| Run {
            run_id: id.into(),
            schedule_id: t.id.clone(),
            due: "d".into(),
            state: state.into(),
            at: "a".into(),
            session_file: None,
            workspace: None,
            summary: None,
        };
        append_run(&dir, &run("r1", "running")).unwrap();
        // 崩溃留下的残行：忽略，下一条照常
        let mut f = fs::OpenOptions::new()
            .append(true)
            .open(dir.join(RUNS_FILE))
            .unwrap();
        f.write_all(b"{\"runId\":\"r9\",").unwrap();
        drop(f);
        append_run(&dir, &run("r1", "done")).unwrap();
        append_run(&dir, &run("r2", "running")).unwrap();
        let runs = read_runs(&dir);
        assert_eq!(
            runs.iter()
                .map(|r| (r.run_id.as_str(), r.state.as_str()))
                .collect::<Vec<_>>(),
            vec![("r2", "running"), ("r1", "done")]
        );

        for i in 0..600 {
            append_run(&dir, &run(&format!("x{i}"), "done")).unwrap();
        }
        let lines = fs::read_to_string(dir.join(RUNS_FILE))
            .unwrap()
            .lines()
            .count();
        assert!(lines <= RUNS_MAX_LINES, "{lines}");
        assert_eq!(read_runs(&dir)[0].run_id, "x599");

        assert!(delete_task(&dir, &t.id).unwrap());
        assert!(load_tasks(&dir).is_empty());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn rejects_links() {
        let dir = tmp();
        let outside = tmp();
        let t = task(Spec::Interval { minutes: 30 });
        save_task(&outside, &t).unwrap();
        std::os::unix::fs::symlink(
            outside.join(format!("{}.json", t.id)),
            dir.join(format!("{}.json", t.id)),
        )
        .unwrap();
        assert!(load_tasks(&dir).is_empty());
        let linked = dir.join("linked");
        std::os::unix::fs::symlink(&outside, &linked).unwrap();
        assert!(load_tasks(&linked).is_empty());
        assert!(load_task(&linked, &t.id).is_none());
        assert!(save_task(&linked, &t).is_err());
        assert!(delete_task(&linked, &t.id).is_err());
        assert!(load_state(&linked).is_err());
        fs::remove_dir_all(&dir).unwrap();
        fs::remove_dir_all(&outside).unwrap();
    }

    #[test]
    fn summary_is_clamped() {
        assert_eq!(clamp_summary("a\n\n b"), "a b");
        assert_eq!(
            clamp_summary(&"字".repeat(200)).chars().count(),
            SUMMARY_MAX + 1
        );
    }
}
