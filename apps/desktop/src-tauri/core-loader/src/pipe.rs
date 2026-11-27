//! 密封内核单次 PID 校验密钥管道（客户端接收 + 子 Agent 服务端下发，ADR 0028 M4）。
//!
//! 安全模型（与 `Primus.exe` 中的 `sealed_pipe.rs` 完全一致）：
//! - Windows：单实例命名管道 `\\.\pipe\primus-ck-<random>`（`FILE_FLAG_FIRST_PIPE_INSTANCE`、
//!   `nMaxInstances = 1`、`PIPE_REJECT_REMOTE_CLIENTS`、仅当前用户 SID 与 SYSTEM 可访问的显式 DACL），
//!   服务端核对 `GetNamedPipeClientProcessId == child_pid` 后才写出 32 字节密钥，写完立即断开销毁；
//! - Unix/Linux：0600 权限的私有 Unix Domain Socket，核对 `SO_PEERCRED.pid == child_pid` 后写出 32 字节密钥，
//!   写完立即关闭并删除 socket 文件；
//! - 零竞态：服务端在子进程启动前即开始监听，若子进程抢在 `arm(child_pid)` 之前连入，服务端在校验前等待 `arm` 到达。

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

use ring::rand::{SecureRandom, SystemRandom};

use crate::archive::ZeroizingKey;

const PIPE_TIMEOUT: Duration = Duration::from_secs(15);
const ARM_WAIT_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ArmState {
    Pending,
    Armed(u32),
    Cancelled,
}

struct ChildPipeSlot {
    state: Mutex<ArmState>,
    cond: Condvar,
    cancelled: AtomicBool,
}

impl ChildPipeSlot {
    fn new() -> Self {
        Self {
            state: Mutex::new(ArmState::Pending),
            cond: Condvar::new(),
            cancelled: AtomicBool::new(false),
        }
    }

    fn arm(&self, pid: u32) -> bool {
        let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if *g == ArmState::Pending {
            *g = ArmState::Armed(pid);
            self.cond.notify_all();
            true
        } else {
            false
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

fn registry() -> &'static Mutex<HashMap<u64, Arc<ChildPipeSlot>>> {
    static REG: OnceLock<Mutex<HashMap<u64, Arc<ChildPipeSlot>>>> = OnceLock::new();
    REG.get_or_init(|| Mutex::new(HashMap::new()))
}

fn next_id() -> u64 {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    NEXT.fetch_add(1, Ordering::Relaxed)
}

fn random_hex_16() -> Result<String, String> {
    let rng = SystemRandom::new();
    let mut bytes = [0u8; 16];
    rng.fill(&mut bytes)
        .map_err(|_| "生成随机管道名失败".to_owned())?;
    let mut out = String::with_capacity(32);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    Ok(out)
}

/// 为子 Agent Core 创建一个单次 PID 校验的密钥下发管道。
pub fn create_child_pipe(key: [u8; 32]) -> Result<(u64, String), String> {
    let id = next_id();
    let slot = Arc::new(ChildPipeSlot::new());
    let pipe_name = spawn_pipe_server(id, ZeroizingKey::new(key), Arc::clone(&slot))?;
    registry()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(id, slot);
    Ok((id, pipe_name))
}

/// 绑定子进程 PID，放行该 PID 的一次性密钥读取。
pub fn arm_child_pipe(id: u64, child_pid: u32) -> bool {
    let slot = registry()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&id)
        .cloned();
    slot.is_some_and(|s| s.arm(child_pid))
}

/// 取消尚未交付的密钥管道（如子进程拉起失败）。
pub fn cancel_child_pipe(id: u64) {
    if let Some(slot) = registry()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&id)
    {
        slot.cancel();
    }
}

fn remove_slot(id: u64) {
    registry()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&id);
}

// ======================= Unix（Linux / macOS）实现 =======================

#[cfg(unix)]
pub fn receive_key(pipe_name: &str) -> Result<[u8; 32], String> {
    use std::io::Read;
    use std::os::unix::net::UnixStream;

    let deadline = Instant::now() + Duration::from_secs(5);
    let mut stream = loop {
        match UnixStream::connect(pipe_name) {
            Ok(s) => break s,
            Err(e) if Instant::now() < deadline => {
                let _ = e;
                std::thread::sleep(Duration::from_millis(15));
            }
            Err(e) => return Err(format!("连接密封密钥管道失败: {e}")),
        }
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let mut key = [0u8; 32];
    stream
        .read_exact(&mut key)
        .map_err(|e| format!("读取密封内核密钥失败: {e}"))?;
    Ok(key)
}

#[cfg(unix)]
fn spawn_pipe_server(
    id: u64,
    key: ZeroizingKey,
    slot: Arc<ChildPipeSlot>,
) -> Result<String, String> {
    use std::io::Write;
    use std::os::fd::AsRawFd;
    use std::os::unix::fs::PermissionsExt;
    use std::os::unix::net::UnixListener;

    let token = random_hex_16()?;
    let sock_path = std::env::temp_dir().join(format!("primus-ck-{token}.sock"));
    let _ = std::fs::remove_file(&sock_path);
    let listener = UnixListener::bind(&sock_path).map_err(|e| format!("创建密钥管道失败: {e}"))?;
    let _ = std::fs::set_permissions(&sock_path, std::fs::Permissions::from_mode(0o600));
    listener
        .set_nonblocking(true)
        .map_err(|e| format!("设置密钥管道非阻塞失败: {e}"))?;

    let pipe_name = sock_path.to_string_lossy().into_owned();
    let cleanup_path = sock_path;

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
                        let _ = stream.write_all(key.as_bytes());
                        let _ = stream.flush();
                    }
                    // 单次连接：无论校验通过与否立即销毁，防止重放或探测
                    break;
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(_) => break,
            }
        }
        drop(listener);
        let _ = std::fs::remove_file(&cleanup_path);
        drop(key);
        remove_slot(id);
    });

    Ok(pipe_name)
}

#[cfg(target_os = "linux")]
fn unix_peer_pid(fd: std::os::fd::RawFd) -> Option<u32> {
    // SAFETY: 标准 Linux getsockopt(SOL_SOCKET, SO_PEERCRED) 读取对端进程凭证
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

// ======================= Windows 实现 =======================

#[cfg(windows)]
fn to_wide_null(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(windows)]
pub fn receive_key(pipe_name: &str) -> Result<[u8; 32], String> {
    use windows_sys::Win32::Foundation::{
        CloseHandle, ERROR_FILE_NOT_FOUND, ERROR_PIPE_BUSY, GENERIC_READ, GetLastError,
        INVALID_HANDLE_VALUE,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, FILE_ATTRIBUTE_NORMAL, OPEN_EXISTING, ReadFile,
    };

    let wide = to_wide_null(pipe_name);
    let deadline = Instant::now() + Duration::from_secs(5);
    let handle = loop {
        // SAFETY: wide 为 NUL 结尾 UTF-16；仅只读打开命名管道，句柄不可继承
        let h = unsafe {
            CreateFileW(
                wide.as_ptr(),
                GENERIC_READ,
                0,
                std::ptr::null(),
                OPEN_EXISTING,
                FILE_ATTRIBUTE_NORMAL,
                std::ptr::null_mut(),
            )
        };
        if h != INVALID_HANDLE_VALUE {
            break h;
        }
        let err = unsafe { GetLastError() };
        if (err == ERROR_PIPE_BUSY || err == ERROR_FILE_NOT_FOUND) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(15));
            continue;
        }
        return Err(format!("打开密封密钥命名管道失败 (Win32={err})"));
    };

    let mut key = [0u8; 32];
    let mut read_total = 0usize;
    let res = loop {
        if read_total == key.len() {
            break Ok(key);
        }
        let mut n = 0u32;
        let ok = unsafe {
            ReadFile(
                handle,
                key[read_total..].as_mut_ptr(),
                (key.len() - read_total) as u32,
                &mut n,
                std::ptr::null_mut(),
            )
        };
        if ok == 0 || n == 0 {
            let err = unsafe { GetLastError() };
            break Err(format!("读取密封密钥失败 (Win32={err})"));
        }
        read_total += n as usize;
    };
    unsafe { CloseHandle(handle) };
    res
}

#[cfg(windows)]
fn current_user_sid_string() -> Result<String, String> {
    use windows_sys::Win32::Foundation::{CloseHandle, LocalFree};
    use windows_sys::Win32::Security::Authorization::ConvertSidToStringSidW;
    use windows_sys::Win32::Security::{GetTokenInformation, TOKEN_QUERY, TOKEN_USER, TokenUser};
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    unsafe {
        let mut token = std::ptr::null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
            return Err("无法读取当前进程令牌".to_owned());
        }
        let mut needed = 0u32;
        GetTokenInformation(token, TokenUser, std::ptr::null_mut(), 0, &mut needed);
        let mut buf = vec![0u8; needed as usize];
        let ok = GetTokenInformation(
            token,
            TokenUser,
            buf.as_mut_ptr().cast(),
            needed,
            &mut needed,
        );
        CloseHandle(token);
        if ok == 0 {
            return Err("无法获取当前用户 SID".to_owned());
        }
        let tu = &*(buf.as_ptr() as *const TOKEN_USER);
        let mut str_ptr: *mut u16 = std::ptr::null_mut();
        if ConvertSidToStringSidW(tu.User.Sid, &mut str_ptr) == 0 || str_ptr.is_null() {
            return Err("无法转换当前用户 SID".to_owned());
        }
        let mut len = 0usize;
        while *str_ptr.add(len) != 0 {
            len += 1;
        }
        let slice = std::slice::from_raw_parts(str_ptr, len);
        let sid = String::from_utf16_lossy(slice);
        LocalFree(str_ptr.cast());
        Ok(sid)
    }
}

#[cfg(windows)]
fn spawn_pipe_server(
    id: u64,
    key: ZeroizingKey,
    slot: Arc<ChildPipeSlot>,
) -> Result<String, String> {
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
    let sid = current_user_sid_string()?;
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
            return Err("构造命名管道安全描述符失败".to_owned());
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
            return Err(format!("创建单实例命名管道失败 (Win32={})", GetLastError()));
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
                            key.as_bytes().as_ptr(),
                            key.as_bytes().len() as u32,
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
        remove_slot(id);
    });

    Ok(pipe_name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn delivers_key_once_to_matching_pid_and_rejects_mismatch() {
        let key = [0xABu8; 32];
        let (id, pipe_name) = create_child_pipe(key).unwrap();
        assert!(arm_child_pipe(id, std::process::id()));
        let got = receive_key(&pipe_name).unwrap();
        assert_eq!(got, key);

        // 第二次连接必须失败（管道已一次性销毁）
        assert!(receive_key(&pipe_name).is_err());

        // PID 不匹配时服务端拒绝写出密钥
        let (id2, pipe2) = create_child_pipe(key).unwrap();
        assert!(arm_child_pipe(
            id2,
            std::process::id().wrapping_add(999_999)
        ));
        assert!(receive_key(&pipe2).is_err());
    }
}
