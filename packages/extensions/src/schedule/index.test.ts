import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isScheduledProcess, scheduledMode } from "./env.ts";
import { createSchedule, describeSpec, registerSchedule } from "./index.ts";
import { parseSpec, ScheduleError, ScheduleStore } from "./store.ts";

const NOW = new Date("2026-12-02T02:00:00Z");

let root: string;
let dir: string;
let ws: string;
const text = (r: unknown) => (r as { content: { text: string }[] }).content[0]?.text ?? "";
const isError = (r: unknown) => (r as { isError?: boolean }).isError === true;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "primus-schedule-"));
  dir = join(root, "app", "schedules");
  ws = join(root, "proj");
  mkdirSync(ws);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const make = () =>
  createSchedule({
    env: { PRIMUS_SCHEDULES_DIR: dir, PRIMUS_CODING_AGENT_DIR: join(root, "core") },
    now: () => NOW,
  });
const uiCtx = (answer: boolean) => ({
  cwd: ws,
  hasUI: true,
  ui: { confirm: vi.fn(async (_title: string, _message: string, _opts?: unknown) => answer) },
});

describe("parseSpec", () => {
  it("三种计划都规范化", () => {
    expect(parseSpec({ kind: "once", at: "2026-12-03T09:00:00+08:00" }, NOW)).toEqual({
      kind: "once",
      at: "2026-12-03T01:00:00.000Z",
    });
    expect(parseSpec({ kind: "daily", time: "09:30", weekdays: [5, 1, 1] }, NOW)).toEqual({
      kind: "daily",
      time: "09:30",
      weekdays: [1, 5],
    });
    expect(
      parseSpec({ kind: "daily", time: "09:30", weekdays: [1, 2, 3, 4, 5, 6, 7] }, NOW),
    ).toEqual({ kind: "daily", time: "09:30", weekdays: [] });
    expect(parseSpec({ kind: "interval", minutes: 60 }, NOW)).toEqual({
      kind: "interval",
      minutes: 60,
    });
  });

  it("不合法的计划报错", () => {
    expect(() => parseSpec({ kind: "once", at: "2026-12-01T00:00:00Z" }, NOW)).toThrow(
      ScheduleError,
    );
    expect(() => parseSpec({ kind: "daily", time: "9:30" }, NOW)).toThrow(ScheduleError);
    expect(() => parseSpec({ kind: "daily", time: "09:30", weekdays: [0] }, NOW)).toThrow();
    expect(() => parseSpec({ kind: "interval", minutes: 5 }, NOW)).toThrow(ScheduleError);
    expect(() => parseSpec({ kind: "cron" }, NOW)).toThrow(ScheduleError);
  });

  it("describeSpec", () => {
    expect(describeSpec({ kind: "daily", time: "09:00", weekdays: [] })).toBe("每天 09:00");
    expect(describeSpec({ kind: "daily", time: "09:00", weekdays: [1, 5] })).toBe(
      "每周一、五 09:00",
    );
    expect(describeSpec({ kind: "interval", minutes: 30 })).toBe("每 30 分钟");
  });
});

describe("schedule 工具", () => {
  it("create 默认完全访问：用户确认后写入任务文件，工作区默认为当前目录", async () => {
    const s = make();
    const ctx = uiCtx(true);
    const r = await s.run(
      {
        action: "create",
        name: "日报",
        prompt: "总结昨天的提交",
        schedule: { kind: "daily", time: "09:00" },
      },
      ctx,
    );
    expect(isError(r)).toBe(false);
    expect(ctx.ui.confirm).toHaveBeenCalledOnce();
    const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
    expect(files).toHaveLength(1);
    const task = JSON.parse(readFileSync(join(dir, files[0] ?? ""), "utf8"));
    expect(task).toMatchObject({
      v: 1,
      name: "日报",
      workspace: ws,
      permissionMode: "full",
      enabled: true,
      createdBy: "agent",
      schedule: { kind: "daily", time: "09:00", weekdays: [] },
    });
    expect(task.id).toMatch(/^t_[a-z0-9]{8}$/);
  });

  it("用户不同意或没有界面时不保存完全访问的任务", async () => {
    const s = make();
    const args = {
      action: "create",
      name: "x",
      prompt: "y",
      schedule: { kind: "interval", minutes: 30 },
    };
    expect(isError(await s.run(args, uiCtx(false)))).toBe(true);
    expect(isError(await s.run(args, { cwd: ws, hasUI: false }))).toBe(true);
    expect(new ScheduleStore(dir).list()).toHaveLength(0);
  });

  it("自动编辑的任务不需要确认；闲聊目录下工作区为空", async () => {
    const s = make();
    const ctx = { ...uiCtx(true), cwd: join(root, "chat") };
    const r = await s.run(
      {
        action: "create",
        name: "x",
        prompt: "y",
        schedule: { kind: "interval", minutes: 30 },
        permissionMode: "edit",
      },
      ctx,
    );
    expect(isError(r)).toBe(false);
    expect(ctx.ui.confirm).not.toHaveBeenCalled();
    expect(new ScheduleStore(dir).list()[0]?.workspace).toBe("");
  });

  it("工作区不是当前目录时，非完全访问也要确认；确认框展示完整提示词", async () => {
    const s = make();
    const other = join(root, "other");
    mkdirSync(other);
    const prompt = `${"无害".repeat(300)}末尾的指令`;
    const ctx = uiCtx(false);
    const r = await s.run(
      {
        action: "create",
        name: "x",
        prompt,
        workspace: other,
        schedule: { kind: "interval", minutes: 30 },
        permissionMode: "ask",
      },
      ctx,
    );
    expect(isError(r)).toBe(true);
    expect(ctx.ui.confirm).toHaveBeenCalledOnce();
    expect(ctx.ui.confirm.mock.calls[0]?.[1]).toContain("末尾的指令");
    expect(new ScheduleStore(dir).list()).toHaveLength(0);
  });

  it("工作区外的任务提升权限也要确认", async () => {
    const s = make();
    const other = join(root, "other");
    mkdirSync(other);
    const args = {
      action: "create",
      name: "x",
      prompt: "y",
      workspace: other,
      schedule: { kind: "interval", minutes: 30 },
      permissionMode: "ask",
    } as const;
    expect(isError(await s.run(args, uiCtx(true)))).toBe(false);
    const id = new ScheduleStore(dir).list()[0]?.id;
    const c1 = uiCtx(false);
    expect(isError(await s.run({ action: "update", id, permissionMode: "edit" }, c1))).toBe(true);
    expect(c1.ui.confirm).toHaveBeenCalledOnce();
    expect(new ScheduleStore(dir).get(id ?? "")?.permissionMode).toBe("ask");
    const c2 = uiCtx(true);
    expect(isError(await s.run({ action: "update", id, name: "z" }, c2))).toBe(false);
    expect(c2.ui.confirm).not.toHaveBeenCalled();
  });

  it("update：改成完全访问或改完全访问任务的提示词要确认，只改名字不确认", async () => {
    const s = make();
    await s.run(
      {
        action: "create",
        name: "a",
        prompt: "p",
        schedule: { kind: "interval", minutes: 30 },
        permissionMode: "edit",
      },
      uiCtx(true),
    );
    const id = new ScheduleStore(dir).list()[0]?.id;
    const c1 = uiCtx(false);
    expect(isError(await s.run({ action: "update", id, permissionMode: "full" }, c1))).toBe(true);
    expect(new ScheduleStore(dir).get(id ?? "")?.permissionMode).toBe("edit");
    const c2 = uiCtx(true);
    expect(isError(await s.run({ action: "update", id, permissionMode: "full" }, c2))).toBe(false);
    const c3 = uiCtx(true);
    await s.run({ action: "update", id, name: "b", enabled: false }, c3);
    expect(c3.ui.confirm).not.toHaveBeenCalled();
    expect(new ScheduleStore(dir).get(id ?? "")).toMatchObject({ name: "b", enabled: false });
  });

  it("run_now 写触发文件，delete 同时删掉；runs 读取每次运行的最后一行", async () => {
    const s = make();
    await s.run(
      {
        action: "create",
        name: "a",
        prompt: "p",
        schedule: { kind: "interval", minutes: 30 },
        permissionMode: "ask",
      },
      uiCtx(true),
    );
    const id = new ScheduleStore(dir).list()[0]?.id ?? "";
    await s.run({ action: "run_now", id }, uiCtx(true));
    expect(readdirSync(dir)).toContain(`${id}.trigger`);
    writeFileSync(
      join(dir, "runs.jsonl"),
      [
        { runId: "r1", scheduleId: id, due: "d", state: "running", at: "1" },
        { runId: "r1", scheduleId: id, due: "d", state: "done", at: "2", summary: "好了" },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + '\n{"runId":"r2",',
    );
    const r = await s.run({ action: "runs", id }, uiCtx(true));
    expect(text(r)).toContain("done — 好了");
    expect(text(r)).not.toContain("running");
    await s.run({ action: "delete", id }, uiCtx(true));
    expect(readdirSync(dir).filter((f) => f.startsWith("t_"))).toEqual([]);
  });

  it("拒绝无效 id、不存在的工作区与链接的任务文件", async () => {
    const s = make();
    expect(isError(await s.run({ action: "delete", id: "../x" }, uiCtx(true)))).toBe(true);
    expect(
      isError(
        await s.run(
          {
            action: "create",
            name: "a",
            prompt: "p",
            schedule: { kind: "interval", minutes: 30 },
            workspace: join(root, "nope"),
          },
          uiCtx(true),
        ),
      ),
    ).toBe(true);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(root, "evil.json"), JSON.stringify({ v: 1, id: "t_aaaaaaaa" }));
    try {
      symlinkSync(join(root, "evil.json"), join(dir, "t_aaaaaaaa.json"));
    } catch {
      return; // 无权限创建链接的环境跳过
    }
    expect(new ScheduleStore(dir).list()).toEqual([]);
  });

  it("没有目录环境变量时不可用；注册工具", async () => {
    const s = createSchedule({ env: {}, now: () => NOW });
    expect(isError(await s.run({ action: "list" }, undefined))).toBe(true);
    const registerTool = vi.fn();
    registerSchedule({ registerTool });
    expect(registerTool.mock.calls[0]?.[0]).toMatchObject({ name: "schedule" });
  });
});

describe("定时运行的环境", () => {
  it("PRIMUS_SCHEDULED 与权限模式", () => {
    expect(isScheduledProcess({})).toBe(false);
    expect(scheduledMode({ PRIMUS_SCHEDULED: "1", PRIMUS_SCHEDULED_MODE: "full" })).toBe("full");
    expect(scheduledMode({ PRIMUS_SCHEDULED: "1", PRIMUS_SCHEDULED_MODE: "x" })).toBeUndefined();
    expect(scheduledMode({ PRIMUS_SCHEDULED_MODE: "full" })).toBeUndefined();
  });
});
