"use client";

import { useRouter } from "next/navigation";
import { Icon } from "@/components/icons";
import { GlassButton } from "@/components/ui/glass-button";
import {
  GlassPopover,
  GlassPopoverContent,
  GlassPopoverItem,
  GlassPopoverSeparator,
  GlassPopoverTrigger,
} from "@/components/ui/glass-popover";
import { SessionList } from "@/features/sessions/session-list";
import { useSessionsStore } from "@/features/sessions/sessions-store";
import { strings } from "@/lib/strings";
import { GlassPanel, glassButtonClass, toolbarButtonClass, useGlassStyle } from "./glass-panel";
import { seamBleedStyle, sidePanelRadius, sidePanelSeamStyle, sideShellClass } from "./seam";

const t = strings.layout;

// 左栏（默认 232px，可拖动、可收起，第 16.2 节）：新会话 · 搜索 · 会话列表 · 设置菜单。
// 工作区在中央输入框上方选择；会话列表读取薄壳的会话索引（ADR 0006）。宽度由 AppShell 按视口计算后传入。
export function SessionsSidebar({ width }: { width: number }) {
  const router = useRouter();
  const glass = useGlassStyle();
  const newTab = useSessionsStore((s) => s.newTab);

  return (
    <div className={sideShellClass} style={{ width, borderRadius: sidePanelRadius("left") }}>
      <div
        aria-hidden
        className="seam-mask pointer-events-none absolute inset-0 -z-10 overflow-hidden"
        style={sidePanelSeamStyle("left")}
      >
        <GlassPanel className="h-full shrink-0 shadow-none" style={seamBleedStyle("left", width)} />
      </div>
      <nav aria-label={t.sessions} className="flex h-full min-h-0 w-full flex-col gap-3 p-3">
        <GlassButton
          variant="capsule"
          size={36}
          {...glass}
          className={`w-full not-dark:text-ink ${glassButtonClass}`}
          onClick={newTab}
        >
          <Icon name="compose" />
          <span className="text-sm font-medium">{t.newSession}</span>
        </GlassButton>

        {/* 搜索 + 会话列表 */}
        <SessionList />

        {/* 设置入口：先展开菜单（账户 · 用量 · 能力中心 · 设置）；“用量”是设置中的一个分组，直接打开设置页的该分组 */}
        <div className="flex items-center">
          <GlassPopover>
            <GlassPopoverTrigger asChild>
              <GlassButton
                size={32}
                {...glass}
                aria-label={t.settings}
                className={`${toolbarButtonClass} not-dark:text-control-fg`}
              >
                <Icon name="settings" />
              </GlassButton>
            </GlassPopoverTrigger>
            <GlassPopoverContent side="top" sideOffset={8} tint={0.78} minWidth={168}>
              <GlassPopoverItem
                icon={<Icon name="user" />}
                label={t.menuAccount}
                onSelect={() => router.push("/settings/?group=account")}
              />
              <GlassPopoverItem
                icon={<Icon name="layers" />}
                label={t.menuKnowledge}
                onSelect={() => router.push("/settings/?group=knowledge")}
              />
              <GlassPopoverItem
                icon={<Icon name="chart" />}
                label={t.menuUsage}
                onSelect={() => router.push("/settings/?group=usage")}
              />
              <GlassPopoverItem
                icon={<Icon name="puzzle" />}
                label={t.menuCapabilities}
                onSelect={() => router.push("/settings/?group=capabilities")}
              />
              <GlassPopoverSeparator />
              <GlassPopoverItem
                icon={<Icon name="settings" />}
                label={t.menuSettings}
                onSelect={() => router.push("/settings/")}
              />
            </GlassPopoverContent>
          </GlassPopover>
        </div>
      </nav>
    </div>
  );
}
