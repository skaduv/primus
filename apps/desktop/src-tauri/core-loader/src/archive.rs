//! `core.dat`（PRCD v1）密封归档按需解密与虚拟文件系统索引（ADR 0028 M4）。
//!
//! 特点：
//! - 内存中仅保存文件元数据表与隐式目录树，文件内容按需定位读取、ChaCha20-Poly1305 AEAD 验签解密并 Brotli 解压，
//!   避免启动时整包解压导致 50–100MB 常驻内存暴涨；
//! - 主密钥使用 `ZeroizingKey` 包装，析构时用 `ptr::write_volatile` 清零，绝不暴露给 V8 JS 堆。

use std::collections::{BTreeSet, HashMap};
use std::fs::File;
use std::io::{self, Cursor};
use std::path::Path;

use ring::aead::{Aad, CHACHA20_POLY1305, LessSafeKey, Nonce, UnboundKey};
use sha2::{Digest, Sha256};

pub const CORE_MAGIC: &[u8; 4] = b"PRCD";
pub const CORE_VERSION: u32 = 1;
pub const CORE_HEADER_LEN: usize = 32;
pub const INDEX_AAD: &[u8] = b"PRCD1:INDEX";
pub const ENTRY_AAD_PREFIX: &[u8] = b"PRCD1:";
const AEAD_TAG_LEN: usize = 16;
const MAX_INDEX_PLAIN_BYTES: usize = 64 * 1024 * 1024;
const MAX_INDEX_CIPHER_BYTES: usize = MAX_INDEX_PLAIN_BYTES + AEAD_TAG_LEN + 4096;
const MAX_ENTRY_PLAIN_BYTES: usize = 128 * 1024 * 1024;
const MAX_ENTRY_CIPHER_BYTES: usize = MAX_ENTRY_PLAIN_BYTES + AEAD_TAG_LEN + 4096;

fn alloc_zeroed_buf(len: usize, label: &str) -> Result<Vec<u8>, String> {
    let mut v = Vec::new();
    v.try_reserve_exact(len)
        .map_err(|_| format!("{label}内存分配失败（{len} 字节）"))?;
    v.resize(len, 0);
    Ok(v)
}

/// 32 字节主密钥封装：析构时以 volatile 写零擦除。
pub struct ZeroizingKey([u8; 32]);

impl ZeroizingKey {
    pub fn new(bytes: [u8; 32]) -> Self {
        Self(bytes)
    }

    pub fn as_bytes(&self) -> &[u8; 32] {
        &self.0
    }
}

impl Drop for ZeroizingKey {
    fn drop(&mut self) {
        for b in &mut self.0 {
            // SAFETY: b 指向本结构独占的有效字节
            unsafe { std::ptr::write_volatile(b, 0) };
        }
        std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
    }
}

#[derive(Debug, Clone, Copy)]
pub struct VfsStat {
    pub size: u32,
    pub is_file: bool,
    pub is_directory: bool,
    pub mtime_ms: u64,
}

struct FileEntry {
    offset: u64,
    cipher_len: u32,
    plain_len: u32,
    nonce: [u8; 12],
    mtime_ms: u64,
    path_hash: [u8; 32],
}

pub struct SealedCoreVfs {
    file: File,
    raw_key: ZeroizingKey,
    aead_key: LessSafeKey,
    files: HashMap<String, FileEntry>,
    /// 虚拟目录路径（根目录为 `""`，子目录为 `"dist"`、`"dist/bundle"`）→ 已排序直接子项名列表
    dirs: HashMap<String, Vec<String>>,
    default_mtime_ms: u64,
}

impl SealedCoreVfs {
    /// 打开并解析 `core.dat`，仅将元数据索引加载到内存。
    pub fn open(path: &Path, key_bytes: [u8; 32]) -> Result<Self, String> {
        let raw_key = ZeroizingKey::new(key_bytes);
        let file =
            File::open(path).map_err(|e| format!("无法打开密封内核 {}: {e}", path.display()))?;
        let file_len = file
            .metadata()
            .map_err(|e| format!("无法读取密封内核大小: {e}"))?
            .len();
        if file_len < CORE_HEADER_LEN as u64 {
            return Err("密封内核文件头不完整".to_owned());
        }

        let mut header = [0u8; CORE_HEADER_LEN];
        read_exact_at(&file, 0, &mut header).map_err(|e| format!("读取密封内核文件头失败: {e}"))?;
        if &header[0..4] != CORE_MAGIC {
            return Err("密封内核格式标识不匹配".to_owned());
        }
        let version = u32::from_le_bytes(header[4..8].try_into().unwrap());
        if version != CORE_VERSION {
            return Err(format!("不支持的密封内核版本: {version}"));
        }
        let index_offset = u64::from_le_bytes(header[8..16].try_into().unwrap());
        let index_cipher_len = u32::from_le_bytes(header[16..20].try_into().unwrap());
        let mut index_nonce = [0u8; 12];
        index_nonce.copy_from_slice(&header[20..32]);

        let index_end = index_offset
            .checked_add(u64::from(index_cipher_len))
            .ok_or_else(|| "密封内核索引偏移溢出".to_owned())?;
        if index_offset < CORE_HEADER_LEN as u64
            || (index_cipher_len as usize) < AEAD_TAG_LEN
            || (index_cipher_len as usize) > MAX_INDEX_CIPHER_BYTES
            || index_end > file_len
        {
            return Err("密封内核索引范围无效".to_owned());
        }

        let unbound = UnboundKey::new(&CHACHA20_POLY1305, raw_key.as_bytes())
            .map_err(|_| "初始化密封内核密钥失败".to_owned())?;
        let aead_key = LessSafeKey::new(unbound);

        let mut index_buf = alloc_zeroed_buf(index_cipher_len as usize, "密封内核索引")?;
        read_exact_at(&file, index_offset, &mut index_buf)
            .map_err(|e| format!("读取密封内核索引失败: {e}"))?;
        let index_compressed = aead_key
            .open_in_place(
                Nonce::assume_unique_for_key(index_nonce),
                Aad::from(INDEX_AAD),
                &mut index_buf,
            )
            .map_err(|_| "密封内核索引认证解密失败".to_owned())?;
        let index_plain = brotli_decompress_bounded(index_compressed, MAX_INDEX_PLAIN_BYTES)
            .map_err(|e| format!("密封内核索引解压失败: {e}"))?;

        let (files, dirs, default_mtime_ms) = parse_index(&index_plain, index_offset)?;

        Ok(Self {
            file,
            raw_key,
            aead_key,
            files,
            dirs,
            default_mtime_ms,
        })
    }

    /// 供父 Core 为子 Agent 创建单次 PID 校验密钥管道时使用（仅在原生层传递，永不暴露给 JS）。
    pub fn key_copy(&self) -> [u8; 32] {
        *self.raw_key.as_bytes()
    }

    pub fn has(&self, rel: &str) -> bool {
        let norm = normalize_rel(rel);
        self.files.contains_key(&norm) || self.dirs.contains_key(&norm)
    }

    pub fn is_dir(&self, rel: &str) -> bool {
        let norm = normalize_rel(rel);
        self.dirs.contains_key(&norm)
    }

    pub fn stat(&self, rel: &str) -> Option<VfsStat> {
        let norm = normalize_rel(rel);
        if let Some(entry) = self.files.get(&norm) {
            return Some(VfsStat {
                size: entry.plain_len,
                is_file: true,
                is_directory: false,
                mtime_ms: entry.mtime_ms,
            });
        }
        if self.dirs.contains_key(&norm) {
            return Some(VfsStat {
                size: 0,
                is_file: false,
                is_directory: true,
                mtime_ms: self.default_mtime_ms,
            });
        }
        None
    }

    pub fn readdir(&self, rel: &str) -> Option<&[String]> {
        let norm = normalize_rel(rel);
        self.dirs.get(&norm).map(Vec::as_slice)
    }

    /// 按需读取并解密单个虚拟文件（并发安全，无全局文件偏移锁竞争）。
    pub fn read(&self, rel: &str) -> Result<Option<Vec<u8>>, String> {
        let norm = normalize_rel(rel);
        let Some(entry) = self.files.get(&norm) else {
            return Ok(None);
        };
        let mut cipher_buf = alloc_zeroed_buf(entry.cipher_len as usize, "密封内核条目")?;
        read_exact_at(&self.file, entry.offset, &mut cipher_buf)
            .map_err(|e| format!("读取密封内核条目失败: {e}"))?;

        let mut aad = [0u8; ENTRY_AAD_PREFIX.len() + 32];
        aad[..ENTRY_AAD_PREFIX.len()].copy_from_slice(ENTRY_AAD_PREFIX);
        aad[ENTRY_AAD_PREFIX.len()..].copy_from_slice(&entry.path_hash);

        let compressed = self
            .aead_key
            .open_in_place(
                Nonce::assume_unique_for_key(entry.nonce),
                Aad::from(&aad[..]),
                &mut cipher_buf,
            )
            .map_err(|_| format!("密封内核条目认证解密失败: {norm}"))?;

        let plain =
            brotli_decompress_bounded(compressed, (entry.plain_len as usize).saturating_add(1))
                .map_err(|e| format!("密封内核条目解压失败: {e}"))?;
        if plain.len() != entry.plain_len as usize {
            return Err(format!("密封内核条目长度不符: {norm}"));
        }
        Ok(Some(plain))
    }
}

/// 归一化相对路径：统一 `/`、去除首尾 `/` 与冗余 `.` 段。
pub fn normalize_rel(rel: &str) -> String {
    let replaced = rel.replace('\\', "/");
    let mut parts: Vec<&str> = Vec::new();
    for seg in replaced.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            parts.pop();
        } else {
            parts.push(seg);
        }
    }
    parts.join("/")
}

fn read_exact_at(file: &File, mut offset: u64, mut buf: &mut [u8]) -> io::Result<()> {
    while !buf.is_empty() {
        #[cfg(unix)]
        let n = {
            use std::os::unix::fs::FileExt;
            file.read_at(buf, offset)?
        };
        #[cfg(windows)]
        let n = {
            use std::os::windows::fs::FileExt;
            file.seek_read(buf, offset)?
        };
        if n == 0 {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "unexpected EOF",
            ));
        }
        offset = offset.saturating_add(n as u64);
        buf = &mut buf[n..];
    }
    Ok(())
}

fn brotli_decompress_bounded(compressed: &[u8], max_out: usize) -> Result<Vec<u8>, String> {
    let mut reader = Cursor::new(compressed);
    let mut out = Vec::new();
    let mut limited = LimitedWriter {
        inner: &mut out,
        limit: max_out,
    };
    brotli::BrotliDecompress(&mut reader, &mut limited).map_err(|e| e.to_string())?;
    Ok(out)
}

struct LimitedWriter<'a> {
    inner: &'a mut Vec<u8>,
    limit: usize,
}

impl io::Write for LimitedWriter<'_> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if self.inner.len().saturating_add(buf.len()) > self.limit {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "decompressed size exceeds limit",
            ));
        }
        self.inner.extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

type ParsedIndex = (
    HashMap<String, FileEntry>,
    HashMap<String, Vec<String>>,
    u64,
);

fn parse_index(data: &[u8], index_offset: u64) -> Result<ParsedIndex, String> {
    let mut pos = 0usize;
    let count = read_u32(data, &mut pos)? as usize;
    let mut files = HashMap::with_capacity(count.min(4096));
    let mut dir_sets: HashMap<String, BTreeSet<String>> = HashMap::new();
    dir_sets.entry(String::new()).or_default();
    let mut default_mtime_ms = 0u64;

    for _ in 0..count {
        let path_len = read_u16(data, &mut pos)? as usize;
        let path_bytes = read_slice(data, &mut pos, path_len)?;
        let raw_path =
            std::str::from_utf8(path_bytes).map_err(|_| "密封内核索引路径非 UTF-8".to_owned())?;
        let rel = normalize_rel(raw_path);
        if rel.is_empty() {
            return Err("密封内核索引包含空路径".to_owned());
        }
        let offset = read_u64(data, &mut pos)?;
        let cipher_len = read_u32(data, &mut pos)?;
        let plain_len = read_u32(data, &mut pos)?;
        let nonce = read_fixed::<12>(data, &mut pos)?;
        let mtime_ms = read_u64(data, &mut pos)?;
        if default_mtime_ms == 0 {
            default_mtime_ms = mtime_ms;
        }

        let end = offset
            .checked_add(u64::from(cipher_len))
            .ok_or_else(|| "密封内核条目偏移溢出".to_owned())?;
        if offset < CORE_HEADER_LEN as u64
            || (cipher_len as usize) < AEAD_TAG_LEN
            || (cipher_len as usize) > MAX_ENTRY_CIPHER_BYTES
            || end > index_offset
            || (plain_len as usize) > MAX_ENTRY_PLAIN_BYTES
        {
            return Err("密封内核条目范围无效".to_owned());
        }

        // 记录路径各级父目录（排除内部引导脚本 __primus_vfs__.cjs 暴露在根目录列表中）
        if rel != "__primus_vfs__.cjs" {
            let parts: Vec<&str> = rel.split('/').collect();
            for depth in 0..parts.len() {
                let parent = if depth == 0 {
                    String::new()
                } else {
                    parts[..depth].join("/")
                };
                dir_sets
                    .entry(parent)
                    .or_default()
                    .insert(parts[depth].to_owned());
                if depth + 1 < parts.len() {
                    let sub_dir = parts[..=depth].join("/");
                    dir_sets.entry(sub_dir).or_default();
                }
            }
        }

        let path_hash: [u8; 32] = Sha256::digest(rel.as_bytes()).into();
        files.insert(
            rel,
            FileEntry {
                offset,
                cipher_len,
                plain_len,
                nonce,
                mtime_ms,
                path_hash,
            },
        );
    }

    if pos != data.len() {
        return Err("密封内核索引尾随多余字节".to_owned());
    }

    let dirs = dir_sets
        .into_iter()
        .map(|(k, v)| (k, v.into_iter().collect()))
        .collect();
    Ok((files, dirs, default_mtime_ms))
}

fn read_slice<'a>(data: &'a [u8], pos: &mut usize, len: usize) -> Result<&'a [u8], String> {
    let end = pos.checked_add(len).ok_or_else(|| "索引越界".to_owned())?;
    if end > data.len() {
        return Err("索引截断".to_owned());
    }
    let slice = &data[*pos..end];
    *pos = end;
    Ok(slice)
}

fn read_fixed<const N: usize>(data: &[u8], pos: &mut usize) -> Result<[u8; N], String> {
    let slice = read_slice(data, pos, N)?;
    Ok(slice.try_into().unwrap())
}

fn read_u16(data: &[u8], pos: &mut usize) -> Result<u16, String> {
    Ok(u16::from_le_bytes(read_fixed::<2>(data, pos)?))
}

fn read_u32(data: &[u8], pos: &mut usize) -> Result<u32, String> {
    Ok(u32::from_le_bytes(read_fixed::<4>(data, pos)?))
}

fn read_u64(data: &[u8], pos: &mut usize) -> Result<u64, String> {
    Ok(u64::from_le_bytes(read_fixed::<8>(data, pos)?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct TestDir(PathBuf);
    impl TestDir {
        fn new(name: &str) -> Self {
            static N: AtomicUsize = AtomicUsize::new(0);
            let p = std::env::temp_dir().join(format!(
                "primus-core-loader-{name}-{}-{}",
                std::process::id(),
                N.fetch_add(1, Ordering::Relaxed)
            ));
            let _ = std::fs::remove_dir_all(&p);
            std::fs::create_dir_all(&p).unwrap();
            Self(p)
        }
    }
    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn brotli_compress(data: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        {
            let mut w = brotli::CompressorWriter::new(&mut out, 4096, 5, 22);
            w.write_all(data).unwrap();
        }
        out
    }

    fn encrypt_aead(key: &[u8; 32], nonce: [u8; 12], plain: &[u8], aad: &[u8]) -> Vec<u8> {
        let unbound = UnboundKey::new(&CHACHA20_POLY1305, key).unwrap();
        let less_safe = LessSafeKey::new(unbound);
        let mut buf = plain.to_vec();
        less_safe
            .seal_in_place_append_tag(
                Nonce::assume_unique_for_key(nonce),
                Aad::from(aad),
                &mut buf,
            )
            .unwrap();
        buf
    }

    fn build_core_dat(key: &[u8; 32], items: &[(&str, &[u8])]) -> Vec<u8> {
        let mut payload = Vec::new();
        let mut idx_plain = Vec::new();
        idx_plain.extend_from_slice(&(items.len() as u32).to_le_bytes());
        let mut offset = CORE_HEADER_LEN as u64;

        for (i, (rel, raw)) in items.iter().enumerate() {
            let hash: [u8; 32] = Sha256::digest(rel.as_bytes()).into();
            let comp = brotli_compress(raw);
            let mut nonce = [0u8; 12];
            nonce[0] = (i as u8).wrapping_add(1);
            let mut aad = Vec::from(ENTRY_AAD_PREFIX);
            aad.extend_from_slice(&hash);
            let cipher = encrypt_aead(key, nonce, &comp, &aad);

            let rb = rel.as_bytes();
            idx_plain.extend_from_slice(&(rb.len() as u16).to_le_bytes());
            idx_plain.extend_from_slice(rb);
            idx_plain.extend_from_slice(&offset.to_le_bytes());
            idx_plain.extend_from_slice(&(cipher.len() as u32).to_le_bytes());
            idx_plain.extend_from_slice(&(raw.len() as u32).to_le_bytes());
            idx_plain.extend_from_slice(&nonce);
            idx_plain.extend_from_slice(&1_700_000_000_000u64.to_le_bytes());

            offset += cipher.len() as u64;
            payload.extend_from_slice(&cipher);
        }

        let index_offset = offset;
        let index_nonce = [0x55; 12];
        let index_comp = brotli_compress(&idx_plain);
        let index_cipher = encrypt_aead(key, index_nonce, &index_comp, INDEX_AAD);

        let mut dat = Vec::new();
        dat.extend_from_slice(CORE_MAGIC);
        dat.extend_from_slice(&CORE_VERSION.to_le_bytes());
        dat.extend_from_slice(&index_offset.to_le_bytes());
        dat.extend_from_slice(&(index_cipher.len() as u32).to_le_bytes());
        dat.extend_from_slice(&index_nonce);
        dat.extend_from_slice(&payload);
        dat.extend_from_slice(&index_cipher);
        dat
    }

    #[test]
    fn opens_and_reads_virtual_files_and_dirs() {
        let dir = TestDir::new("ok");
        let dat_path = dir.0.join("core.dat");
        let key = [0x7Au8; 32];
        let dat = build_core_dat(
            &key,
            &[
                ("__primus_vfs__.cjs", b"module.exports = {};"),
                ("package.json", br#"{"version":"1.5.2"}"#),
                ("dist/bundle/rpc-entry.js", b"export const ok = true;"),
                (
                    "extensions/primus-bundle.js",
                    b"export default function() {}",
                ),
            ],
        );
        std::fs::write(&dat_path, &dat).unwrap();

        let vfs = SealedCoreVfs::open(&dat_path, key).unwrap();
        assert!(vfs.has("package.json"));
        assert!(vfs.has("dist/bundle/rpc-entry.js"));
        assert!(vfs.is_dir("dist"));
        assert!(vfs.is_dir("dist/bundle"));
        assert!(!vfs.has("src"));

        assert_eq!(
            vfs.readdir("").unwrap(),
            &[
                "dist".to_owned(),
                "extensions".to_owned(),
                "package.json".to_owned()
            ]
        );
        assert_eq!(
            vfs.read("package.json").unwrap().unwrap(),
            br#"{"version":"1.5.2"}"#
        );
        assert_eq!(
            vfs.read("__primus_vfs__.cjs").unwrap().unwrap(),
            b"module.exports = {};"
        );
        assert!(vfs.read("missing.js").unwrap().is_none());
    }

    #[test]
    fn rejects_wrong_key_and_tampered_entry() {
        let dir = TestDir::new("tamper");
        let dat_path = dir.0.join("core.dat");
        let key = [0x33u8; 32];
        let mut dat = build_core_dat(&key, &[("rpc-entry.js", b"console.log(1)")]);
        std::fs::write(&dat_path, &dat).unwrap();

        assert!(SealedCoreVfs::open(&dat_path, [0x44u8; 32]).is_err());

        // 篡改文件体单字节，按需读取时 AEAD 验签失败
        dat[CORE_HEADER_LEN] ^= 0xFF;
        std::fs::write(&dat_path, &dat).unwrap();
        let vfs = SealedCoreVfs::open(&dat_path, key).unwrap();
        assert!(vfs.read("rpc-entry.js").is_err());

        // 超出索引密文上限的头部必须在分配缓冲区前作为归档错误拒绝
        let mut fake_header = [0u8; CORE_HEADER_LEN];
        fake_header[0..4].copy_from_slice(CORE_MAGIC);
        fake_header[4..8].copy_from_slice(&CORE_VERSION.to_le_bytes());
        fake_header[8..16].copy_from_slice(&(CORE_HEADER_LEN as u64).to_le_bytes());
        let huge_cipher = (MAX_INDEX_CIPHER_BYTES as u32) + 64;
        fake_header[16..20].copy_from_slice(&huge_cipher.to_le_bytes());
        let sparse_path = dir.0.join("oversized.dat");
        let f = File::create(&sparse_path).unwrap();
        f.set_len((CORE_HEADER_LEN as u64) + u64::from(huge_cipher))
            .unwrap();
        drop(f);
        {
            use std::io::Write;
            let mut wf = std::fs::OpenOptions::new()
                .write(true)
                .open(&sparse_path)
                .unwrap();
            wf.write_all(&fake_header).unwrap();
        }
        let err = SealedCoreVfs::open(&sparse_path, key).err().unwrap();
        assert!(err.contains("索引范围无效"), "unexpected err: {err}");
    }
}
