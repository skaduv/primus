// primus-ssh 传输层与连接池（ADR 0027）：基于纯 JS ssh2（SFTP + exec），
// 支持密码（含 keyboard-interactive）、系统 SSH Agent、本机默认私钥，严格执行主机指纹校验（TOFU）。

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SshAuthMethod, SshConnectResult } from "@primus/protocol";
import {
  Client,
  type ClientChannel,
  type ConnectConfig,
  type FileEntry,
  type SFTPWrapper,
  utils,
} from "ssh2";
import {
  checkHostKey,
  type HostKeyCheckResult,
  normalizeHost,
  type SshServerEntry,
  sshTargetKey,
} from "./config.ts";

export const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
export const DEFAULT_EXEC_TIMEOUT_SEC = 60;
export const MAX_EXEC_TIMEOUT_SEC = 300;
export const MAX_EXEC_OUTPUT_BYTES = 64 * 1024;
export const MAX_READ_BYTES = 1024 * 1024;
export const MAX_WRITE_BYTES = 2 * 1024 * 1024;
export const MAX_LS_ENTRIES = 200;
export const IDLE_CLOSE_MS = 5 * 60 * 1000;

export interface SshExecResult {
  exitCode: number | null;
  signal?: string;
  output: string;
  truncated: boolean;
}

export interface SshReadResult {
  content: string;
  totalLines: number;
  startLine: number;
  endLine: number;
  truncated: boolean;
  sizeBytes: number;
}

export interface SshWriteResult {
  bytesWritten: number;
}

export interface SshDirEntry {
  name: string;
  type: "dir" | "file" | "symlink" | "other";
  size: number;
  mtime: number;
}

export interface SshListResult {
  entries: SshDirEntry[];
  total: number;
  truncated: boolean;
}

export interface SshTransport {
  exec(
    server: SshServerEntry,
    command: string,
    opts?: { cwd?: string; timeoutSec?: number; signal?: AbortSignal },
  ): Promise<SshExecResult>;
  readFile(
    server: SshServerEntry,
    remotePath: string,
    opts?: { offset?: number; limit?: number; signal?: AbortSignal },
  ): Promise<SshReadResult>;
  writeFile(
    server: SshServerEntry,
    remotePath: string,
    content: string,
    opts?: { mkdir?: boolean; signal?: AbortSignal },
  ): Promise<SshWriteResult>;
  listDir(
    server: SshServerEntry,
    remotePath: string,
    opts?: { signal?: AbortSignal },
  ): Promise<SshListResult>;
  closeAll(): void;
}

export class SshHostKeyError extends Error {
  readonly code: "host_key_unknown" | "host_key_changed";
  readonly fingerprint: string;
  readonly algorithm: string;
  readonly expectedFingerprint?: string;

  constructor(
    code: "host_key_unknown" | "host_key_changed",
    fingerprint: string,
    algorithm: string,
    expectedFingerprint?: string,
  ) {
    super(
      code === "host_key_changed"
        ? `远程主机指纹已变更（当前 ${fingerprint}，已信任 ${expectedFingerprint ?? "未知"}）。请前往「设置 → 高级 → SSH 远程连接」核对并重新信任后再操作。`
        : `尚未信任该远程主机指纹（${algorithm} ${fingerprint}）。请先前往「设置 → 高级 → SSH 远程连接」点击登录并确认指纹。`,
    );
    this.code = code;
    this.fingerprint = fingerprint;
    this.algorithm = algorithm;
    this.expectedFingerprint = expectedFingerprint;
  }
}

export class SshAuthError extends Error {}

interface AuthCandidate {
  method: SshAuthMethod;
  config: Partial<ConnectConfig>;
}

/** 构造按优先级排序的认证候选：显式/保险库密码 → 系统 SSH Agent → 本机默认无口令私钥 */
export function buildAuthCandidates(
  password: string | undefined,
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): AuthCandidate[] {
  const candidates: AuthCandidate[] = [];
  if (password && password.length > 0) {
    candidates.push({
      method: "password",
      config: { password, tryKeyboard: true },
    });
  }
  const agent = platform === "win32" ? "\\\\.\\pipe\\openssh-ssh-agent" : env.SSH_AUTH_SOCK;
  if (agent && (platform === "win32" || existsSync(agent))) {
    candidates.push({
      method: "agent",
      config: { agent },
    });
  }
  const sshDir = join(home, ".ssh");
  for (const name of ["id_ed25519", "id_ecdsa", "id_rsa"]) {
    const keyPath = join(sshDir, name);
    try {
      const privateKey = readFileSync(keyPath);
      if (privateKey.length === 0) continue;
      // 跳过带口令或无法解析的默认私钥，避免在握手前同步报错而阻断后续可用私钥
      const parsed = utils.parseKey(privateKey);
      const first = Array.isArray(parsed) ? parsed[0] : parsed;
      if (!first || first instanceof Error || first.getPrivatePEM() === null) continue;
      candidates.push({
        method: "key",
        config: { privateKey },
      });
    } catch {
      // 私钥不存在、不可读或无法解析时跳过
    }
  }
  return candidates;
}

export interface ConnectAttemptOptions {
  knownHostsFile?: string;
  acceptFingerprint?: string;
  password?: string;
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  home?: string;
}

interface EstablishedConnection {
  client: Client;
  authMethod: SshAuthMethod;
  fingerprint: string;
  algorithm: string;
}

function connectWithCandidate(
  target: Pick<SshServerEntry, "address" | "port" | "username">,
  candidate: AuthCandidate,
  opts: ConnectAttemptOptions,
): Promise<EstablishedConnection> {
  return new Promise((resolve, reject) => {
    const client = new Client();
    let settled = false;
    let hostCheck: HostKeyCheckResult | undefined;

    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      try {
        client.end();
        client.destroy();
      } catch {}
      reject(err);
    };

    client.on("keyboard-interactive", (_name, _instr, _lang, prompts, finish) => {
      const pwd = typeof candidate.config.password === "string" ? candidate.config.password : "";
      finish(prompts.map(() => pwd));
    });

    client.once("ready", () => {
      if (settled) return;
      settled = true;
      const entry = hostCheck?.ok ? hostCheck.entry : undefined;
      resolve({
        client,
        authMethod: candidate.method,
        fingerprint: entry?.sha256 ?? "",
        algorithm: entry?.algorithm ?? "unknown",
      });
    });

    // 保持持续监听 error 直到连接关闭：Agent 失败时 ssh2 会先发 agent 错误再发认证耗尽错误，
    // 使用 once 会在第二个错误到来时触发 Node 未捕获异常。
    client.on("error", (err: Error & { level?: string }) => {
      if (settled) return;
      if (hostCheck && !hostCheck.ok) {
        finishErr(
          new SshHostKeyError(
            hostCheck.code,
            hostCheck.fingerprint,
            hostCheck.algorithm,
            hostCheck.expectedFingerprint,
          ),
        );
        return;
      }
      if (
        err.level === "client-authentication" ||
        (candidate.method === "agent" && err.level === "agent") ||
        /authentication/i.test(err.message)
      ) {
        finishErr(new SshAuthError(err.message));
        return;
      }
      finishErr(err);
    });

    client.once("close", () => {
      if (!settled) {
        if (hostCheck && !hostCheck.ok) {
          finishErr(
            new SshHostKeyError(
              hostCheck.code,
              hostCheck.fingerprint,
              hostCheck.algorithm,
              hostCheck.expectedFingerprint,
            ),
          );
        } else {
          finishErr(new Error("SSH 连接在握手完成前关闭"));
        }
      }
    });

    const host = normalizeHost(target.address);
    const config: ConnectConfig = {
      host,
      port: target.port,
      username: target.username,
      readyTimeout: opts.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
      keepaliveInterval: 15_000,
      keepaliveCountMax: 3,
      ...candidate.config,
      hostVerifier: (key: Buffer) => {
        hostCheck = checkHostKey(
          opts.knownHostsFile,
          host,
          target.port,
          key,
          opts.acceptFingerprint,
        );
        return hostCheck.ok;
      },
    };
    try {
      client.connect(config);
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      finishErr(candidate.method === "key" ? new SshAuthError(error.message) : error);
    }
  });
}

/** 建立一条 SSH 连接：按认证候选依次尝试，遇到主机指纹不信任或网络失败立即停止 */
export async function establishSshConnection(
  target: Pick<SshServerEntry, "address" | "port" | "username">,
  opts: ConnectAttemptOptions,
): Promise<EstablishedConnection> {
  const candidates = buildAuthCandidates(opts.password, opts.env, opts.platform, opts.home);
  if (candidates.length === 0) {
    throw new SshAuthError("未提供密码，且未检测到可用的本机 SSH 私钥或 SSH Agent");
  }
  let lastAuthErr: Error | undefined;
  for (const candidate of candidates) {
    try {
      return await connectWithCandidate(target, candidate, opts);
    } catch (err) {
      if (err instanceof SshHostKeyError) throw err;
      if (err instanceof SshAuthError) {
        lastAuthErr = err;
        continue;
      }
      throw err;
    }
  }
  throw lastAuthErr ?? new SshAuthError("SSH 认证失败，请检查用户名、密码或本机私钥");
}

/** 单次连通性与认证探测（供设置页「登录」调用，完成后立即断开连接） */
export async function probeSshConnection(
  target: Pick<SshServerEntry, "address" | "port" | "username">,
  opts: ConnectAttemptOptions,
): Promise<SshConnectResult> {
  try {
    const conn = await establishSshConnection(target, opts);
    try {
      conn.client.end();
    } catch {}
    const methodLabel =
      conn.authMethod === "password"
        ? "密码认证"
        : conn.authMethod === "agent"
          ? "SSH Agent 认证"
          : "本机私钥认证";
    return {
      status: "connected",
      authMethod: conn.authMethod,
      fingerprint: conn.fingerprint,
      hostKeyAlgorithm: conn.algorithm,
      message: `连接成功（${methodLabel}）`,
    };
  } catch (err) {
    if (err instanceof SshHostKeyError) {
      return {
        status: err.code,
        fingerprint: err.fingerprint,
        hostKeyAlgorithm: err.algorithm,
        expectedFingerprint: err.expectedFingerprint,
        message:
          err.code === "host_key_changed"
            ? "远程主机指纹与之前记录不一致，请核对后再决定是否信任。"
            : "首次连接该主机，请核对主机指纹后点击信任并连接。",
      };
    }
    if (err instanceof SshAuthError) {
      return {
        status: "auth_failed",
        message: err.message || "SSH 认证失败，请检查用户名、密码或本机私钥",
      };
    }
    const msg = err instanceof Error ? err.message : String(err);
    return {
      status: "connect_failed",
      message: `无法连接到 ${target.address}:${target.port}：${msg}`,
    };
  }
}

/** POSIX 单引号安全转义（用于 `cd '<cwd>' && ...`） */
export function quotePosix(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

const SFTP_EOF = 1;

function abortError(): Error {
  return new Error("操作已取消");
}

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(abortError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      promise.catch(() => {});
      reject(abortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

function openSftp(client: Client): Promise<SFTPWrapper> {
  return new Promise((resolve, reject) => {
    client.sftp((err, sftp) => {
      if (err) reject(err);
      else resolve(sftp);
    });
  });
}

function sftpReadBuffer(
  sftp: SFTPWrapper,
  remotePath: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const stream = sftp.createReadStream(remotePath);
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;

    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (done) return;
      done = true;
      cleanup();
      try {
        stream.destroy();
      } catch {}
      reject(abortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    stream.on("data", (chunk: Buffer) => {
      if (done) return;
      total += chunk.length;
      if (total > maxBytes) {
        done = true;
        cleanup();
        stream.destroy();
        reject(new Error(`文件超过读取上限（${Math.round(maxBytes / 1024)} KiB）`));
        return;
      }
      chunks.push(chunk);
    });
    stream.on("error", (err: Error) => {
      if (!done) {
        done = true;
        cleanup();
        reject(err);
      }
    });
    stream.on("end", () => {
      if (!done) {
        done = true;
        cleanup();
        resolve(Buffer.concat(chunks));
      }
    });
  });
}

function sftpWriteBuffer(
  sftp: SFTPWrapper,
  remotePath: string,
  data: Buffer,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const stream = sftp.createWriteStream(remotePath, { flags: "w" });
    let done = false;

    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (done) return;
      done = true;
      cleanup();
      try {
        stream.destroy();
      } catch {}
      reject(abortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    stream.on("error", (err: Error) => {
      if (!done) {
        done = true;
        cleanup();
        reject(err);
      }
    });
    stream.on("close", () => {
      if (!done) {
        done = true;
        cleanup();
        resolve();
      }
    });
    stream.end(data);
  });
}

function sftpMkdir(sftp: SFTPWrapper, dir: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.mkdir(dir, (err) => {
      if (!err) resolve();
      else reject(err);
    });
  });
}

async function sftpMkdirRecursive(
  sftp: SFTPWrapper,
  remoteFilePath: string,
  signal?: AbortSignal,
): Promise<void> {
  const normalized = remoteFilePath.replaceAll("\\", "/");
  const idx = normalized.lastIndexOf("/");
  if (idx <= 0) return;
  const dirPath = normalized.slice(0, idx);
  const parts = dirPath.split("/").filter(Boolean);
  let cur = dirPath.startsWith("/") ? "" : ".";
  for (const part of parts) {
    if (signal?.aborted) throw abortError();
    cur = cur === "" ? `/${part}` : cur === "." ? part : `${cur}/${part}`;
    try {
      await raceAbort(sftpMkdir(sftp, cur), signal);
    } catch (err) {
      if (signal?.aborted) throw abortError();
      // 目录已存在时忽略，最终写文件若仍失败会如实报错
      void err;
    }
  }
}

function toDirEntry(item: FileEntry): SshDirEntry {
  const mode = item.attrs?.mode ?? 0;
  const typeBits = mode & 0o170000;
  let type: SshDirEntry["type"] = "other";
  if (typeBits === 0o040000) type = "dir";
  else if (typeBits === 0o100000) type = "file";
  else if (typeBits === 0o120000) type = "symlink";
  else if (item.longname?.startsWith("d")) type = "dir";
  else if (item.longname?.startsWith("-")) type = "file";
  else if (item.longname?.startsWith("l")) type = "symlink";
  return {
    name: item.filename,
    type,
    size: item.attrs?.size ?? 0,
    mtime: item.attrs?.mtime ?? 0,
  };
}

function compareDirEntries(a: SshDirEntry, b: SshDirEntry): number {
  if (a.type === "dir" && b.type !== "dir") return -1;
  if (a.type !== "dir" && b.type === "dir") return 1;
  return a.name.localeCompare(b.name);
}

/** 将新条目插入容量受限的有序前 K 列表，保持目录优先 + 名称排序且内存严格 O(K) */
function insertTopDirEntry(top: SshDirEntry[], entry: SshDirEntry, maxEntries: number): void {
  if (maxEntries <= 0) return;
  const last = top[top.length - 1];
  if (top.length >= maxEntries && last && compareDirEntries(entry, last) >= 0) {
    return;
  }
  let lo = 0;
  let hi = top.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const pivot = top[mid];
    if (pivot && compareDirEntries(entry, pivot) < 0) hi = mid;
    else lo = mid + 1;
  }
  top.splice(lo, 0, entry);
  if (top.length > maxEntries) top.pop();
}

function sftpOpendir(sftp: SFTPWrapper, remotePath: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    sftp.opendir(remotePath, (err, handle) => {
      if (err) reject(err);
      else resolve(handle);
    });
  });
}

function sftpReaddirBatch(sftp: SFTPWrapper, handle: Buffer): Promise<FileEntry[] | null> {
  return new Promise((resolve, reject) => {
    sftp.readdir(handle, (err, list) => {
      if (err) {
        if ((err as Error & { code?: number }).code === SFTP_EOF) {
          resolve(null);
          return;
        }
        reject(err);
        return;
      }
      resolve(list ?? []);
    });
  });
}

function sftpCloseHandle(sftp: SFTPWrapper, handle: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.close(handle, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

/** 分批读取目录句柄：扫描期间只保留排名前 maxEntries 的条目并计数总数，成功与失败路径均关闭句柄 */
async function sftpListDirTopK(
  sftp: SFTPWrapper,
  remotePath: string,
  maxEntries: number,
  signal?: AbortSignal,
): Promise<SshListResult> {
  if (signal?.aborted) throw abortError();
  const handle = await raceAbort(sftpOpendir(sftp, remotePath), signal);
  const top: SshDirEntry[] = [];
  let total = 0;
  let mainError: unknown;
  let hasMainError = false;
  try {
    for (;;) {
      if (signal?.aborted) throw abortError();
      const batch = await raceAbort(sftpReaddirBatch(sftp, handle), signal);
      if (batch === null) break;
      for (const item of batch) {
        total += 1;
        insertTopDirEntry(top, toDirEntry(item), maxEntries);
      }
    }
  } catch (err) {
    mainError = err;
    hasMainError = true;
  } finally {
    try {
      await sftpCloseHandle(sftp, handle);
    } catch (closeErr) {
      if (!hasMainError) {
        mainError = closeErr;
        hasMainError = true;
      }
    }
  }
  if (hasMainError) throw mainError;
  return {
    entries: top,
    total,
    truncated: total > maxEntries,
  };
}

interface PoolItem {
  key: string;
  client: Client;
  activeOps: number;
  sftp?: Promise<SFTPWrapper>;
  timer?: ReturnType<typeof setTimeout>;
}

export interface SshPoolDeps {
  getPassword: (serverId: string) => string | undefined;
  getKnownHostsFile: () => string | undefined;
  timeoutMs?: number;
  idleCloseMs?: number;
}

/** 按服务器目标复用的 SSH 连接池：仅在无进行中操作时按空闲时间回收，断开后下次调用按需重连（绝不重放进行中的命令） */
export class SshPool implements SshTransport {
  private readonly items = new Map<string, PoolItem>();
  private readonly connecting = new Map<string, Promise<PoolItem>>();
  private readonly deps: SshPoolDeps;
  private closed = false;

  constructor(deps: SshPoolDeps) {
    this.deps = deps;
  }

  private connectionKey(server: SshServerEntry): string {
    return sshTargetKey(server);
  }

  private clearIdleTimer(item: PoolItem): void {
    if (item.timer) {
      clearTimeout(item.timer);
      item.timer = undefined;
    }
  }

  private scheduleIdleClose(item: PoolItem): void {
    this.clearIdleTimer(item);
    if (this.closed || item.activeOps > 0 || this.items.get(item.key) !== item) return;
    item.timer = setTimeout(() => {
      if (item.activeOps === 0) this.evict(item);
    }, this.deps.idleCloseMs ?? IDLE_CLOSE_MS);
    item.timer.unref?.();
  }

  private acquireOp(item: PoolItem): void {
    item.activeOps += 1;
    this.clearIdleTimer(item);
  }

  private releaseOp(item: PoolItem): void {
    item.activeOps = Math.max(0, item.activeOps - 1);
    if (item.activeOps === 0) {
      this.scheduleIdleClose(item);
    }
  }

  private evict(item: PoolItem): void {
    this.clearIdleTimer(item);
    if (this.items.get(item.key) === item) this.items.delete(item.key);
    item.sftp = undefined;
    try {
      item.client.end();
      item.client.destroy();
    } catch {}
  }

  private async getConnection(server: SshServerEntry): Promise<PoolItem> {
    if (this.closed) {
      throw new Error("SSH 连接池已关闭");
    }
    const key = this.connectionKey(server);
    const existing = this.items.get(key);
    if (existing) return existing;
    const inflight = this.connecting.get(key);
    if (inflight) return inflight;

    const promise = (async () => {
      const password = this.deps.getPassword(server.id);
      const established = await establishSshConnection(server, {
        password,
        knownHostsFile: this.deps.getKnownHostsFile(),
        timeoutMs: this.deps.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
      });
      if (this.closed) {
        try {
          established.client.end();
          established.client.destroy();
        } catch {}
        throw new Error("SSH 连接池已关闭");
      }
      const item: PoolItem = { key, client: established.client, activeOps: 0 };
      const cleanup = () => this.evict(item);
      established.client.once("close", cleanup);
      established.client.once("end", cleanup);
      established.client.on("error", cleanup);
      this.items.set(key, item);
      this.scheduleIdleClose(item);
      return item;
    })();

    this.connecting.set(key, promise);
    try {
      return await promise;
    } finally {
      if (this.connecting.get(key) === promise) this.connecting.delete(key);
    }
  }

  private async withItem<T>(
    server: SshServerEntry,
    signal: AbortSignal | undefined,
    fn: (item: PoolItem) => Promise<T>,
  ): Promise<T> {
    if (this.closed) throw new Error("SSH 连接池已关闭");
    if (signal?.aborted) throw abortError();
    const item = await raceAbort(this.getConnection(server), signal);
    if (this.closed) {
      this.evict(item);
      throw new Error("SSH 连接池已关闭");
    }
    if (signal?.aborted) throw abortError();
    this.acquireOp(item);
    try {
      return await fn(item);
    } finally {
      this.releaseOp(item);
    }
  }

  private async getSftp(item: PoolItem, signal?: AbortSignal): Promise<SFTPWrapper> {
    if (this.closed) throw new Error("SSH 连接池已关闭");
    if (signal?.aborted) throw abortError();
    if (!item.sftp) {
      const pending = openSftp(item.client)
        .then((sftp) => {
          if (this.closed || this.items.get(item.key) !== item) {
            try {
              sftp.end();
            } catch {}
            throw new Error("SSH 连接已关闭");
          }
          const invalidate = () => {
            if (item.sftp === pending) item.sftp = undefined;
          };
          sftp.once("close", invalidate);
          sftp.once("end", invalidate);
          sftp.on("error", invalidate);
          return sftp;
        })
        .catch((err) => {
          if (item.sftp === pending) item.sftp = undefined;
          throw err;
        });
      item.sftp = pending;
    }
    const sftp = await raceAbort(item.sftp, signal);
    if (signal?.aborted) throw abortError();
    return sftp;
  }

  async exec(
    server: SshServerEntry,
    command: string,
    opts?: { cwd?: string; timeoutSec?: number; signal?: AbortSignal },
  ): Promise<SshExecResult> {
    const fullCommand =
      opts?.cwd && opts.cwd.trim().length > 0
        ? `cd ${quotePosix(opts.cwd)} && ${command}`
        : command;
    const timeoutSec = Math.min(
      Math.max(1, Math.floor(opts?.timeoutSec ?? DEFAULT_EXEC_TIMEOUT_SEC)),
      MAX_EXEC_TIMEOUT_SEC,
    );

    return this.withItem(
      server,
      opts?.signal,
      (item) =>
        new Promise<SshExecResult>((resolve, reject) => {
          if (opts?.signal?.aborted) {
            reject(abortError());
            return;
          }

          let finished = false;
          let activeChannel: ClientChannel | undefined;

          const closeChannel = (ch: ClientChannel) => {
            ch.on("error", () => {});
            try {
              ch.signal("TERM");
              ch.destroy();
            } catch {}
          };

          const cleanupListeners = () => {
            clearTimeout(timer);
            opts?.signal?.removeEventListener("abort", onAbort);
            item.client.off("close", onClientClose);
          };

          const onAbort = () => {
            if (finished) return;
            finished = true;
            cleanupListeners();
            if (activeChannel) closeChannel(activeChannel);
            reject(abortError());
          };

          const onClientClose = () => {
            if (finished) return;
            finished = true;
            cleanupListeners();
            reject(new Error("SSH 连接在命令执行期间已关闭"));
          };

          const timer = setTimeout(() => {
            if (finished) return;
            finished = true;
            cleanupListeners();
            if (activeChannel) closeChannel(activeChannel);
            reject(new Error(`远程命令执行超时（超过 ${timeoutSec} 秒）`));
          }, timeoutSec * 1000);
          timer.unref?.();

          // 在发出 exec 请求之前注册取消与超时处理，确保等待远端确认阶段同样受控
          opts?.signal?.addEventListener("abort", onAbort, { once: true });
          item.client.once("close", onClientClose);

          try {
            item.client.exec(fullCommand, (err, channel: ClientChannel) => {
              if (finished) {
                // 超时或取消后迟到的回调仍可能交付通道，立即清理避免遗留资源
                if (!err && channel) closeChannel(channel);
                return;
              }
              if (err) {
                finished = true;
                cleanupListeners();
                reject(err);
                return;
              }
              activeChannel = channel;
              const chunks: Buffer[] = [];
              let collected = 0;
              let truncated = false;

              const append = (chunk: Buffer) => {
                if (collected >= MAX_EXEC_OUTPUT_BYTES) {
                  truncated = true;
                  return;
                }
                const remaining = MAX_EXEC_OUTPUT_BYTES - collected;
                if (chunk.length > remaining) {
                  chunks.push(chunk.subarray(0, remaining));
                  collected = MAX_EXEC_OUTPUT_BYTES;
                  truncated = true;
                } else {
                  chunks.push(chunk);
                  collected += chunk.length;
                }
              };

              channel.on("data", append);
              channel.stderr.on("data", append);
              channel.once("error", (channelErr: Error) => {
                if (finished) return;
                finished = true;
                cleanupListeners();
                reject(channelErr);
              });
              channel.once("close", (code: number | null, signalName?: string) => {
                if (finished) return;
                finished = true;
                cleanupListeners();
                resolve({
                  exitCode: typeof code === "number" ? code : null,
                  ...(signalName ? { signal: signalName } : {}),
                  output: Buffer.concat(chunks).toString("utf8"),
                  truncated,
                });
              });
            });
          } catch (err) {
            if (!finished) {
              finished = true;
              cleanupListeners();
              reject(err instanceof Error ? err : new Error(String(err)));
            }
          }
        }),
    );
  }

  async readFile(
    server: SshServerEntry,
    remotePath: string,
    opts?: { offset?: number; limit?: number; signal?: AbortSignal },
  ): Promise<SshReadResult> {
    return this.withItem(server, opts?.signal, async (item) => {
      const sftp = await this.getSftp(item, opts?.signal);
      if (opts?.signal?.aborted) throw abortError();
      const buf = await sftpReadBuffer(sftp, remotePath, MAX_READ_BYTES, opts?.signal);
      if (buf.includes(0)) {
        throw new Error("目标文件包含二进制字节（NUL），不支持以文本读取");
      }
      const text = buf.toString("utf8");
      const trimmed = text.endsWith("\r\n")
        ? text.slice(0, -2)
        : text.endsWith("\n")
          ? text.slice(0, -1)
          : text;
      const lines = text.length === 0 ? [] : trimmed.split(/\r?\n/);
      const totalLines = lines.length;
      const startLine = Math.max(1, Math.floor(opts?.offset ?? 1));
      const limit = Math.min(Math.max(1, Math.floor(opts?.limit ?? 200)), 2000);
      const slice = lines.slice(startLine - 1, startLine - 1 + limit);
      const endLine = slice.length > 0 ? startLine + slice.length - 1 : startLine - 1;
      return {
        content: slice.join("\n"),
        totalLines,
        startLine,
        endLine,
        truncated: endLine < totalLines,
        sizeBytes: buf.length,
      };
    });
  }

  async writeFile(
    server: SshServerEntry,
    remotePath: string,
    content: string,
    opts?: { mkdir?: boolean; signal?: AbortSignal },
  ): Promise<SshWriteResult> {
    if (opts?.signal?.aborted) throw abortError();
    const data = Buffer.from(content, "utf8");
    if (data.length > MAX_WRITE_BYTES) {
      throw new Error(`写入内容超过上限（${Math.round(MAX_WRITE_BYTES / 1024)} KiB）`);
    }
    return this.withItem(server, opts?.signal, async (item) => {
      const sftp = await this.getSftp(item, opts?.signal);
      if (opts?.signal?.aborted) throw abortError();
      if (opts?.mkdir) {
        await sftpMkdirRecursive(sftp, remotePath, opts?.signal);
      }
      if (opts?.signal?.aborted) throw abortError();
      await sftpWriteBuffer(sftp, remotePath, data, opts?.signal);
      return { bytesWritten: data.length };
    });
  }

  async listDir(
    server: SshServerEntry,
    remotePath: string,
    opts?: { signal?: AbortSignal },
  ): Promise<SshListResult> {
    return this.withItem(server, opts?.signal, async (item) => {
      const sftp = await this.getSftp(item, opts?.signal);
      if (opts?.signal?.aborted) throw abortError();
      return sftpListDirTopK(sftp, remotePath, MAX_LS_ENTRIES, opts?.signal);
    });
  }

  closeAll(): void {
    this.closed = true;
    for (const item of [...this.items.values()]) {
      this.evict(item);
    }
  }
}
