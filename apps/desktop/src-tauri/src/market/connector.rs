//! 插件安装记录中的公开连接声明。凭据不进安装记录；`owner` 由本机生成，不取自索引。
use std::collections::{BTreeMap, BTreeSet};

use super::install::InstallRecord;
use super::*;

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Header {
    #[serde(default)]
    required: bool,
    #[serde(default)]
    secret: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    label: Option<BTreeMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<BTreeMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    help_url: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
pub(crate) struct Connector {
    pub(super) url: String,
    auth: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    headers: BTreeMap<String, Header>,
    #[serde(skip_serializing_if = "Option::is_none")]
    exposure: Option<String>,
    #[serde(default)]
    pub(super) owner: String,
}

/// 只持久化支持的字段，不把索引中的额外数据（尤其是值、凭据、owner）复制进安装记录。
pub(super) fn parse(raw: &Value) -> Result<Connector, MarketError> {
    let unsupported = || MarketError::Unsupported("插件的远程连接声明不受支持".into());
    let mut c: Connector = serde_json::from_value(raw.clone()).map_err(|_| unsupported())?;
    let url = reqwest::Url::parse(&c.url).map_err(|_| unsupported())?;
    let mut names = BTreeSet::new();
    if raw.get("transport").and_then(Value::as_str) != Some("http")
        || ["runtime", "entry", "args", "env"]
            .iter()
            .any(|k| raw.get(k).is_some())
        || !c.url.strip_prefix("https://").is_some_and(|s| {
            s.split('/')
                .next()
                .is_some_and(|a| !a.is_empty() && !a.contains('@'))
        })
        || c.url.contains(['\\', '?', '#'])
        || c.url.chars().any(|c| c.is_whitespace() || c.is_control())
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || c.exposure
            .as_deref()
            .is_some_and(|s| !matches!(s, "direct" | "deferred" | "codemode" | "hidden"))
        || c.headers.len() > 64
        || !c.headers.iter().all(|(key, field)| {
            let lower = key.to_ascii_lowercase();
            mcp::valid_env_name(key)
                && names.insert(lower.clone())
                && !matches!(
                    lower.as_str(),
                    "host"
                        | "connection"
                        | "content-length"
                        | "transfer-encoding"
                        | "upgrade"
                        | "accept"
                        | "content-type"
                )
                && !lower.starts_with("mcp-")
                && !lower.starts_with("proxy-")
                && raw["headers"][key].get("value").is_none()
                && raw["headers"][key].get("default").is_none()
                && field
                    .help_url
                    .as_deref()
                    .is_none_or(|u| reqwest::Url::parse(u).is_ok_and(|u| u.scheme() == "https"))
        })
        || !match c.auth.as_str() {
            "oauth" => c.headers.is_empty(),
            "apiKey" => c.headers.values().any(|h| h.required),
            _ => false,
        }
    {
        return Err(unsupported());
    }
    c.owner.clear();
    Ok(c)
}

impl Connector {
    /// 只改展示文案时保留连接；换地址、认证方式或请求头契约时必须由用户重新连接。
    fn same_contract(&self, other: &Self) -> bool {
        self.url == other.url
            && self.auth == other.auth
            && self.exposure == other.exposure
            && self.headers.len() == other.headers.len()
            && self.headers.iter().all(|(k, f)| {
                other
                    .headers
                    .get(k)
                    .is_some_and(|v| (f.required, f.secret) == (v.required, v.secret))
            })
    }

    fn is_api_key(&self) -> bool {
        self.auth == "apiKey"
    }
}

/// 公开连接契约变化时，旧版本的 API Key 备份不再适用于新端点。
pub(super) fn clears_saved_credentials(
    old: Option<&Connector>,
    target: Option<&Connector>,
) -> bool {
    old.zip(target)
        .is_some_and(|(a, b)| !a.same_contract(b) && a.is_api_key())
        || old.is_some_and(Connector::is_api_key) && target.is_none()
}

/// 薄壳最后一道检查：仍登记的连接必须先经前端退出 OAuth、移除其 mcp.json 条目。
pub(super) fn require_disconnected(
    dirs: &MarketDirs,
    record: &InstallRecord,
) -> Result<(), MarketError> {
    let Some(connector) = &record.connector else {
        return Ok(());
    };
    let fail = || invalid("无法核对插件连接，请检查本机 MCP 配置后重试");
    let file = crate::mcp_config::read(&dirs.core, None).map_err(|_| fail())?;
    let Some(text) = file.text else { return Ok(()) };
    let doc: Value = serde_json::from_str(&text).map_err(|_| fail())?;
    if !doc.is_object() || doc.get("mcpServers").is_some_and(|s| !s.is_object()) {
        return Err(fail());
    }
    let entry = &doc["mcpServers"][&record.name];
    if !connector.owner.is_empty()
        && entry["primusMarketPlugin"].as_str() == Some(&connector.owner)
        && entry["url"].as_str() == Some(&connector.url)
    {
        return Err(invalid("请先在插件详情中断开连接后重试"));
    }
    Ok(())
}

pub(super) fn installed_connector(
    dirs: &MarketDirs,
    target: Option<&Connector>,
    previous: Option<&InstallRecord>,
    id: &str,
) -> Result<Option<Connector>, MarketError> {
    let old = previous.and_then(|r| r.connector.as_ref());
    let keep = old
        .zip(target)
        .filter(|(a, b)| !a.owner.is_empty() && a.same_contract(b));
    if old.is_some()
        && keep.is_none()
        && let Some(record) = previous
    {
        require_disconnected(dirs, record)?;
    }
    Ok(target.cloned().map(|mut c| {
        c.owner = keep.map(|(a, _)| a.owner.as_str()).unwrap_or(id).to_owned();
        c
    }))
}

/// 市场插件的消息渠道声明（仅保存公开的运行时、入口与认证方式）。
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ChannelDecl {
    pub(crate) runtime: String,
    pub(crate) entry: String,
    pub(crate) auth: String,
}

/// 校验并解析插件版本里的 `channel` 声明。
pub(super) fn parse_channel(raw: &Value) -> Result<ChannelDecl, MarketError> {
    let unsupported = || MarketError::Unsupported("插件的渠道声明不受支持".into());
    let c: ChannelDecl = serde_json::from_value(raw.clone()).map_err(|_| unsupported())?;
    let Some(parts) = crate::skill_archive::safe_parts(&c.entry) else {
        return Err(unsupported());
    };
    let entry_ok = c.entry.len() <= 260
        && parts.first().copied() == Some("channel")
        && (parts.len() == 2 || parts.len() == 3)
        && parts.iter().all(|p| !p.starts_with('.'))
        && parts.last().is_some_and(|f| f.ends_with(".js"));
    if c.runtime != "node" || c.auth != "qr" || !entry_ok {
        return Err(unsupported());
    }
    Ok(c)
}
