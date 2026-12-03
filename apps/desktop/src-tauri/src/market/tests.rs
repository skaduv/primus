//! market.rs 的单测（放在单独文件，主模块保持在约 700 行以内）。

use super::install::{InstallRecord, Located, McpLaunch, PackageRef, read_record};
use super::mcp::{orphans, servers_in_mcp_root};
use super::*;
use crate::skill_archive::tests::{ZipBuilder, temp};

fn dirs(tag: &str) -> (PathBuf, MarketDirs) {
    let root = temp(&format!("market-{tag}"));
    fs::create_dir_all(root.join("runtime")).unwrap();
    fs::write(root.join("runtime/node.exe"), b"").unwrap();
    let d = MarketDirs {
        cache: root.join("app/market"),
        skills: root.join("skills"),
        mcp: root.join("mcp"),
        plugins: root.join("plugins"),
        core: root.join("core"),
        tmp: root.join("tmp"),
        node: root.join("runtime/node.exe"),
        python: root.join("runtime/python/python.exe"),
    };
    (root, d)
}

fn pkg_of(data: &[u8]) -> PackageRef {
    PackageRef {
        file: "skill-demo-1.0.0.zip".into(),
        size: data.len() as u64,
        sha256: crate::updater::sha256_hex(data),
    }
}

fn located(data: &[u8]) -> Located {
    Located {
        pkg: pkg_of(data),
        mcp: None,
        connector: None,
        channel: None,
    }
}

fn install_skill(
    d: &MarketDirs,
    name: &str,
    version: &str,
    pkg: &PackageRef,
    data: &[u8],
) -> Result<InstalledEntry, MarketError> {
    let loc = Located {
        pkg: pkg.clone(),
        mcp: None,
        connector: None,
        channel: None,
    };
    install(d, "skill", name, version, &loc, data)
}

fn skill_zip(body: &str) -> Vec<u8> {
    // 生成器写的是 stored、DOS 属性的 zip
    ZipBuilder::new()
        .entry("SKILL.md", body.as_bytes(), false, 0, None)
        .entry("scripts/run.ps1", b"Write-Host 1", false, 0, None)
        .finish()
}

#[test]
fn names_and_urls() {
    assert!(valid_name("weekly-report") && valid_name("a_b"));
    for bad in ["", "a/b", "..", "a.b", "con", "COM1", &"x".repeat(65)] {
        assert!(!valid_name(bad), "{bad}");
    }
    assert!(valid_asset_name("skill-a-1.0.0.zip") && valid_asset_name("index.json"));
    for bad in [".x", "a/b", "a..zip", "a b", ""] {
        assert!(!valid_asset_name(bad), "{bad}");
    }
    assert_eq!(
        asset_url("index.json").unwrap(),
        format!("{}/index.json", market_base_url())
    );
    let ok = |u: &str| allowed_url(&reqwest::Url::parse(u).unwrap());
    assert!(ok(
        "https://github.com/skaduv/primus-releases/releases/download/market/a.zip"
    ));
    assert!(ok("https://release-assets.githubusercontent.com/x?sig=1"));
    assert!(ok("https://objects.githubusercontent.com/x"));
    assert!(!ok("http://github.com/x"));
    assert!(!ok("https://evil.example/x"));
    assert!(!ok("https://github.com:8443/x"));
    assert!(!ok("https://github.com.evil.example/x"));
    assert_eq!(asset_kind("icon-a.SVG").unwrap().0, "image/svg+xml");
    assert!(asset_kind("a.exe").is_none());
}

#[test]
fn finds_packages_in_the_index() {
    let sha = "a".repeat(64);
    let index = serde_json::json!({ "format": 1, "extra": true, "entries": [
        { "name": "demo", "kind": "skill", "title": {}, "versions": [
            { "version": "1.0.0", "package": { "file": "skill-demo-1.0.0.zip", "size": 10, "sha256": sha } },
            { "version": "2.0.0", "package": { "file": "../x.zip", "size": 10, "sha256": sha } } ] },
        { "name": "demo", "kind": "mcp", "versions": [] } ] });
    let raw = serde_json::to_vec(&index).unwrap();
    let p = find_package(&raw, "skill", "demo", "1.0.0", "x64").unwrap();
    assert_eq!(
        (p.pkg.file.as_str(), p.pkg.size, p.mcp),
        ("skill-demo-1.0.0.zip", 10, None)
    );
    assert!(find_package(&raw, "skill", "demo", "2.0.0", "x64").is_err());
    assert!(find_package(&raw, "skill", "demo", "3.0.0", "x64").is_err());
    assert!(find_package(&raw, "mcp", "demo", "1.0.0", "x64").is_err());
    assert!(find_package(b"<html>", "skill", "demo", "1.0.0", "x64").is_err());
}

#[test]
fn installs_verifies_and_replaces_only_market_installs() {
    let (root, d) = dirs("install");
    let zip = skill_zip("---\nname: demo\ndescription: d\n---\n");
    let pkg = pkg_of(&zip);
    // 改动一个字节：SHA-256 不符，拒绝且什么也不写
    let mut tampered = zip.clone();
    let last = tampered.len() - 30;
    tampered[last] ^= 1;
    let err = install_skill(&d, "demo", "1.0.0", &pkg, &tampered).unwrap_err();
    assert_eq!(err.code(), Some("integrity"));
    assert!(!d.skills.join("demo").exists());
    assert!(install_skill(&d, "demo", "1.0.0", &pkg, &zip[..zip.len() - 1]).is_err());

    let entry = install_skill(&d, "demo", "1.0.0", &pkg, &zip).unwrap();
    assert_eq!(entry.record.version, "1.0.0");
    let target = d.skills.join("demo");
    assert!(target.join("SKILL.md").is_file() && target.join("scripts/run.ps1").is_file());
    assert_eq!(read_record(&target).unwrap().sha256, pkg.sha256);

    // 更新：新版本就位，旧目录与暂存都清理掉
    let zip2 = skill_zip("---\nname: demo\ndescription: d2\n---\n");
    install_skill(&d, "demo", "1.1.0", &pkg_of(&zip2), &zip2).unwrap();
    assert!(
        fs::read_to_string(target.join("SKILL.md"))
            .unwrap()
            .contains("d2")
    );
    let leftovers: Vec<_> = fs::read_dir(&d.skills).unwrap().flatten().collect();
    assert_eq!(leftovers.len(), 1);
    assert_eq!(fs::read_dir(d.tmp.join("market-stage")).unwrap().count(), 0);
    let list = installed(&d);
    assert_eq!(list.len(), 1);
    assert_eq!(
        (list[0].record.version.as_str(), list[0].broken),
        ("1.1.0", false)
    );

    // 用户自己放的同名目录不覆盖
    fs::create_dir_all(d.skills.join("mine")).unwrap();
    fs::write(d.skills.join("mine/SKILL.md"), "x").unwrap();
    let err = install_skill(&d, "mine", "1.0.0", &pkg_of(&zip), &zip).unwrap_err();
    assert_eq!(err.code(), Some("exists"));
    assert_eq!(
        fs::read_to_string(d.skills.join("mine/SKILL.md")).unwrap(),
        "x"
    );
    assert!(uninstall(&d, "skill", "mine").is_err());
    assert_eq!(installed(&d).len(), 1, "没有 install.json 的目录不列出");

    // 卸载
    uninstall(&d, "skill", "demo").unwrap();
    assert!(!target.exists());
    assert!(uninstall(&d, "skill", "demo").is_err());
    assert_eq!(
        uninstall(&d, "unknown", "demo").unwrap_err().code(),
        Some("unsupported")
    );
    fs::remove_dir_all(root).unwrap();
}

fn plugin_zip(body: &[u8]) -> Vec<u8> {
    ZipBuilder::new().file("extensions/probe.js", body).finish()
}

#[test]
fn standalone_plugin_lifecycle_preserves_settings_and_disabled_state() {
    use crate::core_config::{ModelConfigState, read_settings_strict, write_settings};
    use serde_json::json;

    let (root, d) = dirs("plugin-lifecycle");
    let config = ModelConfigState::new(d.core.clone(), root.join("vault"), &root.join("app"));
    let unmanaged = json!(["../custom", {"source": "npm:existing", "skills": []}]);
    let mut settings = serde_json::Map::new();
    settings.insert("packages".into(), unmanaged.clone());
    settings.insert("theme".into(), json!("dark"));
    write_settings(&d.core, &settings).unwrap();

    let zip = plugin_zip(b"export default () => {}");
    let target = d.plugins.join("probe");
    // 未经市场安装的同名目录必须先拒绝，不能为清理“过期引用”而删掉用户自己的 package source。
    fs::create_dir_all(target.join("extensions")).unwrap();
    fs::write(target.join("extensions/probe.js"), b"user-owned").unwrap();
    let before = read_settings_strict(&d.core).unwrap();
    assert!(install_plugin(&d, &config, "probe", "1.0.0", &located(&zip), &zip).is_err());
    assert!(uninstall_plugin(&d, &config, "probe").is_err());
    assert_eq!(read_settings_strict(&d.core).unwrap(), before);
    fs::remove_dir_all(&target).unwrap();

    let first = install_plugin(&d, &config, "probe", "1.0.0", &located(&zip), &zip).unwrap();
    assert_eq!(first.enabled, Some(true));
    assert!(target.join("extensions/probe.js").is_file());
    assert_eq!(installed(&d), vec![first]);
    let current = || read_settings_strict(&d.core).unwrap();
    assert_eq!(
        current()["packages"],
        json!(["../custom", {"source": "npm:existing", "skills": []}, "../plugins/probe"])
    );
    assert_eq!(current()["theme"], "dark");

    assert_eq!(
        plugin::set_enabled(&d, &config, "probe", false)
            .unwrap()
            .enabled,
        Some(false)
    );
    let zip2 = plugin_zip(b"export default (api) => {}");
    let updated = install_plugin(&d, &config, "probe", "2.0.0", &located(&zip2), &zip2).unwrap();
    assert_eq!(updated.enabled, Some(false), "更新不应重新启用插件");
    assert_eq!(installed(&d), vec![updated]);
    assert_eq!(current()["packages"], unmanaged);

    plugin::set_enabled(&d, &config, "probe", true).unwrap();
    let error = faulted(&["remove.old"], None, || {
        uninstall_plugin(&d, &config, "probe")
    })
    .unwrap()
    .unwrap_err();
    assert!(error.to_string().contains("文件正被使用"));
    assert_eq!(installed(&d)[0].enabled, Some(true));
    uninstall_plugin(&d, &config, "probe").unwrap();
    assert!(!target.exists());
    assert!(installed(&d).is_empty());
    assert_eq!(current()["packages"], unmanaged);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn plugin_rejects_invalid_layout_and_rolls_back_failed_activation() {
    use crate::core_config::{ModelConfigState, read_settings_strict};
    let (root, d) = dirs("plugin-invalid");
    let config = ModelConfigState::new(d.core.clone(), root.join("vault"), &root.join("app"));
    for (unsafe_path, msg) in [
        ("Install.JSON", "保留"),
        ("extensions/a/package.json", "自定义包清单"),
        ("mcp/server.js", "MCP"),
    ] {
        let zip = ZipBuilder::new()
            .file("extensions/probe.js", b"export default () => {}")
            .file(unsafe_path, b"{}")
            .finish();
        let error =
            install_plugin(&d, &config, "probe", "1.0.0", &located(&zip), &zip).unwrap_err();
        assert!(error.to_string().contains(msg), "{error}");
    }
    let zip = plugin_zip(b"export default () => {}");
    let result = faulted(&["plugin.settings"], None, || {
        install_plugin(&d, &config, "probe", "1.0.0", &located(&zip), &zip)
    });
    assert!(result.unwrap().is_err());
    assert!(!d.plugins.join("probe").exists());
    assert!(
        !read_settings_strict(&d.core)
            .unwrap()
            .contains_key("packages")
    );
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn plugin_reconcile_drops_broken_and_unowned_paths_after_recovery() {
    use crate::core_config::{ModelConfigState, read_settings_strict};
    use serde_json::json;
    let (root, d) = dirs("plugin-reconcile");
    let config = ModelConfigState::new(d.core.clone(), root.join("vault"), &root.join("app"));
    let zip = plugin_zip(b"export default () => {}");
    for name in ["removed", "broken", "restored"] {
        install_plugin(&d, &config, name, "1.0.0", &located(&zip), &zip).unwrap();
    }
    fs::remove_file(d.plugins.join("removed/install.json")).unwrap();
    fs::remove_file(d.plugins.join("broken/extensions/probe.js")).unwrap();
    assert!(
        faulted(&[], Some("replace.new"), || {
            install_plugin(&d, &config, "restored", "2.0.0", &located(&zip), &zip)
        })
        .is_none()
    );
    assert_eq!(reconcile(&d).restored, 1);
    plugin::reconcile(&d, &config).unwrap();
    assert_eq!(
        read_settings_strict(&d.core).unwrap()["packages"],
        json!(["../plugins/restored"])
    );
    assert!(d.plugins.join("removed/extensions/probe.js").is_file());
    assert!(plugin::set_enabled(&d, &config, "broken", true).is_err());
    assert!(plugin::set_enabled(&d, &config, "removed", true).is_err());
    assert_eq!(
        installed(&d)
            .iter()
            .map(|e| (e.record.name.as_str(), e.enabled))
            .collect::<Vec<_>>(),
        vec![("broken", Some(false)), ("restored", Some(true))]
    );
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn plugin_package_can_be_large_but_incomplete_connectors_are_rejected() {
    let entry = |connector: bool| {
        let mut version = serde_json::json!({
            "version": "1.0.0",
            "package": { "file": "plugin-probe-1.0.0.zip", "size": 120 * 1024 * 1024, "sha256": "a".repeat(64) }
        });
        if connector {
            version["mcp"] = serde_json::json!({ "transport": "http" });
        }
        serde_json::to_vec(&serde_json::json!({
            "entries": [{ "kind": "plugin", "name": "probe", "versions": [version] }]
        }))
        .unwrap()
    };
    assert!(find_package(&entry(false), "plugin", "probe", "1.0.0", "arm64").is_ok());
    let error = find_package(&entry(true), "plugin", "probe", "1.0.0", "x64").unwrap_err();
    assert_eq!(error.code(), Some("unsupported"));
}

#[test]
fn plugin_connection_accepts_only_supported_public_declarations() {
    use serde_json::json;
    let key = json!({"transport":"http", "auth":"apiKey", "url":"https://service.example/mcp",
        "headers":{"Authorization":{"required":true,"secret":true,"label":{"zh":"令牌"}}}});
    assert!(connector::parse(&key).is_ok());
    for (field, value) in [
        ("transport", json!("stdio")),
        ("auth", json!("none")),
        ("auth", json!("oauth")),
        ("url", json!("http://service.example/mcp")),
        ("url", json!("https://user@service.example/mcp")),
        (
            "url",
            json!("https://user%40example.com@service.example/mcp"),
        ),
        ("url", json!("https://service.example/mcp?query")),
        ("env", json!({})),
        (
            "headers",
            json!({"Authorization":{"value":"sample","required":true}}),
        ),
        ("headers", json!({"Connection":{"required":true}})),
        (
            "headers",
            json!({"X-Key":{"required":true},"x-key":{"required":true}}),
        ),
        ("headers", json!({"Authorization":{"required":false}})),
    ] {
        let mut bad = key.clone();
        bad[field] = value;
        assert!(connector::parse(&bad).is_err(), "{field}");
    }
}

#[test]
fn plugin_connection_identity_survives_updates_but_never_moves_live_credentials() {
    use crate::core_config::ModelConfigState;
    use serde_json::json;
    let (root, d) = dirs("plugin-connector");
    let config = ModelConfigState::new(d.core.clone(), root.join("vault"), &root.join("app"));
    let zip = plugin_zip(b"export default () => {}");
    let url = "https://service.example/mcp";
    let locate = |url: &str| {
        let raw = json!({ "transport":"http", "url":url, "auth":"oauth", "owner":"from-index" });
        let index = json!({"entries":[{"kind":"plugin","name":"probe","versions":[
            {"version":"1.0.0","mcp": raw, "package":{"file":"probe.zip","size":zip.len(),
             "sha256":crate::updater::sha256_hex(&zip)}}]}]});
        find_package(
            &serde_json::to_vec(&index).unwrap(),
            "plugin",
            "probe",
            "1.0.0",
            "arm64",
        )
        .unwrap()
    };
    let install = |v: &str, url: &str| install_plugin(&d, &config, "probe", v, &locate(url), &zip);
    let first = install("1.0.0", url).unwrap();
    let owner = &first.record.connector.as_ref().unwrap().owner;
    assert!(!owner.is_empty() && owner != "from-index");
    let mcp = d.core.join("mcp.json");
    let server = json!({"url":url,"primusMarketPlugin":owner});
    fs::write(&mcp, json!({"mcpServers":{"probe":server}}).to_string()).unwrap();
    let updated = install("1.1.0", url).unwrap();
    assert_eq!(installed(&d), vec![updated.clone()]);
    assert_ne!(updated.record.install_id, first.record.install_id);
    assert_eq!(&updated.record.connector.unwrap().owner, owner);
    let other_url = "https://other.example/mcp";
    assert!(install("2.0.0", other_url).is_err());
    assert!(uninstall_plugin(&d, &config, "probe").is_err());
    assert!(plugin::set_enabled(&d, &config, "probe", false).is_err());
    assert_eq!(installed(&d)[0].record.version, "1.1.0");
    // 同名同 URL 但没有归属标识，是用户手写的；不应删除它，也不阻止用户管理插件文件。
    let manual = json!({"mcpServers":{"probe":{"url":url}}}).to_string();
    fs::write(&mcp, &manual).unwrap();
    let next = install("2.0.0", other_url).unwrap();
    assert_ne!(&next.record.connector.unwrap().owner, owner);
    env_set(
        &d,
        "probe",
        &std::collections::BTreeMap::from([("Auth".into(), "fixture".into())]),
    )
    .unwrap();
    uninstall_plugin(&d, &config, "probe").unwrap();
    assert_eq!(fs::read_to_string(mcp).unwrap(), manual);
    assert!(env_get(&d, "probe").unwrap().is_empty());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn plugin_contract_change_clears_orphaned_api_key_backup() {
    use crate::core_config::ModelConfigState;
    use serde_json::json;
    let (root, d) = dirs("plugin-api-key-contract");
    let config = ModelConfigState::new(d.core.clone(), root.join("vault"), &root.join("app"));
    let zip = plugin_zip(b"export default () => {}");
    let locate = |version: &str, url: &str| {
        let raw = json!({
            "transport": "http",
            "url": url,
            "auth": "apiKey",
            "headers": {
                "Authorization": { "required": true, "secret": true }
            }
        });
        let index = json!({"entries":[{"kind":"plugin","name":"probe","versions":[
            {"version":version, "mcp":raw, "package":{"file":"probe.zip","size":zip.len(),
             "sha256":crate::updater::sha256_hex(&zip)}}]}]});
        find_package(
            &serde_json::to_vec(&index).unwrap(),
            "plugin",
            "probe",
            version,
            "arm64",
        )
        .unwrap()
    };
    let install = |version: &str, url: &str| {
        install_plugin(&d, &config, "probe", version, &locate(version, url), &zip)
    };
    let first = install("1.0.0", "https://service.example/mcp").unwrap();
    let values = std::collections::BTreeMap::from([("Authorization".into(), "fixture".into())]);
    env_set(&d, "probe", &values).unwrap();
    let owner = first.record.connector.as_ref().unwrap().owner.clone();
    let mcp = d.core.join("mcp.json");
    fs::write(
        &mcp,
        json!({"mcpServers":{"probe":{
            "url":"https://service.example/mcp",
            "primusMarketPlugin":owner
        }}})
        .to_string(),
    )
    .unwrap();

    // 仍登记着旧连接时，薄壳拒绝更新，旧备份保持不动。
    assert!(install("2.0.0", "https://other.example/mcp").is_err());
    assert_eq!(env_get(&d, "probe").unwrap(), values);

    // 用户手动改掉 mcp.json 后直接更新：旧端点的 API Key 不得带到新契约。
    fs::write(
        &mcp,
        json!({"mcpServers":{"probe":{"url":"https://manual.example/mcp"}}}).to_string(),
    )
    .unwrap();
    let updated = install("2.0.0", "https://other.example/mcp").unwrap();
    assert_ne!(updated.record.connector.as_ref().unwrap().owner, owner);
    assert!(env_get(&d, "probe").unwrap().is_empty());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn plugin_connector_cleanup_recovers_after_update_crash() {
    use crate::core_config::ModelConfigState;
    use serde_json::json;
    let (root, d) = dirs("plugin-api-key-crash");
    let config = ModelConfigState::new(d.core.clone(), root.join("vault"), &root.join("app"));
    let zip = plugin_zip(b"export default () => {}");
    let locate = |version: &str, url: &str| {
        let raw = json!({
            "transport": "http",
            "url": url,
            "auth": "apiKey",
            "headers": {
                "Authorization": { "required": true, "secret": true }
            }
        });
        let index = json!({"entries":[{"kind":"plugin","name":"probe","versions":[
            {"version":version, "mcp":raw, "package":{"file":"probe.zip","size":zip.len(),
             "sha256":crate::updater::sha256_hex(&zip)}}]}]});
        find_package(
            &serde_json::to_vec(&index).unwrap(),
            "plugin",
            "probe",
            version,
            "arm64",
        )
        .unwrap()
    };
    let install = |version: &str, url: &str| {
        install_plugin(&d, &config, "probe", version, &locate(version, url), &zip)
    };
    install("1.0.0", "https://service.example/mcp").unwrap();
    let values = std::collections::BTreeMap::from([("Authorization".into(), "fixture".into())]);
    env_set(&d, "probe", &values).unwrap();
    fs::write(
        d.core.join("mcp.json"),
        json!({"mcpServers":{}}).to_string(),
    )
    .unwrap();

    assert!(
        faulted(&[], Some("plugin.connector.cleanup"), || install(
            "2.0.0",
            "https://other.example/mcp"
        ))
        .is_none()
    );
    let target = d.plugins.join("probe");
    let pending = read_record(&target).unwrap();
    assert_eq!(pending.version, "2.0.0");
    assert!(pending.connector_cleanup_pending);
    assert_eq!(env_get(&d, "probe").unwrap(), values);

    plugin::reconcile(&d, &config).unwrap();
    assert!(env_get(&d, "probe").unwrap().is_empty());
    assert!(!read_record(&target).unwrap().connector_cleanup_pending);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn rejects_case_conflicting_plugin_install_and_checks_existing_connection() {
    use crate::core_config::ModelConfigState;
    use serde_json::json;
    let (root, d) = dirs("plugin-case-conflict");
    let config = ModelConfigState::new(d.core.clone(), root.join("vault"), &root.join("app"));
    let zip = plugin_zip(b"export default () => {}");
    let locate = |name: &str, version: &str, url: &str| {
        let index = json!({
            "entries": [{
                "name": name,
                "kind": "plugin",
                "versions": [{
                    "version": version,
                    "package": {
                        "file": format!("{name}-{version}.zip"),
                        "size": zip.len(),
                        "sha256": crate::updater::sha256_hex(&zip),
                    },
                    "mcp": {
                        "transport": "http",
                        "url": url,
                        "auth": "apiKey",
                        "headers": { "Authorization": { "required": true, "secret": true } }
                    }
                }]
            }]
        });
        find_package(
            &serde_json::to_vec(&index).unwrap(),
            "plugin",
            name,
            version,
            "arm64",
        )
        .unwrap()
    };

    let installed = install_plugin(
        &d,
        &config,
        "Sample-Plugin",
        "1.0.0",
        &locate("Sample-Plugin", "1.0.0", "https://service.example/mcp"),
        &zip,
    )
    .unwrap();
    let owner = installed.record.connector.as_ref().unwrap().owner.clone();
    fs::write(
        d.core.join("mcp.json"),
        json!({
            "mcpServers": {
                "Sample-Plugin": {
                    "url": "https://service.example/mcp",
                    "primusMarketPlugin": owner
                }
            }
        })
        .to_string(),
    )
    .unwrap();

    let connected_err = install_plugin(
        &d,
        &config,
        "sample-plugin",
        "2.0.0",
        &locate("sample-plugin", "2.0.0", "https://other.example/mcp"),
        &zip,
    )
    .unwrap_err();
    assert!(connected_err.to_string().contains("断开连接"));
    assert_eq!(
        read_record(&d.plugins.join("Sample-Plugin"))
            .unwrap()
            .version,
        "1.0.0"
    );

    fs::write(
        d.core.join("mcp.json"),
        json!({"mcpServers":{}}).to_string(),
    )
    .unwrap();
    let conflict_err = install_plugin(
        &d,
        &config,
        "sample-plugin",
        "2.0.0",
        &locate("sample-plugin", "2.0.0", "https://other.example/mcp"),
        &zip,
    )
    .unwrap_err();
    assert!(conflict_err.to_string().contains("Sample-Plugin"));
    let names: Vec<String> = fs::read_dir(&d.plugins)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(names, vec!["Sample-Plugin"]);

    fs::remove_dir_all(root).unwrap();
}

#[test]
fn rejects_unsafe_or_incomplete_packages() {
    let (root, d) = dirs("unsafe");
    let evil = ZipBuilder::new()
        .file("SKILL.md", b"x")
        .file("../evil.md", b"x")
        .finish();
    let err = install_skill(&d, "demo", "1.0.0", &pkg_of(&evil), &evil).unwrap_err();
    assert!(matches!(
        err,
        MarketError::Archive(ArchiveError::UnsafeName(_))
    ));
    let nested = ZipBuilder::new().file("demo/SKILL.md", b"x").finish();
    assert!(install_skill(&d, "demo", "1.0.0", &pkg_of(&nested), &nested).is_err());
    assert!(install_skill(&d, "demo", "v1", &pkg_of(&nested), &nested).is_err());
    assert!(install_skill(&d, "../x", "1.0.0", &pkg_of(&nested), &nested).is_err());
    assert!(!d.skills.join("demo").exists());
    assert!(!root.join("evil.md").exists());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn cache_meta_and_freshness() {
    let (root, d) = dirs("cache");
    let file = d.cache.join("index.json");
    let meta = CacheMeta {
        etag: Some("\"abc\"".into()),
        fetched_at: 100,
    };
    write_cache(&file, b"{}", &meta).unwrap();
    assert_eq!(read_meta(&file), meta);
    assert_eq!(fs::read(&file).unwrap(), b"{}");
    assert!(is_fresh(100, 150, Duration::from_secs(60)));
    assert!(!is_fresh(100, 160, Duration::from_secs(60)));
    assert!(
        !is_fresh(200, 100, Duration::from_secs(60)),
        "时钟回拨视为过期"
    );
    assert!(
        is_json_object(b"{\"format\":1}") && !is_json_object(b"[]") && !is_json_object(b"<html>")
    );
    assert!(cached_index(&d).is_ok());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn adds_the_market_skills_dir_to_core_settings_once() {
    let dir = Path::new("/data/users/S-1/skills");
    let mut s = serde_json::Map::new();
    assert_eq!(crate::core_config::apply_skills_dir(&mut s, dir), Ok(true));
    assert_eq!(crate::core_config::apply_skills_dir(&mut s, dir), Ok(false));
    assert_eq!(s["skills"], serde_json::json!(["/data/users/S-1/skills"]));
    let mut s = serde_json::Map::new();
    s.insert(
        "skills".into(),
        serde_json::json!(["-x/SKILL.md", "/data/users/S-1/skills/"]),
    );
    assert_eq!(crate::core_config::apply_skills_dir(&mut s, dir), Ok(false));
    s.insert("skills".into(), serde_json::json!("x"));
    assert!(crate::core_config::apply_skills_dir(&mut s, dir).is_err());
}

// ---------- MCP（M2） ----------

fn mcp_zip(extra: &[(&str, &[u8])]) -> Vec<u8> {
    let mut z = ZipBuilder::new().file("server/index.mjs", b"console.log(1)");
    for (name, body) in extra {
        z = z.file(name, body);
    }
    z.finish()
}

fn mcp_located(data: &[u8]) -> Located {
    Located {
        connector: None,
        channel: None,
        pkg: PackageRef {
            file: "mcp-demo-1.0.0-x64.zip".into(),
            size: data.len() as u64,
            sha256: crate::updater::sha256_hex(data),
        },
        mcp: Some(McpLaunch {
            runtime: "node".into(),
            entry: "server/index.mjs".into(),
        }),
    }
}

#[test]
fn finds_mcp_packages_by_arch() {
    let sha = "b".repeat(64);
    let pkg = |arch: &str| serde_json::json!({ "file": format!("mcp-demo-1.0.0-{arch}.zip"), "size": 10, "sha256": sha });
    let index = serde_json::json!({ "entries": [
        { "name": "demo", "kind": "mcp", "versions": [
            { "version": "1.0.0", "packages": { "x64": pkg("x64"), "arm64": pkg("arm64") },
              "mcp": { "transport": "stdio", "runtime": "node", "entry": "server/index.mjs" } },
            { "version": "0.9.0", "packages": { "x64": pkg("x64") },
              "mcp": { "transport": "stdio", "runtime": "node", "entry": "../x.js" } },
            { "version": "0.8.0", "packages": { "x64": pkg("x64") },
              "mcp": { "transport": "http", "url": "https://x.example/mcp" } },
            { "version": "0.7.0", "package": pkg("any"),
              "mcp": { "transport": "stdio", "runtime": "python", "entry": "server.py" } } ] } ] });
    let raw = serde_json::to_vec(&index).unwrap();
    let arm = find_package(&raw, "mcp", "demo", "1.0.0", "arm64").unwrap();
    assert_eq!(arm.pkg.file, "mcp-demo-1.0.0-arm64.zip");
    assert_eq!(
        arm.mcp,
        Some(McpLaunch {
            runtime: "node".into(),
            entry: "server/index.mjs".into()
        })
    );
    let err = find_package(&raw, "mcp", "demo", "1.0.0", "riscv64").unwrap_err();
    assert_eq!(err.code(), Some("unsupported"));
    assert!(
        find_package(&raw, "mcp", "demo", "0.9.0", "x64").is_err(),
        "入口越界"
    );
    assert_eq!(
        find_package(&raw, "mcp", "demo", "0.8.0", "x64")
            .unwrap_err()
            .code(),
        Some("unsupported"),
        "远程 MCP 留给 M3"
    );
    // 未知架构的写法（如新版索引的 null）不影响本机架构的安装
    let future = serde_json::json!({ "entries": [{ "name": "demo", "kind": "mcp", "versions": [
        { "version": "1.0.0", "packages": { "x64": pkg("x64"), "future": null },
          "mcp": { "transport": "stdio", "runtime": "node", "entry": "server/index.mjs" } } ] }] });
    let future = serde_json::to_vec(&future).unwrap();
    assert!(find_package(&future, "mcp", "demo", "1.0.0", "x64").is_ok());
    assert!(find_package(&future, "mcp", "demo", "1.0.0", "future").is_err());
    let any = find_package(&raw, "mcp", "demo", "0.7.0", "arm64").unwrap();
    assert_eq!(any.pkg.file, "mcp-demo-1.0.0-any.zip");
    assert!(matches!(current_arch(), "x64" | "arm64") || !current_arch().is_empty());
}

#[test]
fn installs_mcp_with_record_runtime_and_rollback() {
    let (root, d) = dirs("mcp");
    let zip = mcp_zip(&[("server/node_modules/dep/index.js", b"x")]);
    let loc = mcp_located(&zip);
    // 没有服务器模板的 MCP、缺入口文件的包都拒绝，什么也不留下
    assert!(install(&d, "mcp", "demo", "1.0.0", &located(&zip), &zip).is_err());
    let no_entry = ZipBuilder::new().file("other.js", b"x").finish();
    let err = install(
        &d,
        "mcp",
        "demo",
        "1.0.0",
        &mcp_located(&no_entry),
        &no_entry,
    )
    .unwrap_err();
    assert!(err.to_string().contains("入口文件"), "{err}");
    assert!(!d.mcp.join("demo").exists());

    let entry = install(&d, "mcp", "demo", "1.0.0", &loc, &zip).unwrap();
    let target = d.mcp.join("demo");
    assert_eq!(entry.dir, target.to_string_lossy());
    assert_eq!(
        entry.command.as_deref(),
        Some(d.node.to_string_lossy().as_ref())
    );
    assert!(!entry.broken && !entry.missing);
    let record = read_record(&target).unwrap();
    assert_eq!(
        (
            record.runtime.as_deref(),
            record.entry.as_deref(),
            record.server.as_deref()
        ),
        (Some("node"), Some("server/index.mjs"), Some("demo"))
    );
    assert!(target.join("server/node_modules/dep/index.js").is_file());
    assert_eq!(
        record.installed_dir.as_deref(),
        Some(target.to_string_lossy().as_ref()),
        "记下安装时的目录"
    );
    // 目标版本要的内置运行时缺失（测试目录里没有 python.exe）：动文件前拒绝，已安装的版本原样保留
    let mut py = mcp_located(&zip);
    py.mcp.as_mut().unwrap().runtime = "python".into();
    let err = install(&d, "mcp", "demo", "1.0.1", &py, &zip).unwrap_err();
    assert!(err.to_string().contains("python"), "{err}");
    assert_eq!(read_record(&target).unwrap().version, "1.0.0");

    // 篡改的更新包：校验失败，旧版本原样保留
    let zip2 = mcp_zip(&[("server/extra.js", b"2")]);
    let mut bad = zip2.clone();
    let at = bad.len() - 40;
    bad[at] ^= 1;
    let err = install(&d, "mcp", "demo", "1.1.0", &mcp_located(&zip2), &bad).unwrap_err();
    assert_eq!(err.code(), Some("integrity"));
    assert_eq!(read_record(&target).unwrap().version, "1.0.0");
    // 正常更新：新版本就位，没有残留
    install(&d, "mcp", "demo", "1.1.0", &mcp_located(&zip2), &zip2).unwrap();
    assert!(target.join("server/extra.js").is_file());
    assert!(!target.join("server/node_modules").exists());
    assert_eq!(fs::read_dir(&d.mcp).unwrap().count(), 1);

    // 运行时不见了：标为已损坏，不给 command
    fs::remove_file(&d.node).unwrap();
    let list = installed(&d);
    assert_eq!(list.len(), 1);
    assert!(list[0].broken && list[0].command.is_none());
    // 入口被删：同样已损坏
    fs::write(&d.node, b"").unwrap();
    fs::remove_file(target.join("server/index.mjs")).unwrap();
    assert!(installed(&d)[0].broken);

    // 卸载：目录与 env.json 里的值一起删掉；再卸载一次（目录已不在）照样清 env、视为成功
    let values = std::collections::BTreeMap::from([("DEMO_KEY".to_owned(), "k".to_owned())]);
    env_set(&d, "demo", &values).unwrap();
    uninstall(&d, "mcp", "demo").unwrap();
    assert!(!target.exists());
    assert!(env_get(&d, "demo").unwrap().is_empty());
    assert_eq!(fs::read_dir(&d.mcp).unwrap().count(), 0, "没有临时目录残留");
    env_set(&d, "demo", &values).unwrap();
    uninstall(&d, "mcp", "demo").unwrap();
    assert!(env_get(&d, "demo").unwrap().is_empty());
    // 用户自己的目录不覆盖、不卸载
    fs::create_dir_all(d.mcp.join("mine")).unwrap();
    assert_eq!(
        install(&d, "mcp", "mine", "1.0.0", &loc, &zip)
            .unwrap_err()
            .code(),
        Some("exists")
    );
    assert!(uninstall(&d, "mcp", "mine").is_err());
    assert!(d.mcp.join("mine").exists());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn rejects_zip_slip_in_mcp_packages() {
    let (root, d) = dirs("mcp-slip");
    for evil in [
        mcp_zip(&[("../../evil.js", b"x")]),
        mcp_zip(&[("server/../../evil.js", b"x")]),
        mcp_zip(&[("C:/evil.js", b"x")]),
    ] {
        let err = install(&d, "mcp", "demo", "1.0.0", &mcp_located(&evil), &evil).unwrap_err();
        assert!(
            matches!(err, MarketError::Archive(ArchiveError::UnsafeName(_))),
            "{err}"
        );
    }
    assert!(!d.mcp.join("demo").exists());
    assert!(!root.join("evil.js").exists() && !d.mcp.join("evil.js").exists());
    // `server/../../evil.js` 从解包根（暂存目录下的 root）解析到暂存根目录：那里也不能留下文件
    assert!(!d.tmp.join("market-stage/evil.js").exists());
    assert!(!d.tmp.join("evil.js").exists());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn env_json_read_write() {
    let (root, d) = dirs("env");
    assert!(env_get(&d, "demo").unwrap().is_empty());
    let mut values = std::collections::BTreeMap::new();
    values.insert("AMAP_KEY".to_owned(), "明文 value =1".to_owned());
    values.insert("REGION".to_owned(), String::new());
    env_set(&d, "demo", &values).unwrap();
    env_set(&d, "other", &values).unwrap();
    assert_eq!(env_get(&d, "demo").unwrap(), values);
    let text = fs::read_to_string(d.cache.join("env.json")).unwrap();
    assert!(text.contains("明文 value =1"), "明文保存");
    // 整体替换；空表删除记录，其他条目不受影响
    values.remove("REGION");
    env_set(&d, "demo", &values).unwrap();
    assert_eq!(env_get(&d, "demo").unwrap().len(), 1);
    env_set(&d, "demo", &Default::default()).unwrap();
    assert!(env_get(&d, "demo").unwrap().is_empty());
    assert_eq!(env_get(&d, "other").unwrap().len(), 2);
    // 非法的名字与值
    for bad in ["1X", "A B", "", "A=B"] {
        let v = std::collections::BTreeMap::from([(bad.to_owned(), "v".to_owned())]);
        assert!(env_set(&d, "demo", &v).is_err(), "{bad:?}");
    }
    let nul = std::collections::BTreeMap::from([("K".to_owned(), "a\0b".to_owned())]);
    assert!(env_set(&d, "demo", &nul).is_err());
    assert!(env_get(&d, "../x").is_err());
    // 损坏的文件：报错而不是覆盖
    fs::write(d.cache.join("env.json"), "not json").unwrap();
    assert!(env_get(&d, "other").is_err());
    assert!(env_set(&d, "demo", &values).is_err());
    assert_eq!(
        fs::read_to_string(d.cache.join("env.json")).unwrap(),
        "not json"
    );
    fs::remove_dir_all(root).unwrap();
}

/// 在 `dir` 里写一份安装记录（模拟替换 / 卸载留下的、带记录的临时目录）。
fn write_record(dir: &Path, kind: &str, name: &str) {
    fs::create_dir_all(dir).unwrap();
    let record = InstallRecord {
        kind: kind.into(),
        name: name.into(),
        version: "1.0.0".into(),
        sha256: String::new(),
        installed_at: 0,
        source: "official".into(),
        connector: None,
        channel: None,
        runtime: None,
        entry: None,
        server: None,
        installed_dir: None,
        install_id: String::new(),
        config_pending: false,
        config_env_only: false,
        previous_dirs: Vec::new(),
        connector_cleanup_pending: false,
    };
    fs::write(dir.join(INSTALL_FILE), serde_json::to_vec(&record).unwrap()).unwrap();
}

#[test]
fn env_json_rejects_a_file_over_the_size_limit_and_keeps_the_old_one() {
    let (root, d) = dirs("env-size");
    let small = std::collections::BTreeMap::from([("K".to_owned(), "v".to_owned())]);
    env_set(&d, "keep", &small).unwrap();
    let before = fs::read(d.cache.join("env.json")).unwrap();
    // 每个值 32 KiB 的 U+0001：单个值合法，转义成 \u0001 后整个文件超过 4 MiB
    let big: std::collections::BTreeMap<_, _> = (0..22)
        .map(|i| (format!("K{i}"), "\u{1}".repeat(32 * 1024)))
        .collect();
    let err = env_set(&d, "big", &big).unwrap_err();
    assert!(err.to_string().contains("4 MiB"), "{err}");
    assert_eq!(fs::read(d.cache.join("env.json")).unwrap(), before);
    assert!(env_get(&d, "big").unwrap().is_empty());
    assert_eq!(env_get(&d, "keep").unwrap(), small);
    // 不超限的写入与删除照常
    let fits: std::collections::BTreeMap<_, _> = (0..4)
        .map(|i| (format!("K{i}"), "\u{1}".repeat(32 * 1024)))
        .collect();
    env_set(&d, "big", &fits).unwrap();
    env_set(&d, "big", &Default::default()).unwrap();
    assert!(env_get(&d, "big").unwrap().is_empty());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn env_json_errors_do_not_echo_saved_values() {
    let (root, d) = dirs("env-leak");
    fs::create_dir_all(&d.cache).unwrap();
    fs::write(d.cache.join("env.json"), r#"{"demo":"sentinel-test"}"#).unwrap();
    let err = env_get(&d, "demo").unwrap_err().to_string();
    assert!(!err.contains("sentinel-test"), "{err}");
    assert!(err.contains("第 1 行"), "{err}");
    fs::remove_dir_all(root).unwrap();
}

// ---------- 替换 / 卸载状态机（ADR 0024 第 14 节）：逐个故障点、逐种中断方式 ----------

/// 故障方式：这一步返回错误（调用方照常处理），或进程在这一步之前崩溃（什么也不收拾）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Fault {
    Fail,
    Crash,
}

/// 之后怎样回到稳定状态：重新启动（对账）后再操作，或直接再操作一次（操作开头的收尾）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Settle {
    Reconcile,
    Retry,
}

/// 在 `fail` 的步骤上注入错误、在 `crash` 的步骤前模拟崩溃，运行 `f`；仅捕获与 `crash` 匹配的专用崩溃载荷，其他恐慌重新抛出。
fn faulted<T>(
    fail: &[&'static str],
    crash: Option<&'static str>,
    f: impl FnOnce() -> T,
) -> Option<T> {
    super::fault::FAIL.with(|v| *v.borrow_mut() = fail.to_vec());
    super::fault::CRASH.with(|c| c.set(crash));
    let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(f));
    super::fault::FAIL.with(|v| v.borrow_mut().clear());
    super::fault::CRASH.with(|c| c.set(None));
    match res {
        Ok(v) => Some(v),
        Err(payload) => {
            if let Some(expected) = crash
                && payload
                    .downcast_ref::<super::fault::CrashPoint>()
                    .is_some_and(|p| p.0 == expected)
            {
                return None;
            }
            std::panic::resume_unwind(payload);
        }
    }
}

/// `name` 的 `.<名>.old-*` 临时目录。
fn old_dirs(d: &MarketDirs, name: &str) -> Vec<PathBuf> {
    let prefix = format!(".{name}.old-");
    fs::read_dir(&d.mcp)
        .map(|r| {
            r.flatten()
                .filter(|e| e.file_name().to_string_lossy().starts_with(&prefix))
                .map(|e| e.path())
                .collect()
        })
        .unwrap_or_default()
}

fn journal(d: &MarketDirs, name: &str) -> PathBuf {
    d.cache.join("ops").join(format!("mcp-{name}.json"))
}

/// 稳定状态：没有操作记录、没有临时目录；返回正式目录的版本（仅确认目录不存在时为 None），并核对目录内容与记录一致。
fn settled_version(d: &MarketDirs, name: &str) -> Option<String> {
    assert!(!journal(d, name).exists(), "操作记录已收尾");
    assert!(old_dirs(d, name).is_empty(), "没有临时目录");
    let target = d.mcp.join(name);
    match fs::symlink_metadata(&target) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return None,
        Err(e) => panic!("读取 {} 失败：{e}", target.display()),
        Ok(_) => {}
    }
    let record = read_record(&target)
        .unwrap_or_else(|| panic!("正式目录 {} 仍在但缺少有效安装记录", target.display()));
    let marker = format!("server/v{}.txt", record.version);
    assert!(
        target.join(&marker).is_file(),
        "目录内容是 {}",
        record.version
    );
    Some(record.version)
}

fn versioned_zip(version: &str) -> Vec<u8> {
    let marker = format!("server/v{version}.txt");
    mcp_zip(&[(marker.as_str(), version.as_bytes())])
}

const REPLACE_POINTS: [&str; 7] = [
    "replace.journal",
    "replace.old",
    "replace.new",
    "replace.restore",
    "replace.commit",
    "replace.delete",
    "replace.unjournal",
];

#[test]
fn replacement_recovers_from_every_failure_and_crash_point() {
    let values = std::collections::BTreeMap::from([("K".to_owned(), "v".to_owned())]);
    let (v1, v2) = (versioned_zip("1.0.0"), versioned_zip("2.0.0"));
    for (i, point) in REPLACE_POINTS.into_iter().enumerate() {
        for fault in [Fault::Fail, Fault::Crash] {
            for settle in [Settle::Reconcile, Settle::Retry] {
                let case = format!("{point} {fault:?} {settle:?}");
                let (root, d) = dirs(&format!("replace-{i}-{fault:?}-{settle:?}"));
                install(&d, "mcp", "demo", "1.0.0", &mcp_located(&v1), &v1).unwrap();
                env_set(&d, "demo", &values).unwrap();
                // 走到“改回旧目录”需要新版本没就位
                let mut fail = vec![];
                if point == "replace.restore" {
                    fail.push("replace.new");
                }
                let crash = match fault {
                    Fault::Fail => {
                        fail.push(point);
                        None
                    }
                    Fault::Crash => Some(point),
                };
                let result = faulted(&fail, crash, || {
                    install(&d, "mcp", "demo", "2.0.0", &mcp_located(&v2), &v2)
                });
                // 新版本已就位之后的失败不影响结果；之前的失败报错，旧版本原样在（或已记下待恢复）
                let swapped = REPLACE_POINTS[4..].contains(&point);
                match (fault, &result) {
                    (Fault::Crash, r) => assert!(r.is_none(), "{case}"),
                    (Fault::Fail, Some(r)) => assert_eq!(r.is_ok(), swapped, "{case}"),
                    (Fault::Fail, None) => panic!("{case}: 不该崩溃"),
                }
                if fault == Fault::Fail && !swapped && point != "replace.restore" {
                    assert_eq!(
                        settled_version(&d, "demo").as_deref(),
                        Some("1.0.0"),
                        "{case}"
                    );
                }
                // 回到稳定状态：替换要么整个没发生（v1）、要么整个完成（v2），值都原样
                let expect = if swapped { "2.0.0" } else { "1.0.0" };
                match settle {
                    Settle::Reconcile => {
                        reconcile(&d);
                        assert_eq!(
                            settled_version(&d, "demo").as_deref(),
                            Some(expect),
                            "{case}"
                        );
                        assert_eq!(
                            reconcile(&d),
                            super::mcp::Reconciled::default(),
                            "{case} 幂等"
                        );
                    }
                    Settle::Retry => {}
                }
                // 重试同一次更新总能成功，结束在稳定的 v2
                install(&d, "mcp", "demo", "2.0.0", &mcp_located(&v2), &v2).unwrap();
                assert_eq!(
                    settled_version(&d, "demo").as_deref(),
                    Some("2.0.0"),
                    "{case}"
                );
                assert!(read_record(&d.mcp.join("demo")).unwrap().config_pending);
                assert_eq!(
                    env_get(&d, "demo").unwrap(),
                    values,
                    "{case}: 替换不动保存的值"
                );
                fs::remove_dir_all(root).unwrap();
            }
        }
    }
}

const REMOVE_POINTS: [&str; 6] = [
    "remove.journal",
    "remove.old",
    "remove.commit",
    "remove.env",
    "remove.delete",
    "remove.unjournal",
];

#[test]
fn uninstall_recovers_from_every_failure_and_crash_point() {
    let values = std::collections::BTreeMap::from([("K".to_owned(), "v".to_owned())]);
    let v1 = versioned_zip("1.0.0");
    for (i, point) in REMOVE_POINTS.into_iter().enumerate() {
        for fault in [Fault::Fail, Fault::Crash] {
            for settle in [Settle::Reconcile, Settle::Retry] {
                let case = format!("{point} {fault:?} {settle:?}");
                let (root, d) = dirs(&format!("remove-{i}-{fault:?}-{settle:?}"));
                install(&d, "mcp", "demo", "1.0.0", &mcp_located(&v1), &v1).unwrap();
                env_set(&d, "demo", &values).unwrap();
                let (fail, crash) = match fault {
                    Fault::Fail => (vec![point], None),
                    Fault::Crash => (vec![], Some(point)),
                };
                let result = faulted(&fail, crash, || uninstall(&d, "mcp", "demo"));
                // 改名之前失败或崩溃：卸载没有发生；改名之后的失败只是清理没完成（删旧目录失败不算失败）
                let kept = i < 2;
                match (fault, &result) {
                    (Fault::Crash, r) => assert!(r.is_none(), "{case}"),
                    (Fault::Fail, Some(r)) => {
                        assert_eq!(r.is_ok(), point == "remove.delete", "{case}")
                    }
                    (Fault::Fail, None) => panic!("{case}: 不该崩溃"),
                }
                if kept && fault == Fault::Fail {
                    assert_eq!(
                        settled_version(&d, "demo").as_deref(),
                        Some("1.0.0"),
                        "{case}"
                    );
                    assert_eq!(env_get(&d, "demo").unwrap(), values, "{case}");
                }
                // 正式目录移走之前中断：整个没发生（安装与值都在）；移走之后：往前滚到整个完成（目录与值都没了）
                let gone = !kept;
                if settle == Settle::Reconcile {
                    reconcile(&d);
                    let version = settled_version(&d, "demo");
                    assert_eq!(version.is_none(), gone, "{case}");
                    assert_eq!(env_get(&d, "demo").unwrap().is_empty(), gone, "{case}");
                    assert_eq!(
                        reconcile(&d),
                        super::mcp::Reconciled::default(),
                        "{case} 幂等"
                    );
                }
                // 重试卸载总能成功、幂等
                uninstall(&d, "mcp", "demo").unwrap();
                uninstall(&d, "mcp", "demo").unwrap();
                assert_eq!(settled_version(&d, "demo"), None, "{case}");
                assert!(env_get(&d, "demo").unwrap().is_empty(), "{case}");
                fs::remove_dir_all(root).unwrap();
            }
        }
    }
}

#[test]
fn uninstall_whose_rename_and_unjournal_both_fail_is_treated_as_never_started() {
    let (root, d) = dirs("uninstall-double");
    let values = std::collections::BTreeMap::from([("K".to_owned(), "v".to_owned())]);
    let v1 = versioned_zip("1.0.0");
    install(&d, "mcp", "demo", "1.0.0", &mcp_located(&v1), &v1).unwrap();
    env_set(&d, "demo", &values).unwrap();
    let r = faulted(&["remove.old", "remove.unjournal"], None, || {
        uninstall(&d, "mcp", "demo")
    });
    assert!(r.unwrap().is_err());
    assert!(journal(&d, "demo").exists(), "记录没撤掉");
    // 之后收尾不会在文件解除占用后悄悄卸载（前端已放回 mcp.json 条目）
    let done = reconcile(&d);
    assert_eq!(done.restored, 1);
    assert_eq!(settled_version(&d, "demo").as_deref(), Some("1.0.0"));
    assert_eq!(env_get(&d, "demo").unwrap(), values);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn env_check_validates_without_writing() {
    let (root, d) = dirs("env-check");
    let small = std::collections::BTreeMap::from([("K".to_owned(), "v".to_owned())]);
    env_set(&d, "keep", &small).unwrap();
    let before = fs::read(d.cache.join("env.json")).unwrap();
    super::mcp::env_check(&d, "demo", &small).unwrap();
    assert_eq!(
        fs::read(d.cache.join("env.json")).unwrap(),
        before,
        "只校验不写"
    );
    let long = std::collections::BTreeMap::from([("K".to_owned(), "x".repeat(32 * 1024 + 1))]);
    assert!(super::mcp::env_check(&d, "demo", &long).is_err());
    // 单个值合法、整个文件会超过上限：同样在换文件之前就能发现
    let big: std::collections::BTreeMap<_, _> = (0..22)
        .map(|i| (format!("K{i}"), "\u{1}".repeat(32 * 1024)))
        .collect();
    let err = super::mcp::env_check(&d, "big", &big).unwrap_err();
    assert!(err.to_string().contains("4 MiB"), "{err}");
    assert_eq!(fs::read(d.cache.join("env.json")).unwrap(), before);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn uninstall_restores_a_pending_replacement_before_removing_it() {
    let (root, d) = dirs("uninstall-pending");
    let values = std::collections::BTreeMap::from([("K".to_owned(), "v".to_owned())]);
    let (v1, v2) = (versioned_zip("1.0.0"), versioned_zip("2.0.0"));
    install(&d, "mcp", "demo", "1.0.0", &mcp_located(&v1), &v1).unwrap();
    env_set(&d, "demo", &values).unwrap();
    // 新版本没就位、旧版本也没改回：正式目录不在，只有记下的待恢复旧版本
    let r = faulted(&["replace.new", "replace.restore"], None, || {
        install(&d, "mcp", "demo", "2.0.0", &mcp_located(&v2), &v2)
    });
    assert!(r.unwrap().is_err());
    assert!(!d.mcp.join("demo").exists() && journal(&d, "demo").exists());
    // 还是改不回：卸载报错，值与记录都原样保留（不会清了值、之后又被对账恢复成没有值的安装）
    let r = faulted(&["replace.restore"], None, || uninstall(&d, "mcp", "demo"));
    assert!(r.unwrap().is_err());
    assert_eq!(env_get(&d, "demo").unwrap(), values);
    assert!(journal(&d, "demo").exists());
    // 改得回：先恢复旧版本，再按正常卸载删掉它与值；之后对账没有可恢复的
    uninstall(&d, "mcp", "demo").unwrap();
    assert_eq!(settled_version(&d, "demo"), None);
    assert!(env_get(&d, "demo").unwrap().is_empty());
    assert_eq!(reconcile(&d), super::mcp::Reconciled::default());
    assert!(!d.mcp.join("demo").exists());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn config_mark_and_previous_dirs_follow_the_mcp_json_state() {
    let (root, d) = dirs("config-mark");
    let (v1, v2) = (versioned_zip("1.0.0"), versioned_zip("2.0.0"));
    let target = d.mcp.join("demo");
    let first = install(&d, "mcp", "demo", "1.0.0", &mcp_located(&v1), &v1).unwrap();
    assert!(first.record.config_pending, "装好文件时配置还没写");
    assert!(first.record.previous_dirs.is_empty());
    assert!(
        config_mark(&d, "demo", "other-install", false).is_err(),
        "安装已变化"
    );
    let id1 = first.record.install_id.clone();
    assert!(!id1.is_empty());
    assert!(config_mark(&d, "demo", "", false).is_err());
    assert!(
        faulted(&["config.write"], None, || config_mark(
            &d, "demo", &id1, false
        ))
        .unwrap()
        .is_err()
    );
    assert!(read_record(&target).unwrap().config_pending, "写不成时原样");
    let done = config_mark(&d, "demo", &id1, false).unwrap();
    assert!(!done.record.config_pending && !read_record(&target).unwrap().config_pending);
    // 模拟数据随 App 迁移：记录里的安装时目录还是旧位置
    let old_home = "C:\\Old\\data\\users\\S-1\\mcp\\demo".to_owned();
    let mut record = read_record(&target).unwrap();
    record.installed_dir = Some(old_home.clone());
    fs::write(
        target.join(INSTALL_FILE),
        serde_json::to_vec(&record).unwrap(),
    )
    .unwrap();
    // 迁移后的第一次更新：旧位置随新记录落盘，配置写好之前一直认得旧条目（多次没写成的更新也一直带着）
    let up = install(&d, "mcp", "demo", "2.0.0", &mcp_located(&v2), &v2).unwrap();
    assert_eq!(up.record.previous_dirs, vec![old_home.clone()]);
    assert_eq!(
        up.record.installed_dir.as_deref(),
        Some(target.to_string_lossy().as_ref())
    );
    let again = install(&d, "mcp", "demo", "2.0.0", &mcp_located(&v2), &v2).unwrap();
    // 同一个包重装一次：编号不同，前一次安装发起的确认不能清掉这次的待写标记
    assert_eq!(again.record.sha256, up.record.sha256);
    assert_ne!(again.record.install_id, up.record.install_id);
    assert!(config_mark(&d, "demo", &up.record.install_id, false).is_err());
    assert_eq!(again.record.previous_dirs, vec![old_home]);
    assert!(again.record.config_pending);
    let json = serde_json::to_value(&again).unwrap();
    assert_eq!(json["configPending"], true);
    assert!(json["previousDirs"].is_array());
    // 配置写好：旧位置不再需要
    let done = config_mark(&d, "demo", &again.record.install_id, false).unwrap();
    assert!(done.record.previous_dirs.is_empty());
    let json = serde_json::to_value(&done).unwrap();
    assert!(json.get("configPending").is_none() && json.get("previousDirs").is_none());
    // 开始改写（保存值）时可以重新标记为待写，并记下只差 env；装好文件后的待写不是只差 env
    assert!(!again.record.config_env_only);
    let saving = config_mark(&d, "demo", &done.record.install_id, true).unwrap();
    assert!(saving.record.config_pending && saving.record.config_env_only);
    let cleared = config_mark(&d, "demo", &done.record.install_id, false).unwrap();
    assert!(!cleared.record.config_pending && !cleared.record.config_env_only);
    assert!(config_mark(&d, "nope", &done.record.install_id, false).is_err());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn reserved_mcp_record_never_overwrites_package_data_or_the_previous_install() {
    let (root, d) = dirs("reserved-record");
    let ok = mcp_zip(&[("data/install.json", b"mine")]);
    let first = install(&d, "mcp", "demo", "1.0.0", &mcp_located(&ok), &ok).unwrap();
    for path in ["install.json", "INSTALL.JSON", "Install.Json/child"] {
        let bad = mcp_zip(&[(path, b"mine")]);
        let err = install(&d, "mcp", "demo", "2.0.0", &mcp_located(&bad), &bad).unwrap_err();
        assert!(err.to_string().contains("install.json 为安装记录保留"));
        assert_eq!(read_record(&d.mcp.join("demo")).unwrap(), first.record);
        assert_eq!(
            fs::read(d.mcp.join("demo/data/install.json")).unwrap(),
            b"mine"
        );
    }
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn reconcile_only_deletes_leftovers_it_owns_and_keeps_unreadable_records() {
    let (root, d) = dirs("reconcile-leftovers");
    let v1 = versioned_zip("1.0.0");
    // 没有操作记录的旧目录是处理完没删干净的：删除，从不恢复（即使正式目录不在）
    write_record(&d.mcp.join(".gone.old-1"), "mcp", "gone");
    fs::create_dir_all(d.mcp.join(".gone.old-1/server")).unwrap();
    install(&d, "mcp", "keep", "1.0.0", &mcp_located(&v1), &v1).unwrap();
    write_record(&d.mcp.join(".keep.old-2"), "mcp", "keep");
    write_record(&d.skills.join(".s.old-3"), "skill", "s");
    // 不是我们的：没有记录、名字不对、类别不对
    fs::create_dir_all(d.mcp.join(".notes.old-archive/x")).unwrap();
    fs::create_dir_all(d.mcp.join(".git")).unwrap();
    write_record(&d.mcp.join(".other.old-4"), "mcp", "different");
    write_record(&d.skills.join(".kind.old-5"), "mcp", "kind");
    fs::create_dir_all(d.tmp.join("market-stage/1-a-0/root")).unwrap();
    // 损坏的操作记录：不猜，相关目录不动，同名操作报错
    write_record(&d.mcp.join(".bad.old-6"), "mcp", "bad");
    fs::create_dir_all(d.cache.join("ops")).unwrap();
    fs::write(journal(&d, "bad"), "{").unwrap();
    let done = reconcile(&d);
    assert_eq!((done.restored, done.finished, done.cleaned), (0, 0, 4));
    assert!(!d.mcp.join("gone").exists() && !d.mcp.join(".gone.old-1").exists());
    assert!(!d.mcp.join(".keep.old-2").exists() && !d.skills.join(".s.old-3").exists());
    assert_eq!(settled_version(&d, "keep").as_deref(), Some("1.0.0"));
    for kept in [".notes.old-archive/x", ".git", ".other.old-4", ".bad.old-6"] {
        assert!(d.mcp.join(kept).exists(), "{kept}");
    }
    assert!(d.skills.join(".kind.old-5").exists());
    assert_eq!(fs::read_dir(d.tmp.join("market-stage")).unwrap().count(), 0);
    let err = install(&d, "mcp", "bad", "1.0.0", &mcp_located(&v1), &v1)
        .unwrap_err()
        .to_string();
    assert!(err.contains("暂勿删除"), "{err}");
    assert!(!err.contains("请删除该文件后重试"), "{err}");
    assert!(uninstall(&d, "mcp", "bad").is_err());
    assert!(d.mcp.join(".bad.old-6").exists(), "损坏日志期间保留旧目录");
    assert_eq!(reconcile(&d), super::mcp::Reconciled::default());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn recovery_preserves_unverified_directories_and_env() {
    for op in ["replace", "remove"] {
        let (root, d) = dirs("recover-owner");
        let zip = versioned_zip("1.0.0");
        let install_demo = || install(&d, "mcp", "demo", "1.0.0", &mcp_located(&zip), &zip);
        install_demo().unwrap();
        let values = std::collections::BTreeMap::from([("K".into(), "keep".into())]);
        env_set(&d, "demo", &values).unwrap();
        if op == "replace" {
            assert!(faulted(&[], Some("replace.new"), install_demo).is_none());
        } else {
            assert!(faulted(&[], Some("remove.env"), || uninstall(&d, "mcp", "demo")).is_none());
        }
        let old = old_dirs(&d, "demo").pop().unwrap();
        let log = journal(&d, "demo");
        let raw = fs::read(&log).unwrap();
        let mut bad: Value = serde_json::from_slice(&raw).unwrap();
        bad["id"] = Value::from("invalid");
        fs::write(&log, bad.to_string()).unwrap();
        assert!(super::install::recover(&d, "mcp", "demo").is_err());
        assert!(log.is_file() && old.is_dir());
        fs::write(&log, raw).unwrap();
        // 即使同名同类别，也不能认领另一份安装记录。
        write_record(&old, "mcp", "demo");
        fs::write(old.join("mine.txt"), b"keep").unwrap();
        assert!(super::install::recover(&d, "mcp", "demo").is_err());
        reconcile(&d);
        assert!(log.is_file() && !d.mcp.join("demo").exists());
        assert_eq!(fs::read(old.join("mine.txt")).unwrap(), b"keep");
        assert_eq!(env_get(&d, "demo").unwrap(), values);
        fs::remove_dir_all(root).unwrap();
    }
}

#[test]
fn uninstall_recovery_clears_env_even_if_user_recreated_target_dir() {
    let (root, d) = dirs("uninstall-user-recreated");
    let values = std::collections::BTreeMap::from([("K".to_owned(), "v".to_owned())]);
    let v1 = versioned_zip("1.0.0");
    install(&d, "mcp", "demo", "1.0.0", &mcp_located(&v1), &v1).unwrap();
    env_set(&d, "demo", &values).unwrap();
    // 目录已改名到 .demo.old-*，清值前崩溃
    let r = faulted(&[], Some("remove.env"), || uninstall(&d, "mcp", "demo"));
    assert!(r.is_none());
    assert_eq!(old_dirs(&d, "demo").len(), 1);
    assert!(!d.mcp.join("demo").exists());
    // 用户在原路径新建了自己的目录
    fs::create_dir_all(d.mcp.join("demo")).unwrap();
    fs::write(d.mcp.join("demo/mine.txt"), b"keep").unwrap();
    let done = reconcile(&d);
    assert_eq!(done.finished, 1);
    assert!(!journal(&d, "demo").exists());
    assert!(old_dirs(&d, "demo").is_empty());
    assert!(
        env_get(&d, "demo").unwrap().is_empty(),
        "原安装的保存值应被清除"
    );
    assert_eq!(
        fs::read(d.mcp.join("demo/mine.txt")).unwrap(),
        b"keep",
        "用户新建的目录原样保留"
    );
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn skill_uninstall_retry_returns_ok_when_finishing_pending_remove() {
    let (root, d) = dirs("skill-uninstall-retry");
    let zip = skill_zip("---\nname: demo\ndescription: d\n---\n");
    let pkg = pkg_of(&zip);
    install_skill(&d, "demo", "1.0.0", &pkg, &zip).unwrap();
    // 技能已移走并删掉旧目录，但删操作记录失败
    let err = faulted(&["remove.unjournal"], None, || {
        uninstall(&d, "skill", "demo")
    })
    .unwrap()
    .unwrap_err();
    assert!(err.to_string().contains("清理没有完成"), "{err}");
    // 重试完成收尾：返回成功而不是“没有安装”
    uninstall(&d, "skill", "demo").unwrap();
    assert!(!d.skills.join("demo").exists());
    assert!(!d.cache.join("ops/skill-demo.json").exists());
    // 没有待收尾卸载且确实未安装时，仍返回“没有安装”
    let again = uninstall(&d, "skill", "demo").unwrap_err();
    assert!(again.to_string().contains("没有安装"), "{again}");
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn uninstall_retry_confirms_completion_even_if_user_recreated_dir_after_old_was_deleted() {
    let (root, d) = dirs("uninstall-recreated-after-delete");
    let zip = skill_zip("---\nname: demo\ndescription: d\n---\n");
    let pkg = pkg_of(&zip);
    install_skill(&d, "demo", "1.0.0", &pkg, &zip).unwrap();
    // 原安装移走并删掉了旧目录，但删除操作记录失败
    let err = faulted(&["remove.unjournal"], None, || {
        uninstall(&d, "skill", "demo")
    })
    .unwrap()
    .unwrap_err();
    assert!(err.to_string().contains("清理没有完成"), "{err}");
    // 重试前用户在原路径新建了自己的目录（不含 install.json）
    fs::create_dir_all(d.skills.join("demo")).unwrap();
    fs::write(d.skills.join("demo/mine.txt"), b"keep").unwrap();
    // 重试依据 committed 确认原卸载已完成：返回成功、删掉操作记录，并保留用户新建目录
    uninstall(&d, "skill", "demo").unwrap();
    assert!(!d.cache.join("ops/skill-demo.json").exists());
    assert_eq!(fs::read(d.skills.join("demo/mine.txt")).unwrap(), b"keep");
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn uninstall_missing_mcp_clears_env_case_insensitively() {
    let (root, d) = dirs("missing-case-env");
    let values = std::collections::BTreeMap::from([("KEY".to_owned(), "secret".to_owned())]);
    env_set(&d, "demo", &values).unwrap();
    // 缺失目录卸载时即便传入不同大小写的目录拼写（Windows 场景），也能清掉 env.json 里的原键
    uninstall(&d, "mcp", "DEMO").unwrap();
    assert!(env_get(&d, "demo").unwrap().is_empty());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn replacement_keeps_the_old_version_when_the_new_dir_cannot_be_claimed() {
    let (root, d) = dirs("replace-unclaimed");
    let v1 = versioned_zip("1.0.0");
    install(&d, "mcp", "demo", "1.0.0", &mcp_located(&v1), &v1).unwrap();
    // 替换中断（旧目录已移走）后，正式路径上出现了没有安装记录的目录：新版本未必就位，保留可恢复的旧版本
    let r = faulted(&[], Some("replace.new"), || {
        install(&d, "mcp", "demo", "1.0.0", &mcp_located(&v1), &v1)
    });
    assert!(r.is_none());
    fs::create_dir_all(d.mcp.join("demo")).unwrap();
    let done = reconcile(&d);
    assert_eq!((done.restored, done.finished), (0, 0));
    assert_eq!(old_dirs(&d, "demo").len(), 1);
    assert!(journal(&d, "demo").exists());
    assert!(uninstall(&d, "mcp", "demo").is_err(), "归属说不清时不卸载");
    // 用户移走那个目录后，对账恢复旧版本
    fs::remove_dir(d.mcp.join("demo")).unwrap();
    assert_eq!(reconcile(&d).restored, 1);
    assert_eq!(settled_version(&d, "demo").as_deref(), Some("1.0.0"));
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn lists_mcp_json_servers_whose_install_dir_is_gone() {
    let (root, d) = dirs("orphans");
    let zip = mcp_zip(&[]);
    install(&d, "mcp", "demo", "1.0.0", &mcp_located(&zip), &zip).unwrap();
    let arg = |name: &str| {
        let mut p = d.mcp.join(name);
        p.push("server");
        p.push("index.mjs");
        p.to_string_lossy().into_owned()
    };
    let text = serde_json::json!({ "mcpServers": {
        "demo": { "command": "node", "args": [arg("demo")] },
        "Gone": { "command": "node", "args": [arg("Gone")] },
        "mine": { "command": "npx", "args": ["-y", "pkg"] },
        "http": { "url": "https://x.example/mcp" },
        "remote": { "url": "https://x.example/mcp", "args": [arg("remote")] },
        "typed": { "type": "sse", "args": [arg("typed")] },
        "root": { "command": "node", "args": [d.mcp.to_string_lossy()] },
        "dotted": { "command": "node", "args": [format!("{}/../Other/x.mjs", d.mcp.join("Dot").to_string_lossy())] } } })
    .to_string();
    let found = servers_in_mcp_root(&text, &d.mcp);
    assert_eq!(
        found,
        vec![
            ("Gone".to_owned(), "Gone".to_owned()),
            ("demo".to_owned(), "demo".to_owned())
        ]
    );
    assert!(servers_in_mcp_root("{", &d.mcp).is_empty());
    fs::create_dir_all(&d.core).unwrap();
    fs::write(d.core.join("mcp.json"), &text).unwrap();
    let lost = orphans(&d);
    assert_eq!(lost.len(), 1);
    assert_eq!(lost[0].record.name, "Gone");
    assert_eq!(lost[0].record.server.as_deref(), Some("Gone"));
    assert!(lost[0].missing && lost[0].broken);
    let all = installed(&d);
    assert_eq!(
        all.iter()
            .map(|e| (e.record.name.as_str(), e.missing))
            .collect::<Vec<_>>(),
        vec![("Gone", true), ("demo", false)]
    );
    let json = serde_json::to_value(&all[1]).unwrap();
    assert!(json.get("missing").is_none() && json["server"] == "demo");
    // 目录在却没有安装记录（用户自己放的）：不算丢失的市场安装
    fs::create_dir_all(d.mcp.join("mine2/server")).unwrap();
    let own = serde_json::json!({ "mcpServers": {
        "mine2": { "command": "node", "args": [arg("mine2")] } } });
    fs::write(d.core.join("mcp.json"), own.to_string()).unwrap();
    assert_eq!(servers_in_mcp_root(&own.to_string(), &d.mcp).len(), 1);
    assert!(orphans(&d).is_empty());
    let _: InstallRecord = serde_json::from_value(serde_json::json!({
        "kind": "skill", "name": "a", "version": "1.0.0", "sha256": "", "installedAt": 1, "source": "official"
    }))
    .unwrap();
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn installs_channel_plugin_and_detects_missing_entry() {
    let (root, d) = dirs("channel-plugin");
    let zip = ZipBuilder::new()
        .entry("channel/index.js", b"console.log('ok');", false, 0, None)
        .finish();
    let sha = crate::updater::sha256_hex(&zip);
    let idx = serde_json::json!({
        "entries": [{
            "name": "weixin",
            "kind": "plugin",
            "versions": [{
                "version": "1.0.0",
                "package": {
                    "file": "plugin-weixin-1.0.0.zip",
                    "size": zip.len(),
                    "sha256": sha,
                },
                "channel": {
                    "runtime": "node",
                    "entry": "channel/index.js",
                    "auth": "qr",
                }
            }]
        }]
    });
    let loc = find_package(
        idx.to_string().as_bytes(),
        "plugin",
        "weixin",
        "1.0.0",
        "x64",
    )
    .unwrap();
    assert!(loc.channel.is_some());

    let cfg = crate::core_config::ModelConfigState::new(
        d.core.clone(),
        root.join("vault"),
        &root.join("app"),
    );
    let entry = install_plugin(&d, &cfg, "weixin", "1.0.0", &loc, &zip).unwrap();
    assert!(!entry.broken);
    assert_eq!(entry.enabled, Some(true));
    assert_eq!(
        entry.record.channel.as_ref().map(|c| c.entry.as_str()),
        Some("channel/index.js")
    );

    // 删掉入口文件后应标记为 broken
    fs::remove_file(d.plugins.join("weixin/channel/index.js")).unwrap();
    let list = installed(&d);
    let wx = list.iter().find(|e| e.record.name == "weixin").unwrap();
    assert!(wx.broken);
    fs::remove_dir_all(root).unwrap();
}

fn channel_index(versions: &[&str], zip: &[u8]) -> Vec<u8> {
    let sha = crate::updater::sha256_hex(zip);
    let versions: Vec<_> = versions
        .iter()
        .map(|v| {
            serde_json::json!({
                "version": v,
                "package": { "file": format!("plugin-weixin-{v}.zip"), "size": zip.len(), "sha256": sha },
                "channel": { "runtime": "node", "entry": "channel/index.js", "auth": "qr" }
            })
        })
        .collect();
    serde_json::to_vec(&serde_json::json!({
        "entries": [{ "name": "weixin", "kind": "plugin", "versions": versions }]
    }))
    .unwrap()
}

#[test]
fn parse_channel_rejects_unsupported_declarations() {
    let ok = serde_json::json!({ "runtime": "node", "entry": "channel/index.js", "auth": "qr" });
    assert!(super::connector::parse_channel(&ok).is_ok());
    let nested =
        serde_json::json!({ "runtime": "node", "entry": "channel/dist/main.js", "auth": "qr" });
    assert!(super::connector::parse_channel(&nested).is_ok());
    for (runtime, entry, auth) in [
        ("python", "channel/index.js", "qr"),
        ("node", "../channel/index.js", "qr"),
        ("node", "channel/../../x.js", "qr"),
        ("node", "/abs/channel/index.js", "qr"),
        ("node", "channel/.hidden.js", "qr"),
        ("node", "channel/.dir/index.js", "qr"),
        ("node", "server/index.js", "qr"),
        ("node", "channel/index.mjs", "qr"),
        ("node", "channel/a/b/index.js", "qr"),
        ("node", "channel/index.js", "password"),
    ] {
        let raw = serde_json::json!({ "runtime": runtime, "entry": entry, "auth": auth });
        let err = super::connector::parse_channel(&raw).unwrap_err();
        assert_eq!(err.code(), Some("unsupported"), "{runtime} {entry} {auth}");
    }

    // mcp 与 channel 同时声明：拒绝
    let zip = ZipBuilder::new()
        .entry("channel/index.js", b"1", false, 0, None)
        .finish();
    let both = serde_json::json!({
        "entries": [{ "name": "weixin", "kind": "plugin", "versions": [{
            "version": "1.0.0",
            "package": { "file": "plugin-weixin-1.0.0.zip", "size": zip.len(), "sha256": crate::updater::sha256_hex(&zip) },
            "mcp": {
                "transport": "http",
                "url": "https://mcp.example.com/mcp",
                "auth": "apiKey",
                "headers": { "Authorization": { "required": true, "secret": true } }
            },
            "channel": { "runtime": "node", "entry": "channel/index.js", "auth": "qr" }
        }] }]
    });
    let err = find_package(
        &serde_json::to_vec(&both).unwrap(),
        "plugin",
        "weixin",
        "1.0.0",
        "x64",
    )
    .unwrap_err();
    assert!(
        matches!(&err, MarketError::Unsupported(m) if m.contains("同时声明")),
        "{err}"
    );
}

/// 升级渠道插件：钩子在替换目录前断开连接；替换失败时旧版本恢复且仍可用，应恢复连接；
/// 没断开过时失败不需要恢复；成功后按新版本启用状态恢复。
#[test]
fn channel_install_hook_disconnects_and_resume_decision() {
    let (root, d) = dirs("channel-hook");
    let zip = ZipBuilder::new()
        .entry("channel/index.js", b"console.log('ok');", false, 0, None)
        .finish();
    let idx = channel_index(&["1.0.0", "1.1.0"], &zip);
    let cfg = crate::core_config::ModelConfigState::new(
        d.core.clone(),
        root.join("vault"),
        &root.join("app"),
    );
    let v1 = find_package(&idx, "plugin", "weixin", "1.0.0", "x64").unwrap();
    let first = install_plugin(&d, &cfg, "weixin", "1.0.0", &v1, &zip);
    assert!(plugin::channel_should_resume(&d, "weixin", &first, false));

    // 替换新目录失败：钩子已调用，旧版本恢复，仍应恢复连接
    let v2 = find_package(&idx, "plugin", "weixin", "1.1.0", "x64").unwrap();
    let mut hooked = 0;
    let failed = faulted(&["replace.new"], None, || {
        plugin::install_plugin_with_hook(&d, &cfg, "weixin", "1.1.0", &v2, &zip, || hooked += 1)
    })
    .unwrap();
    assert!(failed.is_err());
    assert_eq!(hooked, 1);
    let still = installed(&d);
    let wx = still.iter().find(|e| e.record.name == "weixin").unwrap();
    assert_eq!(wx.record.version, "1.0.0");
    assert!(plugin::channel_should_resume(&d, "weixin", &failed, true));
    assert!(!plugin::channel_should_resume(&d, "weixin", &failed, false));

    // 升级成功：按新版本状态恢复；停用后不恢复
    let ok = plugin::install_plugin_with_hook(&d, &cfg, "weixin", "1.1.0", &v2, &zip, || {});
    assert!(plugin::channel_should_resume(&d, "weixin", &ok, true));
    let disabled = plugin::set_enabled(&d, &cfg, "weixin", false).unwrap();
    assert!(!plugin::channel_should_resume(
        &d,
        "weixin",
        &Ok(disabled),
        true
    ));
    let failed_disabled: Result<InstalledEntry, MarketError> =
        Err(MarketError::Unsupported("x".into()));
    assert!(!plugin::channel_should_resume(
        &d,
        "weixin",
        &failed_disabled,
        true
    ));
    fs::remove_dir_all(root).unwrap();
}
