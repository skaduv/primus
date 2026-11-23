//! 市场 MCP 的本地状态（ADR 0024 第 7.2、7.3 节）：
//!
//! - `env.json`（`<用户根>/app/market/env.json`）：用户在环境变量表单里填写的值，按条目名分组，**明文**保存
//!   （用户决定，AGENTS.md 第 2.5 节的例外）；升级、修复、重装时由前端读出回填。只校验形状与大小，不理解含义。
//! - 启动对账（文件层面）：恢复或清理上次替换 / 卸载中断留下的 `.` 开头临时目录、清空暂存目录；
//!   `mcp.json` 里指向 `<用户根>/mcp/<名>` 却已没有目录的服务器在已安装列表里标为 `missing`（已损坏），
//!   由界面提供“移除”。`mcp.json` 的内容只读不写：改写条目（运行时路径变化、修复）由前端用 `mcp-config.ts`
//!   完成，保留原文的键顺序与格式。

use std::collections::BTreeMap;
use std::sync::Mutex;

use super::install::{InstallRecord, InstalledEntry, kind_dir, read_record};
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
    serde_json::from_slice(&fs::read(&file)?)
        .map_err(|e| invalid(format!("env.json 内容无效（{e}），请检查或删除该文件")))
}

/// 环境变量名：字母或 `_` 开头，字母、数字、`_`、`-`（与索引的声明规则一致）。
fn valid_env_name(name: &str) -> bool {
    let mut chars = name.chars();
    name.len() <= ENV_MAX_NAME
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
    let _guard = ENV_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let mut all = read_env_file(dirs)?;
    let changed = if values.is_empty() {
        all.remove(name).is_some()
    } else {
        all.insert(name.to_owned(), values.clone()).as_ref() != Some(values)
    };
    if !changed {
        return Ok(());
    }
    let mut text = serde_json::to_vec_pretty(&all).map_err(io::Error::other)?;
    text.push(b'\n');
    write_atomic(&env_path(dirs), &text)?;
    Ok(())
}

/// 启动对账的结果（只记日志）。
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct Reconciled {
    /// 替换中断、目标目录不在了：把旧版本改回原名
    pub(crate) restored: usize,
    /// 删除的临时目录（替换后没删掉的旧版本、卸载中断的目录、暂存）
    pub(crate) cleaned: usize,
}

/// `.<名>.replaced-<编号>` / `.<名>.removed-<时间>` → (名字, 是否是替换留下的旧版本)。
fn leftover(file_name: &str) -> Option<(&str, bool)> {
    let rest = file_name.strip_prefix('.')?;
    for (mark, replaced) in [(REPLACED_MARK, true), (REMOVED_MARK, false)] {
        if let Some((name, id)) = rest.split_once(mark)
            && valid_name(name)
            && !id.is_empty()
        {
            return Some((name, replaced));
        }
    }
    None
}

/// 启动对账（文件层面，薄壳启动时调用一次）：恢复替换中断前的旧版本、删除残留的临时目录与暂存。
pub(crate) fn reconcile(dirs: &MarketDirs) -> Reconciled {
    let mut done = Reconciled::default();
    for kind in ["skill", "mcp"] {
        let parent = kind_dir(dirs, kind);
        let Ok(read) = fs::read_dir(parent) else {
            continue;
        };
        for item in read.flatten() {
            let file_name = item.file_name().to_string_lossy().into_owned();
            let Some((name, replaced)) = leftover(&file_name) else {
                continue;
            };
            let path = item.path();
            if crate::skills::is_link(&path) || !path.is_dir() {
                continue;
            }
            let target = parent.join(name);
            let ours = read_record(&path).is_some_and(|r| r.kind == kind && r.name == name);
            if replaced && ours && fs::symlink_metadata(&target).is_err() {
                match fs::rename(&path, &target) {
                    Ok(()) => done.restored += 1,
                    Err(e) => eprintln!("[market] 恢复 {} 失败：{e}", path.display()),
                }
                continue;
            }
            match fs::remove_dir_all(&path) {
                Ok(()) => done.cleaned += 1,
                Err(e) => eprintln!("[market] 清理 {} 失败：{e}", path.display()),
            }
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
fn path_key(p: &str) -> String {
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
        if valid_name(original) && rest.len() > name.len() {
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
        .filter(|(_, name)| {
            let dir = dirs.mcp.join(name);
            read_record(&dir).is_none_or(|r| r.kind != "mcp" || r.name != *name)
                && !fs::symlink_metadata(&dir).is_ok_and(|_| crate::skills::is_link(&dir))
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
                runtime: None,
                entry: None,
                server: Some(server),
                name,
            },
            broken: true,
            command: None,
            missing: true,
        })
        .collect()
}
