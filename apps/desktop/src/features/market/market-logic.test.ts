import { type MarketIndex, parseMarketIndex } from "@primus/protocol";
import { describe, expect, it } from "vitest";
import type { MarketInstalled } from "@/lib/platform";
import {
  entryState,
  filterEntries,
  type MarketFilter,
  matchScore,
  partitionKindEntries,
  tokenize,
  usedCategories,
} from "./market-logic";
import { MARKET_TEST_INDEX } from "./market-test-fixtures";

function index(): MarketIndex {
  const r = parseMarketIndex(MARKET_TEST_INDEX, { strict: true });
  if (!r.ok) throw new Error(r.errors.join("\n"));
  return r.index;
}

const all: MarketFilter = { query: "", kind: "all", category: null, sort: "recommended" };
const names = (f: Partial<MarketFilter>) =>
  filterEntries(index(), { ...all, ...f }).map((e) => e.name);

describe("市场搜索（中文双字模糊匹配）", () => {
  it("切分：中日韩按双字，其余按词，标点分段", () => {
    expect(tokenize("周报")).toEqual({ words: [], grams: ["周报"] });
    expect(tokenize("中文校对")).toEqual({ words: [], grams: ["中文", "文校", "校对"] });
    expect(tokenize("会")).toEqual({ words: [], grams: ["会"] });
    expect(tokenize("Git提交，commit-msg")).toEqual({
      words: ["git", "commit", "msg"],
      grams: ["提交"],
    });
    expect(tokenize("ＧＩＴ")).toEqual({ words: ["git"], grams: [] });
    expect(tokenize("  ")).toEqual({ words: [], grams: [] });
  });

  it("中文：子串、错一字与词序变化都能找到；不相干的不匹配", () => {
    expect(names({ query: "周报" })).toEqual(["weekly-report"]);
    expect(names({ query: "会议记要" })[0]).toBe("meeting-minutes"); // 错字：“纪”写成“记”
    expect(names({ query: "周抱" })).toEqual([]); // 两个字的查询只有一个双字，错了就不匹配
    expect(names({ query: "纪要会议" })).toContain("meeting-minutes");
    expect(names({ query: "校对" })).toEqual(["zh-proofread"]);
    expect(names({ query: "天气预报" })).toEqual(["amap-weather"]);
    expect(names({ query: "火箭发射" })).toEqual([]);
  });

  it("英文词须全部命中；名字与分类、标签显示名也参与搜索", () => {
    expect(names({ query: "commit" })).toEqual(["commit-message"]);
    expect(names({ query: "commit nope" })).toEqual([]);
    expect(names({ query: "精选" })).toEqual(["weekly-report", "meeting-minutes", "zh-proofread"]);
    expect(names({ query: "写作" })).toContain("zh-proofread");
  });

  it("标题整句命中的排在前面", () => {
    const idx = index();
    const proof = idx.entries.find((e) => e.name === "zh-proofread");
    const weekly = idx.entries.find((e) => e.name === "weekly-report");
    if (!proof || !weekly) throw new Error("缺少样例");
    expect(matchScore(proof, "中文校对", idx)).toBeGreaterThan(matchScore(weekly, "中文校对", idx));
    expect(matchScore(weekly, "", idx)).toBe(1);
  });
});

describe("筛选与排序", () => {
  it("类别与分类", () => {
    expect(names({ kind: "mcp" })).toEqual(["amap-weather", "datetime"]);
    expect(names({ kind: "plugin" })).toEqual([]);
    expect(names({ category: "writing" })).toEqual(["zh-proofread"]);
    expect(usedCategories(index(), "skill")).toEqual(["office", "writing", "dev"]);
    expect(usedCategories(index(), "mcp")).toEqual(["office"]);
  });

  it("推荐 = 索引顺序；最新上架按首个版本；最近更新按最新版本", () => {
    expect(names({}).slice(0, 3)).toEqual(["weekly-report", "meeting-minutes", "zh-proofread"]);
    expect(names({ sort: "newest" })[0]).toBe("meeting-minutes");
    expect(names({ sort: "updated" })[0]).toBe("weekly-report");
  });
});

describe("条目状态与兼容性", () => {
  const installed = (name: string, version: string, broken = false): MarketInstalled => ({
    kind: "skill",
    name,
    version,
    sha256: "0".repeat(64),
    installedAt: 1,
    source: "official",
    dir: `C:\\x\\${name}`,
    broken,
  });
  const find = (name: string) => {
    const e = index().entries.find((x) => x.name === name);
    if (!e) throw new Error(name);
    return e;
  };

  it("安装 / 已安装 / 有更新 / 已损坏 / 不兼容 / 即将支持", () => {
    const none = new Map<string, MarketInstalled>();
    expect(entryState(find("weekly-report"), none, "0.1.6")).toMatchObject({
      status: "install",
      target: { version: "1.1.0" },
    });
    // 1.1.0 要求 >=0.1.6：更低的 App 只能装 1.0.0
    expect(entryState(find("weekly-report"), none, "0.1.5").target?.version).toBe("1.0.0");
    const old = new Map([["weekly-report", installed("weekly-report", "1.0.0")]]);
    expect(entryState(find("weekly-report"), old, "0.1.6").status).toBe("update");
    expect(entryState(find("weekly-report"), old, "0.1.5").status).toBe("installed");
    const broken = new Map([["weekly-report", installed("weekly-report", "1.1.0", true)]]);
    expect(entryState(find("weekly-report"), broken, "0.1.6").status).toBe("broken");
    expect(entryState(find("future-skill"), none, "0.1.6")).toEqual({
      status: "incompatible",
      target: null,
      installed: null,
    });
    // 同名但类别不同的已安装记录不算
    const other = new Map([["datetime", installed("datetime", "1.0.0")]]);
    expect(entryState(find("datetime"), other, "0.1.6").status).toBe("install");
  });

  it("MCP：按本机架构选版本，mcp.json 条目丢失或目录丢失为已损坏", () => {
    const none = new Map<string, MarketInstalled>();
    const amap = find("amap-weather");
    expect(entryState(amap, none, "0.1.7", { arch: "arm64" })).toMatchObject({
      status: "install",
      target: { version: "1.0.0" },
    });
    const x64Only = {
      ...amap,
      versions: amap.versions.map((v) => ({ ...v, packages: { x64: v.packages?.x64 } })),
    };
    expect(entryState(x64Only, none, "0.1.7", { arch: "arm64" }).status).toBe("incompatible");
    expect(entryState(x64Only, none, "0.1.7", { arch: null }).status).toBe("install");
    const mcp = { ...installed("amap-weather", "1.0.0"), kind: "mcp" as const };
    const have = new Map([["amap-weather", mcp]]);
    expect(entryState(amap, have, "0.1.7").status).toBe("installed");
    expect(
      entryState(amap, have, "0.1.7", { missingServers: new Set(["amap-weather"]) }).status,
    ).toBe("broken");
    const lost = new Map([["amap-weather", { ...mcp, missing: true }]]);
    expect(entryState(amap, lost, "0.1.7").status).toBe("broken");
    // 远程 http 传输的 MCP 版本不参与推荐（安装流程只支持 stdio）
    const httpOnly = {
      ...amap,
      versions: amap.versions.map((v) => ({
        ...v,
        mcp: { transport: "http" as const, url: "https://example.com/mcp" },
      })),
    };
    expect(entryState(httpOnly, none, "0.1.7", { arch: "x64" })).toMatchObject({
      status: "incompatible",
      target: null,
    });
    // 插件只接受支持的远程模板，内嵌 stdio 仍不支持。
    expect(entryState({ ...amap, kind: "plugin" }, none, "0.1.7").status).toBe("unsupported");
  });

  it("配置待写且文件完好时优先修复已安装版本，目录丢失或损坏时仍用兼容的推荐版本", () => {
    const amap = find("amap-weather");
    const v1 = amap.versions[0];
    if (!v1) throw new Error("v1");
    const v2 = { ...v1, version: "2.0.0", publishTimestamp: v1.publishTimestamp + 10 };
    const upgraded = { ...amap, versions: [v2, v1] };
    const pendingV1: MarketInstalled = {
      ...installed("amap-weather", "1.0.0"),
      kind: "mcp",
      configPending: true,
      configEnvOnly: true,
    };
    // v1 保存值中断后索引推出 v2：修复目标仍是 v1（先补写 env、保留用户自加字段），补完后再提示更新到 v2
    expect(
      entryState(upgraded, new Map([["amap-weather", pendingV1]]), "0.1.7", { arch: "x64" }),
    ).toMatchObject({ status: "broken", target: { version: "1.0.0" } });
    // 目录丢失或损坏：仍用兼容的推荐版本 v2 重新安装
    expect(
      entryState(upgraded, new Map([["amap-weather", { ...pendingV1, missing: true }]]), "0.1.7", {
        arch: "x64",
      }),
    ).toMatchObject({ status: "broken", target: { version: "2.0.0" } });
    expect(
      entryState(upgraded, new Map([["amap-weather", { ...pendingV1, broken: true }]]), "0.1.7", {
        arch: "x64",
      }),
    ).toMatchObject({ status: "broken", target: { version: "2.0.0" } });
  });
});

describe("已安装与市场互斥分区（partitionKindEntries）", () => {
  const skillInst = (name: string, version: string, extra: Partial<MarketInstalled> = {}) =>
    ({
      kind: "skill",
      name,
      version,
      sha256: "0".repeat(64),
      installedAt: 1,
      source: "official",
      dir: `C:\\x\\${name}`,
      broken: false,
      ...extra,
    }) satisfies MarketInstalled;

  it("已安装条目只出现在上方列表并按优先级排序，市场中不再重复出现", () => {
    const idx = index();
    const installed = new Map<string, MarketInstalled>([
      ["commit-message", skillInst("commit-message", "1.0.0")],
      ["weekly-report", skillInst("weekly-report", "1.0.0")], // 有 1.1.0 更新
      ["zh-proofread", skillInst("zh-proofread", "1.0.0", { broken: true })], // 已损坏
      ["offline-only", skillInst("offline-only", "0.5.0")], // 不在索引中的下架/离线条目
      ["datetime", { ...skillInst("datetime", "1.0.0"), kind: "mcp" }], // 不同类别不混入
    ]);
    const part = partitionKindEntries(
      "skill",
      idx,
      installed,
      { query: "", category: null, sort: "recommended" },
      "0.1.6",
    );
    expect(part.totalInstalled).toBe(4);
    expect(part.installedItems.map((i) => i.inst.name)).toEqual([
      "zh-proofread",
      "weekly-report",
      "commit-message",
      "offline-only",
    ]);
    // 市场仅剩未安装的 meeting-minutes、future-skill、tampered-demo
    expect(part.marketEntries.map((e) => e.name)).toEqual([
      "meeting-minutes",
      "future-skill",
      "tampered-demo",
    ]);
    expect(part.totalMarketAvailable).toBe(3);
    // writing 分类下的 zh-proofread 已安装，因此未安装市场可用的分类只剩 office 和 dev
    expect(part.availableCategories).toEqual(["office", "dev"]);
  });

  it("搜索同时过滤上方已安装（含下架条目）与下方市场，离线时索引为 null 也能管理已安装", () => {
    const idx = index();
    const installed = new Map<string, MarketInstalled>([
      ["weekly-report", skillInst("weekly-report", "1.1.0")],
      ["custom-tool", skillInst("custom-tool", "1.0.0")],
    ]);
    const hitMarketAndInstalled = partitionKindEntries(
      "skill",
      idx,
      installed,
      { query: "周报", category: null, sort: "recommended" },
      "0.1.6",
    );
    expect(hitMarketAndInstalled.installedItems.map((i) => i.inst.name)).toEqual(["weekly-report"]);
    expect(hitMarketAndInstalled.marketEntries).toEqual([]);

    const hitOffline = partitionKindEntries(
      "skill",
      null,
      installed,
      { query: "custom", category: null, sort: "recommended" },
      null,
    );
    expect(hitOffline.totalInstalled).toBe(2);
    expect(hitOffline.installedItems.map((i) => i.inst.name)).toEqual(["custom-tool"]);
    expect(hitOffline.marketEntries).toEqual([]);
  });

  it("忽略大小写关联已安装条目与索引条目，且离线时仍识别 MCP 配置损坏", () => {
    const idx = index();
    const mixedCaseInstalled = new Map<string, MarketInstalled>([
      ["Weekly-Report", skillInst("Weekly-Report", "1.0.0")],
    ]);
    const part = partitionKindEntries(
      "skill",
      idx,
      mixedCaseInstalled,
      { query: "", category: null, sort: "recommended" },
      "0.1.6",
    );
    expect(part.installedItems[0]?.entry?.name).toBe("weekly-report");
    expect(part.installedItems[0]?.state?.status).toBe("update");
    expect(part.marketEntries.some((e) => e.name === "weekly-report")).toBe(false);
    expect(part.totalMarketCatalog).toBe(6);

    const offlineMcp = new Map<string, MarketInstalled>([
      ["amap-weather", { ...skillInst("amap-weather", "1.0.0"), kind: "mcp" }],
      ["ok-mcp", { ...skillInst("ok-mcp", "1.0.0"), kind: "mcp" }],
    ]);
    const offlinePart = partitionKindEntries(
      "mcp",
      null,
      offlineMcp,
      { query: "", category: null, sort: "recommended" },
      null,
      { missingServers: new Set(["amap-weather"]) },
    );
    expect(offlinePart.installedItems[0]?.inst.name).toBe("amap-weather");
    expect(offlinePart.installedItems[0]?.state).toMatchObject({
      status: "broken",
      target: null,
    });
  });
});
