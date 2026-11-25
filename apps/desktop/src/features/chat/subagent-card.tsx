"use client";

import type { SubagentDetails, SubagentStatus, SubagentStep } from "@primus/protocol";
import { useEffect, useId, useState } from "react";
import { Icon, type IconName } from "@/components/icons";
import { getPlatform } from "@/lib/platform";
import type { SubagentTranscript } from "@/lib/platform/types";
import { strings } from "@/lib/strings";
import { cn } from "@/lib/utils";
import { formatElapsed } from "./elapsed";
import { MarkdownText } from "./message-content";
import { Collapse, StepButton } from "./work-step";

// 子 Agent 卡片（ADR 0025）：工作过程里每次 subagent 调用一张卡片，同一条助手消息里连续的调用归为一组。
// 状态与过程只取工具结果的 details（运行中来自 tool_execution_update，结束后来自落盘的工具结果），
// 历史会话与实时运行显示一致；“查看完整过程”经薄壳 subagent_transcript 只读读取子会话文件。

const t = strings.chat.work.subagent;

const fill = (template: string, values: Record<string, string | number>) =>
  template.replace(/\{(\w+)\}/g, (all, k: string) => (k in values ? String(values[k]) : all));

export interface SubagentCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface SubagentCallInfo {
  status: "running" | "done" | "error";
  content: unknown;
  details?: unknown;
}

/** details 是否像 SubagentDetails（版本 1） */
export function asSubagentDetails(value: unknown): SubagentDetails | undefined {
  const d = value as Partial<SubagentDetails> | null | undefined;
  return d && typeof d === "object" && d.v === 1 && typeof d.status === "string"
    ? (d as SubagentDetails)
    : undefined;
}

const stepIcons: Record<string, IconName> = {
  read: "file-text",
  grep: "search",
  find: "search",
  ls: "search",
  bash: "terminal",
  powershell: "terminal",
  edit: "pen-edit",
  write: "pen-edit",
  web_search: "globe",
  web_fetch: "link",
};

/** 卡片要显示的状态：有 details 用它的；没有时（参数还在流式输出、旧数据）按工具运行状态推断 */
export function statusOf(info: SubagentCallInfo, details?: SubagentDetails): SubagentStatus {
  if (details) {
    // 工具结果已定稿但 details 停在运行中（不应出现）：按结果判断
    if (info.status !== "running" && (details.status === "running" || details.status === "queued"))
      return info.status === "error" ? "failed" : "done";
    return details.status;
  }
  return info.status === "running" ? "running" : info.status === "error" ? "failed" : "done";
}

const isActive = (s: SubagentStatus) => s === "running" || s === "queued";
const isBad = (s: SubagentStatus) => s === "failed" || s === "timeout" || s === "limit";

/** 运行中每秒刷新的用时 */
function SubagentElapsed({ start, end }: { start: number; end?: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (end) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [end]);
  return <span className="tabular-nums opacity-60">{formatElapsed((end ?? now) - start)}</span>;
}

function StepLine({ step }: { step: SubagentStep }) {
  return (
    <li className="flex min-w-0 items-center gap-1.5 text-xs text-muted">
      <Icon
        name={stepIcons[step.tool] ?? "tool"}
        size="xs"
        className={cn(step.isError && "text-danger")}
      />
      <span className="shrink-0">{step.tool}</span>
      <span className={cn("min-w-0 truncate font-mono opacity-80", step.running && "text-pulse")}>
        {step.summary}
      </span>
    </li>
  );
}

/** 一张子 Agent 卡片：一行摘要（名称、状态、当前工具、用时），展开看任务、过程、用量与完整过程 */
export function SubagentCard({ call, info }: { call: SubagentCall; info: SubagentCallInfo }) {
  const details = asSubagentDetails(info.details);
  const status = statusOf(info, details);
  const active = isActive(status);
  const [open, setOpen] = useState(false);
  const [showTranscript, setShowTranscript] = useState(false);
  const id = useId();
  const args = call.arguments ?? {};
  const name =
    details?.name ||
    (typeof args.name === "string" && args.name.trim()) ||
    (typeof args.task === "string" ? (args.task.split("\n")[0] ?? "") : "") ||
    t.label;
  const task = details?.task ?? (typeof args.task === "string" ? args.task : "");
  const steps = details?.steps ?? [];
  const current = active ? [...steps].reverse().find((s) => s.running) : undefined;
  const hidden = (details?.stepCount ?? 0) - steps.length;
  const error = details?.error;
  return (
    <div
      className={cn(
        "rounded-xl bg-hover/40 px-2.5 py-1 ring-1 ring-border/60",
        isBad(status) && "ring-danger/40",
      )}
    >
      <StepButton
        open={open}
        onToggle={() => setOpen((o) => !o)}
        controls={id}
        icon="layers"
        live={active}
        failed={isBad(status)}
        trailing={
          details?.startedAt ? (
            <SubagentElapsed start={details.startedAt} end={active ? undefined : details.endedAt} />
          ) : undefined
        }
      >
        <span className="text-fg">{name}</span>
        <span className={cn("ml-1.5 text-2xs", isBad(status) ? "text-danger" : "opacity-70")}>
          {t.status[status]}
        </span>
        {current && (
          <span className="ml-1.5 font-mono text-xs opacity-70">
            {current.tool} {current.summary}
          </span>
        )}
      </StepButton>
      <Collapse open={open} id={id}>
        <div className="flex flex-col gap-2 pt-1 pb-2 text-xs">
          {task && (
            <section>
              <h4 className="mb-0.5 text-2xs text-muted">{t.task}</h4>
              <p className="max-h-32 overflow-auto whitespace-pre-wrap text-fg/85">{task}</p>
            </section>
          )}
          <section>
            <h4 className="mb-0.5 text-2xs text-muted">{t.steps}</h4>
            {steps.length === 0 ? (
              <p className="text-muted">{t.noSteps}</p>
            ) : (
              <ol className="flex flex-col gap-0.5">
                {hidden > 0 && (
                  <li className="text-2xs text-muted">{fill(t.moreSteps, { n: hidden })}</li>
                )}
                {steps.map((s, i) => (
                  // 步骤只追加、超出上限时从头部丢弃：全局序号（i + hidden）稳定对应同一次调用
                  // biome-ignore lint/suspicious/noArrayIndexKey: 序号加上被丢弃的条数就是这次调用的全局序号
                  <StepLine key={i + hidden} step={s} />
                ))}
              </ol>
            )}
          </section>
          {error && <p className="whitespace-pre-wrap text-danger">{error}</p>}
          {details && (
            <p className="flex flex-wrap gap-x-3 text-2xs text-muted">
              <span>{fill(t.tools, { n: details.stepCount })}</span>
              <span>
                {fill(t.tokens, {
                  input: details.usage.input.toLocaleString(),
                  output: details.usage.output.toLocaleString(),
                })}
              </span>
              {details.model && (
                <span>
                  {t.model} {details.model}
                </span>
              )}
            </p>
          )}
          {details?.transcript && (
            <div>
              <button
                type="button"
                onClick={() => setShowTranscript((v) => !v)}
                aria-expanded={showTranscript}
                className="flex items-center gap-0.5 rounded-full border border-border px-2 py-0.5 text-2xs text-fg outline-none transition-colors hover:bg-hover focus-visible:ring-2 focus-visible:ring-accent/40"
              >
                {showTranscript ? t.hideTranscript : t.transcript}
                <Icon
                  name="chevron-right"
                  size="xs"
                  className={cn("transition-[rotate]", showTranscript && "rotate-90")}
                />
              </button>
              {showTranscript && (
                <TranscriptView
                  path={details.transcript}
                  refreshKey={`${details.stepCount}:${details.status}:${details.endedAt ?? ""}`}
                />
              )}
            </div>
          )}
        </div>
      </Collapse>
    </div>
  );
}

/** 同一条助手消息里连续的 subagent 调用：一组卡片，多于一个时上面一行“3 个子 Agent” */
export function SubagentGroup<C extends SubagentCall>({
  calls,
  infoOf,
}: {
  calls: C[];
  infoOf: (call: C) => SubagentCallInfo;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      {calls.length > 1 && (
        <p className="flex items-center gap-1.5 text-sm text-muted">
          <Icon name="layers" size="sm" />
          {fill(t.group, { n: calls.length })}
        </p>
      )}
      {calls.map((c) => (
        <SubagentCard key={c.id} call={c} info={infoOf(c)} />
      ))}
    </div>
  );
}

// ---------- 完整过程（只读） ----------

type Block = { type?: string; text?: string; name?: string; arguments?: unknown };

interface TranscriptItem {
  key: string;
  role: "user" | "assistant" | "toolResult";
  text: string;
  tools: { name: string; arg: string }[];
  isError?: boolean;
}

const OUTPUT_LIMIT = 2000;

const argLine = (args: unknown): string => {
  const a = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
  for (const k of ["command", "path", "file_path", "pattern", "query", "url"])
    if (typeof a[k] === "string") return a[k] as string;
  try {
    return JSON.stringify(a);
  } catch {
    return "";
  }
};

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? (content as Block[])
          .filter((b) => b?.type === "text" && typeof b.text === "string")
          .map((b) => b.text)
          .join("\n\n")
      : "";

/** 会话文件条目 → 时间线：只取消息条目（用户、助手、工具结果），其余条目（模型切换等）不显示 */
export function transcriptItems(entries: readonly unknown[]): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  entries.forEach((e, i) => {
    const entry = e as { type?: string; message?: Record<string, unknown> } | null;
    const m = entry?.type === "message" ? entry.message : undefined;
    const role = m?.role;
    if (role !== "user" && role !== "assistant" && role !== "toolResult") return;
    const content = m?.content;
    const tools =
      role === "assistant" && Array.isArray(content)
        ? (content as Block[])
            .filter((b) => b?.type === "toolCall" && typeof b.name === "string")
            .map((b) => ({ name: b.name as string, arg: argLine(b.arguments) }))
        : [];
    const text = textOf(content);
    items.push({
      key: `${i}`,
      role,
      text,
      tools,
      ...(role === "toolResult" && m?.isError === true ? { isError: true } : {}),
    });
  });
  return items;
}

/** 工具结果：过长时先显示开头，可展开查看全部 */
function ToolResultText({ text, isError }: { text: string; isError?: boolean | undefined }) {
  const [full, setFull] = useState(false);
  const long = text.length > OUTPUT_LIMIT;
  return (
    <div className="flex flex-col items-start gap-0.5">
      <pre
        className={cn(
          "max-h-40 w-full overflow-auto rounded-md bg-hover/60 px-2 py-1 font-mono text-2xs text-fg/70",
          full && "max-h-96",
          isError && "text-danger",
        )}
      >
        {long && !full ? `${text.slice(0, OUTPUT_LIMIT)}…` : text}
      </pre>
      {long && (
        <button
          type="button"
          onClick={() => setFull((v) => !v)}
          aria-expanded={full}
          className="rounded text-2xs text-muted outline-none hover:text-fg focus-visible:ring-2 focus-visible:ring-accent/40"
        >
          {full ? t.hideFullResult : fill(t.showFullResult, { n: text.length.toLocaleString() })}
        </button>
      )}
    </div>
  );
}

function TranscriptView({ path, refreshKey }: { path: string; refreshKey: string }) {
  const [state, setState] = useState<
    | { kind: "loading" }
    | { kind: "error"; message: string }
    | { kind: "ok"; data: SubagentTranscript }
  >({ kind: "loading" });
  // 子 Agent 仍在运行时，工具调用数变化后重新读取；结束（状态变为终态）时再读一次，补上最后的结果与回答
  // biome-ignore lint/correctness/useExhaustiveDependencies: refreshKey 只用来触发重新读取
  useEffect(() => {
    let cancelled = false;
    getPlatform()
      .then((p) => p.subagentTranscript(path))
      .then((data) => !cancelled && setState({ kind: "ok", data }))
      .catch(
        (e: unknown) =>
          !cancelled &&
          setState({ kind: "error", message: e instanceof Error ? e.message : String(e) }),
      );
    return () => {
      cancelled = true;
    };
  }, [path, refreshKey]);
  if (state.kind === "loading") return <p className="mt-1.5 text-muted">{t.loading}</p>;
  if (state.kind === "error") return <p className="mt-1.5 text-danger">{state.message}</p>;
  const items = transcriptItems(state.data.entries);
  return (
    <div className="mt-1.5 max-h-96 overflow-auto rounded-lg bg-hover/30 p-2 ring-1 ring-border/60">
      {state.data.truncated && <p className="mb-1.5 text-2xs text-muted">{t.truncated}</p>}
      {items.length === 0 ? (
        <p className="text-muted">{t.empty}</p>
      ) : (
        <ol className="flex flex-col gap-2">
          {items.map((item) => (
            <li key={item.key} className="flex flex-col gap-0.5">
              {item.role === "user" && (
                <>
                  <span className="text-2xs text-muted">{t.task}</span>
                  <p className="whitespace-pre-wrap text-fg/85">{item.text}</p>
                </>
              )}
              {item.role === "assistant" && (
                <>
                  {item.text && (
                    <MarkdownText
                      text={item.text}
                      streaming={false}
                      className="text-xs text-fg/85"
                    />
                  )}
                  {item.tools.map((tool, i) => (
                    <p
                      // biome-ignore lint/suspicious/noArrayIndexKey: 同一条消息里的工具调用顺序固定
                      key={i}
                      className="flex min-w-0 items-center gap-1.5 font-mono text-xs text-muted"
                    >
                      <Icon name={stepIcons[tool.name] ?? "tool"} size="xs" />
                      <span className="shrink-0">{tool.name}</span>
                      <span className="min-w-0 truncate opacity-80">{tool.arg}</span>
                    </p>
                  ))}
                </>
              )}
              {item.role === "toolResult" && item.text && (
                <ToolResultText text={item.text} isError={item.isError} />
              )}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
