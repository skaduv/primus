//! 薄壳向密封 Agent Core 一次性交付 32 字节主密钥的单实例 PID 校验管道（ADR 0028 M4）。
//!
//! - Windows：单实例命名管道 `\\.\pipe\primus-ck-<random>`（`FILE_FLAG_FIRST_PIPE_INSTANCE`、
//!   `nMaxInstances = 1`、`PIPE_REJECT_REMOTE_CLIENTS`、仅当前用户 SID 与 SYSTEM 可访问的显式 DACL），
//!   服务端校验 `GetNamedPipeClientProcessId == child_pid` 后写出 32 字节并立即断开销毁；
//! - Unix/Linux：0600 权限私有 Unix Domain Socket，校验 `SO_PEERCRED.pid == child_pid` 后写出 32 字节并删除文件；
//! - 零竞态：在 `Command::spawn()` 前即创建并开始监听，spawn 成功后调用 [`SealedKeyPipe::arm`] 写入子进程 PID；
//!   若 spawn 或 Job 绑定失败，`Drop` 自动取消并清理管道。

use std::io;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use ring::rand::{SecureRandom, SystemRandom};

const PIPE_TIMEOUT: Duration = Duration::from_secs(15);
const ARM_WAIT_TIMEOUT: Duration = Duration::from_secs(5);

struct ZeroizingKey([u8; 32]);

impl Drop for ZeroizingKey {
    fn drop(&mut self) {
        for b in &mut self.0 {
            // SAFETY: b 指向本结构独占的有效字节
            unsafe { std::ptr::write_volatile(b, 0) };
        }
        std::sync::atomic::compiler_fence(Ordering::SeqCst);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ArmState {
    Pending,
    Armed(u32),
    Cancelled,
}

struct PipeSlot {
    state: Mutex<ArmState>,
    cond: Condvar,
    cancelled: AtomicBool,
}

impl PipeSlot {
    fn new() -> Self {
        Self {
            state: Mutex::new(ArmState::Pending),
            cond: Condvar::new(),
            cancelled: AtomicBool::new(false),
        }
    }

    fn arm(&self, pid: u32) {
        let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if *g == ArmState::Pending {
            *g = ArmState::Armed(pid);
            self.cond.notify_all();
        }
    }

    fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
        let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if *g == ArmState::Pending {
            *g = ArmState::Cancelled;
            self.cond.notify_all();
        }
    }

    fn wait_pid(&self, timeout: Duration) -> Option<u32> {
        let deadline = Instant::now() + timeout;
        let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            match *g {
                ArmState::Armed(pid) => return Some(pid),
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
}

/// 供 `Supervisor` 持有的一次性密钥下发管道句柄；未调用 `arm` 即被 `Drop` 时自动取消。
pub(crate) struct SealedKeyPipe {
    pipe_name: String,
    slot: Arc<PipeSlot>,
    armed: bool,
}

impl SealedKeyPipe {
    pub(crate) fn create(key: [u8; 32]) -> io::Result<Self> {
        let slot = Arc::new(PipeSlot::new());
        let pipe_name = spawn_server(ZeroizingKey(key), Arc::clone(&slot))?;
        Ok(Self {
            pipe_name,
            slot,
            armed: false,
        })
    }

    pub(crate) fn pipe_name(&self) -> &str {
        &self.pipe_name
    }

    /// 子进程创建成功后绑定其 PID，允许其一次性读取 32 字节主密钥。
    pub(crate) fn arm(mut self, child_pid: u32) {
        self.armed = true;
        self.slot.arm(child_pid);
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

#[cfg(unix)]
fn spawn_server(key: ZeroizingKey, slot: Arc<PipeSlot>) -> io::Result<String> {
    use std::io::Write;
    use std::os::fd::AsRawFd;
    use std::os::unix::fs::PermissionsExt;
    use std::os::unix::net::UnixListener;

    let token = random_hex_16()?;
    let sock_path = std::env::temp_dir().join(format!("primus-ck-{token}.sock"));
    let _ = std::fs::remove_file(&sock_path);
    let listener = UnixListener::bind(&sock_path)?;
    let _ = std::fs::set_permissions(&sock_path, std::fs::Permissions::from_mode(0o600));
    listener.set_nonblocking(true)?;

    let pipe_name = sock_path.to_string_lossy().into_owned();
    std::thread::spawn(move || {
        let deadline = Instant::now() + PIPE_TIMEOUT;
        loop {
            if slot.cancelled.load(Ordering::Acquire) || Instant::now() >= deadline {
                break;
            }
            match listener.accept() {
                Ok((mut stream, _)) => {
                    let peer_pid = unix_peer_pid(stream.as_raw_fd());
                    let expected = slot.wait_pid(ARM_WAIT_TIMEOUT);
                    if let (Some(actual), Some(want)) = (peer_pid, expected)
                        && actual == want
                    {
                        let _ = stream.write_all(&key.0);
                        let _ = stream.flush();
                    }
                    break;
                }
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(_) => break,
            }
        }
        drop(listener);
        let _ = std::fs::remove_file(&sock_path);
        drop(key);
    });

    Ok(pipe_name)
}

#[cfg(target_os = "linux")]
fn unix_peer_pid(fd: std::os::fd::RawFd) -> Option<u32> {
    // SAFETY: 标准 Linux getsockopt(SOL_SOCKET, SO_PEERCRED) 获取对端进程凭证
    unsafe {
        let mut cred: libc::ucred = std::mem::zeroed();
        let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
        let rc = libc::getsockopt(
            fd,
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            (&mut cred as *mut libc::ucred).cast(),
            &mut len,
        );
        if rc == 0 && cred.pid > 0 {
            Some(cred.pid as u32)
        } else {
            None
        }
    }
}

#[cfg(all(unix, not(target_os = "linux")))]
fn unix_peer_pid(fd: std::os::fd::RawFd) -> Option<u32> {
    #[cfg(target_os = "macos")]
    unsafe {
        let mut pid: libc::pid_t = 0;
        let mut len = std::mem::size_of::<libc::pid_t>() as libc::socklen_t;
        let rc = libc::getsockopt(
            fd,
            libc::SOL_LOCAL,
            libc::LOCAL_PEERPID,
            (&mut pid as *mut libc::pid_t).cast(),
            &mut len,
        );
        if rc == 0 && pid > 0 {
            Some(pid as u32)
        } else {
            None
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = fd;
        None
    }
}

#[cfg(windows)]
fn to_wide_null(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(windows)]
fn spawn_server(key: ZeroizingKey, slot: Arc<PipeSlot>) -> io::Result<String> {
    use windows_sys::Win32::Foundation::{
        CloseHandle, ERROR_IO_PENDING, ERROR_PIPE_CONNECTED, GetLastError, INVALID_HANDLE_VALUE,
        LocalFree, WAIT_OBJECT_0,
    };
    use windows_sys::Win32::Security::Authorization::{
        ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
    };
    use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_FLAG_OVERLAPPED, FlushFileBuffers,
        PIPE_ACCESS_OUTBOUND, WriteFile,
    };
    use windows_sys::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};
    use windows_sys::Win32::System::Pipes::{
        ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, GetNamedPipeClientProcessId,
        PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_WAIT,
    };
    use windows_sys::Win32::System::Threading::{CreateEventW, WaitForSingleObject};

    let token = random_hex_16()?;
    let pipe_name = format!(r"\\.\pipe\primus-ck-{token}");
    let wide_name = to_wide_null(&pipe_name);
    let sid = crate::platform::current_user_id()
        .map_err(|e| io::Error::other(format!("无法读取当前用户 SID：{e}")))?;
    let sddl = to_wide_null(&format!("D:P(A;;GA;;;{sid})(A;;GA;;;SY)"));

    let handle_raw: usize = unsafe {
        let mut sd = std::ptr::null_mut();
        if ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.as_ptr(),
            SDDL_REVISION_1,
            &mut sd,
            std::ptr::null_mut(),
        ) == 0
        {
            return Err(io::Error::last_os_error());
        }
        let sa = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: sd,
            bInheritHandle: 0,
        };
        let h = CreateNamedPipeW(
            wide_name.as_ptr(),
            PIPE_ACCESS_OUTBOUND | FILE_FLAG_FIRST_PIPE_INSTANCE | FILE_FLAG_OVERLAPPED,
            PIPE_TYPE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
            1,
            64,
            64,
            PIPE_TIMEOUT.as_millis() as u32,
            &sa,
        );
        LocalFree(sd);
        if h == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        h as usize
    };

    std::thread::spawn(move || {
        unsafe {
            let handle = handle_raw as *mut std::ffi::c_void;
            let ev = CreateEventW(std::ptr::null(), 1, 0, std::ptr::null());
            let mut connected = false;
            if !ev.is_null() {
                let mut ov: OVERLAPPED = std::mem::zeroed();
                ov.hEvent = ev;
                let rc = ConnectNamedPipe(handle, &mut ov);
                if rc != 0 {
                    connected = true;
                } else {
                    let err = GetLastError();
                    if err == ERROR_PIPE_CONNECTED {
                        connected = true;
                    } else if err == ERROR_IO_PENDING {
                        let deadline = Instant::now() + PIPE_TIMEOUT;
                        loop {
                            if slot.cancelled.load(Ordering::Acquire) || Instant::now() >= deadline
                            {
                                CancelIoEx(handle, &ov);
                                let mut dummy = 0u32;
                                let _ = GetOverlappedResult(handle, &ov, &mut dummy, 1);
                                break;
                            }
                            let w = WaitForSingleObject(ev, 50);
                            if w == WAIT_OBJECT_0 {
                                let mut dummy = 0u32;
                                if GetOverlappedResult(handle, &ov, &mut dummy, 0) != 0 {
                                    connected = true;
                                }
                                break;
                            }
                        }
                    }
                }
                CloseHandle(ev);
            }

            if connected {
                let mut client_pid = 0u32;
                let pid_ok = GetNamedPipeClientProcessId(handle, &mut client_pid) != 0;
                let expected = slot.wait_pid(ARM_WAIT_TIMEOUT);
                if pid_ok && expected == Some(client_pid) {
                    let wev = CreateEventW(std::ptr::null(), 1, 0, std::ptr::null());
                    if !wev.is_null() {
                        let mut wov: OVERLAPPED = std::mem::zeroed();
                        wov.hEvent = wev;
                        let mut written = 0u32;
                        let wr = WriteFile(
                            handle,
                            key.0.as_ptr(),
                            key.0.len() as u32,
                            &mut written,
                            &mut wov,
                        );
                        if wr == 0 && GetLastError() == ERROR_IO_PENDING {
                            if WaitForSingleObject(wev, 5_000) != WAIT_OBJECT_0 {
                                CancelIoEx(handle, &wov);
                            }
                            let _ = GetOverlappedResult(handle, &wov, &mut written, 1);
                        }
                        FlushFileBuffers(handle);
                        CloseHandle(wev);
                    }
                }
                DisconnectNamedPipe(handle);
            }
            CloseHandle(handle);
        }
        drop(key);
    });

    Ok(pipe_name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    fn connect_and_read(pipe_name: &str) -> io::Result<[u8; 32]> {
        use std::io::Read;
        use std::os::unix::net::UnixStream;
        let mut s = UnixStream::connect(pipe_name)?;
        s.set_read_timeout(Some(Duration::from_secs(2)))?;
        let mut buf = [0u8; 32];
        s.read_exact(&mut buf)?;
        Ok(buf)
    }

    #[cfg(unix)]
    #[test]
    fn delivers_once_to_armed_pid_and_rejects_mismatch_or_drop() {
        let key = [0x5Au8; 32];
        let pipe = SealedKeyPipe::create(key).unwrap();
        let name = pipe.pipe_name().to_owned();
        pipe.arm(std::process::id());
        assert_eq!(connect_and_read(&name).unwrap(), key);
        // 单次交付后管道立即销毁
        std::thread::sleep(Duration::from_millis(30));
        assert!(connect_and_read(&name).is_err());

        // PID 不匹配被拒绝
        let pipe2 = SealedKeyPipe::create(key).unwrap();
        let name2 = pipe2.pipe_name().to_owned();
        pipe2.arm(std::process::id().wrapping_add(123_456));
        assert!(connect_and_read(&name2).is_err());

        // 未 arm 直接 drop 自动取消并清理
        let pipe3 = SealedKeyPipe::create(key).unwrap();
        let name3 = pipe3.pipe_name().to_owned();
        drop(pipe3);
        std::thread::sleep(Duration::from_millis(40));
        assert!(!std::path::Path::new(&name3).exists());
    }
}
