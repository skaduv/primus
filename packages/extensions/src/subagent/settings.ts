// 子 Agent 设置（`users/<SID>/app/subagent.json`，薄壳经 PRIMUS_SUBAGENT_SETTINGS 传入路径，可缺省）。
// 每次调用时读取，改了立即生效；文件缺失或损坏时用默认值。

import { readFileSync } from "node:fs";
import { SUBAGENT_MAX_CONCURRENCY } from "@primus/protocol";

export interface SubagentSettings {
  /** `<渠道 ID>/<模型 ID>`；缺省时与主会话相同 */
  model?: string;
  /** 指定了子 Agent 模型时的思考强度 */
  thinking: string;
  /** 每个会话同时运行的上限 1–3 */
  maxConcurrency: number;
  /** 单个子 Agent 的时长上限（分钟） */
  timeoutMinutes: number;
  /** 单个子 Agent 的工具回合上限 */
  maxTurns: number;
}

export const DEFAULT_SETTINGS: SubagentSettings = {
  thinking: "low",
  maxConcurrency: SUBAGENT_MAX_CONCURRENCY,
  timeoutMinutes: 30,
  maxTurns: 50,
};

const THINKING = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

const clampInt = (v: unknown, min: number, max: number, fallback: number) =>
  typeof v === "number" && Number.isFinite(v)
    ? Math.min(max, Math.max(min, Math.round(v)))
    : fallback;

export function parseSettings(raw: unknown): SubagentSettings {
  const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const model = typeof o.model === "string" && o.model.includes("/") ? o.model.trim() : undefined;
  return {
    ...(model ? { model } : {}),
    thinking:
      typeof o.thinking === "string" && THINKING.has(o.thinking)
        ? o.thinking
        : DEFAULT_SETTINGS.thinking,
    maxConcurrency: clampInt(
      o.maxConcurrency,
      1,
      SUBAGENT_MAX_CONCURRENCY,
      SUBAGENT_MAX_CONCURRENCY,
    ),
    timeoutMinutes: clampInt(o.timeoutMinutes, 1, 120, DEFAULT_SETTINGS.timeoutMinutes),
    maxTurns: clampInt(o.maxTurns, 5, 200, DEFAULT_SETTINGS.maxTurns),
  };
}

export function readSettings(path: string | undefined): SubagentSettings {
  if (!path) return { ...DEFAULT_SETTINGS };
  try {
    return parseSettings(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}
