// primus-ssh 配置与主机指纹管理（ADR 0027）：
// 复用薄壳 users/<SID>/app/settings.json 里的 advancedEnabled / sshServers，
// 主机公钥指纹（TOFU）单独保存在同目录的 ssh-known-hosts.json，绝不保存密码。

import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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

const SAFE_ID_PATTERN = /^[a-z0-9-]{1,48}$/;
const SAFE_HOST_PATTERN = /^[A-Za-z0-9._:[\]-]+$/;
const SAFE_USER_PATTERN = /^[A-Za-z0-9._@+-]+$/;

export function isValidServerId(id: string): boolean {
  return SAFE_ID_PATTERN.test(id);
}

export function isValidHost(address: string): boolean {
  return (
    address.length > 0 &&
    address.length <= 255 &&
    !address.startsWith("-") &&
    SAFE_HOST_PATTERN.test(address)
  );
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
    const id = typeof r.id === "string" ? r.id.trim().toLowerCase() : "";
    const name = typeof r.name === "string" ? r.name.trim() : "";
    const address = typeof r.address === "string" ? r.address.trim() : "";
    const port = parsePort(r.port);
    const username = typeof r.username === "string" ? r.username.trim() : "";
    if (
      !isValidServerId(id) ||
      seen.has(id) ||
      !name ||
      !isValidHost(address) ||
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
  return `ssh:${serverId.trim().toLowerCase()}`;
}

/** 从 `settings.json` 路径推导同目录下的 `ssh-known-hosts.json` */
export function knownHostsPathFor(settingsPath: string): string {
  return join(dirname(settingsPath), "ssh-known-hosts.json");
}

/** 规范化 `host:port` 键（IPv6 加方括号，统一小写） */
export function hostKeyId(address: string, port: number): string {
  const host = address.trim().toLowerCase();
  const wrapped = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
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

/** 记录或更新某主机的已信任公钥指纹 */
export function trustKnownHost(
  filePath: string,
  address: string,
  port: number,
  key: Buffer,
  now = new Date(),
): KnownHostEntry {
  const store = readKnownHosts(filePath);
  const entry: KnownHostEntry = {
    algorithm: parseHostKeyAlgorithm(key),
    keyBase64: key.toString("base64"),
    sha256: fingerprintSha256(key),
    trustedAt: now.toISOString(),
  };
  store.hosts[hostKeyId(address, port)] = entry;
  writeKnownHosts(filePath, store);
  return entry;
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
