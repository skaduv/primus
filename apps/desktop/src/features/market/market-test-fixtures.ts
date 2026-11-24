import type { MarketEntry, MarketIndex, MarketVersion } from "@primus/protocol";
import { MOCK_MARKET_INDEX } from "@/lib/platform/mock/market";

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

export const MARKET_TEST_INDEX: MarketIndex = {
  ...MOCK_MARKET_INDEX,
  metadata: {
    categories: {
      ...MOCK_MARKET_INDEX.metadata.categories,
      writing: { title: { zh: "写作" } },
      dev: { title: { zh: "开发" } },
    },
    labels: { featured: { title: { zh: "精选" } } },
  },
  entries: [...skills, ...MOCK_MARKET_INDEX.entries],
};

export const MARKET_TEST_READMES = {
  "readme-weekly-report.md": "# 周报撰写\n\n<script>alert(1)</script> 原始 HTML 会按文本显示。\n",
};
