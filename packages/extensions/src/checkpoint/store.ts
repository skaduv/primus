// 一个会话在一个工作区上的检查点（ADR 0026）。
//
// 影子仓库：每个工作区一个裸仓库 `checkpoints/<工作区hash>`，work-tree 指向工作区，遵守工作区的 .gitignore，
// 另外在 info/exclude 里排除 node_modules、target 等大目录。会话之间互不干扰：每个会话一个索引文件
// `primus-index/<会话>`、一组引用 `refs/primus/<会话>/{base,head}`。
//
// 提交链（head 指向最新）：每轮第一次修改文件之前建一个 before 快照（检查点，记会话条目 ID），这一轮结束时
// 建一个 after 快照；before→after 之间变了的文件就是 Agent 这一轮改的（包括命令与子 Agent 造成的改动）。
// base 是本会话第一个 before 快照。变更清单 = 历轮 Agent 改过的文件里、与 base 相比仍有差异的那些；
// 用户自己在两轮之间改的文件不计入。

import { createHash } from "node:crypto";
import { existsSync, lstatSync } from "node:fs";
import { chmod, mkdir, readdir, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  CHANGE_DIFF_MAX_BYTES,
  CHANGES_MAX_FILES,
  CHECKPOINTS_MAX,
  type ChangeDiffData,
  type ChangedFile,
  type ChangeStatus,
  type CheckpointInfo,
  RESTORE_BASE,
} from "@primus/protocol";
import type { Git } from "./git.ts";

/** 影子仓库额外排除的目录（工作区的 .gitignore 照常生效） */
export const DEFAULT_EXCLUDES = [
  "node_modules/",
  "target/",
  ".venv/",
  "__pycache__/",
  ".DS_Store",
  "Thumbs.db",
];

/** 建快照（git add -A）的超时：超过即认为工作区太大，本会话不再建快照 */
export const SNAPSHOT_TIMEOUT_MS = 120_000;
/** 重建“Agent 改过的文件”时最多回看的轮数 */
const MAX_REPLAY_TURNS = 500;
/** 子模块 / 内嵌仓库（gitlink）：不追踪、不恢复 */
const GITLINK = "160000";

/** 工作区 → 影子仓库目录名：规范化路径（Windows 不区分大小写）的 sha256 前 16 位 */
export function workspaceKey(cwd: string, platform: NodeJS.Platform = process.platform): string {
  let p = resolve(cwd);
  if (platform === "win32") p = p.toLowerCase();
  return createHash("sha256").update(p).digest("hex").slice(0, 16);
}

/** 会话 ID → 引用与索引文件名：只留安全字符，否则取哈希 */
export function sessionKey(sessionId: string): string {
  return /^[A-Za-z0-9_-]{1,80}$/.test(sessionId)
    ? sessionId
    : `s-${createHash("sha256").update(sessionId).digest("hex").slice(0, 24)}`;
}

/** 提交信息：首行固定，其后是键值行 */
export function commitMessage(meta: Record<string, string | number | undefined>): string {
  const lines = Object.entries(meta)
    .filter(([, v]) => v !== undefined && v !== "")
    .map(([k, v]) => `${k}: ${String(v).replace(/[\r\n]/g, " ")}`);
  return `Primus checkpoint\n\n${lines.join("\n")}\n`;
}

export function parseMessage(body: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of body.split("\n")) {
    const m = /^([a-z]+): (.*)$/.exec(line.trim());
    if (m?.[1] !== undefined && m[2] !== undefined) out[m[1]] = m[2];
  }
  return out;
}

/** diff-tree -z --raw 的一项 */
interface RawEntry {
  srcMode: string;
  dstMode: string;
  status: string;
  path: string;
}

/** 解析 `git diff-tree -r -z --no-renames --raw`（每项：`:mode mode sha sha X\0path\0`） */
export function parseRaw(out: string): RawEntry[] {
  const parts = out.split("\0");
  const entries: RawEntry[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const head = (parts[i] ?? "").replace(/^\n/, "");
    const path = parts[i + 1];
    if (!head.startsWith(":") || !path) break;
    const [srcMode = "", dstMode = "", , , status = "M"] = head.slice(1).split(" ");
    entries.push({ srcMode, dstMode, status: status[0] ?? "M", path });
  }
  return entries;
}

/** 解析 `git diff-tree -r -z --no-renames --numstat`（每项：`增\t删\tpath\0`；二进制为 `-\t-`） */
export function parseNumstat(out: string): Map<string, { add?: number; del?: number }> {
  const map = new Map<string, { add?: number; del?: number }>();
  for (const item of out.split("\0")) {
    const [, add, del, path] = /^\n?(-|\d+)\t(-|\d+)\t(.+)$/s.exec(item) ?? [];
    if (!path) continue;
    map.set(path, add === "-" ? {} : { add: Number(add), del: Number(del) });
  }
  return map;
}

/**
 * 解析 `git log --raw -z --no-renames --format=%x01%H%x00%P%x00%B%x00`（`--no-walk` 列出的若干提交，或沿 `--first-parent`）：
 * 每个提交是 `\x01<id>\0<父>\0<正文>\0`，随后是它相对第一个父提交的 raw 项 `:mode mode sha sha X\0path\0`。
 * 返回所有 after 快照（有父提交）里变了的路径，去掉 gitlink；与逐对 `diff-tree <before> <after>` 的结果相同。
 * 按 NUL 分段顺序扫描，路径紧跟在 raw 头之后整段读取，路径里出现 `\x01` 或 `:` 也不会被误认成提交或 raw 头
 */
export function parseTouchedLog(out: string): string[] {
  const parts = out.split("\0");
  const paths: string[] = [];
  let inAfter = false;
  let i = 0;
  while (i < parts.length) {
    const token = (parts[i] ?? "").replace(/^\n/, "");
    if (token.startsWith("\x01")) {
      const parent = parts[i + 1] ?? "";
      const body = parts[i + 2] ?? "";
      inAfter = parent !== "" && parseMessage(body).kind === "after";
      i += 3;
      continue;
    }
    if (token.startsWith(":")) {
      const path = parts[i + 1];
      i += 2;
      if (!inAfter || !path) continue;
      const [srcMode = "", dstMode = ""] = token.slice(1).split(" ");
      if (srcMode !== GITLINK && dstMode !== GITLINK) paths.push(path);
      continue;
    }
    i += 1;
  }
  return paths;
}

/**
 * 解析 `git log --first-parent --format=%H%x00%P%x00%B%x01`（不带差异）：有父提交的 after 快照 id，从新到旧
 */
export function parseAfterCommits(out: string): string[] {
  const ids: string[] = [];
  for (const rec of out.split("\x01")) {
    const [id, parent, body] = rec.replace(/^\n/, "").split("\0");
    if (!id || !parent) continue;
    if (parseMessage(body ?? "").kind === "after") ids.push(id);
  }
  return ids;
}

/**
 * 重建“Agent 改过的文件”时一次 `git log --no-walk --raw` 处理的 after 快照数：每批输出只含这几轮 Agent 的改动，
 * 不随会话长度增长，也不含用户在两轮之间的改动（before 快照的差异根本不输出）
 */
export const TOUCHED_BATCH = 25;

/** execFile 输出超过 maxBuffer */
const isMaxBuffer = (e: unknown) =>
  (e as { code?: unknown }).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";

const statusOf = (s: string): ChangeStatus =>
  s === "A" ? "added" : s === "D" ? "deleted" : "modified";

/** 相对路径 → 工作区内的绝对路径；越界（绝对路径、..）返回 undefined */
export function insidePath(root: string, rel: string): string | undefined {
  if (!rel || rel.includes("\0") || isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) return undefined;
  const abs = resolve(root, rel);
  const r = relative(resolve(root), abs);
  if (!r || r.startsWith("..") || isAbsolute(r)) return undefined;
  return abs;
}

/** 前端给的路径统一成 git 的写法（`/` 分隔，去掉开头的 ./） */
export const normalizeRel = (p: string) =>
  p
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(\.\/)+/, "");

/**
 * 串行队列。同一会话索引上的 git 操作必须串行：`git add` 抢不到 index.lock 时会被 --ignore-errors 吞掉，
 * 随后的 write-tree 就会用旧索引、漏掉改动。会话或工作区切走再切回（A→B→A）时会新建 store，
 * 旧 store 的后台任务可能还在跑，所以队列按索引文件共享，而不是每个 store 一个
 */
export class SerialQueue {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn, fn);
    this.tail = next.catch(() => undefined);
    return next;
  }
}

export interface StoreOptions {
  git: Git;
  /** 影子仓库目录 */
  gitDir: string;
  /** 工作区 */
  workTree: string;
  sessionId: string;
  now?: () => number;
  /** 与操作同一会话索引的其他 store 共享的串行队列；缺省每个 store 自己一个 */
  queue?: SerialQueue;
}

/**
 * 一个会话的检查点。所有 git 操作串行执行（同一会话的并行工具调用、命令不会交错）；
 * 方法出错时抛出，由调用方决定是否把检查点标为不可用
 */
export class CheckpointStore {
  readonly key: string;
  private readonly git: Git;
  private readonly now: () => number;
  private readonly queue: SerialQueue;
  /** 历轮 Agent 改过的文件（懒加载：第一次需要时按提交链重建） */
  private touched: Set<string> | undefined;

  constructor(private readonly opts: StoreOptions) {
    this.git = opts.git;
    this.key = sessionKey(opts.sessionId);
    this.now = opts.now ?? Date.now;
    this.queue = opts.queue ?? new SerialQueue();
  }

  get workTree(): string {
    return this.opts.workTree;
  }

  private get baseRef() {
    return `refs/primus/${this.key}/base`;
  }
  private get headRef() {
    return `refs/primus/${this.key}/head`;
  }

  /** 串行执行 */
  private run<T>(fn: () => Promise<T>): Promise<T> {
    return this.queue.run(fn);
  }

  private async text(args: string[], timeoutMs?: number): Promise<string> {
    return (await this.git(args, { timeoutMs })).stdout.toString("utf8");
  }

  private attributesReady = false;

  /** 影子仓库不存在时建一个裸仓库并写入排除规则；已有仓库也会补写属性覆盖工作区 .gitattributes */
  private async ensureRepo(): Promise<void> {
    await mkdir(join(this.opts.gitDir, "primus-index"), { recursive: true });
    if (!existsSync(join(this.opts.gitDir, "HEAD"))) {
      await mkdir(this.opts.gitDir, { recursive: true });
      await this.git(["init", "--bare", "--quiet", this.opts.gitDir], { bare: true });
      await mkdir(join(this.opts.gitDir, "info"), { recursive: true });
      await writeFile(
        join(this.opts.gitDir, "info", "exclude"),
        `# Primus 检查点：工作区的 .gitignore 之外再排除这些\n${DEFAULT_EXCLUDES.join("\n")}\n`,
      );
      await writeFile(join(this.opts.gitDir, "primus-workspace"), `${this.opts.workTree}\n`);
    }
    if (!this.attributesReady) {
      await mkdir(join(this.opts.gitDir, "info"), { recursive: true });
      await writeFile(
        join(this.opts.gitDir, "info", "attributes"),
        "# Primus 检查点：覆盖工作区 .gitattributes 的行尾与过滤转换，保留原始字节；不用 -text 以保证 diff() 输出文本差异\n* !text !eol -filter -ident -working-tree-encoding\n",
      );
      this.attributesReady = true;
    }
  }

  private async resolveRef(ref: string): Promise<string | undefined> {
    try {
      return (await this.text(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])).trim();
    } catch {
      return undefined;
    }
  }

  private get indexFile() {
    return join(this.opts.gitDir, "primus-index", this.key);
  }

  private async addAll(): Promise<void> {
    await this.git(["add", "--all", "--ignore-errors", "--", "."], {
      timeoutMs: SNAPSHOT_TIMEOUT_MS,
    }).catch((e) => {
      // --ignore-errors：个别文件读不了（被占用）时 git 仍写入其余文件但以非零退出；超时照常抛出
      if ((e as { timedOut?: boolean }).timedOut) throw e;
    });
  }

  /**
   * 把工作区当前状态写成树（不建提交）。changes() / diff() / restore() 写的树不进提交链，
   * 其中的对象不可达；后台维护的 `git prune` 只把引用当根，过了宽限期就会删掉它们，而会话索引里
   * stat 没变的条目仍指着这些对象，write-tree 会报缺对象。此时按 head 快照（引用可达，不会被删）重建会话索引，
   * 再重新暂存一次：
   * - read-tree 写入的条目没有 stat 信息，随后的 `git add --all` 会重新读取并哈希每个文件，补回被删的对象；
   * - 已跟踪、后来才被 .gitignore 忽略的文件仍在 head 的树里，照常跟踪（忽略规则只管未跟踪文件）；
   * - 个别文件读不了时保留 head 里的版本，与平常 `--ignore-errors` 的行为一致，不会从快照里消失；
   * - 只在会话索引里、不在 head 里的已跟踪文件（例如两轮之间新建、后来又被忽略的）：重建前记下原索引的路径，
   *   重建后对其中仍存在、却没回到索引的文件强制重新暂存，照常跟踪（不对整个工作区强制添加）。
   * 还没有 head（本会话第一个快照）时才清空索引从头暂存
   */
  private async currentTree(): Promise<string> {
    await this.addAll();
    try {
      return (await this.text(["write-tree"])).trim();
    } catch (e) {
      if ((e as { timedOut?: boolean }).timedOut) throw e;
      const tracked = await this.indexPaths();
      const head = await this.resolveRef(this.headRef);
      if (head) await this.git(["read-tree", `${head}^{tree}`]);
      else await rm(this.indexFile, { force: true });
      await this.addAll();
      await this.restage(tracked);
      return (await this.text(["write-tree"])).trim();
    }
  }

  /** 会话索引里的路径（相对工作区根）；索引读不了时为空 */
  private async indexPaths(): Promise<string[]> {
    try {
      const out = await this.text(["ls-files", "-z", "--cached", "--full-name"]);
      return out.split("\0").filter(Boolean);
    } catch {
      return [];
    }
  }

  /** 把重建索引后丢掉的已跟踪路径中仍存在的文件强制重新暂存（被忽略的也照常跟踪） */
  private async restage(tracked: string[]): Promise<void> {
    if (tracked.length === 0) return;
    const now = new Set(await this.indexPaths());
    // 只要仍是文件（或链接）的：原来的文件现在成了目录时不强制添加，免得把被忽略的整棵子树加进来
    const dropped = tracked.filter((p) => {
      if (now.has(p)) return false;
      const st = lstatSync(join(this.opts.workTree, ...p.split("/")), { throwIfNoEntry: false });
      return st !== undefined && (st.isFile() || st.isSymbolicLink());
    });
    if (dropped.length === 0) return;
    // 路径可能很多：写成 NUL 分隔的 pathspec 文件（放在影子仓库里，C2），按字面、从工作区根匹配
    const list = join(this.opts.gitDir, `primus-restage-${this.key}`);
    await writeFile(list, dropped.map((p) => `:(top,literal)${p}\0`).join(""));
    try {
      await this.git(
        [
          "add",
          "--force",
          "--ignore-errors",
          `--pathspec-from-file=${list}`,
          "--pathspec-file-nul",
        ],
        { timeoutMs: SNAPSHOT_TIMEOUT_MS },
      ).catch((e) => {
        // 失败（例如期间有文件被删、pathspec 不再匹配，或 git 早于 2.25 不支持 --pathspec-from-file）时
        // 退回不重新暂存：与改动前的行为相同，这些文件这次不进快照；超时照常抛出
        if ((e as { timedOut?: boolean }).timedOut) throw e;
      });
    } finally {
      await rm(list, { force: true });
    }
  }

  private async commit(
    tree: string,
    parent: string | undefined,
    meta: Record<string, string | number | undefined>,
  ): Promise<string> {
    const args = ["commit-tree", tree];
    if (parent) args.push("-p", parent);
    args.push("-m", commitMessage(meta));
    const id = (await this.text(args)).trim();
    await this.git(["update-ref", this.headRef, id, ...(parent ? [parent] : [])]);
    return id;
  }

  /** 两棵树之间变了的文件（去掉 gitlink） */
  private async changedBetween(a: string, b: string): Promise<RawEntry[]> {
    if (a === b) return [];
    const out = await this.text(["diff-tree", "-r", "-z", "--no-renames", "--raw", a, b]);
    return parseRaw(out).filter((e) => e.srcMode !== GITLINK && e.dstMode !== GITLINK);
  }

  /**
   * 一轮第一次修改文件之前：建 before 快照（检查点）。工作区与上一个快照相同时也建一个新提交，
   * 好让每个检查点都对应一条会话条目
   */
  before(entryId: string | undefined, turn: number | undefined): Promise<string> {
    return this.run(async () => {
      await this.ensureRepo();
      const tree = await this.currentTree();
      const head = await this.resolveRef(this.headRef);
      const id = await this.commit(tree, head, {
        kind: "before",
        session: this.opts.sessionId,
        entry: entryId,
        turn,
        time: this.now(),
      });
      if (!(await this.resolveRef(this.baseRef))) await this.git(["update-ref", this.baseRef, id]);
      return id;
    });
  }

  /** 一轮结束：建 after 快照，记下这一轮 Agent 改过的文件。这一轮没有 before 快照时什么都不做 */
  after(): Promise<void> {
    return this.run(async () => {
      const head = await this.resolveRef(this.headRef);
      if (!head) return;
      const kind = parseMessage(await this.text(["log", "-1", "--format=%B", head])).kind;
      if (kind !== "before") return;
      const tree = await this.currentTree();
      await this.commit(tree, head, {
        kind: "after",
        session: this.opts.sessionId,
        time: this.now(),
      });
      const touched = await this.touchedFiles();
      for (const e of await this.changedBetween(`${head}^{tree}`, tree)) touched.add(e.path);
    });
  }

  /**
   * 历轮 Agent 改过的文件：按提交链里每对 before→after 重建（会话恢复后第一次用到时）。
   * 先列出最近 MAX_REPLAY_TURNS 轮的提交（不带差异），再按 TOUCHED_BATCH 个 after 快照一批，
   * 用 `git log --no-walk --raw` 取回它们相对各自 before 的改动：不再每轮起一个 diff-tree 子进程，
   * 也不输出 before 快照相对上一轮的差异（用户在两轮之间切分支等大改动），每批输出只与这几轮 Agent 的改动量有关
   */
  private async touchedFiles(): Promise<Set<string>> {
    if (this.touched) return this.touched;
    const set = new Set<string>();
    const head = await this.resolveRef(this.headRef);
    if (head) {
      const afters = parseAfterCommits(
        await this.text([
          "log",
          `--max-count=${MAX_REPLAY_TURNS * 2}`,
          "--first-parent",
          "--format=%H%x00%P%x00%B%x01",
          head,
        ]),
      );
      for (let i = 0; i < afters.length; i += TOUCHED_BATCH) {
        await this.collectTouched(afters.slice(i, i + TOUCHED_BATCH), set);
      }
    }
    this.touched = set;
    return set;
  }

  /**
   * 一批 after 快照相对其 before 改了的路径并入 into。个别轮次改了极多文件、这一批输出超过 runGit 的 maxBuffer 时
   * 对半拆开再取；单个 after 快照仍超限才报错（与旧的逐轮 diff-tree 同样的上限）
   */
  private async collectTouched(ids: string[], into: Set<string>): Promise<void> {
    let out: string;
    try {
      out = await this.text([
        "log",
        "--no-walk=unsorted",
        "--no-color",
        "--raw",
        "-z",
        "--no-renames",
        "--format=%x01%H%x00%P%x00%B%x00",
        ...ids,
      ]);
    } catch (e) {
      if (ids.length > 1 && isMaxBuffer(e)) {
        const mid = Math.ceil(ids.length / 2);
        await this.collectTouched(ids.slice(0, mid), into);
        await this.collectTouched(ids.slice(mid), into);
        return;
      }
      throw e;
    }
    for (const path of parseTouchedLog(out)) into.add(path);
  }

  /** 本会话的检查点（before 快照），从早到晚 */
  checkpoints(): Promise<CheckpointInfo[]> {
    return this.run(async () => {
      const head = await this.resolveRef(this.headRef);
      if (!head) return [];
      const out = await this.text([
        "log",
        `--max-count=${CHECKPOINTS_MAX * 2}`,
        "--first-parent",
        "--format=%H%x00%B%x01",
        head,
      ]);
      const list: CheckpointInfo[] = [];
      for (const rec of out.split("\x01")) {
        const [id, body] = rec.replace(/^\n/, "").split("\0");
        if (!id) continue;
        const meta = parseMessage(body ?? "");
        if (meta.kind !== "before") continue;
        list.push({
          id,
          ...(meta.entry ? { entryId: meta.entry } : {}),
          at: Number(meta.time) || 0,
        });
      }
      return list.reverse().slice(-CHECKPOINTS_MAX);
    });
  }

  /** 变更清单：Agent 改过、与 base 相比仍有差异的文件 */
  changes(): Promise<{ files: ChangedFile[]; truncated: boolean }> {
    return this.run(async () => {
      const base = await this.resolveRef(this.baseRef);
      if (!base) return { files: [], truncated: false };
      const touched = await this.touchedFiles();
      if (touched.size === 0) return { files: [], truncated: false };
      const tree = await this.currentTree();
      const raw = (await this.changedBetween(`${base}^{tree}`, tree)).filter((e) =>
        touched.has(e.path),
      );
      const numstat = parseNumstat(
        await this.text([
          "diff-tree",
          "-r",
          "-z",
          "--no-renames",
          "--numstat",
          `${base}^{tree}`,
          tree,
        ]),
      );
      const files = raw
        .map((e): ChangedFile => {
          const n = numstat.get(e.path);
          const f: ChangedFile = { path: e.path, status: statusOf(e.status) };
          if (n && n.add !== undefined) {
            f.additions = n.add;
            f.deletions = n.del;
          } else if (n) f.binary = true;
          return f;
        })
        .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      return {
        files: files.slice(0, CHANGES_MAX_FILES),
        truncated: files.length > CHANGES_MAX_FILES,
      };
    });
  }

  /** 一个改动文件相对 base 的 Diff；不在变更清单里的文件返回 undefined */
  diff(path: string): Promise<ChangeDiffData | undefined> {
    const rel = normalizeRel(path);
    return this.run(async () => {
      const base = await this.resolveRef(this.baseRef);
      if (!base || !(await this.touchedFiles()).has(rel)) return undefined;
      const tree = await this.currentTree();
      const out = (
        await this.git([
          "diff-tree",
          "-p",
          "--no-renames",
          "--no-color",
          "--no-ext-diff",
          `${base}^{tree}`,
          tree,
          "--",
          rel,
        ])
      ).stdout;
      const text = out.toString("utf8");
      const binary = /^Binary files /m.test(text);
      // 去掉 diff --git / index 头，只留 ---/+++ 与各段
      const body = text.replace(/^diff --git[^\n]*\n(?:(?!---|Binary)[^\n]*\n)*/m, "");
      const truncated = Buffer.byteLength(body) > CHANGE_DIFF_MAX_BYTES;
      return {
        path: rel,
        diff: binary ? "" : truncated ? truncateUtf8(body, CHANGE_DIFF_MAX_BYTES) : body,
        ...(binary ? { binary: true } : {}),
        ...(truncated && !binary ? { truncated: true } : {}),
      };
    });
  }

  /** 把一个改动文件恢复到 base（base 里没有的文件删除）；不在变更清单里时返回 false */
  revertFile(path: string): Promise<boolean> {
    const rel = normalizeRel(path);
    return this.run(async () => {
      const base = await this.resolveRef(this.baseRef);
      if (!base || !(await this.touchedFiles()).has(rel)) return false;
      if (!insidePath(this.opts.workTree, rel)) return false;
      await this.restorePaths(base, [rel]);
      return true;
    });
  }

  /**
   * 把整个工作区恢复到一个检查点（RESTORE_BASE = base）：只动 Agent 改过的文件，用户自己改的其他文件不动。
   * 返回恢复了的文件数；检查点不属于本会话时返回 undefined
   */
  restore(target: string): Promise<number | undefined> {
    return this.run(async () => {
      const base = await this.resolveRef(this.baseRef);
      if (!base) return undefined;
      const id = target === RESTORE_BASE ? base : await this.ownCheckpoint(target);
      if (!id) return undefined;
      const touched = await this.touchedFiles();
      const tree = await this.currentTree();
      const paths = (await this.changedBetween(`${id}^{tree}`, tree))
        .map((e) => e.path)
        .filter((p) => touched.has(p) && insidePath(this.opts.workTree, p));
      await this.restorePaths(id, paths);
      return paths.length;
    });
  }

  /** target 是本会话提交链上的 before 快照时返回完整 ID */
  private async ownCheckpoint(target: string): Promise<string | undefined> {
    if (!/^[0-9a-f]{7,64}$/i.test(target)) return undefined;
    const head = await this.resolveRef(this.headRef);
    const id = await this.resolveRef(target);
    if (!head || !id) return undefined;
    try {
      await this.git(["merge-base", "--is-ancestor", id, head]);
    } catch {
      return undefined;
    }
    const kind = parseMessage(await this.text(["log", "-1", "--format=%B", id])).kind;
    return kind === "before" ? id : undefined;
  }

  /** 按某个提交里的版本写回文件；提交里没有的删除 */
  private async restorePaths(commit: string, paths: string[]): Promise<void> {
    if (paths.length === 0) return;
    const listing = await this.git(["ls-tree", "-r", "-z", "--full-tree", commit, "--", ...paths]);
    const inCommit = new Map<string, { mode: string; sha: string }>();
    for (const item of listing.stdout.toString("utf8").split("\0")) {
      const [, mode, type, sha, path] = /^(\d+) (\w+) ([0-9a-f]+)\t(.+)$/s.exec(item) ?? [];
      if (type === "blob" && mode && sha && path) inCommit.set(path, { mode, sha });
    }
    for (const rel of paths) {
      const abs = insidePath(this.opts.workTree, rel);
      if (!abs) continue;
      const entry = inCommit.get(rel);
      if (!entry) {
        await unlink(abs).catch((e: NodeJS.ErrnoException) => {
          if (e.code !== "ENOENT") throw e;
        });
        await removeEmptyDirs(dirname(abs), this.opts.workTree);
        continue;
      }
      const content = (await this.git(["cat-file", "blob", entry.sha])).stdout;
      // 目标位置被目录占了（Agent 把文件换成了目录）时先删掉目录
      await rm(abs, { recursive: true, force: true }).catch(() => undefined);
      await mkdir(dirname(abs), { recursive: true });
      await writeFile(abs, content);
      if (entry.mode === "100755") await chmod(abs, 0o755).catch(() => undefined);
    }
  }

  /** 删除本会话的引用与索引（会话删除时） */
  drop(): Promise<void> {
    return this.run(async () => {
      for (const ref of [this.baseRef, this.headRef])
        await this.git(["update-ref", "-d", ref]).catch(() => undefined);
      await rm(this.indexFile, { force: true });
    });
  }
}

/** 删掉恢复后变空的上级目录，到工作区为止 */
async function removeEmptyDirs(dir: string, root: string): Promise<void> {
  const top = resolve(root);
  let d = resolve(dir);
  while (d !== top && d.startsWith(top + sep)) {
    try {
      if ((await readdir(d)).length > 0) return;
      await rmdir(d);
    } catch {
      return;
    }
    d = dirname(d);
  }
}

/** 按字节截断且不切断多字节字符 */
export function truncateUtf8(s: string, max: number): string {
  const buf = Buffer.from(s, "utf8");
  if (buf.length <= max) return s;
  let end = max;
  while (end > 0 && ((buf[end] ?? 0) & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString("utf8");
}
