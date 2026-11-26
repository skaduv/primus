// 子 Core 的扩展界面请求转发到父会话界面（ADR 0025）。
// - 等待回复的对话框（select / confirm / input / editor）：前三种转给父会话 ctx.ui 的同名方法，标题加
//   “子 Agent · <名称>：”前缀，透传工具的 AbortSignal（用户停止时确认框一起消失）；editor 主界面不支持，
//   立即回 cancelled。父会话没有界面时一律回 cancelled（子进程里的 guard 按拒绝处理），不能不回，否则子进程会一直等。
// - 单向通知（notify、setStatus、setWidget、setTitle、set_editor_text 等）直接丢弃：子 Agent 不往主界面推数据。

import { SUBAGENT_TITLE_PREFIX } from "@primus/protocol";

export { SUBAGENT_TITLE_PREFIX };

export interface ParentUi {
  hasUI: boolean;
  ui: {
    select: (
      title: string,
      options: string[],
      opts?: { signal?: AbortSignal; timeout?: number },
    ) => Promise<string | undefined>;
    confirm?: (
      title: string,
      message: string,
      opts?: { signal?: AbortSignal; timeout?: number },
    ) => Promise<boolean>;
    input?: (
      title: string,
      placeholder?: string,
      opts?: { signal?: AbortSignal; timeout?: number },
    ) => Promise<string | undefined>;
  };
}

/** 会等 extension_ui_response 的方法 */
const DIALOGS = new Set(["select", "confirm", "input", "editor"]);

export type UiResponse =
  | { type: "extension_ui_response"; id: string; value: string }
  | { type: "extension_ui_response"; id: string; confirmed: boolean }
  | { type: "extension_ui_response"; id: string; cancelled: true };

/** 标题前缀：`子 Agent · <名称>：` */
export function relayTitle(name: string, title: string): string {
  return `${SUBAGENT_TITLE_PREFIX}${name}：${title}`;
}

/** 处理一条子进程的 extension_ui_request；不需要回复的返回 undefined */
export async function relayUiRequest(
  request: Record<string, unknown>,
  parent: ParentUi,
  name: string,
  signal?: AbortSignal,
): Promise<UiResponse | undefined> {
  const id = request.id;
  const method = request.method;
  if (typeof id !== "string" || typeof method !== "string" || !DIALOGS.has(method))
    return undefined;
  const cancelled: UiResponse = { type: "extension_ui_response", id, cancelled: true };
  if (!parent.hasUI || signal?.aborted) return cancelled;
  const title = relayTitle(name, typeof request.title === "string" ? request.title : "");
  const timeout = typeof request.timeout === "number" ? request.timeout : undefined;
  const opts = { ...(signal ? { signal } : {}), ...(timeout ? { timeout } : {}) };
  try {
    if (method === "select") {
      const options = Array.isArray(request.options)
        ? request.options.filter((o): o is string => typeof o === "string")
        : [];
      const value = await parent.ui.select(title, options, opts);
      return value === undefined || signal?.aborted
        ? cancelled
        : { type: "extension_ui_response", id, value };
    }
    if (method === "confirm" && parent.ui.confirm) {
      const message = typeof request.message === "string" ? request.message : "";
      const confirmed = await parent.ui.confirm(title, message, opts);
      return signal?.aborted ? cancelled : { type: "extension_ui_response", id, confirmed };
    }
    if (method === "input" && parent.ui.input) {
      const placeholder = typeof request.placeholder === "string" ? request.placeholder : undefined;
      const value = await parent.ui.input(title, placeholder, opts);
      return value === undefined || signal?.aborted
        ? cancelled
        : { type: "extension_ui_response", id, value };
    }
  } catch {}
  return cancelled;
}
