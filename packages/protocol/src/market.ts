// 能力市场索引（ADR 0024 第 5 节，`primus-market` format 1）的类型、校验与版本规则。
// 生成器（scripts/build-market.mjs）与前端（features/market）共用：
// - 已知字段严格校验（类型、取值、格式），未知字段忽略（不出现在校验结果里）；
// - 索引骨架（format、id、entries 等）不合格时整份拒绝；单个条目不合格时跳过并给出警告——客户端照常显示其余条目，
//   生成器把警告也当作错误（`strict`）；
// - 版本号用 SemVer 2.0（不带构建元数据），兼容范围支持 `>=` `>` `<=` `<` `=` 与裸版本，空格为“且”、`||` 为“或”、`*` 为任意。
// 只用可擦除的 TS 语法：scripts/ 下的 .mjs 直接由 Node 去掉类型后导入本文件。

/** 索引格式版本 */
export const MARKET_FORMAT = 1;

/** 条目的三类（ADR 0024 第 2 节）；安装 ID 在三类之间唯一 */
export const MARKET_KINDS = ["skill", "mcp", "plugin"] as const;
export type MarketKind = (typeof MARKET_KINDS)[number];

/** 多语言文本：语言代码 → 文本（首版只有 `zh`） */
export type LocalizedText = Record<string, string>;

/** 单个安装包大小上限：技能 64 MiB，MCP / 插件 256 MiB（ADR 0024 第 7.1 节） */
export const MARKET_PACKAGE_LIMITS: Record<MarketKind, number> = {
  skill: 64 * 1024 * 1024,
  mcp: 256 * 1024 * 1024,
  plugin: 256 * 1024 * 1024,
};

export interface MarketTag {
  title: LocalizedText;
}

export interface MarketIndexMetadata {
  /** 分类：键 → 显示名 */
  categories: Record<string, MarketTag>;
  /** 标签（如 `featured` 精选）：键 → 显示名 */
  labels: Record<string, MarketTag>;
}

export interface MarketPackage {
  /** Release 附件名（相对索引所在的 Release） */
  file: string;
  size: number;
  /** 小写十六进制 SHA-256 */
  sha256: string;
}

/** MCP 安装包的目标架构（Windows x64 / ARM64，ADR 0024 第 6 节第 2 步） */
export const MARKET_ARCHES = ["x64", "arm64"] as const;
export type MarketArch = (typeof MARKET_ARCHES)[number];

/**
 * MCP 模板里需要用户填写的一个环境变量 / 请求头：只声明名字、标签、说明、是否必填、是否密钥与获取指引，不带值。
 * `secret` 为真时界面用密码输入框（值仍明文保存在本机，ADR 0024 第 7.2 节）
 */
export interface MarketMcpField {
  required: boolean;
  label?: LocalizedText;
  description?: LocalizedText;
  secret?: boolean;
  helpUrl?: string;
}

export interface MarketMcpTemplate {
  transport: "stdio" | "http";
  /** stdio：运行时 */
  runtime?: "node" | "python";
  /** stdio：入口文件（相对安装目录，`/` 分隔） */
  entry?: string;
  /** stdio：入口文件之后的固定参数 */
  args?: string[];
  /** http：服务器地址 */
  url?: string;
  auth?: "oauth" | "apiKey" | "none";
  env?: Record<string, MarketMcpField>;
  headers?: Record<string, MarketMcpField>;
  exposure?: string;
}

/** 已安装的远程插件保存公开的连接声明，不含用户填写的值。 */
export interface MarketPluginConnector {
  url: string;
  auth: "oauth" | "apiKey";
  headers?: Record<string, MarketMcpField>;
  exposure?: string;
}

/** 市场插件的消息渠道声明：由薄壳用内置运行时托管，经 stdio JSONL 桥接微信等外部会话。 */
export interface MarketPluginChannel {
  runtime: "node";
  /** 插件目录内的相对路径（`/` 分隔，位于 `channel/` 下，最多一层子目录，如 `channel/index.js`、`channel/sub/worker.js`） */
  entry: string;
  auth: "qr";
}

// 与生成器 pluginResource、薄壳 market/plugin.rs 保持一致：channel/*.js 或 channel/<子目录>/*.js
const CHANNEL_ENTRY_RE = /^channel\/(?:[A-Za-z0-9._-]+\/)?[A-Za-z0-9._-]+\.js$/;

/** 可供当前客户端托管的插件渠道声明；不识别的组合绝不作为普通插件安装。 */
export function pluginChannel(raw: unknown): MarketPluginChannel | null {
  if (!isObj(raw)) return null;
  if (raw.runtime !== "node" || raw.auth !== "qr" || typeof raw.entry !== "string") return null;
  if (
    raw.entry.length > 260 ||
    !CHANNEL_ENTRY_RE.test(raw.entry) ||
    raw.entry.split("/").some((p) => p === "." || p === ".." || p.startsWith("."))
  )
    return null;
  return { runtime: "node", entry: raw.entry, auth: "qr" };
}

/** 渠道契约相同的更新沿用本机已保存的凭据；契约变化时须先断开再更新。 */
export function pluginChannelContract(c: MarketPluginChannel | null | undefined): string {
  if (!c) return "";
  return JSON.stringify([c.runtime, c.entry, c.auth]);
}

/** 可供当前客户端连接的模板子集；不识别的组合绝不作为独立插件安装。 */
export function pluginConnector(mcp: MarketMcpTemplate | undefined): MarketPluginConnector | null {
  if (
    mcp?.transport !== "http" ||
    (mcp.auth !== "oauth" && mcp.auth !== "apiKey") ||
    typeof mcp.url !== "string" ||
    !mcp.url.startsWith("https://") ||
    /[\s\\?#]/u.test(mcp.url) ||
    [...mcp.url].some((ch) => (ch.codePointAt(0) ?? 0) < 32 || ch === "\x7f") ||
    !/^[^/@]+(?:\/|$)/u.test(mcp.url.slice(8)) ||
    mcp.env !== undefined ||
    mcp.runtime !== undefined ||
    mcp.entry !== undefined ||
    mcp.args !== undefined
  )
    return null;
  const Url = (
    globalThis as unknown as {
      URL?: new (url: string) => { hostname: string; username: string; password: string };
    }
  ).URL;
  if (!Url) return null;
  try {
    const parsed = new Url(mcp.url);
    if (!parsed.hostname || parsed.username || parsed.password) return null;
  } catch {
    return null;
  }
  if (
    mcp.exposure !== undefined &&
    !["direct", "deferred", "codemode", "hidden"].includes(mcp.exposure)
  )
    return null;
  const headers = Object.entries(mcp.headers ?? {});
  const names = headers.map(([k]) => k.toLowerCase());
  if (
    headers.length > 64 ||
    new Set(names).size !== names.length ||
    headers.some(([k]) => !isValidEnvName(k)) ||
    names.some((n) =>
      /^(?:host|connection|content-length|transfer-encoding|upgrade|proxy-.*|mcp-.*|accept|content-type)$/u.test(
        n,
      ),
    ) ||
    (mcp.auth === "oauth" ? headers.length !== 0 : !headers.some(([, field]) => field.required))
  )
    return null;
  return {
    url: mcp.url,
    auth: mcp.auth,
    ...(headers.length ? { headers: mcp.headers } : {}),
    ...(mcp.exposure ? { exposure: mcp.exposure } : {}),
  };
}

/** 公开契约相同的更新沿用原连接；文案与字段顺序不改变凭据的用途。 */
export function pluginConnectionContract(c: MarketPluginConnector | null | undefined): string {
  if (!c) return "";
  const fields = Object.keys(c.headers ?? {})
    .sort()
    .map((k) => [k, c.headers?.[k]?.required === true, c.headers?.[k]?.secret === true]);
  return JSON.stringify([c.url, c.auth, c.exposure ?? null, fields]);
}

export interface MarketVersion {
  version: string;
  /** 发布时间（Unix 秒） */
  publishTimestamp: number;
  /** 兼容范围：`primus` 为 App 版本范围；缺省为兼容任何版本 */
  engines?: { primus?: string };
  changelog?: LocalizedText;
  /** 与架构无关的安装包（技能、插件必有；MCP 与 `packages` 二选一） */
  package?: MarketPackage;
  /** MCP：按架构区分的安装包（`mcp-<名>-<版本>-<arch>.zip`），至少一个架构 */
  packages?: Partial<Record<MarketArch, MarketPackage>>;
  /**
   * MCP：源码（`mcp/<名>/server/` 中提交到仓库的文件）的 SHA-256。依赖在 CI 上安装，同样的源码两次安装的字节
   * 未必完全相同；生成器据此判断“同名同版本内容是否变了”，没变就沿用已发布的安装包
   */
  sourceSha256?: string;
  mcp?: MarketMcpTemplate;
  /** 插件：消息渠道声明（与 `mcp` 二选一） */
  channel?: MarketPluginChannel;
}

export interface MarketEntry {
  name: string;
  kind: MarketKind;
  title: LocalizedText;
  description?: LocalizedText;
  /** 图标附件名（相对索引所在的 Release） */
  icon?: string;
  /** README 附件名（Markdown，相对索引所在的 Release） */
  readme?: string;
  metadata: { category?: string; labels: string[] };
  /** 按版本从高到低 */
  versions: MarketVersion[];
}

export interface MarketIndex {
  format: typeof MARKET_FORMAT;
  id: string;
  title: LocalizedText;
  commit?: string;
  /** 生成时间（Unix 秒） */
  generatedAt: number;
  metadata: MarketIndexMetadata;
  entries: MarketEntry[];
}

export type MarketParseResult =
  | { ok: true; index: MarketIndex; warnings: string[] }
  | { ok: false; errors: string[] };

// ---------- 格式规则 ----------

/** 条目名：字母、数字、`-`、`_`，最长 64（与 Core 的 MCP 服务器名规则一致，ADR 0024 第 4.1 节） */
export const MARKET_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** Release 附件名：GitHub Release 的附件没有目录，只能是一个安全的文件名 */
export const MARKET_ASSET_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const KEY_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,127}$/;

/** 环境变量 / 请求头名是否合法：拒绝 `__proto__`，避免普通对象赋值静默丢弃声明 */
export function isValidEnvName(name: string): boolean {
  return name !== "__proto__" && ENV_NAME_RE.test(name);
}
const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?$/;

/** Release 附件名是否安全（不含目录、`..`，不以点开头） */
export function isSafeAssetName(name: string): boolean {
  return MARKET_ASSET_RE.test(name) && !name.includes("..");
}

// ---------- SemVer ----------

export interface SemVer {
  major: number;
  minor: number;
  patch: number;
  prerelease: (string | number)[];
}

export function parseSemVer(text: string): SemVer | null {
  const m = SEMVER_RE.exec(text);
  if (!m) return null;
  const prerelease = m[4] ? m[4].split(".").map((p) => (/^\d+$/.test(p) ? Number(p) : p)) : [];
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), prerelease };
}

/** 比较两个版本（SemVer 优先级）：a < b 为负、相等为 0、a > b 为正。无效版本排在最前 */
export function compareSemVer(a: string, b: string): number {
  const x = parseSemVer(a);
  const y = parseSemVer(b);
  if (!x || !y) return (x ? 1 : 0) - (y ? 1 : 0);
  for (const k of ["major", "minor", "patch"] as const) {
    if (x[k] !== y[k]) return x[k] - y[k];
  }
  if (!x.prerelease.length || !y.prerelease.length) {
    return (x.prerelease.length ? -1 : 0) - (y.prerelease.length ? -1 : 0);
  }
  const n = Math.max(x.prerelease.length, y.prerelease.length);
  for (let i = 0; i < n; i++) {
    const p = x.prerelease[i];
    const q = y.prerelease[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    if (typeof p === "number" && typeof q === "number") return p - q;
    if (typeof p === "number") return -1;
    if (typeof q === "number") return 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

export function isPrerelease(version: string): boolean {
  return (parseSemVer(version)?.prerelease.length ?? 0) > 0;
}

const COMPARATOR_RE = /^(>=|<=|>|<|=)?(.+)$/;

/** 兼容范围是否合法 */
export function isValidRange(range: string): boolean {
  return parseRange(range) !== null;
}

type Comparator = { op: ">=" | "<=" | ">" | "<" | "="; version: string };

function parseRange(range: string): Comparator[][] | null {
  const text = range.trim();
  if (!text) return null;
  const alternatives: Comparator[][] = [];
  for (const part of text.split("||")) {
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    if (!tokens.length) return null;
    const set: Comparator[] = [];
    for (const token of tokens) {
      if (token === "*") continue;
      const m = COMPARATOR_RE.exec(token);
      const version = m?.[2];
      if (!m || !version || !parseSemVer(version)) return null;
      set.push({ op: (m[1] ?? "=") as Comparator["op"], version });
    }
    alternatives.push(set);
  }
  return alternatives;
}

/**
 * `version` 是否满足 `range`。与 npm 一样，预发布版本只在同一 `主.次.修订` 的比较项也带预发布时才算满足
 * （`>=0.9.0` 不包括 `1.0.0-beta.1`），无效的范围或版本一律不满足。
 */
export function satisfiesRange(version: string, range: string): boolean {
  const v = parseSemVer(version);
  const alternatives = parseRange(range);
  if (!v || !alternatives) return false;
  return alternatives.some((set) => {
    const ok = set.every(({ op, version: target }) => {
      const c = compareSemVer(version, target);
      switch (op) {
        case ">=":
          return c >= 0;
        case "<=":
          return c <= 0;
        case ">":
          return c > 0;
        case "<":
          return c < 0;
        default:
          return c === 0;
      }
    });
    if (!ok || !v.prerelease.length) return ok;
    return set.some(({ version: target }) => {
      const t = parseSemVer(target);
      return (
        t !== null &&
        t.prerelease.length > 0 &&
        t.major === v.major &&
        t.minor === v.minor &&
        t.patch === v.patch
      );
    });
  });
}

/** 版本是否兼容当前 App：没有 `engines.primus` 视为兼容；App 版本未知（mock）时只看范围是否合法 */
export function isVersionCompatible(version: MarketVersion, appVersion: string | null): boolean {
  const range = version.engines?.primus;
  if (!range) return true;
  if (!appVersion || !parseSemVer(appVersion)) return isValidRange(range);
  return satisfiesRange(appVersion, range);
}

/** 推荐版本：兼容当前 App 的最高非预发布版本（ADR 0024 第 5 节）；没有时为 null */
export function recommendedVersion(
  entry: MarketEntry,
  appVersion: string | null,
): MarketVersion | null {
  let best: MarketVersion | null = null;
  for (const v of entry.versions) {
    if (isPrerelease(v.version) || !isVersionCompatible(v, appVersion)) continue;
    if (!best || compareSemVer(v.version, best.version) > 0) best = v;
  }
  return best;
}

/** 取多语言文本：优先 `lang`，其次 `zh`、`en`，再其次任意一个 */
export function localized(text: LocalizedText | undefined, lang = "zh"): string {
  if (!text) return "";
  return text[lang] ?? text.zh ?? text.en ?? Object.values(text)[0] ?? "";
}

// ---------- 校验 ----------

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v);

class Issues {
  readonly list: string[] = [];
  add(path: string, message: string): void {
    this.list.push(`${path}：${message}`);
  }
}

function text(v: unknown, path: string, issues: Issues): LocalizedText | undefined {
  if (!isObj(v)) {
    issues.add(path, "应为 { 语言: 文本 } 对象");
    return undefined;
  }
  const out: LocalizedText = {};
  for (const [lang, value] of Object.entries(v)) {
    if (!/^[a-z]{2}(-[A-Za-z0-9]+)?$/.test(lang)) {
      issues.add(`${path}.${lang}`, "语言代码无效");
      continue;
    }
    if (typeof value !== "string" || !value.trim()) {
      issues.add(`${path}.${lang}`, "应为非空字符串");
      continue;
    }
    out[lang] = value;
  }
  if (!Object.keys(out).length) {
    issues.add(path, "至少要有一种语言的文本");
    return undefined;
  }
  return out;
}

function optionalText(v: unknown, path: string, issues: Issues): LocalizedText | undefined {
  return v === undefined ? undefined : text(v, path, issues);
}

function tags(v: unknown, path: string, issues: Issues): Record<string, MarketTag> {
  const out: Record<string, MarketTag> = {};
  if (v === undefined) return out;
  if (!isObj(v)) {
    issues.add(path, "应为对象");
    return out;
  }
  for (const [key, tag] of Object.entries(v)) {
    if (!KEY_RE.test(key)) {
      issues.add(`${path}.${key}`, "键只能是字母、数字、- 与 _");
      continue;
    }
    if (!isObj(tag)) {
      issues.add(`${path}.${key}`, "应为对象");
      continue;
    }
    const title = text(tag.title, `${path}.${key}.title`, issues);
    if (title) out[key] = { title };
  }
  return out;
}

function httpsUrl(v: unknown, path: string, issues: Issues): string | undefined {
  if (typeof v !== "string" || !/^https:\/\/[^\s/]+[^\s]*$/.test(v)) {
    issues.add(path, "应为 https 地址");
    return undefined;
  }
  return v;
}

function fields(
  v: unknown,
  path: string,
  issues: Issues,
): Record<string, MarketMcpField> | undefined {
  if (v === undefined) return undefined;
  if (!isObj(v)) {
    issues.add(path, "应为对象");
    return undefined;
  }
  const out: Record<string, MarketMcpField> = {};
  for (const [name, spec] of Object.entries(v)) {
    const p = `${path}.${name}`;
    if (!isValidEnvName(name)) {
      issues.add(p, "名字无效");
      continue;
    }
    if (path.endsWith(".env") && isReservedEnvName(name)) {
      issues.add(
        p,
        "是保留的环境变量名（PRIMUS_ 开头、PATH、NODE_OPTIONS、PYTHONPATH、PYTHONHOME 等）",
      );
      continue;
    }
    if (!isObj(spec)) {
      issues.add(p, "应为对象");
      continue;
    }
    if ("value" in spec || "default" in spec) {
      issues.add(p, "只能声明名字、标签与获取指引，不能带值");
      continue;
    }
    if (spec.required !== undefined && typeof spec.required !== "boolean") {
      issues.add(`${p}.required`, "应为布尔值");
      continue;
    }
    if (spec.secret !== undefined && typeof spec.secret !== "boolean") {
      issues.add(`${p}.secret`, "应为布尔值");
      continue;
    }
    const field: MarketMcpField = { required: spec.required === true };
    const label = optionalText(spec.label, `${p}.label`, issues);
    if (label) field.label = label;
    const description = optionalText(spec.description, `${p}.description`, issues);
    if (description) field.description = description;
    if (spec.secret === true) field.secret = true;
    if (spec.helpUrl !== undefined) {
      const url = httpsUrl(spec.helpUrl, `${p}.helpUrl`, issues);
      if (url) field.helpUrl = url;
    }
    out[name] = field;
  }
  return out;
}

function mcpTemplate(v: unknown, path: string, issues: Issues): MarketMcpTemplate | undefined {
  if (!isObj(v)) {
    issues.add(path, "应为对象");
    return undefined;
  }
  const before = issues.list.length;
  const transport = v.transport;
  if (transport !== "stdio" && transport !== "http") {
    issues.add(`${path}.transport`, "应为 stdio 或 http");
    return undefined;
  }
  const out: MarketMcpTemplate = { transport };
  if (transport === "stdio") {
    if (v.runtime !== "node" && v.runtime !== "python")
      issues.add(`${path}.runtime`, "stdio 服务器的 runtime 应为 node 或 python");
    else out.runtime = v.runtime;
    if (typeof v.entry !== "string" || !isSafeRelativePath(v.entry))
      issues.add(`${path}.entry`, "应为安装目录内的相对路径");
    else out.entry = v.entry;
    if (v.args !== undefined) {
      if (!Array.isArray(v.args) || !v.args.every(isSafeArg))
        issues.add(`${path}.args`, "应为字符串数组（每项不超过 1024 个字符，不含控制字符）");
      else out.args = [...(v.args as string[])];
    }
  } else {
    const url = httpsUrl(v.url, `${path}.url`, issues);
    if (url) out.url = url;
    if (v.runtime !== undefined || v.entry !== undefined || v.args !== undefined)
      issues.add(path, "HTTP 服务器不能声明 stdio 启动参数");
  }
  if (v.auth !== undefined) {
    if (v.auth !== "oauth" && v.auth !== "apiKey" && v.auth !== "none")
      issues.add(`${path}.auth`, "应为 oauth、apiKey 或 none");
    else out.auth = v.auth;
  }
  const env = fields(v.env, `${path}.env`, issues);
  if (env) out.env = env;
  const headers = fields(v.headers, `${path}.headers`, issues);
  if (headers) out.headers = headers;
  if (v.exposure !== undefined) {
    if (typeof v.exposure !== "string" || !KEY_RE.test(v.exposure))
      issues.add(`${path}.exposure`, "应为字母、数字、- 与 _ 组成的字符串");
    else out.exposure = v.exposure;
  }
  return issues.list.length === before ? out : undefined;
}

/** 固定参数：字符串，不超过 1024 个字符，不含控制字符 */
export function isSafeArg(a: unknown): a is string {
  return (
    typeof a === "string" && a.length <= 1024 && ![...a].some((c) => (c.codePointAt(0) ?? 0) < 0x20)
  );
}

/** 安装目录内的相对路径：`/` 分隔，不以 `/` 开头，没有空段、`.`、`..`、反斜杠与冒号 */
export function isSafeRelativePath(p: string): boolean {
  if (!p || p.length > 260 || p.startsWith("/")) return false;
  return p
    .split("/")
    .every(
      (s) =>
        s !== "" &&
        s !== "." &&
        s !== ".." &&
        !/[\\:*?"<>|]/.test(s) &&
        ![...s].some((c) => (c.codePointAt(0) ?? 0) < 0x20),
    );
}

function packageRef(
  v: unknown,
  path: string,
  kind: MarketKind,
  issues: Issues,
): MarketPackage | undefined {
  if (!isObj(v)) {
    issues.add(path, "应为安装包对象");
    return undefined;
  }
  const before = issues.list.length;
  const { file, size, sha256 } = v;
  const limit = MARKET_PACKAGE_LIMITS[kind];
  if (typeof file !== "string" || !isSafeAssetName(file) || !file.endsWith(".zip"))
    issues.add(`${path}.file`, "应为 .zip 附件名");
  if (!isInt(size) || size <= 0 || size > limit)
    issues.add(`${path}.size`, `应为 1 到 ${limit} 之间的整数`);
  if (typeof sha256 !== "string" || !SHA256_RE.test(sha256))
    issues.add(`${path}.sha256`, "应为 64 位小写十六进制");
  if (issues.list.length !== before) return undefined;
  return { file: file as string, size: size as number, sha256: sha256 as string };
}

function version(
  v: unknown,
  path: string,
  kind: MarketKind,
  issues: Issues,
): MarketVersion | undefined {
  if (!isObj(v)) {
    issues.add(path, "应为对象");
    return undefined;
  }
  const before = issues.list.length;
  if (typeof v.version !== "string" || !parseSemVer(v.version))
    issues.add(`${path}.version`, "应为 SemVer 版本号（如 1.2.0）");
  if (!isInt(v.publishTimestamp) || v.publishTimestamp < 0)
    issues.add(`${path}.publishTimestamp`, "应为非负整数（Unix 秒）");
  let engines: MarketVersion["engines"];
  if (v.engines !== undefined) {
    if (!isObj(v.engines)) issues.add(`${path}.engines`, "应为对象");
    else if (v.engines.primus !== undefined) {
      if (typeof v.engines.primus !== "string" || !isValidRange(v.engines.primus))
        issues.add(`${path}.engines.primus`, "兼容范围无效（如 >=0.9.0）");
      else engines = { primus: v.engines.primus };
    } else engines = {};
  }
  const changelog = optionalText(v.changelog, `${path}.changelog`, issues);
  if (
    v.sourceSha256 !== undefined &&
    (typeof v.sourceSha256 !== "string" || !SHA256_RE.test(v.sourceSha256))
  )
    issues.add(`${path}.sourceSha256`, "应为 64 位小写十六进制");
  let pkg: MarketPackage | undefined;
  let packages: MarketVersion["packages"];
  if (v.packages !== undefined) {
    if (kind !== "mcp") issues.add(`${path}.packages`, "只有 MCP 条目按架构出包");
    else if (v.package !== undefined)
      issues.add(`${path}.packages`, "package 与 packages 只能有一个");
    else if (!isObj(v.packages)) issues.add(`${path}.packages`, "应为 { 架构: 安装包 } 对象");
    else {
      packages = {};
      for (const [arch, item] of Object.entries(v.packages)) {
        if (!(MARKET_ARCHES as readonly string[]).includes(arch)) continue; // 未知架构忽略（向前兼容）
        const parsed = packageRef(item, `${path}.packages.${arch}`, kind, issues);
        if (parsed) packages[arch as MarketArch] = parsed;
      }
      if (!Object.keys(packages).length && issues.list.length === before)
        issues.add(`${path}.packages`, `至少要有一个架构（${MARKET_ARCHES.join("、")}）的安装包`);
    }
  } else if (v.package === undefined) issues.add(`${path}.package`, "缺少安装包");
  else pkg = packageRef(v.package, `${path}.package`, kind, issues);
  let mcp: MarketMcpTemplate | undefined;
  if (v.mcp !== undefined) {
    if (kind === "skill") issues.add(`${path}.mcp`, "技能不能声明 mcp");
    else mcp = mcpTemplate(v.mcp, `${path}.mcp`, issues);
  } else if (kind === "mcp") issues.add(`${path}.mcp`, "MCP 条目缺少服务器模板");
  let channel: MarketPluginChannel | undefined;
  if (v.channel !== undefined) {
    if (kind !== "plugin") issues.add(`${path}.channel`, "只有插件条目能声明 channel");
    else if (v.mcp !== undefined) issues.add(`${path}.channel`, "插件不能同时声明 mcp 与 channel");
    else {
      const parsedChannel = pluginChannel(v.channel);
      if (!parsedChannel)
        issues.add(`${path}.channel`, "渠道声明无效（需为 node + channel/[子目录/]*.js + qr）");
      else channel = parsedChannel;
    }
  }
  if (issues.list.length !== before || (!pkg && !packages)) return undefined;
  const out: MarketVersion = {
    version: v.version as string,
    publishTimestamp: v.publishTimestamp as number,
  };
  if (pkg) out.package = pkg;
  if (packages) out.packages = packages;
  if (typeof v.sourceSha256 === "string") out.sourceSha256 = v.sourceSha256;
  if (engines) out.engines = engines;
  if (changelog) out.changelog = changelog;
  if (mcp) out.mcp = mcp;
  if (channel) out.channel = channel;
  return out;
}

function entry(v: unknown, path: string, issues: Issues): MarketEntry | undefined {
  if (!isObj(v)) {
    issues.add(path, "应为对象");
    return undefined;
  }
  const before = issues.list.length;
  if (typeof v.name !== "string" || !MARKET_NAME_RE.test(v.name))
    issues.add(`${path}.name`, "只能是字母、数字、- 与 _，最长 64");
  const kind = v.kind as MarketKind;
  if (!MARKET_KINDS.includes(kind)) {
    issues.add(`${path}.kind`, "应为 skill、mcp 或 plugin");
    return undefined;
  }
  const title = text(v.title, `${path}.title`, issues);
  const description = optionalText(v.description, `${path}.description`, issues);
  for (const key of ["icon", "readme"] as const) {
    const value = v[key];
    if (value !== undefined && (typeof value !== "string" || !isSafeAssetName(value)))
      issues.add(`${path}.${key}`, "应为附件名");
  }
  const metadata: MarketEntry["metadata"] = { labels: [] };
  if (v.metadata !== undefined) {
    if (!isObj(v.metadata)) issues.add(`${path}.metadata`, "应为对象");
    else {
      const { category, labels } = v.metadata;
      if (category !== undefined) {
        if (typeof category !== "string" || !KEY_RE.test(category))
          issues.add(`${path}.metadata.category`, "分类键无效");
        else metadata.category = category;
      }
      if (labels !== undefined) {
        if (!Array.isArray(labels) || !labels.every((l) => typeof l === "string" && KEY_RE.test(l)))
          issues.add(`${path}.metadata.labels`, "应为标签键数组");
        else metadata.labels = [...new Set(labels as string[])];
      }
    }
  }
  const versions: MarketVersion[] = [];
  if (!Array.isArray(v.versions) || !v.versions.length)
    issues.add(`${path}.versions`, "至少要有一个版本");
  else {
    const seen = new Set<string>();
    v.versions.forEach((item, i) => {
      const parsed = version(item, `${path}.versions[${i}]`, kind, issues);
      if (!parsed) return;
      if (seen.has(parsed.version)) {
        issues.add(`${path}.versions[${i}].version`, `重复的版本 ${parsed.version}`);
        return;
      }
      seen.add(parsed.version);
      versions.push(parsed);
    });
  }
  if (issues.list.length !== before || !title) return undefined;
  versions.sort((a, b) => compareSemVer(b.version, a.version));
  const out: MarketEntry = {
    name: v.name as string,
    kind,
    title,
    metadata,
    versions,
  };
  if (description) out.description = description;
  if (typeof v.icon === "string") out.icon = v.icon;
  if (typeof v.readme === "string") out.readme = v.readme;
  return out;
}

/**
 * 校验索引。索引骨架不合格时 `ok: false`；单个条目不合格时跳过并记入 `warnings`（含重名、引用了未声明的分类或标签）。
 * `strict` 为真（生成器使用）时任何警告都按错误处理。
 */
export function parseMarketIndex(
  value: unknown,
  options?: { strict?: boolean },
): MarketParseResult {
  const issues = new Issues();
  if (!isObj(value)) return { ok: false, errors: ["索引应为 JSON 对象"] };
  if (value.format !== MARKET_FORMAT)
    return {
      ok: false,
      errors: [`不支持的索引格式 ${String(value.format)}（只支持 ${MARKET_FORMAT}）`],
    };
  if (typeof value.id !== "string" || !KEY_RE.test(value.id))
    issues.add("id", "应为字母、数字、- 与 _");
  const title = text(value.title, "title", issues);
  if (
    value.commit !== undefined &&
    (typeof value.commit !== "string" || !/^[0-9a-f]{7,64}$/.test(value.commit))
  )
    issues.add("commit", "应为提交哈希");
  if (!isInt(value.generatedAt) || value.generatedAt < 0)
    issues.add("generatedAt", "应为非负整数（Unix 秒）");
  const metadata: MarketIndexMetadata = { categories: {}, labels: {} };
  if (value.metadata !== undefined && !isObj(value.metadata)) issues.add("metadata", "应为对象");
  else if (isObj(value.metadata)) {
    metadata.categories = tags(value.metadata.categories, "metadata.categories", issues);
    metadata.labels = tags(value.metadata.labels, "metadata.labels", issues);
  }
  if (!Array.isArray(value.entries)) issues.add("entries", "应为数组");
  if (issues.list.length || !title) return { ok: false, errors: issues.list };

  const warnings = new Issues();
  const entries: MarketEntry[] = [];
  const names = new Set<string>();
  (value.entries as unknown[]).forEach((item, i) => {
    const parsed = entry(item, `entries[${i}]`, warnings);
    if (!parsed) return;
    const key = parsed.name.toLowerCase();
    if (names.has(key)) {
      warnings.add(`entries[${i}].name`, `与前面的条目重名：${parsed.name}`);
      return;
    }
    const { category, labels } = parsed.metadata;
    if (category !== undefined && !(category in metadata.categories)) {
      warnings.add(`entries[${i}].metadata.category`, `未声明的分类 ${category}`);
      return;
    }
    const unknownLabel = labels.find((l) => !(l in metadata.labels));
    if (unknownLabel !== undefined) {
      warnings.add(`entries[${i}].metadata.labels`, `未声明的标签 ${unknownLabel}`);
      return;
    }
    names.add(key);
    entries.push(parsed);
  });
  if (options?.strict && warnings.list.length) return { ok: false, errors: warnings.list };
  const index: MarketIndex = {
    format: MARKET_FORMAT,
    id: value.id as string,
    title,
    generatedAt: value.generatedAt as number,
    metadata,
    entries,
  };
  if (typeof value.commit === "string") index.commit = value.commit;
  return { ok: true, index, warnings: warnings.list };
}

// ---------- MCP：安装包与 mcp.json 条目 ----------

/** 版本的全部安装包（技能 / 插件一个，MCP 每个架构一个） */
export function versionPackages(v: MarketVersion): MarketPackage[] {
  const out: MarketPackage[] = [];
  if (v.package) out.push(v.package);
  for (const arch of MARKET_ARCHES) {
    const p = v.packages?.[arch];
    if (p) out.push(p);
  }
  return out;
}

/** 当前架构要下载的安装包：有 `package` 用它，否则用 `packages[arch]`；没有时为 null（该架构不可安装） */
export function packageForArch(v: MarketVersion, arch: MarketArch | null): MarketPackage | null {
  if (v.package) return v.package;
  if (!arch) return null;
  return v.packages?.[arch] ?? null;
}

/**
 * 市场 MCP 不能声明的环境变量名：`PRIMUS_` 前缀归乾元自己（`PRIMUS_PYTHON_PACKAGES` 由安装时合成），
 * 以及会改变运行时行为的 PATH / NODE_OPTIONS / PYTHON*（不区分大小写，Windows 环境变量名不分大小写）
 */
export function isReservedEnvName(name: string): boolean {
  const n = name.toUpperCase();
  return (
    n.startsWith("PRIMUS_") ||
    [
      "PATH",
      "PATHEXT",
      "NODE_OPTIONS",
      "NODE_PATH",
      "PYTHONPATH",
      "PYTHONHOME",
      "SYSTEMROOT",
      "COMSPEC",
    ].includes(n)
  );
}

/** 必填却没有填写（空白也算没填）的环境变量名，按模板中的顺序 */
export function missingRequiredEnv(
  template: MarketMcpTemplate,
  values: Record<string, string>,
): string[] {
  return Object.entries(template.env ?? {})
    .filter(
      ([name, field]) => field.required && !(Object.hasOwn(values, name) && values[name]?.trim()),
    )
    .map(([name]) => name);
}

/** 安装目录内的相对路径（`/` 分隔）接到安装目录后面，分隔符跟随安装目录（Windows 为 `\`） */
export function joinInstallPath(dir: string, relative: string): string {
  const sep = dir.includes("\\") ? "\\" : "/";
  const base = dir.endsWith(sep) ? dir.slice(0, -1) : dir;
  return [base, ...relative.split("/")].join(sep);
}

/**
 * 由市场 MCP 的模板合成写进用户级 `mcp.json` 的 stdio 服务器条目（ADR 0024 第 7.3 节）。前端安装、修复与
 * `scripts/market-mcp.mjs` 的冒烟共用，保证 CI 实测的就是用户机器上的写法：
 * - `command`：薄壳给出的内置运行时绝对路径（`node.exe` / `python.exe`）；
 * - `args`：入口文件的绝对路径 + 模板的固定参数；`cwd`：安装目录；
 * - `env`：模板声明过、且填写了非空值的变量（未声明的键丢弃，值原样不修剪）；Python 另设
 *   `PRIMUS_PYTHON_PACKAGES=<安装目录>\site-packages`，内置 Python 的 sitecustomize 据此把随包依赖加入 sys.path
 *   （ADR 0010），字节码缓存落在安装目录的 `pycache`；
 * - `exposure`：模板给出时写入。
 * 模板不是 stdio、缺运行时或入口时抛出错误。
 */
export function marketMcpServerEntry(
  template: MarketMcpTemplate,
  dir: string,
  command: string,
  values: Record<string, string>,
): Record<string, unknown> {
  if (template.transport !== "stdio" || !template.runtime || !template.entry)
    throw new Error("只能为带运行时与入口的 stdio MCP 合成条目");
  const env: Record<string, string> = {};
  for (const name of Object.keys(template.env ?? {})) {
    const value = Object.hasOwn(values, name) ? values[name] : undefined;
    if (typeof value === "string" && value.trim()) env[name] = value;
  }
  if (template.runtime === "python")
    env.PRIMUS_PYTHON_PACKAGES = joinInstallPath(dir, "site-packages");
  const entry: Record<string, unknown> = {
    command,
    args: [joinInstallPath(dir, template.entry), ...(template.args ?? [])],
    cwd: dir,
  };
  if (Object.keys(env).length) entry.env = env;
  if (template.exposure) entry.exposure = template.exposure;
  return entry;
}
