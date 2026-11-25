// 语音转文字 Murmur Dots 引擎：纯 Canvas 2D + 数学模型（无第三方依赖）。
// 两部分协同工作：
// 1. 底部声波点阵山丘：按固定网格贴着输入框底边升起，随麦克风实时音量呼吸起伏，
//    内部交错排布动态明灭的大圆点、精细双微点与脊顶散点，深色模式下附带柔和光晕；
// 2. 飞点成字粒子：每当识别出新的文字片段，从当前山丘脊顶摘出光点，沿弧线拖尾飞向
//    新文字在输入框里的精确像素位置，先拼出点阵字形，再与真实排版平滑衔接。

export const MURMUR_CONFIG = {
  /** 底部点阵的网格步距（CSS px） */
  pitch: 5.6,
  /** 底部点阵相对输入框宽度的覆盖比例 */
  fxWidthRatio: 0.84,
  /** 说话时的最大山丘高度（px） */
  lensHeight: 48,
  /** 静默时的低矮呼吸高度（px） */
  lensRest: 13,
  /** 停止等待收尾时的柔和波高（px） */
  thinkHeight: 16,
  /** 内部单元格呈现大圆点的目标占比 */
  bigDotRatio: 0.32,
  /** 大圆点半径占网格步距的比例 */
  bigDotScale: 0.4,
  /** 微点半径（px） */
  microDotRadius: 0.72,
  /** 字形点阵采样步距（px） */
  letterDotStep: 1.9,
  /** 光点飞行时长（ms） */
  flightMs: 520,
  /** 同批字符从左到右的发射错开时长（ms） */
  staggerMs: 170,
  /** 弧线拱高（px） */
  arcHeight: 24,
  /** 拖尾长度系数 */
  trailFactor: 0.28,
  /** 落位后保持点阵字形的时长（ms） */
  dotHoldMs: 240,
  /** 真实文字开始淡入的时间占飞行+错开的比例 */
  revealAtRatio: 0.78,
  /** 真实文字淡入 / 落位光点消融时长（ms） */
  settleMs: 360,
  /** 录音启动时底部光丘升起时长（ms） */
  bootMs: 420,
  /** 录音结束时底部光丘回落时长（ms） */
  fallMs: 580,
  /** 同时在场的最大飞点上限，防止整段一次性返回时掉帧 */
  maxParticles: 420,
} as const;

/** 计算单批新文字对应的真实文字淡入延迟，使字形光点刚落位时文字接棒显现 */
export function chunkRevealDelayMs(charCount: number): number {
  const stagger = Math.min(MURMUR_CONFIG.staggerMs, Math.max(0, charCount - 1) * 28);
  return Math.round((MURMUR_CONFIG.flightMs + stagger * 0.55) * MURMUR_CONFIG.revealAtRatio);
}

export interface MurmurPalette {
  /** 主墨色 RGB（由 --color-fg 解析） */
  rgb: readonly [number, number, number];
  /** 错误闪烁 RGB（由 --color-danger 解析） */
  dangerRgb: readonly [number, number, number];
  /** 是否深色模式（深色模式开启柔和光晕） */
  dark: boolean;
}

export interface SyllableSwell {
  /** 中心在 [-1, 1] 归一化横坐标上的位置 */
  centerU: number;
  /** 水平缓慢漂移速度（u / 秒） */
  drift: number;
  /** 高斯半宽 */
  spread: number;
  /** 初始附加高度（px） */
  amplitude: number;
  /** 诞生时间（秒） */
  bornSec: number;
  /** 生命周期（秒） */
  lifeSec: number;
}

export interface GlyphPoint {
  x: number;
  y: number;
}

export interface DotParticle {
  /** 起点（输入框坐标系） */
  sx: number;
  sy: number;
  /** 二次贝塞尔控制点 */
  cx: number;
  cy: number;
  /** 终点（发射时刻的输入框坐标系） */
  tx: number;
  ty: number;
  /** 发射时镜像层的 scrollTop，用于滚动时动态修正落点纵坐标 */
  anchorScrollTop: number;
  /** 发射时刻（ms） */
  launchAt: number;
  flightMs: number;
  holdMs: number;
  fadeMs: number;
  launchRadius: number;
  landRadius: number;
}

export interface MurmurEngineState {
  /** 底部光丘显现进度（0 隐藏 → 1 完全升起） */
  presence: number;
  /** 快速响应音量（追随音节起音） */
  fastLevel: number;
  /** 慢速基线音量（用于检测音节突变） */
  slowLevel: number;
  /** 平滑后用于渲染山丘的音量能量 */
  energy: number;
  /** 累计运行时间（秒） */
  elapsedSec: number;
  /** 上一次产生音节涌浪的时间（秒） */
  lastSwellSec: number;
  /** 音节涌浪交替左右偏置的计数器 */
  swellSide: number;
  /** 活跃的音节涌浪列表 */
  swells: SyllableSwell[];
  /** 正在飞行/驻留/消融的字形光点 */
  particles: DotParticle[];
  /** 错误微闪强度（0–1，自动衰减） */
  errorFlash: number;
}

export function createMurmurState(): MurmurEngineState {
  return {
    presence: 0,
    fastLevel: 0,
    slowLevel: 0,
    energy: 0,
    elapsedSec: 0,
    lastSwellSec: -10,
    swellSide: 1,
    swells: [],
    particles: [],
    errorFlash: 0,
  };
}

export function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function easeOutCubic(t: number): number {
  const k = 1 - clamp(t, 0, 1);
  return 1 - k * k * k;
}

/** 确定性二维格点哈希（返回 0–1），避免依赖 Math.random 导致逐帧抖动 */
export function cellHash(col: number, row: number, salt = 0): number {
  let n = Math.imul(col + 374761393, 668265263) ^ Math.imul(row + 1274126177, 2246822519);
  n = Math.imul(n ^ (salt * 3266489917), 668265263);
  n ^= n >>> 15;
  return (n >>> 0) / 0x100000000;
}

/**
 * 计算格点 (col, row) 在时刻 timeSec 呈现“大圆点”的权重（0–1）：
 * 约 32% 的格点会周期性平滑膨胀成实心大圆点，再缓缓缩回微点，呈现呼吸流动感。
 */
export function bigDotWeight(col: number, row: number, timeSec: number): number {
  const phase = cellHash(col, row, 1) * Math.PI * 2;
  const speed = 1.35 + cellHash(col, row, 2) * 1.45;
  const wave = 0.5 + 0.5 * Math.sin(timeSec * speed + phase);
  const threshold = 1 - MURMUR_CONFIG.bigDotRatio;
  if (wave <= threshold) return 0;
  return smoothstep(threshold, Math.min(1, threshold + 0.2), wave);
}

/** 推进一帧物理状态：音量平滑、音节涌浪、显现/回落包络、错误微闪 */
export function stepMurmurState(
  state: MurmurEngineState,
  dtSec: number,
  opts: {
    recording: boolean;
    stopping: boolean;
    rawLevel: number;
  },
): void {
  const dt = clamp(dtSec, 0.001, 0.05);
  state.elapsedSec += dt;

  // 显现包络：录音开始时线性推进（渲染时用缓动曲线），停止后缓缓回落
  if (opts.recording) {
    state.presence = Math.min(1, state.presence + dt / (MURMUR_CONFIG.bootMs / 1000));
  } else {
    state.presence = Math.max(0, state.presence - dt / (MURMUR_CONFIG.fallMs / 1000));
  }

  // 音量平滑：收尾等待阶段回落到低能量；录音中快升缓降
  const target = opts.recording && !opts.stopping ? clamp(opts.rawLevel, 0, 1) : 0;
  const attack = 1 - Math.exp(-dt * 18);
  const release = 1 - Math.exp(-dt * 6.5);
  state.fastLevel += (target - state.fastLevel) * (target > state.fastLevel ? attack : release);
  state.slowLevel += (target - state.slowLevel) * (1 - Math.exp(-dt * 3.2));
  const targetEnergy = clamp(state.fastLevel ** 0.85 * 1.12, 0, 1);
  state.energy +=
    (targetEnergy - state.energy) * (targetEnergy > state.energy ? attack : release * 0.85);

  // 音节涌浪检测：快速音量高于慢速基线时在山丘中段激起一簇局部涌峰
  const onset = state.fastLevel - state.slowLevel;
  if (
    opts.recording &&
    !opts.stopping &&
    onset > 0.055 &&
    state.fastLevel > 0.14 &&
    state.elapsedSec - state.lastSwellSec > 0.13
  ) {
    state.lastSwellSec = state.elapsedSec;
    state.swellSide = -state.swellSide;
    const jitter =
      (cellHash(Math.floor(state.elapsedSec * 60), state.swells.length, 7) - 0.5) * 0.3;
    const centerU = clamp(state.swellSide * 0.16 + jitter, -0.38, 0.38);
    state.swells.push({
      centerU,
      drift: (centerU >= 0 ? 1 : -1) * 0.12,
      spread: 0.16 + 0.08 * clamp(onset * 3, 0, 1),
      amplitude: clamp(onset * 52, 7, 22),
      bornSec: state.elapsedSec,
      lifeSec: 0.54,
    });
    if (state.swells.length > 6) state.swells.shift();
  }

  // 清理已过期的音节涌浪
  if (state.swells.length > 0) {
    let write = 0;
    for (let i = 0; i < state.swells.length; i++) {
      const s = state.swells[i];
      if (s && state.elapsedSec - s.bornSec < s.lifeSec) {
        state.swells[write++] = s;
      }
    }
    state.swells.length = write;
  }

  if (state.errorFlash > 0) {
    state.errorFlash = Math.max(0, state.errorFlash - dt * 1.6);
  }
}

/** 计算归一化横坐标 u ∈ [-1, 1] 处的当前山丘高度（px） */
export function computeHillHeight(u: number, state: MurmurEngineState, stopping: boolean): number {
  const ease = easeOutCubic(state.presence);
  if (ease <= 0.001) return 0;

  const t = state.elapsedSec;
  // 双高斯轮廓：中央高耸聚拢，两侧留出低矮纤细的微点长尾
  const core = Math.exp(-((u / 0.29) ** 2));
  const apron = Math.exp(-((u / 0.68) ** 2));
  const envelope = 0.78 * core + 0.22 * apron;

  // 多频行波：让山脊线如呼吸般持续起伏，而非静态三角缩放
  const waveSpeed = stopping ? 0.65 : 1;
  const wave =
    0.55 * Math.sin(u * 5.2 - t * 2.5 * waveSpeed) +
    0.3 * Math.sin(u * 9.1 + t * 1.85 * waveSpeed) +
    0.15 * Math.cos(u * 14.0 - t * 3.4 * waveSpeed);

  const rest = stopping ? MURMUR_CONFIG.thinkHeight : MURMUR_CONFIG.lensRest;
  const peak = rest + (MURMUR_CONFIG.lensHeight - rest) * state.energy;
  const crestFactor = stopping ? 0.22 : 0.24 + state.energy * 0.14;
  let h = peak * envelope * (1 + crestFactor * wave);

  // 叠加音节涌浪
  for (let i = 0; i < state.swells.length; i++) {
    const s = state.swells[i];
    if (!s) continue;
    const age = (t - s.bornSec) / s.lifeSec;
    if (age < 0 || age >= 1) continue;
    const pulse = Math.sin(age * Math.PI) * (1 - age * 0.35);
    const cu = s.centerU + s.drift * (t - s.bornSec);
    const du = (u - cu) / s.spread;
    h += s.amplitude * pulse * Math.exp(-(du * du));
  }

  return Math.max(0, h * ease);
}

/** 根据容器宽高计算点阵有效水平区间（中心略偏左，自然让开右下角停止键） */
export function dotFieldBounds(width: number): { left: number; right: number; center: number } {
  const span = Math.max(80, Math.min(width - 28, width * MURMUR_CONFIG.fxWidthRatio));
  const center = width * 0.48;
  const left = Math.max(12, center - span / 2);
  const right = Math.min(width - 12, left + span);
  return { left, right, center: (left + right) / 2 };
}

function rgba(rgb: readonly [number, number, number], alpha: number): string {
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${clamp(alpha, 0, 1).toFixed(3)})`;
}

function blendRgb(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  t: number,
): readonly [number, number, number] {
  if (t <= 0.001) return a;
  return [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t),
  ];
}

/** 渲染底部声波点阵山丘（大圆点 + 双微点 + 脊顶散点 + 深色柔和光晕） */
export function renderDotField(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  state: MurmurEngineState,
  palette: MurmurPalette,
  stopping: boolean,
): void {
  if (state.presence <= 0.002 || width <= 0 || height <= 0) return;

  const { left, right, center } = dotFieldBounds(width);
  const halfSpan = Math.max(1, (right - left) / 2);
  const pitch = MURMUR_CONFIG.pitch;
  const baseY = height - 4;
  const inkRgb = blendRgb(palette.rgb, palette.dangerRgb, state.errorFlash);
  const presenceEase = easeOutCubic(state.presence);

  // 深色模式下先铺一层柔和底光，让白色点阵呈现从卡片底边泛出的微光感
  if (palette.dark) {
    const glowRx = halfSpan * 0.68;
    const glowRy = (MURMUR_CONFIG.lensHeight * (0.45 + state.energy * 0.65) + 14) * presenceEase;
    if (glowRy > 2) {
      ctx.save();
      ctx.translate(center, baseY + 4);
      ctx.scale(1, glowRy / Math.max(1, glowRx));
      const grad = ctx.createRadialGradient(0, 0, 0, 0, 0, glowRx);
      grad.addColorStop(0, rgba(inkRgb, 0.16 * presenceEase * (0.65 + state.energy * 0.45)));
      grad.addColorStop(0.55, rgba(inkRgb, 0.05 * presenceEase));
      grad.addColorStop(1, rgba(inkRgb, 0));
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(0, 0, glowRx, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }

  const cols = Math.floor((right - left) / pitch);
  const maxRows = Math.ceil((MURMUR_CONFIG.lensHeight + 28) / pitch);
  const startX = center - ((cols - 1) * pitch) / 2;
  const bigMaxR = pitch * MURMUR_CONFIG.bigDotScale;
  const microR = MURMUR_CONFIG.microDotRadius;
  const t = state.elapsedSec;

  for (let col = 0; col < cols; col++) {
    const cx = startX + col * pitch;
    const u = (cx - center) / halfSpan;
    const colH = computeHillHeight(u, state, stopping);
    if (colH < 0.8) continue;

    // 两侧末端自然渐隐
    const edgeFade = 1 - smoothstep(0.76, 1.0, Math.abs(u));
    if (edgeFade <= 0.01) continue;

    const rowsHere = Math.min(maxRows, Math.ceil((colH + pitch * 2.6) / pitch));
    for (let row = 0; row < rowsHere; row++) {
      const rowY = row * pitch;
      const cy = baseY - rowY;
      if (cy < 4) break;

      if (rowY <= colH) {
        const depth = clamp((colH - rowY) / Math.max(colH, 1), 0, 1);
        const hillMass = smoothstep(pitch * 1.5, pitch * 4.2, colH);
        const bigW = bigDotWeight(col, row, t) * hillMass;
        // 内核区域：动态明灭的实心大圆点（外围低矮尾翼保持纤细微点）
        if (bigW > 0.02 && depth > 0.14) {
          const depthScale = smoothstep(0.14, 0.44, depth);
          const r = 0.85 + (bigMaxR - 0.85) * bigW * depthScale;
          const alpha = (0.72 + 0.28 * depthScale) * edgeFade * presenceEase;
          ctx.fillStyle = rgba(inkRgb, alpha);
          ctx.beginPath();
          ctx.arc(cx, cy, r, 0, Math.PI * 2);
          ctx.fill();
          continue;
        }

        // 其余内部与边缘：标志性的竖排双微点 `:`，最外层过渡为单微点 `·`
        const microAlpha = (0.28 + 0.56 * smoothstep(0, 0.55, depth)) * edgeFade * presenceEase;
        ctx.fillStyle = rgba(inkRgb, microAlpha);
        if (depth > 0.09) {
          ctx.beginPath();
          ctx.arc(cx, cy - 1.25, microR, 0, Math.PI * 2);
          ctx.arc(cx, cy + 1.25, microR, 0, Math.PI * 2);
          ctx.fill();
        } else {
          ctx.beginPath();
          ctx.arc(cx, cy, microR * 0.9, 0, Math.PI * 2);
          ctx.fill();
        }
      } else {
        // 脊顶上方稀疏散点：少量微粒在峰顶若隐若现
        const above = (rowY - colH) / pitch;
        if (above > 2.2) break;
        const seed = cellHash(col, row, 11);
        if (seed < 0.84) continue;
        const pulse = 0.5 + 0.5 * Math.sin(t * (2.2 + seed * 2) + seed * 20);
        const strayAlpha = (1 - above / 2.2) * pulse * 0.42 * edgeFade * presenceEase;
        if (strayAlpha <= 0.03) continue;
        ctx.fillStyle = rgba(inkRgb, strayAlpha);
        ctx.beginPath();
        ctx.arc(cx, cy, microR * 0.88, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }
}

let cachedGlyphCanvas: HTMLCanvasElement | null = null;

/**
 * 在离屏画布渲染文字并采样其像素轮廓点，支持中英文及标点。
 * 自动按最大点数上限调节采样步距，保证一次性返回长句时依然流畅。
 */
export function sampleGlyphDots(
  text: string,
  font: string,
  boxWidth: number,
  boxHeight: number,
  maxDots = 140,
): GlyphPoint[] {
  if (typeof document === "undefined" || !text.trim() || boxWidth < 2 || boxHeight < 2) {
    return [];
  }
  if (!cachedGlyphCanvas) cachedGlyphCanvas = document.createElement("canvas");
  const scale = 2;
  const w = Math.max(4, Math.ceil(boxWidth));
  const h = Math.max(4, Math.ceil(boxHeight));
  cachedGlyphCanvas.width = w * scale;
  cachedGlyphCanvas.height = h * scale;
  const ctx = cachedGlyphCanvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return [];

  ctx.clearRect(0, 0, w * scale, h * scale);
  ctx.save();
  ctx.scale(scale, scale);
  ctx.font = font;
  ctx.fillStyle = "#000000";
  // 使用字体自身上下行度量对齐 CSS 行内盒基线，避免中英文字形上下偏移 1–2px
  const metrics = ctx.measureText(text);
  const ascent = metrics.fontBoundingBoxAscent || metrics.actualBoundingBoxAscent || h * 0.78;
  const descent = metrics.fontBoundingBoxDescent || metrics.actualBoundingBoxDescent || h * 0.22;
  const baselineY = (h + ascent - descent) / 2;
  ctx.textBaseline = "alphabetic";
  ctx.fillText(text, 0, baselineY);
  ctx.restore();

  const img = ctx.getImageData(0, 0, w * scale, h * scale).data;
  const step = MURMUR_CONFIG.letterDotStep;
  const raw: GlyphPoint[] = [];

  for (let y = step * 0.5; y < h; y += step) {
    const py = Math.min(h * scale - 1, Math.round(y * scale));
    for (let x = step * 0.5; x < w; x += step) {
      const px = Math.min(w * scale - 1, Math.round(x * scale));
      const alpha = img[(py * w * scale + px) * 4 + 3] ?? 0;
      if (alpha >= 88) {
        raw.push({ x, y });
      }
    }
  }

  if (raw.length <= maxDots) return raw;
  // 均匀抽稀到 maxDots 以内，保持字形轮廓完整
  const out: GlyphPoint[] = [];
  const stride = raw.length / maxDots;
  for (let i = 0; i < maxDots; i++) {
    const pt = raw[Math.floor(i * stride)];
    if (pt) out.push(pt);
  }
  return out;
}

/** 从当前底部声波山丘的脊顶生成一批飞向目标字形的粒子 */
export function spawnGlyphParticles(
  state: MurmurEngineState,
  opts: {
    points: GlyphPoint[];
    rectX: number;
    rectY: number;
    rectWidth: number;
    cardWidth: number;
    cardHeight: number;
    scrollTop: number;
    nowMs: number;
    stopping: boolean;
  },
): void {
  const { points, rectX, rectY, rectWidth, cardWidth, cardHeight, scrollTop, nowMs, stopping } =
    opts;
  if (points.length === 0 || cardWidth <= 0 || cardHeight <= 0) return;

  const { left, right, center } = dotFieldBounds(cardWidth);
  const halfSpan = Math.max(1, (right - left) / 2);
  const baseY = cardHeight - 4;

  // 单批点数超出全局上限时均匀抽稀，再淘汰最老的一批，确保活跃粒子始终不超过 maxParticles
  let batch = points;
  if (batch.length > MURMUR_CONFIG.maxParticles) {
    const sampled: GlyphPoint[] = [];
    const stride = batch.length / MURMUR_CONFIG.maxParticles;
    for (let i = 0; i < MURMUR_CONFIG.maxParticles; i++) {
      const pt = batch[Math.floor(i * stride)];
      if (pt) sampled.push(pt);
    }
    batch = sampled;
  }
  const room = MURMUR_CONFIG.maxParticles - state.particles.length;
  if (room < batch.length) {
    const drop = Math.min(state.particles.length, batch.length - room);
    if (drop > 0) state.particles.splice(0, drop);
  }

  const staggerSpan = Math.min(MURMUR_CONFIG.staggerMs, Math.max(40, (rectWidth / 16) * 26));

  for (let i = 0; i < batch.length; i++) {
    const pt = batch[i];
    if (!pt) continue;
    const tx = rectX + pt.x;
    const ty = rectY + pt.y;
    const xRatio = rectWidth > 1 ? clamp(pt.x / rectWidth, 0, 1) : 0;

    // 起点取自山丘中段（略偏向目标水平方向并带自然散射），让粒子仿佛从峰顶剥离升空
    const r1 = cellHash(i, Math.floor(nowMs), 19) - 0.5;
    const r2 = cellHash(i, Math.floor(nowMs), 29) - 0.5;
    const targetBias = clamp((tx - center) / halfSpan, -0.5, 0.5) * 0.36;
    const launchU = clamp(targetBias + r1 * 0.44, -0.45, 0.45);
    const sx = center + launchU * halfSpan;
    const hillH = Math.max(8, computeHillHeight(launchU, state, stopping));
    const sy = baseY - hillH * (0.68 + (r2 + 0.5) * 0.32);

    // 贝塞尔控制点：在连线中段抬起并做柔和横向扇散，形成清晰的彗星弧线流
    const midX = (sx + tx) * 0.5 + (tx < sx ? -1 : 1) * (10 + Math.abs(r1) * 26) + r2 * 18;
    const midY = Math.min(sy, ty) - MURMUR_CONFIG.arcHeight - Math.abs(r1) * 16;

    const jitterDelay = Math.abs(r2) * 55;
    const delay = xRatio * staggerSpan + jitterDelay;

    state.particles.push({
      sx,
      sy,
      cx: midX,
      cy: midY,
      tx,
      ty,
      anchorScrollTop: scrollTop,
      launchAt: nowMs + delay,
      flightMs: MURMUR_CONFIG.flightMs * (0.9 + Math.abs(r1) * 0.22),
      holdMs: MURMUR_CONFIG.dotHoldMs,
      fadeMs: MURMUR_CONFIG.settleMs,
      launchRadius: 1.45 + Math.abs(r1) * 0.45,
      landRadius: 0.92,
    });
  }
}

/** 渲染并清理所有飞升 / 驻留 / 消融中的字形光点 */
export function renderParticles(
  ctx: CanvasRenderingContext2D,
  state: MurmurEngineState,
  nowMs: number,
  currentScrollTop: number,
  palette: MurmurPalette,
  clipTop = 0,
): void {
  if (state.particles.length === 0) return;

  const rgb = palette.rgb;
  let write = 0;

  for (let i = 0; i < state.particles.length; i++) {
    const p = state.particles[i];
    if (!p) continue;
    const age = nowMs - p.launchAt;
    const totalLife = p.flightMs + p.holdMs + p.fadeMs;
    if (age >= totalLife) continue;
    state.particles[write++] = p;
    if (age < 0) continue;

    // 滚动补偿：即使飞行或驻留期间输入框滚动，光点依然精准锁在对应字符上
    const scrollDelta = currentScrollTop - p.anchorScrollTop;
    const liveTy = p.ty - scrollDelta;
    if (liveTy < clipTop - 4) continue;
    const liveCy = p.cy - scrollDelta * 0.5;

    if (age < p.flightMs) {
      const rawT = age / p.flightMs;
      const t = easeOutCubic(rawT);
      const inv = 1 - t;
      const x = inv * inv * p.sx + 2 * inv * t * p.cx + t * t * p.tx;
      const y = inv * inv * p.sy + 2 * inv * t * liveCy + t * t * liveTy;

      // 解析速度切线，绘制指向来路的渐隐彗星尾迹
      const vx = 2 * inv * (p.cx - p.sx) + 2 * t * (p.tx - p.cx);
      const vy = 2 * inv * (liveCy - p.sy) + 2 * t * (liveTy - liveCy);
      const speed = Math.hypot(vx, vy);
      const dtFactor = 3 * (1 - rawT) * (1 - rawT);
      const tailLen = Math.min(24, speed * dtFactor * MURMUR_CONFIG.trailFactor * 0.085);
      const flyAlpha = smoothstep(0, 0.14, rawT) * (palette.dark ? 0.96 : 0.9);

      if (tailLen > 1.2 && speed > 0.01) {
        const txEnd = x - (vx / speed) * tailLen;
        const tyEnd = y - (vy / speed) * tailLen;
        const grad = ctx.createLinearGradient(x, y, txEnd, tyEnd);
        grad.addColorStop(0, rgba(rgb, flyAlpha * 0.55));
        grad.addColorStop(1, rgba(rgb, 0));
        ctx.strokeStyle = grad;
        ctx.lineWidth = p.landRadius * 1.45;
        ctx.lineCap = "round";
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(txEnd, tyEnd);
        ctx.stroke();
      }

      const r = p.launchRadius + (p.landRadius - p.launchRadius) * t;
      ctx.fillStyle = rgba(rgb, flyAlpha);
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
    } else {
      // 落位驻留并随真实文字显露平滑消融
      const afterLand = age - p.flightMs;
      const fade = afterLand <= p.holdMs ? 1 : 1 - (afterLand - p.holdMs) / p.fadeMs;
      const alpha = clamp(fade, 0, 1) * (palette.dark ? 0.95 : 0.88);
      if (alpha <= 0.02) continue;
      ctx.fillStyle = rgba(rgb, alpha);
      ctx.beginPath();
      ctx.arc(p.tx, liveTy, p.landRadius, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  state.particles.length = write;
}

/** 解析 CSS 颜色字符串（hex / rgb()）为 [r, g, b]，解析失败返回回退值 */
export function parseCssRgb(
  color: string,
  fallback: readonly [number, number, number],
): readonly [number, number, number] {
  const trimmed = color.trim();
  const hex = trimmed.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hex?.[1]) {
    const raw = hex[1];
    if (raw.length === 3) {
      return [
        Number.parseInt((raw[0] ?? "0") + (raw[0] ?? "0"), 16),
        Number.parseInt((raw[1] ?? "0") + (raw[1] ?? "0"), 16),
        Number.parseInt((raw[2] ?? "0") + (raw[2] ?? "0"), 16),
      ];
    }
    return [
      Number.parseInt(raw.slice(0, 2), 16),
      Number.parseInt(raw.slice(2, 4), 16),
      Number.parseInt(raw.slice(4, 6), 16),
    ];
  }
  const rgb = trimmed.match(/^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i);
  if (rgb?.[1] && rgb[2] && rgb[3]) {
    return [
      clamp(Math.round(Number(rgb[1])), 0, 255),
      clamp(Math.round(Number(rgb[2])), 0, 255),
      clamp(Math.round(Number(rgb[3])), 0, 255),
    ];
  }
  return fallback;
}
