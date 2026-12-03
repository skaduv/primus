//! 市场 MCP 的本地状态（ADR 0024 第 7.2、7.3 节）：
//!
//! - `env.json`（`<用户根>/app/market/env.json`）：用户在环境变量表单里填写的值，按条目名分组，**明文**保存
//!   （用户决定，AGENTS.md 第 2.5 节的例外）；升级、修复、重装时由前端读出回填。只校验形状与大小，不理解含义。
//! - 启动对账（文件层面）：按 `<缓存>/ops/` 里的操作记录把中断的替换 / 卸载收尾（[`super::install::recover`]，
//!   与同名下一次操作开头是同一段代码），删掉没有操作记录的 `.<名>.old-*` 残留（只动带匹配 `install.json` 的，
//!   同名的用户目录不碰），清空暂存目录；
//!   `mcp.json` 里指向 `<用户根>/mcp/<名>` 却已没有目录的服务器在已安装列表里标为 `missing`（已损坏），
//!   由界面提供“移除”。`mcp.json` 的内容只读不写：改写条目（运行时路径变化、修复）由前端用 `mcp-config.ts`
//!   完成，保留原文的键顺序与格式。

use std::collections::BTreeMap;
use std::sync::Mutex;

use super::install::{InstallRecord, InstalledEntry, Settled, kind_dir, recover, sweep_old};
use super::*;

/// `env.json` 的文件名（在市场缓存目录下）。
const ENV_FILE: &str = "env.json";
/// 一个条目最多的变量数、名字与值的最大长度、整个文件的上限。
const ENV_MAX_VARS: usize = 64;
const ENV_MAX_NAME: usize = 128;
const ENV_MAX_VALUE: usize = 32 * 1024;
const ENV_MAX_FILE: u64 = 4 * 1024 * 1024;

/// 本进程内 `env.json` 的读改写互斥。
static ENV_LOCK: Mutex<()> = Mutex::new(());

type EnvFile = BTreeMap<String, BTreeMap<String, String>>;

fn env_path(dirs: &MarketDirs) -> PathBuf {
    dirs.cache.join(ENV_FILE)
}

/// 读出整个 `env.json`；不存在为空，内容损坏时报错（不覆盖用户的数据）。
fn read_env_file(dirs: &MarketDirs) -> Result<EnvFile, MarketError> {
    let file = env_path(dirs);
    match fs::metadata(&file) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(EnvFile::new()),
        Err(e) => return Err(e.into()),
        Ok(m) if m.len() > ENV_MAX_FILE => return Err(invalid("env.json 过大")),
        Ok(_) => {}
    }
    // 错误里只给位置：serde_json 的说明可能带出文件里的值（如“invalid type: string \"…\"”），而这些值不得进日志
    serde_json::from_slice(&fs::read(&file)?).map_err(|e| {
        invalid(format!(
            "env.json 内容无效（第 {} 行第 {} 列），请检查或删除该文件",
            e.line(),
            e.column()
        ))
    })
}

/// 环境变量名：字母或 `_` 开头，字母、数字、`_`、`-`，拒绝 `__proto__`（与索引的声明规则一致）。
pub(super) fn valid_env_name(name: &str) -> bool {
    let mut chars = name.chars();
    name != "__proto__"
        && name.len() <= ENV_MAX_NAME
        && chars
            .next()
            .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// 条目保存的环境变量（`market_env_get`）；没有时为空。
pub(crate) fn env_get(
    dirs: &MarketDirs,
    name: &str,
) -> Result<BTreeMap<String, String>, MarketError> {
    if !valid_name(name) {
        return Err(invalid(format!("条目名无效：{name}")));
    }
    let _guard = ENV_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    Ok(read_env_file(dirs)?.remove(name).unwrap_or_default())
}

/// 整体替换条目保存的环境变量（`market_env_set`）；`values` 为空时删除该条目的记录。值原样保存（明文）。
pub(crate) fn env_set(
    dirs: &MarketDirs,
    name: &str,
    values: &BTreeMap<String, String>,
) -> Result<(), MarketError> {
    let _guard = ENV_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    if let Some(text) = next_env_file(dirs, name, values)? {
        write_durable(&env_path(dirs), &text)?;
    } else if values.is_empty() && dirs.cache.is_dir() {
        // 若上次清值已完成改名但在同步目录时失败，重试读到相同内容也重新确认目录持久化
        sync_dir(&dirs.cache)?;
    }
    Ok(())
}

/// 只校验（`market_env_check`）：这组值现在能不能存进 `env.json`（名字、个数、单个值与整个文件的上限），不写入。
/// 前端在换文件之前调用，免得装好新版本才发现值存不进去。
pub(crate) fn env_check(
    dirs: &MarketDirs,
    name: &str,
    values: &BTreeMap<String, String>,
) -> Result<(), MarketError> {
    let _guard = ENV_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    next_env_file(dirs, name, values).map(|_| ())
}

/// 校验并算出替换后的 `env.json` 全文；内容不变时为 None。调用方持有 [`ENV_LOCK`]。
fn next_env_file(
    dirs: &MarketDirs,
    name: &str,
    values: &BTreeMap<String, String>,
) -> Result<Option<Vec<u8>>, MarketError> {
    if !valid_name(name) {
        return Err(invalid(format!("条目名无效：{name}")));
    }
    if values.len() > ENV_MAX_VARS {
        return Err(invalid(format!("环境变量最多 {ENV_MAX_VARS} 个")));
    }
    for (k, v) in values {
        if !valid_env_name(k) {
            return Err(invalid(format!("环境变量名无效：{k}")));
        }
        if v.len() > ENV_MAX_VALUE || v.contains('\0') {
            return Err(invalid(format!("环境变量 {k} 的值过长或含有空字符")));
        }
    }
    let mut all = read_env_file(dirs)?;
    // 条目名在市场内不区分大小写唯一：清值（卸载，含 Windows 下 mcp.json 路径拼写大小写不同的 missing 条目）
    // 时按大小写不敏感移除对应键，避免明文保存值残留
    let changed = if values.is_empty() {
        let before = all.len();
        all.retain(|k, _| !k.eq_ignore_ascii_case(name));
        all.len() != before
    } else {
        all.insert(name.to_owned(), values.clone()).as_ref() != Some(values)
    };
    if !changed {
        return Ok(None);
    }
    let mut text = serde_json::to_vec_pretty(&all).map_err(io::Error::other)?;
    text.push(b'\n');
    // 转义后的 JSON 可能比各个值的长度之和大得多（控制字符写成 \uXXXX）：超过读取上限的文件下次就读不出来了，
    // 其他条目也无法回填或清除，所以超限时不写、保留原文件
    if text.len() as u64 > ENV_MAX_FILE {
        return Err(invalid(format!(
            "保存后 env.json 会超过 {} MiB 上限，未保存；请减少或缩短填写的值",
            ENV_MAX_FILE / 1024 / 1024
        )));
    }
    Ok(Some(text))
}

/// 启动对账的结果（只记日志）。
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct Reconciled {
    /// 替换中断、新版本没就位：旧版本改回了正式目录
    pub(crate) restored: usize,
    /// 补完的替换 / 卸载
    pub(crate) finished: usize,
    /// 删除的残留目录与暂存
    pub(crate) cleaned: usize,
}

/// 启动对账（文件层面，薄壳启动时调用一次）：
///
/// 1. `<缓存>/ops/<类>-<名>.json` 里每份操作记录交给 [`recover`] 收尾（与同名下一次操作开头相同）；收不了尾的
///    记录与目录原样保留，只记日志，下次启动或同名的下一次操作再试；
/// 2. 没有操作记录的 `.<名>.old-*` 是已经处理完、只是没删干净的旧目录：带匹配 `install.json` 的删除（从不恢复），
///    恰好同名的用户目录不碰；
/// 3. 清空暂存目录。
pub(crate) fn reconcile(dirs: &MarketDirs) -> Reconciled {
    let mut done = Reconciled::default();
    if let Ok(read) = fs::read_dir(dirs.cache.join(OPS_DIR)) {
        for item in read.flatten() {
            let file_name = item.file_name().to_string_lossy().into_owned();
            let Some((kind, name)) = file_name
                .strip_suffix(".json")
                .and_then(|s| s.split_once('-'))
                .filter(|(k, n)| matches!(*k, "skill" | "mcp" | "plugin") && valid_name(n))
            else {
                continue;
            };
            match recover(dirs, kind, name) {
                Ok(Settled::RolledBack) => done.restored += 1,
                Ok(Settled::Replaced | Settled::Removed) => done.finished += 1,
                Ok(Settled::Idle) => {}
                Err(e) => eprintln!("[market] {name} 的中断操作没能收尾，下次再试：{e}"),
            }
        }
    }
    for kind in ["skill", "mcp", "plugin"] {
        let dir = kind_dir(dirs, kind);
        if kind == "plugin" && crate::skills::is_link(dir) {
            continue;
        }
        let Ok(read) = fs::read_dir(dir) else {
            continue;
        };
        let names: std::collections::BTreeSet<String> = read
            .flatten()
            .filter_map(|item| {
                let file_name = item.file_name().to_string_lossy().into_owned();
                let (name, id) = file_name.strip_prefix('.')?.split_once(OLD_MARK)?;
                (valid_name(name) && !id.is_empty()).then(|| name.to_owned())
            })
            .collect();
        for name in names {
            done.cleaned += sweep_old(dirs, kind, &name);
        }
    }
    if let Ok(read) = fs::read_dir(dirs.tmp.join(STAGE_DIR)) {
        for item in read.flatten() {
            if fs::remove_dir_all(item.path()).is_ok() {
                done.cleaned += 1;
            }
        }
    }
    done
}

/// 统一路径写法用于比较：Windows 上不区分大小写、`/` 与 `\` 等价。
pub(super) fn path_key(p: &str) -> String {
    if cfg!(windows) {
        p.replace('/', "\\").to_lowercase()
    } else {
        p.to_owned()
    }
}

/// `mcp.json`（原文）里指向 `<mcp 根>/<名>/…` 的服务器：(服务器名, 条目名)。只看 stdio 条目 `args` 的第一项。
pub(super) fn servers_in_mcp_root(text: &str, mcp_root: &Path) -> Vec<(String, String)> {
    let Ok(Value::Object(root)) = serde_json::from_str::<Value>(text) else {
        return Vec::new();
    };
    let Some(Value::Object(servers)) = root.get("mcpServers") else {
        return Vec::new();
    };
    let sep = std::path::MAIN_SEPARATOR;
    let mut prefix = path_key(&mcp_root.to_string_lossy());
    if !prefix.ends_with(sep) {
        prefix.push(sep);
    }
    let mut out = Vec::new();
    for (server, entry) in servers {
        // 与前端的归属判断一致：带 url 或声明了别的传输方式的不是市场写的 stdio 条目
        if entry.get("url").is_some()
            || entry
                .get("type")
                .is_some_and(|t| t.as_str() != Some("stdio"))
        {
            continue;
        }
        let Some(first) = entry
            .get("args")
            .and_then(Value::as_array)
            .and_then(|a| a.first())
            .and_then(Value::as_str)
        else {
            continue;
        };
        let key = path_key(first);
        let Some(rest) = key.strip_prefix(&prefix) else {
            continue;
        };
        let name = rest.split(sep).next().unwrap_or_default();
        // 名字取原文里的写法（Windows 上 key 已转小写；长度变了时退回小写写法）
        let original = first
            .len()
            .checked_sub(rest.len())
            .and_then(|s| first.get(s..s + name.len()))
            .filter(|o| o.eq_ignore_ascii_case(name))
            .unwrap_or(name);
        // 与前端的归属判断一致：`.` / `..` 段可能跳出安装目录，不认作市场条目
        let dotted = first.split(['/', '\\']).any(|p| p == "." || p == "..");
        if valid_name(original) && rest.len() > name.len() && !dotted {
            out.push((server.clone(), original.to_owned()));
        }
    }
    out
}

/// `mcp.json` 里指向 `<用户根>/mcp/<名>` 却已没有安装目录（或没有 `install.json`）的服务器，作为 `missing` 的列表项。
pub(super) fn orphans(dirs: &MarketDirs) -> Vec<InstalledEntry> {
    let Ok(file) = crate::mcp_config::read(&dirs.core, None) else {
        return Vec::new();
    };
    let Some(text) = file.text else {
        return Vec::new();
    };
    let mut seen = std::collections::BTreeSet::new();
    servers_in_mcp_root(&text, &dirs.mcp)
        .into_iter()
        // 只有目录确实不在了才算丢失：目录在却没有安装记录的是用户自己的（按手写服务器处理，不标为市场安装）
        .filter(|(_, name)| {
            fs::symlink_metadata(dirs.mcp.join(name))
                .is_err_and(|e| e.kind() == io::ErrorKind::NotFound)
        })
        .filter(|(_, name)| seen.insert(name.to_lowercase()))
        .map(|(server, name)| InstalledEntry {
            dir: dirs.mcp.join(&name).to_string_lossy().into_owned(),
            record: InstallRecord {
                kind: "mcp".into(),
                version: String::new(),
                sha256: String::new(),
                installed_at: 0,
                source: "official".into(),
                connector: None,
                channel: None,
                runtime: None,
                entry: None,
                server: Some(server),
                installed_dir: None,
                install_id: String::new(),
                config_pending: false,
                config_env_only: false,
                previous_dirs: Vec::new(),
                connector_cleanup_pending: false,
                name,
            },
            broken: true,
            command: None,
            missing: true,
            enabled: None,
        })
        .collect()
}
