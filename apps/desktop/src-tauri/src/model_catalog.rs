//! 已知模型的能力与参考价格（技术方案第 9.2、9.3 节）：
//! - 获取模型列表时，接口没给出的上下文长度、最大输出、图片输入与思考从这里补。
//! - 生成 Core 的 `models.json` 时，已知模型的官方参考价（美元 / 百万 token，含长上下文阶梯价）也从这里补。
//!
//! - 能力与价格表 `model_capabilities.json` 由 `scripts/generate-model-capabilities.mjs` 从 Core 锁定的模型目录
//!   （`agent-core/nix/model-catalog.json` 的修订版）生成后提交，编译时嵌入；`--check` 核对与锁定目录一致。
//! - 能力匹配顺序（只用于查表，模型 ID 本身不改）：规范化 ID（小写，去掉 `~`、`厂商/` 前缀与 `:变体`，`.` `_` 换成 `-`）
//!   精确匹配 → 逐个去掉末尾的推理强度 / 档位 / 日期后缀（`-high`、`-thinking`、`-pro`、`-mini`、`-turbo`、`-20251001`
//!   等）再查 → 按模型系列的规则推断（claude、gpt-5 / o 系列、gpt-4.1 / 4o、gemini 2.5 以后、deepseek 推理模型、
//!   glm 4.5 以后、glm 5.4（1M 上下文、128K 输出、能看图）、kimi k2.5 以后；系列规则先于逐段去尾，避免 `kimi-k2-9` 退到旧的 `kimi-k2`）→ 逐段去掉末尾一段
//!   再查（`grok-4-20-reasoning-x` → `grok-4-20-reasoning`；剩下的部分必须仍含数字，不会退到 `grok` 这样的系列名）。
//!   都不匹配时返回 None，由调用方用默认参数。
//! - 价格查找不跨定价档位（不剥离 `-pro` / `-mini` / `-turbo` / `-flash` / `-batch` / `-fast` 等），且 `:free` / `-free`
//!   免费模型不回退付费价格；未进锁定目录的常用内置模型（如 `glm-5.4`、`deepseek-flash`）由 `family_cost` 补齐。

use std::collections::HashMap;
use std::sync::OnceLock;

/// 一个模型的能力。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Capabilities {
    pub(crate) context_window: u64,
    pub(crate) max_tokens: u64,
    pub(crate) image: bool,
    pub(crate) reasoning: bool,
}

/// 长上下文阶梯定价（与 Agent Core `ModelCostTierSchema` 对齐，美元 / 百万 token）。
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ModelCostTier {
    pub(crate) input_tokens_above: u64,
    pub(crate) input: f64,
    pub(crate) output: f64,
    pub(crate) cache_read: f64,
    pub(crate) cache_write: f64,
}

/// 模型的官方参考价格（与 Agent Core `ModelCostSchema` 对齐，美元 / 百万 token）。
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ModelCost {
    pub(crate) input: f64,
    pub(crate) output: f64,
    pub(crate) cache_read: f64,
    pub(crate) cache_write: f64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) tiers: Vec<ModelCostTier>,
}

const TABLE_JSON: &str = include_str!("model_capabilities.json");

/// 能力表：规范化 ID → 能力。表损坏时为空（只靠系列规则），由单测保证不会发生。
fn table() -> &'static HashMap<String, Capabilities> {
    static TABLE: OnceLock<HashMap<String, Capabilities>> = OnceLock::new();
    TABLE.get_or_init(|| {
        #[derive(serde::Deserialize)]
        struct File {
            models: HashMap<String, [u64; 4]>,
        }
        serde_json::from_str::<File>(TABLE_JSON)
            .map(|f| {
                f.models
                    .into_iter()
                    .map(|(k, [context_window, max_tokens, image, reasoning])| {
                        (
                            k,
                            Capabilities {
                                context_window,
                                max_tokens,
                                image: image != 0,
                                reasoning: reasoning != 0,
                            },
                        )
                    })
                    .collect()
            })
            .unwrap_or_default()
    })
}

fn non_neg_finite(v: &serde_json::Value) -> Option<f64> {
    v.as_f64().filter(|f| f.is_finite() && *f >= 0.0)
}

fn parse_cost_entry(v: &serde_json::Value) -> Option<ModelCost> {
    let arr = v.as_array()?;
    if arr.len() != 4 && arr.len() != 5 {
        return None;
    }
    let input = non_neg_finite(&arr[0])?;
    let output = non_neg_finite(&arr[1])?;
    let cache_read = non_neg_finite(&arr[2])?;
    let cache_write = non_neg_finite(&arr[3])?;
    if input == 0.0 && output == 0.0 && cache_read == 0.0 && cache_write == 0.0 {
        return None;
    }
    let mut tiers = Vec::new();
    if let Some(raw_tiers) = arr.get(4).and_then(serde_json::Value::as_array) {
        for raw_tier in raw_tiers {
            let item = raw_tier.as_array()?;
            if item.len() != 5 {
                return None;
            }
            let input_tokens_above = item[0].as_u64().filter(|&n| n > 0)?;
            tiers.push(ModelCostTier {
                input_tokens_above,
                input: non_neg_finite(&item[1])?,
                output: non_neg_finite(&item[2])?,
                cache_read: non_neg_finite(&item[3])?,
                cache_write: non_neg_finite(&item[4])?,
            });
        }
    }
    Some(ModelCost {
        input,
        output,
        cache_read,
        cache_write,
        tiers,
    })
}

/// 价格表：规范化 ID → 官方参考价格。表损坏时为空，由单测保证不会发生。
fn cost_table() -> &'static HashMap<String, ModelCost> {
    static COSTS: OnceLock<HashMap<String, ModelCost>> = OnceLock::new();
    COSTS.get_or_init(|| {
        #[derive(serde::Deserialize)]
        struct File {
            #[serde(default)]
            costs: HashMap<String, serde_json::Value>,
        }
        serde_json::from_str::<File>(TABLE_JSON)
            .map(|f| {
                f.costs
                    .into_iter()
                    .filter_map(|(k, v)| parse_cost_entry(&v).map(|cost| (k, cost)))
                    .collect()
            })
            .unwrap_or_default()
    })
}

/// 规范化模型 ID（与生成脚本的 normalizeModelId 一致，用于能力查表）。
pub(crate) fn normalize_model_id(id: &str) -> String {
    let s = id.trim().to_lowercase();
    let s = s.strip_prefix('~').unwrap_or(&s);
    let s = s.rsplit('/').next().unwrap_or(s);
    let s = s.split(':').next().unwrap_or(s);
    s.replace(['.', '_'], "-")
}

/// 价格查表专用 ID 规范化：保留 `:batch` 等付费档位后缀，仅把 `.` `_` `:` 统一成 `-`。
fn normalize_cost_model_id(id: &str) -> String {
    let s = id.trim().to_lowercase();
    let s = s.strip_prefix('~').unwrap_or(&s);
    let s = s.rsplit('/').next().unwrap_or(s);
    s.replace(['.', '_', ':'], "-")
}

/// 可去掉的末尾后缀：推理强度、思考开关、档位、别名与渠道变体（只用于查表）。
const VARIANT_SUFFIXES: &[&str] = &[
    "xhigh",
    "high",
    "medium",
    "low",
    "minimal",
    "max",
    "none",
    "thinking",
    "nothinking",
    "no-thinking",
    "non-thinking",
    "latest",
    "preview",
    "exp",
    "batch",
    "fast",
    "highspeed",
    "pro",
    "mini",
    "turbo",
    "plus",
    "ultra",
    "lite",
];

/// 去掉末尾的日期后缀（`-20251001` / `-2025-10-01` / `-0514` / `-250514`）；没有可去的返回 None。
fn strip_date_suffix(key: &str) -> Option<String> {
    // 连字符分隔的日期：YYYY-MM-DD
    let parts: Vec<&str> = key.rsplitn(4, '-').collect();
    if parts.len() == 4
        && [2, 2, 4] == [parts[0].len(), parts[1].len(), parts[2].len()]
        && parts[..3]
            .iter()
            .all(|p| p.bytes().all(|b| b.is_ascii_digit()))
        && parts[2].starts_with("20")
    {
        return Some(parts[3].to_owned());
    }
    let (rest, last) = key.rsplit_once('-')?;
    let is_date = matches!(last.len(), 4 | 6 | 8) && last.bytes().all(|b| b.is_ascii_digit());
    (is_date && !rest.is_empty()).then(|| rest.to_owned())
}

/// 去掉一个末尾后缀（变体或日期 `-20251001` / `-2025-10-01` / `-0514` / `-250514`）；没有可去的返回 None。
fn strip_suffix(key: &str) -> Option<String> {
    for suffix in VARIANT_SUFFIXES {
        if let Some(rest) = key.strip_suffix(suffix).and_then(|r| r.strip_suffix('-'))
            && !rest.is_empty()
        {
            return Some(rest.to_owned());
        }
    }
    strip_date_suffix(key)
}

/// 价格查找可去掉的末尾后缀：只含推理强度、思考开关与时间别名，不剥离会改变定价档位的 `pro` / `mini` / `flash` / `batch` / `highspeed` 等。
const COST_VARIANT_SUFFIXES: &[&str] = &[
    "xhigh",
    "high",
    "medium",
    "low",
    "minimal",
    "max",
    "none",
    "thinking",
    "nothinking",
    "no-thinking",
    "non-thinking",
    "latest",
    "preview",
    "exp",
];

/// 会改变定价档位或版本的末尾词，价格逐段去尾时不跨越它们。
const PRICE_TIER_SEGMENTS: &[&str] = &[
    "pro",
    "mini",
    "nano",
    "lite",
    "flash",
    "flashx",
    "turbo",
    "plus",
    "ultra",
    "batch",
    "fast",
    "highspeed",
    "spark",
    "codex",
    "free",
    "air",
    "prime",
];

fn strip_cost_suffix(key: &str) -> Option<String> {
    for suffix in COST_VARIANT_SUFFIXES {
        if let Some(rest) = key.strip_suffix(suffix).and_then(|r| r.strip_suffix('-'))
            && !rest.is_empty()
        {
            return Some(rest.to_owned());
        }
    }
    strip_date_suffix(key)
}

/// 价格查找逐段去尾：去掉网关自定义后缀，但不跨越版本号数字或定价档位词。
fn strip_cost_segment(key: &str) -> Option<String> {
    let (rest, tail) = key.rsplit_once('-')?;
    if tail.bytes().all(|b| b.is_ascii_digit()) || PRICE_TIER_SEGMENTS.contains(&tail) {
        return None;
    }
    rest.bytes()
        .any(|b| b.is_ascii_digit())
        .then(|| rest.to_owned())
}

/// 尚未进锁定目录、但有明确官方参考价的常见模型（`key` 已规范化并去掉不影响定价的后缀）。
fn family_cost(key: &str) -> Option<ModelCost> {
    let flat = |input, output, cache_read, cache_write| {
        Some(ModelCost {
            input,
            output,
            cache_read,
            cache_write,
            tiers: Vec::new(),
        })
    };
    match key {
        // GLM-5.4 尚未单独公布按量 API 价，参考 Z.ai 官方旗舰档位 GLM-5.2/5.3 标准价
        "glm-5-4" => flat(1.4, 4.4, 0.26, 0.0),
        // DeepSeek 官方 V4.1-Flash 接口 ID，锁定目录中 deepseek 渠道的官方高峰价（不含数字未进生成表）
        "deepseek-flash" => flat(0.3, 1.2, 0.006, 0.0),
        _ => None,
    }
}

/// 按模型系列推断（能力表里没有的新版本或网关自定的别名）。`key` 已规范化并去掉后缀。
fn family(key: &str) -> Option<Capabilities> {
    let caps = |context_window, max_tokens, image, reasoning| {
        Some(Capabilities {
            context_window,
            max_tokens,
            image,
            reasoning,
        })
    };
    let starts = |p: &str| key.starts_with(p);
    if starts("claude-") {
        // Claude 3 系列（3.7 除外）不支持思考
        if starts("claude-3-") && !starts("claude-3-7") {
            return caps(200_000, 8_192, true, false);
        }
        let max_tokens = if key.contains("opus-4-1") || key.ends_with("opus-4") {
            32_000
        } else {
            64_000
        };
        return caps(200_000, max_tokens, true, true);
    }
    if starts("gpt-5") {
        return caps(400_000, 128_000, true, true);
    }
    let o_series = key.len() >= 2
        && key.starts_with('o')
        && key.as_bytes()[1].is_ascii_digit()
        && key[1..].split('-').next().is_some_and(|n| n.len() == 1);
    if o_series {
        return caps(200_000, 100_000, true, true);
    }
    if starts("gpt-4-1") {
        return caps(1_047_576, 32_768, true, false);
    }
    if starts("gpt-4o") {
        return caps(128_000, 16_384, true, false);
    }
    if starts("gemini-2-5") || starts("gemini-3") || starts("gemini-4") {
        return caps(1_048_576, 65_536, true, true);
    }
    if starts("deepseek-r1") || starts("deepseek-reasoner") {
        return caps(128_000, 32_000, false, true);
    }
    // GLM-5.4（含各档位变体）：1M 上下文、最大输出 128K、能看图、支持思考。
    // 必须排在通用 glm 规则之前（那条按 200K 上下文、不能看图推断；5.2 / 5.3 已收录在能力表里，不受影响）。
    if starts("glm-5-4") {
        return caps(1_000_000, 128_000, true, true);
    }
    if ["glm-4-5", "glm-4-6", "glm-4-7", "glm-5"]
        .iter()
        .any(|p| starts(p))
    {
        return caps(200_000, 131_072, false, true);
    }
    // Kimi：k3 起 1M 上下文；k2.5 起能看图、支持思考（k2 / k2-0905 不支持，已在能力表里）
    if starts("kimi-k3") || starts("kimi-k4") {
        return caps(1_048_576, 131_072, true, true);
    }
    if [
        "kimi-k2-5",
        "kimi-k2-6",
        "kimi-k2-7",
        "kimi-k2-8",
        "kimi-k2-9",
    ]
    .iter()
    .any(|p| starts(p))
    {
        return caps(262_144, 98_304, true, true);
    }
    None
}

/// 去掉末尾一段（`a-b-c` → `a-b`）；剩下的部分不含数字（只剩系列名）时返回 None。
fn strip_segment(key: &str) -> Option<String> {
    let (rest, _) = key.rsplit_once('-')?;
    rest.bytes()
        .any(|b| b.is_ascii_digit())
        .then(|| rest.to_owned())
}

/// 查一个模型 ID 的已知能力；不认识时返回 None。
pub(crate) fn lookup(id: &str) -> Option<Capabilities> {
    let table = table();
    let mut key = normalize_model_id(id);
    // 1. 精确匹配，逐个去掉已知后缀再查
    loop {
        if let Some(caps) = table.get(&key) {
            return Some(*caps);
        }
        match strip_suffix(&key) {
            Some(shorter) => key = shorter,
            None => break,
        }
    }
    // 2. 系列规则（比逐段去尾更可靠：kimi-k2-9 不应退到不能看图的 kimi-k2）
    if let Some(caps) = family(&key) {
        return Some(caps);
    }
    // 3. 逐段去尾直到命中（每次去尾后仍先去已知后缀）
    while let Some(shorter) = strip_segment(&key) {
        key = shorter;
        let mut candidate = key.clone();
        loop {
            if let Some(caps) = table.get(&candidate) {
                return Some(*caps);
            }
            match strip_suffix(&candidate) {
                Some(shorter) => candidate = shorter,
                None => break,
            }
        }
    }
    None
}

/// 判断已保存的能力是否完全匹配已被取代的旧版自动推断结果（而不是用户手动改过的值）：
/// - `glm-5.4`（及其变体）在新增专属规则前会落到通用 `glm-5` 规则（200K 上下文、131,072 最大输出、仅文本、支持思考）。
///
/// 四项能力与旧规则完全一致时，重新获取模型时按现行规则更新；用户改过任一项时保留不动。
pub(crate) fn is_superseded_capabilities(id: &str, caps: Capabilities) -> bool {
    let mut key = normalize_model_id(id);
    while let Some(shorter) = strip_suffix(&key) {
        key = shorter;
    }
    (key == "glm-5-4" || key.starts_with("glm-5-4-"))
        && caps
            == Capabilities {
                context_window: 200_000,
                max_tokens: 131_072,
                image: false,
                reasoning: true,
            }
}

/// 查一个模型 ID 的官方参考价格（美元 / 百万 token）；免费或未知模型返回 None。
pub(crate) fn lookup_cost(id: &str) -> Option<ModelCost> {
    let raw = id.trim().to_ascii_lowercase();
    if raw.ends_with(":free") {
        return None;
    }
    let costs = cost_table();
    let mut key = normalize_cost_model_id(id);
    if let Some(cost) = costs.get(&key) {
        return Some(cost.clone());
    }
    if key.ends_with("-free") {
        return None;
    }
    let mut candidate = key.clone();
    while let Some(shorter) = strip_cost_suffix(&candidate) {
        candidate = shorter;
        if let Some(cost) = costs.get(&candidate) {
            return Some(cost.clone());
        }
        if let Some(cost) = family_cost(&candidate) {
            return Some(cost);
        }
    }
    if let Some(cost) = family_cost(&key) {
        return Some(cost);
    }
    while let Some(shorter) = strip_cost_segment(&key) {
        key = shorter;
        let mut candidate = key.clone();
        loop {
            if let Some(cost) = costs.get(&candidate) {
                return Some(cost.clone());
            }
            if let Some(cost) = family_cost(&candidate) {
                return Some(cost);
            }
            match strip_cost_suffix(&candidate) {
                Some(next) => candidate = next,
                None => break,
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn table_is_embedded_and_matches_its_format() {
        let table = table();
        assert!(table.len() > 100, "能力表应已生成并嵌入");
        for (key, caps) in table {
            assert_eq!(&normalize_model_id(key), key, "键应已规范化：{key}");
            assert!(caps.context_window > 0 && caps.max_tokens > 0, "{key}");
            assert!(caps.max_tokens <= caps.context_window, "{key}");
        }
        // 与 Core 锁定的模型目录同步由 scripts/generate-model-capabilities.test.ts 检查
        let file: serde_json::Value = serde_json::from_str(TABLE_JSON).unwrap();
        assert!(
            file["revision"]
                .as_str()
                .is_some_and(|r| r.starts_with("sha256-"))
        );
    }

    #[test]
    fn normalizes_ids() {
        assert_eq!(
            normalize_model_id(" Anthropic/Claude-Opus-4.5 "),
            "claude-opus-4-5"
        );
        assert_eq!(normalize_model_id("~openai/gpt_5.5:batch"), "gpt-5-5");
        assert_eq!(normalize_model_id("gemini-3-pro"), "gemini-3-pro");
    }

    #[test]
    fn strips_effort_variant_and_date_suffixes() {
        assert_eq!(
            strip_suffix("claude-opus-5-5-high").as_deref(),
            Some("claude-opus-5-5")
        );
        assert_eq!(strip_suffix("gpt-5-5-xhigh").as_deref(), Some("gpt-5-5"));
        assert_eq!(strip_suffix("x-thinking").as_deref(), Some("x"));
        assert_eq!(
            strip_suffix("claude-haiku-4-5-20251001").as_deref(),
            Some("claude-haiku-4-5")
        );
        assert_eq!(strip_suffix("m-2025-10-01").as_deref(), Some("m"));
        assert_eq!(strip_suffix("gpt-4o-0513").as_deref(), Some("gpt-4o"));
        assert_eq!(strip_suffix("gpt-5-5"), None);
        assert_eq!(strip_suffix("kimi-k3-1-pro").as_deref(), Some("kimi-k3-1"));
        assert_eq!(
            strip_suffix("kimi-k2-6-turbo").as_deref(),
            Some("kimi-k2-6")
        );
        assert_eq!(strip_suffix("high"), None);
        assert_eq!(strip_suffix("pro"), None);
        assert_eq!(strip_suffix("qwen3-coder"), None);
    }

    #[test]
    fn looks_up_catalog_then_family_then_nothing() {
        // 网关的推理强度变体：去掉 -high 后命中能力表
        let opus = lookup("claude-opus-5-5-high").unwrap();
        assert_eq!(opus, table()["claude-opus-5-5"]);
        assert!(opus.image && opus.reasoning);
        let gpt = lookup("gpt-5.5").unwrap();
        assert_eq!(gpt, table()["gpt-5-5"]);
        assert!(gpt.image && gpt.reasoning);
        assert_eq!(lookup("openai/GPT-5.5-high"), Some(gpt));
        // 能力表里没有的版本：按系列推断
        assert!(!table().contains_key("gemini-3-pro"));
        assert_eq!(
            lookup("gemini-3-pro"),
            Some(Capabilities {
                context_window: 1_048_576,
                max_tokens: 65_536,
                image: true,
                reasoning: true
            })
        );
        assert_eq!(
            lookup("claude-sonnet-9-thinking").map(|c| (c.context_window, c.reasoning)),
            Some((200_000, true))
        );
        assert_eq!(
            lookup("claude-3-5-sonnet-20241022").map(|c| c.reasoning),
            Some(false)
        );
        assert_eq!(lookup("o4-mini-high").map(|c| c.reasoning), Some(true));
        assert_eq!(lookup("omni-1"), None);
        // 不认识的模型（逐段去尾不会退到不含数字的系列名）
        assert_eq!(strip_segment("model-v2-beta").as_deref(), Some("model-v2"));
        assert_eq!(strip_segment("my-private-model-v2"), None);
        assert_eq!(lookup("my-private-model-v2"), None);
        assert_eq!(lookup("auto"), None);
    }

    #[test]
    fn glm_5_4_has_1m_context_and_images() {
        // 锁定的模型目录里还没有 glm-5.4：按系列规则取 1M 上下文、128K 输出、能看图、思考
        let glm54 = Capabilities {
            context_window: 1_000_000,
            max_tokens: 128_000,
            image: true,
            reasoning: true,
        };
        assert_eq!(lookup("glm-5.4"), Some(glm54));
        assert_eq!(lookup("GLM-5.4"), Some(glm54));
        assert_eq!(lookup("zai/glm-5.4-highspeed"), Some(glm54));
        assert_eq!(lookup("glm-5.4-flash-pro"), Some(glm54));
        // 已收录的旧版本仍按表取值：glm-5.3 不能看图
        assert_eq!(lookup("glm-5.3"), Some(table()["glm-5-3"]));
        assert!(!table()["glm-5-3"].image);

        // 曾落到旧通用 glm-5 规则的 GLM-5.4 判定为过时推断；改过任一项或其他模型不触发
        let legacy_glm5 = Capabilities {
            context_window: 200_000,
            max_tokens: 131_072,
            image: false,
            reasoning: true,
        };
        assert!(is_superseded_capabilities("glm-5.4", legacy_glm5));
        assert!(is_superseded_capabilities(
            "zai/glm-5.4-highspeed",
            legacy_glm5
        ));
        assert!(!is_superseded_capabilities(
            "glm-5.4",
            Capabilities {
                context_window: 100_000,
                ..legacy_glm5
            }
        ));
        assert!(!is_superseded_capabilities("glm-5.3", legacy_glm5));
        assert!(!is_superseded_capabilities("glm-5-40", legacy_glm5));
    }

    #[test]
    fn kimi_versions_and_tiers_fall_back_to_their_base_model() {
        let k3 = table()["kimi-k3"];
        assert!(k3.image && k3.reasoning && k3.context_window == 1_048_576);
        // 能力表已收录的 k3.1-pro：精确命中表里的值（含带网关前缀的 ID）
        let k31_pro = table()["kimi-k3-1-pro"];
        assert_eq!(lookup("kimi-k3.1-pro"), Some(k31_pro));
        assert_eq!(lookup("openrouter/moonshotai/kimi-k3.1-pro"), Some(k31_pro));
        // 能力表里没有的版本：去掉 -pro 后按 kimi 系列规则（1M 上下文、能看图、支持思考）
        let k3_family = Capabilities {
            context_window: 1_048_576,
            max_tokens: 131_072,
            image: true,
            reasoning: true,
        };
        assert_eq!(lookup("Kimi-K3.1"), Some(k3_family));
        assert_eq!(lookup("kimi-k3.2-pro"), Some(k3_family));
        assert_eq!(
            lookup("openrouter/moonshotai/kimi-k3.2-pro"),
            Some(k3_family)
        );
        // 带厂商前缀的 ID
        assert_eq!(lookup("moonshotai/kimi-k3"), Some(k3));
        // 档位后缀：去掉 -turbo 命中 kimi-k2-6
        let k26 = table()["kimi-k2-6"];
        assert_eq!(lookup("kimi-k2.6-turbo"), Some(k26));
        assert!(k26.image && k26.reasoning);
        // 编程套餐
        assert!(lookup("kimi-for-coding").is_some_and(|c| c.image && c.reasoning));
        // 已收录的旧版本保持原样：k2 不能看图、不支持思考
        assert_eq!(lookup("kimi-k2"), Some(table()["kimi-k2"]));
        assert!(!table()["kimi-k2"].image);
        // 系列规则：表里没有的新版本
        assert!(lookup("kimi-k4-preview").is_some_and(|c| c.image && c.reasoning));
        assert!(lookup("kimi-k2.9").is_some_and(|c| c.image && c.reasoning));
    }

    #[test]
    fn strips_trailing_segments_until_a_known_model() {
        let base = table()["grok-4-20-reasoning"];
        assert_eq!(lookup("grok-4.20-reasoning-custom"), Some(base));
        assert_eq!(lookup("x-ai/grok-4.20-reasoning-custom-v2"), Some(base));
        // -beta 不在后缀表里：去掉 -custom 一段后命中带 -beta 的条目
        assert_eq!(
            lookup("grok-4-20-reasoning-beta-custom"),
            Some(table()["grok-4-20-reasoning-beta"])
        );
        // 不会退到不含数字的系列名
        assert_eq!(lookup("grok-next-preview"), None);
    }

    #[test]
    fn cost_table_is_embedded_and_valid() {
        let costs = cost_table();
        assert!(costs.len() > 400, "价格表应已生成并嵌入");
        for (key, cost) in costs {
            assert_eq!(&normalize_model_id(key), key, "价格键应已规范化：{key}");
            assert!(
                cost.input.is_finite()
                    && cost.output.is_finite()
                    && cost.cache_read.is_finite()
                    && cost.cache_write.is_finite()
                    && cost.input >= 0.0
                    && cost.output >= 0.0
                    && cost.cache_read >= 0.0
                    && cost.cache_write >= 0.0,
                "{key}"
            );
            assert!(
                cost.input > 0.0
                    || cost.output > 0.0
                    || cost.cache_read > 0.0
                    || cost.cache_write > 0.0,
                "{key}"
            );
            for tier in &cost.tiers {
                assert!(tier.input_tokens_above > 0, "{key}");
                assert!(
                    tier.input.is_finite()
                        && tier.output.is_finite()
                        && tier.cache_read.is_finite()
                        && tier.cache_write.is_finite()
                        && tier.input >= 0.0
                        && tier.output >= 0.0
                        && tier.cache_read >= 0.0
                        && tier.cache_write >= 0.0,
                    "{key}"
                );
            }
        }
    }

    #[test]
    fn looks_up_official_costs_for_builtin_and_known_models() {
        let kimi = lookup_cost("kimi-k3.1-pro").unwrap();
        assert_eq!((kimi.input, kimi.output, kimi.cache_read), (2.0, 10.0, 0.2));
        // 已单独定价的高速变体精确命中，不退回标准价
        let kimi_fast = lookup_cost("kimi-k3.1-pro-highspeed").unwrap();
        assert_eq!(
            (kimi_fast.input, kimi_fast.output, kimi_fast.cache_read),
            (4.0, 20.0, 0.2)
        );
        // 未知高速变体不得回退到标准价
        assert_eq!(lookup_cost("kimi-k3-highspeed"), None);
        assert_eq!(lookup_cost("glm-5.3-highspeed"), None);
        assert_eq!(lookup_cost("zai/glm-5.4-highspeed"), None);

        // 保留冒号后的付费档位标记（`:batch` 命中批处理价，不误套标准价）
        let gpt54_batch = lookup_cost("gpt-5.4:batch").unwrap();
        assert_eq!(Some(&gpt54_batch), lookup_cost("gpt-5-4-batch").as_ref());
        assert_eq!((gpt54_batch.input, gpt54_batch.output), (1.25, 7.5));

        let ds = lookup_cost("deepseek-v4.1-flash").unwrap();
        assert_eq!((ds.input, ds.output, ds.cache_read), (0.3, 1.2, 0.006));
        assert_eq!(lookup_cost("deepseek-flash"), Some(ds));

        let glm54 = lookup_cost("glm-5.4").unwrap();
        assert_eq!(
            (glm54.input, glm54.output, glm54.cache_read),
            (1.4, 4.4, 0.26)
        );

        let gpt54 = lookup_cost("gpt-5.4").unwrap();
        assert_eq!(gpt54.tiers.len(), 1);
        assert_eq!(gpt54.tiers[0].input_tokens_above, 272_000);
        assert_eq!((gpt54.tiers[0].input, gpt54.tiers[0].output), (5.0, 22.5));

        assert_eq!(
            lookup_cost("claude-opus-5-5-high"),
            lookup_cost("claude-opus-5-5")
        );
        assert_eq!(
            lookup_cost("grok-4.20-reasoning-custom"),
            lookup_cost("grok-4-20-reasoning")
        );

        // 免费变体与跨档位未知模型不误套价格
        assert_eq!(lookup_cost("qwen/qwen3.6-plus:free"), None);
        assert_eq!(lookup_cost("nvidia/nemotron-3.5-lightning-free"), None);
        assert_eq!(lookup_cost("glm-5.4-flash"), None);
        assert_eq!(lookup_cost("gpt-5.9-mini"), None);
        assert_eq!(lookup_cost("my-private-model"), None);
    }
}
