// primus-plan：计划模式与待办（技术方案第 14.2、14.3 节）。
//
// 状态：off → planning（只读）→ awaiting（plan_submit 阻塞等审批）→ executing（按待办执行）→ off。
// - 只读约束由 primus-guard 执行（见 gate.ts）；工具列表全程不变（不用 setActiveTools，保护提示缓存）。
// - 提示：before_agent_start 注入隐藏消息。进入后第一个用户回合注入全文，之后每满 5 个用户回合一次，
//   5 次中第 1 次全文、其余一行；压缩、恢复会话、计划被打回后下一次强制全文；退出后注入一次“已退出”。
//   Core 自己发起的回合（messageType 不是 user）不注入、不改变模式。
// - plan_submit：结构化计划，推 primus:plan 给前端，阻塞到 `/primus-plan approve|revise`、关闭计划模式或用户停止。
// - todo：完整清单整体替换，推 primus:todo；计划中不可用；批准计划时按步骤预填。
// - ask_user：选择题。推 primus:ask 给前端显示提问卡片（选项 + 最后一行自己写想法），阻塞到
//   `/primus-plan answer <JSON>` 或用户停止；没有 setWidget 的界面退回逐题 select / input 对话框。
// - 状态经 appendEntry("primus-plan") 持久化，session_start 时恢复；计划 Markdown 写到 <Core 目录>/plans/。

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ASK_USER_TOOL,
  ASK_WIDGET,
  type AskAnswer,
  type AskAnswerArgs,
  type AskQuestion,
  normalizeTodoItems,
  PLAN_COMMAND,
  PLAN_SUBMIT_TOOL,
  PLAN_WIDGET,
  type PlanApproveArgs,
  type PlanApprovePermission,
  type PlanData,
  type PlanDoc,
  type PlanPhase,
  type PlanReviseArgs,
  type PlanStatus,
  type PlanSubmitDetails,
  planToMarkdown,
  TODO_TOOL,
  TODO_WIDGET,
  type TodoItem,
} from "@primus/protocol";
import { type PlanGate, planGate } from "./gate.ts";
import {
  REMINDER_EXIT,
  REMINDER_FULL,
  REMINDER_REENTRY,
  REMINDER_SPARSE,
  reminderExecuting,
  TEXT,
} from "./prompts.ts";

/** 两次提醒之间的用户回合数；每这么多次提醒里第一次是全文（与 Claude Code 的节奏一致） */
export const TURNS_BETWEEN_REMINDERS = 5;
export const FULL_REMINDER_EVERY = 5;
/** 执行计划时，连续这么多个模型回合没有调用 todo 就提醒一次更新进度 */
export const TURNS_BETWEEN_TODO_REMINDERS = 3;
export const ENTRY_TYPE = "primus-plan";
export const CONTEXT_TYPE = "primus-plan-context";
/** 计划渲染成 Markdown 后的上限（字符） */
const MAX_PLAN_CHARS = 60_000;
const MAX_STEPS = 12;

export interface PlanSnapshot {
  phase: PlanPhase;
  id?: string;
  status?: PlanStatus;
  plan?: PlanDoc;
  path?: string;
}

export interface PersistedPlan {
  v: 1;
  phase: PlanPhase;
  /** 已提交过几次计划（计划 ID 为 p1、p2…） */
  count: number;
  id?: string;
  status?: PlanStatus;
  plan?: PlanDoc;
  path?: string;
  /** 进入 awaiting 前的状态快照：取消审批或恢复会话时据此还原（旧记录无此字段时回退到 planning） */
  beforeAwaiting?: PlanSnapshot;
  todos: TodoItem[];
  /** 本次计划期内已注入的提醒次数 */
  reminders: number;
  /** 距上一次提醒的用户回合数 */
  turnsSince: number;
  /** 下一次提醒强制用全文 */
  forceFull: boolean;
  /** 下一个用户回合注入“已退出计划模式” */
  exitNotice: boolean;
  /** 本会话之前退出过计划模式（再次进入时注入“重新进入”提示） */
  exitedOnce: boolean;
}

export const initialPlanState = (): PersistedPlan => ({
  v: 1,
  phase: "off",
  count: 0,
  todos: [],
  reminders: 0,
  turnsSince: 0,
  forceFull: false,
  exitNotice: false,
  exitedOnce: false,
});

type Decision =
  | { kind: "approve"; plan?: PlanDoc; permission: PlanApprovePermission }
  | { kind: "revise"; feedback: string }
  | { kind: "cancel" };

// ---------- 扩展 API 中用到的部分（类型不从上游包导入，见 AGENTS.md 第 2.2 节） ----------

interface Ui {
  select?: (
    title: string,
    options: string[],
    opts?: { signal?: AbortSignal },
  ) => Promise<string | undefined>;
  input?: (
    title: string,
    placeholder?: string,
    opts?: { signal?: AbortSignal },
  ) => Promise<string | undefined>;
  setWidget?: (key: string, lines: string[] | undefined) => void;
  notify?: (message: string, type?: "info" | "warning" | "error") => void;
}
export interface PlanContext {
  hasUI?: boolean;
  cwd?: string;
  ui?: Ui;
  sessionManager?: {
    getSessionId?: () => string;
    getBranch?: () => { type: string; customType?: string; data?: unknown }[];
    getEntries?: () => { type: string; customType?: string; data?: unknown }[];
  };
}
interface ToolResult {
  content: { type: "text"; text: string }[];
  details?: unknown;
  isError?: boolean;
  terminate?: boolean;
}
interface ToolDef {
  name: string;
  label: string;
  description: string;
  promptSnippet?: string;
  promptGuidelines?: string[];
  parameters: unknown;
  annotations?: { readOnlyHint?: boolean; openWorldHint?: boolean };
  executionMode?: "sequential" | "parallel";
  execute: (
    toolCallId: string,
    params: never,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: PlanContext,
  ) => Promise<ToolResult>;
}
interface PlanApi {
  on: (event: string, handler: (event: never, ctx: PlanContext) => unknown) => void;
  registerCommand: (
    name: string,
    options: { description: string; handler: (args: string, ctx: PlanContext) => Promise<void> },
  ) => void;
  registerTool: (tool: ToolDef) => void;
  appendEntry?: (customType: string, data?: unknown) => void;
}

function isPlanApi(pi: unknown): pi is PlanApi {
  const p = pi as Partial<PlanApi> | null;
  return (
    typeof p?.on === "function" &&
    typeof p.registerCommand === "function" &&
    typeof p.registerTool === "function"
  );
}

// ---------- 参数（JSON Schema；Core 对非 TypeBox 的 schema 按 JSON Schema 校验） ----------

const str = (description: string) => ({ type: "string", description }) as const;
const strList = (description: string) =>
  ({ type: "array", items: { type: "string" }, description }) as const;
const P = TEXT.planSubmit.params;

export const PLAN_SUBMIT_PARAMETERS = {
  type: "object",
  properties: {
    title: str(P.title),
    summary: str(P.summary),
    steps: {
      type: "array",
      description: P.steps,
      items: {
        type: "object",
        properties: {
          id: str(P.stepId),
          title: str(P.stepTitle),
          detail: str(P.stepDetail),
          files: strList(P.stepFiles),
        },
        required: ["id", "title"],
      },
    },
    risks: strList(P.risks),
    verification: strList(P.verification),
    assumptions: strList(P.assumptions),
  },
  required: ["title", "summary", "steps", "verification"],
} as const;

const T = TEXT.todo.params;
export const TODO_PARAMETERS = {
  type: "object",
  properties: {
    items: {
      type: "array",
      description: T.items,
      items: {
        type: "object",
        properties: {
          id: str(T.id),
          text: str(T.text),
          status: {
            type: "string",
            enum: ["pending", "in_progress", "completed", "skipped"],
            description: T.status,
          },
        },
        required: ["id", "text", "status"],
      },
    },
  },
  required: ["items"],
} as const;

const A = TEXT.askUser.params;
export const ASK_USER_PARAMETERS = {
  type: "object",
  properties: {
    questions: {
      type: "array",
      description: A.questions,
      items: {
        type: "object",
        properties: {
          id: str(A.id),
          header: str(A.header),
          question: str(A.question),
          options: {
            type: "array",
            description: A.options,
            items: {
              type: "object",
              properties: { label: str(A.label), description: str(A.description) },
              required: ["label"],
            },
          },
        },
        required: ["id", "question", "options"],
      },
    },
  },
  required: ["questions"],
} as const;

// ---------- 校验 ----------

const cleanList = (v: unknown): string[] | undefined => {
  if (!Array.isArray(v)) return undefined;
  const out = v.filter((s): s is string => typeof s === "string" && s.trim() !== "");
  return out.length ? out.map((s) => s.trim()) : undefined;
};

/** 校验并规范化一份计划；不合法时返回原因 */
export function normalizePlan(raw: unknown): PlanDoc | string {
  const p = raw as Partial<PlanDoc> | null;
  if (!p || typeof p !== "object") return "计划不是对象";
  if (typeof p.title !== "string" || !p.title.trim()) return "缺少标题 title";
  if (typeof p.summary !== "string" || !p.summary.trim()) return "缺少概述 summary";
  if (!Array.isArray(p.steps) || p.steps.length === 0) return "至少需要一个步骤 steps";
  if (p.steps.length > MAX_STEPS) return `步骤不能超过 ${MAX_STEPS} 个`;
  const steps: PlanDoc["steps"] = [];
  for (const [i, s] of p.steps.entries()) {
    if (!s || typeof s.title !== "string" || !s.title.trim()) return `第 ${i + 1} 步缺少 title`;
    const files = cleanList(s.files);
    steps.push({
      id: typeof s.id === "string" && s.id.trim() ? s.id.trim() : String(i + 1),
      title: s.title.trim(),
      ...(typeof s.detail === "string" && s.detail.trim() ? { detail: s.detail.trim() } : {}),
      ...(files ? { files } : {}),
    });
  }
  const verification = cleanList(p.verification);
  if (!verification) return "缺少验证方式 verification";
  const risks = cleanList(p.risks);
  const assumptions = cleanList(p.assumptions);
  const plan: PlanDoc = {
    title: p.title.trim(),
    summary: p.summary.trim(),
    steps,
    verification,
    ...(risks ? { risks } : {}),
    ...(assumptions ? { assumptions } : {}),
  };
  if (planToMarkdown(plan).length > MAX_PLAN_CHARS) return `计划太长（超过 ${MAX_PLAN_CHARS} 字）`;
  return plan;
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function parseJson<T>(text: string): T | undefined {
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}

// ---------- 扩展 ----------

export interface PlanEnv {
  gate: PlanGate;
  /** 计划文件目录；缺省为 PRIMUS_CODING_AGENT_DIR/plans，没有时不写文件 */
  plansDir?: string | null;
  writeFile?: (path: string, text: string) => void;
}

const defaultWrite = (path: string, text: string) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text, "utf8");
};

export function createPlan(env: Partial<PlanEnv> = {}) {
  const gate = env.gate ?? planGate;
  const plansDir =
    env.plansDir === undefined
      ? process.env.PRIMUS_CODING_AGENT_DIR
        ? join(process.env.PRIMUS_CODING_AGENT_DIR, "plans")
        : null
      : env.plansDir;
  const write = env.writeFile ?? defaultWrite;
  let state = initialPlanState();
  /** 等待审批的计划：id → 兑现函数 */
  const pending = new Map<string, (d: Decision) => void>();
  let epoch = 0;
  /** 等待回答的 ask_user：id → 兑现函数（undefined 表示用户关闭了提问） */
  const pendingAsk = new Map<string, (a: Record<string, AskAnswer> | undefined) => void>();
  /** 逐题 select 界面的提问：撤销时中止对话框 */
  const askAborts = new Set<AbortController>();
  let askCount = 0;
  /** 执行计划时：距上次调用 todo（或上次提醒）的模型回合数；这一轮已调用过 todo；这一轮结束前已提醒过 */
  let turnsWithoutTodo = 0;
  let todoThisRun = false;
  let settleNudged = false;
  /** 上次调用 todo 之后又做过事（有非 todo 的工具调用）：准备结束时据此判断待办是否落后 */
  let workSinceTodo = false;
  /**
   * 执行计划时，下一次提醒要带上完整的已批准计划：压缩会把计划所在的工具结果总结掉，
   * 恢复会话后模型也只剩历史，此时把计划与进度重新放进上下文（Claude Code 压缩后同样重新附上计划文件与待办）
   */
  let execFull = false;
  const todoOpen = () =>
    state.phase === "executing" &&
    state.todos.some((i) => i.status === "pending" || i.status === "in_progress");
  const executingEntry = () => ({
    type: "custom_message" as const,
    customType: CONTEXT_TYPE,
    content: executingReminder(),
    display: false,
  });
  const todoReminder = (final: boolean) => ({
    type: "custom_message" as const,
    customType: CONTEXT_TYPE,
    content: TEXT.todo.reminder(state.todos, final),
    display: false,
  });
  let api: PlanApi | undefined;
  let lastCtx: PlanContext | undefined;

  const readOnlyPhase = (p: PlanPhase) => p === "planning" || p === "awaiting";
  const syncGate = () => {
    gate.readOnly = readOnlyPhase(state.phase);
  };

  function publish(ctx: PlanContext | undefined = lastCtx): void {
    const setWidget = ctx?.ui?.setWidget;
    if (!setWidget) return;
    const data: PlanData = {
      phase: state.phase,
      ...(state.id ? { id: state.id } : {}),
      ...(state.status ? { status: state.status } : {}),
      ...(state.plan ? { plan: state.plan } : {}),
      ...(state.path ? { path: state.path } : {}),
    };
    setWidget(PLAN_WIDGET, [JSON.stringify({ v: 1, type: "plan", data })]);
    setWidget(TODO_WIDGET, [JSON.stringify({ v: 1, type: "todo", data: { items: state.todos } })]);
  }

  function persist(): void {
    try {
      api?.appendEntry?.(ENTRY_TYPE, state);
    } catch {}
  }

  function commit(ctx?: PlanContext): void {
    syncGate();
    persist();
    publish(ctx);
  }

  function enter(): void {
    if (readOnlyPhase(state.phase)) return;
    state.phase = "planning";
    state.reminders = 0;
    state.turnsSince = 0;
    state.forceFull = true;
    state.exitNotice = false;
  }

  function leave(): void {
    if (state.phase === "off") return;
    const wasPlanning = readOnlyPhase(state.phase);
    state.phase = "off";
    if (wasPlanning) {
      state.exitNotice = true;
      state.exitedOnce = true;
    }
    // 等待中的审批按取消处理（工具返回，模型停下）
    for (const resolve of pending.values()) resolve({ kind: "cancel" });
    pending.clear();
    if (state.status === "awaiting") state.status = "cancelled";
    delete state.beforeAwaiting;
    // 等待中的提问（规划或执行阶段）随计划模式一起作废：卡片收起，工具按未回答返回（这一轮结束）
    cancelAsks();
  }

  /** 审批取消或会话恢复中断的 awaiting 时，按提交前快照还原状态 */
  function restoreBeforeAwaiting(snap: PlanSnapshot | undefined): void {
    delete state.beforeAwaiting;
    if (!snap) {
      state.phase = "planning";
      state.status = "cancelled";
      return;
    }
    if (snap.phase === "executing") {
      state.phase = "executing";
      state.id = snap.id;
      state.status = snap.status;
      state.plan = snap.plan;
      state.path = snap.path;
      return;
    }
    state.phase = snap.phase === "off" ? "off" : "planning";
    state.status = "cancelled";
  }

  /** 撤销所有等待中的 ask_user：提问卡片与逐题 select 两种界面都结束 */
  function cancelAsks(): void {
    for (const resolve of pendingAsk.values()) resolve(undefined);
    pendingAsk.clear();
    for (const c of askAborts) c.abort();
    askAborts.clear();
  }

  /** 这一轮要注入的提示（只在用户发起的回合调用） */
  function reminderFor(): string | undefined {
    if (readOnlyPhase(state.phase)) {
      const parts: string[] = [];
      if (state.reminders === 0 && state.exitedOnce && state.plan) parts.push(REMINDER_REENTRY);
      let inject = state.forceFull || state.reminders === 0;
      if (!inject) {
        state.turnsSince++;
        inject = state.turnsSince >= TURNS_BETWEEN_REMINDERS;
      }
      if (!inject) return undefined;
      const full = state.forceFull || state.reminders % FULL_REMINDER_EVERY === 0;
      state.reminders++;
      state.turnsSince = 0;
      state.forceFull = false;
      parts.push(full ? REMINDER_FULL : REMINDER_SPARSE);
      return parts.join("\n\n");
    }
    if (state.exitNotice) {
      state.exitNotice = false;
      return REMINDER_EXIT;
    }
    if (todoOpen()) return executingReminder();
    return undefined;
  }

  /** 执行计划期间的提醒：当前待办；压缩、恢复后第一次附上完整计划 */
  function executingReminder(): string {
    const full = execFull && state.plan ? planToMarkdown(state.plan) : undefined;
    execFull = false;
    return reminderExecuting(state.todos, full);
  }

  function restore(ctx: PlanContext): void {
    // 会话代次：上一会话里等待中的审批在这里兑现为取消，其后续代码看到代次变化就不再碰新会话的状态
    epoch++;
    for (const resolve of pending.values()) resolve({ kind: "cancel" });
    pending.clear();
    const sm = ctx.sessionManager;
    const entries = sm?.getBranch?.() ?? sm?.getEntries?.() ?? [];
    let saved: PersistedPlan | undefined;
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i];
      if (e?.type === "custom" && e.customType === ENTRY_TYPE) {
        saved = e.data as PersistedPlan;
        break;
      }
    }
    state = initialPlanState();
    if (saved && saved.v === 1) {
      state = {
        ...state,
        ...saved,
        todos: normalizeTodoItems(saved.todos),
      };
      // 恢复时审批已断开：按提交前快照还原（旧记录无快照时降回计划中，下一次全文提醒）
      if (state.phase === "awaiting") restoreBeforeAwaiting(state.beforeAwaiting);
      if (readOnlyPhase(state.phase)) state.forceFull = true;
    }
    execFull = state.phase === "executing";
  }

  function writePlanFile(ctx: PlanContext, id: string, plan: PlanDoc): string | undefined {
    if (!plansDir) return undefined;
    const session = ctx.sessionManager?.getSessionId?.() ?? "session";
    const path = join(plansDir, `${session.replace(/[^\w.-]/g, "_")}-${id}.md`);
    try {
      write(path, planToMarkdown(plan));
      return path;
    } catch {
      return undefined;
    }
  }

  function seedTodos(plan: PlanDoc): void {
    state.todos = plan.steps.map((s, i) => ({
      id: s.id,
      text: s.title,
      status: i === 0 ? "in_progress" : "pending",
    }));
  }

  const result = (text: string, details?: unknown, extra: Partial<ToolResult> = {}) => ({
    content: [{ type: "text" as const, text }],
    ...(details === undefined ? {} : { details }),
    ...extra,
  });

  async function submit(
    params: unknown,
    signal: AbortSignal | undefined,
    ctx: PlanContext,
  ): Promise<ToolResult> {
    lastCtx = ctx;
    const t = TEXT.planSubmit;
    if (state.phase === "awaiting") {
      const details: PlanSubmitDetails = { id: state.id ?? "", status: "invalid" };
      return result(t.alreadyAwaiting, details, { isError: true });
    }
    const plan = normalizePlan(params);
    if (typeof plan === "string") {
      const details: PlanSubmitDetails = { id: "", status: "invalid" };
      return result(t.invalid(plan), details, { isError: true });
    }
    if (ctx.hasUI !== true || typeof ctx.ui?.setWidget !== "function") {
      const details: PlanSubmitDetails = { id: "", status: "no_ui", plan };
      return result(t.noUi, details, { isError: true });
    }
    const before: PlanSnapshot = {
      phase: state.phase,
      ...(state.id !== undefined ? { id: state.id } : {}),
      ...(state.status !== undefined ? { status: state.status } : {}),
      ...(state.plan !== undefined ? { plan: state.plan } : {}),
      ...(state.path !== undefined ? { path: state.path } : {}),
    };
    if (before.phase !== "planning") {
      state.reminders = 0;
      state.turnsSince = 0;
      state.forceFull = false;
      state.exitNotice = false;
    }
    state.beforeAwaiting = before;
    state.count++;
    const id = `p${state.count}`;
    state.id = id;
    state.plan = plan;
    state.status = "awaiting";
    state.phase = "awaiting";
    state.path = writePlanFile(ctx, id, plan);
    commit(ctx);

    const myEpoch = epoch;
    const decision = await new Promise<Decision>((resolve) => {
      pending.set(id, resolve);
      if (signal?.aborted) resolve({ kind: "cancel" });
      signal?.addEventListener("abort", () => resolve({ kind: "cancel" }), { once: true });
    });
    pending.delete(id);
    // 等待期间会话已重新开始：状态属于新会话，不能改也不能持久化
    if (myEpoch !== epoch) {
      const details: PlanSubmitDetails = { id, status: "cancelled", plan };
      return result(t.cancelled(false), details, { isError: true, terminate: true });
    }

    if (decision.kind === "approve") {
      delete state.beforeAwaiting;
      const edited = decision.plan !== undefined && !sameJson(decision.plan, plan);
      const final = edited && decision.plan ? decision.plan : plan;
      if (edited) state.path = writePlanFile(ctx, id, final) ?? state.path;
      state.plan = final;
      state.status = "approved";
      state.phase = "executing";
      state.exitedOnce = true;
      seedTodos(final);
      // 工具结果本身就带完整计划
      execFull = false;
      commit(ctx);
      const details: PlanSubmitDetails = {
        id,
        status: "approved",
        plan: final,
        ...(edited ? { edited: true } : {}),
        ...(state.path ? { path: state.path } : {}),
      };
      return result(t.approved(edited, planToMarkdown(final)), details);
    }
    if (decision.kind === "revise") {
      delete state.beforeAwaiting;
      // 用户关闭计划模式与打回同时发生时，以关闭为准
      if (state.phase === "awaiting") state.phase = "planning";
      state.status = "revising";
      state.forceFull = true;
      commit(ctx);
      const details: PlanSubmitDetails = {
        id,
        status: "revising",
        plan,
        feedback: decision.feedback,
      };
      return result(t.revise(decision.feedback), details, { isError: true });
    }
    if (state.phase === "awaiting") restoreBeforeAwaiting(state.beforeAwaiting);
    else {
      delete state.beforeAwaiting;
      state.status = "cancelled";
    }
    commit(ctx);
    const details: PlanSubmitDetails = { id, status: "cancelled", plan };
    return result(t.cancelled(state.phase === "planning"), details, {
      isError: true,
      terminate: true,
    });
  }

  async function todo(params: unknown, ctx: PlanContext): Promise<ToolResult> {
    lastCtx = ctx;
    const t = TEXT.todo;
    if (readOnlyPhase(state.phase)) return result(t.inPlan, undefined, { isError: true });
    const items = normalizeTodoItems((params as { items?: unknown } | null)?.items);
    if (items.filter((i) => i.status === "in_progress").length > 1)
      return result(t.tooManyInProgress, undefined, { isError: true });
    state.todos = items;
    const finished =
      items.length > 0 && items.every((i) => i.status === "completed" || i.status === "skipped");
    if (finished && state.phase === "executing") state.phase = "off";
    commit(ctx);
    const done = items.filter((i) => i.status === "completed").length;
    return result(finished ? t.allDone : t.updated(done, items.length), { items });
  }

  /** 校验并规范化 ask_user 的问题；不合法时返回原因 */
  function normalizeQuestions(raw: unknown): AskQuestion[] | string {
    const t = TEXT.askUser;
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > 3)
      return t.invalid("需要 1–3 个问题");
    const out: AskQuestion[] = [];
    for (const [i, q] of raw.entries()) {
      const question = q as {
        id?: unknown;
        header?: unknown;
        question?: unknown;
        options?: unknown;
      };
      if (typeof question?.question !== "string" || !question.question.trim())
        return t.invalid(`第 ${i + 1} 题缺少 question`);
      const options = Array.isArray(question.options)
        ? question.options
            .map((o) => (o as { label?: unknown; description?: unknown } | null) ?? {})
            .filter(
              (o): o is { label: string; description?: unknown } =>
                typeof o.label === "string" && o.label.trim() !== "",
            )
            .map((o) => ({
              label: o.label.trim(),
              ...(typeof o.description === "string" && o.description.trim()
                ? { description: o.description.trim() }
                : {}),
            }))
        : [];
      if (options.length < 2 || options.length > 4)
        return t.invalid(`第 ${i + 1} 题需要 2–4 个选项`);
      const header = typeof question.header === "string" ? question.header.trim() : "";
      const id =
        typeof question.id === "string" && question.id.trim() ? question.id.trim() : `q${i + 1}`;
      // 回答按 id 收集：重复的 id 会让后一题的回答覆盖前一题
      if (out.some((o) => o.id === id))
        return t.invalid(`第 ${i + 1} 题的 id「${id}」与前面的题重复`);
      out.push({
        id,
        ...(header ? { header } : {}),
        question: question.question.trim(),
        options,
      });
    }
    return out;
  }

  async function askUser(
    params: unknown,
    signal: AbortSignal | undefined,
    ctx: PlanContext,
  ): Promise<ToolResult> {
    lastCtx = ctx;
    const t = TEXT.askUser;
    const questions = normalizeQuestions((params as { questions?: unknown } | null)?.questions);
    if (typeof questions === "string") return result(questions, undefined, { isError: true });
    if (ctx.hasUI !== true) return result(t.noUi, undefined, { isError: true });
    const setWidget = ctx.ui?.setWidget;
    if (typeof setWidget === "function") {
      askCount++;
      const id = `a${askCount}`;
      setWidget(ASK_WIDGET, [JSON.stringify({ v: 1, type: "ask", data: { id, questions } })]);
      const answers = await new Promise<Record<string, AskAnswer> | undefined>((resolve) => {
        pendingAsk.set(id, resolve);
        if (signal?.aborted) resolve(undefined);
        signal?.addEventListener("abort", () => resolve(undefined), { once: true });
      });
      pendingAsk.delete(id);
      setWidget(ASK_WIDGET, undefined);
      if (!answers)
        return result(t.unanswered, { answers: {} }, { isError: true, terminate: true });
      return result(JSON.stringify({ answers }), { answers });
    }
    // 没有提问卡片的界面：逐题 select，“其他”再弹输入框
    const select = ctx.ui?.select;
    if (typeof select !== "function") return result(t.noUi, undefined, { isError: true });
    const own = new AbortController();
    askAborts.add(own);
    if (signal?.aborted) own.abort();
    signal?.addEventListener("abort", () => own.abort(), { once: true });
    try {
      return await askBySelect(questions, own.signal, ctx, select);
    } finally {
      askAborts.delete(own);
    }
  }

  async function askBySelect(
    questions: Exclude<ReturnType<typeof normalizeQuestions>, string>,
    signal: AbortSignal,
    ctx: PlanContext,
    select: NonNullable<NonNullable<PlanContext["ui"]>["select"]>,
  ): Promise<ToolResult> {
    const t = TEXT.askUser;
    const answers: Record<string, AskAnswer> = {};
    for (const q of questions) {
      if (signal.aborted)
        return result(t.unanswered, { answers }, { isError: true, terminate: true });
      const labels = q.options.map((o) =>
        o.description ? `${o.label}：${o.description}` : o.label,
      );
      const title = q.header ? `${q.header}｜${q.question}` : q.question;
      const choice = await select(title, [...labels, t.other], { signal });
      if (choice === undefined)
        return result(t.unanswered, { answers }, { isError: true, terminate: true });
      if (choice === t.other) {
        const text = await ctx.ui?.input?.(title, t.otherPrompt, { signal });
        if (text === undefined || !text.trim())
          return result(t.unanswered, { answers }, { isError: true, terminate: true });
        answers[q.id] = { other: text.trim() };
      } else {
        answers[q.id] = { selected: q.options[labels.indexOf(choice)]?.label ?? choice };
      }
    }
    return result(JSON.stringify({ answers }), { answers });
  }

  /** `/primus-plan answer <JSON>`：兑现等待中的 ask_user（只收已知题目的合法回答） */
  function answer(args: AskAnswerArgs, ctx: PlanContext): void {
    const resolve = pendingAsk.get(args.id);
    if (!resolve) {
      ctx.ui?.notify?.(TEXT.command.noPendingAsk, "warning");
      return;
    }
    if (args.cancel === true) {
      resolve(undefined);
      return;
    }
    const answers: Record<string, AskAnswer> = {};
    for (const [qid, a] of Object.entries(args.answers ?? {})) {
      const v = a as { selected?: unknown; other?: unknown } | null;
      if (typeof v?.selected === "string" && v.selected.trim())
        answers[qid] = { selected: v.selected.trim() };
      else if (typeof v?.other === "string" && v.other.trim())
        answers[qid] = { other: v.other.trim() };
    }
    if (Object.keys(answers).length === 0) {
      ctx.ui?.notify?.(TEXT.command.badJson, "error");
      return;
    }
    resolve(answers);
  }

  async function command(args: string, ctx: PlanContext): Promise<void> {
    lastCtx = ctx;
    const text = args.trim();
    const space = text.indexOf(" ");
    const verb = (space < 0 ? text : text.slice(0, space)).toLowerCase();
    const rest = space < 0 ? "" : text.slice(space + 1).trim();
    const c = TEXT.command;
    switch (verb) {
      case "on":
        enter();
        commit(ctx);
        return;
      case "off":
        leave();
        commit(ctx);
        return;
      case "":
      case "status":
        publish(ctx);
        return;
      case "answer": {
        const parsed = parseJson<AskAnswerArgs>(rest);
        if (!parsed || typeof parsed.id !== "string") {
          ctx.ui?.notify?.(c.badJson, "error");
          return;
        }
        answer(parsed, ctx);
        return;
      }
      case "approve":
      case "revise": {
        const parsed = parseJson<PlanApproveArgs & PlanReviseArgs>(rest);
        if (!parsed || typeof parsed.id !== "string") {
          ctx.ui?.notify?.(c.badJson, "error");
          return;
        }
        const resolve = pending.get(parsed.id);
        if (!resolve) {
          ctx.ui?.notify?.(c.noPending, "warning");
          publish(ctx);
          return;
        }
        if (verb === "approve") {
          let edited: PlanDoc | undefined;
          if (parsed.plan !== undefined) {
            const plan = normalizePlan(parsed.plan);
            if (typeof plan === "string") {
              ctx.ui?.notify?.(TEXT.planSubmit.invalid(plan), "error");
              return;
            }
            edited = plan;
          }
          const permission: PlanApprovePermission =
            parsed.permission === "edit" || parsed.permission === "ask"
              ? parsed.permission
              : "keep";
          resolve({ kind: "approve", ...(edited ? { plan: edited } : {}), permission });
        } else {
          const feedback = typeof parsed.feedback === "string" ? parsed.feedback.trim() : "";
          if (!feedback) {
            ctx.ui?.notify?.(c.badJson, "error");
            return;
          }
          resolve({ kind: "revise", feedback });
        }
        return;
      }
      default:
        ctx.ui?.notify?.(c.unknown(text), "error");
    }
  }

  function register(pi: unknown): void {
    if (!isPlanApi(pi)) return;
    api = pi;
    pi.registerCommand(PLAN_COMMAND, { description: TEXT.command.description, handler: command });

    const ps = TEXT.planSubmit;
    pi.registerTool({
      name: PLAN_SUBMIT_TOOL,
      label: ps.label,
      description: ps.description,
      promptSnippet: ps.snippet,
      parameters: PLAN_SUBMIT_PARAMETERS,
      annotations: { readOnlyHint: true, openWorldHint: false },
      executionMode: "sequential",
      execute: (_id, params, signal, _onUpdate, ctx) => submit(params, signal, ctx),
    });
    const td = TEXT.todo;
    pi.registerTool({
      name: TODO_TOOL,
      label: td.label,
      description: td.description,
      promptSnippet: td.snippet,
      parameters: TODO_PARAMETERS,
      annotations: { readOnlyHint: true, openWorldHint: false },
      execute: (_id, params, _signal, _onUpdate, ctx) => todo(params, ctx),
    });
    const au = TEXT.askUser;
    pi.registerTool({
      name: ASK_USER_TOOL,
      label: au.label,
      description: au.description,
      promptSnippet: au.snippet,
      promptGuidelines: [...au.guidelines],
      parameters: ASK_USER_PARAMETERS,
      annotations: { readOnlyHint: true, openWorldHint: false },
      executionMode: "sequential",
      execute: (_id, params, signal, _onUpdate, ctx) => askUser(params, signal, ctx),
    });

    pi.on("session_start", (_event, ctx) => {
      lastCtx = ctx;
      // 会话（重新）开始：之前没回答的提问已失效
      cancelAsks();
      ctx.ui?.setWidget?.(ASK_WIDGET, undefined);
      restore(ctx);
      syncGate();
      publish(ctx);
    });
    pi.on("agent_start", () => {
      turnsWithoutTodo = 0;
      todoThisRun = false;
      settleNudged = false;
      workSinceTodo = false;
    });
    // 执行计划时模型常常埋头做事、忘了更新待办（唇条一直停在第一步）：
    // 连续几个回合没调用 todo 就在下一次请求前插一条隐藏提醒（与 Claude Code 的待办提醒同理）
    pi.on("turn_end", (event: never) => {
      const e = event as { toolResults?: { toolName?: string; isError?: boolean }[] };
      const results = e.toolResults ?? [];
      // 只算成功更新了清单的 todo：被拒的调用（如两项 in_progress）清单没变，不能当作已跟上进度
      const lastTodo = results.findLastIndex((r) => r.toolName === TODO_TOOL && !r.isError);
      // 最后一次更新待办之后（同一批里排在它后面的工具，或没有更新待办的回合）还做了事：待办可能落后
      const workAfterTodo = results.length > lastTodo + 1;
      if (lastTodo >= 0) {
        turnsWithoutTodo = 0;
        todoThisRun = true;
        workSinceTodo = workAfterTodo;
        // 收尾提醒后模型更新了待办：之后又做事、待办又落后时，再次收尾还要能提醒
        settleNudged = false;
        if (todoOpen() && execFull) return { entries: [executingEntry()] };
        return undefined;
      }
      if (workAfterTodo && todoOpen()) workSinceTodo = true;
      if (!todoOpen()) return undefined;
      // 这一轮中途发生了压缩：计划所在的工具结果已被总结掉，下一次请求前重新放进完整计划与进度
      if (execFull) {
        turnsWithoutTodo = 0;
        return { entries: [executingEntry()] };
      }
      if (!results.length) return undefined;
      turnsWithoutTodo++;
      if (turnsWithoutTodo < TURNS_BETWEEN_TODO_REMINDERS) return undefined;
      turnsWithoutTodo = 0;
      return { entries: [todoReminder(false)] };
    });
    // 准备结束这一轮、待办还没收尾且这一轮没更新过：提醒一次并多给一次请求，让模型把做完的步骤标完成
    pi.on("agent_before_settle", (event: never) => {
      const e = event as { outcome?: string; context?: { canContinue?: boolean } };
      // 这一轮没更新过待办，或最后一次更新之后又做了事：待办可能落后于实际进度
      if (settleNudged || !todoOpen() || (todoThisRun && !workSinceTodo)) return undefined;
      if (e.outcome !== "completed" || e.context?.canContinue === false) return undefined;
      settleNudged = true;
      return { entries: [todoReminder(true)], continue: true };
    });
    pi.on("session_compact", () => {
      if (readOnlyPhase(state.phase)) state.forceFull = true;
      if (state.phase === "executing") execFull = true;
    });
    pi.on("before_agent_start", (event: never, ctx) => {
      lastCtx = ctx;
      if ((event as { messageType?: string }).messageType !== "user") return undefined;
      const content = reminderFor();
      if (!content) return undefined;
      persist();
      return { message: { customType: CONTEXT_TYPE, content, display: false } };
    });
  }

  return {
    register,
    /** 测试用：当前状态 */
    get state() {
      return state;
    },
  };
}

export default createPlan().register;
