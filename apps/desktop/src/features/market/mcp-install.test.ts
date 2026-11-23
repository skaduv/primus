import type { MarketEntry, MarketMcpTemplate, MarketVersion } from "@primus/protocol";
import { describe, expect, it, vi } from "vitest";
import { type MarketInstalled, MCP_CONFLICT, type Platform, PlatformError } from "@/lib/platform";
import { entryState } from "./market-logic";
import {
  applyMarketEnv,
  applyMarketServer,
  archOf,
  envValues,
  installConflict,
  installMarketMcp,
  isMarketServer,
  marketRecords,
  missingServers,
  rebaseEnvValues,
  reconcileCommands,
  reconcileMarketMcp,
  removeMarketServer,
  saveMarketEnv,
  sharedConflict,
  staleServers,
  testMarketMcp,
  uninstallMarketMcp,
  updateMcpJson,
  withMarketLock,
} from "./mcp-install";

const DIR = "C:\\Primus\\data\\users\\S-1\\mcp\\amap";
const NODE = "C:\\Primus\\resources\\runtime\\node.exe";

const inst = (patch: Partial<MarketInstalled> = {}): MarketInstalled => ({
  kind: "mcp",
  name: "amap",
  version: "1.0.0",
  installId: "install-0",
  sha256: "a".repeat(64),
  installedAt: 1,
  source: "official",
  dir: DIR,
  broken: false,
  runtime: "node",
  entry: "index.mjs",
  server: "amap",
  command: NODE,
  ...patch,
});

const template: MarketMcpTemplate = {
  transport: "stdio",
  runtime: "node",
  entry: "index.mjs",
  env: { AMAP_KEY: { required: true, secret: true }, REGION: { required: false } },
};

const version: MarketVersion = {
  version: "1.0.0",
  publishTimestamp: 1,
  packages: { x64: { file: "mcp-amap-1.0.0-x64.zip", size: 1, sha256: "a".repeat(64) } },
  mcp: template,
};

const entry: MarketEntry = {
  name: "amap",
  kind: "mcp",
  title: { zh: "高德" },
  metadata: { labels: [] },
  versions: [version],
};

const servers = (text: string | null) => JSON.parse(text ?? "{}").mcpServers ?? {};

describe("市场 MCP 的 mcp.json 合成与合并", () => {
  it("架构与路径判断", () => {
    expect([archOf("x64"), archOf("x86_64"), archOf("aarch64"), archOf(undefined)]).toEqual([
      "x64",
      "x64",
      "arm64",
      null,
    ]);
    const owner = { dir: DIR };
    expect(isMarketServer({ command: NODE, args: [`${DIR}\\index.mjs`] }, owner)).toBe(true);
    // 大小写与分隔符不同也算（Windows 路径）
    expect(isMarketServer({ args: ["c:/primus/data/users/s-1/mcp/amap/x.js"] }, owner)).toBe(true);
    expect(isMarketServer({ args: [`${DIR}2\\index.mjs`] }, owner)).toBe(false);
    expect(isMarketServer({ args: [DIR] }, owner)).toBe(false);
    expect(isMarketServer({ url: "https://x" }, owner)).toBe(false);
  });

  it("只保存声明过且非空的值", () => {
    expect(envValues(template, { AMAP_KEY: " k ", REGION: "", OTHER: "x" })).toEqual({
      AMAP_KEY: " k ",
    });
  });

  it("写入新条目、保留其他服务器与格式；更新时保留用户改过的非启动字段", () => {
    const original =
      '{\n    "mcpServers": {\n        "mine": { "command": "npx" }\n    },\n    "x": 1\n}\n';
    const text = applyMarketServer(original, inst(), template, { AMAP_KEY: "k1" });
    expect(text.startsWith('{\n    "mcpServers"')).toBe(true);
    const doc = JSON.parse(text);
    expect(Object.keys(doc.mcpServers)).toEqual(["mine", "amap"]);
    expect(doc.x).toBe(1);
    expect(doc.mcpServers.amap).toEqual({
      command: NODE,
      args: [`${DIR}\\index.mjs`],
      cwd: DIR,
      env: { AMAP_KEY: "k1" },
    });
    // 用户停用了它、改了暴露方式与超时：更新只换启动相关字段
    const edited = JSON.parse(text);
    Object.assign(edited.mcpServers.amap, {
      enabled: false,
      exposure: "direct",
      timeout: 60,
      env: { AMAP_KEY: "old", EXTRA: "user" },
    });
    const next = applyMarketServer(
      JSON.stringify(edited),
      inst({ command: "D:\\new\\node.exe" }),
      { ...template, args: ["--v2"], exposure: "codemode" },
      { AMAP_KEY: "k2" },
    );
    expect(servers(next).amap).toEqual({
      command: "D:\\new\\node.exe",
      args: [`${DIR}\\index.mjs`, "--v2"],
      cwd: DIR,
      env: { AMAP_KEY: "k2" },
      exposure: "direct",
      enabled: false,
      timeout: 60,
    });
  });

  it("同名（或只差 - 与 _）的手写服务器：拒绝，不改动", () => {
    const mine = JSON.stringify({ mcpServers: { amap: { command: "npx", args: ["amap"] } } });
    expect(installConflict(mine, "amap", null)).toContain("mcp.json 中已有服务器“amap”");
    expect(installConflict(mine, "amap", inst())).toContain("mcp.json 中已有服务器“amap”");
    expect(() => applyMarketServer(mine, inst(), template, { AMAP_KEY: "k" })).toThrow(
      "mcp.json 中已有服务器",
    );
    const clash = JSON.stringify({ mcpServers: { amap_x: { command: "npx" } } });
    expect(installConflict(clash, "amap-x", null)).not.toBeNull();
    // 自己的条目不算冲突
    const own = applyMarketServer(null, inst(), template, { AMAP_KEY: "k" });
    expect(installConflict(own, "amap", inst())).toBeNull();
    // 全新安装（没有安装记录）：同名的条目即使指向安装目录也算冲突
    expect(installConflict(own, "amap", null)).not.toBeNull();
    expect(() => applyMarketServer(null, inst({ command: undefined }), template, {})).toThrow(
      "内置运行时",
    );
  });

  it("删除只删自己的条目；对账只改 command；缺少条目的标出来", () => {
    const own = applyMarketServer(
      JSON.stringify({ mcpServers: { mine: { command: "npx" } } }),
      inst(),
      template,
      { AMAP_KEY: "k" },
    );
    expect(Object.keys(servers(removeMarketServer(own, inst())))).toEqual(["mine"]);
    expect(
      removeMarketServer(JSON.stringify({ mcpServers: { amap: { command: "npx" } } }), inst()),
    ).toBeNull();
    expect(removeMarketServer(null, inst())).toBeNull();

    expect(reconcileCommands(own, [inst()])).toBeNull();
    const moved = reconcileCommands(own, [inst({ command: "E:\\Primus\\node.exe" })]);
    expect(servers(moved).amap.command).toBe("E:\\Primus\\node.exe");
    expect(servers(moved).amap.env).toEqual({ AMAP_KEY: "k" });
    // 目录已丢失、运行时缺失、技能：不碰
    expect(reconcileCommands(own, [inst({ command: "x", missing: true })])).toBeNull();
    expect(reconcileCommands(own, [inst({ command: undefined })])).toBeNull();

    expect([...missingServers(own, [inst()])]).toEqual([]);
    expect([
      ...missingServers("{}", [inst(), inst({ name: "b", server: "b", missing: true })]),
    ]).toEqual(["amap"]);
    expect(() => missingServers("{", [inst()])).toThrow();
    expect(() => staleServers("{", [inst()], () => null)).toThrow();
    const records = marketRecords(own, [inst()]);
    expect([...records.keys()]).toEqual(["amap"]);
  });
});

describe("安装根目录变了（App 换了安装位置）", () => {
  const OLD = "D:\\Apps\\Primus\\data\\users\\S-1\\mcp\\amap";
  const oldEntry = (patch: Record<string, unknown> = {}) => ({
    command: "D:\\Apps\\Primus\\resources\\runtime\\node.exe",
    args: [`${OLD}\\Index.mjs`, "--flag"],
    cwd: OLD,
    env: { AMAP_KEY: "k" },
    enabled: false,
    ...patch,
  });
  const doc = (entry: unknown) =>
    JSON.stringify({ mcpServers: { mine: { command: "npx" }, amap: entry } });
  /** 迁移前安装的记录：installedDir 是旧目录 */
  const moved = (patch: Partial<MarketInstalled> = {}) => inst({ installedDir: OLD, ...patch });

  it("只按安装记录的 installedDir 认出旧路径的条目；同结构的手写副本不算", () => {
    const owner = { dir: DIR, installedDir: OLD };
    expect(isMarketServer(oldEntry(), owner)).toBe(true);
    expect(isMarketServer(oldEntry(), { dir: DIR })).toBe(false); // 没有安装时目录的记录：只认当前目录
    // 另一个安装根下结构完全相同（users/<SID>/mcp/<名>/<入口>）的独立副本：没有记录可依，不认领
    expect(
      isMarketServer(
        { args: ["E:\\Other\\Primus\\data\\users\\S-1\\mcp\\amap\\index.mjs"] },
        owner,
      ),
    ).toBe(false);
    expect(isMarketServer({ args: ["D:\\x\\amap\\index.mjs"] }, owner)).toBe(false);
    expect(isMarketServer({ args: [`${OLD}2\\index.mjs`] }, owner)).toBe(false);
    // `..` 跳出安装目录的路径不算（当前目录与旧目录都一样）
    expect(isMarketServer({ args: [`${DIR}\\..\\other\\index.mjs`] }, owner)).toBe(false);
    expect(isMarketServer({ args: [`${OLD}\\..\\amap\\index.mjs`] }, owner)).toBe(false);
    // 相对路径不算；记录里的目录不是绝对路径时也不作依据
    expect(isMarketServer({ args: ["users/S-1/mcp/amap/index.mjs"] }, owner)).toBe(false);
    expect(
      isMarketServer(
        { args: ["users/S-1/mcp/amap/index.mjs"] },
        { dir: DIR, installedDir: "users/S-1/mcp/amap" },
      ),
    ).toBe(false);
    expect(isMarketServer({ args: [`${OLD}\\src\\main.py`] }, owner)).toBe(true);
    // 带 url 或别的传输方式的服务器不认领（即使 args 还指向安装目录）
    expect(isMarketServer({ url: "https://x", args: [`${DIR}\\index.mjs`] }, owner)).toBe(false);
    expect(isMarketServer({ type: "http", args: [`${DIR}\\index.mjs`] }, owner)).toBe(false);
    expect(isMarketServer({ type: "stdio", args: [`${DIR}\\index.mjs`] }, owner)).toBe(true);
  });

  it("迁移后直接更新：按更新前记录的 installedDir 认领旧条目，写成新目录的启动字段", async () => {
    const fake = fakePlatform(doc(oldEntry()));
    fake.installed.push(moved());
    fake.env.set("amap", { AMAP_KEY: "k" });
    // 薄壳换包后的新记录：当前目录之外，被取代记录里的旧目录随它落盘（previousDirs），配置写好后清掉
    const done = await installMarketMcp(
      fake.platform as unknown as Platform,
      entry,
      version,
      null,
      moved(),
    );
    expect(done.installed.previousDirs).toBeUndefined();
    expect(done.installed.configPending).toBeUndefined();
    expect(servers(fake.text()).amap).toEqual({
      command: NODE,
      args: [`${DIR}\\index.mjs`],
      cwd: DIR,
      env: { AMAP_KEY: "k" },
      enabled: false,
    });
  });

  it("对账把 command 与指向旧目录的 args、cwd、env 改到当前安装目录，其余字段不动；更新、卸载、缺失判断都认得它", () => {
    const text = doc(oldEntry());
    const fixed = reconcileCommands(text, [moved()]);
    expect(servers(fixed).amap).toEqual({
      command: NODE,
      args: [`${DIR}\\Index.mjs`, "--flag"],
      cwd: DIR,
      env: { AMAP_KEY: "k" },
      enabled: false,
    });
    expect(servers(fixed).mine).toEqual({ command: "npx" });
    expect(reconcileCommands(fixed, [moved()])).toBeNull();
    // Python：site-packages 的路径（env）同样改到新目录
    const py = moved({ runtime: "python", entry: "src/main.py" });
    const pyOld = {
      command: "python.exe",
      args: [`${OLD}\\src\\main.py`],
      cwd: OLD,
      env: { PRIMUS_PYTHON_PACKAGES: `${OLD}\\site-packages`, K: "D:\\elsewhere" },
    };
    const pyFixed = servers(reconcileCommands(doc(pyOld), [py])).amap;
    expect(pyFixed.args).toEqual([`${DIR}\\src\\main.py`]);
    expect(pyFixed.env).toEqual({
      PRIMUS_PYTHON_PACKAGES: `${DIR}\\site-packages`,
      K: "D:\\elsewhere",
    });

    // 对账之前：不算冲突、不标为缺失，修复与卸载照常
    expect(installConflict(text, "amap", moved())).toBeNull();
    expect([...missingServers(text, [moved()])]).toEqual([]);
    expect(servers(applyMarketServer(text, moved(), template, { AMAP_KEY: "k2" })).amap).toEqual({
      command: NODE,
      args: [`${DIR}\\index.mjs`],
      cwd: DIR,
      env: { AMAP_KEY: "k2" },
      enabled: false,
    });
    expect(Object.keys(servers(removeMarketServer(text, moved())))).toEqual(["mine"]);
    expect([...marketRecords(text, [moved()]).keys()]).toEqual(["amap"]);
  });

  it("没有安装时目录的记录：旧路径的同名条目当作手写服务器，不改写、不删除", () => {
    const text = doc(oldEntry());
    expect(reconcileCommands(text, [inst()])).toBeNull();
    expect(installConflict(text, "amap", inst())).not.toBeNull();
    expect(removeMarketServer(text, inst())).toBeNull();
    expect([...marketRecords(text, [inst()]).keys()]).toEqual([]);
  });
});

/**
 * 内存里的薄壳与 mcp.json：mcp.json 带版本冲突检查（`conflictOnce` 时第一次写入以冲突拒绝）；安装记录按薄壳的规则
 * 带 configPending / previousDirs，目录不在却有指向它的条目时列出 missing 记录。`fault` 在第 n 次调用某个方法时
 * 注入故障：fail 只让这一次失败，crash 让这一次及之后的所有调用都失败（模拟进程在这一步之前退出）
 */
function fakePlatform(initial: string | null, opts: { conflictOnce?: boolean } = {}) {
  let text = initial;
  let version = 0;
  let conflict = opts.conflictOnce ?? false;
  const installed: MarketInstalled[] = [];
  const env = new Map<string, Record<string, string>>();
  const fault: { at: string | null; mode: "fail" | "crash"; dead: boolean } = {
    at: null,
    mode: "fail",
    dead: false,
  };
  const seen = new Map<string, number>();
  let installs = 0;
  const gate = (method: string) => {
    const n = (seen.get(method) ?? 0) + 1;
    seen.set(method, n);
    if (fault.dead) throw new Error("进程已退出");
    if (fault.at === `${method}:${n}`) {
      fault.at = null;
      if (fault.mode === "crash") fault.dead = true;
      throw new Error("注入的故障");
    }
  };
  const record = (name: string) => installed.find((i) => i.name === name);
  const platform = {
    mcpConfigRead: vi.fn(async () => {
      gate("mcpConfigRead");
      return { path: "mcp.json", text, version: String(version) };
    }),
    mcpConfigWrite: vi.fn(async (next: string, v: string) => {
      gate("mcpConfigWrite");
      if (conflict || v !== String(version)) {
        conflict = false;
        version++;
        throw new PlatformError("mcp.json 已在别处被修改", MCP_CONFLICT);
      }
      text = next;
      version++;
      return String(version);
    }),
    marketInstall: vi.fn(async (_kind: string, name: string, ver: string) => {
      gate("marketInstall");
      const old = record(name);
      const carried = [
        ...(old?.previousDirs ?? []),
        ...(old?.installedDir ? [old.installedDir] : []),
      ].filter((d) => d.toLowerCase() !== DIR.toLowerCase());
      const i = inst({
        version: ver,
        installId: `install-${++installs}`,
        sha256: ver.replace(/\D/g, "").padEnd(64, "0"),
        installedDir: DIR,
        configPending: true,
        ...(carried.length && !old?.missing ? { previousDirs: carried } : {}),
      });
      installed.splice(0, installed.length, ...installed.filter((x) => x.name !== name), i);
      return { ...i };
    }),
    marketUninstall: vi.fn(async (_kind: string, name: string) => {
      gate("marketUninstall");
      installed.splice(0, installed.length, ...installed.filter((x) => x.name !== name));
      env.delete(name);
    }),
    marketInstalledList: vi.fn(async () => {
      gate("marketInstalledList");
      const list = installed.map((i) => ({ ...i }));
      // 薄壳的 orphans：目录不在、mcp.json 里还有指向它的条目
      const e = servers(text).amap;
      if (!record("amap") && typeof e?.args?.[0] === "string" && e.args[0].startsWith(`${DIR}\\`))
        list.push(
          inst({ version: "", sha256: "", broken: true, missing: true, command: undefined }),
        );
      return list;
    }),
    marketEnvGet: vi.fn(async (name: string) => {
      gate("marketEnvGet");
      return { ...(env.get(name) ?? {}) };
    }),
    marketEnvSet: vi.fn(async (name: string, values: Record<string, string>) => {
      gate("marketEnvSet");
      if (Object.keys(values).length) env.set(name, values);
      else env.delete(name);
    }),
    marketEnvCheck: vi.fn(async (_name: string, values: Record<string, string>) => {
      gate("marketEnvCheck");
      for (const [k, v] of Object.entries(values))
        if (new TextEncoder().encode(v).length > 32 * 1024)
          throw new Error(`环境变量 ${k} 的值过长或含有空字符`);
    }),
    marketConfigMark: vi.fn(async (name: string, installId: string, pending: boolean) => {
      gate("marketConfigMark");
      const i = record(name);
      if (!i || i.missing || !installId || i.installId !== installId)
        throw new Error("安装已变化，请刷新后重试");
      if (pending) Object.assign(i, { configPending: true, configEnvOnly: true });
      else {
        delete i.configPending;
        delete i.configEnvOnly;
        delete i.previousDirs;
      }
      return { ...i };
    }),
    mcpList: vi.fn(async () => ({
      code: 0,
      stdout: JSON.stringify({
        servers: [{ name: "amap", state: "connected", tools: ["weather_now"] }],
        errors: [],
      }),
      stderr: "",
      timedOut: false,
    })),
  };
  const inject = (at: string | null, mode: "fail" | "crash") => {
    Object.assign(fault, { at, mode, dead: false });
    seen.clear();
  };
  return { platform, text: () => text, installed, env, inject };
}

describe("市场 MCP 的安装与卸载流程", () => {
  it("版本冲突时重读重试一次", async () => {
    const fake = fakePlatform("{}", { conflictOnce: true });
    expect(await updateMcpJson(fake.platform, () => '{"mcpServers":{}}')).toBe(true);
    expect(fake.platform.mcpConfigWrite).toHaveBeenCalledTimes(2);
    expect(await updateMcpJson(fake.platform, () => null)).toBe(false);
  });

  it("安装：装文件 → 保存值 → 写 mcp.json → 测试连接", async () => {
    const fake = fakePlatform(null);
    const { installed, test } = await installMarketMcp(
      fake.platform as unknown as Platform,
      entry,
      version,
      { AMAP_KEY: "k" },
      null,
    );
    expect(installed.name).toBe("amap");
    expect(fake.env.get("amap")).toEqual({ AMAP_KEY: "k" });
    expect(servers(fake.text()).amap.env).toEqual({ AMAP_KEY: "k" });
    expect(test).toEqual({ ok: true, tools: ["weather_now"] });
  });

  it("必填项没填、或已有同名手写服务器：什么也不装", async () => {
    const fake = fakePlatform(JSON.stringify({ mcpServers: { amap: { command: "npx" } } }));
    const p = fake.platform as unknown as Platform;
    await expect(installMarketMcp(p, entry, version, {}, null)).rejects.toThrow("AMAP_KEY");
    await expect(installMarketMcp(p, entry, version, { AMAP_KEY: "k" }, null)).rejects.toThrow(
      "mcp.json 中已有服务器",
    );
    expect(fake.platform.marketInstall).not.toHaveBeenCalled();
  });

  it("全新安装写 mcp.json 失败：卸载回滚，不留目录与保存的值", async () => {
    const fake = fakePlatform(null);
    fake.platform.mcpConfigWrite.mockRejectedValue(new Error("磁盘已满"));
    await expect(
      installMarketMcp(
        fake.platform as unknown as Platform,
        entry,
        version,
        { AMAP_KEY: "k" },
        null,
      ),
    ).rejects.toThrow("磁盘已满");
    expect(fake.platform.marketUninstall).toHaveBeenCalledWith("mcp", "amap");
    expect(fake.installed).toEqual([]);
    expect(fake.env.has("amap")).toBe(false);
    // 更新失败不卸载（停在配置待写的安装上，由用户修复）
    const again = fakePlatform(null);
    again.installed.push(inst());
    again.platform.mcpConfigWrite.mockRejectedValue(new Error("磁盘已满"));
    await expect(
      installMarketMcp(
        again.platform as unknown as Platform,
        entry,
        version,
        { AMAP_KEY: "k" },
        inst(),
      ),
    ).rejects.toThrow("磁盘已满");
    expect(again.platform.marketUninstall).not.toHaveBeenCalled();
    expect(again.installed[0]?.configPending).toBe(true);
  });

  it("卸载：先删 mcp.json 条目，再删目录与 env.json", async () => {
    const own = applyMarketServer(
      JSON.stringify({ mcpServers: { mine: { command: "npx" } } }),
      inst(),
      template,
      { AMAP_KEY: "k" },
    );
    const fake = fakePlatform(own);
    fake.installed.push(inst());
    fake.env.set("amap", { AMAP_KEY: "k" });
    await uninstallMarketMcp(fake.platform as unknown as Platform, inst());
    expect(Object.keys(servers(fake.text()))).toEqual(["mine"]);
    expect(fake.platform.marketUninstall).toHaveBeenCalledWith("mcp", "amap");
    expect(fake.env.has("amap")).toBe(false);
    const order = [
      fake.platform.mcpConfigWrite.mock.invocationCallOrder[0],
      fake.platform.marketUninstall.mock.invocationCallOrder[0],
    ];
    expect(order[0]).toBeLessThan(order[1] ?? 0);
  });

  it("卸载失败而安装仍在：放回 mcp.json 条目，不停用这个 MCP", async () => {
    const own = applyMarketServer(null, inst(), template, { AMAP_KEY: "k" });
    const fake = fakePlatform(own);
    fake.installed.push(inst());
    fake.platform.marketUninstall.mockRejectedValueOnce(new Error("文件正被使用"));
    await expect(uninstallMarketMcp(fake.platform as unknown as Platform, inst())).rejects.toThrow(
      "文件正被使用",
    );
    expect(servers(fake.text()).amap).toEqual(servers(own).amap);
    // 安装已不在（如目录已改名、清值失败）：不放回指向已删除目录的条目
    const gone = fakePlatform(own);
    gone.installed.push(inst());
    gone.platform.marketUninstall.mockImplementationOnce(async () => {
      gone.installed.length = 0;
      throw new Error("env.json 内容无效");
    });
    await expect(
      uninstallMarketMcp(gone.platform as unknown as Platform, inst()),
    ).rejects.toThrow();
    expect(servers(gone.text()).amap).toBeUndefined();
  });

  it("目标版本的内置运行时由薄壳在换文件前检查：旧版本的运行时缺失不挡更新，目标缺失时什么也不写", async () => {
    const own = applyMarketServer(null, inst(), template, { AMAP_KEY: "k" });
    // 旧版本的运行时缺失（command 为空）、目标版本的运行时在：照常更新
    const ok = fakePlatform(own);
    ok.env.set("amap", { AMAP_KEY: "k" });
    const prev = inst({ command: undefined, broken: true });
    ok.installed.push(prev);
    await installMarketMcp(
      ok.platform as unknown as Platform,
      entry,
      version,
      { AMAP_KEY: "k" },
      prev,
    );
    expect(ok.platform.marketInstall).toHaveBeenCalled();
    // 目标版本的运行时缺失：薄壳拒绝，env.json 与 mcp.json 都不动
    const fake = fakePlatform(own);
    fake.installed.push(inst());
    fake.env.set("amap", { AMAP_KEY: "k" });
    fake.platform.marketInstall.mockRejectedValueOnce(
      new Error("这个版本需要的内置运行时（python）缺失"),
    );
    await expect(
      installMarketMcp(
        fake.platform as unknown as Platform,
        entry,
        version,
        { AMAP_KEY: "new" },
        inst(),
      ),
    ).rejects.toThrow("内置运行时");
    expect(fake.platform.marketEnvSet).not.toHaveBeenCalled();
    expect(fake.platform.mcpConfigWrite).not.toHaveBeenCalled();
  });

  it("卸载失败且条目没能放回：错误里说明，并指向市场页修复", async () => {
    const own = applyMarketServer(null, inst(), template, { AMAP_KEY: "k" });
    const fake = fakePlatform(own);
    fake.installed.push(inst());
    fake.platform.marketUninstall.mockRejectedValueOnce(new Error("文件正被使用"));
    // 第一次写入（删条目）成功，放回时写入失败
    const real = fake.platform.mcpConfigWrite.getMockImplementation();
    let writes = 0;
    fake.platform.mcpConfigWrite.mockImplementation(async (next: string, v: string) => {
      if (++writes === 2) throw new Error("磁盘已满");
      return (real as (n: string, v: string) => Promise<string>)(next, v);
    });
    await expect(uninstallMarketMcp(fake.platform as unknown as Platform, inst())).rejects.toThrow(
      /文件正被使用.*市场页/,
    );
  });

  it("排队期间已被卸载：更新不再当作更新（拒绝，提示刷新）", async () => {
    const own = applyMarketServer(null, inst(), template, { AMAP_KEY: "k" });
    const fake = fakePlatform(own);
    fake.env.set("amap", { AMAP_KEY: "k" });
    await expect(
      installMarketMcp(fake.platform as unknown as Platform, entry, version, null, inst()),
    ).rejects.toThrow("刷新后重试");
    expect(fake.platform.marketInstall).not.toHaveBeenCalled();
  });

  it("排队期间已被卸载：保存值不重建条目", async () => {
    const own = applyMarketServer(null, inst(), template, { AMAP_KEY: "old" });
    const fake = fakePlatform(own);
    await expect(
      saveMarketEnv(fake.platform as unknown as Platform, inst(), version, { AMAP_KEY: "new" }),
    ).rejects.toThrow("刷新后重试");
    expect(fake.platform.mcpConfigWrite).not.toHaveBeenCalled();
    expect(fake.env.has("amap")).toBe(false);
  });

  it("同名条目的操作排队执行，前一个失败不影响后一个", async () => {
    const order: string[] = [];
    let release: () => void = () => {};
    const first = withMarketLock("Amap", async () => {
      order.push("a-start");
      await new Promise<void>((r) => {
        release = r;
      });
      order.push("a-end");
      throw new Error("a 失败");
    });
    const second = withMarketLock("amap", async () => {
      order.push("b");
      return 2;
    });
    const other = withMarketLock("other", async () => {
      order.push("other");
    });
    await other;
    expect(order).toEqual(["a-start", "other"]);
    release();
    await expect(first).rejects.toThrow("a 失败");
    expect(await second).toBe(2);
    expect(order).toEqual(["a-start", "other", "a-end", "b"]);
  });

  it("启动参数与已安装版本的模板不一致的条目标为已损坏", () => {
    const own = applyMarketServer(null, inst(), template, { AMAP_KEY: "k" });
    const byVersion = () => template;
    expect([...staleServers(own, [inst()], byVersion)]).toEqual([]);
    // 更新换了文件（模板多了参数），mcp.json 还停在旧参数上
    const v2 = { ...template, args: ["--v2"] };
    expect([...staleServers(own, [inst({ version: "2.0.0" })], () => v2)]).toEqual(["amap"]);
    // 索引里没有该版本：不判断
    expect([...staleServers(own, [inst()], () => null)]).toEqual([]);
    // 入口路径与 cwd 只差大小写、分隔符（Windows 上是同一个文件）：不算不一致；其余固定参数逐项精确比较
    const edit = (patch: Record<string, unknown>) =>
      JSON.stringify({ mcpServers: { amap: { ...servers(own).amap, ...patch } } });
    const caseOnly = edit({ args: [`${DIR.toLowerCase()}/INDEX.mjs`], cwd: DIR.toUpperCase() });
    expect([...staleServers(caseOnly, [inst()], byVersion)]).toEqual([]);
    const flags = { ...template, args: ["--Mode"] };
    const ownFlags = applyMarketServer(null, inst(), flags, { AMAP_KEY: "k" });
    expect([...staleServers(ownFlags, [inst()], () => flags)]).toEqual([]);
    const lower = JSON.stringify({
      mcpServers: { amap: { ...servers(ownFlags).amap, args: [`${DIR}\\index.mjs`, "--mode"] } },
    });
    expect([...staleServers(lower, [inst()], () => flags)]).toEqual(["amap"]);
    // 已安装版本的必填变量在条目的 env 里没有（或为空）：标为已损坏；可选变量可以省略
    const v3 = { ...template, env: { ...template.env, TOKEN: { required: true } } };
    expect([...staleServers(own, [inst()], () => v3)]).toEqual(["amap"]);
    expect([...staleServers(edit({ env: { AMAP_KEY: " " } }), [inst()], byVersion)]).toEqual([
      "amap",
    ]);
    expect([...staleServers(edit({ env: { AMAP_KEY: "k" } }), [inst()], byVersion)]).toEqual([]);
    // 对账写入失败后 command 仍指向旧运行时：即使没有市场模板也标为损坏；一致时不标
    const staleCmd = edit({ command: "C:\\OldPrimus\\resources\\runtime\\node.exe" });
    expect([...staleServers(staleCmd, [inst()], () => null)]).toEqual(["amap"]);
    const sameCmdCase = edit({ command: NODE.toLowerCase().replace(/\\/g, "/") });
    expect([...staleServers(sameCmdCase, [inst()], () => null)]).toEqual([]);
  });

  it("连接测试：未列出、失败与已连接", async () => {
    const out = (servers: unknown[], errors: string[] = []) => ({
      mcpList: async () => ({
        code: 1,
        stdout: JSON.stringify({ servers, errors }),
        stderr: "",
        timedOut: false,
      }),
    });
    expect(await testMarketMcp(out([]), "amap")).toMatchObject({ ok: false, state: "missing" });
    expect(
      await testMarketMcp(out([{ name: "amap", state: "failed", error: "spawn ENOENT" }]), "amap"),
    ).toEqual({ ok: false, state: "failed", error: "spawn ENOENT" });
  });
});

// ---------- 状态机（ADR 0024 第 14 节）：每个操作 × 每个故障点 × 失败 / 崩溃，重试后都回到一致的稳定状态 ----------

const template2: MarketMcpTemplate = {
  transport: "stdio",
  runtime: "node",
  entry: "index.mjs",
  args: ["--v2"],
  env: { AMAP_KEY: { required: true, secret: true }, NEW_OPT: { required: false } },
};
const version2: MarketVersion = {
  version: "2.0.0",
  publishTimestamp: 2,
  packages: { x64: { file: "mcp-amap-2.0.0-x64.zip", size: 1, sha256: "b".repeat(64) } },
  mcp: template2,
};
const entry2: MarketEntry = { ...entry, versions: [version2, version] };
const OLD_DIR = "D:\\OldPrimus\\data\\users\\S-1\\mcp\\amap";
const v1sha = "1".padEnd(64, "0");

type Scenario = {
  name: string;
  op: "install" | "save";
  /** 准备初始状态：mcp.json、安装记录、env.json */
  setup: (f: ReturnType<typeof fakePlatform>) => void;
  /** 发起操作时界面上的记录 */
  previous: (f: ReturnType<typeof fakePlatform>) => MarketInstalled | null;
  /** 稳定后条目上应保留的非启动字段 */
  keep: Record<string, unknown>;
};

const v1Entry = (dir: string) => ({
  command: NODE,
  args: [`${dir}\\index.mjs`],
  cwd: dir,
  env: { AMAP_KEY: "old" },
  enabled: false,
});
const v2Entry = (values: Record<string, string>, keep: Record<string, unknown>) => ({
  command: NODE,
  args: [`${DIR}\\index.mjs`, "--v2"],
  cwd: DIR,
  env: values,
  ...keep,
});
const docOf = (amap: unknown) =>
  JSON.stringify({ mcpServers: { mine: { command: "npx" }, ...(amap ? { amap } : {}) } });

const SCENARIOS: Scenario[] = [
  {
    name: "全新安装",
    op: "install",
    setup: (f) => {
      f.inject(null, "fail");
    },
    previous: () => null,
    keep: {},
  },
  {
    name: "更新（v2 只多一个选填变量）",
    op: "install",
    setup: (f) => {
      f.installed.push(inst({ sha256: v1sha, installedDir: DIR }));
      f.env.set("amap", { AMAP_KEY: "old" });
    },
    previous: (f) => ({ ...(f.installed[0] as MarketInstalled) }),
    keep: { enabled: false },
  },
  {
    name: "迁移后的第一次更新",
    op: "install",
    setup: (f) => {
      f.installed.push(inst({ sha256: v1sha, installedDir: OLD_DIR }));
      f.env.set("amap", { AMAP_KEY: "old" });
    },
    previous: (f) => ({ ...(f.installed[0] as MarketInstalled) }),
    keep: { enabled: false },
  },
  {
    name: "修复丢失的目录",
    op: "install",
    setup: (f) => {
      f.env.set("amap", { AMAP_KEY: "old" });
    },
    previous: () =>
      inst({ version: "", sha256: "", broken: true, missing: true, command: undefined }),
    keep: { enabled: false },
  },
  {
    name: "保存值",
    op: "save",
    setup: (f) => {
      f.installed.push(inst({ version: "2.0.0", sha256: "2".padEnd(64, "0"), installedDir: DIR }));
      f.env.set("amap", { AMAP_KEY: "old" });
    },
    previous: (f) => ({ ...(f.installed[0] as MarketInstalled) }),
    keep: { enabled: false },
  },
];

const initialText = (sc: Scenario) => {
  if (sc.name === "全新安装") return docOf(null);
  if (sc.name === "迁移后的第一次更新") return docOf(v1Entry(OLD_DIR));
  if (sc.name === "保存值") return docOf({ ...v2Entry({ AMAP_KEY: "old" }, {}), enabled: false });
  return docOf(v1Entry(DIR));
};

const POINTS: Record<Scenario["op"], string[]> = {
  install: [
    "marketEnvCheck:1",
    "marketInstall:1",
    "marketEnvSet:1",
    "mcpConfigWrite:1",
    "marketConfigMark:1",
  ],
  save: [
    "marketEnvCheck:1",
    "marketConfigMark:1",
    "marketEnvSet:1",
    "mcpConfigWrite:1",
    "marketConfigMark:2",
  ],
};

/** 界面在当前状态下给的操作（与市场页一致）：没装就安装；已损坏（含配置待写）就修复；否则继续原来的操作 */
async function retry(
  f: ReturnType<typeof fakePlatform>,
  sc: Scenario,
  values: Record<string, string>,
): Promise<void> {
  const p = f.platform as unknown as Platform;
  const list = await f.platform.marketInstalledList();
  const lost = new Set([
    ...missingServers(f.text(), list),
    ...staleServers(f.text(), list, (i) => (i.version === "2.0.0" ? template2 : template)),
  ]);
  const state = entryState(entry2, new Map(list.map((i) => [i.name, i])), null, {
    arch: "x64",
    missingServers: lost,
  });
  if (sc.op === "save" && state.status === "installed" && state.installed)
    await saveMarketEnv(p, state.installed, version2, values);
  else {
    // 只用界面实际提供的入口：安装、更新或修复，目标是界面给的推荐版本
    expect(["install", "update", "broken"]).toContain(state.status);
    expect(state.target?.version).toBe("2.0.0");
    await installMarketMcp(p, entry2, state.target as MarketVersion, values, state.installed);
  }
}

describe("市场 MCP 状态机：每个故障点都能由重试回到一致状态", () => {
  const values = { AMAP_KEY: "k", NEW_OPT: "o" };
  for (const sc of SCENARIOS) {
    for (const at of POINTS[sc.op]) {
      for (const mode of ["fail", "crash"] as const) {
        it(`${sc.name} · ${at} · ${mode}`, async () => {
          const f = fakePlatform(initialText(sc));
          sc.setup(f);
          const p = f.platform as unknown as Platform;
          f.inject(at, mode);
          const run =
            sc.op === "save"
              ? saveMarketEnv(p, sc.previous(f) as MarketInstalled, version2, values)
              : installMarketMcp(p, entry2, version2, values, sc.previous(f));
          await expect(run).rejects.toThrow();
          // 失败后：手写服务器原样；安装要么没有、要么在界面上可修复（不会显示成健康的已安装）
          expect(servers(f.text()).mine).toEqual({ command: "npx" });
          f.inject(null, "fail");
          await retry(f, sc, values);
          // 稳定状态：记录确认、旧目录记录已清，mcp.json 条目与 env.json 都是这次的值
          const rec = f.installed.find((i) => i.name === "amap");
          expect(rec?.version).toBe("2.0.0");
          expect(rec?.configPending).toBeUndefined();
          expect(rec?.previousDirs).toBeUndefined();
          expect(servers(f.text()).amap).toEqual(v2Entry(values, sc.keep));
          expect(f.env.get("amap")).toEqual(values);
          // 再看一次：界面显示为已安装（不再提供修复），重复对账不改动
          const list = await f.platform.marketInstalledList();
          expect(reconcileCommands(f.text(), list)).toBeNull();
          const state = entryState(entry2, new Map(list.map((i) => [i.name, i])), null, {
            arch: "x64",
            missingServers: missingServers(f.text(), list),
          });
          expect(state.status).toBe("installed");
        });
      }
    }
  }

  it("同一条 missing 记录排队修复两次：第二次发现已修好，提示刷新，不覆盖、不卸载", async () => {
    const f = fakePlatform(docOf(v1Entry(DIR)));
    f.env.set("amap", { AMAP_KEY: "old" });
    const p = f.platform as unknown as Platform;
    const missing = inst({ version: "", sha256: "", broken: true, missing: true });
    const first = installMarketMcp(p, entry2, version2, values, missing);
    const second = installMarketMcp(p, entry2, version2, values, missing);
    await first;
    await expect(second).rejects.toThrow("刷新后重试");
    expect(f.platform.marketInstall).toHaveBeenCalledTimes(1);
    expect(f.platform.marketUninstall).not.toHaveBeenCalled();
    expect(servers(f.text()).amap).toEqual(v2Entry(values, { enabled: false }));
  });

  it("迁移后更新换了包、写 mcp.json 失败：旧目录随记录落盘，刷新后修复仍认得旧条目", async () => {
    const f = fakePlatform(docOf(v1Entry(OLD_DIR)));
    f.installed.push(inst({ sha256: v1sha, installedDir: OLD_DIR }));
    f.env.set("amap", { AMAP_KEY: "old" });
    const p = f.platform as unknown as Platform;
    f.inject("mcpConfigWrite:1", "fail");
    await expect(
      installMarketMcp(p, entry2, version2, values, { ...(f.installed[0] as MarketInstalled) }),
    ).rejects.toThrow();
    const [rec] = await f.platform.marketInstalledList();
    expect(rec?.previousDirs).toEqual([OLD_DIR]);
    expect(rec?.configPending).toBe(true);
    expect(installConflict(f.text(), "amap", rec ?? null)).toBeNull();
    // 修复同版本、文件完好：不重新下载
    await installMarketMcp(p, entry2, version2, null, rec ?? null);
    expect(f.platform.marketInstall).toHaveBeenCalledTimes(1);
    expect(servers(f.text()).amap).toEqual(v2Entry(values, { enabled: false }));
  });

  it("值存不进 env.json（单个值或整个文件超限）：由薄壳在换文件之前拒绝，已安装的版本与配置都不动", async () => {
    const f = fakePlatform(docOf(v1Entry(DIR)));
    f.installed.push(inst({ sha256: v1sha }));
    f.env.set("amap", { AMAP_KEY: "old" });
    const before = f.text();
    const big = { AMAP_KEY: "汉".repeat(11_000) };
    await expect(
      installMarketMcp(f.platform as unknown as Platform, entry2, version2, big, {
        ...(f.installed[0] as MarketInstalled),
      }),
    ).rejects.toThrow("过长");
    expect(f.platform.marketEnvCheck).toHaveBeenCalledWith("amap", big);
    expect(f.platform.marketInstall).not.toHaveBeenCalled();
    expect(f.text()).toBe(before);
    expect(f.env.get("amap")).toEqual({ AMAP_KEY: "old" });
    // 保存值同样先校验：不标记、不改
    const rec = { ...(f.installed[0] as MarketInstalled) };
    await expect(
      saveMarketEnv(f.platform as unknown as Platform, rec, version, big),
    ).rejects.toThrow("过长");
    expect(f.platform.marketConfigMark).not.toHaveBeenCalled();
  });

  it("只差保存值那一步的待写安装：修复只补写 env，保留用户自加的变量", async () => {
    const custom = { ...v2Entry({ AMAP_KEY: "old", MINE: "1" }, {}), enabled: false };
    const f = fakePlatform(docOf(custom));
    const rec = inst({ version: "2.0.0", sha256: "2".padEnd(64, "0") });
    f.installed.push(rec);
    f.env.set("amap", { AMAP_KEY: "old" });
    const p = f.platform as unknown as Platform;
    f.inject("mcpConfigWrite:1", "fail");
    await expect(saveMarketEnv(p, rec, version2, { AMAP_KEY: "new" })).rejects.toThrow();
    expect(f.installed[0]?.configPending).toBe(true);
    f.inject(null, "fail");
    const [now] = await f.platform.marketInstalledList();
    await installMarketMcp(p, entry2, version2, null, now ?? null);
    expect(f.platform.marketInstall).not.toHaveBeenCalled();
    expect(servers(f.text()).amap).toEqual({ ...custom, env: { AMAP_KEY: "new", MINE: "1" } });
  });

  it("卸载：排队期间被更新时提示刷新、不卸载新版本；目录已丢失时先清值再删条目，清值失败可再卸载", async () => {
    const f = fakePlatform(docOf(v2Entry({ AMAP_KEY: "k" }, {})));
    f.installed.push(inst({ version: "2.0.0", sha256: "2".padEnd(64, "0") }));
    const p = f.platform as unknown as Platform;
    await expect(uninstallMarketMcp(p, inst({ sha256: v1sha }))).rejects.toThrow("刷新后重试");
    expect(f.platform.marketUninstall).not.toHaveBeenCalled();

    const g = fakePlatform(docOf(v1Entry(DIR)));
    g.env.set("amap", { AMAP_KEY: "old" });
    const q = g.platform as unknown as Platform;
    const [missing] = await g.platform.marketInstalledList();
    expect(missing?.missing).toBe(true);
    g.inject("marketUninstall:1", "fail");
    await expect(uninstallMarketMcp(q, missing as MarketInstalled)).rejects.toThrow();
    // 条目还在，列表里仍是可卸载的 missing 记录
    const [still] = await g.platform.marketInstalledList();
    expect(still?.missing).toBe(true);
    g.inject(null, "fail");
    await uninstallMarketMcp(q, still as MarketInstalled);
    expect(servers(g.text()).amap).toBeUndefined();
    expect(g.env.has("amap")).toBe(false);
    expect(await g.platform.marketInstalledList()).toEqual([]);
  });

  it("保存值只改条目的 env：别处改过的 args 等启动字段与平台生成的变量原样保留", async () => {
    const custom = {
      ...v2Entry(
        { AMAP_KEY: "old", PRIMUS_PYTHON_PACKAGES: `${DIR}\\site-packages`, MINE: "1" },
        {},
      ),
      args: [`${DIR}\\index.mjs`, "--v2", "--user-flag"],
      timeout: 30,
    };
    const f = fakePlatform(docOf(custom));
    const rec = inst({ version: "2.0.0", sha256: "2".padEnd(64, "0") });
    f.installed.push(rec);
    await saveMarketEnv(f.platform as unknown as Platform, rec, version2, { AMAP_KEY: "new" });
    expect(servers(f.text()).amap).toEqual({
      ...custom,
      env: { PRIMUS_PYTHON_PACKAGES: `${DIR}\\site-packages`, MINE: "1", AMAP_KEY: "new" },
    });
    expect(f.installed[0]?.configPending).toBeUndefined();
    // 条目已不属于这个安装：不改、不标记
    expect(() => applyMarketEnv(docOf({ command: "npx" }), rec, template2, {})).toThrow();
    const g = fakePlatform(docOf({ command: "npx" }));
    g.installed.push(rec);
    await expect(
      saveMarketEnv(g.platform as unknown as Platform, rec, version2, { AMAP_KEY: "new" }),
    ).rejects.toThrow("刷新后重试");
    expect(g.platform.marketConfigMark).not.toHaveBeenCalled();
  });

  it("同版本卸载后重装：排队前发起的卸载按安装编号认出已不是同一个安装，提示刷新", async () => {
    const f = fakePlatform(docOf(v2Entry({ AMAP_KEY: "k" }, {})));
    f.installed.push(inst({ version: "2.0.0", installId: "install-new" }));
    await expect(
      uninstallMarketMcp(
        f.platform as unknown as Platform,
        inst({ version: "2.0.0", installId: "install-old" }),
      ),
    ).rejects.toThrow("刷新后重试");
    expect(f.platform.marketUninstall).not.toHaveBeenCalled();
  });

  it("共享的 ~/.agents/mcp.json 里有同名服务器、或写入后 mcp.json 超过 1 MiB：换文件之前拒绝", async () => {
    expect(sharedConflict(JSON.stringify({ mcpServers: { amap: {} } }), "amap")).toContain("共享");
    expect(sharedConflict("{", "amap")).toBeNull();
    const f = fakePlatform(docOf(null));
    const shared = JSON.stringify({ mcpServers: { amap: { command: "npx" } } });
    const read = f.platform.mcpConfigRead.getMockImplementation();
    f.platform.mcpConfigRead.mockImplementation(async () => ({
      ...(await (read as () => Promise<{ path: string; text: string; version: string }>)()),
      agents: { path: "~/.agents/mcp.json", text: shared },
    }));
    const p = f.platform as unknown as Platform;
    await expect(installMarketMcp(p, entry2, version2, values, null)).rejects.toThrow("共享");
    expect(f.platform.marketInstall).not.toHaveBeenCalled();
    const big = fakePlatform(
      JSON.stringify({
        mcpServers: { mine: { command: "npx", description: "x".repeat(1024 * 1024 - 200) } },
      }),
    );
    await expect(
      installMarketMcp(big.platform as unknown as Platform, entry2, version2, values, null),
    ).rejects.toThrow("1 MiB");
    expect(big.platform.marketInstall).not.toHaveBeenCalled();
  });

  it("对账在同名操作锁内按最新记录进行：列表快照之后被更新的条目不按旧快照改写", async () => {
    const f = fakePlatform(docOf({ ...v2Entry({ AMAP_KEY: "k" }, {}), command: "old-node.exe" }));
    f.installed.push(inst({ version: "2.0.0", installId: "install-new" }));
    const p = f.platform as unknown as Platform;
    // 快照里还是更新前的那次安装（运行时路径也不同）：跳过
    const snapshot = [inst({ version: "1.0.0", installId: "install-old", command: "python.exe" })];
    expect(await reconcileMarketMcp(p, snapshot)).toBe(false);
    expect(servers(f.text()).amap.command).toBe("old-node.exe");
    // 最新记录：改写 command
    expect(await reconcileMarketMcp(p, [...f.installed])).toBe(true);
    expect(servers(f.text()).amap.command).toBe(NODE);
  });

  it("中断的更新（v2 不再声明旧变量、启动参数不变）：修复按新模板重建 env，旧变量随之去掉", async () => {
    const dropTpl: MarketMcpTemplate = { ...template, env: { AMAP_KEY: { required: true } } };
    const dropV: MarketVersion = { ...version, version: "1.1.0", mcp: dropTpl };
    const dropEntry: MarketEntry = { ...entry, versions: [dropV, version] };
    const f = fakePlatform(docOf({ ...v1Entry(DIR), env: { AMAP_KEY: "k", REGION: "r" } }));
    f.installed.push(inst({ sha256: v1sha }));
    f.env.set("amap", { AMAP_KEY: "k", REGION: "r" });
    const p = f.platform as unknown as Platform;
    f.inject("mcpConfigWrite:1", "fail");
    await expect(
      installMarketMcp(
        p,
        dropEntry,
        dropV,
        { AMAP_KEY: "k" },
        { ...(f.installed[0] as MarketInstalled) },
      ),
    ).rejects.toThrow();
    f.inject(null, "fail");
    const [now] = await f.platform.marketInstalledList();
    expect(now?.configPending).toBe(true);
    expect(now?.configEnvOnly).toBeUndefined();
    await installMarketMcp(p, dropEntry, dropV, null, now ?? null);
    expect(servers(f.text()).amap.env).toEqual({ AMAP_KEY: "k" });
  });

  it("目录迁移对账时同步迁移 env.json 中指向旧目录的值，后续更新不会撤销迁移", async () => {
    const oldDir = "C:\\OldApp\\data\\users\\S-1\\mcp\\amap";
    const envTpl: MarketMcpTemplate = {
      ...template,
      env: {
        AMAP_KEY: { required: true },
        DATA_FILE: { required: false },
        EXTERNAL: { required: false },
      },
    };
    const envV1: MarketVersion = { ...version, mcp: envTpl };
    const envV2: MarketVersion = { ...version2, mcp: { ...envTpl, args: ["--v2"] } };
    const envEntry: MarketEntry = { ...entry, versions: [envV2, envV1] };
    const oldEntry = {
      command: "C:\\OldApp\\resources\\runtime\\node.exe",
      args: [`${oldDir}\\index.mjs`],
      cwd: oldDir,
      env: {
        AMAP_KEY: "secret-key",
        DATA_FILE: `${oldDir}\\data\\cache.db`,
        EXTERNAL: "D:\\MyData\\keep.db",
      },
    };
    const f = fakePlatform(docOf(oldEntry));
    f.installed.push(inst({ dir: DIR, installedDir: oldDir, command: NODE }));
    f.env.set("amap", {
      AMAP_KEY: "secret-key",
      DATA_FILE: `${oldDir}\\data\\cache.db`,
      EXTERNAL: "D:\\MyData\\keep.db",
    });
    const p = f.platform as unknown as Platform;
    expect(await reconcileMarketMcp(p, [...f.installed])).toBe(true);
    expect(f.env.get("amap")).toEqual({
      AMAP_KEY: "secret-key",
      DATA_FILE: `${DIR}\\data\\cache.db`,
      EXTERNAL: "D:\\MyData\\keep.db",
    });
    expect(servers(f.text()).amap.env).toEqual({
      AMAP_KEY: "secret-key",
      DATA_FILE: `${DIR}\\data\\cache.db`,
      EXTERNAL: "D:\\MyData\\keep.db",
    });
    // 幂等：再次对账不再改动
    expect(await reconcileMarketMcp(p, [...f.installed])).toBe(false);
    // 随后更新（values=null 沿用 env.json）：不会写回旧目录路径
    await installMarketMcp(p, envEntry, envV2, null, f.installed[0] ?? null);
    expect(servers(f.text()).amap.env).toEqual({
      AMAP_KEY: "secret-key",
      DATA_FILE: `${DIR}\\data\\cache.db`,
      EXTERNAL: "D:\\MyData\\keep.db",
    });
  });

  it("接近 1 MiB 的 mcp.json 修复 configEnvOnly 时按 applyMarketEnv 预检，不因占位命令误拒", async () => {
    const baseEntry = v1Entry(DIR);
    // 构造一个已接近 1 MiB、仅剩约 80 字节余量的 mcp.json（不够塞进 260 字符占位 command，但等长 env 替换可写入）
    const base = `${JSON.stringify({ mcpServers: { amap: baseEntry, pad: { command: "npx", description: "" } } }, null, 2)}\n`;
    const padLen = 1024 * 1024 - new TextEncoder().encode(base).length - 80;
    const nearLimit = `${JSON.stringify(
      { mcpServers: { amap: baseEntry, pad: { command: "npx", description: "x".repeat(padLen) } } },
      null,
      2,
    )}\n`;
    const f = fakePlatform(nearLimit);
    const pendingRec = inst({
      version: "1.0.0",
      sha256: v1sha,
      configPending: true,
      configEnvOnly: true,
    });
    f.installed.push(pendingRec);
    f.env.set("amap", { AMAP_KEY: "2" });
    const p = f.platform as unknown as Platform;
    await installMarketMcp(p, entry, version, null, pendingRec);
    expect(servers(f.text()).amap.env).toEqual({ AMAP_KEY: "2" });
    expect(f.installed[0]?.configPending).toBeUndefined();
  });

  it("rebaseEnvValues 规范化路径并保留越界、共享前缀与相对路径", () => {
    const oldDir = "C:\\OldApp\\mcp\\amap";
    const newDir = "C:\\NewApp\\mcp\\amap";
    const saved = {
      INSIDE: "C:\\OldApp\\mcp\\amap\\a\\..\\data\\cache.db",
      ESCAPE: "C:\\OldApp\\mcp\\amap\\..\\shared\\cache.db",
      SIBLING: "C:\\OldApp\\mcp\\amap2\\cache.db",
      REL: "data\\cache.db",
      SECRET: "sk-plain",
    };
    expect(rebaseEnvValues(saved, [oldDir], newDir)).toEqual({
      INSIDE: "C:\\NewApp\\mcp\\amap\\data\\cache.db",
      ESCAPE: "C:\\OldApp\\mcp\\amap\\..\\shared\\cache.db",
      SIBLING: "C:\\OldApp\\mcp\\amap2\\cache.db",
      REL: "data\\cache.db",
      SECRET: "sk-plain",
    });
    // 只有越界路径时不改动
    expect(
      rebaseEnvValues({ ESCAPE: "C:\\OldApp\\mcp\\amap\\..\\shared\\x" }, [oldDir], newDir),
    ).toBeNull();
  });

  it("args[0] 已指向新目录时，对账仍迁移 mcp.json 中指向旧目录的环境值且保留用户独立修改", async () => {
    const oldDir = "C:\\OldApp\\data\\users\\S-1\\mcp\\amap";
    const entryAlreadyNewArgs = {
      command: NODE,
      args: [`${DIR}\\index.mjs`],
      cwd: DIR,
      env: {
        AMAP_KEY: "user-edited-in-mcp-json",
        DATA_FILE: `${oldDir}\\data\\cache.db`,
        ESCAPE: `${oldDir}\\..\\shared\\keep.db`,
      },
    };
    const f = fakePlatform(docOf(entryAlreadyNewArgs));
    f.installed.push(inst({ dir: DIR, installedDir: oldDir, command: NODE }));
    f.env.set("amap", {
      AMAP_KEY: "saved-key",
      DATA_FILE: `${oldDir}\\data\\cache.db`,
    });
    const p = f.platform as unknown as Platform;
    expect(await reconcileMarketMcp(p, [...f.installed])).toBe(true);
    expect(f.env.get("amap")).toEqual({
      AMAP_KEY: "saved-key",
      DATA_FILE: `${DIR}\\data\\cache.db`,
    });
    expect(servers(f.text()).amap.env).toEqual({
      AMAP_KEY: "user-edited-in-mcp-json",
      DATA_FILE: `${DIR}\\data\\cache.db`,
      ESCAPE: `${oldDir}\\..\\shared\\keep.db`,
    });
  });

  it("单个条目的环境迁移失败时，继续对账其余条目且最后仍上报错误", async () => {
    const oldDir = "C:\\OldApp\\data\\users\\S-1\\mcp\\amap";
    const otherDir = "C:\\Primus\\data\\users\\S-1\\mcp\\other";
    const doc = JSON.stringify({
      mcpServers: {
        amap: {
          command: "C:\\OldApp\\resources\\runtime\\node.exe",
          args: [`${oldDir}\\index.mjs`],
          cwd: oldDir,
        },
        other: {
          command: "C:\\OldApp\\resources\\runtime\\node.exe",
          args: [`${otherDir}\\index.mjs`],
          cwd: otherDir,
        },
      },
    });
    const f = fakePlatform(doc);
    f.installed.push(
      inst({ name: "amap", server: "amap", dir: DIR, installedDir: oldDir, command: NODE }),
      inst({
        name: "other",
        server: "other",
        dir: otherDir,
        installedDir: otherDir,
        command: NODE,
      }),
    );
    f.platform.marketEnvGet.mockImplementation(async (name: string) => {
      if (name === "amap") throw new Error("corrupt env.json");
      return f.env.get(name) ?? {};
    });
    const p = f.platform as unknown as Platform;
    await expect(reconcileMarketMcp(p, [...f.installed])).rejects.toThrow("corrupt env.json");
    // 第二个条目仍完成运行时路径修正，第一个条目也没被当作空值写入 env.json
    expect(servers(f.text()).other.command).toBe(NODE);
    expect(servers(f.text()).amap.command).toBe(NODE);
    expect(f.platform.marketEnvSet).not.toHaveBeenCalled();
  });

  it("接近 1 MiB 的 mcp.json 常规同运行时更新时按实际路径预检，不因 260 字符占位命令误拒", async () => {
    const baseEntry = v1Entry(DIR);
    const base = `${JSON.stringify({ mcpServers: { amap: baseEntry, pad: { command: "npx", description: "" } } }, null, 2)}\n`;
    // 仅留 100 字节余量：装得下 v2（增加 "--v2" 参数），但装不下 260 字符占位 command
    const padLen = 1024 * 1024 - new TextEncoder().encode(base).length - 100;
    const nearLimit = `${JSON.stringify(
      { mcpServers: { amap: baseEntry, pad: { command: "npx", description: "x".repeat(padLen) } } },
      null,
      2,
    )}\n`;
    const f = fakePlatform(nearLimit);
    const rec = inst({ version: "1.0.0", sha256: v1sha, runtime: "node", command: NODE });
    f.installed.push(rec);
    f.env.set("amap", { AMAP_KEY: "1" });
    const p = f.platform as unknown as Platform;
    await installMarketMcp(p, entry2, version2, null, rec);
    expect(servers(f.text()).amap.args).toEqual([`${DIR}\\index.mjs`, "--v2"]);
  });

  it("应用迁移后未先对账直接更新：先迁移已保存的环境路径，两处配置均指向新目录", async () => {
    const oldDir = "C:\\OldApp\\data\\users\\S-1\\mcp\\amap";
    const envTpl: MarketMcpTemplate = {
      ...template,
      env: {
        AMAP_KEY: { required: true },
        DATA_FILE: { required: false },
        EXTERNAL: { required: false },
      },
    };
    const envV1: MarketVersion = { ...version, mcp: envTpl };
    const envV2: MarketVersion = { ...version2, mcp: { ...envTpl, args: ["--v2"] } };
    const envEntry: MarketEntry = { ...entry, versions: [envV2, envV1] };
    const oldEntry = {
      command: "C:\\OldApp\\resources\\runtime\\node.exe",
      args: [`${oldDir}\\index.mjs`],
      cwd: oldDir,
      env: {
        AMAP_KEY: "secret-key",
        DATA_FILE: `${oldDir}\\data\\cache.db`,
        EXTERNAL: "D:\\MyData\\keep.db",
      },
    };
    const f = fakePlatform(docOf(oldEntry));
    const rec = inst({ dir: DIR, installedDir: oldDir, command: NODE });
    f.installed.push(rec);
    f.env.set("amap", {
      AMAP_KEY: "secret-key",
      DATA_FILE: `${oldDir}\\data\\cache.db`,
      EXTERNAL: "D:\\MyData\\keep.db",
    });
    const p = f.platform as unknown as Platform;
    // 未调用 reconcileMarketMcp 直接更新
    await installMarketMcp(p, envEntry, envV2, null, rec);
    expect(f.env.get("amap")).toEqual({
      AMAP_KEY: "secret-key",
      DATA_FILE: `${DIR}\\data\\cache.db`,
      EXTERNAL: "D:\\MyData\\keep.db",
    });
    expect(servers(f.text()).amap.env).toEqual({
      AMAP_KEY: "secret-key",
      DATA_FILE: `${DIR}\\data\\cache.db`,
      EXTERNAL: "D:\\MyData\\keep.db",
    });
  });

  it("saveMarketEnv 合并后超过 1 MiB 时在标记 configPending 与写 env.json 前拒绝", async () => {
    const baseEntry = v1Entry(DIR);
    const base = `${JSON.stringify({ mcpServers: { amap: baseEntry, pad: { command: "npx", description: "" } } }, null, 2)}\n`;
    const padLen = 1024 * 1024 - new TextEncoder().encode(base).length - 50;
    const nearLimit = `${JSON.stringify(
      { mcpServers: { amap: baseEntry, pad: { command: "npx", description: "x".repeat(padLen) } } },
      null,
      2,
    )}\n`;
    const f = fakePlatform(nearLimit);
    const rec = inst({ version: "1.0.0", sha256: v1sha });
    f.installed.push(rec);
    f.env.set("amap", { AMAP_KEY: "1" });
    await expect(
      saveMarketEnv(f.platform as unknown as Platform, rec, version, {
        AMAP_KEY: "k".repeat(200),
      }),
    ).rejects.toThrow("1 MiB");
    expect(f.platform.marketConfigMark).not.toHaveBeenCalled();
    expect(f.platform.marketEnvSet).not.toHaveBeenCalled();
    expect(f.env.get("amap")).toEqual({ AMAP_KEY: "1" });
  });
});
