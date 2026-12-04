"use client";

import { useRouter } from "next/navigation";
import { type CSSProperties, useCallback, useEffect, useId, useRef, useState } from "react";
import { Icon, type IconName } from "@/components/icons";
import { GlassPanel } from "@/components/layout/glass-panel";
import {
  centerSeamStyle,
  centerShellStyle,
  OUTER_RADIUS,
  SEAM_BLEED,
  sidePanelRadius,
  sidePanelSeamStyle,
  sideShellClass,
} from "@/components/layout/seam";
import { WindowTitleBar } from "@/components/layout/window-controls";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/glass-tabs";
import { Slider } from "@/components/ui/slider";
import { Switch } from "@/components/ui/switch";
import { KnowledgeView } from "@/features/knowledge/knowledge-view";
import { ScheduleSettings } from "@/features/schedules/schedule-settings";
import { strings } from "@/lib/strings";
import { cn } from "@/lib/utils";
import { type ThemeMode, useAppearanceStore } from "@/stores/appearance-store";
import { useSettingsStore } from "@/stores/settings-store";
import { NotificationSettingsSection } from "../notifications/notification-settings";
import { AboutSettings } from "./about-settings";
import { AccountSettings } from "./account-models";
import { AdvancedSettings } from "./advanced-settings";
import { AgentSettings } from "./agent-settings";
import { ArchivedSettings } from "./archived-settings";
import { CapabilitySettings } from "./capability-settings";
import { GROUPS, type SettingsGroup, SettingsNavList } from "./settings-nav";
import {
  Row,
  Section,
  SettingsAlert,
  settingsButtonClass,
  settingsIconButtonClass,
  settingsPrimaryButtonClass,
} from "./settings-section";
import { UsageSettings } from "./usage-settings";

const t = strings.settings;

export type { SettingsGroup };

const THEME_ICONS: Record<ThemeMode, IconName> = {
  system: "monitor",
  light: "sun",
  dark: "moon",
};

function GeneralSettings() {
  const theme = useAppearanceStore((s) => s.theme);
  const setTheme = useAppearanceStore((s) => s.setTheme);
  const glassTint = useAppearanceStore((s) => s.glassTint);
  const setGlassTint = useAppearanceStore((s) => s.setGlassTint);
  const minimizeToTray = useSettingsStore((s) => s.minimizeToTray);
  const saving = useSettingsStore((s) => s.saving);
  const error = useSettingsStore((s) => s.error);
  const patchSettings = useSettingsStore((s) => s.patch);
  const themeLabel = useId();
  const glassPct = Math.round(glassTint * 100);

  return (
    <div className="flex flex-col gap-7">
      {error && <SettingsAlert message={error} />}
      <Section title={t.appearance}>
        <Row icon="sun" label={t.theme} hint={t.themeHint} labelId={themeLabel}>
          <Tabs value={theme} onValueChange={(v) => setTheme(v as ThemeMode)}>
            <TabsList aria-labelledby={themeLabel}>
              {(["system", "light", "dark"] as const).map((m) => (
                <TabsTrigger key={m} value={m} className="px-3 py-1.5 text-xs">
                  <Icon name={THEME_ICONS[m]} size="xs" />
                  {t.themes[m]}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        </Row>
        <Row
          icon="layers"
          label={t.glass}
          hint={t.glassHint}
          badge={
            <span className="rounded-md bg-black/[0.045] px-1.5 py-0.5 text-2xs font-medium text-muted tabular-nums dark:bg-white/[0.07]">
              {glassPct}%
            </span>
          }
        >
          <div className="flex items-center gap-3 text-xs text-muted">
            <span className="select-none">{t.glassClear}</span>
            <Slider
              ariaLabel={t.glass}
              min={0}
              max={100}
              value={glassPct}
              onValueChange={(v) => setGlassTint(v / 100)}
            />
            <span className="select-none">{t.glassTinted}</span>
          </div>
        </Row>
        <Row icon="globe" label={t.language}>
          <span className="inline-flex h-8 items-center rounded-lg bg-black/[0.035] px-3 text-sm text-fg dark:bg-white/[0.06]">
            {t.languageValue}
          </span>
        </Row>
      </Section>
      <Section title={t.startup}>
        <Row icon="window" label={t.minimizeToTray} hint={t.minimizeToTrayHint}>
          <Switch
            ariaLabel={t.minimizeToTray}
            checked={minimizeToTray}
            disabled={saving}
            onCheckedChange={(checked) => void patchSettings({ minimizeToTray: checked })}
          />
        </Row>
      </Section>
      <NotificationSettingsSection />
    </div>
  );
}

// 设置（第 18 章）：与主界面同样的吸附样式——左侧导航与右侧内容是贴合的两块液态玻璃，接缝处直角 + 平滑凹口、无缝隙。
// 通用（外观、启动与窗口、通知与提示音，通知见 ADR 0023）、账号、用量、智能体、归档、能力中心（ADR 0017）、高级、关于共八个分组。

/** 地址中的 `?group=<分组>`（如侧栏菜单的“用量”打开 `/settings/?group=usage`）；无效值返回 null */
export function groupFromSearch(search: string): SettingsGroup | null {
  const g = new URLSearchParams(search).get("group");
  if (g === "models") return "agent";
  if (g === "update") return "about";
  return g && (GROUPS as string[]).includes(g) ? (g as SettingsGroup) : null;
}

export function SettingsView() {
  const router = useRouter();
  const advancedEnabled = useSettingsStore((s) => s.advancedEnabled);
  const loadSettings = useSettingsStore((s) => s.load);
  const patchSettings = useSettingsStore((s) => s.patch);
  const [group, setGroup] = useState<SettingsGroup>("general");
  const [scrolled, setScrolled] = useState(false);
  const [knowledgeSettingsOpen, setKnowledgeSettingsOpen] = useState(false);
  const [knowledgeCreateOpen, setKnowledgeCreateOpen] = useState(false);
  const [knowledgeRefreshSeq, setKnowledgeRefreshSeq] = useState(0);
  const [scheduleHeaderCreateVisible, setScheduleHeaderCreateVisible] = useState(false);
  const [scheduleCreateSeq, setScheduleCreateSeq] = useState(0);
  const scrollRef = useRef<HTMLDivElement>(null);
  // 静态导出没有服务端：在客户端读查询参数选中分组（不用 useSearchParams，免去 Suspense 边界）
  useEffect(() => {
    const g = groupFromSearch(window.location.search);
    if (g) setGroup(g);
  }, []);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  const selectGroup = useCallback((next: SettingsGroup) => {
    setGroup(next);
    setScrolled(false);
    if (next !== "schedules") setScheduleHeaderCreateVisible(false);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, []);

  const contentWidthClass =
    group === "knowledge" || group === "schedules"
      ? "max-w-[960px]"
      : group === "usage" || group === "capabilities"
        ? "max-w-[840px]"
        : "max-w-[740px]";

  return (
    <div className="flex h-screen w-screen flex-col gap-2 overflow-hidden px-2 pb-2 text-fg">
      {/* 主窗口没有系统标题栏：顶部细条可拖动窗口，窗口按钮贴在右上角（浏览器预览中只留上边距） */}
      <WindowTitleBar className="-mx-2 h-9" />
      <div className="flex min-h-0 flex-1 flex-col gap-2 sm:flex-row sm:gap-0">
        <div
          className={cn(sideShellClass, "min-w-0 max-sm:rounded-2xl! sm:w-60")}
          style={{ borderRadius: sidePanelRadius("left") }}
        >
          <div
            aria-hidden
            className="seam-mask pointer-events-none absolute inset-0 -z-10 overflow-hidden max-sm:[--nr:0px]! max-sm:rounded-2xl!"
            style={sidePanelSeamStyle("left")}
          >
            <GlassPanel
              className="h-full w-full shrink-0 shadow-none sm:w-[calc(15rem+var(--settings-seam-bleed))] sm:rounded-r-none!"
              style={{ "--settings-seam-bleed": `${SEAM_BLEED}px` } as CSSProperties}
            />
            <div className="settings-sidebar-surface absolute inset-0" />
          </div>
          <nav
            aria-label={t.title}
            className="flex h-full min-h-0 w-full flex-col gap-3 p-3 sm:gap-4 sm:p-3.5"
          >
            <div className="flex items-center justify-between gap-2 sm:flex-col sm:items-stretch sm:gap-3.5 sm:border-b sm:border-black/[0.055] sm:pb-3.5 dark:sm:border-white/[0.06]">
              <button
                type="button"
                aria-label={t.back}
                onClick={() => router.push("/")}
                className="group inline-flex h-7 w-fit cursor-pointer items-center gap-1 rounded-full bg-surface/85 pr-3 pl-2 text-xs font-medium text-control-fg shadow-[0_1px_2px_rgb(0_0_0/0.04)] ring-1 ring-inset ring-black/[0.07] transition-[background-color,color,box-shadow,transform] duration-150 hover:bg-surface hover:text-fg hover:shadow-[0_2px_6px_-2px_rgb(0_0_0/0.1)] active:scale-[0.97] focus-visible:outline-2 focus-visible:outline-accent/50 motion-reduce:transition-none dark:bg-white/[0.07] dark:shadow-none dark:ring-white/[0.09] dark:hover:bg-white/[0.12]"
              >
                <Icon
                  name="chevron-left"
                  size="xs"
                  className="shrink-0 transition-transform duration-200 ease-out group-hover:-translate-x-0.5 motion-reduce:transition-none"
                />
                <span>{t.back}</span>
              </button>
              <h1 className="px-1.5 text-xl font-semibold tracking-tight text-fg">{t.title}</h1>
            </div>
            <SettingsNavList group={group} onSelect={selectGroup} />
          </nav>
        </div>
        <main
          aria-label={t.groups[group]}
          className="relative isolate flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden max-sm:rounded-2xl!"
          style={centerShellStyle(true, false)}
        >
          {/* 与主界面一致：接缝遮罩只套在背景层，前景滚动画布上下避开 6px 凹口并保持实色 ClearType 纸面 */}
          <div
            aria-hidden
            className="seam-mask -z-10 pointer-events-none absolute inset-0 overflow-hidden max-sm:[--nl:0px]! max-sm:rounded-2xl!"
            style={centerSeamStyle(true, false)}
          >
            <GlassPanel
              backdrop={false}
              radius={OUTER_RADIUS}
              className="absolute inset-y-0 shadow-none"
              style={{ position: "absolute", left: -SEAM_BLEED, right: 0 }}
            />
            <div className="absolute inset-0 bg-[var(--settings-canvas)]" />
          </div>
          <div
            ref={scrollRef}
            onScroll={(e) => {
              const next = e.currentTarget.scrollTop > 8;
              if (next !== scrolled) setScrolled(next);
            }}
            className="scroll-thin my-[6px] min-h-0 flex-1 overflow-y-auto bg-[var(--settings-canvas)] [scrollbar-gutter:stable]"
          >
            <header
              className={cn(
                "sticky top-0 z-20 transition-[border-color,background-color] duration-200 motion-reduce:transition-none",
                scrolled
                  ? "settings-sticky-header border-b border-black/[0.06] dark:border-white/[0.07]"
                  : "border-b border-transparent bg-transparent",
              )}
            >
              <div
                className={cn(
                  "mx-auto flex w-full min-w-0 items-center justify-between gap-4 px-5 pt-[18px] pb-4 sm:px-8",
                  contentWidthClass,
                )}
              >
                <div className="min-w-0">
                  <h2 className="text-2xl font-semibold tracking-tight text-fg">
                    {t.groups[group]}
                  </h2>
                  <p className="mt-1 text-xs text-muted">{t.groupDescriptions[group]}</p>
                </div>
                {group === "advanced" && (
                  <div className="flex shrink-0 items-center gap-2.5">
                    <Switch
                      ariaLabel={strings.settings.ssh.enable}
                      checked={advancedEnabled}
                      onCheckedChange={(checked) =>
                        void patchSettings({ advancedEnabled: checked })
                      }
                    />
                  </div>
                )}
                {group === "knowledge" && (
                  <div className="flex shrink-0 items-center gap-2">
                    <button
                      type="button"
                      aria-label={strings.knowledge.refresh}
                      onClick={() => setKnowledgeRefreshSeq((n) => n + 1)}
                      className={cn(
                        settingsIconButtonClass,
                        "bg-surface shadow-[0_1px_2px_rgb(0_0_0/0.05)] ring-1 ring-inset ring-black/[0.08] dark:bg-white/[0.07] dark:shadow-none dark:ring-white/[0.1]",
                      )}
                    >
                      <Icon name="refresh" size="sm" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setKnowledgeCreateOpen(true)}
                      className={settingsPrimaryButtonClass}
                    >
                      <Icon name="plus" size="sm" />
                      <span>{strings.knowledge.createAction}</span>
                    </button>
                    <button
                      type="button"
                      aria-label={strings.knowledge.settingsAriaLabel}
                      onClick={() => setKnowledgeSettingsOpen(true)}
                      className={settingsButtonClass}
                    >
                      <Icon name="settings" size="sm" />
                      <span>{strings.knowledge.settingsAction}</span>
                    </button>
                  </div>
                )}
                {group === "schedules" && scheduleHeaderCreateVisible && (
                  <div className="flex shrink-0 items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setScheduleCreateSeq((n) => n + 1)}
                      className={settingsPrimaryButtonClass}
                    >
                      <Icon name="plus" size="sm" />
                      <span>{strings.schedules.create}</span>
                    </button>
                  </div>
                )}
              </div>
            </header>
            <div
              key={group}
              className={cn(
                "settings-pane-in mx-auto flex w-full min-w-0 flex-col gap-7 px-5 pt-2 pb-12 sm:px-8",
                contentWidthClass,
              )}
            >
              {group === "general" ? (
                <GeneralSettings />
              ) : group === "account" ? (
                <AccountSettings />
              ) : group === "usage" ? (
                <UsageSettings />
              ) : group === "agent" ? (
                <AgentSettings />
              ) : group === "knowledge" ? (
                <KnowledgeView
                  settingsOpen={knowledgeSettingsOpen}
                  onSettingsOpenChange={setKnowledgeSettingsOpen}
                  createOpen={knowledgeCreateOpen}
                  onCreateOpenChange={setKnowledgeCreateOpen}
                  refreshTrigger={knowledgeRefreshSeq}
                />
              ) : group === "archived" ? (
                <ArchivedSettings />
              ) : group === "capabilities" ? (
                <CapabilitySettings />
              ) : group === "schedules" ? (
                <ScheduleSettings
                  createTrigger={scheduleCreateSeq}
                  onHeaderCreateVisibleChange={setScheduleHeaderCreateVisible}
                />
              ) : group === "advanced" ? (
                <AdvancedSettings enabled={advancedEnabled} />
              ) : (
                <AboutSettings />
              )}
            </div>
          </div>
        </main>
      </div>
    </div>
  );
}
