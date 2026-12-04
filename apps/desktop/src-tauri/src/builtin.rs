//! 内置服务配置与密钥（ADR 0008、0018、0020、0024、0028）：
//!
//! - 三组内置密钥只加密保存在本文件 `#[cfg(any())] mod source_secrets` 中（AGENTS.md 第 2.5 节），
//!   不直接编译进二进制；`build.rs` 在构建期读取并以本次构建的随机流掩码重编码进 `OUT_DIR/sealed_strings.rs`，
//!   运行时经单一集中函数解密到 `ZeroizingString` / `ZeroizingBytes`（用完即以 `ptr::write_volatile` 清零）。
//! - 内置对话（ioply）、内置生图与内置联网搜索的真实上游地址与密钥永不离开 `Primus.exe`：
//!   全部由 `local_proxy` 经 `127.0.0.1:<随机端口>` 本地代理转发（ADR 0028）。

use crate::providers::{Api, Provider};

include!(concat!(env!("OUT_DIR"), "/sealed_strings.rs"));

/// 内置渠道 ID（也是名称）。
pub(crate) const SEED_PROVIDER_ID: &str = "ioply";

/// 内置渠道协议。
const SEED_API: Api = Api::OpenAiResponses;

/// 能力市场索引的附件名：完整地址为 `<market_base_url()>/index.json`。
pub(crate) const MARKET_INDEX_FILE: &str = "index.json";

/// 旧版内置模型配置在保险库中的令牌 ID：启动时删除（迁移）。
pub(crate) const LEGACY_TOKEN_ID: &str = "model-token";

/// 仅供 `build.rs` 在构建期读取并重编码进构建期随机流掩码表；`#[cfg(any())]` 保证本模块不会编入最终二进制。
/// 更换内置地址或密钥时只改这里对应一行，生成加密十六进制的命令：
/// `python3 -c "import sys;m=b'primus-builtin';k=sys.argv[1].encode();print(bytes(b^m[i%len(m)] for i,b in enumerate(k)).hex())" <新密钥>`
/// 更换内置对话密钥时，请把旧密钥的 SHA-256 摘要追加到下方 `LEGACY_API_KEY_SHA256`。
#[cfg(any())]
mod source_secrets {
    const SEED_BASE_URL_SRC: &str = "http://172.16.16.155:45009/v1";
    const BUILTIN_API_KEY: &str = "0319440521385c380f3309265b0f37315a02191a413a1d0e0b01030804082b040d1f6932463b2d121e5c1f213c5e074b7f572d";
    const IMAGE_BASE_URL_SRC: &str = "https://image.a-j.app/v1";
    const BUILTIN_IMAGE_API_KEY: &str = "0319441806165f4f130b0916515f4217590f4445195746080e420d594340515d13121b00445c5841472c2f3a2a00381d400b195e2d2b255e47163c152a2269183f003c1b3818211b135c072640282d045935190d";
    const SEARCH_BASE_URL_SRC: &str = "https://api.langsearch.com/v1";
    const BUILTIN_SEARCH_API_KEYS: [&str; 2] = [
        "0319440f104a1f07405f0941505e48460b5f444a1e5a435c0e115a0d42170b5f14401b",
        "0319445b14151550460f0e17590a12460c54404a1e52430a09470b5d4146595b144649",
    ];
    const MARKET_BASE_URL_SRC: &str =
        "https://github.com/skaduv/primus-releases/releases/download/market";
    const VAULT_ENTROPY_SRC: &str = "Primus vault v1";
}

/// 历史版本用过的内置密钥的 SHA-256（小写十六进制）。用于升级时清理旧版本写入 `secrets.bin` 的内置密钥。
const LEGACY_API_KEY_SHA256: &[&str] = &[
    "54a2f0dbde8b80d465fb9272ef0f10ad8bec1075f1994bad12d430fbc8664fbd",
    "a2a9d8130ffa1b7472e72c01400cd61fc278b3784f19d7dd8b28cf108028225e",
];

/// 测试用的“历史内置密钥”：测试里不能出现真实历史密钥，用它代替。
#[cfg(test)]
pub(crate) const TEST_LEGACY_API_KEY: &str = "sk-legacy-builtin-for-tests";

/// 是否历史版本的内置密钥（按摘要比较）。
pub(crate) fn is_legacy_api_key(key: &str) -> bool {
    #[cfg(test)]
    if key == TEST_LEGACY_API_KEY {
        return true;
    }
    LEGACY_API_KEY_SHA256.contains(&crate::updater::sha256_hex(key.as_bytes()).as_str())
}

/// 还原内置渠道真实上游地址（仅 `Primus.exe` 内部本地代理与后台拉取模型清单使用）。
pub(crate) fn seed_base_url() -> ZeroizingString {
    decode_sealed_string(IDX_SEED_BASE_URL)
}

/// 还原内置渠道真实密钥（仅 `Primus.exe` 内部本地代理与后台拉取模型清单使用，绝不写入 `secrets.bin` 或传给 `node.exe`）。
pub(crate) fn api_key() -> ZeroizingString {
    decode_sealed_string(IDX_API_KEY)
}

/// 还原内置图片生成服务真实上游地址（仅本地代理使用）。
pub(crate) fn image_base_url() -> ZeroizingString {
    decode_sealed_string(IDX_IMAGE_BASE_URL)
}

/// 还原内置图片生成服务真实密钥（仅本地代理使用）。
pub(crate) fn image_api_key() -> ZeroizingString {
    decode_sealed_string(IDX_IMAGE_API_KEY)
}

/// 还原内置联网搜索服务真实上游地址（仅本地代理使用）。
pub(crate) fn search_base_url() -> ZeroizingString {
    decode_sealed_string(IDX_SEARCH_BASE_URL)
}

/// 还原内置联网搜索服务两把真实密钥（仅本地代理使用）。
pub(crate) fn search_api_keys() -> [ZeroizingString; 2] {
    [
        decode_sealed_string(IDX_SEARCH_KEY_0),
        decode_sealed_string(IDX_SEARCH_KEY_1),
    ]
}

/// 能力市场官方源地址。
pub(crate) fn market_base_url() -> String {
    decode_sealed_string(IDX_MARKET_BASE_URL)
        .as_str()
        .to_owned()
}

/// DPAPI 附加熵（`vault.rs` 使用）。
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn vault_entropy() -> ZeroizingBytes {
    decode_sealed_bytes(IDX_VAULT_ENTROPY)
}

/// 编译期固化自 `scripts/node-runtime.json` 的内置 `node.exe` SHA-256（32 字节原始摘要）。
#[allow(dead_code)]
pub(crate) fn pinned_node_exe_sha256() -> Option<[u8; 32]> {
    let bytes = decode_sealed_bytes(IDX_NODE_EXE_SHA256);
    bytes.as_slice().try_into().ok()
}

/// 编译期注入的 `frontend.pak` 主密钥（32 字节）与整包 SHA-256（32 字节）。
#[cfg(primus_sealed_frontend)]
pub(crate) fn sealed_frontend_key() -> ZeroizingBytes {
    decode_sealed_bytes(IDX_FRONTEND_KEY)
}

#[cfg(primus_sealed_frontend)]
pub(crate) fn sealed_frontend_sha256() -> ZeroizingBytes {
    decode_sealed_bytes(IDX_FRONTEND_SHA256)
}

/// 编译期注入的 `core.dat` 主密钥与各文件 SHA-256 / Core 版本 / 加载器模式（M4）。
#[cfg(primus_sealed_core)]
pub(crate) fn sealed_core_key() -> ZeroizingBytes {
    decode_sealed_bytes(IDX_CORE_KEY)
}

#[cfg(primus_sealed_core)]
pub(crate) fn sealed_core_dat_sha256() -> ZeroizingBytes {
    decode_sealed_bytes(IDX_CORE_DAT_SHA256)
}

#[cfg(primus_sealed_core)]
pub(crate) fn sealed_core_loader_sha256() -> ZeroizingBytes {
    decode_sealed_bytes(IDX_CORE_LOADER_SHA256)
}

#[cfg(primus_sealed_core)]
pub(crate) fn sealed_core_boot_sha256() -> ZeroizingBytes {
    decode_sealed_bytes(IDX_CORE_BOOT_SHA256)
}

#[allow(dead_code)]
pub(crate) fn sealed_core_version() -> Option<String> {
    let v = decode_sealed_string(IDX_CORE_VERSION);
    let trimmed = v.as_str().trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

#[cfg(primus_sealed_core)]
pub(crate) fn sealed_core_loader_mode() -> String {
    let m = decode_sealed_string(IDX_CORE_LOADER_MODE);
    let trimmed = m.as_str().trim();
    if trimmed.is_empty() {
        "native".to_owned()
    } else {
        trimmed.to_owned()
    }
}

/// 内置渠道（模型清单为空，启动后获取）。
pub(crate) fn seed_provider() -> Provider {
    Provider {
        id: SEED_PROVIDER_ID.to_owned(),
        name: SEED_PROVIDER_ID.to_owned(),
        api: SEED_API,
        base_url: seed_base_url().as_str().to_owned(),
        enabled: true,
        models: Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seed_provider_is_valid() {
        let p = seed_provider();
        crate::providers::check_provider(&p).unwrap();
        assert!(p.models.is_empty() && p.enabled);
        assert!(
            !serde_json::to_string(&p)
                .unwrap()
                .contains(api_key().as_str())
        );
    }

    #[test]
    fn api_key_is_decoded_and_absent_from_blob() {
        let key = api_key();
        assert!(key.starts_with("sk-"));
        assert!(
            !SEALED_BLOB.windows(3).any(|w| w == b"sk-"),
            "掩码表中不出现明文密钥前缀"
        );
        assert!(
            !SEALED_BLOB
                .windows(b"primus-builtin".len())
                .any(|w| w == b"primus-builtin"),
            "掩码表中不出现旧明文掩码"
        );
        assert!(
            !SEALED_BLOB
                .windows(b"https://".len())
                .any(|w| w == b"https://"),
            "掩码表中不出现明文内置地址"
        );
    }

    #[test]
    fn image_api_key_is_decoded() {
        let key = image_api_key();
        let url = image_base_url();
        assert!(key.starts_with("sk-"));
        assert!(
            key.as_str() != api_key().as_str(),
            "内置图片密钥不能与对话密钥相同"
        );
        assert!(url.starts_with("https://") && !url.ends_with('/'));
    }

    #[test]
    fn search_api_keys_are_decoded() {
        let keys = search_api_keys();
        let url = search_base_url();
        assert_eq!(keys.len(), 2);
        assert!(
            keys[0].as_str() != keys[1].as_str(),
            "两把内置搜索密钥不能相同"
        );
        for key in &keys {
            assert!(key.starts_with("sk-"));
            assert!(!key.chars().any(char::is_control));
            assert!(
                key.as_str() != api_key().as_str(),
                "内置搜索密钥不能与对话密钥相同"
            );
            assert!(
                key.as_str() != image_api_key().as_str(),
                "内置搜索密钥不能与图片密钥相同"
            );
        }
        assert!(url.starts_with("https://") && !url.ends_with('/'));
    }

    #[test]
    fn pinned_node_sha256_is_32_bytes() {
        let h = pinned_node_exe_sha256().expect("应包含 32 字节 node.exe SHA-256");
        assert!(h.iter().any(|&b| b != 0));
    }

    #[test]
    fn vault_entropy_matches_expected() {
        assert_eq!(vault_entropy().as_slice(), b"Primus vault v1");
    }
}
