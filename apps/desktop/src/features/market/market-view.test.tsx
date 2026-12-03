import type { MarketEntry, MarketKind } from "@primus/protocol";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Platform, setPlatformForTesting } from "@/lib/platform";
import { createMockPlatform } from "@/lib/platform/mock";
import { createMockMarket, MOCK_MARKET_INDEX, MOCK_NODE_EXE } from "@/lib/platform/mock/market";
import { strings } from "@/lib/strings";
import { CapabilitySettings, tabFromSearch } from "../settings/capability-settings";
import { createTestMarket, MARKET_TEST_MCP_INDEX } from "./market-test-fixtures";
import { MarketView } from "./market-view";

const t = strings.settings.market;
const tabs = strings.settings.capabilityExtras.tabs;
const plugin: MarketEntry = {
  name: "sample-plugin",
  kind: "plugin",
  title: { zh: "示例插件" },
  metadata: { labels: [] },
  versions: [
    {
      version: "1.0.0",
      publishTimestamp: 1,
      package: { file: "plugin-sample-plugin-1.0.0.zip", size: 10, sha256: "a".repeat(64) },
    },
  ],
};

function setupMarket(kind: MarketKind, patch: Partial<Platform> = {}) {
  const platform = { ...createMockPlatform(), ...patch };
  setPlatformForTesting(platform);
  render(<MarketView kind={kind} />);
  return platform;
}

const card = async (name: string) => {
  const open = await screen.findByRole("button", { name: `查看 ${name} 的详情` });
  const li = open.closest("li");
  if (!li) throw new Error(name);
  return within(li);
};

const installedList = () => screen.findByRole("list", { name: t.installedTitle });
const marketList = () => screen.findByRole("list", { name: t.marketTitle });

/** 点击右上角搜索图标按钮展开搜索框 */
const openSearchBox = () => {
  const existing = screen.queryByRole("searchbox", { name: t.searchLabel });
  if (existing) return existing as HTMLInputElement;
  fireEvent.click(screen.getByRole("button", { name: t.searchLabel }));
  return screen.getByRole("searchbox", { name: t.searchLabel }) as HTMLInputElement;
};

describe("设置·能力中心·Skills 市场（ADR 0024）", () => {
  const setup = (patch?: Partial<Platform>, offline = false) =>
    setupMarket("skill", { ...createTestMarket({ offline }), ...patch });

  afterEach(() => {
    setPlatformForTesting(undefined);
    window.history.replaceState(null, "", "/");
  });

  it("每个技能只展示一次，不分精选与全部，也不显示其他类别；未安装时上方提示空", async () => {
    setup();
    const weekly = await card("周报撰写");
    expect(weekly.getByRole("button", { name: "安装 周报撰写" })).toBeTruthy();
    expect(screen.getByText(t.installedEmpty.skill)).toBeTruthy();
    expect(screen.queryByText("精选")).toBeNull();
    expect(screen.queryByText("全部能力")).toBeNull();
    expect(screen.queryByRole("button", { name: "查看 日期时间 的详情" })).toBeNull();
    // 浏览器预览没有真实版本号，兼容性只看范围是否合法（不兼容状态见 market-logic.test.ts）
    expect(
      (await card("未来的技能")).getByRole("button", { name: "安装 未来的技能" }),
    ).toBeTruthy();
  });

  it("搜索按钮默认收起在右上角，点击展开后同时筛选已安装与市场，支持 Escape 收起", async () => {
    setup();
    await card("周报撰写");
    // 默认收起：找不到 searchbox，只有搜索图标按钮
    expect(screen.queryByRole("searchbox")).toBeNull();
    const trigger = screen.getByRole("button", { name: t.searchLabel });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    const search = openSearchBox();
    expect(document.activeElement).toBe(search);

    fireEvent.change(search, { target: { value: "会议记要" } });
    expect(screen.getByText(/找到 \d+ 个/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "查看 会议纪要 的详情" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "查看 提交信息 的详情" })).toBeNull();
    fireEvent.change(search, { target: { value: "datetime" } });
    expect(screen.getByText(t.empty)).toBeTruthy();

    // 按 Escape 清空并收起为搜索按钮
    fireEvent.keyDown(search, { key: "Escape" });
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(screen.getByRole("button", { name: t.searchLabel })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "写作" }));
    expect(screen.getByRole("button", { name: "查看 中文校对与润色 的详情" })).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /的详情/ })).toHaveLength(1);
  });

  it("安装后移入上方已安装列表且市场中不再重复出现，卸载后回到下方市场；README 不渲染原始 HTML", async () => {
    const platform = setup();
    const install = vi.spyOn(platform, "marketInstall");
    const weekly = await card("周报撰写");
    fireEvent.click(weekly.getByRole("button", { name: "安装 周报撰写" }));
    await waitFor(() => expect(install).toHaveBeenCalledWith("skill", "weekly-report", "1.1.0"));
    expect(await screen.findByText(/已安装“周报撰写” v1\.1\.0/)).toBeTruthy();

    // 已安装列表中有周报撰写，市场网格中不再重复展示
    const instUl = await installedList();
    const mktUl = await marketList();
    expect(within(instUl).getByRole("button", { name: "查看 周报撰写 的详情" })).toBeTruthy();
    expect(within(mktUl).queryByRole("button", { name: "查看 周报撰写 的详情" })).toBeNull();

    const openDetail = within(instUl).getByRole("button", { name: "查看 周报撰写 的详情" });
    fireEvent.click(openDetail);
    const dialog = within(await screen.findByRole("dialog"));
    await dialog.findByRole("heading", { name: "周报撰写", level: 1 });
    expect(document.querySelector("[role=dialog] script")).toBeNull();
    expect(dialog.getByText(/<script>alert\(1\)<\/script>/)).toBeTruthy();
    fireEvent.click(dialog.getByRole("button", { name: t.uninstall }));
    const confirm = within(await screen.findByRole("dialog"));
    fireEvent.click(confirm.getByRole("button", { name: t.uninstallConfirmAction }));
    expect(await screen.findByText(/已卸载“周报撰写”/)).toBeTruthy();

    // 卸载后回到下方市场
    expect(
      within(await marketList()).getByRole("button", { name: "查看 周报撰写 的详情" }),
    ).toBeTruthy();
    expect(screen.queryByRole("list", { name: t.installedTitle })).toBeNull();
  });

  it("安装包校验失败时提示并且不显示为已安装", async () => {
    setup();
    const bad = await card("校验失败示例");
    fireEvent.click(bad.getByRole("button", { name: "安装 校验失败示例" }));
    expect(await screen.findByText(t.integrity)).toBeTruthy();
    expect(
      (await card("校验失败示例")).getByRole("button", { name: "安装 校验失败示例" }),
    ).toBeTruthy();
  });

  it("断网：没有缓存时报错可重试，但已安装技能仍显示在上方；重试后显示缓存与提示", async () => {
    setup(
      {
        ...createTestMarket({
          offline: true,
          installed: [
            {
              kind: "skill",
              name: "weekly-report",
              version: "1.1.0",
              sha256: "a".repeat(64),
              installedAt: 1,
              source: "official",
              dir: "skills/weekly-report",
              broken: false,
            },
          ],
        }),
      },
      true,
    );
    expect(await screen.findByRole("alert")).toBeTruthy();
    // 离线时上方已安装列表依然可用
    expect(within(await installedList()).getByText("weekly-report")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: t.retry }));
    expect(await screen.findByText(/无法连接市场，正在显示 .* 的缓存/)).toBeTruthy();
    expect(within(await installedList()).getByText("周报撰写")).toBeTruthy();
    expect(within(await marketList()).getByText("会议纪要")).toBeTruthy();
  });

  it("索引格式不对时报错", async () => {
    setup({
      marketIndexFetch: async () => ({
        text: "<html>",
        fromCache: false,
        fetchedAt: 1,
        error: null,
      }),
    });
    expect((await screen.findByRole("alert")).textContent).toContain("市场索引无法读取");
  });

  it("市场条目全部安装后，下方提示均已安装而非暂无上架", async () => {
    const singleIndex = {
      ...MOCK_MARKET_INDEX,
      entries: MOCK_MARKET_INDEX.entries.slice(0, 1),
    };
    setup(createMockMarket({ index: singleIndex }));
    const docx = await card("Word 文档");
    fireEvent.click(docx.getByRole("button", { name: "安装 Word 文档" }));
    expect(await screen.findByText(t.allInstalled.skill)).toBeTruthy();
    expect(screen.queryByText(t.emptyMarkets.skill)).toBeNull();
  });

  it("已安装超过 4 项时默认折叠并在搜索时展开命中项；市场排序使用液态玻璃下拉框", async () => {
    const installed = [
      "weekly-report",
      "meeting-minutes",
      "zh-proofread",
      "commit-message",
      "future-skill",
    ].map((name) => ({
      kind: "skill" as const,
      name,
      version: "1.0.0",
      sha256: "a".repeat(64),
      installedAt: 1,
      source: "official",
      dir: `skills/${name}`,
      broken: false,
    }));
    setup(createTestMarket({ installed }));
    const instUl = await installedList();
    expect(within(instUl).getAllByRole("listitem")).toHaveLength(4);

    // 点击“展开全部（共 5 项）”展示全部 5 项，再点击“收起”回到 4 项
    const expandBtn = screen.getByRole("button", { name: "展开全部（共 5 项）" });
    fireEvent.click(expandBtn);
    expect(within(await installedList()).getAllByRole("listitem")).toHaveLength(5);
    fireEvent.click(screen.getByRole("button", { name: t.collapseInstalled }));
    expect(within(await installedList()).getAllByRole("listitem")).toHaveLength(4);

    // 搜索时可命中原本折叠的第 5 项
    const search = openSearchBox();
    fireEvent.change(search, { target: { value: "未来的技能" } });
    expect(within(await installedList()).getByText("未来的技能")).toBeTruthy();
    fireEvent.keyDown(search, { key: "Escape" });

    // 市场排序使用液态玻璃 combobox + option
    const sortTrigger = screen.getByRole("combobox", { name: t.sortLabel });
    expect(sortTrigger.textContent).toContain(t.sorts.recommended);
    fireEvent.click(sortTrigger);
    fireEvent.click(screen.getByRole("option", { name: t.sorts.newest }));
    expect(sortTrigger.textContent).toContain(t.sorts.newest);
  });
});

describe("设置·能力中心·独立插件（ADR 0024 M3）", () => {
  afterEach(() => setPlatformForTesting(undefined));

  it("插件页的下架列表不混入已安装的技能或 MCP", async () => {
    setupMarket(
      "plugin",
      createMockMarket({
        index: { ...MOCK_MARKET_INDEX, entries: [] },
        installed: [
          {
            kind: "skill",
            name: "weekly-report",
            version: "1.0.0",
            sha256: "a".repeat(64),
            installedAt: 1,
            source: "official",
            dir: "skills/weekly-report",
            broken: false,
          },
          {
            kind: "mcp",
            name: "datetime",
            version: "1.0.0",
            sha256: "a".repeat(64),
            installedAt: 1,
            source: "official",
            dir: "mcp/datetime",
            broken: false,
          },
        ],
      }),
    );
    await screen.findByText(t.emptyMarkets.plugin);
    expect(screen.queryByText(/weekly-report|datetime/)).toBeNull();
  });

  it("安装不会开始 OAuth，只有明确点连接才登录；下架后仍能断开", async () => {
    const first = plugin.versions[0];
    if (!first) throw new Error("fixture");
    const url = "https://service.example/mcp";
    const index = {
      ...MOCK_MARKET_INDEX,
      entries: [
        {
          ...plugin,
          versions: [
            { ...first, mcp: { transport: "http" as const, auth: "oauth" as const, url } },
          ],
        },
      ],
    };
    const market = createMockMarket({ index });
    let listed = true;
    const platform = setupMarket("plugin", {
      ...market,
      marketIndexFetch: async () => ({
        text: JSON.stringify(listed ? index : { ...index, entries: [] }),
        fromCache: false,
        fetchedAt: 1,
        error: null,
      }),
    });
    const login = vi.spyOn(platform, "mcpLogin");
    const logout = vi.spyOn(platform, "mcpLogout");
    const item = await card("示例插件");
    fireEvent.click(item.getByRole("button", { name: "安装 示例插件" }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(await dialog.findByText(t.plugin.disconnected)).toBeTruthy();
    expect(dialog.getByText(url)).toBeTruthy();
    expect(login).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByRole("button", { name: t.plugin.connect }));
    expect(await dialog.findByText(t.plugin.connected)).toBeTruthy();
    expect(login).toHaveBeenCalledWith(plugin.name);
    fireEvent.click(dialog.getByRole("button", { name: t.detail.close }));
    listed = false;
    fireEvent.click(screen.getByRole("button", { name: t.refresh }));
    fireEvent.click(await screen.findByRole("button", { name: t.plugin.connection }));
    const local = within(await screen.findByRole("region", { name: t.plugin.connection }));
    expect(await local.findByText(t.plugin.configured)).toBeTruthy();
    fireEvent.click(local.getByRole("button", { name: t.plugin.disconnect }));
    expect(await local.findByText(t.plugin.disconnected)).toBeTruthy();
    expect(logout).toHaveBeenCalledWith(plugin.name);
  });

  it("API Key 表单注明明文保存，必填且掩码；服务验证失败留在详情重试", async () => {
    const base = plugin.versions[0];
    if (!base) throw new Error("fixture");
    const index = {
      ...MOCK_MARKET_INDEX,
      entries: [
        {
          ...plugin,
          versions: [
            {
              ...base,
              mcp: {
                transport: "http" as const,
                url: "https://service.example/mcp",
                auth: "apiKey" as const,
                headers: { Authorization: { required: true, label: { zh: "服务令牌" } } },
              },
            },
          ],
        },
      ],
    };
    const platform = setupMarket("plugin", createMockMarket({ index }));
    const list = vi
      .spyOn(platform, "mcpList")
      .mockRejectedValueOnce(new Error("private diagnostics"));
    fireEvent.click((await card("示例插件")).getByRole("button", { name: "安装 示例插件" }));
    const dialog = within(await screen.findByRole("dialog"));
    const input = await dialog.findByLabelText(/服务令牌/);
    expect(input.getAttribute("type")).toBe("password");
    expect(dialog.getByRole("note").textContent).toContain("明文保存在本机");
    expect(
      (dialog.getByRole("button", { name: t.plugin.connect }) as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.change(input, { target: { value: "sample-only" } });
    fireEvent.click(dialog.getByRole("button", { name: t.plugin.connect }));
    expect(await dialog.findByText(t.plugin.connectFailed)).toBeTruthy();
    expect(dialog.queryByText("private diagnostics")).toBeNull();
    fireEvent.click(await dialog.findByRole("button", { name: t.plugin.reconnect }));
    expect(await dialog.findByText(t.plugin.connected)).toBeTruthy();
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("安装默认启用并移入上方已安装，在详情启停；下架后仍可卸载", async () => {
    const index = { ...MOCK_MARKET_INDEX, entries: [plugin] };
    const mock = createMockMarket({ index });
    let listed = true;
    const platform = setupMarket("plugin", {
      ...mock,
      marketIndexFetch: async (force) =>
        listed
          ? mock.marketIndexFetch(force)
          : {
              ...(await mock.marketIndexFetch(force)),
              text: JSON.stringify({ ...index, entries: [] }),
            },
    });
    const item = await card("示例插件");
    fireEvent.click(item.getByRole("button", { name: "安装 示例插件" }));
    // 安装完成并移入上方已安装列表，且状态为已启用
    const instUl = await installedList();
    expect(await within(instUl).findByText(t.plugin.enabled)).toBeTruthy();
    fireEvent.click(within(instUl).getByRole("button", { name: "查看 示例插件 的详情" }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByText(t.plugin.sessionHint)).toBeTruthy();
    fireEvent.click(dialog.getByRole("button", { name: "停用 示例插件" }));
    const enable = await dialog.findByRole("button", { name: "启用 示例插件" });
    expect((await platform.marketInstalledList())[0]?.enabled).toBe(false);
    fireEvent.click(enable);
    await dialog.findByRole("button", { name: "停用 示例插件" });
    expect((await platform.marketInstalledList())[0]?.enabled).toBe(true);
    fireEvent.click(dialog.getByRole("button", { name: t.detail.close }));

    listed = false;
    fireEvent.click(screen.getByRole("button", { name: t.refresh }));
    expect(await screen.findByText(t.plugin.otherInstalled)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "卸载 sample-plugin" }));
    const cancelDialog = within(await screen.findByRole("dialog"));
    fireEvent.click(cancelDialog.getByRole("button", { name: t.cancel }));
    expect(await platform.marketInstalledList()).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "卸载 sample-plugin" }));
    const confirmDialog = within(await screen.findByRole("dialog"));
    fireEvent.click(confirmDialog.getByRole("button", { name: t.uninstallConfirmAction }));
    expect(await screen.findByText(/已卸载“sample-plugin”/)).toBeTruthy();
    expect(await platform.marketInstalledList()).toEqual([]);
  });

  it("已安装但市场已下架的纯渠道插件仍可点击展开消息渠道面板", async () => {
    const mock = createMockMarket({
      index: { ...MOCK_MARKET_INDEX, entries: [] },
      installed: [
        {
          kind: "plugin",
          name: "weixin",
          version: "1.0.0",
          sha256: "a".repeat(64),
          installedAt: 1796000000,
          source: "official",
          dir: "C:\\Primus\\data\\users\\S-1\\plugins\\weixin",
          broken: false,
          enabled: true,
          installId: "inst-wx-unlisted",
          channel: { runtime: "node", entry: "channel/index.js", auth: "qr" },
        },
      ],
    });
    setupMarket("plugin", mock);
    const toggleBtn = await screen.findByRole("button", { name: t.plugin.channelTitle });
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggleBtn);
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");
    expect(await screen.findByText(t.plugin.channelPlaintext)).toBeTruthy();
  });
});

describe("设置·能力中心·市场·MCP（ADR 0024 M2）", () => {
  const setup = (patch?: Partial<Platform>) =>
    setupMarket("mcp", { ...createTestMarket(), ...patch });

  afterEach(() => {
    setPlatformForTesting(undefined);
  });

  const mcpJson = async (platform: Platform) => {
    const text = (await platform.mcpConfigRead()).text;
    return JSON.parse(text ?? "{}").mcpServers ?? {};
  };

  it("需要 Key 的 MCP：先在详情里填写（密码框、明文提示），安装后写入 mcp.json 并测试连接；卸载不留残余", async () => {
    const platform = setup();
    const install = vi.spyOn(platform, "marketInstall");
    const amap = await card("高德天气");
    fireEvent.click(amap.getByRole("button", { name: "安装 高德天气" }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(await screen.findByText(/请先在详情里填写“高德天气”/)).toBeTruthy();
    expect(install).not.toHaveBeenCalled();
    expect(dialog.getByRole("note").textContent).toContain("明文");
    const key = (await dialog.findByLabelText(/^高德 Web 服务 Key/)) as HTMLInputElement;
    expect(key.type).toBe("password");
    const installButton = dialog.getByRole("button", {
      name: "安装 高德天气",
    }) as HTMLButtonElement;
    expect(installButton.disabled).toBe(true);
    fireEvent.change(key, { target: { value: "amap-test-key" } });
    fireEvent.click(dialog.getByRole("button", { name: "安装 高德天气" }));
    await waitFor(() => expect(install).toHaveBeenCalledWith("mcp", "amap-weather", "1.0.0"));
    expect(await screen.findByText(/已安装“高德天气” v1\.0\.0，已写入 mcp\.json/)).toBeTruthy();
    const server = (await mcpJson(platform))["amap-weather"];
    expect(server).toMatchObject({
      command: expect.stringMatching(/node\.exe$/),
      args: [expect.stringMatching(/\\mcp\\amap-weather\\index\.mjs$/)],
      env: { AMAP_KEY: "amap-test-key" },
    });
    expect(await platform.marketEnvGet("amap-weather")).toEqual({ AMAP_KEY: "amap-test-key" });
    expect(await dialog.findByText(/已连接 · 2 个工具/)).toBeTruthy();

    fireEvent.click(dialog.getByRole("button", { name: t.uninstall }));
    const confirm = within(await screen.findByRole("dialog"));
    fireEvent.click(confirm.getByRole("button", { name: t.uninstallConfirmAction }));
    expect(await screen.findByText(/已卸载“高德天气”：mcp\.json 条目/)).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect((await mcpJson(platform))["amap-weather"]).toBeUndefined();
    expect(await platform.marketEnvGet("amap-weather")).toEqual({});
    expect(await platform.marketInstalledList()).toEqual([]);
  });

  it("没有必填项的 MCP 从卡片直接安装；mcp.json 条目被删掉后在上方已安装显示已损坏并可修复", async () => {
    const platform = setup();
    fireEvent.click((await card("日期时间")).getByRole("button", { name: "安装 日期时间" }));
    expect(await screen.findByText(/已安装“日期时间” v1\.0\.0/)).toBeTruthy();
    const server = (await mcpJson(platform)).datetime;
    expect(server.env).toBeUndefined();
    // 用户手动删掉了 mcp.json 里的条目
    const file = await platform.mcpConfigRead();
    const doc = JSON.parse(file.text ?? "{}");
    delete doc.mcpServers.datetime;
    await platform.mcpConfigWrite(JSON.stringify(doc), file.version);
    fireEvent.click(screen.getByRole("button", { name: t.refresh }));
    const repair = await (await card("日期时间")).findByRole("button", {
      name: `${t.repair} 日期时间`,
    });
    fireEvent.click(repair);
    await waitFor(async () => expect((await mcpJson(platform)).datetime).toBeTruthy());
  });

  it("已保存的值读取完成前不能安装；读取失败时不当作空值提交，可重新读取", async () => {
    let resolveEnv: (v: Record<string, string>) => void = () => {};
    let fail = true;
    const platform = setup();
    const install = vi.spyOn(platform, "marketInstall");
    const envGet = vi.spyOn(platform, "marketEnvGet").mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          if (fail) {
            fail = false;
            resolveEnv = resolve;
            return;
          }
          reject(new Error("磁盘错误"));
        }),
    );
    const [open] = await screen.findAllByRole("button", { name: "查看 日期时间 的详情" });
    if (!open) throw new Error("没有详情按钮");
    fireEvent.click(open);
    const dialog = within(await screen.findByRole("dialog"));
    expect(await dialog.findByText(strings.settings.market.mcp.envLoading)).toBeTruthy();
    const button = () => dialog.getByRole("button", { name: "安装 日期时间" }) as HTMLButtonElement;
    const tz = () => dialog.getByLabelText(/^默认时区/) as HTMLInputElement;
    expect(button().disabled).toBe(true);
    expect(tz().disabled).toBe(true);
    resolveEnv({ DATETIME_DEFAULT_TZ: "Asia/Shanghai" });
    await waitFor(() => expect(tz().value).toBe("Asia/Shanghai"));
    expect(button().disabled).toBe(false);
    expect(install).not.toHaveBeenCalled();

    fireEvent.click(dialog.getByRole("button", { name: t.detail.close }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(open);
    const again = within(await screen.findByRole("dialog"));
    expect((await again.findByRole("alert")).textContent).toContain("磁盘错误");
    expect(
      (again.getByRole("button", { name: "安装 日期时间" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    envGet.mockResolvedValue({});
    fireEvent.click(again.getByRole("button", { name: strings.settings.market.mcp.envRetry }));
    await waitFor(() =>
      expect(
        (again.getByRole("button", { name: "安装 日期时间" }) as HTMLButtonElement).disabled,
      ).toBe(false),
    );
  });

  it("从卡片安装时读不出已保存的值：不安装，打开详情并提示", async () => {
    const platform = setup({
      marketEnvGet: async () => {
        throw new Error("磁盘错误");
      },
    });
    const install = vi.spyOn(platform, "marketInstall");
    fireEvent.click((await card("日期时间")).getByRole("button", { name: "安装 日期时间" }));
    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect(
      (await screen.findAllByRole("alert")).some((a) => a.textContent?.includes("磁盘错误")),
    ).toBe(true);
    expect(install).not.toHaveBeenCalled();
  });

  it("有更新时表单按目标版本的模板填写，更新一并保存；不提供按旧版本模板的保存", async () => {
    const index = structuredClone(MARKET_TEST_MCP_INDEX);
    const datetime = index.entries.find((e) => e.name === "datetime");
    if (!datetime) throw new Error("datetime");
    const v1 = structuredClone(datetime.versions[0]) as (typeof datetime.versions)[number] & {
      mcp: { env: Record<string, unknown> };
    };
    v1.mcp.env = { OLD_KEY: { required: false, label: { zh: "旧变量" } } };
    const v2 = structuredClone(v1);
    v2.version = "2.0.0";
    v2.publishTimestamp += 1;
    v2.mcp.env = { NEW_KEY: { required: true, label: { zh: "新变量" } } };
    datetime.versions = [v2, v1] as typeof datetime.versions;
    const dir = "C:\\Program Files\\Primus\\data\\users\\S-1-5-21-mock\\mcp\\datetime";
    const market = createTestMarket({
      installed: [
        {
          kind: "mcp",
          name: "datetime",
          version: "1.0.0",
          sha256: "a".repeat(64),
          installedAt: 1,
          source: "official",
          dir,
          broken: false,
          runtime: "node",
          entry: "index.mjs",
          server: "datetime",
          command: MOCK_NODE_EXE,
        },
      ],
      env: { datetime: { OLD_KEY: "old" } },
    });
    const platform = setup({
      ...market,
      marketIndexFetch: async () => ({
        text: JSON.stringify(index),
        fromCache: false,
        fetchedAt: 1,
        error: null,
      }),
    });
    const file = await platform.mcpConfigRead();
    const doc = JSON.parse(file.text ?? "{}");
    doc.mcpServers = {
      ...(doc.mcpServers ?? {}),
      datetime: { command: MOCK_NODE_EXE, args: [`${dir}\\index.mjs`], cwd: dir },
    };
    await platform.mcpConfigWrite(JSON.stringify(doc), file.version);
    const install = vi.spyOn(platform, "marketInstall");
    const [open] = await screen.findAllByRole("button", { name: "查看 日期时间 的详情" });
    if (!open) throw new Error("没有详情按钮");
    fireEvent.click(open);
    const dialog = within(await screen.findByRole("dialog"));
    const key = (await dialog.findByLabelText(/^新变量/)) as HTMLInputElement;
    expect(dialog.queryByLabelText(/^旧变量/)).toBeNull();
    expect(dialog.getByText(/以下是 v2\.0\.0 需要的值/)).toBeTruthy();
    expect(dialog.queryByRole("button", { name: strings.settings.market.mcp.save })).toBeNull();
    await waitFor(() => expect(key.disabled).toBe(false));
    fireEvent.change(key, { target: { value: "new" } });
    fireEvent.click(dialog.getByRole("button", { name: `${t.status.update} 日期时间` }));
    await waitFor(() => expect(install).toHaveBeenCalledWith("mcp", "datetime", "2.0.0"));
    await waitFor(async () =>
      expect(await platform.marketEnvGet("datetime")).toEqual({ NEW_KEY: "new" }),
    );
    expect((await mcpJson(platform)).datetime.env).toEqual({ NEW_KEY: "new" });
  });

  it("mcp.json 已有同名的手写服务器时拒绝安装，不改动任何东西", async () => {
    const platform = setup();
    const file = await platform.mcpConfigRead();
    const doc = JSON.parse(file.text ?? "{}");
    doc.mcpServers.datetime = { command: "node", args: ["mine.js"] };
    await platform.mcpConfigWrite(JSON.stringify(doc), file.version);
    const install = vi.spyOn(platform, "marketInstall");
    fireEvent.click((await card("日期时间")).getByRole("button", { name: "安装 日期时间" }));
    expect((await screen.findByRole("alert")).textContent).toContain("mcp.json 中已有服务器");
    expect(install).not.toHaveBeenCalled();
    expect((await mcpJson(platform)).datetime).toEqual({ command: "node", args: ["mine.js"] });
  });

  it("保存环境变量成功后刷新安装记录（清掉并发刷新读到的 configPending），仅刷新失败不报保存失败", async () => {
    const dir = "C:\\Program Files\\Primus\\data\\users\\S-1-5-21-mock\\mcp\\amap-weather";
    const market = createTestMarket({
      installed: [
        {
          kind: "mcp",
          name: "amap-weather",
          version: "1.0.0",
          sha256: "a".repeat(64),
          installedAt: 1,
          source: "official",
          dir,
          broken: false,
          runtime: "node",
          entry: "index.mjs",
          server: "amap-weather",
          command: MOCK_NODE_EXE,
          installId: "inst-1",
        },
      ],
      env: { "amap-weather": { AMAP_KEY: "old-key" } },
    });
    let failNextList = false;
    const platform = setup({
      ...market,
      marketInstalledList: async () => {
        if (failNextList) {
          failNextList = false;
          throw new Error("list-boom");
        }
        return market.marketInstalledList();
      },
    });
    const file = await platform.mcpConfigRead();
    const doc = JSON.parse(file.text ?? "{}");
    doc.mcpServers = {
      ...(doc.mcpServers ?? {}),
      "amap-weather": {
        command: MOCK_NODE_EXE,
        args: [`${dir}\\index.mjs`],
        cwd: dir,
        env: { AMAP_KEY: "old-key" },
      },
    };
    await platform.mcpConfigWrite(JSON.stringify(doc), file.version);
    const listSpy = vi.spyOn(platform, "marketInstalledList");
    const [open] = await screen.findAllByRole("button", { name: "查看 高德天气 的详情" });
    if (!open) throw new Error("没有详情按钮");
    fireEvent.click(open);
    const dialog = within(await screen.findByRole("dialog"));
    const input = (await dialog.findByLabelText(/^高德/)) as HTMLInputElement;
    await waitFor(() => expect(input.disabled).toBe(false));
    const beforeCalls = listSpy.mock.calls.length;
    fireEvent.change(input, { target: { value: "new-key" } });
    fireEvent.click(dialog.getByRole("button", { name: strings.settings.market.mcp.save }));
    await waitFor(() => expect(listSpy.mock.calls.length).toBeGreaterThan(beforeCalls + 1));
    await screen.findByText(/已保存.*高德天气/);
    const origMark = platform.marketConfigMark.bind(platform);
    vi.spyOn(platform, "marketConfigMark").mockImplementation(async (n, id, pending) => {
      const res = await origMark(n, id, pending);
      if (!pending) failNextList = true;
      return res;
    });
    fireEvent.change(input, { target: { value: "new-key-2" } });
    fireEvent.click(dialog.getByRole("button", { name: strings.settings.market.mcp.save }));
    const alert = await screen.findByRole("alert", { hidden: true });
    expect(alert.textContent).toContain(strings.settings.market.mcp.refreshAfterSaveFailed);
    expect(alert.textContent).not.toContain(strings.settings.market.mcp.saveFailed);
  });

  it.each(["读取", "解析"])(
    "配置%s失败时保留同次安装的已损坏状态，并安全提示重试",
    async (mode) => {
      const dir = "C:\\Program Files\\Primus\\data\\users\\S-1-5-21-mock\\mcp\\datetime";
      const market = createTestMarket({
        installed: [
          {
            kind: "mcp",
            name: "datetime",
            version: "1.0.0",
            sha256: "a".repeat(64),
            installedAt: 1,
            source: "official",
            dir,
            broken: false,
            runtime: "node",
            entry: "index.mjs",
            server: "datetime",
            command: MOCK_NODE_EXE,
            installId: "inst-dt-1",
          },
        ],
      });
      let failConfigRead = false;
      const base = createMockPlatform();
      setup({
        ...market,
        mcpConfigRead: async () => {
          const file = await base.mcpConfigRead();
          if (!failConfigRead) return file;
          if (mode === "读取") throw new Error("test-private-marker");
          return { ...file, text: "test-private-marker, not JSON" };
        },
      });
      expect(
        await (await card("日期时间")).findByRole("button", { name: `${t.repair} 日期时间` }),
      ).toBeTruthy();
      failConfigRead = true;
      fireEvent.click(screen.getByRole("button", { name: t.refresh }));
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toContain(strings.settings.market.mcp.configCheckFailed);
      expect(
        (await card("日期时间")).getByRole("button", { name: `${t.repair} 日期时间` }),
      ).toBeTruthy();
      expect(alert.textContent).not.toContain("test-private-marker");
      failConfigRead = false;
      fireEvent.click(screen.getByRole("button", { name: t.refresh }));
      await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    },
  );
});

describe("设置·能力中心页签", () => {
  afterEach(() => {
    setPlatformForTesting(undefined);
    window.history.replaceState(null, "", "/");
  });

  it("默认市场只上架五项新技能，MCP 和插件暂空；右上角搜索按钮默认收起，点击展开", async () => {
    setPlatformForTesting(createMockPlatform());
    render(<CapabilitySettings />);
    expect(screen.getAllByRole("tab").map((x) => x.textContent)).toEqual([
      tabs.skills,
      tabs.mcp,
      tabs.plugins,
    ]);
    expect(screen.getByRole("tab", { name: tabs.skills, selected: true })).toBeTruthy();
    for (const title of [
      "Word 文档",
      "PDF 文档",
      "PowerPoint 演示文稿",
      "技能创建器",
      "Excel 电子表格",
    ]) {
      expect(await card(title)).toBeTruthy();
    }
    expect(screen.getAllByRole("button", { name: /的详情/ })).toHaveLength(5);
    expect(screen.queryByText(strings.settings.capabilities.skills.installTitle)).toBeNull();
    expect(screen.queryByText(strings.settings.capabilities.skills.installedTitle)).toBeNull();
    expect(screen.queryByText(/工作区|信任/)).toBeNull();
    expect(screen.queryByRole("switch")).toBeNull();

    // 右上角搜索按钮默认收起，点击后展开输入框
    expect(screen.queryByRole("searchbox")).toBeNull();
    const search = openSearchBox();
    expect(search.getAttribute("placeholder")).toBe(t.searchPlaceholders.skill);

    fireEvent.mouseDown(screen.getByRole("tab", { name: tabs.mcp }));
    expect(await screen.findByText(t.emptyMarkets.mcp)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /的详情/ })).toBeNull();
    // 切到 MCP 且该页无搜索词时搜索框自动收起，点击后展开对应占位词
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(openSearchBox().getAttribute("placeholder")).toBe(t.searchPlaceholders.mcp);

    fireEvent.mouseDown(screen.getByRole("tab", { name: tabs.plugins }));
    expect(await screen.findByText(t.emptyMarkets.plugin)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /的详情/ })).toBeNull();
  });

  it("在 MCP 市场安装后移入上方已安装且可在本机配置卸载，返回市场时刷新状态", async () => {
    window.history.replaceState(null, "", "/settings/?group=capabilities&tab=mcp");
    setPlatformForTesting({ ...createMockPlatform(), ...createTestMarket() });
    render(<CapabilitySettings />);
    const datetime = await card("日期时间");
    fireEvent.click(datetime.getByRole("button", { name: "安装 日期时间" }));
    expect(await screen.findByText(/已安装“日期时间” v1\.0\.0/)).toBeTruthy();
    expect(
      within(await installedList()).getByRole("button", { name: "查看 日期时间 的详情" }),
    ).toBeTruthy();
    expect(
      within(await marketList()).queryByRole("button", { name: "查看 日期时间 的详情" }),
    ).toBeNull();

    fireEvent.click(
      screen.getByRole("button", { name: strings.settings.capabilityExtras.localMcpConfig }),
    );
    expect(
      await screen.findByRole("list", { name: strings.settings.capabilities.mcp.title }),
    ).toBeTruthy();
    expect(screen.queryByRole("searchbox")).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "卸载 datetime" }));
    const dialog = within(await screen.findByRole("dialog"));
    fireEvent.click(
      dialog.getByRole("button", { name: strings.settings.capabilities.deleteConfirm }),
    );
    expect(await screen.findByText(/已卸载“datetime”/)).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: strings.settings.capabilityExtras.backToMcpMarket }),
    );
    expect(
      await within(await marketList()).findByRole("button", { name: "安装 日期时间" }),
    ).toBeTruthy();
  });

  it("?tab= 直接打开页签，兼容旧市场和连接器入口；插件条目只在插件页展示", async () => {
    expect(tabFromSearch("?group=capabilities&tab=mcp")).toBe("mcp");
    expect(tabFromSearch("?tab=market")).toBe("skills");
    expect(tabFromSearch("?tab=connectors")).toBe("plugins");
    expect(tabFromSearch("?tab=nope")).toBeNull();
    window.history.replaceState(null, "", "/settings/?group=capabilities&tab=plugins");
    setPlatformForTesting({
      ...createMockPlatform(),
      marketIndexFetch: async () => ({
        text: JSON.stringify({
          ...MOCK_MARKET_INDEX,
          entries: [...MOCK_MARKET_INDEX.entries, plugin],
        }),
        fromCache: false,
        fetchedAt: 1,
        error: null,
      }),
    });
    render(<CapabilitySettings />);
    expect(screen.getByRole("tab", { name: tabs.plugins, selected: true })).toBeTruthy();
    expect((await card("示例插件")).getByRole("button", { name: "安装 示例插件" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "查看 日期时间 的详情" })).toBeNull();
    fireEvent.mouseDown(screen.getByRole("tab", { name: tabs.skills }));
    await card("Word 文档");
    expect(screen.queryByRole("button", { name: "查看 示例插件 的详情" })).toBeNull();
  });

  it("断网搜索无命中时仍保留加载失败提示与重试按钮；目录空上架时即使有本地已安装也不提示均已安装", async () => {
    setupMarket("skill", {
      ...createTestMarket({
        offline: true,
        installed: [
          {
            kind: "skill",
            name: "offline-only",
            version: "1.0.0",
            sha256: "a".repeat(64),
            installedAt: 1,
            source: "official",
            dir: "C:\\x\\offline-only",
            broken: false,
          },
        ],
      }),
    });
    expect(await screen.findByRole("button", { name: t.retry })).toBeTruthy();
    const search = openSearchBox();
    fireEvent.change(search, { target: { value: "不存在的技能" } });
    expect(await screen.findByText(t.empty)).toBeTruthy();
    expect(screen.getByRole("button", { name: t.retry })).toBeTruthy();

    setPlatformForTesting({
      ...createMockPlatform(),
      ...createTestMarket({
        index: { ...MOCK_MARKET_INDEX, entries: [] },
        installed: [
          {
            kind: "skill",
            name: "offline-only",
            version: "1.0.0",
            sha256: "a".repeat(64),
            installedAt: 1,
            source: "official",
            dir: "C:\\x\\offline-only",
            broken: false,
          },
        ],
      }),
    });
    render(<CapabilitySettings />);
    expect(await screen.findByText(t.emptyMarkets.skill)).toBeTruthy();
    expect(screen.queryByText(t.allInstalled.skill)).toBeNull();
  });

  it("切换页签恢复已保存搜索词时，焦点保持在页签上而不被搜索框抢走", async () => {
    window.history.replaceState(null, "", "/settings/?group=capabilities");
    try {
      setPlatformForTesting({ ...createMockPlatform(), ...createTestMarket() });
      render(<CapabilitySettings />);
      await card("周报撰写");

      const search = openSearchBox();
      fireEvent.change(search, { target: { value: "周报" } });
      const mcpTab = screen.getByRole("tab", { name: tabs.mcp });
      fireEvent.mouseDown(mcpTab);
      expect(screen.queryByRole("searchbox")).toBeNull();

      const skillsTab = screen.getByRole("tab", { name: tabs.skills });
      skillsTab.focus();
      fireEvent.mouseDown(skillsTab);
      expect((await screen.findByRole("searchbox")).getAttribute("value")).toBe("周报");
      expect(document.activeElement).toBe(skillsTab);
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });

  it("插件实际安装名与索引名大小写不同时，从详情抽屉卸载使用实际安装名并显示索引标题", async () => {
    const market = createTestMarket({
      index: { ...MOCK_MARKET_INDEX, entries: [plugin] },
      installed: [
        {
          kind: "plugin",
          name: "Sample-Plugin",
          version: "1.0.0",
          sha256: "a".repeat(64),
          installedAt: 1,
          source: "official",
          dir: "C:\\Program Files\\Primus\\data\\users\\S-1-5-21-mock\\plugins\\Sample-Plugin",
          broken: false,
          enabled: true,
          installId: "inst-plugin-1",
        },
      ],
    });
    const uninstallSpy = vi.spyOn(market, "marketUninstall");
    setupMarket("plugin", market);

    const openBtn = await screen.findByRole("button", { name: "查看 示例插件 的详情" });
    fireEvent.click(openBtn);
    const drawer = within(await screen.findByRole("dialog"));
    fireEvent.click(drawer.getByRole("button", { name: t.uninstall }));

    const confirmDialog = within(await screen.findByRole("dialog", { name: /示例插件/ }));
    fireEvent.click(confirmDialog.getByRole("button", { name: t.uninstallConfirmAction }));

    await waitFor(() => expect(uninstallSpy).toHaveBeenCalledWith("plugin", "Sample-Plugin"));
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
