// 知识库视图共用的类型与 Primind（WeKnora）响应解析工具：后端字段名在不同版本间不完全一致，统一在这里兜底。
import { strings } from "@/lib/strings";

const t = strings.knowledge;

export interface KnowledgeBaseItem {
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

export interface KnowledgeDocItem {
  id: string;
  title: string;
  fileSize?: number;
  status?: string;
}

export interface KnowledgeChunkItem {
  id: string;
  index: number;
  content: string;
}

export interface RemoteModelItem {
  id: string;
  name: string;
  type: string;
}

export const DEFAULT_SEPARATORS = ["\n\n", "\n", "。", "！", "？", ";", "；"] as const;
export const DOCS_PAGE_SIZE = 50;
export const CHUNKS_PAGE_SIZE = 20;

export const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;

export const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v.trim() : undefined;

export const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

const bool = (v: unknown): boolean => v === true;

const toRecords = (items: unknown[]): Record<string, unknown>[] =>
  items.flatMap((x) => {
    const r = asRecord(x);
    return r ? [r] : [];
  });

/**
 * 用占位符模板拼文案。替换值一律走函数形式，名称里含 `$&`、`$'` 等也不会被当成替换模式。
 */
export function fillTemplate(template: string, values: Record<string, string | number>): string {
  let out = template;
  for (const [key, value] of Object.entries(values)) {
    out = out.split(`{${key}}`).join(String(value));
  }
  return out;
}

export function extractPageMeta(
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

export function unwrapList(payload: unknown): Record<string, unknown>[] {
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

export function formatBytes(bytes: number | undefined): string | null {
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

export function errorMessage(e: unknown, fallback: string): string {
  const detail = extractErrorDetail(e);
  return detail ? fillTemplate(t.errorWithDetail, { message: fallback, detail }) : fallback;
}

export function statusMeta(raw: string | undefined): {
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

/** 置顶项排在前面，多个置顶项按 pinnedAt 倒序；返回新数组 */
export function sortBases(list: readonly KnowledgeBaseItem[]): KnowledgeBaseItem[] {
  return [...list].sort((a, b) => {
    if (a.pinned !== b.pinned) return Number(b.pinned) - Number(a.pinned);
    if (a.pinned && b.pinned) return (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0);
    return 0;
  });
}

export function mapBaseItems(json: unknown): KnowledgeBaseItem[] {
  return unwrapList(json).flatMap((item) => {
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
      bool(vlm?.enabled) || Boolean(str(storage?.provider) && str(storage?.provider) !== "local");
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
}

export function mapDocItems(json: unknown): KnowledgeDocItem[] {
  return unwrapList(json).flatMap((d) => {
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
}

export function mapChunkItems(
  json: unknown,
  docId: string,
  baseOffset: number,
): KnowledgeChunkItem[] {
  return unwrapList(json).map((c, idx) => ({
    id: str(c.id) ?? `${docId}-${baseOffset + idx}`,
    index: num(c.chunk_index) ?? num(c.seq_id) ?? num(c.seq) ?? baseOffset + idx,
    content: str(c.content) ?? str(c.text) ?? "",
  }));
}

export function mapModelItems(json: unknown): RemoteModelItem[] {
  return unwrapList(json).flatMap((m) => {
    const id = str(m.id);
    if (!id) return [];
    const name = str(m.name) ?? str(m.display_name) ?? id;
    const type = str(m.type) ?? "";
    return [{ id, name, type }];
  });
}

export const isEmbeddingModel = (m: RemoteModelItem): boolean =>
  m.type.toLowerCase() === "embedding";

export const isSummaryModel = (m: RemoteModelItem): boolean => {
  const lower = m.type.toLowerCase();
  return lower === "knowledgeqa" || lower === "llm" || lower === "chat";
};
