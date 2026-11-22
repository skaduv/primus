"use client";

import { useEffect, useState } from "react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/glass-tabs";
import { strings } from "@/lib/strings";
import { McpSettings } from "../capabilities/mcp-settings";
import { SkillsSettings } from "../capabilities/skills-settings";
import { MarketView } from "../market/market-view";
import { Section } from "./settings-section";

// 设置·能力中心（ADR 0017、ADR 0024 第 9 节）：市场 | 技能 | MCP | 插件，默认打开市场；原“连接器”并入插件。
// 能力中心里的安装一律是全局的（`<用户根>` 与 Core 用户目录），这里不提供工作区选择、项目级安装或信任开关
// （工作区信任只在打开工作区时单独确认）。地址 `/settings/?group=capabilities&tab=<页签>` 直接打开某个页签。

const t = strings.settings.capabilityExtras;
export const CAPABILITY_TABS = ["market", "skills", "mcp", "plugins"] as const;
export type CapabilityTab = (typeof CAPABILITY_TABS)[number];

/** 地址中的 `?tab=<页签>`；旧的 `connectors` 打开插件；无效值返回 null */
export function tabFromSearch(search: string): CapabilityTab | null {
  const v = new URLSearchParams(search).get("tab");
  if (v === "connectors") return "plugins";
  return v && (CAPABILITY_TABS as readonly string[]).includes(v) ? (v as CapabilityTab) : null;
}

export function CapabilitySettings() {
  const [tab, setTab] = useState<CapabilityTab>("market");
  // 访问过的页签保持挂载（只是隐藏）：切走再回来，技能的暂存确认进度与 MCP 的编辑状态都还在
  const [visited, setVisited] = useState<ReadonlySet<CapabilityTab>>(() => new Set(["market"]));
  const select = (next: CapabilityTab) => {
    setTab(next);
    setVisited((prev) => (prev.has(next) ? prev : new Set([...prev, next])));
  };

  // 静态导出没有服务端：在客户端读查询参数选中页签
  // biome-ignore lint/correctness/useExhaustiveDependencies: 只在挂载时读取一次
  useEffect(() => {
    const initial = tabFromSearch(window.location.search);
    if (initial) select(initial);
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
          {key === "market" && <MarketView />}
          {key === "skills" && <SkillsSettings />}
          {key === "mcp" && <McpSettings />}
          {key === "plugins" && (
            <Section title={t.pluginsTitle}>
              <p role="status" className="px-4 py-4 text-xs text-muted">
                {t.pluginsEmpty}
              </p>
            </Section>
          )}
        </TabsContent>
      ))}
    </Tabs>
  );
}
