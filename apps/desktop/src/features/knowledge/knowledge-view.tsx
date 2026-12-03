"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { FileIcon, Icon } from "@/components/icons";
import {
  GlassDialog,
  GlassDialogClose,
  GlassDialogContent,
  GlassDialogDescription,
  GlassDialogTitle,
} from "@/components/ui/glass-dialog";
import {
  GlassPopover,
  GlassPopoverContent,
  GlassPopoverItem,
  GlassPopoverSeparator,
  GlassPopoverTrigger,
} from "@/components/ui/glass-popover";
import { Tooltip } from "@/components/ui/tooltip";
import { fileIconForName } from "@/features/chat/file-ref";
import {
  SettingsAlert,
  SettingsSelect,
  StatusPill,
  settingsButtonClass,
  settingsDangerButtonClass,
  settingsIconButtonClass,
  settingsInputClass,
  settingsPrimaryButtonClass,
} from "@/features/settings/settings-section";
import { getPlatform, type KnowledgeAuthStatus } from "@/lib/platform";
import { strings } from "@/lib/strings";
import { cn } from "@/lib/utils";

const t = strings.knowledge;
const tc = t.cardMenu;
const tCreate = t.createDialog;
const td = t.authDialog;

export interface KnowledgeViewProps {
  settingsOpen?: boolean;
  onSettingsOpenChange?: (open: boolean) => void;
  createOpen?: boolean;
  onCreateOpenChange?: (open: boolean) => void;
  refreshTrigger?: number;
}

interface KnowledgeBaseItem {
  id: string;
  name: string;
  description: string;
  type: "document" | "faq";
  docCount: number;
  chunkCount?: number;
  pinned: boolean;
  pinnedAt?: number;
  vlmEnabled: boolean;
  graphEnabled: boolean;
  embeddingModelId?: string;
  summaryModelId?: string;
}

interface KnowledgeDocItem {
  id: string;
  title: string;
  fileSize?: number;
  status?: string;
}

interface KnowledgeChunkItem {
  id: string;
  index: number;
  content: string;
}

interface RemoteModelItem {
  id: string;
  name: string;
  type: string;
}

const DEFAULT_SEPARATORS = ["\n\n", "\n", "。", "！", "？", ";", "；"] as const;
const DOCS_PAGE_SIZE = 50;
const CHUNKS_PAGE_SIZE = 20;

function extractPageMeta(
  payload: unknown,
  receivedCount: number,
  pageSize: number,
  loadedTotal: number,
): { total?: number; hasMore: boolean } {
  const root = asRecord(payload);
  const nested = asRecord(root?.data);
  const total =
    num(root?.total) ?? num(nested?.total) ?? num(root?.total_count) ?? num(nested?.total_count);
  const explicitHasMore =
    typeof root?.has_more === "boolean"
      ? root.has_more
      : typeof nested?.has_more === "boolean"
        ? nested.has_more
        : undefined;
  const hasMore =
    explicitHasMore ?? (total !== undefined ? loadedTotal < total : receivedCount >= pageSize);
  return { ...(total !== undefined ? { total } : {}), hasMore };
}

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;

const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v.trim() : undefined;

const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

const bool = (v: unknown): boolean => v === true;

const toRecords = (items: unknown[]): Record<string, unknown>[] =>
  items.flatMap((x) => {
    const r = asRecord(x);
    return r ? [r] : [];
  });

function unwrapList(payload: unknown): Record<string, unknown>[] {
  if (Array.isArray(payload)) return toRecords(payload);
  const root = asRecord(payload);
  if (!root) return [];
  const data = root.data;
  if (Array.isArray(data)) return toRecords(data);
  const nested = asRecord(data);
  for (const key of ["items", "list", "chunks", "records", "results"]) {
    const candidate = nested?.[key] ?? root[key];
    if (Array.isArray(candidate)) {
      return toRecords(candidate);
    }
  }
  return [];
}

function formatBytes(bytes: number | undefined): string | null {
  if (bytes === undefined || bytes < 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function extractErrorDetail(e: unknown): string {
  if (e instanceof Error && e.message.trim()) return e.message.trim();
  if (typeof e === "string" && e.trim()) return e.trim();
  return "";
}

function errorMessage(e: unknown, fallback: string): string {
  const detail = extractErrorDetail(e);
  return detail ? `${fallback}：${detail}` : fallback;
}

function statusMeta(raw: string | undefined): {
  label: string;
  tone: "success" | "warning" | "danger" | "neutral";
} | null {
  if (!raw) return null;
  const s = raw.toLowerCase();
  if (s === "completed" || s === "success" || s === "ready") {
    return { label: t.parseStatus.completed, tone: "success" };
  }
  if (s === "processing" || s === "parsing" || s === "running") {
    return { label: t.parseStatus.processing, tone: "warning" };
  }
  if (s === "pending" || s === "queued") {
    return { label: t.parseStatus.pending, tone: "neutral" };
  }
  if (s === "failed" || s === "error") {
    return { label: t.parseStatus.failed, tone: "danger" };
  }
  return { label: raw, tone: "neutral" };
}

export function KnowledgeView({
  settingsOpen,
  onSettingsOpenChange,
  createOpen,
  onCreateOpenChange,
  refreshTrigger = 0,
}: KnowledgeViewProps = {}) {
  const formId = useId();
  const [internalSettingsOpen, setInternalSettingsOpen] = useState(false);
  const dialogOpen = settingsOpen ?? internalSettingsOpen;
  const setDialogOpen = useCallback(
    (next: boolean) => {
      if (onSettingsOpenChange) onSettingsOpenChange(next);
      else setInternalSettingsOpen(next);
    },
    [onSettingsOpenChange],
  );

  const [internalCreateOpen, setInternalCreateOpen] = useState(false);
  const createDialogOpen = createOpen ?? internalCreateOpen;
  const setCreateDialogOpen = useCallback(
    (next: boolean) => {
      if (onCreateOpenChange) onCreateOpenChange(next);
      else setInternalCreateOpen(next);
    },
    [onCreateOpenChange],
  );

  const [authStatus, setAuthStatus] = useState<KnowledgeAuthStatus | null>(null);
  const [checkingAuth, setCheckingAuth] = useState(true);

  // 账号配置弹窗表单状态
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [showAdvancedUrl, setShowAdvancedUrl] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [submittingLogin, setSubmittingLogin] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);

  // 新建知识库弹窗状态
  const [newName, setNewName] = useState("");
  const [newDesc, setNewDesc] = useState("");
  const [remoteModels, setRemoteModels] = useState<RemoteModelItem[]>([]);
  const [embeddingModelId, setEmbeddingModelId] = useState("");
  const [summaryModelId, setSummaryModelId] = useState("");
  const [showModelConfig, setShowModelConfig] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [creatingKb, setCreatingKb] = useState(false);

  // 删除知识库确认状态
  const [deletingTarget, setDeletingTarget] = useState<KnowledgeBaseItem | null>(null);
  const [deletingKb, setDeletingKb] = useState(false);

  // 知识库列表状态（主页默认只显示卡片，不展开文件列表）
  const [bases, setBases] = useState<KnowledgeBaseItem[]>([]);
  const [loadingBases, setLoadingBases] = useState(false);
  const [basesError, setBasesError] = useState<string | null>(null);
  const [pinningId, setPinningId] = useState<string | null>(null);

  // 文件列表弹窗状态（点击卡片后弹出）
  const [activeKbId, setActiveKbId] = useState<string | null>(null);
  const [docsRefreshTick, setDocsRefreshTick] = useState(0);
  const [docs, setDocs] = useState<KnowledgeDocItem[]>([]);
  const [docsPage, setDocsPage] = useState(1);
  const [docsTotal, setDocsTotal] = useState<number | undefined>(undefined);
  const [docsHasMore, setDocsHasMore] = useState(false);
  const [loadingDocs, setLoadingDocs] = useState(false);
  const [loadingMoreDocs, setLoadingMoreDocs] = useState(false);
  const [docsError, setDocsError] = useState<string | null>(null);
  const [filterText, setFilterText] = useState("");

  const [expandedDocId, setExpandedDocId] = useState<string | null>(null);
  const [chunks, setChunks] = useState<KnowledgeChunkItem[]>([]);
  const [chunksPage, setChunksPage] = useState(1);
  const [chunksHasMore, setChunksHasMore] = useState(false);
  const [loadingChunks, setLoadingChunks] = useState(false);
  const [loadingMoreChunks, setLoadingMoreChunks] = useState(false);
  const [chunksError, setChunksError] = useState<string | null>(null);
  const [copiedChunkId, setCopiedChunkId] = useState<string | null>(null);

  const basesReqSeq = useRef(0);
  const docsReqSeq = useRef(0);
  const chunksReqSeq = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastRefreshTrigger = useRef(refreshTrigger);
  const prevCreateOpenRef = useRef(false);
  const basesRef = useRef(bases);
  basesRef.current = bases;
  const authStatusRef = useRef(authStatus);
  authStatusRef.current = authStatus;

  const loadBases = useCallback(async () => {
    const seq = ++basesReqSeq.current;
    setLoadingBases(true);
    setBasesError(null);
    try {
      const p = await getPlatform();
      const json = await p.knowledgeRequest("GET", "/api/v1/knowledge-bases");
      if (seq !== basesReqSeq.current) return;
      const list = unwrapList(json).flatMap((item) => {
        const id = str(item.id);
        if (!id) return [];
        const name = str(item.name) ?? id;
        const description = str(item.description) ?? "";
        const kbType = str(item.type) === "faq" ? ("faq" as const) : ("document" as const);
        const docCount =
          num(item.knowledge_count) ?? num(item.document_count) ?? num(item.doc_count) ?? 0;
        const chunkCount = num(item.chunk_count);
        const pinnedAtRaw = str(item.pinned_at);
        const pinnedAt = pinnedAtRaw ? Date.parse(pinnedAtRaw) : undefined;
        const pinned = bool(item.is_pinned) || Boolean(pinnedAtRaw);
        const vlm = asRecord(item.vlm_config);
        const storage = asRecord(item.storage_provider_config);
        const vlmEnabled =
          bool(vlm?.enabled) ||
          Boolean(str(storage?.provider) && str(storage?.provider) !== "local");
        const extract = asRecord(item.extract_config);
        const graphEnabled = bool(extract?.enabled);
        const embeddingModel = str(item.embedding_model_id);
        const summaryModel = str(item.summary_model_id);
        return [
          {
            id,
            name,
            description,
            type: kbType,
            docCount,
            ...(chunkCount !== undefined ? { chunkCount } : {}),
            pinned,
            ...(pinnedAt !== undefined && Number.isFinite(pinnedAt) ? { pinnedAt } : {}),
            vlmEnabled,
            graphEnabled,
            ...(embeddingModel ? { embeddingModelId: embeddingModel } : {}),
            ...(summaryModel ? { summaryModelId: summaryModel } : {}),
          },
        ];
      });
      // 置顶项排在前面，多个置顶项按 pinnedAt 倒序
      list.sort((a, b) => {
        if (a.pinned !== b.pinned) return Number(b.pinned) - Number(a.pinned);
        if (a.pinned && b.pinned) return (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0);
        return 0;
      });
      setBases(list);
    } catch (e) {
      if (seq === basesReqSeq.current) {
        setBasesError(errorMessage(e, t.loadBasesFailed));
      }
    } finally {
      if (seq === basesReqSeq.current) {
        setLoadingBases(false);
      }
    }
  }, []);

  // 初次进入先检查登录状态，已登录才自动拉取知识库列表
  useEffect(() => {
    let cancelled = false;
    setCheckingAuth(true);
    getPlatform()
      .then(async (p) => {
        if (!p.knowledgeAuthStatus) {
          if (!cancelled) {
            setCheckingAuth(false);
            void loadBases();
          }
          return;
        }
        const status = await p.knowledgeAuthStatus();
        if (cancelled) return;
        setAuthStatus(status);
        setCheckingAuth(false);
        if (status.loggedIn) {
          void loadBases();
        }
      })
      .catch(() => {
        if (!cancelled) {
          setCheckingAuth(false);
          void loadBases();
        }
      });
    return () => {
      cancelled = true;
      basesReqSeq.current++;
      docsReqSeq.current++;
      chunksReqSeq.current++;
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, [loadBases]);

  // 响应页头右上角刷新按钮触发
  useEffect(() => {
    if (refreshTrigger === lastRefreshTrigger.current) return;
    lastRefreshTrigger.current = refreshTrigger;
    if (authStatus && !authStatus.loggedIn) {
      setDialogOpen(true);
      return;
    }
    void loadBases();
  }, [refreshTrigger, authStatus, loadBases, setDialogOpen]);

  // 每次打开账号设置弹窗时初始化表单
  useEffect(() => {
    if (!dialogOpen) return;
    setAuthError(null);
    setPassword("");
    setEmail(authStatus?.email ?? "");
    const custom =
      authStatus && authStatus.baseUrl !== authStatus.defaultBaseUrl ? authStatus.baseUrl : "";
    setBaseUrl(custom);
    setShowAdvancedUrl(Boolean(custom));
  }, [dialogOpen, authStatus]);

  // 仅在新建知识库弹窗从关闭变为打开时重置表单并加载默认模型，避免后台刷新清空用户输入
  useEffect(() => {
    const justOpened = createDialogOpen && !prevCreateOpenRef.current;
    prevCreateOpenRef.current = createDialogOpen;
    if (!justOpened) return;
    setCreateError(null);
    setNewName("");
    setNewDesc("");
    setShowModelConfig(false);

    const currentBases = basesRef.current;
    const fallbackEmbedding = currentBases.find((b) => b.embeddingModelId)?.embeddingModelId ?? "";
    const fallbackSummary = currentBases.find((b) => b.summaryModelId)?.summaryModelId ?? "";
    setEmbeddingModelId(fallbackEmbedding);
    setSummaryModelId(fallbackSummary);

    const currentAuth = authStatusRef.current;
    if (currentAuth && !currentAuth.loggedIn) return;
    let cancelled = false;
    getPlatform()
      .then((p) => p.knowledgeRequest("GET", "/api/v1/models"))
      .then((json) => {
        if (cancelled) return;
        const models = unwrapList(json).flatMap((m) => {
          const id = str(m.id);
          if (!id) return [];
          const name = str(m.name) ?? str(m.display_name) ?? id;
          const type = str(m.type) ?? "";
          return [{ id, name, type }];
        });
        setRemoteModels(models);
        const firstEmbedding =
          models.find((m) => m.type.toLowerCase() === "embedding")?.id ?? fallbackEmbedding;
        const firstSummary =
          models.find((m) => {
            const lower = m.type.toLowerCase();
            return lower === "knowledgeqa" || lower === "llm" || lower === "chat";
          })?.id ?? fallbackSummary;
        if (firstEmbedding) setEmbeddingModelId((prev) => prev || firstEmbedding);
        if (firstSummary) setSummaryModelId((prev) => prev || firstSummary);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [createDialogOpen]);

  const mapDocItems = useCallback(
    (json: unknown): KnowledgeDocItem[] =>
      unwrapList(json).flatMap((d) => {
        const id = str(d.id);
        if (!id) return [];
        const title = str(d.title) ?? str(d.file_name) ?? str(d.name) ?? id;
        const fileSize = num(d.file_size) ?? num(d.size);
        const status = str(d.parse_status) ?? str(d.status);
        return [
          {
            id,
            title,
            ...(fileSize !== undefined ? { fileSize } : {}),
            ...(status !== undefined ? { status } : {}),
          },
        ];
      }),
    [],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: docsRefreshTick 用于手动刷新当前弹窗内文档
  useEffect(() => {
    setExpandedDocId(null);
    setChunks([]);
    setChunksPage(1);
    setChunksHasMore(false);
    setChunksError(null);
    setFilterText("");
    if (!activeKbId) {
      setDocs([]);
      setDocsPage(1);
      setDocsTotal(undefined);
      setDocsHasMore(false);
      setDocsError(null);
      setLoadingDocs(false);
      setLoadingMoreDocs(false);
      return;
    }
    const seq = ++docsReqSeq.current;
    setLoadingDocs(true);
    setLoadingMoreDocs(false);
    setDocsError(null);
    setDocsPage(1);
    setDocsTotal(undefined);
    setDocsHasMore(false);
    getPlatform()
      .then((p) =>
        p.knowledgeRequest(
          "GET",
          `/api/v1/knowledge-bases/${encodeURIComponent(activeKbId)}/knowledge?page=1&page_size=${DOCS_PAGE_SIZE}`,
        ),
      )
      .then((json) => {
        if (seq !== docsReqSeq.current) return;
        const list = mapDocItems(json);
        const meta = extractPageMeta(json, list.length, DOCS_PAGE_SIZE, list.length);
        setDocs(list);
        setDocsTotal(meta.total);
        setDocsHasMore(meta.hasMore);
      })
      .catch((e) => {
        if (seq === docsReqSeq.current) {
          setDocsError(errorMessage(e, t.loadDocsFailed));
        }
      })
      .finally(() => {
        if (seq === docsReqSeq.current) {
          setLoadingDocs(false);
        }
      });
  }, [activeKbId, docsRefreshTick, mapDocItems]);

  const loadMoreDocs = () => {
    if (!activeKbId || loadingDocs || loadingMoreDocs || !docsHasMore) return;
    const nextPage = docsPage + 1;
    const seq = docsReqSeq.current;
    setLoadingMoreDocs(true);
    setDocsError(null);
    getPlatform()
      .then((p) =>
        p.knowledgeRequest(
          "GET",
          `/api/v1/knowledge-bases/${encodeURIComponent(activeKbId)}/knowledge?page=${nextPage}&page_size=${DOCS_PAGE_SIZE}`,
        ),
      )
      .then((json) => {
        if (seq !== docsReqSeq.current) return;
        const incoming = mapDocItems(json);
        setDocs((prev) => {
          const seen = new Set(prev.map((d) => d.id));
          const merged = [...prev, ...incoming.filter((d) => !seen.has(d.id))];
          const meta = extractPageMeta(json, incoming.length, DOCS_PAGE_SIZE, merged.length);
          setDocsTotal(meta.total);
          setDocsHasMore(meta.hasMore);
          return merged;
        });
        setDocsPage(nextPage);
      })
      .catch((e) => {
        if (seq === docsReqSeq.current) {
          setDocsError(errorMessage(e, t.loadDocsFailed));
        }
      })
      .finally(() => {
        if (seq === docsReqSeq.current) {
          setLoadingMoreDocs(false);
        }
      });
  };

  const mapChunkItems = (json: unknown, docId: string, baseOffset: number): KnowledgeChunkItem[] =>
    unwrapList(json).map((c, idx) => ({
      id: str(c.id) ?? `${docId}-${baseOffset + idx}`,
      index: num(c.chunk_index) ?? num(c.seq_id) ?? num(c.seq) ?? baseOffset + idx,
      content: str(c.content) ?? str(c.text) ?? "",
    }));

  const toggleDocChunks = (docId: string) => {
    if (!activeKbId) return;
    if (expandedDocId === docId) {
      chunksReqSeq.current++;
      setExpandedDocId(null);
      setChunks([]);
      setChunksPage(1);
      setChunksHasMore(false);
      setChunksError(null);
      setLoadingChunks(false);
      setLoadingMoreChunks(false);
      return;
    }
    const seq = ++chunksReqSeq.current;
    setExpandedDocId(docId);
    setChunks([]);
    setChunksPage(1);
    setChunksHasMore(false);
    setChunksError(null);
    setLoadingChunks(true);
    setLoadingMoreChunks(false);
    getPlatform()
      .then((p) =>
        p.knowledgeRequest(
          "GET",
          `/api/v1/chunks/${encodeURIComponent(docId)}?page=1&page_size=${CHUNKS_PAGE_SIZE}`,
        ),
      )
      .then((json) => {
        if (seq !== chunksReqSeq.current) return;
        const list = mapChunkItems(json, docId, 0);
        const meta = extractPageMeta(json, list.length, CHUNKS_PAGE_SIZE, list.length);
        setChunks(list);
        setChunksHasMore(meta.hasMore);
      })
      .catch((e) => {
        if (seq === chunksReqSeq.current) {
          setChunksError(errorMessage(e, t.loadChunksFailed));
        }
      })
      .finally(() => {
        if (seq === chunksReqSeq.current) {
          setLoadingChunks(false);
        }
      });
  };

  const loadMoreChunks = () => {
    if (!expandedDocId || loadingChunks || loadingMoreChunks || !chunksHasMore) return;
    const docId = expandedDocId;
    const nextPage = chunksPage + 1;
    const seq = chunksReqSeq.current;
    setLoadingMoreChunks(true);
    setChunksError(null);
    getPlatform()
      .then((p) =>
        p.knowledgeRequest(
          "GET",
          `/api/v1/chunks/${encodeURIComponent(docId)}?page=${nextPage}&page_size=${CHUNKS_PAGE_SIZE}`,
        ),
      )
      .then((json) => {
        if (seq !== chunksReqSeq.current) return;
        setChunks((prev) => {
          const incoming = mapChunkItems(json, docId, prev.length);
          const seen = new Set(prev.map((c) => c.id));
          const merged = [...prev, ...incoming.filter((c) => !seen.has(c.id))];
          const meta = extractPageMeta(json, incoming.length, CHUNKS_PAGE_SIZE, merged.length);
          setChunksHasMore(meta.hasMore);
          return merged;
        });
        setChunksPage(nextPage);
      })
      .catch((e) => {
        if (seq === chunksReqSeq.current) {
          setChunksError(errorMessage(e, t.loadChunksFailed));
        }
      })
      .finally(() => {
        if (seq === chunksReqSeq.current) {
          setLoadingMoreChunks(false);
        }
      });
  };

  const handleCopyChunk = (chunk: KnowledgeChunkItem) => {
    if (!navigator.clipboard?.writeText) return;
    void navigator.clipboard
      .writeText(chunk.content)
      .then(() => {
        setCopiedChunkId(chunk.id);
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => setCopiedChunkId(null), 1600);
      })
      .catch(() => {});
  };

  const handleTogglePin = async (kb: KnowledgeBaseItem) => {
    if (pinningId) return;
    setPinningId(kb.id);
    setBasesError(null);
    try {
      const p = await getPlatform();
      const res = await p.knowledgeRequest(
        "PUT",
        `/api/v1/knowledge-bases/${encodeURIComponent(kb.id)}/pin`,
        {},
      );
      const data = asRecord(asRecord(res)?.data) ?? asRecord(res);
      if (data && typeof data.is_pinned === "boolean") {
        const nextPinned = data.is_pinned;
        const nextPinnedAtRaw = str(data.pinned_at);
        const nextPinnedAt = nextPinnedAtRaw
          ? Date.parse(nextPinnedAtRaw)
          : nextPinned
            ? Date.now()
            : undefined;
        setBases((prev) => {
          const updated = prev.map((item) =>
            item.id === kb.id
              ? {
                  ...item,
                  pinned: nextPinned,
                  ...(nextPinned && nextPinnedAt !== undefined && Number.isFinite(nextPinnedAt)
                    ? { pinnedAt: nextPinnedAt }
                    : { pinnedAt: undefined }),
                }
              : item,
          );
          updated.sort((a, b) => {
            if (a.pinned !== b.pinned) return Number(b.pinned) - Number(a.pinned);
            if (a.pinned && b.pinned) return (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0);
            return 0;
          });
          return updated;
        });
      }
      await loadBases();
    } catch (e) {
      setBasesError(errorMessage(e, tc.pinFailed));
    } finally {
      setPinningId(null);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deletingTarget || deletingKb) return;
    setDeletingKb(true);
    setBasesError(null);
    try {
      const p = await getPlatform();
      await p.knowledgeRequest(
        "DELETE",
        `/api/v1/knowledge-bases/${encodeURIComponent(deletingTarget.id)}`,
      );
      if (activeKbId === deletingTarget.id) setActiveKbId(null);
      setDeletingTarget(null);
      await loadBases();
    } catch (e) {
      setBasesError(errorMessage(e, tc.deleteFailed));
      setDeletingTarget(null);
    } finally {
      setDeletingKb(false);
    }
  };

  const handleCreateSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (creatingKb) return;
    const trimmedName = newName.trim();
    if (!trimmedName) return;
    setCreateError(null);
    setCreatingKb(true);
    try {
      const p = await getPlatform();
      const body: Record<string, unknown> = {
        name: trimmedName,
        description: newDesc.trim(),
        type: "document",
        chunking_config: {
          chunk_size: 512,
          chunk_overlap: 80,
          separators: [...DEFAULT_SEPARATORS],
        },
      };
      if (embeddingModelId.trim()) body.embedding_model_id = embeddingModelId.trim();
      if (summaryModelId.trim()) body.summary_model_id = summaryModelId.trim();
      await p.knowledgeRequest("POST", "/api/v1/knowledge-bases", body);
      setCreateDialogOpen(false);
      await loadBases();
    } catch (e) {
      setCreateError(errorMessage(e, tCreate.createFailed));
    } finally {
      setCreatingKb(false);
    }
  };

  const handleLoginSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (submittingLogin || loggingOut) return;
    setAuthError(null);
    setSubmittingLogin(true);
    try {
      const p = await getPlatform();
      const trimmedUrl = baseUrl.trim();
      const status = await p.knowledgeAuthLogin({
        email: email.trim(),
        password,
        ...(trimmedUrl ? { baseUrl: trimmedUrl } : {}),
      });
      setAuthStatus(status);
      setPassword("");
      setDialogOpen(false);
      void loadBases();
    } catch (e) {
      setAuthError(errorMessage(e, td.loginFailed));
    } finally {
      setSubmittingLogin(false);
    }
  };

  const handleLogout = async () => {
    if (submittingLogin || loggingOut) return;
    setAuthError(null);
    setLoggingOut(true);
    try {
      const p = await getPlatform();
      const status = await p.knowledgeAuthLogout();
      setAuthStatus(status);
      basesReqSeq.current++;
      docsReqSeq.current++;
      chunksReqSeq.current++;
      setLoadingBases(false);
      setLoadingDocs(false);
      setLoadingMoreDocs(false);
      setLoadingChunks(false);
      setLoadingMoreChunks(false);
      setBases([]);
      setActiveKbId(null);
      setDocs([]);
      setDocsPage(1);
      setDocsTotal(undefined);
      setDocsHasMore(false);
      setExpandedDocId(null);
      setChunks([]);
      setChunksPage(1);
      setChunksHasMore(false);
      setBasesError(null);
      setDocsError(null);
      setChunksError(null);
      setPassword("");
      setDialogOpen(false);
    } catch (e) {
      setAuthError(errorMessage(e, td.logoutFailed));
    } finally {
      setLoggingOut(false);
    }
  };

  const activeKb = useMemo(
    () => bases.find((kb) => kb.id === activeKbId) ?? null,
    [bases, activeKbId],
  );

  const filteredDocs = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    return q ? docs.filter((d) => d.title.toLowerCase().includes(q)) : docs;
  }, [docs, filterText]);

  const embeddingOptions = useMemo(
    () =>
      remoteModels
        .filter((m) => m.type.toLowerCase() === "embedding")
        .map((m) => ({ value: m.id, label: m.name })),
    [remoteModels],
  );

  const summaryOptions = useMemo(
    () =>
      remoteModels
        .filter((m) => {
          const lower = m.type.toLowerCase();
          return lower === "knowledgeqa" || lower === "llm" || lower === "chat";
        })
        .map((m) => ({ value: m.id, label: m.name })),
    [remoteModels],
  );

  const busyAuth = submittingLogin || loggingOut;
  const needsLoginForCreate = authStatus !== null && !authStatus.loggedIn;

  return (
    <div className="flex flex-col gap-5">
      {basesError && (
        <SettingsAlert
          message={
            <span className="flex flex-wrap items-center justify-between gap-3">
              <span>{basesError}</span>
              <span className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  onClick={() => void loadBases()}
                  className={cn(settingsButtonClass, "h-7 px-2.5 text-xs")}
                >
                  <Icon name="refresh" size="xs" />
                  <span>{t.retry}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setDialogOpen(true)}
                  className={cn(settingsButtonClass, "h-7 px-2.5 text-xs")}
                >
                  <Icon name="settings" size="xs" />
                  <span>{t.settingsAction}</span>
                </button>
              </span>
            </span>
          }
        />
      )}

      {(checkingAuth || loadingBases) && bases.length === 0 ? (
        <div className="settings-card flex min-h-[260px] flex-col items-center justify-center gap-2.5 rounded-2xl px-6 py-12 text-sm text-muted">
          <Icon name="loader" size="md" className="session-spinner text-muted" />
          <span>{t.loadingBases}</span>
        </div>
      ) : bases.length === 0 ? (
        <div className="settings-card flex min-h-[260px] flex-col items-center justify-center gap-1.5 rounded-2xl px-6 py-12 text-center">
          <span
            aria-hidden="true"
            className="grid size-11 place-items-center rounded-xl bg-black/[0.04] text-muted ring-1 ring-inset ring-black/[0.05] dark:bg-white/[0.06] dark:ring-white/[0.08]"
          >
            <Icon name="folder" size="md" />
          </span>
          <p className="mt-2 text-sm font-medium text-fg">{t.emptyBases}</p>
          <p className="text-xs leading-relaxed text-muted">{t.emptyBasesHint}</p>
        </div>
      ) : (
        <div className="grid min-w-0 grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-3">
          {bases.map((kb) => {
            const titleCount =
              kb.type === "faq" ? (kb.chunkCount ?? kb.docCount) : (kb.chunkCount ?? kb.docCount);
            const isPinning = pinningId === kb.id;
            return (
              <article
                key={kb.id}
                className="settings-card group relative flex flex-col rounded-2xl transition-[box-shadow,transform] duration-150 hover:shadow-[0_6px_18px_-6px_rgb(0_0_0/0.1)] motion-reduce:transition-none"
              >
                <button
                  type="button"
                  onClick={() => setActiveKbId(kb.id)}
                  className="flex flex-1 cursor-pointer flex-col rounded-2xl px-3.5 py-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/45"
                >
                  <div className="flex items-center gap-2.5 pr-14">
                    <span
                      aria-hidden="true"
                      className="grid size-8 shrink-0 place-items-center rounded-lg bg-accent/10 text-accent dark:bg-accent/15"
                    >
                      <Icon name="folder" size="sm" />
                    </span>
                    <div className="flex min-w-0 flex-1 items-baseline gap-1">
                      <span className="truncate text-sm font-semibold tracking-tight text-fg">
                        {kb.name}
                      </span>
                      <span className="shrink-0 text-sm font-medium text-fg tabular-nums">
                        ({titleCount})
                      </span>
                    </div>
                  </div>

                  <p className="mt-2 line-clamp-1 text-xs text-muted">
                    {kb.description || t.emptyDescription}
                  </p>

                  <div className="mt-2.5 flex items-center gap-1.5 border-t border-black/[0.055] pt-2.5 dark:border-white/[0.06]">
                    <span className="inline-flex items-center gap-1 rounded-md bg-black/[0.04] px-1.5 py-0.5 text-2xs font-medium text-muted tabular-nums dark:bg-white/[0.07]">
                      <Icon name="file-text" size="xs" />
                      <span>{kb.docCount}</span>
                    </span>
                    {kb.vlmEnabled && (
                      <span className="inline-flex items-center justify-center rounded-md bg-warning/10 px-1.5 py-0.5 text-warning dark:bg-warning/15">
                        <Icon name="image" size="xs" label={tc.multimodalEnabled} />
                      </span>
                    )}
                    {kb.graphEnabled && (
                      <span className="inline-flex items-center justify-center rounded-md bg-accent/10 px-1.5 py-0.5 text-accent dark:bg-accent/15">
                        <Icon name="git-branch" size="xs" label={tc.graphEnabled} />
                      </span>
                    )}
                  </div>
                </button>

                {/* 卡片右上角：置顶与更多操作 */}
                <div className="absolute top-2.5 right-2.5 z-10 flex items-center gap-0.5">
                  <Tooltip content={kb.pinned ? tc.unpin : tc.pin}>
                    <button
                      type="button"
                      aria-label={kb.pinned ? tc.unpin : tc.pin}
                      aria-pressed={kb.pinned}
                      disabled={isPinning}
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleTogglePin(kb);
                      }}
                      className={cn(
                        "inline-flex size-7 cursor-pointer items-center justify-center rounded-lg transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/45",
                        kb.pinned
                          ? "bg-warning/15 text-warning hover:bg-warning/20 dark:bg-warning/20"
                          : "text-muted hover:bg-hover hover:text-fg",
                      )}
                    >
                      <Icon
                        name={isPinning ? "loader" : "pin"}
                        size="sm"
                        className={cn(isPinning && "session-spinner")}
                      />
                    </button>
                  </Tooltip>

                  <GlassPopover>
                    <GlassPopoverTrigger asChild>
                      <button
                        type="button"
                        aria-label={tc.moreAriaLabel}
                        className="inline-flex size-7 cursor-pointer items-center justify-center rounded-lg text-muted transition-colors hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/45"
                      >
                        <Icon name="more" size="sm" />
                      </button>
                    </GlassPopoverTrigger>
                    <GlassPopoverContent align="end" minWidth={168}>
                      <GlassPopoverItem
                        icon={<Icon name="folder-open" size="sm" />}
                        label={tc.openFiles}
                        onSelect={() => setActiveKbId(kb.id)}
                      />
                      <GlassPopoverItem
                        icon={<Icon name="pin" size="sm" />}
                        label={kb.pinned ? tc.unpin : tc.pin}
                        onSelect={() => void handleTogglePin(kb)}
                      />
                      <GlassPopoverSeparator />
                      <GlassPopoverItem
                        destructive
                        icon={<Icon name="trash" size="sm" />}
                        label={tc.delete}
                        onSelect={() => setDeletingTarget(kb)}
                      />
                    </GlassPopoverContent>
                  </GlassPopover>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* 点击知识库卡片后弹出的「所有文件」宽弹窗 */}
      <GlassDialog
        open={activeKb !== null}
        onOpenChange={(next) => {
          if (!next) setActiveKbId(null);
        }}
      >
        <GlassDialogContent bodyClassName="w-[min(calc(100vw-3rem),760px)] overflow-hidden p-0">
          <div className="flex items-start justify-between gap-4 border-b border-black/[0.06] px-6 py-4 dark:border-white/[0.07]">
            <div className="flex min-w-0 items-center gap-3">
              <span
                aria-hidden="true"
                className="grid size-9 shrink-0 place-items-center rounded-xl bg-accent/10 text-accent dark:bg-accent/15"
              >
                <Icon name="folder-open" size="md" />
              </span>
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <GlassDialogTitle className="truncate">{activeKb?.name}</GlassDialogTitle>
                  {!loadingDocs && (
                    <span className="shrink-0 rounded-md bg-black/[0.05] px-1.5 py-0.5 text-2xs font-medium text-muted tabular-nums dark:bg-white/[0.08]">
                      {docsTotal !== undefined && docsTotal > docs.length
                        ? `${docs.length} / ${docsTotal}`
                        : (docsTotal ?? docs.length)}{" "}
                      {t.docCountUnit}
                    </span>
                  )}
                </div>
                <GlassDialogDescription className="mt-0.5 truncate text-xs">
                  {activeKb?.description || t.emptyDescription}
                </GlassDialogDescription>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1">
              <Tooltip content={t.refreshDocs}>
                <button
                  type="button"
                  aria-label={t.refreshDocs}
                  disabled={loadingDocs}
                  onClick={() => setDocsRefreshTick((n) => n + 1)}
                  className={settingsIconButtonClass}
                >
                  <Icon
                    name={loadingDocs ? "loader" : "refresh"}
                    size="sm"
                    className={cn(loadingDocs && "session-spinner")}
                  />
                </button>
              </Tooltip>
              <GlassDialogClose asChild>
                <button
                  type="button"
                  aria-label={t.closeDialog}
                  className={settingsIconButtonClass}
                >
                  <Icon name="x" size="sm" />
                </button>
              </GlassDialogClose>
            </div>
          </div>

          <div className="border-b border-black/[0.05] px-6 py-3 dark:border-white/[0.06]">
            <div className="relative flex items-center">
              <span className="pointer-events-none absolute left-3 flex text-muted">
                <Icon name="search" size="sm" />
              </span>
              <input
                type="text"
                value={filterText}
                onChange={(e) => setFilterText(e.target.value)}
                placeholder={t.searchDocsPlaceholder}
                aria-label={t.searchDocsPlaceholder}
                className={cn(settingsInputClass, "pr-8 pl-9")}
              />
              {filterText && (
                <button
                  type="button"
                  aria-label={t.clearSearch}
                  onClick={() => setFilterText("")}
                  className="absolute right-2 grid size-6 cursor-pointer place-items-center rounded-md text-muted hover:bg-hover hover:text-fg"
                >
                  <Icon name="x" size="xs" />
                </button>
              )}
            </div>
          </div>

          <div className="scroll-thin max-h-[60vh] min-h-[280px] overflow-y-auto">
            {docsError && (
              <div className="px-6 pt-4">
                <SettingsAlert message={docsError} />
              </div>
            )}

            {loadingDocs ? (
              <div className="flex min-h-[240px] items-center justify-center gap-2 px-6 py-10 text-sm text-muted">
                <Icon name="loader" size="sm" className="session-spinner text-muted" />
                <span>{t.loadingDocs}</span>
              </div>
            ) : filteredDocs.length === 0 ? (
              <div className="flex min-h-[240px] flex-col items-center justify-center gap-1.5 px-6 py-10 text-center">
                <span
                  aria-hidden="true"
                  className="grid size-10 place-items-center rounded-xl bg-black/[0.04] text-muted ring-1 ring-inset ring-black/[0.05] dark:bg-white/[0.06] dark:ring-white/[0.08]"
                >
                  <Icon name={docs.length === 0 ? "file-text" : "search"} size="md" />
                </span>
                <p className="mt-1 text-sm font-medium text-fg">
                  {docs.length === 0 ? t.emptyDocs : t.emptyFilteredDocs}
                </p>
                {docs.length === 0 && (
                  <p className="text-xs leading-relaxed text-muted">{t.emptyDocsHint}</p>
                )}
              </div>
            ) : (
              <div className="divide-y divide-black/[0.055] dark:divide-white/[0.06]">
                {filteredDocs.map((doc) => {
                  const open = expandedDocId === doc.id;
                  const meta = statusMeta(doc.status);
                  const sizeLabel = formatBytes(doc.fileSize);
                  return (
                    <div key={doc.id} className="flex flex-col">
                      <button
                        type="button"
                        aria-expanded={open}
                        onClick={() => toggleDocChunks(doc.id)}
                        className={cn(
                          "flex w-full cursor-pointer items-center justify-between gap-3 px-6 py-3.5 text-left transition-colors duration-150 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/45",
                          open
                            ? "bg-black/[0.03] dark:bg-white/[0.05]"
                            : "hover:bg-black/[0.02] dark:hover:bg-white/[0.03]",
                        )}
                      >
                        <span className="flex min-w-0 flex-1 items-center gap-2.5">
                          <FileIcon name={fileIconForName(doc.title)} size="sm" />
                          <span className="min-w-0 flex-1 truncate text-sm font-medium text-fg">
                            {doc.title}
                          </span>
                        </span>
                        <span className="flex shrink-0 items-center gap-2.5">
                          {sizeLabel && (
                            <span className="text-xs text-muted tabular-nums">{sizeLabel}</span>
                          )}
                          {meta && <StatusPill tone={meta.tone}>{meta.label}</StatusPill>}
                          <Icon
                            name={open ? "chevron-down" : "chevron-right"}
                            size="sm"
                            className="text-muted"
                          />
                        </span>
                      </button>

                      {open && (
                        <div className="border-t border-black/[0.045] bg-black/[0.02] px-6 py-3.5 dark:border-white/[0.05] dark:bg-white/[0.025]">
                          {loadingChunks ? (
                            <div className="flex items-center gap-2 py-2 text-xs text-muted">
                              <Icon
                                name="loader"
                                size="xs"
                                className="session-spinner text-muted"
                              />
                              <span>{t.loadingChunks}</span>
                            </div>
                          ) : chunksError ? (
                            <SettingsAlert message={chunksError} />
                          ) : chunks.length === 0 ? (
                            <p className="py-2 text-xs text-muted">{t.emptyChunks}</p>
                          ) : (
                            <div className="scroll-thin flex max-h-72 flex-col gap-2.5 overflow-y-auto pr-1">
                              {chunks.map((c) => {
                                const copied = copiedChunkId === c.id;
                                return (
                                  <div
                                    key={c.id}
                                    className="rounded-xl bg-surface p-3.5 ring-1 ring-inset ring-black/[0.06] dark:bg-white/[0.05] dark:ring-white/[0.08]"
                                  >
                                    <div className="mb-1.5 flex items-center justify-between gap-2">
                                      <span className="rounded-md bg-black/[0.04] px-1.5 py-0.5 text-2xs font-medium text-muted tabular-nums dark:bg-white/[0.07]">
                                        {t.chunkLabel} #{c.index}
                                      </span>
                                      <Tooltip content={copied ? t.copiedChunk : t.copyChunk}>
                                        <button
                                          type="button"
                                          aria-label={t.copyChunk}
                                          onClick={() => handleCopyChunk(c)}
                                          className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-1.5 text-2xs text-muted transition-colors hover:bg-hover hover:text-fg"
                                        >
                                          <Icon
                                            name={copied ? "check" : "copy"}
                                            size="xs"
                                            className={copied ? "text-success" : "text-muted"}
                                          />
                                          {copied && (
                                            <span className="text-success">{t.copiedChunk}</span>
                                          )}
                                        </button>
                                      </Tooltip>
                                    </div>
                                    <p className="whitespace-pre-wrap break-words text-xs leading-relaxed text-fg">
                                      {c.content}
                                    </p>
                                  </div>
                                );
                              })}
                              {chunksHasMore && (
                                <div className="flex justify-center pt-1">
                                  <button
                                    type="button"
                                    disabled={loadingMoreChunks}
                                    onClick={loadMoreChunks}
                                    className={cn(settingsButtonClass, "h-7 px-3 text-xs")}
                                  >
                                    {loadingMoreChunks && (
                                      <Icon name="loader" size="xs" className="session-spinner" />
                                    )}
                                    <span>
                                      {loadingMoreChunks ? t.loadingMore : t.loadMoreChunks}
                                    </span>
                                  </button>
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
                {docsHasMore && (
                  <div className="flex justify-center px-6 py-3.5">
                    <button
                      type="button"
                      disabled={loadingMoreDocs}
                      onClick={loadMoreDocs}
                      className={cn(settingsButtonClass, "h-8 px-3.5 text-xs")}
                    >
                      {loadingMoreDocs && (
                        <Icon name="loader" size="xs" className="session-spinner" />
                      )}
                      <span>{loadingMoreDocs ? t.loadingMore : t.loadMoreDocs}</span>
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        </GlassDialogContent>
      </GlassDialog>

      {/* 右上角「新建知识库」弹窗 */}
      <GlassDialog
        open={createDialogOpen}
        onOpenChange={(next) => {
          if (!next && !creatingKb) setCreateDialogOpen(false);
        }}
      >
        <GlassDialogContent>
          <GlassDialogTitle>{tCreate.title}</GlassDialogTitle>
          <GlassDialogDescription>{tCreate.description}</GlassDialogDescription>

          {needsLoginForCreate ? (
            <div className="mt-4 flex flex-col gap-4">
              <SettingsAlert tone="neutral" message={tCreate.loginRequired} />
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setCreateDialogOpen(false)}
                  className={settingsButtonClass}
                >
                  {tCreate.cancel}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setCreateDialogOpen(false);
                    setDialogOpen(true);
                  }}
                  className={settingsPrimaryButtonClass}
                >
                  <Icon name="settings" size="sm" />
                  <span>{t.settingsAction}</span>
                </button>
              </div>
            </div>
          ) : (
            <>
              {createError && <SettingsAlert message={createError} className="mt-4" />}

              <form className="mt-4 space-y-3.5" onSubmit={(e) => void handleCreateSubmit(e)}>
                <div>
                  <label
                    htmlFor={`${formId}-kb-name`}
                    className="mb-1.5 block text-xs font-medium text-muted"
                  >
                    {tCreate.nameLabel}
                  </label>
                  <input
                    id={`${formId}-kb-name`}
                    type="text"
                    required
                    autoComplete="off"
                    disabled={creatingKb}
                    value={newName}
                    onChange={(e) => {
                      setCreateError(null);
                      setNewName(e.target.value);
                    }}
                    placeholder={tCreate.namePlaceholder}
                    className={settingsInputClass}
                  />
                </div>

                <div>
                  <label
                    htmlFor={`${formId}-kb-desc`}
                    className="mb-1.5 block text-xs font-medium text-muted"
                  >
                    {tCreate.descriptionLabel}
                  </label>
                  <textarea
                    id={`${formId}-kb-desc`}
                    rows={3}
                    disabled={creatingKb}
                    value={newDesc}
                    onChange={(e) => {
                      setCreateError(null);
                      setNewDesc(e.target.value);
                    }}
                    placeholder={tCreate.descriptionPlaceholder}
                    className={cn(settingsInputClass, "resize-none")}
                  />
                </div>

                {(embeddingOptions.length > 0 || summaryOptions.length > 0) && (
                  <div className="pt-0.5">
                    <button
                      type="button"
                      disabled={creatingKb}
                      onClick={() => setShowModelConfig((v) => !v)}
                      className="inline-flex cursor-pointer items-center gap-1 text-xs font-medium text-muted transition-colors hover:text-fg"
                    >
                      <Icon name={showModelConfig ? "chevron-down" : "chevron-right"} size="xs" />
                      <span>{tCreate.advancedToggle}</span>
                    </button>

                    {showModelConfig && (
                      <div className="mt-2.5 space-y-3">
                        {embeddingOptions.length > 0 && (
                          <div>
                            <label
                              htmlFor={`${formId}-emb-model`}
                              className="mb-1.5 block text-xs font-medium text-muted"
                            >
                              {tCreate.embeddingModelLabel}
                            </label>
                            <SettingsSelect
                              id={`${formId}-emb-model`}
                              aria-label={tCreate.embeddingModelLabel}
                              value={embeddingModelId || embeddingOptions[0]?.value || ""}
                              onValueChange={setEmbeddingModelId}
                              options={embeddingOptions}
                              disabled={creatingKb}
                              wrapperClassName="w-full"
                              className="w-full"
                            />
                          </div>
                        )}
                        {summaryOptions.length > 0 && (
                          <div>
                            <label
                              htmlFor={`${formId}-sum-model`}
                              className="mb-1.5 block text-xs font-medium text-muted"
                            >
                              {tCreate.summaryModelLabel}
                            </label>
                            <SettingsSelect
                              id={`${formId}-sum-model`}
                              aria-label={tCreate.summaryModelLabel}
                              value={summaryModelId || summaryOptions[0]?.value || ""}
                              onValueChange={setSummaryModelId}
                              options={summaryOptions}
                              disabled={creatingKb}
                              wrapperClassName="w-full"
                              className="w-full"
                            />
                          </div>
                        )}
                        <p className="text-2xs text-muted">{tCreate.modelAutoHint}</p>
                      </div>
                    )}
                  </div>
                )}

                <div className="flex items-center justify-end gap-2 pt-2">
                  <button
                    type="button"
                    disabled={creatingKb}
                    onClick={() => setCreateDialogOpen(false)}
                    className={settingsButtonClass}
                  >
                    {tCreate.cancel}
                  </button>
                  <button
                    type="submit"
                    disabled={creatingKb || !newName.trim()}
                    className={settingsPrimaryButtonClass}
                  >
                    <Icon
                      name={creatingKb ? "loader" : "plus"}
                      size="sm"
                      className={cn(creatingKb && "session-spinner")}
                    />
                    <span>{creatingKb ? tCreate.submitting : tCreate.submit}</span>
                  </button>
                </div>
              </form>
            </>
          )}
        </GlassDialogContent>
      </GlassDialog>

      {/* 删除知识库二次确认弹窗 */}
      <GlassDialog
        open={deletingTarget !== null}
        onOpenChange={(next) => {
          if (!next && !deletingKb) setDeletingTarget(null);
        }}
      >
        <GlassDialogContent>
          <GlassDialogTitle>{tc.delete}</GlassDialogTitle>
          <GlassDialogDescription>
            {deletingTarget ? tc.deleteConfirmBody.replace("{name}", deletingTarget.name) : ""}
          </GlassDialogDescription>
          <div className="mt-5 flex items-center justify-end gap-2">
            <button
              type="button"
              disabled={deletingKb}
              onClick={() => setDeletingTarget(null)}
              className={settingsButtonClass}
            >
              {tCreate.cancel}
            </button>
            <button
              type="button"
              disabled={deletingKb}
              onClick={() => void handleConfirmDelete()}
              className={settingsDangerButtonClass}
            >
              <Icon
                name={deletingKb ? "loader" : "trash"}
                size="sm"
                className={cn(deletingKb && "session-spinner")}
              />
              <span>{tc.confirmDelete}</span>
            </button>
          </div>
        </GlassDialogContent>
      </GlassDialog>

      {/* 右上角「设置」按钮打开的知识库账号配置弹窗 */}
      <GlassDialog
        open={dialogOpen}
        onOpenChange={(next) => {
          if (!next && !busyAuth) setDialogOpen(false);
        }}
      >
        <GlassDialogContent>
          <GlassDialogTitle>{td.title}</GlassDialogTitle>
          <GlassDialogDescription>{td.description}</GlassDialogDescription>

          {authStatus?.loggedIn && (
            <div className="mt-4 flex items-center justify-between gap-3 rounded-xl bg-black/[0.03] px-3.5 py-3 ring-1 ring-inset ring-black/[0.06] dark:bg-white/[0.05] dark:ring-white/[0.08]">
              <div className="flex min-w-0 items-center gap-2.5">
                <span
                  aria-hidden="true"
                  className="grid size-8 shrink-0 place-items-center rounded-lg bg-surface text-fg ring-1 ring-inset ring-black/[0.06] dark:bg-white/[0.08] dark:ring-white/[0.1]"
                >
                  <Icon name="user" size="sm" />
                </span>
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-sm font-medium text-fg">
                      {authStatus.username ?? authStatus.email ?? td.currentAccount}
                    </span>
                    <StatusPill tone="success">{t.connected}</StatusPill>
                  </div>
                  {(authStatus.email || authStatus.tenantName) && (
                    <p className="mt-0.5 truncate text-xs text-muted">
                      {[authStatus.email, authStatus.tenantName].filter(Boolean).join(" · ")}
                    </p>
                  )}
                </div>
              </div>
              <button
                type="button"
                disabled={busyAuth}
                onClick={() => void handleLogout()}
                className={cn(settingsDangerButtonClass, "h-7 px-2.5 text-xs")}
              >
                <Icon
                  name={loggingOut ? "loader" : "log-out"}
                  size="xs"
                  className={cn(loggingOut && "session-spinner")}
                />
                <span>{loggingOut ? td.loggingOut : td.logout}</span>
              </button>
            </div>
          )}

          {authError && <SettingsAlert message={authError} className="mt-4" />}

          <form className="mt-4 space-y-3.5" onSubmit={(e) => void handleLoginSubmit(e)}>
            <div>
              <label
                htmlFor={`${formId}-email`}
                className="mb-1.5 block text-xs font-medium text-muted"
              >
                {td.emailLabel}
              </label>
              <input
                id={`${formId}-email`}
                type="email"
                required
                autoComplete="username"
                disabled={busyAuth}
                value={email}
                onChange={(e) => {
                  setAuthError(null);
                  setEmail(e.target.value);
                }}
                placeholder={td.emailPlaceholder}
                className={settingsInputClass}
              />
            </div>

            <div>
              <label
                htmlFor={`${formId}-password`}
                className="mb-1.5 block text-xs font-medium text-muted"
              >
                {td.passwordLabel}
              </label>
              <input
                id={`${formId}-password`}
                type="password"
                required
                autoComplete="current-password"
                disabled={busyAuth}
                value={password}
                onChange={(e) => {
                  setAuthError(null);
                  setPassword(e.target.value);
                }}
                placeholder={
                  authStatus?.loggedIn ? td.reloginPasswordPlaceholder : td.passwordPlaceholder
                }
                className={settingsInputClass}
              />
            </div>

            <div className="pt-0.5">
              <button
                type="button"
                disabled={busyAuth}
                onClick={() => setShowAdvancedUrl((v) => !v)}
                className="inline-flex cursor-pointer items-center gap-1 text-xs font-medium text-muted transition-colors hover:text-fg"
              >
                <Icon name={showAdvancedUrl ? "chevron-down" : "chevron-right"} size="xs" />
                <span>{td.advancedToggle}</span>
              </button>

              {showAdvancedUrl && (
                <div className="mt-2.5">
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <label
                      htmlFor={`${formId}-base-url`}
                      className="text-xs font-medium text-muted"
                    >
                      {td.baseUrlLabel}
                    </label>
                    {baseUrl.trim() && (
                      <button
                        type="button"
                        disabled={busyAuth}
                        onClick={() => setBaseUrl("")}
                        className="cursor-pointer text-xs text-muted hover:text-fg"
                      >
                        {td.resetDefaultUrl}
                      </button>
                    )}
                  </div>
                  <input
                    id={`${formId}-base-url`}
                    type="url"
                    autoComplete="off"
                    disabled={busyAuth}
                    value={baseUrl}
                    onChange={(e) => {
                      setAuthError(null);
                      setBaseUrl(e.target.value);
                    }}
                    placeholder={authStatus?.defaultBaseUrl ?? td.baseUrlPlaceholder}
                    className={cn(settingsInputClass, "font-mono text-xs")}
                  />
                  <p className="mt-1 text-2xs text-muted">
                    {td.baseUrlHint}（{authStatus?.defaultBaseUrl ?? ""}）
                  </p>
                </div>
              )}
            </div>

            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                disabled={busyAuth}
                onClick={() => setDialogOpen(false)}
                className={settingsButtonClass}
              >
                {td.cancel}
              </button>
              <button
                type="submit"
                disabled={busyAuth || !email.trim() || !password}
                className={settingsPrimaryButtonClass}
              >
                <Icon
                  name={submittingLogin ? "loader" : "log-in"}
                  size="sm"
                  className={cn(submittingLogin && "session-spinner")}
                />
                <span>
                  {submittingLogin
                    ? td.submitting
                    : authStatus?.loggedIn
                      ? td.submitRelogin
                      : td.submitLogin}
                </span>
              </button>
            </div>
          </form>
        </GlassDialogContent>
      </GlassDialog>
    </div>
  );
}
