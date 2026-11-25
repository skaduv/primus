// 能力市场·MCP 的安装、更新、修复、卸载与连接测试（ADR 0024 第 7.2、7.3 节）。薄壳只放文件（解压、install.json、
// env.json）；`mcp.json` 的服务器条目在这里合成（`@primus/protocol` 的 marketMcpServerEntry，与 CI 冒烟同一套写法），
// 用 mcp-config.ts 的校验与合并写入，保留原文其余内容与键顺序：
// - 识别“市场条目”：`mcp.json` 里与已安装记录同名、`args[0]` 在其安装目录内的 stdio 服务器；安装根目录变了
//   （App 换了安装位置、数据随之迁移）时，`args[0]` 仍是旧的绝对路径，只有它在安装记录的 `installedDir`
//   （薄壳安装时写下的目录）内才认作这个市场条目，不按路径结构猜；
// - 状态机（ADR 0024 第 14 节）：薄壳装好文件时安装记录带 `configPending`，前端写好 `mcp.json` 后 marketConfigMark
//   清掉；没清掉（任何一步失败或中断）的在列表里标为已损坏，修复即从中断处往前补（同版本不重新下载）。env.json 是
//   “要写进配置的值”，失败时不回退，修复用它补写；
// - 安装 / 更新 / 修复：锁内重读安装记录确认没变 → 校验值（marketEnvCheck，换文件前）与同名冲突 → marketInstall
//   （修复同版本的待写安装时跳过）→ 保存值（env.json，明文）→ 写 `mcp.json`（版本冲突时重读重试一次）→
//   marketConfigMark → `mcp list` 测试连接。全新安装失败时按卸载回滚（卸载本身也可重试）；更新保留用户在条目上改过的
//   非启动字段（enabled、exposure、description、timeout 等），启动相关的 command / args / cwd / env 以市场模板为准；
// - 保存值：锁内确认安装没变且配置已写好 → 校验值 → 标记待写 → 保存 env.json → 只改写条目的 env（其余启动字段不动）
//   → 清标记；
// - 卸载：锁内确认安装没变 → 先删 `mcp.json` 条目，再让薄壳删目录与 env.json 里的值（目录已丢失的反过来：先清值再删
//   条目，清值失败时条目还在、可以再卸载）；
// - 对账：已安装的市场条目在 `mcp.json` 里的 command 与当前内置运行时路径不一致（安装目录变了）时改写；
//   启动字段（args、cwd、env 的值）指向旧安装目录的，一并改到当前安装目录；
//   缺少服务器条目的标为“已损坏”，由界面提供修复。

import {
  type MarketArch,
  type MarketEntry,
  type MarketMcpTemplate,
  type MarketVersion,
  marketMcpServerEntry,
  missingRequiredEnv,
} from "@primus/protocol";
import {
  type MarketInstalled,
  MCP_CONFLICT,
  type McpConfigFile,
  type Platform,
  PlatformError,
} from "@/lib/platform";
import { strings } from "@/lib/strings";
import {
  isRecord,
  listServers,
  type McpServerReport,
  nameConflict,
  parseMcpDocument,
  parseMcpList,
  serializeMcpDocument,
  setServer,
} from "../capabilities/mcp-config";
import { fill } from "../capabilities/ui";

const t = strings.settings.market.mcp;

/** 启动相关的字段：更新 / 修复时以市场模板为准，其余字段保留用户的改动 */
const LAUNCH_KEYS = ["command", "args", "cwd", "env", "type", "url"];

type Obj = Record<string, unknown>;

/** 当前 App 的架构（薄壳 `app_info` 的 arch）；未知时为 null */
export function archOf(arch: string | undefined | null): MarketArch | null {
  if (arch === "x64" || arch === "x86_64") return "x64";
  if (arch === "arm64" || arch === "aarch64") return "arm64";
  return null;
}

/** 用于比较的路径写法：`\` 与 `/` 等价、不区分大小写（Windows） */
function pathKey(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/** 按对应平台的路径语义规范化绝对路径：解析 `.` / `..`，区分 Windows（盘符 / UNC，不区分大小写）与 POSIX（区分大小写）；相对路径或 `..` 越出根目录返回 null */
function normalizeAbsPath(
  p: string,
): { root: string; parts: string[]; ignoreCase: boolean } | null {
  let root: string;
  let rest: string;
  let ignoreCase: boolean;
  const drive = /^([A-Za-z]):[\\/](.*)$/.exec(p);
  const unc = /^(?:\\\\|\/\/)([^\\/]+)[\\/]([^\\/]+)(?:[\\/](.*))?$/.exec(p);
  if (drive?.[1]) {
    root = `${drive[1].toLowerCase()}:/`;
    rest = drive[2] ?? "";
    ignoreCase = true;
  } else if (unc?.[1] && unc[2]) {
    root = `//${unc[1].toLowerCase()}/${unc[2].toLowerCase()}/`;
    rest = unc[3] ?? "";
    ignoreCase = true;
  } else if (p.startsWith("/")) {
    root = "/";
    rest = p.slice(1);
    ignoreCase = false;
  } else {
    return null;
  }
  const parts: string[] = [];
  for (const seg of rest.split(/[\\/]+/)) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (!parts.length) return null;
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return { root, parts, ignoreCase };
}

/** `value` 规范化后确在 `from` 目录内（或就是它）时换成 `to` 下的同一相对路径（分隔符随 `to`）；越界、共享前缀或无法确认归属时原样返回 */
function rebasePath(value: string, from: string, to: string): string {
  const val = normalizeAbsPath(value);
  const base = normalizeAbsPath(from);
  if (!val || !base || val.root !== base.root || val.parts.length < base.parts.length) return value;
  const sameSeg = (a: string, b: string) =>
    base.ignoreCase ? a.toLowerCase() === b.toLowerCase() : a === b;
  for (let i = 0; i < base.parts.length; i++) {
    if (!sameSeg(val.parts[i] ?? "", base.parts[i] ?? "")) return value;
  }
  if (val.parts.length === base.parts.length) return to;
  const rest = val.parts.slice(base.parts.length);
  const sep = to.includes("\\") ? "\\" : "/";
  return [to.replace(/[\\/]+$/, ""), ...rest].join(sep);
}

/** 按多个旧目录候选依次尝试迁移单个路径；命中首个包含该路径的旧目录即返回迁移结果 */
function rebaseFromAny(value: string, fromDirs: readonly string[], toDir: string): string {
  for (const from of fromDirs) {
    const candidate = rebasePath(value, from, toDir);
    if (candidate !== value) return candidate;
  }
  return value;
}

/** 识别归属用的安装记录字段：当前安装目录与安装时记下的目录（App 换了安装位置后它仍是旧路径） */
export type MarketOwner = Pick<MarketInstalled, "dir" | "installedDir" | "previousDirs">;

/**
 * 服务器条目由这个市场安装启动时，返回它启动用的安装目录（原文写法），否则为 null：
 * - `args[0]` 在当前安装目录内：返回 `owner.dir`；
 * - 安装根目录变了：`args[0]` 在安装记录的 `installedDir`（薄壳安装时写下的绝对路径）内，返回它
 *   （对账据此把启动字段改到当前安装目录）；
 * - 迁移后的更新还没写好配置：`args[0]` 在记录的 `previousDirs`（被取代的记录里的旧目录，薄壳随新记录落盘）内。
 * 归属只认这两处记录，不按路径结构推断：别处同结构的手写副本不算，确认不了时不改写、不删除
 */
export function launchDir(entry: unknown, owner: MarketOwner): string | null {
  if (!isRecord(entry) || !Array.isArray(entry.args) || typeof entry.args[0] !== "string")
    return null;
  // 市场只写 stdio 条目：带 url 或声明了别的传输方式的是用户的远程服务器，即使留着指向安装目录的 args 也不认领
  if (entry.url !== undefined || (entry.type !== undefined && entry.type !== "stdio")) return null;
  const first = entry.args[0];
  // `.` / `..` 段会让路径跳出安装目录（如 `<目录>\..\other\x.mjs`）：不作为市场条目的依据
  if (first.split(/[\\/]/).some((p) => p === "." || p === "..")) return null;
  for (const dir of [owner.dir, owner.installedDir, ...(owner.previousDirs ?? [])]) {
    // 记录里的目录必须是绝对路径（盘符路径、UNC 或 / 开头）
    if (!dir || !/^(?:[A-Za-z]:[\\/]|[\\/])/.test(dir)) continue;
    if (pathKey(first).startsWith(`${pathKey(dir)}/`)) return dir;
  }
  return null;
}

/** 服务器条目是不是由这个市场安装启动的（见 launchDir） */
export function isMarketServer(entry: unknown, owner: MarketOwner): boolean {
  return launchDir(entry, owner) !== null;
}

function serversOf(text: string | null): Obj {
  const doc = parseMcpDocument(text);
  return isRecord(doc.root.mcpServers) ? doc.root.mcpServers : {};
}

/** 已安装的市场 MCP 在 `mcp.json` 里的服务器名（安装记录的 server，缺省为条目名） */
export function serverName(inst: Pick<MarketInstalled, "name" | "server">): string {
  return inst.server ?? inst.name;
}

/** `mcp.json` 里属于这个市场条目的服务器条目；没有时为 null */
export function marketServerEntry(text: string | null, inst: MarketInstalled): Obj | null {
  const servers = serversOf(text);
  const name = serverName(inst);
  const entry = Object.hasOwn(servers, name) ? servers[name] : undefined;
  return isRecord(entry) && isMarketServer(entry, inst) ? entry : null;
}

/**
 * 安装前检查：`mcp.json` 已有同名（或只差 - 与 _）却不是这个市场条目的服务器时返回说明。
 * `owner` 为已安装的记录（更新、修复）；全新安装为 null
 */
export function installConflict(
  text: string | null,
  name: string,
  owner: MarketOwner | null,
): string | null {
  const servers = serversOf(text);
  const mine =
    owner !== null && Object.hasOwn(servers, name) && isMarketServer(servers[name], owner);
  const conflict = nameConflict(parseMcpDocument(text), name, mine ? name : undefined);
  return conflict ? fill(t.conflict, { name, message: conflict }) : null;
}

/**
 * `~/.agents/mcp.json`（与其他工具共用、只读）里已有同名（或只差 - 与 _）的服务器时返回说明：用户级条目会覆盖它，
 * 安装市场版等于悄悄换掉用户自己的服务器。共享文件读不出或无法解析时不据此拒绝
 */
export function sharedConflict(shared: string | null | undefined, name: string): string | null {
  if (!shared) return null;
  let doc: ReturnType<typeof parseMcpDocument>;
  try {
    doc = parseMcpDocument(shared);
  } catch {
    return null;
  }
  const conflict = nameConflict(doc, name);
  return conflict ? fill(t.sharedConflict, { name, message: conflict }) : null;
}

/** 用户级 mcp.json 的大小上限（与薄壳 mcp_config.rs 的 MCP_JSON_LIMIT 一致） */
const MCP_JSON_LIMIT = 1024 * 1024;
const utf8Length = (text: string) => new TextEncoder().encode(text).length;

/** 表单里的值 → 要保存与写入的值：只要模板声明过、且非空的（不修剪，原样保存） */
export function envValues(
  template: MarketMcpTemplate,
  values: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of Object.keys(template.env ?? {})) {
    const v = Object.hasOwn(values, name) ? values[name] : undefined;
    if (typeof v === "string" && v.trim()) out[name] = v;
  }
  return out;
}

/**
 * 合成并写入（替换）市场条目的服务器：已有同名的市场条目时保留其非启动字段；同名的手写服务器存在时抛出错误。
 * 返回新的原文
 */
export function applyMarketServer(
  text: string | null,
  inst: MarketInstalled,
  template: MarketMcpTemplate,
  values: Record<string, string>,
): string {
  if (!inst.command) throw new Error(t.noRuntime);
  const name = serverName(inst);
  const conflict = installConflict(text, name, inst);
  if (conflict) throw new Error(conflict);
  const fresh = marketMcpServerEntry(template, inst.dir, inst.command, envValues(template, values));
  const old = marketServerEntry(text, inst);
  const merged: Obj = { ...fresh };
  if (old) {
    for (const [k, v] of Object.entries(old)) {
      // 模板没给 exposure 时沿用用户设的；模板给了也以用户设的为准（只换运行文件，配置改动不动）
      if (!LAUNCH_KEYS.includes(k)) merged[k] = v;
    }
  }
  return setServer(text, name, merged, name);
}

/**
 * 只改写市场条目的 env：模板声明的变量换成 `values`，其余键（平台生成的 `PRIMUS_PYTHON_PACKAGES`、用户自加的）与
 * 条目的其他字段（args、cwd 等）原样保留。条目已不在或不再属于这个安装时抛出错误（请刷新或修复）。返回新的原文
 */
export function applyMarketEnv(
  text: string | null,
  inst: MarketInstalled,
  template: MarketMcpTemplate,
  values: Record<string, string>,
): string {
  const entry = marketServerEntry(text, inst);
  if (!entry) throw new Error(t.changed);
  const env: Obj = isRecord(entry.env) ? { ...entry.env } : {};
  for (const name of Object.keys(template.env ?? {})) delete env[name];
  Object.assign(env, envValues(template, values));
  const next: Obj = { ...entry, env };
  if (!Object.keys(env).length) delete next.env;
  return setServer(text, serverName(inst), next, serverName(inst));
}

/** 删除市场条目的服务器；没有（或同名的不是市场条目）时返回 null，不改动 */
export function removeMarketServer(text: string | null, inst: MarketInstalled): string | null {
  const doc = parseMcpDocument(text);
  const servers = isRecord(doc.root.mcpServers) ? doc.root.mcpServers : null;
  const name = serverName(inst);
  if (!servers || !Object.hasOwn(servers, name)) return null;
  // 目录已丢失（missing）的条目只有 mcp.json 里的记录可依：同样按 args[0] 在安装目录内判断
  if (!isMarketServer(servers[name], inst)) return null;
  delete servers[name];
  return serializeMcpDocument(doc);
}

/**
 * 对账：已安装的市场 MCP 在 `mcp.json` 里的 command 与薄壳给出的内置运行时路径不一致时改写；
 * 若记录中存在不同于当前目录的旧安装目录（安装根目录迁移），把 args、cwd 与 env 里各自指向旧目录的值
 * 按与 `env.json` 相同的规则迁到当前安装目录（不依赖启动参数是否已改写，也不覆盖用户独立修改的值）。其余字段不动。
 * 没有改动时返回 null
 */
export function reconcileCommands(
  text: string | null,
  installed: MarketInstalled[],
): string | null {
  let next = text;
  let changed = false;
  for (const inst of installed) {
    // 配置待写的安装由修复按模板整体重写，这里不动
    if (inst.kind !== "mcp" || inst.missing || inst.configPending || !inst.command) continue;
    const entry = marketServerEntry(next, inst);
    const from = entry ? launchDir(entry, inst) : null;
    if (!entry || from === null) continue;
    const fixed: Obj = { ...entry, command: inst.command };
    const sources = migrationSources(inst);
    if (pathKey(from) !== pathKey(inst.dir) && !sources.some((d) => pathKey(d) === pathKey(from))) {
      sources.unshift(from);
    }
    if (sources.length) {
      const move = (v: unknown) =>
        typeof v === "string" ? rebaseFromAny(v, sources, inst.dir) : v;
      if (Array.isArray(entry.args)) fixed.args = entry.args.map(move);
      if (typeof entry.cwd === "string") fixed.cwd = move(entry.cwd);
      if (isRecord(entry.env))
        fixed.env = Object.fromEntries(Object.entries(entry.env).map(([k, v]) => [k, move(v)]));
    }
    if (JSON.stringify(fixed) === JSON.stringify(entry)) continue;
    next = setServer(next, serverName(inst), fixed, serverName(inst));
    changed = true;
  }
  return changed ? next : null;
}

/** 记录里不同于当前安装目录的旧目录（App 迁移后用于把旧目录内的路径迁到当前目录） */
function migrationSources(inst: MarketOwner): string[] {
  const curKey = pathKey(inst.dir);
  const out: string[] = [];
  for (const dir of [inst.installedDir, ...(inst.previousDirs ?? [])]) {
    if (!dir || !/^(?:[A-Za-z]:[\\/]|[\\/])/.test(dir)) continue;
    if (pathKey(dir) !== curKey && !out.some((d) => pathKey(d) === pathKey(dir))) out.push(dir);
  }
  return out;
}

/**
 * 把 `env.json` 里指向旧安装目录的值迁到当前安装目录，使其与 `mcp.json` 的路径迁移一致；
 * 普通密钥与不指向旧目录的值原样保留。没有改动时返回 null
 */
export function rebaseEnvValues(
  saved: Record<string, string>,
  fromDirs: readonly string[],
  toDir: string,
): Record<string, string> | null {
  if (!fromDirs.length) return null;
  let changed = false;
  const next: Record<string, string> = {};
  for (const [k, v] of Object.entries(saved)) {
    const moved = rebaseFromAny(v, fromDirs, toDir);
    if (moved !== v) changed = true;
    next[k] = moved;
  }
  return changed ? next : null;
}

/**
 * 逐个在同名操作锁内对账（打开市场或 MCP 页签时调用）：锁内重读安装记录，与列表快照不是同一个安装（排队期间被
 * 更新、修复或卸载）就跳过，免得用旧快照的运行时路径改写刚更新的条目；若安装目录发生过迁移，先同步迁移 `env.json`
 * 里指向旧安装目录的值，再改写 `mcp.json`（任意一步中断均可幂等重来）。单个条目失败时保留错误并继续对账其余条目，
 * 全部处理完后再抛出首个错误。返回是否改写过
 */
export async function reconcileMarketMcp(
  platform: Pick<
    Platform,
    "marketInstalledList" | "mcpConfigRead" | "mcpConfigWrite" | "marketEnvGet" | "marketEnvSet"
  >,
  installed: MarketInstalled[],
  stale: () => boolean = () => false,
): Promise<boolean> {
  let changed = false;
  let firstError: unknown = null;
  for (const inst of installed) {
    if (inst.kind !== "mcp" || inst.missing || inst.configPending || !inst.command) continue;
    if (stale()) break;
    try {
      changed =
        (await withMarketLock(inst.name, async () => {
          const now = await currentRecord(platform, inst.name);
          if (!now || !sameInstall(now, inst) || now.command !== inst.command) return false;
          const sources = migrationSources(now);
          let envChanged = false;
          let envError: unknown = null;
          if (sources.length && !stale()) {
            try {
              const saved = await platform.marketEnvGet(now.name);
              const nextEnv = rebaseEnvValues(saved, sources, now.dir);
              if (nextEnv && !stale()) {
                await platform.marketEnvSet(now.name, nextEnv);
                envChanged = true;
              }
            } catch (e) {
              // 不把失败的 env 读取当空值，保留错误继续尝试修正 mcp.json 与后续条目
              envError = e;
            }
          }
          const cfgChanged = await updateMcpJson(platform, (text) =>
            stale() ? null : reconcileCommands(text, [now]),
          );
          if (envError !== null) throw envError;
          return envChanged || cfgChanged;
        })) || changed;
    } catch (e) {
      if (firstError === null) firstError = e;
    }
  }
  if (firstError !== null) throw firstError;
  return changed;
}

/** 已安装、却在 `mcp.json` 里没有服务器条目的市场 MCP（被手动删掉）：界面标为“已损坏”，提供修复 */
export function missingServers(text: string | null, installed: MarketInstalled[]): Set<string> {
  const out = new Set<string>();
  const servers = serversOf(text);
  for (const inst of installed) {
    if (inst.kind !== "mcp" || inst.missing) continue;
    const entry = servers[serverName(inst)];
    if (!Object.hasOwn(servers, serverName(inst)) || !isMarketServer(entry, inst))
      out.add(inst.name);
  }
  return out;
}

/**
 * `mcp.json` 里的运行时路径（`command`）与当前内置运行时不一致（如对账写入失败），或启动参数（`args`、`cwd`）
 * 与已安装版本的模板不一致、缺了模板的必填环境变量的市场 MCP：界面标为“已损坏”，修复即按模板重写。`command` 检查
 * 不依赖市场模板；其余检查在 `templateFor` 返回已安装版本模板时执行。应在 reconcileCommands 之后调用
 */
export function staleServers(
  text: string | null,
  installed: MarketInstalled[],
  templateFor: (inst: MarketInstalled) => MarketMcpTemplate | null | undefined,
): Set<string> {
  const out = new Set<string>();
  const servers = serversOf(text);
  for (const inst of installed) {
    if (inst.kind !== "mcp" || inst.missing || !inst.command) continue;
    const name = serverName(inst);
    const entry = Object.hasOwn(servers, name) ? servers[name] : null;
    if (!isRecord(entry) || !isMarketServer(entry, inst)) continue;
    if (!samePath(entry.command, inst.command)) {
      out.add(inst.name);
      continue;
    }
    const tpl = templateFor(inst);
    if (tpl?.transport !== "stdio" || !tpl.runtime || !tpl.entry) continue;
    const expected = marketMcpServerEntry(tpl, inst.dir, inst.command, {});
    if (
      !sameLaunchArgs(entry.args, expected.args) ||
      !samePath(entry.cwd, expected.cwd) ||
      lacksRequiredEnv(entry.env, tpl)
    )
      out.add(inst.name);
  }
  return out;
}

/** 两个路径（或都没有）按 Windows 的路径语义相同：不区分大小写、`\` 与 `/` 等价 */
function samePath(a: unknown, b: unknown): boolean {
  if (typeof a === "string" && typeof b === "string") return pathKey(a) === pathKey(b);
  return a === undefined && b === undefined;
}

/** 启动参数相同：第一项是入口文件路径（按路径语义比较），其余固定参数逐项精确比较 */
function sameLaunchArgs(a: unknown, b: unknown): boolean {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  return a.every((v, i) => (i === 0 ? samePath(v, b[0]) : v === b[i]));
}

/** 条目的 env 缺了模板声明为必填的变量（没有或为空）：只看有没有值，不比较、不显示值 */
function lacksRequiredEnv(env: unknown, tpl: MarketMcpTemplate): boolean {
  const values = isRecord(env) ? env : {};
  return Object.entries(tpl.env ?? {}).some(([name, decl]) => {
    if (!decl.required) return false;
    const v = Object.hasOwn(values, name) ? values[name] : undefined;
    return typeof v !== "string" || !v.trim();
  });
}

/** 读出 mcp.json → 改写 → 按读出的版本写入；版本冲突时重读、再改写重试一次。`mutate` 返回 null 表示不用写 */
export async function updateMcpJson(
  platform: Pick<Platform, "mcpConfigRead" | "mcpConfigWrite">,
  mutate: (text: string | null, file: McpConfigFile) => string | null,
): Promise<boolean> {
  for (let attempt = 0; ; attempt++) {
    const file = await platform.mcpConfigRead();
    const next = mutate(file.text, file);
    if (next === null) return false;
    try {
      await platform.mcpConfigWrite(next, file.version);
      return true;
    } catch (e) {
      if (attempt === 0 && e instanceof PlatformError && e.code === MCP_CONFLICT) continue;
      throw e;
    }
  }
}

/** 连接测试的结果 */
export type McpTestResult =
  | { ok: true; tools: string[] }
  | { ok: false; state: string; error: string };

/** 测试连接：Core `mcp list --json`，找到这个服务器的状态与工具 */
export async function testMarketMcp(
  platform: Pick<Platform, "mcpList">,
  server: string,
): Promise<McpTestResult> {
  const list = parseMcpList(await platform.mcpList());
  const report: McpServerReport | undefined = list.servers.find((s) => s.name === server);
  if (!report)
    return {
      ok: false,
      state: "missing",
      error: list.errors.join("；") || fill(t.notListed, { name: server }),
    };
  if (report.state === "connected") return { ok: true, tools: report.tools };
  return { ok: false, state: report.state, error: report.error ?? report.state };
}

/** 版本的服务器模板；不是带运行时的 stdio MCP 时抛出错误 */
export function templateOf(version: MarketVersion): MarketMcpTemplate {
  const tpl = version.mcp;
  if (tpl?.transport !== "stdio" || !tpl.runtime || !tpl.entry) throw new Error(t.unsupported);
  return tpl;
}

/** 同名市场 MCP 的安装、更新、保存值与卸载在本窗口内排队执行（市场页与 MCP 页签共用），整个流程（含回滚）不交错 */
const queues = new Map<string, Promise<unknown>>();

export async function withMarketLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const key = name.toLowerCase();
  const run = (queues.get(key) ?? Promise.resolve()).catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  queues.set(key, tail);
  try {
    return await run;
  } finally {
    if (queues.get(key) === tail) queues.delete(key);
  }
}

type InstallPlatform = Pick<
  Platform,
  | "marketInstall"
  | "marketInstalledList"
  | "marketUninstall"
  | "marketEnvGet"
  | "marketEnvSet"
  | "marketConfigMark"
  | "marketEnvCheck"
  | "mcpConfigRead"
  | "mcpConfigWrite"
  | "mcpList"
>;

/** 锁内读到的同名安装记录（含目录已丢失的 missing 记录）；没有时为 undefined */
async function currentRecord(
  platform: Pick<Platform, "marketInstalledList">,
  name: string,
): Promise<MarketInstalled | undefined> {
  return (await platform.marketInstalledList()).find((i) => i.kind === "mcp" && i.name === name);
}

/**
 * 锁内读到的记录与发起操作时界面上的那份是不是同一个安装（丢失与否、版本、目录，以及安装编号：同版本重装过也算变了）
 */
function sameInstall(now: MarketInstalled | undefined, seen: MarketInstalled | null): boolean {
  if (!seen) return now === undefined;
  if (!now || now.name !== seen.name || !!now.missing !== !!seen.missing) return false;
  if (seen.missing) return true;
  return now.version === seen.version && now.dir === seen.dir && now.installId === seen.installId;
}

/**
 * 安装、更新或修复一个市场 MCP：返回安装后的记录与连接测试结果（测试本身失败时 test 为 null，不影响安装）。
 * `previous` 为界面上已安装的记录（更新 / 修复）；没有时是全新安装。状态机见 ADR 0024 第 14 节：
 * 文件装好之后的任何失败都停在“配置待写”（configPending），修复从那里往前补；全新安装失败时按卸载回滚
 */
export async function installMarketMcp(
  platform: InstallPlatform,
  entry: MarketEntry,
  version: MarketVersion,
  values: Record<string, string> | null,
  previous: MarketInstalled | null,
): Promise<{ installed: MarketInstalled; test: McpTestResult | null }> {
  return withMarketLock(entry.name, () =>
    installLocked(platform, entry, version, values, previous),
  );
}

/** 预检 mcp.json 大小时解析目标运行时的 command 路径：优先用同运行时的真实路径，其次从已有内置运行时路径推导，最后退回占位长度 */
function probeCommand(
  cur: MarketInstalled | null,
  all: readonly MarketInstalled[],
  runtime: "node" | "python",
): string {
  if (cur && !cur.missing && cur.command && cur.runtime === runtime) return cur.command;
  const peer = all.find(
    (i) => i.kind === "mcp" && !i.missing && i.runtime === runtime && i.command,
  );
  if (peer?.command) return peer.command;
  if (cur && !cur.missing && cur.command) {
    if (runtime === "python" && /[\\/]node\.exe$/i.test(cur.command))
      return cur.command.replace(/node\.exe$/i, "python\\python.exe");
    if (runtime === "node" && /[\\/]python[\\/]python\.exe$/i.test(cur.command))
      return cur.command.replace(/python[\\/]python\.exe$/i, "node.exe");
  }
  return "x".repeat(260);
}

async function installLocked(
  platform: InstallPlatform,
  entry: MarketEntry,
  version: MarketVersion,
  given: Record<string, string> | null,
  previous: MarketInstalled | null,
): Promise<{ installed: MarketInstalled; test: McpTestResult | null }> {
  const template = templateOf(version);
  // 排队期间同名条目可能已被安装、修复、卸载或换了版本：按锁内读到的记录确认界面上的状态仍成立
  // （如两次修复同一条 missing 记录，第二次不会把第一次修好的安装当作全新安装覆盖、失败时再卸载掉）
  const allInstalled = await platform.marketInstalledList();
  const mcps = allInstalled.filter((i) => i.kind === "mcp");
  const key = entry.name.toLowerCase();
  const now =
    mcps.find((i) => i.name === entry.name) ?? mcps.find((i) => i.name.toLowerCase() === key);
  if (!sameInstall(now, previous)) throw new Error(t.changed);
  const cur = now ?? null;
  const envKey = cur?.name ?? entry.name;
  // 没给值（沿用已保存的）：用锁内读到的，排队期间别处保存的新值不会被旧值覆盖；读不出就不动任何东西
  const values = given ?? (await platform.marketEnvGet(envKey));
  const missing = missingRequiredEnv(template, values);
  if (missing.length) throw new Error(fill(t.missingEnv, { names: missing.join("、") }));
  const rawSaved = envValues(template, values);
  // 应用迁移后未先对账就更新：用安装记录中的旧目录迁移已保存的环境路径，避免写入旧路径且 marketConfigMark 清掉 previousDirs 后无法再迁移
  const saved =
    cur && !cur.missing
      ? (rebaseEnvValues(rawSaved, migrationSources(cur), cur.dir) ?? rawSaved)
      : rawSaved;
  // 值能否存进 env.json（含整个文件的上限）由薄壳在换文件之前校验：装好新版本才被拒绝会让更新停在半路
  await platform.marketEnvCheck(envKey, saved);
  // 先确认没有同名的手写服务器（用户级与共享的 ~/.agents/mcp.json），写进去也不超过 mcp.json 的大小上限，
  // 免得装好文件才发现写不进 mcp.json（missing 记录的条目也算自己的）
  const before = await platform.mcpConfigRead();
  const server = cur ? serverName(cur) : entry.name;
  const conflict =
    installConflict(before.text, server, cur) ?? sharedConflict(before.agents?.text, server);
  if (conflict) throw new Error(conflict);
  // 修复同版本、文件完好、只差配置的安装：不重新下载，从写配置往前补
  const resume =
    cur !== null &&
    !cur.missing &&
    !cur.broken &&
    cur.configPending === true &&
    cur.version === version.version;
  // 按实际写入方式预检大小：补写中断的保存值（configEnvOnly）且条目仍在时只改 env；
  // 否则优先用目标运行时的实际路径估算完整条目大小（避免常规更新被 260 字符占位路径误拒）
  let candidate: string;
  if (resume && cur && cur.configEnvOnly === true && marketServerEntry(before.text, cur)) {
    candidate = applyMarketEnv(before.text, cur, template, saved);
  } else {
    const targetRuntime = template.runtime ?? "node";
    const probe: MarketInstalled = {
      ...(cur ?? {
        kind: "mcp",
        name: entry.name,
        version: "",
        sha256: "",
        installedAt: 0,
        source: "",
      }),
      broken: false,
      missing: false,
      dir: cur ? cur.dir : `C:\\${"x".repeat(250)}\\${entry.name}`,
      command: probeCommand(cur, allInstalled, targetRuntime),
    };
    candidate = applyMarketServer(before.text, probe, template, saved);
  }
  if (utf8Length(candidate) > MCP_JSON_LIMIT) throw new Error(t.mcpJsonTooLarge);
  // 薄壳在换文件前检查目标版本要的内置运行时（缺失时拒绝、不动已安装的版本）；新记录带 configPending，
  // 被取代的记录里的旧目录随它落盘为 previousDirs（迁移后的条目在配置写好前仍认得）
  const installed =
    resume && cur ? cur : await platform.marketInstall("mcp", entry.name, version.version);
  try {
    await platform.marketEnvSet(installed.name, saved);
    // 补写的是中断的保存值（configEnvOnly）：只改 env，保留用户自加的变量；补写中断的安装或更新：按新模板整体重写
    // 启动字段（旧版本声明、新版本不再要的变量随之去掉）
    await updateMcpJson(platform, (text, file) => {
      // 排队之外（如别的工具）在共享文件里加了同名服务器：同样不写
      const shared = sharedConflict(file.agents?.text, serverName(installed));
      if (shared) throw new Error(shared);
      const envOnly = resume && installed.configEnvOnly === true;
      return envOnly && marketServerEntry(text, installed)
        ? applyMarketEnv(text, installed, template, saved)
        : applyMarketServer(text, installed, template, saved);
    });
    const done = await platform.marketConfigMark(installed.name, installed.installId ?? "", false);
    let test: McpTestResult | null = null;
    try {
      test = await testMarketMcp(platform, serverName(done));
    } catch {
      test = null;
    }
    return { installed: done, test };
  } catch (e) {
    // 全新安装：按卸载回滚（先删可能已写入的条目，再删目录与值）；回滚失败也停在可修复、可卸载的状态
    if (!cur) await uninstallLocked(platform, installed).catch(() => {});
    throw e;
  }
}

type UninstallPlatform = Pick<
  Platform,
  "marketUninstall" | "marketInstalledList" | "mcpConfigRead" | "mcpConfigWrite"
>;

/**
 * 卸载：先删 mcp.json 里的条目，再删目录与 env.json 里的值；目录已丢失的 missing 条目先清值再删条目。
 * 薄壳卸载失败（如文件被占用、目录改名失败）而安装仍在时，放回删掉的条目，不让一次失败的卸载停用这个 MCP
 */
export async function uninstallMarketMcp(
  platform: UninstallPlatform,
  inst: MarketInstalled,
): Promise<void> {
  return withMarketLock(inst.name, () => uninstallLocked(platform, inst));
}

async function uninstallLocked(platform: UninstallPlatform, inst: MarketInstalled): Promise<void> {
  // 排队期间被更新、修复或换了状态：不替用户卸载没确认过的那个安装，提示刷新；已经不在时照常清理（幂等）
  const now = await currentRecord(platform, inst.name);
  if (now && !sameInstall(now, inst)) throw new Error(t.changed);
  const owner = now ?? inst;
  if (owner.missing) {
    // 目录已丢失：先让薄壳清 env.json，再删条目——清值失败时条目还在，列表里仍有这条可以再次卸载
    await platform.marketUninstall("mcp", inst.name);
    await updateMcpJson(platform, (text) => removeMarketServer(text, owner));
    return;
  }
  const removed: { entry: Obj | null } = { entry: null };
  await updateMcpJson(platform, (text) => {
    removed.entry = marketServerEntry(text, owner);
    return removeMarketServer(text, owner);
  });
  try {
    await platform.marketUninstall("mcp", inst.name);
  } catch (e) {
    const entry = removed.entry;
    if (entry) {
      const name = serverName(owner);
      const still = await platform
        .marketInstalledList()
        .then((list) => list.some((i) => i.kind === "mcp" && i.name === inst.name && !i.missing))
        .catch(() => false);
      if (still) {
        // 已有同名条目（排队之外刚建的手写服务器）时不覆盖，也不算放回
        const restored = await updateMcpJson(platform, (text) =>
          Object.hasOwn(serversOf(text), name) ? null : setServer(text, name, entry, name),
        ).catch(() => false);
        // 放不回去时明说：MCP 页签里已看不到它，要到市场页修复或再次卸载
        if (!restored)
          throw new Error(`${e instanceof Error ? e.message : String(e)}；${t.restoreFailed}`);
      }
    }
    throw e;
  }
}

/**
 * 只改填写的值（不重新下载）：先把安装标记为配置待写，再保存 env.json、只改写条目的 env，最后清标记。
 * 中途失败时标记留着，界面标为已损坏，修复按 env.json 里的值补写（两处不会悄悄一新一旧）
 */
export async function saveMarketEnv(
  platform: Pick<
    Platform,
    | "marketEnvSet"
    | "marketEnvCheck"
    | "marketInstalledList"
    | "marketConfigMark"
    | "mcpConfigRead"
    | "mcpConfigWrite"
  >,
  inst: MarketInstalled,
  version: MarketVersion,
  values: Record<string, string>,
): Promise<void> {
  const template = templateOf(version);
  const missing = missingRequiredEnv(template, values);
  if (missing.length) throw new Error(fill(t.missingEnv, { names: missing.join("、") }));
  const saved = envValues(template, values);
  await withMarketLock(inst.name, async () => {
    // 排队期间可能已被卸载、更新或停在配置待写：变了就不保存（免得重建已删除的条目或用错版本的模板）
    const now = await currentRecord(platform, inst.name);
    if (!now || now.missing || now.configPending || !sameInstall(now, inst))
      throw new Error(t.changed);
    // 条目必须仍属于这个安装（否则请修复），且写入后的 mcp.json 不超过 1 MiB，确认后才标记待写或写 env.json
    const before = await platform.mcpConfigRead();
    if (!marketServerEntry(before.text, now)) throw new Error(t.changed);
    if (utf8Length(applyMarketEnv(before.text, now, template, saved)) > MCP_JSON_LIMIT)
      throw new Error(t.mcpJsonTooLarge);
    // 值能否存进 env.json 先校验（不标记、不改任何东西）
    await platform.marketEnvCheck(inst.name, saved);
    await platform.marketConfigMark(inst.name, now.installId ?? "", true);
    await platform.marketEnvSet(inst.name, saved);
    await updateMcpJson(platform, (text) => applyMarketEnv(text, now, template, saved));
    await platform.marketConfigMark(inst.name, now.installId ?? "", false);
  });
}

/** `listServers` 的结果里每个服务器对应的市场安装记录（按名字与安装目录匹配） */
export function marketRecords(
  text: string | null,
  installed: MarketInstalled[],
): Map<string, MarketInstalled> {
  const out = new Map<string, MarketInstalled>();
  let views: ReturnType<typeof listServers>;
  try {
    views = listServers(parseMcpDocument(text));
  } catch {
    return out;
  }
  for (const v of views) {
    const inst = installed.find(
      (i) => i.kind === "mcp" && serverName(i) === v.name && isMarketServer(v.entry, i),
    );
    if (inst) out.set(v.name, inst);
  }
  return out;
}
