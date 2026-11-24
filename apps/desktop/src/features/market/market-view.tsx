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
import { type MouseEvent, useEffect, useId, useMemo, useRef, useState } from "react";
import { useExternalLinkConfirm } from "@/components/external-link-confirm";
import { Icon } from "@/components/icons";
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
  settingsButtonClass,
  settingsIconButtonClass,
  settingsInputClass,
  settingsPrimaryButtonClass,
} from "../settings/settings-section";
import {
  categoryTitle,
  type EntryState,
  entryState,
  filterEntries,
  type MarketFilter,
  type MarketSort,
  usedCategories,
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
import { installPlugin, setPluginEnabled, uninstallPlugin } from "./plugin-connection";
import { type PluginAction, PluginConnectionPanel } from "./plugin-connection-panel";

// 能力中心·市场（ADR 0024 第 9 节）：拉取官方索引（薄壳缓存，断网时显示缓存）→ 用 @primus/protocol 校验 →
// 页签限定条目类型，搜索 / 分类 / 排序在内存中完成 → 卡片显示安装状态，详情看 README（禁用原始 HTML 与图片）。
// 安装直接进行、对所有工作区生效，不弹信任或范围确认；薄壳只校验安装包的大小与 SHA-256。
// MCP（M2）：详情抽屉里填写环境变量（明文保存在本机，界面注明），安装后由 mcp-install.ts 合成并写入 mcp.json、
// 测试连接；必填项没填时点卡片上的“安装”先打开详情。读取市场时顺带对账 mcp.json（运行时路径变化时改写 command，
// 条目被删掉的标为“已损坏”）。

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

export function MarketView({ kind, active = true }: { kind: MarketKind; active?: boolean }) {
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
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<{ title: string; message: string } | null>(null);
  const [detail, setDetail] = useState<string | null>(null);
  const [arch, setArch] = useState<MarketArch | null>(null);
  const [lostServers, setLostServers] = useState<ReadonlySet<string>>(new Set());
  const [tests, setTests] = useState<Record<string, TestState>>({});
  const searchId = useId();
  const seq = useRef(0);

  /** 最近一次读到的索引：对账时据此找已安装版本的模板 */
  const indexRef = useRef<MarketIndex | null>(null);
  /** 最近一次提交的已安装记录：配置读取失败时据此保留仍对应同一次安装的已知损坏标记 */
  const installedRef = useRef<ReadonlyMap<string, MarketInstalled>>(new Map());
  /** 已安装列表的代次：每次开始读列表前加一，只有最新一次的结果能提交 */
  const listGen = useRef(0);
  /** 正在进行的安装、卸载或保存（同步加锁：第一次 await 之前就拒绝重复操作） */
  const acting = useRef(false);

  /**
   * 已安装列表与 mcp.json 对账：运行时路径或安装目录变了就改写启动字段；没有服务器条目、或启动参数与已安装版本的
   * 模板不一致的 MCP 记下来标为已损坏（修复即按模板重写）
   */
  const syncInstalled = async (platform: Platform, list: MarketInstalled[], gen: number) => {
    // 只提交最新一次读到的列表：读完列表后又有安装 / 卸载（会重新读列表）时，旧快照作废，也不再拿它改写 mcp.json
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
          .find((e) => e.kind === "mcp" && e.name === inst.name)
          ?.versions.find((v) => v.version === inst.version)?.mcp;
      for (const name of staleServers(file.text, list, templateFor)) lost.add(name);
      setLostServers(lost);
      setActionError((prev) => (prev?.title === tm.configCheckFailed ? null : prev));
    } catch {
      if (stale()) return;
      // 配置读取失败不能证明条目已恢复：保留仍对应同一次安装的已知损坏状态，并提示用户重试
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
      // 索引写入之后再取代次、重读已安装列表并对账：等索引期间的安装 / 卸载已推进过代次也不会漏掉
      // 按新索引的检查（如已安装版本的模板只在新索引里），列表也是写入之后的
      await refreshInstalled();
      // 等列表期间又发起了新的读取：这次的索引已过时，不提交
      if (mine !== seq.current) return;
      if (!parsed.ok) throw new Error(fill(t.invalid, { message: parsed.errors[0] ?? "" }));
      if (parsed.warnings.length) console.warn("[market] 跳过不合格的条目：", parsed.warnings);
      setLoaded({ index: parsed.index, skipped: parsed.warnings.length, fetch: fetched });
      setLoadError(null);
    } catch (e) {
      if (kind === "plugin" && mine === seq.current) {
        // 官方索引不可用时，仍允许管理本机安装。
        await refreshInstalled().catch(() => {});
      }
      if (mine === seq.current) setLoadError(errorText(e, t.loadFailed));
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: 市场可见时重新读取索引和安装状态
  useEffect(() => {
    if (!active) return;
    void load(false);
    return () => {
      seq.current++;
      listGen.current++;
    };
  }, [active, kind]);

  /** 一次只做一个安装、卸载或保存：在第一次 await 之前同步加锁，连点不会开出第二个操作 */
  const exclusive = async (name: string, fn: () => Promise<void>) => {
    if (acting.current) return;
    acting.current = true;
    setBusy(name);
    try {
      await fn();
    } finally {
      acting.current = false;
      setBusy(null);
    }
  };

  const install = (entry: MarketEntry, version: MarketVersion, values?: Record<string, string>) =>
    exclusive(entry.name, () => installNow(entry, version, values));

  const installNow = async (
    entry: MarketEntry,
    version: MarketVersion,
    values?: Record<string, string>,
  ) => {
    setActionError(null);
    setNotice(null);
    const previous = installed.get(entry.name);
    const prev = previous && previous.kind === entry.kind ? previous : null;
    if (entry.kind === "mcp") {
      // 从卡片安装：用已保存的值；必填项没填时先打开详情让用户填写
      const platform = await getPlatform();
      let saved = values;
      if (!saved) {
        try {
          saved = await platform.marketEnvGet(entry.name);
        } catch (e) {
          // 读不出已保存的值时不能当作空：安装会用空值覆盖它们。没有要填的变量时照常安装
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
      setBusy(entry.name);
      try {
        // 从卡片安装（沿用已保存的值）时传 null：进入同名操作锁后再读，排队期间 MCP 页签保存的新值不会被这里
        // 先读到的旧值覆盖；没有要填的变量时值无关紧要。详情里提交的值照用
        const declared = Object.keys(version.mcp?.env ?? {}).length > 0;
        const { installed: inst, test } = await installMarketMcp(
          platform,
          entry,
          version,
          values ?? (declared ? null : saved),
          prev,
        );
        await refreshInstalled();
        // 新安装的测试结果；测试本身失败时清掉旧安装的结果，不把它显示在新版本上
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
    setBusy(entry.name);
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
    exclusive(entry.name, () => uninstallNow(entry));

  const uninstallNow = async (entry: Pick<MarketEntry, "kind" | "name" | "title">) => {
    setActionError(null);
    setNotice(null);
    try {
      const platform = await getPlatform();
      const inst = installed.get(entry.name);
      if (entry.kind === "mcp" && inst?.kind === "mcp") {
        await uninstallMarketMcp(platform, inst);
        setTests(({ [entry.name]: _, ...rest }) => rest);
        // 关掉详情：表单里还留着刚删除的值，再点安装会把它们写回
        setDetail(null);
        setNotice(fill(tm.uninstalled, { name: localized(entry.title) }));
      } else {
        if (entry.kind === "plugin") {
          if (!inst) throw new Error(tp.changed);
          await uninstallPlugin(platform, inst);
          setDetail(null);
        } else await platform.marketUninstall(entry.kind, entry.name);
        setNotice(fill(t.uninstalled, { name: localized(entry.title) }));
      }
      await refreshInstalled();
    } catch (e) {
      setActionError({ title: t.uninstallFailed, message: errorText(e, t.uninstallFailed) });
      // 失败时也重读已安装列表：卸载可能已部分完成（如目录已改名），界面不能停在操作前的记录上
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
        // 可能已停在“配置待写”：重读列表，界面改为提供修复（校验失败、什么也没改时照常可继续编辑）
        await refreshInstalled().catch(() => {});
        return;
      }
      setNotice(fill(tm.saved, { name: localized(entry.title) }));
      // 重读安装记录：清掉保存期间并发刷新可能读到的 configPending，刷新失败时不把已提交的保存报为保存失败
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
  const results = useMemo(
    () => (index ? filterEntries(index, { ...filter, kind }) : []),
    [index, filter, kind],
  );
  const browsing = !filter.query.trim() && filter.category === null;
  const categories = index ? usedCategories(index, kind) : [];
  const listedNames = useMemo(
    () => new Set(index?.entries.filter((e) => e.kind === "plugin").map((e) => e.name)),
    [index],
  );
  const otherPlugins =
    kind === "plugin"
      ? [...installed.values()].filter((e) => e.kind === "plugin" && !listedNames.has(e.name))
      : [];
  const detailEntry = active
    ? (index?.entries.find((e) => e.kind === kind && e.name === detail) ?? null)
    : null;
  const stateOf = (entry: MarketEntry) =>
    entryState(entry, installed, appVersion, { arch, missingServers: lostServers });
  const patch = (p: Partial<ViewFilter>) => setFilter((f) => ({ ...f, ...p }));

  const cardProps = (entry: MarketEntry) => ({
    entry,
    state: stateOf(entry),
    busy: busy === entry.name,
    disabled: busy !== null,
    onOpen: () => setDetail(entry.name),
    onInstall: (v: MarketVersion) => void install(entry, v),
  });

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <div className="flex flex-col gap-3">
        <div className="flex items-center gap-2">
          <label htmlFor={searchId} className="sr-only">
            {t.searchLabel}
          </label>
          <div className="relative min-w-0 flex-1">
            <Icon
              name="search"
              size="sm"
              className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted"
            />
            <input
              id={searchId}
              type="search"
              value={filter.query}
              placeholder={t.searchPlaceholders[kind]}
              onChange={(e) => patch({ query: e.currentTarget.value })}
              className={cn(settingsInputClass, "pl-9")}
            />
          </div>
          <button
            type="button"
            aria-label={t.refresh}
            disabled={loading}
            onClick={() => void load(true)}
            className={settingsIconButtonClass}
          >
            <Icon
              name={loading ? "loader" : "refresh"}
              size="sm"
              className={cn(loading && "animate-spin")}
            />
          </button>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          {index && categories.length > 0 && (
            <fieldset className="flex flex-wrap items-center gap-1.5">
              <legend className="sr-only">{t.categoryLabel}</legend>
              <Chip pressed={filter.category === null} onClick={() => patch({ category: null })}>
                {t.categoryAll}
              </Chip>
              {categories.map((c) => (
                <Chip
                  key={c}
                  pressed={filter.category === c}
                  onClick={() => patch({ category: c })}
                >
                  {categoryTitle(index, c)}
                </Chip>
              ))}
            </fieldset>
          )}
          <SettingsSelect
            aria-label={t.sortLabel}
            value={filter.sort}
            onChange={(e) => patch({ sort: e.currentTarget.value as MarketSort })}
            wrapperClassName="ml-auto"
          >
            {SORTS.map((s) => (
              <option key={s} value={s}>
                {t.sorts[s]}
              </option>
            ))}
          </SettingsSelect>
        </div>
      </div>

      {loaded?.fetch.error && (
        <p role="status" className="flex items-center gap-2 text-xs text-warning">
          <Icon name="wifi-off" size="xs" />
          {fill(t.offline, { time: formatDate(loaded.fetch.fetchedAt, true) })}
        </p>
      )}
      {loaded && loaded.skipped > 0 && (
        <p className="text-xs text-muted">{fill(t.skipped, { n: loaded.skipped })}</p>
      )}
      {notice && (
        <p role="status" className="flex items-center gap-2 text-xs text-success">
          <Icon name="check-circle" size="xs" />
          {notice}
        </p>
      )}
      {actionError && detailEntry?.kind !== "plugin" && (
        <SettingsAlert title={actionError.title} message={actionError.message} />
      )}

      {!index ? (
        loadError ? (
          <div className="flex flex-col items-start gap-3">
            <SettingsAlert message={loadError} />
            <button type="button" className={settingsButtonClass} onClick={() => void load(true)}>
              <Icon name="retry" size="xs" />
              {t.retry}
            </button>
          </div>
        ) : (
          <p role="status" className="text-xs text-muted">
            {t.loading}
          </p>
        )
      ) : (
        <>
          {loadError && <SettingsAlert message={loadError} />}
          {results.length > 0 ? (
            <>
              {!browsing && (
                <p role="status" className="text-xs text-muted">
                  {fill(t.results, { n: results.length })}
                </p>
              )}
              <ul className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
                {results.map((e) => (
                  <EntryCard key={e.name} {...cardProps(e)} />
                ))}
              </ul>
            </>
          ) : (
            <p role="status" className="text-xs text-muted">
              {browsing ? t.emptyMarkets[kind] : t.empty}
            </p>
          )}
        </>
      )}

      {otherPlugins.length > 0 && (
        <section>
          <h3 className="mb-2 text-sm font-medium text-fg">{tp.otherInstalled}</h3>
          <ul className="space-y-2">
            {otherPlugins.map((inst) => (
              <li
                key={inst.name}
                className="settings-card flex flex-wrap items-center justify-between gap-2 rounded-xl p-3"
              >
                <span className="text-sm text-fg">
                  {inst.name} · v{inst.version}
                </span>
                <div className="flex items-center gap-2">
                  {inst.connector && (
                    <button
                      type="button"
                      className={settingsButtonClass}
                      aria-expanded={detail === inst.name}
                      onClick={() => setDetail(detail === inst.name ? null : inst.name)}
                    >
                      {tp.connection}
                    </button>
                  )}
                  <PluginToggle
                    inst={inst}
                    name={inst.name}
                    disabled={busy !== null}
                    onToggle={() => void togglePlugin(inst, inst.name)}
                  />
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => void uninstall({ ...inst, title: { zh: inst.name } })}
                    className={settingsButtonClass}
                    aria-label={fill(t.action, { action: t.uninstall, name: inst.name })}
                  >
                    {t.uninstall}
                  </button>
                </div>
                {active && inst.connector && detail === inst.name && (
                  <div className="w-full">
                    <PluginConnectionPanel
                      key={inst.installId}
                      inst={inst}
                      disabled={busy !== null}
                      run={exclusive}
                    />
                  </div>
                )}
              </li>
            ))}
          </ul>
          <p className="mt-2 text-xs text-muted">{tp.sessionHint}</p>
        </section>
      )}

      <EntryDetail
        index={index}
        entry={detailEntry}
        runPluginAction={exclusive}
        pluginError={actionError}
        state={detailEntry ? stateOf(detailEntry) : null}
        busy={detailEntry !== null && busy === detailEntry.name}
        disabled={busy !== null}
        onClose={() => setDetail(null)}
        onInstall={(v, values) => detailEntry && void install(detailEntry, v, values)}
        onUninstall={() => detailEntry && void uninstall(detailEntry)}
        onTogglePlugin={(inst) =>
          detailEntry && void togglePlugin(inst, localized(detailEntry.title))
        }
        test={detailEntry ? tests[detailEntry.name] : undefined}
        onTest={(inst) => void testConnection(inst)}
        onSaveEnv={(inst, version, values) =>
          detailEntry && void saveEnv(detailEntry, inst, version, values)
        }
      />
    </div>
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
        "inline-flex h-7 cursor-pointer items-center rounded-full px-3 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/45 motion-reduce:transition-none",
        pressed
          ? "bg-fg text-surface"
          : "bg-black/[0.04] text-muted hover:bg-black/[0.07] hover:text-fg dark:bg-white/[0.06] dark:hover:bg-white/[0.1]",
      )}
    >
      {children}
    </button>
  );
}

/** 条目图标：索引给了图标时经薄壳读取（转成 data: URL），没有或读取失败时用通用图标 */
function EntryIcon({ entry }: { entry: MarketEntry }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    const icon = entry.icon;
    if (!icon) return;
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
      className="grid size-10 shrink-0 place-items-center overflow-hidden rounded-xl bg-black/[0.035] text-muted ring-1 ring-inset ring-black/[0.04] dark:bg-white/[0.06] dark:ring-white/[0.07]"
    >
      {src ? (
        // biome-ignore lint/performance/noImgElement: 静态导出、data: URL，不经过 next/image
        <img src={src} alt="" className="size-7" />
      ) : (
        <Icon
          name={entry.kind === "skill" ? "bulb" : entry.kind === "mcp" ? "server" : "puzzle"}
          size="md"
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
}: {
  entry: MarketEntry;
  state: EntryState;
  busy: boolean;
  disabled: boolean;
  onInstall: (v: MarketVersion) => void;
}) {
  const name = localized(entry.title);
  const { status, target } = state;
  if (busy) {
    return (
      <span role="status" className="inline-flex h-8 items-center gap-1.5 text-xs text-muted">
        <Icon name="loader" size="xs" className="animate-spin" />
        {entry.kind === "plugin" ? tp.busy : t.installing}
      </span>
    );
  }
  if ((status === "install" || status === "update" || status === "broken") && target) {
    const label = status === "broken" ? t.repair : t.status[status];
    return (
      <button
        type="button"
        disabled={disabled}
        aria-label={fill(t.action, { action: label, name })}
        onClick={() => onInstall(target)}
        className={status === "install" ? settingsPrimaryButtonClass : settingsButtonClass}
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
    <span className="inline-flex h-8 items-center gap-1 text-xs text-muted">
      {status === "installed" && <Icon name="check" size="xs" />}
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
  if (inst.broken) return <span className="text-xs text-muted">{t.status.broken}</span>;
  const action = inst.enabled ? tp.disable : tp.enable;
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onToggle}
      aria-label={fill(t.action, { action, name })}
      className={settingsButtonClass}
    >
      {action}
    </button>
  );
}

function EntryCard({
  entry,
  state,
  busy,
  disabled,
  onOpen,
  onInstall,
}: {
  entry: MarketEntry;
  state: EntryState;
  busy: boolean;
  disabled: boolean;
  onOpen: () => void;
  onInstall: (v: MarketVersion) => void;
}) {
  const name = localized(entry.title);
  return (
    <li className="settings-card flex min-w-0 flex-col gap-3 rounded-2xl p-4">
      <button
        type="button"
        onClick={onOpen}
        aria-label={fill(t.openDetail, { name })}
        className="flex min-w-0 cursor-pointer items-start gap-3 rounded-lg text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/45"
      >
        <EntryIcon entry={entry} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium text-fg">{name}</span>
          <span className="mt-1 line-clamp-2 text-xs text-muted">
            {localized(entry.description)}
          </span>
        </span>
      </button>
      <div className="flex items-center justify-between gap-2">
        <span className="text-2xs text-muted tabular-nums">
          {state.installed
            ? fill(t.detail.installedVersion, { version: state.installed.version })
            : state.target
              ? `v${state.target.version}`
              : ""}
        </span>
        <StatusButton
          entry={entry}
          state={state}
          busy={busy}
          disabled={disabled}
          onInstall={onInstall}
        />
      </div>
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
        <Icon name="loader" size="xs" className="animate-spin" />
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
  // 表单只对应一个版本的模板，字段、校验与写入都用它：要安装、更新或修复时是目标版本（填的是它的参数）；
  // 已是最新时是当前安装的版本（修改的是当前安装的值）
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
  // 已保存的值：打开详情时读出（安装、更新、修复时回填）。读取中与读取失败都不能当作“没有保存的值”，
  // 否则提交会用空值覆盖已保存的值；读取成功前禁用表单与提交，迟到的结果也只替换“读取中”的状态
  const [envState, setEnvState] = useState<
    | { name: string; status: "loading" }
    | { name: string; status: "error"; message: string }
    | { name: string; status: "ready"; values: Record<string, string> }
    | null
  >(null);
  const [reload, setReload] = useState(0);
  const entryName = open && isMcp ? entry.name : null;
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
        <Dialog.Overlay className="glass-fade fixed inset-0 z-50 bg-black/25" />
        <Dialog.Content className="fixed inset-y-2 right-2 z-50 flex w-[min(calc(100vw-1rem),460px)] flex-col overflow-hidden rounded-2xl bg-surface text-fg shadow-2xl ring-1 ring-black/[0.08] outline-none dark:ring-white/[0.1]">
          {entry && state && (
            <>
              <div className="flex items-start gap-3 border-b border-black/[0.06] p-5 dark:border-white/[0.08]">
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
              <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-3">
                <span className="text-xs text-muted">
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
                      className={settingsButtonClass}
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
                  />
                </div>
              </div>
              <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-5 pb-6">
                <p className="text-2xs text-muted">{t.detail.source}</p>
                {entry.kind === "plugin" && <p className="text-xs text-muted">{tp.sessionHint}</p>}
                {entry.kind === "plugin" && pluginError && (
                  <SettingsAlert title={pluginError.title} message={pluginError.message} />
                )}
                {entry.kind === "plugin" &&
                  (inst?.connector ? (
                    <PluginConnectionPanel
                      key={inst.installId}
                      inst={inst}
                      disabled={disabled}
                      run={runPluginAction}
                    />
                  ) : (
                    !inst &&
                    pending?.mcp?.transport === "http" && (
                      <p className="text-xs text-muted">
                        {tp.beforeInstall} {pending.mcp.url}
                      </p>
                    )
                  ))}
                {isMcp && template && needsEnv && (
                  <div className="flex flex-col gap-3">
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
                        <Icon name="loader" size="xs" className="animate-spin" />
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
                  <section className="flex flex-col items-start gap-2">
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
                <section>
                  <h4 className="mb-2 text-xs font-medium text-muted">{t.detail.readme}</h4>
                  <Readme path={entry.readme} />
                </section>
                <section>
                  <h4 className="mb-2 text-xs font-medium text-muted">{t.detail.versions}</h4>
                  <ul className="space-y-2">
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
