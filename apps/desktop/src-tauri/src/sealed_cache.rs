//! 密封前端资产（`frontend.pak`）解密结果的内存缓存（ADR 0028 M2 修订，2026-12 性能修复）。
//!
//! 静态资源响应头是 `no-store`、WebView2 磁盘缓存每次启动清理（ADR 0028，这两项不变），
//! 因此重载页面、路由切换取 RSC 数据（`index.txt`）、多个窗口 / 预览重复请求同一文件时，
//! 每次都要重新读盘、ChaCha20-Poly1305 解密并 Brotli 解压。这里在 `Primus.exe` 进程内按路径哈希缓存解密后的明文：
//! - 只缓存不超过 [`MAX_ENTRY_BYTES`] 的条目，总量不超过 [`MAX_TOTAL_BYTES`]，超出时按最久未用淘汰；
//! - 明文本来就会交给 WebView（渲染进程内存里同样有一份），缓存在同一进程里不扩大暴露面：
//!   能读 `Primus.exe` 内存的人同样能读到解密密钥；磁盘上仍然没有明文。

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

    /// 放入一条明文；超过单条上限的不缓存，总量超限时淘汰最久未用的条目
    pub(crate) fn insert(&mut self, key: [u8; 32], data: Arc<[u8]>) {
        if data.len() > MAX_ENTRY_BYTES {
            return;
        }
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

    fn bytes(len: usize) -> Arc<[u8]> {
        vec![7u8; len].into()
    }

    #[test]
    fn hit_and_miss() {
        let mut c = PlainCache::default();
        assert!(c.get(&key(1)).is_none());
        c.insert(key(1), Arc::from(&b"abc"[..]));
        assert_eq!(c.get(&key(1)).as_deref(), Some(&b"abc"[..]));
        // 同一键重复放入不重复计量
        c.insert(key(1), Arc::from(&b"abcd"[..]));
        assert_eq!(c.total(), 4);
    }

    #[test]
    fn skips_oversized_entries() {
        let mut c = PlainCache::default();
        c.insert(key(1), bytes(MAX_ENTRY_BYTES + 1));
        assert!(c.get(&key(1)).is_none());
        assert_eq!(c.total(), 0);
    }

    #[test]
    fn evicts_least_recently_used_within_budget() {
        let mut c = PlainCache::default();
        let n = MAX_TOTAL_BYTES / MAX_ENTRY_BYTES;
        for i in 0..n {
            c.insert(key(i as u8), bytes(MAX_ENTRY_BYTES));
        }
        assert_eq!(c.total(), n * MAX_ENTRY_BYTES);
        // 用一下第 0 个，再放一个新的：淘汰的是第 1 个（最久未用）
        assert!(c.get(&key(0)).is_some());
        c.insert(key(200), bytes(MAX_ENTRY_BYTES));
        assert!(c.total() <= MAX_TOTAL_BYTES);
        assert!(c.get(&key(0)).is_some());
        assert!(c.get(&key(1)).is_none());
        assert!(c.get(&key(200)).is_some());
    }
}
