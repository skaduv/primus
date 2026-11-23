import type { MarketEntry, MarketMcpTemplate, MarketVersion } from "@primus/protocol";
import { describe, expect, it, vi } from "vitest";
import { type MarketInstalled, MCP_CONFLICT, type Platform, PlatformError } from "@/lib/platform";
import {
  applyMarketServer,
  archOf,
  envValues,
  installConflict,
  installMarketMcp,
  isMarketServer,
  marketRecords,
  missingServers,
  reconcileCommands,
  removeMarketServer,
  saveMarketEnv,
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
    expect([...missingServers("{", [inst()])]).toEqual([]);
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
    // 薄壳换包后返回的新记录只记当前目录
    fake.platform.marketInstall.mockResolvedValueOnce(inst({ installedDir: DIR }));
    await installMarketMcp(fake.platform as unknown as Platform, entry, version, null, moved());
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

/** 内存里的 mcp.json，带版本冲突检查；`conflictOnce` 时第一次写入以冲突拒绝 */
function fakePlatform(initial: string | null, opts: { conflictOnce?: boolean } = {}) {
  let text = initial;
  let version = 0;
  let conflict = opts.conflictOnce ?? false;
  const installed: MarketInstalled[] = [];
  const env = new Map<string, Record<string, string>>();
  const platform = {
    mcpConfigRead: vi.fn(async () => ({ path: "mcp.json", text, version: String(version) })),
    mcpConfigWrite: vi.fn(async (next: string, v: string) => {
      if (conflict || v !== String(version)) {
        conflict = false;
        version++;
        throw new PlatformError("mcp.json 已在别处被修改", MCP_CONFLICT);
      }
      text = next;
      version++;
      return String(version);
    }),
    marketInstall: vi.fn(async () => {
      const i = inst();
      installed.push(i);
      return i;
    }),
    marketUninstall: vi.fn(async () => {
      installed.length = 0;
      env.delete("amap");
    }),
    marketInstalledList: vi.fn(async () => [...installed]),
    marketEnvGet: vi.fn(async (name: string) => ({ ...(env.get(name) ?? {}) })),
    marketEnvSet: vi.fn(async (name: string, values: Record<string, string>) => {
      if (Object.keys(values).length) env.set(name, values);
      else env.delete(name);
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
  return { platform, text: () => text, installed, env };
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
    // 更新失败不卸载（停在已装的文件上，由用户重试）
    const again = fakePlatform(null);
    again.platform.mcpConfigWrite.mockRejectedValue(new Error("磁盘已满"));
    await expect(
      installMarketMcp(
        again.platform as unknown as Platform,
        entry,
        version,
        { AMAP_KEY: "k" },
        inst(),
      ),
    ).rejects.toThrow();
    expect(again.platform.marketUninstall).not.toHaveBeenCalled();
  });

  it("卸载：先删 mcp.json 条目，再删目录与 env.json", async () => {
    const own = applyMarketServer(
      JSON.stringify({ mcpServers: { mine: { command: "npx" } } }),
      inst(),
      template,
      { AMAP_KEY: "k" },
    );
    const fake = fakePlatform(own);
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
    gone.platform.marketUninstall.mockRejectedValueOnce(new Error("env.json 内容无效"));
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

  it("保存值或更新时写 mcp.json 失败：env.json 放回原来的值", async () => {
    const own = applyMarketServer(null, inst(), template, { AMAP_KEY: "old" });
    const fake = fakePlatform(own);
    fake.installed.push(inst());
    fake.env.set("amap", { AMAP_KEY: "old" });
    fake.platform.mcpConfigWrite.mockRejectedValue(new Error("磁盘已满"));
    await expect(
      saveMarketEnv(fake.platform as unknown as Platform, inst(), version, { AMAP_KEY: "new" }),
    ).rejects.toThrow("磁盘已满");
    expect(fake.env.get("amap")).toEqual({ AMAP_KEY: "old" });
    await expect(
      installMarketMcp(
        fake.platform as unknown as Platform,
        entry,
        version,
        { AMAP_KEY: "new" },
        inst(),
      ),
    ).rejects.toThrow("磁盘已满");
    expect(fake.env.get("amap")).toEqual({ AMAP_KEY: "old" });
  });

  it("修复丢失的目录时写 mcp.json 失败：回滚卸载后放回原来保存的值", async () => {
    const fake = fakePlatform(null);
    fake.env.set("amap", { AMAP_KEY: "old" });
    fake.platform.mcpConfigWrite.mockRejectedValue(new Error("磁盘已满"));
    await expect(
      installMarketMcp(
        fake.platform as unknown as Platform,
        entry,
        version,
        { AMAP_KEY: "new" },
        inst({ missing: true, broken: true }),
      ),
    ).rejects.toThrow("磁盘已满");
    expect(fake.platform.marketUninstall).toHaveBeenCalled();
    expect(fake.env.get("amap")).toEqual({ AMAP_KEY: "old" });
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
