import type { CoreBatch } from "@primus/protocol";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useRouter } from "next/navigation";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePreviewStore } from "@/features/files/preview-store";
import {
  CORE_NOT_RUNNING,
  type ModelsInfo,
  PlatformError,
  type SpeechEvent,
  setPlatformForTesting,
} from "@/lib/platform";
import { createMockPlatform } from "@/lib/platform/mock";
import { WRITE_TAG } from "@/lib/platform/mock/scenario";
import { strings } from "@/lib/strings";
import { initialAppState, useAppStore } from "@/stores/app-store";
import { ChatPanel, indexText } from "./chat-panel";
import { useChatSession } from "./use-chat-session";
import { UserBubble } from "./user-bubble";

/**
 * 悬停直到出现统一 Tooltip，返回它（role="tooltip"）。对话区在流式输出时会自动滚动，
 * Radix 的提示遇到祖先滚动就关闭，所以每轮先移开再悬停，直到提示出现。
 */
async function hoverForTooltip(get: () => Element): Promise<HTMLElement> {
  let tip: HTMLElement | null = null;
  await waitFor(
    () => {
      // 每轮重新取元素：消息列表重渲染时元素可能已被替换
      const el = get();
      // 只认这个元素的提示（经 aria-describedby 关联），别处同时打开的提示不算
      const id = el.closest("[data-state]")?.getAttribute("aria-describedby");
      tip = id ? document.getElementById(id) : null;
      if (tip) return;
      fireEvent.pointerLeave(el, { pointerType: "mouse" });
      fireEvent.pointerMove(el, { pointerType: "mouse" });
      throw new Error("tooltip not open yet");
    },
    { interval: 400, timeout: 4000 },
  );
  return tip as unknown as HTMLElement;
}

/** 用户消息的 prompt（不含 primus-guard 的 /primus-mode 等扩展命令） */
const isUserPrompt = (r: { type: string; message?: unknown }) =>
  r.type === "prompt" && !String(r.message ?? "").startsWith("/primus-");

const t = strings.chat;

/** 打开“+”菜单 */
async function openAddMenu() {
  fireEvent.keyDown(await screen.findByRole("button", { name: t.add.title }), { key: "Enter" });
}

/** 从“+”菜单选“文件”（mock 对话框返回固定的几个文件） */
async function pickFilesFromMenu() {
  await openAddMenu();
  fireEvent.click(await screen.findByRole("menuitem", { name: t.add.files }));
}

describe("对话区（mock 事件流）", () => {
  beforeEach(() => setPlatformForTesting(createMockPlatform({ intervalMs: 1, batchSize: 50 })));
  afterEach(() => {
    setPlatformForTesting(undefined);
    useAppStore.setState(initialAppState);
  });

  it("未选择工作区时输入框上方显示选择文件夹；选好后收起并在工具栏显示工作区", async () => {
    render(<ChatPanel />);
    const bar = screen.getByRole("button", { name: new RegExp(t.chooseFolder) });
    fireEvent.keyDown(bar, { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: /示例工作区/ }));
    await waitFor(() => expect(useAppStore.getState().workspace?.name).toBe("示例工作区"));
    expect(screen.queryByRole("button", { name: new RegExp(t.chooseFolder) })).toBeNull();
    expect(screen.getByRole("button", { name: "示例工作区" })).toBeTruthy();
    // 名称左侧的关闭按钮取消已选工作区，选择文件夹栏重新出现
    fireEvent.click(
      screen.getByRole("button", { name: new RegExp(`${t.clearWorkspace}.*示例工作区`) }),
    );
    await waitFor(() => expect(useAppStore.getState().workspace).toBeNull());
    expect(screen.getByRole("button", { name: new RegExp(t.chooseFolder) })).toBeTruthy();
  });

  it("发送消息后流式显示回答，结束后恢复发送按钮", async () => {
    render(<ChatPanel />);
    expect(screen.getByText(t.previewBadge)).toBeTruthy();

    const input = screen.getByRole("textbox", { name: t.inputLabel });
    fireEvent.change(input, { target: { value: "你好" } });
    fireEvent.keyDown(input, { key: "Enter" });

    // 发送成功后才清空输入
    await waitFor(() => expect((input as HTMLTextAreaElement).value).toBe(""));
    await screen.findByRole("article", { name: t.you });
    await waitFor(() => expect(screen.getByText(/mock 平台/)).toBeTruthy());
    // 工具调用收进工作过程：结束后收起成“用时 …”，展开后看到“已读取 路径”一行
    const expand = await screen.findByRole("button", { name: t.work.expand });
    fireEvent.click(expand);
    expect((await screen.findAllByText(new RegExp(t.work.tools.read.done))).length).toBeGreaterThan(
      0,
    );
    await waitFor(() => expect(screen.getByRole("button", { name: t.send })).toBeTruthy());
  });

  it("一轮结束后即使写入了文件，也不会自动打开右栏预览", async () => {
    usePreviewStore.setState({ path: null, seq: 0 });
    useAppStore.getState().setInspectorPanelOpen(false);
    // 记录分多帧到达：界面能看到“运行中 → 空闲”的变化
    setPlatformForTesting(createMockPlatform({ intervalMs: 16, batchSize: 4 }));
    render(<ChatPanel />);
    const input = screen.getByRole("textbox", { name: t.inputLabel });
    fireEvent.change(input, { target: { value: `${WRITE_TAG} 记一下` } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(screen.getByText(/已在工作区写入 notes\.md/)).toBeTruthy(), {
      timeout: 8000,
    });
    await waitFor(() => expect(screen.getByRole("button", { name: t.send })).toBeTruthy());
    expect(usePreviewStore.getState().path).toBeNull();
    expect(useAppStore.getState().inspectorPanelOpen).toBe(false);
  }, 10_000);

  it("没有可用的模型时禁止发送，可去设置添加渠道，推送新配置后恢复", async () => {
    const base = createMockPlatform({ intervalMs: 1, batchSize: 50 });
    const ok = await base.modelsGet();
    let push: ((info: ModelsInfo) => void) | undefined;
    setPlatformForTesting({
      ...base,
      modelsGet: async () => ({
        ...ok,
        models: [],
        defaultModel: null,
        compactionModel: null,
        titleModel: null,
        error: "还没有可用的模型：请在设置中添加模型渠道并获取模型列表",
      }),
      modelsWatch: async (onChange) => {
        push = onChange;
      },
    });
    render(<ChatPanel />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(t.modelConfigUnavailable);
    expect(alert.textContent).toContain("添加模型渠道");
    const input = screen.getByRole("textbox", { name: t.inputLabel });
    fireEvent.change(input, { target: { value: "你好" } });
    expect((screen.getByRole("button", { name: t.send }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(input, { key: "Enter" });
    expect((input as HTMLTextAreaElement).value).toBe("你好");

    fireEvent.click(screen.getByRole("button", { name: t.openModelSettings }));
    expect(useRouter().push).toHaveBeenCalledWith("/settings/?group=models");
    // 在设置里添加渠道后经 models_watch 推送新配置
    await waitFor(() => expect(push).toBeDefined());
    act(() => push?.(ok));
    await waitFor(() => expect(screen.queryByText(t.modelConfigUnavailable)).toBeNull());
    expect((screen.getByRole("button", { name: t.send }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it("Core 拒绝 prompt 时显示错误并保留草稿", async () => {
    const base = createMockPlatform({ intervalMs: 1, batchSize: 50 });
    let deliver: ((b: CoreBatch) => void) | undefined;
    setPlatformForTesting({
      ...base,
      sessionOpen: async (_path, _model, onBatch) => {
        deliver = onBatch;
        return { sessionKey: "k" } as Awaited<ReturnType<typeof base.sessionOpen>>;
      },
      coreSend: async (sessionKey, record) => {
        deliver?.({
          sessionKey,
          seq: 1,
          dropped: 0,
          records: [
            {
              type: "response",
              id: record.id,
              command: record.type,
              success: false,
              error: "拒绝",
            },
          ],
        });
      },
    });
    render(<ChatPanel />);
    const input = screen.getByRole("textbox", { name: t.inputLabel });
    fireEvent.change(input, { target: { value: "你好" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect((input as HTMLTextAreaElement).value).toBe("你好");
  });

  it("命令 10 秒无响应时提示内核无响应，重启内核后恢复", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let stalled = true;
      const base = createMockPlatform({
        intervalMs: 1,
        batchSize: 50,
        stallCommand: (cmd) => stalled && isUserPrompt(cmd),
      });
      const coreRestart = vi.fn(async () => {
        stalled = false;
      });
      const coreSend = vi.fn(base.coreSend);
      setPlatformForTesting({ ...base, coreSend, coreRestart });
      render(<ChatPanel />);
      const input = screen.getByRole("textbox", { name: t.inputLabel });
      fireEvent.change(input, { target: { value: "你好" } });
      fireEvent.keyDown(input, { key: "Enter" });

      await vi.advanceTimersByTimeAsync(10_000);
      expect(await screen.findByText(t.unresponsive)).toBeTruthy();
      // 超时提示来自集中管理的文案，不显示原始命令名
      expect(screen.getByText(t.responseTimeout)).toBeTruthy();
      expect((input as HTMLTextAreaElement).value).toBe("你好"); // 保留草稿
      // 超时的 prompt 可能已被受理：恢复前禁止重发
      const sendButton = screen.getByRole("button", { name: t.send }) as HTMLButtonElement;
      expect(sendButton.disabled).toBe(true);
      const sentBefore = coreSend.mock.calls.length;
      fireEvent.keyDown(input, { key: "Enter" });
      fireEvent.click(sendButton);
      await vi.advanceTimersByTimeAsync(0);
      expect(coreSend).toHaveBeenCalledTimes(sentBefore);
      expect(coreSend.mock.calls.filter(([, r]) => isUserPrompt(r))).toHaveLength(1);

      fireEvent.click(screen.getByRole("button", { name: t.restartCore }));
      await waitFor(() => expect(coreRestart).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(screen.queryByText(t.unresponsive)).toBeNull());
      // 重启不留下错误提示，可以再次发送
      expect(screen.queryByRole("alert")).toBeNull();
      expect(sendButton.disabled).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("内核未运行时提示已停止并提供重启，重启后可继续发送", async () => {
    let stopped = true;
    const base = createMockPlatform({ intervalMs: 1, batchSize: 50 });
    const coreSend = vi.fn(async (key: string, record: Parameters<typeof base.coreSend>[1]) => {
      if (stopped) throw new PlatformError("会话的内核未运行，请重启内核：k", CORE_NOT_RUNNING);
      return base.coreSend(key, record);
    });
    const coreRestart = vi.fn(async () => {
      stopped = false;
    });
    setPlatformForTesting({ ...base, coreSend, coreRestart });
    render(<ChatPanel />);
    const input = screen.getByRole("textbox", { name: t.inputLabel });
    fireEvent.change(input, { target: { value: "你好" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(await screen.findByText(t.coreStopped)).toBeTruthy();
    expect(screen.getByText(t.coreStoppedHint)).toBeTruthy();
    expect(screen.queryByText(t.unresponsive)).toBeNull();
    expect((input as HTMLTextAreaElement).value).toBe("你好"); // 保留草稿
    const sendButton = screen.getByRole("button", { name: t.send }) as HTMLButtonElement;
    expect(sendButton.disabled).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: t.restartCore }));
    await waitFor(() => expect(coreRestart).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByText(t.coreStopped)).toBeNull());
    expect(screen.queryByRole("alert")).toBeNull();
    expect(sendButton.disabled).toBe(false);
    fireEvent.click(sendButton);
    // 内核未运行时权限模式同步就已失败，第一次的用户消息不会发出；重启后的这次才发出
    await waitFor(() =>
      expect(coreSend.mock.calls.filter(([, r]) => isUserPrompt(r))).toHaveLength(1),
    );
    // 重启后的发送才到达 mock：其回复应渲染到会话中
    await waitFor(() => expect(screen.getByText(/mock 平台/)).toBeTruthy());
    expect(screen.queryByText(t.coreStopped)).toBeNull();
  });

  it("重启后重建时内核未运行：提示已停止而不是无响应，保留重启入口", async () => {
    let stopped = true;
    const base = createMockPlatform({ intervalMs: 1, batchSize: 50 });
    const coreSend = vi.fn(async (key: string, record: Parameters<typeof base.coreSend>[1]) => {
      if (stopped) throw new PlatformError("会话的内核未运行，请重启内核：k", CORE_NOT_RUNNING);
      return base.coreSend(key, record);
    });
    // 重启“成功”但新进程随即退出：重建请求仍得到 coreNotRunning
    const coreRestart = vi.fn(async () => {});
    setPlatformForTesting({ ...base, coreSend, coreRestart });
    render(<ChatPanel />);
    const input = screen.getByRole("textbox", { name: t.inputLabel });
    fireEvent.change(input, { target: { value: "你好" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(await screen.findByText(t.coreStopped)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: t.restartCore }));
    await waitFor(() => expect(coreRestart).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(coreSend.mock.calls.some(([, r]) => r.type === "get_messages")).toBe(true),
    );
    await waitFor(() => expect(screen.getByText(t.coreStopped)).toBeTruthy());
    expect(screen.queryByText(t.unresponsive)).toBeNull();
    const sendButton = screen.getByRole("button", { name: t.send }) as HTMLButtonElement;
    expect(sendButton.disabled).toBe(true);
    expect(screen.getByRole("button", { name: t.restartCore })).toBeTruthy();
    stopped = false;
  });

  it("其他发送错误只显示错误文案，不锁定发送", async () => {
    const base = createMockPlatform({ intervalMs: 1, batchSize: 50 });
    const coreSend = vi.fn(async () => {
      throw new PlatformError("写入失败", undefined);
    });
    setPlatformForTesting({ ...base, coreSend });
    render(<ChatPanel />);
    const input = screen.getByRole("textbox", { name: t.inputLabel });
    fireEvent.change(input, { target: { value: "你好" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(await screen.findByText("写入失败")).toBeTruthy();
    expect(screen.queryByText(t.coreStopped)).toBeNull();
    expect(screen.queryByRole("button", { name: t.restartCore })).toBeNull();
    const sendButton = screen.getByRole("button", { name: t.send }) as HTMLButtonElement;
    expect(sendButton.disabled).toBe(false);
  });

  it("重启失败时保留已停止提示与重启入口", async () => {
    const base = createMockPlatform({ intervalMs: 1, batchSize: 50 });
    const coreSend = vi.fn(async () => {
      throw new PlatformError("会话的内核未运行，请重启内核：k", CORE_NOT_RUNNING);
    });
    const coreRestart = vi.fn(async () => {
      throw new PlatformError("内核 1 分钟内连续崩溃 3 次", undefined);
    });
    setPlatformForTesting({ ...base, coreSend, coreRestart });
    render(<ChatPanel />);
    const input = screen.getByRole("textbox", { name: t.inputLabel });
    fireEvent.change(input, { target: { value: "你好" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(await screen.findByText(t.coreStopped)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: t.restartCore }));
    await waitFor(() => expect(coreRestart).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("内核 1 分钟内连续崩溃 3 次")).toBeTruthy();
    expect(screen.getByText(t.coreStopped)).toBeTruthy();
    const restartButton = screen.getByRole("button", { name: t.restartCore }) as HTMLButtonElement;
    await waitFor(() => expect(restartButton.disabled).toBe(false));
  });

  it("重启进行中按钮禁用，连点只重启一次", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let stalled = true;
      const base = createMockPlatform({
        intervalMs: 1,
        batchSize: 50,
        stallCommand: (cmd) => stalled && isUserPrompt(cmd),
      });
      let finishRestart: (() => void) | undefined;
      const coreRestart = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finishRestart = () => {
              stalled = false;
              resolve();
            };
          }),
      );
      setPlatformForTesting({ ...base, coreRestart });
      render(<ChatPanel />);
      const input = screen.getByRole("textbox", { name: t.inputLabel });
      fireEvent.change(input, { target: { value: "你好" } });
      fireEvent.keyDown(input, { key: "Enter" });
      await vi.advanceTimersByTimeAsync(10_000);
      const restartButton = (await screen.findByRole("button", {
        name: t.restartCore,
      })) as HTMLButtonElement;

      fireEvent.click(restartButton);
      fireEvent.click(restartButton);
      await waitFor(() => expect(restartButton.disabled).toBe(true));
      fireEvent.click(restartButton);
      expect(coreRestart).toHaveBeenCalledTimes(1);

      finishRestart?.();
      await waitFor(() => expect(screen.queryByText(t.unresponsive)).toBeNull());
      expect(coreRestart).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("alert")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("重启后重建失败保持无响应，之后缺口触发的重建成功即解除锁定", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const base = createMockPlatform({ intervalMs: 1, batchSize: 50 });
      let deliver: ((b: CoreBatch) => void) | undefined;
      let seq = 0;
      let phase: "stall" | "failResync" | "ok" = "stall";
      const respond = (sessionKey: string, id: string, command: string, success: boolean) => {
        seq += 1;
        deliver?.({
          sessionKey,
          seq,
          dropped: 0,
          records: [
            success
              ? { type: "response", id, command, success: true, data: {} }
              : { type: "response", id, command, success: false, error: "未就绪" },
          ] as CoreBatch["records"],
        });
      };
      const coreRestart = vi.fn(async () => {
        phase = "failResync";
      });
      setPlatformForTesting({
        ...base,
        coreRestart,
        sessionOpen: async (_path, _model, onBatch) => {
          deliver = onBatch;
          return { sessionKey: "k" } as Awaited<ReturnType<typeof base.sessionOpen>>;
        },
        coreSend: async (sessionKey, record) => {
          const { id, type } = record as { id: string; type: string };
          if (phase === "stall") return;
          queueMicrotask(() => respond(sessionKey, id, type, phase === "ok"));
        },
      });
      render(<ChatPanel />);
      const input = screen.getByRole("textbox", { name: t.inputLabel });
      fireEvent.change(input, { target: { value: "你好" } });
      fireEvent.keyDown(input, { key: "Enter" });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await screen.findByText(t.unresponsive)).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: t.restartCore }));
      await waitFor(() => expect(coreRestart).toHaveBeenCalledTimes(1));
      // 重建失败：仍提示无响应，禁止发送
      expect(await screen.findByText(new RegExp(t.resyncFailed))).toBeTruthy();
      const sendButton = screen.getByRole("button", { name: t.send }) as HTMLButtonElement;
      expect(screen.getByText(t.unresponsive)).toBeTruthy();
      expect(sendButton.disabled).toBe(true);

      // 之后出现缺口，重建成功：解除锁定并清除重建错误
      phase = "ok";
      seq += 5;
      deliver?.({ sessionKey: "k", seq, dropped: 0, records: [] });
      await waitFor(() => expect(screen.queryByText(t.unresponsive)).toBeNull());
      await waitFor(() => expect(screen.queryByText(new RegExp(t.resyncFailed))).toBeNull());
      expect(sendButton.disabled).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("打开历史会话：挂载后立即恢复会话并显示历史消息，工作区锁定", async () => {
    const platform = createMockPlatform({ intervalMs: 1, batchSize: 50 });
    setPlatformForTesting(platform);
    const first = await platform.sessionOpen("C:\\work\\demo", undefined, () => {});
    await platform.coreSend(first.sessionKey, { id: "h1", type: "prompt", message: "上次的问题" });
    await waitFor(async () => expect((await platform.sessionList(null)).items).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 50));
    await platform.sessionClose(first.sessionKey);
    const [entry] = (await platform.sessionList(null)).items;
    if (!entry) throw new Error("缺少索引条目");

    const sessionOpen = vi.spyOn(platform, "sessionOpen");
    render(
      <ChatPanel
        tab={{
          id: "tab-h",
          sessionPath: entry.path,
          sessionId: entry.id,
          workspace: entry.workspace,
          running: false,
          opening: false,
        }}
      />,
    );
    // 历史会话从一开始就不显示欢迎页（动态标志只属于新对话）
    expect(screen.queryByRole("heading", { name: t.welcomeTitle })).toBeNull();
    expect(await screen.findByText("上次的问题")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: t.welcomeTitle })).toBeNull();
    expect(sessionOpen).toHaveBeenCalledTimes(1);
    expect(sessionOpen.mock.calls[0]?.slice(0, 2)).toEqual(["C:\\work\\demo", entry.path]);
    // 历史会话的工作区锁定显示，不出现选择文件夹条
    expect(screen.queryByRole("button", { name: new RegExp(t.chooseFolder) })).toBeNull();
    expect((await hoverForTooltip(() => screen.getByText("demo"))).textContent).toContain(
      t.workspaceLocked,
    );
  });

  /** 先用 mock 建一个有一条历史消息的会话，返回它的索引条目 */
  async function seedHistory(platform: ReturnType<typeof createMockPlatform>) {
    const first = await platform.sessionOpen("C:\\work\\demo", undefined, () => {});
    await platform.coreSend(first.sessionKey, { id: "h1", type: "prompt", message: "上次的问题" });
    await waitFor(async () => expect((await platform.sessionList(null)).items).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 50));
    await platform.sessionClose(first.sessionKey);
    const [entry] = (await platform.sessionList(null)).items;
    if (!entry) throw new Error("缺少索引条目");
    return entry;
  }

  it("打开历史会话：get_messages 与打开后的设置并行，不等权限模式同步完成", async () => {
    const base = createMockPlatform({ intervalMs: 1, batchSize: 50 });
    const entry = await seedHistory(base);
    const sent: string[] = [];
    const held: (() => void)[] = [];
    setPlatformForTesting({
      ...base,
      coreSend: async (sessionKey, record) => {
        const r = record as { type: string; message?: string };
        sent.push(r.type === "prompt" ? `prompt:${r.message?.split(" ")[0]}` : r.type);
        // 打开后的设置（权限模式同步等扩展命令）卡住：历史仍应先显示
        if (r.type === "prompt" && r.message?.startsWith("/primus-")) {
          held.push(() => void base.coreSend(sessionKey, record));
          return;
        }
        return base.coreSend(sessionKey, record);
      },
    });
    render(
      <ChatPanel
        tab={{
          id: "tab-p",
          sessionPath: entry.path,
          sessionId: entry.id,
          workspace: entry.workspace,
          running: false,
          opening: false,
        }}
      />,
    );
    // 打开后的设置被卡住（还没有任何一条释放）期间：get_messages 已发出，历史已显示
    expect(await screen.findByText("上次的问题")).toBeTruthy();
    expect(held.length).toBeGreaterThan(0);
    expect(sent).toContain("get_messages");
    for (const release of held.splice(0)) release();
  });

  it("打开历史会话：历史到达前显示加载骨架，到达后换成消息", async () => {
    const base = createMockPlatform({ intervalMs: 1, batchSize: 50 });
    const entry = await seedHistory(base);
    let releaseHistory: (() => void) | undefined;
    setPlatformForTesting({
      ...base,
      coreSend: async (sessionKey, record) => {
        if ((record as { type: string }).type === "get_messages") {
          releaseHistory = () => void base.coreSend(sessionKey, record);
          return;
        }
        return base.coreSend(sessionKey, record);
      },
    });
    render(
      <ChatPanel
        tab={{
          id: "tab-s",
          sessionPath: entry.path,
          sessionId: entry.id,
          workspace: entry.workspace,
          running: false,
          opening: false,
        }}
      />,
    );
    const skeleton = screen.getByRole("status", { name: t.historyLoading });
    expect(skeleton).toBeTruthy();
    await waitFor(() => expect(releaseHistory).toBeDefined());
    expect(screen.queryByText("上次的问题")).toBeNull();
    releaseHistory?.();
    expect(await screen.findByText("上次的问题")).toBeTruthy();
    await waitFor(() => expect(screen.queryByTestId("history-skeleton")).toBeNull());
  });

  it("新会话不显示历史加载骨架", () => {
    render(<ChatPanel />);
    expect(screen.queryByTestId("history-skeleton")).toBeNull();
  });

  it("历史会话打开失败后，下一次发送前重新打开并加载历史", async () => {
    const platform = createMockPlatform({ intervalMs: 1, batchSize: 50 });
    setPlatformForTesting(platform);
    const first = await platform.sessionOpen("C:\\work\\demo", undefined, () => {});
    await platform.coreSend(first.sessionKey, { id: "h1", type: "prompt", message: "上次的问题" });
    await waitFor(async () => expect((await platform.sessionList(null)).items).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 50));
    await platform.sessionClose(first.sessionKey);
    const [entry] = (await platform.sessionList(null)).items;
    if (!entry) throw new Error("缺少索引条目");

    const sessionOpen = vi
      .spyOn(platform, "sessionOpen")
      .mockRejectedValueOnce(new Error("内核启动失败"));
    render(
      <ChatPanel
        tab={{
          id: "tab-r",
          sessionPath: entry.path,
          sessionId: entry.id,
          workspace: entry.workspace,
          running: false,
          opening: false,
        }}
      />,
    );
    expect(await screen.findByText(/内核启动失败/)).toBeTruthy();
    expect(screen.queryByText("上次的问题")).toBeNull();

    const input = screen.getByRole("textbox", { name: t.inputLabel });
    fireEvent.change(input, { target: { value: "继续" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(await screen.findByText("上次的问题")).toBeTruthy();
    expect(sessionOpen).toHaveBeenCalledTimes(2);
    expect(sessionOpen.mock.calls[1]?.[1]).toBe(entry.path);
    await waitFor(() => expect((input as HTMLTextAreaElement).value).toBe(""));
  });

  it("Shift+Enter 不发送；空内容不能发送", () => {
    render(<ChatPanel />);
    const input = screen.getByRole("textbox", { name: t.inputLabel });
    expect((screen.getByRole("button", { name: t.send }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(input, { target: { value: "第一行" } });
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect((input as HTMLTextAreaElement).value).toBe("第一行");
    expect(screen.queryByRole("article")).toBeNull();
  });

  it("附件图块：文件即时落地、图片排队读取，读完前不能发送；移除后消失；能看图时图片随 prompt 发送", async () => {
    const platform = createMockPlatform({ intervalMs: 1, batchSize: 50, attachmentDelayMs: 40 });
    setPlatformForTesting(platform);
    const prompts: { message: string; images?: unknown[] }[] = [];
    const coreSend = platform.coreSend.bind(platform);
    vi.spyOn(platform, "coreSend").mockImplementation((key, record) => {
      if (isUserPrompt(record as { type: string; message?: unknown }))
        prompts.push(record as unknown as { message: string; images?: unknown[] });
      return coreSend(key, record);
    });
    render(<ChatPanel />);
    await pickFilesFromMenu();
    expect(await screen.findByText("README.md")).toBeTruthy();
    expect(screen.getByText("main.ts")).toBeTruthy();
    // 图片还在排队/读取：发送按钮不可用
    const send = screen.getByRole("button", { name: t.send }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: `${t.removeAttachment} main.ts` }));
    await waitFor(() => expect(screen.queryByText("main.ts")).toBeNull());
    // 读完后显示缩略图，发送可用
    expect(await screen.findByRole("img", { name: "设计稿.png" })).toBeTruthy();
    await waitFor(() => expect(send.disabled).toBe(false));
    fireEvent.click(send);
    await waitFor(() => expect(prompts).toHaveLength(1));
    expect(prompts[0]?.images).toHaveLength(1);
    // Core 原生的 `<file>` 引用附在正文之后：图片随 images 发送，同时引用路径
    expect(prompts[0]?.message).toBe(
      '<file name="C:\\Users\\mock\\示例工作区\\README.md"></file>\n' +
        '<file name="C:\\Users\\mock\\示例工作区\\设计稿.png"></file>',
    );
    // 发送成功后清空输入框里的附件；时间线里的用户消息以文件标签显示
    await waitFor(() =>
      expect(
        screen.queryByRole("list", { name: t.attachments.list })?.textContent ?? "",
      ).not.toContain("README.md"),
    );
    const sent = await screen.findByRole("list", { name: t.attachments.sent });
    expect(sent.textContent).toContain("README.md");
    expect(sent.textContent).toContain("设计稿.png");
  });

  it("当前模型不看图：图片不读取，标“按路径”，按路径引用发送", async () => {
    const platform = createMockPlatform({ intervalMs: 1, batchSize: 50, attachmentDelayMs: 40 });
    setPlatformForTesting(platform);
    const readImage = vi.spyOn(platform, "attachmentImage");
    const prompts: { message: string; images?: unknown[] }[] = [];
    const coreSend = platform.coreSend.bind(platform);
    vi.spyOn(platform, "coreSend").mockImplementation((key, record) => {
      if (isUserPrompt(record as { type: string; message?: unknown }))
        prompts.push(record as unknown as { message: string; images?: unknown[] });
      return coreSend(key, record);
    });
    render(<ChatPanel />);
    // 会话打开前切到不看图的模型
    fireEvent.keyDown(await screen.findByRole("button", { name: /模型：Mock 大模型/ }), {
      key: "Enter",
    });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "Mock 快速模型" }));
    await screen.findByRole("button", { name: /模型：Mock 快速模型/ });
    await pickFilesFromMenu();
    expect(await screen.findByText(t.attachments.byPath)).toBeTruthy();
    const send = screen.getByRole("button", { name: t.send }) as HTMLButtonElement;
    expect(send.disabled).toBe(false);
    fireEvent.click(send);
    await waitFor(() => expect(prompts).toHaveLength(1));
    expect(prompts[0]?.images).toBeUndefined();
    expect(prompts[0]?.message).toContain(
      '<file name="C:\\Users\\mock\\示例工作区\\设计稿.png"></file>',
    );
    expect(readImage).not.toHaveBeenCalled();
  });

  it("唇条显示 Git 分支与工作区；不是仓库时不显示分支", async () => {
    render(<ChatPanel />);
    fireEvent.keyDown(screen.getByRole("button", { name: new RegExp(t.chooseFolder) }), {
      key: "Enter",
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: /示例工作区/ }));
    await screen.findByText("main");
    expect((await hoverForTooltip(() => screen.getByText("main"))).textContent).toBe(
      `${t.lip.branch}：main`,
    );
    // 换到不是仓库的文件夹：分支消失
    useAppStore.setState({
      workspace: {
        path: "C:\\Users\\mock\\新项目",
        name: "新项目",
        trusted: true,
        needsTrust: false,
      },
    });
    await waitFor(() => expect(screen.queryByText("main")).toBeNull());
    expect(screen.getByRole("button", { name: "新项目" })).toBeTruthy();
  });

  it("对话前可以切换自动压缩：开始对话时随当前状态发给 Core", async () => {
    const platform = createMockPlatform({ intervalMs: 1, batchSize: 50 });
    setPlatformForTesting(platform);
    const records: { type: string; enabled?: boolean; message?: string }[] = [];
    const coreSend = platform.coreSend.bind(platform);
    vi.spyOn(platform, "coreSend").mockImplementation((key, record) => {
      records.push(record as { type: string });
      return coreSend(key, record);
    });
    render(<ChatPanel />);
    fireEvent.click(await screen.findByRole("button", { name: /^上下文 / }));
    const toggle = (await screen.findByRole("switch", {
      name: `${t.contextCard.autoCompact}（${t.contextCard.autoCompactScope}）`,
    })) as HTMLInputElement;
    expect(toggle.disabled).toBe(false);
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
    expect(records.filter((r) => r.type === "set_auto_compaction")).toHaveLength(0);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    const input = screen.getByRole("textbox", { name: t.inputLabel });
    fireEvent.change(input, { target: { value: "你好" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(records.find((r) => r.type === "set_auto_compaction")?.enabled).toBe(false),
    );
    // 会话开始时的状态先于这一条消息发出
    expect(records.findIndex((r) => r.type === "set_auto_compaction")).toBeLessThan(
      records.findIndex((r) => r.type === "prompt" && r.message === "你好"),
    );
  });

  it("上下文按钮在模型按钮旁，点开显示上下文卡片与本会话用量，可立即压缩", async () => {
    const platform = createMockPlatform({ intervalMs: 1, batchSize: 50 });
    setPlatformForTesting(platform);
    const records: { type: string; message?: string }[] = [];
    const coreSend = platform.coreSend.bind(platform);
    vi.spyOn(platform, "coreSend").mockImplementation((key, record) => {
      records.push(record as { type: string });
      return coreSend(key, record);
    });
    render(<ChatPanel />);
    const input = screen.getByRole("textbox", { name: t.inputLabel });
    fireEvent.change(input, { target: { value: "你好" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(screen.getByText(/你刚才说：「你好」/)).toBeTruthy());
    await waitFor(() => expect(screen.getByRole("button", { name: t.send })).toBeTruthy());
    const button = await screen.findByRole("button", { name: /^上下文 \d/ });
    // 按钮只有小圆环，不显示百分比文字
    expect(button.textContent).toBe("");
    fireEvent.click(button);
    const card = await screen.findByRole("dialog", { name: t.contextCard.title });
    expect(card.textContent).toContain(t.contextCard.usageTitle);
    expect(card.textContent).toContain(t.contextCard.cacheHit);
    await waitFor(() => expect(card.textContent).toMatch(/\$\d/));
    // 清单在会话打开后已预取（先确认扩展命令已注册，再请求）；该命令不进入时间线
    const statsPrompts = () =>
      records.filter((r) => r.type === "prompt" && r.message === "/primus-context-stats").length;
    expect(statsPrompts()).toBe(1);
    expect(records.filter((r) => r.type === "get_commands")).toHaveLength(1);
    expect(screen.queryByText("/primus-context-stats")).toBeNull();
    // 打开卡片直接用缓存：不再现场请求清单或用量
    const statsCalls = records.filter((r) => r.type === "get_session_stats").length;
    // 展开明细：已用、可用空间、已加载清单与本会话调用过的工具；没有估算值（“约”）与“延迟加载”
    fireEvent.click(screen.getByRole("button", { name: t.contextCard.expand }));
    expect(await screen.findByRole("list", { name: t.contextCard.groupsLabel })).toBeTruthy();
    expect(screen.getByText(t.contextCard.categories.systemTools)).toBeTruthy();
    expect(card.textContent).not.toMatch(/约|估算/);
    expect(screen.getByText(t.contextCard.usedTools)).toBeTruthy();
    expect(screen.queryByText("延迟加载")).toBeNull();
    expect(screen.getByText(t.contextCard.free)).toBeTruthy();
    // 自动压缩开关：立即停在新位置（乐观更新），之后不跳回
    const toggle = screen.getByRole("switch", {
      name: `${t.contextCard.autoCompact}（${t.contextCard.autoCompactScope}）`,
    }) as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    fireEvent.click(toggle);
    expect(toggle.checked).toBe(false);
    await waitFor(() =>
      expect(records.find((r) => r.type === "set_auto_compaction")).toMatchObject({
        enabled: false,
      }),
    );
    expect(toggle.checked).toBe(false);
    // 不再用 get_state 读回
    expect(records.filter((r) => r.type === "get_state").length).toBeLessThanOrEqual(1);
    // 关闭再打开卡片：仍不现场请求
    fireEvent.keyDown(card, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: t.contextCard.title })).toBeNull(),
    );
    fireEvent.click(button);
    await screen.findByRole("dialog", { name: t.contextCard.title });
    expect(statsPrompts()).toBe(1);
    expect(records.filter((r) => r.type === "get_session_stats").length).toBe(statsCalls);
    fireEvent.click(screen.getByRole("button", { name: t.contextCard.compactNow }));
    await waitFor(() => expect(records.some((r) => r.type === "compact")).toBe(true));
    // 压缩后占用未知
    await waitFor(() => expect(screen.getByRole("button", { name: "上下文 —" })).toBeTruthy());
  });

  it("自动压缩切换失败：开关回到原位并提示错误", async () => {
    setPlatformForTesting(
      createMockPlatform({
        intervalMs: 1,
        batchSize: 50,
        failCommand: (cmd) => (cmd.type === "set_auto_compaction" ? "设置只读" : undefined),
      }),
    );
    render(<ChatPanel />);
    const input = screen.getByRole("textbox", { name: t.inputLabel });
    fireEvent.change(input, { target: { value: "你好" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(screen.getByRole("button", { name: t.send })).toBeTruthy());
    fireEvent.click(await screen.findByRole("button", { name: /^上下文 \d/ }));
    await screen.findByRole("dialog", { name: t.contextCard.title });
    const toggle = screen.getByRole("switch", {
      name: `${t.contextCard.autoCompact}（${t.contextCard.autoCompactScope}）`,
    }) as HTMLInputElement;
    fireEvent.click(toggle);
    expect(toggle.checked).toBe(false);
    await waitFor(() => expect(toggle.checked).toBe(true));
    expect(await screen.findByText(new RegExp(t.contextCard.autoCompactFailed))).toBeTruthy();
  });

  it("语音输入：识别中的文字灰色显示，定稿插入输入框；停止后可发送", async () => {
    setPlatformForTesting(createMockPlatform({ intervalMs: 1, batchSize: 50, speechStepMs: 2 }));
    render(<ChatPanel />);
    const input = screen.getByRole("textbox", { name: t.inputLabel }) as HTMLTextAreaElement;
    fireEvent.click(await screen.findByRole("button", { name: t.voice.start }));
    expect(await screen.findByRole("timer")).toBeTruthy();
    await waitFor(() => expect(input.value).toContain("帮我看下这张截图里的布局问题，"), {
      timeout: 3000,
    });
    fireEvent.click(screen.getByRole("button", { name: t.voice.stop }));
    await waitFor(() => expect(input.readOnly).toBe(false));
    expect(input.value.startsWith("帮我看下这张截图里的布局问题，")).toBe(true);
    expect((screen.getByRole("button", { name: t.send }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it("语音输入：内容刚超出 6 行、加上内边距后长行重新换行，仍滚到插入点", async () => {
    // jsdom 没有排版：按“每行宽 20 字，加 pr-8 后 18 字”模拟折行、行高 22px
    const LINE = 22;
    const wrapped = (text: string, width: number) =>
      text.split("\n").reduce((n, l) => n + Math.max(1, Math.ceil(l.length / width)), 0);
    const width = (el: Element) => (el.classList.contains("pr-8") ? 18 : 20);
    let emit: ((e: SpeechEvent) => void) | null = null;
    const base = createMockPlatform({ intervalMs: 1, batchSize: 50 });
    setPlatformForTesting({
      ...base,
      speechStart: async (onEvent) => {
        emit = onEvent;
        return 1;
      },
      speechStop: async () => {},
    });
    const descriptors = {
      scrollHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight"),
      clientHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight"),
      offsetTop: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetTop"),
    };
    let input!: HTMLTextAreaElement;
    let caretText = "";
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
      configurable: true,
      get(this: HTMLElement) {
        return this === input ? wrapped(input.value, width(input)) * LINE : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get(this: HTMLElement) {
        return this === input ? Number.parseFloat(input.style.height) || 0 : 0;
      },
    });
    // 插入点标记（镜像层里的空 span）：按它前面的文字折行算出所在行
    Object.defineProperty(HTMLElement.prototype, "offsetTop", {
      configurable: true,
      get(this: HTMLElement) {
        if (this.tagName !== "SPAN" || this.childNodes.length || !this.parentElement) return 0;
        const mirror = this.parentElement;
        caretText = "";
        for (const node of mirror.childNodes) {
          if (node === this) break;
          caretText += node.textContent ?? "";
        }
        return (wrapped(caretText, width(mirror)) - 1) * LINE;
      },
    });
    try {
      render(<ChatPanel />);
      input = screen.getByRole("textbox", { name: t.inputLabel }) as HTMLTextAreaElement;
      let scroll = 0;
      Object.defineProperty(input, "scrollTop", {
        configurable: true,
        get: () => scroll,
        set: (v: number) => {
          scroll = v;
        },
      });
      // 第 1 行 19 字（加 pr-8 后折成两行），共 6 行，光标在末尾
      const draft = ["x".repeat(19), "b", "c", "d", "e", "x".repeat(17)].join("\n");
      fireEvent.change(input, { target: { value: draft } });
      input.setSelectionRange(draft.length, draft.length);
      fireEvent.click(await screen.findByRole("button", { name: t.voice.start }));
      await waitFor(() => expect(emit).not.toBeNull());
      // 一次临时结果让第 6 行折行：内容超出 6 行，高度仍是 6 行
      act(() => emit?.({ type: "interim", text: "yyyy" }));
      expect(input.className).toContain("pr-8");
      expect(caretText.endsWith("yyyy")).toBe(true);
      // 加上 pr-8 后第 1 行也折行，插入点在第 8 行：要滚 2 行才看得到
      expect(input.scrollTop).toBe(2 * LINE);
    } finally {
      for (const [key, d] of Object.entries(descriptors)) {
        if (d) Object.defineProperty(HTMLElement.prototype, key, d);
        else Reflect.deleteProperty(HTMLElement.prototype, key);
      }
    }
  });

  it("语音输入不可用时不显示麦克风按钮", async () => {
    const base = createMockPlatform({ intervalMs: 1, batchSize: 50 });
    setPlatformForTesting({ ...base, speechAvailable: async () => false });
    render(<ChatPanel />);
    await screen.findByRole("button", { name: t.add.title });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole("button", { name: t.voice.start })).toBeNull();
  });

  it("“+”菜单里开关计划模式：勾选后底栏出现计划标记，点标记关闭", async () => {
    setPlatformForTesting(createMockPlatform({ intervalMs: 1, batchSize: 50 }));
    render(<ChatPanel />);
    await openAddMenu();
    const item = await screen.findByRole("menuitemcheckbox", { name: new RegExp(t.plan.toggle) });
    expect(item.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(item);
    const badge = await screen.findByRole("button", { name: t.plan.turnOff });
    await openAddMenu();
    expect(
      (
        await screen.findByRole("menuitemcheckbox", { name: new RegExp(t.plan.toggle) })
      ).getAttribute("aria-checked"),
    ).toBe("true");
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    fireEvent.click(badge);
    await waitFor(() => expect(screen.queryByRole("button", { name: t.plan.turnOff })).toBeNull());
  });

  it("“+”菜单列出全局技能与 MCP（每项带 /），勾选后挂到输入框上方，发送时注明并清空", async () => {
    const platform = createMockPlatform({ intervalMs: 1, batchSize: 50 });
    setPlatformForTesting(platform);
    const prompts: string[] = [];
    const coreSend = platform.coreSend.bind(platform);
    vi.spyOn(platform, "coreSend").mockImplementation((key, record) => {
      const r = record as { type: string; message?: unknown };
      if (isUserPrompt(r)) prompts.push(String(r.message));
      return coreSend(key, record);
    });
    render(<ChatPanel />);
    await openAddMenu();
    const skill = await screen.findByRole("menuitemcheckbox", { name: /^\/pdf/ });
    fireEvent.click(skill);
    fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: /^\/filesystem/ }));
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    const chips = await screen.findByRole("list", { name: t.capabilities.label });
    expect(chips.textContent).toContain("/pdf");
    expect(chips.textContent).toContain("/filesystem");
    const input = screen.getByRole("textbox", { name: t.inputLabel });
    fireEvent.change(input, { target: { value: "合并两份 PDF" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(prompts).toHaveLength(1));
    expect(prompts[0]).toContain("/pdf");
    expect(prompts[0]).toContain("/filesystem");
    expect(prompts[0]).toMatch(/合并两份 PDF$/);
    await waitFor(() =>
      expect(screen.queryByRole("list", { name: t.capabilities.label })).toBeNull(),
    );
  });

  it("“+”菜单：没有可用技能时不显示技能一段，MCP 照常列出", async () => {
    const platform = createMockPlatform({ intervalMs: 1, batchSize: 50 });
    setPlatformForTesting({ ...platform, skillsList: async () => [] });
    render(<ChatPanel />);
    await openAddMenu();
    expect(await screen.findByRole("menuitemcheckbox", { name: /^\/filesystem/ })).toBeTruthy();
    expect(screen.queryByText(t.add.skills, { selector: "[role=group] > *" })).toBeNull();
    expect(screen.queryByRole("menuitemcheckbox", { name: /^\/pdf/ })).toBeNull();
  });

  it("“+”菜单开启图片生成：输入框上方出现可移除标签，发送时注明出图并清空", async () => {
    const platform = createMockPlatform({ intervalMs: 1, batchSize: 50 });
    setPlatformForTesting(platform);
    const prompts: string[] = [];
    const coreSend = platform.coreSend.bind(platform);
    vi.spyOn(platform, "coreSend").mockImplementation((key, record) => {
      const r = record as { type: string; message?: unknown };
      if (isUserPrompt(r)) prompts.push(String(r.message));
      return coreSend(key, record);
    });
    render(<ChatPanel />);
    await openAddMenu();
    fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: new RegExp(t.add.image) }));
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    // 标签可移除，再次开启
    fireEvent.click(await screen.findByRole("button", { name: t.capabilities.removeImage }));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: t.capabilities.removeImage })).toBeNull(),
    );
    await openAddMenu();
    fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: new RegExp(t.add.image) }));
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    const chips = await screen.findByRole("list", { name: t.capabilities.label });
    expect(chips.textContent).toContain(t.capabilities.image);
    const input = screen.getByRole("textbox", { name: t.inputLabel });
    expect(input.getAttribute("placeholder")).toBe(t.imagePlaceholder);
    fireEvent.change(input, { target: { value: "一只橘猫" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(prompts).toHaveLength(1));
    expect(prompts[0]).toBe(`${t.capabilities.useImage}\n\n一只橘猫`);
    await waitFor(() =>
      expect(screen.queryByRole("list", { name: t.capabilities.label })).toBeNull(),
    );
  });

  it("计划模式：先回答 ask_user 的提问卡片，再出现计划审批", async () => {
    const platform = createMockPlatform({ intervalMs: 1, batchSize: 50 });
    setPlatformForTesting(platform);
    const prompts: string[] = [];
    const coreSend = platform.coreSend.bind(platform);
    vi.spyOn(platform, "coreSend").mockImplementation((key, record) => {
      const r = record as { type: string; message?: unknown };
      if (r.type === "prompt") prompts.push(String(r.message));
      return coreSend(key, record);
    });
    render(<ChatPanel />);
    await openAddMenu();
    fireEvent.click(
      await screen.findByRole("menuitemcheckbox", { name: new RegExp(t.plan.toggle) }),
    );
    const input = screen.getByRole("textbox", { name: t.inputLabel });
    fireEvent.change(input, { target: { value: "给 README 加目录" } });
    fireEvent.keyDown(input, { key: "Enter" });
    const card = await screen.findByRole("alertdialog", { name: t.ask.label });
    expect(card.textContent).toContain("目录要包含哪几级标题？");
    fireEvent.click(screen.getByRole("button", { name: "只到二级（推荐）" }));
    const box = await screen.findByRole("textbox", { name: t.ask.otherLabel });
    fireEvent.change(box, { target: { value: "放在徽章下面" } });
    fireEvent.submit(box);
    expect(await screen.findByRole("alertdialog", { name: t.plan.approval.label })).toBeTruthy();
    expect(screen.queryByRole("alertdialog", { name: t.ask.label })).toBeNull();
    const answer = prompts.find((m) => m.startsWith("/primus-plan answer "));
    expect(JSON.parse(answer?.slice("/primus-plan answer ".length) ?? "{}")).toEqual({
      id: "a1",
      answers: { toc_depth: { selected: "只到二级（推荐）" }, position: { other: "放在徽章下面" } },
    });
  });

  it("三档权限都可选，选择后发给 Core（/primus-mode），打开会话时先同步当前档位", async () => {
    const platform = createMockPlatform({ intervalMs: 1, batchSize: 50 });
    setPlatformForTesting(platform);
    const sent: string[] = [];
    const coreSend = platform.coreSend.bind(platform);
    vi.spyOn(platform, "coreSend").mockImplementation((key, record) => {
      // 会话打开后预取上下文清单的只读命令与本用例无关
      const message = String((record as { message?: string }).message);
      if (record.type === "prompt" && message !== "/primus-context-stats") sent.push(message);
      return coreSend(key, record);
    });
    render(<ChatPanel />);
    const trigger = screen.getByRole("button", { name: new RegExp(t.permissionMode) });
    fireEvent.keyDown(trigger, { key: "Enter" });
    const edit = await screen.findByRole("menuitemradio", {
      name: new RegExp(t.permissions.edit.label),
    });
    expect(edit.getAttribute("aria-disabled")).toBeNull();
    fireEvent.click(edit);
    expect(useAppStore.getState().permissionMode).toBe("edit");

    const input = screen.getByRole("textbox", { name: t.inputLabel });
    fireEvent.change(input, { target: { value: "你好" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(sent).toEqual(["/primus-mode edit", "你好"]));

    // 会话已打开时切换档位立即同步
    fireEvent.keyDown(screen.getByRole("button", { name: new RegExp(t.permissionMode) }), {
      key: "Enter",
    });
    fireEvent.click(
      await screen.findByRole("menuitemradio", { name: new RegExp(t.permissions.full.label) }),
    );
    await waitFor(() => expect(sent.at(-1)).toBe("/primus-mode full"));
    // 扩展命令不显示为用户消息
    await waitFor(() => expect(screen.getAllByRole("article", { name: t.you })).toHaveLength(1));
  });

  it("模型按钮显示当前模型，可切换模型与思考强度", async () => {
    const platform = createMockPlatform({ intervalMs: 1, batchSize: 50 });
    setPlatformForTesting(platform);
    const records: { type: string; [k: string]: unknown }[] = [];
    const coreSend = platform.coreSend.bind(platform);
    vi.spyOn(platform, "coreSend").mockImplementation((key, record) => {
      records.push(record as { type: string });
      return coreSend(key, record);
    });
    render(<ChatPanel />);
    const button = await screen.findByRole("button", { name: /模型：Mock 大模型/ });
    // 会话打开前选择：记下，打开后发送第一条消息前应用
    fireEvent.keyDown(button, { key: "Enter" });
    // 思考程度是滑杆：默认停在中间档（中），方向键右移一档到“高”，抬键才切换
    const slider = await screen.findByRole("slider", { name: t.model.thinkingDegree });
    expect(slider.getAttribute("aria-valuetext")).toBe("中");
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    expect(slider.getAttribute("aria-valuetext")).toBe("高");
    fireEvent.keyUp(slider, { key: "ArrowRight" });
    // 滑杆松手后菜单保持打开，关掉再看按钮
    fireEvent.keyDown(slider, { key: "Escape" });
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /模型：Mock 大模型，思考程度高/ })).toBeTruthy(),
    );
    const input = screen.getByRole("textbox", { name: t.inputLabel });
    fireEvent.change(input, { target: { value: "你好" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(records.find((r) => r.type === "set_thinking_level")).toMatchObject({
        level: "high",
      }),
    );
    // 会话已有消息：模型锁定（不发 set_model），思考强度仍可切换
    await waitFor(() => expect(screen.getByText(/你刚才说：「你好」/)).toBeTruthy());
    const second = await screen.findByRole("button", { name: /模型：Mock 大模型，思考程度高/ });
    expect(second.hasAttribute("disabled")).toBe(false);
    fireEvent.keyDown(second, { key: "Enter" });
    const fast = await screen.findByRole("menuitemradio", { name: "Mock 快速模型" });
    expect(fast.getAttribute("data-disabled")).not.toBeNull();
    fireEvent.click(fast);
    const slider2 = await screen.findByRole("slider", { name: t.model.thinkingDegree });
    fireEvent.keyDown(slider2, { key: "ArrowLeft" });
    fireEvent.keyUp(slider2, { key: "ArrowLeft" });
    await waitFor(() =>
      expect(records.filter((r) => r.type === "set_thinking_level").at(-1)).toMatchObject({
        level: "medium",
      }),
    );
    expect(records.some((r) => r.type === "set_model")).toBe(false);
  });

  it("思考强度默认为“中”：新会话打开与切换模型后都按它设置，不支持思考的模型才为关闭", async () => {
    const platform = createMockPlatform({ intervalMs: 1, batchSize: 50 });
    setPlatformForTesting(platform);
    const records: { type: string; [k: string]: unknown }[] = [];
    const coreSend = platform.coreSend.bind(platform);
    vi.spyOn(platform, "coreSend").mockImplementation((key, record) => {
      records.push(record as { type: string });
      return coreSend(key, record);
    });
    // 不支持思考的模型：打开后 Core 夹到 off
    const fast = renderHook(() => useChatSession());
    await act(async () => {
      await fast.result.current.selectModel({ model: "ioply/mock-fast" });
    });
    expect(fast.result.current.pendingModel).toEqual({ model: "ioply/mock-fast" });
    await act(async () => {
      await fast.result.current.send("你好");
    });
    await waitFor(() => expect(fast.result.current.state.thinkingLevel).toBe("off"));
    const types = records.map((r) => r.type);
    expect(types.indexOf("set_thinking_level")).toBeGreaterThan(types.indexOf("set_model"));
    expect(records.find((r) => r.type === "set_thinking_level")).toMatchObject({ level: "medium" });
    fast.unmount();

    // 支持思考的模型：先选不支持的再换回来，仍为“中”（Core 换回后不会自己恢复）
    records.length = 0;
    const large = renderHook(() => useChatSession());
    await act(async () => {
      await large.result.current.selectModel({ model: "ioply/mock-fast" });
      await large.result.current.selectModel({ model: "ioply/mock-large" });
    });
    await act(async () => {
      await large.result.current.send("你好");
    });
    await waitFor(() => expect(large.result.current.state.thinkingLevel).toBe("medium"));
    expect(records.filter((r) => r.type === "set_thinking_level").at(-1)).toMatchObject({
      level: "medium",
    });
  });

  it("用户选过的思考强度在切换模型后保持", async () => {
    const platform = createMockPlatform({ intervalMs: 1, batchSize: 50 });
    setPlatformForTesting(platform);
    const { result } = renderHook(() => useChatSession());
    await act(async () => {
      await result.current.selectModel({ thinkingLevel: "high" });
      await result.current.selectModel({ model: "ioply/mock-large" });
    });
    await act(async () => {
      await result.current.send("你好");
    });
    await waitFor(() => expect(result.current.state.thinkingLevel).toBe("high"));
  });

  it("直接调用 selectModel：有消息后单独选模型返回 false；组合时不发 set_model 但强度生效", async () => {
    const platform = createMockPlatform({ intervalMs: 1, batchSize: 50 });
    setPlatformForTesting(platform);
    const records: { type: string; [k: string]: unknown }[] = [];
    const coreSend = platform.coreSend.bind(platform);
    vi.spyOn(platform, "coreSend").mockImplementation((key, record) => {
      records.push(record as { type: string });
      return coreSend(key, record);
    });
    const { result } = renderHook(() => useChatSession());
    expect(result.current.modelLocked).toBe(false);
    await act(async () => {
      await result.current.send("你好");
    });
    await waitFor(() => expect(result.current.state.messages.length).toBeGreaterThan(0));
    expect(result.current.modelLocked).toBe(true);
    let ok: boolean | undefined;
    await act(async () => {
      ok = await result.current.selectModel({ model: "ioply/mock-fast" });
    });
    expect(ok).toBe(false);
    await act(async () => {
      ok = await result.current.selectModel({ model: "ioply/mock-fast", thinkingLevel: "low" });
    });
    expect(ok).toBe(false);
    expect(records.some((r) => r.type === "set_model")).toBe(false);
    expect(records.filter((r) => r.type === "set_thinking_level").at(-1)).toMatchObject({
      level: "low",
    });
  });

  it("历史会话的历史加载完成前也锁定模型，思考强度仍可调", async () => {
    const platform = createMockPlatform({ intervalMs: 1, batchSize: 50 });
    // 打开一直挂起：历史始终未加载
    vi.spyOn(platform, "sessionOpen").mockImplementation(() => new Promise(() => {}));
    setPlatformForTesting(platform);
    const { result } = renderHook(() => useChatSession({ sessionPath: "/tmp/history.jsonl" }));
    expect(result.current.modelLocked).toBe(true);
    let ok: boolean | undefined;
    await act(async () => {
      ok = await result.current.selectModel({ model: "ioply/mock-fast" });
    });
    expect(ok).toBe(false);
    await act(async () => {
      ok = await result.current.selectModel({ thinkingLevel: "high" });
    });
    expect(ok).toBe(true);
    expect(result.current.pendingModel).toEqual({ thinkingLevel: "high" });
  });

  it("历史会话：get_messages 已返回但历史尚未写入 store 时仍锁定模型，写入后保持锁定", async () => {
    const platform = createMockPlatform({ intervalMs: 1, batchSize: 50 });
    setPlatformForTesting(platform);
    const first = renderHook(() => useChatSession());
    await act(async () => {
      await first.result.current.send("你好");
    });
    await waitFor(() => {
      expect(first.result.current.state.running).toBe(false);
      expect(first.result.current.state.messages.length).toBeGreaterThan(1);
    });
    first.unmount();
    const path = (await platform.sessionList(null)).items[0]?.path ?? "";
    expect(path).not.toBe("");

    // 接管帧队列：重建的 response 已到达、但还没在帧里写入 store
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
    try {
      const records: { type: string }[] = [];
      const coreSend = platform.coreSend.bind(platform);
      vi.spyOn(platform, "coreSend").mockImplementation((key, record) => {
        records.push(record as { type: string });
        return coreSend(key, record);
      });
      const { result } = renderHook(() => useChatSession({ sessionPath: path }));
      // 一帧是排队的记录合并，另一帧是重建成功后的收尾
      await waitFor(() => expect(frames.length).toBeGreaterThanOrEqual(2));
      expect(result.current.state.messages).toHaveLength(0);
      expect(result.current.modelLocked).toBe(true);
      let ok: boolean | undefined;
      await act(async () => {
        ok = await result.current.selectModel({ model: "ioply/mock-fast" });
      });
      expect(ok).toBe(false);
      expect(records.some((r) => r.type === "set_model")).toBe(false);
      await act(async () => {
        for (const cb of frames.splice(0)) cb(0);
      });
      expect(result.current.state.messages.length).toBeGreaterThan(1);
      expect(result.current.modelLocked).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("扩展的操作确认显示在输入框上方，选择后回复 Core 并消失", async () => {
    const platform = createMockPlatform({ intervalMs: 1, batchSize: 50 });
    let deliver: ((b: CoreBatch) => void) | undefined;
    const open = platform.sessionOpen.bind(platform);
    vi.spyOn(platform, "sessionOpen").mockImplementation(async (ws, path, onBatch) => {
      deliver = onBatch;
      return open(ws, path, onBatch);
    });
    const responses: unknown[] = [];
    const coreSend = platform.coreSend.bind(platform);
    vi.spyOn(platform, "coreSend").mockImplementation((key, record) => {
      if (record.type === "extension_ui_response") responses.push(record);
      return coreSend(key, record);
    });
    setPlatformForTesting(platform);
    render(<ChatPanel />);
    const input = screen.getByRole("textbox", { name: t.inputLabel });
    fireEvent.change(input, { target: { value: "你好" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(deliver).toBeDefined());
    const key = (
      platform.sessionOpen as unknown as {
        mock: { results: { value: Promise<{ sessionKey: string }> }[] };
      }
    ).mock.results[0]?.value;
    const sessionKey = (await key)?.sessionKey ?? "";
    deliver?.({
      sessionKey,
      seq: 10_000,
      dropped: 0,
      records: [
        {
          type: "extension_ui_request",
          id: "ask-1",
          method: "select",
          title: "运行命令：npm test",
          options: ["允许", "本会话内始终允许", "拒绝"],
        },
      ],
    });
    const card = await screen.findByRole("alertdialog", { name: t.approval.label });
    expect(card.textContent).toContain("运行命令：npm test");
    fireEvent.click(screen.getByRole("button", { name: "拒绝" }));
    await waitFor(() =>
      expect(responses).toEqual([{ type: "extension_ui_response", id: "ask-1", value: "拒绝" }]),
    );
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("多轮对话：每轮结束（agent_settled）后解锁输入，第二轮接在第一轮之后", async () => {
    render(<ChatPanel />);
    const input = screen.getByRole("textbox", { name: t.inputLabel });
    for (const text of ["第一问", "第二问"]) {
      await waitFor(() => expect(screen.getByRole("button", { name: t.send })).toBeTruthy());
      fireEvent.change(input, { target: { value: text } });
      fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() => expect((input as HTMLTextAreaElement).value).toBe(""));
    }
    await waitFor(() => expect(screen.getByText(/你刚才说：「第二问」/)).toBeTruthy());
    await waitFor(() => expect(screen.getByRole("button", { name: t.send })).toBeTruthy());
    const users = screen.getAllByRole("article", { name: t.you }).map((a) => a.textContent);
    expect(users).toEqual(["第一问", "第二问"]);
    // 每轮的工具调用回复与最终回答合成一轮（工作过程 + 总结）
    expect(screen.getAllByRole("article", { name: t.assistant })).toHaveLength(2);
    expect(screen.getAllByRole("button", { name: t.work.expand })).toHaveLength(2);
    expect(screen.getByText(/你刚才说：「第一问」/)).toBeTruthy();
  });

  it("运行中可以停止：1 秒内恢复发送，半截回复标为已停止，之后可以继续对话", async () => {
    // 欢迎页离场约 620ms 后回复才显示：流放慢一些，停止时回复一定还没说完
    setPlatformForTesting(createMockPlatform({ intervalMs: 60, batchSize: 2 }));
    render(<ChatPanel />);
    const input = screen.getByRole("textbox", { name: t.inputLabel });
    fireEvent.change(input, { target: { value: "长任务" } });
    fireEvent.keyDown(input, { key: "Enter" });
    const stopButton = await screen.findByRole("button", { name: t.stop });
    // 等到助手回复开始输出再停止
    await screen.findByRole("article", { name: t.assistant });
    const started = performance.now();
    fireEvent.click(stopButton);
    // 先填好下一条：停止生效即发送按钮可用（不只是出现）
    fireEvent.change(input, { target: { value: "继续" } });
    await waitFor(
      () =>
        expect((screen.getByRole("button", { name: t.send }) as HTMLButtonElement).disabled).toBe(
          false,
        ),
      { timeout: 1000 },
    );
    expect(performance.now() - started).toBeLessThan(1000);
    expect(screen.getByText(t.stopped)).toBeTruthy();
    expect(screen.queryByText(/你刚才说：「长任务」/)).toBeNull();

    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(screen.getByText(/你刚才说：「继续」/)).toBeTruthy(), {
      timeout: 5000,
    });
  });

  it("运行中发送直接插话：先显示待插入，Core 写入后换成正式气泡并在同一轮里继续", async () => {
    const base = createMockPlatform({ intervalMs: 30, batchSize: 2 });
    const coreSend = vi.fn(base.coreSend);
    setPlatformForTesting({ ...base, coreSend });
    render(<ChatPanel />);
    const input = screen.getByRole("textbox", { name: t.inputLabel });
    fireEvent.change(input, { target: { value: "长任务" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await screen.findByRole("button", { name: t.stop });
    // 欢迎页离场结束、回复开始显示后再插话
    await screen.findByRole("article", { name: t.assistant });
    // 有内容时停止按钮换成发送（插话）
    fireEvent.change(input, { target: { value: "顺便用中文注释" } });
    expect(screen.getByRole("button", { name: t.steerSend })).toBeTruthy();
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(
        coreSend.mock.calls.some(
          ([, r]) =>
            r.type === "prompt" &&
            (r as { streamingBehavior?: string }).streamingBehavior === "steer" &&
            (r as { message?: string }).message === "顺便用中文注释",
        ),
      ).toBe(true),
    );
    expect(await screen.findByTestId("pending-steer")).toBeTruthy();
    expect(screen.getByText(t.steerPending)).toBeTruthy();
    await waitFor(() => expect((input as HTMLTextAreaElement).value).toBe(""));
    // 写入后：待插入气泡消失，正式气泡与对插话的回答出现，没有排队
    expect(
      await screen.findByText(/收到补充：「顺便用中文注释」/, {}, { timeout: 5000 }),
    ).toBeTruthy();
    expect(screen.queryByTestId("pending-steer")).toBeNull();
    expect(screen.getAllByText("顺便用中文注释")).toHaveLength(1);
    expect(coreSend.mock.calls.some(([, r]) => r.type === "follow_up")).toBe(false);
  });

  it("停止时还没写入的插话取回并在停止后立即作为新消息发出", async () => {
    const base = createMockPlatform({ intervalMs: 150, batchSize: 1 });
    const coreSend = vi.fn(base.coreSend);
    setPlatformForTesting({ ...base, coreSend });
    render(<ChatPanel />);
    const input = screen.getByRole("textbox", { name: t.inputLabel });
    fireEvent.change(input, { target: { value: "长任务" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await screen.findByRole("article", { name: t.assistant }, { timeout: 5000 });
    fireEvent.change(input, { target: { value: "改成先写测试" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await screen.findByTestId("pending-steer", {}, { timeout: 3000 });
    await waitFor(() => expect((input as HTMLTextAreaElement).value).toBe(""));
    fireEvent.click(screen.getByRole("button", { name: t.stop }));
    await waitFor(() => expect(coreSend.mock.calls.some(([, r]) => r.type === "abort")).toBe(true));
    const order = coreSend.mock.calls.map(([, r]) => r.type);
    expect(order.indexOf("clear_queue")).toBeLessThan(order.indexOf("abort"));
    // 停止后作为普通消息发出
    expect(
      await screen.findByText(/你刚才说：「改成先写测试」/, {}, { timeout: 8000 }),
    ).toBeTruthy();
    expect(screen.getByText(t.stopped)).toBeTruthy();
  }, 20000);

  it("停止时 Core 已清空插话队列、响应丢失：插话放回输入框，不自动重发，空闲后再清一次队列", async () => {
    const base = createMockPlatform({ intervalMs: 150, batchSize: 1 });
    let lose = true;
    // 第一次 clear_queue 交给 mock 执行（Core 已清空），但调用方拿不到结果
    const coreSend = vi.fn(async (key: string, record: Parameters<typeof base.coreSend>[1]) => {
      if (record.type === "clear_queue" && lose) {
        lose = false;
        await base.coreSend(key, record);
        throw new Error("响应丢失");
      }
      return base.coreSend(key, record);
    });
    setPlatformForTesting({ ...base, coreSend });
    render(<ChatPanel />);
    const input = screen.getByRole("textbox", { name: t.inputLabel });
    fireEvent.change(input, { target: { value: "长任务" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await screen.findByRole("article", { name: t.assistant }, { timeout: 5000 });
    fireEvent.change(input, { target: { value: "改成先写测试" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await screen.findByTestId("pending-steer", {}, { timeout: 3000 });
    await waitFor(() => expect((input as HTMLTextAreaElement).value).toBe(""));
    fireEvent.click(screen.getByRole("button", { name: t.stop }));
    // 插话回到输入框，待插入气泡撤下；仍然发出停止
    await waitFor(() => expect((input as HTMLTextAreaElement).value).toBe("改成先写测试"));
    expect(screen.queryByTestId("pending-steer")).toBeNull();
    await waitFor(() => expect(coreSend.mock.calls.some(([, r]) => r.type === "abort")).toBe(true));
    // 本轮结束后再清一次队列；插话没有被自动发出
    await waitFor(() => expect(screen.getByText(t.stopped)).toBeTruthy(), { timeout: 8000 });
    await waitFor(() =>
      expect(coreSend.mock.calls.filter(([, r]) => r.type === "clear_queue")).toHaveLength(2),
    );
    const prompts = coreSend.mock.calls.filter(
      ([, r]) =>
        r.type === "prompt" &&
        (r as { message?: string }).message === "改成先写测试" &&
        (r as { streamingBehavior?: string }).streamingBehavior !== "steer",
    );
    expect(prompts).toHaveLength(0);
    expect(screen.queryByText(/你刚才说：「改成先写测试」/)).toBeNull();
    expect((input as HTMLTextAreaElement).value).toBe("改成先写测试");
  }, 20000);

  it("已停止的回复显示“继续”：发 /primus-continue，不新增用户气泡", async () => {
    const base = createMockPlatform({ intervalMs: 60, batchSize: 2 });
    const coreSend = vi.fn(base.coreSend);
    setPlatformForTesting({ ...base, coreSend });
    render(<ChatPanel />);
    const input = screen.getByRole("textbox", { name: t.inputLabel });
    fireEvent.change(input, { target: { value: "长任务" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await screen.findByRole("article", { name: t.assistant });
    fireEvent.click(await screen.findByRole("button", { name: t.stop }));
    const cont = await screen.findByRole("button", { name: t.continue }, { timeout: 3000 });
    fireEvent.click(cont);
    await waitFor(() =>
      expect(
        coreSend.mock.calls.some(
          ([, r]) =>
            r.type === "prompt" && (r as { message?: string }).message === "/primus-continue",
        ),
      ).toBe(true),
    );
    expect(await screen.findByText(/你刚才说：「继续」/, {}, { timeout: 5000 })).toBeTruthy();
    expect(screen.getAllByText("长任务")).toHaveLength(1);
    await waitFor(() => expect(screen.queryByRole("button", { name: t.continue })).toBeNull());
  }, 15000);

  it("输入框里按 Esc 不停止；停止进行中按钮禁用，不重复发 abort", async () => {
    const base = createMockPlatform({ intervalMs: 20, batchSize: 2 });
    const coreSend = vi.fn(base.coreSend);
    setPlatformForTesting({ ...base, coreSend });
    render(<ChatPanel />);
    const input = screen.getByRole("textbox", { name: t.inputLabel });
    fireEvent.change(input, { target: { value: "长任务" } });
    fireEvent.keyDown(input, { key: "Enter" });
    const stopBtn = await screen.findByRole("button", { name: t.stop });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(coreSend.mock.calls.some(([, r]) => r.type === "abort")).toBe(false);
    fireEvent.click(stopBtn);
    const stopping = await screen.findByRole("button", { name: t.stopping });
    expect((stopping as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(stopping);
    await waitFor(() => expect(screen.getByRole("button", { name: t.send })).toBeTruthy());
    expect(coreSend.mock.calls.filter(([, r]) => r.type === "abort")).toHaveLength(1);
  });

  it("abort 失败时停止按钮恢复可用，可以重试；成功前不提前恢复", async () => {
    const base = createMockPlatform({ intervalMs: 20, batchSize: 2 });
    let reject = true;
    // 第一次 abort 不交给 mock，而是把失败响应并入下一个批次
    const inject: CoreBatch["records"] = [];
    const coreSend = vi.fn(async (key: string, record: Parameters<typeof base.coreSend>[1]) => {
      if (record.type === "abort" && reject) {
        reject = false;
        inject.push({
          type: "response",
          id: record.id,
          command: "abort",
          success: false,
          error: "拒绝",
        });
        return;
      }
      return base.coreSend(key, record);
    });
    setPlatformForTesting({
      ...base,
      coreSend,
      sessionOpen: (ws, path, onBatch) =>
        base.sessionOpen(ws, path, (b) =>
          onBatch({ ...b, records: [...inject.splice(0), ...b.records] }),
        ),
    });
    render(<ChatPanel />);
    const input = screen.getByRole("textbox", { name: t.inputLabel });
    fireEvent.change(input, { target: { value: "长任务" } });
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.click(await screen.findByRole("button", { name: t.stop }));
    // 失败后恢复为可用的停止按钮
    const again = await screen.findByRole("button", { name: t.stop });
    expect((again as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(again);
    await waitFor(() => expect(screen.getByRole("button", { name: t.send })).toBeTruthy());
    expect(coreSend.mock.calls.filter(([, r]) => r.type === "abort")).toHaveLength(2);
  });

  it("用户消息末尾的 <file> 引用显示成文件标签，内联的文件内容不铺在气泡里", async () => {
    const platform = createMockPlatform({ intervalMs: 1, batchSize: 50 });
    setPlatformForTesting(platform);
    render(<ChatPanel />);
    const input = screen.getByRole("textbox", { name: t.inputLabel });
    fireEvent.change(input, {
      target: {
        value:
          '看看这些\n\n<file name="C:\\a\\说明.md">\n# 很长的内容\n</file>\n<file name="C:\\a\\表.xlsx"></file>',
      },
    });
    fireEvent.keyDown(input, { key: "Enter" });
    const bubble = await screen.findByRole("article", { name: t.you });
    const files = await screen.findByRole("list", { name: t.attachments.sent });
    expect(bubble.contains(files)).toBe(true);
    expect(screen.getByLabelText(`说明.md（${t.attachments.inlined}）`)).toBeTruthy();
    expect((await hoverForTooltip(() => screen.getByLabelText("表.xlsx"))).textContent).toBe(
      "C:\\a\\表.xlsx",
    );
    expect(bubble.textContent).toContain("看看这些");
    expect(bubble.textContent).not.toContain("很长的内容");
    expect(bubble.textContent).not.toContain("<file");
    // 已发送的文件标签可以点开，在右栏预览
    fireEvent.click(
      screen.getByRole("button", { name: t.attachments.open.replace("{name}", "表.xlsx") }),
    );
    expect(usePreviewStore.getState().path).toBe("C:\\a\\表.xlsx");
  });

  it("输入框里的附件能点开：有路径的在右栏预览，已发送的图片点开大图", async () => {
    const platform = createMockPlatform({ intervalMs: 1, batchSize: 50, attachmentDelayMs: 1 });
    setPlatformForTesting(platform);
    const openName = (n: string) => t.attachments.open.replace("{name}", n);
    render(<ChatPanel />);
    await pickFilesFromMenu();
    fireEvent.click(await screen.findByRole("button", { name: openName("README.md") }));
    expect(usePreviewStore.getState().path).toBe("C:\\Users\\mock\\示例工作区\\README.md");
    cleanup();
    render(
      <UserBubble
        text="看图"
        index={0}
        images={[{ type: "image", mimeType: "image/png", data: "AAAA" }]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: openName(t.attachments.sentImage) }));
    const dialog = await screen.findByRole("dialog", { name: t.attachments.sentImage });
    expect(within(dialog).getByRole("img", { name: t.attachments.sentImage })).toBeTruthy();
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("键盘打开大图后按 Esc 关闭，焦点回到打开的按钮", async () => {
    render(
      <UserBubble
        text="看图"
        index={0}
        images={[{ type: "image", mimeType: "image/png", data: "AAAA" }]}
      />,
    );
    const opener = screen.getByRole("button", {
      name: t.attachments.open.replace("{name}", t.attachments.sentImage),
    });
    opener.focus();
    fireEvent.click(opener);
    const dialog = await screen.findByRole("dialog", { name: t.attachments.sentImage });
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(opener));
  });

  it("回复出错显示错误卡片，可去设置检查渠道；“继续”发 /primus-continue 接着做，不重发上一句", async () => {
    const platform = createMockPlatform({ intervalMs: 1, batchSize: 50 });
    setPlatformForTesting(platform);
    const prompts: string[] = [];
    const commands: string[] = [];
    const coreSend = platform.coreSend.bind(platform);
    vi.spyOn(platform, "coreSend").mockImplementation((key, record) => {
      const r = record as { type: string; message?: unknown };
      if (isUserPrompt(r)) prompts.push(String(r.message));
      else if (r.type === "prompt") commands.push(String(r.message));
      return coreSend(key, record);
    });
    render(<ChatPanel />);
    const input = screen.getByRole("textbox", { name: t.inputLabel });
    fireEvent.change(input, { target: { value: "你好 #错误:认证" } });
    fireEvent.keyDown(input, { key: "Enter" });
    const card = await screen.findByRole("region", {
      name: `${t.replyFailed}：${t.replyError.categories.auth.title}`,
    });
    fireEvent.click(within(card).getByRole("button", { name: t.replyError.details }));
    expect(card.textContent).toContain("401");
    expect(within(card).queryByRole("button", { name: t.replyError.retry })).toBeNull();
    fireEvent.click(within(card).getByRole("button", { name: t.replyError.openSettings }));
    expect(useRouter().push).toHaveBeenCalledWith("/settings/?group=models");
    fireEvent.click(within(card).getByRole("button", { name: t.continue }));
    await waitFor(() => expect(commands).toContain("/primus-continue"));
    // 不重发上一句；继续的回复接在同一轮里，没有新的用户气泡
    expect(prompts).toEqual(["你好 #错误:认证"]);
    expect(await screen.findByText(/你刚才说：「继续」/)).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("region", { name: /回复出错/ })).toBeNull());
    expect(screen.getAllByText("你好 #错误:认证")).toHaveLength(1);
  });

  it("自动重试时显示倒计时与停止重试；停止后显示错误卡片并注明已停止", async () => {
    const platform = createMockPlatform({ intervalMs: 1, batchSize: 50 });
    setPlatformForTesting(platform);
    const sent: string[] = [];
    const coreSend = platform.coreSend.bind(platform);
    vi.spyOn(platform, "coreSend").mockImplementation((key, record) => {
      sent.push((record as { type: string }).type);
      return coreSend(key, record);
    });
    render(<ChatPanel />);
    const input = screen.getByRole("textbox", { name: t.inputLabel });
    fireEvent.change(input, { target: { value: "你好 #错误:重试" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(await screen.findByText(/秒后进行第 1\/3 次重试/)).toBeTruthy();
    expect(screen.queryByRole("region", { name: /回复出错/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: t.replyError.stopRetry }));
    await waitFor(() => expect(sent).toContain("abort_retry"));
    const card = await screen.findByRole("region", {
      name: `${t.replyFailed}：${t.replyError.categories.connection.title}`,
    });
    expect(card.textContent).toContain(t.replyError.retryCancelled);
    expect(screen.queryByRole("button", { name: t.replyError.stopRetry })).toBeNull();
    await waitFor(() => expect(screen.getByRole("button", { name: t.send })).toBeTruthy());
  });

  it("时间线按悬浮输入框的实测高度留出底部空间，欢迎页不被遮挡", () => {
    const spy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        const h = this.querySelector("form") ? 150 : 0;
        return { height: h, width: 0, top: 0, left: 0, right: 0, bottom: h, x: 0, y: 0 } as DOMRect;
      });
    try {
      render(<ChatPanel />);
      const scroller = screen
        .getByRole("heading", { name: t.welcomeTitle })
        .closest(".overflow-y-auto") as HTMLElement;
      // 输入框 150px + 间距 20px
      expect(scroller.style.paddingBottom).toBe("170px");
      // 底部渐隐盖层（不给滚动容器加遮罩）：输入框上沿之上 20px 内淡出，输入框后面不透出正文
      expect(scroller.className).not.toContain("composer-fade");
      const fade = document.querySelector(".composer-fade") as HTMLElement;
      expect(fade.style.getPropertyValue("--composer-h")).toBe("150px");
      expect(fade.style.getPropertyValue("--composer-fade")).toBe("20px");
    } finally {
      spy.mockRestore();
    }
  });
});

describe("消息索引文本", () => {
  it("只有图片的用户消息显示“图片”，不留空", () => {
    expect(indexText("", true)).toBe(strings.chat.attachments.sentImage);
    expect(indexText("[Image converted from image/bmp to image/png.]", true)).toBe(
      strings.chat.attachments.sentImage,
    );
    expect(indexText("看图", true)).toBe("看图");
    expect(indexText("", false)).toBe("");
  });
});
