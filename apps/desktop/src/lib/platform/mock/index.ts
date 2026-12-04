import {
  type AgentMessage,
  ASK_WIDGET,
  type AssistantContent,
  type AssistantMessage,
  CHANGE_DIFF_COMMAND,
  CHANGE_DIFF_WIDGET,
  CHANGES_WIDGET,
  type ChangedFile,
  CONTEXT_STATS_COMMAND,
  CONTEXT_STATS_WIDGET,
  CONTINUE_COMMAND,
  type ContextStatsData,
  type CoreRecord,
  type ImageContent,
  PLAN_COMMAND,
  PLAN_WIDGET,
  type PlanData,
  type PlanDoc,
  type PlanPhase,
  RESTORE_COMMAND,
  REVERT_FILE_COMMAND,
  type RpcCommand,
  type RpcResponse,
  type RpcSlashCommand,
  type SubagentSettings,
  TODO_WIDGET,
  type TodoItem,
} from "@primus/protocol";
import {
  AUTH_NOT_AVAILABLE,
  type AuthStatus,
  type BatchListener,
  DEFAULT_NOTIFICATION_SETTINGS,
  type ModelSummary,
  type ModelsInfo,
  type NotificationSettings,
  type Platform,
  PlatformError,
  type ProviderApi,
  type ProviderModel,
  type ProvidersChanged,
  type ProviderView,
  type ScheduleRun,
  type ScheduleTask,
  type SessionIndexEvent,
  type SessionSummary,
  type SpeechEvent,
  UPDATE_BUSY,
  type UpdateStatus,
  type WorkspaceInfo,
} from "../types";
import { createMockCapabilities } from "./capabilities";
import { MOCK_CHANGED_FILES, mockChangeDiff, mockChanges, mockRevert } from "./checkpoint";
import { createMockKnowledgeClient } from "./knowledge";
import { createMockMarket } from "./market";
import {
  continueScenario,
  errorScenario,
  MOCK_ASK,
  MOCK_NETWORK_DOWN,
  MOCK_PLAN,
  mockErrorKind,
  mockPlanFromAnswers,
  planDecisionScenario,
  planScenario,
  promptScenario,
  type ScenarioStep,
  steerRecords,
} from "./scenario";
import { mockSubagentTranscript } from "./subagent";
import { buildMockUsageHeatmap, buildMockUsageStats } from "./usage";

// 浏览器预览用的 mock 平台（第 16.1.1 节）：不依赖 Tauri 与 Rust，
// 会话命令由脚本化的假 Core 处理，事件按"每 16ms 一批"推送，与薄壳的合批节奏一致（第 16.4 节）。

export interface MockOptions {
  /** 批次间隔，默认 16ms */
  intervalMs?: number;
  /** 每批最多几条记录，默认 4 */
  batchSize?: number;
  /** 时钟（测试可注入） */
  now?: () => number;
  /** 模拟薄壳与前端之间丢失批次：返回 true 的批次照常占用序号但不推送（测试缺口重建） */
  dropBatch?: (seq: number, records: readonly CoreRecord[]) => boolean;
  /** 模拟内核卡死：返回 true 的命令不回 response（测试超时） */
  stallCommand?: (cmd: RpcCommand) => boolean;
  /** 模拟命令失败：返回字符串的命令回失败响应（error 为该字符串），不执行（测试回滚） */
  failCommand?: (cmd: RpcCommand) => string | undefined;
  /**
   * 模拟更新源上的最新版本：比当前版本（0.0.0-mock）新时，“立即检查”会经过下载进度后得到待装版本。
   * 默认没有新版本（检查结果为已是最新）
   */
  latestVersion?: string;
  /** 读取一张图片附件的模拟耗时，默认 700ms（测试可调小） */
  attachmentDelayMs?: number;
  /** 模拟听写每一步（音量、逐字识别）的间隔，默认 90ms */
  speechStepMs?: number;
  /** 模拟“获取模型”的网络耗时，默认 600ms（测试可调小） */
  fetchDelayMs?: number;
}

/** mock 能“读取”的图片扩展名（与薄壳支持的格式一致） */
const MOCK_IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp)$/i;

/** 1×1 透明 PNG：mock 图片附件发给假 Core 的数据（不会真的被识别） */
const MOCK_PNG_1PX =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

/** 按路径生成一张渐变占位缩略图（SVG data URL），不同文件颜色不同 */
export function mockThumb(path: string): string {
  let h = 0;
  for (const ch of path) h = (h * 31 + ch.charCodeAt(0)) % 360;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="112" height="112"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${h},80%,72%)"/><stop offset="1" stop-color="hsl(${(h + 50) % 360},70%,48%)"/></linearGradient></defs><rect width="112" height="112" fill="url(#g)"/><circle cx="78" cy="38" r="14" fill="rgba(255,255,255,.75)"/><path d="M0 112 L40 60 L66 90 L84 72 L112 112Z" fill="rgba(0,0,0,.28)"/></svg>`;
  return `data:image/svg+xml;base64,${btoa(svg)}`;
}

/** mock 听写的台词：逐字作为临时结果推送，每句结束时定稿 */
const MOCK_SPEECH = ["帮我看下这张截图里的布局问题，", "对照需求说明改一下。"];

/** 浏览器预览的账号状态：账号服务接入前恒为未登录、不可登录（与薄壳一致） */
const MOCK_AUTH: AuthStatus = { loggedIn: false, account: null, loginAvailable: false };

/** mock 内部保存的渠道（含密钥；对外只给出 hasKey / keyHint，与薄壳一致） */
interface MockProvider {
  id: string;
  name: string;
  api: ProviderApi;
  baseUrl: string;
  enabled: boolean;
  models: ProviderModel[];
  apiKey: string | null;
}

/** 内置渠道的种子配置（与薄壳 `builtin.rs` 同名同协议；地址只是占位，真实地址只在 `builtin.rs` 的 `SEED_BASE_URL`） */
const MOCK_SEED_ID = "ioply";
const MOCK_SEED_API: ProviderApi = "openai-responses";
const MOCK_SEED_BASE_URL = "https://ioply.example/v1";

/** 与薄壳 `is_pristine_builtin` 一致：未被修改且启用的内置渠道隐藏，不能修改或删除 */
const isPristineBuiltin = (p: Pick<MockProvider, "id" | "name" | "api" | "baseUrl" | "enabled">) =>
  p.id === MOCK_SEED_ID &&
  p.name === MOCK_SEED_ID &&
  p.api === MOCK_SEED_API &&
  p.baseUrl === MOCK_SEED_BASE_URL &&
  p.enabled;

/** 预置渠道（与薄壳首次启动写入的内置渠道同名；地址、密钥只是占位，模型只是示意，不连接任何端点） */
const MOCK_SEED_PROVIDERS: MockProvider[] = [
  {
    id: MOCK_SEED_ID,
    name: MOCK_SEED_ID,
    api: MOCK_SEED_API,
    baseUrl: MOCK_SEED_BASE_URL,
    enabled: true,
    apiKey: "mock-placeholder-key-c74e",
    models: [
      {
        id: "mock-large",
        name: "Mock 大模型",
        reasoning: true,
        input: ["text", "image"],
        contextWindow: 1_000_000,
        maxTokens: 128_000,
      },
      {
        id: "mock-fast",
        name: "Mock 快速模型",
        reasoning: false,
        input: ["text"],
        contextWindow: 128_000,
        maxTokens: 16_384,
      },
    ],
  },
];

/** mock 的“获取模型”返回的服务端列表（新模型按薄壳的默认参数） */
const MOCK_FETCHED_IDS: { id: string; name?: string }[] = [
  { id: "mock-large", name: "Mock 大模型" },
  { id: "mock-fast", name: "Mock 快速模型" },
  { id: "mock-coder", name: "Mock 编程模型" },
  { id: "mock-vision" },
];

/** 获取模型时用这个密钥模拟“密钥无效”（浏览器预览与测试用） */
export const MOCK_BAD_KEY = "bad";

const PROVIDER_MODEL_KEYS = ["id", "name", "reasoning", "input", "contextWindow", "maxTokens"];

/** 与薄壳一致的渠道 ID 生成：ASCII 字母数字转小写，其余折成 `-`；非字母开头加 `p-` */
function providerSlug(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!slug) return "provider";
  return /^[a-z]/.test(slug) ? slug : `p-${slug}`;
}

/** 密钥末 4 位；短于 8 个字符时不提示（与薄壳一致） */
function keyHint(key: string | null): string | null {
  return key && key.length >= 8 ? key.slice(-4) : null;
}

function toSummary(p: MockProvider, m: ProviderModel): ModelSummary {
  return {
    key: `${p.id}/${m.id}`,
    provider: p.id,
    id: m.id,
    name: m.name,
    api: p.api,
    reasoning: m.reasoning,
    image: m.input.includes("image"),
    contextWindow: m.contextWindow,
    maxTokens: m.maxTokens,
  };
}

/** get_state / set_model 响应里的模型对象（字段按 Core 的 Model，只填界面用到的） */
function mockModel(key: string, m: ModelSummary | undefined) {
  // 只按第一个 `/` 拆分：模型 ID 可以含 `/`（如 moonshotai/kimi-k3）
  const slash = key.indexOf("/");
  const provider = slash >= 0 ? key.slice(0, slash) : "";
  const id = slash >= 0 ? key.slice(slash + 1) : key;
  return {
    id: m?.id ?? id,
    name: m?.name ?? id,
    api: m?.api ?? "openai-responses",
    provider: m?.provider ?? provider,
    baseUrl: "https://mock.invalid",
    reasoning: m?.reasoning ?? false,
    input: m?.image ? ["text", "image"] : ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: m?.contextWindow ?? 128_000,
    maxTokens: m?.maxTokens ?? 16_384,
  };
}

/** primus-context-stats 的示例清单（与真实扩展同形：只有名称，不含估算） */
export const MOCK_CONTEXT_STATS: ContextStatsData = {
  groups: [
    { key: "systemTools", items: ["bash", "edit", "find", "grep", "read", "write"] },
    {
      key: "mcpTools",
      items: [
        "mcp__docs__fetch_page",
        "mcp__docs__search",
        "mcp__github__get_pull_request",
        "mcp__github__list_issues",
      ],
    },
    { key: "skills", items: ["docx", "frontend-design", "pdf", "xlsx"] },
    {
      key: "memoryFiles",
      items: [
        "C:\\Users\\mock\\示例工作区\\AGENTS.md",
        "C:\\Users\\mock\\示例工作区\\web\\AGENTS.md",
      ],
    },
  ],
  usedTools: [
    { name: "read", count: 6 },
    { name: "bash", count: 3 },
    { name: "edit", count: 2 },
    { name: "mcp__docs__search", count: 1 },
  ],
};

/** mock 的系统提示词与工具声明占用（与真实 Core 一样，上下文占用含系统提示词与工具；mock 里取一个固定值） */
const MOCK_CONTEXT_BASE = 26_000;

/** mock 内核注册的扩展命令（get_commands） */
const MOCK_COMMANDS: RpcSlashCommand[] = [
  "primus-mode",
  CONTEXT_STATS_COMMAND,
  PLAN_COMMAND,
  CONTINUE_COMMAND,
  REVERT_FILE_COMMAND,
  RESTORE_COMMAND,
  CHANGE_DIFF_COMMAND,
].map((name) => ({
  name,
  source: "extension",
  sourceInfo: { path: "primus-bundle.js", source: "local", scope: "user", origin: "top-level" },
}));

/** 队列项：记录本身，或推送时才生成的记录（get_messages 的响应在推送那一刻取历史快照） */
type Queued = CoreRecord | (() => CoreRecord);

interface MockSession {
  key: string;
  /** 检查点演示的变更清单；第一轮普通对话前为 undefined */
  changes?: ChangedFile[];
  /** 会话文件路径（mock 中只是标识），新会话首条消息定稿后才进入索引，与 Core 落盘时机一致 */
  path: string;
  workspace: string;
  onBatch: BatchListener;
  seq: number;
  messages: AgentMessage[];
  queue: Queued[];
  /** 立即推送的记录（插话入队、清空队列的快照），按提交顺序先于 queue 投递 */
  urgent: Queued[];
  timer: ReturnType<typeof setTimeout> | undefined;
  streaming: boolean;
  closed: boolean;
  /** 本轮已推送的事件（abort 时据此拼出被中止的消息） */
  delivered: CoreRecord[];
  /** 本轮已在中止中（结束事件已排队）：再次 abort 只排一条响应，不再丢弃队列 */
  aborting: boolean;
  /** 当前模型（`provider/modelId`）与思考强度 */
  model: string;
  thinkingLevel: string;
  /** 自动压缩开关（set_auto_compaction） */
  autoCompaction: boolean;
  /** 刚压缩过：下一次回复前上下文占用未知（tokens 为 null，与 Core 一致） */
  compacted: boolean;
  /** 演示自动重试：等待中的下一段事件；abort_retry / abort 时取消并推送它的 cancel */
  pendingStep?: { timer: ReturnType<typeof setTimeout>; step: ScenarioStep };
  /** 计划模式（primus-plan）的阶段；缺省为 off */
  planPhase?: PlanPhase;
  /** 等待审批的 plan_submit 调用 ID */
  planCall?: string;
  /** 计划模式里已经问过一次 ask_user（mock 只在第一次计划前问） */
  asked?: boolean;
  /** 等待回答的 ask_user：回答后用这条消息继续生成计划 */
  askPrompt?: string;
  /** 当前计划（按提问的回答调整过的演示计划） */
  plan?: PlanDoc;
  /** 运行中收到的插话（prompt + streamingBehavior: "steer"）：推送到本轮 agent_end 前时写进对话 */
  /** 待写入的插话（含图片），queue_update 只报文字 */
  steering: { text: string; images?: ImageContent[] }[];
  /** 本轮 agent_end 已推送、尚未 agent_settled：此时插话已无法在本轮写入，不再受理 */
  ending: boolean;
}

const MOCK_WORKSPACE = "C:\\Users\\mock\\示例工作区";
const MOCK_SESSIONS_DIR = "C:\\Users\\mock\\data\\sessions";
/** 与薄壳一致的分页大小 */
const MOCK_PAGE_SIZE = 50;
/** 与薄壳一致：少于这么多字符的查询只匹配会话名与首条用户消息（trigram 分词的下限） */
const MOCK_FULL_TEXT_MIN_CHARS = 3;

/** 键集游标 `<毫秒>:<路径>`（与薄壳 session_index 的 parse_cursor 一致）；解析不了时为 undefined（按第一页处理） */
function parseCursor(cursor: string): { updatedAt: number; path: string } | undefined {
  const i = cursor.indexOf(":");
  if (i < 0) return undefined;
  const time = cursor.slice(0, i);
  if (!/^-?\d+$/.test(time)) return undefined;
  return { updatedAt: Number(time), path: cursor.slice(i + 1) };
}

/** 消息正文（字符串或 text 块），供 mock 索引标题与搜索 */
function messageText(m: AgentMessage): string {
  const content = (m as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((c: { type?: string; text?: string }) => (c.type === "text" ? (c.text ?? "") : ""))
    .join(" ");
}

/** mock 的打开文件：可执行与脚本类扩展名（与薄壳 open_path.rs 的 RISKY_EXTENSIONS 同步） */
const MOCK_RISKY = new RegExp(
  `\\.(?:${[
    "exe",
    "com",
    "scr",
    "pif",
    "cpl",
    "msc",
    "msi",
    "msp",
    "msix",
    "msixbundle",
    "appx",
    "appxbundle",
    "appinstaller",
    "application",
    "gadget",
    "bat",
    "cmd",
    "ps1",
    "psm1",
    "psd1",
    "ps1xml",
    "psc1",
    "vbs",
    "vbe",
    "js",
    "jse",
    "wsf",
    "wsh",
    "ws",
    "hta",
    "jar",
    "reg",
    "inf",
    "lnk",
    "url",
    "scf",
    "library-ms",
    "settingcontent-ms",
    "diagcab",
    "app",
    "command",
    "tool",
    "workflow",
    "terminal",
    "sh",
    "run",
    "py",
    "pyw",
    "pyz",
    "pyc",
    "pyo",
    "pl",
    "rb",
    "jnlp",
    "appref-ms",
    "chm",
    "sct",
    "wsc",
    "xll",
    "iso",
    "img",
    "vhd",
    "vhdx",
  ].join("|")})[. ]*$`,
  "i",
);

/** mock 的路径校验：只认绝对路径（含 `~/`），拒绝空路径、超长与含控制字符的路径、网址与网络路径（与薄壳的错误文案一致） */
/** mock 的文件夹判断：以分隔符结尾，或最后一段没有扩展名 */
const MOCK_DIR = /(?:[\\/]|(?:^|[\\/])[^\\/.]+)$/;
/** 与薄壳 preview.rs 的 DOCUMENT / IMAGE_BYTES / MEDIA 扩展名一致 */
const MOCK_PREVIEW_BYTES =
  /\.(docx|pptx|xlsx|xlsm|pdf|gif|ico|avif|mp3|wav|ogg|oga|opus|m4a|aac|flac|mp4|m4v|webm|mov|ogv)$/i;

function mockAbsolutePath(path: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: 与薄壳一致，拒绝控制字符
  if (!path || [...path].length > 4096 || /[\u0000-\u001f\u007f-\u009f]/.test(path)) {
    throw new Error("路径格式不正确");
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]+:/.test(path) || path.includes("://")) {
    throw new Error("只能打开本机文件，不能打开网址");
  }
  if (/^[\\/]{2}/.test(path)) throw new Error("不支持打开网络路径或设备路径");
  if (!/^(?:[A-Za-z]:[\\/]|\/|~(?:[\\/]|$))/.test(path)) throw new Error("需要文件的完整路径");
  return path;
}

export function createMockPlatform(options: MockOptions = {}): Platform {
  const intervalMs = options.intervalMs ?? 16;
  const batchSize = options.batchSize ?? 4;
  const now = options.now ?? Date.now;
  const mockKnowledge = createMockKnowledgeClient();
  const sessions = new Map<string, MockSession>();
  const workspaces = new Map<string, WorkspaceInfo>([
    [
      MOCK_WORKSPACE,
      { path: MOCK_WORKSPACE, name: "示例工作区", trusted: true, needsTrust: false },
    ],
  ]);
  // 会话索引（模拟薄壳的 session_index）：会话文件路径 → 摘要与已定稿的消息
  const sessionIndex: SessionSummary[] = [];
  const history = new Map<string, AgentMessage[]>();
  /** 联网设置（浏览器预览只存在内存里） */
  const webSettings = { enabled: true };
  const memorySettings = { enabled: true };
  const MOCK_THINKING_LEVELS = ["low", "high", "xhigh", "max"] as const;
  const THINKING_ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
  const clampMockThinking = (level: string, reasoning: boolean): string => {
    if (!reasoning) return "off";
    if ((MOCK_THINKING_LEVELS as readonly string[]).includes(level)) return level;
    const rank = THINKING_ORDER.indexOf(level as (typeof THINKING_ORDER)[number]);
    if (rank < 0) return MOCK_THINKING_LEVELS[0];
    for (let i = rank; i < THINKING_ORDER.length; i++) {
      const candidate = THINKING_ORDER[i];
      if (candidate && (MOCK_THINKING_LEVELS as readonly string[]).includes(candidate)) {
        return candidate;
      }
    }
    return MOCK_THINKING_LEVELS[MOCK_THINKING_LEVELS.length - 1] ?? "max";
  };
  let subagentSettings: SubagentSettings = {
    thinking: "low",
    maxConcurrency: 3,
    timeoutMinutes: 30,
    maxTurns: 50,
  };
  let notificationSettings: NotificationSettings = { ...DEFAULT_NOTIFICATION_SETTINGS };
  let notificationListener: ((tag: string) => void) | undefined;
  let scheduleTasks: ScheduleTask[] = [];
  let scheduleRunLog: ScheduleRun[] = [];
  let scheduleListener: (() => void) | undefined;
  let indexListener: ((e: SessionIndexEvent) => void) | undefined;
  let indexSeq = 0;
  const notifyIndex = () => {
    indexSeq += 1;
    indexListener?.({ seq: indexSeq });
  };
  /** 消息定稿后更新索引：有用户消息才入索引（Core 在第一条用户消息之前不落盘） */
  const touchIndex = (s: MockSession) => {
    history.set(s.path, s.messages.slice());
    const firstUser = s.messages.find((m) => (m as { role?: string }).role === "user");
    if (!firstUser) return;
    const t = now();
    const entry = sessionIndex.find((x) => x.path === s.path);
    if (entry) {
      entry.updatedAt = t;
      entry.messageCount = s.messages.length;
    } else {
      sessionIndex.push({
        path: s.path,
        id: s.key,
        name: null,
        title: messageText(firstUser).trim().slice(0, 200),
        workspace: s.workspace,
        createdAt: t,
        updatedAt: t,
        messageCount: s.messages.length,
        archived: false,
      });
    }
    notifyIndex();
  };
  const sortedIndex = () =>
    sessionIndex.slice().sort((a, b) => b.updatedAt - a.updatedAt || (a.path < b.path ? 1 : -1));
  // 模型渠道（模拟薄壳的 providers.json + 保险库）：预置 ioply
  let providers: MockProvider[] = structuredClone(MOCK_SEED_PROVIDERS);
  const fetchDelayMs = options.fetchDelayMs ?? 600;
  /** 最近一次演示的是网络类错误：“检测连接”同样连不上（下一次正常发送后恢复） */
  let networkDown = false;
  /** 进入模型配置的模型：启用 + 已存密钥 + 有模型的渠道 */
  const allModels = (): ModelSummary[] =>
    providers
      .filter((p) => p.enabled && p.apiKey)
      .flatMap((p) => p.models.map((m) => toSummary(p, m)));
  const findModel = (key: string) => allModels().find((m) => m.key === key);
  let defaultModel: string | null = "ioply/mock-large";
  const modelsInfo = (): ModelsInfo => {
    const models = allModels();
    const effective =
      defaultModel && models.some((m) => m.key === defaultModel)
        ? defaultModel
        : (models[0]?.key ?? null);
    return {
      version: 1,
      models,
      defaultModel: effective,
      compactionModel: effective,
      titleModel: effective,
      error: models.length === 0 ? "还没有可用的模型：请在设置中添加模型渠道并获取模型列表" : null,
    };
  };
  let modelsListener: ((info: ModelsInfo) => void) | undefined;
  const notifyModels = () => modelsListener?.(modelsInfo());
  const providerView = (p: MockProvider): ProviderView => ({
    id: p.id,
    name: p.name,
    api: p.api,
    baseUrl: p.baseUrl,
    enabled: p.enabled,
    models: structuredClone(p.models),
    hasKey: p.apiKey !== null,
    keyHint: keyHint(p.apiKey),
    hidden: isPristineBuiltin(p),
  });
  const providersChanged = (): ProvidersChanged => {
    // 与薄壳一致：默认模型失效时改为第一个可用模型并写回（没有可用模型时清除），重新启用原渠道也不恢复旧默认值
    defaultModel = modelsInfo().defaultModel;
    notifyModels();
    return { providers: providers.map(providerView), models: modelsInfo() };
  };
  let settings: Record<string, unknown> = {};
  const mockSshSecrets = new Set<string>();
  const mockSshTrusted = new Set<string>();
  // 自动更新（浏览器预览）：可用、默认自动更新开；有 latestVersion 时检查后模拟下载完成
  let update: UpdateStatus = {
    currentVersion: "0.0.0-mock",
    available: true,
    settings: { autoUpdate: true, channel: "stable" },
    phase: "idle",
    progress: null,
    pending: null,
    lastCheck: null,
    lastError: null,
  };
  let updateListener: ((status: UpdateStatus) => void) | undefined;
  const setUpdate = (patch: Partial<UpdateStatus>) => {
    update = { ...update, ...patch };
    updateListener?.(structuredClone(update));
  };
  let nextSession = 1;
  let nextTerminal = 1;
  // 模拟听写：当前会话的定时器与回调
  const speechStepMs = options.speechStepMs ?? 90;
  let speech: {
    id: number;
    timer: ReturnType<typeof setInterval>;
    onEvent: (e: SpeechEvent) => void;
  } | null = null;
  let lastSpeech = 0;
  const endSpeech = () => {
    if (!speech) return;
    clearInterval(speech.timer);
    const { onEvent } = speech;
    speech = null;
    onEvent({ type: "end" });
  };

  const session = (key: string): MockSession => {
    const s = sessions.get(key);
    if (!s || s.closed) throw new Error(`会话不存在或已关闭：${key}`);
    return s;
  };

  /** 推送一条记录时更新 mock 的会话状态 */
  const deliver = (s: MockSession, r: CoreRecord) => {
    if (r.type === "response") return;
    s.delivered.push(r);
    // 历史只记已定稿（已推送 message_end）的消息，与 Core 的 get_messages 一致
    if (r.type === "message_end") {
      s.messages.push(r.message);
      touchIndex(s);
    }
    if (r.type === "agent_end") s.ending = true;
    if (r.type === "agent_settled") {
      s.ending = false;
      s.streaming = false;
      s.aborting = false;
      s.delivered = [];
    }
  };

  const flush = (s: MockSession) => {
    s.timer = undefined;
    if (s.closed || (s.queue.length === 0 && s.urgent.length === 0)) return;
    const records: CoreRecord[] = [];
    while (records.length < batchSize && s.urgent.length > 0) {
      const item = s.urgent.shift() as Queued;
      const r = typeof item === "function" ? item() : item;
      deliver(s, r);
      records.push(r);
    }
    while (records.length < batchSize && s.queue.length > 0) {
      const head = s.queue[0];
      // 本轮快结束时逐条投递插话（与 one-at-a-time 一致）：插在 agent_end 前，与 Core 在同一轮内继续一致
      if (typeof head !== "function" && head?.type === "agent_end" && s.steering.length > 0) {
        const next = s.steering.splice(0, 1);
        s.queue.unshift(
          ...steerRecords(
            next,
            now(),
            s.steering.map((x) => x.text),
          ),
        );
        continue;
      }
      const item = s.queue.shift() as Queued;
      // 按顺序推送：生成型记录在它之前的记录都已计入历史后才生成
      const r = typeof item === "function" ? item() : item;
      deliver(s, r);
      records.push(r);
    }
    s.seq += 1;
    if (!options.dropBatch?.(s.seq, records))
      s.onBatch({ sessionKey: s.key, seq: s.seq, records, dropped: 0 });
    schedule(s);
  };

  const schedule = (s: MockSession) => {
    if (s.timer === undefined && (s.queue.length > 0 || s.urgent.length > 0))
      s.timer = setTimeout(() => flush(s), intervalMs);
  };

  const emit = (s: MockSession, ...records: Queued[]) => {
    s.queue.push(...records);
    schedule(s);
  };
  /** 先于普通记录立即推送（运行中也马上回应的命令，如插话入队、清空队列），多次调用之间保持提交顺序 */
  const emitNow = (s: MockSession, ...records: Queued[]) => {
    s.urgent.push(...records);
    schedule(s);
  };

  const respond = (
    cmd: { id?: string; type: string },
    data?: unknown,
    error?: string,
  ): RpcResponse =>
    // mock 按命令动态拼装响应，data 的形状由调用处保证
    (error === undefined
      ? { type: "response", id: cmd.id, command: cmd.type, success: true, data }
      : { type: "response", id: cmd.id, command: cmd.type, success: false, error }) as RpcResponse;

  const widget = (key: string, type: string, data: unknown): CoreRecord => ({
    type: "extension_ui_request",
    id: `mock-widget-${now()}-${Math.random()}`,
    method: "setWidget",
    widgetKey: key,
    widgetLines: [JSON.stringify({ v: 1, type, data })],
  });
  const planWidget = (data: PlanData) => widget(PLAN_WIDGET, "plan", data);
  const todoWidget = (items: TodoItem[]) => widget(TODO_WIDGET, "todo", { items });

  /** 撤销等待中的 ask_user 与 plan_submit：清掉状态并推送收起提问卡片、审批记为取消 */
  const dropPendingPlan = (s: MockSession) => {
    if (s.askPrompt !== undefined) {
      s.askPrompt = undefined;
      emit(s, {
        type: "extension_ui_request",
        id: `mock-widget-${now()}-${Math.random()}`,
        method: "setWidget",
        widgetKey: ASK_WIDGET,
      });
    }
    if (s.planCall) {
      s.planCall = undefined;
      s.planPhase = "planning";
      emit(
        s,
        planWidget({ phase: "planning", id: "p1", status: "cancelled", plan: s.plan ?? MOCK_PLAN }),
      );
    }
  };

  /** mock 的 `/primus-plan`：on / off 切换阶段；approve / revise 结束等待中的 plan_submit */
  const handlePlanCommand = (s: MockSession, args: string) => {
    const [verb = "", ...rest] = args.split(" ");
    if (verb === "on" || verb === "off") {
      // 与真实扩展一致：关闭计划模式时规划中的提问作废，卡片收起，这一轮结束
      if (verb === "off" && s.askPrompt !== undefined) {
        s.askPrompt = undefined;
        emit(
          s,
          {
            type: "extension_ui_request",
            id: `mock-widget-${now()}-${Math.random()}`,
            method: "setWidget",
            widgetKey: ASK_WIDGET,
          },
          { type: "agent_end", messages: [], willRetry: false },
          { type: "agent_settled", aborted: false },
        );
      }
      if (verb === "off" && s.planCall) {
        emit(s, ...planDecisionScenario(s.planCall, { cancelled: true }, now(), s.plan).records);
        s.planCall = undefined;
      }
      s.planPhase = verb === "on" ? "planning" : "off";
      emit(s, planWidget({ phase: s.planPhase }));
      return;
    }
    // 提问期间关掉了计划模式：回答只收起卡片、结束这一轮，不再生成计划
    if (verb === "answer" && s.askPrompt !== undefined && s.planPhase !== "planning") {
      s.askPrompt = undefined;
      emit(
        s,
        {
          type: "extension_ui_request",
          id: `mock-widget-${now()}-${Math.random()}`,
          method: "setWidget",
          widgetKey: ASK_WIDGET,
        },
        { type: "agent_end", messages: [], willRetry: false },
        { type: "agent_settled", aborted: false },
      );
      return;
    }
    if (verb === "answer" && s.askPrompt !== undefined) {
      let cancel = false;
      let answers: Record<string, { selected?: string; other?: string }> | undefined;
      try {
        const parsed = JSON.parse(rest.join(" ")) as { cancel?: unknown; answers?: unknown };
        cancel = parsed.cancel === true;
        if (parsed.answers && typeof parsed.answers === "object")
          answers = parsed.answers as typeof answers;
      } catch {}
      const message = s.askPrompt;
      s.askPrompt = undefined;
      emit(s, {
        type: "extension_ui_request",
        id: `mock-widget-${now()}-${Math.random()}`,
        method: "setWidget",
        widgetKey: ASK_WIDGET,
      });
      if (cancel) {
        emit(
          s,
          { type: "agent_end", messages: [], willRetry: false },
          { type: "agent_settled", aborted: false },
        );
        return;
      }
      // 开头的 agent_start、turn_start 与用户消息在提问前已推送；计划按回答调整
      s.plan = mockPlanFromAnswers(answers);
      const plan = planScenario(message, now(), s.plan);
      s.planPhase = "awaiting";
      s.planCall = plan.callId;
      emit(
        s,
        ...plan.records.slice(4),
        planWidget({ phase: "awaiting", id: "p1", status: "awaiting", plan: s.plan }),
      );
      return;
    }
    if ((verb === "approve" || verb === "revise") && s.planCall) {
      let feedback = "";
      try {
        feedback = String((JSON.parse(rest.join(" ")) as { feedback?: unknown }).feedback ?? "");
      } catch {}
      const approved = verb === "approve";
      const decision = approved
        ? { approved: true as const }
        : { approved: false as const, feedback };
      const call = s.planCall;
      const current = s.plan ?? MOCK_PLAN;
      s.planCall = undefined;
      s.planPhase = approved ? "executing" : "planning";
      emit(
        s,
        planWidget({
          phase: s.planPhase,
          id: "p1",
          status: approved ? "approved" : "revising",
          plan: current,
        }),
        ...(approved
          ? [
              todoWidget(
                current.steps.map((step, i) => ({
                  id: step.id,
                  text: step.title,
                  status: i === 0 ? "in_progress" : "pending",
                })),
              ),
            ]
          : []),
        ...planDecisionScenario(call, decision, now(), current).records,
      );
    }
  };

  const handle = (s: MockSession, cmd: RpcCommand) => {
    if (options.stallCommand?.(cmd)) return;
    const failure = options.failCommand?.(cmd);
    if (failure !== undefined) {
      emit(s, respond(cmd, undefined, failure));
      return;
    }
    switch (cmd.type) {
      case "prompt": {
        const message = String(cmd.message ?? "");
        // 扩展命令（如 primus-guard 的 /primus-mode）：与 Core 一致，直接执行、不调用模型，运行中也立即执行
        if (message.startsWith(`/${PLAN_COMMAND}`)) {
          handlePlanCommand(s, message.slice(PLAN_COMMAND.length + 1).trim());
          emit(s, respond(cmd, { disposition: "handled" }));
          return;
        }
        if (message.trim() === `/${CONTINUE_COMMAND}`) {
          if (s.streaming) {
            emit(s, respond(cmd, { disposition: "handled" }));
            return;
          }
          // 继续：先回 handled（与 Core 命令执行完才回响应一致），再开始一轮不带用户消息的回复
          s.streaming = true;
          s.compacted = false;
          emit(s, respond(cmd, { disposition: "handled" }), ...continueScenario(now()).records);
          return;
        }
        const checkpoint = /^\/(primus-revert-file|primus-restore|primus-change-diff) (.+)$/s.exec(
          message.trim(),
        );
        if (checkpoint) {
          const [, name, arg = ""] = checkpoint;
          const files = s.changes ?? [];
          if (name === CHANGE_DIFF_COMMAND) {
            const file = files.find((f) => f.path === arg);
            emit(
              s,
              file
                ? widget(CHANGE_DIFF_WIDGET, "change-diff", mockChangeDiff(file))
                : widget(CHANGES_WIDGET, "changes", mockChanges(files)),
              respond(cmd, { disposition: "handled" }),
            );
            return;
          }
          const next = mockRevert(files, name === RESTORE_COMMAND ? "restore" : "revert", arg);
          s.changes = next.files;
          emit(
            s,
            widget(
              CHANGES_WIDGET,
              "changes",
              mockChanges(next.files, {
                type: next.files.length < files.length ? "info" : "warning",
                message: next.message,
              }),
            ),
            respond(cmd, { disposition: "handled" }),
          );
          return;
        }
        if (message.startsWith("/primus-")) {
          // primus-context-stats：先推清单数据（setWidget），再回 handled，与 Core 中命令执行完才回响应一致；不写历史
          if (message.trim() === `/${CONTEXT_STATS_COMMAND}`)
            emit(s, {
              type: "extension_ui_request",
              id: `mock-widget-${now()}`,
              method: "setWidget",
              widgetKey: CONTEXT_STATS_WIDGET,
              widgetLines: [
                JSON.stringify({ v: 1, type: "context-stats", data: MOCK_CONTEXT_STATS }),
              ],
            });
          emit(s, respond(cmd, { disposition: "handled" }));
          return;
        }
        if (s.streaming) {
          // 运行中：插话排进队列，推送到本轮 agent_end 前写进对话；mock 不支持 followUp
          if (cmd.streamingBehavior === "steer" && !s.aborting && !s.pendingStep && !s.ending) {
            s.steering.push({ text: message, images: cmd.images });
            emitNow(
              s,
              { type: "queue_update", steering: s.steering.map((x) => x.text), followUp: [] },
              respond(cmd, { disposition: "queued" }),
            );
            return;
          }
          emit(s, respond(cmd, undefined, "mock：正在运行中，请先停止或等待结束"));
          return;
        }
        const errorKind = mockErrorKind(message);
        networkDown = errorKind !== undefined && MOCK_NETWORK_DOWN.has(errorKind);
        s.streaming = true;
        s.compacted = false;
        if (errorKind) {
          // 回复出错的演示：第一段立即推送，其余（自动重试）按延时推送
          const [model = "", ...rest] = s.model.split("/");
          const { steps } = errorScenario(errorKind, message, now(), {
            provider: model,
            id: rest.join("/"),
          });
          const [first, ...later] = steps;
          emit(s, respond(cmd, { disposition: "started" }), ...(first?.records ?? []));
          const next = (prev: ScenarioStep | undefined, queue: ScenarioStep[]) => {
            const [step, ...remaining] = queue;
            if (!step || !prev) return;
            s.pendingStep = {
              step: prev,
              timer: setTimeout(() => {
                s.pendingStep = undefined;
                if (s.closed) return;
                emit(s, ...step.records);
                next(step, remaining);
              }, step.delayMs),
            };
          };
          next(first, later);
          return;
        }
        if (s.planPhase === "planning" && !s.asked) {
          // 第一次计划前先演示 ask_user：推提问卡片，等 `/primus-plan answer`
          s.asked = true;
          s.askPrompt = message;
          const plan = planScenario(message, now());
          emit(
            s,
            respond(cmd, { disposition: "started" }),
            ...plan.records.slice(0, 4),
            widget(ASK_WIDGET, "ask", MOCK_ASK),
          );
          return;
        }
        if (s.planPhase === "planning") {
          s.plan ??= MOCK_PLAN;
          const plan = planScenario(message, now(), s.plan);
          s.planPhase = "awaiting";
          s.planCall = plan.callId;
          emit(
            s,
            respond(cmd, { disposition: "started" }),
            ...plan.records,
            planWidget({ phase: "awaiting", id: "p1", status: "awaiting", plan: s.plan }),
          );
          return;
        }
        const scenario = promptScenario(message, now());
        // 第一轮普通对话初始化示例变更清单；后续普通对话也推送当前清单（与扩展 turn_end 行为一致），
        // 避免首次推送在 abort / coreRestart 时被丢弃后无法补发，同时保留撤销后的空数组
        const records = [...scenario.records];
        s.changes ??= MOCK_CHANGED_FILES.map((f) => ({ ...f }));
        const end = records.findIndex((r) => r.type === "agent_end");
        records.splice(
          end < 0 ? records.length : end,
          0,
          widget(CHANGES_WIDGET, "changes", mockChanges(s.changes)),
        );
        emit(s, respond(cmd, { disposition: "started" }), ...records);
        return;
      }
      case "clear_queue": {
        const steering = s.steering.splice(0).map((x) => x.text);
        emitNow(
          s,
          { type: "queue_update", steering: [], followUp: [] },
          respond(cmd, { steering, followUp: [] }),
        );
        return;
      }
      case "abort_retry": {
        // 与 Core 一致：取消等待中的重试，补上 auto_retry_end（Retry cancelled），本轮以最近一次失败结束
        const pending = s.pendingStep;
        if (pending) {
          clearTimeout(pending.timer);
          s.pendingStep = undefined;
          emit(s, ...(pending.step.cancel ?? []));
        }
        emit(s, respond(cmd));
        return;
      }
      case "abort": {
        // 与 Core 一致：丢弃尚未推送的事件，结束被中止的消息与工具，会话空闲（agent_settled）后才回 response。
        // 运行开始与用户消息在 Core 受理 prompt 时就已发生，保留它们（用户消息因此留在历史里）
        // 已在中止中（结束事件已排队）时只排响应：不丢弃上一次 abort 的结束事件，响应仍在 agent_settled 之后
        // 等待自动重试时停止：Core 的 abort 同样会取消重试（abortRetry）
        if (s.pendingStep) {
          clearTimeout(s.pendingStep.timer);
          const { cancel } = s.pendingStep.step;
          s.pendingStep = undefined;
          s.aborting = true;
          s.queue = keptOnAbort(s.queue);
          dropPendingPlan(s);
          emit(s, ...(cancel ?? []), respond(cmd));
          return;
        }
        if (s.streaming && !s.aborting) {
          s.aborting = true;
          s.queue = keptOnAbort(s.queue);
          emit(s, ...abortRecords(s.delivered, now()));
        }
        // 中止时撤销等待中的提问与计划审批（与真实扩展一致：signal 中止后工具返回取消），卡片随之收起；
        // 排在丢弃队列之后，收起卡片的事件不会被丢掉
        dropPendingPlan(s);
        emit(s, respond(cmd));
        return;
      }
      case "get_state":
        emit(
          s,
          // 推送时才生成：反映此前推送的 agent_settled 等事件之后的运行状态
          () =>
            respond(cmd, {
              model: mockModel(s.model, findModel(s.model)),
              thinkingLevel: s.thinkingLevel,
              isStreaming: s.streaming,
              isCompacting: false,
              steeringMode: "one-at-a-time",
              followUpMode: "one-at-a-time",
              sessionId: s.key,
              autoCompactionEnabled: s.autoCompaction,
              messageCount: s.messages.length,
              pendingMessageCount: 0,
            }),
        );
        return;
      case "set_model": {
        const key = `${cmd.provider}/${cmd.modelId}`;
        const found = findModel(key);
        if (!found) {
          emit(s, respond(cmd, undefined, `模型 ${key} 不在可用列表中`));
          return;
        }
        s.model = key;
        s.thinkingLevel = clampMockThinking(s.thinkingLevel, found.reasoning);
        emit(s, respond(cmd, mockModel(key, found)));
        return;
      }
      case "set_thinking_level":
        s.thinkingLevel = clampMockThinking(cmd.level, Boolean(findModel(s.model)?.reasoning));
        emit(s, respond(cmd));
        return;
      case "get_available_models":
        emit(s, respond(cmd, { models: allModels().map((m) => mockModel(m.key, m)) }));
        return;
      case "get_available_thinking_levels":
        emit(
          s,
          respond(cmd, {
            levels: findModel(s.model)?.reasoning ? [...MOCK_THINKING_LEVELS] : ["off"],
          }),
        );
        return;
      case "get_session_stats": {
        // 粗略按 4 字符 1 token 估算上下文占用
        const window = findModel(s.model)?.contextWindow ?? 128_000;
        emit(s, () => {
          const tokens = MOCK_CONTEXT_BASE + Math.round(JSON.stringify(s.messages).length / 4);
          // 累计用量也粗略估算：每轮输入约为上下文的两倍，缓存命中约为一半
          const input = tokens * 2;
          const output = Math.round(tokens / 4);
          const cacheRead = tokens;
          return respond(cmd, {
            sessionId: s.key,
            userMessages: 0,
            assistantMessages: 0,
            toolCalls: 0,
            toolResults: 0,
            totalMessages: s.messages.length,
            tokens: { input, output, cacheRead, cacheWrite: 0, total: input + output + cacheRead },
            cost: Math.round((input * 3 + output * 15 + cacheRead * 0.3) / 10_000) / 100,
            contextUsage: s.compacted
              ? { tokens: null, contextWindow: window, percent: null }
              : {
                  tokens,
                  contextWindow: window,
                  percent: Math.round((tokens / window) * 1000) / 10,
                },
          });
        });
        return;
      }
      case "set_auto_compaction":
        s.autoCompaction = cmd.enabled;
        emit(s, respond(cmd));
        return;
      case "compact": {
        // 与 Core 一致：压缩后到下一次回复前，上下文占用未知
        const tokensBefore = Math.round(JSON.stringify(s.messages).length / 4);
        s.compacted = true;
        emit(
          s,
          respond(cmd, {
            summary: "mock：已压缩的对话摘要",
            firstKeptEntryId: "mock",
            tokensBefore,
            estimatedTokensAfter: Math.round(tokensBefore / 5),
          }),
        );
        return;
      }
      case "get_commands":
        emit(s, respond(cmd, { commands: MOCK_COMMANDS }));
        return;
      case "get_messages":
        // 推送时才取快照：此前推送的事件都已计入历史；排在它前面、被 abort 丢弃的事件不会进入快照
        emit(s, () => respond(cmd, { messages: s.messages.slice() }));
        return;
      default:
        emit(s, respond(cmd, undefined, `mock：未实现命令 ${cmd.type}`));
    }
  };

  const notAvailable = async (what: string): Promise<never> => {
    throw new Error(`浏览器预览模式不支持：${what}`);
  };

  return {
    appInfo: async () => ({
      appVersion: "0.0.0-mock",
      coreVersion: "mock",
      dataDir: "C:\\Users\\mock\\AppData\\Roaming\\Primus",
      platform: "browser",
      arch: "x64",
      runtime: "mock",
    }),

    workspaceOpen: async (path) => {
      const ws = workspaces.get(path) ?? {
        path,
        name: path.split(/[\\/]/).pop() || path,
        trusted: false,
        needsTrust: true,
      };
      workspaces.set(path, ws);
      return ws;
    },
    workspaceList: async () => [...workspaces.values()],
    workspaceRemove: async (path) => {
      workspaces.delete(path);
    },
    dialogPickFolder: async () => "C:\\Users\\mock\\新项目",
    dialogPickFiles: async () => [
      `${MOCK_WORKSPACE}\\README.md`,
      `${MOCK_WORKSPACE}\\src\\main.ts`,
      `${MOCK_WORKSPACE}\\设计稿.png`,
    ],
    // 浏览器预览没有本机文件：只校验路径格式，假装用户在对话框里选了“下载”文件夹
    imageSave: async (path) => {
      const absolute = mockAbsolutePath(path);
      const name = absolute.split(/[\\/]/).pop() ?? "image.png";
      return `C:\\Users\\demo\\Downloads\\${name}`;
    },
    // 浏览器预览没有子会话文件：返回一段示例过程（只校验路径格式）
    subagentTranscript: async (path) => {
      mockAbsolutePath(path);
      if (!/[\\/]artifacts[\\/]subagents[\\/]/.test(path) || !path.endsWith(".jsonl"))
        throw new Error("只能查看子 Agent 的过程记录");
      return mockSubagentTranscript();
    },
    notificationSettingsGet: async () => ({ ...notificationSettings }),
    notificationSettingsSet: async (next) => {
      notificationSettings = { ...next };
      // 浏览器预览：网页通知要用户授权，且浏览器（如 Firefox）只接受用户操作触发的授权请求。
      // 修改设置来自设置页的点击，在这里请求；notificationShow 在后台触发，不请求
      const N = (globalThis as { Notification?: typeof Notification }).Notification;
      const wants = next.turnComplete !== "never" || next.needsInput;
      if (N?.permission === "default" && wants) void N.requestPermission().catch(() => "denied");
      return { ...notificationSettings };
    },
    // 浏览器预览：用网页通知代替系统通知（用户允许后才显示；不出声，提示音由前端播放）
    notificationShow: async ({ title, body, tag }) => {
      const N = (globalThis as { Notification?: typeof Notification }).Notification;
      if (N?.permission !== "granted") return;
      const n = new N(title, { body, tag, silent: true });
      n.onclick = () => {
        window.focus();
        notificationListener?.(tag);
        n.close();
      };
    },
    notificationWatch: async (onActivate) => {
      notificationListener = onActivate;
    },
    // 定时任务（ADR 0030）：浏览器预览只在内存中保存，立即运行直接记一次完成
    scheduleList: async () =>
      scheduleTasks.map((task) => {
        const lastRun = scheduleRunLog.find((r) => r.scheduleId === task.id);
        return {
          task: { ...task },
          ...(lastRun ? { lastRun } : {}),
          running: false,
          queued: false,
        };
      }),
    scheduleSave: async (input) => {
      const now = new Date().toISOString();
      const old = input.id ? scheduleTasks.find((t) => t.id === input.id) : undefined;
      if (input.id && !old) throw new Error("找不到这个定时任务");
      if (!input.name.trim() || !input.prompt.trim()) throw new Error("名称与提示词不能为空");
      const task: ScheduleTask = {
        v: 1,
        id: old?.id ?? `t_${Math.random().toString(36).slice(2, 10).padEnd(8, "0")}`,
        name: input.name.trim(),
        prompt: input.prompt.trim(),
        workspace: input.workspace,
        schedule: input.schedule,
        permissionMode: input.permissionMode,
        model: input.model,
        enabled: input.enabled,
        createdBy: old?.createdBy ?? "user",
        createdAt: old?.createdAt ?? now,
        updatedAt: now,
      };
      scheduleTasks = old
        ? scheduleTasks.map((t) => (t.id === task.id ? task : t))
        : [...scheduleTasks, task];
      scheduleListener?.();
      return { ...task };
    },
    scheduleDelete: async (id) => {
      scheduleTasks = scheduleTasks.filter((t) => t.id !== id);
      scheduleListener?.();
    },
    scheduleSetEnabled: async (id, enabled) => {
      scheduleTasks = scheduleTasks.map((t) => (t.id === id ? { ...t, enabled } : t));
      scheduleListener?.();
    },
    scheduleRunNow: async (id) => {
      const task = scheduleTasks.find((t) => t.id === id);
      if (!task) throw new Error("找不到这个定时任务");
      const at = new Date().toISOString();
      scheduleRunLog = [
        {
          runId: `r${Date.now()}`,
          scheduleId: id,
          due: at,
          state: "done" as const,
          at,
          summary: "浏览器预览：没有真正运行",
        },
        ...scheduleRunLog,
      ].slice(0, 50);
      scheduleListener?.();
    },
    scheduleStop: async () => false,
    scheduleRuns: async (id) =>
      scheduleRunLog.filter((r) => id === undefined || r.scheduleId === id).map((r) => ({ ...r })),
    scheduleWatch: async (onChange) => {
      scheduleListener = onChange;
    },
    subagentSettingsGet: async () => ({ ...subagentSettings }),
    subagentSettingsSet: async (next) => {
      // 与薄壳一样夹取到有效范围
      const clamp = (v: number, lo: number, hi: number) =>
        Math.min(hi, Math.max(lo, Math.round(v)));
      subagentSettings = {
        ...(next.model?.includes("/") ? { model: next.model.trim() } : {}),
        thinking: (MOCK_THINKING_LEVELS as readonly string[]).includes(next.thinking)
          ? next.thinking
          : "low",
        maxConcurrency: clamp(next.maxConcurrency, 1, 3),
        timeoutMinutes: clamp(next.timeoutMinutes, 1, 120),
        maxTurns: clamp(next.maxTurns, 5, 200),
      };
      return { ...subagentSettings };
    },
    webSettingsGet: async () => ({ ...webSettings }),
    webSettingsSet: async (enabled) => {
      webSettings.enabled = enabled;
      return { ...webSettings };
    },
    memorySettingsGet: async () => ({ ...memorySettings }),
    memorySettingsSet: async (enabled) => {
      memorySettings.enabled = enabled;
      return { ...memorySettings };
    },
    workspaceTrust: async (path, trusted) => {
      const ws = workspaces.get(path);
      if (ws) Object.assign(ws, { trusted, needsTrust: false });
    },
    workspaceInspect: async (path) => ({
      path,
      agentsMd: "# 项目约定\n\n- 提交前运行测试\n- 使用中文注释",
      agentsMdTruncated: false,
      extensions: ["guard.ts"],
      skills: ["review"],
      mcpServers: ["github"],
      agentsMcpServers: ["docs"],
      agentsSkills: [".agents/skills/lint"],
    }),

    sessionDefaultWorkspace: async () =>
      "C:\\Users\\mock\\AppData\\Roaming\\Primus\\users\\mock\\chat",
    sessionList: async (workspace, cursor) => {
      // 键集分页（与薄壳一致）：只返回排在游标那条之后的会话，归档或新增会话不会让后续页漏项或重复
      const after = cursor ? parseCursor(cursor) : undefined;
      const all = sortedIndex().filter(
        (x) =>
          !x.archived &&
          (workspace === null || x.workspace === workspace) &&
          (!after ||
            x.updatedAt < after.updatedAt ||
            (x.updatedAt === after.updatedAt && x.path < after.path)),
      );
      const items = all.slice(0, MOCK_PAGE_SIZE);
      const last = items.at(-1);
      return {
        items: structuredClone(items),
        nextCursor:
          all.length > MOCK_PAGE_SIZE && last ? `${last.updatedAt}:${last.path}` : undefined,
      };
    },
    sessionListArchived: async (workspace) =>
      structuredClone(
        sortedIndex()
          .filter((x) => x.archived && (workspace === null || x.workspace === workspace))
          .slice(0, 200),
      ),
    sessionSearch: async (workspace, query) => {
      const q = query.trim().toLowerCase();
      if (!q) return [];
      // 与薄壳一致：3 个字符以上匹配消息全文，更短只匹配会话名与首条用户消息（title）
      const fullText = [...q].length >= MOCK_FULL_TEXT_MIN_CHARS;
      return structuredClone(
        sortedIndex()
          .filter((x) => workspace === null || x.workspace === workspace)
          .filter((x) =>
            [
              x.name ?? "",
              x.title,
              ...(fullText ? (history.get(x.path) ?? []).map(messageText) : []),
            ].some((t) => t.toLowerCase().includes(q)),
          )
          .slice(0, MOCK_PAGE_SIZE),
      );
    },
    sessionWatch: async (onChange) => {
      indexListener = onChange;
      // 与薄壳一致：注册后补发一次，覆盖注册前发生的变化
      notifyIndex();
    },
    sessionOpen: async (workspace, sessionPath, onBatch) => {
      const key = `mock-${nextSession++}`;
      const path = sessionPath || `${MOCK_SESSIONS_DIR}\\${key}.jsonl`;
      sessions.set(key, {
        key,
        path,
        workspace,
        onBatch,
        seq: 0,
        messages: history.get(path)?.slice() ?? [],
        queue: [],
        urgent: [],
        timer: undefined,
        streaming: false,
        closed: false,
        delivered: [],
        aborting: false,
        model: modelsInfo().defaultModel ?? "",
        thinkingLevel: "high",
        autoCompaction: true,
        compacted: false,
        steering: [],
        ending: false,
      });
      return { sessionKey: key, sessionId: sessionPath ? null : key };
    },
    sessionClose: async (sessionKey) => {
      const s = sessions.get(sessionKey);
      if (!s) return;
      // Core 受理 prompt 时就已写下用户消息：队列里尚未推送的第一条用户 message_end 计入历史与索引，
      // 其余未推送的记录（助手消息等）丢弃。生成型队列项（函数）不是记录，跳过
      const pendingUser = s.queue.find(
        (item): item is Extract<CoreRecord, { type: "message_end" }> =>
          typeof item !== "function" &&
          item.type === "message_end" &&
          (item.message as { role?: string }).role === "user",
      );
      if (pendingUser) {
        s.messages.push(pendingUser.message);
        touchIndex(s);
      }
      s.closed = true;
      if (s.timer !== undefined) clearTimeout(s.timer);
      if (s.pendingStep) clearTimeout(s.pendingStep.timer);
      s.queue = [];
      s.urgent = [];
      sessions.delete(sessionKey);
    },
    sessionDelete: async (path) => {
      // 打开中的会话一并关闭（与薄壳一致：删除前结束它的 Core），之后的发送得到“内核未运行”
      for (const [key, s] of sessions) {
        if (s.path !== path || s.closed) continue;
        s.closed = true;
        if (s.timer !== undefined) clearTimeout(s.timer);
        if (s.pendingStep) clearTimeout(s.pendingStep.timer);
        if (s.pendingStep) clearTimeout(s.pendingStep.timer);
        s.queue = [];
        s.urgent = [];
        sessions.delete(key);
      }
      const i = sessionIndex.findIndex((x) => x.path === path);
      if (i < 0) throw new Error(`不是会话文件：${path}`);
      sessionIndex.splice(i, 1);
      history.delete(path);
      notifyIndex();
    },
    sessionArchive: async (path, archived) => {
      const entry = sessionIndex.find((x) => x.path === path);
      if (!entry) throw new Error(`会话不在索引中：${path}`);
      entry.archived = archived;
      notifyIndex();
    },

    coreSend: async (sessionKey, record) => {
      const s = session(sessionKey);
      handle(s, record as RpcCommand);
    },
    coreRestart: async (sessionKey) => {
      const s = session(sessionKey);
      dropPendingPlan(s);
      if (s.pendingStep) clearTimeout(s.pendingStep.timer);
      s.pendingStep = undefined;
      s.queue = [];
      s.urgent = [];
      s.steering = [];
      s.ending = false;
      s.streaming = false;
      s.aborting = false;
      s.delivered = [];
    },

    settingsGet: async () => ({ ...settings }),
    settingsSet: async (patch) => {
      settings = { ...settings, ...patch };
    },
    sshConnect: async (request) => {
      const endpoint = `${request.address}:${request.port}`;
      const fp = `SHA256:mock-${request.address.replace(/[^a-zA-Z0-9]/g, "")}`;
      if (!mockSshTrusted.has(endpoint)) {
        if (request.trustHostKey !== fp) {
          return {
            status: "host_key_unknown",
            fingerprint: fp,
            hostKeyAlgorithm: "ssh-ed25519",
            hasPassword: mockSshSecrets.has(request.serverId),
            message: "首次连接该主机，请核对主机指纹后点击信任并连接。",
          };
        }
        mockSshTrusted.add(endpoint);
      }
      if (request.password) {
        mockSshSecrets.add(request.serverId);
      }
      const hasPassword = mockSshSecrets.has(request.serverId);
      return {
        status: "connected",
        authMethod: hasPassword ? "password" : "key",
        fingerprint: fp,
        hostKeyAlgorithm: "ssh-ed25519",
        hasPassword,
        message: hasPassword ? "连接成功（密码认证）" : "连接成功（本机私钥认证）",
      };
    },
    sshCredentialStatus: async (serverIds) =>
      Object.fromEntries(serverIds.map((id) => [id, mockSshSecrets.has(id)])),
    sshClearSecret: async (serverId) => {
      mockSshSecrets.delete(serverId);
    },
    usageStats: async (query) => {
      const demoSession = sortedIndex()[0];
      const sessionRef = demoSession
        ? { path: demoSession.path, id: demoSession.id, workspace: demoSession.workspace }
        : undefined;
      return buildMockUsageStats(query, now(), sessionRef);
    },
    usageHeatmap: async (query) => buildMockUsageHeatmap(query, now()),
    knowledgeRequest: (method, path, body) => mockKnowledge.request(method, path, body),
    knowledgeAuthStatus: () => mockKnowledge.authStatus(),
    knowledgeAuthLogin: (input) => mockKnowledge.authLogin(input),
    knowledgeAuthLogout: () => mockKnowledge.authLogout(),

    authStatus: async () => structuredClone(MOCK_AUTH),
    authLogin: async () => {
      throw new PlatformError("账号登录暂未开放", AUTH_NOT_AVAILABLE);
    },
    authLogout: async () => {
      throw new PlatformError("账号登出暂未开放", AUTH_NOT_AVAILABLE);
    },
    modelsGet: async () => modelsInfo(),
    modelsRefresh: async () => {
      notifyModels();
      return modelsInfo();
    },
    modelsSetDefault: async (model) => {
      if (!findModel(model)) {
        throw new PlatformError(`模型 ${model} 不在可用列表中`);
      }
      defaultModel = model;
      notifyModels();
      return modelsInfo();
    },
    modelsWatch: async (onChange) => {
      modelsListener = onChange;
      // 与薄壳一致：注册后立即推送一次当前配置
      onChange(modelsInfo());
    },
    providersList: async () => providers.map(providerView),
    providerSave: async (input) => {
      // 与薄壳一致的校验（严格字段、名称、地址、密钥、模型 ID）
      const name = input.name.trim();
      if (!name) throw new Error("请填写渠道名称");
      if ([...name].length > 64) throw new Error("渠道名称不能超过 64 个字符");
      const baseUrl = input.baseUrl.trim().replace(/\/+$/, "");
      if (!/^https?:\/\/[^/\s]+/i.test(baseUrl)) {
        throw new Error("接口地址必须以 http:// 或 https:// 开头");
      }
      if (/[?#]/.test(baseUrl)) throw new Error("接口地址不能包含查询参数（?）或片段（#）");
      // 与薄壳一致：能解析、有主机名、不带用户名密码（端口无效时解析失败）
      let parsedUrl: URL | undefined;
      try {
        parsedUrl = new URL(baseUrl);
      } catch {
        parsedUrl = undefined;
      }
      if (!parsedUrl?.hostname || parsedUrl.username || parsedUrl.password)
        throw new Error("接口地址必须是 http:// 或 https:// 开头的地址");
      if (input.api !== "openai-responses" && input.api !== "anthropic-messages") {
        throw new Error("不支持的协议");
      }
      if (input.apiKey !== undefined && !input.apiKey.trim()) throw new Error("API 密钥不能为空");
      // biome-ignore lint/suspicious/noControlCharactersInRegex: 与薄壳一致，拒绝换行等控制字符
      if (input.apiKey !== undefined && /[\u0000-\u001f\u007f-\u009f]/.test(input.apiKey.trim()))
        throw new Error("API 密钥含有换行等无效字符");
      const ids = new Set<string>();
      for (const m of input.models) {
        const extra = Object.keys(m).filter((k) => !PROVIDER_MODEL_KEYS.includes(k));
        if (extra.length) throw new Error(`模型参数包含未知字段：${extra.join("、")}`);
        // 与薄壳一致：可以含 `/`（厂商/模型），但不能以 `/` 开头或结尾、不能有空段
        if (!m.id || m.id.split("/").some((part) => !part))
          throw new Error(`模型 ID 无效：${m.id}`);
        if (ids.has(m.id)) throw new Error(`模型 ID 重复：${m.id}`);
        if (!m.input.includes("text")) throw new Error(`模型 ${m.id} 必须支持文本输入`);
        if (
          !(Number.isInteger(m.contextWindow) && m.contextWindow > 0) ||
          !(Number.isInteger(m.maxTokens) && m.maxTokens > 0)
        ) {
          throw new Error(`模型 ${m.id} 的上下文长度与最大输出必须是正整数`);
        }
        ids.add(m.id);
      }
      const models = structuredClone(input.models);
      if (input.id === undefined) {
        if (input.apiKey === undefined) throw new Error("请填写 API 密钥");
        const base = providerSlug(name);
        // 与薄壳一致：内置渠道 ID 保留，用户新建同名渠道得到 ioply-2
        const taken = (id: string) => id === MOCK_SEED_ID || providers.some((p) => p.id === id);
        let id = base;
        for (let n = 2; taken(id); n++) id = `${base}-${n}`;
        providers.push({
          id,
          name,
          api: input.api,
          baseUrl,
          enabled: input.enabled,
          models,
          apiKey: input.apiKey.trim(),
        });
      } else {
        const existing = providers.find((p) => p.id === input.id);
        if (!existing) throw new Error("渠道不存在，可能已被删除");
        if (isPristineBuiltin(existing)) throw new Error("内置渠道由系统管理，不能修改");
        Object.assign(existing, {
          name,
          api: input.api,
          baseUrl,
          enabled: input.enabled,
          models,
          apiKey: input.apiKey === undefined ? existing.apiKey : input.apiKey.trim(),
        });
      }
      return providersChanged();
    },
    providerDelete: async (id) => {
      const existing = providers.find((p) => p.id === id);
      if (!existing) throw new Error("渠道不存在，可能已被删除");
      if (isPristineBuiltin(existing)) throw new Error("内置渠道由系统管理，不能删除");
      providers = providers.filter((p) => p.id !== id);
      return providersChanged();
    },
    providerFetchModels: async (input) => {
      const saved = input.id === undefined ? undefined : providers.find((p) => p.id === input.id);
      if (input.id !== undefined && !saved) throw new Error("渠道不存在，可能已被删除");
      const api = input.api ?? saved?.api;
      const baseUrl = input.baseUrl ?? saved?.baseUrl;
      const apiKey = input.apiKey ?? saved?.apiKey ?? undefined;
      if (saved && !apiKey) throw new Error("该渠道还没有保存 API 密钥");
      if (!api || !baseUrl?.trim() || !apiKey?.trim()) {
        throw new Error("请填写协议、接口地址与 API 密钥");
      }
      if (fetchDelayMs > 0) await new Promise((r) => setTimeout(r, fetchDelayMs));
      if (networkDown || !/^https?:\/\//i.test(baseUrl.trim())) {
        throw new Error("无法连接到服务器，请检查接口地址与网络");
      }
      if (apiKey === MOCK_BAD_KEY) throw new Error("密钥无效或没有权限（HTTP 401）");
      // 已保存的模型保留用户改过的参数；新模型按薄壳的默认参数
      return MOCK_FETCHED_IDS.map(
        ({ id, name }) =>
          structuredClone(saved?.models.find((m) => m.id === id)) ?? {
            id,
            name: name ?? id,
            reasoning: false,
            input: ["text"],
            contextWindow: 128_000,
            maxTokens: 32_000,
          },
      );
    },

    shellDetect: async () => ({ shells: [{ kind: "powershell", version: "7.5.0" }] }),
    fsTree: async () => [{ name: "README.md", path: "README.md", kind: "file" }],
    fsRead: async () => "# 示例工作区\n\n这是 mock 平台返回的假文件内容。",
    gitStatus: async () => ({ branch: "main", changes: [] }),
    gitDiff: async () => "",
    // 示例工作区是 Git 仓库（main 分支），其他文件夹不是
    gitBranch: async (workspace) =>
      workspace === MOCK_WORKSPACE ? { name: "main", detached: false } : null,
    attachmentImage: async (path) => {
      await new Promise((r) => setTimeout(r, options.attachmentDelayMs ?? 700));
      if (!MOCK_IMAGE_EXT.test(path)) throw new Error("不是支持的图片格式");
      if (/损坏|broken/i.test(path)) throw new Error("图片无法解码：mock 模拟的损坏文件");
      return {
        mimeType: "image/png",
        data: MOCK_PNG_1PX,
        thumb: mockThumb(path),
        width: 1,
        height: 1,
      };
    },
    speechAvailable: async () => true,
    speechStart: async (onEvent) => {
      endSpeech();
      // 逐字推送临时结果，每句结束时定稿；音量按正弦起伏，句间停顿时变小
      let sentence = 0;
      let chars = 0;
      let tick = 0;
      const timer = setInterval(() => {
        tick += 1;
        const line = MOCK_SPEECH[sentence];
        const speaking = line !== undefined;
        const level = speaking
          ? 0.35 + 0.55 * Math.abs(Math.sin(tick / 2.3) * Math.sin(tick / 5.1 + 1))
          : 0.04;
        onEvent({ type: "level", level });
        if (!line || tick % 2) return;
        chars += 1;
        if (chars <= line.length) onEvent({ type: "interim", text: line.slice(0, chars) });
        else {
          onEvent({ type: "final", text: line });
          sentence += 1;
          chars = 0;
        }
      }, speechStepMs);
      lastSpeech += 1;
      speech = { id: lastSpeech, timer, onEvent };
      return lastSpeech;
    },
    speechAudio: async () => {},
    // 只停这个编号的会话
    speechStop: async (session) => {
      if (speech?.id === session) endSpeech();
    },

    terminalOpen: async (_cwd, onData) => {
      const terminalId = `mock-term-${nextTerminal++}`;
      setTimeout(() => onData("浏览器预览模式没有真实终端。\r\n"), 0);
      return { terminalId };
    },
    terminalWrite: async () => {},
    terminalResize: async () => {},
    terminalClose: async () => {},

    openExternal: async (target) => {
      globalThis.open?.(target, "_blank", "noopener");
    },
    // 浏览器预览打不开本机文件：只记日志。与薄壳一致地拒绝相对路径与网址，可执行文件返回 revealed
    openPath: async (path) => {
      const absolute = mockAbsolutePath(path);
      console.info("[mock] 用默认程序打开", absolute);
      return MOCK_RISKY.test(absolute) ? "revealed" : "opened";
    },
    revealPath: async (path) => {
      console.info("[mock] 在文件夹中显示", mockAbsolutePath(path));
    },
    // 浏览器预览读不到本机文件：Markdown、网页返回示例内容，其余按扩展名给出示例代码；
    // 以分隔符结尾或最后一段没有扩展名的按文件夹处理
    previewFile: async (path) => {
      const absolute = mockAbsolutePath(path);
      if (MOCK_DIR.test(absolute)) return { kind: "directory" };
      const text = /\.(md|markdown)$/i.test(absolute)
        ? "# 示例文档\n\nmock 平台返回的**假内容**，用于预览 `Markdown` 渲染。\n"
        : /\.html?$/i.test(absolute)
          ? '<!doctype html><meta charset="utf-8"><title>示例</title><h1 style="font-family:sans-serif">示例网页</h1><p>mock 平台返回的假内容，用于预览网页渲染。</p>'
          : `// ${absolute}\nexport const answer = 42;\n`;
      return { kind: "text", text, truncated: false, size: text.length };
    },
    // 与薄壳一致：只接受文档、音频视频与 GIF / ICO / AVIF；浏览器预览读不到本机文件的字节
    previewFileBytes: async (path) => {
      const absolute = mockAbsolutePath(path);
      if (!MOCK_PREVIEW_BYTES.test(absolute)) throw new Error("该类型的文件不能按文档预览");
      return notAvailable("读取本机文档");
    },
    // 浏览器预览没有 primus-preview 协议：前端退回 srcdoc（不运行脚本）
    previewServe: async (path) => {
      mockAbsolutePath(path);
      return notAvailable("可运行的网页预览");
    },
    // 浏览器预览读不到本机文件夹：返回固定的示例列表（文件夹在前）
    previewDir: async (path) => {
      mockAbsolutePath(path);
      const now = Date.now();
      const entries = [
        { name: "src", dir: true, size: null, modifiedMs: now - 3_600_000, hidden: false },
        { name: ".git", dir: true, size: null, modifiedMs: now - 60_000, hidden: true },
        { name: "README.md", dir: false, size: 2048, modifiedMs: now - 86_400_000, hidden: false },
        { name: "报告.docx", dir: false, size: 524_288, modifiedMs: now, hidden: false },
      ];
      return { entries, total: entries.length, truncated: false };
    },
    ...createMockCapabilities(),
    ...createMockMarket(),
    storageUsage: async () => ({ sessions: 0, logs: 0, cache: 0 }),
    storageClean: async () => {},
    diagnosticsExport: () => notAvailable("导出诊断包"),
    updateStatus: async () => structuredClone(update),
    updateWatch: async (onChange) => {
      updateListener = onChange;
      onChange(structuredClone(update));
    },
    updateCheck: async () => {
      const latest = options.latestVersion;
      // 与薄壳一致：只有按 SemVer 严格高于当前版本才算更新
      if (
        latest &&
        compareSemver(latest, update.currentVersion) > 0 &&
        update.pending?.version !== latest
      ) {
        setUpdate({ phase: "downloading", progress: { downloaded: 0, total: 100 } });
        setUpdate({ progress: { downloaded: 100, total: 100 } });
        setUpdate({ pending: { version: latest, notes: null } });
      }
      setUpdate({ phase: "idle", progress: null, lastCheck: now(), lastError: null });
      return structuredClone(update);
    },
    updateSettingsSet: async (patch) => {
      setUpdate({ settings: { ...update.settings, ...patch } });
      return structuredClone(update);
    },
    updateInstall: async (force) => {
      if (!update.pending) throw new PlatformError("没有已下载的更新", "noPending");
      const running = [...sessions.values()].some((s) => s.streaming);
      if (running && !force)
        throw new PlatformError("有正在运行的 Agent，更新会停止它们", UPDATE_BUSY);
      return notAvailable("重启安装更新");
    },
    logWrite: async (level, message) => {
      console[level === "debug" ? "log" : level](`[mock] ${message}`);
    },
  };
}

/**
 * abort 时队列中保留的记录：全部响应，以及队首尚未推送的运行开始与用户消息（Core 受理 prompt 时就已发生）；
 * 从第一条其他事件起（助手输出、工具、下一轮的 turn_start 等）全部丢弃
 */
function keptOnAbort(queue: readonly Queued[]): Queued[] {
  let prefix = true;
  return queue.filter((r) => {
    if (typeof r === "function" || r.type === "response") return true;
    const opening =
      r.type === "agent_start" ||
      r.type === "turn_start" ||
      ((r.type === "message_start" || r.type === "message_end") && r.message.role === "user");
    prefix &&= opening;
    return prefix;
  });
}

/**
 * 按 SemVer 2.0 比较两个版本（可带前缀 v）：大于返回正数、等于 0、小于负数。解析不了的版本视为最低。
 * 与薄壳 `updater::is_newer`（semver crate）的排序一致：预发布低于正式版，预发布标识逐段比较，数字段按数值比较。
 */
export function compareSemver(a: string, b: string): number {
  const parse = (v: string) => {
    const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(v.trim());
    return m
      ? { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ? m[4].split(".") : [] }
      : undefined;
  };
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return x ? 1 : y ? -1 : 0;
  for (let i = 0; i < 3; i++) {
    const d = (x.core[i] ?? 0) - (y.core[i] ?? 0);
    if (d !== 0) return d;
  }
  if (x.pre.length === 0 || y.pre.length === 0) return y.pre.length - x.pre.length;
  for (let i = 0; i < Math.min(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i] ?? "";
    const q = y.pre[i] ?? "";
    if (p === q) continue;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn) return Number(p) - Number(q);
    if (pn !== qn) return pn ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return x.pre.length - y.pre.length;
}

/**
 * 中止一轮时补上的事件：正在输出的助手消息以已推送的内容结束（stopReason 为 aborted），
 * 已开始未结束的工具以出错结束，最后 agent_end + agent_settled（aborted）。
 */
export function abortRecords(delivered: readonly CoreRecord[], timestamp: number): CoreRecord[] {
  const out: CoreRecord[] = [];
  let open: AssistantMessage | undefined;
  let content: AssistantContent[] = [];
  const tools = new Map<string, string>();
  for (const r of delivered) {
    if (r.type === "message_start") {
      open = r.message.role === "assistant" ? r.message : undefined;
      content = [];
    } else if (r.type === "message_end") {
      open = undefined;
    } else if (r.type === "message_update" && open) {
      const e = r.assistantMessageEvent;
      if (e.type === "text_start") content[e.contentIndex] = { type: "text", text: "" };
      else if (e.type === "thinking_start")
        content[e.contentIndex] = { type: "thinking", thinking: "" };
      else if (e.type === "text_delta" || e.type === "thinking_delta") {
        const block = content[e.contentIndex];
        if (block?.type === "text") block.text += e.delta;
        if (block?.type === "thinking") block.thinking += e.delta;
      } else if (e.type === "text_end") content[e.contentIndex] = { type: "text", text: e.content };
      else if (e.type === "thinking_end")
        content[e.contentIndex] = { type: "thinking", thinking: e.content };
      else if (e.type === "toolcall_end") content[e.contentIndex] = e.toolCall;
    } else if (r.type === "tool_execution_start") {
      tools.set(r.toolCallId, r.toolName);
    } else if (r.type === "tool_execution_end") {
      tools.delete(r.toolCallId);
    }
  }
  if (open) {
    out.push({
      type: "message_end",
      message: {
        ...open,
        content: content.filter(Boolean),
        stopReason: "aborted",
        errorMessage: "Request was aborted",
        timestamp,
      },
    });
  }
  for (const [toolCallId, toolName] of tools) {
    out.push({
      type: "tool_execution_end",
      toolCallId,
      toolName,
      result: { content: [{ type: "text", text: "Operation aborted" }], details: {} },
      isError: true,
    });
  }
  out.push(
    { type: "agent_end", messages: [], willRetry: false },
    { type: "agent_settled", aborted: true },
  );
  return out;
}
