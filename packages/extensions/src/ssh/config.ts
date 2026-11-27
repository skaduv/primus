// primus-ssh 配置与主机指纹管理（ADR 0027）：
// 复用薄壳 users/<SID>/app/settings.json 里的 advancedEnabled / sshServers，
// 主机公钥指纹（TOFU）单独保存在同目录的 ssh-known-hosts.json，绝不保存密码。

import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { isIPv6 } from "node:net";
import { dirname, join } from "node:path";

export interface SshServerEntry {
  id: string;
  name: string;
  address: string;
  port: number;
  username: string;
}

export interface AppSshSettings {
  enabled: boolean;
  servers: SshServerEntry[];
}

export interface KnownHostEntry {
  algorithm: string;
  keyBase64: string;
  sha256: string;
  trustedAt: string;
}

export interface KnownHostsFile {
  v: 1;
  hosts: Record<string, KnownHostEntry>;
}

const SAFE_ASCII_ID_PATTERN = /^[A-Za-z0-9-]{1,48}$/;
const SAFE_ID_PATTERN = /^[a-z0-9-]{1,48}$/;
const SAFE_HOST_PATTERN = /^[A-Za-z0-9._:-]+$/;
const SAFE_USER_PATTERN = /^[A-Za-z0-9._@+-]+$/;

export function isValidServerId(id: string): boolean {
  return SAFE_ID_PATTERN.test(id);
}

/** 先拒绝非 ASCII 字符再转小写（与 Rust `vault::ssh_secret_id` 保持完全一致），支持大写 ASCII UUID */
export function normalizeServerId(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!SAFE_ASCII_ID_PATTERN.test(trimmed)) return undefined;
  return trimmed.toLowerCase();
}

/** 规范化主机地址：去掉合法 IPv6 字面量外层的方括号，供 ssh2 连接与配置统一使用 */
export function normalizeHost(address: string): string {
  const trimmed = address.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1);
    if (isIPv6(inner)) return inner;
  }
  return trimmed;
}

export function isValidHost(address: string): boolean {
  const trimmed = address.trim();
  if (!trimmed || trimmed.length > 255 || trimmed.startsWith("-")) return false;
  if (trimmed.includes("[") || trimmed.includes("]")) {
    if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return false;
    const inner = trimmed.slice(1, -1);
    return inner.length > 0 && inner.length <= 253 && isIPv6(inner);
  }
  if (trimmed.includes(":")) {
    return isIPv6(trimmed);
  }
  return SAFE_HOST_PATTERN.test(trimmed);
}

export function isValidUsername(username: string): boolean {
  return (
    username.length > 0 &&
    username.length <= 128 &&
    !username.startsWith("-") &&
    SAFE_USER_PATTERN.test(username)
  );
}

export function parsePort(raw: unknown): number | undefined {
  const num =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && /^\d+$/.test(raw.trim())
        ? Number(raw.trim())
        : Number.NaN;
  return Number.isInteger(num) && num >= 1 && num <= 65535 ? num : undefined;
}

/** 解析 `settings.json` 中的 SSH 开关与服务器列表；字段不合法的条目忽略 */
export function parseAppSshSettings(rawText: string | undefined): AppSshSettings {
  if (!rawText) return { enabled: false, servers: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { enabled: false, servers: [] };
  }
  if (!parsed || typeof parsed !== "object") return { enabled: false, servers: [] };
  const obj = parsed as Record<string, unknown>;
  const enabled = obj.advancedEnabled === true;
  const rawList = Array.isArray(obj.sshServers) ? obj.sshServers : [];
  const servers: SshServerEntry[] = [];
  const seen = new Set<string>();
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    if (r.example === true) continue;
    const id = typeof r.id === "string" ? normalizeServerId(r.id) : undefined;
    const name = typeof r.name === "string" ? r.name.trim() : "";
    const rawAddress = typeof r.address === "string" ? r.address.trim() : "";
    const address = normalizeHost(rawAddress);
    const port = parsePort(r.port);
    const username = typeof r.username === "string" ? r.username.trim() : "";
    if (
      !id ||
      seen.has(id) ||
      !name ||
      !isValidHost(rawAddress) ||
      port === undefined ||
      !isValidUsername(username)
    ) {
      continue;
    }
    seen.add(id);
    servers.push({ id, name, address, port, username });
  }
  return { enabled, servers };
}

/** 唯一标识一次审批或连接所指向的服务器身份与连接目标（id + 用户名 + 规范化地址 + 端口） */
export function sshTargetKey(
  server: Pick<SshServerEntry, "id" | "address" | "port" | "username">,
): string {
  return `${server.id}\u0000${server.username}@${normalizeHost(server.address).toLowerCase()}:${server.port}`;
}

/** 进程内共享通道：在 `primus-guard` 审批通过时绑定本次 `toolCallId` 的已解析目标，供 `primus-ssh` 执行时核验 */
export interface SshApprovalChannel {
  bind(toolCallId: string, server: SshServerEntry): void;
  take(toolCallId: string | undefined): SshServerEntry | undefined;
  clear(): void;
}

const MAX_BOUND_TARGETS = 256;

export function createSshApprovalChannel(): SshApprovalChannel {
  const bound = new Map<string, SshServerEntry>();
  return {
    bind(toolCallId, server) {
      if (!toolCallId) return;
      if (bound.has(toolCallId)) bound.delete(toolCallId);
      else if (bound.size >= MAX_BOUND_TARGETS) {
        const oldest = bound.keys().next().value;
        if (oldest !== undefined) bound.delete(oldest);
      }
      bound.set(toolCallId, { ...server });
    },
    take(toolCallId) {
      if (!toolCallId) return undefined;
      const target = bound.get(toolCallId);
      if (target) bound.delete(toolCallId);
      return target;
    },
    clear() {
      bound.clear();
    },
  };
}

export const sshApprovalChannel = createSshApprovalChannel();

export type SshSettingsLookup =
  | { configured: false }
  | { configured: true; settings: AppSshSettings };

/** 读取当前进程环境变量 `PRIMUS_APP_SETTINGS` 指向的 SSH 设置 */
export function loadAppSshSettings(
  env: Record<string, string | undefined> = process.env,
  readSettings: (path: string) => string | undefined = (path) => {
    try {
      return readFileSync(path, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw e;
    }
  },
): SshSettingsLookup {
  const path = env.PRIMUS_APP_SETTINGS;
  if (!path) return { configured: false };
  try {
    return { configured: true, settings: parseAppSshSettings(readSettings(path)) };
  } catch {
    return { configured: true, settings: { enabled: false, servers: [] } };
  }
}

/** 按 ID、名称（精确或不区分大小写）或 `user@host` / `host` 解析目标服务器 */
export function resolveServer(
  servers: readonly SshServerEntry[],
  query: string,
): { ok: true; server: SshServerEntry } | { ok: false; error: string } {
  const q = query.trim();
  if (!q) {
    if (servers.length === 1 && servers[0]) return { ok: true, server: servers[0] };
    return {
      ok: false,
      error: `请指定服务器名称或 ID（当前可用：${servers.map((s) => s.name).join("、") || "无"}）`,
    };
  }
  const byId = servers.find((s) => s.id === q.toLowerCase());
  if (byId) return { ok: true, server: byId };
  const byExactName = servers.filter((s) => s.name === q);
  if (byExactName.length === 1 && byExactName[0]) return { ok: true, server: byExactName[0] };
  const lower = q.toLowerCase();
  const byName = servers.filter((s) => s.name.toLowerCase() === lower);
  if (byName.length === 1 && byName[0]) return { ok: true, server: byName[0] };
  if (byName.length > 1) {
    return {
      ok: false,
      error: `找到多台名为“${q}”的服务器，请改用服务器 ID：${byName.map((s) => `${s.name} (${s.id})`).join("、")}`,
    };
  }
  const byEndpoint = servers.filter((s) => {
    const hostPort = `${s.address}:${s.port}`.toLowerCase();
    const userHost = `${s.username}@${s.address}`.toLowerCase();
    const full = `${s.username}@${s.address}:${s.port}`.toLowerCase();
    return (
      s.address.toLowerCase() === lower ||
      hostPort === lower ||
      userHost === lower ||
      full === lower
    );
  });
  if (byEndpoint.length === 1 && byEndpoint[0]) return { ok: true, server: byEndpoint[0] };
  return {
    ok: false,
    error: `未找到名为“${q}”的已配置服务器（当前可用：${servers.map((s) => s.name).join("、") || "无"}）`,
  };
}

/** 保险库里的 SSH 密码键名（与薄壳 vault.rs 的 `ssh:` 前缀一致） */
export function sshSecretId(serverId: string): string {
  const normalized = normalizeServerId(serverId);
  if (!normalized) throw new Error(`无效的 SSH 服务器 ID：${serverId}`);
  return `ssh:${normalized}`;
}

/** 从 `settings.json` 路径推导同目录下的 `ssh-known-hosts.json` */
export function knownHostsPathFor(settingsPath: string): string {
  return join(dirname(settingsPath), "ssh-known-hosts.json");
}

/** 规范化 `host:port` 键（IPv6 加方括号，统一小写） */
export function hostKeyId(address: string, port: number): string {
  const host = normalizeHost(address).toLowerCase();
  const wrapped = host.includes(":") ? `[${host}]` : host;
  return `${wrapped}:${port}`;
}

/** 计算 OpenSSH 风格的 SHA-256 指纹（`SHA256:<无填充 base64>`） */
export function fingerprintSha256(key: Buffer): string {
  const b64 = createHash("sha256").update(key).digest("base64").replace(/=+$/, "");
  return `SHA256:${b64}`;
}

/** 从 RFC 4253 公钥二进制头读取算法名（如 `ssh-ed25519`、`ssh-rsa`） */
export function parseHostKeyAlgorithm(key: Buffer): string {
  if (key.length < 4) return "unknown";
  const len = key.readUInt32BE(0);
  if (len === 0 || len > 128 || 4 + len > key.length) return "unknown";
  const text = key.subarray(4, 4 + len).toString("ascii");
  return /^[A-Za-z0-9@._-]+$/.test(text) ? text : "unknown";
}

export function readKnownHosts(filePath: string): KnownHostsFile {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return { v: 1, hosts: {} };
  }
  try {
    const parsed = JSON.parse(raw) as Partial<KnownHostsFile>;
    if (parsed?.v !== 1 || !parsed.hosts || typeof parsed.hosts !== "object") {
      return { v: 1, hosts: {} };
    }
    const hosts: Record<string, KnownHostEntry> = {};
    for (const [k, v] of Object.entries(parsed.hosts)) {
      if (
        v &&
        typeof v === "object" &&
        typeof v.algorithm === "string" &&
        typeof v.keyBase64 === "string" &&
        typeof v.sha256 === "string" &&
        typeof v.trustedAt === "string"
      ) {
        hosts[k] = v;
      }
    }
    return { v: 1, hosts };
  } catch {
    return { v: 1, hosts: {} };
  }
}

const KNOWN_HOSTS_LOCK_TIMEOUT_MS = 5_000;
const KNOWN_HOSTS_LOCK_STALE_MS = 10_000;
const KNOWN_HOSTS_LOCK_POLL_MS = 20;
const sleepBuf = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  Atomics.wait(sleepBuf, 0, 0, ms);
}

/** 跨进程文件锁：确保信任库的读取、合并与原子替换在同一临界区内完成，避免并发确认互相覆盖 */
function withKnownHostsLock<T>(filePath: string, fn: () => T): T {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const lockPath = `${filePath}.lock`;
  const deadline = Date.now() + KNOWN_HOSTS_LOCK_TIMEOUT_MS;
  let fd: number | undefined;

  for (;;) {
    try {
      fd = openSync(lockPath, "wx", 0o600);
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw err;
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > KNOWN_HOSTS_LOCK_STALE_MS) {
          rmSync(lockPath, { force: true });
          continue;
        }
      } catch {
        // 锁刚被持有者释放，立即重试
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error("等待主机指纹库写入锁超时，请稍后重试");
      }
      sleepSync(KNOWN_HOSTS_LOCK_POLL_MS);
    }
  }

  try {
    return fn();
  } finally {
    try {
      closeSync(fd);
    } catch {}
    try {
      rmSync(lockPath, { force: true });
    } catch {}
  }
}

/** 原子写入 `ssh-known-hosts.json` */
export function writeKnownHosts(filePath: string, data: KnownHostsFile): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    renameSync(tmp, filePath);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {}
    throw err;
  }
}

/** 记录或更新某主机的已信任公钥指纹（跨进程临界区内读-并-写，避免并发丢失记录） */
export function trustKnownHost(
  filePath: string,
  address: string,
  port: number,
  key: Buffer,
  now = new Date(),
): KnownHostEntry {
  const entry: KnownHostEntry = {
    algorithm: parseHostKeyAlgorithm(key),
    keyBase64: key.toString("base64"),
    sha256: fingerprintSha256(key),
    trustedAt: now.toISOString(),
  };
  return withKnownHostsLock(filePath, () => {
    const store = readKnownHosts(filePath);
    store.hosts[hostKeyId(address, port)] = entry;
    writeKnownHosts(filePath, store);
    return entry;
  });
}

export type HostKeyCheckResult =
  | { ok: true; entry: KnownHostEntry }
  | {
      ok: false;
      code: "host_key_unknown" | "host_key_changed";
      fingerprint: string;
      algorithm: string;
      expectedFingerprint?: string;
    };

/** 核对远端主机公钥：未记录返回 `host_key_unknown`，与记录不符返回 `host_key_changed` */
export function checkHostKey(
  filePath: string | undefined,
  address: string,
  port: number,
  key: Buffer,
  acceptFingerprint?: string,
): HostKeyCheckResult {
  const fingerprint = fingerprintSha256(key);
  const algorithm = parseHostKeyAlgorithm(key);
  const store = filePath ? readKnownHosts(filePath) : { v: 1 as const, hosts: {} };
  const existing = store.hosts[hostKeyId(address, port)];

  if (existing && existing.sha256 === fingerprint) {
    return { ok: true, entry: existing };
  }
  if (acceptFingerprint && acceptFingerprint.trim() === fingerprint) {
    const entry = filePath
      ? trustKnownHost(filePath, address, port, key)
      : {
          algorithm,
          keyBase64: key.toString("base64"),
          sha256: fingerprint,
          trustedAt: new Date().toISOString(),
        };
    return { ok: true, entry };
  }
  if (existing) {
    return {
      ok: false,
      code: "host_key_changed",
      fingerprint,
      algorithm,
      expectedFingerprint: existing.sha256,
    };
  }
  return {
    ok: false,
    code: "host_key_unknown",
    fingerprint,
    algorithm,
  };
}
