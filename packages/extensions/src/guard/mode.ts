// primus-guard 当前权限模式的只读出口（同一个 primus-bundle.js 内的模块级状态，不经 Core），
// 与 plan/gate.ts 同样的做法：guard 在模式变化时写入，primus-subagent 读取并订阅，
// 用来让子 Agent 继承父会话的模式、并在运行中同步（ADR 0025）。

import type { PermissionMode } from "./index.ts";

export interface ModeChannel {
  /** 当前模式 */
  readonly current: () => PermissionMode;
  /** 订阅变化，返回取消订阅 */
  readonly onChange: (listener: (mode: PermissionMode) => void) => () => void;
  /** 只由 guard 调用 */
  readonly set: (mode: PermissionMode) => void;
}

export function createModeChannel(initial: PermissionMode = "ask"): ModeChannel {
  let mode = initial;
  const listeners = new Set<(mode: PermissionMode) => void>();
  return {
    current: () => mode,
    onChange: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set: (next) => {
      if (next === mode) return;
      mode = next;
      for (const l of [...listeners]) {
        try {
          l(next);
        } catch {}
      }
    },
  };
}

/** primus-bundle.js 内唯一的出口（每个 Core 进程一个会话） */
export const modeChannel: ModeChannel = createModeChannel();
