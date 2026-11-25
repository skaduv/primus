import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildCostTable,
  buildTable,
  normalizeModelId,
  OUTPUT,
  pinnedRevision,
  render,
} from "./generate-model-capabilities.mjs";

const committed = readFileSync(OUTPUT, "utf8");

describe("已知模型能力表", () => {
  it("与 Core 锁定的模型目录修订版一致", () => {
    expect(JSON.parse(committed).revision).toBe(pinnedRevision());
  });

  it("有锁定目录的缓存时，重新生成的内容与提交的表完全一致", () => {
    const revision = pinnedRevision();
    const hash = revision.replace(/^sha256-/, "");
    const cached = join(__dirname, "..", "agent-core", ".artifacts", `model-catalog-${hash}.json`);
    // 没有缓存（未运行过 build:core）时只核对修订号；CI 构建 Core 之后可用 --check 完整核对
    if (!existsSync(cached)) return;
    const bytes = readFileSync(cached);
    if (createHash("sha256").update(bytes).digest("hex") !== hash) return;
    const catalog = JSON.parse(bytes.toString("utf8"));
    const models = buildTable(catalog);
    const costs = buildCostTable(catalog, models);
    expect(render(revision, models, costs)).toBe(committed);
  });

  it("规范化与薄壳一致；按供应商优先级去重，只收聊天模型与带版本号的 ID", () => {
    expect(normalizeModelId(" Anthropic/Claude-Opus-4.5 ")).toBe("claude-opus-4-5");
    expect(normalizeModelId("~openai/gpt_5.5:batch")).toBe("gpt-5-5");
    const table = buildTable({
      openrouter: [
        { id: "anthropic/claude-x-1.5", contextWindow: 1, maxTokens: 1, input: ["text"] },
        { id: "openrouter/auto", contextWindow: 9, maxTokens: 9, input: ["text"] },
      ],
      anthropic: [
        {
          id: "claude-x-1-5",
          contextWindow: 200000,
          maxTokens: 300000,
          input: ["text", "image"],
          reasoning: true,
        },
        { id: "claude-img-1", type: "image", contextWindow: 1, maxTokens: 1 },
        { id: "claude-bad-1", contextWindow: 0, maxTokens: 1 },
      ],
    });
    expect(table).toEqual({ "claude-x-1-5": [200000, 200000, 1, 1] });
  });

  it("收录 Kimi 编程套餐（kimi-coding）：ID 是固定的产品名，不含版本号也收", () => {
    const table = buildTable({
      "kimi-coding": [
        {
          id: "kimi-for-coding",
          contextWindow: 1048576,
          maxTokens: 32768,
          input: ["text", "image"],
          reasoning: true,
        },
      ],
      openrouter: [{ id: "openrouter/auto", contextWindow: 9, maxTokens: 9, input: ["text"] }],
    });
    expect(table).toEqual({ "kimi-for-coding": [1048576, 32768, 1, 1] });
    expect(JSON.parse(committed).models["kimi-for-coding"]).toEqual([1048576, 32768, 1, 1]);
  });

  it("参考价格表跳过 0 价订阅套餐、:free 与 :batch 覆盖，并保留升序 tiers", () => {
    const table = {
      "deepseek-v4-1-flash": [1000000, 384000, 1, 1],
      "gpt-5-4": [272000, 128000, 1, 1],
      "free-only-1": [128000, 32000, 0, 0],
      "batch-only-1": [128000, 32000, 0, 0],
    };
    const costs = buildCostTable(
      {
        "qwen-token-plan": [
          {
            id: "deepseek-v4.1-flash",
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          },
        ],
        openai: [
          {
            id: "gpt-5.4",
            cost: {
              input: 2.5,
              output: 15,
              cacheRead: 0.25,
              cacheWrite: 0,
              tiers: [
                {
                  inputTokensAbove: 500000,
                  input: 10,
                  output: 45,
                  cacheRead: 1,
                  cacheWrite: 0,
                },
                {
                  inputTokensAbove: 272000,
                  input: 5,
                  output: 22.5,
                  cacheRead: 0.5,
                  cacheWrite: 0,
                },
              ],
            },
          },
        ],
        opencode: [
          {
            id: "deepseek-v4.1-flash",
            cost: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 },
          },
        ],
        openrouter: [
          {
            id: "deepseek/deepseek-v4.1-flash",
            cost: { input: 0.006, output: 0.5, cacheRead: 0.005, cacheWrite: 0 },
          },
          {
            id: "free-only-1:free",
            cost: { input: 9, output: 9, cacheRead: 0, cacheWrite: 0 },
          },
          {
            id: "batch-only-1:batch",
            cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
          },
        ],
      },
      table,
    );
    expect(costs).toEqual({
      "batch-only-1": [1, 2, 0, 0],
      "deepseek-v4-1-flash": [0.3, 1.2, 0.006, 0],
      "gpt-5-4": [
        2.5,
        15,
        0.25,
        0,
        [
          [272000, 5, 22.5, 0.5, 0],
          [500000, 10, 45, 1, 0],
        ],
      ],
    });
  });

  it("已提交的参考价格表包含关键内置模型与阶梯价", () => {
    const parsed = JSON.parse(committed);
    expect(parsed.costs["kimi-k3-1-pro"]).toEqual([2, 10, 0.2, 0]);
    expect(parsed.costs["deepseek-v4-1-flash"]).toEqual([0.3, 1.2, 0.006, 0]);
    expect(parsed.costs["glm-5-3"]).toEqual([1.4, 4.4, 0.26, 0]);
    expect(parsed.costs["gpt-5-4"]).toEqual([2.5, 15, 0.25, 0, [[272000, 5, 22.5, 0.5, 0]]]);
    expect(parsed.costs["claude-haiku-5-5"]).toEqual([
      0.1,
      0.5,
      0.01,
      0.125,
      [[100000, 0.5, 2.5, 0.05, 0.625]],
    ]);
  });
});
