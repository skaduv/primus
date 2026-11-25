import type { UsageHeatmapData, UsageRange } from "@primus/protocol";
import type { ReactNode } from "react";
import { Icon, type IconName } from "@/components/icons";
import { strings } from "@/lib/strings";
import { cn } from "@/lib/utils";
import {
  formatCost,
  formatCount,
  formatPercent,
  formatPointDelta,
  formatRelativeDelta,
  splitCompactValue,
  type UsageDelta,
} from "./usage-format";

const t = strings.settings.usage;

const CELL_DIVIDER_CLASSES = [
  "border-r border-b @min-[620px]:border-b-0",
  "border-b @min-[620px]:border-r @min-[620px]:border-b-0",
  "border-r",
  "",
] as const;

function heatLevelFromRatio(value: number, max: number): 0 | 1 | 2 | 3 | 4 | 5 {
  if (value <= 0 || max <= 0) return 0;
  const ratio = value / max;
  if (ratio >= 0.92) return 5;
  if (ratio >= 0.68) return 4;
  if (ratio >= 0.42) return 3;
  if (ratio >= 0.18) return 2;
  return 1;
}

/** 从当前热力图网格抽样出 7–15 根暖色柱状序列，使调用次数卡片与下方热力图共享同一视觉语言。 */
function buildSparklineBars(
  data: UsageHeatmapData | null,
): { id: string; value: number; level: number }[] {
  if (!data || data.cells.length === 0) {
    return Array.from({ length: 7 }, (_, i) => ({ id: `empty-${i}`, value: 0, level: 0 }));
  }

  const { cells, columns, rows, granularity } = data;
  let series: number[];

  if (granularity === "hour") {
    // 一周粒度：7 行为最近 7 天，24 列为小时
    series = Array.from({ length: rows }, (_, r) => {
      let sum = 0;
      for (let c = 0; c < columns; c += 1) {
        const cell = cells[c * rows + r];
        if (cell && !cell.outsideRange) sum += cell.total;
      }
      return sum;
    });
  } else {
    // 一个月(30列) / 总量(26周列)：先按列聚合，再合并相邻列控制柱数在 ~13–15 根
    const colTotals = Array.from({ length: columns }, (_, c) => {
      let sum = 0;
      for (let r = 0; r < rows; r += 1) {
        const cell = cells[c * rows + r];
        if (cell && !cell.outsideRange) sum += cell.total;
      }
      return sum;
    });
    const bucketSize = Math.max(1, Math.ceil(colTotals.length / 15));
    series = [];
    for (let i = 0; i < colTotals.length; i += bucketSize) {
      let sum = 0;
      for (let j = i; j < i + bucketSize && j < colTotals.length; j += 1) {
        sum += colTotals[j] ?? 0;
      }
      series.push(sum);
    }
  }

  const max = Math.max(0, ...series);
  return series.map((value, slot) => ({
    id: `${granularity}-${slot}`,
    value,
    level: heatLevelFromRatio(value, max),
  }));
}

function ActivitySparkline({ data }: { data: UsageHeatmapData | null }) {
  const bars = buildSparklineBars(data);
  const max = Math.max(0, ...bars.map((b) => b.value));
  const width = Math.max(24, bars.length * 6 - 2);
  const height = 28;

  return (
    <svg
      aria-hidden="true"
      viewBox={`0 0 ${width} ${height}`}
      className="h-7 shrink-0 overflow-visible"
      style={{ width: `${width}px` }}
    >
      {bars.map((bar, index) => {
        const barH = max > 0 && bar.value > 0 ? Math.max(5, Math.round((bar.value / max) * 24)) : 3;
        return (
          <rect
            key={bar.id}
            x={index * 6}
            y={height - barH}
            width={4}
            height={barH}
            rx={1.5}
            fill={`var(--color-usage-${bar.level})`}
          />
        );
      })}
    </svg>
  );
}

function CacheRingGauge({ rate }: { rate: number | null }) {
  const clamped = rate == null ? 0 : Math.max(0, Math.min(1, rate));
  const radius = 13;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - clamped);

  return (
    <svg aria-hidden="true" viewBox="0 0 36 36" className="size-9 shrink-0 -rotate-90">
      <circle
        cx={18}
        cy={18}
        r={radius}
        fill="none"
        stroke="var(--color-usage-0)"
        strokeWidth={3.5}
      />
      {rate != null && clamped > 0 && (
        <circle
          cx={18}
          cy={18}
          r={radius}
          fill="none"
          stroke="var(--color-usage-4)"
          strokeWidth={3.5}
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={dashOffset}
          className="transition-[stroke-dashoffset] duration-300 motion-reduce:transition-none"
        />
      )}
    </svg>
  );
}

function SplitMetricValue({
  formatted,
  exactValue,
  muted,
}: {
  formatted: string;
  exactValue?: string;
  muted?: boolean;
}) {
  const { main, suffix } = splitCompactValue(formatted);
  return (
    <span
      data-tooltip={exactValue === formatted ? undefined : exactValue}
      className={cn(
        "inline-flex items-baseline leading-none tracking-tight tabular-nums",
        muted ? "text-2xl font-medium text-muted" : "text-2xl font-semibold text-fg",
      )}
    >
      <span>{main}</span>
      {suffix && <span className="ml-0.5 text-sm font-medium text-muted">{suffix}</span>}
    </span>
  );
}

function TelemetryCell({
  index,
  label,
  icon,
  delta,
  deltaLabel,
  dimmed,
  visual,
  footer,
  children,
}: {
  index: 0 | 1 | 2 | 3;
  label: string;
  icon: IconName;
  delta?: UsageDelta | null;
  deltaLabel?: string;
  dimmed: boolean;
  visual?: ReactNode;
  footer: ReactNode;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "flex min-w-0 flex-col justify-between gap-3 border-black/[0.055] px-4 py-4 transition-colors duration-150 hover:bg-black/[0.015] sm:px-5 dark:border-white/[0.06] dark:hover:bg-white/[0.02]",
        CELL_DIVIDER_CLASSES[index],
      )}
    >
      <dt className="flex items-center justify-between gap-2 text-xs font-medium text-muted">
        <span className="flex min-w-0 items-center gap-1.5">
          <Icon name={icon} size="xs" className="shrink-0 text-muted" />
          <span className="truncate">{label}</span>
        </span>
        {delta && (
          <span
            data-tooltip={deltaLabel}
            className="shrink-0 rounded-full bg-black/[0.045] px-1.5 py-0.5 text-3xs font-medium text-muted tabular-nums dark:bg-white/[0.07]"
          >
            {delta.label}
          </span>
        )}
      </dt>
      <dd
        className={cn(
          "flex flex-1 flex-col justify-between gap-2.5 transition-opacity duration-150 motion-reduce:transition-none",
          dimmed && "opacity-55",
        )}
      >
        <div className="flex items-end justify-between gap-2">
          <div className="min-w-0">{children}</div>
          {visual}
        </div>
        <div className="text-2xs leading-tight text-muted tabular-nums">{footer}</div>
      </dd>
    </div>
  );
}

export function UsageOverviewCards({
  range,
  data,
  loading = false,
}: {
  range: UsageRange;
  data: UsageHeatmapData | null;
  loading?: boolean;
}) {
  const overview = data?.overview;
  const prev = overview?.previous;
  const rangeMismatch = data !== null && data.range !== range;
  const dimmed = rangeMismatch || (loading && data === null);
  const snapshotRange = !rangeMismatch && data ? data.range : undefined;
  const vsLabel =
    snapshotRange === "week"
      ? t.vsPrevious.week
      : snapshotRange === "month"
        ? t.vsPrevious.month
        : undefined;

  const calls = overview?.calls ?? null;
  const success = overview?.successfulCalls ?? null;
  const callsFormatted = formatCount(calls, true);
  const callsDelta = formatRelativeDelta(calls, prev?.calls ?? null);

  const input = overview?.inputTokens ?? null;
  const output = overview?.outputTokens ?? null;
  const total = overview?.totalTokens ?? null;
  const totalFormatted = formatCount(total, true);
  const tokensDelta = formatRelativeDelta(total, prev?.totalTokens ?? null);
  const totalIo = input !== null && output !== null ? input + output : 0;
  const inputPct = totalIo > 0 && input !== null ? (input / totalIo) * 100 : 0;
  const outputPct = totalIo > 0 && output !== null ? (output / totalIo) * 100 : 0;

  const cacheRate = overview?.cacheRate ?? null;
  const cacheReadTokens = overview?.cacheReadTokens ?? null;
  const cacheDelta = formatPointDelta(cacheRate, prev?.cacheRate ?? null);

  const costs = overview?.costs ?? [];
  const cost = costs[0];
  const singleCostCompact = cost && costs.length === 1 ? formatCost(cost, true) : null;
  const singleCostExact = cost && costs.length === 1 ? formatCost(cost) : null;
  const singleCostParts = singleCostCompact ? singleCostCompact.split(" ") : null;

  const costFooter = (() => {
    if (costs.length > 1) {
      return (
        <ul className="flex flex-wrap gap-x-2.5 gap-y-0.5">
          {costs.map((item) => (
            <li key={item.currency}>
              {formatCost(item)}
              {item.estimated ? ` · ${t.estimate}` : ""}
            </li>
          ))}
        </ul>
      );
    }
    if (!cost) return t.noCostData;
    const parts: string[] = [];
    if (cost.estimated) parts.push(t.includesEstimates);
    if (calls && calls > 0) {
      parts.push(
        t.avgPerCall.replace("{cost}", formatCost({ ...cost, amount: cost.amount / calls })),
      );
    }
    return parts.length > 0 ? parts.join(" · ") : t.recordedCost;
  })();

  return (
    <dl aria-label={t.overview} className="grid grid-cols-2 @min-[620px]:grid-cols-4">
      <TelemetryCell
        index={0}
        label={t.callCount}
        icon="activity"
        delta={rangeMismatch ? null : callsDelta}
        deltaLabel={vsLabel}
        dimmed={dimmed}
        visual={<ActivitySparkline data={data} />}
        footer={
          calls !== null && calls > 0 && success !== null
            ? t.successRate
                .replace("{count}", formatCount(success, true))
                .replace("{rate}", formatPercent(success / calls))
            : t.noCallData
        }
      >
        <SplitMetricValue
          formatted={callsFormatted}
          exactValue={formatCount(calls)}
          muted={calls === null}
        />
      </TelemetryCell>

      <TelemetryCell
        index={1}
        label={t.tokenUsage}
        icon="layers"
        delta={rangeMismatch ? null : tokensDelta}
        deltaLabel={vsLabel}
        dimmed={dimmed}
        footer={
          total !== null ? (
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
              <span className="inline-flex items-center gap-1">
                <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-usage-2" />
                {t.inputShort} {formatCount(input, true)}
              </span>
              <span className="inline-flex items-center gap-1">
                <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-usage-4" />
                {t.outputShort} {formatCount(output, true)}
              </span>
            </div>
          ) : (
            t.noTokenData
          )
        }
      >
        <div className="flex flex-col gap-2">
          <SplitMetricValue
            formatted={totalFormatted}
            exactValue={formatCount(total)}
            muted={total === null}
          />
          {totalIo > 0 ? (
            <div
              aria-hidden="true"
              className="flex h-1.5 w-full gap-0.5 overflow-hidden rounded-full"
            >
              {inputPct > 0 && (
                <div
                  className="h-full rounded-l-full bg-usage-2"
                  style={{ width: `${inputPct}%` }}
                />
              )}
              {outputPct > 0 && (
                <div
                  className="h-full min-w-[6px] rounded-r-full bg-usage-4"
                  style={{ width: `${outputPct}%` }}
                />
              )}
            </div>
          ) : (
            <div aria-hidden="true" className="h-1.5 w-full rounded-full bg-usage-0" />
          )}
        </div>
      </TelemetryCell>

      <TelemetryCell
        index={2}
        label={t.cacheRate}
        icon="bolt"
        delta={rangeMismatch ? null : cacheDelta}
        deltaLabel={vsLabel}
        dimmed={dimmed}
        visual={<CacheRingGauge rate={cacheRate} />}
        footer={
          cacheReadTokens != null && cacheReadTokens > 0
            ? t.cacheSaved.replace("{tokens}", formatCount(cacheReadTokens, true))
            : cacheRate === 0
              ? t.cacheZero
              : t.cacheUnavailable
        }
      >
        <SplitMetricValue formatted={formatPercent(cacheRate)} muted={cacheRate === null} />
      </TelemetryCell>

      <TelemetryCell index={3} label={t.cost} icon="coins" dimmed={dimmed} footer={costFooter}>
        {costs.length > 1 ? (
          <span className="text-xl font-semibold leading-none tracking-tight text-fg">
            {t.multipleCurrencies}
          </span>
        ) : singleCostParts ? (
          <span
            data-tooltip={
              singleCostExact && singleCostExact !== singleCostCompact ? singleCostExact : undefined
            }
            className="inline-flex items-baseline leading-none tracking-tight tabular-nums"
          >
            <span className="mr-1 text-xs font-medium text-muted">{singleCostParts[0]}</span>
            <span className="text-2xl font-semibold text-fg">{singleCostParts[1]}</span>
          </span>
        ) : (
          <span className="text-2xl font-medium leading-none text-muted">{t.unavailable}</span>
        )}
      </TelemetryCell>
    </dl>
  );
}
