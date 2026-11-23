// 能力市场·MCP 的安装、更新、修复、卸载与连接测试（ADR 0024 第 7.2、7.3 节）。薄壳只放文件（解压、install.json、
// env.json）；`mcp.json` 的服务器条目在这里合成（`@primus/protocol` 的 marketMcpServerEntry，与 CI 冒烟同一套写法），
// 用 mcp-config.ts 的校验与合并写入，保留原文其余内容与键顺序：
// - 识别“市场条目”：`mcp.json` 里与已安装记录同名、`args[0]` 在其安装目录内的 stdio 服务器；安装根目录变了
//   （App 换了安装位置、数据随之迁移）时，`args[0]` 仍是旧的绝对路径，只有它在安装记录的 `installedDir`
//   （薄壳安装时写下的目录）内才认作这个市场条目，不按路径结构猜；
// - 安装：同名的手写服务器存在时拒绝（请用户先在 MCP 页签改名或删除）→ marketInstall → 保存填写的值（env.json，明文）
//   → 写 `mcp.json`（版本冲突时重读重试一次；全新安装仍失败则卸载回滚）→ `mcp list` 测试连接；
// - 更新 / 修复：同样写入，但保留用户在条目上改过的非启动字段（enabled、exposure、description、timeout 等），
//   启动相关的 command / args / cwd / env 以市场模板为准；
// - 卸载：先删 `mcp.json` 条目，再让薄壳删目录与 env.json 里的值，两处都不留残余；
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
import { type MarketInstalled, MCP_CONFLICT, type Platform, PlatformError } from "@/lib/platform";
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

const segments = (p: string) => pathKey(p).split("/").filter(Boolean);

/** 识别归属用的安装记录字段：当前安装目录与安装时记下的目录（App 换了安装位置后它仍是旧路径） */
export type MarketOwner = Pick<MarketInstalled, "dir" | "installedDir">;

/**
 * 服务器条目由这个市场安装启动时，返回它启动用的安装目录（原文写法），否则为 null：
 * - `args[0]` 在当前安装目录内：返回 `owner.dir`；
 * - 安装根目录变了：`args[0]` 在安装记录的 `installedDir`（薄壳安装时写下的绝对路径）内，返回它
 *   （对账据此把启动字段改到当前安装目录）。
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
  for (const dir of [owner.dir, owner.installedDir]) {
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

/** `value` 在 `from` 目录内（或就是它）时换成 `to` 下的同一相对路径（分隔符随 `to`）；否则原样返回 */
function rebasePath(value: string, from: string, to: string): string {
  const key = pathKey(value);
  const base = pathKey(from);
  if (key === base) return to;
  if (!key.startsWith(`${base}/`)) return value;
  // 相对部分取原文（保留大小写）
  const rest = value
    .split(/[\\/]+/)
    .filter(Boolean)
    .slice(segments(from).length);
  const sep = to.includes("\\") ? "\\" : "/";
  return [to.replace(/[\\/]+$/, ""), ...rest].join(sep);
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
 * 对账：已安装的市场 MCP 在 `mcp.json` 里的 command 与薄壳给出的内置运行时路径不一致时改写；条目还指向旧的
 * 安装目录（安装根目录变了）时，把 args、cwd 与 env 里在旧目录内的路径改到当前安装目录。其余字段不动。
 * 没有改动时返回 null
 */
export function reconcileCommands(
  text: string | null,
  installed: MarketInstalled[],
): string | null {
  let next = text;
  let changed = false;
  for (const inst of installed) {
    if (inst.kind !== "mcp" || inst.missing || !inst.command) continue;
    const entry = marketServerEntry(next, inst);
    const from = entry ? launchDir(entry, inst) : null;
    if (!entry || from === null) continue;
    const fixed: Obj = { ...entry, command: inst.command };
    if (pathKey(from) !== pathKey(inst.dir)) {
      const move = (v: unknown) => (typeof v === "string" ? rebasePath(v, from, inst.dir) : v);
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

/** 已安装、却在 `mcp.json` 里没有服务器条目的市场 MCP（被手动删掉）：界面标为“已损坏”，提供修复 */
export function missingServers(text: string | null, installed: MarketInstalled[]): Set<string> {
  const out = new Set<string>();
  let servers: Obj;
  try {
    servers = serversOf(text);
  } catch {
    return out;
  }
  for (const inst of installed) {
    if (inst.kind !== "mcp" || inst.missing) continue;
    const entry = servers[serverName(inst)];
    if (!Object.hasOwn(servers, serverName(inst)) || !isMarketServer(entry, inst))
      out.add(inst.name);
  }
  return out;
}

/**
 * `mcp.json` 里的启动参数（`args`、`cwd`）与已安装版本的模板不一致、或缺了模板的必填环境变量的市场 MCP（如更新时文件已换成新版本、写 `mcp.json`
 * 却失败，条目还停在旧版本的参数上）：界面标为“已损坏”，修复即按模板重写。`templateFor` 给出已安装版本的模板，
 * 索引里没有该版本时返回 null（不判断）。应在 reconcileCommands 之后调用
 */
export function staleServers(
  text: string | null,
  installed: MarketInstalled[],
  templateFor: (inst: MarketInstalled) => MarketMcpTemplate | null | undefined,
): Set<string> {
  const out = new Set<string>();
  for (const inst of installed) {
    if (inst.kind !== "mcp" || inst.missing || !inst.command) continue;
    let entry: Obj | null;
    try {
      entry = marketServerEntry(text, inst);
    } catch {
      return out;
    }
    const tpl = templateFor(inst);
    if (!entry || tpl?.transport !== "stdio" || !tpl.runtime || !tpl.entry) continue;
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
  mutate: (text: string | null) => string | null,
): Promise<boolean> {
  for (let attempt = 0; ; attempt++) {
    const file = await platform.mcpConfigRead();
    const next = mutate(file.text);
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
  | "mcpConfigRead"
  | "mcpConfigWrite"
  | "mcpList"
>;

/**
 * 安装、更新或修复一个市场 MCP：返回安装后的记录与连接测试结果（测试本身失败时 test 为 null，不影响安装）。
 * `previous` 为已安装的记录（更新 / 修复）；没有时是全新安装，写 mcp.json 失败会卸载回滚。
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

async function installLocked(
  platform: InstallPlatform,
  entry: MarketEntry,
  version: MarketVersion,
  given: Record<string, string> | null,
  previous: MarketInstalled | null,
): Promise<{ installed: MarketInstalled; test: McpTestResult | null }> {
  const template = templateOf(version);
  // 修复或更新前保存的值（目录已丢失的 missing 记录也可能有）：写 mcp.json 失败时放回；读不出就不动任何东西
  const old = previous ? await platform.marketEnvGet(entry.name) : null;
  // 没给值（沿用已保存的）：用锁内读到的，排队期间别处保存的新值不会被旧值覆盖
  const values = given ?? old ?? (await platform.marketEnvGet(entry.name));
  // 排队期间同名条目可能已被卸载或换了版本：按锁内读到的安装记录确认 previous 仍有效，免得把全新安装当作更新
  // （跳过失败时的回滚）或用错归属
  if (previous && !previous.missing) {
    const now = (await platform.marketInstalledList()).find(
      (i) => i.kind === "mcp" && i.name === entry.name && !i.missing,
    );
    if (!now || now.version !== previous.version || now.dir !== previous.dir)
      throw new Error(t.changed);
  }
  const missing = missingRequiredEnv(template, values);
  if (missing.length) throw new Error(fill(t.missingEnv, { names: missing.join("、") }));
  // 先确认没有同名的手写服务器，免得装好文件才发现写不进 mcp.json
  // previous 可能是目录已丢失（missing）的记录：它的 mcp.json 条目算自己的，但失败时照样回滚
  const update = previous !== null && !previous.missing;
  // 目标版本要的内置运行时由薄壳在换文件前检查（缺失时 marketInstall 拒绝、不动已安装的版本）
  const before = await platform.mcpConfigRead();
  const conflict = installConflict(
    before.text,
    previous ? serverName(previous) : entry.name,
    previous,
  );
  if (conflict) throw new Error(conflict);
  const installed = await platform.marketInstall("mcp", entry.name, version.version);
  // 归属按更新前的记录认（迁移前写下的条目只在旧记录的 installedDir 里），启动字段按新记录生成
  const owner: MarketInstalled = previous?.installedDir
    ? { ...installed, installedDir: previous.installedDir }
    : installed;
  const saved = envValues(template, values);
  try {
    await platform.marketEnvSet(entry.name, saved);
    await updateMcpJson(platform, (text) => applyMarketServer(text, owner, template, saved));
  } catch (e) {
    if (!update) {
      // 全新安装或修复丢失的目录：回滚，不留下没接上 mcp.json 的目录；修复时放回原来保存的值
      await platform.marketUninstall("mcp", entry.name).catch(() => {});
      if (old && Object.keys(old).length)
        await platform.marketEnvSet(entry.name, old).catch(() => {});
    } else if (old) {
      // 更新：放回原来的值，免得 env.json 与 mcp.json 里的值一新一旧
      await platform.marketEnvSet(entry.name, old).catch(() => {});
    }
    throw e;
  }
  let test: McpTestResult | null = null;
  try {
    test = await testMarketMcp(platform, serverName(installed));
  } catch {
    test = null;
  }
  return { installed, test };
}

/**
 * 卸载：先删 mcp.json 里的条目，再删目录与 env.json 里的值（目录已丢失的 missing 条目同样清理）。
 * 薄壳卸载失败（如文件被占用、目录改名失败）而安装仍在时，放回删掉的条目，不让一次失败的卸载停用这个 MCP
 */
export async function uninstallMarketMcp(
  platform: Pick<
    Platform,
    "marketUninstall" | "marketInstalledList" | "mcpConfigRead" | "mcpConfigWrite"
  >,
  inst: MarketInstalled,
): Promise<void> {
  return withMarketLock(inst.name, () => uninstallLocked(platform, inst));
}

async function uninstallLocked(
  platform: Pick<
    Platform,
    "marketUninstall" | "marketInstalledList" | "mcpConfigRead" | "mcpConfigWrite"
  >,
  inst: MarketInstalled,
): Promise<void> {
  const removed: { entry: Obj | null } = { entry: null };
  await updateMcpJson(platform, (text) => {
    removed.entry = marketServerEntry(text, inst);
    return removeMarketServer(text, inst);
  });
  try {
    await platform.marketUninstall("mcp", inst.name);
  } catch (e) {
    const entry = removed.entry;
    if (entry) {
      const name = serverName(inst);
      const still = await platform
        .marketInstalledList()
        .then((list) => list.some((i) => i.kind === "mcp" && i.name === inst.name && !i.missing))
        .catch(() => false);
      if (still) {
        const restored = await updateMcpJson(platform, (text) =>
          Object.hasOwn(serversOf(text), name) ? null : setServer(text, name, entry, name),
        ).then(
          () => true,
          () => false,
        );
        // 放不回去时明说：MCP 页签里已看不到它，要到市场页修复或再次卸载
        if (!restored)
          throw new Error(`${e instanceof Error ? e.message : String(e)}；${t.restoreFailed}`);
      }
    }
    throw e;
  }
}

/**
 * 只改填写的值：保存到 env.json 并改写 mcp.json 条目的 env（不重新下载）。写 mcp.json 失败时把 env.json 放回原来的值，
 * 两处不会一新一旧
 */
export async function saveMarketEnv(
  platform: Pick<
    Platform,
    "marketEnvGet" | "marketEnvSet" | "marketInstalledList" | "mcpConfigRead" | "mcpConfigWrite"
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
    // 排队期间可能已被卸载或更新：按当前的安装记录确认，变了就不保存（免得重建已删除的条目或用错版本的模板）
    const now = (await platform.marketInstalledList()).find(
      (i) => i.kind === "mcp" && i.name === inst.name && !i.missing,
    );
    if (!now || now.version !== inst.version || now.dir !== inst.dir) throw new Error(t.changed);
    const old = await platform.marketEnvGet(inst.name);
    await platform.marketEnvSet(inst.name, saved);
    try {
      await updateMcpJson(platform, (text) => applyMarketServer(text, inst, template, saved));
    } catch (e) {
      await platform.marketEnvSet(inst.name, old).catch(() => {});
      throw e;
    }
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
