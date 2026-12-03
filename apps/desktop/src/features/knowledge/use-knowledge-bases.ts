"use client";

// 知识库卡片列表：读取、置顶、删除。每次读取递增序号，迟到的过期响应（切账号、退出登录、连续刷新）一律丢弃。
import { useCallback, useEffect, useRef, useState } from "react";
import { getPlatform } from "@/lib/platform";
import { strings } from "@/lib/strings";
import {
  asRecord,
  errorMessage,
  type KnowledgeBaseItem,
  mapBaseItems,
  sortBases,
  str,
} from "./knowledge-utils";

const t = strings.knowledge;
const tc = t.cardMenu;

export function useKnowledgeBases() {
  const [bases, setBases] = useState<KnowledgeBaseItem[]>([]);
  const [loadingBases, setLoadingBases] = useState(false);
  const [basesError, setBasesError] = useState<string | null>(null);
  const [pinningId, setPinningId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const seqRef = useRef(0);

  useEffect(
    () => () => {
      seqRef.current++;
    },
    [],
  );

  const loadBases = useCallback(async () => {
    const seq = ++seqRef.current;
    setLoadingBases(true);
    setBasesError(null);
    try {
      const p = await getPlatform();
      const json = await p.knowledgeRequest("GET", "/api/v1/knowledge-bases");
      if (seq !== seqRef.current) return;
      setBases(sortBases(mapBaseItems(json)));
    } catch (e) {
      if (seq === seqRef.current) {
        setBasesError(errorMessage(e, t.loadBasesFailed));
      }
    } finally {
      if (seq === seqRef.current) {
        setLoadingBases(false);
      }
    }
  }, []);

  /** 退出登录 / 切换账号：作废在途请求并清空列表，避免旧账号的知识库残留 */
  const resetBases = useCallback(() => {
    seqRef.current++;
    setBases([]);
    setLoadingBases(false);
    setBasesError(null);
    setPinningId(null);
  }, []);

  const togglePin = useCallback(
    async (kb: KnowledgeBaseItem) => {
      if (pinningId) return;
      const seq = seqRef.current;
      setPinningId(kb.id);
      setBasesError(null);
      try {
        const p = await getPlatform();
        const res = await p.knowledgeRequest(
          "PUT",
          `/api/v1/knowledge-bases/${encodeURIComponent(kb.id)}/pin`,
          {},
        );
        if (seq !== seqRef.current) return;
        const data = asRecord(asRecord(res)?.data) ?? asRecord(res);
        if (data && typeof data.is_pinned === "boolean") {
          const nextPinned = data.is_pinned;
          const nextPinnedAtRaw = str(data.pinned_at);
          const nextPinnedAt = nextPinnedAtRaw
            ? Date.parse(nextPinnedAtRaw)
            : nextPinned
              ? Date.now()
              : undefined;
          setBases((prev) =>
            sortBases(
              prev.map((item) =>
                item.id === kb.id
                  ? {
                      ...item,
                      pinned: nextPinned,
                      pinnedAt:
                        nextPinned && nextPinnedAt !== undefined && Number.isFinite(nextPinnedAt)
                          ? nextPinnedAt
                          : undefined,
                    }
                  : item,
              ),
            ),
          );
        }
        await loadBases();
      } catch (e) {
        if (seq === seqRef.current) {
          setBasesError(errorMessage(e, tc.pinFailed));
        }
      } finally {
        setPinningId(null);
      }
    },
    [pinningId, loadBases],
  );

  /** 删除成功返回 true；失败时写入列表错误横幅并返回 false */
  const deleteBase = useCallback(
    async (kb: KnowledgeBaseItem): Promise<boolean> => {
      if (deletingId) return false;
      setDeletingId(kb.id);
      setBasesError(null);
      try {
        const p = await getPlatform();
        await p.knowledgeRequest("DELETE", `/api/v1/knowledge-bases/${encodeURIComponent(kb.id)}`);
        setBases((prev) => prev.filter((item) => item.id !== kb.id));
        void loadBases();
        return true;
      } catch (e) {
        setBasesError(errorMessage(e, tc.deleteFailed));
        return false;
      } finally {
        setDeletingId(null);
      }
    },
    [deletingId, loadBases],
  );

  return {
    bases,
    loadingBases,
    basesError,
    pinningId,
    deletingId,
    loadBases,
    resetBases,
    togglePin,
    deleteBase,
  };
}
