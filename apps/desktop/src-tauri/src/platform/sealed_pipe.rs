//! 密封密钥管道与子进程身份核验的平台实现（Windows 命名管道 / Unix 域套接字，第 20 章、ADR 0028 M4）。
//!
//! 平台差异全部收口在本模块（约束 C3）：
//! - Windows：单实例双工命名管道 `\\.\pipe\primus-ck-<token>`（`FILE_FLAG_FIRST_PIPE_INSTANCE`、
//!   `nMaxInstances = 1`、`PIPE_REJECT_REMOTE_CLIENTS`、仅当前用户 SID 与 SYSTEM 可访问的显式 DACL），
//!   核对 `GetNamedPipeClientProcessId == expected_pid` 后写出 32 字节密钥，并以共享截止时间的重叠 I/O
//!   等待对端 1 字节读取确认（替代无界 `FlushFileBuffers`）；非目标 PID 连入时仅断开该连接并继续监听至截止时间；
//! - Unix：在 `DataPaths::tmp_dir()` 下创建私有 `0600` Unix Domain Socket（先校验 `sun_path` 长度上限，约束 C2），
//!   核对 `SO_PEERCRED` / `LOCAL_PEERPID == expected_pid` 后写出 32 字节密钥；非目标 PID 连入时仅关闭该流并继续监听；
//! - 子进程句柄核验（[`VerifiedChildProcess`]）：打开并持有子进程内核对象句柄（Windows `HANDLE` / Linux `/proc/<pid>` 目录 FD），
//!   核验父进程 PID、创建时间与可执行映像同为当前 Node 运行时，防止 PID 伪造与退出后 PID 复用。

use std::io;
use std::path::Path;
use std::sync::Arc;
use std::time::Instant;

use crate::sealed_pipe::{ARM_WAIT_TIMEOUT, PIPE_TIMEOUT, PipeSlot, ZeroizingKey};

/// 客户端读完 32 字节密钥后回写的 1 字节确认字节（Windows 命名管道替代无界 `FlushFileBuffers`）。
#[cfg(test)]
pub(crate) const PIPE_ACK_BYTE: u8 = 0xA5;

/// 持有已核验子进程的操作系统句柄：在管道生命周期内保持打开以阻止操作系统复用该 PID。
pub(crate) struct VerifiedChildProcess {
    pid: u32,
    #[cfg(windows)]
    handle: usize,
    #[cfg(target_os = "linux")]
    proc_dir_fd: std::os::fd::OwnedFd,
    #[cfg(target_os = "linux")]
    start_ticks: u64,
}

impl VerifiedChildProcess {
    pub(crate) fn pid(&self) -> u32 {
        self.pid
    }

    /// 核验 `child_pid` 是 `expected_parent_pid` 新近拉起的同映像（`expected_exe`）子进程，并持有其内核引用。
    /// `slot_created_filetime` 在 Windows 上为创建槽位时的 `GetSystemTimeAsFileTime`（100ns 单位）。
    pub(crate) fn open_verified(
        child_pid: u32,
        expected_parent_pid: u32,
        expected_exe: Option<&Path>,
        slot_created_mark: u64,
    ) -> Result<Self, String> {
        if child_pid == 0 || child_pid == expected_parent_pid {
            return Err("非法的子进程 PID".to_owned());
        }
        open_verified_impl(
            child_pid,
            expected_parent_pid,
            expected_exe,
            slot_created_mark,
        )
    }

    /// 连接接入时再次确认该 PID 仍对应同一个存活进程实例。
    pub(crate) fn still_matches(&self, peer_pid: u32) -> bool {
        if peer_pid != self.pid {
            return false;
        }
        still_matches_impl(self)
    }
}

#[cfg(windows)]
impl Drop for VerifiedChildProcess {
    fn drop(&mut self) {
        if self.handle != 0 {
            // SAFETY: handle 由 OpenProcess 成功返回且独占持有
            unsafe {
                windows_sys::Win32::Foundation::CloseHandle(self.handle as *mut std::ffi::c_void);
            }
        }
    }
}

/// 记录槽位创建时刻的系统时间标记（供 [`VerifiedChildProcess::open_verified`] 比对子进程创建时间）。
pub(crate) fn now_creation_mark() -> u64 {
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
pub(crate) fn spawn_server(
    key: ZeroizingKey,
    slot: Arc<PipeSlot>,
    tmp_dir: &Path,
    token: &str,
) -> io::Result<String> {
    use std::io::Write;
    use std::os::fd::AsRawFd;
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
    use std::os::unix::net::UnixListener;
    use std::time::Duration;

    if !tmp_dir.exists() {
        let mut builder = std::fs::DirBuilder::new();
        builder.recursive(true).mode(0o700);
        builder.create(tmp_dir)?;
    }
    // 128-bit base64url 紧凑文件名（24 字节），为 DataPaths::tmp_dir() 留足 sockaddr_un.sun_path 空间
    let short_tok = compact_unix_token(token);
    let sock_path = tmp_dir.join(format!("p-{short_tok}"));
    // Unix sockaddr_un.sun_path 上限（Linux 108 字节、macOS 104 字节，留 1 字节结尾 NUL）
    let max_sun_len = if cfg!(target_os = "macos") { 103 } else { 107 };
    let raw_len = std::os::unix::ffi::OsStrExt::as_bytes(sock_path.as_os_str()).len();
    if raw_len > max_sun_len {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!(
                "密封密钥套接字路径过长（{raw_len} > {max_sun_len} 字节）：{}",
                sock_path.display()
            ),
        ));
    }

    let _ = std::fs::remove_file(&sock_path);
    let listener = UnixListener::bind(&sock_path)?;
    let _ = std::fs::set_permissions(&sock_path, std::fs::Permissions::from_mode(0o600));
    listener.set_nonblocking(true)?;

    let pipe_name = sock_path.to_string_lossy().into_owned();
    std::thread::spawn(move || {
        let deadline = Instant::now() + PIPE_TIMEOUT;
        loop {
            if slot.is_cancelled() || Instant::now() >= deadline {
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
                    // 非目标进程连接：仅关闭该连接，继续在原截止时间内等待合法子进程（防本地抢连 DoS）
                    drop(stream);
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

#[cfg(target_os = "linux")]
fn parse_proc_stat_ppid_and_start(stat_text: &str) -> Option<(u32, u64)> {
    // /proc/<pid>/stat: pid (comm) state ppid ... [field 22 is starttime]
    let close_paren = stat_text.rfind(')')?;
    let after = stat_text.get(close_paren + 2..)?;
    let fields: Vec<&str> = after.split_whitespace().collect();
    // fields[0] = state (field 3), fields[1] = ppid (field 4), fields[19] = starttime (field 22)
    let ppid: u32 = fields.get(1)?.parse().ok()?;
    let start_ticks: u64 = fields.get(19)?.parse().ok()?;
    Some((ppid, start_ticks))
}

#[cfg(target_os = "linux")]
fn open_verified_impl(
    child_pid: u32,
    expected_parent_pid: u32,
    expected_exe: Option<&Path>,
    _slot_created_mark: u64,
) -> Result<VerifiedChildProcess, String> {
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
        return Err(format!("无法打开子进程 /proc/{child_pid}"));
    }
    // SAFETY: raw_fd 刚刚由 open 成功返回
    let proc_dir_fd = unsafe { std::os::fd::OwnedFd::from_raw_fd(raw_fd) };

    let stat_text = std::fs::read_to_string(format!("/proc/{child_pid}/stat"))
        .map_err(|_| "读取子进程状态失败".to_owned())?;
    let (ppid, start_ticks) = parse_proc_stat_ppid_and_start(&stat_text)
        .ok_or_else(|| "解析子进程状态失败".to_owned())?;
    if ppid != expected_parent_pid {
        return Err(format!(
            "子进程父 PID 不匹配（期望 {expected_parent_pid}，实际 {ppid}）"
        ));
    }

    if let Some(want_exe) = expected_exe
        && let Ok(want_canon) = std::fs::canonicalize(want_exe)
    {
        let actual_exe = std::fs::read_link(format!("/proc/{child_pid}/exe"))
            .and_then(std::fs::canonicalize)
            .map_err(|_| "无法核验子进程可执行文件".to_owned())?;
        if actual_exe != want_canon {
            return Err("子进程可执行映像与预期 Node 运行时不符".to_owned());
        }
    }

    Ok(VerifiedChildProcess {
        pid: child_pid,
        proc_dir_fd,
        start_ticks,
    })
}

#[cfg(target_os = "linux")]
fn still_matches_impl(v: &VerifiedChildProcess) -> bool {
    use std::os::fd::AsRawFd;
    // 确认持有的 /proc/<pid> 目录 FD 仍然有效且 starttime 未变（防极端 PID 回绕）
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
fn open_verified_impl(
    child_pid: u32,
    _expected_parent_pid: u32,
    _expected_exe: Option<&Path>,
    _slot_created_mark: u64,
) -> Result<VerifiedChildProcess, String> {
    Ok(VerifiedChildProcess { pid: child_pid })
}

#[cfg(all(unix, not(target_os = "linux")))]
fn still_matches_impl(_v: &VerifiedChildProcess) -> bool {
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
    // SAFETY: FILETIME 为 POD 结构，GetSystemTimeAsFileTime 无失败路径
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

    // SAFETY: 标准 Toolhelp 进程快照遍历读取 th32ParentProcessID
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
    // SAFETY: handle 为具 PROCESS_QUERY_LIMITED_INFORMATION 权限的有效进程句柄
    unsafe {
        let mut buf = vec![0u16; 32768];
        let mut size = buf.len() as u32;
        if QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut size) == 0 {
            return None;
        }
        Some(String::from_utf16_lossy(&buf[..size as usize]))
    }
}

#[cfg(windows)]
fn open_verified_impl(
    child_pid: u32,
    expected_parent_pid: u32,
    expected_exe: Option<&Path>,
    slot_created_mark: u64,
) -> Result<VerifiedChildProcess, String> {
    use windows_sys::Win32::Foundation::{CloseHandle, FILETIME};
    use windows_sys::Win32::System::Threading::{
        GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
    };

    // SAFETY: 打开目标子进程受限查询与同步句柄；保持此句柄可阻止 Windows 在退出后复用该 PID
    let handle = unsafe {
        OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
            0,
            child_pid,
        )
    };
    if handle.is_null() {
        return Err(format!("无法打开目标子进程句柄 (PID={child_pid})"));
    }

    // 校验进程创建时间不早于槽位创建时刻（允许 100ms 时钟粒度余量 = 1_000_000 * 100ns）
    let created_ok = unsafe {
        let mut create_ft: FILETIME = std::mem::zeroed();
        let mut exit_ft: FILETIME = std::mem::zeroed();
        let mut kernel_ft: FILETIME = std::mem::zeroed();
        let mut user_ft: FILETIME = std::mem::zeroed();
        if GetProcessTimes(
            handle,
            &mut create_ft,
            &mut exit_ft,
            &mut kernel_ft,
            &mut user_ft,
        ) != 0
        {
            let created =
                ((create_ft.dwHighDateTime as u64) << 32) | (create_ft.dwLowDateTime as u64);
            created + 1_000_000 >= slot_created_mark
        } else {
            false
        }
    };
    if !created_ok {
        unsafe { CloseHandle(handle) };
        return Err("子进程创建时间早于密钥管道槽位".to_owned());
    }

    if query_parent_pid_windows(child_pid) != Some(expected_parent_pid) {
        unsafe { CloseHandle(handle) };
        return Err("目标进程不是预期父 Core 的直接子进程".to_owned());
    }

    if let Some(want_exe) = expected_exe {
        let want_key = crate::platform::path_key(&want_exe.to_string_lossy());
        let actual_ok = query_process_image_windows(handle)
            .is_some_and(|img| crate::platform::path_key(&img) == want_key);
        if !actual_ok {
            unsafe { CloseHandle(handle) };
            return Err("子进程可执行映像与内置 Node 运行时不符".to_owned());
        }
    }

    Ok(VerifiedChildProcess {
        pid: child_pid,
        handle: handle as usize,
    })
}

#[cfg(windows)]
fn still_matches_impl(v: &VerifiedChildProcess) -> bool {
    use windows_sys::Win32::Foundation::WAIT_TIMEOUT;
    use windows_sys::Win32::System::Threading::WaitForSingleObject;
    // 持有 HANDLE 期间 Windows 绝不会把该 PID 分配给新进程；再确认尚未退出（WAIT_TIMEOUT）
    // SAFETY: v.handle 为有效 SYNCHRONIZE 进程句柄
    unsafe { WaitForSingleObject(v.handle as *mut std::ffi::c_void, 0) == WAIT_TIMEOUT }
}

#[cfg(windows)]
pub(crate) fn spawn_server(
    key: ZeroizingKey,
    slot: Arc<PipeSlot>,
    _tmp_dir: &Path,
    token: &str,
) -> io::Result<String> {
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
            return Err(io::Error::last_os_error());
        }
        h as usize
    };

    std::thread::spawn(move || {
        unsafe {
            let handle = handle_raw as *mut std::ffi::c_void;
            let ev = CreateEventW(std::ptr::null(), 1, 0, std::ptr::null());
            let deadline = Instant::now() + PIPE_TIMEOUT;

            if !ev.is_null() {
                while !slot.is_cancelled() && Instant::now() < deadline {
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
                                if slot.is_cancelled() || Instant::now() >= deadline {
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
                        // 非目标进程抢连：仅断开该客户端并回到同一管道句柄继续监听，直至原截止时间
                        DisconnectNamedPipe(handle);
                        continue;
                    }

                    // 核验通过：在同一截止时间内完成 32 字节写入与 1 字节客户端读取确认（无无限阻塞 FlushFileBuffers）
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
    });

    Ok(pipe_name)
}

#[cfg(windows)]
unsafe fn wait_overlapped_until(
    handle: *mut std::ffi::c_void,
    ov: &windows_sys::Win32::System::IO::OVERLAPPED,
    ev: *mut std::ffi::c_void,
    slot: &PipeSlot,
    deadline: Instant,
    transferred: &mut u32,
) -> bool {
    use windows_sys::Win32::Foundation::WAIT_OBJECT_0;
    use windows_sys::Win32::System::IO::{CancelIoEx, GetOverlappedResult};
    use windows_sys::Win32::System::Threading::WaitForSingleObject;

    unsafe {
        loop {
            if slot.is_cancelled() || Instant::now() >= deadline {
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

/// 供跨平台单元测试连接的客户端辅助函数（Windows 发送 1 字节读取确认）。
#[cfg(test)]
pub(crate) fn test_connect_and_read(pipe_name: &str) -> io::Result<[u8; 32]> {
    #[cfg(unix)]
    {
        use std::io::{Read, Write};
        use std::os::unix::net::UnixStream;
        use std::time::Duration;
        let mut s = UnixStream::connect(pipe_name)?;
        s.set_read_timeout(Some(Duration::from_secs(2)))?;
        let mut buf = [0u8; 32];
        s.read_exact(&mut buf)?;
        let _ = s.write_all(&[PIPE_ACK_BYTE]);
        Ok(buf)
    }
    #[cfg(windows)]
    {
        use std::fs::OpenOptions;
        use std::io::{Read, Write};
        let mut f = OpenOptions::new().read(true).write(true).open(pipe_name)?;
        let mut buf = [0u8; 32];
        f.read_exact(&mut buf)?;
        let _ = f.write_all(&[PIPE_ACK_BYTE]);
        let _ = f.flush();
        Ok(buf)
    }
}
