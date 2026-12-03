"use client";

import { type AgentMessage, type ImageContent, splitFileTags } from "@primus/protocol";
import { useRouter } from "next/navigation";
import {
  type ClipboardEvent,
  type CSSProperties,
  type DragEvent,
  type FormEvent,
  Fragment,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { LogoAssemble } from "@/components/brand/logo";
import { Icon } from "@/components/icons";
import { useGlassStyle } from "@/components/layout/glass-panel";
import { useMediaQuery } from "@/components/theme/appearance-controller";
import { GlassButton } from "@/components/ui/glass-button";
import { Tooltip } from "@/components/ui/tooltip";
import { useChangesBridge } from "@/features/changes/changes-store";
import { usePreviewRequest } from "@/features/files/preview-request";
import { useAttentionAlerts } from "@/features/notifications/use-attention-alerts";
import { type ChatTab, useSessionsStore } from "@/features/sessions/sessions-store";
import { useSessionDefaultWorkspace } from "@/features/sessions/use-default-workspace";
import { getFileDrop, getPlatform, isTauriRuntime } from "@/lib/platform";
import type { WorkspaceInfo } from "@/lib/platform/types";
import { strings } from "@/lib/strings";
import { useModelsInfo, useProviderNames } from "@/lib/use-models";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/stores/app-store";
import { LipProgress } from "./agent-progress";
import { AgentTurn } from "./agent-turn";
import { ApprovalCard } from "./approval-card";
import { AskCard } from "./ask-card";
import { AttachmentStrip } from "./attachments/attachment-strip";
import { useAttachments } from "./attachments/use-attachments";
import {
  type ComposerCapability,
  capabilityKey,
  stripCapabilities,
  useComposerCapabilities,
  withCapabilities,
} from "./composer-capabilities";
import { composerGhostClass } from "./composer-ghost";
import { ComposerLip, SubagentsAnnouncer } from "./composer-lip";
import {
  AddMenu,
  CapabilityChips,
  failure,
  PermissionPicker,
  permissionMeta,
  useCanPickFiles,
  useCanUseWorkspaces,
  withAttachments,
} from "./composer-menus";
import { ContextButton } from "./context-card";
import type { ErrorActions } from "./error-card";
import { FileRefBase } from "./file-ref-actions";
import { HistorySkeleton } from "./history-skeleton";
import { ThinkingIndicator } from "./message-content";
import { type IndexItem, MessageIndex } from "./message-index";
import { ModelPicker, withCoreCaps } from "./model-picker";
import { PlanApproval } from "./plan-card";
import { DEFAULT_THINKING_LEVEL, useChatSession } from "./use-chat-session";
import { UserBubble } from "./user-bubble";
import { chunkRevealDelayMs, MURMUR_CONFIG } from "./voice/murmur-dots";
import { useVoiceInput } from "./voice/use-voice-input";
import { VoiceButton } from "./voice/voice-button";
import {
  prefersReducedMotion,
  supportsMurmurCanvas,
  VoiceMurmurOverlay,
} from "./voice/voice-murmur-overlay";
import {
  commonPrefixLength,
  diffVoiceChunks,
  splitChunksByFinal,
  type VoiceChunk,
} from "./voice/voice-text-diff";

// 中央对话区：实色"纸面"上的时间线 + 悬浮在其上的玻璃输入框（滚动内容从玻璃下方折射穿过）。
// 回复按 Markdown 渲染，流式输出平滑揭示；代码高亮、虚拟列表在后续任务补上。

const t = strings.chat;

/** 用户消息里的图片块 */
function imagesOf(content: unknown): ImageContent[] {
  return Array.isArray(content)
    ? content.filter((c): c is ImageContent => (c as { type?: string })?.type === "image")
    : [];
}

/** 把要回填输入框的图片（base64）还原成附件可接收的 Blob */
function imageToBlob(image: ImageContent, i: number): Blob & { name?: string } {
  const bytes = Uint8Array.from(atob(image.data), (c) => c.charCodeAt(0));
  return Object.assign(new Blob([bytes], { type: image.mimeType }), { name: `image-${i + 1}` });
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((c: { type?: string; text?: string }) => (c.type === "text" ? (c.text ?? "") : ""))
    .join("");
}

/** 消息索引里的一行：正文；只有附件时列出文件名；只有图片时显示“图片” */
export function indexText(text: string, hasImages: boolean): string {
  const { message, files } = splitFileTags(text, { imageHints: hasImages });
  // 能力说明（“请使用以下技能：…”）不进索引；只有说明没有正文时才用它
  const { body, header } = stripCapabilities(message);
  const line = body || files.map((f) => f.path.split(/[\\/]/).pop() ?? f.path).join("、");
  return line || (hasImages ? t.attachments.sentImage : header);
}

/** 一轮：一条用户消息 + 其后的助手消息与工具结果（会话开头若没有用户消息，user 为空） */
interface Turn {
  user?: { message: Extract<AgentMessage, { role: "user" }>; index: number };
  replies: AgentMessage[];
  /** 第一条回复在时间线中的位置（作 key） */
  start: number;
}

function groupTurns(messages: AgentMessage[]): Turn[] {
  const turns: Turn[] = [];
  messages.forEach((m, i) => {
    if (m.role === "user")
      turns.push({ user: { message: m, index: i }, replies: [], start: i + 1 });
    else {
      let turn = turns.at(-1);
      if (!turn) {
        turn = { replies: [], start: i };
        turns.push(turn);
      }
      turn.replies.push(m);
    }
  });
  return turns;
}

/** 欢迎页一次显示的建议条数 */
const SUGGESTION_COUNT = 3;

/** 从建议池中随机取 n 条（不重复，顺序随机） */
export function pickSuggestions(
  pool: readonly string[],
  n: number,
  random = Math.random,
): string[] {
  const rest = [...pool];
  const picked: string[] = [];
  while (picked.length < n && rest.length > 0) {
    const [item] = rest.splice(Math.floor(random() * rest.length), 1);
    if (item !== undefined) picked.push(item);
  }
  return picked;
}

// 欢迎页：动态标志 + 标题 + 三个随机的淡色液态玻璃建议按钮
function Welcome({ onPick, leaving }: { onPick: (text: string) => void; leaving: boolean }) {
  const glass = useGlassStyle();
  // 静态导出会预渲染页面：随机建议在挂载后再取，避免与预渲染的 HTML 不一致
  const [suggestions, setSuggestions] = useState<string[] | null>(null);
  useEffect(() => setSuggestions(pickSuggestions(t.suggestions, SUGGESTION_COUNT)), []);
  return (
    <div className="m-auto flex max-w-2xl flex-col items-center gap-5 text-center">
      <LogoAssemble size={60} leaving={leaving} className="text-fg/80" />
      <h2
        className={cn("font-serif text-3xl font-medium tracking-tight", leaving && "welcome-out")}
      >
        {t.welcomeTitle}
      </h2>
      <p className="sr-only">{strings.layout.emptyTimeline}</p>
      <div
        className={cn("flex min-h-9 flex-wrap justify-center gap-2.5", leaving && "welcome-out")}
      >
        {suggestions?.map((s) => (
          <GlassButton
            key={s}
            variant="capsule"
            size={36}
            tint={Math.max(0.55, glass.tint * 0.75)}
            tintColor={glass.tintColor}
            className="msg-in text-control-fg shadow-[0_1px_2px_rgb(0_0_0/0.06)] ring-1 ring-black/[0.09] transition-colors hover:text-fg dark:ring-white/[0.12]"
            onClick={() => onPick(s)}
          >
            <span className="text-sm font-normal">{s}</span>
          </GlassButton>
        ))}
      </div>
    </div>
  );
}

/** 欢迎页离场时长：标志拆开飞出（globals.css `.logo-assemble-leaving`）、标题与建议淡出，结束后才显示对话 */
const WELCOME_EXIT_MS = 620;
/** 发送成功后等待 Core 回显用户消息的最长时间 */
const PENDING_ECHO_TIMEOUT_MS = 3000;
/** 点“继续”后等本轮开始的上限；超时仍未开始就解锁按钮 */
const CONTINUE_START_TIMEOUT_MS = 15000;
/** 距底部小于该值视为"停在底部" */
const STICK_THRESHOLD_PX = 48;
/** 输入框行高与行数范围 */
const INPUT_LINE_PX = 22;
const INPUT_MIN_LINES = 2;
const INPUT_MAX_LINES = 6;
/** 时间线底部在悬浮输入框之上再留出的间距；也是输入框上沿渐隐带的高度（滚到底时最后一行不被淡化） */
const COMPOSER_GAP_PX = 20;
/** 首帧（尚未量到输入框高度）时的底部留白，约等于两行输入框的静止高度 */
const COMPOSER_FALLBACK_PX = 128;

/**
 * 量取悬浮输入框的实际高度（含其下边距），随输入行数增减实时更新。
 * 时间线据此留出底部空间：欢迎页与最后一条消息永远不会被玻璃输入框盖住，放不下时可滚动。
 */
function useElementHeight<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [height, setHeight] = useState<number | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    // 高度为 0（尚未布局或被隐藏）时视为未量到，沿用首帧留白
    const read = () => {
      const h = Math.ceil(el.getBoundingClientRect().height);
      setHeight(h > 0 ? h : null);
    };
    read();
    const observer = new ResizeObserver(read);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return [ref, height] as const;
}

/**
 * 模型配置是否可用于对话（首次引导与第 9.8 节）：没有任何可用的模型时不能发送，
 * 输入框上方提示并提供“去设置添加渠道”。随 `models_watch` 更新，在设置里添加渠道后立即恢复。
 * 读取失败（如浏览器预览缺少该接口）时不拦截。
 */
function useModelConfigGate() {
  const { info } = useModelsInfo();
  const providerNames = useProviderNames(info);
  const unavailable = info !== null && info.error !== null && info.models.length === 0;
  return { info, providerNames, unavailable, reason: info?.error ?? null };
}

/** 路径最后一段（工作区显示名） */
function baseName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

/** 一个会话标签的对话区；不传 `tab` 时为独立的新会话（测试与单会话场景） */
export function ChatPanel({ tab }: { tab?: ChatTab } = {}) {
  const tabId = tab?.id;
  const markOpened = useSessionsStore((s) => s.markOpened);
  const setTabOpening = useSessionsStore((s) => s.setOpening);
  const setTabRunning = useSessionsStore((s) => s.setRunning);
  const {
    state,
    error,
    unresponsive,
    coreStopped,
    send,
    abort,
    abortRetry,
    steer,
    clearQueue,
    continueTurn,
    restarting,
    restart,
    respondUi,
    selectModel,
    refreshModels,
    pendingModel,
    modelLocked,
    historyLoading,
    connected,
    refreshStats,
    requestContextStats,
    compact,
    setAutoCompaction,
    planOn,
    setPlanMode,
    approvePlan,
    revisePlan,
    answerAsk,
    checkpointCommand,
  } = useChatSession({
    sessionPath: tab?.sessionPath,
    workspace: tab?.workspace,
    onOpening: tabId ? (opening) => setTabOpening(tabId, opening) : undefined,
    onOpened: tabId ? (opened) => markOpened(tabId, opened) : undefined,
  });
  const modelConfig = useModelConfigGate();
  const router = useRouter();
  const openModelSettings = () => router.push("/settings/?group=models");
  const [draft, setDraft] = useState("");
  const [preview, setPreview] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const mirrorRef = useRef<HTMLDivElement>(null);
  /** 镜像层里语音插入点（临时文本末尾）的标记：录音中让输入框滚到这里 */
  const voiceCaretRef = useRef<HTMLSpanElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [composerRef, composerHeight] = useElementHeight<HTMLDivElement>();
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const workspace = useAppStore((s) => s.workspace);
  const setWorkspace = useAppStore((s) => s.setWorkspace);
  const permissionMode = useAppStore((s) => s.permissionMode);
  const setPermissionMode = useAppStore((s) => s.setPermissionMode);
  // 对话前（会话未打开）显示用户选的自动压缩；打开后以 Core 的值为准（打开时已把选择发给 Core）
  const chosenAutoCompaction = useAppStore((s) => s.autoCompaction);
  // 提交中（等待会话打开与 prompt 响应）：阻止重复提交，并锁定输入，避免成功后清掉期间新增的内容
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  // 当前模型：Core 报告的 > 打开前选的 > 账号配置的默认模型
  const currentModel = state.model
    ? `${state.model.provider}/${state.model.id}`
    : (pendingModel.model ?? modelConfig.info?.defaultModel ?? null);
  // 模型列表来自设置的渠道；会话打开后能力（能否看图、是否支持思考、上下文长度）以 Core 的 get_available_models 为准
  const settingsModels = modelConfig.info?.models;
  const models = useMemo(
    () => withCoreCaps(settingsModels ?? [], state.modelCaps),
    [settingsModels, state.modelCaps],
  );
  const currentModelInfo = models.find((m) => m.key === currentModel);
  // 渠道变化（models_watch）后 Core 会重新读取 models.json（primus-auth 合并 200ms 内的文件事件后才读）：
  // 会话已打开时立即取一次能力，1 秒后再取一次，免得拿到 Core 重读之前的旧值
  useEffect(() => {
    if (!connected || !settingsModels) return;
    refreshModels();
    const timer = setTimeout(refreshModels, 1000);
    return () => clearTimeout(timer);
  }, [connected, settingsModels, refreshModels]);
  // “+”菜单里的技能与 MCP（全局 + 当前项目），选中的以“/名称”标签挂在输入框上方，发送时注明
  // 项目能力按会话自己的工作区加载：历史会话锁定在它的工作区，与全局选择同一路径时沿用其信任状态，否则按未信任处理
  const tabWorkspace = tab?.workspace ?? null;
  // 会话工作区不是全局当前工作区时，从工作区列表查它实际的信任状态；查到之前按未信任处理（不列项目能力）
  const [tabTrust, setTabTrust] = useState<{ path: string; trusted: boolean } | null>(null);
  useEffect(() => {
    // 每次重查都先丢掉旧结果：撤销信任后，旧的 trusted 不能在新结果回来前放行项目能力
    setTabTrust(null);
    if (!tabWorkspace || workspace?.path === tabWorkspace) return;
    let alive = true;
    getPlatform()
      .then((p) => p.workspaceList())
      .then((list) => {
        const found = list.find((w) => w.path === tabWorkspace);
        if (alive) setTabTrust({ path: tabWorkspace, trusted: !!found?.trusted });
      })
      .catch(() => {
        if (alive) setTabTrust({ path: tabWorkspace, trusted: false });
      });
    return () => {
      alive = false;
    };
  }, [tabWorkspace, workspace?.path]);
  const capsWorkspace: WorkspaceInfo | null = useMemo(() => {
    if (tabWorkspace === null) return workspace;
    if (!tabWorkspace) return null;
    if (workspace?.path === tabWorkspace) return workspace;
    const trusted = tabTrust?.path === tabWorkspace && tabTrust.trusted;
    return { path: tabWorkspace, name: baseName(tabWorkspace), trusted, needsTrust: false };
  }, [tabWorkspace, workspace, tabTrust]);
  const capabilities = useComposerCapabilities(capsWorkspace);
  const [pickedCaps, setPickedCaps] = useState<ComposerCapability[]>([]);
  // 工作区或信任状态变化：清掉旧项目的能力选择，保留全局的
  // biome-ignore lint/correctness/useExhaustiveDependencies: 只在有效工作区变化时清理
  useEffect(() => {
    setPickedCaps((list) =>
      list.some((c) => c.scope === "project") ? list.filter((c) => c.scope !== "project") : list,
    );
  }, [capsWorkspace?.path, capsWorkspace?.trusted]);
  // 图片生成模式（“+”菜单开启，输入框上方显示可移除标签）：只作用于下一条消息
  const [imageOn, setImageOn] = useState(false);
  const pickedKeys = useMemo(() => new Set(pickedCaps.map(capabilityKey)), [pickedCaps]);
  // 提交中锁定：这次发送的正文已按提交时的选择拼好，成功后会清空选择，期间的改动会丢失
  const toggleCap = useCallback((c: ComposerCapability) => {
    if (submittingRef.current) return;
    setPickedCaps((list) =>
      list.some((x) => capabilityKey(x) === capabilityKey(c))
        ? list.filter((x) => capabilityKey(x) !== capabilityKey(c))
        : [...list, c],
    );
  }, []);
  // 附件：图片排队读取（当前模型能看图时），其余按路径引用；提交中不能移除
  const attachments = useAttachments({
    imagesSupported: currentModelInfo?.image ?? false,
    locked: submitting,
  });

  // 语音输入：开始时记下光标前后的文字，定稿的文本插到光标处，新识别片段由底部点阵飞点拼字后渐显
  const voiceCtx = useRef<{ baseBefore: string; dictated: string; after: string } | null>(null);
  const [murmur, setMurmur] = useState<{
    heard: string;
    chunks: VoiceChunk[];
    pending: VoiceChunk[];
    nextId: number;
  }>({ heard: "", chunks: [], pending: [], nextId: 1 });
  const [voiceErrorTick, setVoiceErrorTick] = useState(0);
  const voice = useVoiceInput({
    onStart: () => {
      const el = inputRef.current;
      const start = el?.selectionStart ?? draft.length;
      const end = el?.selectionEnd ?? draft.length;
      voiceCtx.current = {
        baseBefore: draft.slice(0, start),
        dictated: "",
        after: draft.slice(end),
      };
      setMurmur({ heard: "", chunks: [], pending: [], nextId: 1 });
    },
    onFinal: (text) => {
      const ctx = voiceCtx.current;
      if (!ctx) return;
      ctx.dictated += text;
      setDraft(ctx.baseBefore + ctx.dictated + ctx.after);
    },
    onEnd: () => {
      const ctx = voiceCtx.current;
      voiceCtx.current = null;
      setMurmur({ heard: "", chunks: [], pending: [], nextId: 1 });
      if (!ctx) return;
      // 光标放到插入的文字之后
      const caret = ctx.baseBefore.length + ctx.dictated.length;
      requestAnimationFrame(() => {
        const el = inputRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(caret, caret);
      });
    },
  });
  useEffect(() => {
    if (voice.error) setVoiceErrorTick((n) => n + 1);
  }, [voice.error]);
  const voiceText = voiceCtx.current;
  const voiceHeard = voiceText ? voiceText.dictated + voice.interim : "";
  // 渲染期内同步增量分段：避免新识别出的字符先闪现一帧再隐藏等待飞点
  if (voice.recording && voiceText && murmur.heard !== voiceHeard) {
    const deltaLen = Math.max(1, voiceHeard.length - commonPrefixLength(murmur.heard, voiceHeard));
    const res = diffVoiceChunks(murmur.chunks, murmur.heard, voiceHeard, {
      now: typeof performance !== "undefined" ? performance.now() : Date.now(),
      nextId: murmur.nextId,
      revealDelayMs: chunkRevealDelayMs(deltaLen),
      settleMs: MURMUR_CONFIG.settleMs,
      animate: supportsMurmurCanvas() && !prefersReducedMotion(),
    });
    setMurmur({
      heard: voiceHeard,
      chunks: res.chunks,
      pending: res.added.length > 0 ? [...murmur.pending, ...res.added] : murmur.pending,
      nextId: res.nextId,
    });
  }
  const onMurmurSpawned = useCallback((ids: number[]) => {
    if (ids.length === 0) return;
    const done = new Set(ids);
    setMurmur((prev) => {
      const next = prev.pending.filter((c) => !done.has(c.id));
      return next.length === prev.pending.length ? prev : { ...prev, pending: next };
    });
  }, []);
  const dictatedLen = voiceText?.dictated.length ?? 0;
  const renderedVoiceParts = useMemo(
    () => splitChunksByFinal(murmur.chunks, dictatedLen),
    [murmur.chunks, dictatedLen],
  );
  // 录音中输入框显示：光标前文字 + 本次听写（定稿+临时） + 光标后文字（听写部分在上层镜像里按分段显现）
  const shownDraft =
    voice.recording && voiceText
      ? voiceText.baseBefore + voiceText.dictated + voice.interim + voiceText.after
      : draft;

  // 输入框随内容伸缩：最少 2 行、最多 6 行；超出后可展开编辑（更高），仍超出则在框内滚动（不显示滚动条）
  const [expanded, setExpanded] = useState(false);
  const [overflowing, setOverflowing] = useState(false);
  const [inputHeight, setInputHeight] = useState(INPUT_LINE_PX * INPUT_MIN_LINES);
  // 超出 6 行后加 pr-8 给展开按钮让位，换行会变：overflowing 变化后再量一次
  // biome-ignore lint/correctness/useExhaustiveDependencies: 内容、内边距变化时重新测量
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    // 高度先置 0 才能量出内容高度，但这会把滚动位置清零：量完恢复，否则内容一变（打字、语音插入）
    // 超出 6 行的输入框就跳回顶部，看不到正在输入的位置
    const prev = el.style.height;
    const scrollTop = el.scrollTop;
    el.style.height = "0px";
    const content = el.scrollHeight;
    el.style.height = prev;
    el.scrollTop = scrollTop;
    const max = expanded ? Math.round(window.innerHeight * 0.5) : INPUT_LINE_PX * INPUT_MAX_LINES;
    setOverflowing(content > INPUT_LINE_PX * INPUT_MAX_LINES);
    setInputHeight(Math.min(Math.max(content, INPUT_LINE_PX * INPUT_MIN_LINES), max));
  }, [shownDraft, expanded, overflowing]);

  // 录音中：插入点停在开始录音时的光标处。受控值每次更新都会把选区移到末尾，镜像层也不会跟着输入框滚动，
  // 所以每次更新后把选区放回插入点，并把输入框与镜像层一起滚到插入点所在行（在可见范围内就不动）。
  // 内容刚超出 6 行时高度不变，但随后加上的 pr-8 会让前面的长行重新换行、把插入点往下推，所以 overflowing、
  // expanded 变化后也要重新定位
  // biome-ignore lint/correctness/useExhaustiveDependencies: 内容、高度、内边距变化时重新定位
  useLayoutEffect(() => {
    if (!voice.recording) return;
    const el = inputRef.current;
    const mirror = mirrorRef.current;
    const mark = voiceCaretRef.current;
    const ctx = voiceCtx.current;
    if (!el || !mirror || !mark || !ctx) return;
    const caret = ctx.baseBefore.length + ctx.dictated.length + voice.interim.length;
    if (el.selectionStart !== caret || el.selectionEnd !== caret)
      el.setSelectionRange(caret, caret);
    const top = mark.offsetTop;
    const bottom = top + INPUT_LINE_PX;
    let next = el.scrollTop;
    if (top < next) next = top;
    else if (bottom > next + el.clientHeight) next = bottom - el.clientHeight;
    el.scrollTop = next;
    mirror.scrollTop = el.scrollTop;
  }, [shownDraft, inputHeight, overflowing, expanded, voice.recording, voice.interim]);

  // 附件只取本地路径（不复制文件），去重后追加
  const [pickError, setPickError] = useState<string | null>(null);
  const { addPaths, addBlobs } = attachments;
  const pickFiles = () =>
    getPlatform()
      .then((p) => p.dialogPickFiles())
      .then((paths) => {
        setPickError(null);
        addPaths(paths);
      })
      .catch((e) => setPickError(failure(t.pickFilesFailed, e)));

  // 粘贴图片：剪贴板里只有图片时接管粘贴（同时有文字时照常粘贴文字）
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = [...e.clipboardData.files];
    if (files.length === 0 || submitting) return;
    if (e.clipboardData.getData("text/plain")) return;
    if (addBlobs(files) > 0) e.preventDefault();
  };

  // 拖放文件：Tauri 窗口内由原生拖放给出本地路径（命中输入框时才接收），浏览器预览用 HTML5 drop 读图片内容
  const composerBoxRef = useRef<HTMLDivElement>(null);
  const [dragOver, setDragOver] = useState(false);
  const [nativeDrop, setNativeDrop] = useState(false);
  const hitComposer = useCallback((pos?: { x: number; y: number }) => {
    const el = composerBoxRef.current;
    if (!pos || !el || el.offsetParent === null) return false;
    const r = el.getBoundingClientRect();
    return pos.x >= r.left && pos.x <= r.right && pos.y >= r.top && pos.y <= r.bottom;
  }, []);
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void getFileDrop().then((source) => {
      if (!source || disposed) return;
      setNativeDrop(true);
      void source
        .listen((e) => {
          if (e.type === "leave") return setDragOver(false);
          const inside = hitComposer(e.position);
          if (e.type === "drop") {
            setDragOver(false);
            if (inside && !submittingRef.current && e.paths.length > 0) addPaths(e.paths);
          } else setDragOver(inside);
        })
        .then((fn) => {
          if (disposed) fn();
          else unlisten = fn;
        });
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [addPaths, hitComposer]);
  const htmlDrag = {
    onDragOver: (e: DragEvent) => {
      if (nativeDrop || !e.dataTransfer.types.includes("Files")) return;
      e.preventDefault();
      setDragOver(true);
    },
    onDragLeave: (e: DragEvent) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false);
    },
    onDrop: (e: DragEvent) => {
      if (nativeDrop) return;
      e.preventDefault();
      setDragOver(false);
      if (!submittingRef.current) addBlobs([...e.dataTransfer.files]);
    },
  };

  // 只在客户端判断运行环境，避免水合不一致
  useEffect(() => setPreview(!isTauriRuntime()), []);

  // 贴底：只有用户停在底部附近或刚发送消息时，新内容到达才滚到底部；
  // 用户向上翻看历史时，流式更新不打断阅读（后续换成虚拟列表的"贴底"逻辑）
  const stickToBottom = useRef(true);
  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < STICK_THRESHOLD_PX;
  };
  const lastMessage = state.messages.at(-1);
  const started = state.messages.length > 0;
  // 会话已打开或是历史会话：工作区锁定为会话自己的工作区（空串为未选工作区）；否则跟随输入框上方的选择
  const lockedPath = tab?.workspace ?? null;
  const shownWorkspace: WorkspaceInfo | null =
    lockedPath === null
      ? workspace
      : lockedPath
        ? { path: lockedPath, name: baseName(lockedPath), trusted: false, needsTrust: false }
        : null;
  const workspaceLocked = started || lockedPath !== null;
  // 未选工作区时 Agent 在默认会话目录里工作：相对路径（文件引用、写入预览）按它解析
  const defaultWorkspace = useSessionDefaultWorkspace();
  const fileRefBase = shownWorkspace?.path ?? defaultWorkspace ?? null;
  const canPickFiles = useCanPickFiles();
  const canUseWorkspaces = useCanUseWorkspaces();
  useEffect(() => {
    if (!lastMessage || !stickToBottom.current) return;
    const el = scrollRef.current;
    el?.scrollTo?.({ top: el.scrollHeight, behavior: reducedMotion ? "auto" : "smooth" });
  }, [lastMessage, reducedMotion]);
  // 平滑输出时正文逐帧变高，记录本身没有变化：内容高度一变就贴底（用户没往上翻时）
  const timelineRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const inner = timelineRef.current;
    if (!inner || typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(() => {
      const el = scrollRef.current;
      if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(inner);
    return () => observer.disconnect();
  }, []);

  // 刚发出、Core 还没回显的用户消息：先按它将来的位置显示，回显后同一个 key 原地替换，不闪烁
  const [pendingUser, setPendingUser] = useState<{
    text: string;
    index: number;
    images?: ImageContent[];
  } | null>(null);
  // 回显后清除；发送失败在 submit 里清除。发送成功后 Core 的确认可能早于 agent_start 和回显，
  // 中间那一下既不在发送也不在运行：不能据此清除，否则欢迎页和气泡会消失再出现（闪一下）。
  // 只在发送成功、一段时间后仍没开始运行也没回显（如由扩展处理、不产生消息的命令）时兜底清除。
  useEffect(() => {
    if (!pendingUser) return;
    if (state.messages.length > pendingUser.index) {
      setPendingUser(null);
      return;
    }
    if (submitting || state.running) return;
    const id = setTimeout(() => setPendingUser(null), PENDING_ECHO_TIMEOUT_MS);
    return () => clearTimeout(id);
  }, [pendingUser, state.messages.length, submitting, state.running]);

  // 运行中、提交中（prompt 已发出但 agent_start 未到）、以及命令超时（Core 可能已受理、仍在执行）的标签
  // 都不会因标签上限被关闭，否则卸载会关掉它的 RPC 客户端与 Core，提交被中断
  const busy = state.running || submitting || pendingUser !== null || unresponsive;
  useEffect(() => {
    if (tabId) setTabRunning(tabId, busy);
  }, [tabId, busy, setTabRunning]);

  // 欢迎页离场：开始对话后先淡出上移，动画结束再卸载
  const conversationStarted = started || pendingUser !== null;
  // 打开的历史会话不显示欢迎页（动态标志只属于新对话）：否则历史加载完成前会闪出标志并播放离场动画
  const isHistory = Boolean(tab?.sessionPath);
  const [welcomeGone, setWelcomeGone] = useState(conversationStarted || isHistory);
  // 欢迎页离场动画播放中：先不显示对话内容，动画结束、欢迎页卸载后消息再淡入，衔接处不会叠影或闪烁
  const welcomeLeaving = conversationStarted && !welcomeGone;
  useEffect(() => {
    if (!conversationStarted) {
      setWelcomeGone(isHistory);
      return;
    }
    if (reducedMotion || isHistory) {
      setWelcomeGone(true);
      return;
    }
    const id = setTimeout(() => setWelcomeGone(true), WELCOME_EXIT_MS);
    return () => clearTimeout(id);
  }, [conversationStarted, reducedMotion, isHistory]);

  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    const text = draft.trim();
    if (
      (!text && !attachments.hasContent && pickedCaps.length === 0) ||
      (imageOn && !text) ||
      attachments.pending ||
      voice.recording ||
      (state.running && stopping) ||
      unresponsive ||
      modelConfig.unavailable ||
      submittingRef.current
    )
      return;
    // 运行中发送：直接插话（与 Codex 的 steer 一致），不排队等这一轮结束
    if (state.running) {
      submitSteer(text);
      return;
    }
    submittingRef.current = true;
    setSubmitting(true);
    stickToBottom.current = true;
    // 能看图的模型：读取好的图片随 prompt 发送；其余文件（及不看图时的图片）按路径引用
    const { images, paths } = attachments.build();
    const message = withAttachments(withCapabilities(text, pickedCaps, { image: imageOn }), paths);
    setPendingUser({ text: message, index: state.messages.length, images });
    // 发送成功后才清空输入，失败时保留草稿、附件和所选技能以便重试
    void send(message, images)
      .then((sent) => {
        if (!sent) {
          setPendingUser(null);
          return;
        }
        setDraft("");
        attachments.clear();
        setPickedCaps([]);
        setImageOn(false);
        setExpanded(false);
      })
      .finally(() => {
        submittingRef.current = false;
        setSubmitting(false);
      });
  };

  // 运行中插话：消息先以“待插入”气泡显示在对话末尾，Core 在当前工具调用结束、下一次模型请求前把它写进对话，
  // 写入后（多出一条用户消息）待插入气泡换成正式气泡。`users` 记下发出时已有的用户消息条数，用来判断是否已写入。
  const [steers, setSteers] = useState<
    { id: number; text: string; images?: ImageContent[]; users: number }[]
  >([]);
  const steerSeq = useRef(0);
  const steeringRef = useRef(false);
  const userCount = useMemo(
    () => state.messages.filter((m) => m.role === "user").length,
    [state.messages],
  );
  // 插话按发出顺序写入，每条一条用户消息：多出几条就有几条已写入
  const delivered = steers.length > 0 ? Math.max(0, userCount - (steers[0]?.users ?? 0)) : 0;
  const pendingSteers = steers.slice(delivered);
  useEffect(() => {
    if (delivered > 0) setSteers((l) => l.slice(delivered));
  }, [delivered]);
  const pendingSteersRef = useRef(pendingSteers);
  pendingSteersRef.current = pendingSteers;

  const submitSteer = (text: string) => {
    if (steeringRef.current) return;
    steeringRef.current = true;
    // 与普通发送一样锁住输入与附件，确认前不让改草稿（确认后清空的就是这一次的内容）
    submittingRef.current = true;
    setSubmitting(true);
    stickToBottom.current = true;
    const { images, paths } = attachments.build();
    const message = withAttachments(withCapabilities(text, pickedCaps, { image: imageOn }), paths);
    steerSeq.current += 1;
    const id = steerSeq.current;
    setSteers((l) => [...l, { id, text: message, images, users: userCount + l.length }]);
    void steer(message, images)
      .then((disposition) => {
        if (disposition === undefined) {
          // 失败：撤下气泡，保留草稿以便再发
          setSteers((l) => l.filter((x) => x.id !== id));
          return;
        }
        // handled（扩展命令）不产生消息；started（Core 刚好已空闲）按普通消息回显，待插入气泡随回显换掉
        if (disposition === "handled") setSteers((l) => l.filter((x) => x.id !== id));
        setDraft("");
        attachments.clear();
        setPickedCaps([]);
        setImageOn(false);
        setExpanded(false);
      })
      .finally(() => {
        steeringRef.current = false;
        submittingRef.current = false;
        setSubmitting(false);
      });
  };

  // 停止时还没写进对话的插话：停止后立即作为新消息发出（与 Codex 中断时提交待插入内容一致）
  const resumeAfterStop = useRef<{ text: string; images?: ImageContent[] } | null>(null);
  const runningRef = useRef(state.running);
  runningRef.current = state.running;
  const messagesRef = useRef(state.messages);
  messagesRef.current = state.messages;
  // 发出停止时取回的插话；成功后才清掉，失败时把文字和图片放回输入框，可直接再发
  const sendResume = () => {
    const resume = resumeAfterStop.current;
    if (!resume || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    stickToBottom.current = true;
    setPendingUser({ text: resume.text, index: messagesRef.current.length, images: resume.images });
    void send(resume.text, resume.images)
      .then((sent) => {
        if (resumeAfterStop.current === resume) resumeAfterStop.current = null;
        if (sent) return;
        setPendingUser(null);
        setDraft((d) => (d.trim() ? `${resume.text}\n\n${d}` : resume.text));
        if (resume.images) attachments.addBlobs(resume.images.map(imageToBlob));
      })
      .finally(() => {
        submittingRef.current = false;
        setSubmitting(false);
      });
  };

  // “继续”：被停止或出错中断后，让 Agent 从当前上下文接着做（/primus-continue），不重发上一句用户消息。
  // 出错 / 被中止的半截回复不进入模型上下文（ai/src/api/transform-messages.ts），继续提示里已说明
  // prompt 确认可能早于 agent_start：确认成功后保持锁定直到本轮开始（或兜底超时），免得重复点“继续”
  // 新一轮也可能先于确认开始（甚至已经结束）：发请求前就记下“等待本轮开始”，看到开始即解锁，确认回来时不再重新上锁
  const continueHold = useRef<ReturnType<typeof setTimeout> | null>(null);
  const continueWaiting = useRef(false);
  const releaseContinue = () => {
    continueWaiting.current = false;
    if (continueHold.current) clearTimeout(continueHold.current);
    continueHold.current = null;
    submittingRef.current = false;
    setSubmitting(false);
  };
  const continueLast = () => {
    if (busy || modelConfig.unavailable || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    stickToBottom.current = true;
    continueWaiting.current = true;
    void continueTurn().then((ok) => {
      if (!ok) {
        if (continueWaiting.current) releaseContinue();
        return;
      }
      // 本轮已经开始过（已解锁）时不再计时
      if (continueWaiting.current)
        continueHold.current = setTimeout(releaseContinue, CONTINUE_START_TIMEOUT_MS);
    });
  };
  useEffect(() => {
    if (state.running && continueWaiting.current) releaseContinue();
  });
  useEffect(
    () => () => {
      if (continueHold.current) clearTimeout(continueHold.current);
    },
    [],
  );
  const continueRef = useRef(continueLast);
  continueRef.current = continueLast;
  const openSettingsRef = useRef(openModelSettings);
  openSettingsRef.current = openModelSettings;
  const canContinue = !busy && !modelConfig.unavailable;
  // 稳定的引用：历史轮次的 memo 不因每次渲染新建的回调而重渲
  const errorActions = useMemo<ErrorActions>(
    () => ({
      onContinue: canContinue ? () => continueRef.current() : undefined,
      onOpenSettings: () => openSettingsRef.current(),
    }),
    [canContinue],
  );
  // 历史轮次只能去设置里检查渠道（继续只针对最后一轮）
  const settingsOnly = useMemo<ErrorActions>(
    () => ({ onOpenSettings: () => openSettingsRef.current() }),
    [],
  );

  // 停止：发出 abort 后到本轮结束（agent_settled，running 变为 false）之间按钮显示“正在停止”，不重复发送。
  // abort 成功时保持到 running 结束；只有失败（失败响应或超时）才提前恢复按钮以便重试。
  // 每次停止一个令牌：旧的 abort 迟到失败时不清除新一轮的停止状态
  const [stopping, setStopping] = useState(false);
  const stopToken = useRef<symbol | null>(null);
  // 停止时清队列结果不确定：本轮结束后再清一次 Core 队列（插话已放回输入框）
  const clearQueueWhenIdle = useRef(false);
  // 把请求前记下、此刻仍未写入对话的插话放回输入框（文字接在草稿前，图片放回附件），并撤下待插入气泡
  const restoreSteersToComposer = (saved: typeof pendingSteers) => {
    const pendingIds = new Set(pendingSteersRef.current.map((x) => x.id));
    const items = saved.filter((x) => pendingIds.has(x.id));
    if (items.length === 0) return;
    const ids = new Set(items.map((x) => x.id));
    setSteers((l) => l.filter((x) => !ids.has(x.id)));
    const text = items.map((x) => x.text).join("\n\n");
    setDraft((d) => (d.trim() ? `${text}\n\n${d}` : text));
    const images = items.flatMap((x) => x.images ?? []);
    if (images.length > 0) attachments.addBlobs(images.map(imageToBlob));
  };
  const stop = () => {
    if (!state.running || stopToken.current) return;
    const token = Symbol("stop");
    stopToken.current = token;
    setStopping(true);
    void (async () => {
      // 先取回还没写进对话的插话，停止后作为一条新消息立即发出
      if (pendingSteersRef.current.length > 0) {
        // 请求前先记下插话（文字与图片）：响应丢失时 Core 可能已经清空了队列，仍要能找回
        const saved = pendingSteersRef.current.slice();
        const taken = await clearQueue();
        if (taken === undefined) {
          // 结果不确定（超时、写入失败或失败响应）：Core 可能已清空队列、也可能还留着。
          // 不自动重发（可能与 Core 的投递重复），把仍未写入的插话放回输入框由用户决定是否再发，
          // 并在本轮结束后再清一次队列，免得用户重发时 Core 里残留的副本也被投递
          restoreSteersToComposer(saved);
          clearQueueWhenIdle.current = true;
        } else if (taken.length > 0) {
          const items = pendingSteersRef.current.slice(-taken.length);
          setSteers([]);
          const images = items.flatMap((x) => x.images ?? []);
          resumeAfterStop.current = {
            text: items.map((x) => x.text).join("\n\n"),
            images: images.length > 0 ? images : undefined,
          };
        }
        // 取回期间本轮已自行结束（空闲副作用已错过），或这次停止已失效（又开了新一轮）：
        // 不拿旧的停止去中止新一轮；取回的插话在空闲时发出
        if (!runningRef.current || stopToken.current !== token) {
          if (stopToken.current === token) {
            stopToken.current = null;
            setStopping(false);
          }
          if (!runningRef.current) {
            if (clearQueueWhenIdle.current) {
              clearQueueWhenIdle.current = false;
              void clearQueue();
            }
            sendResume();
          }
          return;
        }
      }
      const ok = await abort();
      if (ok || stopToken.current !== token) return;
      stopToken.current = null;
      setStopping(false);
    })();
  };
  // 只响应运行状态变化（一轮结束）；消息条数与发送函数在触发时读取当前值即可
  // biome-ignore lint/correctness/useExhaustiveDependencies: 只在 running 变化时执行
  useEffect(() => {
    if (state.running) return;
    stopToken.current = null;
    setStopping(false);
    if (clearQueueWhenIdle.current) {
      clearQueueWhenIdle.current = false;
      void clearQueue();
    }
    sendResume();
  }, [state.running]);
  // 取回插话时输入正被另一条发送占用（提交锁）：锁释放后、仍空闲时再发出取回的插话
  // biome-ignore lint/correctness/useExhaustiveDependencies: 只在提交锁释放时执行
  useEffect(() => {
    if (!submitting && !runningRef.current) sendResume();
  }, [submitting]);

  // 任务完成、需要确认或回答时的系统通知与提示音（ADR 0023）
  useAttentionAlerts(state, tabId);

  // Agent 用预览工具请求在右栏打开的文件 / 文件夹：只在本标签是当前标签时打开，后台标签切回时再打开
  usePreviewRequest(state.previewRequest, tabId);

  // 右栏“变更”页：当前标签把本会话的变更清单登记过去（ADR 0026）
  useChangesBridge(
    tabId ?? "default",
    tabId,
    state.changes,
    state.changeDiff,
    state.running,
    connected ? checkpointCommand : undefined,
  );

  const togglePlan = () => void setPlanMode(!planOn);
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Enter" && !e.shiftKey) submit(e);
    // Shift+Tab：切换计划模式（与 Claude Code / Codex 一致）；焦点留在输入框。
    // 输入框上方有审批卡片或提问卡片时保留默认的反向焦点导航（Shift+Tab 回到卡片），不切换——
    // 否则想用键盘回到审批卡片反而会关掉计划模式、把审批作废
    const cardAbove =
      state.ask !== undefined ||
      (state.plan?.phase === "awaiting" && state.plan.status === "awaiting");
    if (e.key === "Tab" && e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey && !cardAbove) {
      e.preventDefault();
      togglePlan();
    }
  };

  const shownError = error ?? state.lastError;
  const pendingUi = state.uiRequests[0];
  const awaitingPlan =
    state.plan?.phase === "awaiting" && state.plan.status === "awaiting" && state.plan.id
      ? state.plan
      : undefined;
  const turns = useMemo(() => groupTurns(state.messages), [state.messages]);
  const indexItems = useMemo<IndexItem[]>(
    () =>
      turns.flatMap((turn) =>
        turn.user
          ? [
              {
                index: turn.user.index,
                text: indexText(
                  textOf(turn.user.message.content),
                  imagesOf(turn.user.message.content).length > 0,
                ),
              },
            ]
          : [],
      ),
    [turns],
  );

  return (
    // 回复里文件引用的相对路径按会话工作区解析（file-ref-actions.tsx）
    <FileRefBase.Provider value={fileRefBase}>
      <div className="relative flex min-h-0 flex-1 flex-col">
        <MessageIndex items={indexItems} scrollRef={scrollRef} />
        {/* 顶部渐隐：滚上去的内容在左右栏开关下方淡出，不和按钮叠在一起；避开顶部 6px 接缝凹口 */}
        <div
          aria-hidden
          className="pointer-events-none absolute inset-x-0 top-[6px] z-10 h-[42px] bg-linear-to-b from-[var(--paper)] from-35% to-transparent"
        />
        <div
          ref={scrollRef}
          onScroll={onScroll}
          className="scroll-none my-[6px] flex min-h-0 flex-1 flex-col overflow-y-auto bg-[var(--paper)] px-6 pt-[42px] text-base"
          style={{ paddingBottom: (composerHeight ?? COMPOSER_FALLBACK_PX) + COMPOSER_GAP_PX }}
        >
          <div
            ref={timelineRef}
            className="relative mx-auto flex w-full max-w-3xl flex-1 flex-col gap-4"
          >
            {preview && (
              <p className="self-center rounded-full bg-hover px-2.5 py-0.5 text-2xs text-muted">
                {t.previewBadge}
              </p>
            )}
            {!welcomeGone && (
              <div
                inert={conversationStarted}
                className={cn(
                  "flex flex-1",
                  conversationStarted && "pointer-events-none absolute inset-0",
                )}
              >
                <Welcome
                  leaving={conversationStarted}
                  onPick={(s) => {
                    setDraft(s);
                    inputRef.current?.focus();
                  }}
                />
              </div>
            )}
            {/* 历史会话：历史消息到达前先显示骨架，不留白屏；出错时让位给错误提示 */}
            {historyLoading && !error && state.messages.length === 0 && <HistorySkeleton />}
            {!welcomeLeaving &&
              turns.map((turn, ti) => {
                const lastTurn = ti === turns.length - 1;
                return (
                  <Fragment key={turn.start}>
                    {turn.user && (
                      <UserBubble
                        key={`${turn.user.index}-user`}
                        index={turn.user.index}
                        text={textOf(turn.user.message.content)}
                        images={imagesOf(turn.user.message.content)}
                      />
                    )}
                    {turn.replies.length > 0 && (
                      <AgentTurn
                        key={`${turn.start}-turn`}
                        messages={turn.replies}
                        toolRuns={state.toolRuns}
                        running={lastTurn && state.running}
                        streaming={lastTurn && state.streamingMessage}
                        startedAt={
                          (turn.user?.message as { timestamp?: number } | undefined)?.timestamp
                        }
                        providerNames={modelConfig.providerNames}
                        {...(lastTurn
                          ? {
                              retry: state.retry,
                              retryResult: state.retryResult,
                              onStopRetry: abortRetry,
                              errorActions,
                            }
                          : { errorActions: settingsOnly })}
                      />
                    )}
                  </Fragment>
                );
              })}
            {/* 待插入的插话：Core 写进对话前显示在末尾，写入后换成正式气泡 */}
            {!welcomeLeaving &&
              pendingSteers.map((x, i) => (
                <div
                  key={`steer-${x.id}`}
                  data-testid="pending-steer"
                  className="flex flex-col items-end gap-1 opacity-70"
                >
                  <UserBubble index={state.messages.length + i} text={x.text} images={x.images} />
                  <span className="text-pulse pe-1 text-2xs text-muted">{t.steerPending}</span>
                </div>
              ))}
            {!welcomeLeaving && pendingUser && state.messages.length <= pendingUser.index && (
              // 与回显后那一轮同样的 key：回显时原地替换，不重播进场动画
              <Fragment key={pendingUser.index + 1}>
                <UserBubble
                  key={`${pendingUser.index}-user`}
                  index={pendingUser.index}
                  text={pendingUser.text}
                  images={pendingUser.images}
                />
              </Fragment>
            )}
            {/* 已发出、回复还没开始：最后一条是用户消息（或还在等回显） */}
            {!welcomeLeaving &&
              (submitting || state.running || pendingUser !== null) &&
              !unresponsive &&
              (state.messages.length === 0 ||
                state.messages.at(-1)?.role === "user" ||
                state.messages.at(-1)?.role === "custom") && <ThinkingIndicator />}
            {unresponsive && (
              <div
                role="alert"
                className="flex items-center gap-3 rounded-xl border border-danger/40 px-3 py-2 text-xs"
              >
                <div className="flex-1">
                  <p className="font-medium text-danger">
                    {coreStopped ? t.coreStopped : t.unresponsive}
                  </p>
                  <p className="text-muted">
                    {coreStopped ? t.coreStoppedHint : t.unresponsiveHint}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => void restart()}
                  disabled={restarting}
                  className="rounded-full bg-hover px-3 py-1 font-medium disabled:opacity-50"
                >
                  {t.restartCore}
                </button>
              </div>
            )}
            {shownError && (
              <p role="alert" className="text-xs text-danger">
                {shownError}
              </p>
            )}
          </div>
        </div>

        {/* 底部渐隐（.composer-fade）：纸面色盖层，时间线在输入框上沿之上淡出、输入框后面不显示文字；避开底部 6px 接缝凹口。
            用盖层而不是给滚动容器加遮罩：遮罩会把整条时间线放进合成层，正文失去 ClearType 而发虚 */}
        <div
          aria-hidden
          className="composer-fade pointer-events-none absolute inset-x-0 bottom-[6px]"
          style={
            {
              "--composer-h": `${composerHeight ?? COMPOSER_FALLBACK_PX}px`,
              "--composer-fade": `${COMPOSER_GAP_PX}px`,
            } as CSSProperties
          }
        />
        <div
          ref={composerRef}
          className="pointer-events-none absolute inset-x-0 bottom-0 px-6 pb-4"
        >
          <div className="pointer-events-auto mx-auto max-w-3xl">
            {modelConfig.unavailable && (
              <div
                role="alert"
                className="mb-2 flex items-center gap-3 rounded-xl bg-surface px-3 py-2 text-xs ring-1 ring-danger/40"
              >
                <div className="flex-1">
                  <p className="text-danger">{t.modelConfigUnavailable}</p>
                  {modelConfig.reason && <p className="text-muted">{modelConfig.reason}</p>}
                </div>
                <button
                  type="button"
                  onClick={openModelSettings}
                  className="shrink-0 rounded-full bg-hover px-3 py-1 font-medium"
                >
                  {t.openModelSettings}
                </button>
              </div>
            )}
            {pendingUi && (
              <ApprovalCard key={pendingUi.id} request={pendingUi} onRespond={respondUi} />
            )}
            {!pendingUi && state.ask && (
              <AskCard
                key={state.ask.id}
                ask={state.ask}
                onAnswer={(answers) => void answerAsk({ id: state.ask?.id ?? "", answers })}
                onCancel={() => void answerAsk({ id: state.ask?.id ?? "", cancel: true })}
              />
            )}
            {!pendingUi && !state.ask && awaitingPlan?.id && (
              <PlanApproval
                key={awaitingPlan.id}
                title={awaitingPlan.plan?.title}
                fullAccess={permissionMode === "full"}
                onApprove={(permission) =>
                  void approvePlan({ id: awaitingPlan.id as string, permission })
                }
                onRevise={(feedback) => void revisePlan(awaitingPlan.id as string, feedback)}
              />
            )}
            {/* 唇条：输入框上沿后面的灰色小舌，左侧 Git 分支与工作区（选择工作区也在这里），
                正中计划进度（悬停弹出全部步骤；有确认 / 提问 / 计划审批时让位） */}
            {/* 子 Agent 数量的读屏播报：始终挂载，唇条不显示时也能播报“全部结束” */}
            <SubagentsAnnouncer active={state.subagents} />
            {(canUseWorkspaces || state.todos.length > 0 || state.subagents.length > 0) && (
              <ComposerLip
                workspace={canUseWorkspaces ? shownWorkspace : null}
                locked={canUseWorkspaces ? workspaceLocked : true}
                onPicked={setWorkspace}
                onClear={() => {
                  setPickError(null);
                  setWorkspace(null);
                }}
                onError={setPickError}
                subagents={state.subagents}
                progress={
                  state.todos.length > 0 ? (
                    <LipProgress
                      key={tabId}
                      items={state.todos}
                      hidden={Boolean(pendingUi || state.ask || awaitingPlan?.id)}
                    />
                  ) : undefined
                }
              />
            )}
            {/* 中央已是玻璃，输入框保持实色白底（深色为实色面），保证输入区清晰 */}
            <div
              ref={composerBoxRef}
              data-drop={dragOver || undefined}
              data-voice={voice.recording || undefined}
              {...htmlDrag}
              className="relative rounded-[24px] bg-surface shadow-[0_12px_40px_-12px_rgb(0_0_0/0.35)] ring-1 ring-border transition-[box-shadow] duration-200 focus-within:shadow-[0_14px_44px_-12px_rgb(0_0_0/0.4)] data-[drop]:ring-2 data-[drop]:ring-accent/45"
            >
              <VoiceMurmurOverlay
                recording={voice.recording}
                stopping={voice.stopping}
                errorTick={voiceErrorTick}
                getLevel={voice.getLevel}
                containerRef={composerBoxRef}
                mirrorRef={mirrorRef}
                pendingSpawns={murmur.pending}
                onSpawned={onMurmurSpawned}
              />
              <form
                onSubmit={submit}
                className={cn(
                  "relative flex flex-col gap-2 px-3.5 pt-3.5 transition-[padding] duration-300",
                  voice.recording ? "pb-6" : "pb-3",
                )}
              >
                {pickError ? (
                  <p role="alert" className="text-xs text-danger">
                    {pickError}
                  </p>
                ) : (
                  voice.error && (
                    <p role="alert" className="text-xs text-danger">
                      {voice.error.message}
                    </p>
                  )
                )}
                <CapabilityChips
                  items={pickedCaps}
                  onRemove={toggleCap}
                  locked={submitting}
                  image={imageOn}
                  onRemoveImage={() => setImageOn(false)}
                />
                <AttachmentStrip
                  items={attachments.items}
                  onRemove={attachments.remove}
                  onRemoved={attachments.finalizeRemove}
                />
                <div className="relative">
                  <textarea
                    ref={inputRef}
                    aria-label={t.inputLabel}
                    placeholder={imageOn ? t.imagePlaceholder : t.inputPlaceholder}
                    value={shownDraft}
                    readOnly={submitting || voice.recording}
                    aria-busy={submitting}
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={onKeyDown}
                    onPaste={onPaste}
                    onScroll={(e) => {
                      if (mirrorRef.current)
                        mirrorRef.current.scrollTop = e.currentTarget.scrollTop;
                    }}
                    rows={1}
                    style={{ height: inputHeight }}
                    className={cn(
                      "scroll-none block w-full resize-none bg-transparent px-1 text-base leading-input caret-accent outline-none placeholder:text-muted/55",
                      (overflowing || expanded) && "pr-8",
                      voice.recording && voiceText && "text-transparent",
                    )}
                  />
                  {voice.recording && voiceText && (
                    // 镜像层：与输入框同样排版；新听到的文字先隐身占位供飞点定位，飞点落位后再平滑显现，
                    // 临时文本保持弱化灰、定稿后平滑过渡为正文色
                    <div
                      ref={mirrorRef}
                      aria-hidden
                      style={{ height: inputHeight }}
                      className={cn(
                        "scroll-none pointer-events-none absolute inset-x-0 top-0 overflow-hidden px-1 text-base leading-input break-words whitespace-pre-wrap text-fg",
                        (overflowing || expanded) && "pr-8",
                      )}
                    >
                      {voiceText.baseBefore}
                      {renderedVoiceParts.map((part) => (
                        <span
                          key={part.key}
                          data-murmur-chunk={part.animate ? part.chunkId : undefined}
                          style={
                            part.animate
                              ? {
                                  animationDelay: `${part.revealDelayMs}ms`,
                                  animationDuration: `${part.settleMs}ms`,
                                }
                              : undefined
                          }
                          className={cn(
                            part.isInterim ? "text-muted" : "text-fg",
                            "transition-colors duration-300",
                            part.animate && "voice-murmur-chunk",
                          )}
                        >
                          {part.text}
                        </span>
                      ))}
                      <span ref={voiceCaretRef} />
                      {voiceText.after}
                    </div>
                  )}
                  {(overflowing || expanded) && (
                    <Tooltip content={expanded ? t.collapseInput : t.expandInput}>
                      <button
                        type="button"
                        aria-label={expanded ? t.collapseInput : t.expandInput}
                        onClick={() => {
                          setExpanded((v) => !v);
                          inputRef.current?.focus();
                        }}
                        className="absolute top-0 right-0 z-10 grid size-7 place-items-center rounded-lg text-muted outline-none transition-colors hover:bg-hover hover:text-fg"
                      >
                        {expanded ? (
                          <Icon name="minimize" size="sm" />
                        ) : (
                          <Icon name="maximize" size="sm" />
                        )}
                      </button>
                    </Tooltip>
                  )}
                </div>
                <div className="@container/bar flex min-w-0 items-center gap-2.5 text-xs text-muted">
                  {/* 录音中淡出非录音控件，把卡片底边留给 Murmur Dots 点阵声波 */}
                  <div
                    inert={voice.recording}
                    className={cn(
                      "flex min-w-0 flex-1 items-center gap-2.5 transition-opacity duration-200",
                      voice.recording && "pointer-events-none opacity-0",
                    )}
                  >
                    {/* “+”菜单：添加文件（只引用本地路径）、计划模式；与模型选择同款弹层 */}
                    <AddMenu
                      canPickFiles={canPickFiles}
                      filesDisabled={submitting}
                      onPickFiles={() => void pickFiles()}
                      planOn={planOn}
                      onPlanChange={(on) => void setPlanMode(on)}
                      imageOn={imageOn}
                      onImageChange={setImageOn}
                      capabilities={capabilities.items}
                      selected={pickedKeys}
                      onToggleCapability={toggleCap}
                      onOpenChange={capabilities.setOpen}
                    >
                      <button
                        type="button"
                        aria-label={t.add.title}
                        tabIndex={voice.recording ? -1 : undefined}
                        className={composerGhostClass({ icon: true })}
                      >
                        <Icon name="plus" size="sm" />
                      </button>
                    </AddMenu>
                    <PermissionPicker mode={permissionMode} onChange={setPermissionMode}>
                      {/* 完全访问：文字与图标用警示色；其他档位是普通的弱化幽灵按钮 */}
                      <button
                        type="button"
                        aria-label={`${t.permissionMode}：${t.permissions[permissionMode].label}`}
                        tabIndex={voice.recording ? -1 : undefined}
                        className={composerGhostClass({
                          tone: permissionMode === "full" ? "warning" : "muted",
                        })}
                      >
                        <Icon
                          name={permissionMeta[permissionMode].icon}
                          size="sm"
                          className={permissionMeta[permissionMode].tone}
                        />
                        <span>{t.permissions[permissionMode].short}</span>
                      </button>
                    </PermissionPicker>
                    {/* 计划模式开启时的标记（强调色）：点击关闭；开启在“+”菜单或 Shift+Tab */}
                    {planOn && (
                      <Tooltip content={t.plan.on} wrap>
                        <button
                          type="button"
                          aria-label={t.plan.turnOff}
                          tabIndex={voice.recording ? -1 : undefined}
                          onClick={togglePlan}
                          className={composerGhostClass({
                            tone: "accent",
                            className: "group/plan",
                          })}
                        >
                          <Icon name="bulb" size="sm" className="group-hover/plan:hidden" />
                          <Icon name="x" size="sm" className="hidden group-hover/plan:block" />
                          <span>{t.plan.short}</span>
                        </button>
                      </Tooltip>
                    )}
                    <span className="flex-1" />
                    <ModelPicker
                      models={models}
                      onOpenChange={(open) => open && refreshModels()}
                      providerNames={modelConfig.providerNames}
                      onOpenSettings={openModelSettings}
                      current={currentModel}
                      thinkingLevel={
                        state.thinkingLevel ?? pendingModel.thinkingLevel ?? DEFAULT_THINKING_LEVEL
                      }
                      thinkingLevels={state.model ? state.thinkingLevels : undefined}
                      modelLocked={conversationStarted || modelLocked}
                      onSelectModel={(model) => void selectModel({ model })}
                      onSelectThinking={(thinkingLevel) => void selectModel({ thinkingLevel })}
                    />
                    {/* 上下文：紧挨模型按钮的小圆环（百分比只在无障碍名称里），点开是上下文卡片；底栏窄时隐藏 */}
                    <span className="hidden @min-[30rem]/bar:contents">
                      <ContextButton
                        usage={state.contextUsage}
                        sessionUsage={state.sessionUsage}
                        autoCompaction={state.autoCompaction ?? chosenAutoCompaction}
                        compacting={state.compacting}
                        stats={state.contextStats}
                        connected={connected}
                        busy={state.running || submitting}
                        onOpen={() => {
                          // 已缓存的数据直接显示（每条回复、压缩、切换模型后已刷新；清单由扩展每轮结束重推）；
                          // 只补取还没有的
                          if (!state.contextUsage) refreshStats();
                          if (!state.contextStats) requestContextStats();
                        }}
                        onCompact={() => void compact()}
                        onAutoCompactionChange={(enabled) => void setAutoCompaction(enabled)}
                      />
                    </span>
                  </div>
                  {voice.available && (
                    <div className="relative z-10 flex shrink-0 items-center">
                      <VoiceButton
                        recording={voice.recording}
                        stopping={voice.stopping}
                        elapsed={voice.elapsed}
                        disabled={submitting}
                        onStart={voice.start}
                        onStop={voice.stop}
                      />
                    </div>
                  )}
                  {/* 运行中：输入框为空时是停止按钮，有内容时是发送（插话）按钮；录音中平滑收起让停止键靠右 */}
                  <div
                    className="voice-send-slot"
                    data-hidden={voice.recording || undefined}
                    inert={voice.recording}
                  >
                    {state.running &&
                    (stopping ||
                      (!draft.trim() && !attachments.hasContent && pickedCaps.length === 0)) ? (
                      <Tooltip content={stopping ? t.stopping : t.stop} wrap>
                        <button
                          type="button"
                          aria-label={stopping ? t.stopping : t.stop}
                          aria-busy={stopping}
                          disabled={stopping}
                          tabIndex={voice.recording ? -1 : undefined}
                          onClick={stop}
                          className="grid aspect-square size-8 shrink-0 place-items-center rounded-full bg-fg text-surface transition-opacity disabled:opacity-40"
                        >
                          <Icon name="stop" size="xs" />
                        </button>
                      </Tooltip>
                    ) : (
                      <Tooltip
                        content={attachments.pending ? t.attachments.readingBlocksSend : undefined}
                        wrap
                      >
                        <button
                          type="submit"
                          aria-label={state.running ? t.steerSend : t.send}
                          disabled={
                            submitting ||
                            unresponsive ||
                            modelConfig.unavailable ||
                            attachments.pending ||
                            voice.recording ||
                            (!draft.trim() && !attachments.hasContent && pickedCaps.length === 0) ||
                            (imageOn && !draft.trim())
                          }
                          className="grid aspect-square size-8 shrink-0 place-items-center rounded-full bg-fg text-surface transition-[opacity,transform] active:scale-95 disabled:opacity-20 disabled:active:scale-100"
                        >
                          <Icon name="arrow-up" />
                        </button>
                      </Tooltip>
                    )}
                  </div>
                </div>
              </form>
            </div>
          </div>
        </div>
      </div>
    </FileRefBase.Provider>
  );
}
