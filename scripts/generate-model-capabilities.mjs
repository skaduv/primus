#!/usr/bin/env node
// 生成薄壳内置的已知模型能力与参考价格表 apps/desktop/src-tauri/src/model_capabilities.json（技术方案第 9.2、9.3 节）。
//
//   node scripts/generate-model-capabilities.mjs            按锁定的模型目录重新生成
//   node scripts/generate-model-capabilities.mjs --check    只核对已提交的表与锁定目录一致（不一致退出码 1）
//   node scripts/generate-model-capabilities.mjs --catalog <file>   用指定的目录文件（仍校验 SHA-256）
//
// 来源：agent-core/nix/model-catalog.json 锁定的模型目录修订版（与 pnpm build:core 用的是同一份，
// 缓存在 agent-core/.artifacts/，没有缓存时按 agent-core/nix/package.nix 的地址下载并校验 SHA-256）。
// 很多网关（如 CLIProxyAPI 一类）的 /models 只返回 id，获取模型时薄壳用这张表补上上下文长度、最大输出、
// 图片输入与思考，并在生成 models.json 时附带官方参考价格（美元 / 百万 token，含长上下文阶梯价）。

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const coreDir = join(root, "agent-core");
export const OUTPUT = join(root, "apps/desktop/src-tauri/src/model_capabilities.json");

/**
 * 收录的供应商，按优先级：同一个规范化 ID 以先出现的为准。
 * 先是各家官方渠道（含 Kimi 编程套餐 kimi-coding 的 kimi-for-coding 等），再是聚合网关（ID 带 `厂商/` 前缀，规范化时去掉）。
 * 不收 Bedrock / Azure 等改写了模型 ID 的云渠道。
 */
export const PROVIDERS = [
  "anthropic",
  "openai",
  "google",
  "deepseek",
  "moonshotai",
  "kimi-coding",
  "zai",
  "xai",
  "mistral",
  "minimax",
  "xiaomi",
  "qwen-token-plan",
  "meta",
  "openrouter",
  "vercel-ai-gateway",
];

/**
 * 提取官方参考价的供应商优先级：
 * 先各家官方按量渠道（跳过 qwen-token-plan 这类全 0 价订阅套餐），官方未收录或为 0 时再回退到参考/聚合渠道。
 */
export const COST_PROVIDERS = [
  "anthropic",
  "openai",
  "google",
  "deepseek",
  "moonshotai",
  "kimi-coding",
  "zai",
  "xai",
  "mistral",
  "minimax",
  "xiaomi",
  "meta",
  "opencode",
  "vercel-ai-gateway",
  "together",
  "openrouter",
  "huggingface",
  "baseten",
];

/** 规范化模型 ID：小写，去掉 `~`、`厂商/` 前缀与 `:变体` 后缀，`.` `_` 换成 `-`（与薄壳一致） */
export function normalizeModelId(id) {
  let s = String(id).trim().toLowerCase().replace(/^~/, "");
  s = s.slice(s.lastIndexOf("/") + 1);
  const colon = s.indexOf(":");
  if (colon >= 0) s = s.slice(0, colon);
  return s.replace(/[._]/g, "-");
}

/** ID 不含版本号也收录的供应商：它的 ID 是固定的产品名（kimi-for-coding），不是路由别名 */
export const NAMED_ID_PROVIDERS = new Set(["kimi-coding"]);

const positive = (n) => (Number.isInteger(n) && n > 0 ? n : null);
const nonNegFinite = (n) => typeof n === "number" && Number.isFinite(n) && n >= 0;

function extractCost(raw) {
  if (!raw || typeof raw !== "object") return null;
  const { input, output, cacheRead, cacheWrite } = raw;
  if (![input, output, cacheRead, cacheWrite].every(nonNegFinite)) return null;
  if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0) return null;
  const tiers = Array.isArray(raw.tiers)
    ? raw.tiers
        .filter(
          (t) =>
            t &&
            typeof t === "object" &&
            Number.isInteger(t.inputTokensAbove) &&
            t.inputTokensAbove > 0 &&
            [t.input, t.output, t.cacheRead, t.cacheWrite].every(nonNegFinite),
        )
        .map((t) => [t.inputTokensAbove, t.input, t.output, t.cacheRead, t.cacheWrite])
        .sort((a, b) => a[0] - b[0])
    : [];
  return tiers.length > 0
    ? [input, output, cacheRead, cacheWrite, tiers]
    : [input, output, cacheRead, cacheWrite];
}

/** 由模型目录生成能力表：规范化 ID → [上下文长度, 最大输出, 图片 0/1, 思考 0/1] */
export function buildTable(catalog) {
  const models = {};
  for (const provider of PROVIDERS) {
    for (const m of catalog[provider] ?? []) {
      if ((m.type ?? "chat") !== "chat" || typeof m.id !== "string") continue;
      const key = normalizeModelId(m.id);
      const ctx = positive(m.contextWindow);
      const max = positive(m.maxTokens);
      // 不含数字的是路由别名（如 auto），容易与网关里的同名模型混淆，不收（NAMED_ID_PROVIDERS 的产品名除外）
      if (!(/\d/.test(key) || NAMED_ID_PROVIDERS.has(provider)) || key in models || !ctx || !max)
        continue;
      const image = Array.isArray(m.input) && m.input.includes("image") ? 1 : 0;
      models[key] = [ctx, Math.min(max, ctx), image, m.reasoning === true ? 1 : 0];
    }
  }
  return Object.fromEntries(Object.entries(models).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/**
 * 由模型目录生成参考价格表：规范化 ID → [input, output, cacheRead, cacheWrite, tiers?]
 * 第一遍跳过 `:free` / `:batch` 变体，避免批处理或免费入口覆盖标准价；第二遍仅补齐仍缺价格的条目（仍跳过 `:free`）。
 */
export function buildCostTable(catalog, modelKeys) {
  const keys =
    modelKeys instanceof Set
      ? modelKeys
      : new Set(Symbol.iterator in Object(modelKeys) ? modelKeys : Object.keys(modelKeys));
  const costs = {};
  for (const allowBatch of [false, true]) {
    for (const provider of COST_PROVIDERS) {
      for (const m of catalog[provider] ?? []) {
        if ((m.type ?? "chat") !== "chat" || typeof m.id !== "string") continue;
        if (/:free$/i.test(m.id) || (!allowBatch && /:batch$/i.test(m.id))) continue;
        const key = normalizeModelId(m.id);
        if (!keys.has(key) || key in costs) continue;
        const cost = extractCost(m.cost);
        if (cost) costs[key] = cost;
      }
    }
  }
  return Object.fromEntries(Object.entries(costs).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** 表文件内容：每个模型一行，便于审查差异 */
export function render(revision, table, costs = {}) {
  const rows = Object.entries(table).map(([k, v]) => `    ${JSON.stringify(k)}: [${v.join(", ")}]`);
  const costRows = Object.entries(costs).map(
    ([k, v]) => `    ${JSON.stringify(k)}: ${JSON.stringify(v)}`,
  );
  return `{
  "generatedBy": "scripts/generate-model-capabilities.mjs",
  "revision": ${JSON.stringify(revision)},
  "fields": ["contextWindow", "maxTokens", "image", "reasoning"],
  "costFields": ["input", "output", "cacheRead", "cacheWrite", "tiers?"],
  "models": {
${rows.join(",\n")}
  },
  "costs": {
${costRows.join(",\n")}
  }
}
`;
}

export function pinnedRevision() {
  const pin = JSON.parse(readFileSync(join(coreDir, "nix/model-catalog.json"), "utf8"));
  const revision = String(pin.revision ?? "");
  if (!/^sha256-[0-9a-f]{64}$/.test(revision))
    throw new Error(`模型目录修订号格式不正确：${revision}`);
  return revision;
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** 读取锁定的模型目录：指定文件 / 缓存 / 下载，均校验 SHA-256 */
async function loadCatalog(revision, file) {
  const expected = revision.replace(/^sha256-/, "");
  const cached = join(coreDir, ".artifacts", `model-catalog-${expected}.json`);
  for (const candidate of [file, cached].filter(Boolean)) {
    try {
      const bytes = readFileSync(candidate);
      if (sha256(bytes) === expected) return JSON.parse(bytes.toString("utf8"));
      if (candidate === file) throw new Error(`${file} 的 SHA-256 与锁定的修订版不一致`);
    } catch (e) {
      if (candidate === file) throw e;
    }
  }
  const nix = readFileSync(join(coreDir, "nix/package.nix"), "utf8");
  const template = nix.match(/url\s*=\s*"([^"]*\$\{modelCatalogPin\.revision\}[^"]*)"/)?.[1];
  if (!template) throw new Error("未在 agent-core/nix/package.nix 中找到模型目录下载地址");
  const url = template.replace(/\$\{modelCatalogPin\.revision\}/, revision);
  console.log(`> 下载锁定的模型目录 ${revision}`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`下载模型目录失败：HTTP ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (sha256(bytes) !== expected) throw new Error("模型目录 SHA-256 校验失败");
  mkdirSync(dirname(cached), { recursive: true });
  writeFileSync(cached, bytes);
  return JSON.parse(bytes.toString("utf8"));
}

async function main(args) {
  const check = args.includes("--check");
  const i = args.indexOf("--catalog");
  const file = i >= 0 ? args[i + 1] : undefined;
  const revision = pinnedRevision();
  const catalog = await loadCatalog(revision, file);
  const models = buildTable(catalog);
  const costs = buildCostTable(catalog, models);
  const text = render(revision, models, costs);
  if (check) {
    let current = "";
    try {
      current = readFileSync(OUTPUT, "utf8");
    } catch {}
    if (current !== text) {
      console.error(
        "✗ model_capabilities.json 与锁定的模型目录不一致：运行 node scripts/generate-model-capabilities.mjs",
      );
      process.exit(1);
    }
    console.log("✓ model_capabilities.json 与锁定的模型目录一致");
    return;
  }
  writeFileSync(OUTPUT, text);
  console.log(
    `✓ 已写入 ${Object.keys(models).length} 个模型的能力与 ${Object.keys(costs).length} 个模型的价格`,
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(`✗ ${e instanceof Error ? e.message : e}`);
    process.exit(1);
  });
}
