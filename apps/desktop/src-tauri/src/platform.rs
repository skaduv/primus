//! 平台差异集中在此（Windows / macOS / Linux）。第 20 章。
//!
//! 当前提供数据目录（第 4 章）需要的能力：当前用户标识、用户目录 ACL、`data` 修复引导与提权修复。
//! Windows 为完整实现；macOS / Linux 只提供让薄壳能编译、单测能运行的最小实现，
//! 完整适配见开发计划 P3（第 19、21 周）。

use std::io;
use std::path::Path;

use crate::paths::RepairChoice;

pub(crate) mod proxy;
pub(crate) mod sealed_pipe;
pub(crate) mod speech;
pub(crate) mod toast;
pub(crate) mod webview_permissions;

/// 安装包下载页：修复引导中“重新安装到其他目录”打开它。
pub(crate) const REINSTALL_URL: &str = "https://github.com/skaduv/primus-releases/releases";

/// 一般提示弹窗的标题。
const APP_TITLE: &str = "乾元 Primus";
/// 修复引导的标题。
const GUIDE_TITLE: &str = "乾元 Primus：数据目录不可写";

/// WebView2 的环境变量优先于 builder 参数与 UserDataFolder 注册表策略。
/// 启动时固定为已准备好的用户目录，不能只清除继承的覆盖值。
pub(crate) fn configure_webview_data_dir(path: &Path) {
    #[cfg(windows)]
    // SAFETY: Windows 上修改进程环境是线程安全的；仅在创建 WebView2 前调用。
    unsafe {
        std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", path);
    }
    #[cfg(not(windows))]
    let _ = path;
}

/// `users/<SID>` 期望 DACL 里一条 ACE 的受托人类别（比对用，不涉及具体 SID）。
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AceTrustee {
    /// 当前进程令牌的用户
    CurrentUser,
    /// LocalSystem
    System,
    /// 其他任何主体
    Other,
}

/// 从安全描述符读出的一条 ACE 摘要。
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct AceSummary {
    /// `ACE_HEADER.AceType`
    pub ace_type: u8,
    /// `ACE_HEADER.AceFlags`
    pub flags: u8,
    /// 访问掩码
    pub mask: u32,
    pub trustee: AceTrustee,
}

/// `ACCESS_ALLOWED_ACE_TYPE`（winnt.h）。
const ACE_TYPE_ALLOWED: u8 = 0;
/// `OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE`：可继承到子文件与子目录，且不是继承来的 ACE。
const ACE_FLAGS_INHERITABLE: u8 = 0x01 | 0x02;
/// `FILE_ALL_ACCESS`（winnt.h）。
const MASK_FILE_ALL_ACCESS: u32 = 0x001F_01FF;

/// 已存在的 `users/<SID>` 的 DACL 是否已经是 [`secure_user_dir`] 要设的样子：受保护（不继承上级）、
/// 恰好两条显式的允许 ACE——当前用户与 SYSTEM 各一条，可继承到子目录与文件、完全控制，没有其他 ACE。
/// 一致时启动不再重设 DACL：`SetSecurityInfo(PROTECTED_DACL)` 会把可继承 ACE 递归传播到其下全部文件
/// （会话、检查点对象库等可达数万个文件），是启动最慢的一步。任何差异（多一条、少一条、掩码 / 标志不同、
/// 未受保护、空 DACL）都返回 false，由调用方重设，所以比对只会多重设、不会漏纠正。
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
pub(crate) fn user_dir_dacl_is_expected(protected: bool, aces: Option<&[AceSummary]>) -> bool {
    let Some(aces) = aces else {
        // 空 DACL（NULL）= 所有人完全控制
        return false;
    };
    if !protected || aces.len() != 2 {
        return false;
    }
    let well_formed = |a: &AceSummary| {
        a.ace_type == ACE_TYPE_ALLOWED
            && a.flags == ACE_FLAGS_INHERITABLE
            && a.mask == MASK_FILE_ALL_ACCESS
    };
    if !aces.iter().all(well_formed) {
        return false;
    }
    let count = |t: AceTrustee| aces.iter().filter(|a| a.trustee == t).count();
    count(AceTrustee::CurrentUser) == 1 && count(AceTrustee::System) == 1
}

/// `INHERITED_ACE`（winnt.h）：从上级继承来的 ACE。
const ACE_FLAG_INHERITED: u8 = 0x10;

/// 子树继承校验用的 ACE 摘要：类型、标志、访问掩码与受托人 SID 的原始字节（允许 / 拒绝以外的类型掩码为 0、SID 为空）。
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AceEntry {
    pub ace_type: u8,
    pub flags: u8,
    pub mask: u32,
    pub sid: Vec<u8>,
}

/// `OBJECT_INHERIT_ACE`：继承到子文件（子目录上只留仅继承副本）
const ACE_FLAG_OBJECT_INHERIT: u8 = 0x01;
/// `CONTAINER_INHERIT_ACE`：继承到子目录
const ACE_FLAG_CONTAINER_INHERIT: u8 = 0x02;
/// `NO_PROPAGATE_INHERIT_ACE`：只继承一层
const ACE_FLAG_NO_PROPAGATE: u8 = 0x04;
/// `INHERIT_ONLY_ACE`：仅继承，不作用于本对象
const ACE_FLAG_INHERIT_ONLY: u8 = 0x08;

/// 按文件对象的通用映射（`GENERIC_READ` → `FILE_GENERIC_READ` 等）把通用权限位换成具体权限；
/// 继承到子项的有效 ACE 由系统做同样的映射，仅继承副本保留通用位，两边都映射后才能比较。
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
fn map_generic_file(mask: u32) -> u32 {
    const GENERIC_READ: u32 = 0x8000_0000;
    const GENERIC_WRITE: u32 = 0x4000_0000;
    const GENERIC_EXECUTE: u32 = 0x2000_0000;
    const GENERIC_ALL: u32 = 0x1000_0000;
    const FILE_GENERIC_READ: u32 = 0x0012_0089;
    const FILE_GENERIC_WRITE: u32 = 0x0012_0116;
    const FILE_GENERIC_EXECUTE: u32 = 0x0012_00A0;
    let mut out = mask & !(GENERIC_READ | GENERIC_WRITE | GENERIC_EXECUTE | GENERIC_ALL);
    if mask & GENERIC_READ != 0 {
        out |= FILE_GENERIC_READ;
    }
    if mask & GENERIC_WRITE != 0 {
        out |= FILE_GENERIC_WRITE;
    }
    if mask & GENERIC_EXECUTE != 0 {
        out |= FILE_GENERIC_EXECUTE;
    }
    if mask & GENERIC_ALL != 0 {
        out |= MASK_FILE_ALL_ACCESS;
    }
    out
}

/// 上级的可继承 ACE `p` 按继承规则能否落到这一类子项上，成为子项的继承 ACE `c`（不看 SID 与掩码）：
/// - 子文件：只有带 OI 的上级 ACE 会继承到文件（只带 CI 的不会）；
/// - 子目录：带 CI 的上级 ACE 继承为子目录的 ACE；只带 OI（且没有 NO_PROPAGATE）的只在子目录上留下仅继承副本，
///   不作用于子目录本身，所以子目录上的有效 ACE 不能由它解释。子目录 ACE 继续向下的传播范围不能超出上级：
///   OI / CI 只能是上级有的，上级带 NO_PROPAGATE 时继承下来的 ACE 不再带 OI / CI
///   （否则递归时子目录多出的 OI / CI 会去解释上级本不给的下级权限）。
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
fn inherits_to(p: &AceEntry, c: &AceEntry, child_is_dir: bool) -> bool {
    if child_is_dir {
        let propagate = c.flags & ACE_FLAGS_INHERITABLE;
        let within =
            propagate & !p.flags == 0 && (p.flags & ACE_FLAG_NO_PROPAGATE == 0 || propagate == 0);
        within
            && (p.flags & ACE_FLAG_CONTAINER_INHERIT != 0
                || (p.flags & ACE_FLAG_OBJECT_INHERIT != 0
                    && p.flags & ACE_FLAG_NO_PROPAGATE == 0
                    && c.flags & ACE_FLAG_INHERIT_ONLY != 0))
    } else {
        p.flags & ACE_FLAG_OBJECT_INHERIT != 0
    }
}

/// CREATOR OWNER / CREATOR GROUP / CREATOR OWNER SERVER / CREATOR GROUP SERVER（S-1-3-0 ~ S-1-3-3）
/// 继承到子项时换成子项的实际所有者 / 主要组：返回对应的子项 SID，其他 SID 返回 `None`
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
fn creator_target<'a>(sid: &[u8], owner: &'a [u8], group: &'a [u8]) -> Option<&'a [u8]> {
    if sid.len() != 12 || sid[..8] != [1, 1, 0, 0, 0, 0, 0, 3] || sid[9..] != [0, 0, 0] {
        return None;
    }
    match sid[8] {
        0 | 2 => Some(owner),
        1 | 3 => Some(group),
        _ => None,
    }
}

/// `ACCESS_DENIED_ACE_TYPE`（winnt.h）
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
const ACE_TYPE_DENIED: u8 = 1;

/// BUILTIN\Administrators（S-1-5-32-544）
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
const ADMINISTRATORS_SID: [u8; 16] = [1, 2, 0, 0, 0, 0, 0, 5, 32, 0, 0, 0, 0x20, 2, 0, 0];

/// `users/<SID>` 子树里一个未受保护（继承上级）的子项，继承来的 ACE 是否都能由其上级目录的可继承 ACE 解释：
/// 类型与受托人 SID 相同、按子项类型（文件 / 目录，见 [`inherits_to`]）确实会继承下来、且按通用映射后
/// 子项的访问掩码不超出上级（同 SID 的只读 ACE 解释不了完全控制）。不能解释的就是同卷移入时保留下来的
/// 过期继承 ACE（Windows 同卷移动保留原权限，例如原位置给 Users / Everyone 的权限）：根 DACL 仍然匹配，
/// 需要在根上重设受保护 DACL、向子树重新传播来清除。显式 ACE（用户或其他程序自行添加的）不在此列，
/// 与重设时的传播行为一致（传播不覆盖显式 ACE，其下级照常继承它们）。
/// - `child` 为 `None` 表示 NULL DACL（任何人完全访问，不同于空 DACL）：未受保护的子项有它一定要重设；
/// - 上级的 CREATOR 类 ACE 只解释子项上对应的实际所有者 / 主要组（`owner` / `group`）且不带传播位（OI / CI）的有效 ACE，
///   以及保留 CREATOR SID 的仅继承副本；
/// - 不放宽访问的继承 ACE 不算过期：拒绝 ACE，以及给 Administrators 的允许 ACE（管理员本可取得所有权；
///   从用户 `%TEMP%` 等位置改名移入的文件都带它，算作过期会让每次启动都重新传播）。
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
pub(crate) fn inherited_aces_explained(
    parent: &[AceEntry],
    child: Option<&[AceEntry]>,
    child_is_dir: bool,
    owner: &[u8],
    group: &[u8],
) -> bool {
    let Some(child) = child else {
        return false;
    };
    let inheritable: Vec<&AceEntry> = parent
        .iter()
        .filter(|a| a.flags & ACE_FLAGS_INHERITABLE != 0)
        .collect();
    child
        .iter()
        .filter(|c| c.flags & ACE_FLAG_INHERITED != 0)
        .filter(|c| c.ace_type != ACE_TYPE_DENIED && c.sid != ADMINISTRATORS_SID)
        .all(|c| {
            let granted = map_generic_file(c.mask);
            inheritable.iter().any(|p| {
                p.ace_type == c.ace_type
                    && inherits_to(p, c, child_is_dir)
                    && granted & !map_generic_file(p.mask) == 0
                    && (p.sid == c.sid
                        || (c.flags & ACE_FLAGS_INHERITABLE == 0
                            && creator_target(&p.sid, owner, group)
                                .is_some_and(|t| !t.is_empty() && t == c.sid.as_slice())))
            })
        })
}

/// 固定住身份的目录（临时目录清理按路径遍历、删除子项时用，`maintenance.rs`）：打开时不跟随符号链接 / 目录联接，
/// 持有期间这个路径不会被换成别的目录或链接。
/// - Windows：句柄不共享删除（不带 `FILE_SHARE_DELETE`），持有期间该目录不能被重命名、删除或替换成联接，
///   按路径的枚举与删除都落在同一个目录上；递归时每层都持有，祖先目录同样固定；
/// - 其他平台（尚未发布，第 1 章 C3）：以 `O_NOFOLLOW | O_DIRECTORY` 打开，并用 [`PinnedDir::still_at`]
///   按设备号与 inode 复核，尽力而为。
pub(crate) struct PinnedDir {
    _file: std::fs::File,
    #[cfg(unix)]
    id: (u64, u64),
}

impl PinnedDir {
    /// 以不跟随链接的方式打开并固定 `path`；它是符号链接 / 目录联接 / 其他重解析点或不是目录时返回 `Ok(None)`。
    pub(crate) fn open(path: &Path) -> io::Result<Option<Self>> {
        #[cfg(windows)]
        {
            use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
            use windows_sys::Win32::Storage::FileSystem::{
                FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS,
                FILE_FLAG_OPEN_REPARSE_POINT, FILE_LIST_DIRECTORY, FILE_READ_ATTRIBUTES,
                FILE_SHARE_READ, FILE_SHARE_WRITE,
            };
            // 只要属性访问的句柄不参与共享检查（不共享删除也拦不住重命名），必须带 FILE_LIST_DIRECTORY
            let file = std::fs::OpenOptions::new()
                .access_mode(FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES)
                .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
                .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
                .open(path)?;
            let meta = file.metadata()?;
            if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 || !meta.is_dir() {
                return Ok(None);
            }
            Ok(Some(Self { _file: file }))
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
            let file = match std::fs::OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_NOFOLLOW | libc::O_DIRECTORY)
                .open(path)
            {
                Ok(file) => file,
                Err(e) if matches!(e.raw_os_error(), Some(libc::ELOOP | libc::ENOTDIR)) => {
                    return Ok(None);
                }
                Err(e) => return Err(e),
            };
            let meta = file.metadata()?;
            if !meta.is_dir() {
                return Ok(None);
            }
            Ok(Some(Self {
                _file: file,
                id: (meta.dev(), meta.ino()),
            }))
        }
        #[cfg(not(any(windows, unix)))]
        {
            let _ = path;
            Ok(None)
        }
    }

    /// `path` 仍指向这个目录（Windows 上持有句柄即保证，恒为 true）
    pub(crate) fn still_at(&self, path: &Path) -> bool {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            std::fs::symlink_metadata(path)
                .is_ok_and(|m| m.is_dir() && (m.dev(), m.ino()) == self.id)
        }
        #[cfg(not(unix))]
        {
            let _ = path;
            true
        }
    }
}

/// 修复引导正文（第 3.7 节）。`repairable` 为 false 时不提供“以管理员身份修复”。
pub(crate) fn guide_text(detail: &str, repairable: bool) -> String {
    if repairable {
        format!(
            "{detail}\n\n乾元的所有数据（会话、配置、日志）只保存在安装目录下的 data 文件夹，\
             不会改存到 AppData。\n\n\
             · 选择“是”：以管理员身份修复 data 文件夹的写入权限\n\
             · 选择“否”：打开下载页，重新安装到其他目录（如 D:\\Primus）\n\
             · 选择“取消”：退出"
        )
    } else {
        format!(
            "{detail}\n\n乾元不会改存到 AppData。请换一个当前用户可写的数据目录\
             （--data-dir），或重新安装到其他目录。\n\n\
             · 选择“是”：打开下载页，重新安装到其他目录\n\
             · 选择“否”：退出"
        )
    }
}

/// 路径比较用的键（会话索引按工作区过滤，ADR 0006）：Windows 上不区分大小写、`/` 与 `\` 等价；
/// 去掉末尾分隔符（根目录除外）。
pub(crate) fn path_key(path: &str) -> String {
    path_key_for(path, cfg!(windows))
}

/// 按文件比较用的一组键（会话文件占用检查）：两组键有任一相同即视为同一文件（[`keys_overlap`]）。
///
/// - 文件系统身份（文件存在时；跟随符号链接；Unix 为 dev + ino，Windows 为卷序列号 + 文件索引）：同一文件的
///   硬链接、符号链接、`.` 段与短名得到同一个键。
/// - 路径键：先解析符号链接、`.` 段与 Windows 短名（`canonicalize`），解析得到的路径与原路径各一个
///   （Windows 上去掉 `canonicalize` 加的 `\\?\` 前缀），再按 [`path_key`] 规范化。
///
/// 路径键总是带上：登记时身份查询失败（文件暂不存在、临时打不开）的条目只有路径键，之后同一文件取得身份时
/// 两边仍能按路径键对上，不会因为键的种类不同而把同一文件当作两个。
pub(crate) fn file_keys(path: &Path) -> Vec<String> {
    file_keys_with(path, file_system_id)
}

/// [`file_keys`] 的实现；`identity` 可替换，便于测试模拟身份查询失败。
pub(crate) fn file_keys_with(
    path: &Path,
    identity: impl FnOnce(&Path) -> Option<String>,
) -> Vec<String> {
    let mut keys = Vec::with_capacity(3);
    keys.extend(identity(path));
    let resolved = std::fs::canonicalize(path).ok();
    for p in resolved.as_deref().into_iter().chain([path]) {
        if let Some(p) = p.to_str() {
            let key = path_key(strip_verbatim_prefix(p, cfg!(windows)));
            if !keys.contains(&key) {
                keys.push(key);
            }
        }
    }
    keys
}

/// 两组 [`file_keys`] 是否指向同一文件（有任一相同的键）。
pub(crate) fn keys_overlap(a: &[String], b: &[String]) -> bool {
    a.iter().any(|k| b.contains(k))
}

/// 去掉 Windows 的 `\\?\` 前缀（`\\?\UNC\` 网络路径保留原样，二者都经 `canonicalize` 时仍一致）。
fn strip_verbatim_prefix(path: &str, windows: bool) -> &str {
    match path.strip_prefix(r"\\?\") {
        Some(rest) if windows && !rest.starts_with(r"UNC\") => rest,
        _ => path,
    }
}

fn path_key_for(path: &str, windows: bool) -> String {
    let (mut key, sep) = if windows {
        (path.replace('/', "\\").to_lowercase(), '\\')
    } else {
        (path.to_owned(), '/')
    };
    while key.ends_with(sep) {
        let rest = &key[..key.len() - 1];
        // 保留根目录：`/`、`c:\`
        let is_root = rest.is_empty() || (windows && rest.len() == 2 && rest.ends_with(':'));
        if is_root {
            break;
        }
        key.pop();
    }
    key
}

/// 自动更新（ADR 0007）：安装器结束后以当前身份重新打开 Primus 的 PowerShell 脚本。
/// `handle` 是继承给 PowerShell 的安装器进程句柄（只有 SYNCHRONIZE 权限）：按句柄等待，不按 PID
/// （非提权进程不一定能按 PID 打开提权的安装器进程，PID 也可能被复用）。路径中的单引号（含弯单引号）按 PowerShell 规则加倍。
/// `data_dir` 为 `--data-dir` 指定的数据目录（已解析为绝对路径）：重新打开时原样带上，否则新进程会改用默认目录。
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn relaunch_script(handle: usize, exe: &Path, data_dir: Option<&Path>) -> String {
    // PowerShell 把 ASCII 单引号和四种弯单引号（U+2018–U+201B）都当作单引号，单引号字符串里各自加倍即可
    let quote = |s: &str| {
        let mut out = String::with_capacity(s.len());
        for c in s.chars() {
            if matches!(c, '\'' | '\u{2018}' | '\u{2019}' | '\u{201A}' | '\u{201B}') {
                out.push(c);
            }
            out.push(c);
        }
        out
    };
    let exe = quote(&exe.to_string_lossy());
    // `--data-dir="<路径>"`：双引号用 [char]34 拼出（脚本本身不含双引号，整体作为一个参数传给 PowerShell）；
    // Windows 路径不含双引号，只需把结尾的反斜杠加倍，避免它转义收尾的引号（CommandLineToArgvW 规则）
    let args = data_dir
        .map(|dir| {
            let dir = dir.to_string_lossy();
            let trimmed = dir.trim_end_matches('\\');
            let tail = "\\".repeat((dir.len() - trimmed.len()) * 2);
            format!(
                " -ArgumentList ('{}=' + [char]34 + '{}{tail}' + [char]34)",
                crate::paths::DATA_DIR_ARG,
                quote(trimmed)
            )
        })
        .unwrap_or_default();
    format!(
        "$h = [Microsoft.Win32.SafeHandles.SafeWaitHandle]::new([IntPtr]::new({handle}), $true); \
         $w = [System.Threading.ManualResetEvent]::new($false); $w.SafeWaitHandle = $h; \
         [void]$w.WaitOne(); Start-Process -FilePath '{exe}'{args}"
    )
}

/// 能否找到 PowerShell（技术方案第 12.3 节）：与 Core 的 `powershell` 工具查找同样的位置——PATH 上的 `pwsh.exe`、
/// `%ProgramFiles%\PowerShell\7\pwsh.exe`、PATH 上的 `powershell.exe`、`<系统目录>\WindowsPowerShell\v1.0\powershell.exe`，
/// 任一存在即可（具体用哪个由 Core 决定）。只检查文件是否存在，不拉起进程，启动时调用不增加耗时。
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn powershell_available_in(
    system_dir: &Path,
    program_files: Option<&std::ffi::OsStr>,
    path_var: Option<&std::ffi::OsStr>,
) -> bool {
    let mut candidates = vec![
        system_dir
            .join("WindowsPowerShell")
            .join("v1.0")
            .join("powershell.exe"),
    ];
    if let Some(dir) = program_files.filter(|d| !d.is_empty()) {
        candidates.push(Path::new(dir).join("PowerShell").join("7").join("pwsh.exe"));
    }
    if let Some(path_var) = path_var {
        for dir in std::env::split_paths(path_var).filter(|d| d.is_absolute()) {
            candidates.push(dir.join("pwsh.exe"));
            candidates.push(dir.join("powershell.exe"));
        }
    }
    candidates.iter().any(|file| file.is_file())
}

/// 启动一个不需要结果的外部程序（打开文件、在文件夹中显示）：不继承标准输入输出，后台线程回收退出状态（避免僵尸进程）。
fn spawn_detached(mut command: std::process::Command) -> io::Result<()> {
    use std::process::Stdio;
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

#[cfg(windows)]
pub(crate) use windows_impl::*;

#[cfg(not(windows))]
pub(crate) use fallback_impl::*;

#[cfg(windows)]
mod windows_impl {
    use super::*;
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr::{null, null_mut};

    use windows_sys::Win32::Foundation::{
        CloseHandle, DUPLICATE_SAME_ACCESS, DuplicateHandle, ERROR_ACCESS_DENIED,
        ERROR_ALREADY_EXISTS, ERROR_CANCELLED, ERROR_SUCCESS, GetLastError, HANDLE,
        INVALID_HANDLE_VALUE, LocalFree, WIN32_ERROR,
    };
    use windows_sys::Win32::Security::Authorization::{
        ConvertSidToStringSidW, EXPLICIT_ACCESS_W, GRANT_ACCESS, GetSecurityInfo, SE_FILE_OBJECT,
        SET_ACCESS, SetEntriesInAclW, SetSecurityInfo, TRUSTEE_IS_SID, TRUSTEE_IS_USER,
        TRUSTEE_IS_WELL_KNOWN_GROUP, TRUSTEE_W,
    };
    use windows_sys::Win32::Security::{
        ACCESS_ALLOWED_ACE, ACE_HEADER, ACL, CreateWellKnownSid, DACL_SECURITY_INFORMATION,
        EqualSid, GROUP_SECURITY_INFORMATION, GetAce, GetLengthSid, GetSecurityDescriptorControl,
        GetTokenInformation, InitializeSecurityDescriptor, NO_INHERITANCE,
        OWNER_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR,
        PSID, SE_DACL_PROTECTED, SECURITY_ATTRIBUTES, SECURITY_DESCRIPTOR, SECURITY_MAX_SID_SIZE,
        SUB_CONTAINERS_AND_OBJECTS_INHERIT, SetSecurityDescriptorControl,
        SetSecurityDescriptorDacl, SetSecurityDescriptorOwner, TOKEN_QUERY, TOKEN_USER, TokenUser,
        WELL_KNOWN_SID_TYPE, WinBuiltinAdministratorsSid, WinBuiltinUsersSid,
        WinCreatorOwnerRightsSid, WinLocalSystemSid,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, CreateDirectoryW, CreateFileW, DELETE, FILE_ADD_SUBDIRECTORY,
        FILE_ALL_ACCESS, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT,
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_EXECUTE,
        FILE_GENERIC_READ, FILE_GENERIC_WRITE, FILE_LIST_DIRECTORY, FILE_READ_ATTRIBUTES,
        FILE_READ_EA, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_TRAVERSE,
        GetFileInformationByHandle, GetFinalPathNameByHandleW, OPEN_EXISTING, READ_CONTROL,
        SYNCHRONIZE, WRITE_DAC,
    };
    use windows_sys::Win32::System::SystemInformation::GetSystemDirectoryW;
    use windows_sys::Win32::System::Threading::{
        CREATE_BREAKAWAY_FROM_JOB, CREATE_NO_WINDOW, GetCurrentProcess, GetCurrentThread,
        GetExitCodeProcess, INFINITE, OpenProcessToken, SetThreadPriority,
        THREAD_MODE_BACKGROUND_BEGIN, WaitForSingleObject,
    };
    use windows_sys::Win32::UI::Shell::{
        SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW, ShellExecuteExW, ShellExecuteW,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        IDNO, IDYES, MB_ICONERROR, MB_ICONINFORMATION, MB_ICONWARNING, MB_OK, MB_SETFOREGROUND,
        MB_TOPMOST, MB_YESNO, MB_YESNOCANCEL, MessageBoxW, SW_HIDE, SW_SHOWNORMAL,
    };

    /// `SECURITY_DESCRIPTOR_REVISION`（winnt.h），windows-sys 中位于另一个 feature，这里直接定义。
    const SECURITY_DESCRIPTOR_REVISION: u32 = 1;

    /// 以 NUL 结尾的 UTF-16 字符串。
    fn wide(s: impl AsRef<OsStr>) -> Vec<u16> {
        s.as_ref().encode_wide().chain(std::iter::once(0)).collect()
    }

    fn win32_err(code: WIN32_ERROR) -> io::Error {
        io::Error::from_raw_os_error(code as i32)
    }

    /// 自动关闭的内核句柄。
    struct OwnedHandle(HANDLE);
    impl Drop for OwnedHandle {
        fn drop(&mut self) {
            // SAFETY: 句柄由本进程打开且只关闭一次
            unsafe { CloseHandle(self.0) };
        }
    }

    /// 由 LocalAlloc 分配、需 LocalFree 释放的内存（ACL、SID 字符串、安全描述符）。
    struct LocalBox<T>(*mut T);
    impl<T> Drop for LocalBox<T> {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: 指针由 Win32 API 用 LocalAlloc 分配
                unsafe { LocalFree(self.0.cast()) };
            }
        }
    }

    /// 当前进程令牌中的用户 SID（TOKEN_USER 缓冲区，SID 指针指向缓冲区内部）。
    struct TokenUserBuf(Vec<u64>);
    impl TokenUserBuf {
        fn current() -> io::Result<Self> {
            let mut token: HANDLE = null_mut();
            // SAFETY: 输出参数指向有效的局部变量
            if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
                return Err(io::Error::last_os_error());
            }
            let token = OwnedHandle(token);
            let mut len = 0u32;
            // SAFETY: 第一次调用只取所需长度
            unsafe { GetTokenInformation(token.0, TokenUser, null_mut(), 0, &mut len) };
            if len == 0 {
                return Err(io::Error::last_os_error());
            }
            // u64 缓冲区保证 TOKEN_USER 的对齐
            let mut buf = vec![0u64; (len as usize).div_ceil(8)];
            // SAFETY: 缓冲区长度不小于 len
            if unsafe {
                GetTokenInformation(token.0, TokenUser, buf.as_mut_ptr().cast(), len, &mut len)
            } == 0
            {
                return Err(io::Error::last_os_error());
            }
            Ok(Self(buf))
        }

        fn sid(&self) -> PSID {
            // SAFETY: 缓冲区由 GetTokenInformation(TokenUser) 填充，开头即 TOKEN_USER
            unsafe { (*(self.0.as_ptr() as *const TOKEN_USER)).User.Sid }
        }
    }

    /// 众所周知的 SID（SYSTEM、Users 组）。
    struct WellKnownSid([u8; SECURITY_MAX_SID_SIZE as usize]);
    impl WellKnownSid {
        fn new(kind: WELL_KNOWN_SID_TYPE) -> io::Result<Self> {
            let mut sid = Self([0; SECURITY_MAX_SID_SIZE as usize]);
            let mut size = SECURITY_MAX_SID_SIZE;
            // SAFETY: 缓冲区大小为 SECURITY_MAX_SID_SIZE
            if unsafe { CreateWellKnownSid(kind, null_mut(), sid.0.as_mut_ptr().cast(), &mut size) }
                == 0
            {
                return Err(io::Error::last_os_error());
            }
            Ok(sid)
        }
        fn psid(&mut self) -> PSID {
            self.0.as_mut_ptr().cast()
        }
    }

    /// 可继承到子目录与文件的 ACE。
    fn explicit_access(
        sid: PSID,
        permissions: u32,
        mode: i32,
        trustee_type: i32,
    ) -> EXPLICIT_ACCESS_W {
        explicit_access_with(
            sid,
            permissions,
            mode,
            trustee_type,
            SUB_CONTAINERS_AND_OBJECTS_INHERIT,
        )
    }

    fn explicit_access_with(
        sid: PSID,
        permissions: u32,
        mode: i32,
        trustee_type: i32,
        inheritance: u32,
    ) -> EXPLICIT_ACCESS_W {
        EXPLICIT_ACCESS_W {
            grfAccessPermissions: permissions,
            grfAccessMode: mode,
            grfInheritance: inheritance,
            Trustee: TRUSTEE_W {
                TrusteeForm: TRUSTEE_IS_SID,
                TrusteeType: trustee_type,
                ptstrName: sid.cast(),
                ..Default::default()
            },
        }
    }

    /// 以不跟随重解析点的方式打开目录句柄；目录是 symlink、junction 等重解析点或不是目录时报错。
    /// 之后的检查与 DACL 修改都基于同一句柄，避免路径检查与使用之间的竞争。
    fn open_dir_no_follow(dir: &Path, access: u32) -> io::Result<OwnedHandle> {
        let path = wide(dir);
        // SAFETY: path 以 NUL 结尾
        let handle = unsafe {
            CreateFileW(
                path.as_ptr(),
                access,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                null(),
                OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
                null_mut(),
            )
        };
        if handle == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        let handle = OwnedHandle(handle);
        // SAFETY: 全零是 BY_HANDLE_FILE_INFORMATION 的合法初值
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        // SAFETY: 句柄有效，info 指向有效内存
        if unsafe { GetFileInformationByHandle(handle.0, &mut info) } == 0 {
            return Err(io::Error::last_os_error());
        }
        if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "目录是符号链接或 junction 等重解析点，拒绝使用",
            ));
        }
        if info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY == 0 {
            return Err(io::Error::new(io::ErrorKind::NotADirectory, "不是目录"));
        }
        Ok(handle)
    }

    /// 读取句柄对象的安全信息：返回安全描述符（持有内存）与指向其内部的所有者、DACL。
    fn get_security(
        handle: &OwnedHandle,
        info: u32,
    ) -> io::Result<(LocalBox<core::ffi::c_void>, PSID, *mut ACL)> {
        get_security_raw(handle.0, info)
    }

    fn get_security_raw(
        handle: HANDLE,
        info: u32,
    ) -> io::Result<(LocalBox<core::ffi::c_void>, PSID, *mut ACL)> {
        let mut owner: PSID = null_mut();
        let mut dacl: *mut ACL = null_mut();
        let mut sd = null_mut();
        // SAFETY: 输出参数指向有效局部变量；安全描述符由 LocalFree 释放
        let code = unsafe {
            GetSecurityInfo(
                handle,
                SE_FILE_OBJECT,
                info,
                &mut owner,
                null_mut(),
                &mut dacl,
                null_mut(),
                &mut sd,
            )
        };
        if code != ERROR_SUCCESS {
            return Err(win32_err(code));
        }
        Ok((LocalBox(sd), owner, dacl))
    }

    /// 写入句柄对象的 DACL；`protected` 为 true 时同时禁止继承上级权限。
    fn set_dacl(handle: &OwnedHandle, acl: *const ACL, protected: bool) -> io::Result<()> {
        let mut info = DACL_SECURITY_INFORMATION;
        if protected {
            info |= PROTECTED_DACL_SECURITY_INFORMATION;
        }
        // SAFETY: 句柄与 acl 有效
        let code = unsafe {
            SetSecurityInfo(
                handle.0,
                SE_FILE_OBJECT,
                info,
                null_mut(),
                null_mut(),
                acl,
                null(),
            )
        };
        if code != ERROR_SUCCESS {
            return Err(win32_err(code));
        }
        Ok(())
    }

    /// 只含当前用户与 SYSTEM 两条可继承完全控制 ACE 的 ACL（SID 已复制进 ACL，与入参生命周期无关）。
    fn restricted_acl(user: &TokenUserBuf) -> io::Result<LocalBox<ACL>> {
        let mut system = WellKnownSid::new(WinLocalSystemSid)?;
        let entries = [
            explicit_access(user.sid(), FILE_ALL_ACCESS, SET_ACCESS, TRUSTEE_IS_USER),
            explicit_access(
                system.psid(),
                FILE_ALL_ACCESS,
                SET_ACCESS,
                TRUSTEE_IS_WELL_KNOWN_GROUP,
            ),
        ];
        let mut acl: *mut ACL = null_mut();
        // SAFETY: entries 中的 SID 在调用期间有效；不基于旧 ACL，结果只含这两条
        let code =
            unsafe { SetEntriesInAclW(entries.len() as u32, entries.as_ptr(), null(), &mut acl) };
        if code != ERROR_SUCCESS {
            return Err(win32_err(code));
        }
        Ok(LocalBox(acl))
    }

    /// 当前 Windows 用户的 SID 字符串，如 `S-1-5-21-…-1001`。
    pub(crate) fn current_user_id() -> io::Result<String> {
        let user = TokenUserBuf::current()?;
        let mut raw = null_mut();
        // SAFETY: SID 来自有效的 TOKEN_USER；输出字符串由 LocalFree 释放
        if unsafe { ConvertSidToStringSidW(user.sid(), &mut raw) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let raw = LocalBox(raw);
        // SAFETY: ConvertSidToStringSidW 返回以 NUL 结尾的 UTF-16 字符串
        let len = (0..).take_while(|&i| unsafe { *raw.0.add(i) } != 0).count();
        // SAFETY: 前 len 个元素均已初始化
        let slice = unsafe { std::slice::from_raw_parts(raw.0, len) };
        Ok(String::from_utf16_lossy(slice))
    }

    /// 已存在的 `users/<SID>` 可接受的所有者：当前用户；或 Administrators 组 / SYSTEM——管理员以提权方式运行时
    /// 新建对象的默认所有者是 Administrators 组，而普通用户无法把所有者设成这两者，所以它们不可能是其他普通用户预先创建的。
    fn is_trusted_owner(owner: PSID, user: &TokenUserBuf) -> io::Result<bool> {
        if owner.is_null() {
            return Ok(false);
        }
        // SAFETY: owner 指向调用方持有的安全描述符内部，user.sid() 指向 user 缓冲区，二者均有效
        if unsafe { EqualSid(owner, user.sid()) } != 0 {
            return Ok(true);
        }
        for kind in [WinBuiltinAdministratorsSid, WinLocalSystemSid] {
            let mut trusted = WellKnownSid::new(kind)?;
            // SAFETY: 两个 SID 均有效
            if unsafe { EqualSid(owner, trusted.psid()) } != 0 {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// ACE 类型（winnt.h），windows-sys 中位于另一个 feature，这里直接定义。
    const ACCESS_ALLOWED_ACE_TYPE: u8 = 0;
    // 纯函数比对用的常量必须与 Windows 头文件一致
    const _: () = assert!(super::MASK_FILE_ALL_ACCESS == FILE_ALL_ACCESS);
    const _: () = assert!(super::ACE_TYPE_ALLOWED == ACCESS_ALLOWED_ACE_TYPE);
    const _: () =
        assert!(super::ACE_FLAGS_INHERITABLE as u32 == SUB_CONTAINERS_AND_OBJECTS_INHERIT);
    const ACCESS_DENIED_ACE_TYPE: u8 = 1;

    /// `data/users` 上普通主体（Users 组、OWNER RIGHTS）允许拥有的全部权限：遍历、列出、新建子目录、读属性。
    /// 不含 DELETE、FILE_DELETE_CHILD、WRITE_DAC、WRITE_OWNER，因此其他用户无法删除、重命名 `users` 或其中他人的目录，
    /// 也无法改它的权限。
    const USERS_ROOT_LIMITED: u32 = FILE_TRAVERSE
        | FILE_LIST_DIRECTORY
        | FILE_ADD_SUBDIRECTORY
        | FILE_READ_ATTRIBUTES
        | FILE_READ_EA
        | READ_CONTROL
        | SYNCHRONIZE;

    /// 用给定 DACL（受保护）新建目录；`owner` 为 None 时用默认所有者。返回 `Ok(false)` 表示目录已存在。
    fn create_dir_with_dacl(dir: &Path, acl: *const ACL, owner: Option<PSID>) -> io::Result<bool> {
        let mut sd = SECURITY_DESCRIPTOR::default();
        let psd: *mut core::ffi::c_void = (&mut sd as *mut SECURITY_DESCRIPTOR).cast();
        // SAFETY: sd 为本地变量，acl 与 owner 在 CreateDirectoryW 返回前有效
        let ok = unsafe {
            InitializeSecurityDescriptor(psd, SECURITY_DESCRIPTOR_REVISION) != 0
                && owner.is_none_or(|o| SetSecurityDescriptorOwner(psd, o, 0) != 0)
                && SetSecurityDescriptorDacl(psd, 1, acl, 0) != 0
                && SetSecurityDescriptorControl(psd, SE_DACL_PROTECTED, SE_DACL_PROTECTED) != 0
        };
        if !ok {
            return Err(io::Error::last_os_error());
        }
        let attributes = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: psd,
            bInheritHandle: 0,
        };
        let path = wide(dir);
        // SAFETY: path 以 NUL 结尾，attributes 有效
        if unsafe { CreateDirectoryW(path.as_ptr(), &attributes) } != 0 {
            return Ok(true);
        }
        // SAFETY: 紧接失败的 API 调用读取错误码
        let code = unsafe { GetLastError() };
        if code == ERROR_ALREADY_EXISTS {
            Ok(false)
        } else {
            Err(win32_err(code))
        }
    }

    /// `data/users` 的 DACL（受保护）：SYSTEM 与 Administrators 完全控制（可继承）；Users 组与 OWNER RIGHTS
    /// 只有 [`USERS_ROOT_LIMITED`]（仅本目录）。OWNER RIGHTS 取消了创建者作为所有者隐含的 WRITE_DAC，
    /// 所以先启动的用户也不能事后放宽它。
    fn users_root_acl() -> io::Result<LocalBox<ACL>> {
        let mut system = WellKnownSid::new(WinLocalSystemSid)?;
        let mut admins = WellKnownSid::new(WinBuiltinAdministratorsSid)?;
        let mut users = WellKnownSid::new(WinBuiltinUsersSid)?;
        let mut owner_rights = WellKnownSid::new(WinCreatorOwnerRightsSid)?;
        let entries = [
            explicit_access(
                system.psid(),
                FILE_ALL_ACCESS,
                SET_ACCESS,
                TRUSTEE_IS_WELL_KNOWN_GROUP,
            ),
            explicit_access(
                admins.psid(),
                FILE_ALL_ACCESS,
                SET_ACCESS,
                TRUSTEE_IS_WELL_KNOWN_GROUP,
            ),
            explicit_access_with(
                users.psid(),
                USERS_ROOT_LIMITED,
                SET_ACCESS,
                TRUSTEE_IS_WELL_KNOWN_GROUP,
                NO_INHERITANCE,
            ),
            explicit_access_with(
                owner_rights.psid(),
                USERS_ROOT_LIMITED,
                SET_ACCESS,
                TRUSTEE_IS_WELL_KNOWN_GROUP,
                NO_INHERITANCE,
            ),
        ];
        let mut acl: *mut ACL = null_mut();
        // SAFETY: entries 中的 SID 在调用期间有效
        let code =
            unsafe { SetEntriesInAclW(entries.len() as u32, entries.as_ptr(), null(), &mut acl) };
        if code != ERROR_SUCCESS {
            return Err(win32_err(code));
        }
        Ok(LocalBox(acl))
    }

    /// 已存在的 `data/users` 的权限是否安全：DACL 受保护；除 SYSTEM、Administrators 外，任何允许 ACE 都不超出
    /// [`USERS_ROOT_LIMITED`]；所有者若不是 SYSTEM / Administrators / 当前用户，必须有 OWNER RIGHTS ACE 取消其隐含权限。
    fn users_root_is_safe(handle: &OwnedHandle, user: &TokenUserBuf) -> io::Result<bool> {
        let (sd, owner, dacl) = get_security(
            handle,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
        )?;
        let mut control = 0u16;
        let mut revision = 0u32;
        // SAFETY: sd 有效
        if unsafe { GetSecurityDescriptorControl(sd.0, &mut control, &mut revision) } == 0 {
            return Err(io::Error::last_os_error());
        }
        if control & SE_DACL_PROTECTED == 0 || dacl.is_null() {
            return Ok(false);
        }
        let mut system = WellKnownSid::new(WinLocalSystemSid)?;
        let mut admins = WellKnownSid::new(WinBuiltinAdministratorsSid)?;
        let mut owner_rights = WellKnownSid::new(WinCreatorOwnerRightsSid)?;
        // SAFETY: 以下 SID 指针均有效（owner、dacl 指向 sd 内部）
        let is = |a: PSID, b: PSID| unsafe { EqualSid(a, b) } != 0;
        let mut has_owner_rights = false;
        // SAFETY: dacl 非空且有效
        let count = unsafe { (*dacl).AceCount };
        for i in 0..u32::from(count) {
            let mut ace = null_mut();
            // SAFETY: i 小于 AceCount
            if unsafe { GetAce(dacl, i, &mut ace) } == 0 {
                return Err(io::Error::last_os_error());
            }
            // SAFETY: GetAce 返回指向 ACE 的有效指针，开头为 ACE_HEADER
            let header = unsafe { *(ace as *const ACE_HEADER) };
            match header.AceType {
                ACCESS_DENIED_ACE_TYPE => continue,
                ACCESS_ALLOWED_ACE_TYPE => {}
                // 对象 ACE、回调 ACE 等不应出现在这里
                _ => return Ok(false),
            }
            let allowed = ace as *const ACCESS_ALLOWED_ACE;
            // SAFETY: ACCESS_ALLOWED_ACE 的 SID 紧随 Mask 存放在 SidStart 处
            let (mask, sid) = unsafe {
                (
                    (*allowed).Mask,
                    std::ptr::addr_of!((*allowed).SidStart) as PSID,
                )
            };
            if is(sid, system.psid()) || is(sid, admins.psid()) {
                continue;
            }
            if mask & !USERS_ROOT_LIMITED != 0 {
                return Ok(false);
            }
            if is(sid, owner_rights.psid()) {
                has_owner_rights = true;
            }
        }
        let owner_ok = !owner.is_null()
            && (is(owner, system.psid())
                || is(owner, admins.psid())
                || is(owner, user.sid())
                || has_owner_rights);
        Ok(owner_ok)
    }

    /// 安全地创建或校验 `data/users`：
    /// - 不存在：带 [`users_root_acl`] 新建；
    /// - 已存在：以不跟随重解析点的句柄打开（拒绝 symlink / junction），权限安全则直接使用；不安全时若该句柄可写 DACL
    ///   且所有者可信（见 [`is_trusted_owner`]）就在同一句柄上重设，否则报错——它可能被其他本地用户预先创建，需要管理员删除后重试。
    pub(crate) fn secure_users_root(dir: &Path) -> io::Result<()> {
        let acl = users_root_acl()?;
        if create_dir_with_dacl(dir, acl.0, None)? {
            return Ok(());
        }
        let user = TokenUserBuf::current()?;
        // 校验与修复必须基于同一句柄：能拿到 WRITE_DAC 就用带写权限的句柄；拿不到（例如 users 由其他用户创建）
        // 只读校验，不安全时直接拒绝，不再按路径重新打开，避免两次打开之间目录被替换
        let (handle, writable) = match open_dir_no_follow(dir, READ_CONTROL | WRITE_DAC) {
            Ok(handle) => (handle, true),
            Err(e) if e.raw_os_error() == Some(ERROR_ACCESS_DENIED as i32) => {
                (open_dir_no_follow(dir, READ_CONTROL)?, false)
            }
            Err(e) => return Err(e),
        };
        if users_root_is_safe(&handle, &user)? {
            return Ok(());
        }
        let (_sd, owner, _) = get_security(&handle, OWNER_SECURITY_INFORMATION)?;
        if !writable || !is_trusted_owner(owner, &user)? {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "data\\users 的所有者与权限不可信（可能被其他用户预先创建），请让管理员删除该目录后重试",
            ));
        }
        set_dacl(&handle, acl.0, true)
    }

    /// 安全地创建或收紧 `users/<SID>`（第 4.3 节）：
    /// - 不存在：`CreateDirectoryW` 时直接带上“所有者 = 当前用户、受保护 DACL（仅当前用户与 SYSTEM）”，不存在先建后改的窗口；
    /// - 已存在：以不跟随重解析点的句柄打开，拒绝重解析点，且所有者必须可信（见 [`is_trusted_owner`]，防止其他本地用户预先创建），
    ///   再读现有 DACL：已是期望的受保护 DACL 就直接返回（不触发向全部子文件的递归传播），子树里过期的继承权限
    ///   由启动后的后台校验（[`spawn_user_dir_subtree_check`]）发现并重设；不一致（例如被手工放宽）才在同一句柄上重设。
    pub(crate) fn secure_user_dir(dir: &Path) -> io::Result<()> {
        secure_user_dir_with(dir, false)
    }

    /// `force` 为 true 时即使根 DACL 已符合期望也重设（向子树重新传播，清除过期的继承 ACE）
    fn secure_user_dir_with(dir: &Path, force: bool) -> io::Result<()> {
        let user = TokenUserBuf::current()?;
        let acl = restricted_acl(&user)?;
        if create_dir_with_dacl(dir, acl.0, Some(user.sid()))? {
            return Ok(());
        }
        let handle = open_dir_no_follow(dir, READ_CONTROL | WRITE_DAC)?;
        let (sd, owner, dacl) = get_security(
            &handle,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
        )?;
        if !is_trusted_owner(owner, &user)? {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "用户数据目录的所有者不是当前用户（可能被其他用户预先创建），请删除该目录后重试",
            ));
        }
        // 现有 DACL 已经是期望的样子就不再重设：重设会把可继承 ACE 递归传播到其下全部文件，
        // 数据多时要几十秒，而且在创建窗口之前同步执行（见 super::user_dir_dacl_is_expected）
        if !force {
            match dacl_matches_restricted(&sd, dacl, &user) {
                Ok(true) => return Ok(()),
                Ok(false) => eprintln!("[paths] 用户数据目录权限与期望不一致，重设受保护 DACL"),
                Err(e) => eprintln!("[paths] 读取用户数据目录权限失败，重设受保护 DACL：{e}"),
            }
        }
        set_dacl(&handle, acl.0, true)
    }

    /// 读出安全描述符的保护位与 DACL 中各 ACE 的摘要，交给 [`super::user_dir_dacl_is_expected`] 比对。
    fn dacl_matches_restricted(
        sd: &LocalBox<core::ffi::c_void>,
        dacl: *mut ACL,
        user: &TokenUserBuf,
    ) -> io::Result<bool> {
        let protected = dacl_protected(sd.0)?;
        if dacl.is_null() {
            return Ok(super::user_dir_dacl_is_expected(protected, None));
        }
        let mut system = WellKnownSid::new(WinLocalSystemSid)?;
        let aces = ace_summaries(dacl, user, &mut system)?;
        Ok(super::user_dir_dacl_is_expected(protected, Some(&aces)))
    }

    /// 安全描述符的 DACL 是否受保护（不继承上级）
    fn dacl_protected(sd: PSECURITY_DESCRIPTOR) -> io::Result<bool> {
        let mut control = 0u16;
        let mut revision = 0u32;
        // SAFETY: sd 有效
        if unsafe { GetSecurityDescriptorControl(sd, &mut control, &mut revision) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(control & SE_DACL_PROTECTED != 0)
    }

    /// DACL 中各 ACE 的摘要（类型、标志、掩码、受托人类别）。`dacl` 必须非空。
    fn ace_summaries(
        dacl: *mut ACL,
        user: &TokenUserBuf,
        system: &mut WellKnownSid,
    ) -> io::Result<Vec<super::AceSummary>> {
        // SAFETY: dacl 非空且指向有效的安全描述符内部
        let count = unsafe { (*dacl).AceCount };
        let mut aces = Vec::with_capacity(usize::from(count));
        for i in 0..u32::from(count) {
            let mut ace = null_mut();
            // SAFETY: i 小于 AceCount
            if unsafe { GetAce(dacl, i, &mut ace) } == 0 {
                return Err(io::Error::last_os_error());
            }
            // SAFETY: GetAce 返回指向 ACE 的有效指针，开头为 ACE_HEADER
            let header = unsafe { *(ace as *const ACE_HEADER) };
            let (mask, trustee) = if header.AceType == ACCESS_ALLOWED_ACE_TYPE {
                let allowed = ace as *const ACCESS_ALLOWED_ACE;
                // SAFETY: ACCESS_ALLOWED_ACE 的 SID 紧随 Mask 存放在 SidStart 处
                let (mask, sid) = unsafe {
                    (
                        (*allowed).Mask,
                        std::ptr::addr_of!((*allowed).SidStart) as PSID,
                    )
                };
                // SAFETY: 两个 SID 均有效
                let trustee = if unsafe { EqualSid(sid, user.sid()) } != 0 {
                    super::AceTrustee::CurrentUser
                } else if unsafe { EqualSid(sid, system.psid()) } != 0 {
                    super::AceTrustee::System
                } else {
                    super::AceTrustee::Other
                };
                (mask, trustee)
            } else {
                // 拒绝 ACE、对象 ACE 等：类型不符，比对必然失败，不必解析 SID
                (0, super::AceTrustee::Other)
            };
            aces.push(super::AceSummary {
                ace_type: header.AceType,
                flags: header.AceFlags,
                mask,
                trustee,
            });
        }
        Ok(aces)
    }

    /// 启动后在后台（等 [`crate::maintenance::STARTUP_DELAY`]，低 CPU / I/O 优先级，不与拉起 Core、打开首个会话
    /// 争磁盘）校验 `users/<SID>` 子树的继承权限：[`secure_user_dir`] 只比对根目录 DACL，
    /// 同卷移入的目录会保留原位置的继承 ACE（例如给 Users / Everyone 的权限），根 DACL 仍然匹配。
    /// 发现继承 ACE 不能由上级解释的子项（见 [`super::inherited_aces_explained`]）就在根上强制重设受保护 DACL，
    /// 向子树重新传播，效果与旧版每次启动都重设相同；正常子树只读不写，不触发传播。
    /// 受保护的子项与重解析点不进入（重设时的传播同样不改它们）。
    pub(crate) fn spawn_user_dir_subtree_check(dir: std::path::PathBuf) {
        let spawned = std::thread::Builder::new()
            .name("primus-acl-check".to_owned())
            .spawn(move || {
                std::thread::sleep(crate::maintenance::STARTUP_DELAY);
                // SAFETY: GetCurrentThread 返回本线程的伪句柄
                unsafe { SetThreadPriority(GetCurrentThread(), THREAD_MODE_BACKGROUND_BEGIN) };
                let started = std::time::Instant::now();
                if let Err(e) = check_user_dir_subtree(&dir) {
                    eprintln!("[paths] 用户数据目录子树权限校验失败：{e}");
                }
                eprintln!(
                    "[paths] 用户数据目录子树权限校验结束：{} ms",
                    started.elapsed().as_millis()
                );
            });
        if let Err(e) = spawned {
            eprintln!("[paths] 无法启动子树权限校验线程：{e}");
        }
    }

    fn check_user_dir_subtree(dir: &Path) -> io::Result<()> {
        // 根目录按不跟随重解析点的句柄读 DACL
        let root = open_dir_no_follow(dir, READ_CONTROL)?;
        let (_sd, _, dacl) = get_security(&root, DACL_SECURITY_INFORMATION)?;
        let root_aces = ace_entries(dacl)?;
        drop(root);
        let Some(root_aces) = root_aces else {
            // 根是 NULL DACL：secure_user_dir 本应已纠正，这里直接重设
            return secure_user_dir_with(dir, true);
        };
        let Some(stale) = find_stale_inheritance(dir, &root_aces, 0)? else {
            return Ok(());
        };
        eprintln!(
            "[paths] {} 带有上级目录不提供的继承权限（可能是移入的目录），重设受保护 DACL 并向子树传播",
            stale.display()
        );
        secure_user_dir_with(dir, true)?;
        // 传播改不了的子项（例如没有 WRITE_DAC 的移入对象）只记日志，本次不再重设
        if let Some(still) = find_stale_inheritance(dir, &root_aces, 0)? {
            eprintln!(
                "[paths] 重设后 {} 仍带有上级目录不提供的继承权限，跳过",
                still.display()
            );
        }
        Ok(())
    }

    /// 深度优先找第一个继承权限过期的子项；读不了的子目录、打不开的文件跳过（只记为“未发现”）
    fn find_stale_inheritance(
        dir: &Path,
        parent: &[super::AceEntry],
        depth: usize,
    ) -> io::Result<Option<std::path::PathBuf>> {
        use std::os::windows::fs::MetadataExt;
        if depth > 128 {
            return Ok(None);
        }
        let entries = match std::fs::read_dir(dir) {
            Ok(entries) => entries,
            Err(e) if depth == 0 => return Err(e),
            Err(_) => return Ok(None),
        };
        for entry in entries.flatten() {
            // DirEntry::metadata 在 Windows 上来自目录枚举数据，不跟随链接
            let Ok(meta) = entry.metadata() else { continue };
            if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                continue;
            }
            let path = entry.path();
            // 受保护（不继承上级，传播也不改它及其下级）、被占用、无权读取：跳过，不进入
            let Ok(Some(child)) = inheritable_dacl(&path) else {
                continue;
            };
            if !super::inherited_aces_explained(
                parent,
                child.aces.as_deref(),
                meta.is_dir(),
                &child.owner,
                &child.group,
            ) {
                return Ok(Some(path));
            }
            if meta.is_dir()
                && let Some(aces) = &child.aces
                && let Some(found) = find_stale_inheritance(&path, aces, depth + 1)?
            {
                return Ok(Some(found));
            }
        }
        Ok(None)
    }

    /// 子项的 DACL 摘要（`None` 为 NULL DACL）与所有者、主要组 SID（解释上级的 CREATOR 类 ACE 用）
    struct ChildSecurity {
        aces: Option<Vec<super::AceEntry>>,
        owner: Vec<u8>,
        group: Vec<u8>,
    }

    /// 一个子项的安全信息；DACL 受保护时返回 `None`
    fn inheritable_dacl(path: &Path) -> io::Result<Option<ChildSecurity>> {
        use std::os::windows::fs::OpenOptionsExt;
        use std::os::windows::io::AsRawHandle;
        // std 的打开处理长路径；只要 READ_CONTROL，不跟随重解析点，共享全部访问不妨碍 Core
        let file = std::fs::OpenOptions::new()
            .access_mode(READ_CONTROL)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)?;
        let mut owner: PSID = null_mut();
        let mut group: PSID = null_mut();
        let mut dacl: *mut ACL = null_mut();
        let mut sd = null_mut();
        // SAFETY: 输出参数指向有效局部变量；安全描述符由 LocalFree 释放
        let code = unsafe {
            GetSecurityInfo(
                file.as_raw_handle(),
                SE_FILE_OBJECT,
                OWNER_SECURITY_INFORMATION | GROUP_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                &mut owner,
                &mut group,
                &mut dacl,
                null_mut(),
                &mut sd,
            )
        };
        if code != ERROR_SUCCESS {
            return Err(win32_err(code));
        }
        let sd = LocalBox(sd);
        if dacl_protected(sd.0)? {
            return Ok(None);
        }
        Ok(Some(ChildSecurity {
            aces: ace_entries(dacl)?,
            owner: sid_bytes(owner),
            group: sid_bytes(group),
        }))
    }

    /// SID 的原始字节（空指针为空）
    fn sid_bytes(sid: PSID) -> Vec<u8> {
        if sid.is_null() {
            return Vec::new();
        }
        // SAFETY: sid 指向有效 SID（来自安全描述符或 ACE 内部）
        let len = unsafe { GetLengthSid(sid) } as usize;
        // SAFETY: SID 占 len 字节
        unsafe { std::slice::from_raw_parts(sid as *const u8, len) }.to_vec()
    }

    /// DACL 中各 ACE 的类型、标志、掩码与 SID；NULL DACL（任何人完全访问，不同于空 DACL）返回 `None`
    fn ace_entries(dacl: *mut ACL) -> io::Result<Option<Vec<super::AceEntry>>> {
        if dacl.is_null() {
            return Ok(None);
        }
        // SAFETY: dacl 非空且指向有效的安全描述符内部
        let count = unsafe { (*dacl).AceCount };
        let mut aces = Vec::with_capacity(usize::from(count));
        for i in 0..u32::from(count) {
            let mut ace = null_mut();
            // SAFETY: i 小于 AceCount
            if unsafe { GetAce(dacl, i, &mut ace) } == 0 {
                return Err(io::Error::last_os_error());
            }
            // SAFETY: GetAce 返回指向 ACE 的有效指针，开头为 ACE_HEADER
            let header = unsafe { *(ace as *const ACE_HEADER) };
            let (mask, sid) = if matches!(
                header.AceType,
                ACCESS_ALLOWED_ACE_TYPE | ACCESS_DENIED_ACE_TYPE
            ) {
                // 允许与拒绝 ACE 布局相同：Header、Mask，SID 从 SidStart 开始
                let allowed = ace as *const ACCESS_ALLOWED_ACE;
                // SAFETY: 见上
                let mask = unsafe { (*allowed).Mask };
                // SAFETY: 见上
                let sid = sid_bytes(unsafe { std::ptr::addr_of!((*allowed).SidStart) as PSID });
                (mask, sid)
            } else {
                (0, Vec::new())
            };
            aces.push(super::AceEntry {
                ace_type: header.AceType,
                flags: header.AceFlags,
                mask,
                sid,
            });
        }
        Ok(Some(aces))
    }

    /// 在现有 DACL 上为 Users 组追加可继承的“修改”权限（等价 icacls `(OI)(CI)M`，与 MSI 的 data 授权一致）。
    /// 只在提权修复模式中调用；目录以不跟随重解析点的句柄打开，拒绝 symlink / junction，读取与写入基于同一句柄。
    /// `users/<SID>` 的 DACL 受保护，不受影响。
    pub(crate) fn grant_users_modify(dir: &Path) -> io::Result<()> {
        let handle = open_dir_no_follow(dir, READ_CONTROL | WRITE_DAC)?;
        let (_sd, _, old) = get_security(&handle, DACL_SECURITY_INFORMATION)?;
        let mut users = WellKnownSid::new(WinBuiltinUsersSid)?;
        let modify = FILE_GENERIC_READ | FILE_GENERIC_WRITE | FILE_GENERIC_EXECUTE | DELETE;
        let entry = explicit_access(
            users.psid(),
            modify,
            GRANT_ACCESS,
            TRUSTEE_IS_WELL_KNOWN_GROUP,
        );
        let mut acl: *mut ACL = null_mut();
        // SAFETY: old 指向 _sd 内部，在 _sd 释放前有效
        let code = unsafe { SetEntriesInAclW(1, &entry, old, &mut acl) };
        if code != ERROR_SUCCESS {
            return Err(win32_err(code));
        }
        let acl = LocalBox(acl);
        set_dacl(&handle, acl.0, false)
    }

    /// 在现有 DACL 上为 Administrators 追加可继承的只读权限（自动更新的待装包目录，ADR 0007）：
    /// 标准用户经 UAC 输入管理员账号（“过肩”提权）时，安装器以管理员账号运行，`users/<SID>` 的受限 DACL
    /// 不含该账号；只读不影响“只有当前用户与 SYSTEM 可写”。目录以不跟随重解析点的句柄打开。
    pub(crate) fn grant_admins_read(dir: &Path) -> io::Result<()> {
        let handle = open_dir_no_follow(dir, READ_CONTROL | WRITE_DAC)?;
        let (_sd, _, old) = get_security(&handle, DACL_SECURITY_INFORMATION)?;
        let mut admins = WellKnownSid::new(WinBuiltinAdministratorsSid)?;
        let entry = explicit_access(
            admins.psid(),
            FILE_GENERIC_READ | FILE_GENERIC_EXECUTE,
            GRANT_ACCESS,
            TRUSTEE_IS_WELL_KNOWN_GROUP,
        );
        let mut acl: *mut ACL = null_mut();
        // SAFETY: old 指向 _sd 内部，在 _sd 释放前有效
        let code = unsafe { SetEntriesInAclW(1, &entry, old, &mut acl) };
        if code != ERROR_SUCCESS {
            return Err(win32_err(code));
        }
        let acl = LocalBox(acl);
        set_dacl(&handle, acl.0, false)
    }

    /// 系统目录（`C:\Windows\System32`），msiexec 与 PowerShell 从这里取，不经 PATH 或环境变量。
    pub(crate) fn system_dir() -> std::path::PathBuf {
        let mut buf = [0u16; 260];
        // SAFETY: 缓冲区长度如实传入
        let len = unsafe { GetSystemDirectoryW(buf.as_mut_ptr(), buf.len() as u32) } as usize;
        if len == 0 || len >= buf.len() {
            return std::path::PathBuf::from("C:\\Windows\\System32");
        }
        use std::os::windows::ffi::OsStringExt;
        std::path::PathBuf::from(std::ffi::OsString::from_wide(&buf[..len]))
    }

    /// 本机能否找到 PowerShell（见 [`super::powershell_available_in`]）。
    pub(crate) fn powershell_available() -> bool {
        super::powershell_available_in(
            &system_dir(),
            std::env::var_os("ProgramFiles").as_deref(),
            std::env::var_os("PATH").as_deref(),
        )
    }

    /// 自动更新（ADR 0007）：经 UAC（`runas`）启动安装器；拿到安装器进程句柄后，以当前（非提权）身份拉起一个隐藏的
    /// PowerShell，等安装器结束后重新打开 `relaunch`，保证新版本以普通权限运行（不让提权的安装器直接启动 App）。
    /// 返回 `Ok(Some(relaunch_scheduled))` 表示安装器已运行（调用方应退出），用户取消 UAC 返回 `Ok(None)`。
    /// 无法安排安装后自动重新打开时 `relaunch_scheduled` 为 false，调用方据此提示用户安装完成后手动打开。
    ///
    /// `hold` 是已验签安装包的只共享读句柄：复制一份可继承句柄交给等待安装器的 PowerShell，让它一直持有到安装器
    /// 结束，Primus 退出后同一用户的非提权进程也无法在 msiexec 读取期间替换、改名或删除安装包。
    pub(crate) fn launch_installer(
        program: &Path,
        params: &str,
        relaunch: &Path,
        data_dir: Option<&Path>,
        hold: &std::fs::File,
    ) -> io::Result<Option<bool>> {
        let file = wide(program);
        let verb = wide("runas");
        let params = wide(params);
        let mut info = SHELLEXECUTEINFOW {
            cbSize: size_of::<SHELLEXECUTEINFOW>() as u32,
            fMask: SEE_MASK_NOCLOSEPROCESS,
            lpVerb: verb.as_ptr(),
            lpFile: file.as_ptr(),
            lpParameters: params.as_ptr(),
            nShow: SW_SHOWNORMAL,
            ..Default::default()
        };
        // SAFETY: info 中的字符串在调用期间有效
        if unsafe { ShellExecuteExW(&mut info) } == 0 {
            // SAFETY: 紧接失败的 API 调用读取错误码
            let code = unsafe { GetLastError() };
            if code == ERROR_CANCELLED {
                return Ok(None);
            }
            return Err(win32_err(code));
        }
        if info.hProcess.is_null() {
            // 没有进程句柄（不应发生）：安装器已在运行，只是无法等待它结束后自动重新打开
            eprintln!("安装器没有返回进程句柄，安装后不会自动重新打开 Primus");
            return Ok(Some(false));
        }
        let process = OwnedHandle(info.hProcess);
        match spawn_relauncher(&process, relaunch, data_dir, hold) {
            Ok(()) => Ok(Some(true)),
            Err(e) => {
                eprintln!("无法安排安装后重新打开 Primus：{e}");
                Ok(Some(false))
            }
        }
    }

    /// 无法安排安装后自动重新打开、或后台正在安装更新时，退出前提示用户。
    pub(crate) fn show_info(message: &str) {
        message_box(APP_TITLE, message, MB_OK | MB_ICONINFORMATION);
    }

    /// 把安装器进程句柄（只给 SYNCHRONIZE）复制成可继承句柄交给隐藏的 PowerShell，由它等待后重新打开 Primus。
    /// 优先脱离 Primus 所在的作业（若有），作业不允许脱离时退回普通创建。
    fn spawn_relauncher(
        process: &OwnedHandle,
        relaunch: &Path,
        data_dir: Option<&Path>,
        hold: &std::fs::File,
    ) -> io::Result<()> {
        use std::os::windows::io::AsRawHandle;
        use std::os::windows::process::CommandExt;
        // 安装包句柄的可继承副本：PowerShell 继承后持有到它退出（即安装器结束之后），本进程的副本在函数返回时关闭
        let mut held: HANDLE = null_mut();
        // SAFETY: 源句柄由 hold 持有、有效；当前进程伪句柄无需关闭
        let ok = unsafe {
            DuplicateHandle(
                GetCurrentProcess(),
                hold.as_raw_handle() as HANDLE,
                GetCurrentProcess(),
                &mut held,
                0,
                1,
                DUPLICATE_SAME_ACCESS,
            )
        };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        let _held = OwnedHandle(held);
        let mut dup: HANDLE = null_mut();
        // SAFETY: 源句柄有效；当前进程伪句柄无需关闭
        let ok = unsafe {
            DuplicateHandle(
                GetCurrentProcess(),
                process.0,
                GetCurrentProcess(),
                &mut dup,
                SYNCHRONIZE,
                1,
                0,
            )
        };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        let dup = OwnedHandle(dup);
        let script = relaunch_script(dup.0 as usize, relaunch, data_dir);
        let powershell = system_dir().join("WindowsPowerShell\\v1.0\\powershell.exe");
        let spawn = |flags: u32| {
            std::process::Command::new(&powershell)
                .args([
                    "-NoLogo",
                    "-NoProfile",
                    "-NonInteractive",
                    "-ExecutionPolicy",
                    "Bypass",
                    "-WindowStyle",
                    "Hidden",
                    "-Command",
                    &script,
                ])
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .creation_flags(flags)
                .spawn()
        };
        spawn(CREATE_NO_WINDOW | CREATE_BREAKAWAY_FROM_JOB)
            .or_else(|_| spawn(CREATE_NO_WINDOW))
            .map(drop)
    }

    fn message_box(title: &str, text: &str, style: u32) -> i32 {
        let text = wide(text);
        let title = wide(title);
        // SAFETY: 字符串以 NUL 结尾
        unsafe {
            MessageBoxW(
                null_mut(),
                text.as_ptr(),
                title.as_ptr(),
                style | MB_TOPMOST | MB_SETFOREGROUND,
            )
        }
    }

    /// 弹出修复引导（原生对话框：此时 WebView 尚未创建）。
    pub(crate) fn show_data_dir_guide(detail: &str, repairable: bool) -> RepairChoice {
        let buttons = if repairable { MB_YESNOCANCEL } else { MB_YESNO };
        let result = message_box(
            GUIDE_TITLE,
            &guide_text(detail, repairable),
            buttons | MB_ICONWARNING,
        );
        match (repairable, result) {
            (true, IDYES) => RepairChoice::RepairAsAdmin,
            (true, IDNO) | (false, IDYES) => RepairChoice::Reinstall,
            _ => RepairChoice::Quit,
        }
    }

    pub(crate) fn show_error(message: &str) {
        message_box(GUIDE_TITLE, message, MB_OK | MB_ICONERROR);
    }

    /// 以管理员身份（UAC）重新运行自身的修复模式并等待结束。
    /// 返回 `Ok(true)` 表示修复成功；用户取消 UAC 或修复进程失败返回 `Ok(false)`。
    pub(crate) fn run_elevated_repair() -> io::Result<bool> {
        let exe = wide(std::env::current_exe()?);
        let verb = wide("runas");
        let params = wide(crate::paths::REPAIR_DATA_DIR_ARG);
        let mut info = SHELLEXECUTEINFOW {
            cbSize: size_of::<SHELLEXECUTEINFOW>() as u32,
            fMask: SEE_MASK_NOCLOSEPROCESS,
            lpVerb: verb.as_ptr(),
            lpFile: exe.as_ptr(),
            lpParameters: params.as_ptr(),
            nShow: SW_HIDE,
            ..Default::default()
        };
        // SAFETY: info 中的字符串在调用期间有效
        if unsafe { ShellExecuteExW(&mut info) } == 0 {
            // SAFETY: 紧接失败的 API 调用读取错误码
            let code = unsafe { GetLastError() };
            if code == ERROR_CANCELLED {
                return Ok(false);
            }
            return Err(win32_err(code));
        }
        if info.hProcess.is_null() {
            return Ok(false);
        }
        let process = OwnedHandle(info.hProcess);
        let mut exit_code = 1u32;
        // SAFETY: 句柄有效
        unsafe {
            WaitForSingleObject(process.0, INFINITE);
            if GetExitCodeProcess(process.0, &mut exit_code) == 0 {
                return Err(io::Error::last_os_error());
            }
        }
        Ok(exit_code == 0)
    }

    /// 用系统默认浏览器打开 URL（调用方已校验只含 http/https）。
    pub(crate) fn open_url(url: &str) -> io::Result<()> {
        let verb = wide("open");
        let target = wide(url);
        // SAFETY: 字符串以 NUL 结尾
        let code = unsafe {
            ShellExecuteW(
                null_mut(),
                verb.as_ptr(),
                target.as_ptr(),
                null(),
                null(),
                SW_SHOWNORMAL,
            )
        } as isize;
        // ShellExecuteW 返回值大于 32 表示成功
        if code > 32 {
            Ok(())
        } else {
            Err(io::Error::other(format!("ShellExecuteW 失败（{code}）")))
        }
    }

    /// 用系统默认程序打开本机文件或文件夹（调用方已用 `open_path::check_path` 校验，且不是可执行文件）。
    /// 用默认动词（与资源管理器双击一致），工作目录为文件所在文件夹。
    pub(crate) fn shell_open(path: &Path) -> io::Result<()> {
        let target = wide(path);
        if target[..target.len() - 1].contains(&0) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "路径格式不正确",
            ));
        }
        let dir = path.parent().map(wide);
        // SAFETY: 字符串以 NUL 结尾，在调用期间有效
        let code = unsafe {
            ShellExecuteW(
                null_mut(),
                null(),
                target.as_ptr(),
                null(),
                dir.as_ref().map_or(null(), |d| d.as_ptr()),
                SW_SHOWNORMAL,
            )
        } as isize;
        // ShellExecuteW 返回值大于 32 表示成功；31 为 SE_ERR_NOASSOC（没有关联的程序）
        match code {
            c if c > 32 => Ok(()),
            31 => Err(io::Error::other("没有可以打开这类文件的程序")),
            2 | 3 => Err(io::Error::new(io::ErrorKind::NotFound, "找不到文件")),
            5 => Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "没有权限打开这个文件",
            )),
            c => Err(io::Error::other(format!("ShellExecuteW 失败（{c}）"))),
        }
    }

    /// 在资源管理器中显示并选中文件或文件夹：`explorer.exe /select,"<路径>"`。
    /// 路径已校验为本机绝对路径（Windows 路径不能含双引号，这里再检查一次），用 raw_arg 原样拼接引号，
    /// 不经过 cmd。explorer 成功时退出码也非 0，只确认能启动。
    pub(crate) fn reveal_in_folder(path: &Path) -> io::Result<()> {
        use std::os::windows::process::CommandExt;
        // 盘符根目录（C:\）没有上级可选中：直接打开
        if path.parent().is_none() {
            return shell_open(path);
        }
        // 去掉末尾分隔符：`"C:\dir\"` 里的 `\"` 会被当成转义的引号
        let text = path.to_string_lossy();
        let text = text.trim_end_matches(['\\', '/']);
        if text.contains('"') || text.contains('\0') {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "路径格式不正确",
            ));
        }
        let explorer = system_dir()
            .parent()
            .map(|windows| windows.join("explorer.exe"))
            .unwrap_or_else(|| std::path::PathBuf::from("C:\\Windows\\explorer.exe"));
        let mut command = std::process::Command::new(explorer);
        command.raw_arg(format!("/select,\"{text}\""));
        super::spawn_detached(command)
    }

    pub(crate) fn open_reinstall_page() {
        let verb = wide("open");
        let url = wide(REINSTALL_URL);
        // SAFETY: 字符串以 NUL 结尾
        unsafe {
            ShellExecuteW(
                null_mut(),
                verb.as_ptr(),
                url.as_ptr(),
                null(),
                null(),
                SW_SHOWNORMAL,
            )
        };
    }

    /// 测试用：目录 DACL 是否受保护、ACE 条数。
    #[cfg(test)]
    pub(crate) fn dacl_summary(dir: &Path) -> io::Result<(bool, u16)> {
        let handle = open_dir_no_follow(dir, READ_CONTROL)?;
        let (sd, _, dacl) = get_security(&handle, DACL_SECURITY_INFORMATION)?;
        let mut control = 0u16;
        let mut revision = 0u32;
        // SAFETY: sd 有效
        if unsafe { GetSecurityDescriptorControl(sd.0, &mut control, &mut revision) } == 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: dacl 指向 sd 内部，在 sd 释放前有效
        let aces = unsafe { (*dacl).AceCount };
        Ok((control & SE_DACL_PROTECTED != 0, aces))
    }

    /// 右栏文件夹预览：带“隐藏”或“系统”属性的项（与资源管理器默认不显示的一致）。
    pub(crate) fn is_hidden_entry(meta: &std::fs::Metadata, _name: &OsStr) -> bool {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_HIDDEN: u32 = 0x2;
        const FILE_ATTRIBUTE_SYSTEM: u32 = 0x4;
        meta.file_attributes() & (FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM) != 0
    }

    /// 已打开文件的实际路径（`\\?\C:\…` 形式，与 `std::fs::canonicalize` 一致），按句柄取，不受路径随后被换掉影响。
    /// 预览协议用它在打开后再检查一次文件是否在文件夹内（TOCTOU）。取不到时为 None
    pub(crate) fn opened_path(file: &std::fs::File, _path: &Path) -> Option<std::path::PathBuf> {
        use std::os::windows::ffi::OsStringExt;
        use std::os::windows::io::AsRawHandle;
        let mut buf = vec![0u16; 512];
        loop {
            let len = u32::try_from(buf.len()).ok()?;
            // SAFETY: 句柄来自打开着的 file；buf 有 len 个 u16 的可写空间。
            // 标志 0 = FILE_NAME_NORMALIZED | VOLUME_NAME_DOS
            let n = unsafe {
                GetFinalPathNameByHandleW(file.as_raw_handle() as _, buf.as_mut_ptr(), len, 0)
            } as usize;
            if n == 0 {
                return None;
            }
            if n < buf.len() {
                buf.truncate(n);
                return Some(std::ffi::OsString::from_wide(&buf).into());
            }
            // 缓冲区不够：n 是需要的长度（含结尾 NUL）
            buf.resize(n + 1, 0);
        }
    }

    /// 文件系统身份（[`file_keys`]）：卷序列号 + 64 位文件索引，跟随符号链接。只要 `FILE_READ_ATTRIBUTES`，
    /// 共享读写删除，不与 Core 对会话文件的打开冲突。打不开或查询失败时为 None。
    pub(crate) fn file_system_id(path: &Path) -> Option<String> {
        let wide_path = wide(path);
        if wide_path[..wide_path.len() - 1].contains(&0) {
            // 路径含 NUL 会被截断成另一个路径
            return None;
        }
        // SAFETY: wide_path 以 NUL 结尾
        let handle = unsafe {
            CreateFileW(
                wide_path.as_ptr(),
                FILE_READ_ATTRIBUTES,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                null(),
                OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS,
                null_mut(),
            )
        };
        if handle == INVALID_HANDLE_VALUE {
            return None;
        }
        let handle = OwnedHandle(handle);
        // SAFETY: 全零是 BY_HANDLE_FILE_INFORMATION 的合法初值
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        // SAFETY: 句柄有效，info 指向有效内存
        if unsafe { GetFileInformationByHandle(handle.0, &mut info) } == 0 {
            return None;
        }
        let index = (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow);
        Some(format!(
            "file-id:{:08x}:{index:016x}",
            info.dwVolumeSerialNumber
        ))
    }
}

#[cfg(not(windows))]
mod fallback_impl {
    use super::*;

    /// 非 Windows：Core 的 `powershell` 工具只在 Windows 原生进程中可用，命令工具保持 `bash`。
    pub(crate) fn powershell_available() -> bool {
        false
    }

    /// 右栏文件夹预览：非 Windows 以 `.` 开头的项为隐藏项。
    pub(crate) fn is_hidden_entry(_meta: &std::fs::Metadata, name: &std::ffi::OsStr) -> bool {
        name.to_string_lossy().starts_with('.')
    }

    /// 已打开文件的实际路径：Linux 读 `/proc/self/fd/<fd>`（按句柄，不受路径随后被换掉影响）；
    /// 其他平台（仅开发用）取不到句柄路径，返回 None，预览协议据此拒绝，不退回重新解析路径
    pub(crate) fn opened_path(file: &std::fs::File, path: &Path) -> Option<std::path::PathBuf> {
        #[cfg(target_os = "linux")]
        {
            use std::os::fd::AsRawFd;
            let _ = path;
            std::fs::read_link(format!("/proc/self/fd/{}", file.as_raw_fd())).ok()
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = (file, path);
            None
        }
    }

    /// 文件系统身份（[`file_keys`]）：Unix 为 dev + ino，跟随符号链接；取不到时为 None。
    pub(crate) fn file_system_id(path: &Path) -> Option<String> {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            std::fs::metadata(path)
                .ok()
                .map(|meta| format!("file-id:{:x}:{:x}", meta.dev(), meta.ino()))
        }
        #[cfg(not(unix))]
        {
            let _ = path;
            None
        }
    }

    /// 非 Windows：用 `uid-<uid>` 作为用户子目录名（Linux 读 /proc/self 的属主；完整实现见 P3）。
    pub(crate) fn current_user_id() -> io::Result<String> {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if let Ok(meta) = std::fs::metadata("/proc/self") {
                return Ok(format!("uid-{}", meta.uid()));
            }
        }
        Ok("local".to_owned())
    }

    /// 非 Windows：创建 `users`，并拒绝符号链接（多用户隔离的完整实现见 P3）。
    pub(crate) fn secure_users_root(path: &Path) -> io::Result<()> {
        std::fs::create_dir_all(path)?;
        if std::fs::symlink_metadata(path)?.file_type().is_symlink() {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "目录是符号链接，拒绝使用",
            ));
        }
        Ok(())
    }

    /// 非 Windows：以 0700 创建；已存在时拒绝符号链接、校验属主（Linux），再设为 0700。
    pub(crate) fn secure_user_dir(dir: &Path) -> io::Result<()> {
        #[cfg(unix)]
        {
            use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
            match std::fs::DirBuilder::new().mode(0o700).create(dir) {
                Ok(()) => {}
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
                Err(e) => return Err(e),
            }
            let meta = std::fs::symlink_metadata(dir)?;
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "用户数据目录是符号链接或不是目录，拒绝使用",
                ));
            }
            if let Ok(me) = std::fs::metadata("/proc/self")
                && meta.uid() != me.uid()
            {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "用户数据目录的属主不是当前用户",
                ));
            }
            std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
        }
        #[cfg(not(unix))]
        std::fs::create_dir_all(dir)?;
        Ok(())
    }

    /// 非 Windows：权限是 0700 模式位，没有继承，无需校验子树
    pub(crate) fn spawn_user_dir_subtree_check(_dir: std::path::PathBuf) {}

    pub(crate) fn grant_users_modify(_dir: &Path) -> io::Result<()> {
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "提权修复仅在 Windows 上提供",
        ))
    }

    pub(crate) fn grant_admins_read(_dir: &Path) -> io::Result<()> {
        // 非 Windows：updates 目录随 users/<SID> 为 0700，提权安装只在 Windows 上提供
        Ok(())
    }

    pub(crate) fn system_dir() -> std::path::PathBuf {
        std::path::PathBuf::from("/usr/bin")
    }

    pub(crate) fn launch_installer(
        _program: &Path,
        _params: &str,
        _relaunch: &Path,
        _data_dir: Option<&Path>,
        _hold: &std::fs::File,
    ) -> io::Result<Option<bool>> {
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "自动更新仅在 Windows 上提供",
        ))
    }

    pub(crate) fn show_info(message: &str) {
        eprintln!("{APP_TITLE}：{message}");
    }

    pub(crate) fn show_data_dir_guide(detail: &str, _repairable: bool) -> RepairChoice {
        eprintln!("{GUIDE_TITLE}\n{}", guide_text(detail, false));
        RepairChoice::Quit
    }

    pub(crate) fn show_error(message: &str) {
        eprintln!("{GUIDE_TITLE}：{message}");
    }

    pub(crate) fn run_elevated_repair() -> io::Result<bool> {
        Ok(false)
    }

    pub(crate) fn open_url(_url: &str) -> io::Result<()> {
        Err(io::Error::new(io::ErrorKind::Unsupported, "仅支持 Windows"))
    }

    /// 用系统默认程序打开（macOS `open`，其他 `xdg-open`）；路径是已校验的绝对路径，以 `/` 开头，不会被当成选项。
    pub(crate) fn shell_open(path: &Path) -> io::Result<()> {
        let program = if cfg!(target_os = "macos") {
            "/usr/bin/open"
        } else {
            "xdg-open"
        };
        let mut command = std::process::Command::new(program);
        command.arg(path);
        super::spawn_detached(command)
    }

    /// 在文件管理器中显示：macOS `open -R` 选中文件；其他平台打开所在文件夹。
    pub(crate) fn reveal_in_folder(path: &Path) -> io::Result<()> {
        if cfg!(target_os = "macos") {
            let mut command = std::process::Command::new("/usr/bin/open");
            command.arg("-R").arg(path);
            return super::spawn_detached(command);
        }
        shell_open(path.parent().unwrap_or(path))
    }

    pub(crate) fn open_reinstall_page() {
        eprintln!("请从 {REINSTALL_URL} 下载安装包重新安装。");
    }
}

/// 一次性设置窗口外框位置与尺寸（物理像素）。
/// Windows 上用一次 `SetWindowPos` 原子更新。前端侧栏伸缩时原点（左边缘）保持不变，只改宽度，右边缘随之移动。
#[cfg(windows)]
pub fn set_window_bounds(
    window: &tauri::WebviewWindow,
    x: i32,
    y: i32,
    width: u32,
    height: u32,
) -> tauri::Result<()> {
    use std::ffi::c_void;

    #[link(name = "user32")]
    unsafe extern "system" {
        fn SetWindowPos(
            hwnd: *mut c_void,
            insert_after: *mut c_void,
            x: i32,
            y: i32,
            cx: i32,
            cy: i32,
            flags: u32,
        ) -> i32;
    }
    const SWP_NOZORDER: u32 = 0x0004;
    const SWP_NOACTIVATE: u32 = 0x0010;

    let hwnd = window.hwnd()?;
    let cx = i32::try_from(width).unwrap_or(i32::MAX);
    let cy = i32::try_from(height).unwrap_or(i32::MAX);
    // SAFETY: hwnd 是 Tauri 持有且仍存活的主窗口句柄；SetWindowPos 不保留任何指针。
    let ok = unsafe {
        SetWindowPos(
            hwnd.0,
            std::ptr::null_mut(),
            x,
            y,
            cx,
            cy,
            SWP_NOZORDER | SWP_NOACTIVATE,
        )
    };
    if ok == 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok(())
}

/// 麦克风自动授权（[`webview_permissions`]）：Windows 上给 WebView2 挂权限事件；失败只记日志（退回 WebView2 默认的询问）。
#[cfg(windows)]
pub(crate) fn auto_grant_microphone(window: &tauri::WebviewWindow) {
    let result = window.with_webview(|webview| {
        if let Err(e) = webview_permissions::grant_microphone(&webview.controller()) {
            eprintln!("无法设置 WebView2 麦克风权限：{e}");
        }
    });
    if let Err(e) = result {
        eprintln!("无法设置 WebView2 麦克风权限：{e}");
    }
}

/// 生产构建 WebView2 加固（[`webview_permissions::harden_webview`]）。
#[cfg(windows)]
pub(crate) fn harden_webview(window: &tauri::WebviewWindow) {
    let result = window.with_webview(|webview| {
        if let Err(e) = webview_permissions::harden_webview(&webview.controller()) {
            eprintln!("WebView2 安全加固失败：{e}");
        }
    });
    if let Err(e) = result {
        eprintln!("WebView2 安全加固失败：{e}");
    }
}

/// 其他平台：语音输入不可用，不处理权限。
#[cfg(not(windows))]
pub(crate) fn auto_grant_microphone(_window: &tauri::WebviewWindow) {}

/// 其他平台：不处理 WebView2 COM 加固。
#[cfg(not(windows))]
pub(crate) fn harden_webview(_window: &tauri::WebviewWindow) {}

/// 其他平台没有原子接口，分两步设置。
#[cfg(not(windows))]
pub fn set_window_bounds(
    window: &tauri::WebviewWindow,
    x: i32,
    y: i32,
    width: u32,
    height: u32,
) -> tauri::Result<()> {
    window.set_position(tauri::PhysicalPosition::new(x, y))?;
    window.set_size(tauri::PhysicalSize::new(width, height))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ace(trustee: AceTrustee) -> AceSummary {
        AceSummary {
            ace_type: ACE_TYPE_ALLOWED,
            flags: ACE_FLAGS_INHERITABLE,
            mask: MASK_FILE_ALL_ACCESS,
            trustee,
        }
    }

    #[test]
    fn user_dir_dacl_matches_only_the_exact_restricted_acl() {
        let expected = [ace(AceTrustee::CurrentUser), ace(AceTrustee::System)];
        assert!(user_dir_dacl_is_expected(true, Some(&expected)));
        // 顺序无关
        let reversed = [ace(AceTrustee::System), ace(AceTrustee::CurrentUser)];
        assert!(user_dir_dacl_is_expected(true, Some(&reversed)));
        // 未受保护（会继承上级 data 的 Users 修改权限）
        assert!(!user_dir_dacl_is_expected(false, Some(&expected)));
        // NULL DACL = 所有人完全控制
        assert!(!user_dir_dacl_is_expected(true, None));
        // 空 DACL、少一条、多一条
        assert!(!user_dir_dacl_is_expected(true, Some(&[])));
        assert!(!user_dir_dacl_is_expected(
            true,
            Some(&[ace(AceTrustee::CurrentUser)])
        ));
        let extra = [
            ace(AceTrustee::CurrentUser),
            ace(AceTrustee::System),
            ace(AceTrustee::Other),
        ];
        assert!(!user_dir_dacl_is_expected(true, Some(&extra)));
        // 两条都是当前用户 / 其中一条换成其他主体
        let dup = [ace(AceTrustee::CurrentUser), ace(AceTrustee::CurrentUser)];
        assert!(!user_dir_dacl_is_expected(true, Some(&dup)));
        let other = [ace(AceTrustee::CurrentUser), ace(AceTrustee::Other)];
        assert!(!user_dir_dacl_is_expected(true, Some(&other)));
    }

    fn entry(ace_type: u8, flags: u8, sid: &[u8]) -> AceEntry {
        entry_mask(ace_type, flags, MASK_FILE_ALL_ACCESS, sid)
    }

    fn entry_mask(ace_type: u8, flags: u8, mask: u32, sid: &[u8]) -> AceEntry {
        AceEntry {
            ace_type,
            flags,
            mask,
            sid: sid.to_vec(),
        }
    }

    #[test]
    fn subtree_inheritance_must_come_from_parent() {
        // S-1-5-18（SYSTEM）、S-1-5-21-…（当前用户，示意）、S-1-5-32-545（Users）
        let system = [1, 1, 0, 0, 0, 0, 0, 5, 18, 0, 0, 0];
        let user = [1, 2, 0, 0, 0, 0, 0, 5, 21, 0, 0, 0, 7, 0, 0, 0];
        let users = [1, 2, 0, 0, 0, 0, 0, 5, 32, 0, 0, 0, 0x21, 2, 0, 0];
        // 子项所有者为当前用户；主要组示意
        let group = [1, 2, 0, 0, 0, 0, 0, 5, 21, 0, 0, 0, 1, 2, 0, 0];
        // 子项 ACE 带继承标志的是目录，否则是文件
        let ok = |parent: &[AceEntry], child: &[AceEntry]| {
            let is_dir = child.iter().any(|c| c.flags & ACE_FLAGS_INHERITABLE != 0);
            inherited_aces_explained(parent, Some(child), is_dir, &user, &group)
        };
        let root = [
            entry(0, ACE_FLAGS_INHERITABLE, &user),
            entry(0, ACE_FLAGS_INHERITABLE, &system),
        ];
        // 正常继承（目录带 OI|CI 与 INHERITED，文件只有 INHERITED）
        let dir = [
            entry(0, ACE_FLAGS_INHERITABLE | ACE_FLAG_INHERITED, &user),
            entry(0, ACE_FLAGS_INHERITABLE | ACE_FLAG_INHERITED, &system),
        ];
        assert!(ok(&root, &dir));
        assert!(ok(&root, &[entry(0, ACE_FLAG_INHERITED, &user)]));
        // 用户自己加的显式 ACE 不算过期
        assert!(ok(
            &root,
            &[entry(0, ACE_FLAG_INHERITED, &user), entry(0, 0, &users)]
        ));
        // 同卷移入：保留了原位置继承来的 Users 权限
        let moved = [
            entry(0, ACE_FLAGS_INHERITABLE | ACE_FLAG_INHERITED, &user),
            entry(0, ACE_FLAGS_INHERITABLE | ACE_FLAG_INHERITED, &users),
        ];
        assert!(!ok(&root, &moved));
        // 继承来的拒绝 ACE、给 Administrators 的允许 ACE 不放宽访问（例如从 %TEMP% 改名移入），不算过期
        assert!(ok(&root, &[entry(1, ACE_FLAG_INHERITED, &users)]));
        assert!(ok(
            &root,
            &[entry(0, ACE_FLAG_INHERITED, &ADMINISTRATORS_SID)]
        ));
        // Everyone（S-1-1-0）不是
        assert!(!ok(
            &root,
            &[entry(
                0,
                ACE_FLAG_INHERITED,
                &[1, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0]
            )]
        ));
        // 上级目录有可继承的显式 ACE（例如其他程序给自己目录加的权限）：下级继承它不算过期
        let custom = [
            entry(0, ACE_FLAGS_INHERITABLE | ACE_FLAG_INHERITED, &user),
            entry(0, ACE_FLAGS_INHERITABLE, &users),
        ];
        assert!(ok(&root, &custom[..1]));
        assert!(ok(&custom, &[entry(0, ACE_FLAG_INHERITED, &users)]));
        // 上级的不可继承 ACE 不能解释下级的继承 ACE
        let no_inherit = [entry(0, 0, &users)];
        assert!(!ok(&no_inherit, &[entry(0, ACE_FLAG_INHERITED, &users)]));
        // NULL DACL（任何人完全访问）一定要重设
        assert!(!inherited_aces_explained(&root, None, false, &user, &group));
        // 上级有 CREATOR OWNER（S-1-3-0）：只解释子项实际所有者与仅继承副本，不放行其他主体
        let creator_owner = [1, 1, 0, 0, 0, 0, 0, 3, 0, 0, 0, 0];
        let creator = [
            entry(0, ACE_FLAGS_INHERITABLE, &creator_owner),
            entry(0, ACE_FLAGS_INHERITABLE, &system),
        ];
        assert!(ok(&creator, &[entry(0, ACE_FLAG_INHERITED, &user)]));
        assert!(ok(
            &creator,
            &[entry(
                0,
                ACE_FLAGS_INHERITABLE | 0x08 | ACE_FLAG_INHERITED,
                &creator_owner
            )]
        ));
        assert!(!ok(
            &creator,
            &[
                entry(0, ACE_FLAG_INHERITED, &user),
                entry(0, ACE_FLAG_INHERITED, &users)
            ]
        ));
        // CREATOR GROUP（S-1-3-1）对应主要组，不对应所有者
        let creator_group_sid = [1, 1, 0, 0, 0, 0, 0, 3, 1, 0, 0, 0];
        let creator_group = [entry(0, ACE_FLAGS_INHERITABLE, &creator_group_sid)];
        assert!(ok(&creator_group, &[entry(0, ACE_FLAG_INHERITED, &group)]));
        assert!(!ok(&creator_group, &[entry(0, ACE_FLAG_INHERITED, &user)]));
        // 替换后的具体 SID 副本在子目录上不带 OI / CI 传播位（继续向下传的是保留 CREATOR SID 的仅继承副本）：
        // 移入的目录若带着具体组 / 所有者的 OI / CI 继承 ACE，不能由 CREATOR 解释
        assert!(inherited_aces_explained(
            &creator_group,
            Some(&[
                entry(0, ACE_FLAG_INHERITED, &group),
                entry(
                    0,
                    ACE_FLAGS_INHERITABLE | ACE_FLAG_INHERIT_ONLY | ACE_FLAG_INHERITED,
                    &creator_group_sid
                ),
            ]),
            true,
            &user,
            &group,
        ));
        assert!(!inherited_aces_explained(
            &creator_group,
            Some(&[entry(0, ACE_FLAGS_INHERITABLE | ACE_FLAG_INHERITED, &group)]),
            true,
            &user,
            &group,
        ));
        assert!(!inherited_aces_explained(
            &creator,
            Some(&[entry(
                0,
                ACE_FLAG_CONTAINER_INHERIT | ACE_FLAG_INHERITED,
                &user
            )]),
            true,
            &user,
            &group,
        ));
        // OWNER RIGHTS（S-1-3-4）不是 CREATOR 类
        assert_eq!(
            creator_target(&[1, 1, 0, 0, 0, 0, 0, 3, 4, 0, 0, 0], &user, &group),
            None
        );
    }

    /// Users（S-1-5-32-545）、当前用户与主要组（示意）
    const T_USERS: [u8; 16] = [1, 2, 0, 0, 0, 0, 0, 5, 32, 0, 0, 0, 0x21, 2, 0, 0];
    const T_USER: [u8; 16] = [1, 2, 0, 0, 0, 0, 0, 5, 21, 0, 0, 0, 7, 0, 0, 0];
    const T_GROUP: [u8; 16] = [1, 2, 0, 0, 0, 0, 0, 5, 21, 0, 0, 0, 1, 2, 0, 0];

    fn dir_ok(parent: &[AceEntry], child: &[AceEntry]) -> bool {
        inherited_aces_explained(parent, Some(child), true, &T_USER, &T_GROUP)
    }

    fn file_ok(parent: &[AceEntry], child: &[AceEntry]) -> bool {
        inherited_aces_explained(parent, Some(child), false, &T_USER, &T_GROUP)
    }

    #[test]
    fn subtree_inheritance_respects_target_type() {
        let users = T_USERS;
        // 上级只有 CI（只继承到子目录）的 Users ACE：解释不了文件上的继承 ACE，直接子目录照常
        let ci_only = [entry(0, ACE_FLAG_CONTAINER_INHERIT, &users)];
        assert!(!file_ok(&ci_only, &[entry(0, ACE_FLAG_INHERITED, &users)]));
        assert!(dir_ok(
            &ci_only,
            &[entry(
                0,
                ACE_FLAG_CONTAINER_INHERIT | ACE_FLAG_INHERITED,
                &users
            )]
        ));
        // 上级只有 OI：继承到文件；子目录上只能是仅继承副本，不能是有效 ACE
        let oi_only = [entry(0, ACE_FLAG_OBJECT_INHERIT, &users)];
        assert!(file_ok(&oi_only, &[entry(0, ACE_FLAG_INHERITED, &users)]));
        assert!(dir_ok(
            &oi_only,
            &[entry(
                0,
                ACE_FLAG_OBJECT_INHERIT | ACE_FLAG_INHERIT_ONLY | ACE_FLAG_INHERITED,
                &users
            )]
        ));
        assert!(!dir_ok(&oi_only, &[entry(0, ACE_FLAG_INHERITED, &users)]));
        // 上级只给 CI：移入的子目录多带 OI，会继续把权限传给文件，不能解释
        assert!(!dir_ok(
            &ci_only,
            &[entry(0, ACE_FLAGS_INHERITABLE | ACE_FLAG_INHERITED, &users)]
        ));
        // 上级带 NO_PROPAGATE：子目录上的继承 ACE 不再带 OI / CI
        let ci_np = [entry(
            0,
            ACE_FLAG_CONTAINER_INHERIT | ACE_FLAG_NO_PROPAGATE,
            &users,
        )];
        assert!(dir_ok(&ci_np, &[entry(0, ACE_FLAG_INHERITED, &users)]));
        assert!(!dir_ok(
            &ci_np,
            &[entry(
                0,
                ACE_FLAG_CONTAINER_INHERIT | ACE_FLAG_INHERITED,
                &users
            )]
        ));
        // OI + NO_PROPAGATE 不到子目录
        let oi_np = [entry(
            0,
            ACE_FLAG_OBJECT_INHERIT | ACE_FLAG_NO_PROPAGATE,
            &users,
        )];
        assert!(!dir_ok(
            &oi_np,
            &[entry(
                0,
                ACE_FLAG_OBJECT_INHERIT | ACE_FLAG_INHERIT_ONLY | ACE_FLAG_INHERITED,
                &users
            )]
        ));
    }

    #[test]
    fn subtree_inheritance_compares_masks() {
        const READ_EXECUTE: u32 = 0x0012_0089 | 0x0012_00A0;
        const GENERIC_READ: u32 = 0x8000_0000;
        const GENERIC_ALL: u32 = 0x1000_0000;
        let users = T_USERS;
        let parent_ro = [entry_mask(0, ACE_FLAGS_INHERITABLE, READ_EXECUTE, &users)];
        // 父只读、子完全控制：同 SID 也解释不了
        assert!(!file_ok(
            &parent_ro,
            &[entry_mask(
                0,
                ACE_FLAG_INHERITED,
                MASK_FILE_ALL_ACCESS,
                &users
            )]
        ));
        // 父子都只读、子更窄：正常
        assert!(file_ok(
            &parent_ro,
            &[entry_mask(0, ACE_FLAG_INHERITED, READ_EXECUTE, &users)]
        ));
        assert!(file_ok(
            &parent_ro,
            &[entry_mask(0, ACE_FLAG_INHERITED, 0x0012_0089, &users)]
        ));
        // 通用权限：父 GENERIC_READ 继承成 FILE_GENERIC_READ（有效 ACE），仅继承副本保留通用位
        let parent_gr = [entry_mask(0, ACE_FLAGS_INHERITABLE, GENERIC_READ, &users)];
        assert!(file_ok(
            &parent_gr,
            &[entry_mask(0, ACE_FLAG_INHERITED, 0x0012_0089, &users)]
        ));
        assert!(dir_ok(
            &parent_gr,
            &[
                entry_mask(0, ACE_FLAG_INHERITED, 0x0012_0089, &users),
                entry_mask(
                    0,
                    ACE_FLAGS_INHERITABLE | ACE_FLAG_INHERIT_ONLY | ACE_FLAG_INHERITED,
                    GENERIC_READ,
                    &users
                ),
            ]
        ));
        // 仅继承副本带 GENERIC_ALL 而上级只读：放宽了下级的继承，要重设
        assert!(!dir_ok(
            &parent_ro,
            &[entry_mask(
                0,
                ACE_FLAGS_INHERITABLE | ACE_FLAG_INHERIT_ONLY | ACE_FLAG_INHERITED,
                GENERIC_ALL,
                &users
            )]
        ));
    }

    #[test]
    fn user_dir_dacl_rejects_wrong_type_flags_or_mask() {
        let base = [ace(AceTrustee::CurrentUser), ace(AceTrustee::System)];
        let tweak = |f: &dyn Fn(&mut AceSummary)| {
            let mut aces = base;
            f(&mut aces[1]);
            user_dir_dacl_is_expected(true, Some(&aces))
        };
        // 拒绝 ACE
        assert!(!tweak(&|a| a.ace_type = 1));
        // 继承来的 ACE（INHERITED_ACE）、仅继承（INHERIT_ONLY）、不再传播、不可继承
        assert!(!tweak(&|a| a.flags |= 0x10));
        assert!(!tweak(&|a| a.flags |= 0x08));
        assert!(!tweak(&|a| a.flags |= 0x04));
        assert!(!tweak(&|a| a.flags = 0));
        assert!(!tweak(&|a| a.flags = 0x01));
        // 掩码不是完全控制（缩小或多出位）
        assert!(!tweak(&|a| a.mask = 0x0012_019F));
        assert!(!tweak(&|a| a.mask = MASK_FILE_ALL_ACCESS | 0x1000_0000));
    }

    #[test]
    fn powershell_detection_checks_core_locations() {
        let root =
            std::env::temp_dir().join(format!("primus-powershell-detect-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let system = root.join("System32");
        let program_files = root.join("Program Files");
        let bin = root.join("bin");
        for dir in [&system, &program_files, &bin] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let path_var = std::env::join_paths([&bin]).unwrap();
        let detect = || {
            powershell_available_in(
                &system,
                Some(program_files.as_os_str()),
                Some(path_var.as_os_str()),
            )
        };
        assert!(!detect());
        // PATH 上的 pwsh.exe
        std::fs::write(bin.join("pwsh.exe"), b"").unwrap();
        assert!(detect());
        std::fs::remove_file(bin.join("pwsh.exe")).unwrap();
        // %ProgramFiles%\PowerShell\7\pwsh.exe
        let pwsh7 = program_files.join("PowerShell").join("7");
        std::fs::create_dir_all(&pwsh7).unwrap();
        std::fs::write(pwsh7.join("pwsh.exe"), b"").unwrap();
        assert!(detect());
        std::fs::remove_file(pwsh7.join("pwsh.exe")).unwrap();
        // 系统自带的 Windows PowerShell；同名目录不算
        let legacy = system.join("WindowsPowerShell").join("v1.0");
        std::fs::create_dir_all(legacy.join("powershell.exe")).unwrap();
        assert!(!detect());
        std::fs::remove_dir(legacy.join("powershell.exe")).unwrap();
        std::fs::write(legacy.join("powershell.exe"), b"").unwrap();
        assert!(detect());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn path_key_normalizes_per_platform() {
        assert_eq!(path_key_for("C:/Work/Proj/", true), r"c:\work\proj");
        assert_eq!(path_key_for(r"C:\Work\Proj\\", true), r"c:\work\proj");
        assert_eq!(path_key_for(r"C:\", true), r"c:\");
        assert_eq!(path_key_for("/home/a/Proj/", false), "/home/a/Proj");
        assert_eq!(path_key_for("/", false), "/");
        assert_eq!(path_key_for("", false), "");
    }

    #[test]
    fn verbatim_prefix_is_stripped_on_windows_only() {
        assert_eq!(
            strip_verbatim_prefix(r"\\?\C:\a.jsonl", true),
            r"C:\a.jsonl"
        );
        assert_eq!(
            strip_verbatim_prefix(r"\\?\UNC\srv\a.jsonl", true),
            r"\\?\UNC\srv\a.jsonl"
        );
        assert_eq!(strip_verbatim_prefix(r"\\?\C:\a", false), r"\\?\C:\a");
        assert_eq!(strip_verbatim_prefix("/a/b.jsonl", true), "/a/b.jsonl");
    }

    #[test]
    fn file_keys_resolve_dot_segments_and_symlinks() {
        let dir = std::env::temp_dir().join(format!("primus-fik-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        let file = dir.join("sub").join("a.jsonl");
        std::fs::write(&file, "x").unwrap();
        let dotted = dir
            .join(".")
            .join("sub")
            .join("..")
            .join("sub")
            .join("a.jsonl");
        assert!(keys_overlap(&file_keys(&dotted), &file_keys(&file)));
        // 身份取不到时也按解析后的路径对上
        let no_id = |_: &Path| None;
        assert!(keys_overlap(
            &file_keys_with(&dotted, no_id),
            &file_keys(&file)
        ));
        #[cfg(unix)]
        {
            let link = dir.join("link");
            let _ = std::fs::remove_file(&link);
            std::os::unix::fs::symlink(dir.join("sub"), &link).unwrap();
            assert!(keys_overlap(
                &file_keys(&link.join("a.jsonl")),
                &file_keys(&file)
            ));
        }
        // 不存在的文件：只有原路径
        let missing = dir.join("missing.jsonl");
        assert_eq!(
            file_keys(&missing),
            vec![path_key(missing.to_str().unwrap())]
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn file_keys_match_hard_links_only_for_the_same_file() {
        let dir = std::env::temp_dir().join(format!("primus-fik-hl-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("a.jsonl");
        std::fs::write(&file, "x").unwrap();
        let link = dir.join("b.jsonl");
        std::fs::hard_link(&file, &link).unwrap();
        let other = dir.join("c.jsonl");
        std::fs::write(&other, "x").unwrap();
        let keys = file_keys(&file);
        assert!(file_system_id(&file).is_some());
        // 同一文件的两个硬链接名：身份键相同
        assert!(keys_overlap(&file_keys(&link), &keys));
        // 内容相同的另一个文件：没有相同的键
        assert!(!keys_overlap(&file_keys(&other), &keys));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn file_keys_match_across_identity_lookup_failure() {
        let dir = std::env::temp_dir().join(format!("primus-fik-nf-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("a.jsonl");
        // 登记时文件还不存在（或身份查询失败）：只有路径键
        let before = file_keys(&file);
        std::fs::write(&file, "x").unwrap();
        let failed = file_keys_with(&file, |_| None);
        let after = file_keys(&file);
        assert!(after.iter().any(|k| k.starts_with("file-id:")));
        assert!(keys_overlap(&before, &after));
        assert!(keys_overlap(&failed, &after));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn webview_data_dir_overrides_inherited_environment() {
        const CHILD: &str = "PRIMUS_TEST_WEBVIEW_ENV";
        if std::env::var_os(CHILD).is_some() {
            let expected = Path::new(r"C:\Primus\data\users\test\webview");
            configure_webview_data_dir(expected);
            assert_eq!(
                std::env::var_os("WEBVIEW2_USER_DATA_FOLDER").unwrap(),
                expected
            );
            return;
        }
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "platform::tests::webview_data_dir_overrides_inherited_environment",
            ])
            .env(CHILD, "1")
            .env("WEBVIEW2_USER_DATA_FOLDER", r"C:\outside-data\webview")
            .status()
            .unwrap();
        assert!(status.success());
    }

    #[test]
    fn relaunch_script_waits_on_handle_and_quotes_path() {
        let script = relaunch_script(
            0x1a4,
            Path::new("C:\\Program Files\\O'Brien\\Primus.exe"),
            None,
        );
        assert!(script.contains("[IntPtr]::new(420)"), "{script}");
        assert!(script.contains("WaitOne()"));
        assert!(
            script.ends_with("Start-Process -FilePath 'C:\\Program Files\\O''Brien\\Primus.exe'")
        );
        assert!(
            !script.contains('"'),
            "脚本不含双引号，整体作为一个命令行参数传给 PowerShell"
        );
    }

    #[test]
    fn relaunch_script_doubles_curly_single_quotes() {
        let script = relaunch_script(
            1,
            Path::new("C:\\Users\\O\u{2019}Brien\\\u{2018}a\u{201A}b\u{201B}\\Primus.exe"),
            None,
        );
        assert!(
            script.ends_with(
                "Start-Process -FilePath 'C:\\Users\\O\u{2019}\u{2019}Brien\\\u{2018}\u{2018}a\u{201A}\u{201A}b\u{201B}\u{201B}\\Primus.exe'"
            ),
            "{script}"
        );
    }

    #[test]
    fn relaunch_script_keeps_data_dir() {
        let script = relaunch_script(
            1,
            Path::new("C:\\Primus\\Primus.exe"),
            Some(Path::new("D:\\My Data\\O'Neil\\")),
        );
        assert!(
            script.ends_with(
                "Start-Process -FilePath 'C:\\Primus\\Primus.exe' -ArgumentList ('--data-dir=' + [char]34 + 'D:\\My Data\\O''Neil\\\\' + [char]34)"
            ),
            "{script}"
        );
        assert!(!script.contains('"'));
        let plain = relaunch_script(1, Path::new("C:\\P\\Primus.exe"), Some(Path::new("E:\\d")));
        assert!(
            plain.ends_with("('--data-dir=' + [char]34 + 'E:\\d' + [char]34)"),
            "{plain}"
        );
    }

    #[test]
    fn guide_text_offers_admin_repair_only_when_repairable() {
        let with = guide_text("数据目录不可写：C:\\Program Files\\Primus\\data", true);
        assert!(with.contains("以管理员身份修复"));
        assert!(with.contains("重新安装到其他目录"));
        assert!(with.contains("不会改存到 AppData"));

        let without = guide_text("数据目录不可写：D:\\portable", false);
        assert!(!without.contains("以管理员身份修复"));
        assert!(without.contains("重新安装到其他目录"));
    }

    #[test]
    fn current_user_id_is_non_empty_and_path_safe() {
        let id = current_user_id().unwrap();
        assert!(!id.is_empty());
        assert!(!id.contains(['/', '\\', ':']));
    }
}
