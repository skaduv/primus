"use client";

import {
  localized,
  type MarketArch,
  type MarketEntry,
  type MarketIndex,
  type MarketKind,
  type MarketVersion,
  missingRequiredEnv,
  parseMarketIndex,
  versionPackages,
} from "@primus/protocol";
import MarkdownIt from "markdown-it";
import { Dialog } from "radix-ui";
import { type MouseEvent, useEffect, useMemo, useRef, useState } from "react";
import { useExternalLinkConfirm } from "@/components/external-link-confirm";
import { Icon } from "@/components/icons";
import {
  GlassDialog,
  GlassDialogClose,
  GlassDialogContent,
  GlassDialogDescription,
  GlassDialogTitle,
} from "@/components/ui/glass-dialog";
import { Tooltip } from "@/components/ui/tooltip";
import {
  getPlatform,
  MARKET_INTEGRITY,
  type MarketIndexFetch,
  type MarketInstalled,
  type Platform,
} from "@/lib/platform";
import { strings } from "@/lib/strings";
import { cn } from "@/lib/utils";
import { fill } from "../capabilities/ui";
import { Badge, errorText } from "../settings/account-models";
import {
  SettingsAlert,
  SettingsSelect,
  StatusPill,
  settingsButtonClass,
  settingsDangerButtonClass,
  settingsIconButtonClass,
  settingsPrimaryButtonClass,
} from "../settings/settings-section";
import { ExpandableSearch } from "./expandable-search";
import {
  categoryTitle,
  type EntryState,
  entryState,
  findInstalled,
  type InstalledItem,
  type MarketFilter,
  type MarketSort,
  partitionKindEntries,
} from "./market-logic";
import { McpEnvForm } from "./mcp-env-form";
import {
  archOf,
  installMarketMcp,
  type McpTestResult,
  missingServers,
  reconcileMarketMcp,
  saveMarketEnv,
  serverName,
  staleServers,
  testMarketMcp,
  uninstallMarketMcp,
} from "./mcp-install";
import { PluginChannelPanel } from "./plugin-channel-panel";
import { installPlugin, setPluginEnabled, uninstallPlugin } from "./plugin-connection";
import { type PluginAction, PluginConnectionPanel } from "./plugin-connection-panel";

// 能力中心·已安装与市场（ADR 0024 第 9 节）：
// - 三类（Skills / MCP / 插件）各自隔离，每类严格分为「上方已安装」与「下方市场」两个互斥区块；
// - 已安装条目统一在上方管理（更新、修复、启停、连接、卸载），不再重复出现在下方市场网格；
// - 离线或索引失败时，三类均照常拉取本地已安装记录，确保用户始终可管理已安装能力。

const t = strings.settings.market;
const tm = t.mcp;
const tp = t.plugin;

/** 连接测试：进行中、或结果 */
type TestState = "testing" | McpTestResult;
type ViewFilter = Omit<MarketFilter, "kind">;
const SORTS: MarketSort[] = ["recommended", "newest", "updated"];

// README 不可信：不渲染原始 HTML（标签按文本转义），不加载远程图片
const md = new MarkdownIt({ html: false, linkify: true, breaks: false, typographer: false });
md.disable("image");

function formatDate(seconds: number, withTime = false): string {
  const d = new Date(seconds * 1000);
  return withTime ? d.toLocaleString("zh-CN") : d.toLocaleDateString("zh-CN");
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

interface Loaded {
  index: MarketIndex;
  skipped: number;
  fetch: MarketIndexFetch;
}

type BusyState = {
  name: string;
  action: "install" | "uninstall" | "other";
};

const cardInstallPillClass =
  "inline-flex h-7 shrink-0 cursor-pointer items-center justify-center gap-1 rounded-full bg-black/[0.06] px-3 text-xs font-medium text-fg transition-[background-color,color,transform] duration-150 enabled:hover:bg-fg enabled:hover:text-surface enabled:active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/45 disabled:cursor-not-allowed disabled:opacity-45 motion-reduce:transition-none dark:bg-white/[0.1] dark:enabled:hover:bg-fg dark:enabled:hover:text-surface";

const compactButtonClass = cn(settingsButtonClass, "h-7 rounded-full px-3 text-xs");
const INSTALLED_COLLAPSE_LIMIT = 4;

export function MarketView({
  kind,
  active = true,
  hideToolbar = false,
  externalQuery,
  onExternalQueryChange,
  refreshTrigger = 0,
  onLoadingChange,
}: {
  kind: MarketKind;
  active?: boolean;
  hideToolbar?: boolean;
  externalQuery?: string;
  onExternalQueryChange?: (query: string) => void;
  refreshTrigger?: number;
  onLoadingChange?: (loading: boolean) => void;
}) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [installed, setInstalled] = useState<ReadonlyMap<string, MarketInstalled>>(new Map());
  const [appVersion, setAppVersion] = useState<string | null>(null);
  const [filter, setFilter] = useState<ViewFilter>({
    query: "",
    category: null,
    sort: "recommended",
  });
  const [searchOpen, setSearchOpen] = useState(false);
  const [installedExpanded, setInstalledExpanded] = useState(false);
  const [busy, setBusy] = useState<BusyState | null>(null);
  const [pendingUninstall, setPendingUninstall] = useState<Pick<
    MarketEntry,
    "kind" | "name" | "title"
  > | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<{ title: string; message: string } | null>(null);
  const [detail, setDetail] = useState<string | null>(null);
  const [arch, setArch] = useState<MarketArch | null>(null);
  const [lostServers, setLostServers] = useState<ReadonlySet<string>>(new Set());
  const [tests, setTests] = useState<Record<string, TestState>>({});
  const seq = useRef(0);
  const prevRefreshRef = useRef(refreshTrigger);

  /** 最近一次读到的索引：对账时据此找已安装版本的模板 */
  const indexRef = useRef<MarketIndex | null>(null);
  /** 最近一次提交的已安装记录：配置读取失败时据此保留仍对应同一次安装的已知损坏标记 */
  const installedRef = useRef<ReadonlyMap<string, MarketInstalled>>(new Map());
  /** 已安装列表的代次：每次开始读列表前加一，只有最新一次的结果能提交 */
  const listGen = useRef(0);
  /** 正在进行的安装、卸载或保存（同步加锁：第一次 await 之前就拒绝重复操作） */
  const acting = useRef(false);

  const query = externalQuery ?? filter.query;
  const setQuery = (next: string) => {
    if (onExternalQueryChange) onExternalQueryChange(next);
    else setFilter((f) => ({ ...f, query: next }));
  };

  useEffect(() => {
    onLoadingChange?.(loading);
  }, [loading, onLoadingChange]);

  /**
   * 已安装列表与 mcp.json 对账：运行时路径或安装目录变了就改写启动字段；没有服务器条目、或启动参数与已安装版本的
   * 模板不一致的 MCP 记下来标为已损坏（修复即按模板重写）
   */
  const syncInstalled = async (platform: Platform, list: MarketInstalled[], gen: number) => {
    const stale = () => gen !== listGen.current;
    if (stale()) return;
    const prevInstalled = installedRef.current;
    const nextInstalled = new Map(list.filter((e) => e.kind === kind).map((e) => [e.name, e]));
    installedRef.current = nextInstalled;
    setInstalled(nextInstalled);
    if (kind !== "mcp") return;
    if (nextInstalled.size === 0) {
      setLostServers(new Set());
      return;
    }
    try {
      await reconcileMarketMcp(platform, list, stale);
    } catch (e) {
      // 只记错误类型：解析 mcp.json 的错误说明可能带出原文片段（其中有明文保存的 Key）
      console.warn(fill(tm.reconcileFailed, { message: e instanceof Error ? e.name : "" }));
    }
    try {
      const file = await platform.mcpConfigRead();
      if (stale()) return;
      const lost = missingServers(file.text, list);
      const index = indexRef.current;
      const templateFor = (inst: MarketInstalled) =>
        index?.entries
          .find((e) => e.kind === "mcp" && e.name.toLowerCase() === inst.name.toLowerCase())
          ?.versions.find((v) => v.version === inst.version)?.mcp;
      for (const name of staleServers(file.text, list, templateFor)) lost.add(name);
      setLostServers(lost);
      setActionError((prev) => (prev?.title === tm.configCheckFailed ? null : prev));
    } catch {
      if (stale()) return;
      setLostServers((prev) => {
        const kept = new Set<string>();
        for (const name of prev) {
          const oldRec = prevInstalled.get(name);
          const curRec = nextInstalled.get(name);
          if (
            oldRec &&
            curRec &&
            curRec.kind === "mcp" &&
            !curRec.missing &&
            oldRec.version === curRec.version &&
            oldRec.dir === curRec.dir &&
            oldRec.installId === curRec.installId
          ) {
            kept.add(name);
          }
        }
        return kept;
      });
      setActionError({
        title: tm.configCheckFailed,
        message: tm.configCheckHint,
      });
    }
  };

  const refreshInstalled = async () => {
    const gen = ++listGen.current;
    const platform = await getPlatform();
    await syncInstalled(platform, await platform.marketInstalledList(), gen);
  };

  const load = async (force: boolean) => {
    const mine = ++seq.current;
    setLoading(true);
    try {
      const platform = await getPlatform();
      const [fetched, app] = await Promise.all([
        platform.marketIndexFetch(force),
        platform.appInfo().catch(() => null),
      ]);
      if (mine !== seq.current) return;
      // 浏览器预览的版本号不是真实版本：兼容性只看范围是否合法
      setAppVersion(app && app.runtime === "tauri" ? app.appVersion : null);
      setArch(archOf(app?.arch));
      let raw: unknown;
      try {
        raw = JSON.parse(fetched.text);
      } catch (e) {
        await refreshInstalled();
        throw new Error(fill(t.invalid, { message: errorText(e, "JSON") }));
      }
      const parsed = parseMarketIndex(raw);
      if (parsed.ok) indexRef.current = parsed.index;
      await refreshInstalled();
      if (mine !== seq.current) return;
      if (!parsed.ok) throw new Error(fill(t.invalid, { message: parsed.errors[0] ?? "" }));
      if (parsed.warnings.length) console.warn("[market] 跳过不合格的条目：", parsed.warnings);
      setLoaded({ index: parsed.index, skipped: parsed.warnings.length, fetch: fetched });
      setLoadError(null);
    } catch (e) {
      if (mine === seq.current) {
        // 索引拉取失败或离线时，三类均仍读取本地已安装列表以便管理
        await refreshInstalled().catch(() => {});
      }
      if (mine === seq.current) setLoadError(errorText(e, t.loadFailed));
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: 切换页签类型时重置展开状态
  useEffect(() => {
    setInstalledExpanded(false);
  }, [kind]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: 市场可见时重新读取索引和安装状态
  useEffect(() => {
    if (!active) return;
    void load(false);
    return () => {
      seq.current++;
      listGen.current++;
    };
  }, [active, kind]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: 响应顶栏刷新按钮触发的强制刷新
  useEffect(() => {
    if (refreshTrigger !== prevRefreshRef.current) {
      prevRefreshRef.current = refreshTrigger;
      if (active) void load(true);
    }
  }, [refreshTrigger, active]);

  /** 一次只做一个安装、卸载或保存：在第一次 await 之前同步加锁，连点不会开出第二个操作 */
  const exclusive = async (
    name: string,
    fn: () => Promise<void>,
    action: BusyState["action"] = "other",
  ) => {
    if (acting.current) return;
    acting.current = true;
    setBusy({ name, action });
    try {
      await fn();
    } finally {
      acting.current = false;
      setBusy(null);
    }
  };

  const install = (entry: MarketEntry, version: MarketVersion, values?: Record<string, string>) =>
    exclusive(entry.name, () => installNow(entry, version, values), "install");

  const installNow = async (
    entry: MarketEntry,
    version: MarketVersion,
    values?: Record<string, string>,
  ) => {
    setActionError(null);
    setNotice(null);
    const prev = findInstalled(installed, entry.kind, entry.name);
    if (entry.kind === "mcp") {
      // 从卡片安装：用已保存的值；必填项没填时先打开详情让用户填写
      const platform = await getPlatform();
      let saved = values;
      if (!saved) {
        try {
          saved = await platform.marketEnvGet(prev?.name ?? entry.name);
        } catch (e) {
          if (Object.keys(version.mcp?.env ?? {}).length) {
            setDetail(entry.name);
            setActionError({
              title: t.installFailed,
              message: fill(tm.envLoadFailed, { message: errorText(e, "") }),
            });
            return;
          }
          saved = {};
        }
      }
      if (version.mcp && missingRequiredEnv(version.mcp, saved).length) {
        setDetail(entry.name);
        setNotice(fill(tm.fillFirst, { name: localized(entry.title) }));
        return;
      }
      setBusy({ name: entry.name, action: "install" });
      try {
        const declared = Object.keys(version.mcp?.env ?? {}).length > 0;
        const { installed: inst, test } = await installMarketMcp(
          platform,
          entry,
          version,
          values ?? (declared ? null : saved),
          prev,
        );
        await refreshInstalled();
        setTests((m) => {
          const { [inst.name]: _, ...rest } = m;
          return test ? { ...rest, [inst.name]: test } : rest;
        });
        const done = prev && !prev.missing ? tm.updated : tm.installed;
        setNotice(fill(done, { name: localized(entry.title), version: version.version }));
      } catch (e) {
        const integrity = (e as { code?: string })?.code === MARKET_INTEGRITY;
        setActionError({
          title: t.installFailed,
          message: integrity ? t.integrity : errorText(e, t.installFailed),
        });
        await refreshInstalled().catch(() => {});
      } finally {
        setBusy(null);
      }
      return;
    }
    setBusy({ name: entry.name, action: "install" });
    try {
      const platform = await getPlatform();
      const inst =
        entry.kind === "plugin"
          ? await installPlugin(platform, entry.name, version, prev)
          : await platform.marketInstall(entry.kind, entry.name, version.version);
      await refreshInstalled();
      if (!prev && inst.connector) setDetail(entry.name);
      const message =
        entry.kind === "plugin"
          ? inst.enabled === false
            ? tp.disabledUpdate
            : tp.installedNotice
          : t.installed;
      setNotice(fill(message, { name: localized(entry.title), version: version.version }));
    } catch (e) {
      const integrity = (e as { code?: string })?.code === MARKET_INTEGRITY;
      setActionError({
        title: t.installFailed,
        message: integrity ? t.integrity : errorText(e, t.installFailed),
      });
      if (entry.kind === "plugin") await refreshInstalled().catch(() => {});
    } finally {
      setBusy(null);
    }
  };

  const uninstall = (entry: Pick<MarketEntry, "kind" | "name" | "title">) =>
    exclusive(entry.name, () => uninstallNow(entry), "uninstall");

  const uninstallNow = async (entry: Pick<MarketEntry, "kind" | "name" | "title">) => {
    setActionError(null);
    setNotice(null);
    try {
      const platform = await getPlatform();
      const inst = findInstalled(installed, entry.kind, entry.name);
      if (entry.kind === "mcp" && inst?.kind === "mcp") {
        await uninstallMarketMcp(platform, inst);
        setTests(({ [inst.name]: _, ...rest }) => rest);
        setDetail(null);
        setNotice(fill(tm.uninstalled, { name: localized(entry.title) }));
      } else {
        if (entry.kind === "plugin") {
          if (!inst) throw new Error(tp.changed);
          const warning = await uninstallPlugin(platform, inst);
          setDetail(null);
          if (warning) setActionError({ title: tp.uninstallDataLeft, message: warning });
        } else {
          const actualName = inst?.name ?? entry.name;
          await platform.marketUninstall(entry.kind, actualName);
          setDetail((cur) => (cur?.toLowerCase() === actualName.toLowerCase() ? null : cur));
        }
        setNotice(fill(t.uninstalled, { name: localized(entry.title) }));
      }
      await refreshInstalled();
    } catch (e) {
      setActionError({ title: t.uninstallFailed, message: errorText(e, t.uninstallFailed) });
      await refreshInstalled().catch(() => {});
    }
  };

  const togglePlugin = (inst: MarketInstalled, name: string) =>
    exclusive(inst.name, async () => {
      setActionError(null);
      setNotice(null);
      const enabled = !inst.enabled;
      try {
        await setPluginEnabled(await getPlatform(), inst, enabled);
        await refreshInstalled();
        setNotice(fill(enabled ? tp.enabledNotice : tp.disabledNotice, { name }));
      } catch (e) {
        setActionError({ title: tp.toggleFailed, message: errorText(e, tp.toggleFailed) });
        await refreshInstalled().catch(() => {});
      }
    });

  const testConnection = async (inst: MarketInstalled) => {
    setTests((m) => ({ ...m, [inst.name]: "testing" }));
    try {
      const result = await testMarketMcp(await getPlatform(), serverName(inst));
      setTests((m) => ({ ...m, [inst.name]: result }));
    } catch (e) {
      setTests((m) => ({
        ...m,
        [inst.name]: { ok: false, state: "error", error: errorText(e, tm.testError) },
      }));
    }
  };

  /** 修改当前安装的值：`version` 是表单所用的那个版本（当前安装的版本），字段、校验与写入都按它的模板 */
  const saveEnv = (
    entry: MarketEntry,
    inst: MarketInstalled,
    version: MarketVersion,
    values: Record<string, string>,
  ) =>
    exclusive(entry.name, async () => {
      setActionError(null);
      setNotice(null);
      try {
        await saveMarketEnv(await getPlatform(), inst, version, values);
      } catch (e) {
        setActionError({ title: tm.saveFailed, message: errorText(e, tm.saveFailed) });
        await refreshInstalled().catch(() => {});
        return;
      }
      setNotice(fill(tm.saved, { name: localized(entry.title) }));
      try {
        await refreshInstalled();
      } catch (e) {
        setActionError({
          title: tm.refreshAfterSaveFailed,
          message: errorText(e, tm.refreshAfterSaveFailed),
        });
      }
      await testConnection(inst);
    });

  const index = loaded?.index ?? null;
  const partition = useMemo(
    () =>
      partitionKindEntries(
        kind,
        index,
        installed,
        { query, category: filter.category, sort: filter.sort },
        appVersion,
        { arch, missingServers: lostServers },
      ),
    [kind, index, installed, query, filter.category, filter.sort, appVersion, arch, lostServers],
  );

  const {
    installedItems,
    totalInstalled,
    marketEntries,
    totalMarketCatalog,
    totalMarketAvailable,
    availableCategories,
  } = partition;
  const effectiveCategory =
    filter.category && availableCategories.includes(filter.category) ? filter.category : null;
  const hasQuery = query.trim() !== "";
  const browsing = !hasQuery && effectiveCategory === null;

  const detailEntry = active
    ? (index?.entries.find(
        (e) => e.kind === kind && e.name.toLowerCase() === (detail ?? "").toLowerCase(),
      ) ?? null)
    : null;
  const stateOf = (entry: MarketEntry) =>
    entryState(entry, installed, appVersion, { arch, missingServers: lostServers });
  const detailState = detailEntry ? stateOf(detailEntry) : null;
  const patch = (p: Partial<Omit<ViewFilter, "query">>) => setFilter((f) => ({ ...f, ...p }));

  const showInstalledSection =
    installedItems.length > 0 || (browsing && totalInstalled === 0 && totalMarketAvailable > 0);
  const canCollapseInstalled = !hasQuery && installedItems.length > INSTALLED_COLLAPSE_LIMIT;
  const visibleInstalled =
    canCollapseInstalled && !installedExpanded
      ? installedItems.slice(0, INSTALLED_COLLAPSE_LIMIT)
      : installedItems;
  const marketCatalogEmpty = Boolean(index && totalMarketCatalog === 0 && browsing);
  const searchEmpty = Boolean(
    hasQuery &&
      installedItems.length === 0 &&
      marketEntries.length === 0 &&
      (index || totalInstalled > 0),
  );
  const totalMatches = installedItems.length + marketEntries.length;

  return (
    <div className="flex min-w-0 flex-col gap-5">
      {!hideToolbar && (
        <div className="flex items-center justify-end gap-2">
          <ExpandableSearch
            value={query}
            open={searchOpen}
            onOpenChange={setSearchOpen}
            onChange={setQuery}
            label={t.searchLabel}
            placeholder={t.searchPlaceholders[kind]}
            clearLabel={t.clearSearch}
            closeLabel={t.closeSearch}
          />
          <Tooltip content={t.refresh}>
            <button
              type="button"
              aria-label={t.refresh}
              disabled={loading}
              onClick={() => void load(true)}
              className={cn(
                settingsIconButtonClass,
                "bg-surface shadow-[0_1px_2px_rgb(0_0_0/0.05)] ring-1 ring-inset ring-black/[0.08] dark:bg-white/[0.07] dark:shadow-none dark:ring-white/[0.1]",
              )}
            >
              <Icon
                name={loading ? "loader" : "refresh"}
                size="sm"
                className={cn(loading && "session-spinner")}
              />
            </button>
          </Tooltip>
        </div>
      )}

      {loaded?.fetch.error && (
        <div
          role="status"
          className="flex items-center gap-2 rounded-xl bg-warning/[0.08] px-3.5 py-2.5 text-xs text-warning ring-1 ring-inset ring-warning/20"
        >
          <Icon name="wifi-off" size="xs" className="shrink-0" />
          <span>{fill(t.offline, { time: formatDate(loaded.fetch.fetchedAt, true) })}</span>
        </div>
      )}
      {loaded && loaded.skipped > 0 && (
        <p className="px-1 text-xs text-muted">{fill(t.skipped, { n: loaded.skipped })}</p>
      )}
      {notice && <SettingsAlert tone="neutral" role="status" message={notice} />}
      {actionError && detailEntry?.kind !== "plugin" && (
        <SettingsAlert title={actionError.title} message={actionError.message} />
      )}

      {hasQuery && totalMatches > 0 && (
        <p role="status" className="px-1 text-xs text-muted">
          {fill(t.results, { n: totalMatches })}
        </p>
      )}

      {showInstalledSection && (
        <section
          aria-labelledby={`${kind}-installed-heading`}
          className="flex min-w-0 flex-col gap-2"
        >
          <div className="flex items-center justify-between gap-3 px-1">
            <div className="flex items-center gap-2">
              <h3
                id={`${kind}-installed-heading`}
                className="text-xs font-medium tracking-wide text-muted"
              >
                {t.installedTitle}
              </h3>
              <CountPill count={hasQuery ? installedItems.length : totalInstalled} />
            </div>
            <div className="flex items-center gap-3">
              {totalInstalled > 0 && (
                <span className="text-2xs text-muted">{t.sessionHintShort}</span>
              )}
              {canCollapseInstalled && (
                <button
                  type="button"
                  aria-expanded={installedExpanded}
                  onClick={() => setInstalledExpanded((v) => !v)}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium text-muted transition-colors duration-150 hover:bg-black/[0.045] hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/45 motion-reduce:transition-none dark:hover:bg-white/[0.07]"
                >
                  <span>
                    {installedExpanded
                      ? t.collapseInstalled
                      : fill(t.expandInstalled, { n: installedItems.length })}
                  </span>
                  <Icon
                    name="chevron-down"
                    size="xs"
                    className={cn(
                      "transition-transform duration-200 motion-reduce:transition-none",
                      installedExpanded && "rotate-180",
                    )}
                  />
                </button>
              )}
            </div>
          </div>
          {totalInstalled === 0 ? (
            <div className="settings-card flex items-center gap-3 rounded-2xl px-4 py-3">
              <span
                aria-hidden
                className="grid size-8 shrink-0 place-items-center rounded-lg bg-black/[0.035] text-muted ring-1 ring-inset ring-black/[0.04] dark:bg-white/[0.06] dark:ring-white/[0.07]"
              >
                <Icon
                  name={kind === "skill" ? "bulb" : kind === "mcp" ? "server" : "puzzle"}
                  size="sm"
                />
              </span>
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium text-fg">{t.installedEmpty[kind]}</p>
                <p className="text-xs text-muted">{t.installedEmptyHint}</p>
              </div>
            </div>
          ) : (
            <ul
              aria-label={t.installedTitle}
              className="grid min-w-0 grid-cols-1 gap-2.5 sm:grid-cols-2"
            >
              {visibleInstalled.map((item) => (
                <InstalledRow
                  key={item.inst.name}
                  item={item}
                  active={active}
                  busyAction={
                    busy && busy.name.toLowerCase() === item.inst.name.toLowerCase()
                      ? busy.action
                      : null
                  }
                  disabled={busy !== null}
                  detailOpen={
                    detail !== null && detail.toLowerCase() === item.inst.name.toLowerCase()
                  }
                  onOpen={() => setDetail(item.inst.name)}
                  onToggleConnection={() =>
                    setDetail(
                      detail !== null && detail.toLowerCase() === item.inst.name.toLowerCase()
                        ? null
                        : item.inst.name,
                    )
                  }
                  onInstall={(v) => item.entry && void install(item.entry, v)}
                  onTogglePlugin={(displayName) => void togglePlugin(item.inst, displayName)}
                  onUninstall={() =>
                    setPendingUninstall({
                      kind: item.inst.kind,
                      name: item.inst.name,
                      title: item.entry?.title ?? { zh: item.inst.name },
                    })
                  }
                  runPluginAction={exclusive}
                />
              ))}
            </ul>
          )}
        </section>
      )}

      {loadError &&
        (!index ? (
          <div className="settings-card flex flex-col items-start gap-3 rounded-2xl p-4">
            <SettingsAlert message={loadError} className="w-full" />
            <button type="button" className={settingsButtonClass} onClick={() => void load(true)}>
              <Icon name="retry" size="xs" />
              {t.retry}
            </button>
          </div>
        ) : (
          <SettingsAlert message={loadError} />
        ))}

      {searchEmpty ? (
        <div className="settings-card flex flex-col items-center gap-2.5 rounded-2xl px-6 py-10 text-center">
          <span
            aria-hidden
            className="grid size-10 place-items-center rounded-xl bg-black/[0.045] text-muted dark:bg-white/[0.06]"
          >
            <Icon name="search" size="md" />
          </span>
          <p className="text-sm font-medium text-fg">{t.empty}</p>
          <button
            type="button"
            className={compactButtonClass}
            onClick={() => {
              setQuery("");
              setSearchOpen(false);
            }}
          >
            {t.clearSearch}
          </button>
        </div>
      ) : marketCatalogEmpty ? (
        <div className="settings-card flex flex-col items-center gap-2 rounded-2xl px-6 py-12 text-center">
          <span
            aria-hidden
            className="grid size-11 place-items-center rounded-2xl bg-black/[0.045] text-muted ring-1 ring-inset ring-black/[0.05] dark:bg-white/[0.06] dark:ring-white/[0.08]"
          >
            <Icon
              name={kind === "skill" ? "bulb" : kind === "mcp" ? "server" : "puzzle"}
              size="lg"
            />
          </span>
          <p className="mt-1 text-sm font-medium text-fg">{t.emptyMarkets[kind]}</p>
          <p className="max-w-sm text-xs leading-relaxed text-muted">{t.emptyMarketHints[kind]}</p>
        </div>
      ) : (
        <section aria-labelledby={`${kind}-market-heading`} className="flex min-w-0 flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2.5 px-1">
            <div className="flex items-center gap-2">
              <h3
                id={`${kind}-market-heading`}
                className="text-xs font-medium tracking-wide text-muted"
              >
                {t.marketTitle}
              </h3>
              {index && (
                <CountPill
                  count={
                    hasQuery || effectiveCategory ? marketEntries.length : totalMarketAvailable
                  }
                />
              )}
            </div>
            {index && totalMarketAvailable > 0 && (
              <div className="flex flex-wrap items-center gap-2">
                {availableCategories.length > 0 && (
                  <fieldset className="flex flex-wrap items-center gap-1">
                    <legend className="sr-only">{t.categoryLabel}</legend>
                    <Chip
                      pressed={effectiveCategory === null}
                      onClick={() => patch({ category: null })}
                    >
                      {t.categoryAll}
                    </Chip>
                    {availableCategories.map((c) => (
                      <Chip
                        key={c}
                        pressed={effectiveCategory === c}
                        onClick={() => patch({ category: c })}
                      >
                        {categoryTitle(index, c)}
                      </Chip>
                    ))}
                  </fieldset>
                )}
                <SettingsSelect
                  aria-label={t.sortLabel}
                  size="sm"
                  align="end"
                  value={filter.sort}
                  onValueChange={(value) => patch({ sort: value as MarketSort })}
                  options={SORTS.map((s) => ({ value: s, label: t.sorts[s] }))}
                />
              </div>
            )}
          </div>

          {!index ? (
            !loadError && (
              <div
                role="status"
                className="settings-card flex items-center justify-center gap-2 rounded-2xl px-4 py-10 text-sm text-muted"
              >
                <Icon name="loader" size="sm" className="session-spinner shrink-0" />
                <span>{t.loading}</span>
              </div>
            )
          ) : totalMarketCatalog > 0 &&
            totalMarketAvailable === 0 &&
            totalInstalled > 0 &&
            browsing ? (
            <div className="settings-card flex items-center justify-center gap-2 rounded-2xl px-4 py-6 text-xs text-muted">
              <Icon name="check-circle" size="sm" className="text-success" />
              <span>{t.allInstalled[kind]}</span>
            </div>
          ) : marketEntries.length > 0 ? (
            <ul
              aria-label={t.marketTitle}
              className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2"
            >
              {marketEntries.map((entry) => (
                <MarketCard
                  key={entry.name}
                  index={index}
                  entry={entry}
                  state={stateOf(entry)}
                  busy={busy?.name === entry.name}
                  disabled={busy !== null}
                  onOpen={() => setDetail(entry.name)}
                  onInstall={(v) => void install(entry, v)}
                />
              ))}
            </ul>
          ) : (
            <div className="settings-card flex items-center justify-center rounded-2xl px-4 py-8 text-xs text-muted">
              {t.empty}
            </div>
          )}
        </section>
      )}

      <EntryDetail
        index={index}
        entry={detailEntry}
        runPluginAction={exclusive}
        pluginError={actionError}
        state={detailState}
        busy={
          detailEntry !== null &&
          busy !== null &&
          (busy.name === detailEntry.name || busy.name === detailState?.installed?.name)
        }
        disabled={busy !== null}
        onClose={() => setDetail(null)}
        onInstall={(v, values) => detailEntry && void install(detailEntry, v, values)}
        onUninstall={() => {
          if (!detailEntry) return;
          const inst = detailState?.installed;
          setPendingUninstall({
            kind: inst?.kind ?? detailEntry.kind,
            name: inst?.name ?? detailEntry.name,
            title: detailEntry.title,
          });
        }}
        onTogglePlugin={(inst) =>
          detailEntry && void togglePlugin(inst, localized(detailEntry.title))
        }
        test={
          detailEntry
            ? (tests[detailState?.installed?.name ?? detailEntry.name] ?? tests[detailEntry.name])
            : undefined
        }
        onTest={(inst) => void testConnection(inst)}
        onSaveEnv={(inst, version, values) =>
          detailEntry && void saveEnv(detailEntry, inst, version, values)
        }
      />

      <GlassDialog
        open={pendingUninstall !== null}
        onOpenChange={(openState) => {
          if (!openState) setPendingUninstall(null);
        }}
      >
        <GlassDialogContent>
          {pendingUninstall && (
            <>
              <GlassDialogTitle>
                {fill(t.uninstallConfirmTitle, { name: localized(pendingUninstall.title) })}
              </GlassDialogTitle>
              <GlassDialogDescription>
                {pendingUninstall.kind === "mcp"
                  ? fill(tm.uninstallConfirm, { name: localized(pendingUninstall.title) })
                  : t.uninstallConfirmBody}
              </GlassDialogDescription>
              <div className="mt-5 flex items-center justify-end gap-2">
                <GlassDialogClose asChild>
                  <button type="button" className={settingsButtonClass}>
                    {t.cancel}
                  </button>
                </GlassDialogClose>
                <button
                  type="button"
                  disabled={busy !== null}
                  className={settingsDangerButtonClass}
                  onClick={() => {
                    const target = pendingUninstall;
                    setPendingUninstall(null);
                    void uninstall(target);
                  }}
                >
                  {t.uninstallConfirmAction}
                </button>
              </div>
            </>
          )}
        </GlassDialogContent>
      </GlassDialog>
    </div>
  );
}

function CountPill({ count }: { count: number }) {
  return (
    <span className="inline-flex h-4.5 min-w-4.5 items-center justify-center rounded-full bg-black/[0.05] px-1.5 text-2xs font-medium text-muted tabular-nums dark:bg-white/[0.08]">
      {count}
    </span>
  );
}

function Chip({
  pressed,
  onClick,
  children,
}: {
  pressed: boolean;
  onClick: () => void;
  children: string;
}) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={onClick}
      className={cn(
        "inline-flex h-7 cursor-pointer items-center rounded-full px-3 text-xs font-medium transition-[background-color,color,box-shadow] duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/45 motion-reduce:transition-none",
        pressed
          ? "bg-surface text-fg shadow-[0_1px_2px_rgb(0_0_0/0.08)] ring-1 ring-inset ring-black/[0.08] dark:bg-white/[0.14] dark:shadow-none dark:ring-white/[0.12]"
          : "text-muted hover:bg-black/[0.045] hover:text-fg dark:hover:bg-white/[0.07]",
      )}
    >
      {children}
    </button>
  );
}

/** 条目图标：索引给了图标时经薄壳读取（转成 data: URL），没有或读取失败时用通用图标 */
function EntryIcon({
  entry,
  size = "md",
}: {
  entry: Pick<MarketEntry, "kind" | "icon">;
  size?: "sm" | "md";
}) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    const icon = entry.icon;
    if (!icon) {
      setSrc(null);
      return;
    }
    let active = true;
    getPlatform()
      .then((p) => p.marketAsset(icon))
      .then((url) => {
        if (active && url.startsWith("data:image/")) setSrc(url);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [entry.icon]);
  return (
    <span
      aria-hidden
      className={cn(
        "grid shrink-0 place-items-center overflow-hidden rounded-xl bg-black/[0.035] text-muted ring-1 ring-inset ring-black/[0.05] dark:bg-white/[0.06] dark:ring-white/[0.08]",
        size === "sm" ? "size-9" : "size-10",
      )}
    >
      {src ? (
        // biome-ignore lint/performance/noImgElement: 静态导出、data: URL，不经过 next/image
        <img src={src} alt="" className={size === "sm" ? "size-6" : "size-7"} />
      ) : (
        <Icon
          name={entry.kind === "skill" ? "bulb" : entry.kind === "mcp" ? "server" : "puzzle"}
          size={size === "sm" ? "sm" : "md"}
        />
      )}
    </span>
  );
}

function StatusButton({
  entry,
  state,
  busy,
  disabled,
  onInstall,
  variant = "card",
}: {
  entry: MarketEntry;
  state: EntryState;
  busy: boolean;
  disabled: boolean;
  onInstall: (v: MarketVersion) => void;
  variant?: "card" | "detail";
}) {
  const name = localized(entry.title);
  const { status, target } = state;
  if (busy) {
    return (
      <span role="status" className="inline-flex h-7 items-center gap-1.5 text-xs text-muted">
        <Icon name="loader" size="xs" className="session-spinner" />
        {entry.kind === "plugin" ? tp.busy : t.installing}
      </span>
    );
  }
  if ((status === "install" || status === "update" || status === "broken") && target) {
    const label = status === "broken" ? t.repair : t.status[status];
    const cls =
      variant === "detail"
        ? status === "install"
          ? settingsPrimaryButtonClass
          : settingsButtonClass
        : status === "install"
          ? cardInstallPillClass
          : compactButtonClass;
    return (
      <button
        type="button"
        disabled={disabled}
        aria-label={fill(t.action, { action: label, name })}
        onClick={() => onInstall(target)}
        className={cls}
      >
        {status === "install" && <Icon name="download" size="xs" />}
        {label}
      </button>
    );
  }
  const hint =
    status === "incompatible" || status === "unsupported" || status === "broken"
      ? t.statusHint[status]
      : undefined;
  const label = (
    <span className="inline-flex h-7 items-center gap-1 text-xs text-muted">
      {status === "installed" && <Icon name="check" size="xs" className="text-success" />}
      {status === "installed" && entry.kind === "plugin"
        ? state.installed?.enabled
          ? tp.enabled
          : tp.disabled
        : t.status[status]}
    </span>
  );
  return hint ? <Tooltip content={hint}>{label}</Tooltip> : label;
}

function PluginToggle({
  inst,
  name,
  disabled,
  onToggle,
}: {
  inst: MarketInstalled;
  name: string;
  disabled: boolean;
  onToggle: () => void;
}) {
  if (inst.broken) return null;
  const action = inst.enabled ? tp.disable : tp.enable;
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onToggle}
      aria-label={fill(t.action, { action, name })}
      className={compactButtonClass}
    >
      {action}
    </button>
  );
}

/** 上方「已安装」双列紧凑卡片：集中管理版本、状态、更新、修复、启停与卸载 */
function InstalledRow({
  item,
  active,
  busyAction,
  disabled,
  detailOpen,
  onOpen,
  onToggleConnection,
  onInstall,
  onTogglePlugin,
  onUninstall,
  runPluginAction,
}: {
  item: InstalledItem;
  active: boolean;
  busyAction: BusyState["action"] | null;
  disabled: boolean;
  detailOpen: boolean;
  onOpen: () => void;
  onToggleConnection: () => void;
  onInstall: (v: MarketVersion) => void;
  onTogglePlugin: (displayName: string) => void;
  onUninstall: () => void;
  runPluginAction: PluginAction;
}) {
  const { inst, entry, state } = item;
  const title = entry ? localized(entry.title) : inst.name;
  const description = entry?.description ? localized(entry.description) : "";

  const isBroken = inst.broken || inst.missing || inst.configPending || state?.status === "broken";
  const hasUpdate = !isBroken && state?.status === "update" && state.target !== null;
  const target = state?.target ?? null;

  const statusBadge = isBroken ? (
    <StatusPill tone="danger">{t.status.broken}</StatusPill>
  ) : hasUpdate && target ? (
    <StatusPill tone="warning">{fill(t.updateAvailable, { version: target.version })}</StatusPill>
  ) : inst.kind === "plugin" ? (
    <StatusPill tone={inst.enabled ? "success" : "neutral"}>
      {inst.enabled ? tp.enabled : tp.disabled}
    </StatusPill>
  ) : null;

  const isExpandedUnlisted =
    !entry && inst.kind === "plugin" && Boolean(inst.connector || inst.channel) && detailOpen;

  return (
    <li
      className={cn(
        "settings-card market-card group relative flex min-w-0 flex-col gap-2 rounded-2xl p-3.5",
        isExpandedUnlisted && "sm:col-span-2",
      )}
    >
      <div className="flex items-start gap-2.5">
        <EntryIcon entry={{ kind: inst.kind, icon: entry?.icon }} size="sm" />
        <div className="min-w-0 flex-1">
          {entry ? (
            <button
              type="button"
              onClick={onOpen}
              aria-label={fill(t.openDetail, { name: title })}
              className="block w-full cursor-pointer text-left focus-visible:outline-none after:absolute after:inset-0 after:rounded-2xl focus-visible:after:ring-2 focus-visible:after:ring-accent/45"
            >
              <span className="block truncate text-sm font-medium text-fg">{title}</span>
            </button>
          ) : (
            <span className="block truncate text-sm font-medium text-fg">{title}</span>
          )}
          <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
            <span className="text-2xs text-muted tabular-nums">v{inst.version}</span>
            {!entry && <Badge>{tp.otherInstalled}</Badge>}
            {statusBadge}
          </div>
        </div>

        <div className="relative z-10 flex shrink-0 items-center gap-1">
          {busyAction ? (
            <span
              role="status"
              className="inline-flex h-7 items-center gap-1.5 px-1.5 text-xs text-muted"
            >
              <Icon name="loader" size="xs" className="session-spinner" />
              {busyAction === "uninstall"
                ? t.uninstalling
                : busyAction === "install"
                  ? t.installing
                  : tp.busy}
            </span>
          ) : (
            <>
              {(isBroken || hasUpdate) && target && entry && (
                <button
                  type="button"
                  disabled={disabled}
                  aria-label={fill(t.action, {
                    action: isBroken ? t.repair : t.status.update,
                    name: title,
                  })}
                  onClick={() => onInstall(target)}
                  className={compactButtonClass}
                >
                  {isBroken ? t.repair : t.status.update}
                </button>
              )}
              {!entry && inst.kind === "plugin" && (inst.connector || inst.channel) && (
                <button
                  type="button"
                  className={compactButtonClass}
                  aria-expanded={detailOpen}
                  onClick={onToggleConnection}
                >
                  {inst.channel ? tp.channelTitle : tp.connection}
                </button>
              )}
              {inst.kind === "plugin" && (
                <PluginToggle
                  inst={inst}
                  name={title}
                  disabled={disabled}
                  onToggle={() => onTogglePlugin(title)}
                />
              )}
              <Tooltip content={t.uninstall}>
                <button
                  type="button"
                  disabled={disabled}
                  onClick={onUninstall}
                  aria-label={fill(t.action, { action: t.uninstall, name: title })}
                  className={cn(settingsIconButtonClass, "size-7 enabled:hover:text-danger")}
                >
                  <Icon name="trash" size="sm" />
                </button>
              </Tooltip>
            </>
          )}
        </div>
      </div>

      {description && <p className="truncate text-xs text-muted">{description}</p>}

      {active && isExpandedUnlisted && (
        <div className="relative z-10 mt-1 border-t border-black/[0.055] pt-3 dark:border-white/[0.06]">
          {inst.channel ? (
            <PluginChannelPanel
              key={inst.installId}
              inst={inst}
              disabled={disabled}
              run={runPluginAction}
            />
          ) : (
            <PluginConnectionPanel
              key={inst.installId}
              inst={inst}
              disabled={disabled}
              run={runPluginAction}
            />
          )}
        </div>
      )}
    </li>
  );
}

/** 下方「能力市场」双列瓷白卡片：轻量胶囊操作、整卡可点击看详情 */
function MarketCard({
  index,
  entry,
  state,
  busy,
  disabled,
  onOpen,
  onInstall,
}: {
  index: MarketIndex;
  entry: MarketEntry;
  state: EntryState;
  busy: boolean;
  disabled: boolean;
  onOpen: () => void;
  onInstall: (v: MarketVersion) => void;
}) {
  const name = localized(entry.title);
  const category = entry.metadata.category ? categoryTitle(index, entry.metadata.category) : null;
  return (
    <li className="settings-card market-card group relative flex min-w-0 flex-col gap-2.5 rounded-2xl p-4">
      <div className="flex items-start gap-3">
        <EntryIcon entry={entry} />
        <div className="min-w-0 flex-1">
          <button
            type="button"
            onClick={onOpen}
            aria-label={fill(t.openDetail, { name })}
            className="block w-full cursor-pointer text-left focus-visible:outline-none after:absolute after:inset-0 after:rounded-2xl focus-visible:after:ring-2 focus-visible:after:ring-accent/45"
          >
            <span className="block truncate text-sm font-medium text-fg">{name}</span>
          </button>
          <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-2xs text-muted tabular-nums">
            {category && <span>{category}</span>}
            {category && state.target && <span aria-hidden>·</span>}
            {state.target && <span>v{state.target.version}</span>}
          </p>
        </div>
        <div className="relative z-10 shrink-0">
          <StatusButton
            entry={entry}
            state={state}
            busy={busy}
            disabled={disabled}
            onInstall={onInstall}
            variant="card"
          />
        </div>
      </div>
      <p className="line-clamp-2 text-xs leading-relaxed text-muted">
        {localized(entry.description) || entry.name}
      </p>
    </li>
  );
}

/** README：经薄壳读取（缓存），markdown-it 渲染（禁用原始 HTML 与图片），外部链接确认后用系统浏览器打开 */
function Readme({ path }: { path: string | undefined }) {
  const [state, setState] = useState<
    { path: string; html: string } | { path: string; error: true }
  >();
  const link = useExternalLinkConfirm();
  useEffect(() => {
    if (!path) return;
    let active = true;
    getPlatform()
      .then((p) => p.marketAsset(path))
      .then((text) => {
        if (active) setState({ path, html: md.render(text) });
      })
      .catch(() => {
        if (active) setState({ path, error: true });
      });
    return () => {
      active = false;
    };
  }, [path]);
  const onClick = (e: MouseEvent<HTMLDivElement>) => {
    const anchor = (e.target as HTMLElement).closest("a");
    if (!anchor) return;
    e.preventDefault();
    link.confirm(anchor.getAttribute("href") ?? "");
  };
  if (!path) return <p className="text-xs text-muted">{t.detail.noReadme}</p>;
  if (state?.path !== path) return <p className="text-xs text-muted">{t.detail.readmeLoading}</p>;
  if ("error" in state) return <p className="text-xs text-muted">{t.detail.readmeFailed}</p>;
  return (
    <>
      {/* biome-ignore lint/a11y/useKeyWithClickEvents lint/a11y/noStaticElementInteractions: 只拦截链接的点击，链接本身可用键盘聚焦并以 Enter 触发 click */}
      <div
        className="md text-sm"
        onClick={onClick}
        // biome-ignore lint/security/noDangerouslySetInnerHtml: markdown-it 关闭了 html，输入中的标签已转义
        dangerouslySetInnerHTML={{ __html: state.html }}
      />
      {link.ui}
    </>
  );
}

/** 连接测试的结果行 */
function TestLine({ test }: { test: TestState | undefined }) {
  if (!test) return null;
  if (test === "testing")
    return (
      <p role="status" className="flex items-center gap-1.5 text-xs text-muted">
        <Icon name="loader" size="xs" className="session-spinner" />
        {tm.testing}
      </p>
    );
  return test.ok ? (
    <p role="status" className="flex items-center gap-1.5 text-xs text-success">
      <Icon name="check-circle" size="xs" />
      {fill(tm.testOk, { n: test.tools.length })}
    </p>
  ) : (
    <p role="status" className="flex items-start gap-1.5 text-xs text-danger">
      <Icon name="x-circle" size="xs" className="mt-0.5 shrink-0" />
      <span className="break-words">{fill(tm.testFailed, { message: test.error })}</span>
    </p>
  );
}

function EntryDetail({
  index,
  entry,
  state,
  busy,
  disabled,
  onClose,
  onInstall,
  onUninstall,
  onTogglePlugin,
  runPluginAction,
  pluginError,
  test,
  onTest,
  onSaveEnv,
}: {
  index: MarketIndex | null;
  entry: MarketEntry | null;
  state: EntryState | null;
  busy: boolean;
  disabled: boolean;
  onClose: () => void;
  onInstall: (v: MarketVersion, values?: Record<string, string>) => void;
  onUninstall: () => void;
  onTogglePlugin: (inst: MarketInstalled) => void;
  runPluginAction: PluginAction;
  pluginError: { title: string; message: string } | null;
  test: TestState | undefined;
  onTest: (inst: MarketInstalled) => void;
  onSaveEnv: (
    inst: MarketInstalled,
    version: MarketVersion,
    values: Record<string, string>,
  ) => void;
}) {
  const open = entry !== null && state !== null && index !== null;
  const isMcp = entry?.kind === "mcp";
  const inst = state?.installed ?? null;
  const usable = inst && !inst.missing && !inst.broken && state?.status !== "broken";
  const pending =
    state?.target &&
    (state.status === "install" || state.status === "update" || state.status === "broken")
      ? state.target
      : null;
  const installedVersion = inst
    ? (entry?.versions.find((v) => v.version === inst.version) ?? null)
    : null;
  const formVersion = pending ?? (inst ? installedVersion : (state?.target ?? entry?.versions[0]));
  const template = formVersion?.mcp;
  const env = template?.env ?? {};
  const needsEnv = isMcp && Object.keys(env).length > 0;
  const editing = usable && !pending && formVersion === installedVersion && formVersion !== null;
  const [envState, setEnvState] = useState<
    | { name: string; status: "loading" }
    | { name: string; status: "error"; message: string }
    | { name: string; status: "ready"; values: Record<string, string> }
    | null
  >(null);
  const [reload, setReload] = useState(0);
  const entryName = open && isMcp ? (inst?.name ?? entry.name) : null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: reload 只用来触发重新读取
  useEffect(() => {
    if (!entryName) return;
    let active = true;
    setEnvState({ name: entryName, status: "loading" });
    const settle = (
      next:
        | { name: string; status: "error"; message: string }
        | { name: string; status: "ready"; values: Record<string, string> },
    ) => {
      if (!active) return;
      setEnvState((cur) => (cur?.name === entryName && cur.status === "loading" ? next : cur));
    };
    getPlatform()
      .then((p) => p.marketEnvGet(entryName))
      .then(
        (values) => settle({ name: entryName, status: "ready", values }),
        (e) => settle({ name: entryName, status: "error", message: errorText(e, "") }),
      );
    return () => {
      active = false;
    };
  }, [entryName, reload]);
  const envNow = envState && envState.name === entryName ? envState : null;
  const envReady = !needsEnv || envNow?.status === "ready";
  const formValues = envNow?.status === "ready" ? envNow.values : {};
  const blocked =
    !envReady || (template !== undefined && missingRequiredEnv(template, formValues).length > 0);

  return (
    <Dialog.Root open={open} onOpenChange={(o) => !o && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="glass-fade fixed inset-0 z-50 bg-black/25 backdrop-blur-[2px]" />
        <Dialog.Content className="market-drawer-in fixed inset-y-2 right-2 z-50 flex w-[min(calc(100vw-1rem),480px)] flex-col overflow-hidden rounded-2xl bg-[var(--settings-canvas)] text-fg shadow-2xl ring-1 ring-black/[0.08] outline-none dark:ring-white/[0.1]">
          {entry && state && (
            <>
              <div className="border-b border-black/[0.06] bg-surface dark:border-white/[0.08]">
                <div className="flex items-start gap-3 px-5 pt-5 pb-3">
                  <EntryIcon entry={entry} />
                  <div className="min-w-0 flex-1">
                    <Dialog.Title className="flex items-center gap-2 text-lg font-semibold">
                      <span className="truncate">{localized(entry.title)}</span>
                      <Badge>{t.kinds[entry.kind]}</Badge>
                    </Dialog.Title>
                    <Dialog.Description className="mt-1 text-xs text-muted">
                      {localized(entry.description) || entry.name}
                    </Dialog.Description>
                  </div>
                  <Dialog.Close aria-label={t.detail.close} className={settingsIconButtonClass}>
                    <Icon name="x" size="sm" />
                  </Dialog.Close>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 px-5 pb-4">
                  <span className="text-xs text-muted tabular-nums">
                    {state.installed
                      ? fill(t.detail.installedVersion, { version: state.installed.version })
                      : state.target
                        ? fill(t.detail.recommended, { version: state.target.version })
                        : t.statusHint.incompatible}
                  </span>
                  <div className="flex items-center gap-2">
                    {entry.kind === "plugin" && inst && !inst.broken && !busy && (
                      <PluginToggle
                        inst={inst}
                        name={localized(entry.title)}
                        disabled={disabled}
                        onToggle={() => onTogglePlugin(inst)}
                      />
                    )}
                    {state.installed && !busy && (
                      <button
                        type="button"
                        disabled={disabled}
                        onClick={onUninstall}
                        className={settingsDangerButtonClass}
                      >
                        {t.uninstall}
                      </button>
                    )}
                    <StatusButton
                      entry={entry}
                      state={state}
                      busy={busy}
                      disabled={disabled || (isMcp && blocked)}
                      onInstall={(v) => onInstall(v, isMcp ? formValues : undefined)}
                      variant="detail"
                    />
                  </div>
                </div>
              </div>

              <div className="scroll-thin min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4 pb-6">
                <p className="px-1 text-2xs text-muted">{t.detail.source}</p>
                {entry.kind === "plugin" && (
                  <p className="px-1 text-xs text-muted">{tp.sessionHint}</p>
                )}
                {entry.kind === "plugin" && pluginError && (
                  <SettingsAlert title={pluginError.title} message={pluginError.message} />
                )}
                {entry.kind === "plugin" &&
                  (inst?.channel ? (
                    <div className="settings-card rounded-2xl p-4">
                      <PluginChannelPanel
                        key={inst.installId}
                        inst={inst}
                        disabled={disabled}
                        run={runPluginAction}
                      />
                    </div>
                  ) : inst?.connector ? (
                    <div className="settings-card rounded-2xl p-4">
                      <PluginConnectionPanel
                        key={inst.installId}
                        inst={inst}
                        disabled={disabled}
                        run={runPluginAction}
                      />
                    </div>
                  ) : (
                    !inst &&
                    (pending?.channel ? (
                      <p className="px-1 text-xs text-muted">{tp.channelBeforeInstall}</p>
                    ) : (
                      pending?.mcp?.transport === "http" && (
                        <p className="px-1 text-xs text-muted">
                          {tp.beforeInstall} {pending.mcp.url}
                        </p>
                      )
                    ))
                  ))}
                {isMcp && template && needsEnv && (
                  <div className="settings-card flex flex-col gap-3 rounded-2xl p-4">
                    <McpEnvForm
                      template={template}
                      values={formValues}
                      onChange={(v) =>
                        entryName && setEnvState({ name: entryName, status: "ready", values: v })
                      }
                      disabled={disabled || !envReady}
                    />
                    {envNow?.status === "loading" && (
                      <p role="status" className="flex items-center gap-1.5 text-xs text-muted">
                        <Icon name="loader" size="xs" className="session-spinner" />
                        {tm.envLoading}
                      </p>
                    )}
                    {envNow?.status === "error" && (
                      <div className="flex flex-col items-start gap-2">
                        <SettingsAlert
                          message={fill(tm.envLoadFailed, { message: envNow.message })}
                        />
                        <button
                          type="button"
                          onClick={() => setReload((n) => n + 1)}
                          className={settingsButtonClass}
                        >
                          <Icon name="retry" size="xs" />
                          {tm.envRetry}
                        </button>
                      </div>
                    )}
                    {state.status === "update" && pending && (
                      <p className="text-2xs text-muted">
                        {fill(tm.envForTarget, { version: pending.version })}
                      </p>
                    )}
                    {editing && inst && formVersion && (
                      <div>
                        <button
                          type="button"
                          disabled={disabled || blocked}
                          onClick={() => onSaveEnv(inst, formVersion, formValues)}
                          className={settingsButtonClass}
                        >
                          {tm.save}
                        </button>
                      </div>
                    )}
                  </div>
                )}
                {isMcp && usable && (
                  <section className="settings-card flex flex-col items-start gap-2 rounded-2xl p-4">
                    <button
                      type="button"
                      disabled={disabled || test === "testing"}
                      onClick={() => onTest(inst)}
                      className={settingsButtonClass}
                    >
                      <Icon name="activity" size="xs" />
                      {tm.test}
                    </button>
                    <TestLine test={test} />
                  </section>
                )}
                <section className="settings-card rounded-2xl p-4">
                  <h4 className="mb-2 text-xs font-medium text-muted">{t.detail.readme}</h4>
                  <Readme path={entry.readme} />
                </section>
                <section className="settings-card rounded-2xl p-4">
                  <h4 className="mb-2.5 text-xs font-medium text-muted">{t.detail.versions}</h4>
                  <ul className="space-y-2.5">
                    {entry.versions.map((v) => (
                      <li key={v.version} className="text-xs">
                        <p className="flex flex-wrap items-center gap-x-2 text-fg">
                          <span className="font-medium tabular-nums">v{v.version}</span>
                          <span className="text-muted">
                            {fill(t.detail.published, { date: formatDate(v.publishTimestamp) })}
                          </span>
                          <span className="text-muted">
                            {fill(t.detail.size, {
                              size: formatSize(
                                Math.max(0, ...versionPackages(v).map((p) => p.size)),
                              ),
                            })}
                          </span>
                          {v.engines?.primus && (
                            <span className="text-muted">
                              {fill(t.detail.engines, { range: v.engines.primus })}
                            </span>
                          )}
                        </p>
                        {v.changelog && (
                          <p className="mt-0.5 text-muted">{localized(v.changelog)}</p>
                        )}
                      </li>
                    ))}
                  </ul>
                </section>
              </div>
            </>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
