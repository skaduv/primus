import { describe, expect, it } from "vitest";
import attach from "./attach/index.ts";
import auth from "./auth/index.ts";
import checkpoint from "./checkpoint/index.ts";
import contextStats from "./context-stats/index.ts";
import primusContinue from "./continue/index.ts";
import guard from "./guard/index.ts";
import imagegen from "./imagegen/index.ts";
import primus, { childModules, modules, scheduledModules } from "./index.ts";
import knowledge from "./knowledge/index.ts";
import memory from "./memory/index.ts";
import narrate from "./narrate/index.ts";
import plan from "./plan/index.ts";
import preview from "./preview/index.ts";
import schedule from "./schedule/index.ts";
import ssh from "./ssh/index.ts";
import subagent from "./subagent/index.ts";
import web from "./web/index.ts";

describe("primus-bundle 扩展入口", () => {
  it("默认导出工厂函数（Core 的 -e 只接受默认导出的工厂）", () => {
    expect(typeof primus).toBe("function");
  });

  it("注册全部 16 个第一方扩展且不重复", () => {
    expect(modules).toHaveLength(16);
    expect(new Set(modules).size).toBe(16);
    for (const ext of modules) expect(typeof ext).toBe("function");
    expect(modules).toEqual(
      expect.arrayContaining([
        guard,
        auth,
        checkpoint,
        subagent,
        plan,
        narrate,
        contextStats,
        attach,
        preview,
        imagegen,
        web,
        ssh,
        memory,
        knowledge,
        schedule,
        primusContinue,
      ]),
    );
  });

  it("定时运行的会话不注册 plan 与 schedule（ADR 0030）", () => {
    const list = scheduledModules();
    expect(list).not.toContain(plan);
    expect(list).not.toContain(schedule);
    expect(list).toHaveLength(14);
    expect(list[0]).toBe(guard);
  });

  it("web 与 ssh 排在 narrate 前：先按设置增减工具，narrate 再渲染系统提示词（ADR 0020 / 0027）", () => {
    expect(modules.indexOf(web)).toBeLessThan(modules.indexOf(narrate));
    expect(modules.indexOf(ssh)).toBeLessThan(modules.indexOf(narrate));
  });

  it("memory 排在 narrate 前（ADR 0029），子 Agent 进程不加载", () => {
    expect(modules.indexOf(memory)).toBeLessThan(modules.indexOf(narrate));
    expect(childModules({ PRIMUS_SUBAGENT: "1" })).not.toContain(memory);
    expect(childModules({ PRIMUS_SUBAGENT: "1", PRIMUS_SUBAGENT_WEB: "1" })).not.toContain(memory);
  });

  it("guard 最先注册，保证其他扩展的工具调用都经过审批（附录 A）", () => {
    expect(modules[0]).toBe(guard);
  });

  it("工厂可被 Core 调用：依次注册各模块不抛错", () => {
    expect(() => primus({})).not.toThrow();
  });

  it("子 Agent 进程只注册 guard、auth（分配了联网工具时加 web），不注册 checkpoint / ssh 等其他扩展", () => {
    expect(childModules({ PRIMUS_SUBAGENT: "1" })).toEqual([guard, auth]);
    expect(childModules({ PRIMUS_SUBAGENT: "1", PRIMUS_SUBAGENT_WEB: "1" })).toEqual([
      guard,
      auth,
      web,
    ]);
    expect(childModules({ PRIMUS_SUBAGENT: "1" })).not.toContain(checkpoint);
    expect(childModules({ PRIMUS_SUBAGENT: "1" })).not.toContain(ssh);
  });
});
