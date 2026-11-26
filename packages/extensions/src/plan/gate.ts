// 计划模式与 primus-guard 之间的共享开关（同一个 primus-bundle.js 内的模块级状态，不经 Core）。
// guard 最先注册、Core 按注册顺序执行 tool_call 且第一个 block 生效，所以计划模式的只读约束由 guard 执行：
// plan 模块只负责把“现在是否在计划中”写到这里，guard 每次判断前读取。primus-subagent 订阅变化：
// 进入计划模式时停止会修改文件或运行命令的子 Agent（ADR 0025）。

export interface PlanGate {
  /** 计划中或等待审批：只读 */
  readOnly: boolean;
  /** 订阅 readOnly 的变化，返回取消订阅（测试里的简单对象可以没有） */
  onChange?: (listener: (readOnly: boolean) => void) => () => void;
}

export function createPlanGate(): PlanGate {
  let readOnly = false;
  const listeners = new Set<(readOnly: boolean) => void>();
  return {
    get readOnly() {
      return readOnly;
    },
    set readOnly(next: boolean) {
      if (next === readOnly) return;
      readOnly = next;
      for (const l of [...listeners]) {
        try {
          l(next);
        } catch {}
      }
    },
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** primus-bundle.js 内唯一的开关（每个 Core 进程一个会话） */
export const planGate: PlanGate = createPlanGate();
