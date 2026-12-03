"use client";

import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Icon, type IconName } from "@/components/icons";
import { prefersReducedMotion } from "@/components/ui/glass-motion";
import { strings } from "@/lib/strings";
import { cn } from "@/lib/utils";

const t = strings.settings;
export type SettingsGroup = keyof typeof t.groups;
export const GROUPS = Object.keys(t.groups) as SettingsGroup[];

const NAV_SECTIONS: readonly {
  key: keyof typeof t.navSections;
  items: readonly SettingsGroup[];
}[] = [
  { key: "general", items: ["general", "account", "usage"] },
  { key: "workspace", items: ["agent", "knowledge", "schedules", "archived", "capabilities"] },
  { key: "system", items: ["advanced", "about"] },
];

const GROUP_ICONS = {
  general: "settings",
  account: "user",
  usage: "chart",
  agent: "atom",
  knowledge: "layers",
  archived: "archive",
  capabilities: "puzzle",
  schedules: "calendar",
  advanced: "tuning",
  about: "info",
} satisfies Record<SettingsGroup, IconName>;

interface NavRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

const SPRING_STIFFNESS = 460;
const SPRING_DAMPING = 34;
const REST_DELTA = 0.25;
const REST_SPEED = 2;

/** 带阻尼弹簧高亮胶囊、磁吸悬浮光晕与立体图标徽章的设置侧栏导航 */
export function SettingsNavList({
  group,
  onSelect,
}: {
  group: SettingsGroup;
  onSelect: (g: SettingsGroup) => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const pillRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<Partial<Record<SettingsGroup, HTMLButtonElement | null>>>({});
  const groupRef = useRef(group);
  groupRef.current = group;

  const [pillReady, setPillReady] = useState(false);
  const [hoverRect, setHoverRect] = useState<NavRect | null>(null);
  const [hoveredGroup, setHoveredGroup] = useState<SettingsGroup | null>(null);

  const spring = useRef({
    x: 0,
    y: 0,
    w: 0,
    h: 0,
    vx: 0,
    vy: 0,
    vw: 0,
    vh: 0,
    tx: 0,
    ty: 0,
    tw: 0,
    th: 0,
    raf: 0,
    last: 0,
    initialized: false,
  });

  const measureItem = useCallback((target: SettingsGroup): NavRect | null => {
    const container = containerRef.current;
    const btn = itemRefs.current[target];
    if (!container || !btn) return null;
    const containerRect = container.getBoundingClientRect();
    const btnRect = btn.getBoundingClientRect();
    if (btnRect.width === 0 && btnRect.height === 0) return null;
    return {
      x: btnRect.left - containerRect.left + container.scrollLeft,
      y: btnRect.top - containerRect.top + container.scrollTop,
      w: btnRect.width,
      h: btnRect.height,
    };
  }, []);

  const applyPillStyle = useCallback((x: number, y: number, w: number, h: number) => {
    const el = pillRef.current;
    if (!el) return;
    el.style.left = `${x}px`;
    el.style.top = `${y}px`;
    el.style.width = `${w}px`;
    el.style.height = `${h}px`;
  }, []);

  const tick = useCallback(
    (now: number) => {
      const s = spring.current;
      const dt = Math.min((now - s.last) / 1000, 1 / 30);
      s.last = now;

      const stepAxis = (pos: number, vel: number, target: number) => {
        const accel = -SPRING_STIFFNESS * (pos - target) - SPRING_DAMPING * vel;
        const nextVel = vel + accel * dt;
        const nextPos = pos + nextVel * dt;
        return [nextPos, nextVel] as const;
      };

      [s.x, s.vx] = stepAxis(s.x, s.vx, s.tx);
      [s.y, s.vy] = stepAxis(s.y, s.vy, s.ty);
      [s.w, s.vw] = stepAxis(s.w, s.vw, s.tw);
      [s.h, s.vh] = stepAxis(s.h, s.vh, s.th);

      const settled =
        Math.abs(s.x - s.tx) < REST_DELTA &&
        Math.abs(s.y - s.ty) < REST_DELTA &&
        Math.abs(s.w - s.tw) < REST_DELTA &&
        Math.abs(s.h - s.th) < REST_DELTA &&
        Math.abs(s.vx) < REST_SPEED &&
        Math.abs(s.vy) < REST_SPEED &&
        Math.abs(s.vw) < REST_SPEED &&
        Math.abs(s.vh) < REST_SPEED;

      if (settled) {
        s.x = s.tx;
        s.y = s.ty;
        s.w = s.tw;
        s.h = s.th;
        s.vx = 0;
        s.vy = 0;
        s.vw = 0;
        s.vh = 0;
        s.raf = 0;
        applyPillStyle(s.x, s.y, s.w, s.h);
        return;
      }

      // 按移动速度施加极轻微的流体拉伸，停止时自然回正
      const stretchY = Math.min(5, Math.abs(s.vy) * 0.004);
      const stretchX = Math.min(6, Math.abs(s.vx) * 0.004);
      applyPillStyle(s.x - stretchX * 0.5, s.y - stretchY * 0.5, s.w + stretchX, s.h + stretchY);
      s.raf = window.requestAnimationFrame(tick);
    },
    [applyPillStyle],
  );

  const syncPill = useCallback(
    (target: SettingsGroup, animate: boolean) => {
      const rect = measureItem(target);
      if (!rect) return;
      const s = spring.current;
      s.tx = rect.x;
      s.ty = rect.y;
      s.tw = rect.w;
      s.th = rect.h;

      if (!s.initialized || !animate || prefersReducedMotion()) {
        s.initialized = true;
        window.cancelAnimationFrame(s.raf);
        s.raf = 0;
        s.x = rect.x;
        s.y = rect.y;
        s.w = rect.w;
        s.h = rect.h;
        s.vx = 0;
        s.vy = 0;
        s.vw = 0;
        s.vh = 0;
        applyPillStyle(rect.x, rect.y, rect.w, rect.h);
        setPillReady(true);
        return;
      }

      setPillReady(true);
      if (!s.raf) {
        s.last = performance.now();
        s.raf = window.requestAnimationFrame(tick);
      }
    },
    [applyPillStyle, measureItem, tick],
  );

  useLayoutEffect(() => {
    syncPill(group, spring.current.initialized);
  }, [group, syncPill]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || typeof ResizeObserver === "undefined") return;
    let first = true;
    const ro = new ResizeObserver(() => {
      if (first) {
        first = false;
        return;
      }
      syncPill(groupRef.current, false);
      setHoverRect((prev) => (prev ? null : prev));
    });
    ro.observe(container);
    const s = spring.current;
    return () => {
      ro.disconnect();
      window.cancelAnimationFrame(s.raf);
      s.raf = 0;
    };
  }, [syncPill]);

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, current: SettingsGroup) => {
    const idx = GROUPS.indexOf(current);
    let nextIdx = -1;
    if (event.key === "ArrowDown" || event.key === "ArrowRight") {
      nextIdx = (idx + 1) % GROUPS.length;
    } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
      nextIdx = (idx - 1 + GROUPS.length) % GROUPS.length;
    } else if (event.key === "Home") {
      nextIdx = 0;
    } else if (event.key === "End") {
      nextIdx = GROUPS.length - 1;
    }
    if (nextIdx < 0) return;
    const next = GROUPS[nextIdx];
    if (!next) return;
    event.preventDefault();
    onSelect(next);
    itemRefs.current[next]?.focus();
  };

  const showHover = hoverRect !== null && hoveredGroup !== null && hoveredGroup !== group;

  return (
    <div
      ref={containerRef}
      onPointerLeave={() => {
        setHoveredGroup(null);
        setHoverRect(null);
      }}
      className="scroll-thin relative isolate flex min-h-0 flex-row gap-1.5 overflow-x-auto pb-1 sm:flex-1 sm:flex-col sm:gap-3.5 sm:overflow-x-hidden sm:overflow-y-auto sm:pb-0"
    >
      {hoverRect && (
        <div
          aria-hidden="true"
          className={cn(
            "settings-nav-hover pointer-events-none absolute z-0 rounded-xl",
            showHover ? "opacity-100" : "opacity-0",
          )}
          style={{
            left: hoverRect.x,
            top: hoverRect.y,
            width: hoverRect.w,
            height: hoverRect.h,
          }}
        />
      )}
      <div
        ref={pillRef}
        aria-hidden="true"
        className={cn(
          "settings-nav-pill pointer-events-none absolute z-0 flex items-center rounded-xl pl-1.5",
          pillReady ? "opacity-100" : "opacity-0",
        )}
      >
        <span aria-hidden="true" className="hidden h-4 w-[3px] rounded-full bg-fg sm:block" />
      </div>

      {NAV_SECTIONS.map((section) => (
        <div key={section.key} className="shrink-0">
          <p
            aria-hidden="true"
            className="hidden px-2.5 pb-1 text-2xs font-medium tracking-wide text-muted sm:block"
          >
            {t.navSections[section.key]}
          </p>
          <ul className="flex shrink-0 flex-row gap-1 sm:flex-col sm:gap-0.5">
            {section.items.map((g) => {
              const active = g === group;
              return (
                <li key={g} className="shrink-0">
                  <button
                    ref={(node) => {
                      itemRefs.current[g] = node;
                    }}
                    type="button"
                    aria-current={active ? "page" : undefined}
                    onClick={() => onSelect(g)}
                    onKeyDown={(e) => onKeyDown(e, g)}
                    onPointerEnter={() => {
                      setHoveredGroup(g);
                      const rect = measureItem(g);
                      if (rect) setHoverRect(rect);
                    }}
                    className={cn(
                      "group relative z-10 flex h-10 w-full cursor-pointer items-center gap-2.5 whitespace-nowrap rounded-xl px-2.5 text-left text-sm transition-[color,transform] duration-150 active:scale-[0.985] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent/50 motion-reduce:transition-none sm:pl-3 sm:pr-2.5",
                      active
                        ? cn("font-medium text-fg", !pillReady && "bg-surface shadow-xs")
                        : "text-control-fg hover:text-fg",
                    )}
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        "grid size-7 shrink-0 place-items-center rounded-lg transition-[transform,background-color,color,box-shadow] duration-200 ease-out motion-reduce:transition-none",
                        active
                          ? "settings-nav-icon-pop bg-fg text-surface shadow-[0_2px_6px_-2px_rgb(0_0_0/0.28)] dark:bg-white/[0.18] dark:text-fg dark:shadow-none dark:ring-1 dark:ring-inset dark:ring-white/[0.18]"
                          : "bg-black/[0.04] text-muted ring-1 ring-inset ring-black/[0.045] group-hover:scale-[1.06] group-hover:bg-black/[0.065] group-hover:text-fg dark:bg-white/[0.06] dark:ring-white/[0.07] dark:group-hover:bg-white/[0.1] dark:group-hover:text-fg",
                      )}
                    >
                      <Icon name={GROUP_ICONS[g]} size="sm" className="shrink-0" />
                    </span>
                    <span className="min-w-0 flex-1 truncate">{t.groups[g]}</span>
                    <span
                      aria-hidden="true"
                      className={cn(
                        "hidden shrink-0 items-center text-muted transition-[opacity,transform] duration-200 ease-out motion-reduce:transition-none sm:inline-flex",
                        active ? "translate-x-0 opacity-100" : "-translate-x-1 opacity-0",
                      )}
                    >
                      <Icon name="chevron-right" size="2xs" className="shrink-0" />
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </div>
  );
}
