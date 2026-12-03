// 市场插件的远端连接：安装包和账号分别管理。只认本机安装记录的归属标识 + 精确端点，
// 绝不按名字或 URL 单独认领服务器。所有动作与更新、启停、卸载共用同名锁。
import { type MarketVersion, pluginConnectionContract, pluginConnector } from "@primus/protocol";
import type { MarketInstalled, McpConfigFile, Platform } from "@/lib/platform";
import { strings } from "@/lib/strings";
import {
  isRecord,
  nameConflict,
  parseMcpDocument,
  removeServer,
  setServer,
} from "../capabilities/mcp-config";
import { testMarketMcp, updateMcpJson, withMarketLock } from "./mcp-install";

const t = strings.settings.market.plugin;
type Values = Record<string, string>;
type Entry = Record<string, unknown>;
type P = Pick<
  Platform,
  | "marketInstalledList"
  | "marketInstall"
  | "marketUninstall"
  | "marketPluginSetEnabled"
  | "mcpConfigRead"
  | "mcpConfigWrite"
  | "marketEnvCheck"
  | "marketEnvSet"
  | "mcpLogin"
  | "mcpLogout"
  | "mcpList"
>;

/** Core 的配置语言支持变量和命令；凭据必须按字面值传输。 */
function literal(value: string): string {
  return value.replaceAll("$", () => "$$").replace(/^!/, () => "$!");
}

function inspect(file: McpConfigFile, inst: MarketInstalled) {
  const c = inst.connector;
  if (!c?.owner) throw new Error(t.changed);
  try {
    const doc = parseMcpDocument(file.text);
    const servers = doc.root.mcpServers;
    const raw = isRecord(servers) && Object.hasOwn(servers, inst.name) ? servers[inst.name] : null;
    const mine =
      isRecord(raw) &&
      raw.primusMarketPlugin === c.owner &&
      raw.url === c.url &&
      raw.command === undefined &&
      (raw.type === undefined || raw.type === "http" || raw.type === "streamable-http");
    const conflict = nameConflict(doc, inst.name, mine ? inst.name : undefined);
    return { entry: mine ? raw : null, conflict: !!conflict };
  } catch {
    throw new Error(t.configFailed);
  }
}

/** 无法读取共享配置时不创建覆盖项；已有的本机连接仍能断开。 */
function checkShared(file: McpConfigFile, name: string) {
  if (file.agents?.error) throw new Error(t.configFailed);
  let conflict: string | null;
  try {
    conflict = nameConflict(parseMcpDocument(file.agents?.text ?? null), name);
  } catch {
    throw new Error(t.configFailed);
  }
  if (conflict) throw new Error(t.foreign);
}

export interface PluginConfigState {
  configured: boolean;
  conflict: boolean;
  values: Values;
}

/** 展示的是配置状态，不发网络请求。只回填本版本实际登记的字面请求头，不展开手工编辑的表达式。 */
export async function readPluginConnection(
  p: P,
  inst: MarketInstalled,
): Promise<PluginConfigState> {
  const file = await p.mcpConfigRead();
  const { entry, conflict } = inspect(file, inst);
  const values: Values = {};
  for (const key of Object.keys(inst.connector?.headers ?? {})) {
    const raw =
      isRecord(entry?.headers) && Object.hasOwn(entry.headers, key) ? entry.headers[key] : null;
    if (typeof raw !== "string") continue;
    const decoded = raw.replace(/\$([$!])/g, "$1");
    if (literal(decoded) === raw) values[key] = decoded;
  }
  return { configured: entry !== null, conflict, values };
}

async function current(p: P, name: string, shown: MarketInstalled | null) {
  const plugins = (await p.marketInstalledList()).filter((i) => i.kind === "plugin");
  const key = name.toLowerCase();
  const found =
    plugins.find((i) => i.name === name) ?? plugins.find((i) => i.name.toLowerCase() === key);
  if (
    shown
      ? !found ||
        found.name !== shown.name ||
        found.installId !== shown.installId ||
        found.version !== shown.version ||
        found.dir !== shown.dir ||
        found.enabled !== shown.enabled
      : found !== undefined
  )
    throw new Error(t.changed);
  return found;
}

function headerValues(inst: MarketInstalled, given: Values) {
  const saved: Values = {};
  const headers: Values = {};
  for (const [key, spec] of Object.entries(inst.connector?.headers ?? {})) {
    const value = Object.hasOwn(given, key) ? given[key] : undefined;
    if (value && /[^\x20-\x7e]/u.test(value)) throw new Error(t.invalidHeaders);
    if (!value?.trim()) {
      if (spec.required) throw new Error(t.invalidHeaders);
      continue;
    }
    saved[key] = value;
    headers[key] = literal(value);
  }
  return { saved, headers };
}

export function connectPlugin(p: P, shown: MarketInstalled, given: Values): Promise<void> {
  return withMarketLock(shown.name, async () => {
    const inst = await current(p, shown.name, shown);
    const c = inst?.connector;
    if (!inst?.enabled || inst.broken || !c?.owner) throw new Error(t.changed);
    const { saved, headers } = headerValues(inst, given);
    if (c.auth === "apiKey") await p.marketEnvCheck(inst.name, saved);
    await updateMcpJson(p, (_text, file) => {
      const { entry, conflict } = inspect(file, inst);
      if (conflict) throw new Error(t.foreign);
      checkShared(file, inst.name);
      // 不继承可改变认证目标的手写字段。保留与凭据无关的展示、超时与工具可见性。
      const next: Entry = { url: c.url, primusMarketPlugin: c.owner };
      if (c.exposure) next.exposure = c.exposure;
      for (const key of ["description", "timeout", "exposure", "toolExposure"])
        if (entry && Object.hasOwn(entry, key)) next[key] = entry[key];
      if (Object.keys(headers).length) next.headers = headers;
      return setServer(file.text, inst.name, next, entry ? inst.name : undefined);
    });
    if (c.auth === "apiKey") {
      // mcp.json 是生效值；备份写失败时保留可断开的登记。重试用实际生效的值，不回填旧备份。
      await p.marketEnvSet(inst.name, saved).catch(() => {
        throw new Error(t.valuesFailed);
      });
    }
    if (!inspect(await p.mcpConfigRead(), inst).entry) throw new Error(t.changed);
    // CLI 的原文可能含登录 URL 或服务端回显的请求头，不进入界面或日志。
    const ok = await (c.auth === "oauth"
      ? p.mcpLogin(inst.name).then((out) => !out.timedOut && out.code === 0)
      : testMarketMcp(p, inst.name).then((test) => test.ok)
    ).catch(() => false);
    if (!ok) throw new Error(t.connectFailed);
  });
}

/** 已持有同名锁。登出失败不删配置；写冲突时重新核对归属，绝不删除刚出现的手写配置。 */
async function disconnectLocked(p: P, inst: MarketInstalled) {
  const c = inst.connector;
  if (!c) return;
  const snapshot = inspect(await p.mcpConfigRead(), inst);
  if (snapshot.entry && c.auth === "oauth") {
    if (snapshot.conflict) throw new Error(t.foreign);
    const ok = await p
      .mcpLogout(inst.name)
      .then((out) => !out.timedOut && out.code === 0)
      .catch(() => false);
    if (!ok) throw new Error(t.logoutFailed);
  }
  if (c.auth === "apiKey") await p.marketEnvSet(inst.name, {});
  if (snapshot.entry)
    await updateMcpJson(p, (_text, file) =>
      inspect(file, inst).entry ? removeServer(file.text, inst.name) : null,
    );
}

export function disconnectPlugin(p: P, shown: MarketInstalled) {
  return withMarketLock(shown.name, async () => {
    const inst = await current(p, shown.name, shown);
    if (!inst) throw new Error(t.changed);
    await disconnectLocked(p, inst);
  });
}

export function installPlugin(
  p: P,
  name: string,
  version: MarketVersion,
  shown: MarketInstalled | null,
) {
  return withMarketLock(name, async () => {
    const old = await current(p, name, shown);
    if (
      old?.connector &&
      (old.name !== name ||
        pluginConnectionContract(old.connector) !==
          pluginConnectionContract(pluginConnector(version.mcp))) &&
      inspect(await p.mcpConfigRead(), old).entry
    )
      throw new Error(t.disconnectFirst);
    return p.marketInstall("plugin", name, version.version);
  });
}

export function setPluginEnabled(p: P, shown: MarketInstalled, enabled: boolean) {
  return withMarketLock(shown.name, async () => {
    const inst = await current(p, shown.name, shown);
    if (!inst) throw new Error(t.changed);
    if (!enabled) await disconnectLocked(p, inst);
    return p.marketPluginSetEnabled(inst.name, enabled);
  });
}

export function uninstallPlugin(p: P, shown: MarketInstalled) {
  return withMarketLock(shown.name, async () => {
    const inst = await current(p, shown.name, shown);
    if (!inst) throw new Error(t.changed);
    await disconnectLocked(p, inst);
    // 卸载成功但渠道数据没清掉时薄壳返回警告文本，交给界面提示
    return (await p.marketUninstall("plugin", inst.name)) || null;
  });
}
