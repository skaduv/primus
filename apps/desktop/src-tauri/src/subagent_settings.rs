//! 子 Agent 设置（技术方案第 14.1 节、ADR 0025）：设置·能力中心里的“子 Agent”。
//!
//! - 文件：`users/<SID>/app/subagent.json`，不存在或内容无效时用默认值。
//! - 路径经环境变量 `PRIMUS_SUBAGENT_SETTINGS` 传给 Core 的 primus-subagent 扩展；扩展每次调用子 Agent 时读取，
//!   改设置不需要重启 Core。扩展自己也会夹取范围，这里保存前同样夹取，界面显示的就是生效的值。

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use crate::paths::DataPaths;

const FILE_NAME: &str = "subagent.json";

/// 每个会话同时运行的子 Agent 上限（与扩展的 SUBAGENT_MAX_CONCURRENCY 一致）。
pub(crate) const MAX_CONCURRENCY: u32 = 3;
const THINKING: [&str; 4] = ["low", "high", "xhigh", "max"];

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct SubagentSettings {
    /// `<渠道 ID>/<模型 ID>`；缺省时与主会话相同。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) model: Option<String>,
    /// 指定了子 Agent 模型时的思考强度。
    pub(crate) thinking: String,
    /// 每个会话同时运行的上限 1–3。
    pub(crate) max_concurrency: u32,
    /// 单个子 Agent 的时长上限（分钟）1–120。
    pub(crate) timeout_minutes: u32,
    /// 单个子 Agent 的工具回合上限 5–200。
    pub(crate) max_turns: u32,
}

impl Default for SubagentSettings {
    fn default() -> Self {
        Self {
            model: None,
            thinking: "low".into(),
            max_concurrency: MAX_CONCURRENCY,
            timeout_minutes: 30,
            max_turns: 50,
        }
    }
}

/// 设置文件路径。
pub(crate) fn settings_file(paths: &DataPaths) -> PathBuf {
    paths.app_dir().join(FILE_NAME)
}

impl SubagentSettings {
    /// 夹取到有效范围（与扩展的 parseSettings 相同的规则）。
    pub(crate) fn normalized(mut self) -> Self {
        self.model = self
            .model
            .map(|m| m.trim().to_string())
            .filter(|m| m.contains('/') && !m.starts_with('/') && !m.ends_with('/'));
        if !THINKING.contains(&self.thinking.as_str()) {
            self.thinking = Self::default().thinking;
        }
        self.max_concurrency = self.max_concurrency.clamp(1, MAX_CONCURRENCY);
        self.timeout_minutes = self.timeout_minutes.clamp(1, 120);
        self.max_turns = self.max_turns.clamp(5, 200);
        self
    }

    /// 读取设置；文件不存在或内容无效时用默认值，其他读取错误原样返回。
    pub(crate) fn load(path: &Path) -> io::Result<Self> {
        match fs::read(path) {
            Ok(bytes) => Ok(serde_json::from_slice::<Self>(&bytes)
                .unwrap_or_default()
                .normalized()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Self::default()),
            Err(e) => Err(e),
        }
    }

    /// 夹取后保存（先写临时文件再替换），返回实际保存的值。
    pub(crate) fn save(self, path: &Path) -> io::Result<Self> {
        let s = self.normalized();
        let text = serde_json::to_string_pretty(&s).map_err(io::Error::other)?;
        crate::providers::write_atomic(path, &text)?;
        Ok(s)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::supervisor::tests::{TempDir, data_paths};

    #[test]
    fn defaults_clamps_and_roundtrips() {
        let tmp = TempDir::new();
        let paths = data_paths(&tmp.0);
        let file = settings_file(&paths);
        assert_eq!(file, paths.app_dir().join("subagent.json"));
        assert_eq!(
            SubagentSettings::load(&file).unwrap(),
            SubagentSettings::default()
        );

        let saved = SubagentSettings {
            model: Some(" gw/m1 ".into()),
            thinking: "high".into(),
            max_concurrency: 9,
            timeout_minutes: 0,
            max_turns: 1000,
        }
        .save(&file)
        .unwrap();
        assert_eq!(saved.model.as_deref(), Some("gw/m1"));
        assert_eq!(
            (
                saved.max_concurrency,
                saved.timeout_minutes,
                saved.max_turns
            ),
            (3, 1, 200)
        );
        assert_eq!(SubagentSettings::load(&file).unwrap(), saved);
        // 扩展按这个格式读取（camelCase）
        let json: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&file).unwrap()).unwrap();
        assert_eq!(
            json,
            serde_json::json!({
                "model": "gw/m1", "thinking": "high", "maxConcurrency": 3,
                "timeoutMinutes": 1, "maxTurns": 200
            })
        );

        // 缺字段用默认，无效值（含已移除的 off / minimal / medium）夹取，坏文件退回默认
        fs::write(
            &file,
            br#"{"thinking":"bogus","model":"nomodel","maxTurns":3}"#,
        )
        .unwrap();
        let s = SubagentSettings::load(&file).unwrap();
        assert_eq!(s.thinking, "low");
        assert_eq!(s.model, None);
        assert_eq!(s.max_turns, 5);
        for legacy in ["off", "minimal", "medium"] {
            fs::write(&file, format!(r#"{{"thinking":"{legacy}"}}"#)).unwrap();
            assert_eq!(SubagentSettings::load(&file).unwrap().thinking, "low");
        }
        fs::write(&file, b"{not json").unwrap();
        assert_eq!(
            SubagentSettings::load(&file).unwrap(),
            SubagentSettings::default()
        );
    }
}
