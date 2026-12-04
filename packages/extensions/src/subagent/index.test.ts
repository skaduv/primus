import { EventEmitter } from "node:events";
import { resolve } from "node:path";
import { PassThrough } from "node:stream";
import { SUBAGENT_TOOL, SUBAGENTS_WIDGET, type SubagentDetails } from "@primus/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createModeChannel } from "../guard/mode.ts";
import { createPlanGate } from "../plan/gate.ts";
import subagent, {
  createSubagent,
  nameOf,
  planModel,
  planTools,
  type SubagentDeps,
  safeName,
  stepSummary,
  transcriptPath,
} from "./index.ts";
import { buildLaunch, extensionFromArgv, killTree } from "./launch.ts";
import { createLimiter } from "./limiter.ts";
import { relayTitle, relayUiRequest } from "./relay.ts";
import { assistantText, resultText, truncateHead } from "./result.ts";
import { attachRpc, createLineSplitter, MAX_LINE_BYTES } from "./rpc-client.ts";
import { DEFAULT_SETTINGS, parseSettings } from "./settings.ts";

const CORE = "/opt/Primus/data/users/S-1/core";
const ARGV = [
  "/node",
  "/opt/Primus/resources/agent-core/rpc-entry.js",
  "--session-id",
  "abc",
  "--approve",
  "-e",
  "/opt/Primus/resources/agent-core/extensions/primus-bundle.js",
];

/** 脚本化的假子 Core：收到 prompt 后按 script 输出事件 */
class FakeChild extends EventEmitter {
  pid = 4242;
  stdout = new PassThrough();
  stderr = new PassThrough();
  written: Record<string, unknown>[] = [];
  ended = false;
  constructor(
    private readonly script: (child: FakeChild, record: Record<string, unknown>) => void,
  ) {
    super();
  }
  emitRecord(r: object) {
    this.stdout.write(`${JSON.stringify(r)}\n`);
  }
  exit(code = 0) {
    setImmediate(() => {
      this.emit("exit", code, null);
      this.emit("close");
    });
  }
  stdin = {
    write: (chunk: string) => {
      for (const line of chunk.split("\n").filter(Boolean)) {
        const r = JSON.parse(line) as Record<string, unknown>;
        this.written.push(r);
        this.script(this, r);
      }
      return true;
    },
    end: () => {
      this.ended = true;
      this.exit(0);
    },
  };
}

const assistant = (text: string, extra: Record<string, unknown> = {}) => ({
  type: "message_end",
  message: {
    role: "assistant",
    content: [{ type: "text", text }],
    usage: { input: 100, output: 20, cacheRead: 5, cacheWrite: 0, cost: { total: 0.01 } },
    stopReason: "stop",
    ...extra,
  },
});

/** 正常完成：一次 grep，然后给出结论 */
const happy = (child: FakeChild, r: Record<string, unknown>) => {
  if (r.type !== "prompt") return;
  child.emitRecord({ type: "response", id: r.id, command: "prompt", success: true });
  child.emitRecord({
    type: "tool_execution_start",
    toolCallId: "t1",
    toolName: "grep",
    args: { pattern: "foo", path: "src" },
  });
  child.emitRecord({
    type: "tool_execution_end",
    toolCallId: "t1",
    toolName: "grep",
    result: {},
    isError: false,
  });
  child.emitRecord({ type: "turn_end", toolResults: [{}] });
  child.emitRecord({ type: "agent_end", willRetry: true });
  child.emitRecord(assistant("在 src/a.ts:3 调用了 foo"));
  child.emitRecord({ type: "agent_settled", aborted: false });
};

function makeDeps(
  script: (c: FakeChild, r: Record<string, unknown>) => void,
  over: Partial<SubagentDeps> = {},
) {
  const children: FakeChild[] = [];
  const spawn = vi.fn((_cmd: string, _args: string[], _opts?: { env?: Record<string, string> }) => {
    const c = new FakeChild(script);
    children.push(c);
    return c;
  });
  const deps: SubagentDeps = {
    env: { PRIMUS_CODING_AGENT_DIR: CORE },
    argv: ARGV,
    execPath: "/node",
    platform: "linux",
    spawn,
    mkdir: vi.fn(),
    now: () => 1000,
    killTree: vi.fn(),
    settings: () => ({ ...DEFAULT_SETTINGS }),
    gate: createPlanGate(),
    mode: createModeChannel("edit"),
    ...over,
  };
  return { deps, spawn, children };
}

const ctx = (over: Record<string, unknown> = {}) => ({
  hasUI: true,
  cwd: "/work",
  sessionManager: { getSessionId: () => "sess:1" },
  model: { provider: "gw", id: "m1" },
  thinkingLevel: "medium",
  modelRegistry: {
    getAvailable: () => [
      { provider: "gw", id: "m1" },
      { provider: "gw", id: "m2" },
    ],
  },
  isProjectTrusted: () => true,
  ui: { select: vi.fn(async () => "允许"), setWidget: vi.fn() },
  ...over,
});

afterEach(() => {
  vi.useRealTimers();
});

describe("planTools", () => {
  it("默认只读工具 + 当前可用的联网工具", () => {
    expect(planTools(undefined, ["read", "web_search", "web_fetch"], false)).toEqual({
      tools: ["read", "grep", "find", "ls", "web_search", "web_fetch"],
      web: true,
      writes: false,
    });
    expect(planTools([], ["read"], false)).toEqual({
      tools: ["read", "grep", "find", "ls"],
      web: false,
      writes: false,
    });
  });
  it("拒绝白名单外的工具与 MCP", () => {
    expect(planTools(["mcp__x__y"], [], false)).toHaveProperty("error");
    expect(planTools(["read", 1], [], false)).toHaveProperty("error");
  });
  it("修改 / 命令类工具：必须是主会话启用的，计划模式下拒绝", () => {
    const active = ["read", "edit", "write", "powershell"];
    expect(planTools(["edit", "powershell"], active, false)).toEqual({
      tools: ["read", "grep", "find", "ls", "edit", "powershell"],
      web: false,
      writes: true,
    });
    expect(planTools(["bash"], active, false)).toEqual({
      error: expect.stringContaining("没有启用这些工具"),
    });
    expect(planTools(["edit"], [], false)).toEqual({ error: expect.stringContaining("edit") });
    expect(planTools(["bash"], ["bash"], true)).toEqual({
      error: expect.stringContaining("计划模式"),
    });
  });
  it("联网关闭时不能申请联网工具", () => {
    expect(planTools(["web_search"], ["read"], false)).toEqual({
      error: expect.stringContaining("联网已关闭"),
    });
    expect(planTools(["web_fetch"], ["web_fetch"], false)).toEqual({
      tools: ["read", "grep", "find", "ls", "web_fetch"],
      web: true,
      writes: false,
    });
  });
});

describe("planModel", () => {
  const avail = [
    { provider: "gw", id: "m1" },
    { provider: "gw", id: "m2" },
  ];
  const cur = { provider: "gw", id: "m1" };
  it("默认跟随主会话模型并继承思考强度", () => {
    expect(planModel(undefined, DEFAULT_SETTINGS, cur, avail, "high")).toEqual({
      model: "gw/m1",
      thinking: "high",
    });
  });
  it("参数指定的模型必须精确匹配 <渠道>/<模型 ID>", () => {
    expect(planModel("gw/m2", DEFAULT_SETTINGS, cur, avail, "high")).toEqual({
      model: "gw/m2",
      thinking: "low",
    });
    expect(planModel("m2", DEFAULT_SETTINGS, cur, avail, "high")).toHaveProperty("error");
  });
  it("设置里的模型失效时退回主会话模型", () => {
    expect(
      planModel(undefined, { ...DEFAULT_SETTINGS, model: "gone/x" }, cur, avail, "low"),
    ).toEqual({
      model: "gw/m1",
      thinking: "low",
    });
  });
});

describe("工具函数", () => {
  it("transcriptPath 在 artifacts/subagents/<会话>/ 下且做了文件名安全化", () => {
    expect(transcriptPath({ PRIMUS_CODING_AGENT_DIR: CORE }, "a/b:c", "call|1")).toBe(
      resolve(CORE, "..", "artifacts", "subagents", "a_b_c", "call_1.jsonl"),
    );
    expect(transcriptPath({}, "s", "c")).toBeUndefined();
    expect(safeName("..")).toBe("..".replace(/[^A-Za-z0-9._-]/g, "_"));
  });
  it("nameOf 取 name 或任务首行，去掉全角冒号，最长 24 字", () => {
    expect(nameOf(" 查调用点 ", "x")).toBe("查调用点");
    expect(nameOf("调查：配置", "x")).toBe("调查配置");
    expect(nameOf(undefined, "第一行：细节\n第二行")).toBe("第一行细节");
    expect(nameOf("：：", "x")).toBe("子 Agent");
    expect([...nameOf(undefined, "字".repeat(40))]).toHaveLength(24);
  });
  it("stepSummary", () => {
    expect(stepSummary("grep", { pattern: "foo", path: "src" }, "/w")).toBe("foo  src");
    expect(stepSummary("web_search", { query: "q" }, "/w")).toBe("q");
  });
  it("settings 解析与夹取", () => {
    expect(
      parseSettings({ maxConcurrency: 9, timeoutMinutes: 0, model: "gw/m", thinking: "bad" }),
    ).toEqual({
      model: "gw/m",
      thinking: "low",
      maxConcurrency: 3,
      timeoutMinutes: 1,
      maxTurns: 50,
    });
    expect(parseSettings(null)).toEqual(DEFAULT_SETTINGS);
    for (const legacy of ["off", "minimal", "medium"]) {
      expect(parseSettings({ thinking: legacy }).thinking).toBe("low");
    }
  });
  it("truncateHead 按行数与字节截断，不切坏多字节字符", () => {
    expect(truncateHead("a\nb\nc", 100, 2)).toEqual({ text: "a\nb", truncated: true });
    const r = truncateHead("中".repeat(10), 7, 100);
    expect(r).toEqual({ text: "中中", truncated: true });
  });
  it("assistantText 只取文字块", () => {
    expect(
      assistantText({
        content: [
          { type: "thinking", thinking: "x" },
          { type: "text", text: " 结论 " },
        ],
      }),
    ).toBe("结论");
    expect(assistantText(undefined)).toBe("");
  });
  it("resultText 按状态", () => {
    const d = { status: "limit" } as SubagentDetails;
    expect(resultText(d, "部分", { timeoutMinutes: 30, maxTurns: 50 })).toContain("[limit]");
    expect(
      resultText({ status: "failed", error: "x" } as SubagentDetails, "", {
        timeoutMinutes: 1,
        maxTurns: 1,
      }),
    ).toBe("[failed] 子 Agent 失败：x");
  });
});

describe("launch", () => {
  it("只按白名单从父 argv 取入口与扩展，不透传其他参数；带 --no-mcp 与子进程环境", () => {
    const l = buildLaunch({
      execPath: "/node",
      argv: ARGV,
      env: { PATH: "/bin", NODE_OPTIONS: "--inspect", X: undefined },
      trusted: false,
      tools: ["read", "grep"],
      model: "gw/m1",
      thinking: "low",
      transcript: "/t/c.jsonl",
      systemPrompt: "提示",
      mode: "edit",
      planReadOnly: true,
      web: false,
    });
    if ("error" in l) throw new Error(l.error);
    expect(l.command).toBe("/node");
    expect(l.args).toEqual([
      ARGV[1],
      "--session",
      "/t/c.jsonl",
      "--no-approve",
      "-e",
      ARGV[6],
      "--no-mcp",
      "--tools",
      "read,grep",
      "--model",
      "gw/m1",
      "--thinking",
      "low",
      "--append-system-prompt",
      "提示",
    ]);
    expect(l.args).not.toContain("--session-id");
    expect(l.env).toEqual({
      PATH: "/bin",
      PRIMUS_SUBAGENT: "1",
      PRIMUS_SUBAGENT_MODE: "edit",
      PRIMUS_SUBAGENT_PLAN: "1",
      PRIMUS_SUBAGENT_WEB: "0",
    });
  });
  it("找不到扩展路径时报错；没有会话文件时 --no-session", () => {
    expect(
      buildLaunch({
        execPath: "n",
        argv: ["n", "e"],
        env: {},
        trusted: true,
        tools: [],
        systemPrompt: "",
        mode: "ask",
        planReadOnly: false,
        web: false,
      }),
    ).toHaveProperty("error");
    expect(extensionFromArgv(["-e", "a", "--extension", "b"])).toBe("b");
  });
  it("killTree：Windows 用 taskkill /T /F", () => {
    const run = vi.fn();
    const kill = vi.fn();
    killTree(12, "win32", run, kill);
    expect(run).toHaveBeenCalledWith("taskkill", ["/T", "/F", "/PID", "12"]);
    killTree(12, "linux", run, kill);
    expect(kill).toHaveBeenCalledWith(12, "SIGKILL");
    killTree(undefined, "linux", run, kill);
    expect(kill).toHaveBeenCalledTimes(1);
  });
  it("密封模式：仅在提供绝对 boot.mjs URL 时传入 --import，并用新管道覆盖旧值", () => {
    const l = buildLaunch({
      execPath: "/node",
      argv: ARGV,
      sealedBootUrl: "file:///app/boot.mjs",
      env: {
        PATH: "/bin",
        PRIMUS_CORE_PIPE: "stale-pipe",
        PRIMUS_SEALED_IPC_URL: "http://127.0.0.1:9999",
        PRIMUS_SEALED_IPC_TOKEN: "secret-ipc",
      },
      trusted: true,
      tools: ["read"],
      systemPrompt: "提示",
      mode: "ask",
      planReadOnly: false,
      web: false,
      sealedPipeName: "\\\\.\\pipe\\primus-ck-fresh",
    });
    if ("error" in l) throw new Error(l.error);
    expect(l.args.slice(0, 3)).toEqual(["--import", "file:///app/boot.mjs", ARGV[1]]);
    expect(l.env.PRIMUS_CORE_PIPE).toBe("\\\\.\\pipe\\primus-ck-fresh");
    expect("PRIMUS_SEALED_IPC_URL" in l.env).toBe(false);
    expect("PRIMUS_SEALED_IPC_TOKEN" in l.env).toBe(false);

    // 非 boot.mjs 的任意 URL 不得注入 --import
    const rejected = buildLaunch({
      execPath: "/node",
      argv: ARGV,
      sealedBootUrl: "file:///tmp/dev-preload.mjs",
      env: { PATH: "/bin" },
      trusted: true,
      tools: ["read"],
      systemPrompt: "提示",
      mode: "ask",
      planReadOnly: false,
      web: false,
    });
    if ("error" in rejected) throw new Error(rejected.error);
    expect(rejected.args[0]).toBe(ARGV[1]);
    expect(rejected.args).not.toContain("--import");
  });
  it("未提供新管道名时彻底清除继承的旧 PRIMUS_CORE_PIPE", () => {
    const l = buildLaunch({
      execPath: "/node",
      argv: ARGV,
      env: { PATH: "/bin", PRIMUS_CORE_PIPE: "stale-pipe" },
      trusted: true,
      tools: ["read"],
      systemPrompt: "提示",
      mode: "ask",
      planReadOnly: false,
      web: false,
    });
    if ("error" in l) throw new Error(l.error);
    expect("PRIMUS_CORE_PIPE" in l.env).toBe(false);
    expect(l.args[0]).toBe(ARGV[1]);
  });
});

describe("rpc-client", () => {
  it("只按 \\n 分帧，行内的 U+2028 不切分，去掉行尾 \\r，多字节字符跨块不坏", () => {
    const lines: string[] = [];
    const split = createLineSplitter(
      (l) => lines.push(l),
      () => {},
    );
    const buf = Buffer.from('{"a":"x\u2028y"}\r\n{"b":"中"}\n');
    split(buf.subarray(0, 18));
    split(buf.subarray(18));
    expect(lines).toEqual(['{"a":"x\u2028y"}', '{"b":"中"}']);
  });
  it("request 按 id 配对，进程退出时等待中的命令按失败返回", async () => {
    const child = new FakeChild(() => {});
    const records: unknown[] = [];
    const rpc = attachRpc(child, (r) => records.push(r));
    const p = rpc.request({ type: "get_state" });
    const id = child.written[0]?.id;
    child.emitRecord({ type: "response", id, command: "get_state", success: true, data: 1 });
    child.emitRecord({ type: "agent_settled", aborted: false });
    await expect(p).resolves.toMatchObject({ success: true, data: 1 });
    await vi.waitFor(() => expect(records).toEqual([{ type: "agent_settled", aborted: false }]));
    const q = rpc.request({ type: "get_state" });
    child.emit("exit", 1, null);
    child.emit("close");
    await expect(q).resolves.toMatchObject({ success: false });
  });
  it("按 UTF-8 字节限制行长：超限报错并丢弃该行余下内容，下一行照常", () => {
    const lines: string[] = [];
    let overflow = 0;
    const split = createLineSplitter(
      (l) => lines.push(l),
      () => overflow++,
    );
    // 中文每字 3 字节：字符数不到上限、字节数超过上限
    const big = "中".repeat(Math.floor(MAX_LINE_BYTES / 3) + 1);
    split(Buffer.from(big.slice(0, 10)));
    split(Buffer.from(big.slice(10)));
    split(Buffer.from('{"tail":1}\n{"ok":1}\n'));
    expect(overflow).toBe(1);
    expect(lines).toEqual(['{"ok":1}']);
  });
  it("退出后读完剩余输出才算结束；stdin 出错只让等待中的命令失败", async () => {
    const child = new FakeChild(() => {});
    const stdinErrors: ((e: Error) => void)[] = [];
    Object.assign(child.stdin, {
      on: (_e: "error", l: (e: Error) => void) => {
        stdinErrors.push(l);
        return child.stdin;
      },
    });
    const records: unknown[] = [];
    const rpc = attachRpc(child, (r) => records.push(r));
    const q = rpc.request({ type: "get_state" });
    stdinErrors[0]?.(new Error("EPIPE"));
    await expect(q).resolves.toMatchObject({ success: false });
    let done = false;
    void rpc.exited.then(() => {
      done = true;
    });
    child.emit("exit", 0, null);
    child.emitRecord({ type: "agent_settled", aborted: false });
    await new Promise((r) => setImmediate(r));
    expect(done).toBe(false);
    child.emit("close");
    await rpc.exited;
    expect(records).toEqual([{ type: "agent_settled", aborted: false }]);
  });
});

describe("limiter", () => {
  it("超出上限排队，释放后按先后放行；排队中停止的退出队列", async () => {
    const l = createLimiter(() => 1);
    const r1 = await l.acquire();
    const ac = new AbortController();
    const p2 = l.acquire(ac.signal);
    const p3 = l.acquire();
    expect(l.queued()).toBe(2);
    ac.abort();
    await expect(p2).rejects.toThrow();
    r1();
    const r3 = await p3;
    expect(l.running()).toBe(1);
    r3();
    r3();
    expect(l.running()).toBe(0);
  });
});

describe("relay", () => {
  it("select 转到父界面并加前缀；单向通知不回复；editor 立即取消；没界面时取消", async () => {
    const select = vi.fn(async () => "允许");
    const parent = { hasUI: true, ui: { select } };
    await expect(
      relayUiRequest(
        { id: "1", method: "select", title: "运行命令：ls", options: ["允许", "拒绝"] },
        parent,
        "查调用点",
      ),
    ).resolves.toEqual({ type: "extension_ui_response", id: "1", value: "允许" });
    expect(select).toHaveBeenCalledWith(
      relayTitle("查调用点", "运行命令：ls"),
      ["允许", "拒绝"],
      {},
    );
    await expect(
      relayUiRequest({ id: "2", method: "notify", message: "x" }, parent, "n"),
    ).resolves.toBeUndefined();
    await expect(
      relayUiRequest({ id: "3", method: "editor", title: "t" }, parent, "n"),
    ).resolves.toEqual({ type: "extension_ui_response", id: "3", cancelled: true });
    await expect(
      relayUiRequest(
        { id: "4", method: "select", title: "t", options: [] },
        { hasUI: false, ui: { select } },
        "n",
      ),
    ).resolves.toEqual({ type: "extension_ui_response", id: "4", cancelled: true });
  });
});

describe("subagent 工具", () => {
  it("注册工具；子 Agent 进程里不注册（只有 1 层）", () => {
    const registerTool = vi.fn();
    subagent({ registerTool, on: vi.fn() }, makeDeps(happy).deps);
    expect(registerTool).toHaveBeenCalledWith(expect.objectContaining({ name: SUBAGENT_TOOL }));
    const r2 = vi.fn();
    subagent({ registerTool: r2 }, makeDeps(happy, { env: { PRIMUS_SUBAGENT: "1" } }).deps);
    expect(r2).not.toHaveBeenCalled();
  });

  it("正常完成：等 agent_settled（不在 agent_end 停），返回结论、过程与用量，建好子会话目录", async () => {
    const { deps, spawn, children } = makeDeps(happy);
    const sub = createSubagent(deps);
    const updates: SubagentDetails[] = [];
    const c = ctx();
    const r = await sub.execute(
      "call_1",
      { task: "找 foo 的调用", name: "查调用点" },
      undefined,
      (u) => updates.push(u.details),
      c,
      ["read", "web_search", "web_fetch"],
    );
    expect(r.isError).toBeUndefined();
    expect(r.content[0]?.text).toBe("在 src/a.ts:3 调用了 foo");
    expect(r.details).toMatchObject({
      status: "done",
      name: "查调用点",
      model: "gw/m1",
      thinking: "medium",
      tools: ["read", "grep", "find", "ls", "web_search", "web_fetch"],
      stepCount: 1,
      steps: [{ tool: "grep", summary: "foo  src" }],
      usage: { input: 100, output: 20, turns: 1 },
      transcript: resolve(CORE, "..", "artifacts", "subagents", "sess_1", "call_1.jsonl"),
    });
    expect(deps.mkdir).toHaveBeenCalledWith(
      resolve(CORE, "..", "artifacts", "subagents", "sess_1"),
    );
    const args = spawn.mock.calls[0]?.[1] ?? [];
    expect(args).toContain("--no-mcp");
    expect(args).toContain("--approve");
    expect(children[0]?.written[0]).toMatchObject({ type: "prompt", message: "找 foo 的调用" });
    expect(children[0]?.ended).toBe(true);
    expect(updates[0]?.status).toBe("queued");
    expect(updates.at(-1)?.status).toBe("done");
    // 唇条：运行中推送活跃项，结束后清空
    const widget = c.ui.setWidget.mock.calls.map(
      (call) => JSON.parse((call[1] as string[])[0] ?? "{}").data.active.length,
    );
    expect(widget).toContain(1);
    expect(widget.at(-1)).toBe(0);
    expect(c.ui.setWidget.mock.calls[0]?.[0]).toBe(SUBAGENTS_WIDGET);
  });

  it("模型报错：按最后一条 assistant 的 stopReason 判为失败", async () => {
    const { deps } = makeDeps((child, r) => {
      if (r.type !== "prompt") return;
      child.emitRecord({ type: "response", id: r.id, command: "prompt", success: true });
      child.emitRecord(assistant("", { stopReason: "error", errorMessage: "429 限流" }));
      child.emitRecord({ type: "agent_settled", aborted: false });
    });
    const r = await createSubagent(deps).execute(
      "c",
      { task: "t" },
      undefined,
      undefined,
      ctx(),
      [],
    );
    expect(r.isError).toBe(true);
    expect(r.details.status).toBe("failed");
    expect(r.content[0]?.text).toContain("429 限流");
  });

  it("进程意外退出：失败并带 stderr 末尾", async () => {
    const { deps } = makeDeps((child, r) => {
      if (r.type !== "prompt") return;
      child.emitRecord({ type: "response", id: r.id, command: "prompt", success: true });
      child.stderr.write("boom\n");
      setTimeout(() => child.exit(3), 10);
    });
    const r = await createSubagent(deps).execute(
      "c",
      { task: "t" },
      undefined,
      undefined,
      ctx(),
      [],
    );
    expect(r.details.status).toBe("failed");
    expect(r.details.error).toContain("退出码 3");
    expect(r.details.error).toContain("boom");
  });

  it("用户停止：发 abort，等 agent_settled 后关 stdin，结果为取消", async () => {
    const ac = new AbortController();
    const { deps, children } = makeDeps((child, r) => {
      if (r.type === "prompt") {
        child.emitRecord({ type: "response", id: r.id, command: "prompt", success: true });
        child.emitRecord({
          type: "tool_execution_start",
          toolCallId: "t1",
          toolName: "read",
          args: { path: "a" },
        });
        setTimeout(() => ac.abort(), 5);
      }
      if (r.type === "abort") child.emitRecord({ type: "agent_settled", aborted: true });
    });
    const r = await createSubagent(deps).execute(
      "c",
      { task: "t" },
      ac.signal,
      undefined,
      ctx(),
      [],
    );
    expect(r.details.status).toBe("cancelled");
    expect(r.details.steps[0]?.running).toBeUndefined();
    expect(children[0]?.written.map((w) => w.type)).toEqual(["prompt", "abort"]);
    expect(deps.killTree).not.toHaveBeenCalled();
  });

  it("子进程不理 abort 也不退出：最多等 3 + 2 秒后结束整棵进程树", async () => {
    vi.useFakeTimers();
    const ac = new AbortController();
    const { deps } = makeDeps((child, r) => {
      if (r.type !== "prompt") return;
      // 关 stdin 也不退出
      child.stdin.end = () => {
        child.ended = true;
      };
      child.emitRecord({ type: "response", id: r.id, command: "prompt", success: true });
    });
    const p = createSubagent(deps).execute("c", { task: "t" }, ac.signal, undefined, ctx(), []);
    await vi.advanceTimersByTimeAsync(10);
    ac.abort();
    await vi.advanceTimersByTimeAsync(2999);
    expect(deps.killTree).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2100);
    const r = await p;
    expect(r.details.status).toBe("cancelled");
    expect(deps.killTree).toHaveBeenCalledWith(4242);
  });

  it("超过工具回合上限：中止并把已有结论作为部分结果返回", async () => {
    const { deps } = makeDeps(
      (child, r) => {
        if (r.type === "prompt") {
          child.emitRecord({ type: "response", id: r.id, command: "prompt", success: true });
          child.emitRecord(assistant("目前找到两处"));
          child.emitRecord({ type: "turn_end", toolResults: [{}] });
        }
        if (r.type === "abort") child.emitRecord({ type: "agent_settled", aborted: true });
      },
      { settings: () => ({ ...DEFAULT_SETTINGS, maxTurns: 1 }) },
    );
    const r = await createSubagent(deps).execute(
      "c",
      { task: "t" },
      undefined,
      undefined,
      ctx(),
      [],
    );
    expect(r.details.status).toBe("limit");
    expect(r.content[0]?.text).toContain("[limit]");
    expect(r.content[0]?.text).toContain("目前找到两处");
  });

  it("子进程的确认框转到父界面，回复写回子进程", async () => {
    const { deps, children } = makeDeps((child, r) => {
      if (r.type === "prompt") {
        child.emitRecord({ type: "response", id: r.id, command: "prompt", success: true });
        child.emitRecord({
          type: "extension_ui_request",
          id: "ui1",
          method: "select",
          title: "读取工作区以外的内容：/etc",
          options: ["允许", "拒绝"],
        });
      }
      if (r.type === "extension_ui_response") {
        child.emitRecord(assistant("好了"));
        child.emitRecord({ type: "agent_settled", aborted: false });
      }
    });
    const c = ctx();
    const r = await createSubagent(deps).execute(
      "c",
      { task: "t", name: "看配置" },
      undefined,
      undefined,
      c,
      [],
    );
    expect(r.details.status).toBe("done");
    expect(c.ui.select).toHaveBeenCalledWith(
      "子 Agent · 看配置：读取工作区以外的内容：/etc",
      ["允许", "拒绝"],
      expect.anything(),
    );
    expect(children[0]?.written.find((w) => w.type === "extension_ui_response")).toEqual({
      type: "extension_ui_response",
      id: "ui1",
      value: "允许",
    });
  });

  it("并发上限：超出的排队，前一个结束后才启动", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const { deps, spawn } = makeDeps(
      (child, r) => {
        if (r.type !== "prompt") return;
        child.emitRecord({ type: "response", id: r.id, command: "prompt", success: true });
        void gate.then(() => {
          child.emitRecord(assistant("ok"));
          child.emitRecord({ type: "agent_settled", aborted: false });
        });
      },
      { settings: () => ({ ...DEFAULT_SETTINGS, maxConcurrency: 1 }) },
    );
    const sub = createSubagent(deps);
    const a = sub.execute("a", { task: "1" }, undefined, undefined, ctx(), []);
    const b = sub.execute("b", { task: "2" }, undefined, undefined, ctx(), []);
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
    expect(sub.live.get("b")?.details.status).toBe("queued");
    release();
    await Promise.all([a, b]);
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it("运行中父会话切换权限模式：把 /primus-mode 发给子进程", async () => {
    const mode = createModeChannel("ask");
    let release!: () => void;
    const { deps, children } = makeDeps(
      (child, r) => {
        if (r.type !== "prompt") return;
        child.emitRecord({ type: "response", id: r.id, command: "prompt", success: true });
        if (r.message === "t")
          release = () => {
            child.emitRecord(assistant("完成"));
            child.emitRecord({ type: "agent_settled", aborted: false });
          };
      },
      { mode },
    );
    const p = createSubagent(deps).execute("c", { task: "t" }, undefined, undefined, ctx(), []);
    await vi.waitFor(() => expect(release).toBeDefined());
    mode.set("full");
    release();
    const r = await p;
    expect(r.details.status).toBe("done");
    expect(children[0]?.written.filter((w) => w.type === "prompt").map((w) => w.message)).toEqual([
      "t",
      "/primus-mode full",
    ]);
    // 结束后再切换不再发送
    mode.set("edit");
    expect(children[0]?.written).toHaveLength(2);
  });

  it("进入计划模式：停止有修改工具的子 Agent（带已有结论），只读的继续", async () => {
    const gate = createPlanGate();
    const started: string[] = [];
    const { deps, children } = makeDeps(
      (child, r) => {
        if (r.type === "prompt") {
          child.emitRecord({ type: "response", id: r.id, command: "prompt", success: true });
          started.push(String(r.message));
        }
        if (r.type === "abort") {
          child.emitRecord(assistant("改了一半"));
          child.emitRecord({ type: "agent_settled", aborted: true });
        }
      },
      { gate },
    );
    const sub = createSubagent(deps);
    const active = ["read", "edit", "write", "bash"];
    const writer = sub.execute(
      "w",
      { task: "改", tools: ["edit"] },
      undefined,
      undefined,
      ctx(),
      active,
    );
    const reader = sub.execute("r", { task: "读" }, undefined, undefined, ctx(), active);
    await vi.waitFor(() => expect(started).toHaveLength(2));
    gate.readOnly = true;
    const w = await writer;
    expect(w.details.status).toBe("cancelled");
    expect(w.content[0]?.text).toContain("计划模式");
    expect(w.content[0]?.text).toContain("改了一半");
    const readerChild = children.find((c) => c.written.some((x) => x.message === "读"));
    expect(readerChild?.written.some((x) => x.type === "abort")).toBe(false);
    sub.shutdown();
    await reader;
  });

  it("参数错误不起进程", async () => {
    const { deps, spawn } = makeDeps(happy);
    const sub = createSubagent(deps);
    expect(
      (await sub.execute("c", { task: " " }, undefined, undefined, ctx(), [])).details.error,
    ).toContain("task");
    expect(
      (await sub.execute("c", { task: "t", tools: ["bash"] }, undefined, undefined, ctx(), []))
        .isError,
    ).toBe(true);
    expect(
      (await sub.execute("c", { task: "t", model: "nope/x" }, undefined, undefined, ctx(), []))
        .details.error,
    ).toContain("nope/x");
    expect(spawn).not.toHaveBeenCalled();
  });

  it("计划模式下启动的子 Agent 带只读标记，权限模式取父会话当前模式", async () => {
    const gate = createPlanGate();
    gate.readOnly = true;
    const { deps, spawn } = makeDeps(happy, { gate, mode: createModeChannel("full") });
    await createSubagent(deps).execute("c", { task: "t" }, undefined, undefined, ctx(), []);
    const opts = spawn.mock.calls[0]?.[2] as { env: Record<string, string> };
    expect(opts.env).toMatchObject({
      PRIMUS_SUBAGENT: "1",
      PRIMUS_SUBAGENT_PLAN: "1",
      PRIMUS_SUBAGENT_MODE: "full",
    });
  });

  it("排队中切换权限模式与计划模式：按拿到槽位时的值启动；会话关闭时排队中的不再启动", async () => {
    const gate = createPlanGate();
    const mode = createModeChannel("full");
    let finishFirst!: () => void;
    const { deps, spawn } = makeDeps(
      (child, r) => {
        if (r.type !== "prompt") return;
        child.emitRecord({ type: "response", id: r.id, command: "prompt", success: true });
        if (spawn.mock.calls.length === 1)
          finishFirst = () => {
            child.emitRecord(assistant("一"));
            child.emitRecord({ type: "agent_settled", aborted: false });
          };
        else {
          child.emitRecord(assistant("二"));
          child.emitRecord({ type: "agent_settled", aborted: false });
        }
      },
      { gate, mode, settings: () => ({ ...DEFAULT_SETTINGS, maxConcurrency: 1 }) },
    );
    const sub = createSubagent(deps);
    const a = sub.execute("a", { task: "t" }, undefined, undefined, ctx(), []);
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
    const b = sub.execute("b", { task: "t" }, undefined, undefined, ctx(), []);
    const c = sub.execute("c", { task: "t" }, undefined, undefined, ctx(), []);
    await new Promise((r) => setImmediate(r));
    mode.set("ask");
    gate.readOnly = true;
    // c 在排队中被停止（会话关闭时对排队中的同样生效）
    sub.live.get("c")?.stop();
    expect((await c).details.status).toBe("cancelled");
    finishFirst();
    await a;
    expect((await b).details.status).toBe("done");
    expect(spawn).toHaveBeenCalledTimes(2);
    const second = spawn.mock.calls[1]?.[2] as { env: Record<string, string> } | undefined;
    expect(second?.env).toMatchObject({
      PRIMUS_SUBAGENT_PLAN: "1",
      PRIMUS_SUBAGENT_MODE: "ask",
    });
  });

  it("密封管道 arm 返回 false 时立即取消槽位、回收子进程并报错，不发送首条 RPC", async () => {
    let spawnedChild: FakeChild | undefined;
    const cancel = vi.fn();
    const killTreeSpy = vi.fn();
    const { deps } = makeDeps(
      (child, r) => {
        spawnedChild = child;
        happy(child, r);
      },
      {
        killTree: killTreeSpy,
        sealedPipe: {
          create: () => ({ id: 77, pipeName: "\\\\.\\pipe\\primus-ck-77" }),
          arm: () => false,
          cancel,
        },
      },
    );
    const res = await createSubagent(deps).execute(
      "arm-fail",
      { task: "t" },
      undefined,
      undefined,
      ctx(),
      [],
    );
    expect(res.isError).toBe(true);
    expect(res.details.status).toBe("failed");
    expect(cancel).toHaveBeenCalledWith(77);
    expect(killTreeSpy).toHaveBeenCalled();
    expect(spawnedChild).toBeUndefined();
  });
});
