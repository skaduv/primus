import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Platform, setPlatformForTesting } from "@/lib/platform";
import { createMockPlatform } from "@/lib/platform/mock";
import { createMockMarket } from "@/lib/platform/mock/market";
import { strings } from "@/lib/strings";
import { CapabilitySettings, tabFromSearch } from "../settings/capability-settings";
import { MarketView } from "./market-view";

const t = strings.settings.market;
const tabs = strings.settings.capabilityExtras.tabs;

function setup(patch: Partial<Platform> = {}) {
  const platform = { ...createMockPlatform(), ...patch };
  setPlatformForTesting(platform);
  render(<MarketView />);
  return platform;
}

const card = async (name: string) => {
  const open = await screen.findAllByRole("button", { name: `查看 ${name} 的详情` });
  const li = open[0]?.closest("li");
  if (!li) throw new Error(name);
  return within(li);
};

describe("设置·能力中心·市场（ADR 0024）", () => {
  afterEach(() => {
    setPlatformForTesting(undefined);
    window.history.replaceState(null, "", "/");
  });

  it("首屏显示精选与全部；卡片按状态显示安装与即将支持", async () => {
    setup();
    expect(await screen.findByText(t.featured)).toBeTruthy();
    expect(screen.getByText(t.allEntries)).toBeTruthy();
    const weekly = await card("周报撰写");
    expect(weekly.getByRole("button", { name: "安装 周报撰写" })).toBeTruthy();
    expect((await card("日期时间")).getByRole("button", { name: "安装 日期时间" })).toBeTruthy();
    // 浏览器预览没有真实版本号，兼容性只看范围是否合法（不兼容状态见 market-logic.test.ts）
    expect(
      (await card("未来的技能")).getByRole("button", { name: "安装 未来的技能" }),
    ).toBeTruthy();
  });

  it("搜索、类别与分类筛选", async () => {
    setup();
    await screen.findByText(t.featured);
    fireEvent.change(screen.getByLabelText(t.searchLabel), { target: { value: "会议记要" } });
    expect(screen.queryByText(t.featured)).toBeNull();
    expect(screen.getByText(/找到 \d+ 个/)).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /查看 会议纪要 的详情/ }).length).toBe(1);
    expect(screen.queryByRole("button", { name: /查看 提交信息 的详情/ })).toBeNull();
    fireEvent.change(screen.getByLabelText(t.searchLabel), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: t.kinds.mcp }));
    expect(screen.getByRole("button", { name: t.kinds.mcp }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(screen.getAllByRole("button", { name: /的详情/ }).map((b) => b.textContent)).toEqual([
      expect.stringContaining("高德天气"),
      expect.stringContaining("日期时间"),
    ]);
    fireEvent.click(screen.getByRole("button", { name: t.kinds.all }));
    fireEvent.click(screen.getByRole("button", { name: "写作" }));
    expect(screen.getAllByRole("button", { name: /的详情/ }).length).toBe(1);
  });

  it("安装后显示已安装并可在详情里卸载；README 不渲染原始 HTML", async () => {
    const platform = setup();
    const install = vi.spyOn(platform, "marketInstall");
    const weekly = await card("周报撰写");
    fireEvent.click(weekly.getByRole("button", { name: "安装 周报撰写" }));
    await waitFor(() => expect(install).toHaveBeenCalledWith("skill", "weekly-report", "1.1.0"));
    expect(await screen.findByText(/已安装“周报撰写” v1\.1\.0/)).toBeTruthy();
    expect((await card("周报撰写")).getAllByText(/已安装/).length).toBeGreaterThan(0);

    const [openDetail] = await screen.findAllByRole("button", { name: "查看 周报撰写 的详情" });
    if (!openDetail) throw new Error("没有详情按钮");
    fireEvent.click(openDetail);
    const dialog = within(await screen.findByRole("dialog"));
    await dialog.findByRole("heading", { name: "周报撰写", level: 1 });
    expect(document.querySelector("[role=dialog] script")).toBeNull();
    expect(dialog.getByText(/<script>alert\(1\)<\/script>/)).toBeTruthy();
    fireEvent.click(dialog.getByRole("button", { name: t.uninstall }));
    expect(await screen.findByText(/已卸载“周报撰写”/)).toBeTruthy();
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

  it("断网：没有缓存时报错可重试，重试后显示缓存与提示", async () => {
    setup(createMockMarket({ offline: true }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: t.retry }));
    expect(await screen.findByText(/无法连接市场，正在显示 .* 的缓存/)).toBeTruthy();
    expect(await screen.findByText(t.featured)).toBeTruthy();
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
});

describe("设置·能力中心·市场·MCP（ADR 0024 M2）", () => {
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
    // 必填项没填：不安装，打开详情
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
    expect(await screen.findByText(/已卸载“高德天气”：mcp\.json 条目/)).toBeTruthy();
    expect((await mcpJson(platform))["amap-weather"]).toBeUndefined();
    expect(await platform.marketEnvGet("amap-weather")).toEqual({});
    expect(await platform.marketInstalledList()).toEqual([]);
  });

  it("没有必填项的 MCP 从卡片直接安装；mcp.json 条目被删掉后显示已损坏并可修复", async () => {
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
});

describe("设置·能力中心页签", () => {
  afterEach(() => {
    setPlatformForTesting(undefined);
    window.history.replaceState(null, "", "/");
  });

  it("页签为 市场 | Skills | MCP | 插件，默认市场；没有工作区与信任相关的操作", async () => {
    setPlatformForTesting(createMockPlatform());
    render(<CapabilitySettings />);
    expect(screen.getAllByRole("tab").map((x) => x.textContent)).toEqual([
      tabs.market,
      tabs.skills,
      tabs.mcp,
      tabs.plugins,
    ]);
    expect(screen.getByRole("tab", { name: tabs.market }).getAttribute("aria-selected")).toBe(
      "true",
    );
    await screen.findByText(t.featured);
    expect(screen.queryByText(/工作区|信任/)).toBeNull();
    expect(screen.queryByRole("switch", { name: /信任/ })).toBeNull();
    fireEvent.mouseDown(screen.getByRole("tab", { name: tabs.plugins }));
    expect(await screen.findByText(strings.settings.capabilityExtras.pluginsEmpty)).toBeTruthy();
    expect(screen.queryByText(/工作区|信任/)).toBeNull();
  });

  it("?tab= 直接打开页签，旧的 connectors 打开插件", () => {
    expect(tabFromSearch("?group=capabilities&tab=mcp")).toBe("mcp");
    expect(tabFromSearch("?tab=connectors")).toBe("plugins");
    expect(tabFromSearch("?tab=nope")).toBeNull();
    window.history.replaceState(null, "", "/settings/?group=capabilities&tab=plugins");
    setPlatformForTesting(createMockPlatform());
    render(<CapabilitySettings />);
    expect(screen.getByRole("tab", { name: tabs.plugins }).getAttribute("aria-selected")).toBe(
      "true",
    );
  });
});
