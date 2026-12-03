"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { FileIcon, Icon } from "@/components/icons";
import {
  GlassDialog,
  GlassDialogContent,
  GlassDialogDescription,
  GlassDialogTitle,
} from "@/components/ui/glass-dialog";
import { Tooltip } from "@/components/ui/tooltip";
import { fileIconForName } from "@/features/chat/file-ref";
import {
  SettingsAlert,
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
const td = t.authDialog;

export interface KnowledgeViewProps {
  settingsOpen?: boolean;
  onSettingsOpenChange?: (open: boolean) => void;
  onAuthStatusChange?: (status: KnowledgeAuthStatus) => void;
}

interface KnowledgeBaseItem {
  id: string;
  name: string;
  description: string;
  docCount?: number;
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

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;

const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v.trim() : undefined;

const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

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
  onAuthStatusChange,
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

  // 知识库与文档数据状态
  const [bases, setBases] = useState<KnowledgeBaseItem[]>([]);
  const [loadingBases, setLoadingBases] = useState(false);
  const [basesError, setBasesError] = useState<string | null>(null);
  const [selectedKbId, setSelectedKbId] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);

  const [docs, setDocs] = useState<KnowledgeDocItem[]>([]);
  const [loadingDocs, setLoadingDocs] = useState(false);
  const [docsError, setDocsError] = useState<string | null>(null);
  const [filterText, setFilterText] = useState("");

  const [expandedDocId, setExpandedDocId] = useState<string | null>(null);
  const [chunks, setChunks] = useState<KnowledgeChunkItem[]>([]);
  const [loadingChunks, setLoadingChunks] = useState(false);
  const [chunksError, setChunksError] = useState<string | null>(null);
  const [copiedChunkId, setCopiedChunkId] = useState<string | null>(null);

  const basesReqSeq = useRef(0);
  const docsReqSeq = useRef(0);
  const chunksReqSeq = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const applyAuthStatus = useCallback(
    (status: KnowledgeAuthStatus) => {
      setAuthStatus(status);
      onAuthStatusChange?.(status);
    },
    [onAuthStatusChange],
  );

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
        const docCount =
          num(item.knowledge_count) ?? num(item.document_count) ?? num(item.doc_count);
        return [{ id, name, description, ...(docCount !== undefined ? { docCount } : {}) }];
      });
      setBases(list);
      setSelectedKbId((prev) =>
        prev && list.some((kb) => kb.id === prev) ? prev : (list[0]?.id ?? null),
      );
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
          // 兼容未提供鉴权状态接口的测试桩：直接加载列表
          if (!cancelled) {
            setCheckingAuth(false);
            void loadBases();
          }
          return;
        }
        const status = await p.knowledgeAuthStatus();
        if (cancelled) return;
        applyAuthStatus(status);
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
  }, [applyAuthStatus, loadBases]);

  // 每次打开设置弹窗时用最新状态初始化表单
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

  // biome-ignore lint/correctness/useExhaustiveDependencies: refreshTick 用于手动点击刷新时重新加载当前知识库文档
  useEffect(() => {
    setExpandedDocId(null);
    setChunks([]);
    setChunksError(null);
    if (!selectedKbId) {
      setDocs([]);
      setDocsError(null);
      return;
    }
    const seq = ++docsReqSeq.current;
    setLoadingDocs(true);
    setDocsError(null);
    getPlatform()
      .then((p) =>
        p.knowledgeRequest(
          "GET",
          `/api/v1/knowledge-bases/${encodeURIComponent(selectedKbId)}/knowledge?page=1&page_size=50`,
        ),
      )
      .then((json) => {
        if (seq !== docsReqSeq.current) return;
        const list = unwrapList(json).flatMap((d) => {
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
        });
        setDocs(list);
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
  }, [selectedKbId, refreshTick]);

  const toggleDocChunks = (docId: string) => {
    if (!selectedKbId) return;
    if (expandedDocId === docId) {
      chunksReqSeq.current++;
      setExpandedDocId(null);
      setChunks([]);
      setChunksError(null);
      return;
    }
    const seq = ++chunksReqSeq.current;
    setExpandedDocId(docId);
    setChunks([]);
    setChunksError(null);
    setLoadingChunks(true);
    getPlatform()
      .then((p) =>
        p.knowledgeRequest(
          "GET",
          `/api/v1/chunks/${encodeURIComponent(selectedKbId)}/${encodeURIComponent(docId)}?page=1&page_size=20`,
        ),
      )
      .then((json) => {
        if (seq !== chunksReqSeq.current) return;
        const list = unwrapList(json).map((c, idx) => ({
          id: str(c.id) ?? `${docId}-${idx}`,
          index: num(c.chunk_index) ?? num(c.seq) ?? idx,
          content: str(c.content) ?? str(c.text) ?? "",
        }));
        setChunks(list);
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
      applyAuthStatus(status);
      setPassword("");
      setDialogOpen(false);
      setRefreshTick((n) => n + 1);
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
      applyAuthStatus(status);
      basesReqSeq.current++;
      docsReqSeq.current++;
      chunksReqSeq.current++;
      setBases([]);
      setSelectedKbId(null);
      setDocs([]);
      setExpandedDocId(null);
      setChunks([]);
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

  const selectedKb = useMemo(
    () => bases.find((kb) => kb.id === selectedKbId) ?? null,
    [bases, selectedKbId],
  );

  const filteredDocs = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    return q ? docs.filter((d) => d.title.toLowerCase().includes(q)) : docs;
  }, [docs, filterText]);

  const busyAuth = submittingLogin || loggingOut;
  const needsLogin = authStatus !== null && !authStatus.loggedIn;

  return (
    <div className="flex flex-col gap-5">
      {checkingAuth ? (
        <div className="settings-card flex min-h-[320px] flex-col items-center justify-center gap-3 rounded-2xl px-6 py-12 text-sm text-muted">
          <Icon name="loader" size="md" className="session-spinner text-muted" />
          <span>{t.loadingBases}</span>
        </div>
      ) : needsLogin ? (
        <div className="settings-card flex flex-col items-center rounded-2xl px-6 py-12 text-center sm:px-10">
          <span
            aria-hidden="true"
            className="grid size-12 place-items-center rounded-2xl bg-black/[0.04] text-fg ring-1 ring-inset ring-black/[0.06] dark:bg-white/[0.07] dark:ring-white/[0.09]"
          >
            <Icon name="layers" size="lg" />
          </span>
          <h3 className="mt-4 text-lg font-semibold tracking-tight text-fg">{t.unauthTitle}</h3>
          <p className="mt-2 max-w-md text-sm leading-relaxed text-muted">{t.unauthDescription}</p>
          <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
            {(
              [
                { icon: "folder-open", label: t.unauthFeatures.browse },
                { icon: "file-text", label: t.unauthFeatures.chunks },
                { icon: "thinking", label: t.unauthFeatures.rag },
              ] as const
            ).map((item) => (
              <span
                key={item.label}
                className="inline-flex items-center gap-1.5 rounded-full bg-black/[0.035] px-3 py-1 text-xs text-muted ring-1 ring-inset ring-black/[0.05] dark:bg-white/[0.055] dark:ring-white/[0.08]"
              >
                <Icon name={item.icon} size="xs" className="text-muted" />
                <span>{item.label}</span>
              </span>
            ))}
          </div>
          <div className="mt-7 flex flex-wrap items-center justify-center gap-3">
            <button
              type="button"
              onClick={() => setDialogOpen(true)}
              className={cn(settingsPrimaryButtonClass, "h-9 px-4")}
            >
              <Icon name="key" size="sm" />
              <span>{t.unauthAction}</span>
            </button>
          </div>
          {authStatus?.baseUrl && (
            <div className="mt-6 inline-flex items-center gap-1.5 text-xs text-muted">
              <Icon name="globe" size="xs" className="text-muted" />
              <span>{t.currentServiceLabel}：</span>
              <span className="font-mono text-fg">{authStatus.baseUrl}</span>
            </div>
          )}
        </div>
      ) : (
        <>
          {basesError && (
            <SettingsAlert
              message={
                <span className="flex flex-wrap items-center justify-between gap-3">
                  <span>{basesError}</span>
                  <span className="flex shrink-0 items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setRefreshTick((n) => n + 1);
                        void loadBases();
                      }}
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

          <div className="settings-card grid min-w-0 grid-cols-1 overflow-hidden rounded-2xl md:grid-cols-[272px_minmax(0,1fr)] md:divide-x md:divide-black/[0.055] dark:md:divide-white/[0.06]">
            {/* 左栏：知识库导航列表 */}
            <div className="flex min-w-0 flex-col border-b border-black/[0.055] md:border-b-0 dark:border-white/[0.06]">
              <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-black/[0.055] bg-black/[0.015] px-4 dark:border-white/[0.06] dark:bg-white/[0.02]">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="text-xs font-semibold tracking-wide text-fg">
                    {t.basesTitle}
                  </span>
                  {!loadingBases && (
                    <span className="rounded-md bg-black/[0.045] px-1.5 py-0.5 text-2xs font-medium text-muted tabular-nums dark:bg-white/[0.07]">
                      {bases.length} {t.baseCountUnit}
                    </span>
                  )}
                </div>
                <Tooltip content={t.refresh}>
                  <button
                    type="button"
                    aria-label={t.refresh}
                    disabled={loadingBases}
                    onClick={() => {
                      setRefreshTick((n) => n + 1);
                      void loadBases();
                    }}
                    className={settingsIconButtonClass}
                  >
                    <Icon
                      name={loadingBases ? "loader" : "refresh"}
                      size="sm"
                      className={cn(loadingBases && "session-spinner")}
                    />
                  </button>
                </Tooltip>
              </div>

              <div className="scroll-thin flex min-h-[240px] flex-1 flex-col gap-1 overflow-y-auto p-2 md:max-h-[560px] md:min-h-[420px]">
                {loadingBases && bases.length === 0 ? (
                  <div className="flex flex-1 flex-col items-center justify-center gap-2.5 px-4 py-10 text-sm text-muted">
                    <Icon name="loader" size="sm" className="session-spinner text-muted" />
                    <span>{t.loadingBases}</span>
                  </div>
                ) : bases.length === 0 ? (
                  <div className="flex flex-1 flex-col items-center justify-center gap-1.5 px-4 py-10 text-center">
                    <span
                      aria-hidden="true"
                      className="grid size-10 place-items-center rounded-xl bg-black/[0.04] text-muted ring-1 ring-inset ring-black/[0.05] dark:bg-white/[0.06] dark:ring-white/[0.08]"
                    >
                      <Icon name="layers" size="md" />
                    </span>
                    <p className="mt-1 text-sm font-medium text-fg">{t.emptyBases}</p>
                    <p className="text-xs leading-relaxed text-muted">{t.emptyBasesHint}</p>
                  </div>
                ) : (
                  bases.map((kb) => {
                    const active = kb.id === selectedKbId;
                    return (
                      <button
                        key={kb.id}
                        type="button"
                        aria-current={active ? "true" : undefined}
                        onClick={() => setSelectedKbId(kb.id)}
                        className={cn(
                          "group flex w-full cursor-pointer items-start gap-2.5 rounded-xl px-3 py-2.5 text-left transition-colors duration-150 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/45",
                          active
                            ? "bg-black/[0.055] ring-1 ring-inset ring-black/[0.06] dark:bg-white/[0.09] dark:ring-white/[0.09]"
                            : "hover:bg-black/[0.025] dark:hover:bg-white/[0.04]",
                        )}
                      >
                        <span
                          aria-hidden="true"
                          className={cn(
                            "mt-0.5 grid size-7 shrink-0 place-items-center rounded-lg ring-1 ring-inset transition-colors duration-150",
                            active
                              ? "bg-surface text-fg ring-black/[0.07] dark:bg-white/[0.1] dark:ring-white/[0.12]"
                              : "bg-black/[0.035] text-muted ring-black/[0.04] dark:bg-white/[0.05] dark:ring-white/[0.06]",
                          )}
                        >
                          <Icon name={active ? "folder-open" : "folder"} size="xs" />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center justify-between gap-2">
                            <span className="truncate text-sm font-medium text-fg">{kb.name}</span>
                            {kb.docCount !== undefined && (
                              <span className="shrink-0 rounded-md bg-black/[0.045] px-1.5 py-0.5 text-2xs font-medium text-muted tabular-nums dark:bg-white/[0.07]">
                                {kb.docCount}
                              </span>
                            )}
                          </span>
                          {kb.description && (
                            <span className="mt-0.5 line-clamp-2 block text-xs leading-relaxed text-muted">
                              {kb.description}
                            </span>
                          )}
                        </span>
                      </button>
                    );
                  })
                )}
              </div>
            </div>

            {/* 右栏：文档列表与切片内容 */}
            <div className="flex min-w-0 flex-col">
              <div className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-black/[0.055] bg-black/[0.015] px-4 dark:border-white/[0.06] dark:bg-white/[0.02]">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="truncate text-xs font-semibold tracking-wide text-fg">
                    {selectedKb ? selectedKb.name : t.docsTitle}
                  </span>
                  {selectedKb && !loadingDocs && (
                    <span className="shrink-0 rounded-md bg-black/[0.045] px-1.5 py-0.5 text-2xs font-medium text-muted tabular-nums dark:bg-white/[0.07]">
                      {docs.length} {t.docCountUnit}
                    </span>
                  )}
                </div>

                {selectedKb && (
                  <div className="relative flex w-40 shrink-0 items-center sm:w-52">
                    <span className="pointer-events-none absolute left-2.5 flex text-muted">
                      <Icon name="search" size="xs" />
                    </span>
                    <input
                      type="text"
                      value={filterText}
                      onChange={(e) => setFilterText(e.target.value)}
                      placeholder={t.searchDocsPlaceholder}
                      aria-label={t.searchDocsPlaceholder}
                      className={cn(settingsInputClass, "h-7 py-1 pr-7 pl-7 text-xs")}
                    />
                    {filterText && (
                      <button
                        type="button"
                        aria-label={t.clearSearch}
                        onClick={() => setFilterText("")}
                        className="absolute right-1.5 grid size-5 cursor-pointer place-items-center rounded text-muted hover:bg-hover hover:text-fg"
                      >
                        <Icon name="x" size="2xs" />
                      </button>
                    )}
                  </div>
                )}
              </div>

              {selectedKb?.description && (
                <p className="border-b border-black/[0.045] px-4 py-2.5 text-xs leading-relaxed text-muted dark:border-white/[0.05]">
                  {selectedKb.description}
                </p>
              )}

              <div className="scroll-thin flex min-h-[300px] flex-1 flex-col overflow-y-auto md:max-h-[560px] md:min-h-[420px]">
                {!selectedKb ? (
                  <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 py-12 text-center">
                    <span
                      aria-hidden="true"
                      className="grid size-10 place-items-center rounded-xl bg-black/[0.04] text-muted ring-1 ring-inset ring-black/[0.05] dark:bg-white/[0.06] dark:ring-white/[0.08]"
                    >
                      <Icon name="file-text" size="md" />
                    </span>
                    <p className="text-sm text-muted">{t.selectBaseHint}</p>
                  </div>
                ) : (
                  <>
                    {docsError && (
                      <div className="p-4">
                        <SettingsAlert message={docsError} />
                      </div>
                    )}

                    {loadingDocs ? (
                      <div className="flex flex-1 items-center justify-center gap-2 px-4 py-12 text-sm text-muted">
                        <Icon name="loader" size="sm" className="session-spinner text-muted" />
                        <span>{t.loadingDocs}</span>
                      </div>
                    ) : filteredDocs.length === 0 ? (
                      <div className="flex flex-1 flex-col items-center justify-center gap-1.5 px-6 py-12 text-center">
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
                      <div className="divide-y divide-black/[0.05] dark:divide-white/[0.06]">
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
                                  "flex w-full cursor-pointer items-center justify-between gap-3 px-4 py-3 text-left transition-colors duration-150 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/45",
                                  open
                                    ? "bg-black/[0.025] dark:bg-white/[0.04]"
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
                                    <span className="text-xs text-muted tabular-nums">
                                      {sizeLabel}
                                    </span>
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
                                <div className="border-t border-black/[0.045] bg-black/[0.018] px-4 py-3.5 dark:border-white/[0.05] dark:bg-white/[0.025]">
                                  {loadingChunks ? (
                                    <div className="flex items-center gap-2 py-3 text-xs text-muted">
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
                                    <div className="scroll-thin flex max-h-80 flex-col gap-2.5 overflow-y-auto pr-1">
                                      {chunks.map((c) => {
                                        const copied = copiedChunkId === c.id;
                                        return (
                                          <div
                                            key={c.id}
                                            className="rounded-xl bg-surface p-3.5 ring-1 ring-inset ring-black/[0.06] dark:bg-white/[0.045] dark:ring-white/[0.08]"
                                          >
                                            <div className="mb-1.5 flex items-center justify-between gap-2">
                                              <span className="rounded-md bg-black/[0.04] px-1.5 py-0.5 text-2xs font-medium text-muted tabular-nums dark:bg-white/[0.07]">
                                                {t.chunkLabel} #{c.index}
                                              </span>
                                              <Tooltip
                                                content={copied ? t.copiedChunk : t.copyChunk}
                                              >
                                                <button
                                                  type="button"
                                                  aria-label={t.copyChunk}
                                                  onClick={() => handleCopyChunk(c)}
                                                  className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-1.5 text-2xs text-muted transition-colors hover:bg-hover hover:text-fg"
                                                >
                                                  <Icon
                                                    name={copied ? "check" : "copy"}
                                                    size="xs"
                                                    className={
                                                      copied ? "text-success" : "text-muted"
                                                    }
                                                  />
                                                  {copied && (
                                                    <span className="text-success">
                                                      {t.copiedChunk}
                                                    </span>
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
                                    </div>
                                  )}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </>
                )}
              </div>
            </div>
          </div>
        </>
      )}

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
