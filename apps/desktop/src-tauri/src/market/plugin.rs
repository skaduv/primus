//! 独立市场插件（ADR 0024 M3）：复用市场安装事务，启停只改 Core `settings.json` 的 `packages`。
//! `../plugins/<名>` 相对于 Core 用户目录解析，迁移整棵用户数据时无需改写。该写法保留给市场。
//! 任一操作与其他薄壳设置写入串行；既有 Core 进程不热重载。

use serde_json::Map;

use super::install::{Located, entry_for, owned_record};
use super::*;
use crate::core_config::{ModelConfigState, read_settings_strict, write_settings};

const PREFIX: &str = "../plugins/";
const KIND: &str = "plugin";

fn package_source(name: &str) -> String {
    format!("{PREFIX}{name}")
}

/// 只管理市场写的字符串形式；不碰用户写的其他 package source 或带过滤条件的对象。
fn market_name(value: &Value) -> Option<&str> {
    value
        .as_str()?
        .strip_prefix(PREFIX)
        .filter(|name| valid_name(name))
}

fn read(core: &Path) -> Result<(Map<String, Value>, Vec<Value>), MarketError> {
    let settings = read_settings_strict(core)?;
    let packages = match settings.get("packages") {
        None => Vec::new(),
        Some(Value::Array(list)) => list.clone(),
        _ => return Err(invalid("settings.json 的 packages 不是数组，未修改")),
    };
    Ok((settings, packages))
}

fn save(
    core: &Path,
    mut settings: Map<String, Value>,
    packages: Vec<Value>,
) -> Result<(), MarketError> {
    settings.insert("packages".into(), Value::Array(packages));
    step("plugin.settings")?;
    write_settings(core, &settings)?;
    Ok(())
}

fn has_package(packages: &[Value], name: &str) -> bool {
    packages
        .iter()
        .any(|p| market_name(p).is_some_and(|n| n.eq_ignore_ascii_case(name)))
}

fn set_package(core: &Path, name: &str, enabled: bool) -> Result<(), MarketError> {
    let (settings, mut packages) = read(core)?;
    let valid = |p: &Value| market_name(p).is_some_and(|n| n.eq_ignore_ascii_case(name));
    let source = package_source(name);
    if enabled
        && packages.iter().filter(|p| valid(p)).count() == 1
        && packages.iter().any(|p| p.as_str() == Some(source.as_str()))
    {
        return Ok(());
    }
    let before = packages.len();
    packages.retain(|p| !valid(p));
    if enabled {
        packages.push(Value::String(source));
    } else if before == packages.len() {
        return Ok(());
    }
    save(core, settings, packages)
}

fn is_resource(parts: &[String]) -> bool {
    let Some((top, rest)) = parts.split_first() else {
        return false;
    };
    let Some(file) = rest.last() else {
        return false;
    };
    match top.as_str() {
        "extensions" => {
            !file.ends_with(".d.ts")
                && ((rest.len() == 1 && (file.ends_with(".ts") || file.ends_with(".js")))
                    || (rest.len() == 2 && matches!(file.as_str(), "index.ts" | "index.js")))
        }
        "channel" => (rest.len() == 1 || rest.len() == 2) && file.ends_with(".js"),
        "skills" if rest.len() > 1 => file == "SKILL.md",
        "skills" | "prompts" => file.ends_with(".md"),
        "themes" => file.ends_with(".json"),
        _ => false,
    }
}

/// 镜像生成器的约定目录与禁止项；已安装包也检查，破损时不启用。
pub(super) fn valid_layout(dir: &Path) -> bool {
    if crate::skills::is_link(dir) {
        return false;
    }
    let mut pending = vec![(dir.to_owned(), Vec::<String>::new())];
    let mut has_resources = false;
    while let Some((dir, parts)) = pending.pop() {
        let Ok(read) = fs::read_dir(dir) else {
            return false;
        };
        for item in read {
            let Ok(item) = item else {
                return false;
            };
            let path = item.path();
            if crate::skills::is_link(&path) {
                return false;
            }
            let Ok(name) = item.file_name().into_string() else {
                return false;
            };
            if name.eq_ignore_ascii_case("package.json")
                || name.eq_ignore_ascii_case("node_modules")
                || (parts.is_empty() && name.eq_ignore_ascii_case("mcp"))
                || [".gitignore", ".ignore", ".fdignore"]
                    .iter()
                    .any(|p| name.eq_ignore_ascii_case(p))
            {
                return false;
            }
            let Ok(file_type) = item.file_type() else {
                return false;
            };
            let mut child = parts.clone();
            child.push(name);
            if file_type.is_dir() {
                pending.push((path, child));
            } else if file_type.is_file() {
                has_resources |= !child.iter().any(|p| p.starts_with('.')) && is_resource(&child);
            } else {
                return false;
            }
        }
    }
    has_resources
}

fn check_root(dirs: &MarketDirs) -> Result<(), MarketError> {
    if crate::skills::is_link(&dirs.plugins) {
        return Err(invalid("市场插件所在目录是链接，未修改"));
    }
    Ok(())
}

/// 完成替换插件后可能中断的旧 API Key 清理；只处理带持久化标记的市场记录。
fn finish_pending_connector_cleanup(dirs: &MarketDirs) -> Result<(), MarketError> {
    let Ok(read) = fs::read_dir(&dirs.plugins) else {
        return Ok(());
    };
    for item in read {
        let item = item?;
        let dir = item.path();
        if !item.file_type()?.is_dir() || crate::skills::is_link(&dir) {
            continue;
        }
        let name = item.file_name().to_string_lossy().into_owned();
        let Some(record) = owned_record(&dir, KIND, &name) else {
            continue;
        };
        if !record.connector_cleanup_pending {
            continue;
        }
        super::mcp::env_set(dirs, &name, &Default::default())?;
        super::install::connector_cleanup_done(dirs, &name, &record.install_id)?;
    }
    Ok(())
}

pub(super) fn fill_enabled(dirs: &MarketDirs, entries: &mut [InstalledEntry]) {
    let mut plugins = entries
        .iter_mut()
        .filter(|e| e.record.kind == KIND)
        .peekable();
    if plugins.peek().is_none() {
        return;
    }
    let packages = read(&dirs.core).map(|(_, p)| p).unwrap_or_default();
    for entry in plugins {
        entry.enabled = Some(!entry.broken && has_package(&packages, &entry.record.name));
    }
}

#[cfg(test)]
pub(crate) fn install_plugin(
    dirs: &MarketDirs,
    config: &ModelConfigState,
    name: &str,
    version: &str,
    located: &Located,
    data: &[u8],
) -> Result<InstalledEntry, MarketError> {
    install_plugin_with_hook(dirs, config, name, version, located, data, || {})
}

pub(crate) fn install_plugin_with_hook(
    dirs: &MarketDirs,
    config: &ModelConfigState,
    name: &str,
    version: &str,
    located: &Located,
    data: &[u8],
    before_replace: impl FnOnce(),
) -> Result<InstalledEntry, MarketError> {
    check_kind(KIND, name)?;
    config.with_market_plugin_settings(|core| {
        check_root(dirs)?;
        finish_pending_connector_cleanup(dirs)?;
        read(core)?; // 设置不可写时至少不先替换目录
        install::recover(dirs, KIND, name)?;
        install::reject_case_conflict(dirs, KIND, name)?;
        let target = dirs.plugins.join(name);
        let previous = owned_record(&target, KIND, name);
        let exists = previous.is_some();
        let clear_saved_credentials = super::connector::clears_saved_credentials(
            previous.as_ref().and_then(|r| r.connector.as_ref()),
            located.connector.as_ref(),
        );
        if clear_saved_credentials {
            // 先确认旧备份可被清除，避免文件损坏或超限时先替换了插件目录。
            super::mcp::env_check(dirs, name, &Default::default())?;
        }
        before_replace();
        let mut entry = install::install(dirs, KIND, name, version, located, data)?;
        if clear_saved_credentials {
            // 连接契约已改变；旧 API Key 只属于旧端点，不能随新版本继续保留。
            super::step("plugin.connector.cleanup")?;
            super::mcp::env_set(dirs, name, &Default::default())?;
            let record =
                super::install::connector_cleanup_done(dirs, name, &entry.record.install_id)?;
            entry.record = record;
        }
        if !exists && let Err(e) = set_package(core, name, true) {
            return match install::uninstall(dirs, KIND, name) {
                Ok(()) => Err(e),
                Err(re) => Err(invalid(format!(
                    "无法启用插件（{e}），安装文件未能撤销（{re}）"
                ))),
            };
        }
        fill_enabled(dirs, std::slice::from_mut(&mut entry));
        Ok(entry)
    })
}

/// 渠道插件安装（升级）之后是否恢复后台连接（ADR 0031）：
/// - 安装成功：新版本是渠道插件、已启用且文件完整时恢复；
/// - 安装失败且安装钩子已断开旧连接：旧版本仍完整、已启用时恢复，避免一次失败的升级让渠道一直离线；
/// - 安装失败但没断开过：什么也不用做。
pub(crate) fn channel_should_resume(
    dirs: &MarketDirs,
    name: &str,
    result: &Result<InstalledEntry, MarketError>,
    disconnected: bool,
) -> bool {
    let usable =
        |e: &InstalledEntry| e.record.channel.is_some() && e.enabled == Some(true) && !e.broken;
    match result {
        Ok(entry) => usable(entry),
        Err(_) if disconnected => installed(dirs)
            .iter()
            .any(|e| e.record.kind == KIND && e.record.name == name && usable(e)),
        Err(_) => false,
    }
}

pub(crate) fn set_enabled(
    dirs: &MarketDirs,
    config: &ModelConfigState,
    name: &str,
    enabled: bool,
) -> Result<InstalledEntry, MarketError> {
    check_kind(KIND, name)?;
    config.with_market_plugin_settings(|core| {
        check_root(dirs)?;
        finish_pending_connector_cleanup(dirs)?;
        install::recover(dirs, KIND, name)?;
        let target = dirs.plugins.join(name);
        let record = owned_record(&target, KIND, name)
            .ok_or_else(|| invalid(format!("{name} 不是从市场安装的")))?;
        if !enabled {
            super::connector::require_disconnected(dirs, &record)?;
        }
        let mut entry = entry_for(dirs, target, record);
        if enabled && entry.broken {
            return Err(invalid(format!("{name} 的文件不完整，请先修复")));
        }
        set_package(core, name, enabled)?;
        entry.enabled = Some(enabled);
        Ok(entry)
    })
}

pub(crate) fn uninstall_plugin(
    dirs: &MarketDirs,
    config: &ModelConfigState,
    name: &str,
) -> Result<(), MarketError> {
    check_kind(KIND, name)?;
    config.with_market_plugin_settings(|core| {
        check_root(dirs)?;
        finish_pending_connector_cleanup(dirs)?;
        let settled = install::recover(dirs, KIND, name)?;
        let target = dirs.plugins.join(name);
        if settled == install::Settled::Removed {
            set_package(core, name, false)?;
            return Ok(());
        }
        let record = owned_record(&target, KIND, name)
            .ok_or_else(|| invalid(format!("{name} 不是从市场安装的")))?;
        let (_, packages) = read(core)?;
        let enabled = has_package(&packages, name);
        super::connector::require_disconnected(dirs, &record)?;
        set_package(core, name, false)?;
        if let Err(e) = install::uninstall(dirs, KIND, name) {
            // 文件还在且仍是我们的安装，例如 Windows 拒绝改名：恢复先前的启用状态。
            if enabled
                && owned_record(&target, KIND, name).is_some()
                && let Err(re) = set_package(core, name, true)
            {
                return Err(invalid(format!(
                    "卸载失败（{e}）；无法恢复启用状态（{re}）"
                )));
            }
            return Err(e);
        }
        Ok(())
    })
}

/// 启动恢复安装事务以后剔除丢失或损坏的包路径；不加载手工替换成同名目录的内容。
pub(crate) fn reconcile(dirs: &MarketDirs, config: &ModelConfigState) -> Result<(), MarketError> {
    config.with_market_plugin_settings(|core| {
        // 与安装、启停、卸载保持一致：插件根目录一旦是链接，不能借启动对账之机
        // 改写 settings.json。否则把 `local` 设为 false 会误删全部市场插件引用。
        check_root(dirs)?;
        finish_pending_connector_cleanup(dirs)?;
        let (settings, mut packages) = read(core)?;
        let before = packages.len();
        packages.retain(|p| {
            market_name(p).is_none_or(|name| {
                let dir = dirs.plugins.join(name);
                owned_record(&dir, KIND, name).is_some() && valid_layout(&dir)
            })
        });
        if packages.len() != before {
            save(core, settings, packages)?;
        }
        Ok(())
    })
}
