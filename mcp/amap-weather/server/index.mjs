#!/usr/bin/env node
// 乾元 Primus 第一方 MCP：高德天气（stdio，零依赖，ADR 0024 M2 示例条目，演示需要用户填写 Key 的环境变量）。
// 换行分隔的 JSON-RPC 2.0（MCP stdio 传输）：initialize、ping、tools/list、tools/call；通知不回复。
// 工具：weather_now（实况天气）、weather_forecast（未来几天预报）。城市可以是名称（先查行政区编码）或 6 位 adcode。
// 环境变量 AMAP_KEY（必填，密钥）：高德开放平台“Web 服务”类型的 Key。没有 Key 时照常启动、列出工具，调用时提示填写。

import { createInterface } from "node:readline";

const SERVER = { name: "primus-amap-weather", version: "1.0.0" };
const PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const API = "https://restapi.amap.com/v3";
const TIMEOUT_MS = 15_000;

const cityParam = {
  type: "object",
  properties: {
    city: { type: "string", description: "城市名（如 杭州、朝阳区）或 6 位行政区编码 adcode" },
  },
  required: ["city"],
};

const TOOLS = [
  {
    name: "weather_now",
    description: "查询城市的实况天气（温度、天气、风向风力、湿度）。",
    inputSchema: cityParam,
  },
  { name: "weather_forecast", description: "查询城市未来几天的天气预报。", inputSchema: cityParam },
];

function key() {
  const k = process.env.AMAP_KEY?.trim();
  if (!k)
    throw new Error("没有填写高德 Web 服务 Key（AMAP_KEY），请在能力中心的 MCP 详情里填写后重试");
  return k;
}

async function get(path, params) {
  const url = new URL(`${API}/${path}`);
  for (const [k, v] of Object.entries({ ...params, key: key(), output: "JSON" }))
    url.searchParams.set(k, v);
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`高德接口返回 HTTP ${res.status}`);
  const data = await res.json();
  if (data.status !== "1")
    throw new Error(`高德接口错误：${data.info ?? "未知"}（${data.infocode ?? "-"}）`);
  return data;
}

/** 城市名 → adcode（已是 6 位数字时原样返回） */
async function adcode(city) {
  const text = String(city ?? "").trim();
  if (!text) throw new Error("请提供城市名或 adcode");
  if (/^\d{6}$/.test(text)) return { adcode: text, name: text };
  const data = await get("config/district", { keywords: text, subdistrict: "0" });
  const hit = data.districts?.[0];
  if (!hit?.adcode) throw new Error(`找不到城市：${text}`);
  return { adcode: hit.adcode, name: hit.name };
}

async function callTool(name, args = {}) {
  if (name !== "weather_now" && name !== "weather_forecast") throw new Error(`未知工具：${name}`);
  const where = await adcode(args.city);
  if (name === "weather_now") {
    const data = await get("weather/weatherInfo", { city: where.adcode, extensions: "base" });
    const w = data.lives?.[0];
    if (!w) throw new Error("没有查到实况天气");
    return `${w.province}${w.city}：${w.weather}，${w.temperature}°C，${w.winddirection}风 ${w.windpower} 级，湿度 ${w.humidity}%（${w.reporttime} 发布）`;
  }
  const data = await get("weather/weatherInfo", { city: where.adcode, extensions: "all" });
  const f = data.forecasts?.[0];
  if (!f?.casts?.length) throw new Error("没有查到天气预报");
  const lines = f.casts.map(
    (c) =>
      `${c.date}（周${"日一二三四五六日"[Number(c.week) % 7]}）：白天${c.dayweather} ${c.daytemp}°C，夜间${c.nightweather} ${c.nighttemp}°C`,
  );
  return [`${f.province}${f.city} 天气预报（${f.reporttime} 发布）`, ...lines].join("\n");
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
      return callTool(params?.name, params?.arguments).then(
        (text) => ({ content: [{ type: "text", text }] }),
        (e) => ({ content: [{ type: "text", text: String(e?.message ?? e) }], isError: true }),
      );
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
  Promise.resolve()
    .then(() => handle(msg))
    .then(
      (result) => send({ jsonrpc: "2.0", id: msg.id, result }),
      (e) =>
        send({ jsonrpc: "2.0", id: msg.id, error: { code: e.code ?? -32603, message: e.message } }),
    );
});
