// 子 Agent 的结论整理：截断过长的结论，按状态拼出返回给主会话的工具结果文本。

import type { SubagentDetails } from "@primus/protocol";
import { TEXT } from "./prompts.ts";

/** 返回给主会话的结论上限（与 Core 的大输出默认上限同量级） */
export const RESULT_MAX_BYTES = 50 * 1024;
export const RESULT_MAX_LINES = 2000;

/** 保留开头，按行数与 UTF-8 字节数截断；返回截断后的文本与是否截断 */
export function truncateHead(
  text: string,
  maxBytes = RESULT_MAX_BYTES,
  maxLines = RESULT_MAX_LINES,
): { text: string; truncated: boolean } {
  let lines = text.split("\n");
  let truncated = false;
  if (lines.length > maxLines) {
    lines = lines.slice(0, maxLines);
    truncated = true;
  }
  let out = lines.join("\n");
  const buf = Buffer.from(out, "utf8");
  if (buf.byteLength > maxBytes) {
    // 不切坏多字节字符：解码后去掉可能出现的替换字符
    out = buf
      .subarray(0, maxBytes)
      .toString("utf8")
      .replace(/\uFFFD+$/, "");
    truncated = true;
  }
  return { text: out, truncated };
}

/** assistant 消息里的文字（多个 text 块用空行连接） */
export function assistantText(message: unknown): string {
  const content = (message as { content?: unknown } | null)?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (c): c is { type: "text"; text: string } =>
        !!c &&
        typeof c === "object" &&
        (c as { type?: unknown }).type === "text" &&
        typeof (c as { text?: unknown }).text === "string",
    )
    .map((c) => c.text)
    .join("\n\n")
    .trim();
}

/** 按最终状态拼出工具结果文本 */
export function resultText(
  details: SubagentDetails,
  answer: string,
  limits: { timeoutMinutes: number; maxTurns: number },
): string {
  const body = answer ? truncateHead(answer) : { text: "", truncated: false };
  const withBody = (head: string) =>
    [head, body.text || TEXT.error.noAnswer, ...(body.truncated ? [TEXT.status.truncated] : [])]
      .filter(Boolean)
      .join("\n\n");
  switch (details.status) {
    case "done":
      return withBody("");
    case "cancelled":
      // 进入计划模式而停止（error 记了原因）：带上已有的结论
      return details.error === TEXT.error.planWrite
        ? withBody(TEXT.status.planStopped)
        : TEXT.status.cancelled;
    case "timeout":
      return withBody(TEXT.status.timeout(limits.timeoutMinutes));
    case "limit":
      return withBody(TEXT.status.limit(limits.maxTurns));
    default:
      return [
        TEXT.status.failed(details.error ?? "未知错误"),
        ...(body.text ? [body.text] : []),
        ...(body.truncated ? [TEXT.status.truncated] : []),
      ].join("\n\n");
  }
}
