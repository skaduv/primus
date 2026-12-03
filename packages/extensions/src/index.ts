// primus-bundle.js 入口（附录 A）。Core 的 -e 要求扩展文件默认导出一个工厂函数 (pi) => void，
// 因此这里导出工厂，由它按顺序注册各第一方扩展模块；模块清单单独导出，供测试核对顺序。

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import attach from "./attach/index.ts";
import auth from "./auth/index.ts";
import checkpoint from "./checkpoint/index.ts";
import contextStats from "./context-stats/index.ts";
import primusContinue from "./continue/index.ts";
import guard from "./guard/index.ts";
import imagegen from "./imagegen/index.ts";
import knowledge from "./knowledge/index.ts";
import memory from "./memory/index.ts";
import narrate from "./narrate/index.ts";
import { planGate } from "./plan/gate.ts";
import plan from "./plan/index.ts";
import preview from "./preview/index.ts";
import { isScheduledProcess } from "./schedule/env.ts";
import schedule from "./schedule/index.ts";
import ssh from "./ssh/index.ts";
import { runProbeFromStdin } from "./ssh/probe.ts";
import { inheritedPlanReadOnly, inheritedWeb, isSubagentProcess } from "./subagent/env.ts";
import subagent from "./subagent/index.ts";
import web from "./web/index.ts";

/** 一个第一方扩展模块：接收 Core 的扩展 API（类型不从上游包导入，见 AGENTS.md 第 2.2 节） */
export type PrimusExtension = (pi: unknown) => void;

/**
 * 注册顺序：guard 最先，保证其他扩展的工具调用都经过审批；auth 只设置模型令牌，不挂工具；narrate 只追加系统提示词；
 * web 注册 `web_search` / `web_fetch`（联网，ADR 0020）、ssh 注册 `ssh_*`（远程 SSH，ADR 0027）、memory 注册 `memory`（跨会话记忆，ADR 0029），
 * 都排在 narrate 前：它们按设置增减工具并写入系统提示词小节，narrate 再在此基础上追加进度说明；contextStats 只注册一个只读的统计命令；
 * attach 只在发送前把附件展开成 Core 原生的 `<file>` 引用；preview 注册只读工具 `preview`（在右栏打开预览）；
 * imagegen 注册 `generate_image`（对话内生成图片，ADR 0018）；continue 只注册 `/primus-continue`（继续被中断的回复，ADR 0021）；
 * schedule 注册 `schedule`（定时任务，ADR 0030）
 */
export const modules: readonly PrimusExtension[] = [
  guard,
  auth,
  checkpoint,
  subagent,
  plan,
  web,
  ssh,
  memory,
  knowledge,
  schedule,
  narrate,
  contextStats,
  attach,
  preview,
  imagegen,
  primusContinue,
];

/**
 * 子 Agent 进程（PRIMUS_SUBAGENT=1，ADR 0025）只注册这些：guard 按父会话的权限模式把关、auth 设置模型令牌、
 * web 只在分配了联网工具时注册。checkpoint（检查点只由父进程统一管理）、ssh（远程连接只在主会话开放）、
 * memory（跨会话记忆只在主会话读写，ADR 0029）、narrate（面向桌面时间线的进度说明）、plan（计划、待办、提问）、preview、imagegen、context-stats、
 * attach、continue 与 subagent（只有 1 层）都不注册，避免工具泄漏、widget 推送与系统提示词污染。
 */
export function childModules(
  env: Record<string, string | undefined> = process.env,
): PrimusExtension[] {
  return inheritedWeb(env) ? [guard, auth, web] : [guard, auth];
}

/**
 * 定时运行的会话（PRIMUS_SCHEDULED=1，ADR 0030）：无人值守，不注册 plan（计划模式、ask_user 等需要用户在场）
 * 与 schedule（任务不能自己生出任务）。
 */
export function scheduledModules(): PrimusExtension[] {
  return modules.filter((m) => m !== plan && m !== schedule);
}

export default function primus(pi: unknown): void {
  if (isSubagentProcess()) {
    // 父会话在计划模式时启动的子 Agent 也是只读的（plan 模块不在子进程里，直接打开 guard 读取的开关）
    if (inheritedPlanReadOnly()) planGate.readOnly = true;
    for (const register of childModules()) register(pi);
    return;
  }
  for (const register of isScheduledProcess() ? scheduledModules() : modules) register(pi);
}

// 直接以 `node primus-bundle.js --ssh-probe` 执行时走设置页 SSH 连通性探测（Core 用 `-e` 导入时不触发）
if (
  process.argv.includes("--ssh-probe") &&
  typeof process.argv[1] === "string" &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
) {
  void runProbeFromStdin();
}
