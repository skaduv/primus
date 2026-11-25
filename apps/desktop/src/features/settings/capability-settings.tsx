"use client";

import type { MarketKind } from "@primus/protocol";
import { useEffect, useId, useState } from "react";
import { Icon, type IconName } from "@/components/icons";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/glass-tabs";
import { Tooltip } from "@/components/ui/tooltip";
import { strings } from "@/lib/strings";
import { cn } from "@/lib/utils";
import { McpSettings } from "../capabilities/mcp-settings";
import { ExpandableSearch } from "../market/expandable-search";
import { MarketView } from "../market/market-view";
import { settingsButtonClass, settingsIconButtonClass } from "./settings-section";

// 设置·能力中心（ADR 0017、ADR 0024 第 9 节）：Skills | MCP | 插件，各自呈现已安装管理与对应市场。
// 能力中心里的安装一律是全局的（`<用户根>` 与 Core 用户目录），这里不提供工作区选择、项目级安装或信任开关
// （工作区信任只在打开工作区时单独确认）。地址 `/settings/?group=capabilities&tab=<页签>` 直接打开某个页签。

const t = strings.settings.capabilityExtras;
const tm = strings.settings.market;
export const CAPABILITY_TABS = ["skills", "mcp", "plugins"] as const;
export type CapabilityTab = (typeof CAPABILITY_TABS)[number];
const MARKET_KINDS: Record<CapabilityTab, MarketKind> = {
  skills: "skill",
  mcp: "mcp",
  plugins: "plugin",
};
const TAB_ICONS: Record<CapabilityTab, IconName> = {
  skills: "bulb",
  mcp: "server",
  plugins: "puzzle",
};
const DEFAULT_TAB: CapabilityTab = "skills";

/** 地址中的 `?tab=<页签>`；兼容旧市场和连接器入口，无效值返回 null */
export function tabFromSearch(search: string): CapabilityTab | null {
  const v = new URLSearchParams(search).get("tab");
  if (v === "market") return DEFAULT_TAB;
  if (v === "connectors") return "plugins";
  return v && (CAPABILITY_TABS as readonly string[]).includes(v) ? (v as CapabilityTab) : null;
}

export function CapabilitySettings() {
  const [tab, setTab] = useState<CapabilityTab>(DEFAULT_TAB);
  // 访问过的市场保持挂载：切换时保留搜索条件和正在进行的安装状态
  const [visited, setVisited] = useState<ReadonlySet<CapabilityTab>>(() => new Set());
  const [mcpConfigOpen, setMcpConfigOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [queries, setQueries] = useState<Record<CapabilityTab, string>>({
    skills: "",
    mcp: "",
    plugins: "",
  });
  const [refreshSeq, setRefreshSeq] = useState<Record<CapabilityTab, number>>({
    skills: 0,
    mcp: 0,
    plugins: 0,
  });
  const [loadingByTab, setLoadingByTab] = useState<Record<CapabilityTab, boolean>>({
    skills: false,
    mcp: false,
    plugins: false,
  });
  const mcpConfigId = useId();
  const select = (next: CapabilityTab) => {
    setTab(next);
    setVisited((prev) => (prev.has(next) ? prev : new Set([...prev, next])));
    setSearchOpen(Boolean(queries[next]));
  };

  // 静态导出没有服务端：先读查询参数，再加载选中的市场
  // biome-ignore lint/correctness/useExhaustiveDependencies: 只在挂载时读取一次
  useEffect(() => {
    select(tabFromSearch(window.location.search) ?? DEFAULT_TAB);
  }, []);

  const currentKind = MARKET_KINDS[tab];
  const showingLocalMcp = tab === "mcp" && mcpConfigOpen;
  const currentLoading = loadingByTab[tab];

  return (
    <Tabs
      className="w-full min-w-0 gap-5"
      value={tab}
      onValueChange={(value) => select(value as CapabilityTab)}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <TabsList aria-label={strings.settings.groups.capabilities}>
          {CAPABILITY_TABS.map((key) => (
            <TabsTrigger key={key} value={key} className="px-3 py-1.5 text-xs">
              <Icon name={TAB_ICONS[key]} size="xs" />
              {t.tabs[key]}
            </TabsTrigger>
          ))}
        </TabsList>
        <div className="ml-auto flex items-center gap-2">
          {tab === "mcp" && (
            <button
              type="button"
              className={cn(settingsButtonClass, "h-8 text-xs")}
              aria-expanded={mcpConfigOpen}
              aria-controls={mcpConfigId}
              onClick={() => setMcpConfigOpen((open) => !open)}
            >
              <Icon name={mcpConfigOpen ? "chevron-left" : "tuning"} size="xs" />
              {mcpConfigOpen ? t.backToMcpMarket : t.localMcpConfig}
            </button>
          )}
          {!showingLocalMcp && (
            <>
              <ExpandableSearch
                value={queries[tab]}
                open={searchOpen}
                onOpenChange={setSearchOpen}
                onChange={(q) => setQueries((prev) => ({ ...prev, [tab]: q }))}
                label={tm.searchLabel}
                placeholder={tm.searchPlaceholders[currentKind]}
                clearLabel={tm.clearSearch}
                closeLabel={tm.closeSearch}
              />
              <Tooltip content={tm.refresh}>
                <button
                  type="button"
                  aria-label={tm.refresh}
                  disabled={currentLoading}
                  onClick={() => setRefreshSeq((prev) => ({ ...prev, [tab]: prev[tab] + 1 }))}
                  className={cn(
                    settingsIconButtonClass,
                    "bg-surface shadow-[0_1px_2px_rgb(0_0_0/0.05)] ring-1 ring-inset ring-black/[0.08] dark:bg-white/[0.07] dark:shadow-none dark:ring-white/[0.1]",
                  )}
                >
                  <Icon
                    name={currentLoading ? "loader" : "refresh"}
                    size="sm"
                    className={cn(currentLoading && "session-spinner")}
                  />
                </button>
              </Tooltip>
            </>
          )}
        </div>
      </div>

      {CAPABILITY_TABS.filter((key) => visited.has(key)).map((key) => (
        <TabsContent
          key={key}
          value={key}
          forceMount
          hidden={tab !== key}
          className="settings-pane-in min-w-0 w-full space-y-5"
        >
          {key === "mcp" && (
            <div id={mcpConfigId} hidden={!mcpConfigOpen}>
              {mcpConfigOpen && <McpSettings />}
            </div>
          )}
          <div hidden={key === "mcp" && mcpConfigOpen}>
            <MarketView
              kind={MARKET_KINDS[key]}
              active={tab === key && (key !== "mcp" || !mcpConfigOpen)}
              hideToolbar
              externalQuery={queries[key]}
              onExternalQueryChange={(q) => setQueries((prev) => ({ ...prev, [key]: q }))}
              refreshTrigger={refreshSeq[key]}
              onLoadingChange={(loading) =>
                setLoadingByTab((prev) =>
                  prev[key] === loading ? prev : { ...prev, [key]: loading },
                )
              }
            />
          </div>
        </TabsContent>
      ))}
    </Tabs>
  );
}
