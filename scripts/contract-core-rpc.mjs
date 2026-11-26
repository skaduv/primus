#!/usr/bin/env node
// Agent Core RPC 契约测试（技术方案第 23 章测试分层：Node 脚本 + 真实 Core 构建产物 + Faux provider）。
// 对锁定版本的 Core 逐条验证桌面端依赖的 RPC 命令与事件；升级 Core 前后都要跑（PATCHES.md 升级流程）。
//
//   node scripts/contract-core-rpc.mjs                 跑 agent-core 构建目录里的 rpc-entry.js（当前 node）
//   node scripts/contract-core-rpc.mjs --dist          跑组装好的 dist/agent-core（第 3.2 节安装布局）
//   node scripts/contract-core-rpc.mjs --entry <js> [--node <exe>]   指定入口与运行时（同 smoke-core-rpc.mjs）
//   node scripts/contract-core-rpc.mjs --case prompt   只跑一条用例（可重复）
//
// stream 用例把真实 Core 的记录交给桌面端会话 store（apps/desktop/src/stores/session-store.ts）重建，
// 验收第 7.4 节：流式重建出的消息与 message_end 的最终消息一致，agent_settled 才解锁输入。
//
// 每条用例单独起一个 Core 进程与一个 Faux 模型服务（core-contract/faux-model.mjs），配置与会话目录在临时目录，
// --offline 运行；模型请求只发到 127.0.0.1 上的 Faux 服务。
// 记录类型对照 packages/protocol（Node 24 直接加载其 .ts 源码，类型注解在加载时擦除）。
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import {
  ASSISTANT_MESSAGE_EVENT_TYPES,
  SESSION_EVENT_TYPES,
} from "../packages/protocol/src/events.ts";
import { archivePathOk, buildMarket } from "./build-market.mjs";
import { CoreProcess } from "./core-contract/core-process.mjs";
import {
  FAUX_MODEL,
  FAUX_PROVIDER,
  fauxModelsJson,
  lastUserText,
  startFauxModel,
} from "./core-contract/faux-model.mjs";
import { listZipEntries, readZipEntry } from "./core-dist.mjs";
import { CoreTargetError, coreEnv, prepareCoreTarget, repoRoot } from "./core-target.mjs";
import { pluginCommand, pluginFiles, pluginName } from "./fixtures/market-plugin.mjs";

// 桌面端会话 store：apps/desktop 不是 ESM 包（无 "type": "module"，Next.js 配置按 CommonJS 约定），
// Node 加载其 .ts 源码时会按 ES 模块重新解析并告警 MODULE_TYPELESS_PACKAGE_JSON；这条告警与契约无关，只滤掉它
const emitWarning = process.emitWarning;
process.emitWarning = (warning, ...rest) => {
  const code = typeof rest[0] === "object" ? rest[0]?.code : rest[1];
  if (code !== "MODULE_TYPELESS_PACKAGE_JSON") emitWarning.call(process, warning, ...rest);
};
const { applyChunks, initialSessionState } = await import(
  "../apps/desktop/src/stores/session-store.ts"
);
process.emitWarning = emitWarning;

const { values: args } = parseArgs({
  options: {
    dist: { type: "boolean", default: false },
    entry: { type: "string" },
    node: { type: "string" },
    case: { type: "string", multiple: true },
  },
});

// RPC 模式下 stdout 上除会话事件与 response 外还可能出现的记录（rpc.md「Protocol records」）
const OTHER_RECORD_TYPES = new Set(["response", "extension_ui_request", "extension_error"]);
const KNOWN_RECORD_TYPES = new Set([...SESSION_EVENT_TYPES, ...OTHER_RECORD_TYPES]);
const KNOWN_DELTA_TYPES = new Set(ASSISTANT_MESSAGE_EVENT_TYPES);

class ContractError extends Error {}

function check(condition, message) {
  if (!condition) throw new ContractError(message);
}

const json = (value) => JSON.stringify(value);

/** 停止生效时限（技术方案第 16.5 节） */
const STOP_LATENCY_MS = 1000;

/** 助手消息的全部文本块 */
function textOf(message) {
  if (!Array.isArray(message?.content)) return "";
  return message.content
    .filter((b) => b?.type === "text")
    .map((b) => b.text)
    .join("");
}

/** 发给模型的一条消息的文本（content 可能是字符串或内容块数组） */
function requestText(message) {
  return typeof message?.content === "string" ? message.content : textOf(message);
}

/** Core 只应向模型端点发 Messages 请求 */
function checkFauxRequests(faux) {
  check(
    faux.unexpected.length === 0,
    `Core 向模型端点发出了意外请求：${faux.unexpected.join("、")}`,
  );
}

/** stdout 只有协议记录：不得出现非 JSON 行或不以 LF 结尾的残余 */
function checkNoInvalidLines(core) {
  check(core.invalidLines.length === 0, `stdout 出现非 JSON 行：${json(core.invalidLines[0])}`);
}

/**
 * 从 fromIndex 起检查记录类型都在协议定义之内，message_update 的增量类型也在定义之内；
 * text_delta 须带非负整数 contentIndex 与字符串 delta（桌面端流式重建按 contentIndex 定位文本块，缺失或为负即丢弃增量）
 */
function checkKnownRecords(core, fromIndex = 0) {
  checkNoInvalidLines(core);
  for (const record of core.records.slice(fromIndex)) {
    check(
      KNOWN_RECORD_TYPES.has(record.type),
      `协议未定义的记录类型 ${record.type}：${json(record)}`,
    );
    if (record.type === "message_update") {
      const t = record.assistantMessageEvent?.type;
      check(KNOWN_DELTA_TYPES.has(t), `协议未定义的 message_update 增量类型 ${t}`);
      if (t === "text_delta") {
        const e = record.assistantMessageEvent;
        check(
          Number.isInteger(e.contentIndex) && e.contentIndex >= 0 && typeof e.delta === "string",
          `text_delta 的 contentIndex 或 delta 不合法：${json(record)}`,
        );
      }
    }
  }
}

/** 本轮（fromIndex 之后）助手消息的 message_end */
function assistantEnd(core, fromIndex) {
  return core.records
    .slice(fromIndex)
    .find((r) => r.type === "message_end" && r.message?.role === "assistant");
}

/**
 * 本轮所有 text_delta 增量依次拼接的文本。
 * Faux 回复只有索引 0 的一个文本块，所以每个增量的 contentIndex 都须为 0
 * （桌面端按 contentIndex 把增量写入对应文本块，索引偏移不会让拼接结果出错，须单独断言）。
 */
function streamedText(core, fromIndex) {
  const deltas = core.records
    .slice(fromIndex)
    .filter((r) => r.type === "message_update" && r.assistantMessageEvent?.type === "text_delta")
    .map((r) => r.assistantMessageEvent);
  check(
    deltas.every((e) => e.contentIndex === 0),
    `text_delta 的 contentIndex 应全部为 0：${json(deltas.map((e) => e.contentIndex))}`,
  );
  return deltas.map((e) => e.delta).join("");
}

/** 记录在 fromIndex 之后首次出现的位置（未出现为 -1） */
function indexOfType(core, type, fromIndex) {
  const i = core.records.slice(fromIndex).findIndex((r) => r.type === type);
  return i === -1 ? -1 : fromIndex + i;
}

async function expectIdleState(core, expected) {
  const state = await core.request({ type: "get_state" });
  check(state.success === true, `get_state 失败：${json(state)}`);
  check(state.data?.isStreaming === false, `会话应已空闲：${json(state.data)}`);
  if (expected.messageCount !== undefined)
    check(
      state.data.messageCount === expected.messageCount,
      `messageCount 应为 ${expected.messageCount}，实际 ${state.data.messageCount}`,
    );
  return state;
}

// ---------- 流式重建（第 7.4 节） ----------

/** 内容块中流式重建关心的部分：签名等只在 message_end 里出现的供应商字段不比较 */
function blockSummary(block) {
  switch (block?.type) {
    case "text":
      return { type: "text", text: block.text };
    case "thinking":
      return { type: "thinking", thinking: block.thinking };
    case "toolCall":
      return { type: "toolCall", id: block.id, name: block.name, arguments: block.arguments };
    default:
      return block;
  }
}
/** 消息内容的摘要；用户消息的 content 可能是字符串，原样比较 */
const contentSummary = (message) =>
  Array.isArray(message?.content) ? message.content.map(blockSummary) : message?.content;

/**
 * Core 层的流式不变量：每条助手消息的每个内容块，增量依次拼接 = *_end 的完整内容 = message_end 中的该块。
 * 返回检查过的助手消息数
 */
function checkStreamInvariants(core, fromIndex) {
  let open; // 当前消息：{ blocks: Map<index, { kind, text }>, ends: Map<index, content> }
  let checked = 0;
  for (const r of core.records.slice(fromIndex)) {
    if (r.type === "message_start" && r.message?.role === "assistant") {
      open = { blocks: new Map(), ends: new Map() };
    } else if (r.type === "message_update" && open) {
      const e = r.assistantMessageEvent;
      const i = e.contentIndex;
      if (/_start$/.test(e.type)) {
        check(!open.blocks.has(i), `contentIndex ${i} 重复 start：${json(e)}`);
        open.blocks.set(i, { kind: e.type.replace("_start", ""), text: "" });
      } else if (/_delta$/.test(e.type)) {
        const b = open.blocks.get(i);
        check(b && `${b.kind}_delta` === e.type, `增量没有对应的 start：${json(e)}`);
        check(!open.ends.has(i), `块 ${i} 已 end 后仍有增量：${json(e)}`);
        b.text += e.delta;
      } else if (/_end$/.test(e.type)) {
        const b = open.blocks.get(i);
        check(b && `${b.kind}_end` === e.type, `end 没有对应的 start：${json(e)}`);
        if (e.type === "toolcall_end") {
          check(
            json(JSON.parse(b.text)) === json(e.toolCall.arguments),
            `toolcall_delta 拼接的参数与 toolcall_end 不符：${json(b.text)} / ${json(e.toolCall.arguments)}`,
          );
          open.ends.set(i, blockSummary(e.toolCall));
        } else {
          check(
            b.text === e.content,
            `${b.kind}_delta 拼接结果与 *_end 不符：${json(b.text)} / ${json(e.content)}`,
          );
          open.ends.set(
            i,
            blockSummary(
              b.kind === "text"
                ? { type: "text", text: e.content }
                : { type: "thinking", thinking: e.content },
            ),
          );
        }
      }
    } else if (r.type === "message_end" && r.message?.role === "assistant" && open) {
      const final = contentSummary(r.message);
      check(
        open.ends.size === final.length,
        `message_end 有 ${final.length} 个块，流中 end 了 ${open.ends.size} 个`,
      );
      for (const [i, block] of open.ends)
        check(
          json(block) === json(final[i]),
          `块 ${i} 的 *_end 与 message_end 不符：${json(block)} / ${json(final[i])}`,
        );
      open = undefined;
      checked++;
    }
  }
  return checked;
}

/**
 * 把真实 Core 的记录按不同批次大小交给桌面端会话 store（每批一次 applyChunks，同 16ms 合批），检查：
 * 每条 message_end 到达前，store 中流式重建的消息内容与最终消息一致；agent_start 到 agent_settled 之间锁定输入，
 * agent_end 之后不解锁；全部应用后 store 的消息（system 除外）与 get_messages 一致。
 */
function checkStoreReplay(records, history) {
  for (const size of [1, 3, 16, records.length]) {
    let state = initialSessionState;
    let settled = true;
    let batch = [];
    const flush = () => {
      if (batch.length) state = applyChunks(state, [{ records: batch, gap: false }]);
      batch = [];
    };
    for (const r of records) {
      if (r.type === "message_end") {
        // 在 message_end 之前切开批次，取此刻 store 里流式重建的结果
        flush();
        check(state.streamingMessage, `批次 ${size}：message_end 前 store 应处于流式输出中`);
        const streamed = state.messages.at(-1);
        check(
          json(contentSummary(streamed)) === json(contentSummary(r.message)),
          `批次 ${size}：流式重建的消息与 message_end 不符：${json(contentSummary(streamed))} / ${json(contentSummary(r.message))}`,
        );
      }
      if (r.type === "agent_start") settled = false;
      if (r.type === "agent_settled") settled = true;
      batch.push(r);
      if (batch.length >= size || r.type === "agent_end" || r.type === "agent_settled") {
        flush();
        check(state.running === !settled, `批次 ${size}：${r.type} 之后 running 应为 ${!settled}`);
      }
    }
    flush();
    check(!state.running && !state.streamingMessage, `批次 ${size}：本轮结束后应解锁且无流式消息`);
    // system 消息不比较：事件流与 get_messages 中的 system 消息各自生成（时间戳、toolsAdded 等字段不同）
    const timeline = state.messages.filter((m) => m.role !== "system");
    check(
      json(timeline) === json(history),
      `批次 ${size}：store 重建的消息与 get_messages 不一致：${json(timeline)} / ${json(history)}`,
    );
  }
}

// ---------- 用例 ----------

/** 薄壳为新会话预先指定的会话 ID（`--session-id`），重启时用同一 ID 恢复 */
const RESUME_SESSION_ID = "primus-contract-resume";

/** 个别用例的额外启动参数 */
const CASE_ARGS = { resume: ["--session-id", RESUME_SESSION_ID] };

/** 第一方扩展 primus-bundle.js：dist 布局在入口旁的 extensions/，否则用 pnpm build:extensions 的产物 */
function findBundle() {
  const candidates = [
    join(dirname(target.entry), "extensions", "primus-bundle.js"),
    join(repoRoot, "dist", "agent-core", "extensions", "primus-bundle.js"),
  ];
  return candidates.find((p) => existsSync(p));
}
function bundlePath() {
  const found = findBundle();
  if (!found) throw new ContractError("未找到 primus-bundle.js，请先运行 pnpm build:extensions");
  return found;
}
/** 依赖第一方扩展产物的用例：默认全量运行时产物缺失则跳过（只跑过 build:core 的流程），用 --case 点名时缺失即失败 */
const NEEDS_BUNDLE = new Set(["subagent", "subagent_write", "checkpoint"]);

/** 用例的额外启动参数；subagent、checkpoint 用例加载第一方扩展 */
const caseArgs = (name) =>
  NEEDS_BUNDLE.has(name) ? ["-e", bundlePath()] : (CASE_ARGS[name] ?? []);

const pluginSettings = (coreDir, enabled) =>
  writeFileSync(
    join(coreDir, "settings.json"),
    JSON.stringify({ packages: enabled ? [`../plugins/${pluginName}`] : [] }),
  );

function stageMarketPlugin(sandbox, coreDir) {
  const source = join(sandbox, "catalog");
  for (const [file, text] of Object.entries(pluginFiles)) {
    const path = join(source, "plugins", pluginName, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  const result = buildMarket({ root: source, generatedAt: 1 });
  const archive = result.files.find((f) => f.name === `plugin-${pluginName}-1.0.0.zip`)?.data;
  check(archive, "市场生成器未生成插件包");
  for (const entry of listZipEntries(archive)) {
    check(archivePathOk(entry.name), `插件包路径不安全：${entry.name}`);
    const path = join(sandbox, "plugins", pluginName, entry.name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, readZipEntry(archive, entry));
  }
  pluginSettings(coreDir, true);
}

const cases = {
  /** 市场插件：实际打包后的扩展由 Core 加载；从 packages 移除后，新 Core 不再注册它。 */
  async market_plugin({ core, coreDir, startCore }) {
    const commands = async (process) => {
      const r = await process.request({ type: "get_commands" });
      check(r.success && Array.isArray(r.data?.commands), `get_commands 失败：${json(r)}`);
      check(!process.records.some((r) => r.type === "extension_error"), "插件扩展报错");
      return r.data.commands;
    };
    check(
      (await commands(core)).some((c) => c.name === pluginCommand && c.source === "extension"),
      "Core 没有加载市场插件命令",
    );
    pluginSettings(coreDir, false);
    const next = startCore();
    try {
      check(
        !(await commands(next)).some((c) => c.name === pluginCommand),
        "停用后新 Core 仍加载了插件",
      );
    } finally {
      const code = await next.stop();
      check(code === 0, `停用插件后 Core 退出码：${code}`);
    }
  },
  /** get_state：新会话的状态快照，模型为 Faux，未在运行 */
  async get_state({ core }) {
    const r = await core.request({ type: "get_state" });
    check(r.command === "get_state" && r.success === true, `get_state 响应异常：${json(r)}`);
    const d = r.data ?? {};
    check(typeof d.sessionId === "string" && d.sessionId !== "", `缺少 sessionId：${json(d)}`);
    check(
      d.model?.provider === FAUX_PROVIDER && d.model?.id === FAUX_MODEL,
      `当前模型应为 ${FAUX_PROVIDER}/${FAUX_MODEL}：${json(d.model)}`,
    );
    check(
      d.model?.api === "anthropic-messages",
      `模型 api 应为 anthropic-messages：${d.model?.api}`,
    );
    check(d.isStreaming === false && d.isCompacting === false, `新会话不应在运行：${json(d)}`);
    check(d.messageCount === 0 && d.pendingMessageCount === 0, `新会话应无消息：${json(d)}`);
    for (const key of ["thinkingLevel", "steeringMode", "followUpMode"])
      check(typeof d[key] === "string", `${key} 应为字符串：${json(d[key])}`);
    check(typeof d.autoCompactionEnabled === "boolean", "autoCompactionEnabled 应为布尔值");
    checkKnownRecords(core);
  },

  /** prompt：受理即回 response（disposition started），随后流式事件，agent_settled 结束本轮 */
  async prompt({ core, faux }) {
    // 增量里放 U+2028：Core 输出与本脚本分帧都不能把它当换行
    const chunks = ["你好，", "我是 Faux", "\u2028契约测试。"];
    const expected = chunks.join("");
    faux.enqueue({ chunks });

    const from = core.records.length;
    const r = await core.request({ type: "prompt", message: "你好" });
    check(r.command === "prompt" && r.success === true, `prompt 响应异常：${json(r)}`);
    check(r.data?.disposition === "started", `disposition 应为 started：${json(r.data)}`);

    const settled = await core.waitFor((x) => x.type === "agent_settled", {
      label: "agent_settled",
      fromIndex: from,
    });
    check(settled.aborted === false, `正常结束的一轮 aborted 应为 false：${json(settled)}`);

    const start = indexOfType(core, "agent_start", from);
    const end = indexOfType(core, "agent_end", from);
    const settledAt = indexOfType(core, "agent_settled", from);
    check(
      start !== -1 && end > start && settledAt > end,
      "事件顺序应为 agent_start → agent_end → agent_settled",
    );
    // prompt 受理即回 response，不等本轮结束（waitFor 会找到已到达的 agent_settled，所以要单独查顺序）
    check(core.records.indexOf(r) < settledAt, "prompt 的 response 应先于 agent_settled 到达");

    check(
      streamedText(core, from) === expected,
      `text_delta 拼接结果不符：${json(streamedText(core, from))}`,
    );
    const done = assistantEnd(core, from);
    check(done, "缺少助手消息的 message_end");
    check(textOf(done.message) === expected, `message_end 文本不符：${json(textOf(done.message))}`);
    check(done.message.stopReason === "stop", `stopReason 应为 stop：${done.message.stopReason}`);
    check(
      done.message.provider === FAUX_PROVIDER && done.message.model === FAUX_MODEL,
      "助手消息的供应商与模型不符",
    );

    const request = faux.requests.find((q) => lastUserText(q.body) === "你好");
    check(
      request,
      `Faux 模型服务未收到含用户消息的请求：${json(faux.requests.map((q) => q.path))}`,
    );
    check(
      request.body.model === FAUX_MODEL && request.body.stream === true,
      "模型请求应为流式且指定 Faux 模型",
    );

    const messages = await core.request({ type: "get_messages" });
    check(messages.success === true, `get_messages 失败：${json(messages)}`);
    const list = messages.data?.messages ?? [];
    // 锁定版本的 Core：新会话历史以一条 system 消息开头，随后恰好是本轮一条用户消息、一条助手消息
    const roles = list.map((m) => m.role);
    check(
      json(roles) === json(["system", "user", "assistant"]),
      `get_messages 应恰好为 system → user → assistant 三条：${json(roles)}`,
    );
    const [, user, assistant] = list;
    check(
      lastUserText({ messages: [user] }) === "你好" && textOf(assistant) === expected,
      `get_messages 应包含本轮问答：${json(list)}`,
    );

    await expectIdleState(core, { messageCount: list.length });
    checkFauxRequests(faux);
    checkKnownRecords(core);
  },

  /** multiturn：同一会话连续两轮，第二轮请求带上第一轮的问答，历史按轮次排列 */
  async multiturn({ core, faux }) {
    const turns = [
      { ask: "第一问", reply: "第一答。" },
      { ask: "第二问", reply: "第二答。" },
    ];
    for (const { ask, reply } of turns) {
      faux.enqueue({ chunks: [reply] });
      const from = core.records.length;
      const r = await core.request({ type: "prompt", message: ask });
      check(r.success === true && r.data?.disposition === "started", `prompt 响应异常：${json(r)}`);
      const settled = await core.waitFor((x) => x.type === "agent_settled", {
        label: `「${ask}」的 agent_settled`,
        fromIndex: from,
      });
      check(settled.aborted === false, `正常结束的一轮 aborted 应为 false：${json(settled)}`);
      const done = assistantEnd(core, from);
      check(done && textOf(done.message) === reply, `「${ask}」的回复不符：${json(done?.message)}`);
    }

    // 第二轮发给模型的上下文：第一轮的问答在前，本轮问题在最后
    const second = faux.requests.find((q) => lastUserText(q.body) === "第二问");
    check(second, "Faux 模型服务未收到第二轮请求");
    const sent = second.body.messages.map((m) => [m.role, requestText(m)]);
    check(
      json(sent) ===
        json([
          ["user", "第一问"],
          ["assistant", "第一答。"],
          ["user", "第二问"],
        ]),
      `第二轮请求的上下文应为第一轮问答 + 本轮问题：${json(sent)}`,
    );

    const messages = await core.request({ type: "get_messages" });
    check(messages.success === true, `get_messages 失败：${json(messages)}`);
    const history = messages.data.messages
      .filter((m) => m.role !== "system")
      .map((m) => [m.role, requestText(m)]);
    check(
      json(history) ===
        json([
          ["user", "第一问"],
          ["assistant", "第一答。"],
          ["user", "第二问"],
          ["assistant", "第二答。"],
        ]),
      `get_messages 应按轮次排列两轮问答：${json(history)}`,
    );

    await expectIdleState(core, { messageCount: messages.data.messages.length });
    checkFauxRequests(faux);
    checkKnownRecords(core);
  },

  /**
   * resume：模拟薄壳的 core_restart。新会话以 --session-id 启动，一轮之后结束进程，
   * 用同一 ID 重新拉起：历史从会话文件恢复，下一轮的模型上下文仍含重启前的问答。
   * 第二轮之后不关 stdin、直接强制结束（同薄壳 stop_for_restart），再次打开：两轮都已落盘，
   * 第三轮的模型上下文含前两轮
   */
  async resume({ core, faux, startCore }) {
    faux.enqueue({ chunks: ["记住了。"] });
    const from = core.records.length;
    const r = await core.request({ type: "prompt", message: "记住：乾元" });
    check(r.success === true, `prompt 响应异常：${json(r)}`);
    await core.waitFor((x) => x.type === "agent_settled", {
      label: "agent_settled",
      fromIndex: from,
    });
    const state = await core.request({ type: "get_state" });
    check(
      state.data?.sessionId === RESUME_SESSION_ID,
      `会话 ID 应为 --session-id 指定的 ${RESUME_SESSION_ID}：${json(state.data?.sessionId)}`,
    );
    const code = await core.stop();
    check(code === 0, `关闭 stdin 后 Core 应以 0 退出，实际 ${code}`);

    const resumed = startCore(["--session-id", RESUME_SESSION_ID]);
    try {
      const messages = await resumed.request({ type: "get_messages" });
      check(messages.success === true, `get_messages 失败：${json(messages)}`);
      const history = messages.data.messages
        .filter((m) => m.role !== "system")
        .map((m) => [m.role, requestText(m)]);
      check(
        json(history) ===
          json([
            ["user", "记住：乾元"],
            ["assistant", "记住了。"],
          ]),
        `重启后 get_messages 应恢复重启前的问答：${json(history)}`,
      );

      faux.enqueue({ chunks: ["是乾元。"] });
      const next = resumed.records.length;
      const p = await resumed.request({ type: "prompt", message: "刚才记的是什么？" });
      check(p.success === true, `重启后 prompt 响应异常：${json(p)}`);
      await resumed.waitFor((x) => x.type === "agent_settled", {
        label: "重启后的 agent_settled",
        fromIndex: next,
      });
      const done = assistantEnd(resumed, next);
      check(
        done && textOf(done.message) === "是乾元。",
        `重启后的助手回复应为「是乾元。」：${json(done && textOf(done.message))}`,
      );
      const request = faux.requests.find((q) => lastUserText(q.body) === "刚才记的是什么？");
      check(request, "Faux 模型服务未收到重启后的请求");
      const sent = request.body.messages.map((m) => [m.role, requestText(m)]);
      check(
        json(sent) ===
          json([
            ["user", "记住：乾元"],
            ["assistant", "记住了。"],
            ["user", "刚才记的是什么？"],
          ]),
        `重启后的模型上下文应含重启前的问答：${json(sent)}`,
      );
      checkKnownRecords(resumed);
    } catch (err) {
      console.error(`--- 重启后的 Core stderr ---\n${resumed.stderr}`);
      throw err;
    } finally {
      // 不走有序退出：每轮结束即落盘的 Core 才经得起强制结束
      await resumed.kill();
    }

    // 再次用同一 ID 打开：强制结束前的一轮也已写入会话文件
    const reopened = startCore(["--session-id", RESUME_SESSION_ID]);
    try {
      const messages = await reopened.request({ type: "get_messages" });
      check(messages.success === true, `再次打开后 get_messages 失败：${json(messages)}`);
      const history = messages.data.messages
        .filter((m) => m.role !== "system")
        .map((m) => [m.role, requestText(m)]);
      check(
        json(history) ===
          json([
            ["user", "记住：乾元"],
            ["assistant", "记住了。"],
            ["user", "刚才记的是什么？"],
            ["assistant", "是乾元。"],
          ]),
        `再次打开后历史应含两轮问答：${json(history)}`,
      );

      faux.enqueue({ chunks: ["第三答。"] });
      const next = reopened.records.length;
      const p = await reopened.request({ type: "prompt", message: "第三问" });
      check(p.success === true, `再次打开后 prompt 响应异常：${json(p)}`);
      const settled = await reopened.waitFor((x) => x.type === "agent_settled", {
        label: "再次打开后的 agent_settled",
        fromIndex: next,
      });
      const done = assistantEnd(reopened, next);
      check(
        done && textOf(done.message) === "第三答。",
        `再次打开后的第三轮助手回复应为「第三答。」：${json(done && textOf(done.message))}`,
      );
      check(
        done?.message.stopReason === "stop",
        `再次打开后的第三轮 stopReason 应为 stop：${json(done?.message.stopReason)}`,
      );
      check(
        settled.aborted === false,
        `再次打开后的第三轮应正常结束，aborted 应为 false：${json(settled)}`,
      );
      const request = faux.requests.find((q) => lastUserText(q.body) === "第三问");
      check(request, "Faux 模型服务未收到再次打开后的请求");
      const sent = request.body.messages.map((m) => [m.role, requestText(m)]);
      check(
        json(sent) ===
          json([
            ["user", "记住：乾元"],
            ["assistant", "记住了。"],
            ["user", "刚才记的是什么？"],
            ["assistant", "是乾元。"],
            ["user", "第三问"],
          ]),
        `再次打开后的模型上下文应含两轮问答：${json(sent)}`,
      );
      checkKnownRecords(reopened);
    } finally {
      const reopenedCode = await reopened.stop();
      check(reopenedCode === 0, `再次打开的 Core 关闭 stdin 应以 0 退出，实际 ${reopenedCode}`);
    }
    checkFauxRequests(faux);
  },

  /** abort：运行中中止，等会话空闲后才回 response；助手消息 stopReason 为 aborted，供应商请求被取消 */
  async abort({ core, faux }) {
    const chunks = Array.from({ length: 200 }, (_, i) => `第${i}段。`);
    faux.enqueue({ chunks, delayMs: 50 }); // 约 10 秒，足够在中途中止

    const from = core.records.length;
    const r = await core.request({ type: "prompt", message: "请慢慢说" });
    check(r.success === true && r.data?.disposition === "started", `prompt 响应异常：${json(r)}`);
    await core.waitFor(
      (x) => x.type === "message_update" && x.assistantMessageEvent?.type === "text_delta",
      { label: "第一个 text_delta", fromIndex: from },
    );

    // 停止生效 < 1 秒（第 16.5 节）：abort 的 response 在会话空闲后才回，往返时间即停止生效的时间
    const abortSent = performance.now();
    const a = await core.request({ type: "abort" });
    const stopElapsed = performance.now() - abortSent;
    check(a.command === "abort" && a.success === true, `abort 响应异常：${json(a)}`);
    check(
      stopElapsed < STOP_LATENCY_MS,
      `停止应在 ${STOP_LATENCY_MS}ms 内生效，实际 ${Math.round(stopElapsed)}ms`,
    );
    // abort 等会话空闲后才响应：此时本轮的助手消息已经结束
    const abortAt = core.records.indexOf(a);
    const done = assistantEnd(core, from);
    check(
      done && core.records.indexOf(done) < abortAt,
      "abort 的 response 应在助手消息 message_end 之后",
    );
    check(
      done.message.stopReason === "aborted",
      `stopReason 应为 aborted：${done.message.stopReason}`,
    );
    const partial = streamedText(core, from);
    check(
      partial.length > 0 && partial.length < chunks.join("").length,
      "中止后的文本应只有部分内容",
    );

    const settled = await core.waitFor((x) => x.type === "agent_settled", {
      label: "agent_settled",
      fromIndex: from,
    });
    check(settled.aborted === true, `中止的一轮 aborted 应为 true：${json(settled)}`);
    // 会话空闲（agent_settled）之后才回 abort 的 response
    check(
      core.records.indexOf(settled) < abortAt,
      "abort 的 response 应在 agent_settled 之后（会话空闲后才响应）",
    );

    // 供应商请求应被取消（连接断开），而不是读完整个流
    const request = faux.requests.find((q) => lastUserText(q.body) === "请慢慢说");
    check(request, "Faux 模型服务未收到本轮请求");
    for (let i = 0; i < 20 && !request.clientAborted; i++)
      await new Promise((res) => setTimeout(res, 100));
    check(request.clientAborted && !request.completed, "中止后模型请求应被断开");

    await expectIdleState(core, {});
    checkFauxRequests(faux);
    checkKnownRecords(core);
  },
  /**
   * stream：一轮含思考、文本、工具调用（读文件）与第二次模型回复的运行；验证 Core 的流式不变量，
   * 并用桌面端会话 store 重建，流式结果须与最终消息一致（第 7.4 节，第 4 周验收：假模型流式输出与最终消息一致）
   */
  async stream({ core, faux, workDir }) {
    writeFileSync(join(workDir, "hello.txt"), "乾元\n");
    faux.enqueue({
      blocks: [
        { type: "thinking", chunks: ["先读", "一下\u2028文件。"], signature: "faux-sig" },
        { type: "text", chunks: ["我来", "读取 ", "hello.txt。"] },
        {
          type: "tool_use",
          id: "toolu_faux_1",
          name: "read",
          chunks: ['{"pa', 'th":"hel', 'lo.txt"}'],
        },
      ],
    });
    faux.enqueue({ chunks: ["文件内容是", "「乾元」", "。"] });

    const from = core.records.length;
    const r = await core.request({ type: "prompt", message: "读一下 hello.txt" });
    check(r.success === true && r.data?.disposition === "started", `prompt 响应异常：${json(r)}`);
    await core.waitFor((x) => x.type === "agent_settled", {
      label: "agent_settled",
      fromIndex: from,
    });

    const ends = core.records
      .slice(from)
      .filter((x) => x.type === "message_end" && x.message?.role === "assistant");
    check(ends.length === 2, `本轮应有两条助手消息（工具调用与最终回答）：${ends.length}`);
    check(
      json(contentSummary(ends[0].message).map((b) => b.type)) ===
        json(["thinking", "text", "toolCall"]),
      `第一条助手消息应为思考、文本、工具调用：${json(contentSummary(ends[0].message))}`,
    );
    check(
      json(contentSummary(ends[0].message)[0]) ===
        json({ type: "thinking", thinking: "先读一下\u2028文件。" }),
      `第一条助手消息的思考内容不符：${json(contentSummary(ends[0].message)[0])}`,
    );
    check(
      ends[0].message.stopReason === "toolUse",
      `第一条 stopReason 应为 toolUse：${ends[0].message.stopReason}`,
    );
    // 工具执行与 follow-up 都按 toolu_faux_1 定位，所以要确认助手消息里的 toolCall 就是这个 id
    const toolCall = contentSummary(ends[0].message).find((b) => b.type === "toolCall");
    check(
      toolCall?.id === "toolu_faux_1",
      `第一条助手消息的 toolCall id 应为 toolu_faux_1：${json(toolCall)}`,
    );
    check(
      textOf(ends[1].message) === "文件内容是「乾元」。",
      `最终回答不符：${json(textOf(ends[1].message))}`,
    );
    const toolEnd = core.records
      .slice(from)
      .find((x) => x.type === "tool_execution_end" && x.toolCallId === "toolu_faux_1");
    check(toolEnd && toolEnd.isError === false, `read 工具应执行成功：${json(toolEnd)}`);
    // 工具确实读到了完整文件（含末尾换行），且原样作为 tool_result 发回了模型
    const fileText = "乾元\n";
    check(
      json(toolEnd.result?.content) === json([{ type: "text", text: fileText }]),
      `read 工具结果应为完整文件内容：${json(toolEnd.result)}`,
    );
    // tool_result 只能出现在 user 消息里：Faux 不读请求体，放错角色也不会改变回复，须在此断言
    const toolResultsByRole = faux.requests.flatMap((q) =>
      (q.body?.messages ?? []).flatMap((m) =>
        Array.isArray(m.content)
          ? m.content.filter((c) => c.type === "tool_result").map((c) => ({ role: m.role, c }))
          : [],
      ),
    );
    check(
      toolResultsByRole.every((x) => x.role === "user"),
      `tool_result 只应出现在 user 消息中：${json(toolResultsByRole)}`,
    );
    const toolResults = toolResultsByRole.filter((x) => x.role === "user").map((x) => x.c);
    check(
      toolResults.length === 1 &&
        toolResults[0].tool_use_id === "toolu_faux_1" &&
        toolResults[0].is_error === false &&
        toolResults[0].content === fileText,
      `第二次模型请求应带上 tool_use_id 为 toolu_faux_1、内容为完整文件的 tool_result：${json(toolResults)}`,
    );

    check(checkStreamInvariants(core, from) === 2, "应检查到两条助手消息的流式不变量");

    const messages = await core.request({ type: "get_messages" });
    check(messages.success === true, `get_messages 失败：${json(messages)}`);
    const history = messages.data.messages.filter((m) => m.role !== "system");
    checkStoreReplay(
      core.records.slice(from).filter((x) => x.type !== "response"),
      history,
    );

    await expectIdleState(core, {});
    checkFauxRequests(faux);
    checkKnownRecords(core);
  },

  /**
   * subagent（ADR 0025）：主会话调用 subagent 工具 → primus-subagent 拉起真实的 RPC 模式子 Core（同一个 Faux 服务）
   * → 子 Agent 的回答作为工具结果返回主会话；子会话写到 artifacts/subagents/，子进程不带 subagent 等工具、不连 MCP。
   */
  async subagent({ core, faux, coreDir }) {
    const task = "数一下 a.txt 有几行";
    faux.enqueue({
      blocks: [
        { type: "text", chunks: ["交给子 Agent。"] },
        {
          type: "tool_use",
          id: "toolu_sub_1",
          name: "subagent",
          chunks: [json({ task, name: "数行数" })],
        },
      ],
    });
    faux.enqueue({ chunks: ["a.txt 有 3 行"] });
    faux.enqueue({ chunks: ["子 Agent 说有 3 行。"] });

    const from = core.records.length;
    const r = await core.request({ type: "prompt", message: "a.txt 有几行？" });
    check(r.success === true, `prompt 响应异常：${json(r)}`);
    await core.waitFor((x) => x.type === "agent_settled", {
      label: "agent_settled",
      fromIndex: from,
      timeoutMs: 60_000,
    });

    const end = core.records
      .slice(from)
      .find((x) => x.type === "tool_execution_end" && x.toolName === "subagent");
    check(end, "缺少 subagent 的 tool_execution_end");
    check(end.isError === false, `子 Agent 应成功：${json(end.result)}`);
    check(
      textOf(end.result) === "a.txt 有 3 行",
      `工具结果应为子 Agent 的回答：${json(end.result)}`,
    );
    const details = end.result.details;
    check(
      details?.v === 1 && details.status === "done" && details.name === "数行数",
      `details 不符：${json(details)}`,
    );
    check(
      details.model === `${FAUX_PROVIDER}/${FAUX_MODEL}`,
      `子 Agent 应沿用主会话模型：${details.model}`,
    );
    const updates = core.records
      .slice(from)
      .filter((x) => x.type === "tool_execution_update" && x.toolName === "subagent");
    check(updates.length > 0, "子 Agent 运行中应推送 tool_execution_update");

    // 子会话外置到 artifacts/subagents/<父会话>/<toolCallId>.jsonl
    const transcript = details.transcript;
    check(
      typeof transcript === "string" &&
        transcript.startsWith(join(coreDir, "..", "artifacts", "subagents")) &&
        transcript.endsWith("toolu_sub_1.jsonl") &&
        existsSync(transcript),
      `子会话文件不符：${transcript}`,
    );
    check(
      readFileSync(transcript, "utf8").includes("a.txt 有 3 行"),
      "子会话文件应包含子 Agent 的回答",
    );

    // 三次模型请求：主会话 → 子 Agent → 主会话
    check(faux.requests.length === 3, `应有 3 次模型请求，实际 ${faux.requests.length}`);
    const toolNames = (q) => (q.body.tools ?? []).map((t) => t.name);
    const systemText = (q) =>
      typeof q.body.system === "string"
        ? q.body.system
        : (q.body.system ?? []).map((b) => b.text ?? "").join("\n");
    const [parentReq, childReq] = faux.requests;
    check(toolNames(parentReq).includes("subagent"), "主会话应提供 subagent 工具");
    check(lastUserText(childReq.body) === task, "子 Agent 收到的应是任务说明");
    // --offline 下没有联网工具：子 Agent 只有默认的只读工具
    const childTools = toolNames(childReq);
    check(
      json([...childTools].sort()) === json(["find", "grep", "ls", "read"]),
      `子 Agent 的工具应只有 read / grep / find / ls：${json(childTools)}`,
    );
    check(systemText(childReq).includes("# 子 Agent"), "子 Agent 的系统提示词应带子 Agent 说明");
    check(!systemText(childReq).includes("# 进度说明"), "子 Agent 不应加载 narrate 的进度说明");

    await expectIdleState(core, {});
    checkFauxRequests(faux);
    checkKnownRecords(core);
  },

  /**
   * subagent_write（ADR 0025 第 3 期）：申请了 write 的子 Agent 在完全访问下改文件；子进程不注册检查点，
   * 父进程在 subagent 调用前建检查点，这一轮的变更清单里有子 Agent 改的文件，撤销后恢复。没有 git 时只检查写入。
   */
  async subagent_write({ core, faux, workDir }) {
    writeFileSync(join(workDir, "b.txt"), "before\n");
    const prompt = async (message) => {
      const from = core.records.length;
      const r = await core.request({ type: "prompt", message });
      check(r.success === true, `${message} 响应异常：${json(r)}`);
      return from;
    };
    await prompt("/primus-mode full");
    faux.enqueue({
      blocks: [
        {
          type: "tool_use",
          id: "toolu_sub_w",
          name: "subagent",
          chunks: [json({ task: "把 b.txt 改成 after", name: "改文件", tools: ["write"] })],
        },
      ],
    });
    faux.enqueue({
      blocks: [
        {
          type: "tool_use",
          id: "toolu_child_write",
          name: "write",
          chunks: [json({ path: "b.txt", content: "after\n" })],
        },
      ],
    });
    faux.enqueue({ chunks: ["已把 b.txt 改成 after"] });
    faux.enqueue({ chunks: ["子 Agent 改好了。"] });
    const from = await prompt("改 b.txt");
    await core.waitFor((x) => x.type === "agent_settled", {
      label: "agent_settled",
      fromIndex: from,
      timeoutMs: 60_000,
    });
    const end = core.records
      .slice(from)
      .find((x) => x.type === "tool_execution_end" && x.toolName === "subagent");
    check(end?.isError === false, `子 Agent 应成功：${json(end?.result)}`);
    check(
      json(end.result.details.tools) === json(["read", "grep", "find", "ls", "write"]),
      `子 Agent 的工具不符：${json(end.result.details.tools)}`,
    );
    check(readFileSync(join(workDir, "b.txt"), "utf8") === "after\n", "子 Agent 应已写入 b.txt");
    const toolNames = (q) => (q.body.tools ?? []).map((t) => t.name);
    check(toolNames(faux.requests[1]).includes("write"), "子 Agent 应提供 write 工具");

    if (spawnSync("git", ["--version"]).status === 0) {
      const changes = core.records
        .slice(from)
        .filter((x) => x.type === "extension_ui_request" && x.widgetKey === "primus:changes")
        .map((x) => JSON.parse(x.widgetLines[0]).data)
        .at(-1);
      check(
        changes?.files?.some((f) => f.path === "b.txt" && f.status === "modified"),
        `变更清单应包含子 Agent 改的 b.txt：${json(changes)}`,
      );
      await prompt("/primus-revert-file b.txt");
      check(readFileSync(join(workDir, "b.txt"), "utf8") === "before\n", "撤销后应恢复 b.txt");
    }

    await expectIdleState(core, {});
    checkFauxRequests(faux);
    checkKnownRecords(core);
  },

  /**
   * checkpoint（ADR 0026）：write 工具执行前 primus-checkpoint 建检查点（系统 git 影子仓库），一轮结束推送 primus:changes；
   * /primus-change-diff 推送 Diff，/primus-revert-file 把文件恢复到第一次修改之前。没有 git 时跳过。
   */
  async checkpoint({ core, faux, workDir }) {
    if (spawnSync("git", ["--version"]).status !== 0) {
      console.log("  （未找到 git，跳过 checkpoint 用例）");
      return;
    }
    writeFileSync(join(workDir, "a.txt"), "old\n");
    const widgets = (key, from) =>
      core.records
        .slice(from)
        .filter(
          (x) =>
            x.type === "extension_ui_request" && x.method === "setWidget" && x.widgetKey === key,
        )
        .map((x) => (x.widgetLines ? JSON.parse(x.widgetLines[0]).data : undefined));
    const command = async (message) => {
      const from = core.records.length;
      const r = await core.request({ type: "prompt", message });
      check(r.success === true, `${message} 响应异常：${json(r)}`);
      return from;
    };
    // 完全访问：write 不弹确认
    await command("/primus-mode full");

    faux.enqueue({
      blocks: [
        {
          type: "tool_use",
          id: "toolu_write_1",
          name: "write",
          chunks: [json({ path: "a.txt", content: "new\n" })],
        },
      ],
    });
    faux.enqueue({ chunks: ["改好了。"] });
    const from = await command("把 a.txt 改成 new");
    await core.waitFor((x) => x.type === "agent_settled", {
      label: "agent_settled",
      fromIndex: from,
      timeoutMs: 60_000,
    });
    check(readFileSync(join(workDir, "a.txt"), "utf8") === "new\n", "write 应已执行");
    const changes = widgets("primus:changes", from).at(-1);
    check(
      changes?.available === true &&
        json(changes.files) ===
          json([{ path: "a.txt", status: "modified", additions: 1, deletions: 1 }]) &&
        changes.checkpoints.length === 1,
      `primus:changes 不符：${json(changes)}`,
    );

    const diffFrom = await command("/primus-change-diff a.txt");
    const diff = widgets("primus:change-diff", diffFrom).at(-1);
    check(
      diff?.path === "a.txt" && diff.diff.includes("-old") && diff.diff.includes("+new"),
      `primus:change-diff 不符：${json(diff)}`,
    );

    const revertFrom = await command("/primus-revert-file a.txt");
    check(readFileSync(join(workDir, "a.txt"), "utf8") === "old\n", "撤销后应恢复原内容");
    const after = widgets("primus:changes", revertFrom).at(-1);
    check(
      after?.files.length === 0 && after.notice?.type === "info",
      `撤销后的 primus:changes 不符：${json(after)}`,
    );

    await expectIdleState(core, {});
    checkFauxRequests(faux);
    checkKnownRecords(core);
  },
};

// ---------- 运行 ----------

async function runCase(name, target) {
  const sandbox = mkdtempSync(join(tmpdir(), `primus-core-contract-${name}-`));
  let faux;
  let core;
  const started = Date.now();
  try {
    const coreDir = join(sandbox, "core");
    const workDir = join(sandbox, "work");
    mkdirSync(coreDir);
    mkdirSync(workDir);
    faux = await startFauxModel();
    writeFileSync(
      join(coreDir, "models.json"),
      JSON.stringify(fauxModelsJson(faux.baseUrl), null, 2),
    );
    if (name === "market_plugin") stageMarketPlugin(sandbox, coreDir);
    const startCore = (extraArgs = []) =>
      new CoreProcess({
        ...target,
        args: ["--offline", "--provider", FAUX_PROVIDER, "--model", FAUX_MODEL, ...extraArgs],
        cwd: workDir,
        // 本机 Faux 服务不能走代理：CI 或开发机配置的 HTTP(S)_PROXY 会让 127.0.0.1 的请求失败
        env: {
          ...coreEnv({ home: sandbox, coreDir }),
          NO_PROXY: "127.0.0.1,localhost",
          no_proxy: "127.0.0.1,localhost",
        },
      });
    core = startCore(caseArgs(name));
    await cases[name]({ core, faux, coreDir, workDir, startCore });
    // 有序退出：关闭 stdin 后 Core 应以 0 退出；stdout 须读完（否则残余未计入，检查不完整），
    // 关闭阶段到达的记录同样要符合协议，且不得有非法行（含不以 LF 结尾的残余）
    const code = await core.stop();
    check(
      code === 0,
      `关闭 stdin 后 Core 应以 0 退出，实际 ${code ?? "未在时限内退出，已强制结束"}`,
    );
    check(
      core.stdoutEnded,
      "Core 退出后 stdout 未在时限内结束（仍被子进程持有），无法确认没有非法行",
    );
    checkKnownRecords(core);
    console.log(`✓ ${name}（${Date.now() - started} ms）`);
    return true;
  } catch (err) {
    console.error(`✗ ${name}：${err.message}`);
    if (!(err instanceof ContractError)) console.error(err.stack);
    if (core) console.error(`--- Core stderr ---\n${core.stderr}`);
    return false;
  } finally {
    await core?.stop();
    await faux?.close();
    removeDir(sandbox);
  }
}

/** 删除临时目录；Windows 上刚退出的进程可能仍短暂占用文件，重试后仍失败只告警 */
function removeDir(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (err) {
    console.warn(`⚠ 临时目录清理失败（不影响结果）：${dir}：${err.message}`);
  }
}

const selected = args.case ?? Object.keys(cases);
const unknown = selected.filter((name) => !(name in cases));
if (unknown.length) {
  console.error(`✗ 未知用例：${unknown.join("、")}（可选：${Object.keys(cases).join("、")}）`);
  process.exit(1);
}

// dist 模式要复制产物，所有用例共用一份
const targetSandbox = mkdtempSync(join(tmpdir(), "primus-core-contract-target-"));
let target;
try {
  target = prepareCoreTarget({
    dist: args.dist,
    entry: args.entry,
    node: args.node,
    sandbox: targetSandbox,
  });
} catch (err) {
  removeDir(targetSandbox);
  if (err instanceof CoreTargetError) {
    console.error(err.message);
    process.exit(1);
  }
  throw err;
}
if (target.note) console.log(`· dist 契约测试：${target.note}`);

let failed = 0;
let skipped = 0;
try {
  for (const name of selected) {
    if (!args.case && NEEDS_BUNDLE.has(name) && !findBundle()) {
      console.log(
        `- ${name}：跳过（未找到 primus-bundle.js；pnpm build:extensions 后用 --case ${name} 运行）`,
      );
      skipped++;
      continue;
    }
    if (!(await runCase(name, { entry: target.entry, nodeExe: target.nodeExe }))) failed++;
  }
} finally {
  removeDir(targetSandbox);
}

if (failed) {
  console.error(`✗ RPC 契约测试：${failed}/${selected.length} 条用例失败`);
  process.exit(1);
}
console.log(
  `✓ RPC 契约测试：${selected.length - skipped} 条用例全部通过${skipped ? `（跳过 ${skipped} 条）` : ""}`,
);
