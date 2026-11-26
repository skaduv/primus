import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHANGE_DIFF_COMMAND,
  CHANGE_DIFF_WIDGET,
  CHANGES_WIDGET,
  type ChangeDiffData,
  type ChangesData,
  RESTORE_COMMAND,
  REVERT_FILE_COMMAND,
} from "@primus/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import checkpoint, { checkpointsDir, mayWrite, TEXT, tooBroad } from "./index.ts";
import { parseNumstat, parseRaw, sessionKey, workspaceKey } from "./store.ts";

type Handler = (event: never, ctx: never) => unknown;

/** 假的 pi：记录事件处理器与命令 */
function fakePi() {
  const handlers = new Map<string, Handler[]>();
  const commands = new Map<string, (args: string, ctx: never) => Promise<void> | void>();
  const pi = {
    on: (name: string, h: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), h]),
    registerCommand: (name: string, o: { handler: (a: string, c: never) => Promise<void> }) =>
      commands.set(name, o.handler),
  };
  const emit = async (name: string, event: unknown, ctx: unknown) => {
    for (const h of handlers.get(name) ?? []) await h(event as never, ctx as never);
  };
  const command = async (name: string, args: string, ctx: unknown) =>
    commands.get(name)?.(args, ctx as never);
  return { pi, emit, command, commands };
}

let root: string;
let ws: string;
let env: Record<string, string>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "primus-cp-"));
  ws = join(root, "ws");
  mkdirSync(ws);
  // users/<SID>/core：检查点放在 users/<SID>/checkpoints
  const core = join(root, "data", "users", "S-1", "core");
  mkdirSync(core, { recursive: true });
  env = { PRIMUS_CODING_AGENT_DIR: core, PATH: process.env.PATH ?? "" };
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function makeCtx(sessionId = "sess-1", opts: { idle?: boolean } = {}) {
  const widgets = new Map<string, unknown>();
  const notes: { message: string; type?: string }[] = [];
  let leaf = "e1";
  const ctx = {
    cwd: ws,
    hasUI: true,
    isIdle: () => opts.idle ?? true,
    sessionManager: { getSessionId: () => sessionId, getLeafId: () => leaf },
    ui: {
      setWidget: (key: string, lines: string[] | undefined) =>
        widgets.set(key, lines?.[0] ? JSON.parse(lines[0]).data : undefined),
      notify: (message: string, type?: string) => notes.push({ message, type }),
    },
  };
  return {
    ctx,
    widgets,
    notes,
    setLeaf: (id: string) => {
      leaf = id;
    },
    changes: () => widgets.get(CHANGES_WIDGET) as ChangesData,
  };
}

const write = (rel: string, text: string) => {
  const p = join(ws, rel);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, text);
};
const read = (rel: string) => readFileSync(join(ws, rel), "utf8");

/** 模拟一轮：放行一次会修改文件的工具调用，执行 mutate，然后结束这一轮 */
async function turn(
  f: ReturnType<typeof fakePi>,
  c: ReturnType<typeof makeCtx>,
  mutate: () => void,
  tool = "edit",
  input: unknown = {},
) {
  await f.emit("turn_start", { type: "turn_start" }, c.ctx);
  await f.emit("tool_call", { type: "tool_call", toolName: tool, input, toolCallId: "t" }, c.ctx);
  mutate();
  await f.emit("turn_end", { type: "turn_end" }, c.ctx);
}

describe("mayWrite / tooBroad / 路径", () => {
  it("写入、命令工具与申请了这些工具的子 Agent 会修改文件", () => {
    expect(mayWrite("edit", {})).toBe(true);
    expect(mayWrite("write", {})).toBe(true);
    expect(mayWrite("bash", {})).toBe(true);
    expect(mayWrite("powershell", {})).toBe(true);
    expect(mayWrite("read", {})).toBe(false);
    expect(mayWrite("web_fetch", {})).toBe(false);
    expect(mayWrite("subagent", { task: "x" })).toBe(false);
    expect(mayWrite("subagent", { task: "x", tools: ["read", "grep"] })).toBe(false);
    expect(mayWrite("subagent", { task: "x", tools: ["read", "edit"] })).toBe(true);
    expect(mayWrite("subagent", { task: "x", tools: ["bash"] })).toBe(true);
  });

  it("磁盘根目录与用户主目录范围太大", () => {
    expect(tooBroad("/", "/home/u")).toBe(true);
    expect(tooBroad("/home/u", "/home/u")).toBe(true);
    expect(tooBroad("/home/u/proj", "/home/u")).toBe(false);
  });

  it("影子仓库位置与键", () => {
    expect(checkpointsDir({ PRIMUS_CODING_AGENT_DIR: "/d/users/S/core" })).toBe(
      join("/d/users/S", "checkpoints"),
    );
    expect(checkpointsDir({})).toBeUndefined();
    expect(workspaceKey("C:\\Proj", "win32")).toBe(workspaceKey("c:\\proj", "win32"));
    expect(workspaceKey("/a")).toMatch(/^[0-9a-f]{16}$/);
    expect(sessionKey("019a-abc_1")).toBe("019a-abc_1");
    expect(sessionKey("a/../b")).toMatch(/^s-[0-9a-f]{24}$/);
  });

  it("解析 diff-tree 的 raw 与 numstat 输出", () => {
    const raw = ":100644 100644 aaa bbb M\0a.txt\0:000000 100644 000 ccc A\0dir/b c.txt\0";
    expect(parseRaw(raw)).toEqual([
      { srcMode: "100644", dstMode: "100644", status: "M", path: "a.txt" },
      { srcMode: "000000", dstMode: "100644", status: "A", path: "dir/b c.txt" },
    ]);
    const n = parseNumstat("3\t1\ta.txt\0-\t-\timg.png\0");
    expect(n.get("a.txt")).toEqual({ add: 3, del: 1 });
    expect(n.get("img.png")).toEqual({});
  });
});

describe("primus-checkpoint", () => {
  it("找不到 git 时推送不可用，不影响工具调用", async () => {
    const f = fakePi();
    checkpoint(f.pi, { env, findGit: async () => undefined });
    const c = makeCtx();
    await f.emit("session_start", {}, c.ctx);
    expect(c.changes()).toMatchObject({ available: false, reason: "no-git", message: TEXT.noGit });
    await turn(f, c, () => write("a.txt", "x"));
    expect(c.changes().available).toBe(false);
  });

  it("工作区是用户主目录时不建快照", async () => {
    const f = fakePi();
    checkpoint(f.pi, { env, home: ws });
    const c = makeCtx();
    await f.emit("session_start", {}, c.ctx);
    expect(c.changes()).toMatchObject({ available: false, reason: "workspace" });
  });

  it("变更清单只列 Agent 改过的文件；用户两轮之间改的不计入；忽略 node_modules 与 .gitignore", async () => {
    write("a.txt", "one\ntwo\n");
    write("user.txt", "u\n");
    write(".gitignore", "*.log\n");
    const f = fakePi();
    checkpoint(f.pi, { env });
    const c = makeCtx();
    await f.emit("session_start", {}, c.ctx);
    expect(c.changes()).toEqual({ available: true, files: [], checkpoints: [] });

    // 只读工具不建快照
    await turn(f, c, () => undefined, "read");
    expect(existsSync(join(root, "data", "users", "S-1", "checkpoints"))).toBe(false);

    await turn(f, c, () => {
      write("a.txt", "one\nTWO\nthree\n");
      write("src/new.ts", "export {};\n");
      write("node_modules/x/index.js", "x");
      write("debug.log", "log");
    });
    write("user.txt", "changed by user\n");
    await turn(f, c, () => write("b.txt", "b\n"), "bash");

    const data = c.changes();
    expect(data.available).toBe(true);
    expect(data.files).toEqual([
      { path: "a.txt", status: "modified", additions: 2, deletions: 1 },
      { path: "b.txt", status: "added", additions: 1, deletions: 0 },
      { path: "src/new.ts", status: "added", additions: 1, deletions: 0 },
    ]);
    expect(data.checkpoints).toHaveLength(2);
    expect(data.checkpoints[0]?.entryId).toBe("e1");
  });

  it("查看 Diff、撤销单个文件（新建的删除）", async () => {
    write("a.txt", "one\n");
    const f = fakePi();
    checkpoint(f.pi, { env });
    const c = makeCtx();
    await f.emit("session_start", {}, c.ctx);
    await turn(f, c, () => {
      write("a.txt", "uno\n");
      write("dir/new.txt", "n\n");
    });

    await f.command(CHANGE_DIFF_COMMAND, "a.txt", c.ctx);
    const diff = c.widgets.get(CHANGE_DIFF_WIDGET) as ChangeDiffData;
    expect(diff.path).toBe("a.txt");
    expect(diff.diff).toContain("-one");
    expect(diff.diff).toContain("+uno");
    expect(diff.diff).not.toContain("diff --git");

    await f.command(REVERT_FILE_COMMAND, "a.txt", c.ctx);
    expect(read("a.txt")).toBe("one\n");
    await f.command(REVERT_FILE_COMMAND, ".\\dir\\new.txt", c.ctx);
    expect(existsSync(join(ws, "dir", "new.txt"))).toBe(false);
    expect(existsSync(join(ws, "dir"))).toBe(false);
    expect(c.changes().files).toEqual([]);
    expect(c.notes.map((n) => n.type)).toEqual(["info", "info"]);
  });

  it("不在变更清单里、越界的路径不撤销；运行中不撤销", async () => {
    write("a.txt", "one\n");
    write("other.txt", "o\n");
    const f = fakePi();
    checkpoint(f.pi, { env });
    const c = makeCtx();
    await f.emit("session_start", {}, c.ctx);
    await turn(f, c, () => write("a.txt", "two\n"));
    write("other.txt", "user\n");

    await f.command(REVERT_FILE_COMMAND, "other.txt", c.ctx);
    await f.command(REVERT_FILE_COMMAND, "../outside.txt", c.ctx);
    expect(read("other.txt")).toBe("user\n");
    expect(c.notes.every((n) => n.type === "warning")).toBe(true);

    const busy = makeCtx("sess-1", { idle: false });
    await f.command(REVERT_FILE_COMMAND, "a.txt", busy.ctx);
    expect(busy.notes[0]?.message).toBe(TEXT.busy);
    expect(read("a.txt")).toBe("two\n");
  });

  it("恢复到检查点或 base；不属于本会话的检查点拒绝", async () => {
    write("a.txt", "v0\n");
    const f = fakePi();
    checkpoint(f.pi, { env });
    const c = makeCtx();
    await f.emit("session_start", {}, c.ctx);
    await turn(f, c, () => write("a.txt", "v1\n"));
    c.setLeaf("e2");
    await turn(f, c, () => {
      write("a.txt", "v2\n");
      write("b.txt", "b\n");
    });
    const [first, second] = c.changes().checkpoints;
    if (!first || !second) throw new Error("缺少检查点");
    expect(second.entryId).toBe("e2");

    await f.command(RESTORE_COMMAND, second.id, c.ctx);
    expect(read("a.txt")).toBe("v1\n");
    expect(existsSync(join(ws, "b.txt"))).toBe(false);

    await f.command(RESTORE_COMMAND, "deadbeef", c.ctx);
    expect(c.notes.at(-1)).toEqual({ message: TEXT.noCheckpoint("deadbeef"), type: "warning" });

    await f.command(RESTORE_COMMAND, "base", c.ctx);
    expect(read("a.txt")).toBe("v0\n");
    expect(c.changes().files).toEqual([]);
    expect(first.id).toMatch(/^[0-9a-f]{40,64}$/);

    // 另一个会话不能恢复到这个会话的检查点
    const other = makeCtx("sess-2");
    await f.emit("session_start", {}, other.ctx);
    await turn(f, other, () => write("c.txt", "c\n"));
    await f.command(RESTORE_COMMAND, second.id, other.ctx);
    expect(other.notes.at(-1)?.message).toBe(TEXT.noCheckpoint(second.id));
  });

  it("申请了修改工具的子 Agent 改的文件计入；会话恢复后按提交链重建变更清单", async () => {
    write("a.txt", "a\n");
    const f = fakePi();
    checkpoint(f.pi, { env });
    const c = makeCtx();
    await f.emit("session_start", {}, c.ctx);
    await turn(f, c, () => write("a.txt", "by subagent\n"), "subagent", {
      task: "改 a",
      tools: ["read", "edit"],
    });
    expect(c.changes().files.map((x) => x.path)).toEqual(["a.txt"]);

    // 新进程（会话重新打开）
    const f2 = fakePi();
    checkpoint(f2.pi, { env });
    const c2 = makeCtx();
    await f2.emit("session_start", {}, c2.ctx);
    expect(c2.changes().files.map((x) => x.path)).toEqual(["a.txt"]);
    expect(c2.changes().checkpoints).toHaveLength(1);
  });

  it("同一轮多次修改只建一个检查点；git 出错时标为不可用而不抛出", async () => {
    write("a.txt", "a\n");
    const f = fakePi();
    checkpoint(f.pi, { env });
    const c = makeCtx();
    await f.emit("session_start", {}, c.ctx);
    await f.emit("turn_start", {}, c.ctx);
    await Promise.all([
      f.emit("tool_call", { toolName: "edit", input: {} }, c.ctx),
      f.emit("tool_call", { toolName: "write", input: {} }, c.ctx),
    ]);
    write("a.txt", "b\n");
    await f.emit("turn_end", {}, c.ctx);
    expect(c.changes().checkpoints).toHaveLength(1);

    const broken = fakePi();
    const spy = vi.fn(async () => "/nonexistent/git-binary");
    checkpoint(broken.pi, { env, findGit: spy });
    const b = makeCtx("sess-9");
    await broken.emit("session_start", {}, b.ctx);
    await expect(turn(broken, b, () => write("a.txt", "c\n"))).resolves.toBeUndefined();
    expect(b.changes()).toMatchObject({ available: false, reason: "error" });
  });

  it("工作区含 .gitattributes（text eol=crlf）时保留原始 CRLF 字节并正常输出文本 Diff，已有影子仓库也会补写属性", async () => {
    write(".gitattributes", "* text eol=crlf\n");
    write("crlf.txt", "line1\r\nline2\r\n");
    const f = fakePi();
    checkpoint(f.pi, { env });
    const c = makeCtx();
    await f.emit("session_start", {}, c.ctx);
    await turn(f, c, () => write("crlf.txt", "line1\r\nchanged\r\n"));

    await f.command(CHANGE_DIFF_COMMAND, "crlf.txt", c.ctx);
    const diff = c.widgets.get(CHANGE_DIFF_WIDGET) as ChangeDiffData;
    expect(diff.binary).toBeFalsy();
    expect(diff.diff).toContain("-line2");
    expect(diff.diff).toContain("+changed");

    await f.command(REVERT_FILE_COMMAND, "crlf.txt", c.ctx);
    expect(readFileSync(join(ws, "crlf.txt"))).toEqual(Buffer.from("line1\r\nline2\r\n"));

    // 模拟旧版本留下的影子仓库（HEAD 已存在但缺少 info/attributes）：新实例应补写属性文件
    const repoDir = join(root, "data", "users", "S-1", "checkpoints");
    const [hash] = readdirSync(repoDir);
    if (!hash) throw new Error("缺少影子仓库目录");
    const attrs = join(repoDir, hash, "info", "attributes");
    rmSync(attrs);
    expect(existsSync(attrs)).toBe(false);

    const f2 = fakePi();
    checkpoint(f2.pi, { env });
    const c2 = makeCtx("sess-2");
    await f2.emit("session_start", {}, c2.ctx);
    await turn(f2, c2, () => write("crlf.txt", "line1\r\nsecond\r\n"));
    expect(existsSync(attrs)).toBe(true);
    await f2.command(REVERT_FILE_COMMAND, "crlf.txt", c2.ctx);
    expect(readFileSync(join(ws, "crlf.txt"))).toEqual(Buffer.from("line1\r\nline2\r\n"));
  });

  it("API 不完整时不注册", () => {
    const on = vi.fn();
    checkpoint({ on });
    expect(on).not.toHaveBeenCalled();
  });
});
