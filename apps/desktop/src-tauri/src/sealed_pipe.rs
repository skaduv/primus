//! 薄壳向密封 Agent Core 一次性交付 32 字节主密钥的单实例 PID 校验管道（ADR 0028 M4）。
//!
//! 平台相关的套接字/命名管道与对端 PID / 子进程句柄核验全部委托给 [`crate::platform::sealed_pipe`]（约束 C3），
//! 本模块维护平台无关的单次槽位状态机、随机令牌生成与生命周期自动清理。

use std::io;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use ring::rand::{SecureRandom, SystemRandom};

use crate::platform::sealed_pipe::{self, VerifiedChildProcess};

pub(crate) const PIPE_TIMEOUT: Duration = Duration::from_secs(15);
pub(crate) const ARM_WAIT_TIMEOUT: Duration = Duration::from_secs(5);

pub(crate) struct ZeroizingKey([u8; 32]);

impl ZeroizingKey {
    pub(crate) fn new(bytes: [u8; 32]) -> Self {
        Self(bytes)
    }

    pub(crate) fn clone_key(&self) -> Self {
        Self(self.0)
    }

    pub(crate) fn as_bytes(&self) -> &[u8; 32] {
        &self.0
    }
}

impl Drop for ZeroizingKey {
    fn drop(&mut self) {
        for b in &mut self.0 {
            // SAFETY: b 指向本结构独占的有效字节
            unsafe { std::ptr::write_volatile(b, 0) };
        }
        std::sync::atomic::compiler_fence(Ordering::SeqCst);
    }
}

enum ArmState {
    Pending,
    Armed {
        pid: u32,
        verified_child: Option<VerifiedChildProcess>,
    },
    Cancelled,
}

pub(crate) struct PipeSlot {
    state: Mutex<ArmState>,
    cond: Condvar,
    cancelled: AtomicBool,
    created_at: Instant,
    created_mark: u64,
}

impl PipeSlot {
    fn new() -> Self {
        Self {
            state: Mutex::new(ArmState::Pending),
            cond: Condvar::new(),
            cancelled: AtomicBool::new(false),
            created_at: Instant::now(),
            created_mark: sealed_pipe::now_creation_mark(),
        }
    }

    pub(crate) fn created_mark(&self) -> u64 {
        self.created_mark
    }

    pub(crate) fn is_expired(&self) -> bool {
        self.created_at.elapsed() >= PIPE_TIMEOUT
    }

    pub(crate) fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }

    fn arm_direct(&self, pid: u32) -> bool {
        let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if matches!(*g, ArmState::Pending) {
            *g = ArmState::Armed {
                pid,
                verified_child: None,
            };
            self.cond.notify_all();
            true
        } else {
            false
        }
    }

    fn arm_verified(&self, verified: VerifiedChildProcess) -> bool {
        let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if matches!(*g, ArmState::Pending) {
            let pid = verified.pid();
            *g = ArmState::Armed {
                pid,
                verified_child: Some(verified),
            };
            self.cond.notify_all();
            true
        } else {
            false
        }
    }

    pub(crate) fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
        let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if matches!(*g, ArmState::Pending) {
            *g = ArmState::Cancelled;
            self.cond.notify_all();
        }
    }

    pub(crate) fn wait_pid(&self, timeout: Duration) -> Option<u32> {
        let deadline = Instant::now() + timeout;
        let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            match *g {
                ArmState::Armed { pid, .. } => return Some(pid),
                ArmState::Cancelled => return None,
                ArmState::Pending => {
                    let rem = deadline.saturating_duration_since(Instant::now());
                    if rem.is_zero() {
                        return None;
                    }
                    let (next, _) = self
                        .cond
                        .wait_timeout(g, rem)
                        .unwrap_or_else(|e| e.into_inner());
                    g = next;
                }
            }
        }
    }

    /// 若绑定了操作系统子进程句柄，则额外核验对端仍是同一存活子进程实例。
    pub(crate) fn verify_peer(&self, peer_pid: u32) -> bool {
        let g = self.state.lock().unwrap_or_else(|e| e.into_inner());
        match &*g {
            ArmState::Armed {
                pid,
                verified_child: Some(v),
            } => *pid == peer_pid && v.still_matches(peer_pid),
            ArmState::Armed {
                pid,
                verified_child: None,
            } => *pid == peer_pid,
            _ => false,
        }
    }
}

/// 供 `Supervisor` 与内部子 Agent 密封管道桥持有的一次性密钥下发管道句柄；
/// 未调用 `arm` 即被 `Drop` 时自动取消并清理底层资源。
pub(crate) struct SealedKeyPipe {
    pipe_name: String,
    slot: Arc<PipeSlot>,
    armed: bool,
}

impl SealedKeyPipe {
    /// 创建单次密钥下发管道；Unix 套接字落在 `tmp_dir`（`DataPaths::tmp_dir()`，满足约束 C2）。
    pub(crate) fn create(key: [u8; 32], tmp_dir: &Path) -> io::Result<Self> {
        Self::create_with_key(ZeroizingKey::new(key), tmp_dir)
    }

    /// 以受保护的 [`ZeroizingKey`] 创建单次密钥下发管道（避免调用栈残留裸字节副本）。
    pub(crate) fn create_with_key(key: ZeroizingKey, tmp_dir: &Path) -> io::Result<Self> {
        let slot = Arc::new(PipeSlot::new());
        let token = random_hex_16()?;
        let pipe_name = sealed_pipe::spawn_server(key, Arc::clone(&slot), tmp_dir, &token)?;
        Ok(Self {
            pipe_name,
            slot,
            armed: false,
        })
    }

    pub(crate) fn pipe_name(&self) -> &str {
        &self.pipe_name
    }

    pub(crate) fn is_expired(&self) -> bool {
        self.slot.is_expired()
    }

    /// `Supervisor` 直接拉起子进程后绑定其 PID（`child.id()` 来自本进程刚创建的句柄）。
    pub(crate) fn arm(mut self, child_pid: u32) {
        self.armed = true;
        let _ = self.slot.arm_direct(child_pid);
    }

    /// 供本地回环内部 IPC 为父 Core 拉起的子 Agent 绑定管道：先打开并核验子进程内核句柄，再放行读取。
    pub(crate) fn arm_verified_child(
        mut self,
        child_pid: u32,
        expected_parent_pid: u32,
        expected_exe: Option<&Path>,
    ) -> Result<(), String> {
        let verified = VerifiedChildProcess::open_verified(
            child_pid,
            expected_parent_pid,
            expected_exe,
            self.slot.created_mark(),
        )?;
        if !self.slot.arm_verified(verified) {
            return Err("密钥管道槽位状态无效".to_owned());
        }
        self.armed = true;
        Ok(())
    }
}

impl Drop for SealedKeyPipe {
    fn drop(&mut self) {
        if !self.armed {
            self.slot.cancel();
        }
    }
}

fn random_hex_16() -> io::Result<String> {
    let rng = SystemRandom::new();
    let mut bytes = [0u8; 16];
    rng.fill(&mut bytes)
        .map_err(|_| io::Error::other("生成随机密钥管道名失败"))?;
    let mut out = String::with_capacity(32);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_sock_dir(tag: &str) -> std::path::PathBuf {
        let token = random_hex_16().unwrap();
        let dir = std::env::temp_dir().join(format!("pck-{tag}-{}", &token[..8]));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn delivers_once_to_armed_pid_and_survives_mismatch_probe() {
        let dir = temp_sock_dir("ok");
        let key = [0x5Au8; 32];
        let pipe = SealedKeyPipe::create(key, &dir).unwrap();
        let name = pipe.pipe_name().to_owned();
        #[cfg(unix)]
        assert!(Path::new(&name).starts_with(&dir));
        pipe.arm(std::process::id());
        assert_eq!(sealed_pipe::test_connect_and_read(&name).unwrap(), key);

        // 单次交付后管道立即销毁
        std::thread::sleep(Duration::from_millis(30));
        assert!(sealed_pipe::test_connect_and_read(&name).is_err());

        // PID 不匹配连接被拒绝，且不会把管道提前销毁（后续超时或 drop 清理）
        let pipe2 = SealedKeyPipe::create(key, &dir).unwrap();
        let name2 = pipe2.pipe_name().to_owned();
        let slot2 = Arc::clone(&pipe2.slot);
        pipe2.arm(std::process::id().wrapping_add(123_456));
        assert!(sealed_pipe::test_connect_and_read(&name2).is_err());
        assert!(sealed_pipe::test_connect_and_read(&name2).is_err());
        slot2.cancel();

        // 未 arm 直接 drop 自动取消并清理
        let pipe3 = SealedKeyPipe::create(key, &dir).unwrap();
        let name3 = pipe3.pipe_name().to_owned();
        drop(pipe3);
        std::thread::sleep(Duration::from_millis(50));
        #[cfg(unix)]
        assert!(!Path::new(&name3).exists());
        #[cfg(windows)]
        assert!(sealed_pipe::test_connect_and_read(&name3).is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn rejects_overlong_unix_socket_path_before_bind() {
        let long_dir = std::env::temp_dir().join("primus-".repeat(20));
        let err = SealedKeyPipe::create([0x11u8; 32], &long_dir)
            .err()
            .expect("overlong socket path must fail");
        assert_eq!(err.kind(), io::ErrorKind::InvalidInput);
    }
}
