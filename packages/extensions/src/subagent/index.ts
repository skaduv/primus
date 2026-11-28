// primus-subagent：子 Agent（技术方案第 14.1 节、ADR 0025）。注册工具 `subagent`，主 Agent 把独立的调研任务交给
// 子 Agent，在独立的上下文里完成，只把结论返回主会话。
//
// - 进程：每次调用拉起一个子 Core（RPC 模式，`rpc-entry.js`），与父 Core 同一个 node、同一个 Job Object
//   （未设 BREAKAWAY，父 Core 被结束时子进程一并回收）。子进程带 PRIMUS_SUBAGENT=1，只注册 guard、auth
//   （以及分配了联网工具时的 web），不注册 checkpoint 等其他扩展；检查点只由父进程统一管理。只有 1 层：子进程里没有 subagent。
// - 工具：默认只读的 read / grep / find / ls，联网开启时另有 web_search / web_fetch；`--no-mcp`。
//   修改文件与命令类工具等检查点（primus-checkpoint）就绪后再开放（PR3），目前申请即报错。
// - 权限：子进程的 guard 以父会话当前的权限模式与计划模式启动；子进程里的确认框经 relay 转到父会话界面。
// - 完整过程：子会话 JSONL 写在 `users/<SID>/artifacts/subagents/<父会话 ID>/<toolCallId>.jsonl`。
// - 结束：以 agent_settled 为准（agent_end 之后还可能有自动重试与压缩）；结论取事件流里最后一条 assistant
//   message_end 的文字，判错看它的 stopReason / errorMessage。超时、超过工具回合上限时中止并把已有结论作为部分结果返回。
// - 停止：发 abort，等到 agent_settled（最多 3 秒）后关 stdin，再等 2 秒仍未退出就结束整棵进程树。
// - 并发：每个会话同时最多 3 个（设置可调低），多出的排队。
// - 进度：tool_execution_update 推送 SubagentDetails（卡片与回放的唯一数据源）；primus:subagents 只给唇条显示活跃计数。

import { spawn as nodeSpawn, type SpawnOptions } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  SUBAGENT_COMMAND_TOOLS,
  SUBAGENT_EDIT_TOOLS,
  SUBAGENT_MAX_STEPS,
  SUBAGENT_READ_TOOLS,
  SUBAGENT_TOOL,
  SUBAGENT_TOOLS,
  SUBAGENTS_WIDGET,
  type SubagentDetails,
  type SubagentStep,
  type SubagentsData,
  WEB_TOOLS,
} from "@primus/protocol";
import { resolveToolPath } from "../guard/index.ts";
import { type ModeChannel, modeChannel } from "../guard/mode.ts";
import { type PlanGate, planGate } from "../plan/gate.ts";
import { isSubagentProcess, SUBAGENT_SETTINGS_ENV } from "./env.ts";
import { buildLaunch, killTree } from "./launch.ts";
import { createLimiter, type Limiter } from "./limiter.ts";
import { CHILD_PROMPT, NAME_MAX_CHARS, TASK_MAX_CHARS, TEXT } from "./prompts.ts";
import { type ParentUi, relayUiRequest } from "./relay.ts";
import { assistantText, resultText } from "./result.ts";
import { attachRpc, type ChildLike, type RpcChild, type RpcRecord } from "./rpc-client.ts";
import { readSettings, type SubagentSettings } from "./settings.ts";

/** 停止时等 agent_settled 的上限、关 stdin 后等进程退出的上限 */
export const ABORT_SETTLE_MS = 3000;
export const EXIT_WAIT_MS = 2000;
/** 进度推送的节流间隔 */
export const UPDATE_THROTTLE_MS = 200;

export const SUBAGENT_PARAMETERS = {
  type: "object",
  properties: {
    task: { type: "string", description: TEXT.params.task },
    name: { type: "string", description: TEXT.params.name },
    tools: {
      type: "array",
      items: { type: "string", enum: [...SUBAGENT_TOOLS] },
      description: TEXT.params.tools,
    },
    model: { type: "string", description: TEXT.params.model },
  },
  required: ["task"],
  additionalProperties: false,
} as const;

export interface SubagentParams {
  task?: unknown;
  name?: unknown;
  tools?: unknown;
  model?: unknown;
}

const READ = new Set<string>(SUBAGENT_READ_TOOLS);
const WEB = new Set<string>(WEB_TOOLS);
const WRITE = new Set<string>([...SUBAGENT_EDIT_TOOLS, ...SUBAGENT_COMMAND_TOOLS]);
const ALLOWED = new Set<string>(SUBAGENT_TOOLS);

/** 文件名安全化（与 primus-imagegen 一致）：只留字母数字与 `._-`，最长 80 */
export const safeName = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80) || "_";

/** 子会话文件 `users/<SID>/artifacts/subagents/<父会话>/<toolCallId>.jsonl`；没有数据目录时为 undefined */
export function transcriptPath(
  env: Record<string, string | undefined>,
  sessionId: string | undefined,
  toolCallId: string,
): string | undefined {
  const core = env.PRIMUS_CODING_AGENT_DIR;
  if (!core) return undefined;
  return resolve(
    core,
    "..",
    "artifacts",
    "subagents",
    safeName(sessionId || "default"),
    `${safeName(toolCallId)}.jsonl`,
  );
}

/** 没给 name 时取任务首行；去掉全角冒号“：”，避免确认卡片按来源前缀拆分时误截断（见 splitSubagentTitle） */
export function nameOf(name: unknown, task: string): string {
  const n = typeof name === "string" ? name.trim() : "";
  const base = (n || (task.split(/\r?\n/)[0] ?? "").trim()).replace(/：/g, "").trim();
  return [...base].slice(0, NAME_MAX_CHARS).join("") || TEXT.label;
}

export interface ToolPlan {
  tools: string[];
  web: boolean;
  /** 有修改文件或运行命令的工具（进入计划模式时停止） */
  writes: boolean;
}

/**
 * 决定子 Agent 的工具：默认只读工具 + 当前可用的联网工具；申请的工具必须在白名单里，联网关闭时不能申请联网工具；
 * 修改 / 命令类工具（第 3 期开放，检查点由父进程统一建，ADR 0026）必须是主会话当前启用的（命令工具只有 bash
 * 或 powershell 之一），计划模式下不能申请。
 */
export function planTools(
  requested: unknown,
  activeTools: readonly string[],
  planReadOnly: boolean,
): ToolPlan | { error: string } {
  const activeWeb = activeTools.filter((t) => WEB.has(t));
  if (requested === undefined || (Array.isArray(requested) && requested.length === 0))
    return {
      tools: [...SUBAGENT_READ_TOOLS, ...activeWeb],
      web: activeWeb.length > 0,
      writes: false,
    };
  if (!Array.isArray(requested) || requested.some((t) => typeof t !== "string"))
    return { error: TEXT.error.tools(String(requested), [...ALLOWED].join("、")) };
  const list = [...new Set(requested as string[])];
  const bad = list.filter((t) => !ALLOWED.has(t));
  if (bad.length) return { error: TEXT.error.tools(bad.join("、"), [...ALLOWED].join("、")) };
  const writes = list.filter((t) => WRITE.has(t));
  if (writes.length && planReadOnly) return { error: TEXT.error.planWrite };
  const inactive = writes.filter((t) => !activeTools.includes(t));
  if (inactive.length) return { error: TEXT.error.notActive(inactive.join("、")) };
  const web = list.filter((t) => WEB.has(t));
  if (web.some((t) => !activeWeb.includes(t))) return { error: TEXT.error.webOff };
  // 只读工具始终给全（子 Agent 至少要能读）
  const tools = [...SUBAGENT_READ_TOOLS, ...list.filter((t) => !READ.has(t))];
  return { tools, web: web.length > 0, writes: writes.length > 0 };
}

interface ModelLike {
  provider: string;
  id: string;
}

export interface ModelPlan {
  model?: string;
  thinking?: string;
}

/**
 * 决定模型与思考强度：参数 > 设置 > 主会话当前模型。模型必须精确匹配可用列表里的 `<渠道>/<模型 ID>`（不做模糊匹配）。
 * 与主会话同一个模型时继承主会话当前的思考强度，否则用设置里的强度。
 */
export function planModel(
  requested: unknown,
  settings: SubagentSettings,
  current: ModelLike | undefined,
  available: readonly ModelLike[] | undefined,
  currentThinking: string | undefined,
): ModelPlan | { error: string } {
  const key = (m: ModelLike) => `${m.provider}/${m.id}`;
  const parent = current ? key(current) : undefined;
  const asked = typeof requested === "string" && requested.trim() ? requested.trim() : undefined;
  const wanted = asked ?? settings.model ?? parent;
  if (!wanted) return {};
  if (wanted !== parent && available) {
    const ok = available.some((m) => key(m) === wanted);
    if (!ok) {
      // 设置里的模型失效（渠道删了）时退回主会话模型；参数里写错的直接报错，让模型改正
      if (!asked && parent)
        return { model: parent, ...(currentThinking ? { thinking: currentThinking } : {}) };
      const list = available.slice(0, 20).map(key).join("、") || "（无）";
      return { error: TEXT.error.model(wanted, list) };
    }
  }
  if (wanted === parent)
    return { model: wanted, ...(currentThinking ? { thinking: currentThinking } : {}) };
  return { model: wanted, thinking: settings.thinking };
}

/** 工具调用的一行摘要（卡片过程列表用） */
export function stepSummary(tool: string, args: unknown, cwd: string): string {
  const a = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const path = str(a.path) || str(a.file_path);
  const clip = (s: string) => (s.length > 120 ? `${s.slice(0, 120)}…` : s);
  switch (tool) {
    case "read":
    case "ls":
      return clip(path ? resolveToolPath(path, cwd) : ".");
    case "grep":
    case "find":
      return clip(`${str(a.pattern)}${path ? `  ${path}` : ""}`);
    case "bash":
    case "powershell":
      return clip(str(a.command));
    case "web_search":
      return clip(str(a.query));
    case "web_fetch":
      return clip(str(a.url));
    default:
      return clip(path);
  }
}

interface UsageLike {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cost?: { total?: number };
}

interface ToolContext extends ParentUi {
  cwd?: string;
  sessionManager?: { getSessionId?: () => string | undefined };
  model?: ModelLike;
  thinkingLevel?: string;
  modelRegistry?: { getAvailable?: () => ModelLike[] };
  isProjectTrusted?: () => boolean;
  ui: ParentUi["ui"] & { setWidget?: (key: string, lines: string[] | undefined) => void };
}

interface ToolResult {
  content: { type: "text"; text: string }[];
  details: SubagentDetails;
  isError?: boolean;
}

type OnUpdate =
  | ((partial: { content: { type: "text"; text: string }[]; details: SubagentDetails }) => void)
  | undefined;

/** 密封 Core 模式下由内置 VFS 运行时提供的受信任子 Agent 启动器（亲自拉起子进程并按内核句柄绑定密钥管道，ADR 0028 M4） */
export interface SealedSubagentLauncher {
  readonly bootUrl: string;
  spawn(command: string, args: string[], options: SpawnOptions): Promise<ChildLike>;
}

/** 供依赖注入测试模拟的密钥管道控制接口 */
export interface SealedSubagentPipe {
  create(): { id: number; pipeName: string };
  arm(id: number, pid: number): boolean;
  cancel(id: number): void;
}

const SEALED_LAUNCHER_SYMBOL = Symbol.for("primus.sealed.subagentLauncher");

function readGlobalSealedLauncher(): SealedSubagentLauncher | undefined {
  const bridge = (globalThis as Record<PropertyKey, unknown>)[SEALED_LAUNCHER_SYMBOL];
  if (
    bridge &&
    typeof bridge === "object" &&
    typeof (bridge as SealedSubagentLauncher).bootUrl === "string" &&
    typeof (bridge as SealedSubagentLauncher).spawn === "function"
  ) {
    return bridge as SealedSubagentLauncher;
  }
  return undefined;
}

export interface SubagentDeps {
  env: Record<string, string | undefined>;
  argv: readonly string[];
  sealedBootUrl?: string;
  execPath: string;
  platform: NodeJS.Platform;
  spawn: (command: string, args: string[], options: SpawnOptions) => ChildLike | Promise<ChildLike>;
  mkdir: (dir: string) => void;
  now: () => number;
  killTree: (pid: number | undefined) => void;
  settings: () => SubagentSettings;
  gate: PlanGate;
  mode: ModeChannel;
  sealedLauncher?: SealedSubagentLauncher;
  sealedPipe?: SealedSubagentPipe;
}

export function defaultDeps(): SubagentDeps {
  const sealedLauncher = readGlobalSealedLauncher();
  return {
    env: process.env,
    argv: process.argv,
    ...(sealedLauncher ? { sealedBootUrl: sealedLauncher.bootUrl } : {}),
    execPath: process.execPath,
    platform: process.platform,
    spawn: sealedLauncher
      ? (command, args, options) => sealedLauncher.spawn(command, args, options)
      : (command, args, options) => nodeSpawn(command, args, options) as unknown as ChildLike,
    mkdir: (dir) => {
      mkdirSync(dir, { recursive: true });
    },
    now: () => Date.now(),
    killTree: (pid) => killTree(pid),
    settings: () => readSettings(process.env[SUBAGENT_SETTINGS_ENV]),
    gate: planGate,
    mode: modeChannel,
    ...(sealedLauncher ? { sealedLauncher } : {}),
  };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const isTerminal = (s: SubagentDetails["status"]) => s !== "queued" && s !== "running";

/** 停止的原因：用户停止 / 会话结束，或进入计划模式（只停有修改、命令工具的） */
type StopReason = "cancelled" | "plan";

/** 一个正在运行的子 Agent（会话结束时统一停止；父会话切换权限模式时同步） */
interface Live {
  details: SubagentDetails;
  stop: (reason?: StopReason) => void;
  /** 有修改文件或运行命令的工具 */
  writes: boolean;
  /** 把父会话的新权限模式发给子进程（子进程启动后才有） */
  syncMode?: (mode: string) => void;
}

export function createSubagent(deps: SubagentDeps = defaultDeps()) {
  const live = new Map<string, Live>();
  let limiter: Limiter | undefined;
  let maxConcurrency = deps.settings().maxConcurrency;
  const getLimiter = () => {
    limiter ??= createLimiter(() => maxConcurrency);
    return limiter;
  };
  let widgetUi: ToolContext["ui"] | undefined;

  // 运行中同步（ADR 0025）：父会话切换权限模式时发给所有子进程；进入计划模式时停止会修改文件或运行命令的子 Agent，
  // 只读的继续跑（它们启动时已按当时的模式与计划开关配置）
  let subscribed = false;
  const subscribe = () => {
    if (subscribed) return;
    subscribed = true;
    deps.mode.onChange((mode) => {
      for (const l of live.values()) l.syncMode?.(mode);
    });
    deps.gate.onChange?.((readOnly) => {
      if (!readOnly) return;
      for (const l of live.values()) if (l.writes) l.stop("plan");
    });
  };

  const publishWidget = () => {
    const data: SubagentsData = {
      active: [...live.values()]
        .filter((l) => !isTerminal(l.details.status))
        .map((l) => {
          const running = [...l.details.steps].reverse().find((s) => s.running);
          return {
            id: l.details.id,
            name: l.details.name,
            status: l.details.status as "queued" | "running",
            ...(running ? { currentTool: running.tool } : {}),
          };
        }),
    };
    try {
      widgetUi?.setWidget?.(SUBAGENTS_WIDGET, [JSON.stringify({ v: 1, type: "subagents", data })]);
    } catch {}
  };

  async function execute(
    toolCallId: string,
    params: SubagentParams,
    signal: AbortSignal | undefined,
    onUpdate: OnUpdate,
    ctx: ToolContext,
    activeTools: readonly string[],
  ): Promise<ToolResult> {
    subscribe();
    const settings = deps.settings();
    maxConcurrency = settings.maxConcurrency;
    const cwd = ctx.cwd ?? process.cwd();
    const task = typeof params.task === "string" ? params.task.trim() : "";
    const details: SubagentDetails = {
      v: 1,
      id: toolCallId,
      name: nameOf(params.name, task),
      task,
      status: "queued",
      tools: [],
      steps: [],
      stepCount: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
    };
    const fail = (error: string): ToolResult => {
      details.status = "failed";
      details.error = error;
      details.endedAt ??= deps.now();
      return {
        content: [{ type: "text", text: TEXT.status.failed(error) }],
        details,
        isError: true,
      };
    };
    if (!task) return fail(TEXT.error.task);
    if (task.length > TASK_MAX_CHARS) return fail(TEXT.error.taskTooLong);
    const planReadOnly = deps.gate.readOnly;
    const tp = planTools(params.tools, activeTools, planReadOnly);
    if ("error" in tp) return fail(tp.error);
    details.tools = tp.tools;
    const mp = planModel(
      params.model,
      settings,
      ctx.model,
      ctx.modelRegistry?.getAvailable?.(),
      ctx.thinkingLevel,
    );
    if ("error" in mp) return fail(mp.error);
    if (mp.model) details.model = mp.model;
    if (mp.thinking) details.thinking = mp.thinking;
    const transcript = transcriptPath(deps.env, ctx.sessionManager?.getSessionId?.(), toolCallId);
    // 启动配置在拿到并发槽位之后才构建：排队期间父会话可能切换权限模式或进出计划模式，要按启动时的值
    const makeLaunch = () => {
      const readOnly = deps.gate.readOnly;
      const plan = readOnly === planReadOnly ? tp : planTools(params.tools, activeTools, readOnly);
      if ("error" in plan) return plan;
      details.tools = plan.tools;
      const bootUrl = deps.sealedBootUrl ?? deps.sealedLauncher?.bootUrl;
      return buildLaunch({
        execPath: deps.execPath,
        argv: deps.argv,
        ...(bootUrl ? { sealedBootUrl: bootUrl } : {}),
        env: deps.env,
        trusted: ctx.isProjectTrusted?.() ?? false,
        tools: plan.tools,
        ...(mp.model ? { model: mp.model } : {}),
        ...(mp.thinking ? { thinking: mp.thinking } : {}),
        ...(transcript ? { transcript } : {}),
        systemPrompt: CHILD_PROMPT,
        mode: deps.mode.current(),
        planReadOnly: readOnly,
        web: plan.web,
      });
    };
    // 先按当前状态试构建一次：参数本身有问题时不必排队
    const precheck = makeLaunch();
    if ("error" in precheck) return fail(precheck.error);

    widgetUi = ctx.ui;
    let lastPush = 0;
    let pushTimer: ReturnType<typeof setTimeout> | undefined;
    const push = (force = false) => {
      if (!onUpdate) return;
      const send = () => {
        pushTimer = undefined;
        lastPush = deps.now();
        try {
          onUpdate({
            content: [{ type: "text", text: `${details.name}：${details.status}` }],
            details: structuredClone(details),
          });
        } catch {}
      };
      if (force) {
        if (pushTimer) clearTimeout(pushTimer);
        send();
        return;
      }
      if (pushTimer) return;
      const wait = Math.max(0, UPDATE_THROTTLE_MS - (deps.now() - lastPush));
      pushTimer = setTimeout(send, wait);
    };

    // 任务级取消：排队阶段中止排队，运行阶段走 abort 流程（会话关闭时排队中的也不能再启动）
    let stopRequested: ((reason: StopReason) => void) | undefined;
    let queuedStop: StopReason | undefined;
    const queueAbort = new AbortController();
    const entry: Live = {
      details,
      writes: tp.writes,
      stop: (reason = "cancelled") => {
        queuedStop ??= reason;
        queueAbort.abort();
        stopRequested?.(reason);
      },
    };
    live.set(toolCallId, entry);
    publishWidget();
    push(true);

    let release: (() => void) | undefined;
    try {
      try {
        release = await getLimiter().acquire(
          signal ? AbortSignal.any([signal, queueAbort.signal]) : queueAbort.signal,
        );
      } catch {
        release = undefined;
      }
      if (!release || queueAbort.signal.aborted || signal?.aborted) {
        details.status = "cancelled";
        details.endedAt = deps.now();
        const text = queuedStop === "plan" ? TEXT.error.planWrite : TEXT.status.cancelled;
        if (queuedStop === "plan") details.error = TEXT.error.planWrite;
        return { content: [{ type: "text", text }], details, isError: true };
      }
      const launch = makeLaunch();
      if ("error" in launch) return fail(launch.error);
      if (transcript) {
        try {
          deps.mkdir(dirname(transcript));
          details.transcript = transcript;
        } catch (e) {
          return fail(`${TEXT.error.unavailable}：${(e as Error)?.message ?? e}`);
        }
      }
      details.status = "running";
      details.startedAt = deps.now();
      publishWidget();
      push(true);
      return await run(
        launch,
        details,
        signal,
        ctx,
        cwd,
        settings,
        push,
        (fn) => {
          stopRequested = fn;
        },
        (fn) => {
          entry.syncMode = fn;
        },
      );
    } finally {
      if (pushTimer) clearTimeout(pushTimer);
      release?.();
      live.delete(toolCallId);
      publishWidget();
    }
  }

  /** 拉起子 Core，跑完一次任务 */
  async function run(
    launch: { command: string; args: string[]; env: Record<string, string> },
    details: SubagentDetails,
    signal: AbortSignal | undefined,
    ctx: ToolContext,
    cwd: string,
    settings: SubagentSettings,
    push: (force?: boolean) => void,
    onStop: (fn: (reason: StopReason) => void) => void,
    onSync: (fn: (mode: string) => void) => void,
  ): Promise<ToolResult> {
    let lastAssistant: unknown;
    let toolTurns = 0;
    let resolveSettled!: () => void;
    const settled = new Promise<void>((r) => {
      resolveSettled = r;
    });
    let isSettled = false;
    let ending: "cancelled" | "timeout" | "limit" | "plan" | undefined;
    // 要求停止后最多再等 ABORT_SETTLE_MS：子进程不理 abort 也不能让工具一直挂着
    let resolveDeadline!: () => void;
    const deadline = new Promise<void>((r) => {
      resolveDeadline = r;
    });
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const uiAbort = new AbortController();
    const steps = new Map<string, SubagentStep>();

    let sealedPipeSlot: { id: number; pipeName: string } | undefined;
    let spawnEnv = launch.env;
    if (deps.sealedPipe) {
      try {
        sealedPipeSlot = deps.sealedPipe.create();
        spawnEnv = { ...launch.env, PRIMUS_CORE_PIPE: sealedPipeSlot.pipeName };
      } catch (e) {
        details.status = "failed";
        details.error = `${TEXT.error.unavailable}：${(e as Error)?.message ?? e}`;
        details.endedAt = deps.now();
        return {
          content: [{ type: "text", text: TEXT.status.failed(details.error) }],
          details,
          isError: true,
        };
      }
    }

    let proc: ChildLike;
    try {
      proc = await deps.spawn(launch.command, launch.args, {
        cwd,
        env: spawnEnv,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (e) {
      if (sealedPipeSlot && deps.sealedPipe) {
        deps.sealedPipe.cancel(sealedPipeSlot.id);
      }
      details.status = "failed";
      details.error = `${TEXT.error.unavailable}：${(e as Error)?.message ?? e}`;
      details.endedAt = deps.now();
      return {
        content: [{ type: "text", text: TEXT.status.failed(details.error) }],
        details,
        isError: true,
      };
    }

    if (sealedPipeSlot && deps.sealedPipe) {
      const armed =
        typeof proc.pid === "number" &&
        proc.pid > 0 &&
        deps.sealedPipe.arm(sealedPipeSlot.id, proc.pid);
      if (!armed) {
        deps.sealedPipe.cancel(sealedPipeSlot.id);
        deps.killTree(proc.pid);
        try {
          proc.kill?.();
        } catch {}
        details.status = "failed";
        details.error = `${TEXT.error.unavailable}：密封密钥管道绑定失败`;
        details.endedAt = deps.now();
        return {
          content: [{ type: "text", text: TEXT.status.failed(details.error) }],
          details,
          isError: true,
        };
      }
    }

    let rpc!: RpcChild;
    const onRecord = (r: RpcRecord) => {
      switch (r.type) {
        case "extension_ui_request":
          void relayUiRequest(r, ctx, details.name, uiAbort.signal).then((resp) => {
            if (resp) rpc.send(resp);
          });
          return;
        case "tool_execution_start": {
          const tool = typeof r.toolName === "string" ? r.toolName : "?";
          const step: SubagentStep = {
            tool,
            summary: stepSummary(tool, r.args, cwd),
            running: true,
          };
          if (typeof r.toolCallId === "string") steps.set(r.toolCallId, step);
          details.steps.push(step);
          if (details.steps.length > SUBAGENT_MAX_STEPS) details.steps.shift();
          details.stepCount += 1;
          push();
          return;
        }
        case "tool_execution_end": {
          const step = typeof r.toolCallId === "string" ? steps.get(r.toolCallId) : undefined;
          if (step) {
            delete step.running;
            if (r.isError === true) step.isError = true;
            steps.delete(r.toolCallId as string);
          }
          push();
          return;
        }
        case "message_end": {
          const m = r.message as { role?: string; usage?: UsageLike } | undefined;
          if (m?.role !== "assistant") return;
          lastAssistant = m;
          const u = m.usage;
          if (u) {
            details.usage.input += u.input ?? 0;
            details.usage.output += u.output ?? 0;
            details.usage.cacheRead += u.cacheRead ?? 0;
            details.usage.cacheWrite += u.cacheWrite ?? 0;
            details.usage.cost += u.cost?.total ?? 0;
          }
          details.usage.turns += 1;
          push();
          return;
        }
        case "turn_end": {
          const results = r.toolResults;
          if (Array.isArray(results) && results.length > 0) {
            toolTurns += 1;
            if (toolTurns >= settings.maxTurns && !ending) stop("limit");
          }
          return;
        }
        case "agent_settled":
          isSettled = true;
          resolveSettled();
          return;
        default:
          return;
      }
    };
    rpc = attachRpc(proc, onRecord);

    const stop = (why: "cancelled" | "timeout" | "limit" | "plan") => {
      if (ending || isSettled) return;
      ending = why;
      uiAbort.abort();
      rpc.send({ type: "abort" });
      deadlineTimer = setTimeout(resolveDeadline, ABORT_SETTLE_MS);
    };
    onStop((reason) => stop(reason));
    onSync((mode) => {
      if (ending || isSettled) return;
      // 扩展命令在子进程运行中也立即执行；子进程的 guard 从下一次工具调用起按新模式判断
      rpc.request({ type: "prompt", message: `/primus-mode ${mode}` }).catch(() => undefined);
    });
    const onAbort = () => stop("cancelled");
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) stop("cancelled");
    const timer = setTimeout(() => stop("timeout"), settings.timeoutMinutes * 60_000);

    try {
      if (!ending) {
        const resp = await Promise.race([
          rpc.request({ type: "prompt", message: details.task }),
          rpc.exited.then(() => undefined),
          deadline.then(() => undefined),
        ]);
        if (resp && !resp.success && !ending) {
          details.status = "failed";
          details.error = resp.error || TEXT.error.unavailable;
        }
      }
      if (details.status === "running") {
        // 正常结束：agent_settled；进程意外退出也要结束等待
        await Promise.race([settled, rpc.exited, deadline]);
      }
    } finally {
      clearTimeout(timer);
      if (deadlineTimer) clearTimeout(deadlineTimer);
      signal?.removeEventListener("abort", onAbort);
      uiAbort.abort();
      rpc.close();
      const exited = await Promise.race([
        rpc.exited.then(() => true),
        sleep(EXIT_WAIT_MS).then(() => false),
      ]);
      if (!exited) deps.killTree(rpc.pid);
    }

    // 定状态：用户停止 / 超时 / 回合上限 > 启动失败 > 模型报错 > 进程意外退出 > 完成
    const answer = assistantText(lastAssistant);
    const last = lastAssistant as { stopReason?: string; errorMessage?: string } | undefined;
    for (const s of details.steps) delete s.running;
    if (ending === "plan") {
      details.status = "cancelled";
      details.error = TEXT.error.planWrite;
    } else if (ending) details.status = ending;
    else if (details.status === "running") {
      if (last?.stopReason === "error") {
        details.status = "failed";
        details.error = last.errorMessage || "模型返回错误";
      } else if (last?.stopReason === "aborted") {
        details.status = "cancelled";
      } else if (!isSettled) {
        const exit = await rpc.exited;
        details.status = "failed";
        const code = exit.error?.message ?? `退出码 ${exit.code ?? exit.signal ?? "未知"}`;
        const tail = rpc.stderrTail();
        details.error = `${TEXT.error.exited(code)}${tail ? `\n${tail}` : ""}`;
      } else details.status = "done";
    }
    details.endedAt = deps.now();
    push(true);
    const text = resultText(details, answer, settings);
    return {
      content: [{ type: "text", text }],
      details,
      ...(details.status === "done" ? {} : { isError: true }),
    };
  }

  /** 会话结束：停止全部子 Agent */
  function shutdown() {
    for (const l of live.values()) l.stop();
  }

  return { execute, shutdown, live };
}

interface SubagentApi {
  registerTool: (tool: {
    name: string;
    label: string;
    description: string;
    promptSnippet?: string;
    promptGuidelines?: string[];
    parameters: unknown;
    annotations?: { readOnlyHint?: boolean; openWorldHint?: boolean };
    execute: (
      toolCallId: string,
      params: SubagentParams,
      signal: AbortSignal | undefined,
      onUpdate: OnUpdate,
      ctx: ToolContext,
    ) => Promise<ToolResult>;
  }) => void;
  on?: (event: "session_shutdown", handler: () => void) => void;
  getActiveTools?: () => string[];
}

export default function subagent(pi: unknown, deps?: SubagentDeps): void {
  const api = pi as Partial<SubagentApi> | null | undefined;
  if (typeof api?.registerTool !== "function") return;
  // 只有 1 层：子 Agent 进程里不注册
  if (isSubagentProcess(deps?.env)) return;
  const sub = createSubagent(deps);
  api.registerTool({
    name: SUBAGENT_TOOL,
    label: TEXT.label,
    description: TEXT.description,
    promptSnippet: TEXT.snippet,
    promptGuidelines: [...TEXT.guidelines],
    parameters: SUBAGENT_PARAMETERS,
    // 拉起进程、可能联网：primus-guard 对它单独判断（decideSubagent）
    annotations: { readOnlyHint: false, openWorldHint: true },
    execute: (toolCallId, params, signal, onUpdate, ctx) =>
      sub.execute(toolCallId, params, signal, onUpdate, ctx, api.getActiveTools?.() ?? []),
  });
  api.on?.("session_shutdown", () => sub.shutdown());
}
