//! 密封前端资产（`frontend.pak`）解密结果的内存缓存（ADR 0028 M2 修订，2026-12 性能修复）。
//!
//! 静态资源响应头是 `no-store`、WebView2 磁盘缓存每次启动清理（ADR 0028，这两项不变），
//! 因此重载页面、路由切换取 RSC 数据（`index.txt`）、多个窗口 / 预览重复请求同一文件时，
//! 每次都要重新读盘、ChaCha20-Poly1305 解密并 Brotli 解压。这里在 `Primus.exe` 进程内按路径哈希缓存解密后的明文：
//! - 只缓存不超过 [`MAX_ENTRY_BYTES`] 的条目，总量不超过 [`MAX_TOTAL_BYTES`]，超出时按最久未用淘汰；
//! - 明文本来就会交给 WebView（渲染进程内存里同样有一份），缓存在同一进程里不扩大暴露面：
//!   能读 `Primus.exe` 内存的人同样能读到解密密钥；磁盘上仍然没有明文。
//! - `release_lock` 时 [`PlainCache::clear`] 清空并推进代次：释放前开始、释放后才读完的请求带着旧代次，
//!   [`PlainCache::insert`] 拒绝写入，之后的读取都经重开时的整包 SHA-256 复核。

#![cfg_attr(not(primus_sealed_frontend), allow(dead_code))]

use std::collections::HashMap;
use std::sync::Arc;

/// 单个条目的缓存上限：更大的文件（如字体、大图）每次照常解密
pub(crate) const MAX_ENTRY_BYTES: usize = 2 * 1024 * 1024;
/// 缓存总量上限
pub(crate) const MAX_TOTAL_BYTES: usize = 24 * 1024 * 1024;

/// 按路径哈希索引的明文缓存（最久未用淘汰）。调用方负责加锁。
#[derive(Default)]
pub(crate) struct PlainCache {
    entries: HashMap<[u8; 32], (Arc<[u8]>, u64)>,
    total: usize,
    tick: u64,
    /// 清空次数：读取开始时记下，写回时不一致就丢弃（见 [`PlainCache::insert`]）
    generation: u64,
}

impl PlainCache {
    /// 命中时返回明文并刷新最近使用时间
    pub(crate) fn get(&mut self, key: &[u8; 32]) -> Option<Arc<[u8]>> {
        self.tick += 1;
        let tick = self.tick;
        self.entries.get_mut(key).map(|(data, used)| {
            *used = tick;
            Arc::clone(data)
        })
    }

    /// 当前代次：读取开始（未命中、准备读盘解密）时记下，写回时交给 [`PlainCache::insert`]
    pub(crate) fn generation(&self) -> u64 {
        self.generation
    }

    /// 清空全部条目并推进代次：清空前开始的读取不能再写回
    pub(crate) fn clear(&mut self) {
        self.entries.clear();
        self.total = 0;
        self.generation += 1;
    }

    /// 放入一条明文（只有通过检查才复制一份）：`generation` 不是当前代次（读取期间被清空过）、
    /// 或超过单条上限的不缓存；总量超限时淘汰最久未用的条目
    pub(crate) fn insert(&mut self, generation: u64, key: [u8; 32], data: &[u8]) {
        if generation != self.generation || data.len() > MAX_ENTRY_BYTES {
            return;
        }
        let data: Arc<[u8]> = Arc::from(data);
        self.tick += 1;
        if let Some((old, _)) = self.entries.remove(&key) {
            self.total -= old.len();
        }
        while self.total + data.len() > MAX_TOTAL_BYTES {
            let Some(oldest) = self
                .entries
                .iter()
                .min_by_key(|(_, (_, used))| *used)
                .map(|(k, _)| *k)
            else {
                break;
            };
            if let Some((old, _)) = self.entries.remove(&oldest) {
                self.total -= old.len();
            }
        }
        self.total += data.len();
        self.entries.insert(key, (data, self.tick));
    }

    #[cfg(test)]
    fn total(&self) -> usize {
        self.total
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(n: u8) -> [u8; 32] {
        [n; 32]
    }

    fn bytes(len: usize) -> Vec<u8> {
        vec![7u8; len]
    }

    #[test]
    fn hit_and_miss() {
        let mut c = PlainCache::default();
        assert!(c.get(&key(1)).is_none());
        c.insert(c.generation(), key(1), b"abc");
        assert_eq!(c.get(&key(1)).as_deref(), Some(&b"abc"[..]));
        // 同一键重复放入不重复计量
        c.insert(c.generation(), key(1), b"abcd");
        assert_eq!(c.total(), 4);
    }

    #[test]
    fn skips_oversized_entries() {
        let mut c = PlainCache::default();
        c.insert(c.generation(), key(1), &bytes(MAX_ENTRY_BYTES + 1));
        assert!(c.get(&key(1)).is_none());
        assert_eq!(c.total(), 0);
    }

    #[test]
    fn evicts_least_recently_used_within_budget() {
        let mut c = PlainCache::default();
        let n = MAX_TOTAL_BYTES / MAX_ENTRY_BYTES;
        for i in 0..n {
            c.insert(c.generation(), key(i as u8), &bytes(MAX_ENTRY_BYTES));
        }
        assert_eq!(c.total(), n * MAX_ENTRY_BYTES);
        // 用一下第 0 个，再放一个新的：淘汰的是第 1 个（最久未用）
        assert!(c.get(&key(0)).is_some());
        c.insert(c.generation(), key(200), &bytes(MAX_ENTRY_BYTES));
        assert!(c.total() <= MAX_TOTAL_BYTES);
        assert!(c.get(&key(0)).is_some());
        assert!(c.get(&key(1)).is_none());
        assert!(c.get(&key(200)).is_some());
    }

    #[test]
    fn clear_rejects_reads_started_before_it() {
        let mut c = PlainCache::default();
        c.insert(c.generation(), key(1), b"old");
        // 读取开始时记下代次，读盘期间被清空（release_lock）
        let started = c.generation();
        c.clear();
        assert!(c.get(&key(1)).is_none());
        assert_eq!(c.total(), 0);
        c.insert(started, key(2), b"stale");
        assert!(c.get(&key(2)).is_none(), "清空前开始的读取不写回");
        assert_eq!(c.total(), 0);
        // 清空后开始的读取照常缓存
        c.insert(c.generation(), key(2), b"fresh");
        assert_eq!(c.get(&key(2)).as_deref(), Some(&b"fresh"[..]));
    }
}
