import {
  USAGE_BREAKDOWN_PALETTE,
  USAGE_CALLS_PAGE_SIZE,
  type UsageCall,
  type UsageCallsPage,
  type UsageCallsQuery,
  type UsageHeatLevel,
  type UsageHeatmapCell,
  type UsageHeatmapColumnLabel,
  type UsageHeatmapData,
  type UsageHeatmapQuery,
  type UsageOverview,
  type UsageRange,
} from "@primus/protocol";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const HISTORY_DAYS = 220;
const HEATMAP_PAGE_WEEKS = 26;
const MODELS = ["claude-sonnet-4", "gpt-5-codex", "gpt-5.4-mini"] as const;
const DAY_ROW_LABELS = ["一", "", "三", "", "五", "", "日"];
const SLOT4H_ROW_LABELS = ["00–04", "04–08", "08–12", "12–16", "16–20", "20–24"];
const SHORT_MONTHS = [
  "1月",
  "2月",
  "3月",
  "4月",
  "5月",
  "6月",
  "7月",
  "8月",
  "9月",
  "10月",
  "11月",
  "12月",
] as const;

type MockCall = UsageCall & { day: number; hour: number };

function isoDay(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

function shortDate(day: number): string {
  const iso = isoDay(day);
  return `${iso.slice(5, 7)}/${iso.slice(8, 10)}`;
}

function weekday(day: number): number {
  return (((day + 3) % 7) + 7) % 7;
}

/** 按本地自然日区间确定性地生成示例调用，便于当前周期与上一周期横向对比。 */
function generateMockCalls(
  startDay: number,
  endDay: number,
  offset: number,
  now: number,
): MockCall[] {
  const calls: MockCall[] = [];
  for (let day = endDay; day >= startDay; day -= 1) {
    const wave = Math.abs(Math.sin(day * 27.61));
    const count = Math.floor(wave * (weekday(day) < 5 ? 24 : 8));
    // 让每日调用自然分布在上午、下午与晚间，保证一周(24×7)与一月(30×6)热力波形有真实作息层次
    const startMinute = 8 * 60 + Math.floor(Math.abs(Math.cos(day * 11.3)) * 90);
    const stepMinute = Math.max(18, Math.floor((14 * 60) / Math.max(1, count)));
    for (let i = count; i >= 1; i -= 1) {
      const minuteOfDay = Math.min(23 * 60 + 50, startMinute + (i - 1) * stepMinute);
      const timestamp = day * DAY_MS - offset + minuteOfDay * 60_000;
      if (timestamp > now) continue;
      const hour = Math.floor(minuteOfDay / 60);
      const model = MODELS[(day + i) % MODELS.length] ?? MODELS[0];
      const input = Math.round(4500 + 7500 * wave) + i * 211;
      const output = Math.round(300 + 730 * wave) + i * 17;
      const status = i % 19 === 0 ? "failed" : i % 17 === 0 ? "cancelled" : "success";
      calls.push({
        day,
        hour,
        id: `mock-${day}-${i}`,
        timestamp,
        model,
        input,
        output,
        total: input + output,
        tokensPerSecond: status === "success" ? 34 + i * 2.3 + wave * 12 : null,
        cacheRate: i % 13 === 0 ? null : i % 11 === 0 ? 0 : 0.34 + wave * 0.55,
        cost:
          status === "success"
            ? { amount: (input + output) / 650_000, currency: "CNY", estimated: false }
            : null,
        status,
      });
    }
  }
  return calls;
}

/** 同一天的示例调用在热力图、总览和分页中保持一致。 */
function mockPeriod(range: UsageRange, tzMinutes: number, now: number) {
  const offset = Math.min(840, Math.max(-840, Math.trunc(tzMinutes))) * 60_000;
  const localNow = now + offset;
  const today = Math.floor(localNow / DAY_MS);
  const nowHour = Math.floor((((localNow % DAY_MS) + DAY_MS) % DAY_MS) / HOUR_MS);
  const historyStart = today - HISTORY_DAYS + 1;
  const requestedStart = range === "all" ? historyStart : today - (range === "week" ? 6 : 29);
  const calls = generateMockCalls(requestedStart, today, offset, now);
  const minAllStart = today - weekday(today) - (HEATMAP_PAGE_WEEKS - 1) * 7;
  const start =
    range === "all" ? Math.min(calls.at(-1)?.day ?? minAllStart, minAllStart) : requestedStart;
  return { start, today, nowHour, offset, calls };
}

function heatLevel(value: number, max: number): UsageHeatLevel {
  if (value === 0) return 0;
  const ratio = value / max;
  return ratio >= 0.92 ? 5 : ratio >= 0.68 ? 4 : ratio >= 0.42 ? 3 : ratio >= 0.18 ? 2 : 1;
}

function buildBreakdown(counts: Map<string, number> | undefined) {
  return MODELS.map((model, index) => ({
    id: model,
    name: model,
    value: counts?.get(model) ?? 0,
    color: USAGE_BREAKDOWN_PALETTE[index] ?? USAGE_BREAKDOWN_PALETTE[0],
  }))
    .filter((item) => item.value > 0)
    .sort((a, b) => b.value - a.value || a.name.localeCompare(b.name));
}

function summarizeCalls(calls: readonly MockCall[]) {
  let successfulCalls = 0;
  let input = 0;
  let output = 0;
  let cacheInput = 0;
  let cached = 0;
  let cost = 0;
  for (const call of calls) {
    if (call.status === "success") successfulCalls += 1;
    input += call.input ?? 0;
    output += call.output ?? 0;
    if (call.cacheRate !== null && call.input) {
      cacheInput += call.input;
      cached += Math.round(call.cacheRate * call.input);
    }
    cost += call.cost?.amount ?? 0;
  }
  return {
    calls: calls.length,
    successfulCalls,
    inputTokens: calls.length ? input : null,
    outputTokens: calls.length ? output : null,
    totalTokens: calls.length ? input + output : null,
    cacheRate: cacheInput > 0 ? cached / cacheInput : null,
    cacheReadTokens: cacheInput > 0 ? cached : null,
    costs: cost > 0 ? [{ amount: cost, currency: "CNY", estimated: false }] : [],
  };
}

function buildOverview(
  calls: readonly MockCall[],
  previousCalls?: readonly MockCall[],
): UsageOverview {
  const current = summarizeCalls(calls);
  if (!previousCalls || previousCalls.length === 0) {
    return current;
  }
  const prev = summarizeCalls(previousCalls);
  return {
    ...current,
    previous: {
      calls: prev.calls,
      totalTokens: prev.totalTokens,
      cacheRate: prev.cacheRate,
    },
  };
}

function finalizeCells(
  raw: {
    date: string;
    slotLabel?: string;
    outsideRange: boolean;
    total: number;
    breakdown: UsageHeatmapCell["breakdown"];
  }[],
) {
  const maxValue = Math.max(0, ...raw.map((cell) => cell.total));
  const total = raw.reduce((sum, cell) => sum + cell.total, 0);
  const cells: UsageHeatmapCell[] = raw.map((cell) => ({
    date: cell.date,
    ...(cell.slotLabel ? { slotLabel: cell.slotLabel } : {}),
    ...(cell.outsideRange ? { outsideRange: true } : {}),
    total: cell.total,
    level: heatLevel(cell.total, maxValue),
    isPeak: maxValue > 0 && cell.total === maxValue,
    breakdown: cell.breakdown,
  }));
  return { maxValue, total, cells };
}

export function buildMockUsageHeatmap(query: UsageHeatmapQuery, now: number): UsageHeatmapData {
  const { start, today, nowHour, offset, calls } = mockPeriod(
    query.range,
    query.tzOffsetMinutes,
    now,
  );
  const previousCalls =
    query.range === "week"
      ? generateMockCalls(start - 7, start - 1, offset, now)
      : query.range === "month"
        ? generateMockCalls(start - 30, start - 1, offset, now)
        : undefined;
  const overview = buildOverview(calls, previousCalls);

  if (query.range === "week") {
    const bucketModels = new Map<string, Map<string, number>>();
    for (const call of calls) {
      const key = `${call.day}:${call.hour}`;
      const counts = bucketModels.get(key) ?? new Map<string, number>();
      counts.set(call.model, (counts.get(call.model) ?? 0) + 1);
      bucketModels.set(key, counts);
    }
    const days = Array.from({ length: today - start + 1 }, (_, i) => start + i);
    const raw: {
      date: string;
      slotLabel: string;
      outsideRange: boolean;
      total: number;
      breakdown: UsageHeatmapCell["breakdown"];
    }[] = [];
    for (let col = 0; col < 24; col += 1) {
      const slotLabel = `${String(col).padStart(2, "0")}:00–${String(col + 1).padStart(2, "0")}:00`;
      for (const day of days) {
        const outsideRange = day === today && col > nowHour;
        const breakdown = outsideRange ? [] : buildBreakdown(bucketModels.get(`${day}:${col}`));
        raw.push({
          date: isoDay(day),
          slotLabel,
          outsideRange,
          total: breakdown.reduce((sum, item) => sum + item.value, 0),
          breakdown,
        });
      }
    }
    const { maxValue, total, cells } = finalizeCells(raw);
    return {
      range: "week",
      granularity: "hour",
      startDate: isoDay(start),
      endDate: isoDay(today),
      page: 0,
      pageCount: 1,
      columns: 24,
      rows: 7,
      weeks: 1,
      rowLabels: days.map(shortDate),
      columnLabels: [0, 4, 8, 12, 16, 20, 23].map((col) => ({
        col,
        label: `${String(col).padStart(2, "0")}时`,
      })),
      maxValue,
      total,
      cells,
      overview,
    };
  }

  if (query.range === "month") {
    const bucketModels = new Map<string, Map<string, number>>();
    for (const call of calls) {
      const slot = Math.floor(call.hour / 4);
      const key = `${call.day}:${slot}`;
      const counts = bucketModels.get(key) ?? new Map<string, number>();
      counts.set(call.model, (counts.get(call.model) ?? 0) + 1);
      bucketModels.set(key, counts);
    }
    const days = Array.from({ length: today - start + 1 }, (_, i) => start + i);
    const raw: {
      date: string;
      slotLabel: string;
      outsideRange: boolean;
      total: number;
      breakdown: UsageHeatmapCell["breakdown"];
    }[] = [];
    for (const day of days) {
      const date = isoDay(day);
      for (let slot = 0; slot < 6; slot += 1) {
        const outsideRange = day === today && slot * 4 > nowHour;
        const breakdown = outsideRange ? [] : buildBreakdown(bucketModels.get(`${day}:${slot}`));
        raw.push({
          date,
          slotLabel: `${String(slot * 4).padStart(2, "0")}:00–${String((slot + 1) * 4).padStart(2, "0")}:00`,
          outsideRange,
          total: breakdown.reduce((sum, item) => sum + item.value, 0),
          breakdown,
        });
      }
    }
    const columnLabels: UsageHeatmapColumnLabel[] = [];
    for (let col = 0; col < days.length; col += 1) {
      const day = days[col];
      if (day !== undefined && (col % 6 === 0 || col === days.length - 1)) {
        columnLabels.push({ col, label: shortDate(day) });
      }
    }
    const { maxValue, total, cells } = finalizeCells(raw);
    return {
      range: "month",
      granularity: "slot4h",
      startDate: isoDay(start),
      endDate: isoDay(today),
      page: 0,
      pageCount: 1,
      columns: days.length,
      rows: 6,
      weeks: 5,
      rowLabels: [...SLOT4H_ROW_LABELS],
      columnLabels,
      maxValue,
      total,
      cells,
      overview,
    };
  }

  const firstMonday = start - weekday(start);
  const lastMonday = today - weekday(today);
  const pageCount = Math.ceil(((lastMonday - firstMonday) / 7 + 1) / HEATMAP_PAGE_WEEKS);
  const page = Math.min(query.page, pageCount - 1);
  const lastSunday = lastMonday + 6 - page * HEATMAP_PAGE_WEEKS * 7;
  const gridStart = Math.max(firstMonday, lastSunday + 1 - HEATMAP_PAGE_WEEKS * 7);
  const segmentStart = Math.max(start, gridStart);
  const segmentEnd = Math.min(today, lastSunday);
  const weeks = (lastSunday + 1 - gridStart) / 7;
  const dayModels = new Map<number, Map<string, number>>();

  for (const call of calls) {
    if (call.day < segmentStart || call.day > segmentEnd) continue;
    const counts = dayModels.get(call.day) ?? new Map<string, number>();
    counts.set(call.model, (counts.get(call.model) ?? 0) + 1);
    dayModels.set(call.day, counts);
  }
  const raw = Array.from({ length: weeks * 7 }, (_, i) => {
    const day = gridStart + i;
    const outsideRange = day < segmentStart || day > segmentEnd;
    const breakdown = outsideRange ? [] : buildBreakdown(dayModels.get(day));
    return {
      date: isoDay(day),
      outsideRange,
      total: breakdown.reduce((sum, item) => sum + item.value, 0),
      breakdown,
    };
  });
  const columnLabels: UsageHeatmapColumnLabel[] = [];
  let lastMonth = -1;
  for (let col = 0; col < weeks; col += 1) {
    const month = Number.parseInt(isoDay(gridStart + col * 7).slice(5, 7), 10);
    if (month !== lastMonth) {
      lastMonth = month;
      columnLabels.push({ col, label: SHORT_MONTHS[month - 1] ?? `${month}月` });
    }
  }
  const { maxValue, total, cells } = finalizeCells(raw);
  return {
    range: "all",
    granularity: "day",
    startDate: isoDay(segmentStart),
    endDate: isoDay(segmentEnd),
    page,
    pageCount,
    columns: weeks,
    rows: 7,
    weeks,
    rowLabels: [...DAY_ROW_LABELS],
    columnLabels,
    maxValue,
    total,
    cells,
    overview,
  };
}

export function buildMockUsageStats(
  query: UsageCallsQuery,
  now: number,
  session?: UsageCall["session"],
): UsageCallsPage {
  const { calls } = mockPeriod(query.range, query.tzOffsetMinutes, now);
  const filtered = query.date ? calls.filter((call) => isoDay(call.day) === query.date) : calls;
  const page = Math.min(
    query.page,
    Math.max(0, Math.ceil(filtered.length / USAGE_CALLS_PAGE_SIZE) - 1),
  );
  const offset = page * USAGE_CALLS_PAGE_SIZE;
  return {
    calls: filtered
      .slice(offset, offset + USAGE_CALLS_PAGE_SIZE)
      .map(({ day: _day, hour: _hour, ...call }) => ({
        ...call,
        session,
      })),
    page,
    total: filtered.length,
  };
}
