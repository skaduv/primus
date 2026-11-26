import { describe, expect, it, vi } from "vitest";
import {
  bigDotWeight,
  cellHash,
  chunkRevealDelayMs,
  computeHillHeight,
  createMurmurState,
  MURMUR_CONFIG,
  parseCssRgb,
  renderDotField,
  renderParticles,
  spawnGlyphParticles,
  stepMurmurState,
} from "./murmur-dots";

function mockCtx() {
  const grad = { addColorStop: vi.fn() };
  return {
    save: vi.fn(),
    restore: vi.fn(),
    translate: vi.fn(),
    scale: vi.fn(),
    beginPath: vi.fn(),
    arc: vi.fn(),
    fill: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    stroke: vi.fn(),
    createRadialGradient: vi.fn(() => grad),
    createLinearGradient: vi.fn(() => grad),
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    lineCap: "butt",
  } as unknown as CanvasRenderingContext2D;
}

describe("Murmur Dots 物理与渲染引擎", () => {
  it("格点哈希确定且落在 [0, 1)，大圆点权重平滑分布", () => {
    expect(cellHash(3, 4, 1)).toBe(cellHash(3, 4, 1));
    let lit = 0;
    for (let c = 0; c < 40; c++) {
      for (let r = 0; r < 10; r++) {
        const h = cellHash(c, r, 0);
        expect(h).toBeGreaterThanOrEqual(0);
        expect(h).toBeLessThan(1);
        const w = bigDotWeight(c, r, 1.25);
        expect(w).toBeGreaterThanOrEqual(0);
        expect(w).toBeLessThanOrEqual(1);
        if (w > 0) lit += 1;
      }
    }
    // 约 32% 的格点在任意时刻处于大圆点状态
    expect(lit).toBeGreaterThan(60);
    expect(lit).toBeLessThan(240);
  });

  it("录音启动时底部光丘平滑升起，音节突增激起涌浪，停止后缓缓回落归零", () => {
    const state = createMurmurState();
    // 启动 500ms：升起至完全显现
    for (let i = 0; i < 30; i++) {
      stepMurmurState(state, 0.02, { recording: true, stopping: false, rawLevel: 0.05 });
    }
    expect(state.presence).toBe(1);
    const quietH = computeHillHeight(0, state, false);
    const edgeH = computeHillHeight(0.9, state, false);
    expect(quietH).toBeGreaterThan(edgeH);

    // 突发音节高音量：能量抬升并产生音节涌浪
    for (let i = 0; i < 8; i++) {
      stepMurmurState(state, 0.02, { recording: true, stopping: false, rawLevel: 0.85 });
    }
    expect(state.swells.length).toBeGreaterThan(0);
    const loudH = computeHillHeight(0, state, false);
    expect(loudH).toBeGreaterThan(quietH * 1.4);

    // 停止后回落 800ms：presence 归零且高度归零
    for (let i = 0; i < 45; i++) {
      stepMurmurState(state, 0.02, { recording: false, stopping: false, rawLevel: 0 });
    }
    expect(state.presence).toBe(0);
    expect(computeHillHeight(0, state, false)).toBe(0);
  });

  it("底部点阵渲染在浅色与深色模式下正常绘制，深色模式绘制柔和底光", () => {
    const state = createMurmurState();
    for (let i = 0; i < 30; i++) {
      stepMurmurState(state, 0.02, { recording: true, stopping: false, rawLevel: 0.6 });
    }

    const lightCtx = mockCtx();
    renderDotField(
      lightCtx,
      520,
      128,
      state,
      { rgb: [29, 29, 31], dangerRgb: [215, 0, 21], dark: false },
      false,
    );
    expect(lightCtx.arc).toHaveBeenCalled();
    expect(lightCtx.createRadialGradient).not.toHaveBeenCalled();

    const darkCtx = mockCtx();
    renderDotField(
      darkCtx,
      520,
      128,
      state,
      { rgb: [245, 245, 247], dangerRgb: [255, 69, 58], dark: true },
      false,
    );
    expect(darkCtx.createRadialGradient).toHaveBeenCalledTimes(1);
    expect(darkCtx.arc).toHaveBeenCalled();
  });

  it("飞点粒子从山丘脊顶发射、受最大粒子上限保护、飞行中画尾迹并在寿命结束后自动清理", () => {
    const state = createMurmurState();
    state.presence = 1;
    state.energy = 0.6;

    const manyPoints = Array.from({ length: MURMUR_CONFIG.maxParticles + 80 }, (_, i) => ({
      x: i % 40,
      y: Math.floor(i / 40),
    }));
    spawnGlyphParticles(state, {
      points: manyPoints,
      rectX: 24,
      rectY: 20,
      rectWidth: 40,
      cardWidth: 500,
      cardHeight: 130,
      scrollTop: 0,
      nowMs: 1000,
      stopping: false,
    });
    expect(state.particles.length).toBeLessThanOrEqual(MURMUR_CONFIG.maxParticles);

    // 飞行中段：应绘制尾迹线条与光点
    const ctx = mockCtx();
    renderParticles(
      ctx,
      state,
      1260,
      0,
      { rgb: [29, 29, 31], dangerRgb: [215, 0, 21], dark: false },
      12,
    );
    expect(ctx.stroke).toHaveBeenCalled();
    expect(ctx.arc).toHaveBeenCalled();

    // 滚出可见区上方时不绘制
    const clippedCtx = mockCtx();
    renderParticles(
      clippedCtx,
      state,
      1650,
      200,
      { rgb: [29, 29, 31], dangerRgb: [215, 0, 21], dark: false },
      12,
    );
    expect(clippedCtx.arc).not.toHaveBeenCalled();

    // 超过总寿命后全部自动回收
    renderParticles(
      ctx,
      state,
      4000,
      0,
      { rgb: [29, 29, 31], dangerRgb: [215, 0, 21], dark: false },
      0,
    );
    expect(state.particles).toHaveLength(0);
  });

  it("解析 hex / rgb / rgba 颜色字符串，异常值返回回退色", () => {
    expect(parseCssRgb("#fff", [0, 0, 0])).toEqual([255, 255, 255]);
    expect(parseCssRgb("#1d1d1f", [0, 0, 0])).toEqual([29, 29, 31]);
    expect(parseCssRgb("rgb(10, 20, 30)", [0, 0, 0])).toEqual([10, 20, 30]);
    expect(parseCssRgb("rgba(255, 69, 58, 0.8)", [0, 0, 0])).toEqual([255, 69, 58]);
    expect(parseCssRgb("invalid", [1, 2, 3])).toEqual([1, 2, 3]);
    expect(chunkRevealDelayMs(4)).toBeGreaterThan(300);
  });
});
