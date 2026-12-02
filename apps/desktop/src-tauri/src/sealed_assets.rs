//! 密封前端资产包（`resources/frontend.pak`，PRFP v1）按需解密读取器（ADR 0028 M2）。
//!
//! 职责：
//! 1. 启动时以非可继承只读句柄打开 `frontend.pak`，流式校验整包 SHA-256 与构建期固化值一致；
//! 2. 仅将路径哈希索引（`SHA-256(assetKey) -> 元数据 + 内联 <script> CSP 哈希`）解密驻留内存，
//!    文件内容按 WebView2 请求实时定位读取、ChaCha20-Poly1305 验签解密并 Brotli 解压；
//!    解密结果进有界内存缓存（`sealed_cache.rs`，单条 ≤ 2 MiB、总量 ≤ 24 MiB），同一文件不重复解密；
//! 3. `csp_hashes` 只返回 `CspHash::Script`，绝不返回 `CspHash::Style`（防止破坏 `style-src 'unsafe-inline'`）；
//! 4. 提供 `SealedAssetsHandle::release_lock()` 在触发热更新前释放只读文件锁，并在更新取消时支持自动重开。

use std::borrow::Cow;
use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::{self, Cursor, Read};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError, RwLock};

use ring::aead::{Aad, CHACHA20_POLY1305, LessSafeKey, Nonce, UnboundKey};
use sha2::{Digest, Sha256};
use tauri::utils::assets::{AssetKey, AssetsIter, CspHash};

use crate::sealed_cache::PlainCache;

const PAK_MAGIC: &[u8; 4] = b"PRFP";
const PAK_VERSION: u32 = 1;
const PAK_HEADER_LEN: usize = 32;
const INDEX_AAD: &[u8] = b"PRFP1:INDEX";
#[cfg_attr(not(primus_sealed_frontend), allow(dead_code))]
const ENTRY_AAD_PREFIX: &[u8] = b"PRFP1:";
const AEAD_TAG_LEN: usize = 16;
const MAX_INDEX_PLAIN_BYTES: usize = 32 * 1024 * 1024;
const MAX_INDEX_CIPHER_BYTES: usize = MAX_INDEX_PLAIN_BYTES + AEAD_TAG_LEN + 4096;
const MAX_ENTRY_PLAIN_BYTES: usize = 128 * 1024 * 1024;

fn alloc_zeroed_buf(len: usize, label: &str) -> Result<Vec<u8>, String> {
    let mut v = Vec::new();
    v.try_reserve_exact(len)
        .map_err(|_| format!("{label}内存分配失败（{len} 字节）"))?;
    v.resize(len, 0);
    Ok(v)
}

#[cfg_attr(not(primus_sealed_frontend), allow(dead_code))]
struct SealedEntry {
    offset: u64,
    cipher_len: u32,
    plain_len: u32,
    nonce: [u8; 12],
    csp_scripts: Vec<String>,
}

#[cfg_attr(not(primus_sealed_frontend), allow(dead_code))]
struct SealedAssetsInner {
    path: PathBuf,
    expected_sha256: [u8; 32],
    file: RwLock<Option<File>>,
    key: LessSafeKey,
    entries: HashMap<[u8; 32], SealedEntry>,
    /// 解密后明文的有界缓存（sealed_cache.rs）：no-store 下重载与路由切换不再重复解密同一文件
    cache: Mutex<PlainCache>,
}

/// 供 `Context::set_assets` 使用的密封前端资产提供者。
#[cfg_attr(not(primus_sealed_frontend), allow(dead_code))]
pub(crate) struct SealedAssets {
    inner: Arc<SealedAssetsInner>,
}

/// 当 `frontend.pak` 缺失或损坏时挂载的空资产提供者：阻断任何明文前端回退，
/// 同时允许薄壳进入 `setup` 先尝试应用已下载的待装更新包（ADR 0028）。
#[allow(dead_code)]
pub(crate) struct EmptyBlockedAssets;

impl<R: tauri::Runtime> tauri::Assets<R> for EmptyBlockedAssets {
    fn get(&self, _key: &AssetKey) -> Option<Cow<'_, [u8]>> {
        None
    }

    fn iter(&self) -> Box<AssetsIter<'_>> {
        Box::new(std::iter::empty())
    }

    fn csp_hashes(&self, _html_path: &AssetKey) -> Box<dyn Iterator<Item = CspHash<'_>> + '_> {
        Box::new(std::iter::empty())
    }
}

/// 供薄壳状态管理持有的可释放锁句柄：在启动更新安装器或退出前释放 `frontend.pak` 只读句柄。
#[derive(Clone)]
pub(crate) struct SealedAssetsHandle {
    inner: Arc<SealedAssetsInner>,
}

impl SealedAssetsHandle {
    /// 释放 `frontend.pak` 的只读文件锁，允许 Windows Installer 无冲突替换文件。
    /// 同时清空明文缓存：之后的读取都经重开时的整包 SHA-256 复核。
    pub(crate) fn release_lock(&self) {
        let mut guard = self.inner.file.write().unwrap_or_else(|e| e.into_inner());
        guard.take();
        // 在持有文件写锁时清空并推进代次：在途读取（释放前开始）不会再写回缓存
        self.inner
            .cache
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clear();
    }

    /// 更新取消或未进入安装流程时重新获取 `frontend.pak` 只读锁并复核整包 SHA-256。
    pub(crate) fn reacquire_lock(&self) -> Result<(), String> {
        let mut guard = self.inner.file.write().unwrap_or_else(|e| e.into_inner());
        if guard.is_none() {
            let (reopened, _) = open_and_verify_pak(&self.inner.path, &self.inner.expected_sha256)?;
            *guard = Some(reopened);
        }
        Ok(())
    }
}

fn open_and_verify_pak(path: &Path, expected_sha256: &[u8; 32]) -> Result<(File, u64), String> {
    let mut file = open_readonly_locked(path)
        .map_err(|e| format!("无法打开前端资源包 {}：{e}", path.display()))?;
    let (actual_sha256, file_len) =
        hash_file(&mut file).map_err(|e| format!("无法读取前端资源包 {}：{e}", path.display()))?;
    if actual_sha256 != *expected_sha256 {
        return Err("前端资源包完整性校验失败，安装包可能已损坏或被篡改".to_owned());
    }
    if file_len < PAK_HEADER_LEN as u64 {
        return Err("前端资源包文件头不完整".to_owned());
    }
    Ok((file, file_len))
}

impl SealedAssets {
    /// 打开并校验 `frontend.pak`，解析加密索引，返回资产提供者与可释放锁句柄。
    #[allow(dead_code)]
    pub(crate) fn open(
        path: &Path,
        key_bytes: &[u8; 32],
        expected_sha256: &[u8; 32],
    ) -> Result<(Self, SealedAssetsHandle), String> {
        // 1. 打开只读锁句柄并流式核验整包 SHA-256 与最小字节数
        let (file, file_len) = open_and_verify_pak(path, expected_sha256)?;

        // 2. 解析 32 字节文件头
        let mut header = [0u8; PAK_HEADER_LEN];
        read_exact_at(&file, 0, &mut header)
            .map_err(|e| format!("读取前端资源包文件头失败：{e}"))?;
        if &header[0..4] != PAK_MAGIC {
            return Err("前端资源包格式标识不匹配".to_owned());
        }
        let version = u32::from_le_bytes(header[4..8].try_into().unwrap());
        if version != PAK_VERSION {
            return Err(format!("不支持的前端资源包版本：{version}"));
        }
        let index_offset = u64::from_le_bytes(header[8..16].try_into().unwrap());
        let index_cipher_len = u32::from_le_bytes(header[16..20].try_into().unwrap());
        let mut index_nonce = [0u8; 12];
        index_nonce.copy_from_slice(&header[20..32]);

        let index_end = index_offset
            .checked_add(u64::from(index_cipher_len))
            .ok_or_else(|| "前端资源包索引偏移溢出".to_owned())?;
        if index_offset < PAK_HEADER_LEN as u64
            || (index_cipher_len as usize) < AEAD_TAG_LEN
            || (index_cipher_len as usize) > MAX_INDEX_CIPHER_BYTES
            || index_end > file_len
        {
            return Err("前端资源包索引范围无效".to_owned());
        }

        // 3. 解密并解压索引
        let unbound = UnboundKey::new(&CHACHA20_POLY1305, key_bytes)
            .map_err(|_| "初始化前端资源包密钥失败".to_owned())?;
        let key = LessSafeKey::new(unbound);

        let mut index_buf = alloc_zeroed_buf(index_cipher_len as usize, "前端资源包索引")?;
        read_exact_at(&file, index_offset, &mut index_buf)
            .map_err(|e| format!("读取前端资源包索引失败：{e}"))?;
        let index_compressed = key
            .open_in_place(
                Nonce::assume_unique_for_key(index_nonce),
                Aad::from(INDEX_AAD),
                &mut index_buf,
            )
            .map_err(|_| "前端资源包索引认证解密失败".to_owned())?;
        let index_plain = brotli_decompress_bounded(index_compressed, MAX_INDEX_PLAIN_BYTES)
            .map_err(|e| format!("前端资源包索引解压失败：{e}"))?;

        let entries = parse_index(&index_plain, index_offset)?;

        let inner = Arc::new(SealedAssetsInner {
            path: path.to_path_buf(),
            expected_sha256: *expected_sha256,
            file: RwLock::new(Some(file)),
            key,
            entries,
            cache: Mutex::new(PlainCache::default()),
        });
        let handle = SealedAssetsHandle {
            inner: Arc::clone(&inner),
        };
        Ok((Self { inner }, handle))
    }

    #[cfg_attr(not(primus_sealed_frontend), allow(dead_code))]
    fn read_entry_bytes(&self, key_hash: &[u8; 32], entry: &SealedEntry) -> Option<Vec<u8>> {
        if (entry.cipher_len as usize) < AEAD_TAG_LEN
            || (entry.plain_len as usize) > MAX_ENTRY_PLAIN_BYTES
        {
            return None;
        }
        let mut cipher_buf = vec![0u8; entry.cipher_len as usize];
        // 快速路径：并发读锁直接定位读取
        let read_ok = {
            let guard = self.inner.file.read().unwrap_or_else(|e| e.into_inner());
            if let Some(ref f) = *guard {
                read_exact_at(f, entry.offset, &mut cipher_buf).is_ok()
            } else {
                false
            }
        };
        // 若更新取消曾临时释放锁，则自动重开只读句柄并复核整包 SHA-256
        if !read_ok {
            let mut guard = self.inner.file.write().unwrap_or_else(|e| e.into_inner());
            if guard.is_none() {
                let (reopened, _) =
                    open_and_verify_pak(&self.inner.path, &self.inner.expected_sha256).ok()?;
                *guard = Some(reopened);
            }
            let f = guard.as_ref()?;
            read_exact_at(f, entry.offset, &mut cipher_buf).ok()?;
        }

        let mut aad_bytes = [0u8; ENTRY_AAD_PREFIX.len() + 32];
        aad_bytes[..ENTRY_AAD_PREFIX.len()].copy_from_slice(ENTRY_AAD_PREFIX);
        aad_bytes[ENTRY_AAD_PREFIX.len()..].copy_from_slice(key_hash);

        let compressed = self
            .inner
            .key
            .open_in_place(
                Nonce::assume_unique_for_key(entry.nonce),
                Aad::from(&aad_bytes[..]),
                &mut cipher_buf,
            )
            .ok()?;

        let plain =
            brotli_decompress_bounded(compressed, (entry.plain_len as usize).saturating_add(1))
                .ok()?;
        if plain.len() != entry.plain_len as usize {
            return None;
        }
        Some(plain)
    }
}

impl<R: tauri::Runtime> tauri::Assets<R> for SealedAssets {
    fn get(&self, key: &AssetKey) -> Option<Cow<'_, [u8]>> {
        let key_hash: [u8; 32] = Sha256::digest(key.as_ref().as_bytes()).into();
        let entry = self.inner.entries.get(&key_hash)?;
        let (cached, generation) = {
            let mut cache = self
                .inner
                .cache
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            (cache.get(&key_hash), cache.generation())
        };
        if let Some(plain) = cached {
            return Some(Cow::Owned(plain.to_vec()));
        }
        let plain = self.read_entry_bytes(&key_hash, entry)?;
        // 读取期间若 release_lock 清空过缓存（代次变了），结果不写回；超过单条上限的也不复制
        self.inner
            .cache
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(generation, key_hash, &plain);
        Some(Cow::Owned(plain))
    }

    fn iter(&self) -> Box<AssetsIter<'_>> {
        Box::new(std::iter::empty())
    }

    fn csp_hashes(&self, html_path: &AssetKey) -> Box<dyn Iterator<Item = CspHash<'_>> + '_> {
        let key_hash: [u8; 32] = Sha256::digest(html_path.as_ref().as_bytes()).into();
        match self.inner.entries.get(&key_hash) {
            // 仅返回 CspHash::Script，绝不返回 CspHash::Style（防止破坏 style-src 'unsafe-inline'）
            Some(entry) => Box::new(
                entry
                    .csp_scripts
                    .iter()
                    .map(|s| CspHash::Script(s.as_str())),
            ),
            None => Box::new(std::iter::empty()),
        }
    }
}

/// 打开不可继承的只读句柄：Windows 上仅共享读（阻止运行期原地覆盖/删除），Unix 上标准 `O_CLOEXEC` 只读打开。
pub(crate) fn open_readonly_locked(path: &Path) -> io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // FILE_SHARE_READ = 0x1（不共享写/删；std 默认 bInheritHandle = FALSE）
        opts.share_mode(1);
    }
    opts.open(path)
}

fn hash_file(file: &mut File) -> io::Result<([u8; 32], u64)> {
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    let mut total = 0u64;
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        total = total.saturating_add(n as u64);
    }
    Ok((hasher.finalize().into(), total))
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

fn parse_index(data: &[u8], index_offset: u64) -> Result<HashMap<[u8; 32], SealedEntry>, String> {
    let mut pos = 0usize;
    let count = read_u32(data, &mut pos)? as usize;
    let mut map = HashMap::with_capacity(count.min(4096));

    for _ in 0..count {
        let key_hash = read_fixed::<32>(data, &mut pos)?;
        let offset = read_u64(data, &mut pos)?;
        let cipher_len = read_u32(data, &mut pos)?;
        let plain_len = read_u32(data, &mut pos)?;
        let nonce = read_fixed::<12>(data, &mut pos)?;
        let csp_count = read_u16(data, &mut pos)? as usize;

        let end = offset
            .checked_add(u64::from(cipher_len))
            .ok_or_else(|| "前端资源条目偏移溢出".to_owned())?;
        if offset < PAK_HEADER_LEN as u64
            || (cipher_len as usize) < AEAD_TAG_LEN
            || end > index_offset
            || (plain_len as usize) > MAX_ENTRY_PLAIN_BYTES
        {
            return Err("前端资源条目范围无效".to_owned());
        }

        let mut csp_scripts = Vec::with_capacity(csp_count);
        for _ in 0..csp_count {
            let slen = read_u16(data, &mut pos)? as usize;
            let slice = read_slice(data, &mut pos, slen)?;
            let s = std::str::from_utf8(slice)
                .map_err(|_| "CSP 哈希不是合法 UTF-8".to_owned())?
                .to_owned();
            csp_scripts.push(s);
        }

        map.insert(
            key_hash,
            SealedEntry {
                offset,
                cipher_len,
                plain_len,
                nonce,
                csp_scripts,
            },
        );
    }

    if pos != data.len() {
        return Err("前端资源索引尾随多余字节".to_owned());
    }
    Ok(map)
}

fn read_slice<'a>(data: &'a [u8], pos: &mut usize, len: usize) -> Result<&'a [u8], String> {
    let end = pos
        .checked_add(len)
        .ok_or_else(|| "索引读取越界".to_owned())?;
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
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tauri::Assets;

    struct TestDir(PathBuf);

    impl TestDir {
        fn new(name: &str) -> Self {
            static COUNTER: AtomicUsize = AtomicUsize::new(0);
            let n = COUNTER.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "primus-sealed-assets-{name}-{}-{n}",
                std::process::id()
            ));
            let _ = std::fs::remove_dir_all(&path);
            std::fs::create_dir_all(&path).unwrap();
            Self(path)
        }

        fn path(&self) -> &Path {
            &self.0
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

    fn build_test_pak(key: &[u8; 32], items: &[(&str, &[u8], Vec<&str>)]) -> (Vec<u8>, [u8; 32]) {
        let mut payload = Vec::new();
        let mut index_plain = Vec::new();
        index_plain.extend_from_slice(&(items.len() as u32).to_le_bytes());
        let mut offset = PAK_HEADER_LEN as u64;

        for (idx, (asset_key, raw, csp)) in items.iter().enumerate() {
            let key_hash: [u8; 32] = Sha256::digest(asset_key.as_bytes()).into();
            let compressed = brotli_compress(raw);
            let mut nonce = [0u8; 12];
            nonce[0] = (idx as u8).wrapping_add(1);
            let mut aad = Vec::from(ENTRY_AAD_PREFIX);
            aad.extend_from_slice(&key_hash);
            let cipher = encrypt_aead(key, nonce, &compressed, &aad);

            index_plain.extend_from_slice(&key_hash);
            index_plain.extend_from_slice(&offset.to_le_bytes());
            index_plain.extend_from_slice(&(cipher.len() as u32).to_le_bytes());
            index_plain.extend_from_slice(&(raw.len() as u32).to_le_bytes());
            index_plain.extend_from_slice(&nonce);
            index_plain.extend_from_slice(&(csp.len() as u16).to_le_bytes());
            for h in csp {
                let hb = h.as_bytes();
                index_plain.extend_from_slice(&(hb.len() as u16).to_le_bytes());
                index_plain.extend_from_slice(hb);
            }

            offset += cipher.len() as u64;
            payload.extend_from_slice(&cipher);
        }

        let index_offset = offset;
        let index_nonce = [0xAA; 12];
        let index_compressed = brotli_compress(&index_plain);
        let index_cipher = encrypt_aead(key, index_nonce, &index_compressed, INDEX_AAD);

        let mut pak = Vec::with_capacity(PAK_HEADER_LEN + payload.len() + index_cipher.len());
        pak.extend_from_slice(PAK_MAGIC);
        pak.extend_from_slice(&PAK_VERSION.to_le_bytes());
        pak.extend_from_slice(&index_offset.to_le_bytes());
        pak.extend_from_slice(&(index_cipher.len() as u32).to_le_bytes());
        pak.extend_from_slice(&index_nonce);
        pak.extend_from_slice(&payload);
        pak.extend_from_slice(&index_cipher);

        let sha: [u8; 32] = Sha256::digest(&pak).into();
        (pak, sha)
    }

    #[test]
    fn opens_decrypts_returns_only_script_csp_and_supports_lock_release() {
        let dir = TestDir::new("ok");
        let pak_path = dir.path().join("frontend.pak");
        let key = [0x42u8; 32];
        let html = b"<!doctype html><html><script>console.log(1)</script></html>";
        let js = b"export const greeting = 'primus-sealed-ok';";
        let (pak, sha) = build_test_pak(
            &key,
            &[
                ("/index.html", html, vec!["'sha256-abc123='"]),
                ("/_next/static/chunks/app.js", js, vec![]),
            ],
        );
        std::fs::write(&pak_path, &pak).unwrap();

        let (assets, handle) = SealedAssets::open(&pak_path, &key, &sha).unwrap();

        // 按需解密读取
        let got_html =
            <SealedAssets as Assets<tauri::Wry>>::get(&assets, &AssetKey::from("index.html"))
                .expect("index.html 应可读");
        assert_eq!(got_html.as_ref(), html);

        let got_js = <SealedAssets as Assets<tauri::Wry>>::get(
            &assets,
            &AssetKey::from("/_next/static/chunks/app.js"),
        )
        .expect("app.js 应可读");
        assert_eq!(got_js.as_ref(), js);

        assert!(
            <SealedAssets as Assets<tauri::Wry>>::get(&assets, &AssetKey::from("/missing.js"))
                .is_none()
        );

        // CSP 哈希仅返回 Script，绝不返回 Style
        let hashes: Vec<_> = <SealedAssets as Assets<tauri::Wry>>::csp_hashes(
            &assets,
            &AssetKey::from("index.html"),
        )
        .collect();
        assert_eq!(hashes.len(), 1);
        assert_eq!(hashes[0].directive(), "script-src");
        assert_eq!(hashes[0].hash(), "'sha256-abc123='");

        // iter 不暴露内部资产列表
        assert_eq!(
            <SealedAssets as Assets<tauri::Wry>>::iter(&assets).count(),
            0
        );

        // 再次读取命中缓存，内容一致
        let cached_js = <SealedAssets as Assets<tauri::Wry>>::get(
            &assets,
            &AssetKey::from("/_next/static/chunks/app.js"),
        )
        .expect("app.js 应可再次读取");
        assert_eq!(cached_js.as_ref(), js);

        // 释放只读锁（同时清空缓存）后，若未退出继续访问可自动重开
        handle.release_lock();
        let got_again =
            <SealedAssets as Assets<tauri::Wry>>::get(&assets, &AssetKey::from("index.html"))
                .expect("释放锁后重开应仍可读");
        assert_eq!(got_again.as_ref(), html);
    }

    #[test]
    fn rejects_tampered_pak_or_wrong_key() {
        let dir = TestDir::new("tamper");
        let pak_path = dir.path().join("frontend.pak");
        let key = [0x11u8; 32];
        let (mut pak, sha) = build_test_pak(&key, &[("/index.html", b"hello", vec![])]);
        std::fs::write(&pak_path, &pak).unwrap();

        // 错误密钥应被拒
        let wrong_key = [0x22u8; 32];
        assert!(SealedAssets::open(&pak_path, &wrong_key, &sha).is_err());

        // 篡改单字节应被整包 SHA-256 校验拦截
        let last = pak.len() - 1;
        pak[last] ^= 0x01;
        std::fs::write(&pak_path, &pak).unwrap();
        assert!(SealedAssets::open(&pak_path, &key, &sha).is_err());
    }

    #[test]
    fn rejects_tampered_pak_on_reopen_after_lock_release() {
        let dir = TestDir::new("tamper-reopen");
        let pak_path = dir.path().join("frontend.pak");
        let key = [0x33u8; 32];
        let (mut pak, sha) = build_test_pak(&key, &[("/index.html", b"hello-reopen", vec![])]);
        std::fs::write(&pak_path, &pak).unwrap();

        let (assets, handle) = SealedAssets::open(&pak_path, &key, &sha).unwrap();
        handle.release_lock();

        // 锁释放窗口内若磁盘包被追加或篡改，重锁与懒重开都必须被整包 SHA-256 拒绝
        pak.push(0xFF);
        std::fs::write(&pak_path, &pak).unwrap();
        assert!(handle.reacquire_lock().is_err());
        assert!(
            <SealedAssets as Assets<tauri::Wry>>::get(&assets, &AssetKey::from("index.html"))
                .is_none()
        );
    }

    #[test]
    fn sealed_frontend_dist_parses_as_directory_not_url() {
        use tauri::utils::config::FrontendDist;

        // 相对 POSIX 路径必须反序列化为 Directory，保证运行时导航到 tauri.localhost
        let rel: FrontendDist =
            serde_json::from_str(r#""../../../dist/frontend-sealed-empty""#).unwrap();
        assert!(
            matches!(rel, FrontendDist::Directory(_)),
            "expected FrontendDist::Directory, got {rel:?}"
        );
    }
}
