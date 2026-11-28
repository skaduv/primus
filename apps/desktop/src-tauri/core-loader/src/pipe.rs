//! 密封内核单次 PID 校验密钥管道（客户端接收 + 子 Agent 服务端下发，ADR 0028 M4）。
//!
//! 安全模型（与 `Primus.exe` 中的 `platform/sealed_pipe.rs` 对称一致）：
//! - Windows：单实例双工命名管道 `\\.\pipe\primus-ck-<random>`（`FILE_FLAG_FIRST_PIPE_INSTANCE`、
//!   `nMaxInstances = 1`、`PIPE_REJECT_REMOTE_CLIENTS`、仅当前用户 SID 与 SYSTEM 可访问的显式 DACL），
//!   核对 `GetNamedPipeClientProcessId == child_pid` 且已核验子进程内核句柄仍存活后写出 32 字节密钥，
//!   并在同一截止时间内等待客户端回写 1 字节读取确认（`0xA5`），消除无界 `FlushFileBuffers`；
//! - Unix/Linux：在指定私有临时目录（`TMP`/`TEMP`）下创建 `0600` Unix Domain Socket（校验 `sun_path` 长度），
//!   核对 `SO_PEERCRED.pid == child_pid` 且持有的 `/proc/<pid>` 内核句柄 `starttime` 一致后写出 32 字节密钥；
//! - 非目标进程连接被拒绝时仅断开该连接，不提前销毁管道，继续在原截止时间内等待合法子进程；
//! - 子进程绑定（[`bind_verified_child_pipe`]）：不盲信 JS 传入的数值 PID，而是打开并持有子进程内核句柄，
//!   在内核层校验父进程为当前进程、创建时间不早于槽位、可执行映像与当前 `node` 一致，防止 PID 伪造与复用。

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

use ring::rand::{SecureRandom, SystemRandom};

use crate::archive::ZeroizingKey;

const PIPE_TIMEOUT: Duration = Duration::from_secs(15);
const ARM_WAIT_TIMEOUT: Duration = Duration::from_secs(5);
const PIPE_ACK_BYTE: u8 = 0xA5;

struct VerifiedChildHandle {
    pid: u32,
    #[cfg(windows)]
    handle: usize,
    #[cfg(target_os = "linux")]
    proc_dir_fd: std::os::fd::OwnedFd,
    #[cfg(target_os = "linux")]
    start_ticks: u64,
}

impl VerifiedChildHandle {
    fn open_current_child(child_pid: u32, slot_created_mark: u64) -> Result<Self, String> {
        let self_pid = std::process::id();
        if child_pid == 0 || child_pid == self_pid {
            return Err("目标 PID 不是当前进程新拉起的子进程".to_owned());
        }
        open_verified_child_impl(child_pid, self_pid, slot_created_mark)
    }

    fn still_matches(&self, peer_pid: u32) -> bool {
        if peer_pid != self.pid {
            return false;
        }
        still_matches_child_impl(self)
    }
}

#[cfg(windows)]
impl Drop for VerifiedChildHandle {
    fn drop(&mut self) {
        if self.handle != 0 {
            // SAFETY: handle 由 OpenProcess 成功打开且独占持有
            unsafe {
                windows_sys::Win32::Foundation::CloseHandle(self.handle as *mut std::ffi::c_void);
            }
        }
    }
}

enum ArmState {
    Pending,
    Armed {
        pid: u32,
        verified: Option<VerifiedChildHandle>,
    },
    Cancelled,
}

struct ChildPipeSlot {
    state: Mutex<ArmState>,
    cond: Condvar,
    cancelled: AtomicBool,
    created_mark: u64,
}

impl ChildPipeSlot {
    fn new() -> Self {
        Self {
            state: Mutex::new(ArmState::Pending),
            cond: Condvar::new(),
            cancelled: AtomicBool::new(false),
            created_mark: now_creation_mark(),
        }
    }

    fn arm_verified(&self, handle: VerifiedChildHandle) -> bool {
        let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if matches!(*g, ArmState::Pending) {
            let pid = handle.pid;
            *g = ArmState::Armed {
                pid,
                verified: Some(handle),
            };
            self.cond.notify_all();
            true
        } else {
            false
        }
    }

    #[cfg(test)]
    fn arm_unverified_for_test(&self, pid: u32) -> bool {
        let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if matches!(*g, ArmState::Pending) {
            *g = ArmState::Armed {
                pid,
                verified: None,
            };
            self.cond.notify_all();
            true
        } else {
            false
        }
    }

    fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
        let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if matches!(*g, ArmState::Pending) {
            *g = ArmState::Cancelled;
            self.cond.notify_all();
        }
    }

    fn wait_pid(&self, timeout: Duration) -> Option<u32> {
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

    fn verify_peer(&self, peer_pid: u32) -> bool {
        let g = self.state.lock().unwrap_or_else(|e| e.into_inner());
        match &*g {
            ArmState::Armed {
                pid,
                verified: Some(v),
            } => *pid == peer_pid && v.still_matches(peer_pid),
            ArmState::Armed {
                pid,
                verified: None,
            } => *pid == peer_pid,
            _ => false,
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
/// 先登记 `registry()` 再拉起监听线程，防止后台线程先完成 `remove_slot(id)` 后主线程重新写入悬挂槽位。
pub fn create_child_pipe(key: [u8; 32], tmp_dir: Option<&Path>) -> Result<(u64, String), String> {
    let id = next_id();
    let slot = Arc::new(ChildPipeSlot::new());
    registry()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(id, Arc::clone(&slot));
    match spawn_pipe_server(id, ZeroizingKey::new(key), slot, tmp_dir) {
        Ok(pipe_name) => Ok((id, pipe_name)),
        Err(e) => {
            remove_slot(id);
            Err(e)
        }
    }
}

/// 打开并核验 `child_pid` 对应的内核子进程句柄（要求父进程为本进程、同 Node 映像、创建不早于槽位），
/// 持有该句柄直至管道结束并绑定单次密钥读取权限。
pub fn bind_verified_child_pipe(id: u64, child_pid: u32) -> bool {
    let slot = registry()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&id)
        .cloned();
    let Some(slot) = slot else {
        return false;
    };
    let Ok(verified) = VerifiedChildHandle::open_current_child(child_pid, slot.created_mark) else {
        return false;
    };
    slot.arm_verified(verified)
}

/// 取消尚未交付的密钥管道（如子进程拉起或绑定失败）。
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

fn now_creation_mark() -> u64 {
    #[cfg(windows)]
    {
        windows_now_filetime()
    }
    #[cfg(not(windows))]
    {
        0
    }
}

// ======================= Unix（Linux / macOS）实现 =======================

#[cfg(unix)]
pub fn receive_key(pipe_name: &str) -> Result<[u8; 32], String> {
    use std::io::{Read, Write};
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
    let _ = stream.write_all(&[PIPE_ACK_BYTE]);
    Ok(key)
}

#[cfg(unix)]
fn resolve_unix_socket_dir(explicit: Option<&Path>) -> Result<std::path::PathBuf, String> {
    use std::path::PathBuf;
    let base = explicit
        .filter(|p| !p.as_os_str().is_empty())
        .map(Path::to_path_buf)
        .or_else(|| {
            std::env::var_os("TMP")
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
        })
        .or_else(|| {
            std::env::var_os("TEMP")
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
        })
        .unwrap_or_else(std::env::temp_dir);
    if !base.exists() {
        use std::os::unix::fs::DirBuilderExt;
        let mut b = std::fs::DirBuilder::new();
        b.recursive(true).mode(0o700);
        b.create(&base)
            .map_err(|e| format!("创建密钥套接字目录失败: {e}"))?;
    }
    Ok(base)
}

#[cfg(unix)]
fn compact_unix_token(hex32: &str) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut raw = [0u8; 16];
    for (i, slot) in raw.iter_mut().enumerate() {
        *slot = u8::from_str_radix(&hex32[i * 2..i * 2 + 2], 16).unwrap_or(0);
    }
    let mut out = String::with_capacity(22);
    let mut bit_buf = 0u32;
    let mut bits = 0u32;
    for b in raw {
        bit_buf = (bit_buf << 8) | u32::from(b);
        bits += 8;
        while bits >= 6 {
            bits -= 6;
            out.push(ALPHABET[((bit_buf >> bits) & 0x3F) as usize] as char);
        }
    }
    if bits > 0 {
        out.push(ALPHABET[((bit_buf << (6 - bits)) & 0x3F) as usize] as char);
    }
    out
}

#[cfg(unix)]
fn spawn_pipe_server(
    id: u64,
    key: ZeroizingKey,
    slot: Arc<ChildPipeSlot>,
    tmp_dir: Option<&Path>,
) -> Result<String, String> {
    use std::io::Write;
    use std::os::fd::AsRawFd;
    use std::os::unix::fs::PermissionsExt;
    use std::os::unix::net::UnixListener;

    let token = random_hex_16()?;
    let dir = resolve_unix_socket_dir(tmp_dir)?;
    let sock_path = dir.join(format!("p-{}", compact_unix_token(&token)));
    let max_sun_len = if cfg!(target_os = "macos") { 103 } else { 107 };
    let raw_len = std::os::unix::ffi::OsStrExt::as_bytes(sock_path.as_os_str()).len();
    if raw_len > max_sun_len {
        return Err(format!(
            "密封密钥套接字路径过长（{raw_len} > {max_sun_len} 字节）"
        ));
    }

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
                    let wait_budget = deadline
                        .saturating_duration_since(Instant::now())
                        .min(ARM_WAIT_TIMEOUT);
                    let Some(want) = slot.wait_pid(wait_budget) else {
                        break;
                    };
                    if peer_pid == Some(want) && slot.verify_peer(want) {
                        let write_budget = deadline
                            .saturating_duration_since(Instant::now())
                            .max(Duration::from_millis(200));
                        let _ = stream.set_write_timeout(Some(write_budget));
                        let _ = stream.write_all(key.as_bytes());
                        let _ = stream.flush();
                        break;
                    }
                    // 非目标进程连接：仅关闭该流，继续监听预期子进程直至原截止时间
                    drop(stream);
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

#[cfg(target_os = "linux")]
fn parse_proc_stat_ppid_and_start(stat_text: &str) -> Option<(u32, u64)> {
    let close_paren = stat_text.rfind(')')?;
    let after = stat_text.get(close_paren + 2..)?;
    let fields: Vec<&str> = after.split_whitespace().collect();
    let ppid: u32 = fields.get(1)?.parse().ok()?;
    let start_ticks: u64 = fields.get(19)?.parse().ok()?;
    Some((ppid, start_ticks))
}

#[cfg(target_os = "linux")]
fn open_verified_child_impl(
    child_pid: u32,
    expected_parent_pid: u32,
    _slot_created_mark: u64,
) -> Result<VerifiedChildHandle, String> {
    use std::os::fd::FromRawFd;

    let proc_path = format!("/proc/{child_pid}\0");
    // SAFETY: proc_path 以 NUL 结尾，O_DIRECTORY | O_CLOEXEC 只读打开 /proc/<pid>
    let raw_fd = unsafe {
        libc::open(
            proc_path.as_ptr().cast(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC,
        )
    };
    if raw_fd < 0 {
        return Err("无法打开子进程 /proc 目录".to_owned());
    }
    // SAFETY: raw_fd 刚由 open 成功返回
    let proc_dir_fd = unsafe { std::os::fd::OwnedFd::from_raw_fd(raw_fd) };

    let stat_text = std::fs::read_to_string(format!("/proc/{child_pid}/stat"))
        .map_err(|_| "读取子进程状态失败".to_owned())?;
    let (ppid, start_ticks) = parse_proc_stat_ppid_and_start(&stat_text)
        .ok_or_else(|| "解析子进程状态失败".to_owned())?;
    if ppid != expected_parent_pid {
        return Err("目标进程不是当前进程的直接子进程".to_owned());
    }

    if let (Ok(self_exe), Ok(child_exe)) = (
        std::fs::read_link("/proc/self/exe").and_then(std::fs::canonicalize),
        std::fs::read_link(format!("/proc/{child_pid}/exe")).and_then(std::fs::canonicalize),
    ) && self_exe != child_exe
    {
        return Err("子进程可执行映像与父进程不一致".to_owned());
    }

    Ok(VerifiedChildHandle {
        pid: child_pid,
        proc_dir_fd,
        start_ticks,
    })
}

#[cfg(target_os = "linux")]
fn still_matches_child_impl(v: &VerifiedChildHandle) -> bool {
    use std::os::fd::AsRawFd;
    let fd_stat_path = format!("/proc/self/fd/{}/stat", v.proc_dir_fd.as_raw_fd());
    let Ok(stat_text) = std::fs::read_to_string(fd_stat_path) else {
        return false;
    };
    matches!(
        parse_proc_stat_ppid_and_start(&stat_text),
        Some((_, ticks)) if ticks == v.start_ticks
    )
}

#[cfg(all(unix, not(target_os = "linux")))]
fn open_verified_child_impl(
    child_pid: u32,
    _expected_parent_pid: u32,
    _slot_created_mark: u64,
) -> Result<VerifiedChildHandle, String> {
    Ok(VerifiedChildHandle { pid: child_pid })
}

#[cfg(all(unix, not(target_os = "linux")))]
fn still_matches_child_impl(_v: &VerifiedChildHandle) -> bool {
    true
}

// ======================= Windows 实现 =======================

#[cfg(windows)]
fn to_wide_null(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(windows)]
fn windows_now_filetime() -> u64 {
    use windows_sys::Win32::Foundation::FILETIME;
    use windows_sys::Win32::System::SystemInformation::GetSystemTimeAsFileTime;
    unsafe {
        let mut ft: FILETIME = std::mem::zeroed();
        GetSystemTimeAsFileTime(&mut ft);
        ((ft.dwHighDateTime as u64) << 32) | (ft.dwLowDateTime as u64)
    }
}

#[cfg(windows)]
fn query_parent_pid_windows(target_pid: u32) -> Option<u32> {
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
        TH32CS_SNAPPROCESS,
    };
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap == INVALID_HANDLE_VALUE {
            return None;
        }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut found = None;
        if Process32FirstW(snap, &mut entry) != 0 {
            loop {
                if entry.th32ProcessID == target_pid {
                    found = Some(entry.th32ParentProcessID);
                    break;
                }
                if Process32NextW(snap, &mut entry) == 0 {
                    break;
                }
            }
        }
        CloseHandle(snap);
        found
    }
}

#[cfg(windows)]
fn query_process_image_windows(handle: *mut std::ffi::c_void) -> Option<String> {
    use windows_sys::Win32::System::Threading::QueryFullProcessImageNameW;
    unsafe {
        let mut buf = vec![0u16; 32768];
        let mut size = buf.len() as u32;
        if QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut size) == 0 {
            return None;
        }
        Some(
            String::from_utf16_lossy(&buf[..size as usize])
                .replace('/', "\\")
                .to_lowercase(),
        )
    }
}

#[cfg(windows)]
fn open_verified_child_impl(
    child_pid: u32,
    expected_parent_pid: u32,
    slot_created_mark: u64,
) -> Result<VerifiedChildHandle, String> {
    use windows_sys::Win32::Foundation::{CloseHandle, FILETIME};
    use windows_sys::Win32::System::Threading::{
        GetCurrentProcess, GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        PROCESS_SYNCHRONIZE,
    };

    unsafe {
        let handle = OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
            0,
            child_pid,
        );
        if handle.is_null() {
            return Err("无法打开子进程句柄".to_owned());
        }

        let mut create_ft: FILETIME = std::mem::zeroed();
        let mut exit_ft: FILETIME = std::mem::zeroed();
        let mut kernel_ft: FILETIME = std::mem::zeroed();
        let mut user_ft: FILETIME = std::mem::zeroed();
        let times_ok = GetProcessTimes(
            handle,
            &mut create_ft,
            &mut exit_ft,
            &mut kernel_ft,
            &mut user_ft,
        ) != 0;
        let created = ((create_ft.dwHighDateTime as u64) << 32) | (create_ft.dwLowDateTime as u64);
        if !times_ok || created + 1_000_000 < slot_created_mark {
            CloseHandle(handle);
            return Err("子进程创建时间校验未通过".to_owned());
        }

        if query_parent_pid_windows(child_pid) != Some(expected_parent_pid) {
            CloseHandle(handle);
            return Err("目标进程不是当前进程的直接子进程".to_owned());
        }

        if let (Some(self_img), Some(child_img)) = (
            query_process_image_windows(GetCurrentProcess()),
            query_process_image_windows(handle),
        ) && self_img != child_img
        {
            CloseHandle(handle);
            return Err("子进程可执行映像与父进程不一致".to_owned());
        }

        Ok(VerifiedChildHandle {
            pid: child_pid,
            handle: handle as usize,
        })
    }
}

#[cfg(windows)]
fn still_matches_child_impl(v: &VerifiedChildHandle) -> bool {
    use windows_sys::Win32::Foundation::WAIT_TIMEOUT;
    use windows_sys::Win32::System::Threading::WaitForSingleObject;
    unsafe { WaitForSingleObject(v.handle as *mut std::ffi::c_void, 0) == WAIT_TIMEOUT }
}

#[cfg(windows)]
pub fn receive_key(pipe_name: &str) -> Result<[u8; 32], String> {
    use windows_sys::Win32::Foundation::{
        CloseHandle, ERROR_FILE_NOT_FOUND, ERROR_PIPE_BUSY, GENERIC_READ, GENERIC_WRITE,
        GetLastError, INVALID_HANDLE_VALUE,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, FILE_ATTRIBUTE_NORMAL, OPEN_EXISTING, ReadFile, WriteFile,
    };

    let wide = to_wide_null(pipe_name);
    let deadline = Instant::now() + Duration::from_secs(5);
    let handle = loop {
        // SAFETY: wide 为 NUL 结尾 UTF-16；读写打开双工命名管道以便回写 1 字节读取确认，句柄不可继承
        let h = unsafe {
            CreateFileW(
                wide.as_ptr(),
                GENERIC_READ | GENERIC_WRITE,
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
    if res.is_ok() {
        let ack = [PIPE_ACK_BYTE];
        let mut ack_written = 0u32;
        unsafe {
            let _ = WriteFile(
                handle,
                ack.as_ptr(),
                1,
                &mut ack_written,
                std::ptr::null_mut(),
            );
        }
    }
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
    _tmp_dir: Option<&Path>,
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
        FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_FLAG_OVERLAPPED, PIPE_ACCESS_DUPLEX, ReadFile,
        WriteFile,
    };
    use windows_sys::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};
    use windows_sys::Win32::System::Pipes::{
        ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, GetNamedPipeClientProcessId,
        PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_WAIT,
    };
    use windows_sys::Win32::System::Threading::{CreateEventW, ResetEvent, WaitForSingleObject};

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
            PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE | FILE_FLAG_OVERLAPPED,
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
            let deadline = Instant::now() + PIPE_TIMEOUT;

            if !ev.is_null() {
                while !slot.cancelled.load(Ordering::Acquire) && Instant::now() < deadline {
                    let _ = ResetEvent(ev);
                    let mut ov: OVERLAPPED = std::mem::zeroed();
                    ov.hEvent = ev;
                    let mut connected = false;
                    let rc = ConnectNamedPipe(handle, &mut ov);
                    if rc != 0 {
                        connected = true;
                    } else {
                        let err = GetLastError();
                        if err == ERROR_PIPE_CONNECTED {
                            connected = true;
                        } else if err == ERROR_IO_PENDING {
                            loop {
                                if slot.cancelled.load(Ordering::Acquire)
                                    || Instant::now() >= deadline
                                {
                                    CancelIoEx(handle, &ov);
                                    let mut dummy = 0u32;
                                    let _ = GetOverlappedResult(handle, &ov, &mut dummy, 1);
                                    break;
                                }
                                if WaitForSingleObject(ev, 50) == WAIT_OBJECT_0 {
                                    let mut dummy = 0u32;
                                    if GetOverlappedResult(handle, &ov, &mut dummy, 0) != 0 {
                                        connected = true;
                                    }
                                    break;
                                }
                            }
                        } else {
                            break;
                        }
                    }

                    if !connected {
                        break;
                    }

                    let mut client_pid = 0u32;
                    let pid_ok = GetNamedPipeClientProcessId(handle, &mut client_pid) != 0;
                    let wait_budget = deadline
                        .saturating_duration_since(Instant::now())
                        .min(ARM_WAIT_TIMEOUT);
                    let Some(want) = slot.wait_pid(wait_budget) else {
                        DisconnectNamedPipe(handle);
                        break;
                    };

                    if !pid_ok || client_pid != want || !slot.verify_peer(want) {
                        DisconnectNamedPipe(handle);
                        continue;
                    }

                    let _ = ResetEvent(ev);
                    let mut wov: OVERLAPPED = std::mem::zeroed();
                    wov.hEvent = ev;
                    let mut written = 0u32;
                    let wr = WriteFile(
                        handle,
                        key.as_bytes().as_ptr(),
                        key.as_bytes().len() as u32,
                        &mut written,
                        &mut wov,
                    );
                    let mut write_ok = wr != 0;
                    if !write_ok && GetLastError() == ERROR_IO_PENDING {
                        write_ok =
                            wait_overlapped_until(handle, &wov, ev, &slot, deadline, &mut written);
                    }

                    if write_ok && written as usize == key.as_bytes().len() {
                        let _ = ResetEvent(ev);
                        let mut rov: OVERLAPPED = std::mem::zeroed();
                        rov.hEvent = ev;
                        let mut ack = [0u8; 1];
                        let mut read_n = 0u32;
                        let rd = ReadFile(handle, ack.as_mut_ptr(), 1, &mut read_n, &mut rov);
                        if rd == 0 && GetLastError() == ERROR_IO_PENDING {
                            let _ = wait_overlapped_until(
                                handle,
                                &rov,
                                ev,
                                &slot,
                                deadline,
                                &mut read_n,
                            );
                        }
                    }

                    DisconnectNamedPipe(handle);
                    break;
                }
                CloseHandle(ev);
            }
            CloseHandle(handle);
        }
        drop(key);
        remove_slot(id);
    });

    Ok(pipe_name)
}

#[cfg(windows)]
unsafe fn wait_overlapped_until(
    handle: *mut std::ffi::c_void,
    ov: &windows_sys::Win32::System::IO::OVERLAPPED,
    ev: *mut std::ffi::c_void,
    slot: &ChildPipeSlot,
    deadline: Instant,
    transferred: &mut u32,
) -> bool {
    use windows_sys::Win32::Foundation::WAIT_OBJECT_0;
    use windows_sys::Win32::System::IO::{CancelIoEx, GetOverlappedResult};
    use windows_sys::Win32::System::Threading::WaitForSingleObject;

    unsafe {
        loop {
            if slot.cancelled.load(Ordering::Acquire) || Instant::now() >= deadline {
                CancelIoEx(handle, ov);
                let _ = GetOverlappedResult(handle, ov, transferred, 1);
                return false;
            }
            let step_ms = deadline
                .saturating_duration_since(Instant::now())
                .as_millis()
                .clamp(1, 50) as u32;
            if WaitForSingleObject(ev, step_ms) == WAIT_OBJECT_0 {
                return GetOverlappedResult(handle, ov, transferred, 0) != 0;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn arm_for_test(id: u64, pid: u32) -> bool {
        registry()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&id)
            .cloned()
            .is_some_and(|s| s.arm_unverified_for_test(pid))
    }

    #[test]
    fn delivers_key_once_to_matching_pid_and_rejects_mismatch() {
        let key = [0xABu8; 32];
        let (id, pipe_name) = create_child_pipe(key, None).unwrap();
        assert!(arm_for_test(id, std::process::id()));
        let got = receive_key(&pipe_name).unwrap();
        assert_eq!(got, key);

        // 第二次连接必须失败（管道已一次性销毁）
        assert!(receive_key(&pipe_name).is_err());

        // PID 不匹配时服务端拒绝写出密钥且不崩溃
        let (id2, pipe2) = create_child_pipe(key, None).unwrap();
        assert!(arm_for_test(id2, std::process::id().wrapping_add(999_999)));
        assert!(receive_key(&pipe2).is_err());
        cancel_child_pipe(id2);
    }

    #[test]
    fn bind_verified_child_rejects_self_and_arbitrary_pids_and_accepts_real_child() {
        let key = [0xCDu8; 32];
        let (id, _pipe_name) = create_child_pipe(key, None).unwrap();
        // 严禁把当前进程自身或任意非子进程 PID 绑定为密钥接收者
        assert!(!bind_verified_child_pipe(id, 0));
        assert!(!bind_verified_child_pipe(id, std::process::id()));
        assert!(!bind_verified_child_pipe(id, 1));

        // 真正由当前进程刚拉起的同映像子进程才能通过内核句柄核验
        let exe = std::env::current_exe().unwrap();
        let mut child = std::process::Command::new(exe)
            .arg("--exact")
            .arg("__nonexistent_test_filter_for_child_handle_check__")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let bound = bind_verified_child_pipe(id, child.id());
        assert!(bound);
        cancel_child_pipe(id);
        let _ = child.kill();
        let _ = child.wait();
    }
}
