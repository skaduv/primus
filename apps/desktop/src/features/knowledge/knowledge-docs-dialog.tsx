"use client";

// 点击知识库卡片后弹出的「所有文件」宽弹窗：文档分页、按名称筛选（服务端 keyword + 已加载页内本地过滤）、
// 展开文档查看分块并分页加载、复制分块。文档 / 分块状态都放在弹窗内容组件里，弹窗关闭即随组件卸载清空，
// 在途请求用序号作废，迟到的响应不会写进下一次打开的弹窗。
import { useCallback, useEffect, useId, useMemo, useReducer, useRef, useState } from "react";
import { FileIcon, Icon } from "@/components/icons";
import {
  GlassDialog,
  GlassDialogClose,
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
  settingsIconButtonClass,
  settingsInputClass,
} from "@/features/settings/settings-section";
import { getPlatform } from "@/lib/platform";
import { strings } from "@/lib/strings";
import { cn } from "@/lib/utils";
import {
  CHUNKS_PAGE_SIZE,
  DOCS_PAGE_SIZE,
  errorMessage,
  extractPageMeta,
  fillTemplate,
  formatBytes,
  type KnowledgeBaseItem,
  type KnowledgeChunkItem,
  type KnowledgeDocItem,
  mapChunkItems,
  mapDocItems,
  statusMeta,
} from "./knowledge-utils";

const t = strings.knowledge;

/** 筛选输入停顿这么久后才向服务端按关键字重新拉取第一页 */
export const DOCS_FILTER_DEBOUNCE_MS = 300;
const COPY_FEEDBACK_MS = 1600;

// ---------- 分页列表 reducer（文档、分块共用；纯函数，不在 updater 里产生副作用） ----------

interface PagedState<T> {
  items: T[];
  page: number;
  total?: number;
  hasMore: boolean;
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
}

type PagedAction<T> =
  | { type: "reset" }
  | { type: "start" }
  | { type: "startMore" }
  | { type: "firstPage"; items: T[]; json: unknown; pageSize: number }
  | {
      type: "appendPage";
      page: number;
      json: unknown;
      pageSize: number;
      map: (json: unknown, offset: number) => T[];
    }
  | { type: "fail"; error: string };

function initialPaged<T>(): PagedState<T> {
  return {
    items: [],
    page: 1,
    hasMore: false,
    loading: false,
    loadingMore: false,
    error: null,
  };
}

export function pagedReducer<T extends { id: string }>(
  state: PagedState<T>,
  action: PagedAction<T>,
): PagedState<T> {
  switch (action.type) {
    case "reset":
      return initialPaged<T>();
    case "start":
      return { ...state, loading: true, loadingMore: false, error: null };
    case "startMore":
      return { ...state, loadingMore: true, error: null };
    case "firstPage": {
      const meta = extractPageMeta(
        action.json,
        action.items.length,
        action.pageSize,
        action.items.length,
      );
      const next: PagedState<T> = {
        items: action.items,
        page: 1,
        hasMore: meta.hasMore,
        loading: false,
        loadingMore: false,
        error: null,
      };
      if (meta.total !== undefined) next.total = meta.total;
      return next;
    }
    case "appendPage": {
      const incoming = action.map(action.json, state.items.length);
      const seen = new Set(state.items.map((item) => item.id));
      const merged = [...state.items, ...incoming.filter((item) => !seen.has(item.id))];
      const meta = extractPageMeta(action.json, incoming.length, action.pageSize, merged.length);
      const { total: _prevTotal, ...rest } = state;
      return {
        ...rest,
        items: merged,
        page: action.page,
        hasMore: meta.hasMore,
        loadingMore: false,
        ...(meta.total !== undefined ? { total: meta.total } : {}),
      };
    }
    case "fail":
      return { ...state, loading: false, loadingMore: false, error: action.error };
  }
}

const docsPath = (kbId: string, page: number, keyword: string) =>
  `/api/v1/knowledge-bases/${encodeURIComponent(kbId)}/knowledge?page=${page}&page_size=${DOCS_PAGE_SIZE}${
    keyword ? `&keyword=${encodeURIComponent(keyword)}` : ""
  }`;

const chunksPath = (docId: string, page: number) =>
  `/api/v1/chunks/${encodeURIComponent(docId)}?page=${page}&page_size=${CHUNKS_PAGE_SIZE}`;

function useDebounced<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return debounced;
}

// ---------- 弹窗外壳 ----------

export interface KnowledgeDocsDialogProps {
  /** 当前打开的知识库；null 表示关闭 */
  kb: KnowledgeBaseItem | null;
  onClose: () => void;
}

export function KnowledgeDocsDialog({ kb, onClose }: KnowledgeDocsDialogProps) {
  // 关闭动画期间沿用最后一次的知识库，标题不会先变空
  const lastKbRef = useRef(kb);
  if (kb) lastKbRef.current = kb;
  const shown = kb ?? lastKbRef.current;

  return (
    <GlassDialog
      open={kb !== null}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <GlassDialogContent bodyClassName="w-[min(calc(100vw-3rem),760px)] overflow-hidden p-0">
        {shown && <KnowledgeDocsBody key={shown.id} kb={shown} />}
      </GlassDialogContent>
    </GlassDialog>
  );
}

// ---------- 弹窗内容（随弹窗卸载，状态自动清空） ----------

function KnowledgeDocsBody({ kb }: { kb: KnowledgeBaseItem }) {
  const baseId = useId();
  const [refreshTick, setRefreshTick] = useState(0);
  const [filterText, setFilterText] = useState("");
  const keyword = useDebounced(filterText.trim(), DOCS_FILTER_DEBOUNCE_MS);
  const [docsState, dispatchDocs] = useReducer(
    pagedReducer<KnowledgeDocItem>,
    initialPaged<KnowledgeDocItem>(),
  );
  const [chunksState, dispatchChunks] = useReducer(
    pagedReducer<KnowledgeChunkItem>,
    initialPaged<KnowledgeChunkItem>(),
  );
  const [expandedDocId, setExpandedDocId] = useState<string | null>(null);
  const [copiedChunkId, setCopiedChunkId] = useState<string | null>(null);

  const docsReqSeq = useRef(0);
  const chunksReqSeq = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const kbId = kb.id;

  useEffect(
    () => () => {
      docsReqSeq.current++;
      chunksReqSeq.current++;
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    },
    [],
  );

  // 打开、刷新或关键字变化：作废所有在途的文档 / 分块请求（含「加载更多」），重新拉取第一页
  // biome-ignore lint/correctness/useExhaustiveDependencies: refreshTick 用于手动刷新当前弹窗内文档
  useEffect(() => {
    const seq = ++docsReqSeq.current;
    chunksReqSeq.current++;
    setExpandedDocId(null);
    dispatchChunks({ type: "reset" });
    dispatchDocs({ type: "start" });
    getPlatform()
      .then((p) => p.knowledgeRequest("GET", docsPath(kbId, 1, keyword)))
      .then((json) => {
        if (seq !== docsReqSeq.current) return;
        dispatchDocs({
          type: "firstPage",
          items: mapDocItems(json),
          json,
          pageSize: DOCS_PAGE_SIZE,
        });
      })
      .catch((e) => {
        if (seq !== docsReqSeq.current) return;
        dispatchDocs({ type: "fail", error: errorMessage(e, t.loadDocsFailed) });
      });
  }, [kbId, refreshTick, keyword]);

  const loadMoreDocs = () => {
    if (docsState.loading || docsState.loadingMore || !docsState.hasMore) return;
    const nextPage = docsState.page + 1;
    const seq = docsReqSeq.current;
    dispatchDocs({ type: "startMore" });
    getPlatform()
      .then((p) => p.knowledgeRequest("GET", docsPath(kbId, nextPage, keyword)))
      .then((json) => {
        if (seq !== docsReqSeq.current) return;
        dispatchDocs({
          type: "appendPage",
          page: nextPage,
          json,
          pageSize: DOCS_PAGE_SIZE,
          map: (j) => mapDocItems(j),
        });
      })
      .catch((e) => {
        if (seq !== docsReqSeq.current) return;
        dispatchDocs({ type: "fail", error: errorMessage(e, t.loadDocsFailed) });
      });
  };

  const toggleDocChunks = (docId: string) => {
    const seq = ++chunksReqSeq.current;
    dispatchChunks({ type: "reset" });
    if (expandedDocId === docId) {
      setExpandedDocId(null);
      return;
    }
    setExpandedDocId(docId);
    dispatchChunks({ type: "start" });
    getPlatform()
      .then((p) => p.knowledgeRequest("GET", chunksPath(docId, 1)))
      .then((json) => {
        if (seq !== chunksReqSeq.current) return;
        dispatchChunks({
          type: "firstPage",
          items: mapChunkItems(json, docId, 0),
          json,
          pageSize: CHUNKS_PAGE_SIZE,
        });
      })
      .catch((e) => {
        if (seq !== chunksReqSeq.current) return;
        dispatchChunks({ type: "fail", error: errorMessage(e, t.loadChunksFailed) });
      });
  };

  const loadMoreChunks = () => {
    if (!expandedDocId || chunksState.loading || chunksState.loadingMore || !chunksState.hasMore) {
      return;
    }
    const docId = expandedDocId;
    const nextPage = chunksState.page + 1;
    const seq = chunksReqSeq.current;
    dispatchChunks({ type: "startMore" });
    getPlatform()
      .then((p) => p.knowledgeRequest("GET", chunksPath(docId, nextPage)))
      .then((json) => {
        if (seq !== chunksReqSeq.current) return;
        dispatchChunks({
          type: "appendPage",
          page: nextPage,
          json,
          pageSize: CHUNKS_PAGE_SIZE,
          map: (j, offset) => mapChunkItems(j, docId, offset),
        });
      })
      .catch((e) => {
        if (seq !== chunksReqSeq.current) return;
        dispatchChunks({ type: "fail", error: errorMessage(e, t.loadChunksFailed) });
      });
  };

  const handleCopyChunk = useCallback((chunk: KnowledgeChunkItem) => {
    if (!navigator.clipboard?.writeText) return;
    void navigator.clipboard
      .writeText(chunk.content)
      .then(() => {
        setCopiedChunkId(chunk.id);
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => setCopiedChunkId(null), COPY_FEEDBACK_MS);
      })
      .catch(() => {});
  }, []);

  const docs = docsState.items;
  const filteredDocs = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    return q ? docs.filter((d) => d.title.toLowerCase().includes(q)) : docs;
  }, [docs, filterText]);
  const filtering = filterText.trim().length > 0;
  const initialLoading = docsState.loading && docs.length === 0;
  const loadedOnlyHint = fillTemplate(t.filterLoadedOnlyHint, { count: docs.length });

  const loadMoreDocsButton = docsState.hasMore && (
    <div className="flex flex-col items-center gap-1.5 px-6 py-3.5">
      {filtering && <p className="text-2xs text-muted">{loadedOnlyHint}</p>}
      <button
        type="button"
        disabled={docsState.loadingMore || docsState.loading}
        onClick={loadMoreDocs}
        className={cn(settingsButtonClass, "h-8 px-3.5 text-xs")}
      >
        {docsState.loadingMore && <Icon name="loader" size="xs" className="session-spinner" />}
        <span>{docsState.loadingMore ? t.loadingMore : t.loadMoreDocs}</span>
      </button>
    </div>
  );

  return (
    <>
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
              <GlassDialogTitle className="truncate">{kb.name}</GlassDialogTitle>
              {!docsState.loading && (
                <span className="shrink-0 rounded-md bg-black/[0.05] px-1.5 py-0.5 text-2xs font-medium text-muted tabular-nums dark:bg-white/[0.08]">
                  {docsState.total !== undefined && docsState.total > docs.length
                    ? `${docs.length} / ${docsState.total}`
                    : (docsState.total ?? docs.length)}{" "}
                  {t.docCountUnit}
                </span>
              )}
            </div>
            <GlassDialogDescription className="mt-0.5 truncate text-xs">
              {kb.description || t.emptyDescription}
            </GlassDialogDescription>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <Tooltip content={t.refreshDocs}>
            <button
              type="button"
              aria-label={t.refreshDocs}
              disabled={docsState.loading}
              onClick={() => setRefreshTick((n) => n + 1)}
              className={settingsIconButtonClass}
            >
              <Icon
                name={docsState.loading ? "loader" : "refresh"}
                size="sm"
                className={cn(docsState.loading && "session-spinner")}
              />
            </button>
          </Tooltip>
          <GlassDialogClose asChild>
            <button type="button" aria-label={t.closeDialog} className={settingsIconButtonClass}>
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

      {/* 读屏播报「已复制」 */}
      <span className="sr-only" aria-live="polite">
        {copiedChunkId ? t.copiedChunkAnnounce : ""}
      </span>

      <div
        className="scroll-thin max-h-[60vh] min-h-[280px] overflow-y-auto"
        aria-busy={docsState.loading || docsState.loadingMore}
      >
        {docsState.loading && !initialLoading && (
          <p role="status" className="px-6 pt-3 text-2xs text-muted">
            {filtering ? t.filteringDocs : t.loadingDocs}
          </p>
        )}
        {docsState.error && (
          <div className="px-6 pt-4">
            <SettingsAlert message={docsState.error} />
          </div>
        )}

        {initialLoading ? (
          <div
            role="status"
            className="flex min-h-[240px] items-center justify-center gap-2 px-6 py-10 text-sm text-muted"
          >
            <Icon name="loader" size="sm" className="session-spinner text-muted" />
            <span>{t.loadingDocs}</span>
          </div>
        ) : filteredDocs.length === 0 ? (
          <div className="flex min-h-[240px] flex-col items-center justify-center gap-1.5 px-6 py-10 text-center">
            <span
              aria-hidden="true"
              className="grid size-10 place-items-center rounded-xl bg-black/[0.04] text-muted ring-1 ring-inset ring-black/[0.05] dark:bg-white/[0.06] dark:ring-white/[0.08]"
            >
              <Icon name={docs.length === 0 && !filtering ? "file-text" : "search"} size="md" />
            </span>
            <p className="mt-1 text-sm font-medium text-fg">
              {docs.length === 0 && !filtering ? t.emptyDocs : t.emptyFilteredDocs}
            </p>
            {docs.length === 0 && !filtering && (
              <p className="text-xs leading-relaxed text-muted">{t.emptyDocsHint}</p>
            )}
            {/* 只筛了已加载的页：仍允许继续加载，避免把未加载的文档误判为不存在 */}
            {loadMoreDocsButton}
          </div>
        ) : (
          <div className="divide-y divide-black/[0.055] dark:divide-white/[0.06]">
            {filteredDocs.map((doc, i) => {
              const open = expandedDocId === doc.id;
              const meta = statusMeta(doc.status);
              const sizeLabel = formatBytes(doc.fileSize);
              const regionId = `${baseId}-chunks-${i}`;
              return (
                <div key={doc.id} className="flex flex-col">
                  <button
                    type="button"
                    aria-expanded={open}
                    aria-controls={regionId}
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
                    <section
                      id={regionId}
                      aria-label={doc.title}
                      aria-busy={chunksState.loading || chunksState.loadingMore}
                      className="border-t border-black/[0.045] bg-black/[0.02] px-6 py-3.5 dark:border-white/[0.05] dark:bg-white/[0.025]"
                    >
                      {chunksState.loading ? (
                        <div
                          role="status"
                          className="flex items-center gap-2 py-2 text-xs text-muted"
                        >
                          <Icon name="loader" size="xs" className="session-spinner text-muted" />
                          <span>{t.loadingChunks}</span>
                        </div>
                      ) : chunksState.error && chunksState.items.length === 0 ? (
                        <SettingsAlert message={chunksState.error} />
                      ) : chunksState.items.length === 0 ? (
                        <p className="py-2 text-xs text-muted">{t.emptyChunks}</p>
                      ) : (
                        <div className="scroll-thin flex max-h-72 flex-col gap-2.5 overflow-y-auto pr-1">
                          {chunksState.items.map((c) => {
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
                                      aria-label={copied ? t.copiedChunk : t.copyChunk}
                                      onClick={() => handleCopyChunk(c)}
                                      className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-1.5 text-2xs text-muted transition-colors hover:bg-hover hover:text-fg"
                                    >
                                      <Icon
                                        name={copied ? "check" : "copy"}
                                        size="xs"
                                        className={copied ? "text-success" : "text-muted"}
                                      />
                                      {copied && (
                                        <span aria-hidden="true" className="text-success">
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
                          {chunksState.error && <SettingsAlert message={chunksState.error} />}
                          {chunksState.hasMore && (
                            <div className="flex justify-center pt-1">
                              <button
                                type="button"
                                disabled={chunksState.loadingMore}
                                onClick={loadMoreChunks}
                                className={cn(settingsButtonClass, "h-7 px-3 text-xs")}
                              >
                                {chunksState.loadingMore && (
                                  <Icon name="loader" size="xs" className="session-spinner" />
                                )}
                                <span>
                                  {chunksState.loadingMore ? t.loadingMore : t.loadMoreChunks}
                                </span>
                              </button>
                            </div>
                          )}
                        </div>
                      )}
                    </section>
                  )}
                </div>
              );
            })}
            {loadMoreDocsButton}
          </div>
        )}
      </div>
    </>
  );
}
