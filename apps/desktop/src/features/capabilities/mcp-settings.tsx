"use client";

import { localized, type MarketIndex, parseMarketIndex } from "@primus/protocol";
import { useEffect, useId, useRef, useState } from "react";
import { Icon } from "@/components/icons";
import {
  GlassDialog,
  GlassDialogClose,
  GlassDialogContent,
  GlassDialogDescription,
  GlassDialogTitle,
} from "@/components/ui/glass-dialog";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/glass-tabs";
import { Switch } from "@/components/ui/switch";
import { Tooltip } from "@/components/ui/tooltip";
import {
  type CliOutput,
  getPlatform,
  type MarketInstalled,
  MCP_CONFLICT,
  type McpConfigFile,
  PlatformError,
} from "@/lib/platform";
import { strings } from "@/lib/strings";
import { cn } from "@/lib/utils";
import { entryState } from "../market/market-logic";
import {
  archOf,
  installMarketMcp,
  marketRecords,
  reconcileMarketMcp,
  uninstallMarketMcp,
} from "../market/mcp-install";
import { Badge, errorText } from "../settings/account-models";
import { SettingsSelect } from "../settings/settings-section";
import {
  DEFAULT_EXPOSURE,
  formatPairs,
  isRecord,
  joinCommandLine,
  listServers,
  listSharedServers,
  MCP_EXPOSURES,
  type McpDocument,
  type McpExposure,
  type McpListResult,
  type McpServerView,
  type McpTransport,
  ownValue,
  parseMcpDocument,
  parseMcpList,
  parsePairs,
  parsePastedServers,
  removeServer,
  setServer,
  setServerEnabled,
  setSharedServerEnabled,
  splitCommandLine,
  validServerName,
} from "./mcp-config";
import {
  buttonClass,
  cardClass,
  fill,
  iconButtonClass,
  inputClass,
  primaryButtonClass,
} from "./ui";

// 能力中心·MCP（ADR 0017）：编辑用户级 mcp.json（列出、添加——填写或粘贴 JSON、编辑、删除、启停），
// 测试连接（Core `mcp list --json`）与 OAuth 登录 / 退出（Core `mcp login` / `logout`，Core 自己打开浏览器）。
// 每次修改都基于最近读出的原文与版本：文件在别处被改过时薄壳以 `conflict` 拒绝，这里重新读取后请用户再操作一次。
// `~/.agents/mcp.json`（与其他工具共用，ADR 0022）只读展示：启停写成用户级 mcp.json 里的覆盖项，不改那个文件。
// 能力市场安装的服务器（ADR 0024 M2）标“来自市场 · v版本”，可更新到推荐版本（沿用已保存的环境变量）或卸载
// （删 mcp.json 条目、安装目录与保存的值）；删除按钮对它们同样走卸载，不留残余。

const t = strings.settings.capabilities;
const tm = t.mcp;
const tmk = strings.settings.market.mcp;

/** 市场相关的状态：已安装列表、缓存的索引（用来判断有没有更新）、本机架构与 App 版本 */
interface MarketState {
  installed: MarketInstalled[];
  index: MarketIndex | null;
  arch: ReturnType<typeof archOf>;
  appVersion: string | null;
}
const td = tm.dialog;

/** mcp.json 在别处被改过：界面已重新读取，编辑中的内容基于旧文件，需要重新打开 */
class McpConflictError extends Error {}

/** 命令行调用失败时给用户看的说明：超时，或 stderr / stdout 的最后几行 */
export function cliFailure(out: CliOutput): string {
  if (out.timedOut) return tm.timedOut;
  const text = (out.stderr || out.stdout).trim();
  return text
    ? text.split("\n").slice(-5).join("\n")
    : fill(tm.exitCode, { code: out.code ?? "-" });
}

export function McpSettings() {
  const [file, setFile] = useState<McpConfigFile | null>(null);
  const fileRef = useRef<McpConfigFile | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<{ title: string; message: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [report, setReport] = useState<McpListResult | null>(null);
  // 编辑框绑定打开时显示的文件快照：保存按这份快照的版本写入，期间文件被重新读取或在别处改过都会以冲突拒绝
  const [editing, setEditing] = useState<{
    server: McpServerView | null;
    base: McpConfigFile;
  } | null>(null);
  const [pendingDelete, setPendingDelete] = useState<McpServerView | null>(null);
  const [market, setMarket] = useState<MarketState | null>(null);

  const apply = (f: McpConfigFile) => {
    fileRef.current = f;
    setFile(f);
  };

  const reload = async () => {
    try {
      apply(await (await getPlatform()).mcpConfigRead());
      setLoadError(null);
    } catch (e) {
      setLoadError(errorText(e, tm.loadFailed));
    }
  };

  /** 市场安装记录与缓存的索引；读不到时只是不显示市场信息，不影响编辑 mcp.json */
  const loadMarket = async (records?: Promise<MarketInstalled[]>) => {
    try {
      const platform = await getPlatform();
      const [installed, fetched, app] = await Promise.all([
        records ?? platform.marketInstalledList(),
        platform.marketIndexFetch(false).catch(() => null),
        platform.appInfo().catch(() => null),
      ]);
      let index: MarketIndex | null = null;
      try {
        const parsed = fetched ? parseMarketIndex(JSON.parse(fetched.text)) : null;
        index = parsed?.ok ? parsed.index : null;
      } catch {
        index = null;
      }
      setMarket({
        installed,
        index,
        arch: archOf(app?.arch),
        appVersion: app && app.runtime === "tauri" ? app.appVersion : null,
      });
    } catch {
      setMarket(null);
    }
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: 只在挂载时读取一次
  useEffect(() => {
    let active = true;
    const platform = getPlatform();
    const records = platform.then((p) => p.marketInstalledList());
    void loadMarket(records);
    // 首次展示与测试使用对账后的本地配置；不等待联网索引。离开页签则停止排队中的改写。
    void (async () => {
      try {
        await reconcileMarketMcp(await platform, await records, () => !active);
      } catch {
        if (active) setActionError({ title: tmk.configCheckFailed, message: tmk.configCheckHint });
      }
      if (active) await reload();
    })();
    return () => {
      active = false;
    };
  }, []);

  let parseError: string | null = null;
  let servers: McpServerView[] = [];
  let userDoc: McpDocument | null = null;
  // `~/.agents/mcp.json`：文件不存在时不显示这一节
  let sharedDoc: McpDocument | null = null;
  let sharedError: string | null = null;
  const agents = file?.agents ?? null;
  if (agents?.error) sharedError = fill(tm.shared.loadFailed, { message: agents.error });
  else if (agents && agents.text !== null) {
    try {
      sharedDoc = parseMcpDocument(agents.text);
    } catch (e) {
      sharedError = fill(tm.shared.parseFailed, { message: errorText(e, tm.parseFailed) });
    }
  }
  if (file) {
    try {
      userDoc = parseMcpDocument(file.text);
      servers = listServers(userDoc, sharedDoc);
    } catch (e) {
      parseError = errorText(e, tm.parseFailed);
    }
  }
  const sharedServers = sharedDoc ? listSharedServers(sharedDoc, userDoc) : [];

  /** 基于 `base`（默认最近读出的文件）的原文改写并保存；版本冲突时重新读取并报错 */
  const save = async (mutate: (text: string | null) => string, base?: McpConfigFile) => {
    const current = base ?? fileRef.current;
    if (!current) throw new Error(tm.loadFailed);
    const next = mutate(current.text);
    try {
      const version = await (await getPlatform()).mcpConfigWrite(next, current.version);
      apply({ ...current, text: next, version });
      // 测试结果按名字对应，配置变了就不再可信：需要重新测试
      setReport(null);
    } catch (e) {
      if (e instanceof PlatformError && e.code === MCP_CONFLICT) {
        await reload();
        throw new McpConflictError(tm.conflict);
      }
      throw e;
    }
  };

  const run = async (id: string, title: string, action: () => Promise<void>) => {
    setBusy(id);
    setActionError(null);
    setNotice(null);
    try {
      await action();
    } catch (e) {
      setActionError({ title, message: errorText(e, title) });
    } finally {
      setBusy(null);
    }
  };

  const test = () =>
    run("test", tm.testFailed, async () => {
      setReport(null);
      setReport(parseMcpList(await (await getPlatform()).mcpList()));
    });

  const toggle = (s: McpServerView, enabled: boolean) =>
    run(s.name, tm.saveFailed, () => save((text) => setServerEnabled(text, s.name, enabled)));

  // 覆盖项写不写 `enabled: true` 取决于共享定义本身是否停用：保存前重新读取，用户级文件或共享文件在界面读出后
  // 被改过就按冲突处理（界面换成新读出的内容，请用户再操作一次），保证写入的覆盖项与界面都对应 Core 的生效状态
  const toggleShared = (s: McpServerView, enabled: boolean) =>
    run(`shared:${s.name}`, tm.saveFailed, async () => {
      const shown = fileRef.current;
      const fresh = await (await getPlatform()).mcpConfigRead();
      if (
        !shown ||
        fresh.version !== shown.version ||
        (fresh.agents?.text ?? null) !== (shown.agents?.text ?? null) ||
        (fresh.agents?.error ?? null) !== (shown.agents?.error ?? null)
      ) {
        apply(fresh);
        setReport(null);
        throw new McpConflictError(tm.conflict);
      }
      const doc = parseMcpDocument(fresh.agents?.text ?? null);
      const servers = isRecord(doc.root.mcpServers) ? doc.root.mcpServers : {};
      const entry = Object.hasOwn(servers, s.name) ? servers[s.name] : undefined;
      await save(
        (text) =>
          setSharedServerEnabled(
            text,
            s.name,
            enabled,
            !(isRecord(entry) && entry.enabled === false),
          ),
        fresh,
      );
    });

  const login = (s: McpServerView) =>
    run(s.name, tm.loginFailed, async () => {
      setNotice(tm.loggingIn);
      const out = await (await getPlatform()).mcpLogin(s.name);
      if (out.code !== 0 || out.timedOut) {
        setNotice(null);
        throw new Error(cliFailure(out));
      }
      setNotice(fill(tm.loginDone, { name: s.name }));
    });

  const logout = (s: McpServerView) =>
    run(s.name, tm.logoutFailed, async () => {
      const out = await (await getPlatform()).mcpLogout(s.name);
      if (out.code !== 0 || out.timedOut) throw new Error(cliFailure(out));
      setNotice(fill(tm.logoutDone, { name: s.name }));
    });

  // 市场安装的服务器：名字 → 安装记录
  const records =
    market && file
      ? marketRecords(file.text, market.installed)
      : new Map<string, MarketInstalled>();

  const uninstallMarket = (inst: MarketInstalled) =>
    run(inst.name, strings.settings.market.uninstallFailed, async () => {
      await uninstallMarketMcp(await getPlatform(), inst);
      await Promise.all([reload(), loadMarket()]);
      setReport(null);
      setNotice(fill(tmk.uninstalled, { name: inst.name }));
    });

  const updateMarket = (inst: MarketInstalled) =>
    run(inst.name, strings.settings.market.installFailed, async () => {
      const entry = market?.index?.entries.find((e) => e.kind === "mcp" && e.name === inst.name);
      const target = entry
        ? entryState(entry, new Map([[inst.name, inst]]), market?.appVersion ?? null, {
            arch: market?.arch ?? null,
          }).target
        : null;
      if (!entry || !target) throw new Error(strings.settings.market.statusHint.incompatible);
      const platform = await getPlatform();
      // 沿用已保存的值：进入同名操作锁之后再读（null），排队期间别处保存的新值不会被旧值写回；
      // 读不出时报错（不当作空值覆盖），由用户重试
      await installMarketMcp(platform, entry, target, null, inst);
      await Promise.all([reload(), loadMarket()]);
      setReport(null);
      setNotice(fill(tmk.updated, { name: localized(entry.title), version: target.version }));
    });

  /** 市场条目可以更新到的版本；没有时为 null */
  const updateTarget = (inst: MarketInstalled): string | null => {
    const entry = market?.index?.entries.find((e) => e.kind === "mcp" && e.name === inst.name);
    if (!entry || inst.missing) return null;
    const state = entryState(entry, new Map([[inst.name, inst]]), market?.appVersion ?? null, {
      arch: market?.arch ?? null,
    });
    return state.status === "update" && state.target ? state.target.version : null;
  };

  const confirmDelete = () => {
    const s = pendingDelete;
    setPendingDelete(null);
    if (!s) return;
    const inst = records.get(s.name);
    if (inst) {
      void uninstallMarket(inst);
      return;
    }
    void run(s.name, tm.saveFailed, async () => {
      // 删除前始终重新核实来源（市场页签刚安装的新条目可能尚未同步到本页签缓存的 market 快照）：
      // 市场安装的服务器要走卸载（删目录与保存的值），不能只删配置；确认不了来源就报错，由用户重试
      const platform = await getPlatform();
      const found = marketRecords(
        fileRef.current?.text ?? null,
        await platform.marketInstalledList(),
      ).get(s.name);
      if (found) {
        // 确认框按普通删除显示的说明：不扩大成卸载（会删安装目录与保存的值），读到来源后请用户按卸载的说明再确认
        await loadMarket();
        throw new Error(fill(tmk.originChanged, { name: found.name }));
      }
      await save((text) => removeServer(text, s.name));
    });
  };

  if (!file && !loadError) return <p className="text-sm text-muted">{tm.loading}</p>;
  const editable = file !== null && parseError === null;
  const reports = new Map((report?.servers ?? []).map((r) => [r.name, r]));

  return (
    <section className="flex flex-col gap-2">
      <h3 className="px-1 text-xs font-medium text-muted">{tm.title}</h3>
      {file && (
        <p className="truncate px-1 text-xs text-muted">{fill(tm.file, { path: file.path })}</p>
      )}
      {(loadError || parseError) && (
        <div role="alert" className="rounded-2xl px-4 py-3 text-sm ring-1 ring-danger/40">
          <p className="font-medium text-danger">{loadError ?? tm.parseFailed}</p>
          {parseError && <p className="mt-1 text-muted">{parseError}</p>}
          <button type="button" onClick={() => void reload()} className={cn(buttonClass, "mt-2")}>
            <Icon name="refresh" size="sm" />
            {tm.reload}
          </button>
        </div>
      )}
      {notice && (
        <p role="status" className="px-1 text-sm text-muted">
          {notice}
        </p>
      )}
      {actionError && (
        <div role="alert" className="rounded-2xl px-4 py-3 text-sm ring-1 ring-danger/40">
          <p className="font-medium text-danger">{actionError.title}</p>
          <p className="mt-1 whitespace-pre-wrap break-words text-muted">{actionError.message}</p>
        </div>
      )}
      {report && (report.errors.length > 0 || report.note) && (
        <div className="rounded-2xl px-4 py-3 text-sm ring-1 ring-danger/40">
          {report.errors.length > 0 && (
            <>
              <p className="font-medium text-danger">{tm.configErrors}</p>
              {report.errors.map((e) => (
                <p key={e} className="mt-1 break-words text-xs text-muted">
                  {e}
                </p>
              ))}
            </>
          )}
          {report.note && <p className="mt-1 text-xs text-muted">{report.note}</p>}
        </div>
      )}
      <div className={cardClass}>
        {editable && servers.length === 0 && (
          <p className="px-4 py-3 text-xs text-muted">{tm.empty}</p>
        )}
        {servers.length > 0 && (
          <ul aria-label={tm.title} className="divide-y divide-border">
            {servers.map((s) => {
              const r = reports.get(s.name);
              const inst = records.get(s.name);
              const next = inst ? updateTarget(inst) : null;
              return (
                <li key={s.name} className="flex items-start gap-3 px-4 py-3">
                  <div className="min-w-0 flex-1">
                    <p className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
                      <span className="truncate font-medium">{s.name}</span>
                      {inst && (
                        <Tooltip
                          content={
                            inst.missing
                              ? tmk.missingHint
                              : fill(tmk.fromMarketHint, { dir: inst.dir })
                          }
                        >
                          <span>
                            <Badge>
                              {inst.missing || inst.broken || inst.configPending
                                ? tmk.brokenBadge
                                : fill(tmk.fromMarket, { version: inst.version })}
                            </Badge>
                          </span>
                        </Tooltip>
                      )}
                      {s.transport && <Badge>{tm.transports[s.transport]}</Badge>}
                      <Tooltip content={ownValue(tm.exposureHints, s.exposure) ?? s.exposure}>
                        <span>
                          <Badge>{ownValue(tm.exposures, s.exposure) ?? s.exposure}</Badge>
                        </span>
                      </Tooltip>
                    </p>
                    <Tooltip content={s.target}>
                      <p className="mt-0.5 truncate text-xs text-muted">{s.target}</p>
                    </Tooltip>
                    {s.description && (
                      <p className="mt-0.5 line-clamp-2 text-xs text-muted">{s.description}</p>
                    )}
                    {s.error && (
                      <p className="mt-0.5 text-xs text-danger">
                        {tm.invalid}：{s.error}
                      </p>
                    )}
                    {r && <ServerState state={r.state} tools={r.tools.length} error={r.error} />}
                    {inst && editable && (
                      <div className="mt-1 flex gap-3 text-xs">
                        {next && (
                          <button
                            type="button"
                            aria-label={fill(tmk.updateLabel, { name: s.name, version: next })}
                            disabled={busy !== null}
                            onClick={() => void updateMarket(inst)}
                            className="text-accent hover:underline disabled:opacity-50"
                          >
                            {fill(tmk.update, { version: next })}
                          </button>
                        )}
                        <button
                          type="button"
                          aria-label={fill(tmk.uninstallLabel, { name: s.name })}
                          disabled={busy !== null}
                          onClick={() => setPendingDelete(s)}
                          className="text-muted hover:underline disabled:opacity-50"
                        >
                          {tmk.uninstall}
                        </button>
                      </div>
                    )}
                    {s.transport === "http" && editable && (
                      <div className="mt-1 flex gap-3 text-xs">
                        <button
                          type="button"
                          aria-label={fill(tm.loginLabel, { name: s.name })}
                          disabled={busy !== null}
                          onClick={() => void login(s)}
                          className="text-accent hover:underline disabled:opacity-50"
                        >
                          {tm.login}
                        </button>
                        <button
                          type="button"
                          aria-label={fill(tm.logoutLabel, { name: s.name })}
                          disabled={busy !== null}
                          onClick={() => void logout(s)}
                          className="text-muted hover:underline disabled:opacity-50"
                        >
                          {tm.logout}
                        </button>
                      </div>
                    )}
                  </div>
                  <Switch
                    ariaLabel={fill(tm.enable, { name: s.name })}
                    checked={s.enabled}
                    disabled={busy !== null || !editable}
                    onCheckedChange={(enabled) => void toggle(s, enabled)}
                  />
                  <Tooltip content={t.edit}>
                    <button
                      type="button"
                      aria-label={fill(tm.editLabel, { name: s.name })}
                      disabled={busy !== null || !editable}
                      onClick={() => file && setEditing({ server: s, base: file })}
                      className={iconButtonClass}
                    >
                      <Icon name="pen" />
                    </button>
                  </Tooltip>
                  <Tooltip content={t.delete}>
                    <button
                      type="button"
                      aria-label={fill(tm.deleteLabel, { name: s.name })}
                      disabled={busy !== null || !editable}
                      onClick={() => setPendingDelete(s)}
                      className={cn(iconButtonClass, "hover:text-danger")}
                    >
                      <Icon name="trash" />
                    </button>
                  </Tooltip>
                </li>
              );
            })}
          </ul>
        )}
        <div className="flex flex-wrap items-center gap-2 px-4 py-3">
          <button
            type="button"
            onClick={() => file && setEditing({ server: null, base: file })}
            disabled={busy !== null || !editable}
            className={buttonClass}
          >
            <Icon name="plus" size="sm" />
            {tm.add}
          </button>
          <Tooltip content={tm.testHint}>
            <button
              type="button"
              onClick={() => void test()}
              disabled={busy !== null || !file}
              className={buttonClass}
            >
              <Icon name={busy === "test" ? "loader" : "activity"} size="sm" />
              {busy === "test" ? tm.testing : tm.test}
            </button>
          </Tooltip>
        </div>
      </div>
      {agents && (sharedDoc || sharedError) && (
        <div className={cardClass}>
          <div className="px-4 pt-3">
            <p className="text-sm font-medium">{tm.shared.title}</p>
            <p className="mt-0.5 truncate text-xs text-muted">
              {fill(tm.shared.file, { path: agents.path })}
            </p>
            <p className="mt-0.5 text-xs text-muted">{tm.shared.hint}</p>
            {sharedError && <p className="mt-1 text-xs text-danger">{sharedError}</p>}
          </div>
          {sharedDoc && sharedServers.length === 0 && (
            <p className="px-4 py-3 text-xs text-muted">{tm.shared.empty}</p>
          )}
          {sharedServers.length > 0 && (
            <ul aria-label={tm.shared.title} className="divide-y divide-border">
              {sharedServers.map((s) => {
                const r = reports.get(s.name);
                return (
                  <li key={s.name} className="flex items-start gap-3 px-4 py-3">
                    <div className="min-w-0 flex-1">
                      <p className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
                        <span className="truncate font-medium">{s.name}</span>
                        {s.transport && <Badge>{tm.transports[s.transport]}</Badge>}
                        <Tooltip content={ownValue(tm.exposureHints, s.exposure) ?? s.exposure}>
                          <span>
                            <Badge>{ownValue(tm.exposures, s.exposure) ?? s.exposure}</Badge>
                          </span>
                        </Tooltip>
                      </p>
                      <Tooltip content={s.target}>
                        <p className="mt-0.5 truncate text-xs text-muted">{s.target}</p>
                      </Tooltip>
                      {s.description && (
                        <p className="mt-0.5 line-clamp-2 text-xs text-muted">{s.description}</p>
                      )}
                      {(s.error || s.overrideError) && (
                        <p className="mt-0.5 text-xs text-danger">
                          {tm.invalid}：{s.error ?? s.overrideError}
                        </p>
                      )}
                      {r && !s.error && (
                        <ServerState state={r.state} tools={r.tools.length} error={r.error} />
                      )}
                      {s.transport === "http" && !s.error && (
                        <div className="mt-1 flex gap-3 text-xs">
                          <button
                            type="button"
                            aria-label={fill(tm.loginLabel, { name: s.name })}
                            disabled={busy !== null}
                            onClick={() => void login(s)}
                            className="text-accent hover:underline disabled:opacity-50"
                          >
                            {tm.login}
                          </button>
                          <button
                            type="button"
                            aria-label={fill(tm.logoutLabel, { name: s.name })}
                            disabled={busy !== null}
                            onClick={() => void logout(s)}
                            className="text-muted hover:underline disabled:opacity-50"
                          >
                            {tm.logout}
                          </button>
                        </div>
                      )}
                    </div>
                    <Switch
                      ariaLabel={fill(tm.enable, { name: s.name })}
                      checked={s.enabled}
                      disabled={busy !== null || !editable || s.error !== null || !!s.overrideError}
                      onCheckedChange={(enabled) => void toggleShared(s, enabled)}
                    />
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
      <p className="px-1 text-xs text-muted">{t.newSessionHint}</p>

      {editing !== null && (
        <ServerDialog
          server={editing.server}
          existing={servers.map((s) => s.name)}
          onClose={() => setEditing(null)}
          onSubmit={async (mutate) => {
            try {
              await save(mutate, editing.base);
            } catch (e) {
              // 冲突：对话框里的条目基于旧文件，关掉对话框，让用户在新内容上重新编辑
              if (!(e instanceof McpConflictError)) throw e;
              setActionError({ title: tm.saveFailed, message: e.message });
            }
            setEditing(null);
          }}
        />
      )}

      <GlassDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => !open && setPendingDelete(null)}
      >
        <GlassDialogContent>
          <GlassDialogTitle>
            {pendingDelete ? fill(tm.deleteTitle, { name: pendingDelete.name }) : null}
          </GlassDialogTitle>
          <GlassDialogDescription>
            {pendingDelete && records.has(pendingDelete.name)
              ? fill(tmk.uninstallConfirm, { name: pendingDelete.name })
              : tm.deleteDescription}
          </GlassDialogDescription>
          <div className="mt-5 flex justify-end gap-2 text-sm">
            <GlassDialogClose asChild>
              <button type="button" className="rounded-full bg-hover px-4 py-1.5">
                {t.cancel}
              </button>
            </GlassDialogClose>
            <button
              type="button"
              onClick={confirmDelete}
              className="rounded-full bg-hover px-4 py-1.5 font-medium text-danger ring-1 ring-danger/40"
            >
              {t.deleteConfirm}
            </button>
          </div>
        </GlassDialogContent>
      </GlassDialog>
    </section>
  );
}

function ServerState({ state, tools, error }: { state: string; tools: number; error?: string }) {
  const label =
    state === "connected"
      ? fill(tm.states.connected, { n: tools })
      : (tm.states[state as keyof typeof tm.states] ?? state);
  const ok = state === "connected" || state === "disabled";
  return (
    <div className="mt-1 text-xs">
      <p className={cn("flex items-center gap-1", ok ? "text-muted" : "text-danger")}>
        <Icon name={state === "connected" ? "check-circle" : ok ? "minus" : "alert-circle"} />
        {label}
      </p>
      {error && (
        <p className="mt-0.5 line-clamp-3 whitespace-pre-wrap break-words text-muted">{error}</p>
      )}
    </div>
  );
}

/** 表单管理的字段：保存时先从原条目去掉，再按表单写回；其余字段（oauth、timeout、enabled 等）保留 */
const FORM_KEYS = [
  "type",
  "command",
  "args",
  "env",
  "cwd",
  "url",
  "headers",
  "description",
  "exposure",
];

interface FormState {
  name: string;
  transport: McpTransport;
  command: string;
  env: string;
  cwd: string;
  url: string;
  headers: string;
  description: string;
  exposure: McpExposure;
}

/** 条目 → 表单；传输方式与暴露方式按条目本身判断 */
function formFrom(name: string, entry: unknown): FormState {
  const e = isRecord(entry) ? entry : {};
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const args = Array.isArray(e.args)
    ? e.args.filter((a): a is string => typeof a === "string")
    : [];
  const exposure = str(e.exposure) === "codemode-deferred" ? DEFAULT_EXPOSURE : str(e.exposure);
  return {
    name,
    transport: typeof e.url === "string" ? "http" : "stdio",
    command: typeof e.command === "string" ? joinCommandLine([e.command, ...args]) : "",
    env: formatPairs(e.env, "="),
    cwd: str(e.cwd),
    url: str(e.url),
    headers: formatPairs(e.headers, ":"),
    description: str(e.description),
    exposure: (MCP_EXPOSURES as readonly string[]).includes(exposure)
      ? (exposure as McpExposure)
      : DEFAULT_EXPOSURE,
  };
}

/**
 * 表单 → 条目；`base` 是编辑前的条目。表单文本没改动的字段（命令与参数、环境变量、请求头）沿用 `base` 中的原值，
 * 不经文本往返（值里的首尾空白、换行等无法在表单文本中无损表示）。填写不完整时抛出中文错误
 */
export function entryFromForm(form: FormState, base: unknown): Record<string, unknown> {
  const original: Record<string, unknown> = isRecord(base) ? structuredClone(base) : {};
  const initial = formFrom(form.name, original);
  const entry: Record<string, unknown> = { ...original };
  for (const k of FORM_KEYS) delete entry[k];
  const keep = (field: keyof FormState, ...keys: string[]) => {
    if (form[field] !== initial[field] || form.transport !== initial.transport) return false;
    for (const k of keys) if (k in original) entry[k] = original[k];
    return true;
  };
  if (form.transport === "stdio") {
    delete entry.oauth;
    delete entry.auth;
    if (!keep("command", "command", "args")) {
      const [command, ...args] = splitCommandLine(form.command);
      if (!command) throw new Error(td.commandRequired);
      entry.command = command;
      if (args.length) entry.args = args;
    } else if (typeof entry.command !== "string" || !entry.command)
      throw new Error(td.commandRequired);
    if (!keep("env", "env")) {
      const env = parsePairs(form.env, "=", `${td.env}：`);
      if (Object.keys(env).length) entry.env = env;
    }
    if (form.cwd.trim()) entry.cwd = form.cwd.trim();
  } else {
    if (!form.url.trim()) throw new Error(td.urlRequired);
    entry.url = form.url.trim();
    if (!keep("headers", "headers")) {
      const headers = parsePairs(form.headers, ":", `${td.headers}：`);
      if (Object.keys(headers).length) entry.headers = headers;
    }
  }
  if (form.description.trim()) entry.description = form.description.trim();
  if (form.exposure !== DEFAULT_EXPOSURE) entry.exposure = form.exposure;
  return entry;
}

type Mode = "form" | "json";

function ServerDialog({
  server,
  existing,
  onClose,
  onSubmit,
}: {
  server: McpServerView | null;
  existing: string[];
  onClose: () => void;
  onSubmit: (mutate: (text: string | null) => string) => Promise<void>;
}) {
  const [mode, setMode] = useState<Mode>("form");
  const [form, setForm] = useState<FormState>(() => formFrom(server?.name ?? "", server?.entry));
  const [json, setJson] = useState(() => (server ? JSON.stringify(server.entry, null, 2) : ""));
  /** 编辑的基底：最初是文件中的条目，从 JSON 切回表单时换成 JSON 里的条目（表单不管的字段以它为准） */
  const [base, setBase] = useState<unknown>(() => server?.entry);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ids = {
    name: useId(),
    transport: useId(),
    command: useId(),
    env: useId(),
    cwd: useId(),
    url: useId(),
    headers: useId(),
    description: useId(),
    exposure: useId(),
    json: useId(),
    modes: useId(),
  };
  const set = <K extends keyof FormState>(key: K, value: FormState[K]) =>
    setForm((f) => ({ ...f, [key]: value }));

  // 编辑时两种方式互相同步：表单 → JSON 保留表单不管的字段；JSON 解析不了时保留表单原样
  const switchMode = (next: Mode) => {
    if (server && next === "json" && mode === "form") {
      try {
        setJson(JSON.stringify(entryFromForm(form, base), null, 2));
      } catch {
        // 表单填写不完整：保留上次的 JSON
      }
    } else if (server && next === "form" && mode === "json") {
      try {
        const value: unknown = JSON.parse(json);
        if (isRecord(value)) {
          setBase(value);
          setForm(formFrom(form.name, value));
        }
      } catch {
        // JSON 无效：保留表单原样
      }
    }
    setMode(next);
  };

  // 粘贴 JSON 时预览将添加的服务器
  let pasted: {
    names: string[];
    unnamed: boolean;
    notes: string[];
    error: string | null;
  } | null = null;
  if (mode === "json" && !server && json.trim()) {
    try {
      const r = parsePastedServers(json);
      pasted = {
        names: r.servers.map(([n]) => n || form.name.trim()),
        // 按粘贴的原文判断，不看已代入的名称：否则输入第一个字符后名称框就消失了
        unnamed: r.servers.some(([n]) => n === ""),
        notes: r.notes,
        error: null,
      };
    } catch (e) {
      pasted = { names: [], unnamed: false, notes: [], error: errorText(e, td.json) };
    }
  }
  const needsName = mode === "form" || server !== null || (pasted?.unnamed ?? false);
  const nameInvalid = needsName && form.name.trim() !== "" && !validServerName(form.name.trim());

  /** 本次要写入的 [名字, 条目]；改名时的原名由 previous 给出 */
  const collect = (): [string, Record<string, unknown>][] => {
    const name = form.name.trim();
    if (mode === "form") return [[name, entryFromForm(form, base)]];
    if (server) {
      let value: unknown;
      try {
        value = JSON.parse(json);
      } catch (e) {
        throw new Error(errorText(e, td.json));
      }
      if (!isRecord(value)) throw new Error(td.json);
      return [[name, value]];
    }
    const r = parsePastedServers(json);
    return r.servers.map(([n, entry]) => {
      if (n) return [n, entry];
      if (!name) throw new Error(td.jsonNameNeeded);
      return [name, entry];
    });
  };

  const submit = async () => {
    setError(null);
    let entries: [string, Record<string, unknown>][];
    try {
      if (needsName && !validServerName(form.name.trim())) throw new Error(td.nameInvalid);
      entries = collect();
    } catch (e) {
      setError(errorText(e, tm.saveFailed));
      return;
    }
    setSaving(true);
    try {
      await onSubmit((text) => {
        let next = text;
        for (const [name, entry] of entries) {
          // 编辑：替换原条目（可改名）；粘贴 JSON：同名的服务器被替换；表单添加：同名报冲突
          const previous = server
            ? server.name
            : mode === "json" && existing.includes(name)
              ? name
              : undefined;
          next = setServer(next, name, entry, previous);
        }
        return next ?? "";
      });
    } catch (e) {
      setError(errorText(e, tm.saveFailed));
    } finally {
      setSaving(false);
    }
  };

  const label = (id: string, text: string) => (
    <label htmlFor={id} className="mb-1 block text-xs text-muted">
      {text}
    </label>
  );

  return (
    <GlassDialog open onOpenChange={(open) => !open && !saving && onClose()}>
      <GlassDialogContent>
        <GlassDialogTitle>{server ? td.editTitle : td.addTitle}</GlassDialogTitle>
        <GlassDialogDescription className="sr-only">
          {server ? td.editTitle : td.addTitle}
        </GlassDialogDescription>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
          className="scroll-thin mt-3 flex max-h-[65vh] flex-col gap-3 overflow-y-auto pr-1"
        >
          <Tabs value={mode} onValueChange={(v) => switchMode(v as Mode)}>
            <TabsList aria-label={td.modesLabel}>
              {(["form", "json"] as const).map((m) => (
                <TabsTrigger key={m} value={m}>
                  {td.modes[m]}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
          {needsName && (
            <div>
              {label(ids.name, td.name)}
              <input
                id={ids.name}
                value={form.name}
                onChange={(e) => set("name", e.target.value)}
                placeholder={td.namePlaceholder}
                spellCheck={false}
                aria-invalid={nameInvalid}
                className={inputClass}
              />
              {nameInvalid && <p className="mt-1 text-xs text-danger">{td.nameInvalid}</p>}
            </div>
          )}
          {mode === "form" ? (
            <>
              <div>
                {label(ids.transport, td.transport)}
                <SettingsSelect
                  id={ids.transport}
                  size="lg"
                  align="start"
                  wrapperClassName="w-full"
                  value={form.transport}
                  onValueChange={(value) => set("transport", value as McpTransport)}
                  options={(["stdio", "http"] as const).map((x) => ({
                    value: x,
                    label: tm.transports[x],
                  }))}
                />
              </div>
              {form.transport === "stdio" ? (
                <>
                  <div>
                    {label(ids.command, td.command)}
                    <input
                      id={ids.command}
                      value={form.command}
                      onChange={(e) => set("command", e.target.value)}
                      placeholder={td.commandPlaceholder}
                      spellCheck={false}
                      className={inputClass}
                    />
                  </div>
                  <div>
                    {label(ids.env, td.env)}
                    <textarea
                      id={ids.env}
                      rows={3}
                      value={form.env}
                      onChange={(e) => set("env", e.target.value)}
                      placeholder={td.envPlaceholder}
                      spellCheck={false}
                      className={cn(inputClass, "font-mono text-xs")}
                    />
                  </div>
                  <div>
                    {label(ids.cwd, td.cwd)}
                    <input
                      id={ids.cwd}
                      value={form.cwd}
                      onChange={(e) => set("cwd", e.target.value)}
                      placeholder={td.cwdPlaceholder}
                      spellCheck={false}
                      className={inputClass}
                    />
                  </div>
                </>
              ) : (
                <>
                  <div>
                    {label(ids.url, td.url)}
                    <input
                      id={ids.url}
                      value={form.url}
                      onChange={(e) => set("url", e.target.value)}
                      placeholder={td.urlPlaceholder}
                      spellCheck={false}
                      className={inputClass}
                    />
                  </div>
                  <div>
                    {label(ids.headers, td.headers)}
                    <textarea
                      id={ids.headers}
                      rows={3}
                      value={form.headers}
                      onChange={(e) => set("headers", e.target.value)}
                      placeholder={td.headersPlaceholder}
                      spellCheck={false}
                      className={cn(inputClass, "font-mono text-xs")}
                    />
                    <p className="mt-1 text-xs text-muted">{td.headersHint}</p>
                  </div>
                </>
              )}
              <p className="text-xs text-muted">{td.plaintextWarning}</p>
              <div>
                {label(ids.description, td.description)}
                <input
                  id={ids.description}
                  value={form.description}
                  onChange={(e) => set("description", e.target.value)}
                  placeholder={td.descriptionPlaceholder}
                  className={inputClass}
                />
              </div>
              <div>
                {label(ids.exposure, td.exposure)}
                <SettingsSelect
                  id={ids.exposure}
                  size="lg"
                  align="start"
                  wrapperClassName="w-full"
                  value={form.exposure}
                  onValueChange={(value) => set("exposure", value as McpExposure)}
                  options={MCP_EXPOSURES.map((x) => ({ value: x, label: tm.exposures[x] }))}
                />
                <p className="mt-1 text-xs text-muted">{tm.exposureHints[form.exposure]}</p>
              </div>
            </>
          ) : (
            <div>
              {label(ids.json, td.json)}
              <textarea
                id={ids.json}
                rows={10}
                value={json}
                onChange={(e) => setJson(e.target.value)}
                placeholder={server ? undefined : td.jsonPlaceholder}
                spellCheck={false}
                className={cn(inputClass, "font-mono text-xs")}
              />
              <p className="mt-1 text-xs text-muted">{server ? td.jsonEditHint : td.jsonHint}</p>
              {pasted?.error && <p className="mt-1 text-xs text-danger">{pasted.error}</p>}
              {pasted && pasted.names.length > 0 && (
                <p className="mt-1 text-xs text-muted">
                  {fill(td.found, { names: pasted.names.map((n) => n || "?").join("、") })}
                </p>
              )}
              {pasted?.notes.map((n) => (
                <p key={n} className="mt-1 text-xs text-muted">
                  {n}
                </p>
              ))}
              <p className="mt-1 text-xs text-muted">{td.plaintextWarning}</p>
            </div>
          )}
          {error && (
            <p role="alert" className="whitespace-pre-wrap break-words text-sm text-danger">
              {error}
            </p>
          )}
          <div className="mt-2 flex justify-end gap-2 text-sm">
            <button
              type="button"
              disabled={saving}
              onClick={onClose}
              className="rounded-full bg-hover px-4 py-1.5"
            >
              {t.cancel}
            </button>
            <button type="submit" disabled={saving} className={primaryButtonClass}>
              {saving ? td.saving : td.save}
            </button>
          </div>
        </form>
      </GlassDialogContent>
    </GlassDialog>
  );
}
