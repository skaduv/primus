// 定时任务文件（ADR 0030）：`users/<SID>/app/schedules/` 下一任务一个 `<id>.json`，原子写；
// `runs.jsonl` 只由薄壳追加，这里只读；`<id>.trigger` 请薄壳立即运行一次。
// 路径全部在这里拼接：id 只接受 `t_` + 8 位小写字母数字；目录与文件用 lstat 检查，拒绝符号链接与目录联接。
// 薄壳加载时按同样的规则再校验一次（schedules.rs），两边不一致的任务不会运行。

import { randomBytes } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import type { SchedulePermission, ScheduleRun, ScheduleSpec, ScheduleTask } from "@primus/protocol";

export class ScheduleError extends Error {}

export const ID_PATTERN = /^t_[a-z0-9]{8}$/;
export const NAME_MAX = 60;
export const PROMPT_MAX = 8000;
export const MIN_INTERVAL = 15;
export const MAX_INTERVAL = 7 * 24 * 60;
export const MAX_TASKS = 50;
export const PERMISSIONS: readonly SchedulePermission[] = ["ask", "edit", "full"];

export function newId(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  let s = "t_";
  for (const b of randomBytes(8)) s += alphabet[b % alphabet.length];
  return s;
}

const isPlainDir = (p: string): boolean => {
  try {
    const st = lstatSync(p);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
};

/** 校验并规范化计划；不合法时抛 ScheduleError。`now` 用于拒绝已过去的单次时间 */
export function parseSpec(raw: unknown, now: Date): ScheduleSpec {
  const r = (raw ?? {}) as Record<string, unknown>;
  if (r.kind === "once") {
    const at = typeof r.at === "string" ? new Date(r.at) : undefined;
    if (!at || Number.isNaN(at.getTime())) throw new ScheduleError("单次任务需要有效的时间 at");
    if (at.getTime() <= now.getTime()) throw new ScheduleError("单次任务的时间已经过去");
    return { kind: "once", at: at.toISOString() };
  }
  if (r.kind === "daily") {
    const time = typeof r.time === "string" ? r.time : "";
    const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);
    if (!m) throw new ScheduleError("每天的时间格式应为 HH:MM");
    const days = Array.isArray(r.weekdays) ? r.weekdays : [];
    if (!days.every((d) => Number.isInteger(d) && d >= 1 && d <= 7))
      throw new ScheduleError("weekdays 只能是 1（周一）到 7（周日）");
    const weekdays = [...new Set(days as number[])].sort((a, b) => a - b);
    return { kind: "daily", time, weekdays: weekdays.length === 7 ? [] : weekdays };
  }
  if (r.kind === "interval") {
    const minutes = r.minutes;
    if (
      typeof minutes !== "number" ||
      !Number.isInteger(minutes) ||
      minutes < MIN_INTERVAL ||
      minutes > MAX_INTERVAL
    )
      throw new ScheduleError(`间隔应为 ${MIN_INTERVAL} 到 ${MAX_INTERVAL} 之间的整数分钟`);
    return { kind: "interval", minutes };
  }
  throw new ScheduleError("计划类型应为 once、daily 或 interval");
}

export function checkName(v: unknown): string {
  const name = typeof v === "string" ? v.trim() : "";
  if (!name) throw new ScheduleError("缺少任务名称 name");
  if ([...name].length > NAME_MAX) throw new ScheduleError(`名称不超过 ${NAME_MAX} 字`);
  return name;
}

export function checkPrompt(v: unknown): string {
  const prompt = typeof v === "string" ? v.trim() : "";
  if (!prompt) throw new ScheduleError("缺少提示词 prompt");
  if (prompt.length > PROMPT_MAX) throw new ScheduleError(`提示词不超过 ${PROMPT_MAX} 字符`);
  return prompt;
}

/** 工作区：空为闲聊目录；否则须为已存在的目录（绝对路径） */
export function checkWorkspace(v: unknown): string {
  const ws = typeof v === "string" ? v.trim() : "";
  if (!ws) return "";
  if (!isAbsolute(ws)) throw new ScheduleError("工作区须为绝对路径");
  try {
    if (!statSync(ws).isDirectory()) throw new Error();
  } catch {
    throw new ScheduleError(`工作区不存在：${ws}`);
  }
  return ws;
}

export function checkPermission(v: unknown): SchedulePermission {
  if (v === undefined) return "full";
  if (typeof v === "string" && (PERMISSIONS as readonly string[]).includes(v))
    return v as SchedulePermission;
  throw new ScheduleError("permissionMode 只能是 ask、edit 或 full");
}

export function checkModel(v: unknown): string {
  if (v === undefined || v === "") return "";
  if (typeof v === "string" && /^[^/\s]+\/\S+$/.test(v)) return v;
  throw new ScheduleError("model 格式应为 provider/modelId");
}

export class ScheduleStore {
  constructor(readonly dir: string) {}

  private ensureDir(): void {
    try {
      const st = lstatSync(this.dir);
      if (!st.isDirectory() || st.isSymbolicLink()) throw new ScheduleError("定时任务目录不可用");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      mkdirSync(this.dir, { recursive: true });
    }
  }

  private fileOf(id: string, ext: "json" | "trigger"): string {
    if (!ID_PATTERN.test(id)) throw new ScheduleError(`无效的任务 id：${id}`);
    return join(this.dir, `${id}.${ext}`);
  }

  list(): ScheduleTask[] {
    if (!isPlainDir(this.dir)) return [];
    const out: ScheduleTask[] = [];
    for (const name of readdirSync(this.dir)) {
      const m = /^(t_[a-z0-9]{8})\.json$/.exec(name);
      if (!m?.[1]) continue;
      const task = this.get(m[1]);
      if (task) out.push(task);
    }
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  get(id: string): ScheduleTask | undefined {
    const file = this.fileOf(id, "json");
    if (!isPlainDir(this.dir)) return undefined;
    try {
      const st = lstatSync(file);
      if (!st.isFile() || st.isSymbolicLink()) return undefined;
      const task = JSON.parse(readFileSync(file, "utf8")) as ScheduleTask;
      // 字段不全的文件跳过（薄壳同样不会运行它），免得一个坏文件让整个列表出错
      const complete =
        task?.v === 1 &&
        task.id === id &&
        typeof task.name === "string" &&
        typeof task.prompt === "string" &&
        typeof task.workspace === "string" &&
        typeof task.schedule?.kind === "string" &&
        typeof task.permissionMode === "string" &&
        typeof task.enabled === "boolean" &&
        typeof task.createdAt === "string" &&
        typeof task.updatedAt === "string";
      return complete ? task : undefined;
    } catch {
      return undefined;
    }
  }

  save(task: ScheduleTask): void {
    this.ensureDir();
    writeAtomic(this.fileOf(task.id, "json"), `${JSON.stringify(task, null, 2)}\n`);
  }

  /**
   * 磁盘上的任务仍与 `expected` 完全相同时才保存，返回是否保存：不覆盖别处刚存的修改，
   * 也不复活已删的任务。比较与写入之间不加跨进程锁（窗口极小，见 ADR 0030）。
   */
  saveIf(task: ScheduleTask, expected: ScheduleTask): boolean {
    if (JSON.stringify(this.get(expected.id)) !== JSON.stringify(expected)) return false;
    this.save(task);
    return true;
  }

  delete(id: string): boolean {
    const file = this.fileOf(id, "json");
    // 目录是链接时不删（否则会删到链接目标里的文件）
    if (!isPlainDir(this.dir)) throw new ScheduleError("定时任务目录不可用");
    const existed = this.get(id) !== undefined;
    rmSync(file, { force: true });
    rmSync(this.fileOf(id, "trigger"), { force: true });
    return existed;
  }

  /** 请薄壳立即运行一次（薄壳读到后删除） */
  trigger(id: string): void {
    this.ensureDir();
    writeAtomic(this.fileOf(id, "trigger"), randomBytes(8).toString("hex"));
  }

  /** 某个任务最近的运行（新的在前）；runs.jsonl 不完整的行跳过 */
  runs(id?: string, limit = 10): ScheduleRun[] {
    let text = "";
    if (!isPlainDir(this.dir)) return [];
    try {
      const file = join(this.dir, "runs.jsonl");
      const st = lstatSync(file);
      if (!st.isFile() || st.isSymbolicLink()) return [];
      text = readFileSync(file, "utf8");
    } catch {
      return [];
    }
    const latest = new Map<string, ScheduleRun>();
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const run = JSON.parse(line) as ScheduleRun;
        if (typeof run?.runId !== "string") continue;
        if (id && run.scheduleId !== id) continue;
        latest.delete(run.runId);
        latest.set(run.runId, run);
      } catch {}
    }
    return [...latest.values()].reverse().slice(0, limit);
  }
}

/** 先写同目录临时文件再 rename（原子替换）；失败时清掉临时文件 */
export function writeAtomic(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, text, { encoding: "utf8", flag: "wx" });
    renameSync(tmp, file);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw e;
  }
}
