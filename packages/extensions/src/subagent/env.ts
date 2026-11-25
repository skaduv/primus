// 子 Agent 进程的标记与继承的状态（ADR 0025）：父进程拉起子 Core 时经环境变量传入，子进程据此
// 只注册 guard、auth（以及分配了联网工具时的 web），guard 以父会话的权限模式与计划模式启动。

import type { PermissionMode } from "../guard/index.ts";

/** 子进程标记：值为 "1" 时本 Core 是某个会话的子 Agent */
export const SUBAGENT_ENV = "PRIMUS_SUBAGENT";
/** 父会话启动子 Agent 时的权限模式（ask / edit / full） */
export const SUBAGENT_MODE_ENV = "PRIMUS_SUBAGENT_MODE";
/** 父会话启动子 Agent 时是否处于计划模式（只读）："1" / "0" */
export const SUBAGENT_PLAN_ENV = "PRIMUS_SUBAGENT_PLAN";
/** 是否给子 Agent 分配了联网工具："1" / "0" */
export const SUBAGENT_WEB_ENV = "PRIMUS_SUBAGENT_WEB";
/** 子 Agent 设置文件（薄壳传入，可缺省）：`users/<SID>/app/subagent.json` */
export const SUBAGENT_SETTINGS_ENV = "PRIMUS_SUBAGENT_SETTINGS";

type Env = Record<string, string | undefined>;

/** 当前进程是否是子 Agent */
export function isSubagentProcess(env: Env = process.env): boolean {
  return env[SUBAGENT_ENV] === "1";
}

/** 子 Agent 继承的权限模式；不是子进程或值不认识时为 undefined */
export function inheritedMode(env: Env = process.env): PermissionMode | undefined {
  if (!isSubagentProcess(env)) return undefined;
  const m = env[SUBAGENT_MODE_ENV];
  return m === "ask" || m === "edit" || m === "full" ? m : undefined;
}

/** 子 Agent 是否以计划模式（只读）运行 */
export function inheritedPlanReadOnly(env: Env = process.env): boolean {
  return isSubagentProcess(env) && env[SUBAGENT_PLAN_ENV] === "1";
}

/** 子 Agent 是否分配了联网工具 */
export function inheritedWeb(env: Env = process.env): boolean {
  return isSubagentProcess(env) && env[SUBAGENT_WEB_ENV] === "1";
}
