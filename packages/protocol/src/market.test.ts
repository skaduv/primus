import { describe, expect, it } from "vitest";
import {
  compareSemVer,
  isSafeAssetName,
  isSafeRelativePath,
  isVersionCompatible,
  localized,
  type MarketEntry,
  parseMarketIndex,
  recommendedVersion,
  satisfiesRange,
} from "./market.ts";

const sha = "a".repeat(64);

function sampleIndex(): Record<string, unknown> {
  return {
    format: 1,
    id: "official",
    title: { zh: "乾元官方市场", en: "Primus Official" },
    commit: "5af0638",
    generatedAt: 1795680000,
    extra: "未知字段忽略",
    metadata: {
      categories: { office: { title: { zh: "办公" } }, dev: { title: { zh: "开发" } } },
      labels: { featured: { title: { zh: "精选" } } },
    },
    entries: [
      {
        name: "weekly-report",
        kind: "skill",
        title: { zh: "周报撰写" },
        description: { zh: "把零散记录整理成周报" },
        icon: "icon-weekly-report.svg",
        readme: "readme-weekly-report.md",
        metadata: { category: "office", labels: ["featured"] },
        versions: [
          {
            version: "1.0.0",
            publishTimestamp: 1795600000,
            package: { file: "skill-weekly-report-1.0.0.zip", size: 1024, sha256: sha },
          },
          {
            version: "1.1.0",
            publishTimestamp: 1795700000,
            engines: { primus: ">=0.1.0" },
            package: { file: "skill-weekly-report-1.1.0.zip", size: 2048, sha256: sha },
            future: true,
          },
        ],
      },
      {
        name: "amap",
        kind: "mcp",
        title: { zh: "高德地图" },
        metadata: { category: "office" },
        versions: [
          {
            version: "1.2.0",
            publishTimestamp: 1795600000,
            package: { file: "mcp-amap-1.2.0.zip", size: 812345, sha256: sha },
            mcp: {
              transport: "stdio",
              runtime: "node",
              entry: "server.js",
              env: { AMAP_KEY: { required: true, label: { zh: "高德 Web 服务 Key" } } },
              exposure: "codemode",
            },
          },
        ],
      },
    ],
  };
}

describe("市场索引校验（ADR 0024 第 5 节）", () => {
  it("合法索引：未知字段忽略，版本按从高到低排序", () => {
    const r = parseMarketIndex(sampleIndex(), { strict: true });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.warnings).toEqual([]);
    expect(r.index.entries.map((e) => e.name)).toEqual(["weekly-report", "amap"]);
    expect(r.index.entries[0].versions.map((v) => v.version)).toEqual(["1.1.0", "1.0.0"]);
    expect("extra" in r.index).toBe(false);
    expect("future" in r.index.entries[0].versions[0]).toBe(false);
    expect(r.index.entries[1].versions[0].mcp?.env?.AMAP_KEY.required).toBe(true);
  });

  it("骨架不合格整份拒绝", () => {
    expect(parseMarketIndex(null).ok).toBe(false);
    expect(parseMarketIndex({ ...sampleIndex(), format: 2 }).ok).toBe(false);
    expect(parseMarketIndex({ ...sampleIndex(), entries: {} }).ok).toBe(false);
    expect(parseMarketIndex({ ...sampleIndex(), title: { zh: "" } }).ok).toBe(false);
    expect(parseMarketIndex({ ...sampleIndex(), generatedAt: -1 }).ok).toBe(false);
  });

  it("单个条目不合格时跳过并警告；strict 时整体失败", () => {
    const index = sampleIndex();
    const entries = index.entries as Record<string, unknown>[];
    entries.push(
      { ...entries[0], name: "WEEKLY-report" }, // 不区分大小写重名
      { ...entries[0], name: "bad/name" },
      { ...entries[0], name: "cat", metadata: { category: "nope" } },
      { ...entries[0], name: "label", metadata: { labels: ["nope"] } },
      { ...entries[0], name: "path", icon: "../x.svg" },
      {
        ...entries[0],
        name: "sha",
        versions: [
          {
            version: "1.0.0",
            publishTimestamp: 1,
            package: { file: "a.zip", size: 1, sha256: "XYZ" },
          },
        ],
      },
      {
        ...entries[0],
        name: "big",
        versions: [
          {
            version: "1.0.0",
            publishTimestamp: 1,
            package: { file: "a.zip", size: 64 * 1024 * 1024 + 1, sha256: sha },
          },
        ],
      },
      {
        ...entries[0],
        name: "dupver",
        versions: [
          {
            version: "1.0.0",
            publishTimestamp: 1,
            package: { file: "a.zip", size: 1, sha256: sha },
          },
          {
            version: "1.0.0",
            publishTimestamp: 2,
            package: { file: "b.zip", size: 1, sha256: sha },
          },
        ],
      },
      {
        name: "secret",
        kind: "mcp",
        title: { zh: "带值的环境变量" },
        versions: [
          {
            version: "1.0.0",
            publishTimestamp: 1,
            package: { file: "a.zip", size: 1, sha256: sha },
            mcp: { transport: "http", url: "https://x.example/mcp", env: { K: { value: "v" } } },
          },
        ],
      },
      { ...entries[0], name: "skillmcp", versions: [{ ...(entries[1].versions as object[])[0] }] },
      { ...entries[1], name: "mcpnotpl", versions: [{ ...(entries[0].versions as object[])[0] }] },
    );
    const r = parseMarketIndex(index);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.index.entries.map((e) => e.name)).toEqual(["weekly-report", "amap"]);
    expect(r.warnings.length).toBe(11);
    expect(parseMarketIndex(index, { strict: true }).ok).toBe(false);
  });

  it("附件名与相对路径", () => {
    expect(isSafeAssetName("skill-a-1.0.0.zip")).toBe(true);
    for (const bad of ["", ".hidden", "a/b.zip", "a..zip", "a b.zip", "a\\b"]) {
      expect(isSafeAssetName(bad)).toBe(false);
    }
    expect(isSafeRelativePath("dist/server.js")).toBe(true);
    for (const bad of ["/abs", "a/../b", "a//b", "C:/x", "a\\b", "./a"]) {
      expect(isSafeRelativePath(bad)).toBe(false);
    }
  });
});

describe("版本规则", () => {
  it("SemVer 优先级", () => {
    const sorted = [
      "1.0.0",
      "1.0.0-alpha",
      "1.0.0-alpha.1",
      "1.0.0-beta",
      "1.0.0-alpha.beta",
      "0.9.9",
      "1.0.0-rc.1",
      "2.0.0",
    ].sort(compareSemVer);
    expect(sorted).toEqual([
      "0.9.9",
      "1.0.0-alpha",
      "1.0.0-alpha.1",
      "1.0.0-alpha.beta",
      "1.0.0-beta",
      "1.0.0-rc.1",
      "1.0.0",
      "2.0.0",
    ]);
  });

  it("兼容范围", () => {
    expect(satisfiesRange("0.9.0", ">=0.9.0")).toBe(true);
    expect(satisfiesRange("0.8.9", ">=0.9.0")).toBe(false);
    expect(satisfiesRange("1.5.0", ">=1.0.0 <2.0.0")).toBe(true);
    expect(satisfiesRange("2.0.0", ">=1.0.0 <2.0.0")).toBe(false);
    expect(satisfiesRange("3.0.0", "<1.0.0 || >=3.0.0")).toBe(true);
    expect(satisfiesRange("1.2.3", "1.2.3")).toBe(true);
    expect(satisfiesRange("1.2.3", "*")).toBe(true);
    // 预发布版本只匹配同一修订号上带预发布的比较项
    expect(satisfiesRange("1.0.0-beta.1", ">=0.9.0")).toBe(false);
    expect(satisfiesRange("1.0.0-beta.2", ">=1.0.0-beta.1")).toBe(true);
    expect(satisfiesRange("1.0.0", "^1.0.0")).toBe(false);
    expect(satisfiesRange("1.0.0", "")).toBe(false);
  });

  it("推荐版本：兼容的最高非预发布版本", () => {
    const pkg = { file: "a.zip", size: 1, sha256: sha };
    const entry: MarketEntry = {
      name: "x",
      kind: "skill",
      title: { zh: "x" },
      metadata: { labels: [] },
      versions: [
        { version: "3.0.0-beta.1", publishTimestamp: 3, package: pkg },
        { version: "2.0.0", publishTimestamp: 2, engines: { primus: ">=0.5.0" }, package: pkg },
        { version: "1.0.0", publishTimestamp: 1, package: pkg },
      ],
    };
    expect(recommendedVersion(entry, "0.6.0")?.version).toBe("2.0.0");
    expect(recommendedVersion(entry, "0.1.6")?.version).toBe("1.0.0");
    expect(recommendedVersion(entry, null)?.version).toBe("2.0.0");
    expect(isVersionCompatible(entry.versions[1], "0.4.0")).toBe(false);
    expect(recommendedVersion({ ...entry, versions: [entry.versions[0]] }, "9.9.9")).toBeNull();
  });

  it("多语言文本回退", () => {
    expect(localized({ en: "Docs", zh: "文档" })).toBe("文档");
    expect(localized({ en: "Docs" })).toBe("Docs");
    expect(localized(undefined)).toBe("");
  });
});
