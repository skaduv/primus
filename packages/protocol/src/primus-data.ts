// 扩展 → 前端的 primus:* 数据（第 6.6 节、附录 A）：setWidget("primus:<主题>", [JSON.stringify(PrimusData)])。

/** 上下文清单的数据主题（primus-context-stats，前端发 `/primus-context-stats` 后推送） */
export const CONTEXT_STATS_WIDGET = "primus:context-stats";
export const CONTEXT_STATS_COMMAND = "primus-context-stats";

/**
 * 继续被停止或出错中断的回复（primus-continue）：前端发 `/primus-continue`，扩展写入一条不显示的
 * 自定义消息（customType 同名）并触发新一轮，Agent 从当前上下文接着做，不重发上一句用户消息
 */
export const CONTINUE_COMMAND = "primus-continue";

/**
 * 上下文里已加载的内容分组。只列名称，不给 token 数：Core 不提供分项 token 统计，
 * 上下文的 token 数只以 Core 的 contextUsage 为准（不估算）
 */
export type ContextStatsGroupKey = "systemTools" | "mcpTools" | "skills" | "memoryFiles";

export interface ContextStatsGroup {
  key: ContextStatsGroupKey;
  /** 工具名、技能名或记忆文件路径，按名称排序 */
  items: string[];
}

/** 本会话实际调用过的一个工具 */
export interface ContextStatsUsedTool {
  name: string;
  /** 调用次数（当前分支的 assistant 消息里 toolCall 的个数） */
  count: number;
}

/** `primus:context-stats` 的 data：只读清单，不改动上下文，不含任何估算值 */
export interface ContextStatsData {
  /** 已声明给模型的工具、系统提示词里列出的技能与记忆文件（名称） */
  groups: ContextStatsGroup[];
  /**
   * 本会话（当前分支）实际调用过的工具，按次数从多到少。未启用、未调用的工具（延迟加载 / 只供代码模式 / 关闭）
   * 不列出：它们不在上下文里
   */
  usedTools: ContextStatsUsedTool[];
}

// ---------- primus-preview：AI 在右栏打开预览（附录 A） ----------

/** 预览工具名（primus-preview 注册的自定义工具） */
export const PREVIEW_TOOL = "preview";
/** 让前端在该会话的右栏打开预览的数据主题 */
export const PREVIEW_WIDGET = "primus:preview";

/**
 * 预览的内容类别（按扩展名，与右栏 file-preview.tsx 的渲染方式对应）：
 * folder 文件夹；text 等宽原样显示的文本；markdown 渲染后的 Markdown；image 图片（含 SVG）；
 * html 沙箱里渲染的网页；document Word / PowerPoint / PDF；spreadsheet Excel / CSV / TSV 表格；
 * media 音频 / 视频；other 没有内置预览的文件（右栏只给“用默认程序打开”）
 */
export type PreviewKind =
  | "folder"
  | "text"
  | "markdown"
  | "image"
  | "html"
  | "document"
  | "spreadsheet"
  | "media"
  | "other";

/**
 * 预览工具的结果状态：
 * shown 已在右栏打开；unsupported 文件存在但没有内置预览，右栏已打开、只显示“用默认程序打开”；
 * not_found 路径不存在；denied 被拒绝（受保护路径、网址、网络 / 设备路径、格式不正确、无权访问）；
 * too_large 超过预览上限，没有打开；no_ui 没有可显示预览的界面（例如没有桌面前端），没有打开
 */
export type PreviewStatus =
  | "shown"
  | "unsupported"
  | "not_found"
  | "denied"
  | "too_large"
  | "no_ui";

/** 预览上限（与薄壳 preview.rs / attachments.rs 一致） */
export const PREVIEW_TEXT_MAX_BYTES = 1024 * 1024;
export const PREVIEW_DOCUMENT_MAX_BYTES = 30 * 1024 * 1024;
export const PREVIEW_IMAGE_MAX_BYTES = 20 * 1024 * 1024;
export const PREVIEW_MEDIA_MAX_BYTES = 64 * 1024 * 1024;

/** 预览工具结果的 details（同时给前端与程序化调用方） */
export interface PreviewToolDetails {
  status: PreviewStatus;
  /** 模型传入的原始路径 */
  input: string;
  /** 解析后的绝对路径（格式不正确时没有） */
  path?: string;
  /** 内容类别（路径存在时） */
  kind?: PreviewKind;
  /** 文件大小（字节；文件夹没有） */
  size?: number;
  /** too_large 时适用的上限（字节） */
  limit?: number;
  /** 文本类文件超过 1 MiB：右栏只显示开头 */
  truncated?: boolean;
  /** denied / not_found 等的具体原因（给模型看） */
  reason?: string;
}

/** `primus:preview` 的 data：在该会话所在标签的右栏打开 path */
export interface PreviewData {
  /** 每次请求唯一（工具调用 ID）：同一路径再次预览也重新打开 */
  id: string;
  /** 绝对路径 */
  path: string;
  kind: PreviewKind;
}

const PREVIEW_EXT: Record<Exclude<PreviewKind, "folder" | "text" | "other">, readonly string[]> = {
  markdown: ["md", "markdown", "mdx"],
  image: ["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "ico", "avif"],
  html: ["html", "htm", "xhtml"],
  document: ["docx", "pptx", "pdf"],
  spreadsheet: ["xlsx", "xlsm", "csv", "tsv"],
  media: [
    "mp3",
    "wav",
    "ogg",
    "oga",
    "m4a",
    "aac",
    "flac",
    "opus",
    "mp4",
    "webm",
    "ogv",
    "mov",
    "m4v",
  ],
};

/** 没有内置预览的已知二进制格式（旧版 Office、压缩包、可执行文件等）：不必读内容就归为 other */
const OTHER_EXT = new Set([
  "doc",
  "ppt",
  "xls",
  "zip",
  "7z",
  "rar",
  "gz",
  "tar",
  "exe",
  "dll",
  "msi",
  "iso",
  "bin",
]);

/**
 * 按文件名的扩展名判断预览类别（不区分大小写）。没有对应渲染方式的扩展名返回 text：
 * 是否真是文本由调用方按内容判断（含 NUL 等二进制内容时改为 other）
 */
export function previewKindOf(path: string): Exclude<PreviewKind, "folder"> {
  const name = path.split(/[\\/]/).pop() ?? path;
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
  for (const [kind, exts] of Object.entries(PREVIEW_EXT))
    if (exts.includes(ext)) return kind as Exclude<PreviewKind, "folder">;
  return OTHER_EXT.has(ext) ? "other" : "text";
}

// ---------- primus-plan：计划模式与待办（技术方案第 14.2、14.3 节） ----------

/** 计划模式的扩展命令：`/primus-plan on|off|status|approve <JSON>|revise <JSON>|answer <JSON>` */
export const PLAN_COMMAND = "primus-plan";
export const PLAN_WIDGET = "primus:plan";
export const TODO_WIDGET = "primus:todo";
/** ask_user 等待回答的问题（前端显示提问卡片）；清除表示没有待回答的问题 */
export const ASK_WIDGET = "primus:ask";
/** 提交计划等待审批的工具 */
export const PLAN_SUBMIT_TOOL = "plan_submit";
/** 维护待办清单的工具 */
export const TODO_TOOL = "todo";
/** 向用户提选择题的工具 */
export const ASK_USER_TOOL = "ask_user";

/**
 * 计划模式的阶段：
 *   off        普通模式
 *   planning   计划中（只读，guard 拦截修改）
 *   awaiting   已提交计划，等待用户审批（plan_submit 阻塞中）
 *   executing  已批准，按计划执行（待办未完成）
 */
export type PlanPhase = "off" | "planning" | "awaiting" | "executing";

export interface PlanStep {
  id: string;
  title: string;
  detail?: string;
  /** 涉及的文件（相对工作区或绝对路径） */
  files?: string[];
}

/** plan_submit 的参数，也是审批卡片显示的计划（每次提交完整替换上一版） */
export interface PlanDoc {
  title: string;
  /** 背景、目标与成功标准 */
  summary: string;
  steps: PlanStep[];
  risks?: string[];
  verification: string[];
  assumptions?: string[];
}

/** 批准后执行时的权限模式：自动编辑、每次询问，或保持当前模式 */
export type PlanApprovePermission = "edit" | "ask" | "keep";

/** `/primus-plan approve <JSON>` 的参数 */
export interface PlanApproveArgs {
  id: string;
  /** 用户在卡片上改过的计划（缺省表示按原计划） */
  plan?: PlanDoc;
  permission?: PlanApprovePermission;
}

/** `/primus-plan revise <JSON>` 的参数：不执行，带反馈继续完善 */
export interface PlanReviseArgs {
  id: string;
  feedback: string;
}

/** 一次提交的计划在界面上的状态 */
export type PlanStatus = "awaiting" | "approved" | "revising" | "cancelled";

/** `primus:plan` 的 data：当前阶段与最近一次提交的计划 */
export interface PlanData {
  phase: PlanPhase;
  /** 最近一次提交（p1、p2…）；还没提交过时缺省 */
  id?: string;
  status?: PlanStatus;
  plan?: PlanDoc;
  /** 计划 Markdown 文件的绝对路径 */
  path?: string;
}

/** plan_submit 工具结果的 details：卡片据此显示计划与结局 */
export interface PlanSubmitDetails {
  id: string;
  status: PlanStatus | "invalid" | "no_ui" | "not_planning";
  plan?: PlanDoc;
  /** 用户编辑过计划 */
  edited?: boolean;
  feedback?: string;
  path?: string;
}

export interface AskOption {
  label: string;
  description?: string;
}

export interface AskQuestion {
  id: string;
  /** 简短标签（12 字以内），卡片的小节标题 */
  header?: string;
  question: string;
  /** 2–4 个互斥选项；界面另在最后放一个输入框，用户可以不选而直接写自己的想法 */
  options: AskOption[];
}

/** `primus:ask` 的 data：一次 ask_user 调用的全部问题 */
export interface AskData {
  /** a1、a2…（回答时原样带回） */
  id: string;
  questions: AskQuestion[];
}

/** 一题的回答：选了某个选项（selected 为选项 label），或自己写了想法（other） */
export type AskAnswer = { selected: string } | { other: string };

/** `/primus-plan answer <JSON>` 的参数；cancel 为 true 表示用户关闭了提问（不回答） */
export interface AskAnswerArgs {
  id: string;
  answers?: Record<string, AskAnswer>;
  cancel?: boolean;
}

export type TodoStatus = "pending" | "in_progress" | "completed" | "skipped";

export interface TodoItem {
  id: string;
  text: string;
  status: TodoStatus;
}

/** `primus:todo` 的 data：完整的待办清单（每次整体替换；空数组表示没有待办） */
export interface TodoData {
  items: TodoItem[];
}

const PLAN_PHASES: readonly PlanPhase[] = ["off", "planning", "awaiting", "executing"];
const TODO_STATUSES: readonly TodoStatus[] = ["pending", "in_progress", "completed", "skipped"];

export const isPlanPhase = (v: unknown): v is PlanPhase =>
  typeof v === "string" && (PLAN_PHASES as readonly string[]).includes(v);
export const isTodoStatus = (v: unknown): v is TodoStatus =>
  typeof v === "string" && (TODO_STATUSES as readonly string[]).includes(v);

/** 校验待办项（来自工具参数或 primus:todo），不合法的项丢弃 */
export function normalizeTodoItems(value: unknown): TodoItem[] {
  if (!Array.isArray(value)) return [];
  const items: TodoItem[] = [];
  for (const raw of value) {
    const it = raw as Partial<TodoItem> | null;
    if (!it || typeof it.text !== "string" || !it.text.trim()) continue;
    items.push({
      id: typeof it.id === "string" && it.id ? it.id : String(items.length + 1),
      text: it.text.trim(),
      status: isTodoStatus(it.status) ? it.status : "pending",
    });
  }
  return items;
}

/**
 * 唇条显示的“当前步骤”：进行中的那一项；没有进行中的取第一项未完成的；全部完成或跳过时为 undefined
 */
export function currentTodo(items: readonly TodoItem[]): TodoItem | undefined {
  return items.find((i) => i.status === "in_progress") ?? items.find((i) => i.status === "pending");
}

/** 计划渲染成 Markdown（计划文件、批准后发给模型的计划正文） */
export function planToMarkdown(plan: PlanDoc): string {
  const list = (items: readonly string[] | undefined) =>
    (items ?? []).filter((s) => s.trim()).map((s) => `- ${s.trim()}`);
  const out = [`# ${plan.title.trim()}`, "", plan.summary.trim(), "", "## 步骤", ""];
  plan.steps.forEach((s, i) => {
    out.push(`${i + 1}. **${s.title.trim()}**`);
    if (s.files?.length) out.push(`   - 文件：${s.files.map((f) => `\`${f}\``).join("、")}`);
    if (s.detail?.trim())
      for (const line of s.detail.trim().split("\n")) out.push(`   ${line}`.trimEnd());
  });
  const section = (title: string, items: readonly string[] | undefined) => {
    const lines = list(items);
    if (lines.length) out.push("", `## ${title}`, "", ...lines);
  };
  section("风险", plan.risks);
  section("验证", plan.verification);
  section("假设", plan.assumptions);
  return `${out.join("\n")}\n`;
}

// ---------- primus-imagegen：对话内图片生成（ADR 0018） ----------

/** 图片生成工具名（primus-imagegen 注册的自定义工具） */
export const IMAGEGEN_TOOL = "generate_image";

/**
 * 生成意图（模型按场景选择，扩展映射到具体模型）：
 * default 通用；fast 草图、多方案、快速迭代；quality 海报、写实、细节与文字要求高
 */
export const IMAGEGEN_INTENTS = ["default", "fast", "quality"] as const;
export type ImageGenIntent = (typeof IMAGEGEN_INTENTS)[number];

/** 允许的尺寸：方图、横图、竖图，或由服务决定 */
export const IMAGEGEN_SIZES = ["1024x1024", "1536x1024", "1024x1536", "auto"] as const;
export type ImageGenSize = (typeof IMAGEGEN_SIZES)[number];

/** 一次最多生成的张数、最多参考的图片数 */
export const IMAGEGEN_MAX_COUNT = 4;
export const IMAGEGEN_MAX_REFERENCES = 4;

/** 生成结果的状态：done 已生成；failed 失败（原因在 error）；cancelled 用户停止 */
export type ImageGenStatus = "done" | "failed" | "cancelled";

/** 一张生成的图片：保存在数据目录 `users/<SID>/images` 下 */
export interface ImageGenImage {
  /** 绝对路径 */
  path: string;
  width?: number;
  height?: number;
}

/** 图片生成工具结果的 details（前端据此显示图片卡片） */
export interface ImageGenDetails {
  status: ImageGenStatus;
  prompt: string;
  intent: ImageGenIntent;
  size: ImageGenSize;
  /** 实际出图的模型（失败时为最后尝试的模型） */
  model?: string;
  images: ImageGenImage[];
  /** 服务改写后的提示词 */
  revisedPrompt?: string;
  /** 是否改图（带参考图） */
  edit?: boolean;
  /** 失败原因（给用户看） */
  error?: string;
}

// ---------- primus-web：联网搜索与读取网页（ADR 0020） ----------

/** 联网搜索工具名（primus-web 注册的自定义工具） */
export const WEBSEARCH_TOOL = "web_search";
/** 读取网页工具名（primus-web 注册的自定义工具） */
export const WEBFETCH_TOOL = "web_fetch";
/** 两个联网工具（设置里关闭联网时一起停用） */
export const WEB_TOOLS = [WEBSEARCH_TOOL, WEBFETCH_TOOL] as const;

/** 搜索结果的时间范围（LangSearch freshness；另可传 `YYYY-MM-DD` 或 `YYYY-MM-DD..YYYY-MM-DD`） */
export const WEBSEARCH_FRESHNESS = ["noLimit", "oneDay", "oneWeek", "oneMonth", "oneYear"] as const;
export type WebSearchFreshness = (typeof WEBSEARCH_FRESHNESS)[number];

/** 一次搜索最多返回的结果数 */
export const WEBSEARCH_MAX_COUNT = 20;

/** 联网工具结果的状态：done 完成；failed 失败（原因在 error）；cancelled 用户停止 */
export type WebToolStatus = "done" | "failed" | "cancelled";

/** 一条搜索结果（前端显示来源用，不含摘要正文） */
export interface WebSearchResult {
  title: string;
  url: string;
  /** 域名（`www.example.com`） */
  site: string;
  /** 发布日期（服务给出时，ISO 字符串） */
  date?: string;
}

/** web_search 工具结果的 details */
export interface WebSearchDetails {
  status: WebToolStatus;
  query: string;
  results: WebSearchResult[];
  error?: string;
}

/** web_fetch 工具结果的 details */
export interface WebFetchDetails {
  status: WebToolStatus;
  /** 请求的地址 */
  url: string;
  /** 跳转后的最终地址 */
  finalUrl?: string;
  /** 网页标题 */
  title?: string;
  /** 内容类型（`text/html` 等，不含参数） */
  contentType?: string;
  /** 正文总字符数（转换成文本之后） */
  totalChars?: number;
  /** 本次返回的字符范围 [start, end) */
  range?: [number, number];
  /** 按 find 查找时命中的次数 */
  matches?: number;
  error?: string;
}

/** 联网设置（薄壳 `web_settings_get` / `web_settings_set`，文件 `users/<SID>/app/web.json`） */
export interface WebSettings {
  /** 允许 AI 联网搜索与读取网页（默认开） */
  enabled: boolean;
}

// ---------- primus-memory：跨会话记忆（ADR 0029） ----------

/** 记忆工具名（primus-memory 注册的自定义工具） */
export const MEMORY_TOOL = "memory";

/** 记忆设置（薄壳 `memory_settings_get` / `memory_settings_set`，文件 `users/<SID>/app/memory.json`） */
export interface MemorySettings {
  /** 允许 AI 读写跨会话记忆（默认开） */
  enabled: boolean;
}

// ---------- primus-subagent：子 Agent（技术方案第 14.1 节、ADR 0025） ----------

/** 子 Agent 工具名（primus-subagent 注册的自定义工具） */
export const SUBAGENT_TOOL = "subagent";
/** 本会话正在运行的子 Agent（只给唇条显示活跃计数与摘要；卡片以工具结果的 details 为准） */
export const SUBAGENTS_WIDGET = "primus:subagents";

/** 子 Agent 可用的只读工具（默认全部给） */
export const SUBAGENT_READ_TOOLS = ["read", "grep", "find", "ls"] as const;
/** 子 Agent 可申请的修改文件工具 */
export const SUBAGENT_EDIT_TOOLS = ["edit", "write"] as const;
/** 子 Agent 可申请的命令工具 */
export const SUBAGENT_COMMAND_TOOLS = ["bash", "powershell"] as const;
/** 子 Agent 可申请的全部工具（白名单）；联网工具即 WEB_TOOLS */
export const SUBAGENT_TOOLS = [
  ...SUBAGENT_READ_TOOLS,
  WEBSEARCH_TOOL,
  WEBFETCH_TOOL,
  ...SUBAGENT_EDIT_TOOLS,
  ...SUBAGENT_COMMAND_TOOLS,
] as const;
export type SubagentToolName = (typeof SUBAGENT_TOOLS)[number];

/**
 * 子 Agent 设置（`users/<SID>/app/subagent.json`，薄壳 `subagent_settings_get/set` 读写，经 PRIMUS_SUBAGENT_SETTINGS
 * 传给 primus-subagent，每次调用时读取）
 */
export interface SubagentSettings {
  /** `<渠道 ID>/<模型 ID>`；缺省时与主会话相同 */
  model?: string;
  /** 指定了子 Agent 模型时的思考强度（默认 low） */
  thinking: string;
  /** 每个会话同时运行的上限 1–SUBAGENT_MAX_CONCURRENCY */
  maxConcurrency: number;
  /** 单个子 Agent 的时长上限（分钟）1–120，默认 30 */
  timeoutMinutes: number;
  /** 单个子 Agent 的工具回合上限 5–200，默认 50 */
  maxTurns: number;
}

/** 每个会话同时运行的子 Agent 上限（可在设置里调低，不能调高） */
export const SUBAGENT_MAX_CONCURRENCY = 3;

/**
 * 子 Agent 的状态：queued 排队等空位；running 运行中；done 完成；failed 失败（原因在 error）；
 * cancelled 用户停止；timeout 超过时长上限；limit 超过工具回合上限（已有结论作为部分结果返回）
 */
export type SubagentStatus =
  | "queued"
  | "running"
  | "done"
  | "failed"
  | "cancelled"
  | "timeout"
  | "limit";

/** 子 Agent 调用过的一次工具（卡片的过程摘要） */
export interface SubagentStep {
  tool: string;
  /** 一行摘要：路径、命令或关键词 */
  summary: string;
  /** 运行中为 true；结束后缺省 */
  running?: boolean;
  isError?: boolean;
}

/** 子 Agent 的累计用量（与 Usage 同口径） */
export interface SubagentUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** 费用合计（美元） */
  cost: number;
  /** 模型调用次数 */
  turns: number;
}

/** subagent 工具的 details（tool_execution_update 实时推送，结束后随工具结果落盘） */
export interface SubagentDetails {
  v: 1;
  /** 本次调用的 toolCallId */
  id: string;
  /** 简短名称（模型给的 name，没有时取任务首行） */
  name: string;
  task: string;
  status: SubagentStatus;
  /** 子 Agent 实际可用的工具 */
  tools: string[];
  /** `<渠道 ID>/<模型 ID>` */
  model?: string;
  thinking?: string;
  /** 最近的工具调用（最多 SUBAGENT_MAX_STEPS 条，更早的只计入 stepCount） */
  steps: SubagentStep[];
  /** 调用过的工具总数 */
  stepCount: number;
  usage: SubagentUsage;
  /** 完整过程（子会话 JSONL）的绝对路径，位于 `users/<SID>/artifacts/subagents/` 下 */
  transcript?: string;
  /** Unix 毫秒 */
  startedAt?: number;
  endedAt?: number;
  /** 失败原因（给用户看） */
  error?: string;
}

/**
 * 子 Agent 转到主界面的确认框标题前缀：`子 Agent · <名称>：<原标题>`。确认卡片据此显示来源标签（名称最长 NAME 字）
 */
export const SUBAGENT_TITLE_PREFIX = "子 Agent · ";

/** 拆出确认框标题里的子 Agent 来源；不是子 Agent 转来的返回 source undefined */
export function splitSubagentTitle(title: string): { source?: string; title: string } {
  if (!title.startsWith(SUBAGENT_TITLE_PREFIX)) return { title };
  const rest = title.slice(SUBAGENT_TITLE_PREFIX.length);
  const i = rest.indexOf("：");
  // 名称不含“：”且不超过 24 字（primus-subagent 的 NAME_MAX_CHARS）
  if (i <= 0 || [...rest.slice(0, i)].length > 24) return { title };
  return { source: rest.slice(0, i), title: rest.slice(i + 1) };
}

/** details.steps 保留的最近工具调用数 */
export const SUBAGENT_MAX_STEPS = 20;

/** `primus:subagents` 的 data：本会话正在排队或运行的子 Agent */
export interface SubagentsData {
  active: { id: string; name: string; status: "queued" | "running"; currentTool?: string }[];
}

// ---------- primus-checkpoint：检查点与变更清单（技术方案第 15.3、15.4 节、ADR 0026） ----------

/** 本会话 Agent 改过的文件（每轮结束、撤销后推送） */
export const CHANGES_WIDGET = "primus:changes";
/** 单个文件的 Diff（前端发 `/primus-change-diff <路径>` 后推送） */
export const CHANGE_DIFF_WIDGET = "primus:change-diff";
/** 把整个工作区恢复到某个检查点：`/primus-restore <检查点 ID | base>`（base = 本会话第一次修改之前） */
export const RESTORE_COMMAND = "primus-restore";
/** 把一个文件恢复到本会话第一次修改之前：`/primus-revert-file <路径>` */
export const REVERT_FILE_COMMAND = "primus-revert-file";
/** 读取一个改动文件的 Diff：`/primus-change-diff <路径>` */
export const CHANGE_DIFF_COMMAND = "primus-change-diff";
/** `/primus-restore` 的参数：本会话第一次修改之前的检查点 */
export const RESTORE_BASE = "base";

/**
 * 检查点不可用的原因：no-git 找不到 git 程序；workspace 工作区是磁盘根目录或用户主目录（范围太大，不建快照）；
 * too-large 建快照超时（工作区太大）；error 其他错误（详见 message）
 */
export type CheckpointUnavailableReason = "no-git" | "workspace" | "too-large" | "error";

export type ChangeStatus = "added" | "modified" | "deleted";

/** 一个改动文件：与本会话第一次修改之前相比 */
export interface ChangedFile {
  /** 相对工作区的路径，分隔符为 `/` */
  path: string;
  status: ChangeStatus;
  /** 增删行数；二进制文件缺省 */
  additions?: number;
  deletions?: number;
  binary?: boolean;
}

/** 一个检查点：某一轮第一次修改文件之前的快照 */
export interface CheckpointInfo {
  /** 影子仓库里的提交 ID */
  id: string;
  /** 快照时会话的当前条目（这一轮之前的最后一条） */
  entryId?: string;
  /** Unix 毫秒 */
  at: number;
}

/** `primus:changes` 的 data */
export interface ChangesData {
  available: boolean;
  reason?: CheckpointUnavailableReason;
  /** 不可用时给用户看的说明 */
  message?: string;
  /** 本会话 Agent 改过、且与第一次修改之前仍有差异的文件，按路径排序 */
  files: ChangedFile[];
  /** 文件超过 CHANGES_MAX_FILES 时截断 */
  truncated?: boolean;
  /** 本会话的检查点，从早到晚（最多 CHECKPOINTS_MAX 个） */
  checkpoints: CheckpointInfo[];
  /** 撤销、恢复等命令的结果（只在命令执行后的这次推送里带；at 为 Unix 毫秒，用来区分两次相同的提示） */
  notice?: { type: "info" | "warning" | "error"; message: string; at: number };
}

/** `primus:change-diff` 的 data */
export interface ChangeDiffData {
  path: string;
  /** 统一格式 Diff（不含 diff --git 头）；二进制文件为空串 */
  diff: string;
  binary?: boolean;
  /** 超过 CHANGE_DIFF_MAX_BYTES 时截断 */
  truncated?: boolean;
}

export const CHANGES_MAX_FILES = 500;
export const CHECKPOINTS_MAX = 200;
export const CHANGE_DIFF_MAX_BYTES = 256 * 1024;

// ---------- primus-ssh：远程 SSH 工具组（ADR 0027） ----------

export const SSH_EXEC_TOOL = "ssh_exec";
export const SSH_READ_TOOL = "ssh_read";
export const SSH_WRITE_TOOL = "ssh_write";
export const SSH_LS_TOOL = "ssh_ls";

export const SSH_TOOLS = [SSH_EXEC_TOOL, SSH_READ_TOOL, SSH_WRITE_TOOL, SSH_LS_TOOL] as const;
export type SshToolName = (typeof SSH_TOOLS)[number];

/** 远程 SSH 认证方式 */
export type SshAuthMethod = "password" | "agent" | "key";

/** 薄壳 `ssh_connect` 与探针 CLI 共用的结果状态 */
export type SshConnectStatus =
  | "connected"
  | "host_key_unknown"
  | "host_key_changed"
  | "auth_failed"
  | "connect_failed";

export interface SshConnectResult {
  status: SshConnectStatus;
  /** 连接成功时使用的认证方式 */
  authMethod?: SshAuthMethod;
  /** 远程主机公钥的 SHA-256 指纹（`SHA256:...`） */
  fingerprint?: string;
  /** 远程主机公钥算法（如 `ssh-ed25519`） */
  hostKeyAlgorithm?: string;
  /** `host_key_changed` 时之前信任的 SHA-256 指纹 */
  expectedFingerprint?: string;
  /** 本服务器是否在保险库中保存了密码 */
  hasPassword?: boolean;
  /** 给用户展示的简短说明或错误信息 */
  message: string;
}

// ---------- primus-schedule：定时任务（ADR 0030） ----------

/** 定时任务工具名（primus-schedule 注册的自定义工具；定时运行的会话里不注册） */
export const SCHEDULE_TOOL = "schedule";
/** 定时任务目录（薄壳传给 Core）：`users/<SID>/app/schedules` */
export const SCHEDULES_DIR_ENV = "PRIMUS_SCHEDULES_DIR";
/** 定时运行的会话（薄壳拉起时设为 "1"）：guard 叠加无人值守限制，不注册 plan 与 schedule */
export const SCHEDULED_ENV = "PRIMUS_SCHEDULED";
/** 定时运行的权限模式（ask / edit / full） */
export const SCHEDULED_MODE_ENV = "PRIMUS_SCHEDULED_MODE";

/** 运行计划：单次（绝对时间）、每天（本地时间，可选星期）、固定间隔（从创建时间起算） */
export type ScheduleSpec =
  | { kind: "once"; at: string }
  /** `weekdays` 为 1（周一）…7（周日），空数组表示每天 */
  | { kind: "daily"; time: string; weekdays: number[] }
  | { kind: "interval"; minutes: number };

export type SchedulePermission = "ask" | "edit" | "full";

/** 一个定时任务（文件 `schedules/<id>.json`） */
export interface ScheduleTask {
  v: 1;
  /** `t_` + 8 位小写字母数字 */
  id: string;
  name: string;
  prompt: string;
  /** 工作区绝对路径；空字符串为闲聊目录 */
  workspace: string;
  schedule: ScheduleSpec;
  permissionMode: SchedulePermission;
  /** `provider/modelId`；空字符串用默认模型 */
  model: string;
  enabled: boolean;
  createdBy: "user" | "agent";
  createdAt: string;
  updatedAt: string;
}

export type ScheduleRunState = "queued" | "running" | "done" | "error" | "skipped" | "interrupted";

/** 一次运行（`schedules/runs.jsonl` 的一行，同一 `runId` 取最后一行） */
export interface ScheduleRun {
  runId: string;
  scheduleId: string;
  /** 计划触发时间（ISO）；立即运行为点击时间 */
  due: string;
  state: ScheduleRunState;
  /** 这条记录写下的时间（ISO） */
  at: string;
  sessionFile?: string;
  /** 运行时的工作区（任务之后可能改了工作区，打开旧会话用这个） */
  workspace?: string;
  /** 最后一条回复的前 140 字，或出错原因 */
  summary?: string;
}

/** `schedule_list` 的一项：任务与薄壳算出的状态 */
export interface ScheduleItem {
  task: ScheduleTask;
  /** 下次触发时间（ISO）；停用或单次已过期时缺省 */
  nextDue?: string;
  lastRun?: ScheduleRun;
  /** 正在运行 / 排队中 */
  running: boolean;
  queued: boolean;
}

/** 界面新建或修改的任务（`schedule_save`）：`id` 为空时新建 */
export interface ScheduleInput {
  id?: string;
  name: string;
  prompt: string;
  workspace: string;
  schedule: ScheduleSpec;
  permissionMode: SchedulePermission;
  model: string;
  enabled: boolean;
}

// ---------- primus-knowledge：Primind（WeKnora）知识库检索 ----------

/** 知识库工具名（primus-knowledge 注册的自定义只读工具） */
export const KNOWLEDGE_TOOL = "knowledge";
/**
 * 旧版知识库服务根地址快照变量：薄壳已不再下发（并在拉起 Core 时清除），扩展也不再读取；
 * 地址只来自 {@link KNOWLEDGE_SETTINGS_ENV} 指向的配置文件。保留常量仅为兼容引用。
 */
export const KNOWLEDGE_BASE_URL_ENV = "PRIMUS_KNOWLEDGE_BASE_URL";
/** 知识库配置文件 knowledge.json 的路径（薄壳传给 Core；含登录时生效的 baseUrl 与 tokenOrigin） */
export const KNOWLEDGE_SETTINGS_ENV = "PRIMUS_KNOWLEDGE_SETTINGS";
/** 知识库请求是否启用鉴权头（只认 "1" / "true" / "0" / "false"，与薄壳一致；薄壳传给 Core） */
export const KNOWLEDGE_AUTH_ENV = "PRIMUS_KNOWLEDGE_AUTH";
/** 鉴权令牌在保险库中的键名 */
export const KNOWLEDGE_SECRET_ID = "account:token";
