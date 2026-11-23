#!/usr/bin/env node
// 乾元 Primus 第一方 MCP：日期时间（stdio，零依赖，ADR 0024 M2 示例条目）。
// 换行分隔的 JSON-RPC 2.0（MCP stdio 传输）：initialize、ping、tools/list、tools/call；通知不回复。
// 工具：current_time（任意时区的当前时间）、format_time（把一个时刻换算到指定时区）、date_diff（两个日期相差的天数）。
// 环境变量 DATETIME_DEFAULT_TZ：不指定时区时用的 IANA 时区名，留空用系统时区。

import { createInterface } from "node:readline";

const SERVER = { name: "primus-datetime", version: "1.0.0" };
const PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const DEFAULT_TZ = process.env.DATETIME_DEFAULT_TZ?.trim() || undefined;

const TOOLS = [
  {
    name: "current_time",
    description: "返回当前时间（ISO 8601 与本地写法）。timezone 为 IANA 时区名，如 Asia/Shanghai。",
    inputSchema: {
      type: "object",
      properties: { timezone: { type: "string", description: "IANA 时区名，可省略" } },
    },
  },
  {
    name: "format_time",
    description: "把一个时刻（ISO 8601 或 Unix 秒）换算成指定时区的本地时间。",
    inputSchema: {
      type: "object",
      properties: {
        time: { type: "string", description: "ISO 8601（带时区偏移）或 Unix 秒" },
        timezone: { type: "string", description: "目标 IANA 时区名，可省略" },
      },
      required: ["time"],
    },
  },
  {
    name: "date_diff",
    description: "计算两个日期（YYYY-MM-DD）相差的天数，end 晚于 start 时为正数。",
    inputSchema: {
      type: "object",
      properties: { start: { type: "string" }, end: { type: "string" } },
      required: ["start", "end"],
    },
  },
];

/** 校验时区名；无效时抛出中文错误 */
function zone(name) {
  const tz = typeof name === "string" && name.trim() ? name.trim() : DEFAULT_TZ;
  try {
    return new Intl.DateTimeFormat("zh-CN", { timeZone: tz }).resolvedOptions().timeZone;
  } catch {
    throw new Error(`无效的时区：${tz}`);
  }
}

/** 某一时刻在时区里的写法 */
function describe(date, tz) {
  const local = new Intl.DateTimeFormat("zh-CN", {
    timeZone: tz,
    dateStyle: "full",
    timeStyle: "long",
  }).format(date);
  return `${local}（${tz}；UTC ${date.toISOString()}）`;
}

/** 解析 ISO 8601 或 Unix 秒 */
function parseTime(value) {
  const text = String(value ?? "").trim();
  const date = /^\d+(\.\d+)?$/.test(text) ? new Date(Number(text) * 1000) : new Date(text);
  if (!text || Number.isNaN(date.getTime())) throw new Error(`无法识别的时间：${text}`);
  return date;
}

/** 两个 YYYY-MM-DD 之间的天数 */
function dateDiff(start, end) {
  const day = (s) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s ?? "").trim());
    const t = m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : Number.NaN;
    if (Number.isNaN(t) || new Date(t).getUTCDate() !== Number(m?.[3]))
      throw new Error(`日期应为 YYYY-MM-DD：${s}`);
    return t;
  };
  return Math.round((day(end) - day(start)) / 86_400_000);
}

function callTool(name, args = {}) {
  switch (name) {
    case "current_time":
      return describe(new Date(), zone(args.timezone));
    case "format_time":
      return describe(parseTime(args.time), zone(args.timezone));
    case "date_diff":
      return `${dateDiff(args.start, args.end)} 天`;
    default:
      throw new Error(`未知工具：${name}`);
  }
}

function handle(msg) {
  const { method, params } = msg;
  switch (method) {
    case "initialize": {
      const asked = params?.protocolVersion;
      return {
        protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
        capabilities: { tools: {} },
        serverInfo: SERVER,
      };
    }
    case "ping":
      return {};
    case "tools/list":
      return { tools: TOOLS };
    case "tools/call":
      try {
        return { content: [{ type: "text", text: callTool(params?.name, params?.arguments) }] };
      } catch (e) {
        return { content: [{ type: "text", text: String(e?.message ?? e) }], isError: true };
      }
    default:
      throw Object.assign(new Error(`不支持的方法：${method}`), { code: -32601 });
  }
}

function send(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "JSON 解析失败" } });
    return;
  }
  if (msg.id === undefined || msg.id === null) return; // 通知
  try {
    send({ jsonrpc: "2.0", id: msg.id, result: handle(msg) });
  } catch (e) {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: e.code ?? -32603, message: e.message } });
  }
});
