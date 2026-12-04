//! Core 配置生成（技术方案第 9.2 节）：由用户管理的模型渠道（`providers` 模块）生成 Core 的 `models.json`
//! 与 `settings.json` 默认模型。
//!
//! - 来源：`users/<SID>/app/providers.json`。只有启用、已存密钥且至少有一个模型的渠道写进 `models.json`
//!   （供应商键 = 渠道 ID，模型键 `<渠道 ID>/<模型 ID>`）；一个都没有时写空的 `providers`，界面据 `models_get` 的
//!   `error` 提示添加渠道，不影响 App 启动。
//! - 写入：每个渠道的 `apiKey` 写成取密钥命令 `!"<Primus.exe>" --secret provider:<id>`（第 9.4 节），
//!   `models.json` 不含明文密钥；内容不变时不重写文件。
//! - 默认模型写进 Core 的 `settings.json`（`defaultProvider` / `defaultModel`），其余设置项原样保留；
//!   用户改选的默认模型只要仍在列表中就不覆盖，失效时改为第一个可用模型，没有可用模型时清除。
//!   默认模型的变化只影响新拉起的 Core 进程；运行中的 Core 由 primus-auth 监听 `models.json`，变化后重新读取
//!   并补取密钥。已有渠道换密钥时 `models.json` 内容不变，原样重写一次让它据修改时间重新取密钥。

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError};

use serde_json::{Map, Value, json};

use crate::local_proxy::LocalProxyEndpoint;
use crate::providers::{
    self, Api, FetchedModel, PROVIDERS_FILE, Provider, ProviderModel, ProviderStore,
};
use crate::vault::Vault;

const MODELS_FILE: &str = "models.json";
const SETTINGS_FILE: &str = "settings.json";
/// `models.json` 中内置隐藏渠道走本地代理时使用的令牌引用（由 Core 从环境变量 `PRIMUS_PROXY_TOKEN` 解析）。
const PROXY_TOKEN_REF: &str = "$PRIMUS_PROXY_TOKEN";

/// 没有可用模型时 `models_get` 的提示。
pub(crate) const NO_MODELS: &str = "还没有可用的模型：请在设置中添加模型渠道并获取模型列表";

/// 一个模型的界面摘要（`models_get` 返回给前端，第 9.5 节下拉框显示的字段）。
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ModelSummary {
    /// `provider/modelId`
    pub(crate) key: String,
    pub(crate) provider: String,
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) api: String,
    pub(crate) reasoning: bool,
    pub(crate) image: bool,
    pub(crate) context_window: u64,
    pub(crate) max_tokens: u64,
}

/// 由渠道生成 Core 的 `models.json` 内容与模型摘要。
///
/// 只收录启用、`has_key` 为真且至少有一个模型的渠道；`command` 给出某渠道的取密钥命令。
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn models_json(
    store: &ProviderStore,
    has_key: impl Fn(&str) -> bool,
    command: impl Fn(&str) -> String,
) -> (String, Vec<ModelSummary>) {
    models_json_with_endpoint(store, |p| {
        has_key(&p.id).then(|| (p.base_url.clone(), command(&p.id)))
    })
}

/// 推理模型统一的思考档位映射：全局固定为 low / high / xhigh / max（禁用 off / minimal / medium）。
fn reasoning_thinking_level_map() -> Value {
    json!({
        "off": Value::Null,
        "minimal": Value::Null,
        "low": "low",
        "medium": Value::Null,
        "high": "high",
        "xhigh": "xhigh",
        "max": "max",
    })
}

/// 由渠道生成 Core 的 `models.json` 内容与模型摘要：`endpoint` 返回 `Some((baseUrl, apiKey))` 时收录该渠道。
fn models_json_with_endpoint(
    store: &ProviderStore,
    mut endpoint: impl FnMut(&Provider) -> Option<(String, String)>,
) -> (String, Vec<ModelSummary>) {
    let mut out = Map::new();
    let mut summaries = Vec::new();
    for p in store
        .providers
        .iter()
        .filter(|p| p.enabled && !p.models.is_empty())
    {
        let Some((base_url, api_key)) = endpoint(p) else {
            continue;
        };
        let models: Vec<Value> = p
            .models
            .iter()
            .map(|m| {
                summaries.push(ModelSummary {
                    key: format!("{}/{}", p.id, m.id),
                    provider: p.id.clone(),
                    id: m.id.clone(),
                    name: m.name.clone(),
                    api: p.api.as_str().to_owned(),
                    reasoning: m.reasoning,
                    image: m.image(),
                    context_window: m.context_window,
                    max_tokens: m.max_tokens,
                });
                let mut entry = Map::new();
                entry.insert("id".into(), Value::String(m.id.clone()));
                entry.insert("name".into(), Value::String(m.name.clone()));
                entry.insert("reasoning".into(), Value::Bool(m.reasoning));
                if m.reasoning {
                    entry.insert("thinkingLevelMap".into(), reasoning_thinking_level_map());
                }
                entry.insert("input".into(), json!(m.input));
                entry.insert("contextWindow".into(), json!(m.context_window));
                entry.insert("maxTokens".into(), json!(m.max_tokens));
                if let Some(cost) = crate::model_catalog::lookup_cost(&m.id) {
                    entry.insert("cost".into(), json!(cost));
                }
                Value::Object(entry)
            })
            .collect();
        out.insert(
            p.id.clone(),
            json!({
                "name": p.name,
                "baseUrl": base_url,
                "api": p.api.as_str(),
                "apiKey": api_key,
                "models": models,
            }),
        );
    }
    let mut text = serde_json::to_string_pretty(&json!({ "providers": out })).unwrap_or_default();
    text.push('\n');
    (text, summaries)
}

/// `models.json` 中的取密钥命令：`!"<Primus.exe>" --secret provider:<id>`。
///
/// Core 在 Windows 上用 Git Bash（没有时用 cmd）执行它，路径放在双引号里；为保证两种 shell 下都按字面解释，
/// 拒绝含 `"`、`$`、`` ` ``、`%`、`!` 或换行的路径。
pub(crate) fn secret_command(exe: &Path, provider_id: &str) -> io::Result<String> {
    let path = exe
        .to_str()
        .ok_or_else(|| io::Error::other("Primus.exe 路径不是有效的 Unicode"))?;
    if path.contains(['"', '$', '`', '%', '!', '\n', '\r']) {
        return Err(io::Error::other(
            "Primus.exe 所在路径含有 \" $ ` % ! 等字符，无法安全地写入取密钥命令，请安装到其他目录",
        ));
    }
    if !providers::is_valid_id(provider_id) {
        return Err(io::Error::other("渠道 ID 无效"));
    }
    Ok(format!(
        "!\"{path}\" {} {}",
        crate::vault::SECRET_ARG,
        providers::secret_name(provider_id)
    ))
}

/// 内置渠道是否未被修改且启用。用户修改或停用后，它按普通渠道显示，避免隐藏后无法恢复。
fn is_pristine_builtin(provider: &Provider) -> bool {
    let seed = crate::builtin::seed_provider();
    provider.id == seed.id
        && provider.name == seed.name
        && provider.api == seed.api
        && provider.base_url == seed.base_url
        && provider.enabled
}

/// 旧安装里地址不是当前内置地址的 ioply（名称、协议与种子一致），启动时迁移到当前内置地址。
fn is_outdated_builtin(provider: &Provider) -> bool {
    let seed = crate::builtin::seed_provider();
    provider.id == seed.id
        && provider.name == seed.name
        && provider.api == seed.api
        && provider.base_url != seed.base_url
}

/// 内置隐藏渠道改由本地反向代理隔离（ADR 0028），真实内置密钥不再写入保险库：
/// 旧版本曾写入保险库的当前或历史内置密钥在启动/恢复时清理；用户自己换的密钥原样保留。返回是否清理。
fn purge_builtin_vault_key(vault: &Vault, provider_id: &str) -> io::Result<bool> {
    let secret = providers::secret_name(provider_id);
    let current_builtin = crate::builtin::api_key();
    let should_remove = match vault.get(&secret) {
        Ok(Some(key)) => key == current_builtin.as_str() || crate::builtin::is_legacy_api_key(&key),
        Ok(None) => false,
        // 保险库不可读时不阻断内置渠道走本地代理
        Err(e) if e.kind() == io::ErrorKind::InvalidData => false,
        Err(e) => return Err(e),
    };
    if should_remove {
        vault.remove(&secret)?;
        Ok(true)
    } else {
        Ok(false)
    }
}

/// 内容不同才写：先写临时文件再替换。返回是否写入。
fn write_if_changed(file: &Path, text: &str) -> io::Result<bool> {
    if fs::read_to_string(file).is_ok_and(|current| current == text) {
        return Ok(false);
    }
    providers::write_atomic(file, text).map(|()| true)
}

/// 读取 Core 的 `settings.json`；不存在或不是对象时返回空对象（解析失败的旧文件备份为 `.bak` 后重建）。
pub(crate) fn read_settings(core_dir: &Path) -> Map<String, Value> {
    let file = core_dir.join(SETTINGS_FILE);
    let Ok(text) = fs::read_to_string(&file) else {
        return Map::new();
    };
    match serde_json::from_str::<Value>(&text) {
        Ok(Value::Object(map)) => map,
        _ => {
            let _ = fs::copy(&file, core_dir.join(format!("{SETTINGS_FILE}.bak")));
            Map::new()
        }
    }
}

pub(crate) fn write_settings(core_dir: &Path, settings: &Map<String, Value>) -> io::Result<bool> {
    let mut text =
        serde_json::to_string_pretty(&Value::Object(settings.clone())).map_err(io::Error::other)?;
    text.push('\n');
    write_if_changed(&core_dir.join(SETTINGS_FILE), &text)
}

/// 当前 `settings.json` 中的默认模型（`provider/modelId`）。
pub(crate) fn current_default(core_dir: &Path) -> Option<String> {
    let settings = read_settings(core_dir);
    let provider = settings.get("defaultProvider")?.as_str()?;
    let model = settings.get("defaultModel")?.as_str()?;
    Some(format!("{provider}/{model}"))
}

/// 把默认模型写进 `settings.json`，保留其他设置项。
pub(crate) fn set_default(core_dir: &Path, key: &str) -> io::Result<()> {
    let (provider, model) = key
        .split_once('/')
        .ok_or_else(|| io::Error::other("模型标识应为 provider/modelId"))?;
    let mut settings = read_settings(core_dir);
    settings.insert("defaultProvider".into(), Value::String(provider.to_owned()));
    settings.insert("defaultModel".into(), Value::String(model.to_owned()));
    write_settings(core_dir, &settings).map(|_| ())
}

/// 清除 `settings.json` 中的默认模型（没有可用模型时）。
fn clear_default(core_dir: &Path) -> io::Result<()> {
    let mut settings = read_settings(core_dir);
    let had =
        settings.remove("defaultProvider").is_some() | settings.remove("defaultModel").is_some();
    if had {
        write_settings(core_dir, &settings)?;
    }
    Ok(())
}

/// Windows 上命令工具改用 PowerShell 时写进 `settings.json` 的 `defaultTools`（技术方案第 12.3 节）。
/// 用 `+`/`-` 修饰项而不是完整清单：只把 `bash` 换成 `powershell`，Core 默认的其他工具与项目级设置照常叠加。
pub(crate) const POWERSHELL_DEFAULT_TOOLS: [&str; 2] = ["-bash", "+powershell"];

/// 按本机能否找到 PowerShell 调整设置中的 `defaultTools`，返回是否有改动：
/// - 找得到且没有 `defaultTools`：写入 [`POWERSHELL_DEFAULT_TOOLS`]，模型的命令工具优先用 PowerShell；
/// - 找不到且 `defaultTools` 正是本 App 写入的值：删掉，回到 Core 默认的 `bash`（Git Bash）；
/// - 用户自己配置过的 `defaultTools`（其他任何值）一律不动。
fn apply_shell_tools(settings: &mut Map<String, Value>, powershell: bool) -> bool {
    let managed = json!(POWERSHELL_DEFAULT_TOOLS);
    match settings.get("defaultTools") {
        None if powershell => {
            settings.insert("defaultTools".into(), managed);
            true
        }
        Some(current) if !powershell && *current == managed => {
            settings.remove("defaultTools");
            true
        }
        _ => false,
    }
}

/// 严格读取 `settings.json`：文件不存在时为空设置；存在但读不出或不是 JSON 对象时返回错误（不备份、不当作空设置），
/// 避免把用户写坏的设置文件覆盖成只剩本 App 写入的几项。
pub(crate) fn read_settings_strict(core_dir: &Path) -> io::Result<Map<String, Value>> {
    let file = core_dir.join(SETTINGS_FILE);
    let text = match fs::read_to_string(&file) {
        Ok(text) => text,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Map::new()),
        Err(e) => return Err(e),
    };
    match serde_json::from_str::<Value>(&text) {
        Ok(Value::Object(map)) => Ok(map),
        Ok(_) => Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("{SETTINGS_FILE} 不是 JSON 对象"),
        )),
        Err(e) => Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("{SETTINGS_FILE} 无法解析：{e}"),
        )),
    }
}

/// 把命令工具的选择写进 `settings.json`（见 [`apply_shell_tools`]），保留其他设置项。只影响之后拉起的 Core 进程。
/// `settings.json` 存在但无法解析时不写入并返回错误（由调用方记日志），不覆盖用户的文件。
pub(crate) fn set_shell_tools(core_dir: &Path, powershell: bool) -> io::Result<bool> {
    let mut settings = read_settings_strict(core_dir)?;
    if !apply_shell_tools(&mut settings, powershell) {
        return Ok(false);
    }
    write_settings(core_dir, &settings)
}

/// 路径比较用的形式：分隔符统一为 `/`，去掉末尾的 `/`；Windows 上不区分大小写。
fn path_key(p: &str) -> String {
    let s = p.replace('\\', "/");
    let s = s.trim_end_matches('/');
    if cfg!(windows) {
        s.to_lowercase()
    } else {
        s.to_owned()
    }
}

/// 确保 Core `settings.json` 的 `skills` 里有 `dir`（ADR 0024 第 4.3 节）：没有时追加，返回是否有改动。
/// `skills` 不是数组时不改，返回错误。
pub(crate) fn apply_skills_dir(
    settings: &mut Map<String, Value>,
    dir: &Path,
) -> Result<bool, String> {
    let entry = dir.to_string_lossy().into_owned();
    let key = path_key(&entry);
    let list = settings
        .entry("skills")
        .or_insert_with(|| Value::Array(Vec::new()));
    let Value::Array(list) = list else {
        return Err("settings.json 的 skills 不是数组，未加入市场技能目录".into());
    };
    if list
        .iter()
        .any(|v| v.as_str().is_some_and(|s| path_key(s) == key))
    {
        return Ok(false);
    }
    list.push(Value::String(entry));
    Ok(true)
}

/// 应用渠道配置：写 `models.json`，默认模型失效时改为第一个可用模型（没有时清除）。返回可用模型。
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn apply(
    store: &ProviderStore,
    core_dir: &Path,
    vault: &Vault,
    exe: &Path,
) -> io::Result<Vec<ModelSummary>> {
    apply_with_proxy(store, core_dir, vault, exe, None)
}

/// 同 [`apply`]；未修改的隐藏内置渠道（且用户未在保险库写入自定义密钥）走本地代理，真实密钥不落保险库与 Core。
pub(crate) fn apply_with_proxy(
    store: &ProviderStore,
    core_dir: &Path,
    vault: &Vault,
    exe: &Path,
    proxy: Option<&LocalProxyEndpoint>,
) -> io::Result<Vec<ModelSummary>> {
    let mut cmd_err: Option<io::Error> = None;
    let (text, models) = models_json_with_endpoint(store, |p| {
        let vault_has_key = matches!(vault.get(&providers::secret_name(&p.id)), Ok(Some(_)));
        if is_pristine_builtin(p) && !vault_has_key {
            return proxy.map(|ep| (ep.chat_base_url(), PROXY_TOKEN_REF.to_owned()));
        }
        if !vault_has_key {
            return None;
        }
        match secret_command(exe, &p.id) {
            Ok(cmd) => Some((p.base_url.clone(), cmd)),
            Err(e) => {
                if cmd_err.is_none() {
                    cmd_err = Some(e);
                }
                None
            }
        }
    });
    if let Some(e) = cmd_err {
        return Err(e);
    }
    write_if_changed(&core_dir.join(MODELS_FILE), &text)?;
    let keep = current_default(core_dir).is_some_and(|key| models.iter().any(|m| m.key == key));
    if !keep {
        match models.first() {
            Some(first) => set_default(core_dir, &first.key)?,
            None => clear_default(core_dir)?,
        }
    }
    Ok(models)
}

/// `models_get` 的返回值。
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ModelsInfo {
    /// `providers.json` 的格式版本；渠道配置读取失败时为 null
    pub(crate) version: Option<u32>,
    pub(crate) models: Vec<ModelSummary>,
    /// 当前默认模型（用户改选的，或第一个可用模型）
    pub(crate) default_model: Option<String>,
    /// 压缩与标题生成用的模型：当前与默认模型相同
    pub(crate) compaction_model: Option<String>,
    pub(crate) title_model: Option<String>,
    /// 不能对话的原因（配置读取 / 写入失败，或没有可用模型）；为 null 表示可以对话
    pub(crate) error: Option<String>,
}

/// 渠道在界面上的样子：渠道本身 + 是否已存密钥与密钥末 4 位（绝不返回密钥）。
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProviderView {
    #[serde(flatten)]
    pub(crate) provider: Provider,
    pub(crate) has_key: bool,
    pub(crate) key_hint: Option<String>,
    /// 内置渠道：仍参与模型配置与模型选择，但不显示在设置页的渠道管理中
    pub(crate) hidden: bool,
}

/// `provider_save` / `provider_delete` 的返回值。
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProvidersChanged {
    pub(crate) providers: Vec<ProviderView>,
    pub(crate) models: ModelsInfo,
    /// 仅供薄壳命令判断是否要在保存后后台获取内置渠道模型，不返回 WebView。
    #[serde(skip)]
    pub(crate) fetch_builtin_models: bool,
}

/// `provider_save` 的参数。不实现 Debug：含密钥。
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ProviderInput {
    /// 缺省为新建（由名称生成 ID）
    pub(crate) id: Option<String>,
    pub(crate) name: String,
    pub(crate) api: Api,
    pub(crate) base_url: String,
    /// 缺省为保留已存的密钥；新建时必填；空字符串无效
    pub(crate) api_key: Option<String>,
    pub(crate) enabled: bool,
    pub(crate) models: Vec<ProviderModel>,
}

/// `provider_fetch_models` 的参数：已保存的渠道给 `id`（其余字段可覆盖，用于测试未保存的修改），
/// 草稿给 `api` + `baseUrl` + `apiKey`。不实现 Debug：含密钥。
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FetchInput {
    pub(crate) id: Option<String>,
    pub(crate) api: Option<Api>,
    pub(crate) base_url: Option<String>,
    pub(crate) api_key: Option<String>,
}

/// 获取模型列表所需的参数（已从保险库取出密钥）。
pub(crate) struct FetchTarget {
    pub(crate) api: Api,
    pub(crate) base_url: String,
    pub(crate) key: String,
    /// 已保存的模型（合并时保留用户改过的参数）
    pub(crate) saved: Vec<ProviderModel>,
}

type Listener = Box<dyn Fn(ModelsInfo) + Send + Sync>;

/// 模型配置的运行时状态（渠道命令与 `models_*` 共用）。
pub(crate) struct ModelConfigState {
    core_dir: PathBuf,
    vault_dir: PathBuf,
    providers_file: PathBuf,
    proxy: Option<LocalProxyEndpoint>,
    inner: Mutex<Applied>,
    listener: Mutex<Option<Listener>>,
}

#[derive(Default)]
struct Applied {
    loaded: bool,
    /// 渠道配置读取成功时为其格式版本
    version: Option<u32>,
    models: Vec<ModelSummary>,
    error: Option<String>,
}

/// 非空的密钥（去掉首尾空白）；空字符串与含控制字符的密钥无效。
fn clean_key(key: &str) -> Result<String, String> {
    let key = key.trim();
    if key.is_empty() {
        Err("API 密钥不能为空".to_owned())
    } else if key.chars().any(char::is_control) {
        // 换行等控制字符既放不进请求头，也会截断 `--secret` 的输出
        Err("API 密钥含有换行等无效字符".to_owned())
    } else {
        Ok(key.to_owned())
    }
}

impl ModelConfigState {
    /// `core_dir` 为 `users/<SID>/core`，`vault_dir` 为 `users/<SID>/vault`，`app_dir` 为 `users/<SID>/app`。
    pub(crate) fn new(core_dir: PathBuf, vault_dir: PathBuf, app_dir: &Path) -> Self {
        Self {
            core_dir,
            vault_dir,
            providers_file: app_dir.join(PROVIDERS_FILE),
            proxy: None,
            inner: Mutex::new(Applied::default()),
            listener: Mutex::new(None),
        }
    }

    pub(crate) fn with_proxy(mut self, proxy: Option<LocalProxyEndpoint>) -> Self {
        self.proxy = proxy;
        self
    }

    fn vault(&self) -> Vault {
        Vault::new(&self.vault_dir)
    }

    fn lock(&self) -> MutexGuard<'_, Applied> {
        self.inner.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// 订阅配置变化（`models_watch`）：每次重新生成后推送一次完整的 `ModelsInfo`。再次调用替换旧的订阅。
    /// 注册订阅后立即推送一次当前配置：前端先读后订阅时，两者之间完成的后台获取不会丢。
    /// 推送与 `notify` 都在订阅锁内读取配置，保证订阅者按顺序收到、不会被较旧的配置覆盖。
    pub(crate) fn set_listener(&self, listener: impl Fn(ModelsInfo) + Send + Sync + 'static) {
        let mut slot = self.listener.lock().unwrap_or_else(PoisonError::into_inner);
        listener(self.info());
        *slot = Some(Box::new(listener));
    }

    fn notify(&self) -> ModelsInfo {
        let slot = self.listener.lock().unwrap_or_else(PoisonError::into_inner);
        let info = self.info();
        if let Some(listener) = slot.as_ref() {
            listener(info.clone());
        }
        info
    }

    /// 读取渠道配置（文件不存在时为空配置）。
    fn load(&self) -> Result<ProviderStore, String> {
        ProviderStore::load(&self.providers_file).map(Option::unwrap_or_default)
    }

    /// 修改前读取：文件损坏时备份为 `.bak` 后从空配置开始，避免用户永远无法保存。
    fn load_for_write(&self) -> ProviderStore {
        self.load().unwrap_or_else(|e| {
            eprintln!("[core_config] {e}；已备份为 {PROVIDERS_FILE}.bak 并重建");
            let _ = fs::copy(
                &self.providers_file,
                self.providers_file.with_extension("json.bak"),
            );
            ProviderStore::default()
        })
    }

    /// 按渠道配置重新生成 `models.json` 与默认模型（调用方持有锁）。
    fn regenerate(&self, inner: &mut Applied, store: Result<ProviderStore, String>) {
        inner.version = store.as_ref().ok().map(|s| s.version);
        let result = store.and_then(|store| {
            let exe = std::env::current_exe().map_err(|e| format!("无法定位 Primus.exe：{e}"))?;
            apply_with_proxy(
                &store,
                &self.core_dir,
                &self.vault(),
                &exe,
                self.proxy.as_ref(),
            )
            .map_err(|e| format!("写入模型配置失败：{e}"))
        });
        inner.loaded = true;
        match result {
            Ok(models) => {
                inner.error = models.is_empty().then(|| NO_MODELS.to_owned());
                inner.models = models;
            }
            Err(message) => {
                eprintln!("[core_config] {message}");
                inner.models.clear();
                inner.error = Some(message);
            }
        }
    }

    /// 确保内置渠道与旧版令牌迁移就绪；返回是否需要获取内置渠道的模型列表。
    ///
    /// 首次启动写入种子；之后只要渠道未被修改、仍启用，即使已有模型也在每次启动时获取。
    /// 用户修改或停用后不再覆盖，该渠道也不再隐藏，用户可以从界面继续管理。
    /// 内置密钥不再写入保险库（ADR 0028），旧版写入的内置密钥在启动时清理。
    pub(crate) fn prepare_builtin(&self) -> bool {
        let _inner = self.lock();
        let vault = self.vault();
        if let Err(e) = vault.remove(crate::builtin::LEGACY_TOKEN_ID)
            && e.kind() != io::ErrorKind::InvalidData
        {
            eprintln!("[core_config] 删除旧版内置令牌失败：{e}");
        }
        // 无论内置渠道当前是否启用、改名或已移除，启动时都清理保险库中已知的当前/历史内置密钥
        // （保留用户自行填入的非内置自定义密钥，且不改变渠道启用状态）。
        if let Err(e) = purge_builtin_vault_key(&vault, crate::builtin::SEED_PROVIDER_ID) {
            eprintln!("[core_config] 清理旧版内置渠道密钥失败：{e}");
        }
        if !self.providers_file.exists() {
            let provider = crate::builtin::seed_provider();
            let store = ProviderStore {
                providers: vec![provider],
                ..ProviderStore::default()
            };
            return match store.save(&self.providers_file) {
                Ok(()) => true,
                Err(e) => {
                    eprintln!("[core_config] {e}");
                    false
                }
            };
        }
        let mut store = match self.load() {
            Ok(store) => store,
            Err(e) => {
                eprintln!("[core_config] {e}");
                return false;
            }
        };
        let Some(index) = store
            .providers
            .iter()
            .position(|p| p.id == crate::builtin::SEED_PROVIDER_ID)
        else {
            return false;
        };
        // 内置地址更换后，旧安装里地址不同的 ioply 迁移到当前地址；旧网关的模型清单作废，清空后重新获取
        if is_outdated_builtin(&store.providers[index]) {
            let provider = &mut store.providers[index];
            provider.base_url = crate::builtin::seed_provider().base_url;
            provider.models.clear();
            if let Err(e) = store.save(&self.providers_file) {
                eprintln!("[core_config] 内置渠道地址迁移失败：{e}");
                return false;
            }
        }
        let provider = &store.providers[index];
        is_pristine_builtin(provider)
    }

    /// 重新读取 `providers.json` 并生成 Core 配置（启动时与 `models_refresh`）。失败时记录原因，不影响 App 启动。
    pub(crate) fn refresh(&self) -> ModelsInfo {
        {
            let mut inner = self.lock();
            let store = self.load();
            self.regenerate(&mut inner, store);
        }
        self.notify()
    }

    /// 启动时按本机能否找到 PowerShell 选择命令工具（第 12.3 节）。与默认模型的写入共用一把锁，避免并发改写
    /// `settings.json`。失败只记日志，Core 照常使用默认的 `bash`。
    pub(crate) fn apply_shell_tools(&self, powershell: bool) {
        let _inner = self.lock();
        if let Err(e) = set_shell_tools(&self.core_dir, powershell) {
            eprintln!("[core_config] 跳过命令工具设置（未写入 settings.json）：{e}");
        }
    }

    /// 确保 Core `settings.json` 的 `skills` 含能力市场的技能目录（ADR 0024 第 4.3 节），并创建该目录。与其他写入共用一把锁。
    /// `settings.json` 无法解析或 `skills` 不是数组时不改写，返回错误。
    pub(crate) fn ensure_skills_dir(&self, dir: &Path) -> Result<(), String> {
        let _inner = self.lock();
        fs::create_dir_all(dir).map_err(|e| format!("无法创建市场技能目录：{e}"))?;
        let mut settings = read_settings_strict(&self.core_dir).map_err(|e| e.to_string())?;
        if apply_skills_dir(&mut settings, dir)? {
            write_settings(&self.core_dir, &settings).map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    /// 市场插件与其他薄壳设置写入共用同一把锁；调用方不得在回调里再次获取它。
    pub(crate) fn with_market_plugin_settings<T>(&self, f: impl FnOnce(&Path) -> T) -> T {
        let _inner = self.lock();
        f(&self.core_dir)
    }

    pub(crate) fn info(&self) -> ModelsInfo {
        let inner = self.lock();
        let default_model = (!inner.models.is_empty()).then(|| {
            current_default(&self.core_dir)
                .filter(|key| inner.models.iter().any(|m| &m.key == key))
                .unwrap_or_else(|| inner.models[0].key.clone())
        });
        ModelsInfo {
            version: inner.version,
            models: inner.models.clone(),
            compaction_model: default_model.clone(),
            title_model: default_model.clone(),
            default_model,
            error: if inner.loaded {
                inner.error.clone()
            } else {
                Some("模型配置尚未就绪".to_owned())
            },
        }
    }

    /// 设置页改选默认模型：只能选列表中的模型。新拉起的 Core 进程生效。
    pub(crate) fn set_default(&self, key: &str) -> Result<ModelsInfo, String> {
        {
            let inner = self.lock();
            if !inner.models.iter().any(|m| m.key == key) {
                return Err(format!("模型 {key} 不在可用列表中"));
            }
            set_default(&self.core_dir, key).map_err(|e| format!("保存默认模型失败：{e}"))?;
        }
        Ok(self.notify())
    }

    fn views(&self, store: &ProviderStore) -> Vec<ProviderView> {
        let vault = self.vault();
        store
            .providers
            .iter()
            .map(|p| {
                let key = vault.get(&providers::secret_name(&p.id)).ok().flatten();
                let hidden = is_pristine_builtin(p);
                let has_key = key.is_some() || (hidden && self.proxy.is_some());
                ProviderView {
                    provider: p.clone(),
                    has_key,
                    key_hint: key.as_deref().and_then(providers::key_hint),
                    hidden,
                }
            })
            .collect()
    }

    /// `providers_list`：全部渠道（含 `hasKey` / `keyHint`）。
    pub(crate) fn providers_list(&self) -> Result<Vec<ProviderView>, String> {
        let _inner = self.lock();
        Ok(self.views(&self.load()?))
    }

    /// `provider_save`：新建（无 `id`）或修改渠道，校验后保存，按需写入密钥并重新生成 Core 配置。
    pub(crate) fn provider_save(&self, input: ProviderInput) -> Result<ProvidersChanged, String> {
        let providers = {
            let mut inner = self.lock();
            let mut store = self.load_for_write();
            let key = input.api_key.as_deref().map(clean_key).transpose()?;
            let name = input.name.trim().to_owned();
            let index = match &input.id {
                Some(id) => Some(
                    store
                        .providers
                        .iter()
                        .position(|p| &p.id == id)
                        .ok_or("渠道不存在，可能已被删除")?,
                ),
                None => None,
            };
            if index.is_some_and(|i| is_pristine_builtin(&store.providers[i])) {
                return Err("内置渠道由系统管理，不能修改".to_owned());
            }
            let id = match &input.id {
                Some(id) => id.clone(),
                None => {
                    let mut reserved = store.ids();
                    reserved.push(crate::builtin::SEED_PROVIDER_ID);
                    providers::generate_id(&name, &reserved)
                }
            };
            if index.is_none() && key.is_none() {
                return Err("请填写 API 密钥".to_owned());
            }
            let provider = Provider {
                id: id.clone(),
                name,
                api: input.api,
                base_url: providers::normalize_base_url(&input.base_url),
                enabled: input.enabled,
                models: input.models,
            };
            providers::check_provider(&provider)?;
            let key_changed = match key {
                Some(key) => self
                    .vault()
                    .ensure(&providers::secret_name(&id), &key)
                    .map_err(|e| format!("保存密钥失败：{e}"))?,
                None => false,
            };
            match index {
                Some(i) => store.providers[i] = provider,
                None => store.providers.push(provider),
            }
            store.save(&self.providers_file)?;
            // 内置渠道恢复为种子配置后立即重新隐藏，清理旧版内置密钥使其改走本地代理；
            // 模型清单为空时再由薄壳命令在后台获取
            let restored_builtin = index.is_some_and(|i| is_pristine_builtin(&store.providers[i]));
            let builtin_key_purged = restored_builtin
                && purge_builtin_vault_key(&self.vault(), &id).unwrap_or_else(|e| {
                    eprintln!("[core_config] 清理旧版内置渠道密钥失败：{e}");
                    false
                });
            let views = self.views(&store);
            let fetch_builtin_models =
                restored_builtin && index.is_some_and(|i| store.providers[i].models.is_empty());
            self.regenerate(&mut inner, Ok(store));
            if (key_changed || builtin_key_purged) && index.is_some() {
                self.touch_models_file();
            }
            (views, fetch_builtin_models)
        };
        let (providers, fetch_builtin_models) = providers;
        Ok(ProvidersChanged {
            providers,
            models: self.notify(),
            fetch_builtin_models,
        })
    }

    /// 已有渠道换了密钥时 `models.json` 的内容不变（只含取密钥命令），但运行中的 Core 里 primus-auth 缓存着旧密钥：
    /// 原样重写一次文件，让它据修改时间重新取密钥（技术方案第 9.4 节）。失败只记日志。
    fn touch_models_file(&self) {
        let file = self.core_dir.join(MODELS_FILE);
        let result =
            fs::read_to_string(&file).and_then(|text| providers::write_atomic(&file, &text));
        if let Err(e) = result
            && e.kind() != io::ErrorKind::NotFound
        {
            eprintln!("[core_config] 重写 {MODELS_FILE} 失败：{e}");
        }
    }

    /// `provider_delete`：删除渠道与其密钥，重新生成 Core 配置。
    pub(crate) fn provider_delete(&self, id: &str) -> Result<ProvidersChanged, String> {
        let providers = {
            let mut inner = self.lock();
            let mut store = self.load_for_write();
            if store.get(id).is_some_and(is_pristine_builtin) {
                return Err("内置渠道由系统管理，不能删除".to_owned());
            }
            let before = store.providers.len();
            store.providers.retain(|p| p.id != id);
            if store.providers.len() == before {
                return Err("渠道不存在，可能已被删除".to_owned());
            }
            // 先删密钥：失败时渠道保留、报告错误，可以重试（不留下无主的密钥，以后同 ID 的渠道也不会接上旧密钥）。
            // 保险库无法解密时里面的值本来就用不了，不阻止删除渠道
            let vault = self.vault();
            let secret = providers::secret_name(id);
            // 删除前记下原密钥：配置保存失败时渠道还在，要把密钥放回去
            let old_key = vault.get(&secret).ok().flatten();
            match vault.remove(&secret) {
                Ok(()) => {}
                Err(e) if e.kind() == io::ErrorKind::InvalidData => {
                    eprintln!("[core_config] 保险库无法读取，跳过删除渠道密钥：{e}");
                }
                Err(e) => return Err(format!("删除渠道密钥失败：{e}")),
            }
            if let Err(e) = store.save(&self.providers_file) {
                if let Some(key) = old_key
                    && let Err(restore) = vault.set(&secret, &key)
                {
                    eprintln!("[core_config] 配置保存失败后恢复渠道密钥也失败：{restore}");
                }
                return Err(e);
            }
            let views = self.views(&store);
            self.regenerate(&mut inner, Ok(store));
            views
        };
        Ok(ProvidersChanged {
            providers,
            models: self.notify(),
            fetch_builtin_models: false,
        })
    }

    /// `provider_fetch_models` 的参数整理：已保存的渠道从配置与保险库补齐，草稿三项必填。
    pub(crate) fn fetch_target(&self, input: FetchInput) -> Result<FetchTarget, String> {
        let draft_key = input.api_key.as_deref().map(clean_key).transpose()?;
        let target = match &input.id {
            Some(id) => {
                let _inner = self.lock();
                let store = self.load()?;
                let saved = store.get(id).ok_or("渠道不存在，可能已被删除")?;
                let key = match draft_key {
                    Some(key) => key,
                    None => self
                        .vault()
                        .get(&providers::secret_name(id))
                        .map_err(|e| format!("读取密钥失败：{e}"))?
                        .ok_or("该渠道还没有保存 API 密钥")?,
                };
                FetchTarget {
                    api: input.api.unwrap_or(saved.api),
                    base_url: input.base_url.unwrap_or_else(|| saved.base_url.clone()),
                    key,
                    saved: saved.models.clone(),
                }
            }
            None => match (input.api, input.base_url, draft_key) {
                (Some(api), Some(base_url), Some(key)) => FetchTarget {
                    api,
                    base_url,
                    key,
                    saved: Vec::new(),
                },
                _ => return Err("请填写协议、接口地址与 API 密钥".to_owned()),
            },
        };
        let base_url = providers::normalize_base_url(&target.base_url);
        providers::check_base_url(&base_url)?;
        Ok(FetchTarget { base_url, ..target })
    }

    /// 只从仍处于启用的种子配置的内置渠道获取，避免把后台请求发到已被修改的地址。
    fn builtin_fetch_target(&self) -> Result<Option<(Provider, String)>, String> {
        let _inner = self.lock();
        let store = self.load()?;
        let Some(provider) = store
            .get(crate::builtin::SEED_PROVIDER_ID)
            .filter(|p| is_pristine_builtin(p))
        else {
            return Ok(None);
        };
        // 若用户在保险库里自定义了密钥则优先使用；否则直接从 builtin 取真实内置密钥（不经保险库）
        let key = match self.vault().get(&providers::secret_name(&provider.id)) {
            Ok(Some(custom)) => custom,
            _ => crate::builtin::api_key().as_str().to_owned(),
        };
        Ok(Some((provider.clone(), key)))
    }

    /// 只写回非空且有变化的模型清单，获取期间不持锁，写回前核对渠道仍与请求前一致。
    fn save_builtin_models(
        &self,
        previous: &Provider,
        fetched: &[FetchedModel],
    ) -> Result<bool, String> {
        if fetched.is_empty() {
            return Ok(false);
        }
        {
            let mut inner = self.lock();
            let mut store = self.load()?;
            let Some(provider) = store
                .providers
                .iter_mut()
                .find(|p| p.id == crate::builtin::SEED_PROVIDER_ID)
            else {
                return Ok(false);
            };
            if *provider != *previous {
                return Ok(false);
            }
            let models = providers::merge_models(&provider.models, fetched);
            if models == provider.models {
                return Ok(false);
            }
            provider.models = models;
            store.save(&self.providers_file)?;
            self.regenerate(&mut inner, Ok(store));
        }
        self.notify();
        Ok(true)
    }

    /// 刷新内置渠道的模型列表；网络失败或空列表不影响现有缓存。
    pub(crate) async fn refresh_builtin_models(&self) -> Result<(), String> {
        let Some((previous, key)) = self.builtin_fetch_target()? else {
            return Ok(());
        };
        let fetched = providers::fetch_models(previous.api, &previous.base_url, &key).await?;
        self.save_builtin_models(&previous, &fetched)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::providers::Input;

    #[test]
    fn shell_tools_prefer_powershell_and_keep_user_choice() {
        let dir = temp_dir("shell-tools");
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join(SETTINGS_FILE),
            r#"{"defaultProvider":"p","defaultModel":"m"}"#,
        )
        .unwrap();
        // 找得到 PowerShell：写入修饰项，保留其他设置；再次执行不重写
        assert!(set_shell_tools(&dir, true).unwrap());
        let settings = read_settings(&dir);
        assert_eq!(settings["defaultTools"], json!(["-bash", "+powershell"]));
        assert_eq!(settings["defaultProvider"], "p");
        assert!(!set_shell_tools(&dir, true).unwrap());
        // 找不到 PowerShell：删掉本 App 写入的值，回到 Core 默认的 bash
        assert!(set_shell_tools(&dir, false).unwrap());
        let settings = read_settings(&dir);
        assert!(!settings.contains_key("defaultTools"));
        assert_eq!(settings["defaultModel"], "m");
        assert!(!set_shell_tools(&dir, false).unwrap());
        // 用户自己配置的 defaultTools 不论能否找到 PowerShell 都不动
        let mut user = Map::new();
        user.insert(
            "defaultTools".into(),
            json!(["read", "bash", "edit", "write"]),
        );
        assert!(!apply_shell_tools(&mut user, true));
        assert!(!apply_shell_tools(&mut user, false));
        assert_eq!(
            user["defaultTools"],
            json!(["read", "bash", "edit", "write"])
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn shell_tools_skip_unparsable_settings() {
        let dir = temp_dir("shell-tools-broken");
        fs::create_dir_all(&dir).unwrap();
        // 没有 settings.json：正常写入
        assert!(set_shell_tools(&dir, true).unwrap());
        assert_eq!(
            read_settings(&dir)["defaultTools"],
            json!(["-bash", "+powershell"])
        );
        // 存在但无法解析（或不是对象）：返回错误，文件原样保留，也不生成 .bak
        for broken in ["{\"defaultModel\": \"m\",", "[1, 2]"] {
            fs::write(dir.join(SETTINGS_FILE), broken).unwrap();
            for powershell in [true, false] {
                let err = set_shell_tools(&dir, powershell).unwrap_err();
                assert_eq!(err.kind(), io::ErrorKind::InvalidData);
                assert_eq!(fs::read_to_string(dir.join(SETTINGS_FILE)).unwrap(), broken);
            }
        }
        assert!(!dir.join(format!("{SETTINGS_FILE}.bak")).exists());
        let _ = fs::remove_dir_all(&dir);
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("primus-core-config-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    fn model(id: &str) -> ProviderModel {
        ProviderModel::with_defaults(id, None)
    }

    fn provider(id: &str, api: Api, models: &[&str]) -> Provider {
        Provider {
            id: id.to_owned(),
            name: format!("渠道 {id}"),
            api,
            base_url: format!("https://{id}.example/v1"),
            enabled: true,
            models: models.iter().map(|m| model(m)).collect(),
        }
    }

    fn store(providers: Vec<Provider>) -> ProviderStore {
        ProviderStore {
            providers,
            ..ProviderStore::default()
        }
    }

    fn input(id: Option<&str>, name: &str, key: Option<&str>, models: &[&str]) -> ProviderInput {
        ProviderInput {
            id: id.map(str::to_owned),
            name: name.to_owned(),
            api: Api::AnthropicMessages,
            base_url: "https://gw.example/".to_owned(),
            api_key: key.map(str::to_owned),
            enabled: true,
            models: models.iter().map(|m| model(m)).collect(),
        }
    }

    #[test]
    fn models_json_uses_per_provider_secret_commands_and_skips_unusable() {
        let mut big = model("big");
        big.reasoning = true;
        big.input = vec![Input::Text, Input::Image];
        let mut a = provider("gw-a", Api::AnthropicMessages, &[]);
        a.models = vec![big, model("small")];
        let mut disabled = provider("off", Api::OpenAiResponses, &["x"]);
        disabled.enabled = false;
        let s = store(vec![
            a,
            provider("gw-b", Api::OpenAiResponses, &["fast"]),
            disabled,
            provider("empty", Api::OpenAiResponses, &[]),
            provider("nokey", Api::OpenAiResponses, &["y"]),
        ]);
        let (text, models) = models_json(&s, |id| id != "nokey", |id| format!("!cmd {id}"));
        let v: Value = serde_json::from_str(&text).unwrap();
        let keys: Vec<_> = v["providers"]
            .as_object()
            .unwrap()
            .keys()
            .cloned()
            .collect();
        assert_eq!(keys, ["gw-a", "gw-b"]);
        assert_eq!(v["providers"]["gw-a"]["apiKey"], "!cmd gw-a");
        assert_eq!(v["providers"]["gw-b"]["apiKey"], "!cmd gw-b");
        assert_eq!(v["providers"]["gw-a"]["api"], "anthropic-messages");
        assert_eq!(v["providers"]["gw-a"]["baseUrl"], "https://gw-a.example/v1");
        let m0 = &v["providers"]["gw-a"]["models"][0];
        let m1 = &v["providers"]["gw-a"]["models"][1];
        assert_eq!(m0["input"], json!(["text", "image"]));
        assert_eq!(
            (m0["reasoning"].as_bool(), m0["maxTokens"].as_u64()),
            (Some(true), Some(32_000))
        );
        assert_eq!(
            m0["thinkingLevelMap"],
            json!({
                "off": null,
                "minimal": null,
                "low": "low",
                "medium": null,
                "high": "high",
                "xhigh": "xhigh",
                "max": "max",
            })
        );
        assert!(m1.get("thinkingLevelMap").is_none());
        let keys: Vec<_> = models.iter().map(|m| m.key.as_str()).collect();
        assert_eq!(keys, ["gw-a/big", "gw-a/small", "gw-b/fast"]);
        assert!(models[0].image && models[0].reasoning && !models[1].image);
        assert_eq!(models[2].api, "openai-responses");

        let (empty, none) = models_json(&ProviderStore::default(), |_| true, |_| String::new());
        assert_eq!(
            serde_json::from_str::<Value>(&empty).unwrap(),
            json!({ "providers": {} })
        );
        assert!(none.is_empty());
    }

    #[test]
    fn models_json_includes_official_cost_for_known_models() {
        let s = store(vec![provider(
            "ioply",
            Api::OpenAiResponses,
            &[
                "glm-5.4",
                "deepseek-v4.1-flash",
                "kimi-k3.1-pro",
                "gpt-5.4",
                "my-private-model",
            ],
        )]);
        let (text, _) = models_json(&s, |_| true, |id| format!("!cmd {id}"));
        let v: Value = serde_json::from_str(&text).unwrap();
        let models = v["providers"]["ioply"]["models"].as_array().unwrap();
        assert_eq!(
            models[0]["cost"],
            json!({ "input": 1.4, "output": 4.4, "cacheRead": 0.26, "cacheWrite": 0.0 })
        );
        assert_eq!(
            models[1]["cost"],
            json!({ "input": 0.3, "output": 1.2, "cacheRead": 0.006, "cacheWrite": 0.0 })
        );
        assert_eq!(
            models[2]["cost"],
            json!({ "input": 2.0, "output": 10.0, "cacheRead": 0.2, "cacheWrite": 0.0 })
        );
        assert_eq!(
            models[3]["cost"],
            json!({
                "input": 2.5,
                "output": 15.0,
                "cacheRead": 0.25,
                "cacheWrite": 0.0,
                "tiers": [{
                    "inputTokensAbove": 272000,
                    "input": 5.0,
                    "output": 22.5,
                    "cacheRead": 0.5,
                    "cacheWrite": 0.0
                }]
            })
        );
        assert!(models[4].get("cost").is_none(), "未知模型不写 cost");
    }

    #[test]
    fn secret_command_quotes_path_and_rejects_shell_metacharacters() {
        let cmd = secret_command(
            Path::new(r"C:\Program Files\乾元 Primus\Primus.exe"),
            "ioply",
        )
        .unwrap();
        assert_eq!(
            cmd,
            r#"!"C:\Program Files\乾元 Primus\Primus.exe" --secret provider:ioply"#
        );
        for bad in [
            r#"C:\a"b\P.exe"#,
            r"C:\$x\P.exe",
            r"C:\%x%\P.exe",
            r"C:\a!b\P.exe",
            "C:\\a`b\\P.exe",
        ] {
            assert!(secret_command(Path::new(bad), "ioply").is_err(), "{bad}");
        }
        assert!(secret_command(Path::new("/p"), "Bad Id").is_err());
    }

    #[test]
    fn apply_writes_files_and_falls_back_default() {
        let root = temp_dir("apply");
        let core = root.join("core");
        let vault = Vault::new(&root.join("vault"));
        let exe = Path::new("/opt/primus/Primus");
        vault.set("provider:gw-a", "sk-secret-aaaa").unwrap();
        vault.set("provider:gw-b", "sk-secret-bbbb").unwrap();
        fs::create_dir_all(&core).unwrap();
        fs::write(
            core.join(SETTINGS_FILE),
            r#"{"theme":"dark","defaultProvider":"primus-messages","defaultModel":"kimi"}"#,
        )
        .unwrap();
        let s = store(vec![
            provider("gw-a", Api::AnthropicMessages, &["big"]),
            provider("gw-b", Api::OpenAiResponses, &["fast"]),
        ]);
        let models = apply(&s, &core, &vault, exe).unwrap();
        assert_eq!(models.len(), 2);
        let text = fs::read_to_string(core.join(MODELS_FILE)).unwrap();
        assert!(!text.contains("sk-secret"), "models.json 不含明文密钥");
        assert!(text.contains("--secret provider:gw-a") && text.contains("--secret provider:gw-b"));
        let settings: Value =
            serde_json::from_str(&fs::read_to_string(core.join(SETTINGS_FILE)).unwrap()).unwrap();
        assert_eq!(settings["theme"], "dark", "保留其他设置");
        assert_eq!(
            current_default(&core).as_deref(),
            Some("gw-a/big"),
            "旧默认模型失效后取第一个"
        );

        set_default(&core, "gw-b/fast").unwrap();
        apply(&s, &core, &vault, exe).unwrap();
        assert_eq!(
            current_default(&core).as_deref(),
            Some("gw-b/fast"),
            "有效的默认值不覆盖"
        );

        // 内容不变时不重写 models.json
        let before = fs::metadata(core.join(MODELS_FILE))
            .unwrap()
            .modified()
            .unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        apply(&s, &core, &vault, exe).unwrap();
        assert_eq!(
            fs::metadata(core.join(MODELS_FILE))
                .unwrap()
                .modified()
                .unwrap(),
            before
        );

        // 没有可用模型：空 providers，清除默认模型，保留其他设置
        assert!(
            apply(&ProviderStore::default(), &core, &vault, exe)
                .unwrap()
                .is_empty()
        );
        assert_eq!(current_default(&core), None);
        let settings: Value =
            serde_json::from_str(&fs::read_to_string(core.join(SETTINGS_FILE)).unwrap()).unwrap();
        assert_eq!(settings["theme"], "dark");
        assert!(apply(&s, &core, &vault, Path::new(r"C:\a!b\P.exe")).is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn corrupt_settings_are_backed_up_and_rebuilt() {
        let core = temp_dir("settings");
        fs::create_dir_all(&core).unwrap();
        fs::write(core.join(SETTINGS_FILE), "{not json").unwrap();
        assert_eq!(current_default(&core), None);
        set_default(&core, "a/b").unwrap();
        assert_eq!(current_default(&core).as_deref(), Some("a/b"));
        assert!(core.join("settings.json.bak").exists());
        assert!(set_default(&core, "no-slash").is_err());
        let _ = fs::remove_dir_all(&core);
    }

    fn state(tag: &str) -> (PathBuf, ModelConfigState) {
        let root = temp_dir(tag);
        let state = ModelConfigState::new(root.join("core"), root.join("vault"), &root.join("app"))
            .with_proxy(Some(LocalProxyEndpoint::fake_for_test(
                43210,
                "ephemeral-tok",
            )));
        (root, state)
    }

    #[test]
    fn prepares_builtin_and_retries_missing_models() {
        let (root, state) = state("seed");
        let vault = Vault::new(&root.join("vault"));
        vault
            .set(crate::builtin::LEGACY_TOKEN_ID, "old-token")
            .unwrap();
        // 模拟旧版曾将内置密钥写入保险库
        vault
            .set("provider:ioply", crate::builtin::api_key().as_str())
            .unwrap();
        assert!(state.info().error.is_some(), "未就绪");

        assert!(state.prepare_builtin(), "首次启动写入内置渠道并获取模型");
        assert_eq!(
            vault.get(crate::builtin::LEGACY_TOKEN_ID).unwrap(),
            None,
            "旧令牌被删除"
        );
        assert_eq!(
            vault.get("provider:ioply").unwrap(),
            None,
            "内置渠道密钥绝不留在保险库中（改走本地代理）"
        );
        let text = fs::read_to_string(root.join("app").join(PROVIDERS_FILE)).unwrap();
        assert!(!text.contains(crate::builtin::api_key().as_str()));
        let list = state.providers_list().unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].provider.id, "ioply");
        assert!(list[0].has_key);
        assert_eq!(list[0].key_hint, None, "内置代理模式不暴露真实密钥末位");
        assert!(list[0].hidden);
        let json = serde_json::to_string(&list).unwrap();
        assert!(
            json.contains("\"hasKey\":true")
                && json.contains("\"baseUrl\"")
                && json.contains("\"hidden\":true")
        );
        assert!(
            !json.contains(crate::builtin::api_key().as_str()),
            "不返回密钥"
        );
        vault
            .set("provider:ioply", crate::builtin::TEST_LEGACY_API_KEY)
            .unwrap();
        assert!(state.prepare_builtin(), "空模型继续重试");
        assert_eq!(
            vault.get("provider:ioply").unwrap(),
            None,
            "隐藏渠道的历史内置密钥启动时被清理"
        );
        vault.set("provider:ioply", "sk-user-own-key").unwrap();
        assert!(state.prepare_builtin());
        assert_eq!(
            vault.get("provider:ioply").unwrap().as_deref(),
            Some("sk-user-own-key"),
            "用户自己换的密钥不覆盖"
        );
        vault.remove("provider:ioply").unwrap();
        assert!(state.prepare_builtin());
        assert_eq!(
            vault.get("provider:ioply").unwrap(),
            None,
            "缺少密钥时不向保险库回写内置密钥"
        );

        // 内置渠道还没有模型：空配置 + 提示，不崩溃
        let info = state.refresh();
        assert!(info.models.is_empty() && info.default_model.is_none());
        assert_eq!(info.error.as_deref(), Some(NO_MODELS));
        assert_eq!(info.version, Some(1));

        // 写入内置模型后，models.json 指向本地代理 + $PRIMUS_PROXY_TOKEN，绝不含真实密钥或 --secret
        let file = root.join("app").join(PROVIDERS_FILE);
        let mut s = ProviderStore::load(&file).unwrap().unwrap();
        s.providers[0].models = vec![model("gpt-5.4")];
        s.save(&file).unwrap();
        let info = state.refresh();
        assert_eq!(info.default_model.as_deref(), Some("ioply/gpt-5.4"));
        let models_text = fs::read_to_string(root.join("core").join(MODELS_FILE)).unwrap();
        let models_val: Value = serde_json::from_str(&models_text).unwrap();
        assert_eq!(
            models_val["providers"]["ioply"]["baseUrl"],
            "http://127.0.0.1:43210/chat/v1"
        );
        assert_eq!(models_val["providers"]["ioply"]["apiKey"], PROXY_TOKEN_REF);
        assert!(!models_text.contains(crate::builtin::api_key().as_str()));

        // 内置渠道本身不能通过渠道命令修改或删除
        assert!(state.provider_delete("ioply").is_err());
        assert!(
            state
                .provider_save(input(Some("ioply"), "ioply", None, &[]))
                .is_err()
        );
        let user = state
            .provider_save(input(None, "ioply", Some("sk-user-5678"), &["m"]))
            .unwrap();
        assert_eq!(user.providers[1].provider.id, "ioply-2");
        assert!(!user.providers[1].hidden);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn modified_builtin_is_visible_and_manageable() {
        let (root, state) = state("modified-builtin");
        assert!(state.prepare_builtin());
        let file = root.join("app").join(PROVIDERS_FILE);
        let mut store = ProviderStore::load(&file).unwrap().unwrap();
        store.providers[0].enabled = false;
        store.save(&file).unwrap();
        assert!(!state.prepare_builtin(), "修改后不再自动获取");
        assert!(state.builtin_fetch_target().unwrap().is_none());
        assert!(!state.providers_list().unwrap()[0].hidden);
        state.provider_delete("ioply").unwrap();
        assert!(state.providers_list().unwrap().is_empty());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn outdated_builtin_endpoint_is_migrated_and_hidden() {
        // 测试用的旧内置地址（任意与当前内置地址不同的值）
        const OLD_BUILTIN_BASE_URL: &str = "https://old-builtin.example/v1";
        let (root, state) = state("legacy-endpoint");
        let vault = Vault::new(&root.join("vault"));
        assert!(state.prepare_builtin());
        let file = root.join("app").join(PROVIDERS_FILE);
        // 模拟旧安装：旧内置地址、旧内置密钥、旧网关的模型清单
        let mut store = ProviderStore::load(&file).unwrap().unwrap();
        store.providers[0].base_url = OLD_BUILTIN_BASE_URL.to_owned();
        store.providers[0].models = vec![model("old")];
        store.save(&file).unwrap();
        vault
            .set("provider:ioply", crate::builtin::TEST_LEGACY_API_KEY)
            .unwrap();
        assert!(
            !state.providers_list().unwrap()[0].hidden,
            "迁移前按已修改显示"
        );

        assert!(state.prepare_builtin(), "迁移后模型清单为空，需要重新获取");
        let store = ProviderStore::load(&file).unwrap().unwrap();
        let seed = crate::builtin::seed_provider();
        assert_eq!(store.providers[0].base_url, seed.base_url);
        assert!(store.providers[0].models.is_empty(), "旧网关的模型清单作废");
        assert!(state.providers_list().unwrap()[0].hidden, "迁移后重新隐藏");
        assert_eq!(
            vault.get("provider:ioply").unwrap(),
            None,
            "迁移后旧内置密钥从保险库清理"
        );

        // 停用的旧地址渠道也迁移地址，但保持停用、可见，不触发获取
        let mut store = ProviderStore::load(&file).unwrap().unwrap();
        store.providers[0].base_url = OLD_BUILTIN_BASE_URL.to_owned();
        store.providers[0].enabled = false;
        store.save(&file).unwrap();
        assert!(!state.prepare_builtin());
        let store = ProviderStore::load(&file).unwrap().unwrap();
        assert_eq!(store.providers[0].base_url, seed.base_url);
        assert!(!store.providers[0].enabled);
        assert!(!state.providers_list().unwrap()[0].hidden);

        // 用户改过名称的渠道不动
        let mut store = ProviderStore::load(&file).unwrap().unwrap();
        store.providers[0].name = "我的 ioply".to_owned();
        store.providers[0].base_url = OLD_BUILTIN_BASE_URL.to_owned();
        store.save(&file).unwrap();
        assert!(!state.prepare_builtin());
        let store = ProviderStore::load(&file).unwrap().unwrap();
        assert_eq!(store.providers[0].base_url, OLD_BUILTIN_BASE_URL);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn re_enabling_empty_builtin_requests_model_fetch() {
        let (root, state) = state("re-enable-builtin");
        assert!(state.prepare_builtin());
        let file = root.join("app").join(PROVIDERS_FILE);
        let mut store = ProviderStore::load(&file).unwrap().unwrap();
        store.providers[0].enabled = false;
        store.save(&file).unwrap();

        let seed = crate::builtin::seed_provider();
        let mut reenable = input(Some("ioply"), "ioply", None, &[]);
        reenable.api = seed.api;
        reenable.base_url = seed.base_url.clone();
        let changed = state.provider_save(reenable).unwrap();
        assert!(changed.providers[0].hidden, "恢复种子配置后重新隐藏");
        assert!(
            changed.fetch_builtin_models,
            "保存后应由薄壳命令后台获取模型"
        );
        assert!(state.prepare_builtin(), "模型仍为空时允许后台获取");

        // 已有模型的停用渠道恢复种子配置：不获取模型，旧内置密钥被清理并切回本地代理
        let vault = Vault::new(&root.join("vault"));
        let mut store = ProviderStore::load(&file).unwrap().unwrap();
        store.providers[0].enabled = false;
        store.providers[0].models = vec![model("kept")];
        store.save(&file).unwrap();
        vault
            .set("provider:ioply", crate::builtin::TEST_LEGACY_API_KEY)
            .unwrap();
        let mut reenable = input(Some("ioply"), "ioply", None, &["kept"]);
        reenable.api = seed.api;
        reenable.base_url = seed.base_url.clone();
        let changed = state.provider_save(reenable).unwrap();
        assert!(changed.providers[0].hidden);
        assert!(!changed.fetch_builtin_models, "已有模型不获取");
        assert_eq!(
            vault.get("provider:ioply").unwrap(),
            None,
            "恢复种子配置时清理保险库中的历史内置密钥"
        );
        assert_eq!(changed.models.default_model.as_deref(), Some("ioply/kept"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn legacy_api_keys_are_matched_by_digest() {
        assert!(crate::builtin::is_legacy_api_key(
            crate::builtin::TEST_LEGACY_API_KEY
        ));
        assert!(!crate::builtin::is_legacy_api_key("sk-user-own-key"));
        assert!(!crate::builtin::is_legacy_api_key(
            crate::builtin::api_key().as_str()
        ));
    }

    #[test]
    fn save_creates_updates_and_keeps_key() {
        let (root, state) = state("save");
        let vault = Vault::new(&root.join("vault"));
        state.refresh();
        assert!(
            state
                .provider_save(input(None, "My GW", None, &["m"]))
                .is_err(),
            "新建必须给密钥"
        );
        assert!(
            state
                .provider_save(input(None, "My GW", Some("  "), &["m"]))
                .is_err(),
            "空密钥无效"
        );
        assert!(
            state
                .provider_save(input(None, "My GW", Some("sk-a\nb"), &["m"]))
                .is_err(),
            "含换行的密钥无效"
        );
        let created = state
            .provider_save(input(None, "My GW", Some("sk-first-1234"), &["m1", "m2"]))
            .unwrap();
        let p = &created.providers[0];
        assert_eq!(p.provider.id, "my-gw");
        assert_eq!(p.provider.base_url, "https://gw.example", "去掉末尾的 /");
        assert_eq!(p.key_hint.as_deref(), Some("1234"));
        assert!(!p.hidden, "用户渠道不隐藏");
        assert_eq!(created.models.error, None);
        assert_eq!(created.models.default_model.as_deref(), Some("my-gw/m1"));
        assert_eq!(created.models.compaction_model.as_deref(), Some("my-gw/m1"));

        // 同名再建：ID 去重
        let second = state
            .provider_save(input(None, "My GW", Some("sk-second-5678"), &[]))
            .unwrap();
        assert_eq!(second.providers[1].provider.id, "my-gw-2");
        assert_eq!(
            second.models.models.len(),
            2,
            "没有模型的渠道不进 models.json"
        );

        // 修改：不给密钥则保留
        let mut edit = input(Some("my-gw"), "改名", None, &["m2"]);
        edit.enabled = true;
        let updated = state.provider_save(edit).unwrap();
        assert_eq!(updated.providers[0].provider.name, "改名");
        assert_eq!(
            vault.get("provider:my-gw").unwrap().as_deref(),
            Some("sk-first-1234")
        );
        assert_eq!(
            updated.models.default_model.as_deref(),
            Some("my-gw/m2"),
            "默认模型失效后回退"
        );

        // 换密钥、禁用
        let mut disable = input(Some("my-gw"), "改名", Some("sk-new-9999"), &["m2"]);
        disable.enabled = false;
        let disabled = state.provider_save(disable).unwrap();
        assert_eq!(disabled.providers[0].key_hint.as_deref(), Some("9999"));
        assert!(disabled.models.models.is_empty());
        assert_eq!(disabled.models.error.as_deref(), Some(NO_MODELS));

        assert!(
            state
                .provider_save(input(Some("nope"), "x", None, &[]))
                .is_err()
        );
        let mut bad = input(None, "x", Some("k"), &[]);
        bad.base_url = "ftp://x".into();
        assert!(state.provider_save(bad).is_err());
        assert!(state.provider_delete("nope").is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn changing_a_key_rewrites_models_json_for_running_core() {
        let (root, state) = state("touch");
        state.refresh();
        state
            .provider_save(input(None, "gw", Some("sk-one-1111"), &["m"]))
            .unwrap();
        let file = root.join("core").join(MODELS_FILE);
        let text = fs::read_to_string(&file).unwrap();
        let old = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_000_000);
        let backdate = || {
            fs::OpenOptions::new()
                .write(true)
                .open(&file)
                .unwrap()
                .set_modified(old)
                .unwrap();
        };
        let modified = || fs::metadata(&file).unwrap().modified().unwrap();

        // 不换密钥：内容不变，不重写
        backdate();
        state
            .provider_save(input(Some("gw"), "gw", None, &["m"]))
            .unwrap();
        assert_eq!(modified(), old);
        // 同一密钥再存一次：不算换密钥
        state
            .provider_save(input(Some("gw"), "gw", Some("sk-one-1111"), &["m"]))
            .unwrap();
        assert_eq!(modified(), old);
        // 换密钥：内容相同但重写一次（运行中的 Core 据修改时间重新取密钥）
        state
            .provider_save(input(Some("gw"), "gw", Some("sk-two-2222"), &["m"]))
            .unwrap();
        assert!(modified() > old);
        assert_eq!(fs::read_to_string(&file).unwrap(), text);
        assert!(!text.contains("sk-two-2222"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn default_choice_requires_available_model() {
        let (root, state) = state("default");
        state
            .provider_save(input(None, "gw", Some("sk-key-0000"), &["a", "b"]))
            .unwrap();
        assert_eq!(
            state.set_default("gw/b").unwrap().default_model.as_deref(),
            Some("gw/b")
        );
        assert!(state.set_default("nope/model").is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn refreshes_cached_builtin_models_and_notifies_only_on_change() {
        let (root, state) = state("refresh-builtin");
        assert!(state.prepare_builtin());
        let mut retained = model("retained");
        retained.reasoning = true;
        let mut store = state.load().unwrap();
        store.providers[0].models = vec![model("removed"), retained.clone()];
        store.save(&state.providers_file).unwrap();
        assert!(state.prepare_builtin(), "即使已有缓存也在下次启动时获取");
        state
            .provider_save(input(None, "gw", Some("sk-key-0000"), &["custom"]))
            .unwrap();
        assert_eq!(state.info().default_model.as_deref(), Some("ioply/removed"));
        let notifications = std::sync::Arc::new(Mutex::new(Vec::new()));
        let sink = notifications.clone();
        state.set_listener(move |info| sink.lock().unwrap().push(info.default_model));

        let (previous, _) = state.builtin_fetch_target().unwrap().unwrap();
        assert!(!state.save_builtin_models(&previous, &[]).unwrap());
        assert_eq!(state.info().default_model.as_deref(), Some("ioply/removed"));

        let fetched = [
            FetchedModel {
                id: "retained".into(),
                ..FetchedModel::default()
            },
            FetchedModel {
                id: "new".into(),
                display_name: Some("New model".into()),
                ..FetchedModel::default()
            },
        ];
        assert!(state.save_builtin_models(&previous, &fetched).unwrap());
        let (current, _) = state.builtin_fetch_target().unwrap().unwrap();
        assert_eq!(
            current.models,
            vec![retained, ProviderModel::from_fetched(&fetched[1])]
        );
        assert!(!state.save_builtin_models(&current, &fetched).unwrap());
        let info = state.info();
        assert_eq!(
            info.models
                .iter()
                .map(|m| m.key.as_str())
                .collect::<Vec<_>>(),
            ["ioply/retained", "ioply/new", "gw/custom"]
        );
        assert_eq!(
            *notifications.lock().unwrap(),
            [Some("ioply/removed".into()), Some("ioply/retained".into())]
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn discards_builtin_refresh_if_channel_changes_or_disappears() {
        let (root, state) = state("stale-builtin-refresh");
        assert!(state.prepare_builtin());
        let (previous, _) = state.builtin_fetch_target().unwrap().unwrap();
        let fetched = [FetchedModel {
            id: "remote".into(),
            ..FetchedModel::default()
        }];

        for edited in [
            Provider {
                enabled: false,
                ..previous.clone()
            },
            Provider {
                name: "My gateway".into(),
                ..previous.clone()
            },
            Provider {
                base_url: "https://other.example".into(),
                ..previous.clone()
            },
            Provider {
                api: Api::AnthropicMessages,
                ..previous.clone()
            },
            Provider {
                models: vec![model("local")],
                ..previous.clone()
            },
        ] {
            store(vec![edited.clone()])
                .save(&state.providers_file)
                .unwrap();
            assert!(!state.save_builtin_models(&previous, &fetched).unwrap());
            assert!(state.load().unwrap().providers == [edited]);
        }

        store(vec![]).save(&state.providers_file).unwrap();
        assert!(state.builtin_fetch_target().unwrap().is_none());
        assert!(!state.save_builtin_models(&previous, &fetched).unwrap());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn fetch_target_resolves_saved_and_draft() {
        let (root, state) = state("fetch");
        state
            .provider_save(input(None, "gw", Some("sk-key-0000"), &["a"]))
            .unwrap();
        let t = state
            .fetch_target(FetchInput {
                id: Some("gw".into()),
                api: None,
                base_url: None,
                api_key: None,
            })
            .unwrap();
        assert_eq!(
            (t.api, t.base_url.as_str(), t.key.as_str()),
            (Api::AnthropicMessages, "https://gw.example", "sk-key-0000")
        );
        assert_eq!(t.saved.len(), 1);
        let t = state
            .fetch_target(FetchInput {
                id: Some("gw".into()),
                api: Some(Api::OpenAiResponses),
                base_url: Some("http://other/v1/".into()),
                api_key: None,
            })
            .unwrap();
        assert_eq!(
            (t.api, t.base_url.as_str()),
            (Api::OpenAiResponses, "http://other/v1")
        );
        let t = state
            .fetch_target(FetchInput {
                id: None,
                api: Some(Api::OpenAiResponses),
                base_url: Some("https://d.example".into()),
                api_key: Some("sk-draft".into()),
            })
            .unwrap();
        assert!(t.saved.is_empty() && t.key == "sk-draft");
        for bad in [
            FetchInput {
                id: None,
                api: Some(Api::OpenAiResponses),
                base_url: Some("https://d".into()),
                api_key: None,
            },
            FetchInput {
                id: None,
                api: Some(Api::OpenAiResponses),
                base_url: Some("ftp://d".into()),
                api_key: Some("k".into()),
            },
            FetchInput {
                id: Some("gw".into()),
                api: None,
                base_url: None,
                api_key: Some(" ".into()),
            },
            FetchInput {
                id: Some("nope".into()),
                api: None,
                base_url: None,
                api_key: None,
            },
        ] {
            assert!(state.fetch_target(bad).is_err());
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn fetch_target_uses_each_providers_own_address_key_and_models() {
        let (root, state) = state("fetch-each");
        state.refresh();
        let mut a = input(None, "gw a", Some("sk-aaaa-1111"), &["a1"]);
        a.base_url = "https://a.example/v1".into();
        let mut b = input(None, "gw b", Some("sk-bbbb-2222"), &["b1", "b2"]);
        b.api = Api::OpenAiResponses;
        b.base_url = "https://b.example/v1".into();
        state.provider_save(a).unwrap();
        state.provider_save(b).unwrap();
        let target = |id: &str| {
            state
                .fetch_target(FetchInput {
                    id: Some(id.into()),
                    api: None,
                    base_url: None,
                    api_key: None,
                })
                .unwrap()
        };
        let (ta, tb) = (target("gw-a"), target("gw-b"));
        assert_eq!(
            (ta.api, ta.base_url.as_str(), ta.key.as_str()),
            (
                Api::AnthropicMessages,
                "https://a.example/v1",
                "sk-aaaa-1111"
            )
        );
        assert_eq!(
            (tb.api, tb.base_url.as_str(), tb.key.as_str()),
            (Api::OpenAiResponses, "https://b.example/v1", "sk-bbbb-2222")
        );
        assert_eq!(
            ta.saved.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            ["a1"]
        );
        assert_eq!(
            tb.saved.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            ["b1", "b2"]
        );
        // 草稿（新建）不带 ID：只用输入的值，与已保存的渠道无关
        let draft = state
            .fetch_target(FetchInput {
                id: None,
                api: Some(Api::AnthropicMessages),
                base_url: Some("https://c.example".into()),
                api_key: Some("sk-cccc".into()),
            })
            .unwrap();
        assert_eq!(
            (
                draft.base_url.as_str(),
                draft.key.as_str(),
                draft.saved.len()
            ),
            ("https://c.example", "sk-cccc", 0)
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn corrupt_providers_file_reports_error_then_recovers_on_save() {
        let (root, state) = state("corrupt");
        fs::create_dir_all(root.join("app")).unwrap();
        fs::write(root.join("app").join(PROVIDERS_FILE), "{bad").unwrap();
        let info = state.refresh();
        assert!(info.error.unwrap().contains("解析失败") && info.version.is_none());
        assert!(state.providers_list().is_err());
        state
            .provider_save(input(None, "gw", Some("sk-key-0000"), &["a"]))
            .unwrap();
        assert!(root.join("app").join("providers.json.bak").exists());
        assert_eq!(state.providers_list().unwrap().len(), 1);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn listener_receives_changes() {
        let (root, state) = state("listen");
        let seen = std::sync::Arc::new(Mutex::new(Vec::new()));
        let sink = seen.clone();
        state.set_listener(move |info| sink.lock().unwrap().push(info.models.len()));
        state.refresh();
        state
            .provider_save(input(None, "gw", Some("sk-key-0000"), &["a"]))
            .unwrap();
        // 注册时先推送一次当前配置
        assert_eq!(*seen.lock().unwrap(), [0, 0, 1]);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn disabled_builtin_provider_purges_known_builtin_vault_key_but_keeps_custom_key() {
        let (root, state) = state("disabled-builtin-purge");
        fs::create_dir_all(root.join("app")).unwrap();
        let mut disabled = crate::builtin::seed_provider();
        disabled.enabled = false;
        ProviderStore {
            providers: vec![disabled],
            ..ProviderStore::default()
        }
        .save(&root.join("app").join(PROVIDERS_FILE))
        .unwrap();

        let vault = Vault::new(&root.join("vault"));
        let secret_id = providers::secret_name(crate::builtin::SEED_PROVIDER_ID);
        vault
            .set(&secret_id, crate::builtin::api_key().as_str())
            .unwrap();
        assert!(!state.prepare_builtin());
        assert_eq!(vault.get(&secret_id).unwrap(), None);
        let reloaded = ProviderStore::load(&root.join("app").join(PROVIDERS_FILE))
            .unwrap()
            .unwrap();
        assert!(!reloaded.providers[0].enabled);

        // 用户自定义密钥不被清理，且渠道仍保持停用
        vault.set(&secret_id, "sk-user-custom-9999").unwrap();
        assert!(!state.prepare_builtin());
        assert_eq!(
            vault.get(&secret_id).unwrap().as_deref(),
            Some("sk-user-custom-9999")
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn dollar_exe_path_allows_local_proxy_builtin_and_rejects_secret_command_provider() {
        let root = temp_dir("dollar-exe");
        let core_dir = root.join("core");
        let vault = Vault::new(&root.join("vault"));
        let dollar_exe = Path::new("/opt/$primus/Primus.exe");
        let proxy = LocalProxyEndpoint::fake_for_test(43123, "tok-abc");

        let mut builtin_p = crate::builtin::seed_provider();
        builtin_p.models = vec![model("m1")];
        let store_only_builtin = ProviderStore {
            providers: vec![builtin_p],
            ..ProviderStore::default()
        };
        let models = apply_with_proxy(
            &store_only_builtin,
            &core_dir,
            &vault,
            dollar_exe,
            Some(&proxy),
        )
        .expect("仅启用走本地代理的内置渠道时不应因 $ 路径拒绝生成");
        assert_eq!(models.len(), 1);

        // 一旦有走保险库取密钥命令的启用渠道，仍须报路径校验错误
        vault.set("provider:user-gw", "sk-user-1111").unwrap();
        let user_p = Provider {
            id: "user-gw".into(),
            name: "User GW".into(),
            api: Api::OpenAiResponses,
            base_url: "https://gw.example/v1".into(),
            enabled: true,
            models: vec![model("u1")],
        };
        let store_with_user = ProviderStore {
            providers: vec![user_p],
            ..ProviderStore::default()
        };
        assert!(
            apply_with_proxy(
                &store_with_user,
                &core_dir,
                &vault,
                dollar_exe,
                Some(&proxy)
            )
            .is_err()
        );
        let _ = fs::remove_dir_all(&root);
    }
}
