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

// ---------- 删除会话时连带删除（ADR 0025 第 4 期、ADR 0026） ----------

/// 会话 ID → primus-subagent 的目录名（与扩展的 `safeName` 一致：只留字母数字与 `._-`，其余换成 `_`，最长 80）。
/// 结果不能作为单段目录名（空、`.`、`..`）时为 None。
pub(crate) fn subagent_dir_name(id: &str) -> Option<String> {
    let name: String = id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                c
            } else {
                '_'
            }
        })
        .take(80)
        .collect();
    (!name.is_empty() && name != "." && name != "..").then_some(name)
}

/// 会话 ID → primus-checkpoint 的引用与索引文件名（与扩展的 `sessionKey` 一致）：
/// 只含 `[A-Za-z0-9_-]` 且不超过 80 字时原样，否则 `s-` + sha256 前 24 位。
pub(crate) fn checkpoint_key(id: &str) -> String {
    use sha2::{Digest, Sha256};
    let plain = !id.is_empty()
        && id.len() <= 80
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'));
    if plain {
        return id.to_string();
    }
    let digest = Sha256::digest(id.as_bytes());
    let hex: String = digest.iter().map(|b| format!("{b:02x}")).collect();
    format!("s-{}", &hex[..24])
}

/// 删除目录或文件；刚结束的进程可能还没释放句柄（Windows 共享冲突），短暂重试几次。不存在算成功。
fn remove_retrying(path: &Path, dir: bool) -> std::io::Result<()> {
    let mut attempt = 0;
    loop {
        let r = if dir {
            fs::remove_dir_all(path)
        } else {
            fs::remove_file(path)
        };
        match r {
            Ok(()) => return Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e)
                if attempt < 10
                    && (e.kind() == std::io::ErrorKind::PermissionDenied
                        || e.kind() == std::io::ErrorKind::DirectoryNotEmpty
                        || (cfg!(windows) && e.raw_os_error() == Some(32))) =>
            {
                attempt += 1;
                std::thread::sleep(std::time::Duration::from_millis(100 * attempt));
            }
            Err(e) => return Err(e),
        }
    }
}

/// 删除一个会话的附属数据：`artifacts/subagents/<会话>/`（子 Agent 的子会话），以及每个影子仓库里本会话的
/// 检查点引用 `refs/primus/<会话>/` 与索引 `primus-index/<会话>`（对象由 git 以后清理）。
/// 尽力而为：返回出错的路径与原因，不影响会话删除本身。
pub(crate) fn remove_session_data(artifacts: &Path, checkpoints: &Path, id: &str) -> Vec<String> {
    let mut errors = Vec::new();
    let remove = |errors: &mut Vec<String>, path: PathBuf, dir: bool| {
        if let Err(e) = remove_retrying(&path, dir) {
            errors.push(format!("{}：{e}", path.display()));
        }
    };
    if let Some(name) = subagent_dir_name(id) {
        remove(&mut errors, subagents_dir(artifacts).join(name), true);
    }
    let key = checkpoint_key(id);
    match fs::read_dir(checkpoints) {
        Ok(entries) => {
            for entry in entries {
                let entry = match entry {
                    Ok(e) => e,
                    Err(e) => {
                        errors.push(format!("{}：{e}", checkpoints.display()));
                        continue;
                    }
                };
                let repo = entry.path();
                // 只处理真实目录（不跟随符号链接 / 目录联接）
                let is_dir = match entry.file_type() {
                    Ok(t) => t.is_dir(),
                    Err(e) => {
                        errors.push(format!("{}：{e}", repo.display()));
                        continue;
                    }
                };
                if !is_dir {
                    continue;
                }
                remove(
                    &mut errors,
                    repo.join("refs").join("primus").join(&key),
                    true,
                );
                remove(&mut errors, repo.join("primus-index").join(&key), false);
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => errors.push(format!("{}：{e}", checkpoints.display())),
    }
    errors
}

#[cfg(test)]
mod cleanup_tests {
    use super::*;

    #[test]
    fn names_match_the_extension() {
        assert_eq!(
            subagent_dir_name("019a-b.c_d").as_deref(),
            Some("019a-b.c_d")
        );
        assert_eq!(subagent_dir_name("a/b:c").as_deref(), Some("a_b_c"));
        assert_eq!(subagent_dir_name(".."), None);
        assert_eq!(subagent_dir_name(""), None);
        assert_eq!(checkpoint_key("019a-abc_1"), "019a-abc_1");
        // 与扩展 sessionKey("a/../b") 相同：s- + sha256("a/../b") 前 24 位
        assert_eq!(checkpoint_key("a/../b"), "s-900ea8b7e0d8fe30857c1bb6");
    }

    #[test]
    fn removes_transcripts_and_checkpoint_refs_only_for_that_session() {
        let tmp = std::env::temp_dir().join(format!("primus-cleanup-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let artifacts = tmp.join("artifacts");
        let checkpoints = tmp.join("checkpoints");
        let mine = subagents_dir(&artifacts).join("s1");
        let other = subagents_dir(&artifacts).join("s2");
        fs::create_dir_all(&mine).unwrap();
        fs::create_dir_all(&other).unwrap();
        fs::write(mine.join("c.jsonl"), b"{}\n").unwrap();
        let repo = checkpoints.join("abcd");
        for s in ["s1", "s2"] {
            fs::create_dir_all(repo.join("refs/primus").join(s)).unwrap();
            fs::write(repo.join("refs/primus").join(s).join("head"), b"x\n").unwrap();
            fs::create_dir_all(repo.join("primus-index")).unwrap();
            fs::write(repo.join("primus-index").join(s), b"i").unwrap();
        }
        assert!(remove_session_data(&artifacts, &checkpoints, "s1").is_empty());
        assert!(!mine.exists());
        assert!(other.exists());
        assert!(!repo.join("refs/primus/s1").exists());
        assert!(!repo.join("primus-index/s1").exists());
        assert!(repo.join("refs/primus/s2/head").exists());
        assert!(repo.join("primus-index/s2").exists());
        // 再删一次（都不存在）不报错；没有检查点目录也不报错
        assert!(remove_session_data(&artifacts, &tmp.join("none"), "s1").is_empty());
        // 检查点路径存在但不可按目录读取（非 NotFound）时应记录错误
        let bad_checkpoints = tmp.join("not-a-dir");
        fs::write(&bad_checkpoints, b"x").unwrap();
        let errs = remove_session_data(&artifacts, &bad_checkpoints, "s1");
        assert_eq!(errs.len(), 1);
        assert!(errs[0].contains("not-a-dir"));
        fs::remove_dir_all(&tmp).unwrap();
    }
}
