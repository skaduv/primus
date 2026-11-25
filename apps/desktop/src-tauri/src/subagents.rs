//! 子 Agent 的完整过程（技术方案第 14.1 节、ADR 0025）：Core 的 primus-subagent 扩展把每个子 Agent 的子会话
//! 写在 `data/users/<SID>/artifacts/subagents/<父会话>/<toolCallId>.jsonl`。薄壳只负责只读查看（`subagent_transcript`）：
//! 确认文件确实在这个目录内（按真实路径比较，符号链接、目录联接指向目录外也拒绝）、是普通 `.jsonl` 文件，
//! 再按行解析成会话条目返回。薄壳不理解条目内容，前端按会话文件格式渲染。

use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

/// 单次最多读取的字节数（超过时只读开头，`truncated` 为 true）。
pub(crate) const MAX_READ_BYTES: u64 = 16 * 1024 * 1024;
/// 单次最多返回的条目数。
pub(crate) const MAX_ENTRIES: usize = 5_000;

/// 一个子 Agent 的完整过程：会话文件里的条目（原样 JSON），按文件顺序。
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Transcript {
    pub(crate) entries: Vec<serde_json::Value>,
    /// 超过读取上限、只返回了开头
    pub(crate) truncated: bool,
}

/// 子 Agent 子会话所在目录 `artifacts/subagents`。
pub(crate) fn subagents_dir(artifacts: &Path) -> PathBuf {
    artifacts.join("subagents")
}

const GONE: &str = "子 Agent 的过程记录已不存在";

/// 校验要查看的子会话：必须是 `root` 内（按真实路径比较）的普通 `.jsonl` 文件。
pub(crate) fn check_transcript(root: &Path, path: &str) -> Result<PathBuf, String> {
    let raw = Path::new(path);
    if path.is_empty() || !raw.is_absolute() {
        return Err("路径格式不正确".into());
    }
    let root = fs::canonicalize(root).map_err(|_| GONE.to_string())?;
    let real = fs::canonicalize(raw).map_err(|_| GONE.to_string())?;
    if !real.starts_with(&root) || real == root {
        return Err("只能查看子 Agent 的过程记录".into());
    }
    let is_jsonl = real
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("jsonl"));
    if !is_jsonl {
        return Err("只能查看子 Agent 的过程记录".into());
    }
    if !fs::metadata(&real).map(|m| m.is_file()).unwrap_or(false) {
        return Err(GONE.into());
    }
    Ok(real)
}

/// 按行解析会话文件：只按 `\n` 切分并去掉行尾 `\r`；末尾没写完的半行（子 Agent 仍在运行）跳过，
/// 解析不了的行跳过；超过字节或条目上限时截断。
pub(crate) fn read_transcript(path: &Path) -> Result<Transcript, String> {
    read_limited(path, MAX_READ_BYTES, MAX_ENTRIES)
}

fn read_limited(path: &Path, max_bytes: u64, max_entries: usize) -> Result<Transcript, String> {
    let file = fs::File::open(path).map_err(|_| GONE.to_string())?;
    // 多读 1 字节，按实际读到的长度判断是否超限（子 Agent 运行中文件还在增长，不能用读取前的长度）
    let mut buf = Vec::new();
    file.take(max_bytes.saturating_add(1))
        .read_to_end(&mut buf)
        .map_err(|e| format!("读取子 Agent 的过程记录失败：{e}"))?;
    let mut truncated = buf.len() as u64 > max_bytes;
    if truncated {
        buf.truncate(max_bytes as usize);
    }
    // 最后一个换行之后的内容是没写完的半行（或读取上限切开的行），不解析
    let complete = match buf.iter().rposition(|&b| b == b'\n') {
        Some(i) => &buf[..=i],
        None => &buf[..0],
    };
    let mut entries = Vec::new();
    for line in complete.split(|&b| b == b'\n') {
        let line = line.strip_suffix(b"\r").unwrap_or(line);
        if line.is_empty() {
            continue;
        }
        if let Ok(value) = serde_json::from_slice::<serde_json::Value>(line) {
            if entries.len() >= max_entries {
                truncated = true;
                break;
            }
            entries.push(value);
        }
    }
    Ok(Transcript { entries, truncated })
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDir(PathBuf);
    impl TempDir {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!(
                "primus-subagents-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn setup() -> (TempDir, PathBuf, PathBuf) {
        let tmp = TempDir::new();
        let root = subagents_dir(&tmp.0.join("artifacts"));
        let file = root.join("sess_1").join("call_1.jsonl");
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        (tmp, root, file)
    }

    #[test]
    fn only_jsonl_inside_root_is_accepted() {
        let (tmp, root, file) = setup();
        fs::write(&file, "{}\n").unwrap();
        let ok = check_transcript(&root, file.to_str().unwrap()).unwrap();
        assert_eq!(ok, fs::canonicalize(&file).unwrap());
        // 相对路径、目录本身、其他扩展名、目录外、不存在
        assert!(check_transcript(&root, "sess_1/call_1.jsonl").is_err());
        assert!(check_transcript(&root, root.to_str().unwrap()).is_err());
        let txt = root.join("sess_1").join("a.txt");
        fs::write(&txt, "x").unwrap();
        assert!(check_transcript(&root, txt.to_str().unwrap()).is_err());
        let outside = tmp.0.join("x.jsonl");
        fs::write(&outside, "{}\n").unwrap();
        assert!(check_transcript(&root, outside.to_str().unwrap()).is_err());
        let dotdot = root
            .join("sess_1")
            .join("..")
            .join("..")
            .join("..")
            .join("x.jsonl");
        assert!(check_transcript(&root, dotdot.to_str().unwrap()).is_err());
        assert!(check_transcript(&root, root.join("nope.jsonl").to_str().unwrap()).is_err());
        // 名字以 .jsonl 结尾的目录
        let d = root.join("sess_1").join("dir.jsonl");
        fs::create_dir_all(&d).unwrap();
        assert!(check_transcript(&root, d.to_str().unwrap()).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn links_escaping_root_are_rejected() {
        let (tmp, root, _) = setup();
        let outside = tmp.0.join("secret.jsonl");
        fs::write(&outside, "{}\n").unwrap();
        let link = root.join("sess_1").join("link.jsonl");
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        assert!(check_transcript(&root, link.to_str().unwrap()).is_err());
        let dir_link = root.join("escape");
        std::os::unix::fs::symlink(&tmp.0, &dir_link).unwrap();
        assert!(check_transcript(&root, dir_link.join("secret.jsonl").to_str().unwrap()).is_err());
    }

    #[test]
    fn parses_lines_and_skips_partial_and_bad() {
        let (_tmp, _root, file) = setup();
        fs::write(
            &file,
            "{\"type\":\"session\"}\r\n坏行\n\n{\"type\":\"message\",\"text\":\"a\u{2028}b\"}\n{\"type\":\"mess",
        )
        .unwrap();
        let t = read_transcript(&file).unwrap();
        assert!(!t.truncated);
        assert_eq!(t.entries.len(), 2);
        assert_eq!(t.entries[0]["type"], "session");
        assert_eq!(t.entries[1]["text"], "a\u{2028}b");
    }

    #[test]
    fn truncates_at_limits() {
        let (_tmp, _root, file) = setup();
        fs::write(&file, "{\"i\":1}\n{\"i\":2}\n{\"i\":3}\n").unwrap();
        let t = read_limited(&file, 1024, 2).unwrap();
        assert!(t.truncated);
        assert_eq!(t.entries.len(), 2);
        // 字节上限切在第二行中间：只返回第一行
        let t = read_limited(&file, 12, 100).unwrap();
        assert!(t.truncated);
        assert_eq!(t.entries.len(), 1);
        // 正好等于字节上限：不算截断
        let t = read_limited(&file, 24, 100).unwrap();
        assert!(!t.truncated);
        assert_eq!(t.entries.len(), 3);
    }
}
