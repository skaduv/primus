"use client";

import { USAGE_RANGES, type UsageCall, type UsageRange } from "@primus/protocol";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Icon } from "@/components/icons";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/glass-tabs";
import { useDelegatedTooltip } from "@/components/ui/tooltip";
import { useSessionsStore } from "@/features/sessions/sessions-store";
import {
  SettingsAlert,
  settingsButtonClass,
  settingsIconButtonClass,
} from "@/features/settings/settings-section";
import { strings } from "@/lib/strings";
import { cn } from "@/lib/utils";
import type { HeatmapViewMode } from "./heatmap-engine";
import { UsageCallTable } from "./usage-call-table";
import { UsageHeatmapCanvas } from "./usage-heatmap-canvas";
import { UsageOverviewCards } from "./usage-overview";
import { useUsageStore } from "./usage-store";

const t = strings.settings.usage;
const HEAT_SWATCHES = [
  "bg-usage-0",
  "bg-usage-1",
  "bg-usage-2",
  "bg-usage-3",
  "bg-usage-4",
  "bg-usage-5",
] as const;

export function UsagePanel() {
  const router = useRouter();
  const tip = useDelegatedTooltip();
  const range = useUsageStore((s) => s.range);
  const viewMode = useUsageStore((s) => s.viewMode);
  const selectedDate = useUsageStore((s) => s.selectedDate);
  const data = useUsageStore((s) => s.data);
  const calls = useUsageStore((s) => s.calls);
  const heatmapLoading = useUsageStore((s) => s.heatmapLoading);
  const callsLoading = useUsageStore((s) => s.callsLoading);
  const heatmapError = useUsageStore((s) => s.heatmapError);
  const callsError = useUsageStore((s) => s.callsError);
  const setRange = useUsageStore((s) => s.setRange);
  const setViewMode = useUsageStore((s) => s.setViewMode);
  const setSelectedDate = useUsageStore((s) => s.setSelectedDate);
  const loadHeatmap = useUsageStore((s) => s.loadHeatmap);
  const loadCalls = useUsageStore((s) => s.loadCalls);
  const loadAll = useUsageStore((s) => s.loadAll);
  const [sessionError, setSessionError] = useState(false);
  const loading = heatmapLoading || callsLoading;

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  function openSession(session: NonNullable<UsageCall["session"]>) {
    if (useSessionsStore.getState().openSession(session)) router.push("/");
    else setSessionError(true);
  }

  return (
    <div className="@container flex min-w-0 flex-col gap-5" {...tip.handlers}>
      {heatmapError && <SettingsAlert message={t.loadFailed} />}

      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex min-w-0 items-center gap-2 px-1">
          <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-usage-4" />
          <span className="text-xs font-medium text-fg">{t.periodLabels[range]}</span>
          {data && data.range === range && range !== "all" && (
            <span className="text-xs text-muted tabular-nums">
              {data.startDate === data.endDate
                ? data.endDate
                : `${data.startDate} — ${data.endDate}`}
            </span>
          )}
        </div>

        <div className="ml-auto flex flex-wrap items-center gap-2">
          <Tabs value={range} onValueChange={(value) => void setRange(value as UsageRange)}>
            <TabsList aria-label={t.rangeLabel} className="p-[2px]">
              {USAGE_RANGES.map((item) => (
                <TabsTrigger key={item} value={item} className="px-3 py-1.5 text-xs">
                  {t.ranges[item]}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>

          <button
            type="button"
            disabled={loading}
            onClick={() => void loadAll()}
            className={settingsButtonClass}
          >
            <Icon
              name={loading ? "loader" : "refresh"}
              size="xs"
              className={loading ? "session-spinner" : undefined}
            />
            {loading ? t.refreshing : t.refresh}
          </button>
        </div>
      </div>

      <div className="settings-card flex min-w-0 flex-col overflow-hidden rounded-2xl">
        <UsageOverviewCards range={range} data={data} loading={heatmapLoading} />

        <section
          aria-labelledby="usage-heatmap-heading"
          aria-busy={heatmapLoading}
          className="flex min-w-0 flex-col gap-2.5 border-t border-black/[0.055] p-4 sm:p-5 dark:border-white/[0.06]"
        >
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
              <h3
                id="usage-heatmap-heading"
                className="text-sm font-semibold whitespace-nowrap text-fg"
              >
                {t.heatmap}
              </h3>
              {data && (
                <span className="text-2xs whitespace-nowrap text-muted tabular-nums">
                  {data.startDate === data.endDate
                    ? data.endDate
                    : `${data.startDate} — ${data.endDate}`}
                </span>
              )}
            </div>
            <Tabs value={viewMode} onValueChange={(value) => setViewMode(value as HeatmapViewMode)}>
              <TabsList aria-label={t.viewModeLabel} className="ml-auto p-[2px]">
                {(["3d", "grid"] as const).map((mode) => (
                  <TabsTrigger key={mode} value={mode} className="px-3 py-1.5 text-xs">
                    {t.viewModes[mode]}
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
          </div>

          <UsageHeatmapCanvas
            data={data}
            viewMode={viewMode}
            selectedDate={selectedDate}
            onSelectDate={(date) => {
              if (data?.range === range) void setSelectedDate(date);
            }}
          />

          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
            {data && data.pageCount > 1 && (
              <nav aria-label={t.heatmapPages} className="flex items-center">
                <button
                  type="button"
                  aria-label={t.olderPeriod}
                  data-tooltip={t.olderPeriod}
                  disabled={heatmapLoading || data.page + 1 >= data.pageCount}
                  className={cn(settingsIconButtonClass, "size-6")}
                  onClick={() => void loadHeatmap(data.page + 1)}
                >
                  <Icon name="chevron-left" size="xs" />
                </button>
                <button
                  type="button"
                  aria-label={t.newerPeriod}
                  data-tooltip={t.newerPeriod}
                  disabled={heatmapLoading || data.page === 0}
                  className={cn(settingsIconButtonClass, "size-6")}
                  onClick={() => void loadHeatmap(data.page - 1)}
                >
                  <Icon name="chevron-right" size="xs" />
                </button>
              </nav>
            )}
            {selectedDate && (
              <button
                type="button"
                aria-label={t.clearDate}
                onClick={() => void setSelectedDate("")}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-hover px-2.5 py-0.5 text-2xs font-medium text-fg transition-colors hover:bg-track focus-visible:outline-2 focus-visible:outline-accent"
              >
                <span className="tabular-nums">
                  {t.selectedDateFilter}：{selectedDate}
                </span>
                <Icon name="x" size="2xs" />
              </button>
            )}
            <div className="ml-auto flex items-center gap-2 text-2xs text-muted">
              <span>{t.legendLess}</span>
              <ul aria-label={t.legendLabel} className="flex items-center gap-1">
                {HEAT_SWATCHES.map((swatch, index) => (
                  <li
                    key={swatch}
                    aria-label={t.levels[index]}
                    data-tooltip={t.levels[index]}
                    className={cn("size-2.5 rounded-[3px] ring-1 ring-inset ring-border", swatch)}
                  />
                ))}
              </ul>
              <span>{t.legendMore}</span>
            </div>
          </div>
        </section>
      </div>

      <UsageCallTable
        result={calls}
        loading={callsLoading}
        error={callsError}
        filtered={Boolean(selectedDate)}
        sessionError={sessionError}
        onPageChange={loadCalls}
        onOpenSession={openSession}
      />

      {tip.ui}
    </div>
  );
}
