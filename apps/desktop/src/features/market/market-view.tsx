"use client";

import {
  localized,
  type MarketEntry,
  type MarketIndex,
  type MarketVersion,
  parseMarketIndex,
} from "@primus/protocol";
import MarkdownIt from "markdown-it";
import { Dialog } from "radix-ui";
import {
  type MouseEvent,
  type ReactNode,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useExternalLinkConfirm } from "@/components/external-link-confirm";
import { Icon } from "@/components/icons";
import { Tooltip } from "@/components/ui/tooltip";
import {
  getPlatform,
  MARKET_INTEGRITY,
  type MarketIndexFetch,
  type MarketInstalled,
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
  featuredEntries,
  filterEntries,
  type KindFilter,
  type MarketFilter,
  type MarketSort,
  usedCategories,
} from "./market-logic";

// 能力中心·市场（ADR 0024 第 9 节）：拉取官方索引（薄壳缓存，断网时显示缓存）→ 用 @primus/protocol 校验 →
// 搜索 / 类别 / 分类 / 排序在内存中完成 → 卡片显示安装状态，点开详情看 README（markdown-it，禁用原始 HTML 与图片）。
// 安装直接进行、对所有工作区生效，不弹信任或范围确认；薄壳只校验安装包的大小与 SHA-256。

const t = strings.settings.market;
const KINDS: KindFilter[] = ["all", "skill", "mcp", "plugin"];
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

export function MarketView() {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [installed, setInstalled] = useState<ReadonlyMap<string, MarketInstalled>>(new Map());
  const [appVersion, setAppVersion] = useState<string | null>(null);
  const [filter, setFilter] = useState<MarketFilter>({
    query: "",
    kind: "all",
    category: null,
    sort: "recommended",
  });
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<{ title: string; message: string } | null>(null);
  const [detail, setDetail] = useState<string | null>(null);
  const searchId = useId();
  const seq = useRef(0);

  const refreshInstalled = async () => {
    const list = await (await getPlatform()).marketInstalledList();
    setInstalled(new Map(list.map((e) => [e.name, e])));
  };

  const load = async (force: boolean) => {
    const mine = ++seq.current;
    setLoading(true);
    try {
      const platform = await getPlatform();
      const [fetched, list, app] = await Promise.all([
        platform.marketIndexFetch(force),
        platform.marketInstalledList(),
        platform.appInfo().catch(() => null),
      ]);
      if (mine !== seq.current) return;
      // 浏览器预览的版本号不是真实版本：兼容性只看范围是否合法
      setAppVersion(app && app.runtime === "tauri" ? app.appVersion : null);
      setInstalled(new Map(list.map((e) => [e.name, e])));
      let raw: unknown;
      try {
        raw = JSON.parse(fetched.text);
      } catch (e) {
        throw new Error(fill(t.invalid, { message: errorText(e, "JSON") }));
      }
      const parsed = parseMarketIndex(raw);
      if (!parsed.ok) throw new Error(fill(t.invalid, { message: parsed.errors[0] ?? "" }));
      if (parsed.warnings.length) console.warn("[market] 跳过不合格的条目：", parsed.warnings);
      setLoaded({ index: parsed.index, skipped: parsed.warnings.length, fetch: fetched });
      setLoadError(null);
    } catch (e) {
      if (mine === seq.current) setLoadError(errorText(e, t.loadFailed));
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: 只在挂载时读取一次
  useEffect(() => {
    void load(false);
    return () => {
      seq.current++;
    };
  }, []);

  const install = async (entry: MarketEntry, version: MarketVersion) => {
    setBusy(entry.name);
    setActionError(null);
    setNotice(null);
    try {
      await (await getPlatform()).marketInstall(entry.kind, entry.name, version.version);
      await refreshInstalled();
      setNotice(fill(t.installed, { name: localized(entry.title), version: version.version }));
    } catch (e) {
      const integrity = (e as { code?: string })?.code === MARKET_INTEGRITY;
      setActionError({
        title: t.installFailed,
        message: integrity ? t.integrity : errorText(e, t.installFailed),
      });
    } finally {
      setBusy(null);
    }
  };

  const uninstall = async (entry: MarketEntry) => {
    setBusy(entry.name);
    setActionError(null);
    setNotice(null);
    try {
      await (await getPlatform()).marketUninstall(entry.kind, entry.name);
      await refreshInstalled();
      setNotice(fill(t.uninstalled, { name: localized(entry.title) }));
    } catch (e) {
      setActionError({ title: t.uninstallFailed, message: errorText(e, t.uninstallFailed) });
    } finally {
      setBusy(null);
    }
  };

  const index = loaded?.index ?? null;
  const results = useMemo(() => (index ? filterEntries(index, filter) : []), [index, filter]);
  const browsing = !filter.query.trim() && filter.kind === "all" && filter.category === null;
  const featured = useMemo(
    () => (index && browsing ? featuredEntries(index) : []),
    [index, browsing],
  );
  const categories = index ? usedCategories(index, filter.kind) : [];
  const detailEntry = index?.entries.find((e) => e.name === detail) ?? null;
  const stateOf = (entry: MarketEntry) => entryState(entry, installed, appVersion);
  const patch = (p: Partial<MarketFilter>) => setFilter((f) => ({ ...f, ...p }));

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
              placeholder={t.searchPlaceholder}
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
          <fieldset className="flex flex-wrap items-center gap-1.5">
            <legend className="sr-only">{t.kindLabel}</legend>
            {KINDS.map((k) => (
              <Chip
                key={k}
                pressed={filter.kind === k}
                onClick={() => patch({ kind: k, category: null })}
              >
                {t.kinds[k]}
              </Chip>
            ))}
          </fieldset>
          <SettingsSelect
            aria-label={t.sortLabel}
            value={filter.sort}
            onChange={(e) => patch({ sort: e.currentTarget.value as MarketSort })}
          >
            {SORTS.map((s) => (
              <option key={s} value={s}>
                {t.sorts[s]}
              </option>
            ))}
          </SettingsSelect>
        </div>
        {index && categories.length > 0 && (
          <fieldset className="flex flex-wrap items-center gap-1.5">
            <legend className="sr-only">{t.categoryLabel}</legend>
            <Chip pressed={filter.category === null} onClick={() => patch({ category: null })}>
              {t.categoryAll}
            </Chip>
            {categories.map((c) => (
              <Chip key={c} pressed={filter.category === c} onClick={() => patch({ category: c })}>
                {categoryTitle(index, c)}
              </Chip>
            ))}
          </fieldset>
        )}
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
      {actionError && <SettingsAlert title={actionError.title} message={actionError.message} />}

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
          {featured.length > 0 && (
            <EntryGrid title={t.featured}>
              {featured.map((e) => (
                <EntryCard key={e.name} {...cardProps(e)} />
              ))}
            </EntryGrid>
          )}
          <EntryGrid title={browsing ? t.allEntries : fill(t.results, { n: results.length })}>
            {results.map((e) => (
              <EntryCard key={e.name} {...cardProps(e)} />
            ))}
          </EntryGrid>
          {results.length === 0 && (
            <p role="status" className="text-xs text-muted">
              {t.empty}
            </p>
          )}
        </>
      )}

      <EntryDetail
        index={index}
        entry={detailEntry}
        state={detailEntry ? stateOf(detailEntry) : null}
        busy={detailEntry !== null && busy === detailEntry.name}
        disabled={busy !== null}
        onClose={() => setDetail(null)}
        onInstall={(v) => detailEntry && void install(detailEntry, v)}
        onUninstall={() => detailEntry && void uninstall(detailEntry)}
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

function EntryGrid({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex min-w-0 flex-col gap-2">
      <h3 className="px-1 text-xs font-medium tracking-wide text-muted">{title}</h3>
      <ul className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">{children}</ul>
    </section>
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
        {t.installing}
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
      {t.status[status]}
    </span>
  );
  return hint ? <Tooltip content={hint}>{label}</Tooltip> : label;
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
          <span className="flex min-w-0 items-center gap-2">
            <span className="truncate text-sm font-medium text-fg">{name}</span>
            <Badge>{t.kinds[entry.kind]}</Badge>
          </span>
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

function EntryDetail({
  index,
  entry,
  state,
  busy,
  disabled,
  onClose,
  onInstall,
  onUninstall,
}: {
  index: MarketIndex | null;
  entry: MarketEntry | null;
  state: EntryState | null;
  busy: boolean;
  disabled: boolean;
  onClose: () => void;
  onInstall: (v: MarketVersion) => void;
  onUninstall: () => void;
}) {
  const open = entry !== null && state !== null && index !== null;
  const env = entry?.versions[0]?.mcp?.env ?? {};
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
                    disabled={disabled}
                    onInstall={onInstall}
                  />
                </div>
              </div>
              <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-5 pb-6">
                <p className="text-2xs text-muted">{t.detail.source}</p>
                {Object.keys(env).length > 0 && (
                  <section>
                    <h4 className="mb-1 text-xs font-medium text-muted">{t.detail.env}</h4>
                    <ul className="list-disc pl-5 text-xs">
                      {Object.entries(env).map(([k, v]) => (
                        <li key={k}>
                          <code>{k}</code> {localized(v.label)}
                        </li>
                      ))}
                    </ul>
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
                            {fill(t.detail.size, { size: formatSize(v.package.size) })}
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
