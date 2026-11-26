import type { UsageCall, UsageCallsQuery, UsageHeatmapQuery } from "@primus/protocol";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetUsageStoreForTesting, useUsageStore } from "@/features/usage/usage-store";
import { type Platform, setPlatformForTesting } from "@/lib/platform";
import { buildMockUsageHeatmap } from "@/lib/platform/mock/usage";
import { strings } from "@/lib/strings";
import { UsageSettings } from "./usage-settings";

const t = strings.settings.usage;
const NOW = Date.parse("2026-11-24T04:00:00.000Z");

function setup() {
  const calls: UsageCall[] = Array.from({ length: 42 }, (_, i) => ({
    id: `${i}`,
    timestamp: NOW - i * 1000,
    model: `Model ${i}`,
    input: 500,
    output: 100,
    total: 600,
    tokensPerSecond: i === 1 ? null : 50,
    cacheRate: i === 1 ? null : i === 0 ? 0.6 : 0,
    cost: { amount: 0.01, currency: "CNY", estimated: false },
    status: "success",
  }));
  const usageHeatmap = vi.fn(async (query: UsageHeatmapQuery) => buildMockUsageHeatmap(query, NOW));
  const usageStats = vi.fn(async ({ page, date }: UsageCallsQuery) => ({
    calls: date ? [] : calls.slice(page * 20, (page + 1) * 20),
    page,
    total: date ? 0 : calls.length,
  }));
  setPlatformForTesting({ usageHeatmap, usageStats } as unknown as Platform);
  const view = render(<UsageSettings />);
  return { ...view, usageHeatmap, usageStats };
}

describe("用量设置", () => {
  afterEach(() => {
    resetUsageStoreForTesting();
    setPlatformForTesting(undefined);
  });

  it("展示四张总览卡、三个时间范围，并把模式切换和图例放在热力图里", async () => {
    const { container, usageHeatmap, usageStats } = setup();
    await screen.findByText("Model 0");
    expect(container.querySelector("[title]")).toBeNull();

    const ranges = within(screen.getByRole("tablist", { name: t.rangeLabel }));
    expect(ranges.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      t.ranges.week,
      t.ranges.month,
      t.ranges.all,
    ]);
    for (const label of [t.callCount, t.tokenUsage, t.cacheRate, t.cost]) {
      expect(screen.getByText(label)).toBeTruthy();
    }
    expect(screen.getByText(t.periodLabels.month)).toBeTruthy();
    const overview = screen.getByRole("region", { name: t.heatmap }).previousElementSibling;
    const overviewRegion = overview ?? document.body;
    const monthHeatmap = buildMockUsageHeatmap(
      { range: "month", page: 0, tzOffsetMinutes: -new Date().getTimezoneOffset() },
      NOW,
    );
    expect(overviewRegion.textContent).toContain(String(monthHeatmap.overview.calls));

    const chart = within(screen.getByRole("region", { name: t.heatmap }));
    expect(chart.getByRole("tablist", { name: t.viewModeLabel })).toBeTruthy();
    expect(chart.getByRole("list", { name: t.legendLabel })).toBeTruthy();
    expect(screen.queryByRole("tablist", { name: "统计维度" })).toBeNull();
    expect(screen.queryByText(/星期活跃节律|左键拖拽微调视角/)).toBeNull();
    expect(screen.queryByText("按已记录的输入 Token 加权")).toBeNull();
    expect(screen.queryByText("仅统计已记录的费用")).toBeNull();

    const grid = chart.getByRole("tab", { name: t.viewModes.grid });
    fireEvent.mouseDown(grid);
    expect(grid.getAttribute("aria-selected")).toBe("true");
    fireEvent.mouseDown(ranges.getByRole("tab", { name: t.ranges.week }));
    await screen.findByText(t.periodLabels.week);
    await screen.findByText("Model 0");
    const weekHeatmap = buildMockUsageHeatmap(
      { range: "week", page: 0, tzOffsetMinutes: -new Date().getTimezoneOffset() },
      NOW,
    );
    expect(overviewRegion.textContent).toContain(String(weekHeatmap.overview.calls));
    expect(weekHeatmap.overview.calls).not.toBe(monthHeatmap.overview.calls);

    fireEvent.mouseDown(ranges.getByRole("tab", { name: t.ranges.all }));
    await screen.findByText(t.periodLabels.all);
    const allHeatmap = buildMockUsageHeatmap(
      { range: "all", page: 0, tzOffsetMinutes: -new Date().getTimezoneOffset() },
      NOW,
    );
    expect(overviewRegion.textContent).toContain(String(allHeatmap.overview.calls));

    fireEvent.mouseDown(ranges.getByRole("tab", { name: t.ranges.week }));
    await screen.findByText(t.periodLabels.week);
    await screen.findByText("Model 0");
    expect(usageHeatmap).toHaveBeenLastCalledWith(
      expect.objectContaining({ range: "week", page: 0 }),
    );
    expect(usageStats).toHaveBeenLastCalledWith(
      expect.objectContaining({ range: "week", page: 0 }),
    );
    await act(async () => fireEvent.click(screen.getByRole("button", { name: t.refresh })));
    expect(usageStats).toHaveBeenCalledTimes(5);
  });

  it("每页最多 20 条，翻页时保留速度与缓存率，不再显示调用时间表头", async () => {
    const { usageStats } = setup();
    await screen.findByText("Model 0");
    const table = within(screen.getByRole("table", { name: t.calls }));
    expect(table.getAllByRole("row")).toHaveLength(21); // 含表头
    expect(table.queryByRole("columnheader", { name: "调用时间" })).toBeNull();
    expect(table.queryByRole("button", { name: "调用时间" })).toBeNull();
    expect(table.getByRole("columnheader", { name: t.speed })).toBeTruthy();
    expect(table.getByRole("columnheader", { name: t.rowCacheRate })).toBeTruthy();
    const rowText = (model: string) => table.getByText(model).closest("tr")?.textContent;
    expect(rowText("Model 0")).toContain("50 tok/s");
    expect(rowText("Model 0")).toContain("60%");
    expect(rowText("Model 1")).toContain(t.unavailable);
    expect(rowText("Model 2")).toContain("0%");

    fireEvent.click(screen.getByRole("button", { name: t.nextPage }));
    await table.findByText("Model 20");
    expect(table.queryByText("Model 0")).toBeNull();
    expect(table.getAllByRole("row")).toHaveLength(21);
    expect(usageStats).toHaveBeenLastCalledWith(expect.objectContaining({ page: 1 }));
    fireEvent.click(screen.getByRole("button", { name: t.nextPage }));
    await table.findByText("Model 40");
    expect(table.getAllByRole("row")).toHaveLength(3);
    expect((screen.getByRole("button", { name: t.nextPage }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    fireEvent.click(screen.getByRole("button", { name: t.previousPage }));
    await table.findByText("Model 20");
  });

  it("热力图选日仍可过滤记录，清除筛选回到第一页", async () => {
    const { usageStats } = setup();
    await screen.findByText("Model 0");
    fireEvent.click(screen.getByRole("button", { name: t.nextPage }));
    await screen.findByText("Model 20");

    await act(async () => useUsageStore.getState().setSelectedDate("2026-11-24"));
    expect(screen.getByText(t.noMatchingCalls)).toBeTruthy();
    expect(usageStats).toHaveBeenLastCalledWith(
      expect.objectContaining({ date: "2026-11-24", page: 0 }),
    );
    fireEvent.click(screen.getByRole("button", { name: t.clearDate }));
    expect(await screen.findByText("Model 0")).toBeTruthy();
  });

  it("切换范围失败保留旧快照时继续置灰且不显示新范围环比；有费用数据不显示暂无计费记录", async () => {
    const usageHeatmap = vi.fn(async (query: UsageHeatmapQuery) => {
      if (query.range === "week") throw new Error("boom");
      const data = buildMockUsageHeatmap(query, NOW);
      return {
        ...data,
        overview: {
          ...data.overview,
          calls: 0,
          successfulCalls: 0,
          totalTokens: 1500,
          cacheRate: 0.6,
          costs: [{ amount: 1.5, currency: "CNY", estimated: false }],
          previous: {
            calls: 10,
            totalTokens: 1000,
            cacheRate: 0.4,
          },
        },
      };
    });
    const usageStats = vi.fn(async ({ page }: UsageCallsQuery) => ({ calls: [], page, total: 0 }));
    setPlatformForTesting({ usageHeatmap, usageStats } as unknown as Platform);
    render(<UsageSettings />);
    expect(await screen.findByText(t.recordedCost)).toBeTruthy();
    expect(screen.queryByText(t.noCostData)).toBeNull();
    expect(screen.getByText("↓ 100%").getAttribute("data-tooltip")).toBe(t.vsPrevious.month);
    expect(screen.getByText("↑ 50%").getAttribute("data-tooltip")).toBe(t.vsPrevious.month);
    expect(screen.getByText("↑ 20pp").getAttribute("data-tooltip")).toBe(t.vsPrevious.month);

    const ranges = within(screen.getByRole("tablist", { name: t.rangeLabel }));
    fireEvent.mouseDown(ranges.getByRole("tab", { name: t.ranges.week }));
    expect(await screen.findByText(t.loadFailed)).toBeTruthy();
    expect(screen.queryByText("↓ 100%")).toBeNull();
    expect(screen.queryByText("↑ 50%")).toBeNull();
    expect(screen.queryByText("↑ 20pp")).toBeNull();
    expect(screen.getByText("¥1.5000").closest("dd")?.className).toContain("opacity-55");
  });
});
