"use client";

import type { UsageHeatmapCell, UsageHeatmapData } from "@primus/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "@/components/icons";
import { strings } from "@/lib/strings";
import {
  clamp,
  createDarkPalette,
  createLightPalette,
  DEFAULT_DARK_HEX,
  DEFAULT_LIGHT_HEX,
  type EngineFrameSnapshot,
  HeatmapEngine,
  type HeatmapThemePalette,
  type HeatmapViewMode,
  type Point2D,
  type ProjectedCellRender,
} from "./heatmap-engine";

const t = strings.settings.usage;
const integerFmt = new Intl.NumberFormat("zh-CN");
const TOOLTIP_WIDTH = 218;
const TOOLTIP_MARGIN = 12;

/** 从当前文档 CSS 变量读取 6 阶暖橘红热力色阶，同时适配 Light / Dark 主题 */
function readThemePalette(): HeatmapThemePalette {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return createLightPalette(DEFAULT_LIGHT_HEX);
  }
  const root = document.documentElement;
  const isDark = root.classList.contains("dark");
  const fallback = isDark ? DEFAULT_DARK_HEX : DEFAULT_LIGHT_HEX;
  const styles = window.getComputedStyle(root);
  const readHex = (index: 0 | 1 | 2 | 3 | 4 | 5): string => {
    const raw = styles.getPropertyValue(`--color-usage-${index}`).trim();
    return /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(raw) ? raw : fallback[index];
  };
  const hexes: [string, string, string, string, string, string] = [
    readHex(0),
    readHex(1),
    readHex(2),
    readHex(3),
    readHex(4),
    readHex(5),
  ];
  return isDark ? createDarkPalette(hexes) : createLightPalette(hexes);
}

/** 沿投影四边形的四条边平滑插入圆角二次贝塞尔曲线（cornerRoundness: 0.12 = 锐利微圆角方柱顶，1.0 = 正圆点） */
function traceRoundedQuad(
  ctx: CanvasRenderingContext2D,
  quad: readonly [Point2D, Point2D, Point2D, Point2D],
  roundness: number,
): void {
  const k = clamp(roundness * 0.5, 0.04, 0.5);
  const p0 = quad[0];
  const p1 = quad[1];
  const p2 = quad[2];
  const p3 = quad[3];
  const pts = [p0, p1, p2, p3] as const;

  ctx.beginPath();
  for (let i = 0; i < 4; i += 1) {
    const prev = pts[(i + 3) % 4];
    const curr = pts[i];
    const next = pts[(i + 1) % 4];
    if (!prev || !curr || !next) continue;
    const startX = curr.x + (prev.x - curr.x) * k;
    const startY = curr.y + (prev.y - curr.y) * k;
    const endX = curr.x + (next.x - curr.x) * k;
    const endY = curr.y + (next.y - curr.y) * k;
    if (i === 0) ctx.moveTo(startX, startY);
    else ctx.lineTo(startX, startY);
    ctx.quadraticCurveTo(curr.x, curr.y, endX, endY);
  }
  ctx.closePath();
}

function drawQuad(
  ctx: CanvasRenderingContext2D,
  quad: readonly [Point2D, Point2D, Point2D, Point2D],
): void {
  ctx.beginPath();
  ctx.moveTo(quad[0].x, quad[0].y);
  ctx.lineTo(quad[1].x, quad[1].y);
  ctx.lineTo(quad[2].x, quad[2].y);
  ctx.lineTo(quad[3].x, quad[3].y);
  ctx.closePath();
}

function drawCell(
  ctx: CanvasRenderingContext2D,
  item: ProjectedCellRender,
  palette: HeatmapThemePalette,
  selectedDate: string,
): void {
  if (item.cell.outsideRange) return;
  const isSelected = Boolean(selectedDate && item.cell.date === selectedDate);

  // 纯 2D 圆点阶段（morph 接近 0）：直接用 Canvas arc 绘制锐利抗锯齿正圆
  if (item.morph < 0.04 && item.cornerRoundness >= 0.96) {
    const { x, y } = item.centerScreen;
    ctx.beginPath();
    ctx.arc(x, y, item.dotRadius, 0, Math.PI * 2);
    ctx.fillStyle = item.topColor;
    ctx.fill();

    if (item.hoverAmount > 0.05 || isSelected) {
      ctx.lineWidth = isSelected ? 1.75 : 1.25;
      ctx.strokeStyle = isSelected
        ? "#F04416"
        : palette.isDark
          ? "rgb(255 255 255 / 0.72)"
          : "rgb(29 29 31 / 0.55)";
      ctx.stroke();
    }
    return;
  }

  // 1. 底部柔和接触阴影（Ambient Occlusion）
  if (item.shadowAlpha > 0.01) {
    ctx.save();
    ctx.globalAlpha = item.shadowAlpha;
    drawQuad(ctx, item.shadowQuad);
    ctx.fillStyle = palette.shadowColor;
    ctx.fill();
    ctx.restore();
  }

  // 2. 左侧 / 右侧独立明暗着色侧面
  for (const face of item.sideFaces) {
    drawQuad(ctx, face.quad);
    ctx.fillStyle = face.shade === "left" ? item.leftColor : item.rightColor;
    ctx.fill();
  }

  // 3. 顶面（带方形 ↔ 圆形无缝几何过渡）+ 微高光描边
  traceRoundedQuad(ctx, item.topQuad, item.cornerRoundness);
  ctx.fillStyle = item.topColor;
  ctx.fill();

  if (item.morph > 0.15) {
    ctx.lineWidth = isSelected ? 1.5 : 0.75;
    ctx.strokeStyle = isSelected
      ? "#F04416"
      : item.hoverAmount > 0.25
        ? palette.hoverHighlight
        : palette.topHighlight;
    ctx.stroke();
  }
}

function drawAxes(
  ctx: CanvasRenderingContext2D,
  snapshot: EngineFrameSnapshot,
  isDark: boolean,
): void {
  if (snapshot.axisOpacity <= 0.01) return;
  ctx.save();
  ctx.globalAlpha = snapshot.axisOpacity;
  ctx.fillStyle = isDark ? "rgb(152 152 157 / 0.85)" : "rgb(110 110 115 / 0.85)";
  ctx.font =
    '500 10.5px "Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif';

  // 左侧行刻度（按粒度自适应：日期 / 4小时段 / 星期）
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  for (const anchor of snapshot.rowAnchors) {
    ctx.fillText(anchor.label, anchor.x, anchor.y);
  }

  // 顶部列刻度（按粒度自适应：小时 / 日期 / 月份）
  ctx.textAlign = "left";
  ctx.textBaseline = "bottom";
  for (const anchor of snapshot.columnAnchors) {
    ctx.fillText(anchor.label, anchor.x - 6, anchor.y);
  }
  ctx.restore();
}

interface TooltipState {
  cell: UsageHeatmapCell;
  x: number;
  y: number;
  placement: "top" | "bottom";
}

export interface UsageHeatmapCanvasProps {
  data: UsageHeatmapData | null;
  viewMode: HeatmapViewMode;
  selectedDate: string;
  onSelectDate: (date: string) => void;
}

export function UsageHeatmapCanvas({
  data,
  viewMode,
  selectedDate,
  onSelectDate,
}: UsageHeatmapCanvasProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const engineRef = useRef<HeatmapEngine | null>(null);
  const paletteRef = useRef<HeatmapThemePalette>(createLightPalette(DEFAULT_LIGHT_HEX));
  const rafRef = useRef<number | null>(null);
  const lastTimeRef = useRef<number>(0);
  const sizeRef = useRef<{ width: number; height: number }>({ width: 640, height: 292 });
  const selectedDateRef = useRef(selectedDate);
  selectedDateRef.current = selectedDate;

  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    moved: boolean;
  } | null>(null);

  const [tooltip, setTooltip] = useState<TooltipState | null>(null);
  const [viewModified, setViewModified] = useState(false);
  const [isDragging, setIsDragging] = useState(false);

  if (!engineRef.current) {
    engineRef.current = new HeatmapEngine(viewMode);
  }

  const renderOnce = useCallback((dt: number): boolean => {
    const engine = engineRef.current;
    const canvas = canvasRef.current;
    if (!engine || !canvas) return false;

    const snapshot = engine.step(dt);
    const ctx = canvas.getContext("2d");
    const { width, height } = sizeRef.current;
    if (ctx) {
      const dpr = Math.min(window.devicePixelRatio || 1, 4);
      const targetW = Math.max(1, Math.round(width * dpr));
      const targetH = Math.max(1, Math.round(height * dpr));
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);

      drawAxes(ctx, snapshot, paletteRef.current.isDark);
      for (const item of snapshot.sortedCells) {
        drawCell(ctx, item, paletteRef.current, selectedDateRef.current);
      }
    }

    setViewModified((prev) => (prev === snapshot.isViewModified ? prev : snapshot.isViewModified));

    if (snapshot.hoveredIndex !== null && snapshot.tooltipPos) {
      const hoveredItem = snapshot.sortedCells.find((c) => c.index === snapshot.hoveredIndex);
      if (hoveredItem && !hoveredItem.cell.outsideRange) {
        const clampedX = clamp(
          snapshot.tooltipPos.x,
          TOOLTIP_WIDTH / 2 + TOOLTIP_MARGIN,
          Math.max(TOOLTIP_WIDTH / 2 + TOOLTIP_MARGIN, width - TOOLTIP_WIDTH / 2 - TOOLTIP_MARGIN),
        );
        const rows = Math.min(hoveredItem.cell.breakdown.length, 5);
        const estimatedHeight = rows > 0 ? 96 + rows * 20 : 108;
        const anchorY = clamp(snapshot.tooltipPos.y, 12, height - 12);
        const placement: "top" | "bottom" = anchorY - estimatedHeight - 16 < 4 ? "bottom" : "top";
        setTooltip({ cell: hoveredItem.cell, x: clampedX, y: anchorY, placement });
      } else {
        setTooltip((prev) => (prev === null ? null : null));
      }
    } else {
      setTooltip((prev) => (prev === null ? null : null));
    }

    return !snapshot.settled;
  }, []);

  /** 唤醒动画循环；收敛静止后自动停止 rAF（Idle Sleep = 0% CPU/GPU） */
  const wake = useCallback(() => {
    if (rafRef.current !== null) return;
    lastTimeRef.current = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(0.05, Math.max(0, (now - lastTimeRef.current) / 1000));
      lastTimeRef.current = now;
      const active = renderOnce(dt);
      if (active) {
        rafRef.current = window.requestAnimationFrame(tick);
      } else {
        rafRef.current = null;
      }
    };
    rafRef.current = window.requestAnimationFrame(tick);
  }, [renderOnce]);

  // 监听 prefers-reduced-motion 与 Light / Dark 主题变化
  useEffect(() => {
    const engine = engineRef.current;
    if (!engine) return;

    const applyTheme = (snap: boolean) => {
      const palette = readThemePalette();
      paletteRef.current = palette;
      engine.setPalette(palette, snap);
      wake();
    };
    applyTheme(true);

    const mq =
      typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;
    const syncMotion = () => {
      engine.setReducedMotion(Boolean(mq?.matches));
      wake();
    };
    syncMotion();
    mq?.addEventListener("change", syncMotion);

    const observer = new MutationObserver(() => applyTheme(false));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });

    return () => {
      mq?.removeEventListener("change", syncMotion);
      observer.disconnect();
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [wake]);

  // 高分屏 ResizeObserver 自适应尺寸
  useEffect(() => {
    const container = containerRef.current;
    const engine = engineRef.current;
    if (!container || !engine) return;

    const updateSize = (w: number, h: number) => {
      if (w <= 0 || h <= 0) return;
      sizeRef.current = { width: w, height: h };
      engine.setViewport(w, h);
      wake();
    };

    const rect = container.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      updateSize(rect.width, rect.height);
    }

    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      updateSize(entry.contentRect.width, entry.contentRect.height);
    });
    ro.observe(container);
    return () => ro.disconnect();
  }, [wake]);

  // 同步热力图数据变化（平滑过渡柱高与色阶）
  useEffect(() => {
    const engine = engineRef.current;
    if (!engine) return;
    engine.setData(
      data?.cells ?? [],
      data?.columns ?? 1,
      data?.rows ?? 7,
      data?.maxValue ?? 0,
      data?.rowLabels ?? [],
      data?.columnLabels ?? [],
    );
    wake();
  }, [data, wake]);

  // 同步 3D ↔ Grid 视图模式切换
  useEffect(() => {
    const engine = engineRef.current;
    if (!engine) return;
    engine.setViewMode(viewMode);
    wake();
  }, [viewMode, wake]);

  // 选中日期变化时更新引用并重绘高亮描边
  useEffect(() => {
    selectedDateRef.current = selectedDate;
    wake();
  }, [selectedDate, wake]);

  const toLocalPoint = (clientX: number, clientY: number): Point2D | null => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    return { x: clientX - rect.left, y: clientY - rect.top };
  };

  const handlePointerDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (event.button !== 0) return;
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      lastX: event.clientX,
      lastY: event.clientY,
      moved: false,
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const engine = engineRef.current;
    if (!engine) return;

    const drag = dragRef.current;
    if (drag && drag.pointerId === event.pointerId && viewMode === "3d") {
      const dx = event.clientX - drag.lastX;
      const dy = event.clientY - drag.lastY;
      drag.lastX = event.clientX;
      drag.lastY = event.clientY;
      const dist = Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY);
      if (dist > 4) {
        drag.moved = true;
        setIsDragging(true);
        if (engine.setHoveredIndex(null)) setTooltip(null);
        engine.dragBy(dx, dy);
        wake();
      }
      return;
    }

    const pt = toLocalPoint(event.clientX, event.clientY);
    if (!pt) return;
    const hit = engine.hitTest(pt.x, pt.y);
    if (engine.setHoveredIndex(hit)) {
      wake();
    }
  };

  const handlePointerUp = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const engine = engineRef.current;
    const drag = dragRef.current;
    dragRef.current = null;
    setIsDragging(false);
    engine?.endDrag();
    event.currentTarget.releasePointerCapture?.(event.pointerId);

    if (!engine || !data || drag?.moved) return;
    const pt = toLocalPoint(event.clientX, event.clientY);
    if (!pt) return;
    const hit = engine.hitTest(pt.x, pt.y);
    if (hit === null) return;
    const cell = data.cells[hit];
    if (!cell || cell.outsideRange) return;
    onSelectDate(selectedDate === cell.date ? "" : cell.date);
  };

  const handlePointerLeave = () => {
    const engine = engineRef.current;
    if (!engine) return;
    if (dragRef.current) return;
    if (engine.setHoveredIndex(null)) {
      wake();
    }
  };

  const handleResetView = () => {
    const engine = engineRef.current;
    if (!engine) return;
    if (engine.resetView()) {
      wake();
    }
  };

  return (
    <div ref={containerRef} className="relative h-[288px] w-full select-none rounded-xl">
      <canvas
        ref={canvasRef}
        role="img"
        aria-label={
          data
            ? `${t.heatmap}，${data.startDate} — ${data.endDate}，${t.callCount} ${integerFmt.format(data.total)}`
            : t.heatmap
        }
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onPointerLeave={handlePointerLeave}
        onDoubleClick={handleResetView}
        className={
          viewMode === "3d"
            ? isDragging
              ? "block h-full w-full cursor-grabbing touch-none rounded-xl"
              : "block h-full w-full cursor-grab touch-none rounded-xl"
            : "block h-full w-full cursor-pointer rounded-xl"
        }
      />

      {viewMode === "3d" && viewModified && (
        <button
          type="button"
          onClick={handleResetView}
          className="absolute right-2.5 top-2.5 inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-full bg-surface/90 px-2.5 text-2xs font-medium text-fg shadow-sm ring-1 ring-inset ring-black/[0.08] backdrop-blur-md transition-colors hover:bg-surface dark:bg-white/[0.1] dark:ring-white/[0.14] dark:hover:bg-white/[0.16]"
        >
          <Icon name="retry" size="2xs" />
          {t.resetView}
        </button>
      )}

      {tooltip && (
        <div
          role="tooltip"
          className="usage-tooltip pointer-events-none absolute z-30 w-[218px] px-3 py-2.5"
          style={{
            left: tooltip.x,
            top: tooltip.y,
            transform:
              tooltip.placement === "top"
                ? "translate(-50%, calc(-100% - 14px))"
                : "translate(-50%, 16px)",
          }}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="truncate text-2xs font-medium text-white/70 tabular-nums">
              {tooltip.cell.slotLabel
                ? `${tooltip.cell.date} · ${tooltip.cell.slotLabel}`
                : tooltip.cell.date}
            </span>
            {tooltip.cell.isPeak && (
              <span className="usage-peak-badge rounded-full px-1.5 py-0.5 text-3xs font-semibold tracking-wide">
                {t.peakBadge}
              </span>
            )}
          </div>
          <div className="mt-1 flex items-baseline gap-1.5">
            <span className="text-lg font-semibold tracking-tight text-white tabular-nums">
              {integerFmt.format(tooltip.cell.total)}
            </span>
            <span className="text-2xs text-white/60">{t.callUnit}</span>
          </div>
          {tooltip.cell.breakdown.length > 0 ? (
            <ul className="mt-2 space-y-1 border-t border-white/10 pt-2">
              {tooltip.cell.breakdown.slice(0, 5).map((item) => (
                <li key={item.id} className="flex items-center justify-between gap-2 text-2xs">
                  <span className="flex min-w-0 items-center gap-1.5 text-white/85">
                    <span
                      aria-hidden
                      className="size-2 shrink-0 rounded-full"
                      style={{ backgroundColor: item.color }}
                    />
                    <span className="truncate">{item.name}</span>
                  </span>
                  <span className="shrink-0 font-medium text-white tabular-nums">
                    {integerFmt.format(item.value)}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-1.5 border-t border-white/10 pt-1.5 text-2xs text-white/50">
              {t.emptyDay}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
