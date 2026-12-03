//! Core 进程监管（技术方案第 2.2、4.4、5.3–5.5 节）：仅使用内置官方签名 `node.exe` 拉起 Core（校验 SHA-256）、
//! 重定向与净化环境变量、收集 stderr、放进 Job Object，并管理进程上限与崩溃计数。
//!
//! - 启动参数（第 5.3 节）：`node.exe <agent-core>/rpc-entry.js [--session <文件>] --approve|--no-approve
//!   -e <agent-core>/extensions/primus-bundle.js`，工作目录为项目目录。
//! - 环境变量（第 4.4 节、ADR 0028）：`PRIMUS_CODING_AGENT_DIR`、`PRIMUS_CODING_AGENT_SESSION_DIR`、`TEMP`/`TMP` 指向
//!   `data/users/<SID>`，`PRIMUS_SKIP_VERSION_CHECK=1`、`PRIMUS_TELEMETRY`、`PRIMUS_OFFLINE`，内置服务本地代理的
//!   `PRIMUS_IMAGE_BASE_URL`、`PRIMUS_SEARCH_BASE_URL`、`PRIMUS_PROXY_TOKEN`，`PRIMUS_EXE`、`PRIMUS_WEB_SETTINGS`、
//!   `PRIMUS_MEMORY_SETTINGS`、`PRIMUS_SUBAGENT_SETTINGS`、`PRIMUS_APP_SETTINGS`，并清空 `NODE_OPTIONS` 与所有 TLS/调试注入环境变量；
//!   开着 Windows 系统代理时另设 `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY`（`platform::proxy`，始终放行回环）。
//!   其余环境变量（如 `PATH`）照常继承，工具命令需要它们。
//! - 内置 Python（ADR 0010）：`resources/runtime/python` 存在时把它与用户包的 `bin/` 放到 `PATH` 最前，
//!   `PIP_TARGET` / `PRIMUS_PYTHON_PACKAGES` 指向 `data/users/<SID>/python/site-packages`，`PIP_CACHE_DIR` 也在数据目录（约束 C2）。
//! - stderr 单独读取（第 5.4 节）：逐行写入 `data/shared/logs/core-<会话>-<日期>.log`，并保留最近 200 行用于崩溃展示。
//! - 每个 Core 进程各放进一个 Job Object（`job` 模块，句柄全部由主进程持有）：主进程被强杀时系统回收全部 Core
//!   及其子孙进程；结束单个 Core（淘汰、空闲回收、停止）时结束其整个作业，工具子进程不残留。
//! - 结束进程、等待 stderr 收尾都不在监管器锁内进行，且 stderr 收尾有时限（后代进程可能仍持有管道写端）。
//! - stdin / stdout 由 `rpc_bridge` 接管（[`CoreProcess::take_stdin`]、[`CoreProcess::take_stdout`]）。
//! - 健康检查与 10 分钟空闲回收依赖 `rpc_bridge` 提供的活动信息，随其接入；这里先提供
//!   [`Supervisor::evict_idle`] 与按最久未使用淘汰的上限控制。

// 由 rpc_bridge 与前端命令使用；它们接入前非测试构建先放行未使用告警，接入后删除此属性。
#![cfg_attr(not(test), allow(dead_code))]

use std::collections::{HashMap, HashSet, VecDeque};
use std::fmt;
use std::fs::{File, OpenOptions};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStderr, ChildStdin, ChildStdout, Command, ExitStatus, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::thread::JoinHandle;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use sha2::{Digest, Sha256};

use crate::job::Job;
use crate::local_proxy::LocalProxyEndpoint;
use crate::paths::DataPaths;
use crate::sealed_pipe::SealedKeyPipe;

/// 崩溃时展示的 stderr 行数（第 5.4 节）。
pub(crate) const STDERR_TAIL_LINES: usize = 200;
/// 同时运行的 Core 进程默认上限与可调范围（第 2.2 节）。
pub(crate) const DEFAULT_MAX_PROCESSES: usize = 4;
pub(crate) const MAX_PROCESSES_RANGE: std::ops::RangeInclusive<usize> = 1..=8;
/// 空闲回收时长（第 2.2 节）。
pub(crate) const IDLE_TIMEOUT: Duration = Duration::from_secs(10 * 60);
/// 1 分钟内连续崩溃 3 次不再自动重启（第 5.5 节）。
pub(crate) const CRASH_WINDOW: Duration = Duration::from_secs(60);
pub(crate) const CRASH_LIMIT: usize = 3;
/// 进程结束后等待 stderr 读取线程收尾的时限：超时即放弃等待（线程留在后台直到管道关闭）。
const STDERR_DRAIN_TIMEOUT: Duration = Duration::from_secs(1);

#[cfg(windows)]
const NODE_EXE: &str = "node.exe";
#[cfg(windows)]
const PYTHON_EXE: &str = "python.exe";
#[cfg(not(windows))]
const PYTHON_EXE: &str = "python";
#[cfg(not(windows))]
const NODE_EXE: &str = "node";

/// 传递给 `node.exe` 前必须清除的危险注入/调试/证书劫持环境变量（ADR 0028）。
pub(crate) const SANITIZED_NODE_ENV_VARS: &[&str] = &[
    "NODE_OPTIONS",
    "NODE_TLS_REJECT_UNAUTHORIZED",
    "NODE_EXTRA_CA_CERTS",
    "NODE_USE_SYSTEM_CA",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "NODE_DEBUG",
    "NODE_REDIRECT_WARNINGS",
    "NODE_INSPECT_PUBLISH_UID",
    "NODE_REPL_HISTORY",
];

/// 密封 Agent Core 在磁盘上的真实文件集合（ADR 0028 M4）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SealedCoreFiles {
    /// 外部最小引导脚本 `boot.mjs`（经 `node --import <file URL>` 载入）
    pub(crate) boot: PathBuf,
    /// 密封归档 `core.dat`（PRCD v1）
    pub(crate) core_dat: PathBuf,
    /// Context-Aware Rust N-API 加载器 `primus_loader.node`；纯 JS 回退模式为 `None`
    pub(crate) loader: Option<PathBuf>,
}

/// Core 运行文件的位置。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct CoreLayout {
    /// 内置 Node 运行时
    pub(crate) node: PathBuf,
    /// RPC 模式入口 `rpc-entry.js`（密封模式下为虚拟路径，由 `boot.mjs` 拦截加载）
    pub(crate) entry: PathBuf,
    /// 第一方扩展 `primus-bundle.js`（密封模式下为虚拟路径）
    pub(crate) extension: PathBuf,
    /// 命令行入口 `cli.js`（`mcp list` / `mcp login` 等，见 [`Supervisor::run_cli`]）
    pub(crate) cli: PathBuf,
    /// 内置 Python 目录（运行时目录下的 `python/`，ADR 0010）；不存在时不注入 Python 环境
    pub(crate) python: PathBuf,
    /// 密封 Core 真实磁盘文件；开发/明文模式下为 `None`
    pub(crate) sealed: Option<SealedCoreFiles>,
    /// 仅单测夹具：使用合成的空/临时 `core.dat` 时跳过与编译期 `PRIMUS_SEALED_CORE_META` 哈希比对。
    #[cfg(test)]
    skip_sealed_integrity: bool,
}

impl CoreLayout {
    /// 由运行时目录与 Core 目录组成（明文布局）。
    pub(crate) fn new(runtime_dir: &Path, core_dir: &Path) -> Self {
        Self {
            node: runtime_dir.join(NODE_EXE),
            entry: core_dir.join("rpc-entry.js"),
            extension: core_dir.join("extensions").join("primus-bundle.js"),
            cli: core_dir.join("cli.js"),
            python: runtime_dir.join("python"),
            sealed: None,
            #[cfg(test)]
            skip_sealed_integrity: false,
        }
    }

    /// 密封布局（ADR 0028 M4）：`entry`/`extension`/`cli` 为 `core_dir` 下的虚拟路径，
    /// 真实磁盘文件仅有 `boot.mjs`、`core.dat` 与可选 `primus_loader.node`。
    pub(crate) fn new_sealed(runtime_dir: &Path, core_dir: &Path, native_loader: bool) -> Self {
        let mut layout = Self::new(runtime_dir, core_dir);
        layout.sealed = Some(SealedCoreFiles {
            boot: core_dir.join("boot.mjs"),
            core_dat: core_dir.join("core.dat"),
            loader: native_loader.then(|| core_dir.join("primus_loader.node")),
        });
        layout
    }

    #[cfg(test)]
    fn without_sealed_integrity_check(mut self) -> Self {
        self.skip_sealed_integrity = true;
        self
    }

    /// 内置 Python 可执行文件的路径（不检查是否存在；能力市场的 Python MCP 用它，ADR 0024）。
    pub(crate) fn python_exe(&self) -> PathBuf {
        self.python.join(PYTHON_EXE)
    }

    /// 内置 Python 可执行文件存在时返回其目录。
    pub(crate) fn bundled_python(&self) -> Option<&Path> {
        self.python
            .join(PYTHON_EXE)
            .is_file()
            .then_some(self.python.as_path())
    }

    /// 安装目录布局（第 3.2 节、ADR 0028）：`<exe 目录>/resources/{runtime,agent-core}`。
    /// 当编译期注入 `PRIMUS_SEALED_CORE_META`（`cfg(primus_sealed_core)`）时自动启用密封布局。
    pub(crate) fn installed(exe_dir: &Path) -> Self {
        let resources = exe_dir.join("resources");
        let runtime = resources.join("runtime");
        let core = resources.join("agent-core");
        #[cfg(primus_sealed_core)]
        {
            let native = crate::builtin::sealed_core_loader_mode() != "js";
            Self::new_sealed(&runtime, &core, native)
        }
        #[cfg(not(primus_sealed_core))]
        {
            Self::new(&runtime, &core)
        }
    }

    /// 开发模式布局：`pnpm build:core` 与 `pnpm build:extensions` 产出的仓库 `dist/{runtime,agent-core}`。
    /// `dist/runtime` 只含 Windows 运行时，其他平台的开发构建改用 PATH 中的 `node`。
    pub(crate) fn dev(repo_root: &Path) -> Self {
        let dist = repo_root.join("dist");
        let mut layout = Self::new(&dist.join("runtime"), &dist.join("agent-core"));
        if !cfg!(windows) {
            layout.node = PathBuf::from(NODE_EXE);
        }
        layout
    }

    /// 按构建模式选择布局（与 `paths` 的数据目录规则一致：debug 构建视为开发模式）。
    pub(crate) fn resolve(dev_mode: bool, exe_dir: &Path, repo_root: &Path) -> Self {
        if dev_mode {
            Self::dev(repo_root)
        } else {
            Self::installed(exe_dir)
        }
    }

    /// 检查运行文件是否齐全并校验完整性（`node` 为裸命令名时仅用于非 Windows 开发构建，不检查）。
    pub(crate) fn check(&self) -> Result<(), SupervisorError> {
        let node_is_bare = self.node.parent().is_none_or(|p| p.as_os_str().is_empty());
        let mut required: Vec<&Path> = Vec::new();
        if !node_is_bare {
            required.push(&self.node);
        }
        if let Some(ref sealed) = self.sealed {
            required.push(&sealed.boot);
            required.push(&sealed.core_dat);
            if let Some(ref loader) = sealed.loader {
                required.push(loader);
            }
        } else {
            required.push(&self.entry);
            required.push(&self.extension);
        }
        match required.into_iter().find(|p| !p.is_file()) {
            Some(missing) if missing == self.node => {
                Err(SupervisorError::NodeNotFound(missing.to_path_buf()))
            }
            Some(missing) => Err(SupervisorError::MissingFile(missing.to_path_buf())),
            None => {
                self.verify_node_integrity()?;
                self.verify_sealed_integrity()
            }
        }
    }

    /// 生产构建下校验内置 `node.exe` 的 SHA-256 与构建期固化官方哈希一致（ADR 0028）。
    pub(crate) fn verify_node_integrity(&self) -> Result<(), SupervisorError> {
        let node_is_bare = self.node.parent().is_none_or(|p| p.as_os_str().is_empty());
        if cfg!(debug_assertions) || !cfg!(windows) || node_is_bare {
            return Ok(());
        }
        if let Some(expected) = crate::builtin::pinned_node_exe_sha256() {
            verify_file_sha256(&self.node, &expected, "内置 Node 运行时")?;
        }
        Ok(())
    }

    /// 密封 Core 构建下校验 `core.dat`、`boot.mjs` 与可选 `primus_loader.node` 的 SHA-256（ADR 0028 M4）。
    pub(crate) fn verify_sealed_integrity(&self) -> Result<(), SupervisorError> {
        #[cfg(test)]
        if self.skip_sealed_integrity {
            return Ok(());
        }
        #[cfg(primus_sealed_core)]
        if let Some(ref sealed) = self.sealed {
            let dat_sha: [u8; 32] = crate::builtin::sealed_core_dat_sha256()
                .as_slice()
                .try_into()
                .map_err(|_| {
                    SupervisorError::IntegrityMismatch("编译期 core.dat 哈希无效".to_owned())
                })?;
            verify_file_sha256(&sealed.core_dat, &dat_sha, "密封内核归档")?;

            let boot_sha: [u8; 32] = crate::builtin::sealed_core_boot_sha256()
                .as_slice()
                .try_into()
                .map_err(|_| {
                    SupervisorError::IntegrityMismatch("编译期 boot.mjs 哈希无效".to_owned())
                })?;
            verify_file_sha256(&sealed.boot, &boot_sha, "密封内核引导脚本")?;

            if let Some(ref loader_path) = sealed.loader {
                let loader_sha: [u8; 32] = crate::builtin::sealed_core_loader_sha256()
                    .as_slice()
                    .try_into()
                    .map_err(|_| {
                        SupervisorError::IntegrityMismatch("编译期加载器哈希无效".to_owned())
                    })?;
                verify_file_sha256(loader_path, &loader_sha, "密封内核加载器")?;
            }
        }
        Ok(())
    }

    /// 返回所有需要加只读防原地篡改锁并按已打开句柄直接计算 SHA-256 的资源清单：
    /// `(路径, 是否为 node 运行时, 可选的期望 (SHA-256, 资源中文标签))`。
    #[allow(clippy::type_complexity)]
    fn required_lockable_resources(
        &self,
    ) -> Result<Vec<(&Path, bool, Option<([u8; 32], &'static str)>)>, SupervisorError> {
        let mut out = Vec::new();
        let node_is_bare = self.node.parent().is_none_or(|p| p.as_os_str().is_empty());
        if !node_is_bare {
            let expected_node = if !cfg!(debug_assertions) && cfg!(windows) {
                crate::builtin::pinned_node_exe_sha256().map(|sha| (sha, "内置 Node 运行时"))
            } else {
                None
            };
            out.push((self.node.as_path(), true, expected_node));
        }

        if let Some(ref sealed) = self.sealed {
            #[cfg(test)]
            let skip_sealed = self.skip_sealed_integrity;
            #[cfg(not(test))]
            let skip_sealed = false;

            let (boot_sha, dat_sha, loader_sha) = if skip_sealed {
                (None, None, None)
            } else {
                self.expected_sealed_hashes()?
            };
            out.push((sealed.boot.as_path(), false, boot_sha));
            out.push((sealed.core_dat.as_path(), false, dat_sha));
            if let Some(ref loader) = sealed.loader {
                out.push((loader.as_path(), false, loader_sha));
            }
        }
        Ok(out)
    }

    #[allow(clippy::type_complexity)]
    fn expected_sealed_hashes(
        &self,
    ) -> Result<
        (
            Option<([u8; 32], &'static str)>,
            Option<([u8; 32], &'static str)>,
            Option<([u8; 32], &'static str)>,
        ),
        SupervisorError,
    > {
        #[cfg(primus_sealed_core)]
        {
            let boot_sha: [u8; 32] = crate::builtin::sealed_core_boot_sha256()
                .as_slice()
                .try_into()
                .map_err(|_| {
                    SupervisorError::IntegrityMismatch("编译期 boot.mjs 哈希无效".to_owned())
                })?;
            let dat_sha: [u8; 32] = crate::builtin::sealed_core_dat_sha256()
                .as_slice()
                .try_into()
                .map_err(|_| {
                    SupervisorError::IntegrityMismatch("编译期 core.dat 哈希无效".to_owned())
                })?;
            let loader_sha = if self.sealed.as_ref().is_some_and(|s| s.loader.is_some()) {
                let sha: [u8; 32] = crate::builtin::sealed_core_loader_sha256()
                    .as_slice()
                    .try_into()
                    .map_err(|_| {
                        SupervisorError::IntegrityMismatch("编译期加载器哈希无效".to_owned())
                    })?;
                Some((sha, "密封内核加载器"))
            } else {
                None
            };
            Ok((
                Some((boot_sha, "密封内核引导脚本")),
                Some((dat_sha, "密封内核归档")),
                loader_sha,
            ))
        }
        #[cfg(not(primus_sealed_core))]
        {
            Ok((None, None, None))
        }
    }
}

fn is_windows_style_path(s: &str) -> bool {
    if cfg!(windows) || s.starts_with(r"\\") {
        return true;
    }
    let bytes = s.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'\\' | b'/')
}

/// 将本地绝对路径转为 Node `--import` 可在全平台（含 Windows 盘符、中文与空格路径、Unix 字面反斜杠）识别的 `file://` URL。
pub(crate) fn path_to_file_url(path: &Path) -> String {
    let raw = path.to_string_lossy();
    let stripped = raw
        .strip_prefix(r"\\?\UNC\")
        .map(|rest| format!(r"\\{rest}"))
        .or_else(|| raw.strip_prefix(r"\\?\").map(str::to_owned))
        .unwrap_or_else(|| raw.into_owned());

    // 仅对 Windows 路径将 `\` 转为 URL 分隔符 `/`；Unix 路径保留字面 `\` 并百分号编码为 `%5C`，防止拆断目录组件
    let is_win = is_windows_style_path(&stripped);
    let normalized = if is_win {
        stripped.replace('\\', "/")
    } else {
        stripped
    };

    let mut out = String::with_capacity(normalized.len() + 16);
    if is_win && let Some(unc_rest) = normalized.strip_prefix("//") {
        out.push_str("file://");
        percent_encode_file_url_body(&mut out, unc_rest);
    } else if normalized.starts_with('/') {
        out.push_str("file://");
        percent_encode_file_url_body(&mut out, &normalized);
    } else {
        // Windows 盘符路径（如 C:/Program Files/Primus/resources/agent-core/boot.mjs）
        out.push_str("file:///");
        percent_encode_file_url_body(&mut out, &normalized);
    }
    out
}

fn percent_encode_file_url_body(out: &mut String, text: &str) {
    for &b in text.as_bytes() {
        let keep =
            b.is_ascii_alphanumeric() || matches!(b, b'/' | b'-' | b'_' | b'.' | b'~' | b':');
        if keep {
            out.push(b as char);
        } else {
            use std::fmt::Write;
            let _ = write!(out, "%{b:02X}");
        }
    }
}

/// 直接在已加锁打开的只读句柄上流式计算 SHA-256（消除先按路径校验再按路径加锁的 TOCTOU 窗口）。
pub(crate) fn verify_open_file_sha256(
    file: &mut File,
    expected: &[u8; 32],
    label: &str,
) -> Result<(), SupervisorError> {
    use std::io::{Seek, SeekFrom};
    file.seek(SeekFrom::Start(0))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let actual: [u8; 32] = hasher.finalize().into();
    if actual != *expected {
        return Err(SupervisorError::IntegrityMismatch(format!(
            "{label} 完整性校验失败，请重新安装应用"
        )));
    }
    Ok(())
}

/// 流式计算文件 SHA-256 并与期望哈希比对，用于校验内置运行时与密封资源完整性。
pub(crate) fn verify_file_sha256(
    path: &Path,
    expected: &[u8; 32],
    label: &str,
) -> Result<(), SupervisorError> {
    let mut file = File::open(path)?;
    verify_open_file_sha256(&mut file, expected, label)
}

/// 断言传给 `node.exe` 的参数中绝不含 `--inspect*` 调试选项（ADR 0028）。
fn assert_no_inspect_args(cmd: &Command) {
    for arg in cmd.get_args() {
        let s = arg.to_string_lossy();
        assert!(
            !s.starts_with("--inspect"),
            "禁止向内置 Node 传递调试参数：{s}"
        );
    }
}

/// 一次 Core 启动的参数。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct LaunchOptions {
    /// 工作目录：用户选择的项目目录
    pub(crate) cwd: PathBuf,
    /// 恢复的会话文件；新会话为 None
    pub(crate) session_file: Option<PathBuf>,
    /// 没有会话文件时指定的会话 ID（`--session-id`，不存在则以此 ID 新建）：新会话由薄壳先定好 ID，
    /// 重启时用同一 ID 恢复到 Core 已写下的会话文件。与 `session_file` 同时给出时以文件为准（Core 不允许两者同用）
    pub(crate) session_id: Option<String>,
    /// 项目已信任时为 true（`--approve`），否则 `--no-approve`（第 17.2 节）
    pub(crate) approve: bool,
    /// 用户开启了离线模式
    pub(crate) offline: bool,
    /// 用户开启了遥测（默认关闭）
    pub(crate) telemetry: bool,
    /// 定时运行（ADR 0030）的权限模式：Some 时设 `PRIMUS_SCHEDULED=1` 与 `PRIMUS_SCHEDULED_MODE`，
    /// guard 叠加无人值守限制，不注册 plan 与 schedule
    pub(crate) scheduled: Option<String>,
}

/// 监管错误。
#[derive(Debug)]
pub(crate) enum SupervisorError {
    /// Core 运行文件缺失（安装损坏，或开发模式下未运行 `pnpm build:core` / `pnpm build:extensions`）
    MissingFile(PathBuf),
    /// 内置 Node 运行时缺失（安装损坏，或开发模式下未运行 `pnpm build:core`）
    NodeNotFound(PathBuf),
    /// 运行时或密封资源完整性校验失败
    IntegrityMismatch(String),
    /// 该会话已有运行中的 Core 进程
    AlreadyRunning(String),
    /// 1 分钟内已崩溃 3 次，不再自动重启
    CrashLoop(String),
    /// 已达进程上限且其他进程都在运行一轮，没有可淘汰的空闲进程
    LimitReached(usize),
    /// 拉起、放入作业或读写进程失败
    Io(io::Error),
}

impl fmt::Display for SupervisorError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingFile(p) => write!(f, "内核文件缺失：{}", p.display()),
            Self::NodeNotFound(p) => {
                write!(f, "未找到内置 Node 运行时：{}，请重新安装应用", p.display())
            }
            Self::IntegrityMismatch(msg) => write!(f, "{msg}"),
            Self::AlreadyRunning(key) => write!(f, "会话 {key} 的内核进程已在运行"),
            Self::CrashLoop(key) => {
                write!(
                    f,
                    "会话 {key} 的内核 1 分钟内连续崩溃 {CRASH_LIMIT} 次，已停止自动重启"
                )
            }
            Self::LimitReached(max) => write!(
                f,
                "同时运行的内核已达上限（{max} 个）且都在工作，请等其中一个结束或在设置中调高上限"
            ),
            Self::Io(e) => write!(f, "内核进程操作失败：{e}"),
        }
    }
}

impl std::error::Error for SupervisorError {}

impl From<io::Error> for SupervisorError {
    fn from(e: io::Error) -> Self {
        Self::Io(e)
    }
}

/// 构造 Core 启动命令（不拉起）。
pub(crate) fn build_command(
    layout: &CoreLayout,
    paths: &DataPaths,
    opts: &LaunchOptions,
    proxy: Option<&LocalProxyEndpoint>,
) -> Command {
    let mut cmd = Command::new(&layout.node);
    if let Some(ref sealed) = layout.sealed {
        cmd.arg("--import").arg(path_to_file_url(&sealed.boot));
    }
    cmd.arg(&layout.entry);
    if let Some(session) = &opts.session_file {
        cmd.arg("--session").arg(session);
    } else if let Some(id) = &opts.session_id {
        cmd.arg("--session-id").arg(id);
    }
    cmd.arg(if opts.approve {
        "--approve"
    } else {
        "--no-approve"
    });
    cmd.arg("-e").arg(&layout.extension);
    cmd.current_dir(&opts.cwd);
    apply_core_env(&mut cmd, layout, paths, opts.offline, opts.telemetry, proxy);
    match &opts.scheduled {
        Some(mode) => {
            cmd.env("PRIMUS_SCHEDULED", "1")
                .env("PRIMUS_SCHEDULED_MODE", mode);
        }
        None => {
            cmd.env_remove("PRIMUS_SCHEDULED")
                .env_remove("PRIMUS_SCHEDULED_MODE");
        }
    }
    // 仅主会话 Core 且处于纯 JS 回退模式（无 primus_loader.node）时注入子 Agent 密封管道桥令牌；
    // native 模式与 CLI / SSH 探测进程均不暴露该内部端点。
    if layout.sealed.as_ref().is_some_and(|s| s.loader.is_none())
        && let Some((ipc_url, ipc_tok)) = proxy.and_then(|ep| ep.sealed_ipc())
    {
        cmd.env("PRIMUS_SEALED_IPC_URL", ipc_url)
            .env("PRIMUS_SEALED_IPC_TOKEN", ipc_tok);
    }
    assert_no_inspect_args(&cmd);

    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;
        // node.exe 是控制台程序：不弹黑框
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

/// Core 进程的环境（技术方案第 4.4 节、ADR 0028）：会话进程与命令行（[`Supervisor::run_cli`]）共用，保证两者读写同一份
/// Core 用户目录、临时目录、Python、本地代理与代理环境变量净化设置。
fn apply_core_env(
    cmd: &mut Command,
    layout: &CoreLayout,
    paths: &DataPaths,
    offline: bool,
    telemetry: bool,
    proxy: Option<&LocalProxyEndpoint>,
) {
    let tmp = paths.tmp_dir();
    cmd.env("PRIMUS_CODING_AGENT_DIR", paths.core_dir())
        .env("PRIMUS_CODING_AGENT_SESSION_DIR", paths.sessions_dir())
        .env("TEMP", &tmp)
        .env("TMP", &tmp)
        .env("PRIMUS_SKIP_VERSION_CHECK", "1")
        .env("PRIMUS_TELEMETRY", if telemetry { "1" } else { "0" })
        .env(
            "PRIMUS_WEB_SETTINGS",
            crate::web_settings::settings_file(paths),
        )
        // 记忆设置（ADR 0029）：primus-memory 每轮开始前读取
        .env(
            "PRIMUS_MEMORY_SETTINGS",
            crate::memory_settings::settings_file(paths),
        )
        // 子 Agent 设置（ADR 0025）：primus-subagent 每次调用时读取
        .env(
            "PRIMUS_SUBAGENT_SETTINGS",
            crate::subagent_settings::settings_file(paths),
        )
        // App 设置（含远程 SSH 服务器列表，ADR 0027）：primus-ssh 每轮开始前读取
        .env(
            "PRIMUS_APP_SETTINGS",
            crate::app_settings::settings_file(paths),
        )
        // 定时任务目录（ADR 0030）：primus-schedule 读写任务文件
        .env(
            "PRIMUS_SCHEDULES_DIR",
            crate::schedules::schedules_dir(paths),
        )
        // 知识库配置文件路径与鉴权头开关：primus-knowledge 每次请求只从配置文件读取登录时落盘的地址，
        // 不再下发启动时的地址快照（切换地址后会把新令牌发往旧服务），也不把联调用的上游覆盖变量传给 Core
        .env_remove("PRIMUS_KNOWLEDGE_BASE_URL")
        .env_remove(crate::knowledge::BASE_URL_ENV)
        .env(
            "PRIMUS_KNOWLEDGE_SETTINGS",
            crate::knowledge::config_file_path(&paths.app_dir()),
        )
        .env(
            "PRIMUS_KNOWLEDGE_AUTH",
            if crate::knowledge::auth_enabled() {
                "1"
            } else {
                "0"
            },
        );
    // 内置模型/图片/搜索统一经薄壳本地回环代理中转（ADR 0028），真实密钥不离开 Primus.exe
    if let Some(ep) = proxy {
        cmd.env("PRIMUS_IMAGE_BASE_URL", ep.image_base_url())
            .env("PRIMUS_SEARCH_BASE_URL", ep.search_base_url())
            .env("PRIMUS_PROXY_TOKEN", ep.token());
    } else {
        cmd.env_remove("PRIMUS_IMAGE_BASE_URL")
            .env_remove("PRIMUS_SEARCH_BASE_URL")
            .env_remove("PRIMUS_PROXY_TOKEN");
    }
    cmd.env_remove("PRIMUS_SEALED_IPC_URL")
        .env_remove("PRIMUS_SEALED_IPC_TOKEN");
    for var in SANITIZED_NODE_ENV_VARS {
        cmd.env_remove(var);
    }
    cmd.env_remove("PRIMUS_CORE_PIPE");
    match std::env::current_exe() {
        Ok(exe) => cmd.env("PRIMUS_EXE", exe),
        Err(_) => cmd.env_remove("PRIMUS_EXE"),
    };
    if offline {
        cmd.env("PRIMUS_OFFLINE", "1");
    } else {
        cmd.env_remove("PRIMUS_OFFLINE");
    }
    if let Some(python) = layout.bundled_python() {
        apply_python_env(cmd, python, paths, std::env::var_os("PATH").as_deref());
    }
    // 有 Windows 系统代理时 Core 走代理，没有时直连（ADR 0015）；回环始终放行
    crate::platform::proxy::apply_core_proxy_env(cmd);
}

/// 构造 Core 命令行的调用（不拉起）：`node [--import boot.mjs] cli.js <args>`，环境同会话进程（[`apply_core_env`]），
/// 工作目录为 Core 用户目录（不在任何项目里，只读写用户级配置），stdin 为空。
pub(crate) fn build_cli_command(
    layout: &CoreLayout,
    paths: &DataPaths,
    args: &[&str],
    proxy: Option<&LocalProxyEndpoint>,
) -> Command {
    let mut cmd = Command::new(&layout.node);
    if let Some(ref sealed) = layout.sealed {
        cmd.arg("--import").arg(path_to_file_url(&sealed.boot));
    }
    // 仅断言传给 Node 自身的选项不含 --inspect*，不拦截脚本路径之后的应用参数（如名称含 --inspect 的 MCP 条目）
    assert_no_inspect_args(&cmd);
    cmd.arg(&layout.cli).args(args);
    cmd.current_dir(paths.core_dir());
    apply_core_env(&mut cmd, layout, paths, false, false, proxy);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

/// 一次 Core 命令行调用的结果。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CliOutput {
    /// 退出码；超时被结束或被信号结束时为 None
    pub(crate) code: Option<i32>,
    pub(crate) stdout: String,
    pub(crate) stderr: String,
    /// 超过时限被结束
    pub(crate) timed_out: bool,
}

/// 命令行输出（stdout、stderr 各自）最多保留的字节数，超出部分丢弃。
const CLI_OUTPUT_LIMIT: usize = 4 * 1024 * 1024;

/// 读完一个输出管道，只保留前 [`CLI_OUTPUT_LIMIT`] 字节（之后的照常读走，子进程不会因管道写满而卡住）。
fn read_capped(mut pipe: impl Read + Send + 'static) -> std::thread::JoinHandle<Vec<u8>> {
    std::thread::spawn(move || {
        let mut kept = Vec::new();
        let mut buf = [0u8; 8192];
        loop {
            match pipe.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let room = CLI_OUTPUT_LIMIT.saturating_sub(kept.len());
                    kept.extend_from_slice(&buf[..n.min(room)]);
                }
            }
        }
        kept
    })
}

/// 拉起命令并等待结束（可选通过 stdin 传入一次性请求体、可选附带密封 Core 密钥管道），超过 `timeout` 时结束整个作业。
fn run_with_timeout_and_stdin_pipe(
    mut cmd: Command,
    stdin_payload: Option<&[u8]>,
    sealed_pipe: Option<SealedKeyPipe>,
    timeout: Duration,
) -> Result<CliOutput, SupervisorError> {
    let job = Job::new()?;
    cmd.env(crate::job::JOB_NAME_ENV, job.name());
    if let Some(ref pipe) = sealed_pipe {
        cmd.env("PRIMUS_CORE_PIPE", pipe.pipe_name());
    }
    let mut child = cmd.spawn()?;
    if let Err(e) = job.assign(&child) {
        let _ = child.kill();
        let _ = child.wait();
        return Err(e.into());
    }
    if let Some(pipe) = sealed_pipe {
        pipe.arm(child.id());
    }
    if let Some(payload) = stdin_payload
        && let Some(mut stdin) = child.stdin.take()
    {
        let _ = stdin.write_all(payload);
        let _ = stdin.flush();
    }
    let out = child.stdout.take().map(read_capped);
    let err = child.stderr.take().map(read_capped);
    let start = Instant::now();
    let mut timed_out = false;
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break Some(status);
        }
        if start.elapsed() >= timeout {
            timed_out = true;
            let _ = job.terminate();
            let _ = child.kill();
            let _ = child.wait();
            break None;
        }
        std::thread::sleep(Duration::from_millis(50));
    };
    // 进程结束后其子进程可能还拿着管道：结束整个作业，读取线程随管道关闭收尾
    let _ = job.terminate();
    let text = |h: Option<std::thread::JoinHandle<Vec<u8>>>| {
        h.and_then(|h| h.join().ok())
            .map(|b| String::from_utf8_lossy(&b).into_owned())
            .unwrap_or_default()
    };
    Ok(CliOutput {
        code: status.and_then(|s| s.code()),
        stdout: text(out),
        stderr: text(err),
        timed_out,
    })
}

/// 内置 Python 的环境（ADR 0010）：Python 目录与用户包脚本目录放在 `PATH` 最前（先于系统里的 Python 与
/// Windows 应用商店的 `python.exe` 占位程序），`pip install` 装到数据目录（安装目录只读，约束 C2），
/// `sitecustomize.py` 按 `PRIMUS_PYTHON_PACKAGES` 把该目录加入 `sys.path`。
fn apply_python_env(
    cmd: &mut Command,
    python: &Path,
    paths: &DataPaths,
    inherited_path: Option<&std::ffi::OsStr>,
) {
    let packages = paths.python_packages_dir();
    let mut dirs = vec![python.to_path_buf(), packages.join("bin")];
    if let Some(path) = inherited_path {
        dirs.extend(std::env::split_paths(path));
    }
    if let Ok(joined) = std::env::join_paths(dirs) {
        cmd.env("PATH", joined);
    }
    cmd.env("PRIMUS_PYTHON_PACKAGES", &packages)
        .env("PIP_TARGET", &packages)
        .env("PIP_CACHE_DIR", paths.python_dir().join("cache"))
        .env("PIP_DISABLE_PIP_VERSION_CHECK", "1")
        .env("PIP_NO_WARN_SCRIPT_LOCATION", "1")
        // 用户环境里的 PYTHONPATH / PYTHONHOME 不进入内置 Python（ADR 0010）；pip 隔离构建会自行设置 PYTHONPATH
        .env_remove("PYTHONPATH")
        .env_remove("PYTHONHOME");
}

/// 最近若干行 stderr（线程安全，读取线程写入、界面读取）。
#[derive(Debug, Clone)]
pub(crate) struct StderrTail {
    lines: Arc<Mutex<VecDeque<String>>>,
    capacity: usize,
}

impl StderrTail {
    pub(crate) fn new(capacity: usize) -> Self {
        Self {
            lines: Arc::new(Mutex::new(VecDeque::with_capacity(capacity))),
            capacity,
        }
    }

    fn guard(&self) -> MutexGuard<'_, VecDeque<String>> {
        // 读取线程 panic 也不应让界面拿不到已收集的行
        self.lines.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(crate) fn push(&self, line: String) {
        let mut lines = self.guard();
        if lines.len() == self.capacity {
            lines.pop_front();
        }
        lines.push_back(line);
    }

    /// 按时间顺序返回保留的行。
    pub(crate) fn lines(&self) -> Vec<String> {
        self.guard().iter().cloned().collect()
    }
}

/// stderr 读取线程。
struct StderrReader {
    handle: JoinHandle<()>,
    /// 线程结束时发送端随之释放，`recv_timeout` 立即返回 Disconnected
    done: Receiver<()>,
}

impl StderrReader {
    /// 最多等待 `timeout` 让线程读完剩余输出；超时则不再等待
    /// （Core 的后代进程可能继承了 stderr 写端，管道迟迟不关闭）。
    fn finish(self, timeout: Duration) {
        match self.done.recv_timeout(timeout) {
            Ok(()) | Err(RecvTimeoutError::Disconnected) => {
                let _ = self.handle.join();
            }
            Err(RecvTimeoutError::Timeout) => {}
        }
    }
}

/// 后台读取 stderr：只按 LF 分行（去行尾 `\r`，非法 UTF-8 按替换字符处理），写日志并保留尾部。
fn spawn_stderr_reader(
    stderr: ChildStderr,
    tail: StderrTail,
    mut log: Option<File>,
) -> io::Result<StderrReader> {
    let (done_tx, done) = mpsc::channel::<()>();
    let handle = std::thread::Builder::new()
        .name("core-stderr".into())
        .spawn(move || {
            let _done = done_tx;
            let mut reader = BufReader::new(stderr);
            let mut buf = Vec::new();
            loop {
                buf.clear();
                match reader.read_until(b'\n', &mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {}
                }
                let line = buf.strip_suffix(b"\n").unwrap_or(&buf);
                let line = line.strip_suffix(b"\r").unwrap_or(line);
                let text = String::from_utf8_lossy(line).into_owned();
                if let Some(file) = log.as_mut() {
                    // 日志写失败不影响进程运行，丢弃后续日志写入
                    if writeln!(file, "{text}").is_err() {
                        log = None;
                    }
                }
                tail.push(text);
            }
        })?;
    Ok(StderrReader { handle, done })
}

/// UTC 日期 `YYYYMMDD`（日志文件名用；日志模块落地后统一按天滚动与清理）。
pub(crate) fn utc_date_stamp(now: SystemTime) -> String {
    let days = now
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() / 86_400)
        .unwrap_or(0) as i64;
    // Howard Hinnant 的 civil_from_days
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}{month:02}{day:02}")
}

/// 会话标识转成安全的文件名片段。
fn sanitize_key(key: &str) -> String {
    let s: String = key
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .take(64)
        .collect();
    if s.is_empty() { "core".into() } else { s }
}

struct SealedParentGuard {
    parents: Arc<Mutex<HashSet<u32>>>,
    pid: u32,
}

impl SealedParentGuard {
    fn register(parents: &Arc<Mutex<HashSet<u32>>>, pid: u32) -> Self {
        parents
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(pid);
        Self {
            parents: Arc::clone(parents),
            pid,
        }
    }
}

impl Drop for SealedParentGuard {
    fn drop(&mut self) {
        self.parents
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(&self.pid);
    }
}

/// 一个运行中的 Core 进程。
pub(crate) struct CoreProcess {
    child: Child,
    stdin: Option<ChildStdin>,
    stdout: Option<ChildStdout>,
    tail: StderrTail,
    stderr_reader: Option<StderrReader>,
    /// 本进程独占的作业：结束时连同子孙进程一起结束
    job: Job,
    sealed_parent_guard: Option<SealedParentGuard>,
    last_used: Instant,
}

impl CoreProcess {
    pub(crate) fn pid(&self) -> u32 {
        self.child.id()
    }

    /// 交给 rpc_bridge 的写端（只能取一次）。
    pub(crate) fn take_stdin(&mut self) -> Option<ChildStdin> {
        self.stdin.take()
    }

    /// 交给 rpc_bridge 的读端（只能取一次）。
    pub(crate) fn take_stdout(&mut self) -> Option<ChildStdout> {
        self.stdout.take()
    }

    /// 最近的 stderr 行。
    pub(crate) fn stderr_tail(&self) -> Vec<String> {
        self.tail.lines()
    }

    /// 标记一次活动（rpc_bridge 收发记录时调用），用于空闲回收与最久未使用淘汰。
    pub(crate) fn touch(&mut self) {
        self.last_used = Instant::now();
    }

    pub(crate) fn idle_for(&self) -> Duration {
        self.last_used.elapsed()
    }

    /// 进程是否已退出（不阻塞）。
    pub(crate) fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
        self.child.try_wait()
    }

    /// 有时限地等待 stderr 读取线程收尾。
    fn drain_stderr(&mut self) {
        if let Some(reader) = self.stderr_reader.take() {
            reader.finish(STDERR_DRAIN_TIMEOUT);
        }
    }

    /// 结束进程及其子孙进程并回收，返回最近的 stderr。不要在持有监管器锁时调用。
    pub(crate) fn kill(mut self) -> Vec<String> {
        self.sealed_parent_guard.take();
        self.stdin.take();
        let _ = self.job.terminate();
        let _ = self.child.kill();
        let _ = self.child.wait();
        self.drain_stderr();
        self.tail.lines()
    }
}

/// 拉起时腾出的进程：因上限被淘汰的，以及已自行退出、被移出表的。drop 时结束（不要在持有监管器锁时 drop）。
#[derive(Default)]
pub(crate) struct Evicted {
    evicted: Vec<(String, CoreProcess)>,
    exited: Vec<(String, CoreProcess)>,
}

impl Evicted {
    /// 进程已不在表里的会话：因进程上限被淘汰的，以及已自行退出、被清理的。
    /// 调用方据此把它们标为未运行（发送得到 NotRunning，重启可恢复）。
    pub(crate) fn keys(&self) -> Vec<String> {
        self.evicted
            .iter()
            .chain(&self.exited)
            .map(|(k, _)| k.clone())
            .collect()
    }

    fn append(&mut self, mut other: Evicted) {
        self.evicted.append(&mut other.evicted);
        self.exited.append(&mut other.exited);
    }
}

impl Drop for Evicted {
    fn drop(&mut self) {
        for (_, process) in self.evicted.drain(..).chain(self.exited.drain(..)) {
            process.kill();
        }
    }
}

/// 拉起前预留的名额（[`Supervisor::reserve`]）：占着名额直到 [`Reservation::commit`]；未提交即 drop 时归还。
/// 进程创建（[`Reservation::launch`]）不持任何锁，其他会话的发送、关闭不必等它。
pub(crate) struct Reservation<'a> {
    supervisor: &'a Supervisor,
    key: String,
    committed: bool,
}

impl Reservation<'_> {
    /// 创建 Core 进程（不持锁）；失败时 drop 预留即归还名额，不影响其他会话。
    pub(crate) fn launch(&self, opts: &LaunchOptions) -> Result<CoreProcess, SupervisorError> {
        self.supervisor.launch(&self.key, opts)
    }

    /// 登记新进程，超出上限时淘汰最久未使用的空闲进程（`is_busy` 在监管器锁内求值，调用方让它与
    /// “进入忙碌”持同一把锁）。预留之后若空闲会话转为忙碌、腾不出位置，不结束正在工作的会话，
    /// 而是拒绝新进程（[`Rejected`]，drop 时结束新进程；不要在持锁时 drop）：进程数始终不超过上限（第 2.2 节）。
    pub(crate) fn commit(
        mut self,
        process: CoreProcess,
        is_busy: impl Fn(&str) -> bool,
    ) -> Result<(u32, Evicted), Rejected> {
        self.committed = true;
        let key = self.key.as_str();
        let max = self.supervisor.max_processes();
        let mut state = self.supervisor.state();
        state.starting.remove(key);
        let excess = (state.procs.len() + 1).saturating_sub(max);
        let mut idle: Vec<(String, Duration)> = state
            .procs
            .iter()
            .filter(|(k, _)| !is_busy(k))
            .map(|(k, p)| (k.clone(), p.idle_for()))
            .collect();
        if idle.len() < excess {
            return Err(Rejected {
                max,
                process: Some(Box::new(process)),
            });
        }
        // 最久未使用的先淘汰
        idle.sort_by_key(|(_, idle_for)| std::cmp::Reverse(*idle_for));
        let mut evicted = Evicted::default();
        for (lru, _) in idle.into_iter().take(excess) {
            if let Some(process) = state.procs.remove(&lru) {
                evicted.evicted.push((lru, process));
            }
        }
        let pid = process.pid();
        state.procs.insert(key.to_owned(), process);
        Ok((pid, evicted))
    }
}

/// 登记被拒绝：进程都在工作、腾不出位置（[`Reservation::commit`]）。带着新创建的进程，drop 时结束它
/// （不要在持锁时 drop）；转换成 [`SupervisorError::LimitReached`] 时同样结束。
pub(crate) struct Rejected {
    max: usize,
    /// 装箱：Windows 上 `CoreProcess` 带作业对象等句柄，体积大，避免 `Result` 的错误类型过大
    process: Option<Box<CoreProcess>>,
}

impl Drop for Rejected {
    fn drop(&mut self) {
        if let Some(process) = self.process.take() {
            (*process).kill();
        }
    }
}

impl From<Rejected> for SupervisorError {
    fn from(rejected: Rejected) -> Self {
        Self::LimitReached(rejected.max)
    }
}

impl Drop for Reservation<'_> {
    fn drop(&mut self) {
        if !self.committed {
            self.supervisor.state().starting.remove(&self.key);
        }
    }
}

/// 崩溃计数：窗口内达到上限即不再自动重启（第 5.5 节）。
#[derive(Debug, Clone)]
pub(crate) struct CrashTracker {
    window: Duration,
    limit: usize,
    history: VecDeque<Instant>,
}

impl Default for CrashTracker {
    fn default() -> Self {
        Self::new(CRASH_WINDOW, CRASH_LIMIT)
    }
}

impl CrashTracker {
    pub(crate) fn new(window: Duration, limit: usize) -> Self {
        Self {
            window,
            limit,
            history: VecDeque::new(),
        }
    }

    fn prune(&mut self, now: Instant) {
        while let Some(&first) = self.history.front() {
            if now.saturating_duration_since(first) >= self.window {
                self.history.pop_front();
            } else {
                break;
            }
        }
    }

    /// 记录一次崩溃。
    pub(crate) fn record(&mut self, now: Instant) {
        self.prune(now);
        self.history.push_back(now);
    }

    /// 是否还允许自动重启。
    pub(crate) fn allows_restart(&mut self, now: Instant) -> bool {
        self.prune(now);
        self.history.len() < self.limit
    }
}

/// 一个已退出的 Core 进程（由 [`Supervisor::reap_exited`] 返回）。
#[derive(Debug)]
pub(crate) struct ExitedCore {
    pub(crate) key: String,
    pub(crate) status: ExitStatus,
    pub(crate) stderr_tail: Vec<String>,
    /// 是否还允许自动重启（1 分钟内第 3 次崩溃后为 false）
    pub(crate) restart_allowed: bool,
}

struct State {
    procs: HashMap<String, CoreProcess>,
    crashes: HashMap<String, CrashTracker>,
    /// 已预留名额、正在创建进程的会话（占名额，不可淘汰）
    starting: HashSet<String>,
}

/// Core 进程池。
pub(crate) struct Supervisor {
    layout: CoreLayout,
    paths: DataPaths,
    proxy: Option<LocalProxyEndpoint>,
    sealed_ipc_parents: Option<Arc<Mutex<HashSet<u32>>>>,
    max_processes: Mutex<usize>,
    state: Mutex<State>,
    /// 持有 `node.exe` / `core.dat` / `boot.mjs` / `primus_loader.node` 的只读防篡改句柄，更新前统一释放。
    resource_locks: Mutex<Vec<File>>,
    #[cfg(test)]
    sealed_key_override: Option<[u8; 32]>,
}

impl Supervisor {
    pub(crate) fn new(layout: CoreLayout, paths: DataPaths) -> io::Result<Self> {
        // 启动时探测一次作业对象可用，失败则不让 App 带着无法回收的 Core 运行
        Job::new()?;
        Ok(Self {
            layout,
            paths,
            proxy: None,
            sealed_ipc_parents: None,
            max_processes: Mutex::new(DEFAULT_MAX_PROCESSES),
            state: Mutex::new(State {
                procs: HashMap::new(),
                crashes: HashMap::new(),
                starting: HashSet::new(),
            }),
            resource_locks: Mutex::new(Vec::new()),
            #[cfg(test)]
            sealed_key_override: None,
        })
    }

    pub(crate) fn with_proxy(mut self, proxy: Option<LocalProxyEndpoint>) -> Self {
        self.proxy = proxy;
        self
    }

    pub(crate) fn with_sealed_ipc_parents(
        mut self,
        parents: Option<Arc<Mutex<HashSet<u32>>>>,
    ) -> Self {
        self.sealed_ipc_parents = parents;
        self
    }

    #[cfg(test)]
    pub(crate) fn with_sealed_key(mut self, key: [u8; 32]) -> Self {
        self.sealed_key_override = Some(key);
        self
    }

    /// 生产/密封模式下原子获取全部必需的只读资源文件锁，并直接在这些已加锁句柄上完成 SHA-256 完整性核验：
    /// - 任一文件缺失、无法加锁或哈希不符时立即返回错误，不保留部分锁集合（允许后续重试）；
    /// - 消除“先按路径计算哈希、再按路径打开锁句柄”的 TOCTOU 时间窗。
    fn ensure_verified_resource_locks(&self) -> Result<(), SupervisorError> {
        if self.layout.sealed.is_none() && cfg!(debug_assertions) {
            let node_is_bare = self
                .layout
                .node
                .parent()
                .is_none_or(|p| p.as_os_str().is_empty());
            if !node_is_bare && !self.layout.node.is_file() {
                return Err(SupervisorError::NodeNotFound(self.layout.node.clone()));
            }
            return self.layout.verify_node_integrity();
        }

        let required = self.layout.required_lockable_resources()?;
        let mut guard = self
            .resource_locks
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if guard.len() == required.len() {
            return Ok(());
        }
        guard.clear();

        let mut temp_locks = Vec::with_capacity(required.len());
        for (path, is_node, expected_sha) in required {
            let mut file = match crate::sealed_assets::open_readonly_locked(path) {
                Ok(f) => f,
                Err(e) if e.kind() == io::ErrorKind::NotFound => {
                    return Err(if is_node {
                        SupervisorError::NodeNotFound(path.to_path_buf())
                    } else {
                        SupervisorError::MissingFile(path.to_path_buf())
                    });
                }
                Err(e) => return Err(SupervisorError::Io(e)),
            };
            if let Some((ref sha, label)) = expected_sha {
                verify_open_file_sha256(&mut file, sha, label)?;
            }
            temp_locks.push(file);
        }
        *guard = temp_locks;
        Ok(())
    }

    /// 释放持有的只读资源文件锁，确保热更新安装器可无冲突替换 `node.exe` 与密封 Core 文件。
    pub(crate) fn release_resource_locks(&self) {
        self.resource_locks
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clear();
    }

    fn create_sealed_pipe_if_needed(&self) -> Result<Option<SealedKeyPipe>, SupervisorError> {
        if self.layout.sealed.is_none() {
            return Ok(None);
        }
        let key = self.resolve_sealed_core_key()?;
        Ok(Some(SealedKeyPipe::create(key, &self.paths.tmp_dir())?))
    }

    pub(crate) fn resolve_sealed_core_key(&self) -> Result<[u8; 32], SupervisorError> {
        #[cfg(test)]
        if let Some(key) = self.sealed_key_override {
            return Ok(key);
        }
        #[cfg(primus_sealed_core)]
        {
            let bytes = crate::builtin::sealed_core_key();
            bytes.as_slice().try_into().map_err(|_| {
                SupervisorError::IntegrityMismatch("编译期密封内核密钥长度无效".to_owned())
            })
        }
        #[cfg(not(primus_sealed_core))]
        Err(SupervisorError::IntegrityMismatch(
            "当前构建未注入密封内核密钥".to_owned(),
        ))
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// 读取 Agent Core 版本号（`app_info` 用）：密封模式下直接返回构建期固化的版本号，
    /// 开发/明文模式下从 Core 目录的 `package.json` 读取。
    pub(crate) fn core_package_version(&self) -> Option<String> {
        if self.layout.sealed.is_some()
            && let Some(v) = crate::builtin::sealed_core_version()
        {
            return Some(v);
        }
        let pkg = self.layout.entry.parent()?.join("package.json");
        let text = std::fs::read_to_string(pkg).ok()?;
        let value: serde_json::Value = serde_json::from_str(&text).ok()?;
        value
            .get("version")
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned)
    }

    /// 设置进程上限（夹到 1–8）。
    pub(crate) fn set_max_processes(&self, max: usize) {
        let max = max.clamp(*MAX_PROCESSES_RANGE.start(), *MAX_PROCESSES_RANGE.end());
        *self
            .max_processes
            .lock()
            .unwrap_or_else(PoisonError::into_inner) = max;
    }

    pub(crate) fn max_processes(&self) -> usize {
        *self
            .max_processes
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    /// 为会话 `key` 拉起 Core。成功后若超出上限，结束最久未使用的其他进程；该会话 1 分钟内已崩溃 3 次时拒绝。
    pub(crate) fn spawn(&self, key: &str, opts: &LaunchOptions) -> Result<u32, SupervisorError> {
        self.spawn_evicting(key, opts, &[], |_| {})
    }

    /// 同 [`Supervisor::spawn`]，超出上限时只淘汰不在 `busy` 中的（空闲）进程，没有可淘汰的就拒绝拉起（第 2.2 节）。
    /// 要结束的会话先交给 `before_kill`（锁外、结束进程之前），调用方据此先把它们标为未运行，再结束进程。
    pub(crate) fn spawn_evicting(
        &self,
        key: &str,
        opts: &LaunchOptions,
        busy: &[String],
        before_kill: impl FnOnce(&[String]),
    ) -> Result<u32, SupervisorError> {
        let (pid, evicted) = self.spawn_with(key, opts, |k| busy.iter().any(|b| b == k))?;
        before_kill(&evicted.keys());
        Ok(pid)
    }

    /// 拉起会话的 Core：[`Supervisor::reserve`] → [`Reservation::launch`] → [`Reservation::commit`] 一次做完。
    /// 返回被淘汰与已退出的进程（在 drop 时结束，调用方在锁外 drop）。
    pub(crate) fn spawn_with(
        &self,
        key: &str,
        opts: &LaunchOptions,
        is_busy: impl Fn(&str) -> bool,
    ) -> Result<(u32, Evicted), SupervisorError> {
        let mut evicted = Evicted::default();
        let reservation = self.reserve(key, &is_busy, &mut evicted)?;
        let process = reservation.launch(opts)?;
        let (pid, more) = reservation.commit(process, &is_busy)?;
        evicted.append(more);
        Ok((pid, evicted))
    }

    /// 为会话预留名额（监管器锁内，不创建进程）：先移出已自行退出的进程（计一次崩溃、不占名额），
    /// 检查崩溃上限，再确认放得下——其他进程中空闲（`is_busy` 为假）的个数足以腾出位置，否则拒绝（第 2.2 节）。
    /// 预留中的会话占名额且不可淘汰。已退出的进程放进 `exited`（拒绝时也放）：调用方把这些会话标为未运行，在锁外 drop。
    pub(crate) fn reserve(
        &self,
        key: &str,
        is_busy: impl Fn(&str) -> bool,
        exited: &mut Evicted,
    ) -> Result<Reservation<'_>, SupervisorError> {
        self.ensure_verified_resource_locks()?;
        if self.layout.sealed.is_none() {
            if !self.layout.entry.is_file() {
                return Err(SupervisorError::MissingFile(self.layout.entry.clone()));
            }
            if !self.layout.extension.is_file() {
                return Err(SupervisorError::MissingFile(self.layout.extension.clone()));
            }
        }
        let max = self.max_processes();
        let mut state = self.state();
        if state.procs.contains_key(key) || state.starting.contains(key) {
            return Err(SupervisorError::AlreadyRunning(key.to_owned()));
        }
        let now = Instant::now();
        let gone: Vec<String> = state
            .procs
            .iter_mut()
            .filter_map(|(k, p)| matches!(p.try_wait(), Ok(Some(_))).then(|| k.clone()))
            .collect();
        for k in gone {
            if let Some(process) = state.procs.remove(&k) {
                state.crashes.entry(k.clone()).or_default().record(now);
                exited.exited.push((k, process));
            }
        }
        if let Some(tracker) = state.crashes.get_mut(key)
            && !tracker.allows_restart(now)
        {
            return Err(SupervisorError::CrashLoop(key.to_owned()));
        }
        let idle = state.procs.keys().filter(|k| !is_busy(k)).count();
        if state.procs.len() + state.starting.len() + 1 > max + idle {
            return Err(SupervisorError::LimitReached(max));
        }
        state.starting.insert(key.to_owned());
        Ok(Reservation {
            supervisor: self,
            key: key.to_owned(),
            committed: false,
        })
    }

    /// 运行 Core 命令行（`node [--import boot.mjs] cli.js <args>`，如 `mcp list --json`）：与会话进程同一套环境
    /// （共享 [`apply_core_env`]），放进独立的作业对象，超过 `timeout` 时连同其子进程一起结束。不占会话进程名额。
    pub(crate) fn run_cli(
        &self,
        args: &[&str],
        timeout: Duration,
    ) -> Result<CliOutput, SupervisorError> {
        self.ensure_verified_resource_locks()?;
        if self.layout.sealed.is_none() && !self.layout.cli.is_file() {
            return Err(SupervisorError::MissingFile(self.layout.cli.clone()));
        }
        let sealed_pipe = self.create_sealed_pipe_if_needed()?;
        run_with_timeout_and_stdin_pipe(
            build_cli_command(&self.layout, &self.paths, args, self.proxy.as_ref()),
            None,
            sealed_pipe,
            timeout,
        )
    }

    /// 调用第一方扩展 `primus-bundle.js --ssh-probe` 测试远程 SSH 连通性与认证（ADR 0027）。
    /// 请求体（含可选密码）仅通过 stdin 传递，不进命令行参数或环境变量。
    pub(crate) fn run_ssh_probe(
        &self,
        request_json: &[u8],
        timeout: Duration,
    ) -> Result<CliOutput, SupervisorError> {
        self.ensure_verified_resource_locks()?;
        if self.layout.sealed.is_none() && !self.layout.extension.is_file() {
            return Err(SupervisorError::MissingFile(self.layout.extension.clone()));
        }
        let sealed_pipe = self.create_sealed_pipe_if_needed()?;
        let mut cmd = Command::new(&self.layout.node);
        if let Some(ref sealed) = self.layout.sealed {
            cmd.arg("--import").arg(path_to_file_url(&sealed.boot));
        }
        assert_no_inspect_args(&cmd);
        cmd.arg(&self.layout.extension).arg("--ssh-probe");
        cmd.current_dir(self.paths.core_dir());
        apply_core_env(
            &mut cmd,
            &self.layout,
            &self.paths,
            false,
            false,
            self.proxy.as_ref(),
        );
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        run_with_timeout_and_stdin_pipe(cmd, Some(request_json), sealed_pipe, timeout)
    }

    /// 安装冒烟专用的零输入正向自检：通过薄壳正常的 `SealedKeyPipe` 与作业对象启动安装后的密封 Core，
    /// 发送固定只读 `get_state` 请求并核验 `success == true`，随后立即终止回收。不读取外部输入，不打印内部状态。
    pub(crate) fn verify_installed_core_rpc(&self, timeout: Duration) -> Result<(), String> {
        const VERIFY_KEY: &str = "__verify_installed_core__";
        let opts = LaunchOptions {
            cwd: self.paths.tmp_dir(),
            session_file: None,
            session_id: None,
            approve: false,
            offline: true,
            telemetry: false,
            scheduled: None,
        };
        self.spawn(VERIFY_KEY, &opts).map_err(|e| e.to_string())?;
        let pipes = self.with_process(VERIFY_KEY, |p| (p.stdin.take(), p.stdout.take()));
        let Some((Some(mut stdin), Some(mut stdout))) = pipes else {
            let _ = self.stop(VERIFY_KEY);
            self.shutdown();
            return Err("无法接管内核进程标准管道".to_owned());
        };

        if let Err(e) = stdin
            .write_all(b"{\"id\":\"verify-1\",\"type\":\"get_state\"}\n")
            .and_then(|()| stdin.flush())
        {
            drop(stdin);
            let _ = self.stop(VERIFY_KEY);
            self.shutdown();
            return Err(format!("发送 get_state 探针失败：{e}"));
        }

        let (tx, rx) = std::sync::mpsc::channel::<Result<(), String>>();
        std::thread::spawn(move || {
            let mut buf = [0u8; 4096];
            let mut pending: Vec<u8> = Vec::new();
            loop {
                match stdout.read(&mut buf) {
                    Ok(0) => {
                        let _ = tx.send(Err("内核在返回 get_state 响应前退出".to_owned()));
                        return;
                    }
                    Ok(n) => {
                        pending.extend_from_slice(&buf[..n]);
                        while let Some(nl) = pending.iter().position(|&b| b == b'\n') {
                            let mut line: Vec<u8> = pending.drain(..=nl).collect();
                            while matches!(line.last(), Some(b'\n' | b'\r')) {
                                line.pop();
                            }
                            if let Ok(val) = serde_json::from_slice::<serde_json::Value>(&line)
                                && val.get("type").and_then(serde_json::Value::as_str)
                                    == Some("response")
                                && val.get("id").and_then(serde_json::Value::as_str)
                                    == Some("verify-1")
                                && val.get("command").and_then(serde_json::Value::as_str)
                                    == Some("get_state")
                            {
                                if val.get("success").and_then(serde_json::Value::as_bool)
                                    == Some(true)
                                {
                                    let _ = tx.send(Ok(()));
                                } else {
                                    let _ = tx.send(Err("get_state 返回 success=false".to_owned()));
                                }
                                return;
                            }
                        }
                        if pending.len() > 4 * 1024 * 1024 {
                            let _ = tx.send(Err("get_state 探针输出超限".to_owned()));
                            return;
                        }
                    }
                    Err(e) => {
                        let _ = tx.send(Err(format!("读取内核输出失败：{e}")));
                        return;
                    }
                }
            }
        });

        let res = match rx.recv_timeout(timeout) {
            Ok(r) => r,
            Err(_) => Err(format!(
                "等待 get_state 响应超时（>{}s）",
                timeout.as_secs()
            )),
        };
        drop(stdin);
        let tail = self.stop(VERIFY_KEY).unwrap_or_default();
        self.shutdown();
        match res {
            Ok(()) => Ok(()),
            Err(msg) if tail.is_empty() => Err(msg),
            Err(msg) => Err(format!("{msg}（stderr: {}）", tail.join(" | "))),
        }
    }

    fn launch(&self, key: &str, opts: &LaunchOptions) -> Result<CoreProcess, SupervisorError> {
        let job = Job::new()?;
        let sealed_pipe = self.create_sealed_pipe_if_needed()?;
        let mut cmd = build_command(&self.layout, &self.paths, opts, self.proxy.as_ref());
        // 作业名传给 Core：`Primus.exe --secret` 据此确认调用方在本 App 的作业内（第 9.4 节）
        cmd.env(crate::job::JOB_NAME_ENV, job.name());
        if let Some(ref pipe) = sealed_pipe {
            cmd.env("PRIMUS_CORE_PIPE", pipe.pipe_name());
        }
        let mut child = cmd.spawn()?;
        if let Err(e) = job.assign(&child) {
            // 不在作业里的 Core 主进程崩溃时会残留，宁可不启动
            let _ = child.kill();
            let _ = child.wait();
            return Err(e.into());
        }
        let sealed_parent_guard = self
            .sealed_ipc_parents
            .as_ref()
            .map(|parents| SealedParentGuard::register(parents, child.id()));
        if let Some(pipe) = sealed_pipe {
            pipe.arm(child.id());
        }
        let tail = StderrTail::new(STDERR_TAIL_LINES);
        let log = self.open_stderr_log(key);
        let stderr_reader = match child.stderr.take() {
            Some(stderr) => Some(spawn_stderr_reader(stderr, tail.clone(), log)?),
            None => None,
        };
        Ok(CoreProcess {
            stdin: child.stdin.take(),
            stdout: child.stdout.take(),
            child,
            tail,
            stderr_reader,
            job,
            sealed_parent_guard,
            last_used: Instant::now(),
        })
    }

    /// `data/shared/logs/core-<会话>-<日期>.log`（第 19.1 节）；打不开时只保留内存中的尾部。
    fn open_stderr_log(&self, key: &str) -> Option<File> {
        let dir = self.paths.logs_dir();
        let name = format!(
            "core-{}-{}.log",
            sanitize_key(key),
            utc_date_stamp(SystemTime::now())
        );
        OpenOptions::new()
            .create(true)
            .append(true)
            .open(dir.join(name))
            .ok()
    }

    /// 对会话的进程执行操作（rpc_bridge 取管道、标记活动等）。
    pub(crate) fn with_process<R>(
        &self,
        key: &str,
        f: impl FnOnce(&mut CoreProcess) -> R,
    ) -> Option<R> {
        self.state().procs.get_mut(key).map(f)
    }

    pub(crate) fn running_keys(&self) -> Vec<String> {
        self.state().procs.keys().cloned().collect()
    }

    /// 结束会话的进程（用户关闭会话、退出 App、重新连接前），返回最近的 stderr。不计入崩溃次数。
    pub(crate) fn stop(&self, key: &str) -> Option<Vec<String>> {
        let process = self.state().procs.remove(key)?;
        Some(process.kill())
    }

    /// 重启（重新连接）前结束会话的进程。进程已自行退出时按崩溃计数（第 5.5 节），
    /// 之后的 [`Supervisor::spawn`] 因而同样受“1 分钟内 3 次”的限制；返回退出状态（仍在运行则为 None）。
    pub(crate) fn stop_for_restart(&self, key: &str) -> Option<ExitStatus> {
        let (process, exited) = {
            let mut state = self.state();
            let mut process = state.procs.remove(key)?;
            let exited = process.try_wait().ok().flatten();
            if exited.is_some() {
                state
                    .crashes
                    .entry(key.to_owned())
                    .or_default()
                    .record(Instant::now());
            }
            (process, exited)
        };
        process.kill();
        exited
    }

    /// 收集意外退出的进程并计入崩溃次数；调用方据此在时间线标记“内核已退出”。
    pub(crate) fn reap_exited(&self) -> Vec<ExitedCore> {
        let mut collected = Vec::new();
        {
            let mut state = self.state();
            let keys: Vec<String> = state.procs.keys().cloned().collect();
            for key in keys {
                let done = match state.procs.get_mut(&key).map(CoreProcess::try_wait) {
                    Some(Ok(Some(status))) => Some(status),
                    _ => None,
                };
                let Some(status) = done else { continue };
                let Some(process) = state.procs.remove(&key) else {
                    continue;
                };
                let now = Instant::now();
                let tracker = state.crashes.entry(key.clone()).or_default();
                tracker.record(now);
                let restart_allowed = tracker.allows_restart(now);
                collected.push((key, status, process, restart_allowed));
            }
        }
        // 锁外收尾：结束残留的子孙进程，有时限地等待 stderr 读完
        collected
            .into_iter()
            .map(|(key, status, mut process, restart_allowed)| {
                let _ = process.job.terminate();
                process.drain_stderr();
                ExitedCore {
                    key,
                    status,
                    stderr_tail: process.tail.lines(),
                    restart_allowed,
                }
            })
            .collect()
    }

    /// 结束空闲超过 `timeout` 的进程，返回被回收的会话。
    pub(crate) fn evict_idle(&self, timeout: Duration) -> Vec<String> {
        let removed: Vec<(String, CoreProcess)> = {
            let mut state = self.state();
            let idle: Vec<String> = state
                .procs
                .iter()
                .filter(|(_, p)| p.idle_for() >= timeout)
                .map(|(k, _)| k.clone())
                .collect();
            idle.into_iter()
                .filter_map(|key| state.procs.remove(&key).map(|p| (key, p)))
                .collect()
        };
        removed
            .into_iter()
            .map(|(key, process)| {
                process.kill();
                key
            })
            .collect()
    }

    /// 结束全部 Core 进程并释放只读资源文件锁（退出 App 或准备更新时）。
    pub(crate) fn shutdown(&self) {
        let procs: Vec<CoreProcess> = self.state().procs.drain().map(|(_, p)| p).collect();
        // 先结束全部作业（Core 与子孙进程立即退出），再逐个回收
        for process in &procs {
            let _ = process.job.terminate();
        }
        for process in procs {
            process.kill();
        }
        self.release_resource_locks();
    }
}

impl Drop for Supervisor {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::paths::{self, DataRoot, DataRootSource};
    use std::ffi::OsStr;
    use std::io::Read;
    use std::sync::atomic::{AtomicU32, Ordering};

    pub(crate) struct TempDir(pub(crate) PathBuf);

    impl TempDir {
        pub(crate) fn new() -> Self {
            static COUNTER: AtomicU32 = AtomicU32::new(0);
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or_default();
            let dir = std::env::temp_dir().join(format!(
                "primus-supervisor-{}-{nanos}-{}",
                std::process::id(),
                COUNTER.fetch_add(1, Ordering::Relaxed)
            ));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    pub(crate) fn data_paths(root: &Path) -> DataPaths {
        let user = crate::platform::current_user_id().unwrap();
        paths::prepare_at(
            DataRoot {
                path: root.join("data"),
                source: DataRootSource::CommandLine,
            },
            &user,
        )
        .unwrap()
    }

    /// 用 PATH 中的 node 运行一个测试脚本充当 Core 入口。
    pub(crate) fn fake_layout(root: &Path, script: &str) -> CoreLayout {
        let core = root.join("agent-core");
        std::fs::create_dir_all(core.join("extensions")).unwrap();
        std::fs::write(core.join("rpc-entry.js"), script).unwrap();
        std::fs::write(core.join("extensions").join("primus-bundle.js"), "").unwrap();
        CoreLayout {
            node: PathBuf::from("node"),
            entry: core.join("rpc-entry.js"),
            extension: core.join("extensions").join("primus-bundle.js"),
            cli: core.join("cli.js"),
            python: root.join("no-python"),
            sealed: None,
            skip_sealed_integrity: false,
        }
    }

    fn opts(cwd: &Path) -> LaunchOptions {
        LaunchOptions {
            cwd: cwd.to_path_buf(),
            session_file: None,
            session_id: None,
            approve: false,
            offline: false,
            telemetry: false,
            scheduled: None,
        }
    }

    fn has_arg(cmd: &Command, arg: &str) -> bool {
        cmd.get_args().any(|a| a == OsStr::new(arg))
    }

    fn env_of(cmd: &Command, name: &str) -> Option<Option<String>> {
        cmd.get_envs()
            .find(|(k, _)| *k == OsStr::new(name))
            .map(|(_, v)| v.map(|v| v.to_string_lossy().into_owned()))
    }

    #[test]
    fn path_to_file_url_handles_unix_windows_spaces_and_unicode() {
        assert_eq!(
            path_to_file_url(Path::new("/opt/Primus/resources/agent-core/boot.mjs")),
            "file:///opt/Primus/resources/agent-core/boot.mjs"
        );
        assert_eq!(
            path_to_file_url(Path::new(
                r"C:\Program Files\乾元 Primus\resources\agent-core\boot.mjs"
            )),
            "file:///C:/Program%20Files/%E4%B9%BE%E5%85%83%20Primus/resources/agent-core/boot.mjs"
        );
    }

    #[test]
    fn sealed_layout_checks_sealed_files_and_prepends_import_flag() {
        let tmp = TempDir::new();
        let runtime = tmp.0.join("runtime");
        let core = tmp.0.join("agent-core");
        std::fs::create_dir_all(&core).unwrap();
        let mut layout =
            CoreLayout::new_sealed(&runtime, &core, true).without_sealed_integrity_check();
        layout.node = PathBuf::from("node");

        // 缺少 boot.mjs / core.dat / primus_loader.node 时 check 报错
        assert!(matches!(
            layout.check(),
            Err(SupervisorError::MissingFile(_))
        ));
        std::fs::write(core.join("boot.mjs"), "").unwrap();
        std::fs::write(core.join("core.dat"), "").unwrap();
        assert!(matches!(
            layout.check(),
            Err(SupervisorError::MissingFile(_))
        ));
        std::fs::write(core.join("primus_loader.node"), "").unwrap();
        assert!(layout.check().is_ok());

        // 启动命令首两个参数必为 --import <file://.../boot.mjs>
        let paths = data_paths(&tmp.0);
        let cmd = build_command(&layout, &paths, &opts(&tmp.0), None);
        let args: Vec<String> = cmd
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(args[0], "--import");
        assert!(args[1].starts_with("file://"));
        assert!(args[1].ends_with("/boot.mjs"));
        assert_eq!(args[2], layout.entry.to_string_lossy());
    }

    #[test]
    fn sealed_run_cli_delivers_key_over_pid_checked_pipe() {
        let tmp = TempDir::new();
        let core = tmp.0.join("agent-core");
        std::fs::create_dir_all(&core).unwrap();
        // 模拟 boot.mjs：从 PRIMUS_CORE_PIPE 读取 32 字节密钥并截获虚拟 cli.js 输出密钥十六进制
        let boot_js = r#"
import net from "node:net";
import Module from "node:module";
import { pathToFileURL } from "node:url";
const pipe = process.env.PRIMUS_CORE_PIPE;
delete process.env.PRIMUS_CORE_PIPE;
const key = await new Promise((resolve, reject) => {
  const s = net.createConnection(pipe);
  const chunks = [];
  let total = 0;
  let done = false;
  s.on("data", (c) => {
    chunks.push(c);
    total += c.length;
    if (!done && total >= 32) {
      done = true;
      s.end(Buffer.from([0xa5]), () => resolve(Buffer.concat(chunks).subarray(0, 32)));
    }
  });
  s.on("end", () => { if (!done) reject(new Error("short key")); });
  s.on("error", (e) => { if (!done) reject(e); });
});
const target = pathToFileURL(process.argv[1]).href;
Module.registerHooks({
  resolve(spec, ctx, next) {
    if (spec === process.argv[1] || spec === target) return { url: target, shortCircuit: true, format: "module" };
    return next(spec, ctx);
  },
  load(url, ctx, next) {
    if (url === target) return { format: "module", source: `console.log(${JSON.stringify(key.toString("hex"))});`, shortCircuit: true };
    return next(url, ctx);
  },
});
"#;
        std::fs::write(core.join("boot.mjs"), boot_js).unwrap();
        std::fs::write(core.join("core.dat"), b"dummy").unwrap();

        let mut layout = CoreLayout::new_sealed(&tmp.0.join("runtime"), &core, false)
            .without_sealed_integrity_check();
        layout.node = PathBuf::from("node");
        let paths = data_paths(&tmp.0);
        let key = [0x9Cu8; 32];
        let sup = Supervisor::new(layout, paths).unwrap().with_sealed_key(key);

        let out = sup
            .run_cli(&["--version"], Duration::from_secs(10))
            .unwrap();
        assert_eq!(out.code, Some(0), "stderr: {}", out.stderr);
        assert_eq!(out.stdout.trim(), "9c".repeat(32));
    }

    #[test]
    fn layouts() {
        let installed = CoreLayout::installed(Path::new("/opt/Primus"));
        assert_eq!(
            installed.node,
            Path::new("/opt/Primus/resources/runtime").join(NODE_EXE)
        );
        assert_eq!(
            installed.entry,
            Path::new("/opt/Primus/resources/agent-core/rpc-entry.js")
        );
        assert_eq!(
            installed.extension,
            Path::new("/opt/Primus/resources/agent-core/extensions/primus-bundle.js")
        );
        assert_eq!(
            installed.cli,
            Path::new("/opt/Primus/resources/agent-core/cli.js")
        );
        assert_eq!(
            installed.python,
            Path::new("/opt/Primus/resources/runtime/python")
        );

        let dev = CoreLayout::dev(Path::new("/repo"));
        assert_eq!(dev.python, Path::new("/repo/dist/runtime/python"));
        assert_eq!(dev.entry, Path::new("/repo/dist/agent-core/rpc-entry.js"));
        if cfg!(windows) {
            assert_eq!(dev.node, Path::new("/repo/dist/runtime/node.exe"));
        } else {
            assert_eq!(dev.node, Path::new("node"));
        }

        assert_eq!(
            CoreLayout::resolve(false, Path::new("/opt/Primus"), Path::new("/repo")),
            installed
        );
        assert_eq!(
            CoreLayout::resolve(true, Path::new("/opt/Primus"), Path::new("/repo")),
            dev
        );
    }

    #[test]
    fn verify_file_sha256_accepts_match_and_rejects_tamper() {
        let tmp = TempDir::new();
        let file = tmp.0.join("sample.bin");
        std::fs::write(&file, b"primus-integrity-test").unwrap();
        let digest: [u8; 32] = Sha256::digest(b"primus-integrity-test").into();
        assert!(verify_file_sha256(&file, &digest, "样本").is_ok());
        let mut wrong = digest;
        wrong[0] ^= 0xFF;
        assert!(matches!(
            verify_file_sha256(&file, &wrong, "样本"),
            Err(SupervisorError::IntegrityMismatch(_))
        ));
    }

    #[test]
    fn check_reports_missing_files() {
        let tmp = TempDir::new();
        let layout = CoreLayout::installed(&tmp.0);
        assert!(
            matches!(layout.check(), Err(SupervisorError::NodeNotFound(p)) if p == layout.node)
        );
        let fake = fake_layout(&tmp.0, "");
        assert!(
            fake.check().is_ok(),
            "裸命令名 node 仅非 Windows 开发模式使用"
        );
    }

    #[test]
    fn command_args_and_environment() {
        let tmp = TempDir::new();
        let paths = data_paths(&tmp.0);
        let layout = fake_layout(&tmp.0, "");
        let proxy = LocalProxyEndpoint::fake_for_test(45678, "tok-abc");
        let mut o = opts(&tmp.0);
        o.session_file = Some(tmp.0.join("s.jsonl"));
        o.session_id = Some("ignored".into());
        o.approve = true;
        o.offline = true;
        let cmd = build_command(&layout, &paths, &o, Some(&proxy));

        let args: Vec<_> = cmd.get_args().map(|a| a.to_owned()).collect();
        assert_eq!(args[0], layout.entry.as_os_str());
        assert_eq!(args[1], "--session");
        assert_eq!(args[2], tmp.0.join("s.jsonl").as_os_str());
        assert_eq!(args[3], "--approve");
        assert_eq!(args[4], "-e");
        assert_eq!(args[5], layout.extension.as_os_str());
        assert_eq!(cmd.get_current_dir(), Some(tmp.0.as_path()));

        let core = paths.core_dir().to_string_lossy().into_owned();
        let sessions = paths.sessions_dir().to_string_lossy().into_owned();
        let tmpdir = paths.tmp_dir().to_string_lossy().into_owned();
        assert_eq!(env_of(&cmd, "PRIMUS_CODING_AGENT_DIR"), Some(Some(core)));
        assert_eq!(
            env_of(&cmd, "PRIMUS_CODING_AGENT_SESSION_DIR"),
            Some(Some(sessions))
        );
        assert_eq!(env_of(&cmd, "TEMP"), Some(Some(tmpdir.clone())));
        assert_eq!(env_of(&cmd, "TMP"), Some(Some(tmpdir)));
        assert_eq!(
            env_of(&cmd, "PRIMUS_SKIP_VERSION_CHECK"),
            Some(Some("1".into()))
        );
        assert_eq!(env_of(&cmd, "PRIMUS_TELEMETRY"), Some(Some("0".into())));
        assert_eq!(env_of(&cmd, "PRIMUS_OFFLINE"), Some(Some("1".into())));
        assert_eq!(
            env_of(&cmd, "PRIMUS_IMAGE_BASE_URL"),
            Some(Some("http://127.0.0.1:45678/image/v1".into()))
        );
        assert_eq!(
            env_of(&cmd, "PRIMUS_SEARCH_BASE_URL"),
            Some(Some("http://127.0.0.1:45678/search/v1".into()))
        );
        assert_eq!(
            env_of(&cmd, "PRIMUS_PROXY_TOKEN"),
            Some(Some("tok-abc".into()))
        );
        assert_eq!(
            env_of(&cmd, "PRIMUS_WEB_SETTINGS"),
            Some(Some(
                crate::web_settings::settings_file(&paths)
                    .to_string_lossy()
                    .into_owned()
            ))
        );
        assert_eq!(
            env_of(&cmd, "PRIMUS_MEMORY_SETTINGS"),
            Some(Some(
                crate::memory_settings::settings_file(&paths)
                    .to_string_lossy()
                    .into_owned()
            ))
        );
        assert_eq!(
            env_of(&cmd, "PRIMUS_SUBAGENT_SETTINGS"),
            Some(Some(
                crate::subagent_settings::settings_file(&paths)
                    .to_string_lossy()
                    .into_owned()
            ))
        );
        // 知识库地址只从配置文件读取：不下发启动快照，也不透传联调用的上游覆盖变量
        assert_eq!(env_of(&cmd, "PRIMUS_KNOWLEDGE_BASE_URL"), Some(None));
        assert_eq!(env_of(&cmd, "PRIMUS_KNOWLEDGE_UPSTREAM"), Some(None));
        assert_eq!(
            env_of(&cmd, "PRIMUS_KNOWLEDGE_SETTINGS"),
            Some(Some(
                crate::knowledge::config_file_path(&paths.app_dir())
                    .to_string_lossy()
                    .into_owned()
            ))
        );
        assert_eq!(
            env_of(&cmd, "PRIMUS_EXE"),
            Some(Some(
                std::env::current_exe()
                    .unwrap()
                    .to_string_lossy()
                    .into_owned()
            ))
        );
        for var in SANITIZED_NODE_ENV_VARS {
            assert_eq!(env_of(&cmd, var), Some(None), "{var} 应被清除");
        }
        assert_eq!(layout.bundled_python(), None);
        assert_eq!(env_of(&cmd, "PIP_TARGET"), None, "没有内置 Python 时不注入");

        o.approve = false;
        o.offline = false;
        o.session_file = None;
        let cmd = build_command(&layout, &paths, &o, None);
        assert!(has_arg(&cmd, "--no-approve"));
        assert!(!has_arg(&cmd, "--session"));
        assert_eq!(env_of(&cmd, "PRIMUS_OFFLINE"), Some(None));
        assert_eq!(env_of(&cmd, "PRIMUS_IMAGE_BASE_URL"), Some(None));
        assert_eq!(env_of(&cmd, "PRIMUS_SEARCH_BASE_URL"), Some(None));
        assert_eq!(env_of(&cmd, "PRIMUS_PROXY_TOKEN"), Some(None));

        // 没有会话文件时用会话 ID：新会话与重启恢复用同一个 ID
        o.session_id = Some("primus-1".into());
        let cmd = build_command(&layout, &paths, &o, Some(&proxy));
        let args: Vec<_> = cmd.get_args().map(|a| a.to_owned()).collect();
        assert_eq!(args[1], "--session-id");
        assert_eq!(args[2], "primus-1");
        assert!(!has_arg(&cmd, "--session"));
    }

    #[test]
    fn cli_command_shares_core_environment() {
        let tmp = TempDir::new();
        let paths = data_paths(&tmp.0);
        let layout = fake_layout(&tmp.0, "");
        let proxy = LocalProxyEndpoint::fake_for_test(45678, "tok-abc");
        let cmd = build_cli_command(&layout, &paths, &["mcp", "list", "--json"], Some(&proxy));
        let args: Vec<_> = cmd.get_args().map(|a| a.to_owned()).collect();
        assert_eq!(args[0], layout.cli.as_os_str());
        assert_eq!(&args[1..], ["mcp", "list", "--json"]);
        assert_eq!(cmd.get_current_dir(), Some(paths.core_dir().as_path()));
        let session = build_command(&layout, &paths, &opts(&tmp.0), Some(&proxy));
        for name in [
            "PRIMUS_CODING_AGENT_DIR",
            "PRIMUS_CODING_AGENT_SESSION_DIR",
            "TEMP",
            "TMP",
            "PRIMUS_SKIP_VERSION_CHECK",
            "PRIMUS_TELEMETRY",
            "PRIMUS_OFFLINE",
            "PRIMUS_IMAGE_BASE_URL",
            "PRIMUS_SEARCH_BASE_URL",
            "PRIMUS_PROXY_TOKEN",
            "PRIMUS_WEB_SETTINGS",
            "PRIMUS_MEMORY_SETTINGS",
            "PRIMUS_SUBAGENT_SETTINGS",
            "PRIMUS_APP_SETTINGS",
            "PRIMUS_KNOWLEDGE_BASE_URL",
            "PRIMUS_KNOWLEDGE_SETTINGS",
            "PRIMUS_KNOWLEDGE_AUTH",
            "PRIMUS_EXE",
            "NODE_OPTIONS",
            "NODE_TLS_REJECT_UNAUTHORIZED",
            "NODE_EXTRA_CA_CERTS",
        ] {
            assert_eq!(env_of(&cmd, name), env_of(&session, name), "{name}");
        }
    }

    #[test]
    fn run_cli_reports_missing_entry() {
        let tmp = TempDir::new();
        let paths = data_paths(&tmp.0);
        let layout = fake_layout(&tmp.0, "");
        let sup = Supervisor::new(layout.clone(), paths).unwrap();
        assert!(
            matches!(sup.run_cli(&["mcp", "list"], Duration::from_secs(5)), Err(SupervisorError::MissingFile(p)) if p == layout.cli)
        );
    }

    #[test]
    fn run_cli_captures_output_and_exit_code() {
        let tmp = TempDir::new();
        let paths = data_paths(&tmp.0);
        let layout = fake_layout(&tmp.0, "");
        std::fs::write(
            &layout.cli,
            "process.stdout.write(JSON.stringify(process.argv.slice(2)));\
             process.stderr.write(process.env.PRIMUS_CODING_AGENT_DIR);process.exit(3);",
        )
        .unwrap();
        let sup = Supervisor::new(layout, paths.clone()).unwrap();
        let out = sup
            .run_cli(&["mcp", "logout", "--", "a b"], Duration::from_secs(30))
            .unwrap();
        assert_eq!(out.code, Some(3));
        assert!(!out.timed_out);
        assert_eq!(out.stdout, r#"["mcp","logout","--","a b"]"#);
        assert_eq!(out.stderr, paths.core_dir().to_string_lossy());
    }

    #[test]
    fn run_cli_kills_on_timeout() {
        let tmp = TempDir::new();
        let paths = data_paths(&tmp.0);
        let layout = fake_layout(&tmp.0, "");
        std::fs::write(
            &layout.cli,
            "process.stdout.write('started');setTimeout(() => {}, 60000);",
        )
        .unwrap();
        let sup = Supervisor::new(layout, paths).unwrap();
        let start = Instant::now();
        let out = sup.run_cli(&[], Duration::from_millis(1500)).unwrap();
        assert!(out.timed_out);
        assert_eq!(out.code, None);
        assert!(start.elapsed() < Duration::from_secs(20));
    }

    #[test]
    fn bundled_python_environment() {
        let tmp = TempDir::new();
        let paths = data_paths(&tmp.0);
        let mut layout = fake_layout(&tmp.0, "");
        layout.python = tmp.0.join("runtime").join("python");
        std::fs::create_dir_all(&layout.python).unwrap();
        std::fs::write(layout.python.join(PYTHON_EXE), "").unwrap();
        assert_eq!(layout.bundled_python(), Some(layout.python.as_path()));

        let mut cmd = Command::new("node");
        let inherited = std::env::join_paths([tmp.0.join("sys-bin")]).unwrap();
        apply_python_env(
            &mut cmd,
            &layout.python,
            &paths,
            Some(inherited.as_os_str()),
        );

        let packages = paths.python_packages_dir();
        let path = env_of(&cmd, "PATH").flatten().expect("PATH 应被设置");
        let dirs: Vec<PathBuf> = std::env::split_paths(&path).collect();
        assert_eq!(
            dirs,
            vec![
                layout.python.clone(),
                packages.join("bin"),
                tmp.0.join("sys-bin")
            ]
        );
        let pkgs = packages.to_string_lossy().into_owned();
        assert_eq!(env_of(&cmd, "PIP_TARGET"), Some(Some(pkgs.clone())));
        assert_eq!(env_of(&cmd, "PRIMUS_PYTHON_PACKAGES"), Some(Some(pkgs)));
        assert!(packages.starts_with(paths.user_dir()), "用户包只进数据目录");
        assert_eq!(
            env_of(&cmd, "PYTHONPATH"),
            Some(None),
            "清掉继承的 PYTHONPATH"
        );
        assert_eq!(
            env_of(&cmd, "PYTHONHOME"),
            Some(None),
            "清掉继承的 PYTHONHOME"
        );
        assert_eq!(
            env_of(&cmd, "PIP_CACHE_DIR"),
            Some(Some(
                paths
                    .python_dir()
                    .join("cache")
                    .to_string_lossy()
                    .into_owned()
            ))
        );

        // build_command 检测到内置 Python 时同样注入
        let cmd = build_command(&layout, &paths, &opts(&tmp.0), None);
        assert!(env_of(&cmd, "PIP_TARGET").is_some());
    }

    /// 打印 Core 关心的环境变量与参数，向 stderr 写 3 行（含 CRLF 与非法 UTF-8 之外的普通文本），然后退出。
    const ENV_DUMP: &str = r#"
const keys = ["PRIMUS_CODING_AGENT_DIR", "PRIMUS_CODING_AGENT_SESSION_DIR", "TEMP", "TMP",
  "PRIMUS_SKIP_VERSION_CHECK", "PRIMUS_TELEMETRY", "NODE_OPTIONS"];
const out = {};
for (const k of keys) out[k] = process.env[k] ?? null;
out.argv = process.argv.slice(2);
out.cwd = process.cwd();
process.stdout.write(JSON.stringify(out) + "\n");
process.stderr.write("line one\nline two\r\nline three\n");
"#;

    #[test]
    fn spawned_core_sees_redirected_environment_and_stderr_is_collected() {
        let tmp = TempDir::new();
        let paths = data_paths(&tmp.0);
        let layout = fake_layout(&tmp.0, ENV_DUMP);
        let supervisor = Supervisor::new(layout, paths.clone()).unwrap();

        supervisor
            .spawn("s-1", &opts(&tmp.0))
            .expect("需要 PATH 中有 node");
        let mut stdout = supervisor
            .with_process("s-1", CoreProcess::take_stdout)
            .flatten()
            .unwrap();
        assert!(
            supervisor
                .with_process("s-1", CoreProcess::take_stdin)
                .flatten()
                .is_some(),
            "stdin 交给 rpc_bridge"
        );
        let mut text = String::new();
        stdout.read_to_string(&mut text).unwrap();
        let out: serde_json::Value = serde_json::from_str(text.trim()).unwrap();
        let s = |k: &str| out[k].as_str().map(str::to_owned);
        assert_eq!(
            s("PRIMUS_CODING_AGENT_DIR"),
            Some(paths.core_dir().to_string_lossy().into_owned())
        );
        assert_eq!(
            s("PRIMUS_CODING_AGENT_SESSION_DIR"),
            Some(paths.sessions_dir().to_string_lossy().into_owned())
        );
        assert_eq!(
            s("TEMP"),
            Some(paths.tmp_dir().to_string_lossy().into_owned())
        );
        assert_eq!(s("PRIMUS_SKIP_VERSION_CHECK").as_deref(), Some("1"));
        assert!(out["NODE_OPTIONS"].is_null());
        assert_eq!(out["argv"][0], "--no-approve");

        // 进程退出后由 reap_exited 收集：stderr 三行完整、去掉 \r，计入崩溃次数
        let deadline = Instant::now() + Duration::from_secs(10);
        let exited = loop {
            let exited = supervisor.reap_exited();
            if !exited.is_empty() || Instant::now() > deadline {
                break exited;
            }
            std::thread::sleep(Duration::from_millis(20));
        };
        assert_eq!(exited.len(), 1);
        assert_eq!(exited[0].key, "s-1");
        assert_eq!(
            exited[0].stderr_tail,
            vec!["line one", "line two", "line three"]
        );
        assert!(exited[0].restart_allowed);
        assert!(supervisor.running_keys().is_empty());

        // stderr 同时写入日志文件
        let log = std::fs::read_dir(paths.logs_dir())
            .unwrap()
            .filter_map(Result::ok)
            .find(|e| e.file_name().to_string_lossy().starts_with("core-s-1-"))
            .expect("应生成 core-<会话>-<日期>.log");
        let content = std::fs::read_to_string(log.path()).unwrap();
        assert!(content.contains("line two\n"));
    }

    const IDLE: &str = "setInterval(() => {}, 1000);";

    #[test]
    fn spawn_rejects_duplicates_and_evicts_lru_at_limit() {
        let tmp = TempDir::new();
        let supervisor = Supervisor::new(fake_layout(&tmp.0, IDLE), data_paths(&tmp.0)).unwrap();
        supervisor.set_max_processes(0);
        assert_eq!(supervisor.max_processes(), 1, "上限夹到 1–8");

        supervisor.spawn("a", &opts(&tmp.0)).unwrap();
        assert!(matches!(
            supervisor.spawn("a", &opts(&tmp.0)),
            Err(SupervisorError::AlreadyRunning(_))
        ));
        // 唯一的其他进程正在工作：不淘汰，拒绝拉起
        assert!(matches!(
            supervisor.spawn_evicting("b", &opts(&tmp.0), &["a".to_owned()], |_| {}),
            Err(SupervisorError::LimitReached(1))
        ));
        assert_eq!(supervisor.running_keys(), vec!["a".to_owned()]);

        let mut evicted = Vec::new();
        supervisor
            .spawn_evicting("b", &opts(&tmp.0), &[], |keys| {
                // 交给调用方时被淘汰的进程尚未结束
                assert!(supervisor.running_keys().contains(&"b".to_owned()));
                evicted = keys.to_vec();
            })
            .unwrap();
        assert_eq!(evicted, vec!["a".to_owned()], "交出被淘汰的会话");
        assert_eq!(supervisor.running_keys(), vec!["b".to_owned()]);

        // 拉起失败（工作目录不存在）不淘汰已有会话
        assert!(matches!(
            supervisor.spawn("c", &opts(&tmp.0.join("missing"))),
            Err(SupervisorError::Io(_))
        ));
        assert_eq!(supervisor.running_keys(), vec!["b".to_owned()]);

        assert_eq!(supervisor.stop("b").map(|t| t.len()), Some(0));
        assert!(supervisor.running_keys().is_empty());
        assert!(supervisor.stop("b").is_none());
    }

    #[test]
    fn exited_process_frees_its_slot_and_counts_as_crash() {
        let tmp = TempDir::new();
        let supervisor = Supervisor::new(fake_layout(&tmp.0, IDLE), data_paths(&tmp.0)).unwrap();
        supervisor.set_max_processes(1);
        supervisor.spawn("a", &opts(&tmp.0)).unwrap();
        supervisor.with_process("a", |p| {
            p.child.kill().unwrap();
            p.child.wait().unwrap();
        });
        // 即使调用方仍把 a 当作忙碌，已退出的进程也不占名额；它的会话交给调用方标为未运行
        let mut evicted = vec!["x".to_owned()];
        supervisor
            .spawn_evicting("b", &opts(&tmp.0), &["a".to_owned()], |keys| {
                evicted = keys.to_vec();
            })
            .unwrap();
        assert_eq!(evicted, vec!["a".to_owned()]);
        assert_eq!(supervisor.running_keys(), vec!["b".to_owned()]);
        assert_eq!(
            supervisor.state().crashes.get("a").map(|t| t.history.len()),
            Some(1)
        );
        supervisor.stop("b");
    }

    /// 结束会话的 Core 并等它退出（模拟崩溃；进程仍留在表里）。
    pub(crate) fn kill_core(supervisor: &Supervisor, key: &str) {
        supervisor.with_process(key, |p| {
            p.child.kill().unwrap();
            p.child.wait().unwrap();
        });
    }

    #[test]
    fn reservation_holds_a_slot_until_committed_or_dropped() {
        let tmp = TempDir::new();
        let supervisor = Supervisor::new(fake_layout(&tmp.0, IDLE), data_paths(&tmp.0)).unwrap();
        supervisor.set_max_processes(1);
        let mut gone = Evicted::default();
        let a = supervisor.reserve("a", |_| false, &mut gone).unwrap();
        // 预留中的会话占名额、不可淘汰，也不能重复预留
        assert!(matches!(
            supervisor.reserve("b", |_| false, &mut gone),
            Err(SupervisorError::LimitReached(1))
        ));
        assert!(matches!(
            supervisor.reserve("a", |_| false, &mut gone),
            Err(SupervisorError::AlreadyRunning(_))
        ));
        // 创建进程不持监管器锁：本线程持锁期间，另一线程的 launch 仍能完成
        let guard = supervisor.state();
        let (tx, rx) = mpsc::channel();
        let process = std::thread::scope(|s| {
            let handle = s.spawn(|| {
                let process = a.launch(&opts(&tmp.0));
                let _ = tx.send(());
                process
            });
            let finished = rx.recv_timeout(Duration::from_secs(10)).is_ok();
            drop(guard);
            let process = handle.join().unwrap().unwrap();
            assert!(finished, "创建进程期间不应等待监管器锁");
            process
        });
        assert!(supervisor.running_keys().is_empty());
        let (_, evicted) = a.commit(process, |_| false).ok().unwrap();
        assert!(evicted.keys().is_empty());
        assert_eq!(supervisor.running_keys(), vec!["a".to_owned()]);

        // a 忙碌时放不下；空闲时可预留，未提交即 drop 则归还名额、不淘汰 a
        assert!(matches!(
            supervisor.reserve("b", |_| true, &mut gone),
            Err(SupervisorError::LimitReached(1))
        ));
        let b = supervisor.reserve("b", |_| false, &mut gone).unwrap();
        drop(b);
        assert!(supervisor.state().starting.is_empty());
        assert_eq!(supervisor.running_keys(), vec!["a".to_owned()]);
        supervisor.stop("a");
    }

    #[test]
    fn commit_rejects_when_idle_session_turned_busy_after_reservation() {
        let tmp = TempDir::new();
        let supervisor = Supervisor::new(fake_layout(&tmp.0, IDLE), data_paths(&tmp.0)).unwrap();
        supervisor.set_max_processes(1);
        let mut gone = Evicted::default();
        let a = supervisor.reserve("a", |_| false, &mut gone).unwrap();
        let process = a.launch(&opts(&tmp.0)).unwrap();
        a.commit(process, |_| false).ok().unwrap();
        // 预留 b 时 a 空闲，登记 b 时 a 已忙碌：不淘汰 a，拒绝 b 并结束其进程，不超出上限
        let b = supervisor.reserve("b", |_| false, &mut gone).unwrap();
        let process = b.launch(&opts(&tmp.0)).unwrap();
        let rejected_pid = process.pid();
        assert!(pid_alive(rejected_pid));
        let rejected = b.commit(process, |k| k == "a").err().unwrap();
        assert!(matches!(
            SupervisorError::from(rejected),
            SupervisorError::LimitReached(1)
        ));
        // 被拒绝的进程未登记，转换（drop）时已结束并回收
        assert!(!pid_alive(rejected_pid), "被拒绝的 Core 进程应已结束");
        assert_eq!(supervisor.running_keys(), vec!["a".to_owned()]);
        assert!(supervisor.state().starting.is_empty());
        // a 空闲时登记 b 则淘汰 a
        let b = supervisor.reserve("b", |_| false, &mut gone).unwrap();
        let process = b.launch(&opts(&tmp.0)).unwrap();
        let (_, evicted) = b.commit(process, |_| false).ok().unwrap();
        assert_eq!(evicted.keys(), vec!["a".to_owned()]);
        drop(evicted);
        assert_eq!(supervisor.running_keys(), vec!["b".to_owned()]);
        supervisor.stop("b");
    }

    #[test]
    fn evict_idle_kills_only_idle_processes() {
        let tmp = TempDir::new();
        let supervisor = Supervisor::new(fake_layout(&tmp.0, IDLE), data_paths(&tmp.0)).unwrap();
        supervisor.spawn("old", &opts(&tmp.0)).unwrap();
        assert!(
            supervisor.evict_idle(IDLE_TIMEOUT).is_empty(),
            "默认 10 分钟内不回收"
        );
        std::thread::sleep(Duration::from_millis(600));
        supervisor.spawn("new", &opts(&tmp.0)).unwrap();
        let evicted = supervisor.evict_idle(Duration::from_millis(400));
        assert_eq!(evicted, vec!["old".to_owned()]);
        assert_eq!(supervisor.running_keys(), vec!["new".to_owned()]);
        assert_eq!(
            supervisor.with_process("new", |p| p.stderr_tail()),
            Some(Vec::new())
        );

        // 有活动的进程不被回收
        std::thread::sleep(Duration::from_millis(600));
        supervisor.with_process("new", CoreProcess::touch);
        assert!(supervisor.evict_idle(Duration::from_millis(400)).is_empty());
        supervisor.shutdown();
        assert!(supervisor.running_keys().is_empty());
    }

    #[test]
    fn crash_loop_blocks_restart() {
        let tmp = TempDir::new();
        let supervisor =
            Supervisor::new(fake_layout(&tmp.0, "process.exit(3);"), data_paths(&tmp.0)).unwrap();
        for round in 0..CRASH_LIMIT {
            supervisor.spawn("c", &opts(&tmp.0)).unwrap();
            let deadline = Instant::now() + Duration::from_secs(10);
            let exited = loop {
                let e = supervisor.reap_exited();
                if !e.is_empty() || Instant::now() > deadline {
                    break e;
                }
                std::thread::sleep(Duration::from_millis(20));
            };
            assert_eq!(exited.len(), 1);
            assert_eq!(exited[0].status.code(), Some(3));
            assert_eq!(exited[0].restart_allowed, round + 1 < CRASH_LIMIT);
        }
        assert!(matches!(
            supervisor.spawn("c", &opts(&tmp.0)),
            Err(SupervisorError::CrashLoop(_))
        ));
    }

    #[test]
    fn stop_for_restart_counts_exited_core_as_crash() {
        let tmp = TempDir::new();
        let supervisor =
            Supervisor::new(fake_layout(&tmp.0, "process.exit(3);"), data_paths(&tmp.0)).unwrap();
        for _ in 0..CRASH_LIMIT {
            supervisor.spawn("c", &opts(&tmp.0)).unwrap();
            // 等进程自行退出（不经 reap_exited），再由“重新连接”结束
            let deadline = Instant::now() + Duration::from_secs(10);
            while supervisor
                .with_process("c", |p| p.try_wait().ok().flatten().is_none())
                .unwrap_or(false)
            {
                assert!(Instant::now() < deadline, "进程未退出");
                std::thread::sleep(Duration::from_millis(20));
            }
            let status = supervisor.stop_for_restart("c").expect("已退出");
            assert_eq!(status.code(), Some(3));
        }
        assert!(matches!(
            supervisor.spawn("c", &opts(&tmp.0)),
            Err(SupervisorError::CrashLoop(_))
        ));

        // 仍在运行的进程被重新连接结束，不算崩溃
        let idle = Supervisor::new(fake_layout(&tmp.0, IDLE), data_paths(&tmp.0)).unwrap();
        for _ in 0..=CRASH_LIMIT {
            idle.spawn("d", &opts(&tmp.0)).unwrap();
            assert!(idle.stop_for_restart("d").is_none());
        }
        assert!(idle.stop_for_restart("d").is_none());
    }

    /// 拉起一个继承 stderr 的常驻孙进程并打印其 pid；`exit` 为真时 Core 随即退出。
    fn grandchild_script(exit: bool) -> String {
        format!(
            r#"
const {{ spawn }} = require("node:child_process");
const g = spawn(process.execPath, ["-e", "setInterval(() => {{}}, 1000)"], {{ stdio: ["ignore", "ignore", "inherit"] }});
process.stdout.write(String(g.pid) + "\n", () => {{ if ({exit}) process.exit(0); }});
setInterval(() => {{}}, 1000);
"#
        )
    }

    fn read_pid(supervisor: &Supervisor, key: &str) -> u32 {
        let stdout = supervisor
            .with_process(key, CoreProcess::take_stdout)
            .flatten()
            .unwrap();
        let mut line = String::new();
        std::io::BufRead::read_line(&mut std::io::BufReader::new(stdout), &mut line).unwrap();
        line.trim().parse().expect("孙进程 pid")
    }

    /// 进程是否仍存在（Windows 用 tasklist，其他平台 `kill -0`；已回收的进程视为不存在）。
    pub(crate) fn pid_alive(pid: u32) -> bool {
        if cfg!(windows) {
            Command::new("tasklist")
                .args(["/FI", &format!("PID eq {pid}"), "/NH"])
                .output()
                .map(|o| String::from_utf8_lossy(&o.stdout).contains(&pid.to_string()))
                .unwrap_or(false)
        } else {
            Command::new("kill")
                .args(["-0", &pid.to_string()])
                .stderr(std::process::Stdio::null())
                .status()
                .is_ok_and(|s| s.success())
        }
    }

    /// 孙进程收尾：Windows 上应已随作业结束；其他平台没有作业，测试自行清理。
    fn cleanup_grandchild(pid: u32) {
        if cfg!(windows) {
            let deadline = Instant::now() + Duration::from_secs(10);
            loop {
                if !pid_alive(pid) {
                    break;
                }
                assert!(Instant::now() < deadline, "孙进程应随 Core 的作业结束");
                std::thread::sleep(Duration::from_millis(100));
            }
        } else {
            let _ = Command::new("kill").args(["-9", &pid.to_string()]).status();
        }
    }

    #[test]
    fn stop_does_not_hang_when_grandchild_holds_stderr() {
        let tmp = TempDir::new();
        let supervisor = Supervisor::new(
            fake_layout(&tmp.0, &grandchild_script(false)),
            data_paths(&tmp.0),
        )
        .unwrap();
        supervisor.spawn("g", &opts(&tmp.0)).unwrap();
        let grandchild = read_pid(&supervisor, "g");
        let started = Instant::now();
        assert!(supervisor.stop("g").is_some());
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "stderr 收尾应有时限"
        );
        cleanup_grandchild(grandchild);
    }

    #[test]
    fn reap_does_not_hang_when_grandchild_holds_stderr() {
        let tmp = TempDir::new();
        let supervisor = Supervisor::new(
            fake_layout(&tmp.0, &grandchild_script(true)),
            data_paths(&tmp.0),
        )
        .unwrap();
        supervisor.spawn("g", &opts(&tmp.0)).unwrap();
        let grandchild = read_pid(&supervisor, "g");
        let deadline = Instant::now() + Duration::from_secs(10);
        let exited = loop {
            let started = Instant::now();
            let e = supervisor.reap_exited();
            assert!(started.elapsed() < Duration::from_secs(5), "reap 应有时限");
            if !e.is_empty() || Instant::now() > deadline {
                break e;
            }
            std::thread::sleep(Duration::from_millis(20));
        };
        assert_eq!(exited.len(), 1);
        // 监管器锁未被占住
        assert!(supervisor.running_keys().is_empty());
        cleanup_grandchild(grandchild);
    }

    #[test]
    fn crash_tracker_window() {
        let mut t = CrashTracker::new(Duration::from_secs(60), 3);
        let start = Instant::now();
        t.record(start);
        t.record(start + Duration::from_secs(10));
        assert!(t.allows_restart(start + Duration::from_secs(11)));
        t.record(start + Duration::from_secs(20));
        assert!(!t.allows_restart(start + Duration::from_secs(21)));
        // 第一次崩溃滑出窗口后恢复
        assert!(t.allows_restart(start + Duration::from_secs(61)));
    }

    #[test]
    fn stderr_tail_keeps_last_lines() {
        let tail = StderrTail::new(3);
        for i in 0..5 {
            tail.push(format!("l{i}"));
        }
        assert_eq!(tail.lines(), vec!["l2", "l3", "l4"]);
    }

    #[test]
    fn date_stamp_and_key_sanitizing() {
        assert_eq!(utc_date_stamp(UNIX_EPOCH), "19700101");
        // 2026-10-28T12:00:00Z
        let t = UNIX_EPOCH + Duration::from_secs(1_793_188_800);
        assert_eq!(utc_date_stamp(t), "20261028");
        // 闰日 2024-02-29T00:00:00Z
        let leap = UNIX_EPOCH + Duration::from_secs(1_709_164_800);
        assert_eq!(utc_date_stamp(leap), "20240229");
        assert_eq!(sanitize_key("a/b\\c:d e"), "a_b_c_d_e");
        assert_eq!(sanitize_key(""), "core");
    }

    #[test]
    fn path_to_file_url_preserves_unix_backslashes_and_converts_windows_drives() {
        assert_eq!(
            path_to_file_url(Path::new(r"C:\Program Files\Primus\boot.mjs")),
            "file:///C:/Program%20Files/Primus/boot.mjs"
        );
        #[cfg(not(windows))]
        assert_eq!(
            path_to_file_url(Path::new("/opt/primus\\dir/boot.mjs")),
            "file:///opt/primus%5Cdir/boot.mjs"
        );
    }

    #[test]
    fn build_cli_command_allows_inspect_prefixed_application_args_after_cli_script() {
        let tmp = TempDir::new();
        let layout = fake_layout(&tmp.0, "");
        let paths = data_paths(&tmp.0);
        // 应用级参数（在 cli.js 之后）即使以 --inspect 开头也不应触发 Node 调试选项断言
        let cmd = build_cli_command(&layout, &paths, &["mcp", "remove", "--inspect-tool"], None);
        let args: Vec<String> = cmd
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(args.last().map(String::as_str), Some("--inspect-tool"));
    }

    #[test]
    fn atomic_resource_locks_do_not_commit_partial_set_and_retry_cleanly() {
        let tmp = TempDir::new();
        let core = tmp.0.join("agent-core");
        std::fs::create_dir_all(&core).unwrap();
        // 先只写 core.dat，缺少 boot.mjs：首次尝试必须失败且不保留部分锁
        std::fs::write(core.join("core.dat"), b"dummy-dat").unwrap();
        let mut layout = CoreLayout::new_sealed(&tmp.0.join("runtime"), &core, false)
            .without_sealed_integrity_check();
        layout.node = PathBuf::from("node");
        let sup = Supervisor::new(layout, data_paths(&tmp.0))
            .unwrap()
            .with_sealed_key([0x11u8; 32]);

        assert!(matches!(
            sup.ensure_verified_resource_locks(),
            Err(SupervisorError::MissingFile(_))
        ));
        assert!(sup.resource_locks.lock().unwrap().is_empty());

        // 补齐 boot.mjs 后再次调用应成功锁定全部两个文件
        std::fs::write(core.join("boot.mjs"), "// ok").unwrap();
        assert!(sup.ensure_verified_resource_locks().is_ok());
        assert_eq!(sup.resource_locks.lock().unwrap().len(), 2);
    }

    #[test]
    fn verify_installed_core_rpc_succeeds_on_valid_response_and_fails_on_error() {
        let tmp = TempDir::new();
        let ok_script = r#"
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const req = JSON.parse(line);
  if (req.type === "get_state") {
    process.stdout.write(JSON.stringify({ id: req.id, type: "response", command: "get_state", success: true, data: {} }) + "\n");
  }
});
"#;
        let ok_sup = Supervisor::new(fake_layout(&tmp.0, ok_script), data_paths(&tmp.0)).unwrap();
        ok_sup
            .verify_installed_core_rpc(Duration::from_secs(10))
            .expect("valid get_state responder should pass");

        let tmp2 = TempDir::new();
        let bad_sup = Supervisor::new(
            fake_layout(&tmp2.0, "process.stderr.write('corrupt'); process.exit(2);"),
            data_paths(&tmp2.0),
        )
        .unwrap();
        let err = bad_sup
            .verify_installed_core_rpc(Duration::from_secs(5))
            .unwrap_err();
        assert!(err.contains("corrupt"), "unexpected err: {err}");
    }

    #[test]
    fn sealed_ipc_env_and_parent_registration_are_scoped_to_js_fallback_main_sessions() {
        let tmp = TempDir::new();
        let paths = data_paths(&tmp.0);
        let opts = LaunchOptions {
            cwd: tmp.0.clone(),
            session_file: None,
            session_id: None,
            approve: false,
            offline: true,
            telemetry: false,
            scheduled: None,
        };
        let ep = LocalProxyEndpoint::fake_with_sealed_ipc_for_test(18999, "tok-proxy", "tok-ipc");

        // JS 回退模式主会话：注入 PRIMUS_SEALED_IPC_URL / TOKEN
        let js_layout = CoreLayout::new_sealed(&tmp.0.join("rt"), &tmp.0.join("core"), false);
        let js_cmd = build_command(&js_layout, &paths, &opts, Some(&ep));
        assert_eq!(
            env_of(&js_cmd, "PRIMUS_SEALED_IPC_URL"),
            Some(Some(
                "http://127.0.0.1:18999/internal/v1/sealed-pipe".to_owned()
            ))
        );
        assert_eq!(
            env_of(&js_cmd, "PRIMUS_SEALED_IPC_TOKEN"),
            Some(Some("tok-ipc".to_owned()))
        );

        // Native 加载器模式主会话与 CLI 子进程：均移除 PRIMUS_SEALED_IPC_*
        let native_layout = CoreLayout::new_sealed(&tmp.0.join("rt"), &tmp.0.join("core"), true);
        let native_cmd = build_command(&native_layout, &paths, &opts, Some(&ep));
        assert_eq!(env_of(&native_cmd, "PRIMUS_SEALED_IPC_URL"), Some(None));
        assert_eq!(env_of(&native_cmd, "PRIMUS_SEALED_IPC_TOKEN"), Some(None));

        let cli_cmd = build_cli_command(&js_layout, &paths, &["mcp", "list"], Some(&ep));
        assert_eq!(env_of(&cli_cmd, "PRIMUS_SEALED_IPC_URL"), Some(None));
        assert_eq!(env_of(&cli_cmd, "PRIMUS_SEALED_IPC_TOKEN"), Some(None));

        // 活跃主会话 PID 生命周期自动同步到 allowed_parents
        let parents = Arc::new(Mutex::new(HashSet::new()));
        let sup = Supervisor::new(fake_layout(&tmp.0, "setInterval(() => {}, 1000);"), paths)
            .unwrap()
            .with_sealed_ipc_parents(Some(Arc::clone(&parents)));
        let pid = sup.spawn("s-ipc", &opts).unwrap();
        assert!(parents.lock().unwrap().contains(&pid));
        sup.stop("s-ipc");
        assert!(!parents.lock().unwrap().contains(&pid));
    }
}
