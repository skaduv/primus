"use client";

import {
  type AgentMessage,
  IMAGEGEN_TOOL,
  type ImageGenDetails,
  PLAN_SUBMIT_TOOL,
  type PlanSubmitDetails,
  SUBAGENT_TOOL,
  WEB_TOOLS,
  WEBFETCH_TOOL,
  WEBSEARCH_TOOL,
} from "@primus/protocol";
import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { FileIcon, Icon, type IconName } from "@/components/icons";
import { preloadable } from "@/lib/preloadable";
import { strings } from "@/lib/strings";
import { cn } from "@/lib/utils";
import type { SessionState, TimelineContent, ToolRun } from "@/stores/session-store";
import { CopyButton, revealOnTurnHover } from "./copy-button";
import { formatElapsed } from "./elapsed";
import { type ErrorActions, ErrorCard, RetryNotice } from "./error-card";
import { fileIconForName } from "./file-ref";
import { MarkdownText } from "./message-content";
import { PlanCard } from "./plan-card";
import { SubagentGroup } from "./subagent-card";
import { ElapsedTimer, ThinkingWave } from "./thinking-wave";
import { WebTrail } from "./web-trail";
import { Collapse, StepButton } from "./work-step";

/**
 * 图片生成卡片（含粒子动画）只在有出图调用的轮次出现：按需加载，主界面空闲时预取（preloadTurnExtras），
 * 已加载时同步渲染
 */
const imageGenCard = preloadable(() => import("./image-gen-card").then((m) => m.ImageGenCard));
const ImageGenCard = imageGenCard.Component;

/** 预取时间线里按需加载的卡片 */
export function preloadTurnExtras(): Promise<void> {
  return imageGenCard.preload();
}

// 一轮回复（一条用户消息之后的全部助手消息与工具结果）按“工作过程 + 总结”展示：
// 业界一般叫 Chain of Thought / 推理与工具调用分组（Vercel AI Elements 的 ChainOfThought、
// assistant-ui 的 GroupedParts、Codex 桌面版的“Worked for 8m 28s”）。
// 中间的思考、过程说明、工具调用按顺序放进可折叠的工作过程，运行中展开、实时追加；
// 结束后自动收起成“用时 8m 28s”，最后一条不带工具调用的回复作为总结显示在下面。
// 思考只在进行中显示（动画图标 +“正在思考”与最新几行）；思考结束后这一行从时间线上移除，不留“思考”记录。
//
// 性能：运行中只有计时器每秒刷新（独立组件），流光等动画只用 opacity/transform，交给合成器，
// 不触发重绘（WebView2 下背景裁剪文字的渐变动画会让 GPU 持续重绘磨砂玻璃）。

const t = strings.chat.work;

type ToolKind = keyof typeof t.tools;

const toolKinds: Record<string, ToolKind> = {
  read: "read",
  bash: "bash",
  powershell: "bash",
  edit: "edit",
  write: "write",
  grep: "search",
  find: "search",
  ls: "search",
  glob: "search",
  [IMAGEGEN_TOOL]: "image",
  [WEBSEARCH_TOOL]: "web",
  [WEBFETCH_TOOL]: "fetch",
};

const toolIcons: Record<ToolKind, IconName> = {
  read: "file-text",
  bash: "terminal",
  edit: "pen-edit",
  write: "pen-edit",
  search: "search",
  skill: "bulb",
  mcp: "server",
  image: "image",
  web: "globe",
  fetch: "link",
  other: "tool",
};

const WEB_TOOL_NAMES = new Set<string>(WEB_TOOLS);

/** 读取技能目录里的文件（`SKILL.md` 或任意 `skills/` 目录下的文件）算作使用技能 */
const SKILL_PATH = /(^|[\\/])(SKILL\.md$|skills[\\/])/i;

/** MCP 工具：直接暴露的 `mcp__<服务器>__<工具>`，以及经 codemode 调用的 */
const isMcpTool = (name: string) => name.startsWith("mcp__") || name === "codemode";

const kindOf = (call: ToolCallBlock | undefined): ToolKind => {
  if (!call) return "other";
  if (isMcpTool(call.name)) return "mcp";
  const kind = toolKinds[call.name] ?? "other";
  if (kind === "read" && SKILL_PATH.test(argOf(call))) return "skill";
  return kind;
};

type ToolCallBlock = Extract<TimelineContent, { type: "toolCall" }>;
type ToolStatus = ToolRun["status"];

/** 一次工具调用的状态与输出：运行中取实时事件，历史会话取工具结果消息 */
interface CallInfo {
  status: ToolStatus;
  /** 输出内容（原始块）：只在展开时才拼成文本，流式过程中每次渲染不去拼接大段输出 */
  content: unknown;
  /** 工具结果的结构化 details（联网步骤据此显示来源） */
  details?: unknown;
}

type Step =
  | { kind: "note"; key: string; text: string; live: boolean }
  | { kind: "thought"; key: string; text: string }
  | { kind: "tools"; key: string; calls: ToolCallBlock[] }
  /** 联网搜索与读取网页（ADR 0020）：连续的联网调用一行一行显示成研究轨迹 */
  | { kind: "web"; key: string; calls: ToolCallBlock[] }
  /** 子 Agent（ADR 0025）：同一条助手消息里连续的 subagent 调用归为一组卡片 */
  | { kind: "subagents"; key: string; calls: ToolCallBlock[]; message: number };

interface TurnLayout {
  steps: Step[];
  /** 总结：最后一条不带工具调用的回复的正文 */
  answer: { key: string; text: string; live: boolean }[];
  /** 计划模式提交的计划（plan_submit）：不放进工作过程，单独显示成计划卡片 */
  plans: ToolCallBlock[];
  /** 生成图片（generate_image）：工作过程里照常有一行，图片另在总结前显示成图片卡片（ADR 0018） */
  images: ToolCallBlock[];
  /** 最后一条助手消息（停止、出错的标记跟在总结后面） */
  last?: Extract<AgentMessage, { role: "assistant" }>;
  end?: number;
  results: Map<string, { isError: boolean; content: unknown; details?: unknown }>;
}

const hasText = (b: TimelineContent | undefined) => b?.type === "text" && b.text.trim() !== "";

function textOfContent(content: unknown): string {
  if (!Array.isArray(content)) return typeof content === "string" ? content : "";
  return content
    .map((c: { type?: string; text?: string }) => (c?.type === "text" ? (c.text ?? "") : ""))
    .join("");
}

function layoutTurn(messages: AgentMessage[], streaming: boolean): TurnLayout {
  const assistants = messages.filter(
    (m): m is Extract<AgentMessage, { role: "assistant" }> => m.role === "assistant",
  );
  const results = new Map<string, { isError: boolean; content: unknown; details?: unknown }>();
  for (const m of messages)
    if (m.role === "toolResult")
      results.set(m.toolCallId, {
        isError: m.isError,
        content: m.content,
        details: (m as { details?: unknown }).details,
      });

  const last = assistants.at(-1);
  const lastContent = ((last?.content as TimelineContent[]) ?? []).filter(Boolean);
  const lastIsAnswer =
    lastContent.length > 0 &&
    !lastContent.some((b) => b.type === "toolCall") &&
    lastContent.some(hasText);

  const steps: Step[] = [];
  const plans: ToolCallBlock[] = [];
  const images: ToolCallBlock[] = [];
  const answer: TurnLayout["answer"] = [];
  assistants.forEach((m, mi) => {
    const content = ((m.content as TimelineContent[]) ?? []).filter(Boolean);
    const isLast = m === last;
    content.forEach((block, bi) => {
      const key = `${mi}-${bi}`;
      const live = streaming && isLast && bi === content.length - 1;
      if (block.type === "text") {
        if (!block.text.trim()) return;
        if (isLast && lastIsAnswer) answer.push({ key, text: block.text, live });
        else steps.push({ kind: "note", key, text: block.text, live });
      } else if (block.type === "thinking") {
        // 只显示进行中的思考：后面一出现正文或工具调用（或这一轮结束），思考行就消失
        if (!live || !block.thinking.trim()) return;
        steps.push({ kind: "thought", key, text: block.thinking });
      } else if (block.type === "toolCall") {
        if (block.name === PLAN_SUBMIT_TOOL) {
          plans.push(block);
          return;
        }
        if (block.name === IMAGEGEN_TOOL) images.push(block);
        if (block.name === SUBAGENT_TOOL) {
          const prev = steps.at(-1);
          if (prev?.kind === "subagents" && prev.message === mi) prev.calls.push(block);
          else steps.push({ kind: "subagents", key, calls: [block], message: mi });
          return;
        }
        const kind = WEB_TOOL_NAMES.has(block.name) ? "web" : "tools";
        const prev = steps.at(-1);
        if (prev?.kind === kind) prev.calls.push(block);
        else steps.push({ kind, key, calls: [block] });
      }
    });
  });
  const stamps = messages
    .map((m) => (m as { timestamp?: number }).timestamp)
    .filter((n): n is number => typeof n === "number" && n > 0);
  return {
    steps,
    plans,
    images,
    answer,
    last,
    end: stamps.length ? Math.max(...stamps) : undefined,
    results,
  };
}

export { formatElapsed };

/** 计时：运行中每秒刷新，只重渲染这一小段文字 */
function Elapsed({ start, end, running }: { start: number; end?: number; running: boolean }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [running]);
  return (
    <span className="tabular-nums">{formatElapsed((running ? now : (end ?? now)) - start)}</span>
  );
}

function argOf(call: ToolCallBlock): string {
  const a = call.arguments ?? {};
  const pick = (k: string) => (typeof a[k] === "string" ? (a[k] as string) : undefined);
  return (
    pick("command") ??
    pick("path") ??
    pick("file_path") ??
    pick("pattern") ??
    pick("query") ??
    pick("url") ??
    pick("prompt") ??
    ""
  );
}

/** `mcp__github__search_issues` → `github · search_issues` */
const mcpLabel = (name: string) => {
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  return m ? `${m[1]} · ${m[2]}` : name;
};

const firstLine = (s: string) => (s.split("\n")[0] ?? "").trim();

/** 参数是文件路径的工具 */
const FILE_KINDS = new Set<ToolKind>(["read", "edit", "write", "skill"]);

const baseName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

/** 输出最多显示这么多字符（取末尾）：长输出只看结尾 */
const OUTPUT_LIMIT = 6000;

/** 一次工具调用：一行“已运行 git status”，展开看命令与输出 */
function ToolCallRow({ call, info }: { call: ToolCallBlock; info: CallInfo }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const kind = kindOf(call);
  const running = info.status === "running";
  const verb = running ? t.tools[kind].running : t.tools[kind].done;
  const arg = firstLine(argOf(call));
  // 读取 / 编辑 / 写入文件：路径前加彩色文件类型图标
  const fileIcon = FILE_KINDS.has(kind) && arg ? fileIconForName(baseName(arg)) : undefined;
  const output = useMemo(() => {
    if (!open) return "";
    const text = textOfContent(info.content);
    return text.length > OUTPUT_LIMIT ? `…${text.slice(-OUTPUT_LIMIT)}` : text;
  }, [open, info.content]);
  return (
    <div>
      <StepButton
        open={open}
        onToggle={() => setOpen((o) => !o)}
        controls={id}
        icon={toolIcons[kind]}
        failed={info.status === "error"}
      >
        {kind === "other" || kind === "mcp" ? `${verb} ${mcpLabel(call.name)}` : verb}
        {fileIcon && (
          <FileIcon name={fileIcon} size="sm" className="ml-1.5 inline-block align-[-3px]" />
        )}
        {arg && (
          <span className={cn("font-mono text-xs opacity-80", fileIcon ? "ml-1" : "ml-1.5")}>
            {arg}
          </span>
        )}
      </StepButton>
      <Collapse open={open} id={id}>
        <div className="mt-1 mb-1.5 overflow-hidden rounded-xl bg-hover/70 ring-1 ring-border/60">
          <div className="px-3 pt-2 text-2xs text-muted">
            {kind === "bash" ? "Shell" : call.name}
          </div>
          <pre className="output-fade max-h-64 overflow-auto px-3 pt-1.5 pb-3 font-mono text-xs leading-relaxed">
            {argOf(call) && (
              <>
                <span className="text-muted">{kind === "bash" ? "$ " : ""}</span>
                <span className="text-fg">{argOf(call)}</span>
                {"\n"}
              </>
            )}
            <span className={cn("text-fg/70", info.status === "error" && "text-danger")}>
              {output || (running ? "…" : "")}
            </span>
          </pre>
        </div>
      </Collapse>
    </div>
  );
}

/** 连续的工具调用：一次只显示一行；多次时先一行汇总（“运行了命令、已读取文件 3”），展开列出每一次 */
function ToolGroup({
  calls,
  infoOf,
  turnRunning,
}: {
  calls: ToolCallBlock[];
  infoOf: (call: ToolCallBlock) => CallInfo;
  turnRunning: boolean;
}) {
  const infos = calls.map(infoOf);
  const running = infos.some((i) => i.status === "running");
  // 进行中的那组展开，看得到每一步；完成后收起成一行（用户点过则听用户的）
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const open = userOpen ?? (running && turnRunning);
  const id = useId();
  if (calls.length === 1) {
    const [call] = calls as [ToolCallBlock];
    return <ToolCallRow call={call} info={infos[0] as CallInfo} />;
  }
  const failed = infos.filter((i) => i.status === "error").length;
  const kinds = [...new Set(calls.map((c) => kindOf(c)))];
  const lastKind = kindOf(calls.at(-1));
  const label = kinds
    .map((k) => (running && k === lastKind ? t.groups[k].running : t.groups[k].done))
    .join("、");
  return (
    <div>
      <StepButton
        open={open}
        onToggle={() => setUserOpen(!open)}
        controls={id}
        icon={toolIcons[lastKind]}
        failed={failed > 0}
      >
        {label}
        <span className="ml-1.5 tabular-nums opacity-60">{calls.length}</span>
        {failed > 0 && (
          <span className="ml-1.5 text-danger">
            {failed} {t.failed}
          </span>
        )}
      </StepButton>
      <Collapse open={open} id={id}>
        <div className="mt-0.5 ml-[7px] flex flex-col border-border/80 border-l pl-3">
          {calls.map((c, i) => (
            <div key={c.id} className="step-in">
              <ToolCallRow call={c} info={infos[i] as CallInfo} />
            </div>
          ))}
        </div>
      </Collapse>
    </div>
  );
}

/**
 * 进行中的思考：波纹点阵 +“正在思考”流光 + 计时（ADR 0019），默认展开显示最新几行，可收起。
 * 思考结束后这一步不再出现在时间线上（layoutTurn 只收进行中的思考）。
 */
function ThoughtStep({ text }: { text: string }) {
  const [open, setOpen] = useState(true);
  const id = useId();
  const tailRef = useRef<HTMLDivElement>(null);
  // 贴着最新内容：平滑揭示时 text 不变、显示的内容仍在逐帧变长，所以按内容尺寸变化滚到底
  // biome-ignore lint/correctness/useExhaustiveDependencies: 内容变长时（text）也要滚到底
  useLayoutEffect(() => {
    const el = tailRef.current;
    if (!open || !el) return;
    const stick = () => {
      el.scrollTop = el.scrollHeight;
    };
    stick();
    const content = el.firstElementChild;
    if (!content || typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(stick);
    observer.observe(content);
    return () => observer.disconnect();
  }, [text, open]);
  return (
    <div>
      <StepButton
        open={open}
        onToggle={() => setOpen(!open)}
        controls={id}
        icon="thinking"
        lead={<ThinkingWave className="mx-px" />}
        labelClass="think-shimmer font-medium"
        trailing={<ElapsedTimer />}
        live
      >
        {t.thinkingNow}
      </StepButton>
      <Collapse open={open} id={id}>
        <div
          ref={tailRef}
          className="thought-live mt-1 mb-1 ml-[7px] max-h-[7.5em] overflow-y-auto border-border/80 border-l pl-3 text-xs text-muted leading-relaxed"
        >
          <MarkdownText text={text} streaming />
        </div>
      </Collapse>
    </div>
  );
}

function StepView({
  step,
  infoOf,
  turnRunning,
}: {
  step: Step;
  infoOf: (call: ToolCallBlock) => CallInfo;
  turnRunning: boolean;
}) {
  if (step.kind === "tools")
    return <ToolGroup calls={step.calls} infoOf={infoOf} turnRunning={turnRunning} />;
  if (step.kind === "web") return <WebTrail calls={step.calls} infoOf={infoOf} />;
  if (step.kind === "subagents") return <SubagentGroup calls={step.calls} infoOf={infoOf} />;
  if (step.kind === "thought") return <ThoughtStep text={step.text} />;
  return (
    <MarkdownText text={step.text} streaming={step.live} className="py-0.5 text-base text-fg/85" />
  );
}

export interface AgentTurnProps {
  /** 这一轮的助手消息与工具结果 */
  messages: AgentMessage[];
  toolRuns: Record<string, ToolRun>;
  /** 这一轮仍在进行（最后一轮且会话运行中） */
  running: boolean;
  /** 最后一条消息正在流式输出 */
  streaming: boolean;
  /** 用户消息的时间（计时起点） */
  startedAt?: number;
  /** Core 正在自动重试（只传给最后一轮） */
  retry?: SessionState["retry"];
  /** 最近一次自动重试的结果（只传给最后一轮） */
  retryResult?: SessionState["retryResult"];
  /** 停止自动重试（abort_retry） */
  onStopRetry?: () => Promise<boolean>;
  /** 错误卡片的操作（只传给最后一轮） */
  errorActions?: ErrorActions;
  /** 渠道 ID → 显示名 */
  providerNames?: Record<string, string>;
}

function sameTurn(a: AgentTurnProps, b: AgentTurnProps): boolean {
  if (
    a.running !== b.running ||
    a.streaming !== b.streaming ||
    a.startedAt !== b.startedAt ||
    a.messages.length !== b.messages.length ||
    a.retry !== b.retry ||
    a.retryResult !== b.retryResult ||
    a.onStopRetry !== b.onStopRetry ||
    a.errorActions !== b.errorActions ||
    a.providerNames !== b.providerNames
  )
    return false;
  for (let i = 0; i < a.messages.length; i++) if (a.messages[i] !== b.messages[i]) return false;
  // 工具运行状态只影响仍在进行的一轮；历史轮次的状态取自工具结果消息
  return a.toolRuns === b.toolRuns || !b.running;
}

/** 被停止 / 截断后的“继续”：不重发上一句，让 Agent 从当前上下文接着做 */
function ContinueButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex items-center gap-0.5 rounded-full border border-border px-2 py-0.5 text-2xs text-fg outline-none transition-colors hover:bg-hover focus-visible:ring-2 focus-visible:ring-accent/40"
    >
      {strings.chat.continue}
      <Icon name="chevron-right" size="xs" />
    </button>
  );
}

export const AgentTurn = memo(function AgentTurn({
  messages,
  toolRuns,
  running,
  streaming,
  startedAt,
  retry,
  retryResult,
  onStopRetry,
  errorActions,
  providerNames,
}: AgentTurnProps) {
  const { steps, plans, images, answer, last, end, results } = layoutTurn(messages, streaming);
  // 展开状态：用户点过就听用户的；否则运行中展开、结束后自动收起
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  useEffect(() => {
    if (running) setUserOpen(null);
  }, [running]);
  const open = userOpen ?? running;
  const [mountedAt] = useState(() => Date.now());
  const start = startedAt && startedAt > 0 ? startedAt : mountedAt;
  const id = useId();

  const infoOf = (call: ToolCallBlock): CallInfo => {
    const run = toolRuns[call.id];
    const result = results.get(call.id);
    // 工具结果消息是定稿：有它就以它为准（tool_execution_end 丢失时 toolRuns 会一直停在 running）
    const status: ToolStatus = result
      ? result.isError
        ? "error"
        : "done"
      : (run?.status ?? (running ? "running" : "done"));
    return {
      status,
      content: result?.content ?? run?.result?.content,
      details: result?.details ?? run?.result?.details,
    };
  };
  const answerText = answer.map((a) => a.text).join("\n\n");

  return (
    <article aria-label={strings.chat.assistant} className="msg-in group/turn flex flex-col gap-3">
      {/* 运行中始终显示“正在工作”：模型生成长工具参数时可能很久没有新内容，回复会停在半句话上 */}
      {(steps.length > 0 || running) && (
        <div className="flex flex-col">
          <button
            type="button"
            aria-expanded={open}
            aria-controls={id}
            aria-label={open ? t.collapse : t.expand}
            onClick={() => setUserOpen(!open)}
            className="group/work -mx-1.5 flex items-center gap-1 self-start rounded-lg px-1.5 py-[3px] text-sm text-muted outline-none transition-colors duration-200 hover:bg-hover/60 hover:text-fg focus-visible:ring-2 focus-visible:ring-accent/40"
          >
            <span className={cn(running && "text-pulse")}>{running ? t.running : t.elapsed}</span>
            <Elapsed start={start} end={end} running={running} />
            {steps.length > 0 && (
              <Icon
                name="chevron-right"
                size="sm"
                className={cn(
                  "transition-[rotate] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]",
                  open && "rotate-90",
                )}
              />
            )}
          </button>
          <div
            className={cn(
              "mt-1.5 h-px origin-left bg-border transition-[opacity,scale] duration-500 ease-[cubic-bezier(0.22,1,0.36,1)]",
              open ? "scale-x-0 opacity-0" : "scale-x-100 opacity-100",
            )}
          />
          <Collapse open={open} id={id}>
            <ol className="flex flex-col gap-1.5 pt-1.5 pb-1">
              {steps.map((step) => (
                <li key={step.key} className="step-in">
                  <StepView step={step} infoOf={infoOf} turnRunning={running} />
                </li>
              ))}
            </ol>
          </Collapse>
        </div>
      )}
      {plans.map((call) => {
        const result = results.get(call.id);
        const details = (result?.details ?? toolRuns[call.id]?.result?.details) as
          | PlanSubmitDetails
          | undefined;
        return (
          <PlanCard
            key={call.id}
            args={call.arguments}
            details={details}
            running={!result && running}
          />
        );
      })}
      {images.map((call) => {
        const result = results.get(call.id);
        const run = toolRuns[call.id];
        const details = (result?.details ?? run?.result?.details) as ImageGenDetails | undefined;
        // 参数还在流式输出（尺寸可能还没到）时先不出卡片，否则框会先按默认比例展开、再跳成实际比例
        if (streaming && running && !result && !run) return null;
        return (
          <ImageGenCard
            key={call.id}
            args={call.arguments}
            details={details}
            running={!result && running && (run?.status ?? "running") === "running"}
          />
        );
      })}
      {answer.map((a) => (
        <MarkdownText
          key={a.key}
          text={a.text}
          streaming={a.live}
          className="step-in font-serif text-base text-ink"
        />
      ))}
      {last?.stopReason === "aborted" && (
        <div className="flex items-center gap-2 self-start">
          <p className="rounded-full bg-hover px-2 py-0.5 text-2xs text-muted">
            {strings.chat.stopped}
          </p>
          {!running && errorActions?.onContinue && (
            <ContinueButton onClick={errorActions.onContinue} />
          )}
        </div>
      )}
      {last?.stopReason === "length" && (
        <div className="flex items-center gap-2 self-start">
          <p className="text-danger text-xs">{strings.chat.replyTruncated}</p>
          {!running && errorActions?.onContinue && (
            <ContinueButton onClick={errorActions.onContinue} />
          )}
        </div>
      )}
      {/* 自动重试中：显示进度与“停止重试”，不显示这次失败的错误卡片 */}
      {retry && <RetryNotice retry={retry} onStop={onStopRetry} />}
      {!retry && last?.stopReason === "error" && (
        <ErrorCard
          message={last}
          providerName={providerNames?.[last.provider]}
          retryResult={retryResult}
          actions={errorActions}
        />
      )}
      {!running && answerText && (
        <div className={cn("-mt-1 -ml-1.5 flex", revealOnTurnHover)}>
          <CopyButton text={answerText} />
        </div>
      )}
    </article>
  );
}, sameTurn);
