import type { UsageHeatLevel, UsageHeatmapCell, UsageHeatmapColumnLabel } from "@primus/protocol";

// 纯数学与物理引擎（零 DOM / React 依赖）：
// - 正交等轴测 3D 投影与 Painter 深度排序
// - 阻尼谐振弹簧驱动（stiffness = 180, damping = 24）
// - 对角波浪 Stagger（2D 圆点 ↔ 3D 等轴测柱体无缝变形）
// - 逆 Painter 顺序精确多边形/圆点拾取、自由拖拽限幅复位与 Idle Sleep 收敛判定

export type HeatmapViewMode = "3d" | "grid";

export interface SpringConfig {
  stiffness: number;
  damping: number;
  precision?: number;
}

export interface SpringState {
  value: number;
  velocity: number;
}

export interface Point2D {
  x: number;
  y: number;
}

export interface RgbColor {
  r: number;
  g: number;
  b: number;
}

export interface HeatmapThemePalette {
  /** 6 阶热力色（0..5） */
  levels: readonly [RgbColor, RgbColor, RgbColor, RgbColor, RgbColor, RgbColor];
  /** 未来占位日期颜色 */
  future: RgbColor;
  /** 柔和接触阴影色 */
  shadowColor: string;
  /** 顶面微高光描边 */
  topHighlight: string;
  /** 悬浮时顶面提亮描边 */
  hoverHighlight: string;
  /** 深色模式下侧面阴影强度稍强，保证暖橘红柱体立体层次 */
  isDark: boolean;
}

export interface EngineCamera {
  yaw: number;
  tilt: number;
  scale: number;
  originX: number;
  originY: number;
}

export interface ProjectedCellRender {
  index: number;
  col: number;
  row: number;
  cell: UsageHeatmapCell;
  /** 相机深度（Painter 升序绘制：值越小越远，越先绘制） */
  depth: number;
  /** 0 = 纯 2D 圆点，1 = 完整 3D 柱体 */
  morph: number;
  /** 当前柱体高度（世界单位，含悬浮抬升） */
  height: number;
  /** 2D 网格模式下圆点中心屏幕坐标 */
  centerScreen: Point2D;
  /** 2D 模式下圆点半径（px） */
  dotRadius: number;
  /** 顶面圆角比例（0 = 方角，1 = 完整圆） */
  cornerRoundness: number;
  /** 顶面四顶点（顺时针屏幕坐标） */
  topQuad: [Point2D, Point2D, Point2D, Point2D];
  /** 底部接触阴影四顶点（屏幕坐标） */
  shadowQuad: [Point2D, Point2D, Point2D, Point2D];
  /** 接触阴影不透明度 */
  shadowAlpha: number;
  /** 最多两个可见竖直侧面（左侧受光面 / 右侧背光面） */
  sideFaces: {
    quad: [Point2D, Point2D, Point2D, Point2D];
    shade: "left" | "right";
  }[];
  /** 混合色（已叠加悬浮提亮与非悬浮轻度降饱和） */
  topColor: string;
  leftColor: string;
  rightColor: string;
  /** 当前悬浮程度 0..1 */
  hoverAmount: number;
  /** 柱顶中心屏幕坐标（用于 Tooltip 锚点） */
  topCenterScreen: Point2D;
}

export interface EngineAxisAnchor {
  label: string;
  x: number;
  y: number;
}

export interface EngineFrameSnapshot {
  /** 按 Painter 深度从小到大排序的可渲染单元格列表 */
  sortedCells: ProjectedCellRender[];
  /** 2D 坐标标签透明度 0..1 */
  axisOpacity: number;
  /** 2D 左侧行刻度锚点（按粒度动态输出：日期 / 4小时段 / 星期） */
  rowAnchors: EngineAxisAnchor[];
  /** 2D 顶部列刻度锚点（按粒度动态输出：小时 / 日期 / 月份） */
  columnAnchors: EngineAxisAnchor[];
  /** 悬浮提示框平滑跟随后的屏幕坐标 */
  tooltipPos: Point2D | null;
  /** 当前命中的单元格索引；无悬浮时为 null */
  hoveredIndex: number | null;
  /** 是否处于可显示 Reset view 的自定义拖拽视角 */
  isViewModified: boolean;
  /** 当前视觉是否已完全静止（true 时可停止 rAF 进入 Idle Sleep） */
  settled: boolean;
}

export const DEFAULT_SPRING: SpringConfig = {
  stiffness: 180,
  damping: 24,
  precision: 0.001,
};

export const HOVER_SPRING: SpringConfig = {
  stiffness: 260,
  damping: 26,
  precision: 0.002,
};

/** 3D 默认等轴测视角（弧度）：偏航约 -34°，俯仰倾角约 54° */
export const DEFAULT_3D_YAW = -0.6;
export const DEFAULT_3D_TILT = 0.94;

/** 自由拖拽视角安全限幅（防止翻转或倒置） */
export const MAX_DRAG_YAW_OFFSET = 0.52;
export const MIN_DRAG_TILT_OFFSET = -0.28;
export const MAX_DRAG_TILT_OFFSET = 0.22;

/** 网格世界空间常数 */
const CELL_PITCH = 1.0;
const BAR_HALF_SIZE = 0.36;
const MAX_BAR_HEIGHT = 3.2;
const MIN_ACTIVE_HEIGHT = 0.22;
const FLAT_BASE_HEIGHT = 0.05;
const HOVER_LIFT_PX = 5.5;
const MAX_STEP_DT = 1 / 120;

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export function parseHexColor(hex: string): RgbColor {
  const clean = hex.trim().replace(/^#/, "");
  if (clean.length === 3) {
    const c0 = clean.charAt(0);
    const c1 = clean.charAt(1);
    const c2 = clean.charAt(2);
    const r = Number.parseInt(c0 + c0, 16) || 0;
    const g = Number.parseInt(c1 + c1, 16) || 0;
    const b = Number.parseInt(c2 + c2, 16) || 0;
    return { r, g, b };
  }
  const r = Number.parseInt(clean.slice(0, 2), 16) || 0;
  const g = Number.parseInt(clean.slice(2, 4), 16) || 0;
  const b = Number.parseInt(clean.slice(4, 6), 16) || 0;
  return { r, g, b };
}

export function rgbToCss(color: RgbColor, alpha = 1): string {
  const r = Math.round(clamp(color.r, 0, 255));
  const g = Math.round(clamp(color.g, 0, 255));
  const b = Math.round(clamp(color.b, 0, 255));
  return alpha >= 0.999 ? `rgb(${r} ${g} ${b})` : `rgb(${r} ${g} ${b} / ${alpha.toFixed(3)})`;
}

export function shadeColor(color: RgbColor, factor: number): RgbColor {
  if (factor >= 0) {
    return {
      r: color.r + (255 - color.r) * factor,
      g: color.g + (255 - color.g) * factor,
      b: color.b + (255 - color.b) * factor,
    };
  }
  const scale = 1 + factor;
  return {
    r: color.r * scale,
    g: color.g * scale,
    b: color.b * scale,
  };
}

/** 轻度降饱和（悬停某根柱体时，非目标柱体柔和退让） */
export function desaturateColor(color: RgbColor, amount: number, isDark: boolean): RgbColor {
  const lum = 0.299 * color.r + 0.587 * color.g + 0.114 * color.b;
  const targetLum = isDark ? lum * 0.84 : lum * 0.95 + 12;
  return {
    r: lerp(color.r, targetLum, amount),
    g: lerp(color.g, targetLum, amount),
    b: lerp(color.b, targetLum, amount),
  };
}

/**
 * 阻尼谐振弹簧单步推进（半隐式欧拉 + 子步细分，确保高刷屏与掉帧场景下数值绝对稳定）。
 * 返回 `true` 表示仍在运动，`false` 表示已收敛静止。
 */
export function stepSpring(
  state: SpringState,
  target: number,
  dt: number,
  config: SpringConfig = DEFAULT_SPRING,
): boolean {
  const precision = config.precision ?? 0.001;
  const safeDt = clamp(dt, 0, 0.05);
  if (safeDt === 0) {
    return Math.abs(state.value - target) >= precision || Math.abs(state.velocity) >= precision;
  }

  let remaining = safeDt;
  while (remaining > 0) {
    const h = Math.min(remaining, MAX_STEP_DT);
    const displacement = state.value - target;
    const accel = -config.stiffness * displacement - config.damping * state.velocity;
    state.velocity += accel * h;
    state.value += state.velocity * h;
    remaining -= h;
  }

  if (Math.abs(state.value - target) < precision && Math.abs(state.velocity) < precision) {
    state.value = target;
    state.velocity = 0;
    return false;
  }
  return true;
}

/** 正交 3D 投影：无透视畸变，返回屏幕坐标 `(x, y)` 与相机深度 `depth`（越大越靠近观察者） */
export function projectOrtho(
  x: number,
  y: number,
  z: number,
  camera: EngineCamera,
): { x: number; y: number; depth: number } {
  const cosY = Math.cos(camera.yaw);
  const sinY = Math.sin(camera.yaw);
  const cosT = Math.cos(camera.tilt);
  const sinT = Math.sin(camera.tilt);

  const rx = x * cosY - y * sinY;
  const ry = x * sinY + y * cosY;

  const screenX = camera.originX + rx * camera.scale;
  const screenY = camera.originY + (ry * cosT - z * sinT) * camera.scale;
  const depth = ry * sinT + z * cosT;
  return { x: screenX, y: screenY, depth };
}

/** 2D 凸多边形精确点包含测试（用于逆 Painter 顺序 3D 柱体精准拾取） */
export function pointInConvexPolygon(px: number, py: number, quad: readonly Point2D[]): boolean {
  const n = quad.length;
  if (n < 3) return false;
  let sign = 0;
  for (let i = 0; i < n; i += 1) {
    const a = quad[i];
    const b = quad[(i + 1) % n];
    if (!a || !b) continue;
    const cross = (b.x - a.x) * (py - a.y) - (b.y - a.y) * (px - a.x);
    if (Math.abs(cross) < 1e-6) continue;
    const current = cross > 0 ? 1 : -1;
    if (sign === 0) sign = current;
    else if (sign !== current) return false;
  }
  return sign !== 0;
}

export function createLightPalette(
  hexLevels: readonly [string, string, string, string, string, string],
): HeatmapThemePalette {
  return {
    levels: [
      parseHexColor(hexLevels[0]),
      parseHexColor(hexLevels[1]),
      parseHexColor(hexLevels[2]),
      parseHexColor(hexLevels[3]),
      parseHexColor(hexLevels[4]),
      parseHexColor(hexLevels[5]),
    ],
    future: parseHexColor("#F7F5F3"),
    shadowColor: "rgb(45 24 14 / 0.14)",
    topHighlight: "rgb(255 255 255 / 0.42)",
    hoverHighlight: "rgb(255 255 255 / 0.82)",
    isDark: false,
  };
}

export function createDarkPalette(
  hexLevels: readonly [string, string, string, string, string, string],
): HeatmapThemePalette {
  return {
    levels: [
      parseHexColor(hexLevels[0]),
      parseHexColor(hexLevels[1]),
      parseHexColor(hexLevels[2]),
      parseHexColor(hexLevels[3]),
      parseHexColor(hexLevels[4]),
      parseHexColor(hexLevels[5]),
    ],
    future: parseHexColor("#1D1B1A"),
    shadowColor: "rgb(0 0 0 / 0.36)",
    topHighlight: "rgb(255 255 255 / 0.22)",
    hoverHighlight: "rgb(255 255 255 / 0.62)",
    isDark: true,
  };
}

/** 默认 Light / Dark 6 阶暖橘红热力色阶 */
export const DEFAULT_LIGHT_HEX: readonly [string, string, string, string, string, string] = [
  "#F2F0ED",
  "#FFE4D6",
  "#FFC2A3",
  "#FF9666",
  "#FF6B35",
  "#F04416",
];

export const DEFAULT_DARK_HEX: readonly [string, string, string, string, string, string] = [
  "#262422",
  "#4A2619",
  "#7B341C",
  "#B5471D",
  "#E55B24",
  "#FF6B35",
];

interface CellAnimState {
  height: SpringState;
  morph: SpringState;
  hover: SpringState;
  colorR: number;
  colorG: number;
  colorB: number;
  targetHeight: number;
  targetColor: RgbColor;
  /** 对角波浪交错延时剩余秒数 */
  delayRemaining: number;
}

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

export class HeatmapEngine {
  private cells: UsageHeatmapCell[] = [];
  private anims: CellAnimState[] = [];
  private cols = 1;
  private rows = 7;
  private rowLabels: string[] = [];
  private columnLabels: UsageHeatmapColumnLabel[] = [];
  private maxValue = 0;

  private mode: HeatmapViewMode = "3d";
  private reducedMotion = false;
  private palette: HeatmapThemePalette = createLightPalette(DEFAULT_LIGHT_HEX);

  private width = 640;
  private height = 320;

  // 全局相机与变形弹簧
  private globalMorph: SpringState = { value: 1, velocity: 0 };
  private yawSpring: SpringState = { value: DEFAULT_3D_YAW, velocity: 0 };
  private tiltSpring: SpringState = { value: DEFAULT_3D_TILT, velocity: 0 };

  // 自由拖拽目标偏移
  private targetDragYaw = 0;
  private targetDragTilt = 0;
  private dragging = false;

  // 悬浮与全局降饱和动画
  private hoveredIndex: number | null = null;
  private focusDim: SpringState = { value: 0, velocity: 0 };
  private tooltipPos: Point2D | null = null;
  private lastSorted: ProjectedCellRender[] = [];

  constructor(initialMode: HeatmapViewMode = "3d") {
    this.mode = initialMode;
    const is3d = initialMode === "3d";
    this.globalMorph = { value: is3d ? 1 : 0, velocity: 0 };
    this.yawSpring = { value: is3d ? DEFAULT_3D_YAW : 0, velocity: 0 };
    this.tiltSpring = { value: is3d ? DEFAULT_3D_TILT : 0, velocity: 0 };
  }

  setViewport(width: number, height: number): void {
    this.width = Math.max(120, width);
    this.height = Math.max(120, height);
  }

  setPalette(palette: HeatmapThemePalette, snap = false): void {
    this.palette = palette;
    for (let i = 0; i < this.cells.length; i += 1) {
      const cell = this.cells[i];
      const anim = this.anims[i];
      if (!cell || !anim) continue;
      anim.targetColor = this.colorForCell(cell);
      if (snap || this.reducedMotion) {
        anim.colorR = anim.targetColor.r;
        anim.colorG = anim.targetColor.g;
        anim.colorB = anim.targetColor.b;
      }
    }
  }

  setReducedMotion(reduced: boolean): void {
    this.reducedMotion = reduced;
    if (reduced) {
      this.snapToTargets();
    }
  }

  setViewMode(mode: HeatmapViewMode): void {
    if (this.mode === mode) return;
    this.mode = mode;
    const entering3d = mode === "3d";
    const maxDiag = Math.max(1, this.cols - 1 + (this.rows - 1));

    for (let i = 0; i < this.anims.length; i += 1) {
      const anim = this.anims[i];
      if (!anim) continue;
      const col = Math.floor(i / this.rows);
      const row = i % this.rows;
      const diag = (col + row) / maxDiag;
      // Grid → 3D 从左上到右下波浪升起；3D → Grid 从右下到左上顺势回落
      anim.delayRemaining = this.reducedMotion ? 0 : entering3d ? diag * 0.24 : (1 - diag) * 0.16;
    }

    if (this.reducedMotion) {
      this.snapToTargets();
    }
  }

  getViewMode(): HeatmapViewMode {
    return this.mode;
  }

  setData(
    cells: readonly UsageHeatmapCell[],
    columns: number,
    rows: number,
    maxValue: number,
    rowLabels: readonly string[] = [],
    columnLabels: readonly UsageHeatmapColumnLabel[] = [],
  ): void {
    const safeCols = Math.max(1, columns);
    const safeRows = Math.max(1, rows);
    const prevCount = this.cells.length;
    const sameGrid =
      prevCount === cells.length &&
      this.cols === safeCols &&
      this.rows === safeRows &&
      prevCount > 0 &&
      this.cells[0]?.date === cells[0]?.date &&
      this.cells[0]?.slotLabel === cells[0]?.slotLabel;
    this.cells = cells.slice();
    this.cols = safeCols;
    this.rows = safeRows;
    this.rowLabels = rowLabels.slice();
    this.columnLabels = columnLabels.slice();
    this.maxValue = Math.max(0, maxValue);

    const is3d = this.mode === "3d";
    const maxDiag = Math.max(1, this.cols - 1 + (this.rows - 1));

    if (sameGrid) {
      // 同一网格刷新时，柱高与色阶由当前状态平滑过渡。
      for (let i = 0; i < cells.length; i += 1) {
        const cell = cells[i];
        const anim = this.anims[i];
        if (!cell || !anim) continue;
        anim.targetHeight = this.computeTargetHeight(cell);
        anim.targetColor = this.colorForCell(cell);
        anim.delayRemaining = 0;
        if (this.reducedMotion) {
          anim.height.value = anim.targetHeight;
          anim.height.velocity = 0;
          anim.colorR = anim.targetColor.r;
          anim.colorG = anim.targetColor.g;
          anim.colorB = anim.targetColor.b;
        }
      }
      return;
    }

    // 首次加载或切换网格范围：带克制的对角波浪入场
    this.hoveredIndex = null;
    this.tooltipPos = null;
    this.anims = cells.map((cell, index) => {
      const targetHeight = this.computeTargetHeight(cell);
      const targetColor = this.colorForCell(cell);
      const col = Math.floor(index / this.rows);
      const row = index % this.rows;
      const diag = (col + row) / maxDiag;
      const startHeight = this.reducedMotion || !is3d ? targetHeight : FLAT_BASE_HEIGHT;
      return {
        height: { value: startHeight, velocity: 0 },
        morph: { value: is3d ? 1 : 0, velocity: 0 },
        hover: { value: 0, velocity: 0 },
        colorR: targetColor.r,
        colorG: targetColor.g,
        colorB: targetColor.b,
        targetHeight,
        targetColor,
        delayRemaining: this.reducedMotion || !is3d ? 0 : diag * 0.2,
      };
    });
  }

  /** 3D 模式下鼠标左键拖拽自由旋转视角（Grid 模式忽略） */
  dragBy(deltaX: number, deltaY: number): boolean {
    if (this.mode !== "3d") return false;
    this.dragging = true;
    this.targetDragYaw = clamp(
      this.targetDragYaw + deltaX * 0.0065,
      -MAX_DRAG_YAW_OFFSET,
      MAX_DRAG_YAW_OFFSET,
    );
    this.targetDragTilt = clamp(
      this.targetDragTilt + deltaY * 0.0055,
      MIN_DRAG_TILT_OFFSET,
      MAX_DRAG_TILT_OFFSET,
    );
    if (this.reducedMotion) {
      this.yawSpring.value = DEFAULT_3D_YAW + this.targetDragYaw;
      this.tiltSpring.value = DEFAULT_3D_TILT + this.targetDragTilt;
    }
    return true;
  }

  endDrag(): void {
    this.dragging = false;
  }

  isViewModified(): boolean {
    return Math.abs(this.targetDragYaw) > 0.01 || Math.abs(this.targetDragTilt) > 0.01;
  }

  /** 双击画布或点击 Reset view 时弹簧复位视角 */
  resetView(): boolean {
    if (!this.isViewModified()) return false;
    this.targetDragYaw = 0;
    this.targetDragTilt = 0;
    if (this.reducedMotion) {
      this.yawSpring.value = this.mode === "3d" ? DEFAULT_3D_YAW : 0;
      this.yawSpring.velocity = 0;
      this.tiltSpring.value = this.mode === "3d" ? DEFAULT_3D_TILT : 0;
      this.tiltSpring.velocity = 0;
    }
    return true;
  }

  setHoveredIndex(index: number | null): boolean {
    if (index === this.hoveredIndex) return false;
    this.hoveredIndex = index;
    if (index === null) {
      this.tooltipPos = null;
    }
    return true;
  }

  getHoveredIndex(): number | null {
    return this.hoveredIndex;
  }

  /** 按逆 Painter 顺序（从最前柱体往后）精确拾取鼠标命中单元 */
  hitTest(px: number, py: number): number | null {
    const sorted = this.lastSorted;
    const flatMode = this.globalMorph.value < 0.12;
    for (let i = sorted.length - 1; i >= 0; i -= 1) {
      const item = sorted[i];
      if (!item || item.cell.outsideRange) continue;
      if (flatMode) {
        const dx = px - item.centerScreen.x;
        const dy = py - item.centerScreen.y;
        const hitR = Math.max(item.dotRadius * 1.45, 7);
        if (dx * dx + dy * dy <= hitR * hitR) {
          return item.index;
        }
      } else {
        if (pointInConvexPolygon(px, py, item.topQuad)) {
          return item.index;
        }
        for (const face of item.sideFaces) {
          if (pointInConvexPolygon(px, py, face.quad)) {
            return item.index;
          }
        }
      }
    }
    return null;
  }

  /**
   * 推进物理模拟并计算本帧完整渲染快照。
   * 当返回结果的 `settled === true` 时，外部可安全停止 `requestAnimationFrame`（Idle Sleep）。
   */
  step(dt: number): EngineFrameSnapshot {
    const safeDt = this.reducedMotion ? 0 : clamp(dt, 0, 0.05);
    const is3d = this.mode === "3d";
    const targetGlobalMorph = is3d ? 1 : 0;
    const targetYaw = is3d ? DEFAULT_3D_YAW + this.targetDragYaw : 0;
    const targetTilt = is3d ? DEFAULT_3D_TILT + this.targetDragTilt : 0;

    let moving = false;

    if (this.reducedMotion) {
      this.snapToTargets();
    } else {
      const camConfig: SpringConfig = this.dragging
        ? { stiffness: 360, damping: 32, precision: 0.0005 }
        : { ...DEFAULT_SPRING, precision: 0.0005 };
      moving = stepSpring(this.globalMorph, targetGlobalMorph, safeDt, DEFAULT_SPRING) || moving;
      moving = stepSpring(this.yawSpring, targetYaw, safeDt, camConfig) || moving;
      moving = stepSpring(this.tiltSpring, targetTilt, safeDt, camConfig) || moving;

      const targetDim = this.hoveredIndex !== null ? 1 : 0;
      moving = stepSpring(this.focusDim, targetDim, safeDt, HOVER_SPRING) || moving;

      const colorLerp = 1 - Math.exp(-safeDt * 12);

      for (let i = 0; i < this.anims.length; i += 1) {
        const anim = this.anims[i];
        if (!anim) continue;
        if (anim.delayRemaining > 0) {
          anim.delayRemaining = Math.max(0, anim.delayRemaining - safeDt);
          moving = true;
        } else {
          const cellTargetMorph = is3d ? 1 : 0;
          const cellTargetH = is3d ? anim.targetHeight : FLAT_BASE_HEIGHT;
          moving = stepSpring(anim.morph, cellTargetMorph, safeDt, DEFAULT_SPRING) || moving;
          moving = stepSpring(anim.height, cellTargetH, safeDt, DEFAULT_SPRING) || moving;
        }

        const hoverTarget = this.hoveredIndex === i ? 1 : 0;
        moving = stepSpring(anim.hover, hoverTarget, safeDt, HOVER_SPRING) || moving;

        const dr = anim.targetColor.r - anim.colorR;
        const dg = anim.targetColor.g - anim.colorG;
        const db = anim.targetColor.b - anim.colorB;
        if (Math.abs(dr) > 0.35 || Math.abs(dg) > 0.35 || Math.abs(db) > 0.35) {
          anim.colorR += dr * colorLerp;
          anim.colorG += dg * colorLerp;
          anim.colorB += db * colorLerp;
          moving = true;
        } else {
          anim.colorR = anim.targetColor.r;
          anim.colorG = anim.targetColor.g;
          anim.colorB = anim.targetColor.b;
        }
      }
    }

    const camera = this.computeCamera();
    const liftWorld =
      HOVER_LIFT_PX /
      Math.max(10, camera.scale * Math.max(0.45, Math.sin(Math.max(0.4, camera.tilt))));
    const cosY = Math.cos(camera.yaw);
    const sinY = Math.sin(camera.yaw);
    const sinT = Math.sin(camera.tilt);

    // 根据相机视线向量解析哪些侧面朝向观察者（任意拖拽角度下均精确无闪烁）
    const viewX = sinY * sinT;
    const viewY = cosY * sinT;
    const showPosX = viewX > 0.001;
    const showNegX = viewX < -0.001;
    const showPosY = viewY > 0.001;
    const showNegY = viewY < -0.001;

    const halfGridX = ((this.cols - 1) * CELL_PITCH) / 2;
    const halfGridY = ((this.rows - 1) * CELL_PITCH) / 2;
    const dotRadius = clamp(camera.scale * 0.32, 3.2, 11);

    const rendered: ProjectedCellRender[] = [];
    let hoveredTargetPos: Point2D | null = null;

    for (let i = 0; i < this.cells.length; i += 1) {
      const cell = this.cells[i];
      const anim = this.anims[i];
      if (!cell || !anim) continue;
      const col = Math.floor(i / this.rows);
      const row = i % this.rows;
      const cx = col * CELL_PITCH - halfGridX;
      const cy = row * CELL_PITCH - halfGridY;

      const m = clamp(anim.morph.value, 0, 1);
      const hoverAmount = clamp(anim.hover.value, 0, 1);
      const rawHeight = Math.max(0, anim.height.value);
      const effectiveHeight =
        m > 0.015
          ? Math.max(FLAT_BASE_HEIGHT, rawHeight * m) +
            (cell.outsideRange ? 0 : hoverAmount * liftWorld * m)
          : 0;

      // 方形柱顶 ↔ 2D 圆形点阵无缝几何变形：接近平面时圆角比例从 0.14 平滑过渡至 1.0
      const cornerRoundness = clamp(1 - m * 1.15, 0.12, 1);

      const x0 = cx - BAR_HALF_SIZE;
      const x1 = cx + BAR_HALF_SIZE;
      const y0 = cy - BAR_HALF_SIZE;
      const y1 = cy + BAR_HALF_SIZE;

      const bTL = projectOrtho(x0, y0, 0, camera);
      const bTR = projectOrtho(x1, y0, 0, camera);
      const bBR = projectOrtho(x1, y1, 0, camera);
      const bBL = projectOrtho(x0, y1, 0, camera);

      const tTL = projectOrtho(x0, y0, effectiveHeight, camera);
      const tTR = projectOrtho(x1, y0, effectiveHeight, camera);
      const tBR = projectOrtho(x1, y1, effectiveHeight, camera);
      const tBL = projectOrtho(x0, y1, effectiveHeight, camera);

      const centerScreen = projectOrtho(cx, cy, 0, camera);
      const topCenterScreen = projectOrtho(cx, cy, effectiveHeight, camera);

      // 接触阴影（Ambient Occlusion）：紧贴底部并朝右下方轻微偏移，随高度和 3D 变形渐显
      const shadowShift = 0.07 + Math.min(0.18, effectiveHeight * 0.045);
      const sPad = BAR_HALF_SIZE + 0.05;
      const shadowQuad: [Point2D, Point2D, Point2D, Point2D] = [
        projectOrtho(cx - sPad + shadowShift, cy - sPad + shadowShift, 0, camera),
        projectOrtho(cx + sPad + shadowShift, cy - sPad + shadowShift, 0, camera),
        projectOrtho(cx + sPad + shadowShift, cy + sPad + shadowShift, 0, camera),
        projectOrtho(cx - sPad + shadowShift, cy + sPad + shadowShift, 0, camera),
      ];
      const shadowAlpha =
        cell.outsideRange || effectiveHeight <= FLAT_BASE_HEIGHT + 0.02
          ? 0
          : clamp(m * (0.35 + (effectiveHeight / MAX_BAR_HEIGHT) * 0.65), 0, 1);

      const sideFaces: ProjectedCellRender["sideFaces"] = [];
      if (effectiveHeight > 0.01 && m > 0.02) {
        if (showNegX) {
          sideFaces.push({ quad: [tTL, tBL, bBL, bTL], shade: "left" });
        }
        if (showPosX) {
          sideFaces.push({ quad: [tTR, tBR, bBR, bTR], shade: "right" });
        }
        if (showPosY) {
          sideFaces.push({
            quad: [tBL, tBR, bBR, bBL],
            shade: viewX >= 0 ? "left" : "right",
          });
        }
        if (showNegY) {
          sideFaces.push({
            quad: [tTL, tTR, bTR, bTL],
            shade: viewX <= 0 ? "left" : "right",
          });
        }
      }

      let baseRgb: RgbColor = { r: anim.colorR, g: anim.colorG, b: anim.colorB };
      // 非悬浮柱体在有悬停目标时柔和降饱和退让
      const dimStrength =
        this.focusDim.value * (1 - hoverAmount) * (cell.outsideRange ? 0.15 : 0.42);
      if (dimStrength > 0.005) {
        baseRgb = desaturateColor(baseRgb, dimStrength, this.palette.isDark);
      }
      // 悬浮柱体轻微提亮
      const brighten = hoverAmount * (this.palette.isDark ? 0.14 : 0.12);
      const topRgb = brighten > 0.001 ? shadeColor(baseRgb, brighten) : baseRgb;
      const leftRgb = shadeColor(topRgb, this.palette.isDark ? -0.18 : -0.11);
      const rightRgb = shadeColor(topRgb, this.palette.isDark ? -0.34 : -0.22);

      if (this.hoveredIndex === i) {
        hoveredTargetPos = { x: topCenterScreen.x, y: topCenterScreen.y };
      }

      rendered.push({
        index: i,
        col,
        row,
        cell,
        depth: centerScreen.depth,
        morph: m,
        height: effectiveHeight,
        centerScreen: { x: centerScreen.x, y: centerScreen.y },
        dotRadius: dotRadius * (1 + hoverAmount * 0.16),
        cornerRoundness,
        topQuad: [
          { x: tTL.x, y: tTL.y },
          { x: tTR.x, y: tTR.y },
          { x: tBR.x, y: tBR.y },
          { x: tBL.x, y: tBL.y },
        ],
        shadowQuad,
        shadowAlpha,
        sideFaces,
        topColor: rgbToCss(topRgb),
        leftColor: rgbToCss(leftRgb),
        rightColor: rgbToCss(rightRgb),
        hoverAmount,
        topCenterScreen: { x: topCenterScreen.x, y: topCenterScreen.y },
      });
    }

    // 严格按相机深度从小到大执行 Painter 排序，杜绝任何遮挡闪烁
    rendered.sort((a, b) => a.depth - b.depth || a.col - b.col || a.row - b.row);
    this.lastSorted = rendered;

    // Tooltip 锚点位置 Lerp 平滑跟随
    if (hoveredTargetPos) {
      if (!this.tooltipPos || this.reducedMotion) {
        this.tooltipPos = { ...hoveredTargetPos };
      } else {
        const follow = 1 - Math.exp(-safeDt * 18);
        const dx = hoveredTargetPos.x - this.tooltipPos.x;
        const dy = hoveredTargetPos.y - this.tooltipPos.y;
        if (Math.abs(dx) > 0.25 || Math.abs(dy) > 0.25) {
          this.tooltipPos = {
            x: this.tooltipPos.x + dx * follow,
            y: this.tooltipPos.y + dy * follow,
          };
          moving = true;
        } else {
          this.tooltipPos = { ...hoveredTargetPos };
        }
      }
    } else {
      this.tooltipPos = null;
    }

    // 2D 模式下坐标刻度锚点（随 1 - globalMorph 平滑淡入淡出）
    const axisOpacity = clamp(1 - this.globalMorph.value * 1.45, 0, 1);
    const rowAnchors: EngineAxisAnchor[] = [];
    for (let r = 0; r < this.rows; r += 1) {
      const label = this.rowLabels[r] ?? "";
      if (!label) continue;
      const p = projectOrtho(-halfGridX - 0.82, r * CELL_PITCH - halfGridY, 0, camera);
      rowAnchors.push({ label, x: p.x, y: p.y });
    }

    const columnAnchors: EngineAxisAnchor[] = [];
    let lastLabelX = -Infinity;
    if (this.columnLabels.length > 0) {
      for (const item of this.columnLabels) {
        if (item.col < 0 || item.col >= this.cols || !item.label) continue;
        const p = projectOrtho(item.col * CELL_PITCH - halfGridX, -halfGridY - 0.85, 0, camera);
        if (p.x - lastLabelX < 34) continue;
        lastLabelX = p.x;
        columnAnchors.push({ label: item.label, x: p.x, y: p.y });
      }
    } else {
      let lastMonth = -1;
      for (let c = 0; c < this.cols; c += 1) {
        const firstCell = this.cells[c * this.rows];
        if (!firstCell) continue;
        const monthNum = Number.parseInt(firstCell.date.slice(5, 7), 10);
        if (!Number.isFinite(monthNum) || monthNum === lastMonth) continue;
        const p = projectOrtho(c * CELL_PITCH - halfGridX, -halfGridY - 0.85, 0, camera);
        if (p.x - lastLabelX < 28) continue;
        lastMonth = monthNum;
        lastLabelX = p.x;
        columnAnchors.push({
          label: SHORT_MONTHS[monthNum - 1] ?? `${monthNum}月`,
          x: p.x,
          y: p.y,
        });
      }
    }

    return {
      sortedCells: rendered,
      axisOpacity,
      rowAnchors,
      columnAnchors,
      tooltipPos: this.tooltipPos ? { ...this.tooltipPos } : null,
      hoveredIndex: this.hoveredIndex,
      isViewModified: this.isViewModified(),
      settled: !moving,
    };
  }

  private snapToTargets(): void {
    const is3d = this.mode === "3d";
    this.globalMorph.value = is3d ? 1 : 0;
    this.globalMorph.velocity = 0;
    this.yawSpring.value = is3d ? DEFAULT_3D_YAW + this.targetDragYaw : 0;
    this.yawSpring.velocity = 0;
    this.tiltSpring.value = is3d ? DEFAULT_3D_TILT + this.targetDragTilt : 0;
    this.tiltSpring.velocity = 0;
    this.focusDim.value = this.hoveredIndex !== null ? 1 : 0;
    this.focusDim.velocity = 0;

    for (let i = 0; i < this.anims.length; i += 1) {
      const anim = this.anims[i];
      if (!anim) continue;
      anim.delayRemaining = 0;
      anim.morph.value = is3d ? 1 : 0;
      anim.morph.velocity = 0;
      anim.height.value = is3d ? anim.targetHeight : FLAT_BASE_HEIGHT;
      anim.height.velocity = 0;
      anim.hover.value = this.hoveredIndex === i ? 1 : 0;
      anim.hover.velocity = 0;
      anim.colorR = anim.targetColor.r;
      anim.colorG = anim.targetColor.g;
      anim.colorB = anim.targetColor.b;
    }
  }

  private computeTargetHeight(cell: UsageHeatmapCell): number {
    if (cell.outsideRange || cell.total <= 0 || this.maxValue <= 0) {
      return FLAT_BASE_HEIGHT;
    }
    // 温和幂次映射：既突出峰值柱体气势，又让低活跃天在 3D 视角下保持清晰的微距厚度
    const norm = clamp(cell.total / this.maxValue, 0, 1) ** 0.78;
    return MIN_ACTIVE_HEIGHT + norm * (MAX_BAR_HEIGHT - MIN_ACTIVE_HEIGHT);
  }

  private colorForCell(cell: UsageHeatmapCell): RgbColor {
    if (cell.outsideRange) return this.palette.future;
    const level: UsageHeatLevel = cell.level;
    return this.palette.levels[level] ?? this.palette.levels[0];
  }

  /** 根据当前相机角度与画布尺寸自适应正交缩放与居中原点，2D 与 3D 均留白通透无裁切 */
  private computeCamera(): EngineCamera {
    const yaw = this.yawSpring.value;
    const tilt = this.tiltSpring.value;
    const cosY = Math.cos(yaw);
    const sinY = Math.sin(yaw);
    const cosT = Math.cos(tilt);
    const sinT = Math.sin(tilt);

    const halfX = ((this.cols - 1) * CELL_PITCH) / 2 + BAR_HALF_SIZE;
    const halfY = ((this.rows - 1) * CELL_PITCH) / 2 + BAR_HALF_SIZE;
    const morph = clamp(this.globalMorph.value, 0, 1);
    const maxZ = MAX_BAR_HEIGHT * morph + 0.25 * morph;

    const corners: [number, number, number][] = [
      [-halfX, -halfY, 0],
      [halfX, -halfY, 0],
      [halfX, halfY, 0],
      [-halfX, halfY, 0],
      [-halfX, -halfY, maxZ],
      [halfX, -halfY, maxZ],
      [halfX, halfY, maxZ],
      [-halfX, halfY, maxZ],
    ];

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const [x, y, z] of corners) {
      const rx = x * cosY - y * sinY;
      const ry = x * sinY + y * cosY;
      const sy = ry * cosT - z * sinT;
      if (rx < minX) minX = rx;
      if (rx > maxX) maxX = rx;
      if (sy < minY) minY = sy;
      if (sy > maxY) maxY = sy;
    }

    const spanX = Math.max(1, maxX - minX);
    const spanY = Math.max(1, maxY - minY);

    // 2D 模式按左侧标签宽度自适应呼吸边距（日期/时段较宽，单字星期更紧凑）；3D 模式四周对称留白
    const maxRowLabelLen = this.rowLabels.reduce((m, s) => Math.max(m, s.length), 0);
    const flatPadLeft = maxRowLabelLen > 2 ? 50 : 36;
    const padLeft = lerp(flatPadLeft, 22, morph);
    const padRight = 22;
    const padTop = lerp(30, 18, morph);
    const padBottom = lerp(16, 20, morph);

    const availW = Math.max(80, this.width - padLeft - padRight);
    const availH = Math.max(80, this.height - padTop - padBottom);
    const scale = Math.min(availW / spanX, availH / spanY);

    const originX = padLeft + availW / 2 - ((minX + maxX) / 2) * scale;
    const originY = padTop + availH / 2 - ((minY + maxY) / 2) * scale;

    return { yaw, tilt, scale, originX, originY };
  }
}
