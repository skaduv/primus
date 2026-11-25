import type { UsageCallsQuery, UsageHeatmapData, UsageHeatmapQuery } from "@primus/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Platform, setPlatformForTesting } from "@/lib/platform";
import { buildMockUsageHeatmap, buildMockUsageStats } from "@/lib/platform/mock/usage";
import { resetUsageStoreForTesting, useUsageStore } from "./usage-store";

const NOW = Date.parse("2026-11-24T04:00:00.000Z");
const get = useUsageStore.getState;
const stats = (query: UsageCallsQuery) => Promise.resolve(buildMockUsageStats(query, NOW));

describe("useUsageStore", () => {
  afterEach(() => {
    resetUsageStoreForTesting();
    setPlatformForTesting(undefined);
  });

  it("只为相关区域重新取数，切换范围重置日期与两种分页", async () => {
    const usageHeatmap = vi.fn(async (q: UsageHeatmapQuery) => buildMockUsageHeatmap(q, NOW));
    const usageStats = vi.fn(stats);
    setPlatformForTesting({ usageHeatmap, usageStats } as unknown as Platform);
    await get().loadAll();
    expect(get().data?.range).toBe("month");
    expect(get().calls?.page).toBe(0);

    await get().loadCalls(1);
    expect(get().calls?.page).toBe(1);
    await get().setSelectedDate("2026-11-23");
    expect(get().calls?.page).toBe(0);
    expect(usageHeatmap).toHaveBeenCalledTimes(1);
    expect(usageStats).toHaveBeenLastCalledWith(
      expect.objectContaining({ page: 0, date: "2026-11-23" }),
    );

    await get().setRange("all");
    expect(get().selectedDate).toBe("");
    expect(get().data?.range).toBe("all");
    expect(get().data?.overview.calls).toBeGreaterThan(0);
    expect(get().calls?.page).toBe(0);
    const allCalls = get().data?.overview.calls ?? 0;

    await get().setRange("week");
    expect(get().data?.range).toBe("week");
    expect(get().data?.overview.calls).toBeLessThan(allCalls);

    await get().setRange("all");
    await get().loadHeatmap(1);
    expect(get().data?.page).toBe(1);
    expect(usageStats).toHaveBeenCalledTimes(6);
  });

  it("快速切换范围时分别丢弃两个接口的过期响应", async () => {
    const pending: (() => void)[] = [];
    function delayWeek<T>(query: UsageHeatmapQuery | UsageCallsQuery, response: T): Promise<T> {
      if (query.range !== "week") return Promise.resolve(response);
      return new Promise((resolve) => pending.push(() => resolve(response)));
    }
    const usageHeatmap = vi.fn((q: UsageHeatmapQuery) =>
      delayWeek(q, buildMockUsageHeatmap(q, NOW)),
    );
    const usageStats = vi.fn((q: UsageCallsQuery) => delayWeek(q, buildMockUsageStats(q, NOW)));
    setPlatformForTesting({ usageHeatmap, usageStats } as unknown as Platform);

    const earlier = get().setRange("week");
    await get().setRange("all");
    expect(pending).toHaveLength(2);
    const total = get().calls?.total;
    for (const resolve of pending) resolve();
    await earlier;
    expect(get().data?.range).toBe("all");
    expect(get().calls?.total).toBe(total);
  });

  it("热力图失败时明细仍可独立加载", async () => {
    setPlatformForTesting({
      usageHeatmap: async (): Promise<UsageHeatmapData> => {
        throw new Error("boom");
      },
      usageStats: stats,
    } as unknown as Platform);
    await get().loadAll();
    expect(get().heatmapError).toBe(true);
    expect(get().heatmapLoading).toBe(false);
    expect(get().calls?.calls).toHaveLength(20);
  });
});
