//! 后台维护：检查点影子仓库的对象清理（ADR 0026）与 Core 临时目录（`users/<SID>/tmp`，Core 与工具进程的 TEMP/TMP）
//! 的过期文件清理。都在独立的低优先级线程里做，不阻塞启动与会话操作；失败只记日志。
//!
//! 并发保护：
//! - 影子仓库的写入者是各 Core 进程里的检查点扩展（`git add` / `commit-tree` / `update-ref`，经扩展的串行队列），
//!   这里与它们没有共享锁，安全性靠 git 自己的约定：只用 `git gc` / `git prune` 的宽限期
//!   （[`PRUNE_GRACE`]，远大于扩展单次快照的 120 秒上限）——刚写入、或被 `git add` 复用而刷新了时间的对象不会被删；
//!   `gc` 自带 `gc.pid` 互斥，并关掉 `pack-refs`（不和 `update-ref` 抢 `packed-refs.lock`）。
//!   `git add` 只在重新哈希文件时刷新对象时间；会话索引（`primus-index/*`）不算根，其中 stat 未变、只被它引用的对象
//!   过了宽限期仍会被删。扩展对此有恢复：`write-tree` 报缺对象时按该会话 head 快照重建索引并重新暂存
//!   （`packages/extensions/src/checkpoint/store.ts` 的 `currentTree`），所以这里不必把会话索引当根。
//! - 仓库里有任何进行中的 git 锁文件（`*.lock`）时本次跳过；本进程内同一仓库同时只有一个维护任务
//!   （[`RUNNING`]），跨进程用 `primus-maintenance.lock`（创建失败即跳过，超过一小时视为残留）。
//! - 启动时的例行维护只在仓库空闲（最近 [`REPO_IDLE`] 内没有会话索引写入）时做，且每个仓库每天最多一次；
//!   删除会话后的清理只做 `git prune`（删掉该会话引用后变得不可达、且已过宽限期的松散对象）。
//! - 临时目录只删修改时间超过 [`TMP_MAX_AGE`] 的普通文件与随之变空的目录，不跟随符号链接 / 目录联接：
//!   进入子目录前先以不跟随链接的方式打开并固定它（[`PinnedDir`]，Windows 上持有期间不能被重命名或换成联接），
//!   检查之后被替换的不进入；正在使用、删不掉的文件跳过。代价：扫描某个子目录期间，工具进程重命名或删除它会遇到
//!   共享冲突（`ERROR_SHARING_VIOLATION`），扫描很快结束、且只在启动维护时做，按可接受处理。

use std::collections::HashSet;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock, PoisonError};
use std::thread;
use std::time::{Duration, Instant, SystemTime};

use crate::platform::PinnedDir;

/// 启动后等这么久再开始维护：让出启动、首屏与首个会话的 I/O
pub(crate) const STARTUP_DELAY: Duration = Duration::from_secs(60);
/// 临时目录里超过这么久没改过的文件视为残留
pub(crate) const TMP_MAX_AGE: Duration = Duration::from_secs(24 * 3600);
/// `git gc` / `git prune` 的宽限期：比它新的不可达对象保留（扩展正在进行的快照写入的对象）
pub(crate) const PRUNE_GRACE: &str = "1.hour.ago";
/// 例行 gc 前要求仓库空闲这么久（会话索引最近没有写入）
pub(crate) const REPO_IDLE: Duration = Duration::from_secs(10 * 60);
/// 同一仓库例行 gc 的最短间隔
pub(crate) const GC_INTERVAL: Duration = Duration::from_secs(24 * 3600);
/// 跨进程维护锁超过这么久视为上次异常退出的残留
const STALE_LOCK: Duration = Duration::from_secs(3600);
/// 一次 git 维护命令的上限（超时结束进程，下次再来）
const GIT_TIMEOUT: Duration = Duration::from_secs(10 * 60);

const MAINTENANCE_LOCK: &str = "primus-maintenance.lock";
const GC_STAMP: &str = "primus-gc.stamp";

/// 与扩展相同的配置覆盖（`packages/extensions/src/checkpoint/git.ts` 的 GIT_CONFIG 中与维护相关的部分），
/// 另外关掉会和扩展抢锁或没有意义的 gc 子步骤
const GIT_CONFIG: &[&str] = &[
    "core.fsmonitor=false",
    "core.longpaths=true",
    "safe.directory=*",
    "gc.packRefs=false",
    "gc.reflogExpire=never",
    "gc.reflogExpireUnreachable=never",
    "gc.writeCommitGraph=false",
    "gc.autoDetach=false",
    "gc.auto=6700",
    "gc.autoPackLimit=50",
    "maintenance.auto=false",
];

/// 本进程里正在维护的仓库
static RUNNING: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();

/// 启动后的例行维护：等 [`STARTUP_DELAY`] 后清理临时目录，再对每个空闲的影子仓库做一次 `git gc --auto`。
pub(crate) fn spawn_startup(checkpoints: PathBuf, tmp: PathBuf) {
    spawn("primus-maintenance", move || {
        thread::sleep(STARTUP_DELAY);
        let started = Instant::now();
        let removed = clean_tmp(&tmp, TMP_MAX_AGE, SystemTime::now());
        let repos = for_each_repo(&checkpoints, |repo| {
            gc_repo(&GitCli, repo, SystemTime::now())
        });
        eprintln!(
            "[maintenance] 临时目录清理 {removed} 项，检查点仓库维护 {repos} 个：{} ms",
            started.elapsed().as_millis()
        );
    });
}

/// 删除会话后：对删掉了该会话检查点引用的仓库做一次 `git prune`（后台，不阻塞删除）
pub(crate) fn spawn_prune(repos: Vec<PathBuf>) {
    if repos.is_empty() {
        return;
    }
    spawn("primus-prune", move || {
        for repo in repos {
            prune_repo(&GitCli, &repo);
        }
    });
}

fn spawn(name: &str, f: impl FnOnce() + Send + 'static) {
    if let Err(e) = thread::Builder::new().name(name.to_owned()).spawn(f) {
        eprintln!("[maintenance] 无法启动后台线程：{e}");
    }
}

/// 有某个会话检查点引用的影子仓库（删除引用前调用，删除后用来做清理）
pub(crate) fn repos_with_session(checkpoints: &Path, key: &str) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for_each_repo(checkpoints, |repo| {
        if repo.join("refs").join("primus").join(key).is_dir() {
            out.push(repo.to_path_buf());
        }
        true
    });
    out
}

/// 遍历 `checkpoints` 下的真实目录（不跟随符号链接 / 目录联接），返回 f 返回 true 的个数
fn for_each_repo(checkpoints: &Path, mut f: impl FnMut(&Path) -> bool) -> usize {
    let Ok(entries) = fs::read_dir(checkpoints) else {
        return 0;
    };
    let mut n = 0;
    for entry in entries.flatten() {
        if entry.file_type().is_ok_and(|t| t.is_dir()) && f(&entry.path()) {
            n += 1;
        }
    }
    n
}

// ---- 影子仓库 ----

/// 执行 git 的方式（测试里替换成记录调用）
pub(crate) trait GitRunner {
    fn run(&self, repo: &Path, args: &[&str]) -> io::Result<()>;
}

/// 系统 git：PATH 上的 `git`（与检查点扩展一致），GIT_DIR 指向影子仓库，去掉继承的 GIT_* 变量
struct GitCli;

/// 去掉继承的全部 `GIT_*` 环境变量（`GIT_OBJECT_DIRECTORY`、`GIT_INDEX_FILE` 等仓库定位变量会让命令落到别的仓库），
/// 再指定 `GIT_DIR` 与不读系统配置、不弹凭据提示
fn git_env(cmd: &mut Command, repo: &Path) {
    for (k, _) in std::env::vars_os() {
        if k.to_string_lossy().to_ascii_uppercase().starts_with("GIT_") {
            cmd.env_remove(k);
        }
    }
    cmd.env("GIT_DIR", repo)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_TERMINAL_PROMPT", "0");
}

impl GitRunner for GitCli {
    fn run(&self, repo: &Path, args: &[&str]) -> io::Result<()> {
        let mut cmd = Command::new("git");
        for c in GIT_CONFIG {
            cmd.arg("-c").arg(c);
        }
        cmd.args(args)
            .current_dir(repo)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        git_env(&mut cmd, repo);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            use windows_sys::Win32::System::Threading::{
                BELOW_NORMAL_PRIORITY_CLASS, CREATE_NO_WINDOW,
            };
            cmd.creation_flags(CREATE_NO_WINDOW | BELOW_NORMAL_PRIORITY_CLASS);
        }
        let mut child = cmd.spawn()?;
        let deadline = Instant::now() + GIT_TIMEOUT;
        loop {
            if let Some(status) = child.try_wait()? {
                return if status.success() {
                    Ok(())
                } else {
                    Err(io::Error::other(format!("git {}：{status}", args[0])))
                };
            }
            if Instant::now() >= deadline {
                let _ = child.kill();
                let _ = child.wait();
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    format!("git {} 超时", args[0]),
                ));
            }
            thread::sleep(Duration::from_millis(200));
        }
    }
}

/// 例行维护一个仓库：空闲、无进行中的 git 锁、距上次超过 [`GC_INTERVAL`] 时 `git gc --auto`
/// （松散对象或包太多才真正打包，并按宽限期删除不可达对象）。返回是否执行了。
fn gc_repo(git: &dyn GitRunner, repo: &Path, now: SystemTime) -> bool {
    if !is_bare_repo(repo) || recently_modified(&repo.join(GC_STAMP), GC_INTERVAL, now) {
        return false;
    }
    if !repo_idle(repo, REPO_IDLE, now) {
        return false;
    }
    let Some(_guard) = MaintenanceGuard::acquire(repo, now) else {
        return false;
    };
    let prune = format!("gc.pruneExpire={PRUNE_GRACE}");
    match git.run(repo, &["-c", &prune, "gc", "--auto", "--quiet"]) {
        Ok(()) => {
            if let Err(e) = fs::write(repo.join(GC_STAMP), b"") {
                eprintln!("[maintenance] 写入 {} 失败：{e}", repo.display());
            }
            true
        }
        Err(e) => {
            eprintln!("[maintenance] {} 维护失败：{e}", repo.display());
            false
        }
    }
}

/// 删除会话后清理一个仓库：`git prune --expire=<宽限期>`。有进行中的锁或其他维护时跳过（留给例行 gc）
fn prune_repo(git: &dyn GitRunner, repo: &Path) -> bool {
    if !is_bare_repo(repo) {
        return false;
    }
    let Some(_guard) = MaintenanceGuard::acquire(repo, SystemTime::now()) else {
        return false;
    };
    let expire = format!("--expire={PRUNE_GRACE}");
    match git.run(repo, &["prune", &expire]) {
        Ok(()) => true,
        Err(e) => {
            eprintln!("[maintenance] {} 清理不可达对象失败：{e}", repo.display());
            false
        }
    }
}

fn is_bare_repo(repo: &Path) -> bool {
    repo.join("HEAD").is_file() && repo.join("objects").is_dir()
}

fn recently_modified(path: &Path, within: Duration, now: SystemTime) -> bool {
    fs::metadata(path)
        .and_then(|m| m.modified())
        .is_ok_and(|t| now.duration_since(t).unwrap_or_default() < within)
}

/// 仓库空闲：最近 `idle` 内没有会话索引（`primus-index/*`）写入
fn repo_idle(repo: &Path, idle: Duration, now: SystemTime) -> bool {
    let Ok(entries) = fs::read_dir(repo.join("primus-index")) else {
        return true;
    };
    !entries
        .flatten()
        .any(|e| recently_modified(&e.path(), idle, now))
}

/// 仓库里有进行中的 git 锁文件（顶层、会话索引 `primus-index/` 与 `refs/` 下的 `*.lock`；
/// 会话索引由 `GIT_INDEX_FILE` 指向 `primus-index/<会话>`，git 写它时创建 `primus-index/<会话>.lock`）
fn has_git_lock(repo: &Path) -> bool {
    fn walk(dir: &Path, depth: usize) -> bool {
        let Ok(entries) = fs::read_dir(dir) else {
            return false;
        };
        for e in entries.flatten() {
            let Ok(t) = e.file_type() else { continue };
            let name = e.file_name();
            if t.is_file() && name.to_string_lossy().ends_with(".lock") && name != MAINTENANCE_LOCK
            {
                return true;
            }
            if t.is_dir() && depth > 0 && walk(&e.path(), depth - 1) {
                return true;
            }
        }
        false
    }
    walk(repo, 0) || walk(&repo.join("primus-index"), 0) || walk(&repo.join("refs"), 8)
}

/// 一个仓库的维护权：本进程内互斥 + 跨进程锁文件；仓库里有进行中的 git 锁时拿不到
struct MaintenanceGuard {
    repo: PathBuf,
    lock: PathBuf,
}

impl MaintenanceGuard {
    fn acquire(repo: &Path, now: SystemTime) -> Option<Self> {
        let running = RUNNING.get_or_init(Default::default);
        if !running
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(repo.to_path_buf())
        {
            return None;
        }
        let release = || {
            running
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .remove(repo);
        };
        if has_git_lock(repo) {
            release();
            return None;
        }
        let lock = repo.join(MAINTENANCE_LOCK);
        let created = create_lock(&lock).or_else(|e| {
            // 残留的锁（上次异常退出）：超过 STALE_LOCK 删掉重来一次
            if e.kind() == io::ErrorKind::AlreadyExists
                && !recently_modified(&lock, STALE_LOCK, now)
            {
                let _ = fs::remove_file(&lock);
                create_lock(&lock)
            } else {
                Err(e)
            }
        });
        if created.is_err() {
            release();
            return None;
        }
        Some(Self {
            repo: repo.to_path_buf(),
            lock,
        })
    }
}

fn create_lock(path: &Path) -> io::Result<()> {
    fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map(drop)
}

impl Drop for MaintenanceGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.lock);
        if let Some(running) = RUNNING.get() {
            running
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .remove(&self.repo);
        }
    }
}

// ---- 临时目录 ----

/// 删除 `dir` 下修改时间早于 `now - max_age` 的普通文件，以及因此变空、本身也过期的子目录（`dir` 本身保留）。
/// 不跟随符号链接 / 目录联接（链接本身过期时只删链接），删不掉（正在使用）的跳过。返回删除的项数。
pub(crate) fn clean_tmp(dir: &Path, max_age: Duration, now: SystemTime) -> usize {
    let Some(cutoff) = now.checked_sub(max_age) else {
        return 0;
    };
    // 根目录同样固定住（不是链接、清理期间不被替换）
    let Ok(Some(_root)) = PinnedDir::open(dir) else {
        return 0;
    };
    let mut removed = 0;
    clean_dir(dir, cutoff, &mut removed, 0);
    removed
}

fn is_old(meta: &fs::Metadata, cutoff: SystemTime) -> bool {
    meta.modified().is_ok_and(|t| t <= cutoff)
}

/// 返回目录清理后是否已空
fn clean_dir(dir: &Path, cutoff: SystemTime, removed: &mut usize, depth: usize) -> bool {
    // 防御异常深的目录树
    if depth > 64 {
        return false;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return false;
    };
    let mut empty = true;
    for entry in entries {
        let Ok(entry) = entry else {
            empty = false;
            continue;
        };
        let path = entry.path();
        // symlink_metadata：不跟随链接；Windows 上目录联接与符号链接都报告为链接
        let Ok(meta) = fs::symlink_metadata(&path) else {
            empty = false;
            continue;
        };
        let ft = meta.file_type();
        if ft.is_dir() {
            // 进入前以不跟随链接的方式打开并固定：检查之后被换成链接 / 联接的不进入，
            // 持有期间（Windows）这个路径不能被替换，枚举与删除都落在同一个目录上
            let pin = match PinnedDir::open(&path) {
                Ok(Some(pin)) if pin.still_at(&path) => pin,
                _ => {
                    empty = false;
                    continue;
                }
            };
            let child_empty = clean_dir(&path, cutoff, removed, depth + 1);
            drop(pin);
            // 目录的修改时间在删掉子项后会更新，用清理前读到的时间判断
            if child_empty && is_old(&meta, cutoff) && fs::remove_dir(&path).is_ok() {
                *removed += 1;
            } else {
                empty = false;
            }
        } else if (ft.is_file() || ft.is_symlink()) && is_old(&meta, cutoff) {
            if remove_link_or_file(&path, ft.is_symlink()).is_ok() {
                *removed += 1;
            } else {
                empty = false;
            }
        } else {
            // 未过期的文件、命名管道 / 套接字等：保留
            empty = false;
        }
    }
    empty
}

/// 删除文件或链接本身（Windows 上指向目录的符号链接 / 目录联接要用 remove_dir 删链接）
fn remove_link_or_file(path: &Path, link: bool) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(e) if link => fs::remove_dir(path).map_err(|_| e),
        r => r,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    struct TempDir(PathBuf);
    impl TempDir {
        fn new(tag: &str) -> Self {
            let p = std::env::temp_dir().join(format!(
                "primus-maint-{tag}-{}-{:?}",
                std::process::id(),
                thread::current().id()
            ));
            let _ = fs::remove_dir_all(&p);
            fs::create_dir_all(&p).unwrap();
            Self(p)
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[derive(Default)]
    struct FakeGit {
        calls: RefCell<Vec<String>>,
        /// 执行时检查维护锁在位
        saw_lock: RefCell<bool>,
    }
    impl GitRunner for FakeGit {
        fn run(&self, repo: &Path, args: &[&str]) -> io::Result<()> {
            *self.saw_lock.borrow_mut() = repo.join(MAINTENANCE_LOCK).is_file();
            self.calls.borrow_mut().push(args.join(" "));
            Ok(())
        }
    }

    fn bare_repo(root: &Path, name: &str) -> PathBuf {
        let repo = root.join(name);
        fs::create_dir_all(repo.join("objects")).unwrap();
        fs::create_dir_all(repo.join("refs/primus/s1")).unwrap();
        fs::write(repo.join("HEAD"), b"ref: refs/heads/main\n").unwrap();
        repo
    }

    fn later(d: Duration) -> SystemTime {
        SystemTime::now() + d
    }

    #[test]
    fn gc_runs_once_per_interval_with_grace_and_lock() {
        let tmp = TempDir::new("gc");
        let repo = bare_repo(&tmp.0, "r1");
        let git = FakeGit::default();
        assert!(gc_repo(&git, &repo, SystemTime::now()));
        assert_eq!(
            *git.calls.borrow(),
            vec![format!("-c gc.pruneExpire={PRUNE_GRACE} gc --auto --quiet")]
        );
        assert!(*git.saw_lock.borrow(), "执行时持有维护锁");
        assert!(!repo.join(MAINTENANCE_LOCK).exists(), "结束后释放锁");
        // 一天内不重复
        assert!(!gc_repo(&git, &repo, SystemTime::now()));
        // 过了间隔再做
        assert!(gc_repo(
            &git,
            &repo,
            later(GC_INTERVAL + Duration::from_secs(60))
        ));
        assert_eq!(git.calls.borrow().len(), 2);
    }

    #[test]
    fn gc_skips_busy_or_non_repo() {
        let tmp = TempDir::new("busy");
        let git = FakeGit::default();
        // 不是裸仓库
        fs::create_dir_all(tmp.0.join("plain")).unwrap();
        assert!(!gc_repo(&git, &tmp.0.join("plain"), SystemTime::now()));
        // 会话索引刚写过：不空闲
        let repo = bare_repo(&tmp.0, "active");
        fs::create_dir_all(repo.join("primus-index")).unwrap();
        fs::write(repo.join("primus-index/s1"), b"idx").unwrap();
        assert!(!gc_repo(&git, &repo, SystemTime::now()));
        assert!(gc_repo(
            &git,
            &repo,
            later(REPO_IDLE + Duration::from_secs(1))
        ));
        // 进行中的 git 锁（扩展在 update-ref）
        let locked = bare_repo(&tmp.0, "locked");
        fs::write(locked.join("refs/primus/s1/head.lock"), b"").unwrap();
        assert!(!gc_repo(&git, &locked, SystemTime::now()));
        assert!(!prune_repo(&git, &locked));
        // 会话索引正在写入（primus-index/<会话>.lock）
        let indexing = bare_repo(&tmp.0, "indexing");
        fs::create_dir_all(indexing.join("primus-index")).unwrap();
        fs::write(indexing.join("primus-index/s1.lock"), b"").unwrap();
        assert!(!prune_repo(&git, &indexing));
        assert!(!gc_repo(
            &git,
            &indexing,
            later(REPO_IDLE + Duration::from_secs(1))
        ));
        // 另一个维护者持有锁
        let held = bare_repo(&tmp.0, "held");
        fs::write(held.join(MAINTENANCE_LOCK), b"").unwrap();
        assert!(!gc_repo(&git, &held, SystemTime::now()));
        assert!(held.join(MAINTENANCE_LOCK).exists(), "不删别人的锁");
        // 残留的锁（超过一小时）被接管
        assert!(gc_repo(
            &git,
            &held,
            later(STALE_LOCK + Duration::from_secs(60))
        ));
        assert_eq!(git.calls.borrow().len(), 2);
    }

    #[test]
    fn prune_after_delete_uses_grace() {
        let tmp = TempDir::new("prune");
        let repo = bare_repo(&tmp.0, "r");
        let other = bare_repo(&tmp.0, "o");
        fs::remove_dir_all(other.join("refs/primus/s1")).unwrap();
        assert_eq!(repos_with_session(&tmp.0, "s1"), vec![repo.clone()]);
        let git = FakeGit::default();
        assert!(prune_repo(&git, &repo));
        assert_eq!(
            *git.calls.borrow(),
            vec![format!("prune --expire={PRUNE_GRACE}")]
        );
        assert!(!repo.join(MAINTENANCE_LOCK).exists());
    }

    #[test]
    fn in_process_guard_is_exclusive() {
        let tmp = TempDir::new("guard");
        let repo = bare_repo(&tmp.0, "r");
        let g = MaintenanceGuard::acquire(&repo, SystemTime::now()).unwrap();
        assert!(MaintenanceGuard::acquire(&repo, SystemTime::now()).is_none());
        drop(g);
        assert!(MaintenanceGuard::acquire(&repo, SystemTime::now()).is_some());
    }

    #[test]
    fn tmp_cleanup_removes_only_old_entries() {
        let tmp = TempDir::new("tmp");
        let d = &tmp.0;
        fs::write(d.join("old.txt"), b"x").unwrap();
        fs::create_dir_all(d.join("stage/a")).unwrap();
        fs::write(d.join("stage/a/f"), b"x").unwrap();
        fs::create_dir_all(d.join("keep")).unwrap();
        fs::write(d.join("keep/old"), b"x").unwrap();
        // 现在看都是新的：什么都不删
        assert_eq!(clean_tmp(d, TMP_MAX_AGE, SystemTime::now()), 0);
        assert!(d.join("old.txt").exists());
        // 一天后：全部过期，删文件与变空的目录，根目录保留
        let removed = clean_tmp(d, TMP_MAX_AGE, later(TMP_MAX_AGE + Duration::from_secs(60)));
        assert_eq!(removed, 6);
        assert!(d.is_dir());
        assert_eq!(fs::read_dir(d).unwrap().count(), 0);
    }

    #[test]
    fn tmp_cleanup_keeps_dirs_with_fresh_files() {
        let tmp = TempDir::new("fresh");
        let d = &tmp.0;
        fs::create_dir_all(d.join("work")).unwrap();
        fs::write(d.join("work/old"), b"x").unwrap();
        thread::sleep(Duration::from_millis(1100));
        let mid = SystemTime::now();
        thread::sleep(Duration::from_millis(1100));
        fs::write(d.join("work/new"), b"x").unwrap();
        // 截止时间 = mid：old 早于它，new 晚于它
        let removed = clean_tmp(d, Duration::from_secs(1), mid + Duration::from_secs(1));
        assert_eq!(removed, 1, "只删 old");
        assert!(!d.join("work/old").exists());
        assert!(d.join("work/new").exists());
        assert!(d.join("work").is_dir(), "目录里还有新文件，保留");
    }

    /// 真实 git：过了宽限期的不可达对象被删，引用可达的与刚写入的不可达对象保留（没有 git 时跳过）
    #[test]
    fn real_git_prune_keeps_reachable_and_fresh_objects() {
        let git_ok = Command::new("git")
            .arg("--version")
            .output()
            .is_ok_and(|o| o.status.success());
        if !git_ok {
            eprintln!("没有 git，跳过");
            return;
        }
        // 不读开发者的全局配置（commit.gpgsign、init.defaultObjectFormat 等会改变结果）
        const NULL_DEVICE: &str = if cfg!(windows) { "NUL" } else { "/dev/null" };
        let tmp = TempDir::new("realgit");
        let repo = tmp.0.join("r");
        let run = |args: &[&str], input: Option<&str>| -> String {
            let mut cmd = Command::new("git");
            cmd.args(args).stdin(Stdio::piped()).stdout(Stdio::piped());
            // 与生产相同：清掉调用环境里的 GIT_OBJECT_DIRECTORY 等，再指向测试仓库
            git_env(&mut cmd, &repo);
            cmd.env("GIT_CONFIG_GLOBAL", NULL_DEVICE);
            let mut child = cmd.spawn().unwrap();
            if let Some(text) = input {
                use std::io::Write;
                child
                    .stdin
                    .take()
                    .unwrap()
                    .write_all(text.as_bytes())
                    .unwrap();
            } else {
                drop(child.stdin.take());
            }
            let out = child.wait_with_output().unwrap();
            assert!(out.status.success(), "git {args:?}");
            String::from_utf8(out.stdout).unwrap().trim().to_owned()
        };
        let mut init = Command::new("git");
        init.args(["init", "--bare", "-q"]).arg(&repo);
        git_env(&mut init, &repo);
        init.env("GIT_CONFIG_GLOBAL", NULL_DEVICE);
        assert!(init.status().unwrap().success(), "git init");
        let hash = |text: &str| run(&["hash-object", "-w", "--stdin"], Some(text));
        let kept = hash("reachable");
        let tree = run(&["mktree"], Some(&format!("100644 blob {kept}\tf\n")));
        let commit = run(
            &[
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@t",
                "commit-tree",
                &tree,
                "-m",
                "c",
            ],
            None,
        );
        run(&["update-ref", "refs/primus/s1/head", &commit], None);
        let old = hash("old unreachable");
        let fresh = hash("fresh unreachable");
        let object = |h: &str| repo.join("objects").join(&h[..2]).join(&h[2..]);
        // 把 old 的时间改到两小时前（超过宽限期）
        fs::File::options()
            .write(true)
            .open(object(&old))
            .or_else(|_| {
                // 松散对象是只读的：先放开权限
                let mut perm = fs::metadata(object(&old))?.permissions();
                #[allow(clippy::permissions_set_readonly_false)]
                perm.set_readonly(false);
                fs::set_permissions(object(&old), perm)?;
                fs::File::options().write(true).open(object(&old))
            })
            .unwrap()
            .set_modified(SystemTime::now() - Duration::from_secs(7200))
            .unwrap();
        assert!(prune_repo(&GitCli, &repo));
        assert!(object(&kept).exists(), "可达对象保留");
        assert!(object(&fresh).exists(), "宽限期内的不可达对象保留");
        assert!(!object(&old).exists(), "过期的不可达对象删掉");
    }

    #[cfg(unix)]
    #[test]
    fn tmp_cleanup_does_not_follow_symlinks() {
        let tmp = TempDir::new("link");
        let outside = TempDir::new("outside");
        fs::write(outside.0.join("precious"), b"x").unwrap();
        std::os::unix::fs::symlink(&outside.0, tmp.0.join("link")).unwrap();
        clean_tmp(
            &tmp.0,
            TMP_MAX_AGE,
            later(TMP_MAX_AGE + Duration::from_secs(60)),
        );
        assert!(
            outside.0.join("precious").exists(),
            "不跟随链接删外面的文件"
        );
        assert!(!tmp.0.join("link").exists(), "过期的链接本身删掉");
    }

    /// 检查之后目录被换成指向外部的链接：固定住的目录能发现（Unix 复核设备号与 inode），清理不进入
    #[cfg(unix)]
    #[test]
    fn pinned_dir_detects_replacement_with_link() {
        let tmp = TempDir::new("pin");
        let outside = TempDir::new("pin-outside");
        let dir = tmp.0.join("work");
        fs::create_dir_all(&dir).unwrap();
        let pin = PinnedDir::open(&dir).unwrap().expect("真实目录可以固定");
        assert!(pin.still_at(&dir));
        fs::rename(&dir, tmp.0.join("moved")).unwrap();
        std::os::unix::fs::symlink(&outside.0, &dir).unwrap();
        assert!(!pin.still_at(&dir), "换成链接后不再是同一个目录");
        assert!(PinnedDir::open(&dir).unwrap().is_none(), "链接不能固定");
        drop(pin);
        // 根目录本身是链接时整个清理跳过
        fs::write(outside.0.join("precious"), b"x").unwrap();
        assert_eq!(
            clean_tmp(
                &dir,
                TMP_MAX_AGE,
                later(TMP_MAX_AGE + Duration::from_secs(60))
            ),
            0
        );
        assert!(outside.0.join("precious").exists());
    }

    /// Windows：固定期间目录不能被重命名（因而也不能被换成目录联接）
    #[cfg(windows)]
    #[test]
    fn pinned_dir_cannot_be_renamed_while_held() {
        let tmp = TempDir::new("pin");
        let dir = tmp.0.join("work");
        fs::create_dir_all(&dir).unwrap();
        let pin = PinnedDir::open(&dir).unwrap().expect("真实目录可以固定");
        assert!(fs::rename(&dir, tmp.0.join("moved")).is_err());
        // 固定期间仍能按路径枚举、删除其中的文件与子目录（清理就是这么做的）
        fs::write(dir.join("f"), b"x").unwrap();
        fs::create_dir(dir.join("d")).unwrap();
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 2);
        fs::remove_file(dir.join("f")).unwrap();
        fs::remove_dir(dir.join("d")).unwrap();
        drop(pin);
        fs::rename(&dir, tmp.0.join("moved")).unwrap();
    }
}
