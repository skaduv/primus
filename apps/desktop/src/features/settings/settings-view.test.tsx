import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useRouter } from "next/navigation";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Platform, type SessionSummary, setPlatformForTesting } from "@/lib/platform";
import { strings } from "@/lib/strings";
import { initialAppState, useAppStore } from "@/stores/app-store";
import { initialAppearance, useAppearanceStore } from "@/stores/appearance-store";
import { resetSettingsStoreForTesting, useSettingsStore } from "@/stores/settings-store";
import { groupFromSearch, SettingsView } from "./settings-view";

const t = strings.settings;

describe("设置页", () => {
  it("关于页展示产品名、介绍与仅浮动标志，不显示内核版本、tauri 或数据目录", async () => {
    setPlatformForTesting({
      settingsGet: async () => ({}),
      notificationSettingsGet: async () => ({
        turnComplete: "background",
        needsInput: true,
        sound: true,
      }),
      updateWatch: async () => {},
      appInfo: async () => ({
        appVersion: "0.1.8",
        coreVersion: "1.5.2",
        platform: "windows",
        runtime: "tauri",
        dataDir: "D:\\Primus\\data",
      }),
    } as unknown as Platform);
    const { container } = render(<SettingsView />);
    fireEvent.click(screen.getByRole("button", { name: t.groups.about }));
    expect(screen.getByRole("heading", { name: t.about.productName })).toBeTruthy();
    expect(screen.getByText(t.about.introduction)).toBeTruthy();
    expect(
      screen.getByText(
        (_, node) =>
          node?.tagName === "P" && node.textContent === t.about.introduction + t.about.description,
      ),
    ).toBeTruthy();
    expect(container.querySelector(".logo-assemble")).toBeTruthy();
    expect(container.querySelector(".logo-assemble-float-only")).toBeTruthy();
    expect(await screen.findByText("v0.1.8")).toBeTruthy();
    expect(screen.getByText("Windows")).toBeTruthy();
    expect(screen.queryByText("1.5.2")).toBeNull();
    expect(screen.queryByText("Core 版本")).toBeNull();
    expect(screen.queryByText(/tauri/i)).toBeNull();
    expect(screen.queryByText("数据目录")).toBeNull();
    expect(screen.queryByText("D:\\Primus\\data")).toBeNull();
    expect(screen.queryByText("打开目录")).toBeNull();
  });
  it("高级开关控制 SSH 表单，无示例或运行环境卡片，且校验、保存、删除与登录逻辑正确", async () => {
    render(<SettingsView />);
    fireEvent.click(screen.getByRole("button", { name: t.groups.advanced }));
    const ssh = t.ssh;
    expect(screen.queryByText("教学服务器")).toBeNull();
    expect(screen.queryByText("资源服务器")).toBeNull();
    expect(screen.queryByText("数据与运行环境")).toBeNull();
    expect(screen.getByText(ssh.emptyTitle)).toBeTruthy();

    const create = screen.getByRole("button", { name: ssh.create });
    expect(create.matches(":disabled")).toBe(true);
    fireEvent.click(screen.getByRole("switch", { name: ssh.enable }));
    expect(create.matches(":disabled")).toBe(false);
    fireEvent.click(create);
    const form = within(screen.getByRole("dialog"));
    for (const [label, value] of [
      [ssh.name, "测试服务器"],
      [ssh.address, "-oProxyCommand=evil"],
      [ssh.username, "teacher"],
    ] as const) {
      fireEvent.change(form.getByLabelText(label), { target: { value } });
    }
    fireEvent.click(form.getByRole("button", { name: ssh.add }));
    expect(screen.getByRole("status").textContent).toBe(ssh.invalidAddress);

    fireEvent.change(form.getByLabelText(ssh.address), { target: { value: "host;id" } });
    fireEvent.click(form.getByRole("button", { name: ssh.add }));
    expect(screen.getByRole("status").textContent).toBe(ssh.invalidAddress);

    fireEvent.change(form.getByLabelText(ssh.address), { target: { value: "test.example.com" } });
    fireEvent.click(form.getByRole("button", { name: ssh.add }));
    const serverRow = await screen.findByRole("button", { name: /测试服务器/ });
    fireEvent.click(serverRow);

    fireEvent.change(screen.getByLabelText(ssh.name), { target: { value: "生产服务器" } });
    fireEvent.click(screen.getByRole("button", { name: ssh.save }));
    expect(await screen.findByRole("status")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe(ssh.saved);

    fireEvent.change(screen.getByLabelText(ssh.password), {
      target: { value: "example-password" },
    });
    fireEvent.click(screen.getByRole("button", { name: ssh.login }));
    // 首次连接提示核对主机指纹，点击信任后完成认证并清空密码框
    const trustButton = await screen.findByRole("button", { name: ssh.trustAndConnect });
    fireEvent.click(trustButton);
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("连接成功"));
    expect((screen.getByLabelText(ssh.password) as HTMLInputElement).value).toBe("");
    expect(screen.getByRole("button", { name: ssh.clearPassword })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: ssh.delete }));
    expect(screen.queryByRole("button", { name: ssh.confirmDelete })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: ssh.confirmDelete }));
    expect(await screen.findByText(ssh.emptyTitle)).toBeTruthy();

    fireEvent.click(screen.getByRole("switch", { name: ssh.enable }));
    expect(create.matches(":disabled")).toBe(true);
  });

  it("SSH 保存失败时在对话框内展示错误并保留草稿可直接重试", async () => {
    let failOnce = true;
    const settingsSet = vi.fn(async (partial: Record<string, unknown>) => {
      if ("sshServers" in partial && failOnce) {
        failOnce = false;
        throw new Error("磁盘写入失败");
      }
    });
    setPlatformForTesting({
      settingsGet: async () => ({ advancedEnabled: true, sshServers: [] }),
      settingsSet,
    } as unknown as Platform);
    render(<SettingsView />);
    fireEvent.click(screen.getByRole("button", { name: t.groups.advanced }));
    const ssh = t.ssh;
    const create = await screen.findByRole("button", { name: ssh.create });
    await waitFor(() => expect(create.matches(":disabled")).toBe(false));
    fireEvent.click(create);

    const dialog = screen.getByRole("dialog");
    const form = within(dialog);
    fireEvent.change(form.getByLabelText(ssh.name), { target: { value: "重试服务器" } });
    fireEvent.change(form.getByLabelText(ssh.address), { target: { value: "retry.example.com" } });
    fireEvent.change(form.getByLabelText(ssh.username), { target: { value: "ops" } });
    fireEvent.click(form.getByRole("button", { name: ssh.add }));

    expect((await form.findByRole("alert")).textContent).toContain("磁盘写入失败");
    expect((form.getByLabelText(ssh.name) as HTMLInputElement).value).toBe("重试服务器");

    fireEvent.click(form.getByRole("button", { name: ssh.add }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await screen.findByRole("button", { name: /重试服务器/ })).toBeTruthy();
  });

  it("SSH 删除服务器时若清除凭据失败则保留配置并可重试，成功后才关闭对话框", async () => {
    let failClear = true;
    let storedServers = [
      { id: "srv-1", name: "测试机", address: "10.0.0.1", port: "22", username: "ops" },
    ];
    const sshClearSecret = vi.fn(async () => {
      if (failClear) {
        failClear = false;
        throw new Error("保险库清除失败");
      }
    });
    const settingsSet = vi.fn(async (partial: Record<string, unknown>) => {
      if (Array.isArray(partial.sshServers)) {
        storedServers = partial.sshServers as typeof storedServers;
      }
    });
    setPlatformForTesting({
      settingsGet: async () => ({ advancedEnabled: true, sshServers: storedServers }),
      settingsSet,
      sshCredentialStatus: async () => ({ "srv-1": true }),
      sshClearSecret,
    } as unknown as Platform);
    render(<SettingsView />);
    fireEvent.click(screen.getByRole("button", { name: t.groups.advanced }));
    const ssh = t.ssh;
    const row = await screen.findByRole("button", { name: /测试机/ });
    fireEvent.click(row);
    fireEvent.click(screen.getByRole("button", { name: ssh.delete }));
    fireEvent.click(screen.getByRole("button", { name: ssh.confirmDelete }));

    // 清除凭据失败：保留对话框、显示错误且未删除配置
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("保险库清除失败"));
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(settingsSet).not.toHaveBeenCalled();

    // 重试确认删除：清除成功后完成删除并关闭对话框
    fireEvent.click(screen.getByRole("button", { name: ssh.confirmDelete }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sshClearSecret).toHaveBeenCalledTimes(2);
    expect(settingsSet).toHaveBeenCalledWith({ sshServers: [] });
    expect(await screen.findByText(ssh.emptyTitle)).toBeTruthy();
  });

  it("滞后返回的 SSH 凭据状态查询不会覆盖刚完成的密码清除状态", async () => {
    let resolveStatus: ((map: Record<string, boolean>) => void) | undefined;
    let callCount = 0;
    const sshCredentialStatus = vi.fn(
      () =>
        new Promise<Record<string, boolean>>((resolve) => {
          callCount += 1;
          if (callCount === 1) {
            resolve({ "srv-1": true, "srv-2": true });
          } else {
            resolveStatus = resolve;
          }
        }),
    );
    const sshClearSecret = vi.fn(async () => {});
    const settingsSet = vi.fn(async () => {});
    setPlatformForTesting({
      settingsGet: async () => ({
        advancedEnabled: true,
        sshServers: [
          { id: "srv-1", name: "主机一", address: "10.0.0.1", port: "22", username: "ops" },
          { id: "srv-2", name: "主机二", address: "10.0.0.2", port: "22", username: "ops" },
        ],
      }),
      settingsSet,
      sshCredentialStatus,
      sshClearSecret,
    } as unknown as Platform);

    render(<SettingsView />);
    fireEvent.click(screen.getByRole("button", { name: t.groups.advanced }));
    const ssh = t.ssh;

    // 首次加载完成后，新增一台服务器触发第二次状态查询（保持挂起）
    await screen.findByRole("button", { name: /主机一/ });
    await waitFor(() => expect(sshCredentialStatus).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: ssh.create }));
    const addDialog = within(screen.getByRole("dialog"));
    fireEvent.change(addDialog.getByLabelText(ssh.name), { target: { value: "主机三" } });
    fireEvent.change(addDialog.getByLabelText(ssh.address), { target: { value: "10.0.0.3" } });
    fireEvent.change(addDialog.getByLabelText(ssh.username), { target: { value: "ops" } });
    fireEvent.click(addDialog.getByRole("button", { name: ssh.add }));
    await waitFor(() => expect(sshCredentialStatus).toHaveBeenCalledTimes(2));

    // 在第二次状态查询返回前清除主机一的密码
    fireEvent.click(await screen.findByRole("button", { name: /主机一/ }));
    const clearBtn = await screen.findByRole("button", { name: ssh.clearPassword });
    fireEvent.click(clearBtn);
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: ssh.clearPassword })).toBeNull(),
    );

    // 滞后的旧状态查询返回 srv-1: true，不得覆盖已清除状态
    resolveStatus?.({ "srv-1": true, "srv-2": true });
    await waitFor(() => expect(sshClearSecret).toHaveBeenCalledWith("srv-1"));
    expect(screen.queryByRole("button", { name: ssh.clearPassword })).toBeNull();
  });
  afterEach(() => {
    useAppearanceStore.setState(initialAppearance);
    useAppStore.setState(initialAppState);
    resetSettingsStoreForTesting();
    setPlatformForTesting(undefined);
  });

  it("列出第 18 章的全部分组与分类标题，默认显示通用", () => {
    render(<SettingsView />);
    const nav = screen.getByRole("navigation", { name: t.title });
    for (const label of Object.values(t.navSections)) expect(nav.textContent).toContain(label);
    for (const label of Object.values(t.groups)) expect(nav.textContent).toContain(label);
    expect(screen.getByRole("main", { name: t.groups.general })).toBeTruthy();
    expect(
      screen.getByRole("button", { name: t.groups.general }).getAttribute("aria-current"),
    ).toBe("page");
  });

  it.each(["usage", "capabilities"] as const)("可通过查询参数直接打开 %s 分组", (group) => {
    expect(groupFromSearch(`?group=${group}`)).toBe(group);
    expect(groupFromSearch("?group=nope")).toBeNull();
    expect(groupFromSearch("")).toBeNull();
    window.history.replaceState(null, "", `/settings/?group=${group}`);
    try {
      render(<SettingsView />);
      expect(screen.getByRole("main", { name: t.groups[group] }).textContent).toContain(
        group === "usage" ? t.usage.calls : t.capabilityExtras.tabs.skills,
      );
      expect(
        screen.getByRole("button", { name: t.groups[group] }).getAttribute("aria-current"),
      ).toBe("page");
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });

  it("能力中心是设置中的一个分组，可由 ?group=capabilities 直接打开", async () => {
    expect(groupFromSearch("?group=capabilities")).toBe("capabilities");
    window.history.replaceState(null, "", "/settings/?group=capabilities");
    render(<SettingsView />);
    const main = screen.getByRole("main", { name: t.groups.capabilities });
    expect(
      await within(main).findByRole("tab", { name: t.capabilityExtras.tabs.skills }),
    ).toBeTruthy();
    window.history.replaceState(null, "", "/");
  });

  it("Agent 页不再提供任务执行偏好，读写回复风格、默认语言、计划模式与自动压缩", async () => {
    const settingsSet = vi.fn(async () => {});
    setPlatformForTesting({
      settingsGet: async () => ({}),
      settingsSet,
      speechAvailable: async () => true,
      providersList: async () => [],
      modelsGet: async () => ({
        version: 1,
        models: [],
        defaultModel: null,
        compactionModel: null,
        titleModel: null,
        error: null,
      }),
      modelsWatch: async () => {},
    } as unknown as Platform);
    expect(groupFromSearch("?group=models")).toBe("agent");
    render(<SettingsView />);
    fireEvent.click(screen.getByRole("button", { name: t.groups.agent }));
    const pickOption = (name: string, option: string) => {
      const trigger = screen.getByRole("combobox", { name });
      expect((trigger as HTMLButtonElement).disabled).toBe(false);
      fireEvent.click(trigger);
      fireEvent.click(screen.getByRole("option", { name: option }));
      return trigger;
    };

    expect(screen.queryByRole("combobox", { name: "任务执行偏好" })).toBeNull();

    const styleSelect = pickOption(t.agent.replyStyle, "简洁");
    expect(styleSelect.textContent).toContain("简洁");
    expect(useSettingsStore.getState().agentReplyStyle).toBe("简洁");

    const langSelect = pickOption(t.agent.replyLanguage, "English");
    expect(langSelect.textContent).toContain("English");
    expect(useSettingsStore.getState().agentReplyLanguage).toBe("English");

    const planSelect = pickOption(t.agent.plan, "开启");
    expect(planSelect.textContent).toContain("开启");
    expect(useSettingsStore.getState().agentPlanMode).toBe("开启");

    const compactionSwitch = screen.getByRole("switch", { name: t.agent.autoCompaction });
    fireEvent.click(compactionSwitch);
    await waitFor(() => expect(settingsSet).toHaveBeenCalledWith({ autoCompaction: false }));
  });

  it("进入设置页再退出后，保持当前选择的权限模式不被历史 settings.json 覆盖", async () => {
    useAppStore.getState().setPermissionMode("full");
    setPlatformForTesting({
      settingsGet: async () => ({ permissionMode: "ask", minimizeToTray: true }),
      notificationSettingsGet: async () => ({
        turnComplete: "background",
        needsInput: true,
        sound: true,
      }),
    } as unknown as Platform);

    render(<SettingsView />);
    await waitFor(() => expect(useSettingsStore.getState().loaded).toBe(true));
    expect(useSettingsStore.getState().minimizeToTray).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: t.back }));
    expect(useRouter().push).toHaveBeenCalledWith("/");
    expect(useAppStore.getState().permissionMode).toBe("full");
  });

  it("归档页仅展示归档命中，恢复直接保存，删除需要确认", async () => {
    const session: SessionSummary = {
      id: "archived",
      path: "/test/archived.jsonl",
      name: "教学笔记",
      title: "",
      workspace: "/test",
      createdAt: 1,
      updatedAt: 2,
      messageCount: 2,
      archived: true,
    };
    const other = {
      ...session,
      id: "other",
      path: "/test/other.jsonl",
      workspace: "/chat",
      name: "归档课件",
    };
    const sessionSearch = vi.fn(async (workspace: string | null, _query: string) =>
      [session, other, { ...session, name: "普通聊天", archived: false }].filter(
        (item) => workspace === null || item.workspace === workspace,
      ),
    );
    const sessionArchive = vi.fn(async () => {});
    const sessionDelete = vi.fn(async () => {});
    const platform: Partial<Platform> = {
      sessionSearch,
      sessionArchive,
      sessionDelete,
      workspaceList: async () => [
        { path: "/test", name: "教学项目", trusted: true, needsTrust: false },
      ],
      sessionDefaultWorkspace: async () => "/chat",
    };
    setPlatformForTesting(platform as Platform);
    render(<SettingsView />);

    fireEvent.click(screen.getByRole("button", { name: t.groups.archived }));
    fireEvent.change(screen.getByRole("searchbox", { name: t.archived.search }), {
      target: { value: "课" },
    });
    expect(screen.queryByRole("button", { name: strings.layout.searchSessions })).toBeNull();
    expect(await screen.findByText(session.name ?? "")).toBeTruthy();
    expect(sessionSearch).toHaveBeenCalledWith(null, "课");
    expect(screen.queryByText("普通聊天")).toBeNull();

    const selectMenu = async (button: string, item: string) => {
      fireEvent.keyDown(screen.getByRole("button", { name: button }), { key: "Enter" });
      fireEvent.click(await screen.findByRole("menuitemradio", { name: item }));
    };
    await selectMenu(t.archived.allProjects, "教学项目");
    await waitFor(() => expect(sessionSearch).toHaveBeenCalledWith("/test", "课"));
    expect(await screen.findByText(session.name ?? "")).toBeTruthy();
    expect(screen.queryByText(other.name)).toBeNull();
    await selectMenu("教学项目", t.archived.chats);
    expect(await screen.findByText(other.name)).toBeTruthy();
    expect(screen.queryByText(session.name ?? "")).toBeNull();
    await selectMenu(t.archived.chats, t.archived.allProjects);
    expect(await screen.findByText(session.name ?? "")).toBeTruthy();
    expect(await screen.findByText(other.name)).toBeTruthy();
    await selectMenu(t.archived.allChats, t.archived.alphabetical);
    expect(screen.getByRole("button", { name: t.archived.allChats })).toBeTruthy();
    await selectMenu(t.archived.allChats, t.archived.updated);

    const [restore] = screen.getAllByRole("button", { name: t.archived.restore });
    if (!restore) throw new Error("缺少恢复按钮");
    fireEvent.click(restore);
    await screen.findByText(t.archived.restored);
    expect(sessionArchive).toHaveBeenCalledWith(session.path, false);

    fireEvent.click(screen.getByRole("button", { name: strings.sessions.delete }));
    expect(sessionDelete).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: strings.sessions.deleteConfirm }));
    await screen.findByText(t.archived.deleted);
    expect(sessionDelete).toHaveBeenCalledWith(other.path);
  });

  it("启动开关通过 settingsSet 持久化保存；未实现的“恢复工作区”不显示", async () => {
    const settingsSet = vi.fn(async () => {});
    setPlatformForTesting({
      settingsGet: async () => ({ minimizeToTray: false }),
      settingsSet,
    } as unknown as Platform);
    render(<SettingsView />);
    expect(screen.queryByRole("switch", { name: /工作区/ })).toBeNull();
    const traySwitch = screen.getByRole("switch", { name: t.minimizeToTray }) as HTMLInputElement;
    expect(traySwitch.disabled).toBe(false);
    fireEvent.click(traySwitch);
    await waitFor(() => expect(settingsSet).toHaveBeenCalledWith({ minimizeToTray: true }));
    expect(useSettingsStore.getState().minimizeToTray).toBe(true);
  });

  it("通用里有通知与提示音设置", async () => {
    render(<SettingsView />);
    expect(screen.getByText(t.notifications)).toBeTruthy();
    const sound = (await screen.findByRole("switch", { name: t.notify.sound })) as HTMLInputElement;
    await waitFor(() => expect(sound.disabled).toBe(false));
  });

  it("主题选项写入外观设置", () => {
    render(<SettingsView />);
    const dark = screen.getByRole("tab", { name: t.themes.dark });
    // Radix Tabs 在 mousedown 时切换
    fireEvent.mouseDown(dark);
    expect(useAppearanceStore.getState().theme).toBe("dark");
    expect(dark.getAttribute("aria-selected")).toBe("true");
  });

  it("玻璃效果滑块显示当前着色程度", () => {
    useAppearanceStore.setState({ glassTint: 0.6 });
    render(<SettingsView />);
    const slider = screen.getByRole("slider", { name: t.glass }) as HTMLInputElement;
    expect(slider.value).toBe("60");
    expect(screen.getByText("60%")).toBeTruthy();
    fireEvent.change(slider, { target: { value: "20" } });
    expect(useAppearanceStore.getState().glassTint).toBe(0.2);
    expect(screen.getByText("20%")).toBeTruthy();
  });

  it("侧栏支持方向键与 Home/End 切换分组并展示分组说明", () => {
    render(<SettingsView />);
    const general = screen.getByRole("button", { name: t.groups.general });
    expect(screen.getByText(t.groupDescriptions.general)).toBeTruthy();

    fireEvent.keyDown(general, { key: "ArrowDown" });
    const account = screen.getByRole("button", { name: t.groups.account });
    expect(account.getAttribute("aria-current")).toBe("page");
    expect(screen.getByText(t.groupDescriptions.account)).toBeTruthy();

    fireEvent.keyDown(account, { key: "End" });
    const about = screen.getByRole("button", { name: t.groups.about });
    expect(about.getAttribute("aria-current")).toBe("page");
    expect(screen.getByText(t.groupDescriptions.about)).toBeTruthy();

    fireEvent.keyDown(about, { key: "Home" });
    expect(general.getAttribute("aria-current")).toBe("page");
  });

  it("定时任务为空时新建按钮在正文居中，有任务时移至页头右上角并可触发新建", async () => {
    render(<SettingsView />);
    fireEvent.click(screen.getByRole("button", { name: t.groups.schedules }));
    const main = screen.getByRole("main", { name: t.groups.schedules });
    const header = within(main).getByRole("banner");

    const centerCreate = await within(main).findByRole("button", {
      name: strings.schedules.create,
    });
    expect(within(header).queryByRole("button", { name: strings.schedules.create })).toBeNull();

    fireEvent.click(centerCreate);
    fireEvent.change(screen.getByLabelText(strings.schedules.form.name), {
      target: { value: "晨报" },
    });
    fireEvent.change(screen.getByLabelText(strings.schedules.form.prompt), {
      target: { value: "总结昨日进展" },
    });
    fireEvent.click(screen.getByLabelText(strings.schedules.form.fullAck));
    fireEvent.click(screen.getByRole("button", { name: strings.schedules.form.save }));

    expect(await screen.findByText("晨报")).toBeTruthy();
    const headerCreate = await within(header).findByRole("button", {
      name: strings.schedules.create,
    });
    expect(within(main).getAllByRole("button", { name: strings.schedules.create })).toHaveLength(1);

    // 点右上角新建打开表单，编辑态隐藏页头新建按钮
    fireEvent.click(headerCreate);
    expect(screen.getByText(strings.schedules.form.newTitle)).toBeTruthy();
    expect(within(header).queryByRole("button", { name: strings.schedules.create })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: strings.schedules.form.cancel }));
    expect(
      await within(header).findByRole("button", { name: strings.schedules.create }),
    ).toBeTruthy();
  });

  it("归档列表为空时仅提示没有已归档的聊天，不显示归档引导说明", async () => {
    setPlatformForTesting({
      sessionListArchived: async () => [],
      workspaceList: async () => [],
      sessionDefaultWorkspace: async () => "/chat",
    } as unknown as Platform);
    render(<SettingsView />);
    fireEvent.click(screen.getByRole("button", { name: t.groups.archived }));
    expect(await screen.findByText(t.archived.emptyList)).toBeTruthy();
    expect(screen.queryByText(/在主界面会话菜单中选择/)).toBeNull();
  });

  it("返回按钮回到主界面", () => {
    render(<SettingsView />);
    fireEvent.click(screen.getByRole("button", { name: t.back }));
    expect(useRouter().push).toHaveBeenCalledWith("/");
  });
});
