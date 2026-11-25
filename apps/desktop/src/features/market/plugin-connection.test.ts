import type { MarketMcpTemplate, MarketVersion } from "@primus/protocol";
import { describe, expect, it, vi } from "vitest";
import { MCP_CONFLICT, PlatformError } from "@/lib/platform";
import { createMockPlatform } from "@/lib/platform/mock";
import { createMockMarket, MOCK_MARKET_INDEX } from "@/lib/platform/mock/market";
import { strings } from "@/lib/strings";
import {
  connectPlugin,
  disconnectPlugin,
  installPlugin,
  readPluginConnection,
  setPluginEnabled,
  uninstallPlugin,
} from "./plugin-connection";

const t = strings.settings.market.plugin;
const name = "service-plugin";
const url = "https://service.example/mcp";
const oauth: MarketMcpTemplate = { transport: "http", url, auth: "oauth" };
const apiKey: MarketMcpTemplate = {
  ...oauth,
  auth: "apiKey",
  headers: { Authorization: { required: true, secret: true } },
};
function version(mcp: MarketMcpTemplate, v = "1.0.0"): MarketVersion {
  return {
    version: v,
    publishTimestamp: 1,
    mcp,
    package: { file: `service-${v}.zip`, size: 5, sha256: "a".repeat(64) },
  };
}
async function setup(mcp = oauth, update?: MarketVersion) {
  const first = version(mcp);
  const index = {
    ...MOCK_MARKET_INDEX,
    entries: [
      {
        name,
        kind: "plugin" as const,
        metadata: { labels: [] },
        title: { zh: "服务" },
        versions: update ? [update, first] : [first],
      },
    ],
  };
  const p = { ...createMockPlatform(), ...createMockMarket({ index }) };
  const inst = await installPlugin(p, name, first, null);
  const file = async () => JSON.parse((await p.mcpConfigRead()).text ?? "{}");
  const put = async (entry: object) => {
    const { text, version } = await p.mcpConfigRead();
    const doc = JSON.parse(text ?? "{}");
    doc.mcpServers = { ...doc.mcpServers, [name]: entry };
    await p.mcpConfigWrite(JSON.stringify(doc), version);
  };
  return { p, inst, file, put };
}

describe("市场插件的远程连接", () => {
  it("安装不登录；OAuth 在配置存在时登录、登出，停用清连接，入口与其他服务器保留", async () => {
    const { p, inst, file } = await setup();
    const before = await file();
    expect(before.mcpServers[name]).toBeUndefined();
    const login = vi.spyOn(p, "mcpLogin");
    const logout = vi.spyOn(p, "mcpLogout").mockImplementation(async () => {
      expect((await file()).mcpServers[name]).toMatchObject({
        url,
        primusMarketPlugin: inst.connector?.owner,
      });
      return { code: 0, timedOut: false, stdout: "", stderr: "" };
    });
    await connectPlugin(p, inst, {});
    expect(login).toHaveBeenCalledWith(name);
    expect((await readPluginConnection(p, inst)).configured).toBe(true);
    const disabled = await setPluginEnabled(p, inst, false);
    expect(logout).toHaveBeenCalledWith(name);
    expect(await file()).toEqual(before);
    expect(disabled.enabled).toBe(false);
    await expect(connectPlugin(p, disabled, {})).rejects.toThrow(t.changed);
    await uninstallPlugin(p, disabled);
    expect(logout).toHaveBeenCalledTimes(1);
  });

  it("验证 API Key；拒绝缺值或多行值，仅保存已声明的字面值，断开彻底清除", async () => {
    const { p, inst, file } = await setup(apiKey);
    const login = vi.spyOn(p, "mcpLogin");
    const list = vi.spyOn(p, "mcpList");
    for (const bad of ["", "two\nlines"])
      await expect(connectPlugin(p, inst, { Authorization: bad })).rejects.toThrow(
        t.invalidHeaders,
      );
    expect((await file()).mcpServers[name]).toBeUndefined();
    const values = { Authorization: "!fixture-$-only" };
    await connectPlugin(p, inst, { ...values, Extra: "unused" });
    expect(login).not.toHaveBeenCalled();
    expect(list).toHaveBeenCalledOnce();
    expect((await file()).mcpServers[name].headers).toEqual({ Authorization: "$!fixture-$$-only" });
    expect(await p.marketEnvGet(name)).toEqual(values);
    expect(await readPluginConnection(p, inst)).toMatchObject({ configured: true, values });
    await disconnectPlugin(p, inst);
    expect((await file()).mcpServers[name]).toBeUndefined();
    expect(await p.marketEnvGet(name)).toEqual({});
  });

  it("登录取消不报已连接，不回显 CLI 输出；登出失败不得删除配置或卸载，可以重试", async () => {
    const { p, inst, file } = await setup();
    const failure = {
      code: 1,
      timedOut: true,
      stdout: "sample-only",
      stderr: "private diagnostics",
    };
    vi.spyOn(p, "mcpLogin").mockResolvedValueOnce(failure);
    await expect(connectPlugin(p, inst, {})).rejects.toThrow(t.connectFailed);
    expect((await file()).mcpServers[name]).toBeTruthy();
    vi.spyOn(p, "mcpLogout").mockResolvedValueOnce(failure);
    await expect(uninstallPlugin(p, inst)).rejects.toThrow(t.logoutFailed);
    expect(await p.marketInstalledList()).toHaveLength(1);
    expect((await file()).mcpServers[name]).toBeTruthy();
    await uninstallPlugin(p, inst);
    expect(await p.marketInstalledList()).toEqual([]);
    expect((await file()).mcpServers[name]).toBeUndefined();
  });

  it("同名同 URL 的手写条目、手改目标的旧登记和共享命名冲突均不认领", async () => {
    const { p, inst, file, put } = await setup();
    const login = vi.spyOn(p, "mcpLogin");
    const logout = vi.spyOn(p, "mcpLogout");
    const read = p.mcpConfigRead;
    const shared = vi.spyOn(p, "mcpConfigRead").mockImplementation(async () => ({
      ...(await read()),
      agents: {
        path: "shared",
        text: JSON.stringify({ mcpServers: { service_plugin: { url } } }),
        error: null,
      },
    }));
    await expect(connectPlugin(p, inst, {})).rejects.toThrow(t.foreign);
    shared.mockRestore();
    for (const foreign of [
      { url },
      { url: `${url}/other`, primusMarketPlugin: inst.connector?.owner },
    ]) {
      await put(foreign);
      await expect(connectPlugin(p, inst, {})).rejects.toThrow(t.foreign);
      await disconnectPlugin(p, inst);
      expect((await file()).mcpServers[name]).toEqual(foreign);
    }
    await uninstallPlugin(p, inst);
    expect((await file()).mcpServers[name]).toBeTruthy();
    expect(login).not.toHaveBeenCalled();
    expect(logout).not.toHaveBeenCalled();
  });

  it("写冲突后重新核对：期间出现的手写条目不被覆盖，凭据也不写入", async () => {
    const { p, inst, file } = await setup(apiKey);
    const write = p.mcpConfigWrite;
    const before = await p.mcpConfigRead();
    const doc = JSON.parse(before.text ?? "{}");
    doc.mcpServers[name] = { url };
    vi.spyOn(p, "mcpConfigWrite").mockImplementationOnce(async () => {
      await write(JSON.stringify(doc), before.version);
      throw new PlatformError("changed", MCP_CONFLICT);
    });
    await expect(connectPlugin(p, inst, { Authorization: "fixture" })).rejects.toThrow(t.foreign);
    expect((await file()).mcpServers[name]).toEqual({ url });
    expect(await p.marketEnvGet(name)).toEqual({});
  });

  it("不使用旧端点的凭据更新；连接契约未改时保留连接，拒绝旧界面对新版本的操作", async () => {
    for (const change of [false, true]) {
      const v2 = version({ ...apiKey, url: change ? "https://second.example/mcp" : url }, "2.0.0");
      const { p, inst, file } = await setup(apiKey, v2);
      await connectPlugin(p, inst, { Authorization: "fixture" });
      if (change) {
        const install = vi.spyOn(p, "marketInstall");
        await expect(installPlugin(p, name, v2, inst)).rejects.toThrow(t.disconnectFirst);
        expect(install).not.toHaveBeenCalled();
        expect((await file()).mcpServers[name].url).toBe(url);
        // 用户手动删掉登记后直接更新：旧端点的 API Key 备份也必须清掉。
        const current = await p.mcpConfigRead();
        const doc = JSON.parse(current.text ?? "{}");
        delete doc.mcpServers[name];
        await p.mcpConfigWrite(JSON.stringify(doc), current.version);
        expect(await p.marketEnvGet(name)).toEqual({ Authorization: "fixture" });
      }
      const next = await installPlugin(p, name, v2, inst);
      expect((await readPluginConnection(p, next)).configured).toBe(!change);
      expect(next.connector?.owner === inst.connector?.owner).toBe(!change);
      expect(await p.marketEnvGet(name)).toEqual(change ? {} : { Authorization: "fixture" });
      await expect(uninstallPlugin(p, inst)).rejects.toThrow(t.changed);
    }
  });

  it("保存备份失败仍可重试或断开；服务未验证成功时不采信配置存在", async () => {
    const { p, inst, file } = await setup(apiKey);
    vi.spyOn(p, "marketEnvSet").mockRejectedValueOnce(new Error("private diagnostics"));
    const list = vi.spyOn(p, "mcpList");
    const values = { Authorization: "fixture" };
    await expect(connectPlugin(p, inst, values)).rejects.toThrow(t.valuesFailed);
    expect(list).not.toHaveBeenCalled();
    expect((await readPluginConnection(p, inst)).values).toEqual(values);
    list.mockRejectedValueOnce(new Error("private diagnostics"));
    await expect(connectPlugin(p, inst, values)).rejects.toThrow(t.connectFailed);
    await disconnectPlugin(p, inst);
    expect((await file()).mcpServers[name]).toBeUndefined();
    expect(await p.marketEnvGet(name)).toEqual({});
  });

  it("插件名称仅大小写不同时仍执行连接契约检查并拒绝创建重复安装", async () => {
    const installedName = "Service-Plugin";
    const indexName = "service-plugin";
    const v1 = version(apiKey, "1.0.0");
    const v2 = version({ ...apiKey, url: "https://second.example/mcp" }, "2.0.0");
    const index = {
      ...MOCK_MARKET_INDEX,
      entries: [
        {
          name: installedName,
          kind: "plugin" as const,
          metadata: { labels: [] },
          title: { zh: "服务" },
          versions: [v1],
        },
        {
          name: indexName,
          kind: "plugin" as const,
          metadata: { labels: [] },
          title: { zh: "服务" },
          versions: [v2],
        },
      ],
    };
    const p = { ...createMockPlatform(), ...createMockMarket({ index }) };
    const inst = await installPlugin(p, installedName, v1, null);
    await connectPlugin(p, inst, { Authorization: "fixture" });

    const installSpy = vi.spyOn(p, "marketInstall");
    await expect(installPlugin(p, indexName, v2, null)).rejects.toThrow(t.changed);
    await expect(installPlugin(p, indexName, v2, inst)).rejects.toThrow(t.disconnectFirst);
    expect(installSpy).not.toHaveBeenCalled();

    await disconnectPlugin(p, inst);
    await expect(installPlugin(p, indexName, v2, inst)).rejects.toThrow(installedName);
    expect((await p.marketInstalledList()).map((item) => item.name)).toEqual([installedName]);
  });
});
