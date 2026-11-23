// 浏览器预览中的能力市场（ADR 0024）：索引、已安装列表与 env.json 都在内存里，行为与薄壳一致——
// 能安装技能与 MCP（插件以 code `unsupported` 拒绝；MCP 返回模拟的安装目录与内置 node.exe 路径，mcp.json 由前端写）、
// 名字含 `tampered` 的条目模拟安装包 SHA-256 不符（code `integrity`）、`offline` 时第一次读取就以 code `network`
// 拒绝、之后读取返回缓存并带上原因；卸载 MCP 同时删掉 env.json 里它的值。

import type { MarketKind } from "@primus/protocol";
import { strings } from "../../strings";
import {
  MARKET_INTEGRITY,
  MARKET_NETWORK,
  MARKET_UNSUPPORTED,
  type MarketInstalled,
  type Platform,
  PlatformError,
} from "../types";

type MarketMethods = Pick<
  Platform,
  | "marketIndexFetch"
  | "marketAsset"
  | "marketInstall"
  | "marketUninstall"
  | "marketInstalledList"
  | "marketEnvGet"
  | "marketEnvSet"
  | "marketConfigMark"
  | "marketEnvCheck"
>;

const USER_ROOT = "C:\\Program Files\\Primus\\data\\users\\S-1-5-21-mock";
/** 预览里内置 node.exe 的路径 */
export const MOCK_NODE_EXE = "C:\\Program Files\\Primus\\resources\\runtime\\node.exe";
const sha = (seed: string) => seed.repeat(64).slice(0, 64);
const pkg = (kind: MarketKind, name: string, version: string, size = 2400) => ({
  file: `${kind}-${name}-${version}.zip`,
  size,
  sha256: sha("0123456789abcdef"),
});

/** 预览用的索引：与 scripts/build-market.mjs 的输出同一格式 */
export const MOCK_MARKET_INDEX = {
  format: 1,
  id: "official",
  title: { zh: "乾元官方市场", en: "Primus Official" },
  commit: "5af0638",
  generatedAt: 1795680000,
  metadata: {
    categories: {
      office: { title: { zh: "办公" } },
      writing: { title: { zh: "写作" } },
      dev: { title: { zh: "开发" } },
    },
    labels: { featured: { title: { zh: "精选" } } },
  },
  entries: [
    {
      name: "weekly-report",
      kind: "skill",
      title: { zh: "周报撰写" },
      description: { zh: "把一周的零散记录、提交与会议笔记整理成结构清晰的中文周报。" },
      readme: "readme-weekly-report.md",
      metadata: { category: "office", labels: ["featured"] },
      versions: [
        {
          version: "1.1.0",
          publishTimestamp: 1795670000,
          engines: { primus: ">=0.1.6" },
          changelog: { zh: "新增“上周”模式。" },
          package: pkg("skill", "weekly-report", "1.1.0"),
        },
        {
          version: "1.0.0",
          publishTimestamp: 1795600000,
          package: pkg("skill", "weekly-report", "1.0.0"),
        },
      ],
    },
    {
      name: "meeting-minutes",
      kind: "skill",
      title: { zh: "会议纪要" },
      description: { zh: "从转写稿或速记中提炼结论、待办与未决问题，生成规范的中文会议纪要。" },
      readme: "readme-meeting-minutes.md",
      metadata: { category: "office", labels: ["featured"] },
      versions: [
        {
          version: "1.0.0",
          publishTimestamp: 1795650000,
          package: pkg("skill", "meeting-minutes", "1.0.0"),
        },
      ],
    },
    {
      name: "zh-proofread",
      kind: "skill",
      title: { zh: "中文校对与润色" },
      description: { zh: "按国家标准检查错别字、标点、数字与病句，分两档修改并逐条说明。" },
      metadata: { category: "writing", labels: ["featured"] },
      versions: [
        {
          version: "1.0.0",
          publishTimestamp: 1795640000,
          package: pkg("skill", "zh-proofread", "1.0.0"),
        },
      ],
    },
    {
      name: "commit-message",
      kind: "skill",
      title: { zh: "提交信息" },
      description: { zh: "阅读暂存区改动，按仓库已有风格编写 Conventional Commits 提交信息。" },
      metadata: { category: "dev", labels: [] },
      versions: [
        {
          version: "1.0.0",
          publishTimestamp: 1795630000,
          package: pkg("skill", "commit-message", "1.0.0"),
        },
      ],
    },
    {
      name: "future-skill",
      kind: "skill",
      title: { zh: "未来的技能" },
      description: { zh: "只兼容更高版本的乾元，用来预览“不兼容”状态。" },
      metadata: { category: "dev", labels: [] },
      versions: [
        {
          version: "1.0.0",
          publishTimestamp: 1795620000,
          engines: { primus: ">=99.0.0" },
          package: pkg("skill", "future-skill", "1.0.0"),
        },
      ],
    },
    {
      name: "tampered-demo",
      kind: "skill",
      title: { zh: "校验失败示例" },
      description: { zh: "安装包与索引的 SHA-256 不符，用来预览校验失败。" },
      metadata: { category: "dev", labels: [] },
      versions: [
        {
          version: "1.0.0",
          publishTimestamp: 1795610000,
          package: pkg("skill", "tampered-demo", "1.0.0"),
        },
      ],
    },
    {
      name: "amap-weather",
      kind: "mcp",
      title: { zh: "高德天气" },
      description: { zh: "用高德开放平台查询国内城市的实况天气与未来几天的预报。" },
      readme: "readme-amap-weather.md",
      metadata: { category: "office", labels: [] },
      versions: [
        {
          version: "1.0.0",
          publishTimestamp: 1795600000,
          sourceSha256: sha("fedcba9876543210"),
          packages: {
            x64: pkg("mcp", "amap-weather", "1.0.0-x64"),
            arm64: pkg("mcp", "amap-weather", "1.0.0-arm64"),
          },
          mcp: {
            transport: "stdio",
            runtime: "node",
            entry: "index.mjs",
            env: {
              AMAP_KEY: {
                required: true,
                secret: true,
                label: { zh: "高德 Web 服务 Key" },
                description: { zh: "在高德开放平台控制台创建应用并添加“Web 服务”类型的 Key。" },
                helpUrl: "https://console.amap.com/dev/key/app",
              },
            },
          },
        },
      ],
    },
    {
      name: "datetime",
      kind: "mcp",
      title: { zh: "日期时间" },
      description: { zh: "查询任意时区的当前时间、换算时区、计算两个日期相差的天数。" },
      metadata: { category: "office", labels: [] },
      versions: [
        {
          version: "1.0.0",
          publishTimestamp: 1795590000,
          packages: {
            x64: pkg("mcp", "datetime", "1.0.0-x64"),
            arm64: pkg("mcp", "datetime", "1.0.0-arm64"),
          },
          mcp: {
            transport: "stdio",
            runtime: "node",
            entry: "index.mjs",
            env: {
              DATETIME_DEFAULT_TZ: { required: false, label: { zh: "默认时区" } },
            },
          },
        },
      ],
    },
  ],
};

const READMES: Record<string, string> = {
  "readme-weekly-report.md":
    "# 周报撰写\n\n把用户提供的零散材料整理成一份可以直接发给上级或团队的中文周报。\n\n## 输出格式\n\n- 主要进展\n- 问题与风险\n- 下周计划\n\n<script>alert(1)</script> 原始 HTML 会按文本显示。\n",
  "readme-meeting-minutes.md": "# 会议纪要\n\n提炼**结论**、待办（负责人与截止时间）和未决问题。\n",
  "readme-amap-weather.md":
    "# 高德天气\n\n查询国内城市的实况天气与预报。使用前在高德开放平台申请 **Web 服务** Key。\n",
};

export interface MockMarketOptions {
  /** 模拟断网：第一次读取以 code `network` 拒绝，之后返回缓存并带上原因 */
  offline?: boolean;
  /** 预置的已安装条目 */
  installed?: MarketInstalled[];
  /** 预置的 env.json */
  env?: Record<string, Record<string, string>>;
}

export function createMockMarket(options: MockMarketOptions = {}): MarketMethods {
  const installed = new Map<string, MarketInstalled>(
    (options.installed ?? []).map((e) => [e.name, structuredClone(e)]),
  );
  const env = new Map(Object.entries(structuredClone(options.env ?? {})));
  let cached: string | null = null;
  let installSeq = 0;
  let fetchedAt = 0;
  return {
    marketIndexFetch: async () => {
      if (options.offline) {
        if (!cached) {
          cached = JSON.stringify(MOCK_MARKET_INDEX);
          fetchedAt = 1795680000;
          throw new PlatformError("市场暂时无法访问：无法连接到服务器，请检查网络", MARKET_NETWORK);
        }
        return { text: cached, fromCache: true, fetchedAt, error: "无法连接到服务器，请检查网络" };
      }
      cached = JSON.stringify(MOCK_MARKET_INDEX);
      fetchedAt = Math.floor(Date.now() / 1000);
      return { text: cached, fromCache: false, fetchedAt, error: null };
    },
    marketAsset: async (path) => {
      const readme = READMES[path];
      if (readme === undefined) throw new PlatformError("找不到所需的文件（HTTP 404）");
      return readme;
    },
    marketInstall: async (kind, name, version) => {
      if (kind === "plugin")
        throw new PlatformError(
          "当前版本只能从市场安装技能与 MCP，插件将在后续版本提供",
          MARKET_UNSUPPORTED,
        );
      if (name.includes("tampered"))
        throw new PlatformError(
          "安装包校验失败：大小或 SHA-256 与索引不符，已放弃安装",
          MARKET_INTEGRITY,
        );
      const entry: MarketInstalled = {
        kind,
        name,
        version,
        sha256: sha("0123456789abcdef"),
        installedAt: Math.floor(Date.now() / 1000),
        source: "official",
        dir: `${USER_ROOT}\\${kind === "mcp" ? "mcp" : "skills"}\\${name}`,
        broken: false,
      };
      if (kind === "mcp") {
        const old = installed.get(name);
        const carried = [
          ...(old?.previousDirs ?? []),
          ...(old?.installedDir ? [old.installedDir] : []),
        ].filter(
          (d, i, all) => d.toLowerCase() !== entry.dir.toLowerCase() && all.indexOf(d) === i,
        );
        Object.assign(entry, {
          runtime: "node",
          entry: "index.mjs",
          server: name,
          command: MOCK_NODE_EXE,
          installedDir: entry.dir,
          installId: `${Date.now().toString(16)}-${++installSeq}`,
          configPending: true,
          ...(carried.length && old && !old.missing ? { previousDirs: carried } : {}),
        });
      }
      installed.set(name, entry);
      return structuredClone(entry);
    },
    marketUninstall: async (kind, name) => {
      const had = installed.get(name);
      if (kind === "mcp") env.delete(name);
      if (!had || had.missing) {
        installed.delete(name);
        if (kind === "mcp") return;
        throw new PlatformError(strings.settings.market.mcp.notInstalled.replace("{name}", name));
      }
      installed.delete(name);
    },
    marketEnvGet: async (name) => structuredClone(env.get(name) ?? {}),
    marketEnvSet: async (name, values) => {
      const tm = strings.settings.market.mcp;
      for (const k of Object.keys(values))
        if (k === "__proto__" || !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(k))
          throw new PlatformError(tm.invalidEnvName.replace("{name}", k));
      if (Object.keys(values).length) env.set(name, structuredClone(values));
      else env.delete(name);
    },
    marketEnvCheck: async (_name, values) => {
      const tm = strings.settings.market.mcp;
      for (const [k, v] of Object.entries(values)) {
        if (k === "__proto__" || !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(k))
          throw new PlatformError(tm.invalidEnvName.replace("{name}", k));
        if (new TextEncoder().encode(v).length > 32 * 1024 || v.includes("\0"))
          throw new PlatformError(tm.invalidEnvValue.replace("{name}", k));
      }
    },
    marketConfigMark: async (name, installId, pending) => {
      const had = installed.get(name);
      if (!had || had.missing || had.kind !== "mcp" || !installId || had.installId !== installId)
        throw new PlatformError(strings.settings.market.mcp.installChanged.replace("{name}", name));
      const {
        configPending: _pending,
        configEnvOnly: _envOnly,
        previousDirs: _dirs,
        ...rest
      } = had;
      const next: MarketInstalled = pending
        ? { ...had, configPending: true, configEnvOnly: true }
        : rest;
      installed.set(name, next);
      return structuredClone(next);
    },
    marketInstalledList: async () =>
      [...installed.values()]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((e) => structuredClone(e)),
  };
}
