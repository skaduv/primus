// primus-memory 的存储（ADR 0029）：`<data>\users\<SID>\memory\` 下每条记忆一个 Markdown 文件。
//
//   memory\global\<id>.md                      全局
//   memory\workspaces\<wsid>\workspace.json    { path }，只为人工排查
//   memory\workspaces\<wsid>\<id>.md           本项目（wsid 与检查点同算法：规范化路径的 sha256 前 16 位）
//
// - 路径全部由这里拼接：id 只接受扩展生成的 `m_` + 8 位小写字母数字；拼完用 lstat 逐级检查（不跟随符号链接 /
//   junction），再用 realpath 确认仍在记忆根目录内。
// - 写入：先写同目录临时文件再 rename（原子替换）；正文与标题、摘要都先脱敏。
// - 默认对话目录 `users\<SID>\chat`（闲聊）只有全局记忆，不创建 workspaces 目录。

import { randomBytes } from "node:crypto";
import {
  type Stats as FsStats,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { workspaceKey } from "../checkpoint/store.ts";

export const SCOPES = ["global", "workspace"] as const;
export type MemoryScope = (typeof SCOPES)[number];

export const MEMORY_TYPES = ["user", "feedback", "project", "reference"] as const;
export type MemoryType = (typeof MEMORY_TYPES)[number];

/** 单条正文上限（UTF-8 字节） */
export const MAX_BODY_BYTES = 2048;
/** 每个作用域最多条数 */
export const MAX_ENTRIES = 50;
/** 标题、摘要上限（字符）：它们会进系统提示词里的索引 */
export const MAX_TITLE_CHARS = 100;
export const MAX_SUMMARY_CHARS = 300;

export const ID_RE = /^m_[a-z0-9]{8}$/;
const FILE_RE = /^m_[a-z0-9]{8}\.md$/;

export interface MemoryEntry {
  id: string;
  title: string;
  summary: string;
  type: MemoryType;
  source: string;
  external: boolean;
  created: string;
  modified: string;
}

export interface MemoryRecord extends MemoryEntry {
  scope: MemoryScope;
  body: string;
  /** 文件绝对路径 */
  path: string;
}

export class MemoryError extends Error {}

/** 记忆根目录 `users/<SID>/memory`；没有 PRIMUS_CODING_AGENT_DIR 时为 undefined */
export function memoryRoot(env: Record<string, string | undefined>): string | undefined {
  const core = env.PRIMUS_CODING_AGENT_DIR;
  return core ? resolve(core, "..", "memory") : undefined;
}

/** 是否默认对话目录 `users/<SID>/chat`（闲聊，只用全局记忆） */
export function isChatDir(
  cwd: string,
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const core = env.PRIMUS_CODING_AGENT_DIR;
  if (!core) return false;
  const norm = (p: string) => (platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
  return norm(cwd) === norm(resolve(core, "..", "chat"));
}

const within = (root: string, p: string): boolean => {
  const r = relative(root, p);
  return r === "" || (!r.startsWith("..") && !r.startsWith(sep) && !/^[A-Za-z]:/.test(r));
};

const lstatOrUndefined = (p: string): FsStats | undefined => {
  try {
    return lstatSync(p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
};

/** 生成新 id（`m_` + 8 位小写字母数字） */
export function newId(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = randomBytes(8);
  let s = "m_";
  for (const b of bytes) s += alphabet[b % alphabet.length];
  return s;
}

/** frontmatter 的值：字符串一律 JSON 引号（合法的 YAML 双引号标量），布尔原样 */
const yamlValue = (v: string | boolean): string =>
  typeof v === "boolean" ? String(v) : JSON.stringify(v);

export function serialize(e: MemoryEntry, body: string): string {
  const fields: [keyof MemoryEntry, string | boolean][] = [
    ["id", e.id],
    ["title", e.title],
    ["summary", e.summary],
    ["type", e.type],
    ["source", e.source],
    ["external", e.external],
    ["created", e.created],
    ["modified", e.modified],
  ];
  const head = fields.map(([k, v]) => `${k}: ${k === "id" || k === "type" ? v : yamlValue(v)}`);
  return `---\n${head.join("\n")}\n---\n${body.endsWith("\n") ? body : `${body}\n`}`;
}

export function parse(text: string): { entry: MemoryEntry; body: string } | undefined {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) return undefined;
  const raw: Record<string, string> = {};
  for (const line of (m[1] ?? "").split(/\r?\n/)) {
    const kv = /^([a-z]+):\s?(.*)$/.exec(line);
    if (!kv?.[1]) continue;
    let v = kv[2] ?? "";
    if (v.startsWith('"')) {
      try {
        v = String(JSON.parse(v));
      } catch {}
    }
    raw[kv[1]] = v;
  }
  if (!raw.id || !ID_RE.test(raw.id)) return undefined;
  const type = (MEMORY_TYPES as readonly string[]).includes(raw.type ?? "")
    ? (raw.type as MemoryType)
    : "reference";
  return {
    entry: {
      id: raw.id,
      title: raw.title ?? "",
      summary: raw.summary ?? "",
      type,
      source: raw.source ?? "",
      external: raw.external === "true",
      created: raw.created ?? "",
      modified: raw.modified ?? "",
    },
    body: (m[2] ?? "").replace(/\n$/, ""),
  };
}

export interface StoreOptions {
  root: string;
  /** 当前工作目录；闲聊目录或 undefined 时只有全局 */
  cwd?: string;
  env: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
}

/** 一个会话可见的记忆：全局 + 本项目（闲聊时只有全局） */
export class MemoryStore {
  readonly root: string;
  readonly wsid: string | undefined;
  private readonly cwd: string | undefined;

  constructor(o: StoreOptions) {
    this.root = resolve(o.root);
    const platform = o.platform ?? process.platform;
    this.cwd = o.cwd && !isChatDir(o.cwd, o.env, platform) ? resolve(o.cwd) : undefined;
    this.wsid = this.cwd ? workspaceKey(this.cwd, platform) : undefined;
  }

  /** 本会话可用的作用域 */
  scopes(): MemoryScope[] {
    return this.wsid ? ["global", "workspace"] : ["global"];
  }

  /** 作用域目录（相对根目录的路径段）；闲聊时没有 workspace */
  private segments(scope: MemoryScope): string[] {
    if (scope === "global") return ["global"];
    if (!this.wsid) throw new MemoryError("当前是闲聊会话，没有项目记忆；请用 scope=global");
    return ["workspaces", this.wsid];
  }

  /**
   * 校验并返回路径：根目录及其下每一级都不能是符号链接 / junction（不存在的可以），
   * 已存在部分的真实路径必须仍在根目录的真实路径内。
   */
  private safePath(segments: string[]): string {
    for (const s of segments)
      if (!s || s === "." || s === ".." || /[\\/:]/.test(s)) throw new MemoryError("非法路径");
    let p = this.root;
    const chain = [p];
    for (const s of segments) {
      p = join(p, s);
      chain.push(p);
    }
    if (!within(this.root, p)) throw new MemoryError("路径越界");
    let last: string | undefined;
    for (const c of chain) {
      const st = lstatOrUndefined(c);
      if (!st) break;
      if (st.isSymbolicLink()) throw new MemoryError("记忆目录里不允许符号链接或 junction");
      last = c;
    }
    if (last) {
      const realRoot = realpathSync.native(this.root);
      if (!within(realRoot, realpathSync.native(last))) throw new MemoryError("路径越界");
    }
    return p;
  }

  private dirOf(scope: MemoryScope): string {
    return this.safePath(this.segments(scope));
  }

  private fileOf(scope: MemoryScope, id: string): string {
    if (!ID_RE.test(id)) throw new MemoryError("非法的记忆 id");
    return this.safePath([...this.segments(scope), `${id}.md`]);
  }

  /** 建好作用域目录（本项目时顺带写 workspace.json），建完再校验一次 */
  private ensureDir(scope: MemoryScope): string {
    const dir = this.dirOf(scope);
    mkdirSync(dir, { recursive: true });
    this.dirOf(scope);
    if (scope === "workspace" && this.cwd) {
      const info = this.safePath([...this.segments(scope), "workspace.json"]);
      if (!lstatOrUndefined(info))
        writeAtomic(info, `${JSON.stringify({ path: this.cwd }, null, 2)}\n`);
    }
    return dir;
  }

  /** 读一个作用域的全部条目（按修改时间从新到旧）；目录不存在时为空 */
  list(scope: MemoryScope): MemoryRecord[] {
    if (!this.scopes().includes(scope)) return [];
    const dir = this.dirOf(scope);
    const st = lstatOrUndefined(dir);
    if (!st?.isDirectory()) return [];
    const out: MemoryRecord[] = [];
    for (const name of readdirSync(dir)) {
      if (!FILE_RE.test(name)) continue;
      const id = name.slice(0, -3);
      let file: string;
      try {
        file = this.fileOf(scope, id);
        if (!lstatSync(file).isFile()) continue;
      } catch {
        continue;
      }
      const parsed = parse(readFileSync(file, "utf8"));
      if (!parsed || parsed.entry.id !== id) continue;
      out.push({ ...parsed.entry, scope, body: parsed.body, path: file });
    }
    return out.sort((a, b) => b.modified.localeCompare(a.modified) || a.id.localeCompare(b.id));
  }

  /** 按 id 找条目（先全局后本项目） */
  find(id: string): MemoryRecord | undefined {
    if (!ID_RE.test(id)) throw new MemoryError("非法的记忆 id");
    for (const scope of this.scopes()) {
      const file = this.fileOf(scope, id);
      const st = lstatOrUndefined(file);
      if (!st?.isFile()) continue;
      const parsed = parse(readFileSync(file, "utf8"));
      if (parsed && parsed.entry.id === id)
        return { ...parsed.entry, scope, body: parsed.body, path: file };
    }
    return undefined;
  }

  /** 新建或更新（带 id 时更新该条，可换作用域）；返回写入后的条目 */
  save(input: {
    scope: MemoryScope;
    id?: string;
    title: string;
    summary: string;
    body: string;
    type: MemoryType;
    source: string;
    external: boolean;
    now: Date;
    redact: (s: string) => string;
  }): MemoryRecord {
    const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
    const title = oneLine(input.redact(input.title));
    const summary = oneLine(input.redact(input.summary));
    const body = input.redact(input.body).trim();
    if (!title) throw new MemoryError("缺少标题（title）");
    if (title.length > MAX_TITLE_CHARS) throw new MemoryError(`标题超过 ${MAX_TITLE_CHARS} 个字符`);
    if (summary.length > MAX_SUMMARY_CHARS)
      throw new MemoryError(`摘要超过 ${MAX_SUMMARY_CHARS} 个字符`);
    if (
      Buffer.byteLength(input.body, "utf8") > MAX_BODY_BYTES ||
      Buffer.byteLength(body, "utf8") > MAX_BODY_BYTES
    )
      throw new MemoryError(`正文超过 ${MAX_BODY_BYTES} 字节，请精简后再保存`);
    if (!(MEMORY_TYPES as readonly string[]).includes(input.type))
      throw new MemoryError(`type 只能是 ${MEMORY_TYPES.join(" / ")}`);
    this.segments(input.scope);

    const existing = input.id === undefined ? undefined : this.find(input.id);
    if (input.id !== undefined && !existing) throw new MemoryError(`找不到记忆 ${input.id}`);
    const moving = existing !== undefined && existing.scope !== input.scope;
    if (!existing || moving) {
      if (this.list(input.scope).length >= MAX_ENTRIES)
        throw new MemoryError(
          `该作用域已有 ${MAX_ENTRIES} 条记忆（上限）；请先合并相近条目或删除过时条目再保存`,
        );
    }
    let id = existing?.id;
    if (!id) {
      do id = newId();
      while (lstatOrUndefined(this.fileOf(input.scope, id)));
    }
    const stamp = input.now.toISOString();
    const entry: MemoryEntry = {
      id,
      title,
      summary,
      type: input.type,
      source: input.source,
      external: input.external,
      created: existing?.created || stamp,
      modified: stamp,
    };
    this.ensureDir(input.scope);
    const file = this.fileOf(input.scope, id);
    writeAtomic(file, serialize(entry, body));
    if (moving && existing) {
      // 换作用域：删掉原文件；删不掉时撤回新写的文件，保证同一 id 只有一份
      try {
        unlinkSync(this.fileOf(existing.scope, id));
      } catch (e) {
        rmSync(file, { force: true });
        throw e;
      }
    }
    return { ...entry, scope: input.scope, body, path: file };
  }

  /** 删除（同一 id 在各作用域里的文件都删掉）；返回被删的条目 */
  delete(id: string): MemoryRecord {
    const existing = this.find(id);
    if (!existing) throw new MemoryError(`找不到记忆 ${id}`);
    for (const scope of this.scopes()) {
      const file = this.fileOf(scope, id);
      if (lstatOrUndefined(file)?.isFile()) unlinkSync(file);
    }
    return existing;
  }
}

/** 先写同目录临时文件再 rename（原子替换）；失败时清掉临时文件 */
export function writeAtomic(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, text, { encoding: "utf8", flag: "wx" });
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}
