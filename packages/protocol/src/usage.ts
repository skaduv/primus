// 本地会话用量的 SQLite 查询协议（设置 · 用量）。

export const USAGE_RANGES = ["week", "month", "all"] as const;

/** 含今天的最近 7 天、30 天，或全部本地历史。 */
export type UsageRange = (typeof USAGE_RANGES)[number];

/** 热力图网格时间粒度：`week` 按小时(24×7)、`month` 按 4 小时段(30×6)、`all` 按天(26×7)。 */
export type UsageHeatmapGranularity = "hour" | "slot4h" | "day";

export const USAGE_CALLS_PAGE_SIZE = 20;

interface UsagePeriodQuery {
  range: UsageRange;
  /** 本地时区相对 UTC 的偏移分钟数，例：UTC+9 为 +540。 */
  tzOffsetMinutes: number;
}

/** `usage_heatmap`；总量热力图按周分段，0 为最新一段。 */
export interface UsageHeatmapQuery extends UsagePeriodQuery {
  page: number;
}

/** `usage_stats`；可按热力图选中的本地日期再筛选，页码从 0 开始。 */
export interface UsageCallsQuery extends UsagePeriodQuery {
  date?: string;
  page: number;
}

export type UsageHeatLevel = 0 | 1 | 2 | 3 | 4 | 5;

/** 悬浮明细条目的稳定语义调色板。 */
export const USAGE_BREAKDOWN_PALETTE = [
  "#FF6B35",
  "#38BDF8",
  "#A78BFA",
  "#34D399",
  "#FBBF24",
  "#F472B6",
  "#60A5FA",
  "#FB923C",
] as const;

export interface UsageBreakdownItem {
  id: string;
  name: string;
  color: string;
  value: number;
}

export interface UsageHeatmapCell {
  /** 本地自然日 `YYYY-MM-DD`（点击后用于联动筛选当日调用明细）。 */
  date: string;
  /** 子日时段说明（`hour` / `slot4h` 粒度携带，如 `14:00–15:00`、`08:00–12:00`）。 */
  slotLabel?: string;
  total: number;
  level: UsageHeatLevel;
  isPeak: boolean;
  /** 超出统计范围或尚未到来的占位单元，不绘制、不可选择。 */
  outsideRange?: boolean;
  breakdown: UsageBreakdownItem[];
}

export interface UsageHeatmapColumnLabel {
  col: number;
  label: string;
}

export interface UsageCost {
  amount: number;
  currency: string;
  estimated: boolean;
}

/** 上一等长周期的总览摘要（用于计算环比变化）。 */
export interface UsageOverviewPrevious {
  calls: number;
  totalTokens: number | null;
  cacheRate: number | null;
}

/** 范围汇总不受热力图分段和调用明细分页影响。 */
export interface UsageOverview {
  calls: number;
  successfulCalls: number;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  /** 仅在有缓存数据的记录上，按输入 Token 加权。 */
  cacheRate: number | null;
  /** 计入缓存命中率计算的缓存读取 Token 数。 */
  cacheReadTokens?: number | null;
  /** 各币种分别汇总，不做汇率换算。 */
  costs: UsageCost[];
  /** 相邻上一等长周期的摘要；`week` / `month` 且上一周期有数据时提供。 */
  previous?: UsageOverviewPrevious;
}

export interface UsageHeatmapData {
  range: UsageRange;
  granularity: UsageHeatmapGranularity;
  /** 本段实际覆盖的本地日期，不含占位。 */
  startDate: string;
  endDate: string;
  page: number;
  pageCount: number;
  /** 网格列数（`hour`: 24、`slot4h`: 30、`day`: 周数）。 */
  columns: number;
  /** 网格行数（`hour`: 7、`slot4h`: 6、`day`: 7）。 */
  rows: number;
  /** `day` 粒度为周列数；其余粒度为所跨周数。 */
  weeks: number;
  /** 左侧行标签（长度为 `rows`，空串表示该行省略刻度）。 */
  rowLabels: string[];
  /** 顶部列标签（按列索引锚定）。 */
  columnLabels: UsageHeatmapColumnLabel[];
  maxValue: number;
  /** 当前段调用次数。 */
  total: number;
  /** 长度为 `columns * rows`，按列优先（`col * rows + row`）排列。 */
  cells: UsageHeatmapCell[];
  overview: UsageOverview;
}

export interface UsageSessionRef {
  path: string;
  id: string;
  workspace: string;
}

export interface UsageCall {
  id: string;
  timestamp: number;
  model: string;
  input: number | null;
  output: number | null;
  total: number | null;
  /** 输出 Token ÷ 实测调用秒数；缺少耗时或输出时为 null。 */
  tokensPerSecond: number | null;
  /** 缓存读取 ÷（普通输入 + 缓存读取 + 缓存写入）；缺数据为 null。 */
  cacheRate: number | null;
  cost: UsageCost | null;
  status: "success" | "failed" | "cancelled";
  /** 调用所属的会话；子 Agent 的调用指向它的主会话，主会话已删除时缺省 */
  session?: UsageSessionRef;
  /** 子 Agent 的调用（ADR 0025） */
  subagent?: boolean;
}

export interface UsageCallsPage {
  calls: UsageCall[];
  page: number;
  total: number;
}
