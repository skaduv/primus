"use client";

// 语音转文字 Murmur Dots 画布覆层：叠在输入框卡片内部（不拦截鼠标事件，圆角裁切与卡片一致）。
// 仅在录音中或仍有光丘回落 / 飞点驻留时挂载并运行 rAF，静止时自动卸载、零性能开销。
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  createMurmurState,
  type MurmurPalette,
  parseCssRgb,
  renderDotField,
  renderParticles,
  sampleGlyphDots,
  spawnGlyphParticles,
  stepMurmurState,
} from "./murmur-dots";
import type { VoiceChunk } from "./voice-text-diff";

const LIGHT_FALLBACK: readonly [number, number, number] = [29, 29, 31];
const DARK_FALLBACK: readonly [number, number, number] = [245, 245, 247];
const DANGER_FALLBACK: readonly [number, number, number] = [215, 0, 21];

let cachedCanvasSupport: boolean | null = null;

/** 检测当前环境是否具备可用的 2D 画布（真实浏览器 / WebView2 为 true，jsdom 为 false） */
export function supportsMurmurCanvas(): boolean {
  if (cachedCanvasSupport !== null) return cachedCanvasSupport;
  if (typeof document === "undefined") return false;
  try {
    const c = document.createElement("canvas");
    cachedCanvasSupport = Boolean(c.getContext?.("2d"));
  } catch {
    cachedCanvasSupport = false;
  }
  return cachedCanvasSupport;
}

/** 读取当前系统/页面减少动态效果偏好 */
export function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function readPalette(): MurmurPalette {
  const root = document.documentElement;
  const dark = root.classList.contains("dark");
  const styles = getComputedStyle(root);
  const fg = styles.getPropertyValue("--color-fg");
  const danger = styles.getPropertyValue("--color-danger");
  return {
    rgb: parseCssRgb(fg, dark ? DARK_FALLBACK : LIGHT_FALLBACK),
    dangerRgb: parseCssRgb(danger, DANGER_FALLBACK),
    dark,
  };
}

/** 按行拆出 span 内每一行实际排版的文字与矩形（支持自动换行到多行的新片段） */
function measureSpanLines(span: HTMLElement): Array<{ text: string; rect: DOMRect }> {
  const text = span.textContent ?? "";
  if (!text) return [];
  const rects = span.getClientRects();
  if (rects.length === 0) return [];
  if (rects.length === 1 && rects[0]) {
    return [{ text, rect: rects[0] }];
  }
  // 跨行时按文本节点字符位置分组到对应行矩形
  const node = span.firstChild;
  if (!node || node.nodeType !== Node.TEXT_NODE || typeof document.createRange !== "function") {
    return rects[0] ? [{ text, rect: rects[0] }] : [];
  }
  const range = document.createRange();
  const lines: Array<{ text: string; top: number; left: number; right: number; bottom: number }> =
    [];
  for (let i = 0; i < text.length; i++) {
    range.setStart(node, i);
    range.setEnd(node, i + 1);
    const r = range.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) continue;
    const prev = lines[lines.length - 1];
    if (prev && Math.abs(prev.top - r.top) < 4) {
      prev.text += text[i] ?? "";
      prev.left = Math.min(prev.left, r.left);
      prev.right = Math.max(prev.right, r.right);
      prev.bottom = Math.max(prev.bottom, r.bottom);
    } else {
      lines.push({
        text: text[i] ?? "",
        top: r.top,
        left: r.left,
        right: r.right,
        bottom: r.bottom,
      });
    }
  }
  return lines.map((l) => ({
    text: l.text,
    rect: new DOMRect(l.left, l.top, Math.max(1, l.right - l.left), Math.max(1, l.bottom - l.top)),
  }));
}

export function VoiceMurmurOverlay({
  recording,
  stopping,
  errorTick,
  getLevel,
  containerRef,
  mirrorRef,
  pendingSpawns,
  onSpawned,
}: {
  recording: boolean;
  stopping: boolean;
  /** 每次出现语音错误时递增，触发柔和的警示色微闪 */
  errorTick: number;
  getLevel: () => number;
  containerRef: RefObject<HTMLDivElement | null>;
  mirrorRef: RefObject<HTMLDivElement | null>;
  pendingSpawns: VoiceChunk[];
  onSpawned: (ids: number[]) => void;
}) {
  const [active, setActive] = useState(recording);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stateRef = useRef(createMurmurState());
  const sizeRef = useRef({ width: 0, height: 0, dpr: 1 });
  const paletteRef = useRef<MurmurPalette>({
    rgb: LIGHT_FALLBACK,
    dangerRgb: DANGER_FALLBACK,
    dark: false,
  });
  const propsRef = useRef({ recording, stopping, getLevel });
  propsRef.current = { recording, stopping, getLevel };
  const lastErrorTick = useRef(errorTick);
  const lastScrollRef = useRef({ scrollTop: 0, clipTop: 0 });

  // 录音开启或有新片段待发射时激活画布
  useEffect(() => {
    if (recording || pendingSpawns.length > 0) setActive(true);
  }, [recording, pendingSpawns.length]);

  // 错误触发时让光丘短暂染上警示色再回落
  useEffect(() => {
    if (errorTick !== lastErrorTick.current) {
      lastErrorTick.current = errorTick;
      if (active) stateRef.current.errorFlash = 0.85;
    }
  }, [errorTick, active]);

  // 监听输入框卡片尺寸变化与深浅色切换
  useEffect(() => {
    if (!active || !supportsMurmurCanvas()) return;
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) return;

    const syncSize = () => {
      const rect = container.getBoundingClientRect();
      const dpr = Math.min(4, window.devicePixelRatio || 1);
      const width = Math.max(0, Math.round(rect.width));
      const height = Math.max(0, Math.round(rect.height));
      sizeRef.current = { width, height, dpr };
      canvas.width = Math.max(1, Math.round(width * dpr));
      canvas.height = Math.max(1, Math.round(height * dpr));
    };

    const syncPalette = () => {
      paletteRef.current = readPalette();
    };

    syncSize();
    syncPalette();

    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(syncSize) : null;
    ro?.observe(container);

    const mo = typeof MutationObserver !== "undefined" ? new MutationObserver(syncPalette) : null;
    mo?.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });

    return () => {
      ro?.disconnect();
      mo?.disconnect();
    };
  }, [active, containerRef]);

  // 测量新片段在镜像层里的精确屏幕位置，采样字形点阵并从底部声波山丘发射飞点
  useLayoutEffect(() => {
    if (pendingSpawns.length === 0) return;
    const ids = pendingSpawns.map((c) => c.id);
    if (!supportsMurmurCanvas() || prefersReducedMotion()) {
      onSpawned(ids);
      return;
    }
    const container = containerRef.current;
    const mirror = mirrorRef.current;
    if (!container || !mirror) {
      onSpawned(ids);
      return;
    }

    const box = container.getBoundingClientRect();
    if (box.width < 10 || box.height < 10) {
      onSpawned(ids);
      return;
    }

    const cs = getComputedStyle(mirror);
    const font = `${cs.fontWeight || "400"} ${cs.fontSize || "14px"} ${cs.fontFamily || "sans-serif"}`;
    const nowMs = performance.now();
    const scrollTop = mirror.scrollTop;

    for (const chunk of pendingSpawns) {
      const spans = mirror.querySelectorAll<HTMLElement>(`[data-murmur-chunk="${chunk.id}"]`);
      for (const span of spans) {
        const lines = measureSpanLines(span);
        for (const line of lines) {
          if (!line.text.trim()) continue;
          const relX = line.rect.left - box.left;
          const relY = line.rect.top - box.top;
          const dots = sampleGlyphDots(line.text, font, line.rect.width, line.rect.height);
          if (dots.length === 0) continue;
          spawnGlyphParticles(stateRef.current, {
            points: dots,
            rectX: relX,
            rectY: relY,
            rectWidth: line.rect.width,
            cardWidth: box.width,
            cardHeight: box.height,
            scrollTop,
            nowMs,
            stopping: propsRef.current.stopping,
          });
        }
      }
    }

    onSpawned(ids);
  }, [pendingSpawns, containerRef, mirrorRef, onSpawned]);

  // 主渲染循环：推进物理、绘制底部点阵山丘与飞升字形光点；全部落幕后自动停帧并卸载
  useEffect(() => {
    if (!active || !supportsMurmurCanvas()) return;
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;

    const mq =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;
    let reduced = Boolean(mq?.matches);
    const syncMotion = () => {
      reduced = Boolean(mq?.matches);
    };
    mq?.addEventListener("change", syncMotion);
    let raf = 0;
    let lastMs = performance.now();

    const frame = (nowMs: number) => {
      const dtSec = Math.max(0.001, (nowMs - lastMs) / 1000);
      lastMs = nowMs;

      const { recording: rec, stopping: stop, getLevel: readLevel } = propsRef.current;
      const state = stateRef.current;
      const { width, height, dpr } = sizeRef.current;

      stepMurmurState(state, reduced ? dtSec * 0.35 : dtSec, {
        recording: rec,
        stopping: stop,
        rawLevel: reduced ? (rec ? 0.18 : 0) : readLevel(),
      });

      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);

      renderDotField(ctx, width, height, state, paletteRef.current, stop);

      if (!reduced && state.particles.length > 0) {
        const mirror = mirrorRef.current;
        const container = containerRef.current;
        if (mirror && container) {
          lastScrollRef.current = {
            scrollTop: mirror.scrollTop,
            clipTop: Math.max(
              0,
              mirror.getBoundingClientRect().top - container.getBoundingClientRect().top,
            ),
          };
        }
        renderParticles(
          ctx,
          state,
          nowMs,
          lastScrollRef.current.scrollTop,
          paletteRef.current,
          lastScrollRef.current.clipTop,
        );
      } else if (reduced && state.particles.length > 0) {
        state.particles.length = 0;
      }

      ctx.restore();

      if (!rec && state.presence <= 0.002 && state.particles.length === 0) {
        setActive(false);
        return;
      }
      raf = requestAnimationFrame(frame);
    };

    raf = requestAnimationFrame(frame);
    return () => {
      cancelAnimationFrame(raf);
      mq?.removeEventListener("change", syncMotion);
    };
  }, [active, containerRef, mirrorRef]);

  if (!active) return null;

  return (
    <div
      aria-hidden="true"
      data-testid="voice-murmur-overlay"
      className="pointer-events-none absolute inset-0 overflow-hidden rounded-[24px]"
    >
      <canvas ref={canvasRef} className="block size-full" />
    </div>
  );
}
