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
        format!("{MARKET_BASE_URL}/index.json")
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
        uninstall(&d, "plugin", "demo").unwrap_err().code(),
        Some("unsupported")
    );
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
        runtime: None,
        entry: None,
        server: None,
        installed_dir: None,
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
fn reconcile_restores_interrupted_replacement_and_cleans_leftovers() {
    let (root, d) = dirs("reconcile");
    let zip = mcp_zip(&[]);
    install(&d, "mcp", "demo", "1.0.0", &mcp_located(&zip), &zip).unwrap();
    // 模拟替换中断：旧版本已改名、新版本没就位
    fs::rename(d.mcp.join("demo"), d.mcp.join(".demo.replaced-123")).unwrap();
    // 替换后没删掉的旧版本、卸载中断（删到一半，只剩记录）的目录、暂存
    install(&d, "mcp", "keep", "1.0.0", &mcp_located(&zip), &zip).unwrap();
    write_record(&d.mcp.join(".keep.replaced-9"), "mcp", "keep");
    write_record(&d.skills.join(".gone.removed-1"), "skill", "gone");
    fs::create_dir_all(d.skills.join(".gone.removed-1/x")).unwrap();
    write_record(&d.skills.join(".half.removed-2"), "skill", "half");
    fs::create_dir_all(d.tmp.join("market-stage/1-a-0/root")).unwrap();
    // 不是我们的命名、或同名却没有匹配的安装记录（用户自己的目录）：不碰
    fs::create_dir_all(d.mcp.join(".git")).unwrap();
    fs::create_dir_all(d.mcp.join(".notes.removed-archive/old")).unwrap();
    fs::create_dir_all(d.skills.join(".notes.replaced-1")).unwrap();
    write_record(&d.mcp.join(".other.removed-3"), "mcp", "different");
    write_record(&d.skills.join(".kind.removed-4"), "mcp", "kind");
    let done = reconcile(&d);
    assert_eq!(done.restored, 1);
    assert_eq!(done.cleaned, 4);
    assert!(read_record(&d.mcp.join("demo")).is_some());
    assert!(read_record(&d.mcp.join("keep")).is_some());
    assert!(!d.mcp.join(".keep.replaced-9").exists());
    assert!(!d.skills.join(".gone.removed-1").exists());
    assert!(!d.skills.join(".half.removed-2").exists());
    assert!(d.mcp.join(".git").exists());
    assert!(d.mcp.join(".notes.removed-archive/old").exists());
    assert!(d.skills.join(".notes.replaced-1").exists());
    assert!(
        !d.skills.join("notes").exists(),
        "没有记录的目录不当作旧版本恢复"
    );
    assert!(d.mcp.join(".other.removed-3").exists());
    assert!(d.skills.join(".kind.removed-4").exists());
    assert_eq!(fs::read_dir(d.tmp.join("market-stage")).unwrap().count(), 0);
    assert_eq!(reconcile(&d), super::mcp::Reconciled::default());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn reconcile_finishes_an_interrupted_mcp_uninstall() {
    let (root, d) = dirs("reconcile-uninstall");
    let zip = mcp_zip(&[]);
    let values = std::collections::BTreeMap::from([("K".to_owned(), "v".to_owned())]);
    for name in ["demo", "again", "other"] {
        install(&d, "mcp", name, "1.0.0", &mcp_located(&zip), &zip).unwrap();
        env_set(&d, name, &values).unwrap();
    }
    // 卸载改名之后、清 env.json 之前中断
    fs::rename(d.mcp.join("demo"), d.mcp.join(".demo.removed-5")).unwrap();
    // 卸载中断后又重新安装了同名条目：env.json 里是新安装的值，不清
    write_record(&d.mcp.join(".again.removed-3"), "mcp", "again");
    let done = reconcile(&d);
    assert_eq!(done.cleaned, 2);
    assert!(env_get(&d, "demo").unwrap().is_empty());
    assert!(!d.mcp.join(".demo.removed-5").exists());
    assert_eq!(env_get(&d, "again").unwrap(), values);
    assert!(read_record(&d.mcp.join("again")).is_some());
    assert_eq!(env_get(&d, "other").unwrap(), values);

    // 清 env.json 失败时卸载报错，改名后的目录（带记录）留着；对账在能写入后补清，再删目录
    fs::write(d.cache.join("env.json"), "not json").unwrap();
    assert!(uninstall(&d, "mcp", "other").is_err());
    assert!(!d.mcp.join("other").exists());
    assert_eq!(reconcile(&d).cleaned, 0, "清不掉值时不删目录，下次启动再试");
    let leftover = fs::read_dir(&d.mcp)
        .unwrap()
        .flatten()
        .find(|e| {
            e.file_name()
                .to_string_lossy()
                .starts_with(".other.removed-")
        })
        .expect("改名后的目录还在")
        .path();
    let restored = std::collections::BTreeMap::from([("other".to_owned(), values.clone())]);
    fs::write(
        d.cache.join("env.json"),
        serde_json::to_vec(&restored).unwrap(),
    )
    .unwrap();
    assert_eq!(reconcile(&d).cleaned, 1);
    assert!(!leftover.exists());
    assert!(env_get(&d, "other").unwrap().is_empty());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn reconcile_restores_before_clearing_and_never_restores_discarded_versions() {
    let (root, d) = dirs("reconcile-order");
    let values = std::collections::BTreeMap::from([("K".to_owned(), "v".to_owned())]);
    env_set(&d, "demo", &values).unwrap();
    // 早先的卸载残留，之后重新安装并在升级改名时中断：正式目录不在，只有待恢复的旧版本
    write_record(&d.mcp.join(".demo.removed-1"), "mcp", "demo");
    write_record(&d.mcp.join(".demo.replaced-2"), "mcp", "demo");
    // 已被新版本取代、没删完的旧版本：即使正式目录不在也不恢复
    write_record(&d.mcp.join(".old.discarded-3"), "mcp", "old");
    let done = reconcile(&d);
    assert_eq!(done.restored, 1);
    assert_eq!(done.cleaned, 2);
    assert!(read_record(&d.mcp.join("demo")).is_some());
    assert_eq!(
        env_get(&d, "demo").unwrap(),
        values,
        "恢复的安装保留保存的值"
    );
    assert!(!d.mcp.join("old").exists());
    assert!(!d.mcp.join(".old.discarded-3").exists());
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

/// 本线程内让目标文件名含这些片段的改名、写标记失败（注入的错误，与进程权限无关）。
fn failing<T>(marks: &[&'static str], f: impl FnOnce() -> T) -> T {
    super::fault::FAIL.with(|v| *v.borrow_mut() = marks.to_vec());
    let out = f();
    super::fault::FAIL.with(|v| v.borrow_mut().clear());
    out
}

#[test]
fn uninstall_keeps_install_and_env_when_the_rename_fails() {
    let (root, d) = dirs("uninstall-busy");
    let zip = mcp_zip(&[]);
    install(&d, "mcp", "demo", "1.0.0", &mcp_located(&zip), &zip).unwrap();
    let values = std::collections::BTreeMap::from([("K".to_owned(), "v".to_owned())]);
    env_set(&d, "demo", &values).unwrap();
    let result = failing(&[REMOVED_MARK], || uninstall(&d, "mcp", "demo"));
    assert!(result.is_err());
    assert!(read_record(&d.mcp.join("demo")).is_some());
    assert_eq!(env_get(&d, "demo").unwrap(), values);
    fs::remove_dir_all(root).unwrap();
}

fn leftovers(dir: &Path, prefix: &str) -> Vec<PathBuf> {
    fs::read_dir(dir)
        .unwrap()
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().starts_with(prefix))
        .map(|e| e.path())
        .collect()
}

#[test]
fn replacement_marks_the_old_version_before_deleting_it() {
    let (root, d) = dirs("discard-mark");
    let zip = mcp_zip(&[]);
    install(&d, "mcp", "demo", "1.0.0", &mcp_located(&zip), &zip).unwrap();
    // 改不成 .discarded- 名字：写标记文件后照常删除
    failing(&[DISCARDED_MARK], || {
        install(&d, "mcp", "demo", "1.1.0", &mcp_located(&zip), &zip).unwrap()
    });
    assert_eq!(read_record(&d.mcp.join("demo")).unwrap().version, "1.1.0");
    assert!(leftovers(&d.mcp, ".demo.").is_empty());

    // 改名与写标记都失败：一个文件都不删，旧版本整个留着；对账看到新版本已就位，先标记再删，不恢复
    failing(&[DISCARDED_MARK, DISCARDED_FILE], || {
        install(&d, "mcp", "demo", "1.2.0", &mcp_located(&zip), &zip).unwrap()
    });
    let kept = leftovers(&d.mcp, ".demo.replaced-");
    assert_eq!(kept.len(), 1);
    assert!(
        kept[0].join("server/index.mjs").is_file(),
        "标记失败时不开始删除"
    );
    assert_eq!(
        failing(&[DISCARDED_MARK, DISCARDED_FILE], || reconcile(&d)),
        super::mcp::Reconciled::default(),
        "对账也标记不了时原样保留"
    );
    assert!(kept[0].join("server/index.mjs").is_file());
    let done = reconcile(&d);
    assert_eq!((done.restored, done.cleaned), (0, 1));
    assert!(leftovers(&d.mcp, ".demo.").is_empty());
    assert_eq!(read_record(&d.mcp.join("demo")).unwrap().version, "1.2.0");

    // 标记都失败后用户卸载新版本：卸载先标记旧版本，标记不了就不卸载（什么也没动）；标记成了才卸载，
    // 之后对账也不会把旧版本恢复成正式安装
    failing(&[DISCARDED_MARK, DISCARDED_FILE], || {
        install(&d, "mcp", "demo", "1.3.0", &mcp_located(&zip), &zip).unwrap()
    });
    assert_eq!(leftovers(&d.mcp, ".demo.replaced-").len(), 1);
    // 再次替换前也先标记更早的旧版本，标记不了就不替换（当前版本原样保留）
    let again = failing(&[DISCARDED_MARK, DISCARDED_FILE], || {
        install(&d, "mcp", "demo", "1.4.0", &mcp_located(&zip), &zip)
    });
    assert!(again.is_err());
    assert_eq!(read_record(&d.mcp.join("demo")).unwrap().version, "1.3.0");
    let err = failing(&[DISCARDED_MARK, DISCARDED_FILE], || {
        uninstall(&d, "mcp", "demo")
    });
    assert!(err.is_err());
    assert_eq!(read_record(&d.mcp.join("demo")).unwrap().version, "1.3.0");
    assert_eq!(leftovers(&d.mcp, ".demo.replaced-").len(), 1);
    uninstall(&d, "mcp", "demo").unwrap();
    assert_eq!(reconcile(&d).restored, 0);
    assert!(!d.mcp.join("demo").exists());
    assert!(leftovers(&d.mcp, ".demo.").is_empty());

    // 替换中断后正式路径上出现了用户自己的目录（没有安装记录）：新版本未必就位，保留可恢复的旧版本
    write_record(&d.mcp.join(".demo.replaced-8"), "mcp", "demo");
    fs::create_dir_all(d.mcp.join("demo")).unwrap();
    assert_eq!(reconcile(&d), super::mcp::Reconciled::default());
    assert!(d.mcp.join(".demo.replaced-8").exists());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn reconcile_never_restores_a_marked_old_version() {
    let (root, d) = dirs("discard-file");
    // 替换完成后只写了标记、删到一半中断，之后用户卸载了新版本：正式目录不在，也不恢复残缺的旧版本
    write_record(&d.mcp.join(".demo.replaced-7"), "mcp", "demo");
    fs::write(d.mcp.join(".demo.replaced-7").join(DISCARDED_FILE), b"").unwrap();
    let done = reconcile(&d);
    assert_eq!((done.restored, done.cleaned), (0, 1));
    assert!(!d.mcp.join("demo").exists());
    assert!(!d.mcp.join(".demo.replaced-7").exists());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn reconcile_keeps_the_uninstall_record_until_the_values_are_settled() {
    let (root, d) = dirs("removed-pending");
    let values = std::collections::BTreeMap::from([("K".to_owned(), "v".to_owned())]);
    env_set(&d, "pend", &values).unwrap();
    write_record(&d.mcp.join(".pend.removed-1"), "mcp", "pend");
    write_record(&d.mcp.join(".pend.replaced-2"), "mcp", "pend");
    // 旧版本恢复失败：值不清，卸载记录也留着
    let done = failing(&["pend"], || reconcile(&d));
    assert_eq!(done, super::mcp::Reconciled::default());
    assert!(d.mcp.join(".pend.removed-1").exists());
    assert_eq!(env_get(&d, "pend").unwrap(), values);
    // 恢复成功后正式安装在：值归它，只删卸载记录
    let done = reconcile(&d);
    assert_eq!((done.restored, done.cleaned), (1, 1));
    assert!(!d.mcp.join(".pend.removed-1").exists());
    assert_eq!(env_get(&d, "pend").unwrap(), values);

    // 正式目录在却读不出安装记录：确认不了归属，值与卸载记录都保留
    env_set(&d, "odd", &values).unwrap();
    fs::create_dir_all(d.mcp.join("odd")).unwrap();
    write_record(&d.mcp.join(".odd.removed-3"), "mcp", "odd");
    assert_eq!(reconcile(&d).cleaned, 0);
    assert!(d.mcp.join(".odd.removed-3").exists());
    assert_eq!(env_get(&d, "odd").unwrap(), values);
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
        "root": { "command": "node", "args": [d.mcp.to_string_lossy()] } } })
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
