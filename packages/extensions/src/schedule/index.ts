// primus-schedule：定时任务工具（ADR 0030）。AI 在对话里查看、创建、修改、删除定时任务，立即运行一次，查看执行情况。
//
// - 任务文件在 `PRIMUS_SCHEDULES_DIR`（薄壳传入的 `users/<SID>/app/schedules`），格式与校验见 store.ts；
//   计时与执行全在薄壳（scheduler.rs），这里不计时。
// - 新建或改成「完全访问」的任务、修改完全访问任务的提示词 / 工作区时，先用 ctx.ui.confirm 请用户确认
//   （到点后无人值守、不再询问），与对话本身的权限模式无关；没有界面时拒绝。
// - 定时运行的会话（PRIMUS_SCHEDULED=1）与子 Agent 不注册本模块（src/index.ts），任务不能自己生出任务。

import {
  SCHEDULE_TOOL,
  SCHEDULES_DIR_ENV,
  type SchedulePermission,
  type ScheduleRun,
  type ScheduleTask,
} from "@primus/protocol";
import { isChatDir } from "../memory/store.ts";
import {
  checkModel,
  checkName,
  checkPermission,
  checkPrompt,
  checkWorkspace,
  MAX_TASKS,
  newId,
  parseSpec,
  ScheduleError,
  ScheduleStore,
} from "./store.ts";

const TEXT = {
  description: [
    "管理定时任务：到点后在指定工作区自动开一个新会话、发送 prompt、无人值守跑完，结果进会话列表并通知用户。",
    "用户要求「每天 / 每周 / 每隔多久 / 某个时间」自动做某事时使用。",
    "prompt 要写成可以独立执行的完整指令（新会话看不到当前对话）。",
    "运行时不能向用户提问，需要确认的操作会被拒绝。应用须在运行（可在托盘中）才会执行。",
  ].join(""),
  snippet: "创建和管理定时任务",
  confirmTitle: "允许这个定时任务以「完全访问」运行？",
  confirmOutsideTitle: "允许这个定时任务在其他工作区运行？",
  unavailable: "定时任务不可用（缺少数据目录）",
  noUi: "需要用户确认，但当前没有可以确认的界面",
  declined: "用户没有同意，任务未保存",
} as const;

const SPEC_SCHEMA = {
  type: "object",
  description:
    "运行计划。once：{kind, at（ISO 时间，含时区）}；daily：{kind, time（HH:MM 本地时间）, weekdays（1 周一…7 周日，空为每天）}；interval：{kind, minutes（≥15）}",
  properties: {
    kind: { type: "string", enum: ["once", "daily", "interval"] },
    at: { type: "string" },
    time: { type: "string" },
    weekdays: { type: "array", items: { type: "integer", minimum: 1, maximum: 7 } },
    minutes: { type: "integer", minimum: 15 },
  },
  required: ["kind"],
} as const;

export const SCHEDULE_PARAMETERS = {
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: ["list", "create", "update", "delete", "run_now", "runs"],
      description: "操作",
    },
    id: {
      type: "string",
      description: "任务 id（t_ 开头）；update / delete / run_now 必填，runs 可选",
    },
    name: { type: "string", description: "任务名称（create 必填）" },
    prompt: { type: "string", description: "到点时发送的完整指令（create 必填）" },
    schedule: SPEC_SCHEMA,
    workspace: {
      type: "string",
      description: "工作区绝对路径；create 不填时用当前工作区，空字符串为闲聊目录",
    },
    permissionMode: {
      type: "string",
      enum: ["ask", "edit", "full"],
      description: "运行时的权限模式，默认 full（完全访问，需用户确认）",
    },
    model: { type: "string", description: "provider/modelId；不填用默认模型" },
    enabled: { type: "boolean", description: "是否启用（默认启用）" },
  },
  required: ["action"],
  additionalProperties: false,
} as const;

export interface ScheduleParams {
  action?: unknown;
  id?: unknown;
  name?: unknown;
  prompt?: unknown;
  schedule?: unknown;
  workspace?: unknown;
  permissionMode?: unknown;
  model?: unknown;
  enabled?: unknown;
}

export interface ScheduleCtx {
  cwd?: string;
  hasUI?: boolean;
  ui?: {
    confirm?: (title: string, message: string, opts?: { signal?: AbortSignal }) => Promise<boolean>;
  };
  signal?: AbortSignal;
}

interface ToolResult {
  content: { type: "text"; text: string }[];
  details: unknown;
  isError?: boolean;
}

const ok = (text: string, details: unknown = {}): ToolResult => ({
  content: [{ type: "text", text }],
  details,
});
const fail = (error: string): ToolResult => ({
  content: [{ type: "text", text: `[failed] ${error}` }],
  details: { error },
  isError: true,
});

const WEEK = ["一", "二", "三", "四", "五", "六", "日"];

/** 计划的中文描述（工具结果与确认框用） */
export function describeSpec(spec: ScheduleTask["schedule"]): string {
  switch (spec.kind) {
    case "once":
      return `单次 ${spec.at}`;
    case "daily":
      return spec.weekdays.length === 0
        ? `每天 ${spec.time}`
        : `每周${spec.weekdays.map((d) => WEEK[d - 1]).join("、")} ${spec.time}`;
    case "interval":
      return `每 ${spec.minutes} 分钟`;
  }
}

const describeTask = (t: ScheduleTask, last?: ScheduleRun): string =>
  [
    `- ${t.id} 「${t.name}」 ${describeSpec(t.schedule)}，${t.enabled ? "启用" : "停用"}，权限 ${t.permissionMode}`,
    `  工作区：${t.workspace || "（闲聊目录）"}`,
    last ? `  上次：${last.state} ${last.at}${last.summary ? ` — ${last.summary}` : ""}` : "",
  ]
    .filter(Boolean)
    .join("\n");

export interface ScheduleDeps {
  env: Record<string, string | undefined>;
  now: () => Date;
}

export function createSchedule(deps: ScheduleDeps = { env: process.env, now: () => new Date() }) {
  const storeOf = (): ScheduleStore | undefined => {
    const dir = deps.env[SCHEDULES_DIR_ENV];
    return dir ? new ScheduleStore(dir) : undefined;
  };

  const MODE_TEXT: Record<SchedulePermission, string> = {
    full: "到点后无人值守运行，可直接修改文件、执行命令、联网，不会再询问。",
    edit: "到点后无人值守运行，可读写该工作区内的文件、联网，需要询问的操作会被拒绝。",
    ask: "到点后无人值守运行，可读取该工作区内的文件、联网，需要询问的操作会被拒绝。",
  };

  /** 请用户确认：完全访问，或工作区不是当前会话的目录。确认框展示完整提示词（按完整内容执行）。 */
  async function confirmTask(
    task: ScheduleTask,
    ctx: ScheduleCtx | undefined,
  ): Promise<string | undefined> {
    if (!ctx?.hasUI || !ctx.ui?.confirm) return TEXT.noUi;
    const message = [
      `「${task.name}」${describeSpec(task.schedule)}`,
      `工作区：${task.workspace || "闲聊目录"}`,
      MODE_TEXT[task.permissionMode],
      "",
      task.prompt,
    ].join("\n");
    const title = task.permissionMode === "full" ? TEXT.confirmTitle : TEXT.confirmOutsideTitle;
    const yes = await ctx.ui.confirm(title, message, { signal: ctx.signal });
    return yes ? undefined : TEXT.declined;
  }

  /** 单次任务的时间已过（用户确认得太久） */
  const expired = (task: ScheduleTask): boolean =>
    task.schedule.kind === "once" && new Date(task.schedule.at).getTime() <= deps.now().getTime();

  async function run(params: ScheduleParams, ctx: ScheduleCtx | undefined): Promise<ToolResult> {
    const store = storeOf();
    if (!store) return fail(TEXT.unavailable);
    const id = typeof params.id === "string" ? params.id : undefined;
    try {
      switch (params.action) {
        case "list": {
          const tasks = store.list();
          if (tasks.length === 0) return ok("还没有定时任务");
          const runs = store.runs(undefined, 500);
          return ok(
            tasks
              .map((t) =>
                describeTask(
                  t,
                  runs.find((r) => r.scheduleId === t.id),
                ),
              )
              .join("\n"),
            { tasks },
          );
        }
        case "create": {
          if (store.list().length >= MAX_TASKS) return fail(`定时任务最多 ${MAX_TASKS} 个`);
          const now = deps.now();
          const cwd = ctx?.cwd ?? "";
          const defaultWs = cwd && !isChatDir(cwd, deps.env) ? cwd : "";
          const task: ScheduleTask = {
            v: 1,
            id: newId(),
            name: checkName(params.name),
            prompt: checkPrompt(params.prompt),
            workspace: checkWorkspace(
              params.workspace === undefined ? defaultWs : params.workspace,
            ),
            schedule: parseSpec(params.schedule, now),
            permissionMode: checkPermission(params.permissionMode),
            model: checkModel(params.model),
            enabled: params.enabled !== false,
            createdBy: "agent",
            createdAt: now.toISOString(),
            updatedAt: now.toISOString(),
          };
          // 工作区不是当前会话目录时也要确认：否则可绕过交互会话里对工作区外读写的询问
          const outside = task.workspace !== "" && task.workspace !== cwd;
          if (task.permissionMode === "full" || outside) {
            const refused = await confirmTask(task, ctx);
            if (refused) return fail(refused);
            if (expired(task)) return fail("单次任务的时间在确认期间已经过去");
          }
          store.save(task);
          return ok(`已创建定时任务：\n${describeTask(task)}`, { task });
        }
        case "update": {
          const old = id ? store.get(id) : undefined;
          if (!old) return fail(`找不到定时任务 ${id ?? "（缺少 id）"}`);
          const now = deps.now();
          const task: ScheduleTask = {
            ...old,
            name: params.name === undefined ? old.name : checkName(params.name),
            prompt: params.prompt === undefined ? old.prompt : checkPrompt(params.prompt),
            workspace:
              params.workspace === undefined ? old.workspace : checkWorkspace(params.workspace),
            schedule:
              params.schedule === undefined ? old.schedule : parseSpec(params.schedule, now),
            permissionMode:
              params.permissionMode === undefined
                ? old.permissionMode
                : checkPermission(params.permissionMode),
            model: params.model === undefined ? old.model : checkModel(params.model),
            enabled: typeof params.enabled === "boolean" ? params.enabled : old.enabled,
            updatedAt: now.toISOString(),
          };
          const cwd = ctx?.cwd ?? "";
          const risky =
            (task.permissionMode === "full" &&
              (old.permissionMode !== "full" ||
                task.prompt !== old.prompt ||
                task.workspace !== old.workspace)) ||
            // 在当前会话目录之外的任务：改工作区、提示词或权限都要确认（确认框按新权限说明）
            (task.workspace !== "" &&
              task.workspace !== cwd &&
              (task.workspace !== old.workspace ||
                task.prompt !== old.prompt ||
                task.permissionMode !== old.permissionMode));
          if (risky) {
            const refused = await confirmTask(task, ctx);
            if (refused) return fail(refused);
            if (expired(task)) return fail("单次任务的时间在确认期间已经过去");
          }
          // 读出之后任务可能已在别处（设置页、确认期间）被修改、停用或删除：不覆盖
          if (!store.saveIf(task, old)) return fail("任务刚在别处被修改或删除，请重新查看后再改");
          return ok(`已更新定时任务：\n${describeTask(task)}`, { task });
        }
        case "delete": {
          if (!id || !store.delete(id)) return fail(`找不到定时任务 ${id ?? "（缺少 id）"}`);
          return ok(`已删除定时任务 ${id}`);
        }
        case "run_now": {
          const task = id ? store.get(id) : undefined;
          if (!task) return fail(`找不到定时任务 ${id ?? "（缺少 id）"}`);
          store.trigger(task.id);
          return ok(`已请求立即运行「${task.name}」，结果会出现在会话列表中`);
        }
        case "runs": {
          const runs = store.runs(id, 10);
          if (runs.length === 0) return ok("还没有运行记录");
          return ok(
            runs
              .map(
                (r) => `- ${r.scheduleId} ${r.due} ${r.state}${r.summary ? ` — ${r.summary}` : ""}`,
              )
              .join("\n"),
            { runs },
          );
        }
        default:
          return fail("action 只能是 list、create、update、delete、run_now 或 runs");
      }
    } catch (e) {
      if (e instanceof ScheduleError) return fail(e.message);
      return fail(`定时任务操作失败：${(e as Error)?.message ?? e}`);
    }
  }

  return { run };
}

interface ScheduleApi {
  registerTool?: (tool: {
    name: string;
    label: string;
    description: string;
    promptSnippet?: string;
    parameters: unknown;
    annotations?: { readOnlyHint?: boolean; openWorldHint?: boolean };
    execute: (
      toolCallId: string,
      params: ScheduleParams,
      signal: AbortSignal | undefined,
      onUpdate: unknown,
      ctx: ScheduleCtx,
    ) => Promise<unknown>;
  }) => void;
}

export function registerSchedule(pi: unknown, deps?: ScheduleDeps): void {
  const api = pi as ScheduleApi | undefined;
  if (typeof api?.registerTool !== "function") return;
  const s = createSchedule(deps);
  api.registerTool({
    name: SCHEDULE_TOOL,
    label: "定时任务",
    description: TEXT.description,
    promptSnippet: TEXT.snippet,
    parameters: SCHEDULE_PARAMETERS,
    // 只写 App 自己的定时任务目录；完全访问的任务另由工具内确认
    annotations: { readOnlyHint: false, openWorldHint: false },
    execute: (_id, params, signal, _onUpdate, ctx) =>
      s.run(params ?? {}, ctx ? { ...ctx, signal: signal ?? ctx.signal } : undefined),
  });
}

export default function schedule(pi: unknown): void {
  registerSchedule(pi);
}
