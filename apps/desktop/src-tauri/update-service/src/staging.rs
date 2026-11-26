//! 暂存目录（`%ProgramData%\Primus\Update`）内的文件名规则与残留清理（与平台无关，便于跨平台单测）。
//!
//! 每次安装为安装包与安装进程副本分配独立文件名（`package-<pid>-<ms>-<seq>.msi`、`worker-<pid>-<ms>-<seq>.exe`），
//! 与互斥锁文件 [`LOCK_FILE`] 分离：杀毒软件扫描旧文件、只读属性或上次安装进程退出瞬间的句柄延迟不会误判为“正在安装”，
//! 也不会阻塞新一次安装。

use std::fs;
use std::io;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

/// 跨进程安装互斥锁文件（服务独占打开并继承给安装进程，安装进程在重开 Primus 前释放）。
pub const LOCK_FILE: &str = "worker.lock";
/// 旧版使用的固定暂存文件名（清理残留与兼容校验仍识别它们）。
pub const LEGACY_PACKAGE_FILE: &str = "package.msi";
pub const LEGACY_WORKER_FILE: &str = "PrimusUpdateWorker.exe";
pub const LOG_FILE: &str = "service.log";
pub const MSI_LOG_FILE: &str = "msiexec.log";

const PACKAGE_PREFIX: &str = "package-";
const PACKAGE_EXT: &str = ".msi";
const WORKER_PREFIX: &str = "worker-";
const WORKER_EXT: &str = ".exe";
const MAX_STAGED_NAME_LEN: usize = 64;

static NEXT_SEQ: AtomicU64 = AtomicU64::new(1);

fn now_millis() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

/// 生成本次安装的唯一安装包文件名（位于暂存目录内）。
pub fn next_package_name(pid: u32) -> String {
    let seq = NEXT_SEQ.fetch_add(1, Ordering::Relaxed);
    format_package_name(pid, now_millis(), seq)
}

/// 生成本次安装的唯一安装进程副本文件名（位于暂存目录内）。
pub fn next_worker_name(pid: u32) -> String {
    let seq = NEXT_SEQ.fetch_add(1, Ordering::Relaxed);
    format_worker_name(pid, now_millis(), seq)
}

pub fn format_package_name(pid: u32, millis: u128, seq: u64) -> String {
    format!("{PACKAGE_PREFIX}{pid}-{millis}-{seq}{PACKAGE_EXT}")
}

pub fn format_worker_name(pid: u32, millis: u128, seq: u64) -> String {
    format!("{WORKER_PREFIX}{pid}-{millis}-{seq}{WORKER_EXT}")
}

/// 校验传给 `--worker` 的暂存安装包文件名：只能是暂存目录内的纯文件名（`package.msi` 或
/// `package-<数字与连字符>.msi`），拒绝路径分隔符、相对段、备用数据流与特殊字符。
pub fn is_valid_package_name(name: &str) -> bool {
    if name == LEGACY_PACKAGE_FILE {
        return true;
    }
    if name.len() > MAX_STAGED_NAME_LEN {
        return false;
    }
    let Some(stem) = name
        .strip_prefix(PACKAGE_PREFIX)
        .and_then(|s| s.strip_suffix(PACKAGE_EXT))
    else {
        return false;
    };
    is_numeric_dash_token(stem)
}

fn is_numeric_dash_token(stem: &str) -> bool {
    !stem.is_empty()
        && !stem.starts_with('-')
        && !stem.ends_with('-')
        && !stem.contains("--")
        && stem.bytes().all(|b| b.is_ascii_digit() || b == b'-')
}

/// 暂存目录里可以被清理的残留文件：旧版固定名与新版按次生成的暂存安装包 / 安装进程副本。
/// 不包含 [`LOCK_FILE`]、[`LOG_FILE`]、[`MSI_LOG_FILE`] 与其他无关文件。
pub fn is_stale_staging_file(name: &str) -> bool {
    if name.eq_ignore_ascii_case(LEGACY_PACKAGE_FILE)
        || name.eq_ignore_ascii_case(LEGACY_WORKER_FILE)
    {
        return true;
    }
    let lower = name.to_ascii_lowercase();
    if let Some(stem) = lower
        .strip_prefix(PACKAGE_PREFIX)
        .and_then(|s| s.strip_suffix(PACKAGE_EXT))
    {
        return is_numeric_dash_token(stem);
    }
    if let Some(stem) = lower
        .strip_prefix(WORKER_PREFIX)
        .and_then(|s| s.strip_suffix(WORKER_EXT))
    {
        return is_numeric_dash_token(stem);
    }
    false
}

/// 清除文件的只读位（Windows 上文件带只读属性会导致 `remove_file` / 写打开失败）。失败忽略。
pub fn clear_readonly(path: &Path) {
    if let Ok(meta) = fs::metadata(path) {
        let mut perms = meta.permissions();
        if perms.readonly() {
            #[allow(clippy::permissions_set_readonly_false)]
            perms.set_readonly(false);
            let _ = fs::set_permissions(path, perms);
        }
    }
}

/// 尽力删除一个文件：若因只读属性等原因失败，尝试去掉只读位后再删一次。
/// 返回 `true` 表示文件已删除或原本就不存在；被其他进程（如杀软扫描）占用时返回 `false`。
pub fn remove_file_best_effort(path: &Path) -> bool {
    match fs::remove_file(path) {
        Ok(()) => true,
        Err(e) if e.kind() == io::ErrorKind::NotFound => true,
        Err(_) => {
            clear_readonly(path);
            match fs::remove_file(path) {
                Ok(()) => true,
                Err(e) if e.kind() == io::ErrorKind::NotFound => true,
                Err(_) => false,
            }
        }
    }
}

/// 清理暂存目录中残留的暂存安装包与安装进程副本（仅删除普通文件，不跟随符号链接，单个文件被占用时跳过）。
/// 返回本次成功删除的文件数。
pub fn cleanup_stale(dir: &Path) -> usize {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    let mut removed = 0;
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if !file_type.is_file() {
            continue;
        }
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        if is_stale_staging_file(name) && remove_file_best_effort(&entry.path()) {
            removed += 1;
        }
    }
    removed
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            let seq = NEXT_SEQ.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "primus-update-staging-test-{}-{}-{seq}",
                std::process::id(),
                now_millis()
            ));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            if let Ok(entries) = fs::read_dir(&self.0) {
                for entry in entries.flatten() {
                    clear_readonly(&entry.path());
                }
            }
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn unique_names_are_valid_and_distinct() {
        let a = next_package_name(42);
        let b = next_package_name(42);
        assert_ne!(a, b);
        assert!(is_valid_package_name(&a));
        assert!(is_valid_package_name(&b));
        assert!(is_stale_staging_file(&a));

        let w1 = next_worker_name(42);
        let w2 = next_worker_name(42);
        assert_ne!(w1, w2);
        assert!(is_stale_staging_file(&w1));
        assert!(is_stale_staging_file(&w2));
    }

    #[test]
    fn validates_package_names_strictly() {
        assert!(is_valid_package_name("package.msi"));
        assert!(is_valid_package_name("package-123-1700000000000-1.msi"));
        assert!(is_valid_package_name("package-1.msi"));

        for bad in [
            "",
            "package-.msi",
            "package--1.msi",
            "package-1-.msi",
            "package-abc.msi",
            "package-1.exe",
            "package-1.MSI",
            "../package-1.msi",
            r"..\package-1.msi",
            r"a\package-1.msi",
            "package-1.msi:ads",
            "worker-1-2-3.exe",
            "worker.lock",
            &format!("package-{}.msi", "1".repeat(60)),
        ] {
            assert!(!is_valid_package_name(bad), "should reject {bad:?}");
        }
    }

    #[test]
    fn identifies_stale_files_without_touching_locks_or_logs() {
        for stale in [
            "package.msi",
            "PACKAGE.MSI",
            "PrimusUpdateWorker.exe",
            "primusupdateworker.exe",
            "package-100-1700000000000-1.msi",
            "worker-100-1700000000000-2.exe",
        ] {
            assert!(is_stale_staging_file(stale), "should match {stale:?}");
        }
        for keep in [
            LOCK_FILE,
            LOG_FILE,
            MSI_LOG_FILE,
            "package-evil.msi",
            "worker-evil.exe",
            "notes.txt",
        ] {
            assert!(!is_stale_staging_file(keep), "should keep {keep:?}");
        }
    }

    #[test]
    fn cleanup_stale_removes_legacy_unique_and_readonly_files() {
        let dir = TempDir::new();
        let legacy_pkg = dir.0.join(LEGACY_PACKAGE_FILE);
        let legacy_worker = dir.0.join(LEGACY_WORKER_FILE);
        let unique_pkg = dir.0.join(format_package_name(12, 34, 5));
        let unique_worker = dir.0.join(format_worker_name(12, 34, 6));
        let lock = dir.0.join(LOCK_FILE);
        let log = dir.0.join(LOG_FILE);
        let msi_log = dir.0.join(MSI_LOG_FILE);
        let other = dir.0.join("keep.txt");
        let subdir = dir.0.join("package-1-2-3.msi");

        for p in [
            &legacy_pkg,
            &legacy_worker,
            &unique_pkg,
            &unique_worker,
            &lock,
            &log,
            &msi_log,
            &other,
        ] {
            fs::write(p, b"test").unwrap();
        }
        fs::create_dir(&subdir).unwrap();

        // 模拟带只读属性的残留安装包
        let mut perms = fs::metadata(&unique_pkg).unwrap().permissions();
        perms.set_readonly(true);
        fs::set_permissions(&unique_pkg, perms).unwrap();

        assert_eq!(cleanup_stale(&dir.0), 4);
        assert!(!legacy_pkg.exists());
        assert!(!legacy_worker.exists());
        assert!(!unique_pkg.exists());
        assert!(!unique_worker.exists());

        // 锁、日志、无关文件与同名子目录均保留
        assert!(lock.exists());
        assert!(log.exists());
        assert!(msi_log.exists());
        assert!(other.exists());
        assert!(subdir.is_dir());
    }
}
