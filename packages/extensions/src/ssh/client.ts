// primus-ssh 传输层与连接池（ADR 0027）：基于纯 JS ssh2（SFTP + exec），
// 支持密码（含 keyboard-interactive）、系统 SSH Agent、本机默认私钥，严格执行主机指纹校验（TOFU）。

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SshAuthMethod, SshConnectResult } from "@primus/protocol";
import { Client, type ClientChannel, type ConnectConfig, type SFTPWrapper } from "ssh2";
import { checkHostKey, type HostKeyCheckResult, type SshServerEntry } from "./config.ts";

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
    opts?: { offset?: number; limit?: number },
  ): Promise<SshReadResult>;
  writeFile(
    server: SshServerEntry,
    remotePath: string,
    content: string,
    opts?: { mkdir?: boolean },
  ): Promise<SshWriteResult>;
  listDir(server: SshServerEntry, remotePath: string): Promise<SshListResult>;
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
      if (privateKey.length > 0) {
        candidates.push({
          method: "key",
          config: { privateKey },
        });
      }
    } catch {
      // 私钥不存在或不可读时跳过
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

    client.once("error", (err: Error & { level?: string }) => {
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
      if (err.level === "client-authentication" || /authentication/i.test(err.message)) {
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

    const config: ConnectConfig = {
      host: target.address,
      port: target.port,
      username: target.username,
      readyTimeout: opts.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
      keepaliveInterval: 15_000,
      keepaliveCountMax: 3,
      ...candidate.config,
      hostVerifier: (key: Buffer) => {
        hostCheck = checkHostKey(
          opts.knownHostsFile,
          target.address,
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
      finishErr(err instanceof Error ? err : new Error(String(err)));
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

function openSftp(client: Client): Promise<SFTPWrapper> {
  return new Promise((resolve, reject) => {
    client.sftp((err, sftp) => {
      if (err) reject(err);
      else resolve(sftp);
    });
  });
}

function sftpReadBuffer(sftp: SFTPWrapper, remotePath: string, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const stream = sftp.createReadStream(remotePath);
    const chunks: Buffer[] = [];
    let total = 0;
    let failed = false;
    stream.on("data", (chunk: Buffer) => {
      if (failed) return;
      total += chunk.length;
      if (total > maxBytes) {
        failed = true;
        stream.destroy();
        reject(new Error(`文件超过读取上限（${Math.round(maxBytes / 1024)} KiB）`));
        return;
      }
      chunks.push(chunk);
    });
    stream.on("error", (err: Error) => {
      if (!failed) {
        failed = true;
        reject(err);
      }
    });
    stream.on("end", () => {
      if (!failed) resolve(Buffer.concat(chunks));
    });
  });
}

function sftpWriteBuffer(sftp: SFTPWrapper, remotePath: string, data: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    const stream = sftp.createWriteStream(remotePath, { flags: "w" });
    let done = false;
    stream.on("error", (err: Error) => {
      if (!done) {
        done = true;
        reject(err);
      }
    });
    stream.on("close", () => {
      if (!done) {
        done = true;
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

async function sftpMkdirRecursive(sftp: SFTPWrapper, remoteFilePath: string): Promise<void> {
  const normalized = remoteFilePath.replaceAll("\\", "/");
  const idx = normalized.lastIndexOf("/");
  if (idx <= 0) return;
  const dirPath = normalized.slice(0, idx);
  const parts = dirPath.split("/").filter(Boolean);
  let cur = dirPath.startsWith("/") ? "" : ".";
  for (const part of parts) {
    cur = cur === "" ? `/${part}` : cur === "." ? part : `${cur}/${part}`;
    try {
      await sftpMkdir(sftp, cur);
    } catch {
      // 目录已存在时忽略，最终写文件若仍失败会如实报错
    }
  }
}

function sftpReaddir(sftp: SFTPWrapper, remotePath: string): Promise<SshDirEntry[]> {
  return new Promise((resolve, reject) => {
    sftp.readdir(remotePath, (err, list) => {
      if (err) {
        reject(err);
        return;
      }
      const entries: SshDirEntry[] = list.map((item) => {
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
      });
      resolve(entries);
    });
  });
}

interface PoolItem {
  key: string;
  client: Client;
  sftp?: Promise<SFTPWrapper>;
  timer?: ReturnType<typeof setTimeout>;
}

export interface SshPoolDeps {
  getPassword: (serverId: string) => string | undefined;
  getKnownHostsFile: () => string | undefined;
  timeoutMs?: number;
  idleCloseMs?: number;
}

/** 按服务器 ID 复用的 SSH 连接池：连接空闲自动断开，断开后下次调用按需重连（绝不重放进行中的命令） */
export class SshPool implements SshTransport {
  private readonly items = new Map<string, PoolItem>();
  private readonly connecting = new Map<string, Promise<PoolItem>>();
  private readonly deps: SshPoolDeps;

  constructor(deps: SshPoolDeps) {
    this.deps = deps;
  }

  private connectionKey(server: SshServerEntry): string {
    return `${server.id}\u0000${server.username}@${server.address}:${server.port}`;
  }

  private touch(item: PoolItem): void {
    if (item.timer) clearTimeout(item.timer);
    item.timer = setTimeout(() => {
      this.evict(item);
    }, this.deps.idleCloseMs ?? IDLE_CLOSE_MS);
    item.timer.unref?.();
  }

  private evict(item: PoolItem): void {
    if (item.timer) clearTimeout(item.timer);
    if (this.items.get(item.key) === item) this.items.delete(item.key);
    try {
      item.client.end();
      item.client.destroy();
    } catch {}
  }

  private async getConnection(server: SshServerEntry): Promise<PoolItem> {
    const key = this.connectionKey(server);
    const existing = this.items.get(key);
    if (existing) {
      this.touch(existing);
      return existing;
    }
    const inflight = this.connecting.get(key);
    if (inflight) return inflight;

    const promise = (async () => {
      const password = this.deps.getPassword(server.id);
      const established = await establishSshConnection(server, {
        password,
        knownHostsFile: this.deps.getKnownHostsFile(),
        timeoutMs: this.deps.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
      });
      const item: PoolItem = { key, client: established.client };
      const cleanup = () => this.evict(item);
      established.client.once("close", cleanup);
      established.client.once("end", cleanup);
      established.client.once("error", cleanup);
      this.items.set(key, item);
      this.touch(item);
      return item;
    })();

    this.connecting.set(key, promise);
    try {
      return await promise;
    } finally {
      if (this.connecting.get(key) === promise) this.connecting.delete(key);
    }
  }

  private async getSftp(server: SshServerEntry): Promise<SFTPWrapper> {
    const item = await this.getConnection(server);
    if (!item.sftp) {
      item.sftp = openSftp(item.client).catch((err) => {
        item.sftp = undefined;
        throw err;
      });
    }
    const sftp = await item.sftp;
    this.touch(item);
    return sftp;
  }

  async exec(
    server: SshServerEntry,
    command: string,
    opts?: { cwd?: string; timeoutSec?: number; signal?: AbortSignal },
  ): Promise<SshExecResult> {
    const item = await this.getConnection(server);
    const fullCommand = opts?.cwd?.trim()
      ? `cd ${quotePosix(opts.cwd.trim())} && ${command}`
      : command;
    const timeoutSec = Math.min(
      Math.max(1, Math.floor(opts?.timeoutSec ?? DEFAULT_EXEC_TIMEOUT_SEC)),
      MAX_EXEC_TIMEOUT_SEC,
    );

    return new Promise<SshExecResult>((resolve, reject) => {
      if (opts?.signal?.aborted) {
        reject(new Error("操作已取消"));
        return;
      }
      item.client.exec(fullCommand, (err, channel: ClientChannel) => {
        if (err) {
          reject(err);
          return;
        }
        const chunks: Buffer[] = [];
        let collected = 0;
        let truncated = false;
        let finished = false;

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

        const cleanupListeners = () => {
          clearTimeout(timer);
          opts?.signal?.removeEventListener("abort", onAbort);
        };

        const onAbort = () => {
          if (finished) return;
          finished = true;
          cleanupListeners();
          try {
            channel.signal("TERM");
            channel.close();
          } catch {}
          reject(new Error("操作已取消"));
        };

        const timer = setTimeout(() => {
          if (finished) return;
          finished = true;
          cleanupListeners();
          try {
            channel.signal("TERM");
            channel.close();
          } catch {}
          reject(new Error(`远程命令执行超时（超过 ${timeoutSec} 秒）`));
        }, timeoutSec * 1000);
        timer.unref?.();

        opts?.signal?.addEventListener("abort", onAbort, { once: true });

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
          this.touch(item);
          resolve({
            exitCode: typeof code === "number" ? code : null,
            ...(signalName ? { signal: signalName } : {}),
            output: Buffer.concat(chunks).toString("utf8"),
            truncated,
          });
        });
      });
    });
  }

  async readFile(
    server: SshServerEntry,
    remotePath: string,
    opts?: { offset?: number; limit?: number },
  ): Promise<SshReadResult> {
    const sftp = await this.getSftp(server);
    const buf = await sftpReadBuffer(sftp, remotePath, MAX_READ_BYTES);
    if (buf.includes(0)) {
      throw new Error("目标文件包含二进制字节（NUL），不支持以文本读取");
    }
    const text = buf.toString("utf8");
    const trimmed = text.endsWith("\r\n")
      ? text.slice(0, -2)
      : text.endsWith("\n")
        ? text.slice(0, -1)
        : text;
    const lines = trimmed.length === 0 ? [] : trimmed.split(/\r?\n/);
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
  }

  async writeFile(
    server: SshServerEntry,
    remotePath: string,
    content: string,
    opts?: { mkdir?: boolean },
  ): Promise<SshWriteResult> {
    const data = Buffer.from(content, "utf8");
    if (data.length > MAX_WRITE_BYTES) {
      throw new Error(`写入内容超过上限（${Math.round(MAX_WRITE_BYTES / 1024)} KiB）`);
    }
    const sftp = await this.getSftp(server);
    if (opts?.mkdir) {
      await sftpMkdirRecursive(sftp, remotePath);
    }
    await sftpWriteBuffer(sftp, remotePath, data);
    return { bytesWritten: data.length };
  }

  async listDir(server: SshServerEntry, remotePath: string): Promise<SshListResult> {
    const sftp = await this.getSftp(server);
    const all = await sftpReaddir(sftp, remotePath);
    all.sort((a, b) => {
      if (a.type === "dir" && b.type !== "dir") return -1;
      if (a.type !== "dir" && b.type === "dir") return 1;
      return a.name.localeCompare(b.name);
    });
    const truncated = all.length > MAX_LS_ENTRIES;
    return {
      entries: truncated ? all.slice(0, MAX_LS_ENTRIES) : all,
      total: all.length,
      truncated,
    };
  }

  closeAll(): void {
    for (const item of [...this.items.values()]) {
      this.evict(item);
    }
  }
}
