import { describe, expect, it } from "vitest";
import { buildMockUsageHeatmap, buildMockUsageStats } from "./usage";

const NOW = Date.parse("2026-11-24T04:00:00.000Z"); // Tokyo (UTC+9): 2026-11-24 13:00
const query = { page: 0, tzOffsetMinutes: 540 };

describe("Mock 用量统计", () => {
  it("一周按小时(24×7)、一个月按4小时段(30×6)自适应输出饱满网格", () => {
    const week = buildMockUsageHeatmap({ ...query, range: "week" }, NOW);
    const month = buildMockUsageHeatmap({ ...query, range: "month" }, NOW);
    expect(week.granularity).toBe("hour");
    expect([week.columns, week.rows]).toEqual([24, 7]);
    expect(week.cells).toHaveLength(168);
    expect(week.cells.filter((cell) => !cell.outsideRange)).toHaveLength(158);
    expect(week.startDate).toBe("2026-11-18");
    expect(week.endDate).toBe("2026-11-24");
    expect(week.total).toBe(week.overview.calls);

    expect(month.granularity).toBe("slot4h");
    expect([month.columns, month.rows]).toEqual([30, 6]);
    expect(month.cells).toHaveLength(180);
    expect(month.cells.filter((cell) => !cell.outsideRange)).toHaveLength(178);
    expect(month.startDate).toBe("2026-10-26");
    expect(month.endDate).toBe("2026-11-24");
    expect(month.total).toBe(month.overview.calls);
    expect(week.total).toBeLessThan(month.total);
    expect(week.overview.calls).toBeLessThan(month.overview.calls);
    expect(week.overview.cacheReadTokens).not.toBeNull();
    expect(week.overview.previous).toBeDefined();
    expect(month.overview.previous).toBeDefined();
  });

  it("历史分段不改变总览；分页与热力单元口径一致", () => {
    const all = buildMockUsageHeatmap({ ...query, range: "all" }, NOW);
    const month = buildMockUsageHeatmap({ ...query, range: "month" }, NOW);
    expect(month.overview.calls).toBeLessThan(all.overview.calls);
    expect(all.overview.previous).toBeUndefined();
    const previous = buildMockUsageHeatmap({ ...query, range: "all", page: 1 }, NOW);
    const first = buildMockUsageStats({ ...query, range: "all" }, NOW);
    const second = buildMockUsageStats({ ...query, range: "all", page: 1 }, NOW);
    expect(all.granularity).toBe("day");
    expect([all.columns, all.rows]).toEqual([26, 7]);
    expect(all.weeks).toBe(26);
    expect(all.pageCount).toBe(2);
    expect(previous.endDate < all.startDate).toBe(true);
    expect(previous.overview).toEqual(all.overview);
    expect(previous.total + all.total).toBe(first.total);
    expect(first.calls).toHaveLength(20);
    expect(second.calls).toHaveLength(20);
    expect(first.calls.at(-1)?.id).not.toBe(second.calls[0]?.id);
    const active = all.cells.find((cell) => cell.isPeak);
    expect(active?.level).toBe(5);
    const daily = buildMockUsageStats({ ...query, range: "all", date: active?.date }, NOW);
    expect(daily.total).toBe(active?.total);
    expect(daily.calls.every((call) => call.timestamp <= NOW)).toBe(true);
  });
});
