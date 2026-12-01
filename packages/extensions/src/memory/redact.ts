// primus-memory 的写前脱敏（ADR 0029）：记忆以明文落盘，写入前把常见密钥格式与用户级 MCP 配置里的
// 环境变量 / 请求头取值替换成 `***`。通用正则参考桌面端 reply-error.ts 的 SECRET_PATTERNS，
// 另补 GitHub 令牌、PEM 私钥块、URL 内凭证与 `key=` / `token=` 一类键值。

import { readFileSync } from "node:fs";
import { join } from "node:path";

const MASK = "***";

/** 通用正则（顺序有关：先整块的私钥与 URL 凭证，再前缀令牌，最后键值） */
const SECRET_PATTERNS: [RegExp, string][] = [
  // PEM 私钥块（缺结束行时到文本末尾）
  [
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
    "[已脱敏的私钥]",
  ],
  // URL 里的用户信息（scheme://user:pass@host、scheme://token@host）
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@]+@/gi, `$1${MASK}@`],
  // JSON 里带引号的值整段替换（值里可能有空格）
  [
    /("(?:x-api-key|api[_-]?key|apikey|access[_-]?token|auth[_-]?token|token|secret|password|credentials?|authorization)"\s*:\s*")(?:[^"\\]|\\.)*(?=")/gi,
    `$1${MASK}`,
  ],
  // 请求头 Authorization: Basic/Bearer/… 后的凭据
  [/\b(authorization["']?\s*[:=]\s*["']?(?:[A-Za-z]+\s+)?)[^\s"',;}*]{4,}/gi, `$1${MASK}`],
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, `$1${MASK}`],
  // 常见前缀令牌：OpenAI / Anthropic、GitHub、GitLab、Slack、AWS 访问密钥
  [/\b(sk-(?:ant-|proj-)?)[A-Za-z0-9_-]{8,}/g, `$1${MASK}`],
  [/\b(gh[pousr]_)[A-Za-z0-9]{16,}/g, `$1${MASK}`],
  [/\b(github_pat_)[A-Za-z0-9_]{16,}/g, `$1${MASK}`],
  [/\b(glpat-)[A-Za-z0-9_-]{16,}/g, `$1${MASK}`],
  [/\b(xox[abposr]-)[A-Za-z0-9-]{8,}/g, `$1${MASK}`],
  [/\bAKIA[0-9A-Z]{16}\b/g, `AKIA${MASK}`],
  // 键值里带引号的整段值（值里可能有空格与转义）：password="my secret pass"、api_key: 'a b c'、token='…'
  [
    /((?:x-api-key|api[_-]?key|apikey|access[_-]?token|auth[_-]?token|\btoken|secret|password|passwd|credentials?|\b[A-Za-z0-9_.-]*(?:key|token|pwd))["']?\s*[:=]\s*)(["'])(?:\\.|(?!\2)[^\\\r\n])*\2/gi,
    `$1$2${MASK}$2`,
  ],
  // 键值：api_key: …、password=…、secret …
  [
    /((?:x-api-key|api[_-]?key|apikey|access[_-]?token|auth[_-]?token|\btoken|secret|password|passwd|credentials?)["']?\s*[:=]\s*["']?)[^\s"',;}]{4,}/gi,
    `$1${MASK}`,
  ],
  // `key=` / `token=` 一类（查询串、命令行、.env）：键名以 key / token / secret 结尾
  [/(\b[A-Za-z0-9_.-]*(?:key|token|secret|pwd)\s*=\s*["']?)[^\s"'&;,}]{4,}/gi, `$1${MASK}`],
];

/** 精确匹配的最短长度：过短的值（如 "1"、"on"）替换掉会误伤正文，且本身不是有效密钥 */
const MIN_EXACT = 4;

/**
 * 用户级 MCP 配置 `<agentDir>/mcp.json` 中各服务器 `env` 与 `headers` 的非空取值（精确匹配脱敏用）。
 * 文件不存在或格式不对时为空。请求头 `Bearer xxx` 这类另把空格后的部分也收进来。
 */
export function mcpSecretValues(
  agentDir: string | undefined,
  read: (path: string) => string = (p) => readFileSync(p, "utf8"),
): string[] {
  if (!agentDir) return [];
  let json: unknown;
  try {
    json = JSON.parse(read(join(agentDir, "mcp.json")));
  } catch {
    return [];
  }
  const servers = (json as { mcpServers?: unknown } | null)?.mcpServers;
  if (!servers || typeof servers !== "object") return [];
  const out = new Set<string>();
  for (const server of Object.values(servers as Record<string, unknown>)) {
    if (!server || typeof server !== "object") continue;
    for (const key of ["env", "headers"] as const) {
      const map = (server as Record<string, unknown>)[key];
      if (!map || typeof map !== "object") continue;
      for (const value of Object.values(map as Record<string, unknown>)) {
        if (typeof value !== "string") continue;
        const v = value.trim();
        if (v.length >= MIN_EXACT) out.add(v);
        const tail = v.split(/\s+/).at(-1) ?? "";
        if (tail !== v && tail.length >= MIN_EXACT) out.add(tail);
      }
    }
  }
  return [...out];
}

/** 脱敏：先精确替换已知取值（长的优先），再套通用正则 */
export function redactSecrets(text: string, exact: readonly string[] = []): string {
  let out = text;
  for (const v of [...exact].sort((a, b) => b.length - a.length)) out = out.split(v).join(MASK);
  for (const [re, replacement] of SECRET_PATTERNS) out = out.replace(re, replacement);
  return out;
}
