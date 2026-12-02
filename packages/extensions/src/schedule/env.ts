// 定时运行的会话（ADR 0030）：薄壳拉起 Core 时设 PRIMUS_SCHEDULED=1 与 PRIMUS_SCHEDULED_MODE，
// 子 Agent 进程继承同样的环境变量（同样无人值守）。

import { SCHEDULED_ENV, SCHEDULED_MODE_ENV } from "@primus/protocol";
import type { PermissionMode } from "../guard/index.ts";

type Env = Record<string, string | undefined>;

/** 当前进程是否是定时运行（或其子 Agent） */
export function isScheduledProcess(env: Env = process.env): boolean {
  return env[SCHEDULED_ENV] === "1";
}

/** 定时运行的权限模式；不是定时运行或值不认识时为 undefined */
export function scheduledMode(env: Env = process.env): PermissionMode | undefined {
  if (!isScheduledProcess(env)) return undefined;
  const m = env[SCHEDULED_MODE_ENV];
  return m === "ask" || m === "edit" || m === "full" ? m : undefined;
}
