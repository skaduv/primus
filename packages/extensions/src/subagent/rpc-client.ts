// 子 Core 的 RPC 客户端（精简版，只用 Core 公开的 RPC 协议，不依赖其内部实现）。
// stdout 分帧与薄壳相同：只按 `\n` 切分并去掉行尾 `\r`，不能用把 U+2028 / U+2029 当换行的通用行读取器
// （AGENTS.md 第 5 节）；按 UTF-8 增量解码，多字节字符跨块不会被切坏。

import { StringDecoder } from "node:string_decoder";

/** 子进程中这里用到的部分（真实实现为 node:child_process 的 ChildProcess，测试可替换） */
export interface ChildLike {
  pid?: number | undefined;
  stdin: {
    write: (chunk: string) => unknown;
    end: () => unknown;
    /** 管道提前关闭（EPIPE、write after end）时经 error 事件报告，必须监听，否则会让父 Core 退出 */
    on?: (event: "error", listener: (error: Error) => void) => unknown;
  } | null;
  stdout: { on: (event: "data", listener: (chunk: Buffer | string) => void) => unknown } | null;
  stderr: { on: (event: "data", listener: (chunk: Buffer | string) => void) => unknown } | null;
  on(event: "exit", listener: (code: number | null, signal: string | null) => void): unknown;
  /** stdio 全部关闭后触发（晚于 exit）；退出后剩余的输出要读完才算结束 */
  on(event: "close", listener: () => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
}

/** 单行上限：超过即视为协议错误（与薄壳缓冲上限同一量级） */
export const MAX_LINE_BYTES = 64 * 1024 * 1024;
/** 进程退出后最多再等这么久读完 stdout / stderr（孙进程占着管道时不能一直等） */
export const DRAIN_MS = 1000;
/** stderr 保留的末尾行数（失败时给用户看） */
export const STDERR_TAIL_LINES = 20;

export interface RpcResponse {
  type: "response";
  id?: string;
  command: string;
  success: boolean;
  error?: string;
  data?: unknown;
}

export type RpcRecord = { type: string; [key: string]: unknown };

export interface RpcChild {
  /** 写一条记录到子进程 stdin（已关闭时忽略） */
  send: (record: object) => void;
  /** 发一条带 id 的命令，等它的 response */
  request: (command: { type: string; [key: string]: unknown }) => Promise<RpcResponse>;
  /** 关闭 stdin（Core 读到 EOF 后退出） */
  close: () => void;
  /** 进程退出（或启动失败）时兑现 */
  exited: Promise<{ code: number | null; signal: string | null; error?: Error }>;
  /** stderr 末尾若干行 */
  stderrTail: () => string;
  readonly pid: number | undefined;
}

/**
 * 把 stdout 数据按 `\n` 切成记录；`onLine` 收到的行已去掉行尾 `\r`。
 * 行长按 UTF-8 字节累计，超过 MAX_LINE_BYTES 时报 onOverflow，并丢弃这一行余下的内容直到下一个换行。
 */
export function createLineSplitter(onLine: (line: string) => void, onOverflow: () => void) {
  const decoder = new StringDecoder("utf8");
  let parts: string[] = [];
  let bytes = 0;
  let discarding = false;
  return (chunk: Buffer | string) => {
    const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
    let start = 0;
    for (;;) {
      const nl = text.indexOf("\n", start);
      const seg = text.slice(start, nl === -1 ? text.length : nl);
      if (seg && !discarding) {
        bytes += Buffer.byteLength(seg, "utf8");
        if (bytes > MAX_LINE_BYTES) {
          parts = [];
          bytes = 0;
          discarding = true;
          onOverflow();
        } else parts.push(seg);
      }
      if (nl === -1) return;
      if (!discarding) {
        let line = parts.join("");
        if (line.endsWith("\r")) line = line.slice(0, -1);
        if (line) onLine(line);
      }
      parts = [];
      bytes = 0;
      discarding = false;
      start = nl + 1;
    }
  };
}

export function attachRpc(proc: ChildLike, onRecord: (record: RpcRecord) => void): RpcChild {
  const pending = new Map<string, (r: RpcResponse) => void>();
  let seq = 0;
  let closed = false;
  const stderrLines: string[] = [];
  let stderrPartial = "";

  let resolveExit!: (v: { code: number | null; signal: string | null; error?: Error }) => void;
  const exited = new Promise<{ code: number | null; signal: string | null; error?: Error }>((r) => {
    resolveExit = r;
  });
  let finished = false;
  let stdinEnded = false;
  const failPending = (error: string) => {
    for (const [id, resolve] of pending)
      resolve({ type: "response", id, command: "", success: false, error });
    pending.clear();
  };
  const finish = (v: { code: number | null; signal: string | null; error?: Error }) => {
    if (finished) return;
    finished = true;
    closed = true;
    // 进程没了：所有等待中的命令按失败返回，不能让调用方永远等下去
    failPending("子 Agent 进程已退出");
    resolveExit(v);
  };

  proc.stdout?.on(
    "data",
    createLineSplitter(
      (line) => {
        let record: RpcRecord;
        try {
          record = JSON.parse(line) as RpcRecord;
        } catch {
          return;
        }
        if (!record || typeof record !== "object" || typeof record.type !== "string") return;
        if (record.type === "response" && typeof record.id === "string") {
          const resolve = pending.get(record.id);
          if (resolve) {
            pending.delete(record.id);
            resolve(record as unknown as RpcResponse);
            return;
          }
        }
        onRecord(record);
      },
      () => onRecord({ type: "protocol_error", error: "子 Agent 输出的单行过长" }),
    ),
  );
  const errDecoder = new StringDecoder("utf8");
  proc.stderr?.on("data", (chunk) => {
    const text = stderrPartial + (typeof chunk === "string" ? chunk : errDecoder.write(chunk));
    const lines = text.split("\n");
    stderrPartial = (lines.pop() ?? "").slice(-4000);
    for (const l of lines) {
      const t = l.replace(/\r$/, "");
      if (!t) continue;
      stderrLines.push(t.slice(0, 2000));
      if (stderrLines.length > STDERR_TAIL_LINES) stderrLines.shift();
    }
  });
  // exit 时 stdout / stderr 可能还没读完：等 close（stdio 全部关闭），最多再等 DRAIN_MS
  let exitInfo: { code: number | null; signal: string | null } | undefined;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  proc.on("exit", (code, signal) => {
    exitInfo = { code, signal };
    drainTimer = setTimeout(() => finish({ code, signal }), DRAIN_MS);
  });
  proc.on("close", () => {
    if (drainTimer) clearTimeout(drainTimer);
    finish(exitInfo ?? { code: null, signal: null });
  });
  proc.on("error", (error) => {
    if (drainTimer) clearTimeout(drainTimer);
    finish({ code: null, signal: null, error });
  });
  // stdin 写失败（子进程已关管道）只结束等待中的命令，进程本身的结束仍以 exit / close 为准
  proc.stdin?.on?.("error", () => {
    stdinEnded = true;
    failPending("子 Agent 进程已关闭输入");
  });

  const send = (record: object) => {
    if (closed || stdinEnded || !proc.stdin) return;
    try {
      proc.stdin.write(`${JSON.stringify(record)}\n`);
    } catch {}
  };

  return {
    send,
    request: (command) => {
      if (closed || stdinEnded)
        return Promise.resolve({
          type: "response",
          command: command.type,
          success: false,
          error: "子 Agent 进程已退出",
        });
      seq += 1;
      const id = `primus-sub-${seq}`;
      return new Promise<RpcResponse>((resolve) => {
        pending.set(id, resolve);
        send({ ...command, id });
      });
    },
    close: () => {
      if (closed || stdinEnded || !proc.stdin) return;
      // 关闭后再到的界面回复等写入一律忽略（避免 write after end）
      stdinEnded = true;
      try {
        proc.stdin.end();
      } catch {}
    },
    exited,
    stderrTail: () => [...stderrLines, ...(stderrPartial ? [stderrPartial] : [])].join("\n"),
    get pid() {
      return proc.pid;
    },
  };
}
