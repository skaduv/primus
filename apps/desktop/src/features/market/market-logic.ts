// 能力市场的搜索、筛选、排序与条目状态（ADR 0024 第 8、9 节），全部在内存中完成，不依赖界面。
// - 搜索：文本先做 NFKC 与小写归一；查询按空白与标点切开，连续的中日韩字符按“双字”切分（单字时保留单字），
//   其余按词。英文词必须出现在条目文本中（子串）；中文双字只要命中至少三分之一即可，容忍错字（一个错字会让相邻两个
//   双字落空）与词序变化。
//   命中比例越高越靠前，命中在标题里的再加分；同分保持索引顺序。
// - 排序：推荐 = 索引顺序；最新上架 = 首个版本的发布时间；最近更新 = 最新版本的发布时间（都按时间倒序）。
// - 状态：能安装技能、stdio MCP 与插件（支持的远程连接才参与推荐）；已安装时比较推荐版本
//   给出“有更新”，目录损坏、目录已丢失或 MCP 在 mcp.json 里的条目没了为“已损坏”；没有兼容当前 App 的版本为“不兼容”。

import {
  compareSemVer,
  localized,
  type MarketArch,
  type MarketEntry,
  type MarketIndex,
  type MarketKind,
  type MarketVersion,
  pluginChannel,
  pluginConnector,
  recommendedVersion,
} from "@primus/protocol";
import type { MarketInstalled } from "@/lib/platform";

export type KindFilter = "all" | MarketKind;
export type MarketSort = "recommended" | "newest" | "updated";

const CJK = /[\u2e80-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/u;

export function normalize(text: string): string {
  return text.normalize("NFKC").toLowerCase();
}

export interface QueryTerms {
  /** 非中日韩的词（须全部出现） */
  words: string[];
  /** 中日韩双字（或单字） */
  grams: string[];
}

/** 切分查询：空白与标点分段；中日韩连续字符取双字，其余为词 */
export function tokenize(query: string): QueryTerms {
  const words: string[] = [];
  const grams: string[] = [];
  for (const piece of normalize(query).split(/[\s\p{P}\p{S}]+/u)) {
    let run = "";
    let word = "";
    const flushRun = () => {
      if (run.length === 1) grams.push(run);
      for (let i = 0; i + 1 < run.length; i++) grams.push(run.slice(i, i + 2));
      run = "";
    };
    const flushWord = () => {
      if (word) words.push(word);
      word = "";
    };
    for (const ch of piece) {
      if (CJK.test(ch)) {
        flushWord();
        run += ch;
      } else {
        flushRun();
        word += ch;
      }
    }
    flushRun();
    flushWord();
  }
  return { words: [...new Set(words)], grams: [...new Set(grams)] };
}

/** 条目参与搜索的文本：名字、标题、简介、分类与标签的显示名 */
export function searchText(entry: MarketEntry, index?: Pick<MarketIndex, "metadata">): string {
  const parts = [
    entry.name,
    ...Object.values(entry.title),
    ...Object.values(entry.description ?? {}),
  ];
  const category = entry.metadata.category;
  if (category && index)
    parts.push(...Object.values(index.metadata.categories[category]?.title ?? {}));
  for (const label of entry.metadata.labels) {
    parts.push(label, ...Object.values(index?.metadata.labels[label]?.title ?? {}));
  }
  return normalize(parts.join("\n"));
}

/**
 * 条目与查询的匹配分：0 为不匹配；空查询为 1。英文词全部命中、中文双字命中至少三分之一才算匹配。
 */
export function matchScore(
  entry: MarketEntry,
  query: string,
  index?: Pick<MarketIndex, "metadata">,
): number {
  const { words, grams } = tokenize(query);
  if (!words.length && !grams.length) return 1;
  const text = searchText(entry, index);
  if (!words.every((w) => text.includes(w))) return 0;
  const hit = grams.filter((g) => text.includes(g)).length;
  const ratio = grams.length ? hit / grams.length : 1;
  if (ratio * 3 < 1) return 0;
  // 标题里命中的词与双字越多越靠前；标题或名字包含整句再加分
  const q = normalize(query).trim();
  const title = normalize(Object.values(entry.title).join("\n"));
  const terms = [...words, ...grams];
  const inTitle = terms.filter((t) => title.includes(t)).length / terms.length;
  return (
    ratio +
    inTitle / 2 +
    (title.includes(q) ? 1 : 0) +
    (normalize(entry.name).includes(q) ? 0.5 : 0)
  );
}

const firstPublished = (e: MarketEntry) => Math.min(...e.versions.map((v) => v.publishTimestamp));
const lastPublished = (e: MarketEntry) => Math.max(...e.versions.map((v) => v.publishTimestamp));

export interface MarketFilter {
  query: string;
  kind: KindFilter;
  /** 分类键；null 为全部 */
  category: string | null;
  sort: MarketSort;
}

/** 按类别、分类与查询筛选，再排序：有查询时按匹配分，其余按 `sort`；同分保持索引顺序 */
export function filterEntries(index: MarketIndex, filter: MarketFilter): MarketEntry[] {
  const scored = index.entries
    .map((entry, order) => ({ entry, order, score: matchScore(entry, filter.query, index) }))
    .filter(
      ({ entry, score }) =>
        score > 0 &&
        (filter.kind === "all" || entry.kind === filter.kind) &&
        (filter.category === null || entry.metadata.category === filter.category),
    );
  const hasQuery = filter.query.trim() !== "";
  const key = (e: MarketEntry) =>
    filter.sort === "newest" ? firstPublished(e) : filter.sort === "updated" ? lastPublished(e) : 0;
  scored.sort(
    (a, b) =>
      (hasQuery ? b.score - a.score : 0) || key(b.entry) - key(a.entry) || a.order - b.order,
  );
  return scored.map((s) => s.entry);
}

export type EntryStatus =
  | "install"
  | "installed"
  | "update"
  | "incompatible"
  | "unsupported"
  | "broken";

export interface EntryState {
  status: EntryStatus;
  /** 推荐版本（安装 / 更新的目标）；没有兼容版本时为 null */
  target: MarketVersion | null;
  installed: MarketInstalled | null;
}

/** 条目状态的额外依据 */
export interface EntryStateOptions {
  /** 本机架构：MCP 只推荐有本机架构安装包的版本；null 为未知 */
  arch?: MarketArch | null;
  /** 已安装、却在 mcp.json 里没有服务器条目的 MCP 名字 */
  missingServers?: ReadonlySet<string>;
}

/** 这个版本在本机架构上有没有安装包（架构未知时只要有包就算有） */
function hasPackageFor(v: MarketVersion, arch: MarketArch | null | undefined): boolean {
  if (v.package) return true;
  if (!arch) return Object.keys(v.packages ?? {}).length > 0;
  return v.packages?.[arch] !== undefined;
}

function nameKey(name: string): string {
  return name.toLowerCase();
}

export function findInstalled(
  installed: ReadonlyMap<string, MarketInstalled>,
  kind: MarketKind,
  name: string,
): MarketInstalled | null {
  const exact = installed.get(name);
  if (exact && exact.kind === kind) return exact;
  const key = nameKey(name);
  for (const item of installed.values()) {
    if (item.kind === kind && nameKey(item.name) === key) return item;
  }
  return null;
}

function hasServerName(set: ReadonlySet<string> | undefined, name: string): boolean {
  if (!set || set.size === 0) return false;
  if (set.has(name)) return true;
  const key = nameKey(name);
  for (const item of set) {
    if (nameKey(item) === key) return true;
  }
  return false;
}

/** 条目的状态：`appVersion` 为 null（版本未知）时只看范围是否合法 */
export function entryState(
  entry: MarketEntry,
  installed: ReadonlyMap<string, MarketInstalled>,
  appVersion: string | null,
  options: EntryStateOptions = {},
): EntryState {
  const usable = {
    ...entry,
    versions: entry.versions.filter(
      (v) =>
        hasPackageFor(v, options.arch) &&
        (entry.kind !== "mcp" || v.mcp?.transport === "stdio") &&
        (entry.kind !== "plugin" ||
          ((!v.mcp || pluginConnector(v.mcp) !== null) &&
            (!v.channel || pluginChannel(v.channel) !== null) &&
            !(v.mcp && v.channel))),
    ),
  };
  const target = recommendedVersion(usable, appVersion);
  const inst = findInstalled(installed, entry.kind, entry.name);
  if (inst) {
    // 配置待写且文件完好时优先补写已安装版本（不换包、保留用户自加 env），补写后再提供索引推荐版本的更新；
    // 索引里已找不到该版本、或文件损坏 / 丢失时退回兼容的推荐版本重新安装
    if (inst.configPending && !inst.broken && !inst.missing) {
      const current = entry.versions.find((v) => v.version === inst.version) ?? null;
      return { status: "broken", target: current ?? target, installed: inst };
    }
    if (inst.broken || inst.missing || hasServerName(options.missingServers, inst.name))
      return { status: "broken", target, installed: inst };
    if (target && compareSemVer(target.version, inst.version) > 0)
      return { status: "update", target, installed: inst };
    return { status: "installed", target, installed: inst };
  }
  if (
    entry.kind === "plugin" &&
    entry.versions.every(
      (v) => (v.mcp && !pluginConnector(v.mcp)) || (v.channel && !pluginChannel(v.channel)),
    )
  )
    return { status: "unsupported", target, installed: null };
  if (!target) return { status: "incompatible", target: null, installed: null };
  return { status: "install", target, installed: null };
}

/** 分类在索引中的显示名 */
export function categoryTitle(index: MarketIndex, key: string): string {
  return localized(index.metadata.categories[key]?.title) || key;
}

/** 当前筛选出的条目实际用到的分类（索引中的声明顺序） */
export function usedCategories(index: MarketIndex, kind: KindFilter): string[] {
  const used = new Set(
    index.entries
      .filter((e) => kind === "all" || e.kind === kind)
      .map((e) => e.metadata.category)
      .filter((c): c is string => !!c),
  );
  return Object.keys(index.metadata.categories).filter((k) => used.has(k));
}

export interface InstalledItem {
  inst: MarketInstalled;
  entry: MarketEntry | null;
  state: EntryState | null;
}

export interface PartitionedKindEntries {
  /** 已安装条目（已按优先级排序并按 query 过滤） */
  installedItems: InstalledItem[];
  /** 当前类别已安装总数（不受搜索过滤影响） */
  totalInstalled: number;
  /** 未安装的当前类别市场条目（已按分类、query、sort 筛选排序） */
  marketEntries: MarketEntry[];
  /** 当前类别在市场索引中的总上架数（含已安装项） */
  totalMarketCatalog: number;
  /** 当前类别中尚未安装的市场条目总数（不受搜索、分类过滤影响） */
  totalMarketAvailable: number;
  /** 未安装市场条目实际用到的分类键（按索引声明顺序） */
  availableCategories: string[];
}

/** 已安装条目排序优先级：损坏最前（0），有更新次之（1），已启用/正常已安装（2），已停用插件（3） */
export function installedPriority(item: InstalledItem): number {
  const { inst, state } = item;
  if (inst.broken || inst.missing || inst.configPending || state?.status === "broken") return 0;
  if (state?.status === "update") return 1;
  if (inst.kind === "plugin" && inst.enabled === false) return 3;
  return 2;
}

/** 已安装条目是否匹配搜索词：有索引条目时复用 matchScore；离线或已下架时匹配本地名称与词/双字 */
export function matchesInstalled(
  item: InstalledItem,
  query: string,
  index?: Pick<MarketIndex, "metadata"> | null,
): boolean {
  const trimmed = query.trim();
  if (!trimmed) return true;
  if (item.entry) return matchScore(item.entry, trimmed, index ?? undefined) > 0;
  const { words, grams } = tokenize(trimmed);
  if (!words.length && !grams.length) return true;
  const text = normalize(item.inst.name);
  if (!words.every((w) => text.includes(w))) return false;
  if (!grams.length) return true;
  const hit = grams.filter((g) => text.includes(g)).length;
  return hit * 3 >= grams.length;
}

/**
 * 将某个类别的已安装记录与市场索引互斥分区：
 * - 上方「已安装」：包含该类别全部已安装记录（无论仍在市场还是已下架/离线），按状态优先级排序并响应搜索；
 * - 下方「市场」：排除已在当前类别安装过的条目，仅展示未安装的市场条目；分类胶囊也只统计未安装条目用到的分类。
 */
export function partitionKindEntries(
  kind: MarketKind,
  index: MarketIndex | null,
  installed: ReadonlyMap<string, MarketInstalled>,
  filter: Omit<MarketFilter, "kind">,
  appVersion: string | null,
  options: EntryStateOptions = {},
): PartitionedKindEntries {
  const entriesOfKind = index ? index.entries.filter((e) => e.kind === kind) : [];
  const entryByKey = new Map(entriesOfKind.map((e) => [nameKey(e.name), e]));
  const installedList = [...installed.values()].filter((e) => e.kind === kind);
  const installedKeys = new Set(installedList.map((e) => nameKey(e.name)));

  const allInstalledItems: InstalledItem[] = installedList.map((inst) => {
    const entry = entryByKey.get(nameKey(inst.name)) ?? null;
    if (entry) {
      return { inst, entry, state: entryState(entry, installed, appVersion, options) };
    }
    const localBroken =
      inst.broken ||
      inst.missing ||
      inst.configPending ||
      hasServerName(options.missingServers, inst.name);
    return {
      inst,
      entry: null,
      state: localBroken ? { status: "broken", target: null, installed: inst } : null,
    };
  });

  allInstalledItems.sort((a, b) => {
    const diff = installedPriority(a) - installedPriority(b);
    if (diff !== 0) return diff;
    const titleA = a.entry ? localized(a.entry.title) : a.inst.name;
    const titleB = b.entry ? localized(b.entry.title) : b.inst.name;
    return titleA.localeCompare(titleB, "zh-CN") || a.inst.name.localeCompare(b.inst.name);
  });

  const installedItems = allInstalledItems.filter((item) =>
    matchesInstalled(item, filter.query, index),
  );

  if (!index) {
    return {
      installedItems,
      totalInstalled: allInstalledItems.length,
      marketEntries: [],
      totalMarketCatalog: 0,
      totalMarketAvailable: 0,
      availableCategories: [],
    };
  }

  const uninstalledPool = entriesOfKind.filter((e) => !installedKeys.has(nameKey(e.name)));
  const usedCatSet = new Set(
    uninstalledPool.map((e) => e.metadata.category).filter((c): c is string => !!c),
  );
  const availableCategories = Object.keys(index.metadata.categories).filter((k) =>
    usedCatSet.has(k),
  );

  const effectiveCategory =
    filter.category && availableCategories.includes(filter.category) ? filter.category : null;

  const marketEntries = filterEntries(index, {
    ...filter,
    category: effectiveCategory,
    kind,
  }).filter((e) => !installedKeys.has(nameKey(e.name)));

  return {
    installedItems,
    totalInstalled: allInstalledItems.length,
    marketEntries,
    totalMarketCatalog: entriesOfKind.length,
    totalMarketAvailable: uninstalledPool.length,
    availableCategories,
  };
}
