import type { MarketEntry, MarketIndex, MarketVersion } from "@primus/protocol";
import {
  createMockMarket,
  MOCK_MARKET_INDEX,
  type MockMarketOptions,
} from "@/lib/platform/mock/market";

function skillVersion(name: string, publishTimestamp: number, version = "1.0.0"): MarketVersion {
  return {
    version,
    publishTimestamp,
    package: { file: `skill-${name}-${version}.zip`, size: 2400, sha256: "a".repeat(64) },
  };
}

// 仅供测试；不进入官方索引或浏览器预览。
const skills: MarketEntry[] = [
  {
    name: "weekly-report",
    kind: "skill",
    title: { zh: "周报撰写" },
    readme: "readme-weekly-report.md",
    metadata: { category: "office", labels: ["featured"] },
    versions: [
      {
        ...skillVersion("weekly-report", 1795670000, "1.1.0"),
        engines: { primus: ">=0.1.6" },
      },
      skillVersion("weekly-report", 1795600000),
    ],
  },
  {
    name: "meeting-minutes",
    kind: "skill",
    title: { zh: "会议纪要" },
    metadata: { category: "office", labels: ["featured"] },
    versions: [skillVersion("meeting-minutes", 1795650000)],
  },
  {
    name: "zh-proofread",
    kind: "skill",
    title: { zh: "中文校对与润色" },
    metadata: { category: "writing", labels: ["featured"] },
    versions: [skillVersion("zh-proofread", 1795640000)],
  },
  {
    name: "commit-message",
    kind: "skill",
    title: { zh: "提交信息" },
    metadata: { category: "dev", labels: [] },
    versions: [skillVersion("commit-message", 1795630000)],
  },
  {
    name: "future-skill",
    kind: "skill",
    title: { zh: "未来的技能" },
    metadata: { category: "dev", labels: [] },
    versions: [{ ...skillVersion("future-skill", 1795620000), engines: { primus: ">=99.0.0" } }],
  },
  {
    name: "tampered-demo",
    kind: "skill",
    title: { zh: "校验失败示例" },
    metadata: { category: "dev", labels: [] },
    versions: [skillVersion("tampered-demo", 1795610000)],
  },
];

function mcpVersion(name: string, mcp: MarketVersion["mcp"]): MarketVersion {
  const pkg = (arch: string) => ({
    file: `mcp-${name}-1.0.0-${arch}.zip`,
    size: 2400,
    sha256: "a".repeat(64),
  });
  return {
    version: "1.0.0",
    publishTimestamp: 1795590000,
    packages: { x64: pkg("x64"), arm64: pkg("arm64") },
    mcp,
  };
}

export const MARKET_TEST_MCP_INDEX: MarketIndex = {
  ...MOCK_MARKET_INDEX,
  entries: [
    {
      name: "amap-weather",
      kind: "mcp",
      title: { zh: "高德天气" },
      description: { zh: "查询国内城市的实况天气与预报。" },
      readme: "readme-amap-weather.md",
      metadata: { category: "office", labels: [] },
      versions: [
        mcpVersion("amap-weather", {
          transport: "stdio",
          runtime: "node",
          entry: "index.mjs",
          env: {
            AMAP_KEY: {
              required: true,
              secret: true,
              label: { zh: "高德 Web 服务 Key" },
              helpUrl: "https://console.amap.com/dev/key/app",
            },
          },
        }),
      ],
    },
    {
      name: "datetime",
      kind: "mcp",
      title: { zh: "日期时间" },
      metadata: { category: "office", labels: [] },
      versions: [
        mcpVersion("datetime", {
          transport: "stdio",
          runtime: "node",
          entry: "index.mjs",
          env: { DATETIME_DEFAULT_TZ: { required: false, label: { zh: "默认时区" } } },
        }),
      ],
    },
  ],
};

export const MARKET_TEST_INDEX: MarketIndex = {
  ...MOCK_MARKET_INDEX,
  metadata: {
    categories: {
      office: { title: { zh: "办公" } },
      writing: { title: { zh: "写作" } },
      dev: { title: { zh: "开发" } },
    },
    labels: { featured: { title: { zh: "精选" } } },
  },
  entries: [...skills, ...MARKET_TEST_MCP_INDEX.entries],
};

const MARKET_TEST_READMES = {
  "readme-weekly-report.md": "# 周报撰写\n\n<script>alert(1)</script> 原始 HTML 会按文本显示。\n",
  "readme-amap-weather.md":
    "# 高德天气\n\n查询国内城市的实况天气与预报。使用前在高德开放平台申请 **Web 服务** Key。\n",
};

export function createTestMarket(options: MockMarketOptions = {}) {
  return createMockMarket({ index: MARKET_TEST_INDEX, readmes: MARKET_TEST_READMES, ...options });
}
