// 浏览器预览中的能力市场（ADR 0024）：索引、已安装列表与 env.json 都在内存里，行为与薄壳一致——
// 能安装技能与 MCP（插件以 code `unsupported` 拒绝；MCP 返回模拟的安装目录与内置 node.exe 路径，mcp.json 由前端写）、
// 名字含 `tampered` 的条目模拟安装包 SHA-256 不符（code `integrity`）、`offline` 时第一次读取就以 code `network`
// 拒绝、之后读取返回缓存并带上原因；卸载 MCP 同时删掉 env.json 里它的值。

import type { MarketIndex } from "@primus/protocol";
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
const pkg = (name: string, version: string) => ({
  file: `mcp-${name}-${version}.zip`,
  size: 2400,
  sha256: sha("0123456789abcdef"),
});

/** 预览用的索引：与 scripts/build-market.mjs 的输出同一格式 */
export const MOCK_MARKET_INDEX: MarketIndex = {
  format: 1,
  id: "official",
  title: { zh: "乾元官方市场", en: "Primus Official" },
  commit: "5af0638",
  generatedAt: 1795680000,
  metadata: {
    categories: {
      office: { title: { zh: "办公" } },
    },
    labels: {},
  },
  entries: [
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
            x64: pkg("amap-weather", "1.0.0-x64"),
            arm64: pkg("amap-weather", "1.0.0-arm64"),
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
            x64: pkg("datetime", "1.0.0-x64"),
            arm64: pkg("datetime", "1.0.0-arm64"),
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
  "readme-amap-weather.md":
    "# 高德天气\n\n查询国内城市的实况天气与预报。使用前在高德开放平台申请 **Web 服务** Key。\n",
};

export interface MockMarketOptions {
  /** 测试专用的索引与补充 README；预览默认只展示当前上架条目 */
  index?: MarketIndex;
  readmes?: Record<string, string>;
  /** 模拟断网：第一次读取以 code `network` 拒绝，之后返回缓存并带上原因 */
  offline?: boolean;
  /** 预置的已安装条目 */
  installed?: MarketInstalled[];
  /** 预置的 env.json */
  env?: Record<string, Record<string, string>>;
}

export function createMockMarket(options: MockMarketOptions = {}): MarketMethods {
  const index = options.index ?? MOCK_MARKET_INDEX;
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
          cached = JSON.stringify(index);
          fetchedAt = 1795680000;
          throw new PlatformError("市场暂时无法访问：无法连接到服务器，请检查网络", MARKET_NETWORK);
        }
        return { text: cached, fromCache: true, fetchedAt, error: "无法连接到服务器，请检查网络" };
      }
      cached = JSON.stringify(index);
      fetchedAt = Math.floor(Date.now() / 1000);
      return { text: cached, fromCache: false, fetchedAt, error: null };
    },
    marketAsset: async (path) => {
      const readme = options.readmes?.[path] ?? READMES[path];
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
