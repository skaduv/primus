import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useRouter } from "next/navigation";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { setInspectorTab } from "@/features/changes/changes-store";
import { showPreview, usePreviewStore } from "@/features/files/preview-store";
import {
  setPlatformForTesting,
  setWindowControlsForTesting,
  type WindowControls,
} from "@/lib/platform";
import { createMockPlatform } from "@/lib/platform/mock";
import { strings } from "@/lib/strings";
import { initialAppState, useAppStore } from "@/stores/app-store";
import { AppShell, inspectorPanel } from "./app-shell";

function setViewport(width: number, height: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: height });
}

/** 面板外层玻璃容器（GlassPanel 根元素，带 shrink-0 与内联尺寸）的样式 */
const panelStyle = (el: HTMLElement) =>
  ((el.closest(".seam-mask") ?? el.closest(".shrink-0")) as HTMLElement).style;

function fakeWindowControls(): WindowControls {
  return {
    minimize: vi.fn(async () => {}),
    toggleMaximize: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    isMaximized: vi.fn(async () => false),
    animateWidth: vi.fn(async () => true),
    setMinWidth: vi.fn(async () => {}),
    setAcrylic: vi.fn(async () => {}),
    onMaximizedChange: vi.fn(async (listener) => {
      listener(false);
      return () => {};
    }),
  };
}

describe("主界面外壳", () => {
  const original = { width: window.innerWidth, height: window.innerHeight };
  // 右栏按需加载：先预取，用例里同步渲染（与启动后空闲预取一致）
  beforeAll(() => inspectorPanel.preload());
  beforeEach(() => {
    // 以下用例多数检查右栏：先展开它（默认收起，见下一条用例）
    useAppStore.setState({ ...initialAppState, inspectorPanelOpen: true });
    usePreviewStore.setState({ path: null, seq: 0 });
    setViewport(1280, 800);
  });
  afterEach(() => {
    setViewport(original.width, original.height);
    setWindowControlsForTesting(undefined);
  });

  it("打开应用时默认收起右栏，只显示会话列表与对话区", () => {
    useAppStore.setState(initialAppState);
    render(<AppShell />);
    expect(screen.getByRole("navigation", { name: strings.layout.sessions })).toBeTruthy();
    expect(screen.queryByRole("complementary", { name: strings.layout.inspector })).toBeNull();
    expect(screen.getByRole("button", { name: strings.layout.showInspector })).toBeTruthy();
  });

  it("显示三栏，不再有顶栏", () => {
    render(<AppShell />);
    expect(screen.queryByRole("banner")).toBeNull();
    const nav = screen.getByRole("navigation", { name: strings.layout.sessions });
    const main = screen.getByRole("main", { name: strings.layout.timeline });
    const aside = screen.getByRole("complementary", { name: strings.layout.inspector });
    expect(nav).toBeTruthy();
    expect(main).toBeTruthy();
    expect(aside).toBeTruthy();
    // 接缝遮罩只套在背景层：前景内容不落入 .seam-mask（mask-image + translateZ(0)），保留 ClearType 与高分屏锐度
    expect(nav.closest(".seam-mask")).toBeNull();
    expect(main.closest(".seam-mask")).toBeNull();
    expect(aside.closest(".seam-mask")).toBeNull();
  });

  it("按 store 状态收起左右栏（吸附动画结束后卸载）", async () => {
    render(<AppShell />);
    act(() => useAppStore.setState({ sessionsPanelOpen: false, inspectorPanelOpen: false }));
    await waitFor(() => {
      expect(screen.queryByRole("navigation", { name: strings.layout.sessions })).toBeNull();
      expect(screen.queryByRole("complementary", { name: strings.layout.inspector })).toBeNull();
    });
  });

  it("纸面角上的开关按钮收起、展开左右栏", () => {
    render(<AppShell />);
    fireEvent.click(screen.getByRole("button", { name: strings.layout.hideSessions }));
    expect(useAppStore.getState().sessionsPanelOpen).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: strings.layout.showSessions }));
    expect(useAppStore.getState().sessionsPanelOpen).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: strings.layout.hideInspector }));
    expect(useAppStore.getState().inspectorPanelOpen).toBe(false);
  });

  it("右栏分变更、预览两页：打开文件时切到预览，显示文件名与内容，可关闭", async () => {
    render(<AppShell />);
    expect(screen.getAllByRole("tab").map((x) => x.textContent)).toEqual([
      strings.changes.tab,
      strings.changes.previewTab,
    ]);
    act(() => setInspectorTab("changes"));
    expect(screen.getByText(strings.changes.noSession)).toBeTruthy();
    act(() => showPreview("/w/src/main.ts"));
    expect(await screen.findByRole("heading", { name: "main.ts" })).toBeTruthy();
    expect(await screen.findByText(/answer = 42/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: strings.preview.close }));
    expect(screen.queryByRole("heading", { name: "main.ts" })).toBeNull();
  });

  it("预览提示：二进制、截断、图片超限；重新读取同一文件时保留原内容并丢弃过期结果", async () => {
    type Text = { kind: "text"; text: string; truncated: boolean; size: number };
    const platform = createMockPlatform();
    const pending: ((v: Text) => void)[] = [];
    vi.spyOn(platform, "previewFile").mockImplementation(async (path) => {
      if (path.endsWith(".bin")) return { kind: "binary", size: 10 };
      return new Promise<Text>((resolve) => pending.push(resolve));
    });
    vi.spyOn(platform, "attachmentImage").mockRejectedValue("图片超过 20 MB，无法作为图片发送");
    setPlatformForTesting(platform);
    try {
      render(<AppShell />);
      act(() => showPreview("/w/a.bin"));
      expect(await screen.findByText(strings.preview.binary)).toBeTruthy();
      act(() => showPreview("/w/huge.png"));
      expect(await screen.findByText(strings.preview.imageTooLarge)).toBeTruthy();
      expect(screen.queryByText(/无法作为图片发送/)).toBeNull();
      act(() => showPreview("/w/big.log"));
      await waitFor(() => expect(pending).toHaveLength(1));
      await act(async () =>
        pending[0]?.({ kind: "text", text: "旧内容", truncated: true, size: 2e6 }),
      );
      expect(screen.getByText("旧内容")).toBeTruthy();
      expect(screen.getByText(strings.preview.truncated)).toBeTruthy();
      // 再次打开同一文件两次：读取期间仍显示原内容；先发出的那次迟到时被丢弃
      act(() => showPreview("/w/big.log"));
      act(() => showPreview("/w/big.log"));
      await waitFor(() => expect(pending).toHaveLength(3));
      expect(screen.getByText("旧内容")).toBeTruthy();
      await act(async () =>
        pending[2]?.({ kind: "text", text: "新内容", truncated: false, size: 1 }),
      );
      await act(async () =>
        pending[1]?.({ kind: "text", text: "过期", truncated: false, size: 1 }),
      );
      expect(screen.getByText("新内容")).toBeTruthy();
      expect(screen.queryByText("过期")).toBeNull();
    } finally {
      setPlatformForTesting(undefined);
    }
  });

  it("左栏设置按钮先展开菜单，选“设置”才打开设置页", async () => {
    render(<AppShell />);
    const trigger = screen.getByRole("button", { name: strings.layout.settings });
    fireEvent.keyDown(trigger, { key: "Enter" });
    expect(useRouter().push).not.toHaveBeenCalledWith("/settings/");
    for (const label of [
      strings.layout.menuAccount,
      strings.layout.menuUsage,
      strings.layout.menuCapabilities,
    ]) {
      expect(await screen.findByRole("menuitem", { name: new RegExp(label) })).toBeTruthy();
    }
    fireEvent.click(screen.getByRole("menuitem", { name: strings.layout.menuSettings }));
    expect(useRouter().push).toHaveBeenCalledWith("/settings/");
  });

  it.each([
    [strings.layout.menuCapabilities, "capabilities"],
    [strings.layout.menuAccount, "account"],
  ])("%s 菜单项打开对应设置分组", async (name, group) => {
    render(<AppShell />);
    fireEvent.keyDown(screen.getByRole("button", { name: strings.layout.settings }), {
      key: "Enter",
    });
    fireEvent.click(await screen.findByRole("menuitem", { name }));
    expect(useRouter().push).toHaveBeenCalledWith(`/settings/?group=${group}`);
  });

  it("空会话显示欢迎页（建议从建议池随机取 3 条），点建议填入输入框", () => {
    render(<AppShell />);
    const shown = strings.chat.suggestions.filter((s) => screen.queryByRole("button", { name: s }));
    expect(shown).toHaveLength(3);
    const suggestion = shown[0] as string;
    fireEvent.click(screen.getByRole("button", { name: suggestion }));
    const input = screen.getByRole("textbox", { name: strings.chat.inputLabel });
    expect((input as HTMLTextAreaElement).value).toBe(suggestion);
  });

  it("左右栏有可聚焦的拖动条；底部抽屉默认收起，打开后可切换标签", () => {
    render(<AppShell />);
    expect(screen.getByRole("separator", { name: strings.layout.resizeSessions })).toBeTruthy();
    expect(screen.getByRole("separator", { name: strings.layout.resizeInspector })).toBeTruthy();
    expect(screen.queryByRole("region", { name: strings.layout.drawer })).toBeNull();

    act(() => useAppStore.setState({ bottomDrawerOpen: true }));
    const drawer = screen.getByRole("region", { name: strings.layout.drawer });
    expect(panelStyle(drawer).height).toBe("220px");
    expect(screen.getByRole("separator", { name: strings.layout.resizeDrawer })).toBeTruthy();
    expect(screen.getByRole("tab", { name: strings.drawerTabs.terminal })).toBeTruthy();
    fireEvent.mouseDown(screen.getByRole("tab", { name: strings.drawerTabs.logs }));
    expect(screen.getByText(strings.drawerTabs.logsEmpty)).toBeTruthy();

    act(() => useAppStore.setState({ bottomDrawerOpen: false }));
    expect(screen.queryByRole("region", { name: strings.layout.drawer })).toBeNull();
  });

  it("拖动条调整左栏宽度并写回 store，收起左栏时拖动条一起隐藏", () => {
    render(<AppShell />);
    const nav = screen.getByRole("navigation", { name: strings.layout.sessions });
    expect(panelStyle(nav).width).toBe("232px");
    const handle = screen.getByRole("separator", { name: strings.layout.resizeSessions });
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(useAppStore.getState().sessionsPanelWidth).toBe(248);
    expect(panelStyle(nav).width).toBe("248px");
    act(() => useAppStore.setState({ sessionsPanelOpen: false }));
    expect(screen.queryByRole("separator", { name: strings.layout.resizeSessions })).toBeNull();
  });

  it("屏幕边缘截短窗口时，最小宽度跟随实际宽度，不会再次撑出屏幕", async () => {
    const controls = fakeWindowControls();
    vi.mocked(controls.animateWidth).mockImplementationOnce(async () => {
      setViewport(840, 640);
      window.dispatchEvent(new Event("resize"));
      return true;
    });
    setWindowControlsForTesting(controls);
    useAppStore.setState({ ...initialAppState, inspectorPanelOpen: false });
    setViewport(700, 640);
    render(<AppShell />);

    await waitFor(() => expect(controls.setMinWidth).toHaveBeenCalledWith(596));
    fireEvent.click(screen.getByRole("button", { name: strings.layout.showInspector }));
    await waitFor(() => expect(controls.setMinWidth).toHaveBeenLastCalledWith(840));
    expect(controls.setMinWidth).not.toHaveBeenCalledWith(960);
  });

  it("最小窗口 960×640 下把过宽的栏收缩到中央放得下，窗口放大后恢复", async () => {
    useAppStore.setState({ sessionsPanelWidth: 400, inspectorPanelWidth: 560 });
    setViewport(960, 640);
    render(<AppShell />);
    const nav = screen.getByRole("navigation", { name: strings.layout.sessions });
    const aside = screen.getByRole("complementary", { name: strings.layout.inspector });
    // 960 - 内边距 16 - 中央下限 380 = 564（拖动条叠在接缝上不占宽度）：右栏先压到下限 240，左栏得 324
    expect(panelStyle(aside).width).toBe("240px");
    expect(panelStyle(nav).width).toBe("324px");
    expect(
      screen
        .getByRole("separator", { name: strings.layout.resizeSessions })
        .getAttribute("aria-valuemax"),
    ).toBe("324");

    act(() => {
      setViewport(2560, 1440);
      window.dispatchEvent(new Event("resize"));
    });
    await waitFor(() => {
      expect(panelStyle(nav).width).toBe("400px");
      expect(panelStyle(aside).width).toBe("560px");
    });
  });
});

describe("snapEase", () => {
  it("与 CSS 曲线一致：0→0、1→1、单调、快起慢停", async () => {
    const { snapEase } = await import("./app-shell");
    expect(snapEase(0)).toBeCloseTo(0, 3);
    expect(snapEase(1)).toBeCloseTo(1, 3);
    expect(snapEase(0.25)).toBeGreaterThan(0.5);
    let last = 0;
    for (let i = 1; i <= 20; i++) {
      const v = snapEase(i / 20);
      expect(v).toBeGreaterThanOrEqual(last);
      last = v;
    }
  });
});
