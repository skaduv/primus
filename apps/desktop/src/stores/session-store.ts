import type {
  AgentMessage,
  AssistantContent,
  AssistantMessageEvent,
  ChangeDiffData,
  ChangesData,
  ContextStatsData,
  ContextUsage,
  CoreRecord,
  ExtensionUiDialogRequest,
  Model,
  PlanData,
  PreviewData,
  RpcResponse,
  SessionStats,
  SubagentsData,
  TodoItem,
  ToolResult,
} from "@primus/protocol";
import {
  ASK_WIDGET,
  type AskData,
  CHANGE_DIFF_WIDGET,
  CHANGES_WIDGET,
  CONTEXT_STATS_WIDGET,
  isDialogRequest,
  isPlanPhase,
  normalizeTodoItems,
  PLAN_WIDGET,
  PREVIEW_WIDGET,
  SUBAGENTS_WIDGET,
  TODO_WIDGET,
} from "@primus/protocol";
import { produce } from "immer";
import { createStore } from "zustand/vanilla";

// 每会话 store（第 16.4 节）：按顺序合并 RPC 客户端交付的记录，按第 7.4 节重建流式消息。

/** 流式中的工具调用块：参数 JSON 尚未完整时先累积原始文本 */
export interface StreamingToolCall {
  type: "toolCall";
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  argsText?: string;
}

export type TimelineContent = AssistantContent | StreamingToolCall;

/** Core 实际请求时用的模型能力（Model 对象里界面用到的几项） */
export interface CoreModelCaps {
  image: boolean;
  reasoning: boolean;
  contextWindow: number;
  maxTokens: number;
}

/** 从 Core 的 Model 对象取能力 */
export function capsOf(model: Model): CoreModelCaps {
  return {
    image: Array.isArray(model.input) && model.input.includes("image"),
    reasoning: model.reasoning === true,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
  };
}

export interface ToolRun {
  toolCallId: string;
  toolName: string;
  status: "running" | "done" | "error";
  result?: ToolResult;
}

export interface SessionState {
  /** RPC 客户端发现批次缺口，正在用 get_messages + get_state 重建；收到 get_messages 结果后清除 */
  needsResync: boolean;
  /** 时间线消息；最后一条可能仍在流式输出 */
  messages: AgentMessage[];
  /** 当前是否有消息在流式输出（message_start 到 message_end 之间），即 messages 的最后一条 */
  streamingMessage: boolean;
  /**
   * 正在流式输出、且自 *_start 起增量连续未断的内容块索引。增量只追加到这些块；
   * *_end 定稿后移出，之后的增量不再改动它。
   */
  liveBlocks: number[];
  /**
   * 流式输出途中发现缺口：期间可能丢了增量，甚至丢了 message_end 与下一条消息的 message_start。
   * 此后忽略这条消息的 message_update（不能确定它们属于哪条消息），等 message_end 整条替换或 get_messages 覆盖历史。
   */
  streamBroken: boolean;
  /** agent_start 到 agent_settled 之间为 true，期间锁定输入 */
  running: boolean;
  /**
   * 已结束的轮数（每个 agent_settled 加一）。一批记录里可能同时有 agent_start 与 agent_settled，
   * 提交前后 running 都是 false；通知（ADR 0023）据此识别两次观察之间结束的一轮
   */
  settledTurns: number;
  /** 最近一轮是否被用户停止（agent_settled 的 aborted）；停止的那轮不发完成提醒 */
  lastTurnAborted: boolean;
  toolRuns: Record<string, ToolRun>;
  /** 最近一次失败的命令响应 */
  lastError?: string;
  /** 等待用户回答的扩展对话框（primus-guard 的操作确认等），按到达顺序 */
  uiRequests: ExtensionUiDialogRequest[];
  /** 当前的模型与思考强度（get_state、set_model 等响应） */
  model?: { provider: string; id: string };
  thinkingLevel?: string;
  /** 当前模型支持的思考强度（get_available_thinking_levels） */
  thinkingLevels?: string[];
  /**
   * Core 认得的模型能力，键为 `provider/modelId`：get_available_models 整体替换，get_state / set_model 的模型对象补充。
   * 能否看图、是否支持思考、上下文长度以它为准（与 Core 实际请求用的是同一份），没有时才用设置里的值
   */
  modelCaps?: Record<string, CoreModelCaps>;
  /** 上下文占用（get_session_stats）；每条回复结束后刷新 */
  contextUsage?: ContextUsage;
  /** 本会话累计用量（get_session_stats 的 tokens 与 cost） */
  sessionUsage?: Pick<SessionStats, "tokens" | "cost">;
  /** 上下文里已加载的清单（primus-context-stats，只有名称、不含估算；经 setWidget("primus:context-stats") 推送；会话打开后请求一次，之后扩展每轮结束主动重推） */
  contextStats?: ContextStatsData;
  /** Agent 最近一次请求在右栏打开的预览（primus-preview 的 `preview` 工具，经 setWidget("primus:preview") 推送；按 id 区分每次请求） */
  previewRequest?: PreviewData;
  /** 计划模式（primus-plan 经 setWidget("primus:plan") 推送）：当前阶段与最近一次提交的计划；扩展未推送前为 undefined */
  plan?: PlanData;
  /** ask_user 等待回答的问题（primus:ask）；没有时为 undefined */
  ask?: AskData;
  /** 待办清单（primus-plan 的 todo 工具，经 setWidget("primus:todo") 推送；整体替换） */
  todos: TodoItem[];
  /**
   * 本会话正在排队或运行的子 Agent（primus-subagent 经 setWidget("primus:subagents") 推送；整体替换，ADR 0025）。
   * 只给唇条显示活跃数；卡片状态以工具结果的 details 为准
   */
  subagents: SubagentsData["active"];
  /** 本会话 Agent 改过的文件与检查点（primus-checkpoint 经 setWidget("primus:changes") 推送；整体替换，ADR 0026） */
  changes?: ChangesData;
  /** 最近一次请求的单个文件 Diff（`/primus-change-diff` 后经 setWidget("primus:change-diff") 推送） */
  changeDiff?: ChangeDiffData;
  /** 自动压缩开关（get_state 的 autoCompactionEnabled；切换时乐观更新，set_auto_compaction 失败回滚）。Core 的全局持久设置 */
  autoCompaction?: boolean;
  /**
   * 还没有响应的 set_auto_compaction 个数。大于 0 时忽略 get_state 带来的 autoCompactionEnabled：
   * 切换前发出的 get_state 在切换期间到达会带着旧值，若采用就会让开关先跳回旧位置再跳回来。
   */
  autoCompactionPending?: number;
  /** 正在压缩（compaction_start 到 compaction_end） */
  compacting: boolean;
  /**
   * Core 正在自动重试失败的请求（auto_retry_start 到 auto_retry_end）。`at` 为收到事件的本地时间，
   * 界面据此倒计时 `delayMs`；可以用 abort_retry 停止
   */
  retry?: {
    attempt: number;
    maxAttempts: number;
    delayMs: number;
    errorMessage: string;
    at: number;
  };
  /** 最近一次自动重试的结果（auto_retry_end）；下一轮开始时清除。最终失败时错误卡片注明重试了几次 */
  retryResult?: { attempt: number; success: boolean; finalError?: string };
  /**
   * Core 里还没投递的插话（queue_update 的 steering，整体替换）：运行中发送的消息先排在这里，
   * 当前工具调用结束、下一次模型请求前才写进对话（与 Codex 的 pending steer 一致）
   */
  steering: string[];
}

export const initialSessionState: SessionState = {
  needsResync: false,
  messages: [],
  streamingMessage: false,
  liveBlocks: [],
  streamBroken: false,
  running: false,
  settledTurns: 0,
  lastTurnAborted: false,
  toolRuns: {},
  uiRequests: [],
  todos: [],
  subagents: [],
  compacting: false,
  steering: [],
};

/** 末尾（忽略空白）是不是 `}`：完整的 JSON 对象必然以它结尾 */
function endsWithBrace(text: string): boolean {
  for (let i = text.length - 1; i >= 0; i--) {
    const c = text[i];
    if (c === " " || c === "\n" || c === "\r" || c === "\t") continue;
    return c === "}";
  }
  return false;
}

/**
 * 流式参数尽量解析成对象供界面显示；不完整的 JSON 保留上一次成功解析的结果。
 * 只在末尾是 `}` 时才尝试解析：参数被切成大量小片时，避免每片都重解析整段文本（总代价随长度平方增长）。
 */
function parseArgs(text: string): Record<string, unknown> | undefined {
  if (!endsWithBrace(text)) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 按第 7.4 节把一个增量事件作用到流式消息的内容块上：
 * *_start 新建空块并开始接收增量；*_delta 只追加到同类型、仍在接收增量的块；*_end 用完整内容替换并定稿。
 * start / done / error 不作用于内容块（正常运行中由 message_start / message_end 承担）。
 */
/** 流式工具参数超过这个长度后，每增长这么多字符才重新解析一次 */
const PARSE_STEP = 4096;

function applyUpdate(
  draft: SessionState,
  content: TimelineContent[],
  e: AssistantMessageEvent,
): void {
  if (!("contentIndex" in e)) return;
  const i = e.contentIndex;
  // 索引只能指向已有的块或紧接着的新块；越界说明流已错乱，忽略以免产生空洞
  if (!Number.isInteger(i) || i < 0 || i > content.length) return;
  const live = draft.liveBlocks.includes(i);
  const block = content[i];
  switch (e.type) {
    case "text_start":
      content[i] = { type: "text", text: "" };
      if (!live) draft.liveBlocks.push(i);
      return;
    case "thinking_start":
      content[i] = { type: "thinking", thinking: "" };
      if (!live) draft.liveBlocks.push(i);
      return;
    case "toolcall_start":
      content[i] = { type: "toolCall", id: e.id, name: e.toolName, arguments: {}, argsText: "" };
      if (!live) draft.liveBlocks.push(i);
      return;
    case "text_delta":
      if (live && block?.type === "text") block.text += e.delta;
      return;
    case "thinking_delta":
      if (live && block?.type === "thinking") block.thinking += e.delta;
      return;
    case "toolcall_delta":
      if (live && block?.type === "toolCall") {
        const call = block as StreamingToolCall;
        call.argsText = (call.argsText ?? "") + e.delta;
        // 参数很长时（写整份文件）每个增量都重解析一遍是 O(n²)，会拖慢界面：
        // 短参数逐次解析；长参数每增长 PARSE_STEP 字符解析一次（界面只用到路径、命令等开头的字段），toolcall_end 时定稿
        const len = call.argsText.length;
        if (
          len < PARSE_STEP ||
          Math.floor(len / PARSE_STEP) !== Math.floor((len - e.delta.length) / PARSE_STEP)
        ) {
          const args = parseArgs(call.argsText);
          if (args) call.arguments = args;
        }
      }
      return;
    // *_end 携带完整内容，替换累积结果；该块定稿
    case "text_end":
      content[i] = { type: "text", text: e.content };
      break;
    case "thinking_end":
      content[i] = { type: "thinking", thinking: e.content };
      break;
    case "toolcall_end":
      content[i] = e.toolCall;
      break;
  }
  draft.liveBlocks = draft.liveBlocks.filter((x) => x !== i);
}

/** 结束当前流式消息的状态（不改动消息本身） */
function endStream(draft: SessionState): void {
  draft.streamingMessage = false;
  draft.liveBlocks = [];
  draft.streamBroken = false;
}

/**
 * 解析扩展经 setWidget 推来的 `primus:<主题>` 数据：`{ v: 1, type, data }`。
 * 版本未知、主题不符或不是合法 JSON 时忽略并记日志（AGENTS.md 第 6 节）；返回 undefined
 */
export function parsePrimusData(
  key: string,
  lines: readonly string[] | undefined,
): { type: string; data: unknown } | undefined {
  const raw = lines?.[0];
  if (raw === undefined) return undefined;
  try {
    const value = JSON.parse(raw) as { v?: unknown; type?: unknown; data?: unknown } | null;
    if (value === null || typeof value !== "object") throw new Error("不是对象");
    if (value.v !== 1) {
      console.warn(`忽略 ${key}：未知的数据版本 v=${String(value.v)}`);
      return undefined;
    }
    if (typeof value.type !== "string" || `primus:${value.type}` !== key) {
      console.warn(`忽略 ${key}：数据主题不符（${String(value.type)}）`);
      return undefined;
    }
    return { type: value.type, data: value.data };
  } catch (e) {
    console.warn(`忽略 ${key}：无法解析`, e);
    return undefined;
  }
}

/** `primus:preview`：记下请求，由该会话的标签决定何时在右栏打开（features/files/preview-request.ts） */
function applyPreviewWidget(draft: SessionState, key: string, lines: string[] | undefined): void {
  if (lines === undefined) return;
  const data = parsePrimusData(key, lines)?.data as Partial<PreviewData> | undefined;
  if (data && typeof data.id === "string" && typeof data.path === "string" && data.path)
    draft.previewRequest = { id: data.id, path: data.path, kind: data.kind ?? "other" };
  else if (data !== undefined) console.warn(`忽略 ${key}：数据缺少 id 或 path`);
}

/** `primus:plan` / `primus:todo`：整体替换；缺省 widgetLines 表示清除 */
function applyPlanWidget(draft: SessionState, key: string, lines: string[] | undefined): void {
  if (key === TODO_WIDGET) {
    if (lines === undefined) draft.todos = [];
    else {
      const data = parsePrimusData(key, lines)?.data as { items?: unknown } | undefined;
      if (data) draft.todos = normalizeTodoItems(data.items);
    }
    return;
  }
  if (lines === undefined) {
    draft.plan = undefined;
    return;
  }
  const data = parsePrimusData(key, lines)?.data as Partial<PlanData> | undefined;
  if (data && isPlanPhase(data.phase)) draft.plan = data as PlanData;
  else if (data !== undefined) console.warn(`忽略 ${key}：数据缺少 phase`);
}

/** `primus:subagents`：整体替换；缺省 widgetLines 或数据不合法时清空（只影响唇条显示） */
function applySubagentsWidget(draft: SessionState, key: string, lines: string[] | undefined): void {
  const data =
    lines === undefined
      ? undefined
      : (parsePrimusData(key, lines)?.data as Partial<SubagentsData> | undefined);
  const active = Array.isArray(data?.active) ? data.active : [];
  draft.subagents = active.filter(
    (a): a is SubagentsData["active"][number] =>
      !!a &&
      typeof a.id === "string" &&
      typeof a.name === "string" &&
      (a.status === "queued" || a.status === "running"),
  );
}

/** `primus:changes` / `primus:change-diff`：整体替换；缺省 widgetLines 或数据不合法时清除 */
function applyChangesWidget(draft: SessionState, key: string, lines: string[] | undefined): void {
  const data = lines === undefined ? undefined : parsePrimusData(key, lines)?.data;
  if (key === CHANGES_WIDGET) {
    const d = data as Partial<ChangesData> | undefined;
    draft.changes =
      d && typeof d.available === "boolean"
        ? {
            ...(d as ChangesData),
            files: Array.isArray(d.files)
              ? d.files.filter((f) => !!f && typeof f.path === "string")
              : [],
            checkpoints: Array.isArray(d.checkpoints) ? d.checkpoints : [],
          }
        : undefined;
    // 文件已不在变更清单里（撤销了）时，它的 Diff 也不再有效
    if (draft.changeDiff && !draft.changes?.files.some((f) => f.path === draft.changeDiff?.path))
      draft.changeDiff = undefined;
    return;
  }
  const d = data as Partial<ChangeDiffData> | undefined;
  draft.changeDiff =
    d && typeof d.path === "string" && typeof d.diff === "string"
      ? (d as ChangeDiffData)
      : undefined;
}

/** 即发即弃的 setWidget：只处理前端认识的 `primus:*` 主题，其余忽略 */
function applyWidget(draft: SessionState, key: string, lines: string[] | undefined): void {
  if (key === ASK_WIDGET) {
    const data =
      lines === undefined
        ? undefined
        : (parsePrimusData(key, lines)?.data as Partial<AskData> | undefined);
    draft.ask =
      data && typeof data.id === "string" && Array.isArray(data.questions) && data.questions.length
        ? (data as AskData)
        : undefined;
    return;
  }
  if (key === PLAN_WIDGET || key === TODO_WIDGET) {
    applyPlanWidget(draft, key, lines);
    return;
  }
  if (key === PREVIEW_WIDGET) {
    applyPreviewWidget(draft, key, lines);
    return;
  }
  if (key === SUBAGENTS_WIDGET) {
    applySubagentsWidget(draft, key, lines);
    return;
  }
  if (key === CHANGES_WIDGET || key === CHANGE_DIFF_WIDGET) {
    applyChangesWidget(draft, key, lines);
    return;
  }
  if (key !== CONTEXT_STATS_WIDGET) return;
  // 缺省 widgetLines 表示清除
  if (lines === undefined) {
    draft.contextStats = undefined;
    return;
  }
  const parsed = parsePrimusData(key, lines);
  const data = parsed?.data as ContextStatsData | undefined;
  if (data && Array.isArray(data.groups))
    // usedTools 缺省按“没有调用过的工具”处理
    draft.contextStats = {
      groups: data.groups,
      usedTools: Array.isArray(data.usedTools) ? data.usedTools : [],
    };
  else if (parsed) console.warn(`忽略 ${key}：数据缺少 groups`);
}

/** 记下一个模型对象的能力（get_state / set_model） */
function setCaps(draft: SessionState, model: Model): void {
  draft.modelCaps = { ...draft.modelCaps, [`${model.provider}/${model.id}`]: capsOf(model) };
}

function applyRecord(draft: SessionState, record: CoreRecord): void {
  switch (record.type) {
    case "response": {
      const r: RpcResponse = record;
      if (!r.success) {
        // 上下文统计、模型能力与扩展命令查询是后台请求，失败不打扰用户（下一次再取）
        if (
          r.command === "get_session_stats" ||
          r.command === "get_available_models" ||
          r.command === "get_commands"
        )
          return;
        draft.lastError = r.error || `${r.command} 失败`;
        return;
      }
      // get_messages 的结果是权威历史：用于打开已有会话和缺号后的重建。
      // 它不含正在流式输出的消息，因此结束流式状态：之后的增量在下一个 message_start 前忽略，
      // 那条消息由它的 message_end 补上。
      if (r.command === "get_messages" && Array.isArray(r.data?.messages)) {
        draft.messages = r.data.messages;
        endStream(draft);
        draft.needsResync = false;
      }
      // get_state 校正运行状态（缺号时可能错过了 agent_start / agent_settled）
      if (r.command === "get_state" && r.data) {
        draft.running = r.data.isStreaming || r.data.isCompacting;
        const { model, thinkingLevel } = r.data;
        if (model) {
          draft.model = { provider: model.provider, id: model.id };
          setCaps(draft, model);
        }
        if (thinkingLevel) draft.thinkingLevel = thinkingLevel;
        if (!draft.autoCompactionPending) draft.autoCompaction = r.data.autoCompactionEnabled;
        draft.compacting = r.data.isCompacting;
        // 会话已空闲：缺号时可能错过了 auto_retry_end，清掉过期的重试提示（否则会一直显示并盖住最终错误卡片）
        if (!draft.running) draft.retry = undefined;
        // Core 队列已空（缺号时可能错过了清空队列的 queue_update，或 Core 重启后队列已清空）：校正待插入列表。
        // 队列不空时保留现有列表，等下一个 queue_update 整体替换
        if (r.data.pendingMessageCount === 0) draft.steering = [];
      }
      // 清空队列成功：取回的插话不再待插入
      if (r.command === "clear_queue") draft.steering = [];
      if (r.command === "set_model" && r.data) {
        draft.model = { provider: r.data.provider, id: r.data.id };
        setCaps(draft, r.data);
        // 旧模型的档位不再适用：等 get_available_thinking_levels 给出新模型的
        draft.thinkingLevels = undefined;
      }
      if (r.command === "get_session_stats" && r.data) {
        draft.contextUsage = r.data.contextUsage;
        draft.sessionUsage = { tokens: r.data.tokens, cost: r.data.cost };
      }
      if (r.command === "get_available_thinking_levels" && Array.isArray(r.data?.levels))
        draft.thinkingLevels = r.data.levels;
      if (r.command === "get_available_models" && Array.isArray(r.data?.models)) {
        draft.modelCaps = Object.fromEntries(
          r.data.models.map((m) => [`${m.provider}/${m.id}`, capsOf(m)] as const),
        );
      }
      return;
    }
    case "extension_ui_request":
      // 对话框方法阻塞扩展、等前端回答；即发即弃的方法里只处理 primus:* 数据（setWidget），其余这里不处理
      if (record.method === "setWidget") {
        applyWidget(draft, record.widgetKey, record.widgetLines);
        return;
      }
      if (isDialogRequest(record) && !draft.uiRequests.some((x) => x.id === record.id))
        draft.uiRequests.push(record);
      return;
    case "agent_start":
      draft.running = true;
      draft.lastError = undefined;
      // 新一轮：上一轮的重试结果不再适用（重试中途 Core 继续运行时保留）
      if (!draft.retry) draft.retryResult = undefined;
      return;
    case "agent_settled":
      draft.running = false;
      draft.settledTurns += 1;
      draft.lastTurnAborted = record.aborted === true;
      // 自动重试一定在一轮结束前结束（auto_retry_end）；缺号时可能错过了它
      draft.retry = undefined;
      endStream(draft);
      // 一轮结束（含被停止）后，扩展不会再等这些对话框的回答
      draft.uiRequests = [];
      return;
    case "message_start": {
      // 复制一份再累积增量：不改动记录本身（记录可能被其他地方持有）
      draft.messages.push(structuredClone(record.message));
      draft.streamingMessage = true;
      draft.liveBlocks = [];
      draft.streamBroken = false;
      return;
    }
    case "message_update": {
      if (!draft.streamingMessage || draft.streamBroken) return;
      const last = draft.messages.at(-1);
      if (last?.role !== "assistant" || !Array.isArray(last.content)) return;
      last.usage = record.usage;
      applyUpdate(draft, last.content as TimelineContent[], record.assistantMessageEvent);
      // 重试的请求已经开始输出（内容块事件）：Core 要到这条消息结束才发 auto_retry_end，这里先收起“正在重试”提示；
      // 输出中途再失败时 Core 会发新的 auto_retry_start，提示重新出现。start 等不带 contentIndex 的事件不算开始输出
      if ("contentIndex" in record.assistantMessageEvent) draft.retry = undefined;
      return;
    }
    case "message_end": {
      // message_end 是权威的最终版本，整条替换
      const { message } = record;
      if (draft.streamingMessage && draft.messages.length > 0)
        draft.messages[draft.messages.length - 1] = message;
      else draft.messages.push(message);
      endStream(draft);
      return;
    }
    case "tool_execution_start": {
      const r = record as { toolCallId: string; toolName: string };
      draft.toolRuns[r.toolCallId] = {
        toolCallId: r.toolCallId,
        toolName: r.toolName,
        status: "running",
      };
      return;
    }
    case "tool_execution_update": {
      const r = record as { toolCallId: string; partialResult: ToolResult };
      const run = draft.toolRuns[r.toolCallId];
      if (run) run.result = r.partialResult;
      return;
    }
    case "tool_execution_end": {
      const r = record as { toolCallId: string; result: ToolResult; isError: boolean };
      const run = draft.toolRuns[r.toolCallId];
      if (run) {
        run.result = r.result;
        run.status = r.isError ? "error" : "done";
      }
      return;
    }
    case "auto_retry_start":
      draft.retry = {
        attempt: record.attempt,
        maxAttempts: record.maxAttempts,
        delayMs: record.delayMs,
        errorMessage: record.errorMessage,
        at: Date.now(),
      };
      draft.retryResult = undefined;
      return;
    case "auto_retry_end":
      draft.retry = undefined;
      draft.retryResult = {
        attempt: record.attempt,
        success: record.success,
        ...(record.finalError !== undefined ? { finalError: record.finalError } : {}),
      };
      return;
    case "compaction_start":
      draft.compacting = true;
      return;
    case "compaction_end":
      draft.compacting = false;
      return;
    case "thinking_level_changed":
      // Core 实际生效的强度（切换模型时夹取等），与 get_state 一致
      draft.thinkingLevel = record.level;
      return;
    case "queue_update":
      // 只用插话队列：前端不使用 follow_up（运行中发送一律插话）
      draft.steering = [...record.steering];
      return;
    default:
      return;
  }
}

/** RPC 客户端交付的一段记录（一个批次去重后的内容） */
export interface RecordChunk {
  records: readonly CoreRecord[];
  /** 这段之前有记录丢失：标记重建，由 RPC 客户端发出 get_messages + get_state */
  gap: boolean;
}

/** 按顺序合并若干段记录（纯函数）。批次去重与缺口检测由 RPC 客户端负责（src/rpc） */
export function applyChunks(state: SessionState, chunks: readonly RecordChunk[]): SessionState {
  return produce(state, (draft) => {
    for (const chunk of chunks) {
      if (chunk.gap) {
        draft.needsResync = true;
        // 流式途中丢了记录：这条消息之后的增量不再可信（见 streamBroken）
        if (draft.streamingMessage) {
          draft.streamBroken = true;
          draft.liveBlocks = [];
        }
      }
      for (const record of chunk.records) applyRecord(draft, record);
    }
  });
}

export type SessionStore = ReturnType<typeof createSessionStore>;

/** 用户回答（或关闭）了一个扩展对话框：从待回答列表中移除 */
export function dismissUiRequest(state: SessionState, id: string): SessionState {
  return { ...state, uiRequests: state.uiRequests.filter((x) => x.id !== id) };
}

/** 模型或思考强度切换成功后更新显示 */
export function withModel(
  state: SessionState,
  model: { provider: string; id: string } | undefined,
  thinkingLevel: string | undefined,
): SessionState {
  return {
    ...state,
    ...(model ? { model } : {}),
    ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
  };
}

/** 为一个打开的会话创建独立 store；关闭会话时丢弃即可 */
export function createSessionStore() {
  return createStore<SessionState>()(() => initialSessionState);
}
