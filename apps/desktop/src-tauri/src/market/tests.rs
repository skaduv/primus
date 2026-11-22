//! market.rs 的单测（放在单独文件，主模块保持在约 700 行以内）。

use super::*;
use crate::skill_archive::tests::{ZipBuilder, temp};

fn dirs(tag: &str) -> (PathBuf, MarketDirs) {
    let root = temp(&format!("market-{tag}"));
    let d = MarketDirs {
        cache: root.join("app/market"),
        skills: root.join("skills"),
        tmp: root.join("tmp"),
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
    let p = find_package(&raw, "skill", "demo", "1.0.0").unwrap();
    assert_eq!((p.file.as_str(), p.size), ("skill-demo-1.0.0.zip", 10));
    assert!(find_package(&raw, "skill", "demo", "2.0.0").is_err());
    assert!(find_package(&raw, "skill", "demo", "3.0.0").is_err());
    assert!(find_package(&raw, "mcp", "demo", "1.0.0").is_err());
    assert!(find_package(b"<html>", "skill", "demo", "1.0.0").is_err());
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
        uninstall(&d, "mcp", "demo").unwrap_err().code(),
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
