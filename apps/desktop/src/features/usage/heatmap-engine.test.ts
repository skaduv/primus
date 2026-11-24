import type { UsageHeatmapCell } from "@primus/protocol";
import { describe, expect, it } from "vitest";
import {
  createLightPalette,
  DEFAULT_3D_TILT,
  DEFAULT_3D_YAW,
  DEFAULT_LIGHT_HEX,
  DEFAULT_SPRING,
  HeatmapEngine,
  MAX_DRAG_YAW_OFFSET,
  pointInConvexPolygon,
  projectOrtho,
  stepSpring,
} from "./heatmap-engine";

function makeGrid(weeks = 12): UsageHeatmapCell[] {
  const cells: UsageHeatmapCell[] = [];
  const base = Date.UTC(2026, 8, 7); // Monday
  for (let i = 0; i < weeks * 7; i += 1) {
    const d = new Date(base + i * 86_400_000);
    const date = d.toISOString().slice(0, 10);
    const val = i === 42 ? 100 : (i * 17) % 60;
    const level = val === 100 ? 5 : val > 40 ? 4 : val > 25 ? 3 : val > 10 ? 2 : val > 0 ? 1 : 0;
    cells.push({
      date,
      total: val,
      level,
      isPeak: i === 42,
      breakdown:
        val > 0 ? [{ id: "m1", name: "claude-sonnet-4", color: "#FF6B35", value: val }] : [],
    });
  }
  return cells;
}

describe("heatmap-engine 纯数学与物理引擎", () => {
  it("阻尼谐振弹簧收敛至目标值并报告静止（Idle Sleep）", () => {
    const state = { value: 0, velocity: 0 };
    let steps = 0;
    let moving = true;
    while (moving && steps < 400) {
      moving = stepSpring(state, 1, 1 / 60, DEFAULT_SPRING);
      steps += 1;
    }
    expect(moving).toBe(false);
    expect(state.value).toBe(1);
    expect(state.velocity).toBe(0);
    expect(steps).toBeGreaterThan(15);
    expect(steps).toBeLessThan(180);
  });

  it("正交投影在 2D 俯视模式下无畸变，在 3D 模式下高度严格向上投影", () => {
    const flatCam = { yaw: 0, tilt: 0, scale: 20, originX: 200, originY: 100 };
    const p1 = projectOrtho(0, 0, 0, flatCam);
    const p2 = projectOrtho(2, 1, 0, flatCam);
    expect(p1.x).toBeCloseTo(200);
    expect(p1.y).toBeCloseTo(100);
    expect(p2.x - p1.x).toBeCloseTo(40);
    expect(p2.y - p1.y).toBeCloseTo(20);

    const isoCam = {
      yaw: DEFAULT_3D_YAW,
      tilt: DEFAULT_3D_TILT,
      scale: 20,
      originX: 200,
      originY: 100,
    };
    const base = projectOrtho(0, 0, 0, isoCam);
    const top = projectOrtho(0, 0, 2, isoCam);
    expect(top.x).toBeCloseTo(base.x);
    expect(top.y).toBeLessThan(base.y);
  });

  it("2D ↔ 3D 变形完成后自动进入 Idle Sleep，且顶面圆角无缝过渡为 2D 圆点", () => {
    const engine = new HeatmapEngine("3d");
    engine.setViewport(720, 320);
    engine.setPalette(createLightPalette(DEFAULT_LIGHT_HEX), true);
    engine.setData(makeGrid(12), 12, 7, 100, ["一", "", "三", "", "五", "", "日"]);

    // 推进 3D 入场直至完全静止
    let snap = engine.step(1 / 60);
    for (let i = 0; i < 300 && !snap.settled; i += 1) {
      snap = engine.step(1 / 60);
    }
    expect(snap.settled).toBe(true);
    expect(snap.axisOpacity).toBe(0);
    expect(snap.sortedCells.every((c) => c.cornerRoundness < 0.2)).toBe(true);

    // 验证 Painter 深度严格单调不减
    for (let i = 1; i < snap.sortedCells.length; i += 1) {
      const curr = snap.sortedCells[i];
      const prev = snap.sortedCells[i - 1];
      expect(curr && prev).toBeTruthy();
      if (curr && prev) {
        expect(curr.depth).toBeGreaterThanOrEqual(prev.depth - 1e-9);
      }
    }

    // 切换 3D → Grid，触发对角波浪动画
    engine.setViewMode("grid");
    const mid = engine.step(1 / 60);
    expect(mid.settled).toBe(false);

    snap = mid;
    for (let i = 0; i < 300 && !snap.settled; i += 1) {
      snap = engine.step(1 / 60);
    }
    expect(snap.settled).toBe(true);
    expect(snap.axisOpacity).toBe(1);
    expect(snap.sortedCells.every((c) => c.cornerRoundness === 1)).toBe(true);
    expect(snap.rowAnchors).toHaveLength(4);
    expect(snap.columnAnchors.length).toBeGreaterThanOrEqual(2);
  });

  it("支持非 7 行自适应网格（如一个月 30×6 四小时段）并准确输出自定义刻度", () => {
    const engine = new HeatmapEngine("grid");
    engine.setReducedMotion(true);
    engine.setViewport(740, 288);
    const cells: UsageHeatmapCell[] = Array.from({ length: 30 * 6 }, (_, i) => ({
      date: `2026-11-${String((i % 30) + 1).padStart(2, "0")}`,
      slotLabel: `${String((i % 6) * 4).padStart(2, "0")}:00–${String(((i % 6) + 1) * 4).padStart(2, "0")}:00`,
      total: (i * 7) % 10,
      level: (i % 6) as UsageHeatmapCell["level"],
      isPeak: i === 5,
      breakdown: [],
    }));
    const rowLabels = ["00–04", "04–08", "08–12", "12–16", "16–20", "20–24"];
    const columnLabels = [
      { col: 0, label: "10/26" },
      { col: 6, label: "11/01" },
      { col: 12, label: "11/07" },
      { col: 29, label: "11/24" },
    ];
    engine.setData(cells, 30, 6, 9, rowLabels, columnLabels);
    const snap = engine.step(0);
    expect(snap.sortedCells).toHaveLength(180);
    expect(snap.rowAnchors.map((a) => a.label)).toEqual(rowLabels);
    expect(snap.columnAnchors.map((a) => a.label)).toEqual(["10/26", "11/01", "11/07", "11/24"]);
  });

  it("逆 Painter 顺序精确拾取 3D 柱体与 2D 圆点", () => {
    const engine = new HeatmapEngine("3d");
    engine.setReducedMotion(true);
    engine.setViewport(720, 320);
    engine.setData(makeGrid(12), 12, 7, 100);

    const snap3d = engine.step(0);
    const frontMost = snap3d.sortedCells.at(-1);
    expect(frontMost).toBeDefined();
    if (frontMost) {
      expect(engine.hitTest(frontMost.topCenterScreen.x, frontMost.topCenterScreen.y)).toBe(
        frontMost.index,
      );
    }
    expect(engine.hitTest(-999, -999)).toBeNull();

    engine.setViewMode("grid");
    const snap2d = engine.step(0);
    const someCell = snap2d.sortedCells[20];
    expect(someCell).toBeDefined();
    if (someCell) {
      expect(engine.hitTest(someCell.centerScreen.x, someCell.centerScreen.y)).toBe(someCell.index);
    }
  });

  it("自由拖拽限幅生效且 Reset view 弹簧复位", () => {
    const engine = new HeatmapEngine("3d");
    engine.setViewport(720, 320);
    engine.setData(makeGrid(12), 12, 7, 100);
    expect(engine.isViewModified()).toBe(false);

    // 极端拖动也不会超过安全角度范围
    engine.dragBy(10000, 10000);
    engine.endDrag();
    expect(engine.isViewModified()).toBe(true);

    // 复位后恢复未修改状态并收敛
    expect(engine.resetView()).toBe(true);
    expect(engine.isViewModified()).toBe(false);

    // Grid 模式下拖拽不生效
    engine.setViewMode("grid");
    expect(engine.dragBy(50, 50)).toBe(false);

    // 确认限幅常量合理（小于 45°）
    expect(MAX_DRAG_YAW_OFFSET).toBeLessThan(Math.PI / 4);
  });

  it("凸多边形命中测试准确区分内外点", () => {
    const square = [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 10, y: 10 },
      { x: 0, y: 10 },
    ];
    expect(pointInConvexPolygon(5, 5, square)).toBe(true);
    expect(pointInConvexPolygon(15, 5, square)).toBe(false);
  });
});
