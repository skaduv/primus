"use client";

// 扩展对话框（primus-guard 的操作确认等，RPC 的 extension_ui_request）：显示在输入框上方，回答后消失。
// select 显示为一排按钮；confirm 为“允许 / 拒绝”；input、editor 为文本框。关闭按钮回 cancelled。
import {
  type ExtensionUiDialogRequest,
  type ExtensionUiResponse,
  splitSubagentTitle,
} from "@primus/protocol";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { Tooltip } from "@/components/ui/tooltip";
import { strings } from "@/lib/strings";
import { cn } from "@/lib/utils";

const t = strings.chat.approval;

/** 拒绝类选项用醒目的样式（primus-guard 的“拒绝”） */
const DENY = new Set(["拒绝", "No", "Deny"]);

export function ApprovalCard({
  request,
  onRespond,
}: {
  request: ExtensionUiDialogRequest;
  onRespond: (response: ExtensionUiResponse) => void;
}) {
  const [text, setText] = useState(request.method === "editor" ? (request.prefill ?? "") : "");
  // 子 Agent 转来的确认：标题前缀“子 Agent · <名称>：”显示为来源标签
  const { source, title } = splitSubagentTitle(request.title);
  const cancel = () =>
    onRespond({ type: "extension_ui_response", id: request.id, cancelled: true });
  const button =
    "rounded-full px-3.5 py-1.5 text-sm font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-accent/40";

  return (
    <section
      role="alertdialog"
      aria-label={t.label}
      className="mx-auto mb-2 flex w-full max-w-xl flex-col gap-2.5 rounded-[18px] bg-surface px-4 py-3 text-sm shadow-[0_8px_30px_-12px_rgb(0_0_0/0.35)] ring-1 ring-border"
    >
      <div className="flex items-start gap-2.5">
        <Icon name="shield-user" className="mt-0.5 text-muted" />
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-center gap-x-2 font-medium text-fg">
            {t.title}
            {source && (
              <span className="inline-flex items-center gap-1 rounded-full bg-hover px-2 py-0.5 text-2xs font-normal text-muted">
                <Icon name="layers" size="xs" />
                {t.subagentSource}
                {source}
              </span>
            )}
          </p>
          {/* 长命令（多行脚本、heredoc）限高滚动，卡片不撑高遮住对话 */}
          <section
            aria-label={t.title}
            // biome-ignore lint/a11y/noNoninteractiveTabindex: 限高后可滚动，键盘用户需要能聚焦滚动查看完整命令
            tabIndex={0}
            className="mt-0.5 max-h-[min(9rem,22vh)] overflow-y-auto overscroll-contain rounded-md pr-1 outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
          >
            <p className="whitespace-pre-wrap break-words font-mono text-xs text-muted">{title}</p>
            {request.method === "confirm" && request.message && (
              <p className="mt-1 whitespace-pre-wrap break-words text-muted">{request.message}</p>
            )}
          </section>
        </div>
        <Tooltip content={t.dismiss}>
          <button
            type="button"
            aria-label={t.dismiss}
            onClick={cancel}
            className="grid size-6 shrink-0 place-items-center rounded-full text-muted hover:bg-hover hover:text-fg"
          >
            <Icon name="x" size="sm" />
          </button>
        </Tooltip>
      </div>
      {request.method === "select" && (
        <div className="flex flex-wrap justify-end gap-2">
          {request.options.map((option) => (
            <button
              key={option}
              type="button"
              onClick={() =>
                onRespond({ type: "extension_ui_response", id: request.id, value: option })
              }
              className={cn(
                button,
                DENY.has(option)
                  ? "bg-hover text-danger ring-1 ring-danger/30 hover:bg-danger/10"
                  : option === request.options[0]
                    ? "bg-fg text-surface hover:opacity-90"
                    : "bg-hover text-fg hover:bg-black/10 dark:hover:bg-white/15",
              )}
            >
              {option}
            </button>
          ))}
        </div>
      )}
      {request.method === "confirm" && (
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={() =>
              onRespond({ type: "extension_ui_response", id: request.id, confirmed: false })
            }
            className={cn(button, "bg-hover text-danger ring-1 ring-danger/30")}
          >
            {t.deny}
          </button>
          <button
            type="button"
            onClick={() =>
              onRespond({ type: "extension_ui_response", id: request.id, confirmed: true })
            }
            className={cn(button, "bg-fg text-surface hover:opacity-90")}
          >
            {t.allow}
          </button>
        </div>
      )}
      {(request.method === "input" || request.method === "editor") && (
        <form
          className="flex flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            onRespond({ type: "extension_ui_response", id: request.id, value: text });
          }}
        >
          {request.method === "input" ? (
            <input
              aria-label={request.title}
              value={text}
              placeholder={request.placeholder}
              onChange={(e) => setText(e.target.value)}
              className="rounded-xl bg-hover px-3 py-1.5 outline-none"
            />
          ) : (
            <textarea
              aria-label={request.title}
              value={text}
              rows={4}
              onChange={(e) => setText(e.target.value)}
              className="resize-none rounded-xl bg-hover px-3 py-1.5 outline-none"
            />
          )}
          <div className="flex justify-end gap-2">
            <button type="button" onClick={cancel} className={cn(button, "bg-hover")}>
              {t.cancel}
            </button>
            <button type="submit" className={cn(button, "bg-fg text-surface")}>
              {t.submit}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
