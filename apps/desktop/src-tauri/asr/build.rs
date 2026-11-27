//! 构建期把百炼密钥（环境变量 PRIMUS_ASR_KEY）、服务端主机名与 10 款语音识别模型的完整规格记录
//! （ID、协议、采样率、配额与即时热词支持）从单一真相源编入 `OUT_DIR/sealed_asr.rs`，
//! 既消除明文密钥、主机与模型名落入二进制，也杜绝模型 ID 与运行时参数按偏移手工对齐发生错位。
//! 没有设置 `PRIMUS_ASR_KEY` 时生成空密钥，运行时语音转文字不可用（开发构建、CI 测试）。

use std::collections::hash_map::RandomState;
use std::hash::{BuildHasher, Hasher};

const HOST: &str = "dashscope.aliyuncs.com";

struct BuildModelSpec {
    id: &'static str,
    protocol: &'static str,
    sample_rate: u32,
    quota: &'static str,
    supports_vocabulary: bool,
}

/// 10 款语音识别模型唯一构建期规格表（同时生成掩码 ID 与运行时参数表）。
const MODEL_SPECS: [BuildModelSpec; 10] = [
    BuildModelSpec {
        id: "qwen3-asr-flash-realtime",
        protocol: "Protocol::Realtime",
        sample_rate: 16_000,
        quota: "Quota::OneOff",
        supports_vocabulary: false,
    },
    BuildModelSpec {
        id: "fun-asr-realtime",
        protocol: "Protocol::Duplex",
        sample_rate: 16_000,
        quota: "Quota::OneOff",
        supports_vocabulary: false,
    },
    BuildModelSpec {
        id: "qwen-audio-3.1-asr-flash-streaming",
        protocol: "Protocol::Duplex",
        sample_rate: 16_000,
        quota: "Quota::OneOff",
        supports_vocabulary: true,
    },
    BuildModelSpec {
        id: "qwen-audio-3.1-asr-flash-message",
        protocol: "Protocol::Duplex",
        sample_rate: 16_000,
        quota: "Quota::OneOff",
        supports_vocabulary: true,
    },
    BuildModelSpec {
        id: "qwen3-asr-flash",
        protocol: "Protocol::Compatible",
        sample_rate: 16_000,
        quota: "Quota::OneOff",
        supports_vocabulary: false,
    },
    BuildModelSpec {
        id: "fun-asr-flash-2026-06-15",
        protocol: "Protocol::Multimodal",
        sample_rate: 16_000,
        quota: "Quota::OneOff",
        supports_vocabulary: true,
    },
    BuildModelSpec {
        id: "qwen-audio-3.1-asr-flash",
        protocol: "Protocol::Multimodal",
        sample_rate: 16_000,
        quota: "Quota::OneOff",
        supports_vocabulary: true,
    },
    BuildModelSpec {
        id: "paraformer-realtime-v2",
        protocol: "Protocol::Duplex",
        sample_rate: 16_000,
        quota: "Quota::Monthly",
        supports_vocabulary: false,
    },
    BuildModelSpec {
        id: "fun-asr-flash-8k-realtime",
        protocol: "Protocol::Duplex",
        sample_rate: 8_000,
        quota: "Quota::OneOff",
        supports_vocabulary: false,
    },
    BuildModelSpec {
        id: "paraformer-realtime-8k-v2",
        protocol: "Protocol::Duplex",
        sample_rate: 8_000,
        quota: "Quota::Monthly",
        supports_vocabulary: false,
    },
];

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

fn main() {
    println!("cargo:rerun-if-env-changed=PRIMUS_ASR_KEY");
    let key = std::env::var("PRIMUS_ASR_KEY").unwrap_or_default();
    let key = key.trim().as_bytes().to_vec();

    let seed = [
        random_u64(101),
        random_u64(202),
        random_u64(303),
        random_u64(404),
    ];

    let mut plain_entries: Vec<Vec<u8>> = Vec::with_capacity(2 + MODEL_SPECS.len());
    plain_entries.push(key);
    plain_entries.push(HOST.as_bytes().to_vec());
    for spec in &MODEL_SPECS {
        plain_entries.push(spec.id.as_bytes().to_vec());
    }

    let mut blob = Vec::new();
    let mut table = Vec::with_capacity(plain_entries.len());
    for (idx, plain) in plain_entries.iter().enumerate() {
        let off = blob.len();
        let salt = random_u64(idx as u64 ^ 0xA55A_3C3C_F00F_1234);
        let masked = apply_stream_mask(plain, seed, salt);
        blob.extend_from_slice(&masked);
        table.push((off, plain.len(), salt));
    }

    let mut code = String::with_capacity(3072);
    code.push_str("// 由 asr/build.rs 生成，勿手改。\n");
    code.push_str("use crate::models::{Model, Protocol, Quota};\n");
    code.push_str("pub(crate) const IDX_ASR_KEY: usize = 0;\n");
    code.push_str("pub(crate) const IDX_ASR_HOST: usize = 1;\n");
    code.push_str(&format!("const ASR_SEED: [u64; 4] = {:?};\n", seed));
    code.push_str(&format!(
        "const ASR_BLOB: [u8; {}] = {:?};\n",
        blob.len(),
        blob
    ));
    code.push_str(&format!(
        "const ASR_TABLE: [(usize, usize, u64); {}] = {:?};\n",
        table.len(),
        table
    ));
    code.push_str(&format!(
        "pub(crate) fn build_models(leak_id: fn(usize) -> &'static str) -> [Model; {}] {{\n    [\n",
        MODEL_SPECS.len()
    ));
    for (idx, spec) in MODEL_SPECS.iter().enumerate() {
        let table_idx = 2 + idx;
        code.push_str(&format!(
            "        Model {{ id: leak_id({table_idx}), protocol: {}, sample_rate: {}, quota: {}, supports_vocabulary: {} }},\n",
            spec.protocol, spec.sample_rate, spec.quota, spec.supports_vocabulary
        ));
    }
    code.push_str("    ]\n}\n");
    code.push_str(
        r#"
pub(crate) struct ZeroizingSecret(String);

impl ZeroizingSecret {
    pub(crate) fn new(s: String) -> Self {
        Self(s)
    }

    pub(crate) fn as_str(&self) -> &str {
        &self.0
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

impl Drop for ZeroizingSecret {
    fn drop(&mut self) {
        // SAFETY: 随即释放底层内存，清零后仍满足 UTF-8 有效性
        let bytes = unsafe { self.0.as_bytes_mut() };
        for b in bytes {
            unsafe { std::ptr::write_volatile(b, 0) };
        }
        std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
    }
}

#[inline(never)]
pub(crate) fn decode_asr_string(index: usize) -> ZeroizingSecret {
    let (off, len, salt) = ASR_TABLE[index];
    let mut out = Vec::with_capacity(len);
    let mut state = ASR_SEED[0] ^ salt.wrapping_mul(0x9E37_79B9_7F4A_7C15);
    let mut s1 = ASR_SEED[1].wrapping_add(salt);
    let mut i = 0usize;
    while i < len {
        state = state.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = state ^ s1;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^= z >> 31;
        s1 = s1.rotate_left(17) ^ ASR_SEED[2].wrapping_add(i as u64);
        let ks = z.to_le_bytes();
        let take = (len - i).min(8);
        for k in 0..take {
            out.push(ASR_BLOB[off + i + k] ^ ks[k]);
        }
        i += take;
    }
    let s = String::from_utf8(out).unwrap_or_default();
    ZeroizingSecret(s)
}
"#,
    );

    let out = std::path::Path::new(&std::env::var("OUT_DIR").unwrap()).join("sealed_asr.rs");
    std::fs::write(out, code).unwrap();
}
