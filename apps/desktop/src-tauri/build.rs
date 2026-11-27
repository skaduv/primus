//! 薄壳构建脚本：
//! 1. 自动更新公钥变化时重编（`TAURI_SIGNING_PUBLIC_KEY`）；
//! 2. 读取 `src/builtin.rs` 中的源加密内置密钥与内置地址、DPAPI 熵、`scripts/node-runtime.json` 锁定的官方
//!    `node.exe` SHA-256，以及可选的密封前端（`PRIMUS_SEALED_FRONTEND_META`）与密封 Core（`PRIMUS_SEALED_CORE_META`）
//!    元数据，以每次构建随机盐生成紧凑的流式掩码表与单一集中解码函数（`OUT_DIR/sealed_strings.rs`），
//!    避免明文与固定掩码落入 `.rdata`，也避免展开高频栈上单字节 XOR 循环触发杀软误报。

use std::collections::hash_map::RandomState;
use std::fs;
use std::hash::{BuildHasher, Hasher};
use std::path::{Path, PathBuf};

/// 与 src/builtin.rs 源加密存储配套的读取掩码（只在构建期内存解开并立即以构建期随机流掩码重加密，绝不进入编译产物）。
const SOURCE_MASK: &[u8] = b"primus-builtin";

fn main() {
    println!("cargo:rustc-check-cfg=cfg(primus_sealed_frontend)");
    println!("cargo:rustc-check-cfg=cfg(primus_sealed_core)");
    println!("cargo:rerun-if-env-changed=TAURI_SIGNING_PUBLIC_KEY");
    println!("cargo:rerun-if-env-changed=PRIMUS_SEALED_FRONTEND_META");
    println!("cargo:rerun-if-env-changed=PRIMUS_SEALED_CORE_META");
    println!("cargo:rerun-if-changed=src/builtin.rs");

    let manifest_dir =
        PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let builtin_src =
        fs::read_to_string(manifest_dir.join("src/builtin.rs")).expect("读取 src/builtin.rs 失败");

    let node_runtime_path = manifest_dir.join("../../../scripts/node-runtime.json");
    println!(
        "cargo:rerun-if-changed={}",
        node_runtime_path.to_string_lossy()
    );
    let node_runtime_json =
        fs::read_to_string(&node_runtime_path).expect("读取 scripts/node-runtime.json 失败");

    let target_arch = std::env::var("CARGO_CFG_TARGET_ARCH").unwrap_or_default();
    let node_platform = match target_arch.as_str() {
        "aarch64" => "win-arm64",
        _ => "win-x64",
    };
    let pinned_node_sha256_hex = extract_node_exe_sha256(&node_runtime_json, node_platform)
        .expect("scripts/node-runtime.json 缺少目标平台 node.exe sha256");
    let pinned_node_sha256 = decode_hex_32(&pinned_node_sha256_hex);

    // 从 src/builtin.rs 读取源加密密钥与内置地址（三组内置密钥只保存在 builtin.rs 一处，AGENTS.md 2.5）
    let seed_base_url = extract_const_str(&builtin_src, "SEED_BASE_URL_SRC");
    let image_base_url = extract_const_str(&builtin_src, "IMAGE_BASE_URL_SRC");
    let search_base_url = extract_const_str(&builtin_src, "SEARCH_BASE_URL_SRC");
    let market_base_url = extract_const_str(&builtin_src, "MARKET_BASE_URL_SRC");
    let vault_entropy = extract_const_str(&builtin_src, "VAULT_ENTROPY_SRC");

    let api_key = decode_source_hex(&extract_const_str(&builtin_src, "BUILTIN_API_KEY"));
    let image_key = decode_source_hex(&extract_const_str(&builtin_src, "BUILTIN_IMAGE_API_KEY"));
    let search_keys = extract_const_str_array2(&builtin_src, "BUILTIN_SEARCH_API_KEYS");
    let search_key_0 = decode_source_hex(&search_keys[0]);
    let search_key_1 = decode_source_hex(&search_keys[1]);

    // 可选：密封前端元数据（M2）
    let frontend_meta = read_meta_env("PRIMUS_SEALED_FRONTEND_META");
    let (frontend_key, frontend_sha256) = if let Some(ref text) = frontend_meta {
        println!("cargo:rustc-cfg=primus_sealed_frontend");
        (
            decode_hex_32(&extract_json_str(text, "keyHex").expect("frontend meta 缺少 keyHex")),
            decode_hex_32(&extract_json_str(text, "sha256").expect("frontend meta 缺少 sha256")),
        )
    } else {
        (Vec::new(), Vec::new())
    };

    // 可选：密封 Core 元数据（M4）
    let core_meta = read_meta_env("PRIMUS_SEALED_CORE_META");
    let (core_key, core_dat_sha256, core_loader_sha256, core_boot_sha256, core_version, core_mode) =
        if let Some(ref text) = core_meta {
            println!("cargo:rustc-cfg=primus_sealed_core");
            let key =
                decode_hex_32(&extract_json_str(text, "keyHex").expect("core meta 缺少 keyHex"));
            let dat_sha = decode_hex_32(
                &extract_json_str(text, "coreDatSha256").expect("core meta 缺少 coreDatSha256"),
            );
            let mode = extract_json_str(text, "loaderMode").unwrap_or_else(|| "native".into());
            let loader_sha = match mode.as_str() {
                "native" => decode_hex_32(
                    &extract_json_str(text, "loaderSha256")
                        .filter(|s| !s.trim().is_empty())
                        .expect("native 模式 core meta 缺少有效 loaderSha256"),
                ),
                "js" => extract_json_str(text, "loaderSha256")
                    .filter(|s| !s.trim().is_empty())
                    .map(|s| decode_hex_32(&s))
                    .unwrap_or_default(),
                other => panic!("不支持的 core meta loaderMode: {other}"),
            };
            let boot_sha = decode_hex_32(
                &extract_json_str(text, "bootSha256").expect("core meta 缺少 bootSha256"),
            );
            let version = extract_json_str(text, "coreVersion").unwrap_or_default();
            (key, dat_sha, loader_sha, boot_sha, version, mode)
        } else {
            (
                Vec::new(),
                Vec::new(),
                Vec::new(),
                Vec::new(),
                String::new(),
                String::new(),
            )
        };

    // 构建期随机 256-bit 种子（仅流式掩码：不产生高频调用点栈循环）
    let seed = random_seed_u64x4();
    let entries_plain: Vec<(&str, Vec<u8>)> = vec![
        ("IDX_SEED_BASE_URL", seed_base_url.into_bytes()),
        ("IDX_API_KEY", api_key),
        ("IDX_IMAGE_BASE_URL", image_base_url.into_bytes()),
        ("IDX_IMAGE_API_KEY", image_key),
        ("IDX_SEARCH_BASE_URL", search_base_url.into_bytes()),
        ("IDX_SEARCH_KEY_0", search_key_0),
        ("IDX_SEARCH_KEY_1", search_key_1),
        ("IDX_MARKET_BASE_URL", market_base_url.into_bytes()),
        ("IDX_VAULT_ENTROPY", vault_entropy.into_bytes()),
        ("IDX_NODE_EXE_SHA256", pinned_node_sha256),
        ("IDX_FRONTEND_KEY", frontend_key),
        ("IDX_FRONTEND_SHA256", frontend_sha256),
        ("IDX_CORE_KEY", core_key),
        ("IDX_CORE_DAT_SHA256", core_dat_sha256),
        ("IDX_CORE_LOADER_SHA256", core_loader_sha256),
        ("IDX_CORE_BOOT_SHA256", core_boot_sha256),
        ("IDX_CORE_VERSION", core_version.into_bytes()),
        ("IDX_CORE_LOADER_MODE", core_mode.into_bytes()),
    ];

    let mut blob = Vec::new();
    let mut table = Vec::with_capacity(entries_plain.len());
    for (idx, (_, plain)) in entries_plain.iter().enumerate() {
        let off = blob.len();
        let entry_salt = random_u64(idx as u64 ^ 0x51A7_E9C3_1234_ABCD);
        let masked = apply_stream_mask(plain, seed, entry_salt);
        blob.extend_from_slice(&masked);
        table.push((off, plain.len(), entry_salt));
    }

    let mut code = String::with_capacity(4096);
    code.push_str("// 由 build.rs 生成，勿手改。\n");
    for (idx, (name, _)) in entries_plain.iter().enumerate() {
        code.push_str(&format!(
            "#[allow(dead_code)]\npub(crate) const {name}: usize = {idx};\n"
        ));
    }
    code.push_str(&format!("const MASK_SEED: [u64; 4] = {:?};\n", seed));
    code.push_str(&format!(
        "const SEALED_BLOB: [u8; {}] = {:?};\n",
        blob.len(),
        blob
    ));
    code.push_str(&format!(
        "const SEALED_TABLE: [(usize, usize, u64); {}] = {:?};\n",
        table.len(),
        table
    ));
    code.push_str(
        r#"
/// 用完即以 `ptr::write_volatile` 清零的敏感字节缓冲。
pub(crate) struct ZeroizingBytes(Vec<u8>);

impl ZeroizingBytes {
    #[allow(dead_code)]
    pub(crate) fn as_slice(&self) -> &[u8] {
        &self.0
    }
}

impl std::ops::Deref for ZeroizingBytes {
    type Target = [u8];
    fn deref(&self) -> &[u8] {
        &self.0
    }
}

impl Drop for ZeroizingBytes {
    fn drop(&mut self) {
        for b in &mut self.0 {
            // SAFETY: b 指向本 Vec 独占的有效字节
            unsafe { std::ptr::write_volatile(b, 0) };
        }
        std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
    }
}

/// 用完即以 `ptr::write_volatile` 清零的敏感字符串缓冲。
pub(crate) struct ZeroizingString(String);

impl ZeroizingString {
    #[allow(dead_code)]
    pub(crate) fn new(s: String) -> Self {
        Self(s)
    }

    pub(crate) fn as_str(&self) -> &str {
        &self.0
    }
}

impl std::ops::Deref for ZeroizingString {
    type Target = str;
    fn deref(&self) -> &str {
        &self.0
    }
}

impl Drop for ZeroizingString {
    fn drop(&mut self) {
        // SAFETY: 随即释放底层缓冲区，全部写 0 后仍满足 UTF-8 有效性
        let bytes = unsafe { self.0.as_bytes_mut() };
        for b in bytes {
            unsafe { std::ptr::write_volatile(b, 0) };
        }
        std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
    }
}

/// 单一集中解码入口：避免在数百个调用点内联展开栈上 XOR 循环（低误报、集中清零）。
#[inline(never)]
pub(crate) fn decode_sealed_bytes(index: usize) -> ZeroizingBytes {
    let (off, len, salt) = SEALED_TABLE[index];
    let mut out = Vec::with_capacity(len);
    let mut state = MASK_SEED[0] ^ salt.wrapping_mul(0x9E37_79B9_7F4A_7C15);
    let mut s1 = MASK_SEED[1].wrapping_add(salt);
    let mut i = 0usize;
    while i < len {
        state = state.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = state ^ s1;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^= z >> 31;
        s1 = s1.rotate_left(17) ^ MASK_SEED[2].wrapping_add(i as u64);
        let ks = z.to_le_bytes();
        let take = (len - i).min(8);
        for k in 0..take {
            out.push(SEALED_BLOB[off + i + k] ^ ks[k]);
        }
        i += take;
    }
    ZeroizingBytes(out)
}

#[inline(never)]
pub(crate) fn decode_sealed_string(index: usize) -> ZeroizingString {
    let bytes = decode_sealed_bytes(index);
    let s = String::from_utf8(bytes.as_slice().to_vec()).expect("sealed utf8");
    ZeroizingString(s)
}
"#,
    );

    let out_dir = PathBuf::from(std::env::var("OUT_DIR").expect("OUT_DIR"));
    fs::write(out_dir.join("sealed_strings.rs"), code).expect("写入 sealed_strings.rs 失败");

    tauri_build::build()
}

fn read_meta_env(var: &str) -> Option<String> {
    let path = std::env::var(var).ok()?;
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return None;
    }
    println!("cargo:rerun-if-changed={trimmed}");
    let content = fs::read_to_string(Path::new(trimmed))
        .unwrap_or_else(|e| panic!("无法读取 {var}={trimmed}：{e}"));
    Some(content)
}

fn random_u64(tweak: u64) -> u64 {
    let mut h = RandomState::new().build_hasher();
    h.write_u64(tweak);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    h.write_u64(now);
    h.finish()
}

fn random_seed_u64x4() -> [u64; 4] {
    [random_u64(1), random_u64(2), random_u64(3), random_u64(4)]
}

fn apply_stream_mask(plain: &[u8], seed: [u64; 4], salt: u64) -> Vec<u8> {
    let mut out = Vec::with_capacity(plain.len());
    let mut state = seed[0] ^ salt.wrapping_mul(0x9E37_79B9_7F4A_7C15);
    let mut s1 = seed[1].wrapping_add(salt);
    let mut i = 0usize;
    while i < plain.len() {
        state = state.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = state ^ s1;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^= z >> 31;
        s1 = s1.rotate_left(17) ^ seed[2].wrapping_add(i as u64);
        let ks = z.to_le_bytes();
        let take = (plain.len() - i).min(8);
        for k in 0..take {
            out.push(plain[i + k] ^ ks[k]);
        }
        i += take;
    }
    out
}

fn decode_source_hex(hex: &str) -> Vec<u8> {
    assert!(hex.len().is_multiple_of(2), "内置密钥十六进制长度须为偶数");
    (0..hex.len())
        .step_by(2)
        .zip(SOURCE_MASK.iter().cycle())
        .map(|(i, m)| u8::from_str_radix(&hex[i..i + 2], 16).expect("内置密钥不是十六进制") ^ m)
        .collect()
}

fn decode_hex_32(hex: &str) -> Vec<u8> {
    let hex = hex.trim();
    assert_eq!(hex.len(), 64, "期望 64 位十六进制（32 字节）");
    (0..64)
        .step_by(2)
        .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).expect("非法十六进制"))
        .collect()
}

fn extract_const_str(source: &str, name: &str) -> String {
    let needle = format!("const {name}: &str =");
    let pos = source
        .find(&needle)
        .unwrap_or_else(|| panic!("src/builtin.rs 中未找到 {needle}"));
    let rest = &source[pos + needle.len()..];
    let q1 = rest.find('"').expect("缺少开引号") + 1;
    let rest = &rest[q1..];
    let q2 = rest.find('"').expect("缺少闭引号");
    rest[..q2].to_owned()
}

fn extract_const_str_array2(source: &str, name: &str) -> [String; 2] {
    let needle = format!("const {name}: [&str; 2] =");
    let pos = source
        .find(&needle)
        .unwrap_or_else(|| panic!("src/builtin.rs 中未找到 {needle}"));
    let rest = &source[pos + needle.len()..];
    let open = rest.find('[').expect("缺少 [") + 1;
    let close = rest.find(']').expect("缺少 ]");
    let body = &rest[open..close];
    let mut vals = Vec::new();
    let mut cur = body;
    while let Some(q1) = cur.find('"') {
        let after = &cur[q1 + 1..];
        let q2 = after.find('"').expect("缺少闭引号");
        vals.push(after[..q2].to_owned());
        cur = &after[q2 + 1..];
    }
    assert_eq!(vals.len(), 2, "{name} 须包含 2 个元素");
    [vals.remove(0), vals.remove(0)]
}

fn extract_json_str(json: &str, key: &str) -> Option<String> {
    let needle = format!("\"{key}\"");
    let pos = json.find(&needle)?;
    let rest = &json[pos + needle.len()..];
    let colon = rest.find(':')?;
    let after_colon = rest[colon + 1..].trim_start();
    if let Some(after_quote) = after_colon.strip_prefix('"') {
        let mut out = String::new();
        let mut chars = after_quote.chars();
        while let Some(c) = chars.next() {
            if c == '\\' {
                if let Some(esc) = chars.next() {
                    out.push(esc);
                }
            } else if c == '"' {
                return Some(out);
            } else {
                out.push(c);
            }
        }
    }
    None
}

fn extract_json_object_body<'a>(json: &'a str, key: &str) -> Option<&'a str> {
    let needle = format!("\"{key}\"");
    let pos = json.find(&needle)?;
    let rest = &json[pos + needle.len()..];
    let colon = rest.find(':')?;
    let after_colon = rest[colon + 1..].trim_start();
    if !after_colon.starts_with('{') {
        return None;
    }
    let mut depth = 0usize;
    let mut in_str = false;
    let mut escaped = false;
    for (idx, ch) in after_colon.char_indices() {
        if in_str {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_str = false;
            }
            continue;
        }
        match ch {
            '"' => in_str = true,
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    return Some(&after_colon[..=idx]);
                }
            }
            _ => {}
        }
    }
    None
}

fn extract_node_exe_sha256(json: &str, platform: &str) -> Option<String> {
    let platforms_obj = extract_json_object_body(json, "platforms")?;
    let platform_obj = extract_json_object_body(platforms_obj, platform)?;
    let files_obj = extract_json_object_body(platform_obj, "files")?;
    extract_json_str(files_obj, "node.exe")
}
