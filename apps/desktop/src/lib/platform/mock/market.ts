// 浏览器预览中的能力市场（ADR 0024）：索引、已安装列表与 env.json 都在内存里，行为与薄壳一致——
// 能安装技能、MCP 与独立插件（MCP 返回模拟的安装目录与内置 node.exe 路径，mcp.json 由前端写）、
// 名字含 `tampered` 的条目模拟安装包 SHA-256 不符（code `integrity`）、`offline` 时第一次读取就以 code `network`
// 拒绝、之后读取返回缓存并带上原因；卸载 MCP 同时删掉 env.json 里它的值。

import {
  type MarketIndex,
  pluginChannel,
  pluginConnectionContract,
  pluginConnector,
} from "@primus/protocol";
import { fillTemplate } from "@/lib/template";
import { strings } from "../../strings";
import {
  type ChannelStatus,
  MARKET_INTEGRITY,
  MARKET_NETWORK,
  MARKET_UNSUPPORTED,
  type MarketInstalled,
  type Platform,
  PlatformError,
} from "../types";
import wordIcon from "./market-assets/docx.png";
import pdfIcon from "./market-assets/pdf.png";
import powerpointIcon from "./market-assets/pptx.png";
import skillIcon from "./market-assets/skill-creator.png";
import excelIcon from "./market-assets/xlsx.png";

type MarketMethods = Pick<
  Platform,
  | "marketIndexFetch"
  | "marketAsset"
  | "marketInstall"
  | "marketUninstall"
  | "marketInstalledList"
  | "marketPluginSetEnabled"
  | "channelStatus"
  | "channelConnect"
  | "channelAuthInput"
  | "channelDisconnect"
  | "channelWatch"
  | "marketEnvGet"
  | "marketEnvSet"
  | "marketConfigMark"
  | "marketEnvCheck"
>;

const USER_ROOT = "C:\\Program Files\\Primus\\data\\users\\S-1-5-21-mock";
/** 预览里内置 node.exe 的路径 */
export const MOCK_NODE_EXE = "C:\\Program Files\\Primus\\resources\\runtime\\node.exe";
const sha = (seed: string) => seed.repeat(64).slice(0, 64);
const previewSkills: [string, string, string, string][] = [
  ["docx", "Word 文档", "创建、读取和编辑 .docx 文档，支持模板、评论与修订。", "office"],
  ["pdf", "PDF 文档", "提取文本与表格、合并拆分页面、填写表单或识别扫描件。", "office"],
  ["pptx", "PowerPoint 演示文稿", "阅读、创建和编辑 .pptx 幻灯片，支持现有模板和主题。", "office"],
  ["skill-creator", "技能创建器", "编写、改进和打包技能。部分自动化评测需要额外环境。", "dev"],
  ["xlsx", "Excel 电子表格", "创建和编辑电子表格，整理数据、编写公式并生成图表。", "data"],
];
const previewIcons = new Map([
  ["icon-docx.png", wordIcon],
  ["icon-pdf.png", pdfIcon],
  ["icon-pptx.png", powerpointIcon],
  ["icon-skill-creator.png", skillIcon],
  ["icon-xlsx.png", excelIcon],
]);

async function previewIconData(url: string): Promise<string> {
  const response = await fetch(url);
  if (!response.ok) throw new PlatformError("找不到所需的图标");
  const blob = await response.blob();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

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
      dev: { title: { zh: "开发" } },
      data: { title: { zh: "数据" } },
    },
    labels: {},
  },
  entries: previewSkills.map(([name, title, description, category]) => ({
    name,
    kind: "skill",
    title: { zh: title },
    description: { zh: description },
    icon: `icon-${name}.png`,
    metadata: { category, labels: [] },
    versions: [
      {
        version: "1.0.0",
        publishTimestamp: 1795680000,
        package: {
          file: `skill-${name}-1.0.0.zip`,
          size: 2400,
          sha256: sha("0123456789abcdef"),
        },
      },
    ],
  })),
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
  const channelStates = new Map<string, ChannelStatus>();
  const channelListeners = new Set<(status: ChannelStatus) => void>();
  const setChannelStatus = (status: ChannelStatus) => {
    channelStates.set(status.plugin, status);
    for (const listener of [...channelListeners]) listener(structuredClone(status));
  };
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
      const readme = options.readmes?.[path];
      if (readme !== undefined) return readme;
      const icon = previewIcons.get(path);
      if (icon) return previewIconData(typeof icon === "string" ? icon : icon.src);
      throw new PlatformError("找不到所需的文件（HTTP 404）");
    },
    marketInstall: async (kind, name, version) => {
      const advertised = index.entries
        .find((e) => e.kind === kind && e.name === name)
        ?.versions.find((v) => v.version === version);
      const connector = kind === "plugin" ? pluginConnector(advertised?.mcp) : null;
      const channel = kind === "plugin" ? pluginChannel(advertised?.channel) : null;
      if (
        kind === "plugin" &&
        ((advertised?.mcp && !connector) || (advertised?.channel && !channel))
      )
        throw new PlatformError(strings.settings.market.statusHint.unsupported, MARKET_UNSUPPORTED);
      const caseConflict = [...installed.values()].find(
        (item) =>
          item.kind === kind &&
          item.name !== name &&
          item.name.toLowerCase() === name.toLowerCase(),
      );
      if (caseConflict) {
        throw new PlatformError(
          `已安装大小写不同的条目“${caseConflict.name}”，请先卸载后再安装“${name}”`,
        );
      }
      const old = installed.get(name);
      const contractChanged =
        kind === "plugin" &&
        old?.connector &&
        pluginConnectionContract(old.connector) !== pluginConnectionContract(connector);
      if (name.includes("tampered"))
        throw new PlatformError(
          "安装包校验失败：大小或 SHA-256 与索引不符，已放弃安装",
          MARKET_INTEGRITY,
        );
      if (contractChanged && old?.connector?.auth === "apiKey") env.delete(name);
      const entry: MarketInstalled = {
        kind,
        name,
        version,
        sha256: sha("0123456789abcdef"),
        installedAt: Math.floor(Date.now() / 1000),
        source: "official",
        dir: `${USER_ROOT}\\${kind === "mcp" ? "mcp" : `${kind}s`}\\${name}`,
        broken: false,
      };
      if (kind === "plugin") {
        entry.enabled = old?.enabled ?? true;
        entry.installId = `${Date.now().toString(16)}-${++installSeq}`;
        if (connector) {
          const keep =
            old?.connector &&
            pluginConnectionContract(old.connector) === pluginConnectionContract(connector);
          entry.connector = {
            ...connector,
            owner: (keep && old?.connector?.owner) || entry.installId,
          };
        }
        if (channel) entry.channel = channel;
      }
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
      if (kind === "mcp" || (kind === "plugin" && had?.connector)) env.delete(name);
      if (kind === "plugin" && had?.channel) {
        setChannelStatus({ plugin: name, state: "disconnected" });
      }
      if (!had || had.kind !== kind || had.missing) {
        if (had?.kind === kind) installed.delete(name);
        if (kind === "mcp") return;
        throw new PlatformError(fillTemplate(strings.settings.market.mcp.notInstalled, { name }));
      }
      installed.delete(name);
      return null;
    },
    marketPluginSetEnabled: async (name, enabled) => {
      const had = installed.get(name);
      if (had?.kind !== "plugin" || (enabled && had.broken))
        throw new PlatformError(strings.settings.market.plugin.toggleFailed);
      if (!enabled && had.channel) {
        setChannelStatus({ plugin: name, state: "disconnected" });
      }
      const next = { ...had, enabled };
      installed.set(name, next);
      return structuredClone(next);
    },
    channelStatus: async (name) =>
      structuredClone(channelStates.get(name) ?? { plugin: name, state: "disconnected" }),
    channelConnect: async (name) => {
      const had = installed.get(name);
      if (had?.kind !== "plugin" || !had.channel || !had.enabled || had.broken) {
        throw new PlatformError(strings.settings.market.plugin.changed);
      }
      const qr: ChannelStatus = {
        plugin: name,
        state: "qr",
        qrUrl: `https://weixin.qq.com/x/primus-mock-${name}`,
      };
      setChannelStatus(qr);
      return structuredClone(qr);
    },
    channelAuthInput: async (name, code) => {
      if (!code.trim()) throw new PlatformError("验证码无效");
      setChannelStatus({ plugin: name, state: "connected", account: "mock@im.bot" });
    },
    channelDisconnect: async (name) => {
      setChannelStatus({ plugin: name, state: "disconnected" });
    },
    channelWatch: async (onChange) => {
      // 每次订阅包一层，同一回调订阅两次也能分别退订
      const listener = (status: ChannelStatus) => onChange(status);
      channelListeners.add(listener);
      return () => {
        channelListeners.delete(listener);
      };
    },
    marketEnvGet: async (name) => structuredClone(env.get(name) ?? {}),
    marketEnvSet: async (name, values) => {
      const tm = strings.settings.market.mcp;
      for (const k of Object.keys(values))
        if (k === "__proto__" || !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(k))
          throw new PlatformError(fillTemplate(tm.invalidEnvName, { name: k }));
      if (Object.keys(values).length) env.set(name, structuredClone(values));
      else env.delete(name);
    },
    marketEnvCheck: async (_name, values) => {
      const tm = strings.settings.market.mcp;
      for (const [k, v] of Object.entries(values)) {
        if (k === "__proto__" || !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(k))
          throw new PlatformError(fillTemplate(tm.invalidEnvName, { name: k }));
        if (new TextEncoder().encode(v).length > 32 * 1024 || v.includes("\0"))
          throw new PlatformError(fillTemplate(tm.invalidEnvValue, { name: k }));
      }
    },
    marketConfigMark: async (name, installId, pending) => {
      const had = installed.get(name);
      if (!had || had.missing || had.kind !== "mcp" || !installId || had.installId !== installId)
        throw new PlatformError(fillTemplate(strings.settings.market.mcp.installChanged, { name }));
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
