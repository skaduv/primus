import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Platform, setPlatformForTesting } from "@/lib/platform";
import { createMockPlatform } from "@/lib/platform/mock";
import { MOCK_NODE_EXE } from "@/lib/platform/mock/market";
import { strings } from "@/lib/strings";
import { createTestMarket } from "../market/market-test-fixtures";
import { CapabilitiesSettings } from "./capabilities-settings";
import { entryFromForm, McpSettings } from "./mcp-settings";

const t = strings.settings.capabilities;
const ts = t.skills;
const tm = t.mcp;

function setup(patch: Partial<Platform> = {}) {
  const platform = { ...createMockPlatform(), ...patch };
  setPlatformForTesting(platform);
  render(<CapabilitiesSettings />);
  return platform;
}

async function row(listName: string, text: string) {
  const list = await screen.findByRole("list", { name: listName });
  const li = within(list)
    .getAllByRole("listitem")
    .find((x) => x.textContent?.includes(text));
  if (!li) throw new Error(`没有 ${text}`);
  return li;
}

const openMcp = () => fireEvent.mouseDown(screen.getByRole("tab", { name: t.tabs.mcp }));

describe("设置·能力中心·技能", () => {
  afterEach(() => setPlatformForTesting(undefined));

  it("列出技能：来源标记，~/.agents 的技能不能删除；启停写入", async () => {
    const platform = setup();
    const toggle = vi.spyOn(platform, "skillSetEnabled");
    const pdf = await row(ts.installedTitle, "pdf");
    expect(pdf.textContent).toContain(ts.scopeUser);
    expect(within(pdf).getByRole("button", { name: `删除 pdf` })).toBeTruthy();
    const agents = await row(ts.installedTitle, "release-notes");
    expect(agents.textContent).toContain(ts.scopeAgents);
    expect(within(agents).queryByRole("button", { name: /删除/ })).toBeNull();
    fireEvent.click(within(agents).getByRole("switch", { name: "启用 release-notes" }));
    await waitFor(() =>
      expect(toggle).toHaveBeenCalledWith(expect.stringContaining("release-notes"), false),
    );
  });

  it("GitHub 链接安装：整个仓库装入，列出全部技能并标出 Core 不加载的；同名时确认替换", async () => {
    const platform = setup();
    const install = vi.spyOn(platform, "skillInstall");
    fireEvent.change(screen.getByLabelText(ts.githubLabel), {
      target: { value: "https://github.com/acme/skills" },
    });
    fireEvent.click(screen.getByRole("button", { name: ts.githubRead }));
    const dialog = await screen.findByRole("dialog", { name: ts.dialog.title });
    expect(within(dialog).queryByRole("radio")).toBeNull();
    const items = within(dialog).getAllByRole("listitem");
    expect(items.map((li) => li.textContent?.includes("web-search") ?? false)).toEqual([
      true,
      false,
    ]);
    expect(items[1]?.textContent).toContain(ts.dialog.blocked);
    expect(items[1]?.textContent).toContain("缺少 description");
    expect(dialog.textContent).toContain("1 个会被 Core 加载");
    const input = within(dialog).getByLabelText(new RegExp(ts.dialog.dirName)) as HTMLInputElement;
    expect(input.value).toBe("skills");
    fireEvent.change(input, { target: { value: "acme" } });
    fireEvent.click(within(dialog).getByRole("button", { name: ts.dialog.install }));
    await waitFor(() => expect(install).toHaveBeenCalledWith(expect.any(String), "acme", false));
    expect(await screen.findByText("已安装“acme”（1 个技能）")).toBeTruthy();
    const ws = await row(ts.installedTitle, "web-search");
    expect(ws.textContent).toContain("来自 acme");

    // 同名：先以 exists 拒绝，确认后带 overwrite 重试
    fireEvent.change(screen.getByLabelText(ts.githubLabel), {
      target: { value: "https://github.com/acme/skills/tree/main/skills/pdf" },
    });
    fireEvent.click(screen.getByRole("button", { name: ts.githubRead }));
    const second = await screen.findByRole("dialog", { name: ts.dialog.title });
    expect(
      (within(second).getByLabelText(new RegExp(ts.dialog.dirName)) as HTMLInputElement).value,
    ).toBe("pdf");
    fireEvent.click(within(second).getByRole("button", { name: ts.dialog.install }));
    const confirm = await screen.findByRole("dialog", { name: "替换已有的技能“pdf”？" });
    fireEvent.click(within(confirm).getByRole("button", { name: ts.overwrite.confirm }));
    await waitFor(() => expect(install).toHaveBeenLastCalledWith(expect.any(String), "pdf", true));
  });

  it("来源中没有 Core 能加载的技能时不能安装；与已安装的技能同名时提示", async () => {
    setup({
      skillStage: async () => ({
        stageId: "s",
        label: "repo",
        candidates: [
          { path: "a", dirName: "a", content: "---\nname: a\n---\n" },
          { path: "b", dirName: "b", content: "---\nname: pdf\ndescription: d\n---\n" },
        ],
        skippedLinks: 0,
        truncated: false,
      }),
    });
    fireEvent.change(screen.getByLabelText(ts.githubLabel), {
      target: { value: "https://github.com/acme/skills" },
    });
    fireEvent.click(screen.getByRole("button", { name: ts.githubRead }));
    const dialog = await screen.findByRole("dialog", { name: ts.dialog.title });
    expect(dialog.textContent).toContain("与已安装的技能“pdf”同名");
    const input = within(dialog).getByLabelText(new RegExp(ts.dialog.dirName));
    // 装成 pdf 会替换掉已安装的 pdf：不再提示同名
    fireEvent.change(input, { target: { value: "pdf" } });
    expect(dialog.textContent).not.toContain("同名");
  });

  it("取消安装时放弃暂存；目录名无效时不能安装", async () => {
    const platform = setup();
    const discard = vi.spyOn(platform, "skillDiscard");
    fireEvent.click(screen.getByRole("button", { name: ts.pickFolder }));
    const dialog = await screen.findByRole("dialog", { name: ts.dialog.title });
    // 中文目录名：建议名去掉不允许的字符后为空，需要用户填写
    const input = within(dialog).getByLabelText(new RegExp(ts.dialog.dirName)) as HTMLInputElement;
    expect(input.value).toBe("");
    expect(dialog.textContent).toContain(ts.dialog.dirNameInvalid);
    expect(
      (within(dialog).getByRole("button", { name: ts.dialog.install }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    fireEvent.change(input, { target: { value: "new-project" } });
    expect(
      (within(dialog).getByRole("button", { name: ts.dialog.install }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);
    fireEvent.click(within(dialog).getByRole("button", { name: t.cancel }));
    await waitFor(() => expect(discard).toHaveBeenCalled());
  });

  it("zip：选到的不是 .zip 时提示", async () => {
    setup();
    fireEvent.click(screen.getByRole("button", { name: ts.pickZip }));
    expect(await screen.findByText(ts.notZip)).toBeTruthy();
  });

  it("切到 MCP 再回来：读取中的来源与输入都还在，读取完成后照常确认安装", async () => {
    const base = createMockPlatform();
    let release = null as (() => void) | null;
    setup({
      skillStage: async (source) => {
        await new Promise<void>((r) => (release = r));
        return base.skillStage(source);
      },
    });
    const input = (await screen.findByLabelText(ts.githubLabel)) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "https://github.com/acme/skills" } });
    fireEvent.click(screen.getByRole("button", { name: ts.githubRead }));
    await waitFor(() => expect(release).not.toBeNull());
    openMcp();
    await row(tm.title, "filesystem");
    release?.();
    fireEvent.mouseDown(screen.getByRole("tab", { name: t.tabs.skills }));
    expect(await screen.findByRole("dialog", { name: ts.dialog.title })).toBeTruthy();
    expect((screen.getByLabelText(ts.githubLabel) as HTMLInputElement).value).toBe(
      "https://github.com/acme/skills",
    );
  });

  it("页签内容是与页签关联的 tabpanel：只显示当前的，访问过的保持挂载，没访问过的不挂载", async () => {
    setup();
    await row(ts.installedTitle, "pdf");
    const skillsTab = screen.getByRole("tab", { name: t.tabs.skills });
    const mcpTab = screen.getByRole("tab", { name: t.tabs.mcp });
    const skillsPanel = screen.getByRole("tabpanel", { name: t.tabs.skills });
    expect(skillsTab.getAttribute("aria-controls")).toBe(skillsPanel.id);
    expect(skillsPanel.getAttribute("aria-labelledby")).toBe(skillsTab.id);
    // MCP 还没打开过：不挂载
    expect(screen.queryAllByRole("tabpanel", { hidden: true })).toHaveLength(1);
    openMcp();
    await row(tm.title, "filesystem");
    const mcpPanel = screen.getByRole("tabpanel", { name: t.tabs.mcp });
    expect(mcpTab.getAttribute("aria-controls")).toBe(mcpPanel.id);
    expect(mcpPanel.getAttribute("aria-labelledby")).toBe(mcpTab.id);
    // 技能面板仍挂载，只是隐藏
    expect(skillsPanel.isConnected).toBe(true);
    expect(skillsPanel.hidden).toBe(true);
    expect(mcpPanel.hidden).toBe(false);
    expect(screen.getAllByRole("tabpanel")).toEqual([mcpPanel]);
    fireEvent.mouseDown(skillsTab);
    expect(skillsPanel.hidden).toBe(false);
    expect(mcpPanel.hidden).toBe(true);
  });

  it("删除前确认", async () => {
    const platform = setup();
    const remove = vi.spyOn(platform, "skillDelete");
    const pdf = await row(ts.installedTitle, "pdf");
    fireEvent.click(within(pdf).getByRole("button", { name: "删除 pdf" }));
    const dialog = await screen.findByRole("dialog", { name: "删除技能“pdf”？" });
    fireEvent.click(within(dialog).getByRole("button", { name: t.deleteConfirm }));
    await waitFor(() => expect(remove).toHaveBeenCalled());
    await waitFor(() =>
      expect(screen.queryByText("读取、合并、拆分 PDF，提取其中的文字与表格。")).toBeNull(),
    );
  });
});

describe("设置·能力中心·MCP", () => {
  afterEach(() => setPlatformForTesting(undefined));

  it("列出服务器，启停写入 mcp.json（启用删掉 enabled 键）", async () => {
    const platform = setup();
    openMcp();
    const fs = await row(tm.title, "filesystem");
    expect(fs.textContent).toContain(tm.transports.stdio);
    expect(fs.textContent).toContain(tm.exposures.codemode);
    fireEvent.click(within(fs).getByRole("switch", { name: "启用 filesystem" }));
    await waitFor(async () =>
      expect(
        JSON.parse((await platform.mcpConfigRead()).text ?? "").mcpServers.filesystem.enabled,
      ).toBe(false),
    );
    fireEvent.click(
      within(await row(tm.title, "filesystem")).getByRole("switch", { name: "启用 filesystem" }),
    );
    await waitFor(async () =>
      expect(
        "enabled" in JSON.parse((await platform.mcpConfigRead()).text ?? "").mcpServers.filesystem,
      ).toBe(false),
    );
  });

  it("~/.agents/mcp.json 只读展示：启停写成用户级 mcp.json 的覆盖项，不能编辑或删除", async () => {
    const platform = setup();
    const write = vi.spyOn(platform, "mcpConfigWrite");
    openMcp();
    const shared = await row(tm.shared.title, "shared-docs");
    expect(screen.getByText(tm.shared.hint)).toBeTruthy();
    expect(within(shared).queryByRole("button", { name: "编辑 shared-docs" })).toBeNull();
    expect(within(shared).queryByRole("button", { name: "删除 shared-docs" })).toBeNull();
    const before = (await platform.mcpConfigRead()).agents?.text;
    fireEvent.click(within(shared).getByRole("switch", { name: "启用 shared-docs" }));
    await waitFor(() => expect(write).toHaveBeenCalled());
    const file = await platform.mcpConfigRead();
    expect(JSON.parse(file.text ?? "").mcpServers["shared-docs"]).toEqual({ enabled: false });
    expect(file.agents?.text).toBe(before);
    // 覆盖项不在用户级列表里单独出现
    const own = await screen.findByRole("list", { name: tm.title });
    expect(within(own).queryByText("shared-docs")).toBeNull();
    await waitFor(async () =>
      expect(
        within(await row(tm.shared.title, "shared-docs"))
          .getByRole("switch", { name: "启用 shared-docs" })
          .getAttribute("aria-checked"),
      ).toBe("false"),
    );
  });

  it("覆盖项的值不合法：共享服务器按原定义显示并标出覆盖项错误，开关不可用", async () => {
    const platform = createMockPlatform();
    const f = await platform.mcpConfigRead();
    const servers = JSON.parse(f.text ?? "{}").mcpServers ?? {};
    await platform.mcpConfigWrite(
      JSON.stringify({ mcpServers: { ...servers, "shared-docs": { exposure: "nope" } } }),
      f.version,
    );
    setPlatformForTesting(platform);
    render(<CapabilitiesSettings />);
    openMcp();
    const shared = await row(tm.shared.title, "shared-docs");
    expect(shared.textContent).toContain(tm.invalid);
    expect(shared.textContent).toContain("exposure");
    expect(shared.textContent).toContain(tm.exposures.codemode);
    const sw = within(shared).getByRole("switch", { name: "启用 shared-docs" });
    expect(sw.getAttribute("aria-checked")).toBe("true");
    expect(sw.hasAttribute("disabled") || sw.getAttribute("data-disabled") !== null).toBe(true);
  });

  it("共享定义在页面打开后被改成停用：启停按冲突重新读取，再启用时写 enabled: true", async () => {
    const platform = setup();
    const read = platform.mcpConfigRead.bind(platform);
    const write = vi.spyOn(platform, "mcpConfigWrite");
    openMcp();
    const before = await row(tm.shared.title, "shared-docs");
    expect(
      within(before).getByRole("switch", { name: "启用 shared-docs" }).getAttribute("aria-checked"),
    ).toBe("true");
    // 之后的读取：~/.agents/mcp.json 已在别处把 shared-docs 停用
    vi.spyOn(platform, "mcpConfigRead").mockImplementation(async () => {
      const f = await read();
      return {
        ...f,
        agents: {
          path: f.agents?.path ?? "",
          error: null,
          text: JSON.stringify({ mcpServers: { "shared-docs": { command: "d", enabled: false } } }),
        },
      };
    });
    fireEvent.click(within(before).getByRole("switch", { name: "启用 shared-docs" }));
    expect(await screen.findByText(tm.conflict)).toBeTruthy();
    expect(write).not.toHaveBeenCalled();
    const after = await row(tm.shared.title, "shared-docs");
    const sw = within(after).getByRole("switch", { name: "启用 shared-docs" });
    expect(sw.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(sw);
    await waitFor(() => expect(write).toHaveBeenCalled());
    expect(
      JSON.parse((await platform.mcpConfigRead()).text ?? "").mcpServers["shared-docs"],
    ).toEqual({ enabled: true });
  });

  it("测试连接显示状态；需要登录的服务器登录后连上", async () => {
    const platform = setup();
    const login = vi.spyOn(platform, "mcpLogin");
    openMcp();
    fireEvent.click(await screen.findByRole("button", { name: tm.test }));
    const docs = await row(tm.title, "docs-auth");
    await waitFor(() => expect(docs.textContent).toContain(tm.states["needs-auth"]));
    expect((await row(tm.title, "filesystem")).textContent).toContain("已连接 · 2 个工具");
    fireEvent.click(within(docs).getByRole("button", { name: "登录 docs-auth" }));
    await waitFor(() => expect(login).toHaveBeenCalledWith("docs-auth"));
    expect(await screen.findByText("“docs-auth”已登录")).toBeTruthy();
  });

  it("用表单添加 stdio 服务器", async () => {
    const platform = setup();
    openMcp();
    fireEvent.click(await screen.findByRole("button", { name: tm.add }));
    const dialog = await screen.findByRole("dialog", { name: tm.dialog.addTitle });
    fireEvent.change(within(dialog).getByLabelText(tm.dialog.name), { target: { value: "git" } });
    fireEvent.change(within(dialog).getByLabelText(tm.dialog.command), {
      target: { value: 'uvx mcp-server-git --repository "C:\\my repo"' },
    });
    fireEvent.change(within(dialog).getByLabelText(tm.dialog.env), { target: { value: "A=1" } });
    fireEvent.click(within(dialog).getByRole("button", { name: tm.dialog.save }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const text = (await platform.mcpConfigRead()).text ?? "";
    expect(JSON.parse(text).mcpServers.git).toEqual({
      command: "uvx",
      args: ["mcp-server-git", "--repository", "C:\\my repo"],
      env: { A: "1" },
    });
    await row(tm.title, "git");
  });

  it("名字冲突与校验错误显示在对话框里", async () => {
    setup();
    openMcp();
    fireEvent.click(await screen.findByRole("button", { name: tm.add }));
    const dialog = await screen.findByRole("dialog", { name: tm.dialog.addTitle });
    fireEvent.change(within(dialog).getByLabelText(tm.dialog.name), {
      target: { value: "docs_auth" },
    });
    fireEvent.change(within(dialog).getByLabelText(tm.dialog.command), { target: { value: "x" } });
    fireEvent.click(within(dialog).getByRole("button", { name: tm.dialog.save }));
    expect((await within(dialog).findByRole("alert")).textContent).toContain("冲突");
  });

  it("表单添加不会替换同名服务器", async () => {
    setup();
    openMcp();
    fireEvent.click(await screen.findByRole("button", { name: tm.add }));
    const dialog = await screen.findByRole("dialog", { name: tm.dialog.addTitle });
    fireEvent.change(within(dialog).getByLabelText(tm.dialog.name), {
      target: { value: "filesystem" },
    });
    fireEvent.change(within(dialog).getByLabelText(tm.dialog.command), { target: { value: "x" } });
    fireEvent.click(within(dialog).getByRole("button", { name: tm.dialog.save }));
    expect((await within(dialog).findByRole("alert")).textContent).toContain("已有名为");
  });

  it("粘贴不带名字的单个条目：名称框在输入时不消失", async () => {
    const platform = setup();
    openMcp();
    fireEvent.click(await screen.findByRole("button", { name: tm.add }));
    const dialog = await screen.findByRole("dialog", { name: tm.dialog.addTitle });
    fireEvent.mouseDown(within(dialog).getByRole("tab", { name: tm.dialog.modes.json }));
    fireEvent.change(within(dialog).getByLabelText(tm.dialog.json), {
      target: { value: '{"url": "https://s.example/mcp"}' },
    });
    fireEvent.change(within(dialog).getByLabelText(tm.dialog.name), { target: { value: "s" } });
    fireEvent.change(within(dialog).getByLabelText(tm.dialog.name), { target: { value: "srv" } });
    fireEvent.click(within(dialog).getByRole("button", { name: tm.dialog.save }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const servers = JSON.parse((await platform.mcpConfigRead()).text ?? "").mcpServers;
    expect(servers.srv).toEqual({ url: "https://s.example/mcp" });
  });

  it("保存后清掉旧的测试结果", async () => {
    setup();
    openMcp();
    fireEvent.click(await screen.findByRole("button", { name: tm.test }));
    const fs = await row(tm.title, "filesystem");
    await waitFor(() => expect(fs.textContent).toContain("已连接"));
    fireEvent.click(within(fs).getByRole("switch", { name: "启用 filesystem" }));
    await waitFor(async () =>
      expect((await row(tm.title, "filesystem")).textContent).not.toContain("已连接"),
    );
  });

  it("编辑中文件被别处改过：关掉对话框并提示，不用旧条目覆盖", async () => {
    const platform = setup();
    openMcp();
    const docs = await row(tm.title, "docs-auth");
    fireEvent.click(within(docs).getByRole("button", { name: "编辑 docs-auth" }));
    const dialog = await screen.findByRole("dialog", { name: tm.dialog.editTitle });
    const current = await platform.mcpConfigRead();
    const changed = JSON.parse(current.text ?? "");
    changed.mcpServers["docs-auth"].oauth = { clientId: "new" };
    await platform.mcpConfigWrite(JSON.stringify(changed), current.version);
    fireEvent.change(within(dialog).getByLabelText(tm.dialog.description), {
      target: { value: "d" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: tm.dialog.save }));
    expect(await screen.findByText(tm.conflict)).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    const servers = JSON.parse((await platform.mcpConfigRead()).text ?? "").mcpServers;
    expect(servers["docs-auth"]).toEqual({
      url: "https://example.com/mcp",
      oauth: { clientId: "new" },
    });
  });

  it("编辑框打开后重新读取才完成：仍按打开时的版本保存，以冲突拒绝", async () => {
    const base = createMockPlatform();
    let mode: "ok" | "fail" | "defer" = "ok";
    let release = null as (() => void) | null;
    const platform = setup({
      mcpConfigRead: async () => {
        if (mode === "fail") throw new Error("读取失败");
        if (mode === "defer") await new Promise<void>((r) => (release = r));
        return base.mcpConfigRead();
      },
      mcpConfigWrite: (text, version) => base.mcpConfigWrite(text, version),
    });
    openMcp();
    const fs = await row(tm.title, "filesystem");
    // 别处改了 docs-auth；随后一次操作冲突，重新读取失败，界面保留旧内容
    const current = await base.mcpConfigRead();
    const changed = JSON.parse(current.text ?? "");
    changed.mcpServers["docs-auth"].oauth = { clientId: "new" };
    await base.mcpConfigWrite(JSON.stringify(changed), current.version);
    mode = "fail";
    fireEvent.click(within(fs).getByRole("switch", { name: "启用 filesystem" }));
    expect(await screen.findByText(tm.conflict)).toBeTruthy();
    // 点“重新读取”，请求还没完成时打开旧条目的编辑框
    mode = "defer";
    fireEvent.click(screen.getByRole("button", { name: tm.reload }));
    const docs = await row(tm.title, "docs-auth");
    fireEvent.click(within(docs).getByRole("button", { name: "编辑 docs-auth" }));
    const dialog = await screen.findByRole("dialog", { name: tm.dialog.editTitle });
    await waitFor(() => expect(release).not.toBeNull());
    mode = "ok";
    release?.();
    await waitFor(() => expect(screen.queryByRole("button", { name: tm.reload })).toBeNull());
    fireEvent.change(within(dialog).getByLabelText(tm.dialog.description), {
      target: { value: "d" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: tm.dialog.save }));
    expect(await screen.findByText(tm.conflict)).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const servers = JSON.parse((await platform.mcpConfigRead()).text ?? "").mcpServers;
    expect(servers["docs-auth"]).toEqual({
      url: "https://example.com/mcp",
      oauth: { clientId: "new" },
    });
  });

  it("编辑时在 JSON 里改的字段切回表单后保留", async () => {
    const platform = setup();
    openMcp();
    const fs = await row(tm.title, "filesystem");
    fireEvent.click(within(fs).getByRole("button", { name: "编辑 filesystem" }));
    const dialog = await screen.findByRole("dialog", { name: tm.dialog.editTitle });
    fireEvent.mouseDown(within(dialog).getByRole("tab", { name: tm.dialog.modes.json }));
    const json = within(dialog).getByLabelText(tm.dialog.json) as HTMLTextAreaElement;
    const entry = JSON.parse(json.value);
    fireEvent.change(json, { target: { value: JSON.stringify({ ...entry, timeout: 30 }) } });
    fireEvent.mouseDown(within(dialog).getByRole("tab", { name: tm.dialog.modes.form }));
    fireEvent.change(within(dialog).getByLabelText(tm.dialog.description), {
      target: { value: "files" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: tm.dialog.save }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const servers = JSON.parse((await platform.mcpConfigRead()).text ?? "").mcpServers;
    expect(servers.filesystem).toMatchObject({ timeout: 30, description: "files" });
  });

  it("粘贴 Claude Desktop 配置添加多个服务器", async () => {
    const platform = setup();
    openMcp();
    fireEvent.click(await screen.findByRole("button", { name: tm.add }));
    const dialog = await screen.findByRole("dialog", { name: tm.dialog.addTitle });
    fireEvent.mouseDown(within(dialog).getByRole("tab", { name: tm.dialog.modes.json }));
    fireEvent.change(within(dialog).getByLabelText(tm.dialog.json), {
      target: {
        value: JSON.stringify({
          mcpServers: { a: { command: "x" }, b: { url: "https://b.example/mcp" } },
        }),
      },
    });
    expect(dialog.textContent).toContain("将添加：a、b");
    fireEvent.click(within(dialog).getByRole("button", { name: tm.dialog.save }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const servers = JSON.parse((await platform.mcpConfigRead()).text ?? "").mcpServers;
    expect(Object.keys(servers)).toEqual(["filesystem", "docs-auth", "a", "b"]);
  });

  it("编辑保留表单不管的字段，可以改名", async () => {
    const platform = setup();
    const before = await platform.mcpConfigRead();
    const seeded = JSON.parse(before.text ?? "");
    seeded.mcpServers["docs-auth"].oauth = { clientId: "c" };
    await platform.mcpConfigWrite(JSON.stringify(seeded, null, 2), before.version);
    openMcp();
    const docs = await row(tm.title, "docs-auth");
    fireEvent.click(within(docs).getByRole("button", { name: "编辑 docs-auth" }));
    const dialog = await screen.findByRole("dialog", { name: tm.dialog.editTitle });
    fireEvent.change(within(dialog).getByLabelText(tm.dialog.name), { target: { value: "docs" } });
    fireEvent.click(within(dialog).getByRole("combobox", { name: tm.dialog.exposure }));
    fireEvent.click(screen.getByRole("option", { name: tm.exposures.direct }));
    fireEvent.click(within(dialog).getByRole("button", { name: tm.dialog.save }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const servers = JSON.parse((await platform.mcpConfigRead()).text ?? "").mcpServers;
    expect(Object.keys(servers)).toEqual(["filesystem", "docs"]);
    expect(servers.docs).toEqual({
      url: "https://example.com/mcp",
      oauth: { clientId: "c" },
      exposure: "direct",
    });
  });

  it("文件在别处被改过：重新读取并提示再操作一次", async () => {
    const platform = setup();
    openMcp();
    const fs = await row(tm.title, "filesystem");
    // 界面读出之后，别处改了文件
    const current = await platform.mcpConfigRead();
    await platform.mcpConfigWrite(
      JSON.stringify({ mcpServers: { filesystem: { command: "npx" }, other: { command: "y" } } }),
      current.version,
    );
    fireEvent.click(within(fs).getByRole("button", { name: "删除 filesystem" }));
    const dialog = await screen.findByRole("dialog", { name: "删除 MCP 服务器“filesystem”？" });
    fireEvent.click(within(dialog).getByRole("button", { name: t.deleteConfirm }));
    expect(await screen.findByText(tm.conflict)).toBeTruthy();
    await row(tm.title, "other");
  });

  it("mcp.json 无法解析时只读并可重新读取", async () => {
    setup({
      mcpConfigRead: async () => ({ path: "C:\\x\\mcp.json", text: "{", version: "v" }),
    });
    openMcp();
    expect(await screen.findByText(tm.parseFailed)).toBeTruthy();
    expect((screen.getByRole("button", { name: tm.add }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("entryFromForm", () => {
  const form = {
    name: "x",
    transport: "http" as const,
    command: "",
    env: "",
    cwd: "",
    url: " https://x/mcp ",
    headers: "Authorization: Bearer t",
    description: "",
    exposure: "codemode" as const,
  };

  it("换成 HTTP 时去掉 stdio 字段，保留 timeout 等其他字段", () => {
    expect(entryFromForm(form, { command: "a", args: ["b"], env: { A: "1" }, timeout: 5 })).toEqual(
      {
        timeout: 5,
        url: "https://x/mcp",
        headers: { Authorization: "Bearer t" },
      },
    );
  });

  it("表单文本没改动的环境变量、请求头与参数沿用原值", () => {
    const base = { command: "node", args: ["a b", "c\nd"], env: { TOKEN: " secret ", M: "x\ny" } };
    const stdio = {
      ...form,
      transport: "stdio" as const,
      command: 'node "a b" "c\nd"',
      env: "TOKEN= secret \nM=x\ny",
      url: "",
      headers: "",
    };
    // 与 formFrom 生成的文本一致时原样保留
    const kept = entryFromForm({ ...stdio, description: "d" }, base);
    expect(kept).toEqual({ ...base, description: "d" });
    const http = { url: "https://x/mcp", headers: { A: " v " } };
    expect(entryFromForm({ ...form, headers: "A:  v " }, http).headers).toEqual({ A: " v " });
    expect(entryFromForm({ ...form, headers: "A: w" }, http).headers).toEqual({ A: "w" });
  });

  it("换成 stdio 时去掉 oauth 与 auth；缺命令或地址时报错", () => {
    expect(
      entryFromForm(
        { ...form, transport: "stdio", command: "node a.js", exposure: "hidden" },
        { url: "https://x", oauth: {}, auth: { provider: "p" }, enabled: false },
      ),
    ).toEqual({ enabled: false, command: "node", args: ["a.js"], exposure: "hidden" });
    expect(() => entryFromForm({ ...form, transport: "stdio" }, undefined)).toThrow(
      tm.dialog.commandRequired,
    );
    expect(() => entryFromForm({ ...form, url: " " }, undefined)).toThrow(tm.dialog.urlRequired);
  });
});

describe("设置·能力中心·联网（ADR 0020）", () => {
  afterEach(() => setPlatformForTesting(undefined));
  const tw = t.web;

  it("默认开启；关闭后写入设置", async () => {
    const platform = setup();
    const set = vi.spyOn(platform, "webSettingsSet");
    const toggle = await screen.findByRole("switch", { name: tw.enabled });
    await waitFor(() => expect((toggle as HTMLInputElement).disabled).toBe(false));
    expect((toggle as HTMLInputElement).checked).toBe(true);
    fireEvent.click(toggle);
    await waitFor(() => expect(set).toHaveBeenCalledWith(false));
    await waitFor(() => expect((toggle as HTMLInputElement).checked).toBe(false));
  });

  it("保存失败时恢复原值并显示原因", async () => {
    setup({ webSettingsSet: async () => Promise.reject(new Error("磁盘已满")) });
    const toggle = await screen.findByRole("switch", { name: tw.enabled });
    await waitFor(() => expect((toggle as HTMLInputElement).disabled).toBe(false));
    fireEvent.click(toggle);
    expect(await screen.findByText("磁盘已满")).toBeTruthy();
    expect((toggle as HTMLInputElement).checked).toBe(true);
  });

  it("读取失败时不显示为已关闭，支持显式关闭联网", async () => {
    const set = vi.fn(async (enabled: boolean) => ({ enabled }));
    setup({
      webSettingsGet: async () => Promise.reject(new Error("文件被占用")),
      webSettingsSet: set,
    });
    expect(await screen.findByText("文件被占用")).toBeTruthy();
    // 未知状态：不显示误导性的关闭开关
    expect(screen.queryByRole("switch", { name: tw.enabled })).toBeNull();
    // 显式关闭联网会直接提交 false
    fireEvent.click(screen.getByRole("button", { name: tw.disable }));
    await waitFor(() => expect(set).toHaveBeenCalledWith(false));
    const toggle = await screen.findByRole("switch", { name: tw.enabled });
    expect((toggle as HTMLInputElement).checked).toBe(false);
  });

  it("读取失败后点击重试可恢复显示当前设置", async () => {
    let failRead = true;
    setup({
      webSettingsGet: async () => {
        if (failRead) throw new Error("权限不足");
        return { enabled: true };
      },
    });
    expect(await screen.findByText("权限不足")).toBeTruthy();
    expect(screen.queryByRole("switch", { name: tw.enabled })).toBeNull();
    failRead = false;
    fireEvent.click(screen.getByRole("button", { name: tw.retry }));
    const toggle = await screen.findByRole("switch", { name: tw.enabled });
    await waitFor(() => expect((toggle as HTMLInputElement).disabled).toBe(false));
    expect((toggle as HTMLInputElement).checked).toBe(true);
  });
});

describe("设置·能力中心·记忆（ADR 0029）", () => {
  afterEach(() => setPlatformForTesting(undefined));
  const tmem = t.memory;

  it("默认开启；关闭后写入设置，重新打开后恢复", async () => {
    const platform = setup();
    const set = vi.spyOn(platform, "memorySettingsSet");
    const toggle = await screen.findByRole("switch", { name: tmem.enabled });
    await waitFor(() => expect((toggle as HTMLInputElement).disabled).toBe(false));
    expect((toggle as HTMLInputElement).checked).toBe(true);
    fireEvent.click(toggle);
    await waitFor(() => expect(set).toHaveBeenCalledWith(false));
    await waitFor(() => expect((toggle as HTMLInputElement).checked).toBe(false));
    await waitFor(() => expect((toggle as HTMLInputElement).disabled).toBe(false));
    fireEvent.click(toggle);
    await waitFor(() => expect(set).toHaveBeenCalledWith(true));
    await waitFor(() => expect((toggle as HTMLInputElement).checked).toBe(true));
  });

  it("读取失败时不显示为已关闭，支持显式关闭记忆", async () => {
    const set = vi.fn(async (enabled: boolean) => ({ enabled }));
    setup({
      memorySettingsGet: async () => Promise.reject(new Error("文件被占用")),
      memorySettingsSet: set,
    });
    expect(await screen.findByText("文件被占用")).toBeTruthy();
    expect(screen.queryByRole("switch", { name: tmem.enabled })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: tmem.disable }));
    await waitFor(() => expect(set).toHaveBeenCalledWith(false));
    const toggle = await screen.findByRole("switch", { name: tmem.enabled });
    expect((toggle as HTMLInputElement).checked).toBe(false);
  });
});

describe("设置·能力中心·MCP：来自市场的服务器（ADR 0024 M2）", () => {
  afterEach(() => setPlatformForTesting(undefined));

  const tmk = strings.settings.market.mcp;
  const DIR = "C:\\Program Files\\Primus\\data\\users\\S-1-5-21-mock\\mcp\\amap-weather";

  it("不打开市场页也会在显示 MCP 配置前迁移启动路径与保存值", async () => {
    const old = "D:\\OldPrimus\\mcp\\amap-weather";
    const base = createMockPlatform();
    const platform = {
      ...base,
      ...createTestMarket({
        installed: [
          {
            kind: "mcp",
            name: "amap-weather",
            version: "1.0.0",
            sha256: "a".repeat(64),
            installedAt: 1,
            source: "official",
            dir: DIR,
            installedDir: old,
            broken: false,
            command: MOCK_NODE_EXE,
            runtime: "node",
            entry: "index.mjs",
          },
        ],
        env: { "amap-weather": { CONFIG: `${old}\\data` } },
      }),
    };
    const f = await platform.mcpConfigRead();
    const doc = JSON.parse(f.text ?? "{}");
    doc.mcpServers["amap-weather"] = {
      command: "D:\\OldPrimus\\node.exe",
      args: [`${old}\\index.mjs`],
      cwd: old,
      env: { CONFIG: `${old}\\data` },
    };
    await platform.mcpConfigWrite(JSON.stringify(doc), f.version);
    setPlatformForTesting(platform);
    render(<McpSettings />);
    await row(tm.title, "amap-weather");
    expect(
      JSON.parse((await platform.mcpConfigRead()).text ?? "{}").mcpServers["amap-weather"],
    ).toEqual({
      command: MOCK_NODE_EXE,
      args: [`${DIR}\\index.mjs`],
      cwd: DIR,
      env: { CONFIG: `${DIR}\\data` },
    });
    expect(await platform.marketEnvGet("amap-weather")).toEqual({ CONFIG: `${DIR}\\data` });
  });

  it("标出来源与版本，可更新到推荐版本（沿用保存的值）与卸载（不留残余）", async () => {
    const market = createTestMarket({
      installed: [
        {
          kind: "mcp",
          name: "amap-weather",
          version: "0.9.0",
          sha256: "a".repeat(64),
          installedAt: 1,
          source: "official",
          dir: DIR,
          broken: false,
          runtime: "node",
          entry: "index.mjs",
          server: "amap-weather",
          command: MOCK_NODE_EXE,
        },
      ],
      env: { "amap-weather": { AMAP_KEY: "saved-key" } },
    });
    const base = createMockPlatform();
    const platform = { ...base, ...market };
    const file = await platform.mcpConfigRead();
    const doc = JSON.parse(file.text ?? "{}");
    doc.mcpServers["amap-weather"] = {
      command: MOCK_NODE_EXE,
      args: [`${DIR}\\index.mjs`],
      cwd: DIR,
      env: { AMAP_KEY: "saved-key" },
    };
    await platform.mcpConfigWrite(JSON.stringify(doc, null, 2), file.version);
    setPlatformForTesting(platform);
    render(<CapabilitiesSettings />);
    openMcp();
    const li = await row(tm.title, "amap-weather");
    expect(await within(li).findByText("来自市场 · v0.9.0")).toBeTruthy();
    expect(li.textContent).not.toContain("filesystem");

    const install = vi.spyOn(platform, "marketInstall");
    fireEvent.click(
      await within(li).findByRole("button", { name: "把 amap-weather 更新到 v1.0.0" }),
    );
    await waitFor(() => expect(install).toHaveBeenCalledWith("mcp", "amap-weather", "1.0.0"));
    expect(await screen.findByText(/已把“高德天气”更新到 v1\.0\.0/)).toBeTruthy();
    const after = JSON.parse((await platform.mcpConfigRead()).text ?? "{}").mcpServers;
    expect(after["amap-weather"].env).toEqual({ AMAP_KEY: "saved-key" });

    const updated = await row(tm.title, "amap-weather");
    fireEvent.click(
      within(updated).getByRole("button", {
        name: tmk.uninstallLabel.replace("{name}", "amap-weather"),
      }),
    );
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("会删除 mcp.json 中的条目");
    fireEvent.click(within(dialog).getByRole("button", { name: t.deleteConfirm }));
    await waitFor(async () =>
      expect(
        JSON.parse((await platform.mcpConfigRead()).text ?? "{}").mcpServers["amap-weather"],
      ).toBeUndefined(),
    );
    expect(await platform.marketInstalledList()).toEqual([]);
    expect(await platform.marketEnvGet("amap-weather")).toEqual({});
    expect(screen.queryByText(/工作区|信任/)).toBeNull();
  });

  it("MCP 页签已有旧市场快照时，删除新安装的市场条目仍会重新核实来源并提示按卸载确认", async () => {
    const DIR = "C:\\Program Files\\Primus\\data\\users\\S-1-5-21-mock\\mcp\\datetime";
    const market = createTestMarket();
    const base = createMockPlatform();
    const platform = { ...base, ...market };
    // 先把 datetime 写进 mcp.json（此时市场已安装列表为空，MCP 页签挂载后拿到非空但未含 datetime 的 market 快照）
    const f = await platform.mcpConfigRead();
    const doc = JSON.parse(f.text ?? "{}");
    doc.mcpServers.datetime = {
      command: MOCK_NODE_EXE,
      args: [`${DIR}\\index.mjs`],
      cwd: DIR,
    };
    await platform.mcpConfigWrite(JSON.stringify(doc, null, 2), f.version);
    setPlatformForTesting(platform);
    render(<CapabilitiesSettings />);
    openMcp();
    const dtRow = await row(tm.title, "datetime");
    // 随后市场页签安装了 datetime（MCP 页签缓存的 market 快照已非空且仍旧）
    await platform.marketInstall("mcp", "datetime", "1.0.0");
    // 点击普通删除按钮：删除前重新核实 marketInstalledList，发现来自市场后阻止普通删除并提示按卸载确认
    fireEvent.click(within(dtRow).getByRole("button", { name: "删除 datetime" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: t.deleteConfirm }));
    expect((await screen.findByRole("alert")).textContent).toContain("是从市场安装的");
    // mcp.json 与安装目录均未被普通删除破坏
    expect(
      JSON.parse((await platform.mcpConfigRead()).text ?? "{}").mcpServers.datetime,
    ).toBeTruthy();
    expect((await platform.marketInstalledList()).some((i) => i.name === "datetime")).toBe(true);
  });
});
