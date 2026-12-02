import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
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
import { type Git, gitEnv, runGit } from "./git.ts";
import checkpoint, { checkpointsDir, mayWrite, TEXT, tooBroad } from "./index.ts";
import {
  CheckpointStore,
  parseAfterCommits,
  parseNumstat,
  parseRaw,
  parseTouchedLog,
  SerialQueue,
  sessionKey,
  workspaceKey,
} from "./store.ts";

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

/**
 * 会话开始：session_start 本身立即返回（不等 git），变更清单在后台推送；等推送到了再继续，
 * 与原先“await 完 session_start 就有数据”的断言保持一致
 */
async function start(f: ReturnType<typeof fakePi>, c: ReturnType<typeof makeCtx>) {
  await f.emit("session_start", {}, c.ctx);
  await vi.waitFor(() => {
    if (!c.widgets.has(CHANGES_WIDGET)) throw new Error("变更清单还没推送");
  });
}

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
    await start(f, c);
    expect(c.changes()).toMatchObject({ available: false, reason: "no-git", message: TEXT.noGit });
    await turn(f, c, () => write("a.txt", "x"));
    expect(c.changes().available).toBe(false);
  });

  it("工作区是用户主目录时不建快照", async () => {
    const f = fakePi();
    checkpoint(f.pi, { env, home: ws });
    const c = makeCtx();
    await start(f, c);
    expect(c.changes()).toMatchObject({ available: false, reason: "workspace" });
  });

  it("变更清单只列 Agent 改过的文件；用户两轮之间改的不计入；忽略 node_modules 与 .gitignore", async () => {
    write("a.txt", "one\ntwo\n");
    write("user.txt", "u\n");
    write(".gitignore", "*.log\n");
    const f = fakePi();
    checkpoint(f.pi, { env });
    const c = makeCtx();
    await start(f, c);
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
    await start(f, c);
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
    await start(f, c);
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
    await start(f, c);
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
    await start(f, other);
    await turn(f, other, () => write("c.txt", "c\n"));
    await f.command(RESTORE_COMMAND, second.id, other.ctx);
    expect(other.notes.at(-1)?.message).toBe(TEXT.noCheckpoint(second.id));
  });

  it("申请了修改工具的子 Agent 改的文件计入；会话恢复后按提交链重建变更清单", async () => {
    write("a.txt", "a\n");
    const f = fakePi();
    checkpoint(f.pi, { env });
    const c = makeCtx();
    await start(f, c);
    await turn(f, c, () => write("a.txt", "by subagent\n"), "subagent", {
      task: "改 a",
      tools: ["read", "edit"],
    });
    expect(c.changes().files.map((x) => x.path)).toEqual(["a.txt"]);

    // 新进程（会话重新打开）
    const f2 = fakePi();
    checkpoint(f2.pi, { env });
    const c2 = makeCtx();
    await start(f2, c2);
    expect(c2.changes().files.map((x) => x.path)).toEqual(["a.txt"]);
    expect(c2.changes().checkpoints).toHaveLength(1);
  });

  it("同一轮多次修改只建一个检查点；git 出错时标为不可用而不抛出", async () => {
    write("a.txt", "a\n");
    const f = fakePi();
    checkpoint(f.pi, { env });
    const c = makeCtx();
    await start(f, c);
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
    await start(broken, b);
    await expect(turn(broken, b, () => write("a.txt", "c\n"))).resolves.toBeUndefined();
    expect(b.changes()).toMatchObject({ available: false, reason: "error" });
  });

  it("工作区含 .gitattributes（text eol=crlf）时保留原始 CRLF 字节并正常输出文本 Diff，已有影子仓库也会补写属性", async () => {
    write(".gitattributes", "* text eol=crlf\n");
    write("crlf.txt", "line1\r\nline2\r\n");
    const f = fakePi();
    checkpoint(f.pi, { env });
    const c = makeCtx();
    await start(f, c);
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
    await start(f2, c2);
    await turn(f2, c2, () => write("crlf.txt", "line1\r\nsecond\r\n"));
    expect(existsSync(attrs)).toBe(true);
    await f2.command(REVERT_FILE_COMMAND, "crlf.txt", c2.ctx);
    expect(readFileSync(join(ws, "crlf.txt"))).toEqual(Buffer.from("line1\r\nline2\r\n"));
  });

  it("session_start 不等 git 就返回；初始化完成前到来的 tool_call 仍先建快照", async () => {
    write("a.txt", "a\n");
    let release: (git: string | undefined) => void = () => undefined;
    const gate = new Promise<string | undefined>((r) => {
      release = r;
    });
    const f = fakePi();
    checkpoint(f.pi, { env, findGit: () => gate });
    const c = makeCtx();
    // 找 git 被卡住时 session_start 也立即完成（Core 的 RPC 不被阻塞）
    await expect(f.emit("session_start", {}, c.ctx)).resolves.toBeUndefined();
    expect(c.widgets.has(CHANGES_WIDGET)).toBe(false);

    // 初始化还没完成就来了修改文件的调用：它要等初始化与 before 快照，不能当成“不可用”直接放行
    await f.emit("turn_start", {}, c.ctx);
    let toolDone = false;
    const tool = f.emit("tool_call", { toolName: "edit", input: {} }, c.ctx).then(() => {
      toolDone = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(toolDone).toBe(false);
    release("git");
    await tool;
    write("a.txt", "changed\n");
    await f.emit("turn_end", {}, c.ctx);
    await vi.waitFor(() => {
      expect(c.changes().files.map((x) => x.path)).toEqual(["a.txt"]);
    });
    expect(c.changes().checkpoints).toHaveLength(1);
  });

  it("切换会话后，上一个会话迟到的后台结果不覆盖当前会话", async () => {
    write("a.txt", "a\n");
    let release: (git: string | undefined) => void = () => undefined;
    const gate = new Promise<string | undefined>((r) => {
      release = r;
    });
    const f = fakePi();
    checkpoint(f.pi, { env, findGit: () => gate });
    const shared = makeCtx("sess-old");
    await f.emit("session_start", {}, shared.ctx);
    // 同一个 Core 换到另一个会话（ctx 复用同一个 UI）
    const sid = { id: "sess-new" };
    const next = {
      ...shared.ctx,
      sessionManager: { getSessionId: () => sid.id, getLeafId: () => "e1" },
    };
    await f.emit("session_start", {}, next);
    release("git");
    await vi.waitFor(() => {
      expect(shared.widgets.has(CHANGES_WIDGET)).toBe(true);
    });
    // 只推送了一次（新会话的），旧会话的后台结果被丢弃
    const all = shared.widgets.get(CHANGES_WIDGET) as ChangesData;
    expect(all).toEqual({ available: true, files: [], checkpoints: [] });
  });

  it("会话索引引用的对象被 prune 删掉后，下一次快照按 head 重建索引，检查点照常可用、已跟踪的被忽略文件不丢", async () => {
    write("a.txt", "a\n");
    const f = fakePi();
    checkpoint(f.pi, { env });
    const c = makeCtx();
    await start(f, c);
    await turn(f, c, () => write("a.txt", "a2\n"));
    // 用户在两轮之间新建的文件：只被变更清单写的树（不进提交链）暂存进会话索引
    write("user-only.txt", "只在会话索引里\n");
    // mtime 放到过去：索引里的条目不算“racily clean”，git add 不会重新哈希（stat 没变就复用条目）
    const past = new Date(Date.now() - 3600_000);
    utimesSync(join(ws, "user-only.txt"), past, past);
    const f2 = fakePi();
    checkpoint(f2.pi, { env });
    const c2 = makeCtx();
    await start(f2, c2);
    const gitDir = join(root, "data", "users", "S-1", "checkpoints", workspaceKey(ws));
    const sha = execFileSync("git", ["hash-object", join(ws, "user-only.txt")], {
      encoding: "utf8",
    }).trim();
    const loose = join(gitDir, "objects", sha.slice(0, 2), sha.slice(2));
    expect(existsSync(loose)).toBe(true);
    // 模拟后台维护的 git prune 删掉了这个不可达对象
    rmSync(loose, { force: true });
    // 已跟踪的文件后来被 .gitignore 忽略：重建索引后仍照常跟踪，不会显示成删除；
    // 只在会话索引里（不在 head 里）的文件同样被忽略后，重建时强制重新暂存，Agent 随后的修改照常记录
    write(".gitignore", "a.txt\nuser-only.txt\n");
    await turn(f2, c2, () => {
      write("a.txt", "a3\n");
      write("user-only.txt", "Agent 改了\n");
    });
    expect(c2.changes()).toMatchObject({ available: true });
    expect(c2.changes().checkpoints).toHaveLength(2);
    expect(c2.changes().files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "a.txt", status: "modified" }),
        // 相对会话基线是新增
        expect.objectContaining({ path: "user-only.txt", status: "added" }),
      ]),
    );
    expect(c2.changes().files).toHaveLength(2);
    expect(existsSync(loose)).toBe(true);
    expect(readdirSync(gitDir).filter((n) => n.startsWith("primus-restage-"))).toEqual([]);
  });

  it("共享同一会话索引的 store 串行执行 git（A→B→A 切换时新旧 store 不会同时操作索引）", async () => {
    const gitDir = join(root, "shadow");
    mkdirSync(gitDir, { recursive: true });
    writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/main\n");
    let inFlight = 0;
    let peak = 0;
    const git: Git = async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
      return { stdout: Buffer.from(""), stderr: "" };
    };
    const make = (queue?: SerialQueue) =>
      new CheckpointStore({ git, gitDir, workTree: ws, sessionId: "sess-1", queue });
    const queue = new SerialQueue();
    await Promise.all([make(queue).checkpoints(), make(queue).checkpoints()]);
    expect(peak).toBe(1);
    peak = 0;
    await Promise.all([make().checkpoints(), make().checkpoints()]);
    expect(peak).toBe(2);
  });

  it("按批 git log --no-walk 重建的“Agent 改过的文件”与逐轮 diff-tree 的旧算法一致；输出超限时拆批", async () => {
    write("a.txt", "a\n");
    write("keep.txt", "k\n");
    write("dir/old.txt", "o\n");
    const f = fakePi();
    checkpoint(f.pi, { env });
    const c = makeCtx();
    await start(f, c);
    // Windows 文件名不允许 `:` 与控制字符；解析器对这类路径的处理另有纯函数用例
    const weird = process.platform === "win32" ? "weird name.txt" : ":colon\u0001name.txt";
    await turn(f, c, () => {
      write("a.txt", "a2\n");
      write("带 空格/新 文件.txt", "n\n");
      write(weird, "weird\n");
    });
    write("user-between.txt", "u\n");
    await turn(f, c, () => {
      rmSync(join(ws, "dir", "old.txt"));
      write("b.txt", "b\n");
    });
    // 没有改动的一轮（before 与 after 相同）
    await turn(f, c, () => undefined);
    await turn(f, c, () => write("a.txt", "a3\n"), "bash");

    const gitDir = join(root, "data", "users", "S-1", "checkpoints", workspaceKey(ws));
    const git = (args: string[]) =>
      execFileSync("git", args, {
        env: gitEnv(process.env, { GIT_DIR: gitDir, GIT_WORK_TREE: ws }),
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
      });
    const head = "refs/primus/sess-1/head";

    // 旧算法：逐个 after 提交与它的父提交做 diff-tree
    const expected = new Set<string>();
    const log = git(["log", "--first-parent", "--format=%H%x00%P%x00%B%x01", head]);
    for (const rec of log.split("\x01")) {
      const [id, parent, body] = rec.replace(/^\n/, "").split("\0");
      if (!id || !parent || !/kind: after/.test(body ?? "")) continue;
      const raw = git([
        "diff-tree",
        "-r",
        "-z",
        "--no-renames",
        "--raw",
        `${parent}^{tree}`,
        `${id}^{tree}`,
      ]);
      for (const e of parseRaw(raw)) expected.add(e.path);
    }

    // 新算法：先列提交（不带差异），再对 after 快照批量 git log --no-walk --raw
    const afters = parseAfterCommits(
      git(["log", "--first-parent", "--format=%H%x00%P%x00%B%x01", head]),
    );
    expect(afters).toHaveLength(4);
    const batched = parseTouchedLog(
      git([
        "log",
        "--no-walk=unsorted",
        "--no-color",
        "--raw",
        "-z",
        "--no-renames",
        "--format=%x01%H%x00%P%x00%B%x00",
        ...afters,
      ]),
    );
    expect(new Set(batched)).toEqual(expected);
    expect([...expected].sort()).toEqual(
      [weird, "a.txt", "b.txt", "dir/old.txt", "带 空格/新 文件.txt"].sort(),
    );

    // 会话重新打开（新进程）时按提交链重建的变更清单同样不含用户两轮之间改的文件
    const f2 = fakePi();
    checkpoint(f2.pi, { env });
    const c2 = makeCtx();
    await start(f2, c2);
    expect(c2.changes().files.map((x) => x.path)).toEqual(
      ["a.txt", "b.txt", "dir/old.txt", weird, "带 空格/新 文件.txt"].sort(),
    );

    // 一批输出超过 maxBuffer（个别轮次改了极多文件）时对半拆开重取，结果不变；
    // 列提交那一步不带差异，before 快照（用户两轮之间的改动）的差异从不输出
    const real: Git = (args, opts) =>
      runGit(
        "git",
        gitEnv(process.env, {
          GIT_DIR: gitDir,
          GIT_WORK_TREE: ws,
          GIT_INDEX_FILE: join(gitDir, "primus-index", "sess-1"),
        }),
        ws,
        args,
        opts,
      );
    const batches: number[] = [];
    const split: Git = async (args, opts) => {
      if (args[0] === "log") {
        expect(args.includes("--raw")).toBe(args.includes("--no-walk=unsorted"));
      }
      if (args[1] === "--no-walk=unsorted") {
        const n = args.filter((a) => /^[0-9a-f]{40,64}$/.test(a)).length;
        batches.push(n);
        if (n > 1) {
          throw Object.assign(new Error("stdout maxBuffer length exceeded"), {
            code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
          });
        }
      }
      return real(args, opts);
    };
    const store = new CheckpointStore({ git: split, gitDir, workTree: ws, sessionId: "sess-1" });
    expect((await store.changes()).files.map((x) => x.path).sort()).toEqual([...expected].sort());
    expect(batches[0]).toBe(4);
    expect(batches.filter((n) => n === 1)).toHaveLength(4);
  });

  it("parseTouchedLog 跳过 before 快照、根提交与 gitlink", () => {
    const rec = (id: string, parent: string, kind: string, raw: string) =>
      `\x01${id}\0${parent}\0Primus checkpoint\n\nkind: ${kind}\n\0\0${raw ? `\n${raw}` : ""}`;
    const out =
      rec(
        "c3",
        "c2",
        "after",
        ":100644 100644 a b M\0x.txt\0:100644 100644 a b A\0\x01:odd\0:160000 160000 a b M\0sub\0",
      ) +
      rec("c2", "c1", "before", ":100644 100644 a b M\0user.txt\0") +
      rec("c1", "", "after", ":000000 100644 0 b A\0root.txt\0");
    expect(parseTouchedLog(out)).toEqual(["x.txt", "\x01:odd"]);
  });

  it("API 不完整时不注册", () => {
    const on = vi.fn();
    checkpoint({ on });
    expect(on).not.toHaveBeenCalled();
  });
});
