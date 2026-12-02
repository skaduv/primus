// 调用系统 git 操作影子仓库（ADR 0026）：GIT_DIR 指向 `users/<SID>/checkpoints/<工作区hash>`，GIT_WORK_TREE 指向工作区，
// 每个会话用自己的索引文件。只用底层命令（add / write-tree / commit-tree / update-ref / diff-tree / cat-file），
// 不触发钩子；用命令行配置盖掉用户配置里会改变文件内容或行为的项（autocrlf、fsmonitor 等）。

import { execFile } from "node:child_process";

/** 一次 git 调用的结果 */
export interface GitResult {
  stdout: Buffer;
  stderr: string;
}

export interface GitOptions {
  /** 超时毫秒；缺省 GIT_TIMEOUT_MS */
  timeoutMs?: number;
  /** 不带 GIT_DIR / GIT_WORK_TREE / GIT_INDEX_FILE 执行（`git init --bare <目录>` 用：裸仓库不允许设 work-tree） */
  bare?: boolean;
}

/** 在影子仓库上执行 git（参数不含公共的 -c 配置） */
export type Git = (args: string[], opts?: GitOptions) => Promise<GitResult>;

export const GIT_TIMEOUT_MS = 60_000;
/** 输出上限：大仓库的 diff-tree / ls-tree 也够用 */
const MAX_BUFFER = 256 * 1024 * 1024;

/** 盖掉用户配置：不改换行、不走 fsmonitor、不自动 gc、提交不签名、log 不验签、路径不转义、支持长路径 */
export const GIT_CONFIG = [
  "core.autocrlf=false",
  "core.safecrlf=false",
  "core.eol=lf",
  "core.quotepath=false",
  "core.longpaths=true",
  "core.fsmonitor=false",
  "core.untrackedCache=false",
  "core.symlinks=false",
  "gc.auto=0",
  "log.showSignature=false",
  "commit.gpgsign=false",
  "safe.directory=*",
  "user.name=Primus",
  "user.email=checkpoint@primus.invalid",
].flatMap((c) => ["-c", c]);

/** git 报错：带上 stderr 首行 */
export class GitError extends Error {
  constructor(
    message: string,
    readonly code: number | string | undefined,
    readonly timedOut: boolean,
  ) {
    super(message);
    this.name = "GitError";
  }
}

/** 去掉继承来的 GIT_*（例如在 git 钩子里启动的 Core），再设影子仓库需要的变量 */
export function gitEnv(
  base: Record<string, string | undefined>,
  vars: Record<string, string>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined || /^GIT_/i.test(k)) continue;
    env[k] = v;
  }
  return {
    ...env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    ...vars,
  };
}

/** 用 execFile 执行 git（不经过 shell，Windows 上不弹窗） */
export function runGit(
  gitPath: string,
  env: Record<string, string>,
  cwd: string,
  args: string[],
  opts: GitOptions = {},
): Promise<GitResult> {
  const runEnv = opts.bare
    ? Object.fromEntries(
        Object.entries(env).filter(([k]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE)$/.test(k)),
      )
    : env;
  return new Promise((resolve, reject) => {
    execFile(
      gitPath,
      [...GIT_CONFIG, ...args],
      {
        cwd,
        env: runEnv,
        encoding: "buffer",
        maxBuffer: MAX_BUFFER,
        timeout: opts.timeoutMs ?? GIT_TIMEOUT_MS,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        const err = stderr.toString("utf8");
        if (error) {
          const e = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
          const timedOut = e.killed === true || e.signal === "SIGTERM";
          const first = err.trim().split(/\r?\n/)[0] || e.message;
          reject(new GitError(`git ${args[0]}: ${first}`, e.code, timedOut));
          return;
        }
        resolve({ stdout, stderr: err });
      },
    );
  });
}

/** 找 git 程序：PRIMUS_GIT 指定的路径优先，否则 PATH 上的 git；`git --version` 能跑通才算有 */
export async function findGit(
  env: Record<string, string | undefined>,
  probe: (path: string) => Promise<boolean> = probeGit,
): Promise<string | undefined> {
  const candidates = [env.PRIMUS_GIT, "git"].filter((p): p is string => !!p);
  for (const p of candidates) if (await probe(p)) return p;
  return undefined;
}

function probeGit(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(path, ["--version"], { timeout: 10_000, windowsHide: true }, (error, stdout) =>
      resolve(!error && /git version/i.test(String(stdout))),
    );
  });
}
