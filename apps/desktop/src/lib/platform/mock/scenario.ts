import {
  type AgentMessage,
  type AskData,
  type AssistantMessage,
  CONTINUE_COMMAND,
  type CoreRecord,
  type ImageContent,
  PLAN_SUBMIT_TOOL,
  type PlanDoc,
  type PlanSubmitDetails,
  type Usage,
} from "@primus/protocol";

// 脚本化的假 Core 事件流：按 Core JSON 事件流规范（json.md）生成一轮完整运行，
// 包含思考、文本流式输出、一次工具调用与工具结果、第二轮回答，最后 agent_end + agent_settled。

const MODEL = { provider: "mock", model: "mock-model", api: "mock" };

export function usage(input: number, output: number): Usage {
  return {
    input,
    output,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: input + output,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

/** 把文本切成若干增量片段，模拟流式输出 */
export function chunk(text: string, size = 6): string[] {
  const parts: string[] = [];
  const chars = Array.from(text); // 按码点切分，不拆开代理对
  for (let i = 0; i < chars.length; i += size) parts.push(chars.slice(i, i + size).join(""));
  return parts;
}

function streamText(
  records: CoreRecord[],
  kind: "text" | "thinking",
  contentIndex: number,
  text: string,
  u: Usage,
): void {
  records.push({
    type: "message_update",
    usage: u,
    assistantMessageEvent: { type: `${kind}_start`, contentIndex },
  });
  for (const delta of chunk(text)) {
    records.push({
      type: "message_update",
      usage: u,
      assistantMessageEvent: { type: `${kind}_delta`, contentIndex, delta },
    });
  }
  records.push({
    type: "message_update",
    usage: u,
    assistantMessageEvent: { type: `${kind}_end`, contentIndex, content: text },
  });
}

export interface ScenarioResult {
  records: CoreRecord[];
  /** 本轮新增的消息（供 get_messages 使用） */
  messages: AgentMessage[];
}

/** 消息里带 `#排版` 时，最终回答换成一段覆盖常见 Markdown 元素的中文示例，用于检查字号层级 */
export const TYPOGRAPHY_TAG = "#排版";
const TYPOGRAPHY_ANSWER = [
  "## 数据说明",
  "",
  "本次共分析 **2,981 条客诉**，时间跨度为 2026 年 1–10 月，字段来自 `complaints_2026.csv` 的 `类别` 与 `created_at` 两列。",
  "",
  "### 月度趋势",
  "",
  "- 3 月达到峰值 **412 条**，主要是 `物流延迟` 类；",
  "- 6 月起回落到每月 250 条左右；",
  "- 运行 `pnpm analyze --month 10` 可以重新生成本节数据。",
  "",
  "| 月份 | 客诉数 | 环比 |",
  "| --- | ---: | ---: |",
  "| 3 月 | 412 | +38% |",
  "| 4 月 | 306 | -26% |",
  "",
  "```ts",
  'const total = rows.filter((r) => r.类别 !== "咨询").length; // 2981',
  "```",
  "",
  "> 注：咨询类工单不计入客诉。",
].join("\n");

/** 消息里带 `#引用` 时，最终回答换成文件引用与网页链接混排的示例，用于检查两者的区分 */
export const REFERENCES_TAG = "#引用";
const REFERENCES_ANSWER = [
  "## 改动位置",
  "",
  "发送逻辑在 [chat-panel.tsx](apps/desktop/src/features/chat/chat-panel.tsx#L42-L58)，回复渲染在 `apps/desktop/src/features/chat/message-content.tsx:120`。",
  "",
  "- 样式：`apps/desktop/src/app/globals.css`；文案：[strings.ts](apps/desktop/src/lib/strings.ts:55)",
  "- 安装包：`C:\\Program Files\\Primus\\Primus.exe`，配置目录 `apps/desktop/src-tauri/`",
  "- 数据与报告：`complaints_2026.csv`、`docs/用户手册.pdf`、`assets/icon.png`、[发布说明](docs/release-notes.md)",
  "- 各类文件：`src-tauri/src/main.rs`、`scripts/render.py`、`package.json`、`Cargo.toml`、`.github/workflows/ci.yml`、`scripts/install.ps1`、`scripts/build.sh`、`db/schema.sql`、`public/index.html`",
  "- 办公与媒体：`docs/方案.docx`、`reports/月报.xlsx`、`slides/汇报.pptx`、`release/primus.zip`、`media/demo.mp4`、`media/提示音.mp3`、`assets/logo.svg`、`notes.txt`、`src/`",
  "",
  "参考资料：[Markdown 规范](https://spec.commonmark.org/0.31.2/) 与 https://github.com/markdown-it/markdown-it 。",
  "",
  "普通代码不会被当成文件：`console.log`、`pnpm install`、`rows.filter`。",
].join("\n");

/** 为一次 prompt 生成完整事件序列 */
/** 消息里带 `#写入` 时，工具调用换成 write（相对路径 notes.md），用于检查写入文件后不会自动打开预览 */
export const WRITE_TAG = "#写入";

export function promptScenario(prompt: string, now: number): ScenarioResult {
  const records: CoreRecord[] = [];
  const messages: AgentMessage[] = [];
  const toolCallId = `call_mock_${now}`;
  const writes = prompt.includes(WRITE_TAG);
  const thinking = writes
    ? "用户发来了一条消息。先把笔记写进工作区，再回答。"
    : "用户发来了一条消息。先看看工作区里有什么，再回答。";
  const firstText = writes ? "我先把笔记写入 notes.md。" : "我先查看一下工作区的文件。";
  const toolName = writes ? "write" : "read";
  const toolArgs = writes ? { path: "notes.md", content: "# 笔记" } : { path: "README.md" };
  const toolOutput = writes
    ? "已写入 notes.md。"
    : "# 示例工作区\n\n这是 mock 平台返回的假文件内容。";
  const answer = prompt.includes(TYPOGRAPHY_TAG)
    ? TYPOGRAPHY_ANSWER
    : prompt.includes(REFERENCES_TAG)
      ? REFERENCES_ANSWER
      : `这是来自 mock 平台的模拟回答（浏览器预览模式，没有连接真实内核）。\n\n你刚才说：「${prompt}」\n\n${writes ? "已在工作区写入 notes.md。" : "工作区里有一个 README.md，内容是示例文本。"}`;

  const user: AgentMessage = { role: "user", content: prompt, timestamp: now };
  messages.push(user);
  records.push({ type: "agent_start" }, { type: "turn_start" });
  records.push({ type: "message_start", message: user }, { type: "message_end", message: user });

  // 第一轮：思考 + 文本 + 工具调用
  const u1 = usage(120, 40);
  const first: AssistantMessage = {
    role: "assistant",
    content: [
      { type: "thinking", thinking },
      { type: "text", text: firstText },
      { type: "toolCall", id: toolCallId, name: toolName, arguments: toolArgs },
    ],
    stopReason: "toolUse",
    usage: u1,
    timestamp: now + 1,
    ...MODEL,
  };
  records.push({
    type: "message_start",
    message: { ...first, content: [], stopReason: "pending" },
  });
  streamText(records, "thinking", 0, thinking, u1);
  streamText(records, "text", 1, firstText, u1);
  records.push({
    type: "message_update",
    usage: u1,
    assistantMessageEvent: {
      type: "toolcall_start",
      contentIndex: 2,
      id: toolCallId,
      toolName,
    },
  });
  for (const delta of chunk(JSON.stringify(toolArgs), 8)) {
    records.push({
      type: "message_update",
      usage: u1,
      assistantMessageEvent: { type: "toolcall_delta", contentIndex: 2, delta },
    });
  }
  records.push({
    type: "message_update",
    usage: u1,
    assistantMessageEvent: {
      type: "toolcall_end",
      contentIndex: 2,
      toolCall: { type: "toolCall", id: toolCallId, name: toolName, arguments: toolArgs },
    },
  });
  records.push({ type: "message_end", message: first });
  messages.push(first);

  // 工具执行
  const result = { content: [{ type: "text" as const, text: toolOutput }], details: {} };
  records.push({ type: "tool_execution_start", toolCallId, toolName, args: toolArgs });
  records.push({
    type: "tool_execution_update",
    toolCallId,
    toolName,
    args: toolArgs,
    partialResult: { content: [{ type: "text", text: "# 示例工作区" }], details: {} },
  });
  records.push({
    type: "tool_execution_end",
    toolCallId,
    toolName,
    result,
    isError: false,
  });
  const toolResult: AgentMessage = {
    role: "toolResult",
    toolCallId,
    toolName,
    content: result.content,
    isError: false,
    timestamp: now + 2,
  };
  records.push({ type: "message_start", message: toolResult });
  records.push({ type: "message_end", message: toolResult });
  messages.push(toolResult);
  records.push({ type: "turn_end", message: first, toolResults: [toolResult] });

  // 第二轮：最终回答
  const u2 = usage(220, 80);
  const second: AssistantMessage = {
    role: "assistant",
    content: [{ type: "text", text: answer }],
    stopReason: "stop",
    usage: u2,
    timestamp: now + 3,
    ...MODEL,
  };
  records.push({ type: "turn_start" });
  records.push({
    type: "message_start",
    message: { ...second, content: [], stopReason: "pending" },
  });
  streamText(records, "text", 0, answer, u2);
  records.push({ type: "message_end", message: second });
  messages.push(second);
  records.push({ type: "turn_end", message: second, toolResults: [] });

  records.push({ type: "agent_end", messages: messages.slice(), willRetry: false });
  records.push({ type: "agent_settled", aborted: false });
  return { records, messages };
}

// ---------- 回复出错（浏览器预览演示错误卡片与自动重试） ----------

/**
 * 消息里带 `#错误:<类别>` 时 mock 返回对应的失败回复。错误文本仿照 Core 的真实写法
 * （`{provider} API error ({status}): {body}`，连接错误只剩 `Connection error.`）。
 * `重试` 演示自动重试 3 次后仍失败（可点“停止重试”），`重试成功` 演示重试一次后成功
 */
export const MOCK_ERROR_KINDS = [
  "连接",
  "拒绝",
  "认证",
  "限流",
  "服务端",
  "请求",
  "未知",
  "重试",
  "重试成功",
] as const;
export type MockErrorKind = (typeof MOCK_ERROR_KINDS)[number];

/**
 * 继续（/primus-continue）：与普通回复相同，但开头是一条不显示的自定义消息而不是用户消息，
 * 与真实扩展 sendMessage({ display: false }, { triggerTurn: true }) 的事件一致
 */
export function continueScenario(now: number): ScenarioResult {
  const base = promptScenario("继续", now);
  const custom: AgentMessage = {
    role: "custom",
    customType: CONTINUE_COMMAND,
    content: "继续",
    display: false,
    timestamp: now,
  };
  const swap = (m: AgentMessage) => (m.role === "user" ? custom : m);
  return {
    ...base,
    messages: base.messages.map(swap),
    records: base.records.map((r) =>
      r.type === "message_start" || r.type === "message_end"
        ? { ...r, message: swap(r.message) }
        : r,
    ),
  };
}

/**
 * 插话写入对话（Core 在下一次模型请求前投递 steer）：清空插话队列 → 一条用户消息 → 一段简短回答。
 * 插在当前一轮的 agent_end 之前，与真实 Core 在同一轮内继续一致
 */
export function steerRecords(
  items: readonly { text: string; images?: ImageContent[] }[],
  now: number,
  remaining: readonly string[] = [],
): CoreRecord[] {
  const records: CoreRecord[] = [{ type: "queue_update", steering: [...remaining], followUp: [] }];
  items.forEach(({ text, images }, i) => {
    // 带图片的插话与 Core 一致：正文与图片一起写进用户消息
    const content = images?.length ? [{ type: "text" as const, text }, ...images] : text;
    const user: AgentMessage = { role: "user", content, timestamp: now + i * 2 };
    const answer = `收到补充：「${text}」，接下来按这个要求继续。`;
    const u = usage(260, 30);
    const reply: AssistantMessage = {
      role: "assistant",
      content: [{ type: "text", text: answer }],
      stopReason: "stop",
      usage: u,
      timestamp: now + i * 2 + 1,
      ...MODEL,
    };
    records.push({ type: "turn_start" });
    records.push({ type: "message_start", message: user }, { type: "message_end", message: user });
    records.push({
      type: "message_start",
      message: { ...reply, content: [], stopReason: "pending" },
    });
    streamText(records, "text", 0, answer, u);
    records.push({ type: "message_end", message: reply });
    records.push({ type: "turn_end", message: reply, toolResults: [] });
  });
  return records;
}

export function mockErrorKind(prompt: string): MockErrorKind | undefined {
  const m = /#错误[:：](\S+)/.exec(prompt);
  return MOCK_ERROR_KINDS.find((k) => k === m?.[1]);
}

/** 这些演示属于网络不通：mock 的“检测连接”（providerFetchModels）同样失败 */
export const MOCK_NETWORK_DOWN: ReadonlySet<MockErrorKind> = new Set(["连接", "拒绝", "重试"]);

function errorText(kind: MockErrorKind, provider: string): string {
  switch (kind) {
    case "拒绝":
      return "Connection error. (connect ECONNREFUSED 127.0.0.1:3304)";
    case "认证":
      return `${provider} API error (401): {"error":{"message":"Incorrect API key provided: mock****c74e","type":"invalid_request_error","code":"invalid_api_key"}}`;
    case "限流":
      return `${provider} API error (429): {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed the rate limit for your organization of 50 requests per minute."}}`;
    case "服务端":
      return `${provider} API error (529): {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}`;
    case "请求":
      return `${provider} API error (400): {"error":{"message":"The model \`mock-9\` does not exist or you do not have access to it.","type":"invalid_request_error"}}`;
    case "未知":
      return "Unexpected end of JSON input";
    default:
      return "Connection error.";
  }
}

/** 一段延时后推送的记录；`cancel` 为在这段等待中被 abort_retry / abort 时补上的记录 */
export interface ScenarioStep {
  delayMs: number;
  records: CoreRecord[];
  cancel?: CoreRecord[];
}

/** 失败回复的事件序列：第一段立即推送，其余按 delayMs 依次推送 */
export function errorScenario(
  kind: MockErrorKind,
  prompt: string,
  now: number,
  model: { provider: string; id: string },
): { steps: ScenarioStep[]; user: AgentMessage } {
  const user: AgentMessage = { role: "user", content: prompt, timestamp: now };
  const failed = (attempt: number, text: string): AssistantMessage => ({
    role: "assistant",
    content: [],
    stopReason: "error",
    errorMessage: text,
    usage: usage(0, 0),
    timestamp: now + attempt * 10,
    durationMs: kind === "连接" || kind === "重试" ? 10_412 : 1_284,
    api: "openai-responses",
    provider: model.provider,
    model: model.id,
    ...(kind === "服务端"
      ? {
          diagnostics: [
            {
              type: "provider_error",
              timestamp: now + 5,
              error: { name: "APIError", message: "Overloaded", code: 529 },
              details: { requestId: "req_mock_8f3a", retryAfter: "2" },
            },
          ],
        }
      : {}),
  });
  const attemptRecords = (m: AssistantMessage): CoreRecord[] => [
    { type: "message_start", message: { ...m, stopReason: "pending" } },
    { type: "message_end", message: m },
    { type: "turn_end", message: m, toolResults: [] },
  ];
  const start: CoreRecord[] = [
    { type: "agent_start" },
    { type: "turn_start" },
    { type: "message_start", message: user },
    { type: "message_end", message: user },
  ];
  const settled = (m: AssistantMessage): CoreRecord[] => [
    { type: "agent_end", messages: [user, m], willRetry: false },
    { type: "agent_settled", aborted: false },
  ];
  const text = errorText(kind, model.provider);

  if (kind !== "重试" && kind !== "重试成功") {
    const m = failed(0, text);
    return {
      user,
      steps: [{ delayMs: 0, records: [...start, ...attemptRecords(m), ...settled(m)] }],
    };
  }

  // 自动重试：与 Core 默认设置一致（最多 3 次，间隔 2s 起指数递增）；预览放慢一点便于观察
  const maxAttempts = kind === "重试" ? 3 : 1;
  const delays = [3000, 6000, 12000];
  const steps: ScenarioStep[] = [];
  let records: CoreRecord[] = [...start];
  let last = failed(0, text);
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    records.push(...attemptRecords(last), {
      type: "auto_retry_start",
      attempt,
      maxAttempts: 3,
      delayMs: delays[attempt - 1] ?? 2000,
      errorMessage: text,
    });
    // 等待这次重试期间被停止：Core 补上 auto_retry_end（Retry cancelled），本轮以这次失败结束
    steps.push({
      delayMs: attempt === 1 ? 0 : (delays[attempt - 2] ?? 2000),
      records,
      cancel: [
        { type: "auto_retry_end", success: false, attempt, finalError: "Retry cancelled" },
        ...settled(last),
      ],
    });
    records = [{ type: "turn_start" }];
    last = failed(attempt, text);
  }
  const delay = delays[maxAttempts - 1] ?? 2000;
  if (kind === "重试成功") {
    const answer = "重试成功：这是重新请求后得到的回答（mock）。";
    const ok: AssistantMessage = {
      role: "assistant",
      content: [{ type: "text", text: answer }],
      stopReason: "stop",
      usage: usage(120, 30),
      timestamp: now + 100,
      durationMs: 2_310,
      api: "openai-responses",
      provider: model.provider,
      model: model.id,
    };
    steps.push({
      delayMs: delay,
      records: [
        { type: "turn_start" },
        { type: "message_start", message: { ...ok, content: [], stopReason: "pending" } },
        {
          type: "message_update",
          usage: ok.usage,
          assistantMessageEvent: { type: "text_start", contentIndex: 0 },
        },
        {
          type: "message_update",
          usage: ok.usage,
          assistantMessageEvent: { type: "text_end", contentIndex: 0, content: answer },
        },
        { type: "message_end", message: ok },
        { type: "auto_retry_end", success: true, attempt: maxAttempts },
        { type: "turn_end", message: ok, toolResults: [] },
        ...settled(ok),
      ],
    });
  } else {
    steps.push({
      delayMs: delay,
      records: [
        { type: "turn_start" },
        ...attemptRecords(last),
        { type: "auto_retry_end", success: false, attempt: maxAttempts, finalError: text },
        ...settled(last),
      ],
    });
  }
  return { user, steps };
}

// ---------- 计划模式（primus-plan）：浏览器预览演示计划卡片、审批与唇条进度 ----------

/** mock 计划模式提交的计划 */
export const MOCK_PLAN: PlanDoc = {
  title: "给示例工作区加一份 README 目录",
  summary: "README.md 目前只有一段说明，按章节补齐目录，便于新同事快速找到内容。",
  steps: [
    { id: "1", title: "梳理现有章节", files: ["README.md"] },
    { id: "2", title: "生成目录并插入开头", detail: "用二级标题生成锚点链接" },
    { id: "3", title: "检查链接是否都能跳转" },
  ],
  risks: ["标题里有中文标点时锚点可能不一致"],
  verification: ["在预览里逐个点击目录链接"],
  assumptions: ["只处理二级标题"],
};

/** 计划前演示用的 ask_user 提问（primus:ask） */
export const MOCK_ASK: AskData = {
  id: "a1",
  questions: [
    {
      id: "toc_depth",
      header: "目录层级",
      question: "目录要包含哪几级标题？",
      options: [
        { label: "只到二级（推荐）", description: "简洁，适合短 README" },
        { label: "二级和三级", description: "更细，适合章节多的文档" },
      ],
    },
    {
      id: "position",
      header: "位置",
      question: "目录放在哪里？",
      options: [
        { label: "开头说明之后", description: "先看到项目是什么" },
        { label: "最开头", description: "打开就能跳转" },
      ],
    },
  ],
};

/**
 * 按提问的回答调整演示计划：目录层级、位置的选择与自己写的想法都写进计划（步骤说明与前提），
 * 没有回答时就是 MOCK_PLAN
 */
export function mockPlanFromAnswers(
  answers?: Record<string, { selected?: string; other?: string }>,
): PlanDoc {
  if (!answers) return MOCK_PLAN;
  const pick = (id: string) => answers[id]?.selected ?? answers[id]?.other;
  const depth = pick("toc_depth");
  const position = pick("position");
  const deep = depth?.includes("三级") ?? false;
  const steps = MOCK_PLAN.steps.map((step) =>
    step.id === "2"
      ? {
          ...step,
          title: position ? `生成目录并插入${position.replace(/（.*）/, "")}` : step.title,
          detail: deep ? "用二级、三级标题生成锚点链接" : step.detail,
        }
      : step,
  );
  const assumptions = [
    depth ? `目录层级：${depth.replace(/（.*）/, "")}` : (MOCK_PLAN.assumptions?.[0] ?? ""),
    ...(position ? [`目录位置：${position}`] : []),
  ].filter(Boolean);
  return { ...MOCK_PLAN, steps, assumptions };
}

/** 计划模式下的一次 prompt：读取一次文件后调用 plan_submit，停在等待审批（不结束这一轮） */
export function planScenario(
  prompt: string,
  now: number,
  plan: PlanDoc = MOCK_PLAN,
): ScenarioResult & { callId: string } {
  const records: CoreRecord[] = [];
  const messages: AgentMessage[] = [];
  const callId = `call_plan_${now}`;
  const user: AgentMessage = { role: "user", content: prompt, timestamp: now };
  messages.push(user);
  records.push({ type: "agent_start" }, { type: "turn_start" });
  records.push({ type: "message_start", message: user }, { type: "message_end", message: user });
  const u = usage(300, 200);
  const text = "我先看了 README.md 的结构，下面是计划。";
  const first: AssistantMessage = {
    role: "assistant",
    content: [
      { type: "text", text },
      { type: "toolCall", id: callId, name: PLAN_SUBMIT_TOOL, arguments: { ...plan } },
    ],
    stopReason: "toolUse",
    usage: u,
    timestamp: now + 1,
    ...MODEL,
  };
  records.push({
    type: "message_start",
    message: { ...first, content: [], stopReason: "pending" },
  });
  streamText(records, "text", 0, text, u);
  records.push({
    type: "message_update",
    usage: u,
    assistantMessageEvent: {
      type: "toolcall_start",
      contentIndex: 1,
      id: callId,
      toolName: PLAN_SUBMIT_TOOL,
    },
  });
  for (const delta of chunk(JSON.stringify(plan), 24))
    records.push({
      type: "message_update",
      usage: u,
      assistantMessageEvent: { type: "toolcall_delta", contentIndex: 1, delta },
    });
  records.push({ type: "message_end", message: first });
  messages.push(first);
  records.push({
    type: "tool_execution_start",
    toolCallId: callId,
    toolName: PLAN_SUBMIT_TOOL,
    args: { ...plan },
  });
  return { records, messages, callId };
}

/**
 * 审批之后：plan_submit 的结果；批准时再给一段开始执行的回答，最后结束这一轮。
 * cancelled：等待审批时关闭了计划模式，与真实扩展一致记为取消并直接结束这一轮（terminate）
 */
export function planDecisionScenario(
  callId: string,
  decision: { approved: true } | { approved: false; feedback: string } | { cancelled: true },
  now: number,
  plan: PlanDoc = MOCK_PLAN,
): ScenarioResult {
  const records: CoreRecord[] = [];
  const messages: AgentMessage[] = [];
  const cancelled = "cancelled" in decision;
  const approved = !cancelled && decision.approved;
  const details: PlanSubmitDetails = cancelled
    ? { id: "p1", status: "cancelled", plan }
    : decision.approved
      ? { id: "p1", status: "approved", plan }
      : { id: "p1", status: "revising", plan, feedback: decision.feedback };
  const text = cancelled
    ? "用户关闭了计划模式，计划已取消。"
    : decision.approved
      ? "用户已批准计划。"
      : `用户要求修改计划：${decision.feedback}`;
  const result = { content: [{ type: "text" as const, text }], details };
  const isError = !approved;
  records.push({
    type: "tool_execution_end",
    toolCallId: callId,
    toolName: PLAN_SUBMIT_TOOL,
    result,
    isError,
  });
  const toolResult: AgentMessage = {
    role: "toolResult",
    toolCallId: callId,
    toolName: PLAN_SUBMIT_TOOL,
    content: result.content,
    details,
    isError,
    timestamp: now,
  };
  records.push(
    { type: "message_start", message: toolResult },
    { type: "message_end", message: toolResult },
  );
  messages.push(toolResult);
  if (cancelled) {
    records.push({ type: "agent_end", messages: messages.slice(), willRetry: false });
    records.push({ type: "agent_settled", aborted: false });
    return { records, messages };
  }
  const answer = approved
    ? "计划已批准，开始第 1 步：梳理现有章节。（mock 演示到此为止）"
    : "好的，我按你的意见修改计划。（mock 演示到此为止，可以再次发送消息重新生成计划）";
  const u = usage(500, 60);
  const reply: AssistantMessage = {
    role: "assistant",
    content: [{ type: "text", text: answer }],
    stopReason: "stop",
    usage: u,
    timestamp: now + 1,
    ...MODEL,
  };
  records.push({ type: "turn_start" });
  records.push({
    type: "message_start",
    message: { ...reply, content: [], stopReason: "pending" },
  });
  streamText(records, "text", 0, answer, u);
  records.push({ type: "message_end", message: reply });
  messages.push(reply);
  records.push({ type: "turn_end", message: reply, toolResults: [] });
  records.push({ type: "agent_end", messages: messages.slice(), willRetry: false });
  records.push({ type: "agent_settled", aborted: false });
  return { records, messages };
}
