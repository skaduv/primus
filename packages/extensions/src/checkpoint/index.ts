// primus-checkpoint：检查点与变更清单（技术方案第 15.3、15.4 节、ADR 0026）。
//
// - 每轮第一次修改文件的工具调用（write、edit、命令、带修改或命令工具的子 Agent）放行后、执行前，建 before 快照；
//   这一轮结束时建 after 快照，推送 `primus:changes`。子 Agent 进程不注册本扩展，它们的改动由父进程在这里统一快照。
// - 快照用系统 git 的影子仓库（store.ts）；找不到 git、工作区是磁盘根目录或用户主目录、快照超时，都只把检查点标为不可用，
//   不影响工具调用。
// - 命令：`/primus-revert-file <路径>`、`/primus-restore <检查点 ID | base>`（只在空闲时执行）、
//   `/primus-change-diff <路径>`（推送 `primus:change-diff`）。

import { homedir } from "node:os";
import { dirname, join, parse, resolve } from "node:path";
import {
  CHANGE_DIFF_COMMAND,
  CHANGE_DIFF_WIDGET,
  CHANGES_WIDGET,
  type ChangesData,
  type CheckpointUnavailableReason,
  RESTORE_BASE,
  RESTORE_COMMAND,
  REVERT_FILE_COMMAND,
  SUBAGENT_COMMAND_TOOLS,
  SUBAGENT_EDIT_TOOLS,
  SUBAGENT_TOOL,
} from "@primus/protocol";
import { findGit, type Git, GitError, gitEnv, runGit } from "./git.ts";
import { CheckpointStore, normalizeRel, SerialQueue, sessionKey, workspaceKey } from "./store.ts";

export const TEXT = {
  noGit: "未找到 Git，检查点与“撤销修改”不可用。安装 Git for Windows 后重新打开会话即可启用。",
  workspace: "工作区是磁盘根目录或用户主目录，范围太大，不建检查点。",
  tooLarge: "工作区太大，建检查点超时，本会话不再建检查点。",
  noDataDir: "未设置数据目录，检查点不可用。",
  error: (m: string) => `检查点出错：${m}`,
  busy: "Agent 正在运行，停止后再撤销。",
  usage: {
    revert: `用法：/${REVERT_FILE_COMMAND} <路径>`,
    restore: `用法：/${RESTORE_COMMAND} <检查点 ID | ${RESTORE_BASE}>`,
    diff: `用法：/${CHANGE_DIFF_COMMAND} <路径>`,
  },
  notChanged: (p: string) => `${p} 不在本会话的变更清单里。`,
  reverted: (p: string) => `已撤销本会话对 ${p} 的修改。`,
  noCheckpoint: (id: string) => `找不到检查点 ${id}。`,
  restored: (n: number) => (n ? `已恢复 ${n} 个文件。` : "没有需要恢复的文件。"),
  unavailable: "检查点不可用。",
};

/** 会修改文件的工具 */
const WRITING_TOOLS = new Set<string>([...SUBAGENT_EDIT_TOOLS, ...SUBAGENT_COMMAND_TOOLS]);

/** 这次工具调用会不会修改工作区里的文件（子 Agent 看它申请的工具） */
export function mayWrite(toolName: string, input: unknown): boolean {
  if (WRITING_TOOLS.has(toolName)) return true;
  if (toolName !== SUBAGENT_TOOL) return false;
  const tools = (input as { tools?: unknown } | undefined)?.tools;
  return Array.isArray(tools) && tools.some((t) => typeof t === "string" && WRITING_TOOLS.has(t));
}

/** 工作区范围太大：磁盘根目录或用户主目录 */
export function tooBroad(cwd: string, home: string = homedir()): boolean {
  const p = resolve(cwd);
  if (parse(p).root === p) return true;
  const norm = (s: string) =>
    process.platform === "win32" ? resolve(s).toLowerCase() : resolve(s);
  return norm(p) === norm(home);
}

/** 影子仓库所在目录 `users/<SID>/checkpoints`；没有 PRIMUS_CODING_AGENT_DIR 时为 undefined */
export function checkpointsDir(env: Record<string, string | undefined>): string | undefined {
  const core = env.PRIMUS_CODING_AGENT_DIR;
  return core ? join(dirname(resolve(core)), "checkpoints") : undefined;
}

type WidgetFn = (key: string, lines: string[] | undefined) => void;

interface Ctx {
  cwd?: string;
  hasUI?: boolean;
  isIdle?: () => boolean;
  sessionManager?: { getSessionId?: () => string | undefined; getLeafId?: () => string | null };
  ui?: {
    setWidget?: WidgetFn;
    notify?: (message: string, type?: "info" | "warning" | "error") => void;
  };
}

interface PiLike {
  on: (event: string, handler: (event: never, ctx: Ctx) => unknown) => void;
  registerCommand: (
    name: string,
    options: { description?: string; handler: (args: string, ctx: Ctx) => Promise<void> | void },
  ) => void;
}

function isPi(p: unknown): p is PiLike {
  const x = p as Partial<PiLike> | undefined;
  return typeof x?.on === "function" && typeof x.registerCommand === "function";
}

export interface CheckpointDeps {
  env?: Record<string, string | undefined>;
  /** 找 git 程序（测试替换） */
  findGit?: (env: Record<string, string | undefined>) => Promise<string | undefined>;
  home?: string;
  now?: () => number;
}

interface Active {
  key: string;
  /** 找 git、建 store 的初始化；完成前 store / reason 还没定，调用方先等它 */
  ready: Promise<void>;
  store?: CheckpointStore;
  reason?: CheckpointUnavailableReason;
  message?: string;
  /** 本轮的 before 快照（进行中或已完成）；undefined = 本轮还没有修改文件 */
  turnSnapshot?: Promise<unknown>;
}

export function createCheckpoint(deps: CheckpointDeps = {}) {
  const env = deps.env ?? process.env;
  let gitPath: Promise<string | undefined> | undefined;
  let active: Active | undefined;
  /** 会话索引文件 → 串行队列（跨 store 共享，见 SerialQueue） */
  const queues = new Map<string, SerialQueue>();

  const locateGit = () => {
    gitPath ??= (deps.findGit ?? findGit)(env).catch(() => undefined);
    return gitPath;
  };

  /**
   * 当前会话的检查点状态；会话或工作区变了就换一个。同步登记 `active` 后再异步初始化，
   * 并发的调用（后台的 session_start 发布与紧接着的 tool_call）拿到同一个对象并等同一个 ready，
   * 不会在 store 建好之前就当成“不可用”跳过快照
   */
  async function activeFor(ctx: Ctx): Promise<Active> {
    const cwd = resolve(ctx.cwd ?? process.cwd());
    const sessionId = ctx.sessionManager?.getSessionId?.() || "default";
    const key = `${sessionKey(sessionId)}\0${cwd}`;
    if (active?.key !== key) {
      const next = { key } as Active;
      next.ready = init(next, cwd, sessionId).catch((e: unknown) => {
        next.store = undefined;
        next.reason = "error";
        next.message = TEXT.error(e instanceof Error ? e.message : String(e));
      });
      active = next;
    }
    const a = active;
    await a.ready;
    return a;
  }

  async function init(next: Active, cwd: string, sessionId: string): Promise<void> {
    const root = checkpointsDir(env);
    if (!root) {
      next.reason = "error";
      next.message = TEXT.noDataDir;
      return;
    }
    if (tooBroad(cwd, deps.home)) {
      next.reason = "workspace";
      next.message = TEXT.workspace;
      return;
    }
    const git = await locateGit();
    if (!git) {
      next.reason = "no-git";
      next.message = TEXT.noGit;
      return;
    }
    const gitDir = join(root, workspaceKey(cwd));
    const vars = {
      GIT_DIR: gitDir,
      GIT_WORK_TREE: cwd,
      GIT_INDEX_FILE: join(gitDir, "primus-index", sessionKey(sessionId)),
    };
    const genv = gitEnv(env, vars);
    const run: Git = (args, opts) =>
      // init 在 GIT_DIR 还不存在时执行，cwd 用工作区
      runGit(git, genv, cwd, args, opts);
    // 同一索引文件共用一个串行队列：A→B→A 切换时旧 store 的后台扫描与新 store 的快照不会同时动这个索引
    const indexFile = vars.GIT_INDEX_FILE;
    let queue = queues.get(indexFile);
    if (!queue) {
      queue = new SerialQueue();
      queues.set(indexFile, queue);
    }
    next.store = new CheckpointStore({
      git: run,
      gitDir,
      workTree: cwd,
      sessionId,
      now: deps.now,
      queue,
    });
  }

  /** 出错时把本会话的检查点标为不可用（超时 = 工作区太大） */
  function disable(a: Active, e: unknown): void {
    a.store = undefined;
    if (e instanceof GitError && e.timedOut) {
      a.reason = "too-large";
      a.message = TEXT.tooLarge;
    } else {
      a.reason = "error";
      a.message = TEXT.error(e instanceof Error ? e.message : String(e));
    }
  }

  /** 发布序号：后台发布与轮末发布可能交错完成，只推送比已推送的更新的结果 */
  let publishSeq = 0;
  let publishedSeq = 0;

  async function publish(
    ctx: Ctx,
    a: Active,
    notice?: Omit<NonNullable<ChangesData["notice"]>, "at">,
  ): Promise<void> {
    const setWidget = ctx.ui?.setWidget;
    if (typeof setWidget !== "function") return;
    const seq = ++publishSeq;
    let data: ChangesData;
    if (!a.store) {
      data = { available: false, reason: a.reason, message: a.message, files: [], checkpoints: [] };
    } else {
      try {
        const [{ files, truncated }, checkpoints] = await Promise.all([
          a.store.changes(),
          a.store.checkpoints(),
        ]);
        data = { available: true, files, checkpoints, ...(truncated ? { truncated } : {}) };
      } catch (e) {
        disable(a, e);
        data = {
          available: false,
          reason: a.reason,
          message: a.message,
          files: [],
          checkpoints: [],
        };
      }
    }
    // 会话已切换（另一个 session_start）或已有更新的结果推送过：丢弃这次的旧结果
    if (active !== a || seq < publishedSeq) return;
    publishedSeq = seq;
    if (notice) data.notice = { ...notice, at: (deps.now ?? Date.now)() };
    setWidget(CHANGES_WIDGET, [JSON.stringify({ v: 1, type: "changes", data })]);
  }

  /** session_start 的后台发布（测试与关闭时可等待） */
  let startup: Promise<void> = Promise.resolve();

  /**
   * 会话开始：立即返回，不等 git。Core 在 RPC 模式下启动 / 切换会话时逐个 await 扩展的 session_start，
   * 这里若等找 git、`git add --all` 全量扫描工作区与按提交链重建变更清单，整个 RPC（含 get_messages）都会被卡住。
   * 变更清单在后台算好再推送；之后的 tool_call / turn_end 与它共用 activeFor 的 ready 与 store 的串行队列，顺序不乱。
   */
  function onSessionStart(ctx: Ctx): Promise<void> {
    active = undefined;
    ctx.ui?.setWidget?.(CHANGE_DIFF_WIDGET, undefined);
    const job = activeFor(ctx).then((a) => publish(ctx, a));
    // 后台出错只影响检查点可用性（publish 内部已把出错的 store 标为不可用），不能变成未处理的拒绝
    startup = job.catch(() => undefined);
    return Promise.resolve();
  }

  async function onToolCall(event: { toolName?: string; input?: unknown }, ctx: Ctx) {
    if (!event.toolName || !mayWrite(event.toolName, event.input)) return;
    const a = await activeFor(ctx);
    if (!a.store) return;
    if (!a.turnSnapshot) {
      const store = a.store;
      const entry = ctx.sessionManager?.getLeafId?.() ?? undefined;
      a.turnSnapshot = store.before(entry, undefined).catch((e) => disable(a, e));
    }
    // 快照完成后才放行执行（同一轮的其他调用等同一个快照）；出错不阻止工具调用
    await a.turnSnapshot;
  }

  async function onTurnEnd(ctx: Ctx): Promise<void> {
    const a = active;
    if (!a?.turnSnapshot) return;
    await a.turnSnapshot;
    a.turnSnapshot = undefined;
    if (a.store) await a.store.after().catch((e) => disable(a, e));
    await publish(ctx, a);
  }

  type Level = "info" | "warning" | "error";

  /** 命令的结果：notify 之外，随变更清单推送一条提示（前端没有通用的通知区） */
  async function report(ctx: Ctx, a: Active, message: string, type: Level): Promise<void> {
    ctx.ui?.notify?.(message, type);
    await publish(ctx, a, { type, message });
  }

  const errText = (e: unknown) => TEXT.error(e instanceof Error ? e.message : String(e));

  async function revertFile(args: string, ctx: Ctx): Promise<void> {
    const a = await activeFor(ctx);
    const path = normalizeRel(args);
    if (!path) return report(ctx, a, TEXT.usage.revert, "warning");
    if (ctx.isIdle && !ctx.isIdle()) return report(ctx, a, TEXT.busy, "warning");
    if (!a.store) return report(ctx, a, a.message ?? TEXT.unavailable, "warning");
    try {
      const ok = await a.store.revertFile(path);
      await report(
        ctx,
        a,
        ok ? TEXT.reverted(path) : TEXT.notChanged(path),
        ok ? "info" : "warning",
      );
    } catch (e) {
      await report(ctx, a, errText(e), "error");
    }
  }

  async function restore(args: string, ctx: Ctx): Promise<void> {
    const a = await activeFor(ctx);
    const target = args.trim();
    if (!target) return report(ctx, a, TEXT.usage.restore, "warning");
    if (ctx.isIdle && !ctx.isIdle()) return report(ctx, a, TEXT.busy, "warning");
    if (!a.store) return report(ctx, a, a.message ?? TEXT.unavailable, "warning");
    try {
      const n = await a.store.restore(target);
      if (n === undefined) await report(ctx, a, TEXT.noCheckpoint(target), "warning");
      else await report(ctx, a, TEXT.restored(n), "info");
    } catch (e) {
      await report(ctx, a, errText(e), "error");
    }
  }

  async function changeDiff(args: string, ctx: Ctx): Promise<void> {
    const a = await activeFor(ctx);
    const path = normalizeRel(args);
    if (!path) return report(ctx, a, TEXT.usage.diff, "warning");
    if (!a.store) return report(ctx, a, a.message ?? TEXT.unavailable, "warning");
    try {
      const data = await a.store.diff(path);
      if (!data) {
        ctx.ui?.setWidget?.(CHANGE_DIFF_WIDGET, undefined);
        return report(ctx, a, TEXT.notChanged(path), "warning");
      }
      ctx.ui?.setWidget?.(CHANGE_DIFF_WIDGET, [
        JSON.stringify({ v: 1, type: "change-diff", data }),
      ]);
    } catch (e) {
      await report(ctx, a, errText(e), "error");
    }
  }

  return {
    onSessionStart,
    onToolCall,
    onTurnEnd,
    revertFile,
    restore,
    changeDiff,
    /** 等 session_start 的后台发布完成（测试用） */
    settled: () => startup,
  };
}

export default function checkpoint(pi: unknown, deps: CheckpointDeps = {}): void {
  if (!isPi(pi)) return;
  const c = createCheckpoint(deps);
  // 扩展事件里的异常不能影响会话：一律吞掉（检查点只是可用 / 不可用）
  const safe =
    <A extends unknown[]>(fn: (...a: A) => Promise<unknown>) =>
    async (...a: A) => {
      try {
        await fn(...a);
      } catch {
        // 忽略
      }
    };
  pi.on(
    "session_start",
    safe((_e: never, ctx: Ctx) => c.onSessionStart(ctx)),
  );
  pi.on(
    "tool_call",
    safe((event: never, ctx: Ctx) =>
      c.onToolCall(event as { toolName?: string; input?: unknown }, ctx),
    ),
  );
  pi.on(
    "turn_end",
    safe((_e: never, ctx: Ctx) => c.onTurnEnd(ctx)),
  );
  // 被停止时 turn_end 可能不来：一次运行结束时补上 after 快照
  pi.on(
    "agent_end",
    safe((_e: never, ctx: Ctx) => c.onTurnEnd(ctx)),
  );
  pi.registerCommand(REVERT_FILE_COMMAND, {
    description: "撤销本会话对一个文件的修改",
    handler: (args, ctx) => c.revertFile(args, ctx),
  });
  pi.registerCommand(RESTORE_COMMAND, {
    description: "把工作区恢复到本会话的某个检查点",
    handler: (args, ctx) => c.restore(args, ctx),
  });
  pi.registerCommand(CHANGE_DIFF_COMMAND, {
    description: "查看本会话对一个文件的修改",
    handler: (args, ctx) => c.changeDiff(args, ctx),
  });
}
