"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FileIcon, Icon } from "@/components/icons";
import { Tooltip } from "@/components/ui/tooltip";
import { fileIconForName } from "@/features/chat/file-ref";
import {
  Section,
  SettingsAlert,
  StatusPill,
  settingsIconButtonClass,
  settingsInputClass,
} from "@/features/settings/settings-section";
import { getPlatform } from "@/lib/platform";
import { strings } from "@/lib/strings";
import { cn } from "@/lib/utils";

const t = strings.knowledge;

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

function errorMessage(e: unknown, fallback: string): string {
  if (e instanceof Error && e.message) return `${fallback}：${e.message}`;
  return fallback;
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

export function KnowledgeView() {
  const [bases, setBases] = useState<KnowledgeBaseItem[]>([]);
  const [loadingBases, setLoadingBases] = useState(true);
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

  const basesReqSeq = useRef(0);
  const docsReqSeq = useRef(0);
  const chunksReqSeq = useRef(0);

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

  useEffect(() => {
    void loadBases();
    return () => {
      basesReqSeq.current++;
      docsReqSeq.current++;
      chunksReqSeq.current++;
    };
  }, [loadBases]);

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

  const selectedKb = useMemo(
    () => bases.find((kb) => kb.id === selectedKbId) ?? null,
    [bases, selectedKbId],
  );

  const filteredDocs = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    return q ? docs.filter((d) => d.title.toLowerCase().includes(q)) : docs;
  }, [docs, filterText]);

  return (
    <div className="flex flex-col gap-5">
      {basesError && <SettingsAlert message={basesError} />}

      <div className="grid min-w-0 grid-cols-1 gap-5 md:grid-cols-[248px_minmax(0,1fr)]">
        <Section
          title={t.basesTitle}
          action={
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
          }
        >
          {loadingBases && bases.length === 0 ? (
            <div className="flex items-center gap-2 px-4 py-5 text-sm text-muted">
              <Icon name="loader" size="sm" className="session-spinner shrink-0" />
              <span>{t.loadingBases}</span>
            </div>
          ) : bases.length === 0 ? (
            <p className="px-4 py-6 text-center text-sm text-muted">{t.emptyBases}</p>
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
                    "flex w-full cursor-pointer items-start justify-between gap-2.5 px-4 py-3 text-left transition-colors duration-150 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/45",
                    active
                      ? "bg-black/[0.045] dark:bg-white/[0.08]"
                      : "hover:bg-black/[0.02] dark:hover:bg-white/[0.035]",
                  )}
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium text-fg">{kb.name}</span>
                    {kb.description && (
                      <span className="mt-0.5 line-clamp-2 block text-xs text-muted">
                        {kb.description}
                      </span>
                    )}
                  </span>
                  {kb.docCount !== undefined && (
                    <span className="mt-0.5 shrink-0 rounded-md bg-black/[0.045] px-1.5 py-0.5 text-2xs font-medium text-muted tabular-nums dark:bg-white/[0.07]">
                      {kb.docCount} {t.docCountUnit}
                    </span>
                  )}
                </button>
              );
            })
          )}
        </Section>

        <Section
          title={selectedKb ? selectedKb.name : t.docsTitle}
          description={selectedKb?.description || undefined}
        >
          {!selectedKb ? (
            <p className="px-4 py-8 text-center text-sm text-muted">{t.selectBaseHint}</p>
          ) : (
            <>
              <div className="px-4 py-3">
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

              {docsError && (
                <div className="px-4 py-3">
                  <SettingsAlert message={docsError} />
                </div>
              )}

              {loadingDocs ? (
                <div className="flex items-center gap-2 px-4 py-6 text-sm text-muted">
                  <Icon name="loader" size="sm" className="session-spinner shrink-0" />
                  <span>{t.loadingDocs}</span>
                </div>
              ) : filteredDocs.length === 0 ? (
                <p className="px-4 py-8 text-center text-sm text-muted">
                  {docs.length === 0 ? t.emptyDocs : t.emptyFilteredDocs}
                </p>
              ) : (
                filteredDocs.map((doc) => {
                  const open = expandedDocId === doc.id;
                  const meta = statusMeta(doc.status);
                  const sizeLabel = formatBytes(doc.fileSize);
                  return (
                    <div key={doc.id} className="flex flex-col">
                      <button
                        type="button"
                        aria-expanded={open}
                        onClick={() => toggleDocChunks(doc.id)}
                        className="flex w-full cursor-pointer items-center justify-between gap-3 px-4 py-3 text-left transition-colors duration-150 outline-none hover:bg-black/[0.02] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/45 dark:hover:bg-white/[0.03]"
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
                          <span className="text-muted">
                            <Icon name={open ? "chevron-down" : "chevron-right"} size="sm" />
                          </span>
                        </span>
                      </button>

                      {open && (
                        <div className="border-t border-black/[0.045] bg-black/[0.018] px-4 py-3 dark:border-white/[0.05] dark:bg-white/[0.025]">
                          {loadingChunks ? (
                            <div className="flex items-center gap-2 py-2 text-xs text-muted">
                              <Icon name="loader" size="xs" className="session-spinner shrink-0" />
                              <span>{t.loadingChunks}</span>
                            </div>
                          ) : chunksError ? (
                            <SettingsAlert message={chunksError} />
                          ) : chunks.length === 0 ? (
                            <p className="py-2 text-xs text-muted">{t.emptyChunks}</p>
                          ) : (
                            <div className="flex max-h-80 flex-col gap-2.5 overflow-y-auto pr-1">
                              {chunks.map((c) => (
                                <div
                                  key={c.id}
                                  className="rounded-xl bg-surface/90 p-3 ring-1 ring-inset ring-black/[0.06] dark:bg-white/[0.04] dark:ring-white/[0.08]"
                                >
                                  <p className="mb-1 text-2xs font-medium text-muted">
                                    {t.chunkLabel} #{c.index}
                                  </p>
                                  <p className="whitespace-pre-wrap break-words text-xs leading-relaxed text-fg">
                                    {c.content}
                                  </p>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </>
          )}
        </Section>
      </div>
    </div>
  );
}
