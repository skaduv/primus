"use client";

import type { MarketKind } from "@primus/protocol";
import { useEffect, useId, useState } from "react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/glass-tabs";
import { strings } from "@/lib/strings";
import { McpSettings } from "../capabilities/mcp-settings";
import { MarketView } from "../market/market-view";
import { settingsButtonClass } from "./settings-section";

// 设置·能力中心（ADR 0017、ADR 0024 第 9 节）：Skills | MCP | 插件，各自呈现对应市场。
// 能力中心里的安装一律是全局的（`<用户根>` 与 Core 用户目录），这里不提供工作区选择、项目级安装或信任开关
// （工作区信任只在打开工作区时单独确认）。地址 `/settings/?group=capabilities&tab=<页签>` 直接打开某个页签。

const t = strings.settings.capabilityExtras;
export const CAPABILITY_TABS = ["skills", "mcp", "plugins"] as const;
export type CapabilityTab = (typeof CAPABILITY_TABS)[number];
const MARKET_KINDS: Record<CapabilityTab, MarketKind> = {
  skills: "skill",
  mcp: "mcp",
  plugins: "plugin",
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
  const mcpConfigId = useId();
  const select = (next: CapabilityTab) => {
    setTab(next);
    setVisited((prev) => (prev.has(next) ? prev : new Set([...prev, next])));
  };

  // 静态导出没有服务端：先读查询参数，再加载选中的市场
  // biome-ignore lint/correctness/useExhaustiveDependencies: 只在挂载时读取一次
  useEffect(() => {
    select(tabFromSearch(window.location.search) ?? DEFAULT_TAB);
  }, []);

  return (
    <Tabs
      className="w-full min-w-0 gap-6"
      value={tab}
      onValueChange={(value) => select(value as CapabilityTab)}
    >
      <TabsList aria-label={strings.settings.groups.capabilities} className="self-start">
        {CAPABILITY_TABS.map((key) => (
          <TabsTrigger key={key} value={key}>
            {t.tabs[key]}
          </TabsTrigger>
        ))}
      </TabsList>
      {CAPABILITY_TABS.filter((key) => visited.has(key)).map((key) => (
        <TabsContent
          key={key}
          value={key}
          forceMount
          hidden={tab !== key}
          className="settings-pane-in min-w-0 w-full space-y-6"
        >
          {key === "mcp" && (
            <>
              <button
                type="button"
                className={settingsButtonClass}
                aria-expanded={mcpConfigOpen}
                aria-controls={mcpConfigId}
                onClick={() => setMcpConfigOpen((open) => !open)}
              >
                {mcpConfigOpen ? t.backToMcpMarket : t.localMcpConfig}
              </button>
              <div id={mcpConfigId} hidden={!mcpConfigOpen}>
                {mcpConfigOpen && <McpSettings />}
              </div>
            </>
          )}
          <div hidden={key === "mcp" && mcpConfigOpen}>
            <MarketView
              kind={MARKET_KINDS[key]}
              active={tab === key && (key !== "mcp" || !mcpConfigOpen)}
            />
          </div>
        </TabsContent>
      ))}
    </Tabs>
  );
}
