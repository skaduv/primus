import { appendFileTags } from "@primus/protocol";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TOOLTIP_DELAY } from "@/components/ui/tooltip";
import { strings } from "@/lib/strings";
import { COPIED_MS } from "./copy-button";
import { UserBubble } from "./user-bubble";

const t = strings.chat;

let writeText: ReturnType<typeof vi.fn<(text: string) => Promise<void>>>;

beforeEach(() => {
  writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve());
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
});

afterEach(() => {
  vi.useRealTimers();
  Reflect.deleteProperty(navigator, "clipboard");
});

describe("用户消息的复制按钮", () => {
  it("复制正文，图标与名称换成“已复制”，约 1.5 秒后恢复", async () => {
    vi.useFakeTimers();
    render(<UserBubble index={0} text={"第一行\n第二行"} />);
    const bubble = screen.getByRole("article", { name: t.you });
    const button = within(bubble).getByRole("button", { name: t.copy });
    // 悬停提示（统一 Tooltip）显示按钮名称
    fireEvent.pointerMove(button, { pointerType: "mouse" });
    act(() => {
      vi.advanceTimersByTime(TOOLTIP_DELAY + 10);
    });
    expect(screen.getByRole("tooltip").textContent).toBe(t.copy);
    await act(async () => {
      fireEvent.click(button);
    });
    expect(writeText).toHaveBeenCalledExactlyOnceWith("第一行\n第二行");
    expect(within(bubble).getByRole("button", { name: t.copied })).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(COPIED_MS);
    });
    expect(within(bubble).getByRole("button", { name: t.copy })).toBeTruthy();
  });

  it("只复制正文，不带附件的 <file> 引用（含内联内容）", async () => {
    const text = appendFileTags("看看这两个文件", [
      { path: "C:\\work\\a.png" },
      { path: "C:\\work\\notes.md", content: "# 笔记\n内容" },
    ]);
    render(<UserBubble index={2} text={text} />);
    // 附件仍显示成标签
    expect(screen.getByRole("list", { name: t.attachments.sent })).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: t.copy }));
    });
    expect(writeText).toHaveBeenCalledExactlyOnceWith("看看这两个文件");
  });

  it("只有附件没有正文时不显示复制按钮", () => {
    render(<UserBubble index={0} text={appendFileTags("", [{ path: "C:\\work\\a.png" }])} />);
    expect(screen.queryByRole("button", { name: t.copy })).toBeNull();
  });

  it("写入剪贴板失败时保持原样", async () => {
    writeText.mockRejectedValueOnce(new Error("denied"));
    render(<UserBubble index={0} text="你好" />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: t.copy }));
    });
    expect(screen.getByRole("button", { name: t.copy })).toBeTruthy();
    expect(screen.queryByRole("button", { name: t.copied })).toBeNull();
  });

  it("操作行默认隐藏，悬停 / 焦点进入时显示，触屏常显，减少动态效果时不做过渡", () => {
    render(<UserBubble index={0} text="你好" />);
    const row = screen.getByRole("button", { name: t.copy }).parentElement;
    const cls = row?.className ?? "";
    for (const c of [
      "opacity-0",
      "group-hover/user:opacity-100",
      "focus-within:opacity-100",
      "[@media(hover:none)]:opacity-100",
      "motion-reduce:transition-none",
    ])
      expect(cls).toContain(c);
    expect(screen.getByRole("article", { name: t.you }).className).toContain("group/user");
  });

  it("显示随消息发送的图片；文件标签全部保留（缩略图对不上是哪个文件）", () => {
    const image = { type: "image" as const, data: "AAAA", mimeType: "image/png" };
    const text = appendFileTags("看图", [{ path: "C:\\work\\a.png" }, { path: "C:\\work\\b.md" }]);
    render(
      <UserBubble
        index={0}
        text={`${text}\n\n[Image converted from image/bmp to image/png.]`}
        images={[image]}
      />,
    );
    const imgs = within(screen.getByRole("list", { name: t.attachments.sentImages })).getAllByRole(
      "img",
    );
    // 缩略图用 Blob URL，不把 base64 塞进 DOM 属性
    expect(imgs).toHaveLength(1);
    expect(imgs[0]?.getAttribute("src")).toMatch(/^blob:/);
    const files = within(screen.getByRole("list", { name: t.attachments.sent })).getAllByRole(
      "listitem",
    );
    expect(files.map((f) => f.textContent)).toEqual(["a.png", "b.md"]);
    // 说明行不进气泡
    expect(screen.getByText("看图")).toBeTruthy();
    expect(screen.queryByText(/Image converted/)).toBeNull();
  });

  it("读取失败的图片与粘贴的图片同时发送：失败文件的标签不被缩略图顶掉", () => {
    const image = { type: "image" as const, data: "AAAA", mimeType: "image/png" };
    render(
      <UserBubble
        index={0}
        text={appendFileTags("看图", [{ path: "C:\\work\\broken.png" }])}
        images={[image]}
      />,
    );
    expect(screen.getByRole("list", { name: t.attachments.sent }).textContent).toContain(
      "broken.png",
    );
  });

  it("图片没有发给模型时（不看图、读取失败）保留文件标签", () => {
    render(<UserBubble index={0} text={appendFileTags("看图", [{ path: "C:\\work\\a.png" }])} />);
    expect(screen.queryByRole("list", { name: t.attachments.sentImages })).toBeNull();
    expect(screen.getByRole("list", { name: t.attachments.sent }).textContent).toContain("a.png");
  });
});

describe("随消息使用的能力", () => {
  it("图片生成、技能、MCP 显示成气泡上方的标签，说明原文不进气泡", () => {
    const c = t.capabilities;
    const text = `${c.useImage}\n${c.useSkills.replace("{names}", "/pdf、/lint")}\n${c.useMcp.replace("{names}", "/github")}\n\n一只橘猫`;
    render(<UserBubble index={0} text={text} />);
    const tags = screen.getByRole("list", { name: c.sentLabel });
    expect(
      within(tags)
        .getAllByRole("listitem")
        .map((li) => li.textContent),
    ).toEqual([c.image, "/pdf", "/lint", "/github"]);
    const bubble = screen.getByRole("article", { name: t.you });
    expect(bubble.textContent).not.toContain(c.useImage);
    expect(bubble.textContent).not.toContain("请使用以下");
    expect(screen.getByText("一只橘猫")).toBeTruthy();
  });
});

describe("长篇用户消息自动折叠", () => {
  const scrollHeightDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight");
  const clientWidthDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
  const origResizeObserver = globalThis.ResizeObserver;

  afterEach(() => {
    if (scrollHeightDesc)
      Object.defineProperty(HTMLElement.prototype, "scrollHeight", scrollHeightDesc);
    else Reflect.deleteProperty(HTMLElement.prototype, "scrollHeight");
    if (clientWidthDesc)
      Object.defineProperty(HTMLElement.prototype, "clientWidth", clientWidthDesc);
    else Reflect.deleteProperty(HTMLElement.prototype, "clientWidth");
    globalThis.ResizeObserver = origResizeObserver;
  });

  function mockTextMetrics(getHeight: () => number, getWidth: () => number = () => 400) {
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
      configurable: true,
      get(this: HTMLElement) {
        return this.tagName === "P" ? getHeight() : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get(this: HTMLElement) {
        return this.tagName === "P" ? getWidth() : 0;
      },
    });
  }

  it("短消息不折叠、不显示展开按钮", () => {
    mockTextMetrics(() => 90);
    render(<UserBubble index={0} text={"第一行\n第二行\n第三行"} />);
    expect(screen.queryByRole("button", { name: t.expandMessage })).toBeNull();
    expect(screen.queryByRole("button", { name: t.collapseMessage })).toBeNull();
    const p = screen.getByText(/第一行/);
    expect(p.className).not.toContain("user-bubble-collapsed");
  });

  it("长篇消息默认折叠，可展开与收起，折叠时复制仍复制全文", async () => {
    mockTextMetrics(() => 320);
    const longText = Array.from({ length: 15 }, (_, i) => `第 ${i + 1} 行长篇正文内容`).join("\n");
    render(<UserBubble index={0} text={longText} />);

    const p = screen.getByText(/第 1 行长篇正文内容/);
    expect(p.className).toContain("user-bubble-collapsed");
    expect(p.className).toContain("overflow-hidden");
    // 折叠高度 = 计算行高（jsdom 下回落 22.4px）× 6，与溢出判断同一口径；渐隐用盖层而非 mask-image
    expect(Number.parseFloat(p.style.maxHeight)).toBeCloseTo(22.4 * 6, 3);
    expect(p.parentElement?.querySelector(".user-bubble-fade")).toBeTruthy();

    const expandBtn = screen.getByRole("button", { name: t.expandMessage });
    expect(expandBtn.getAttribute("aria-expanded")).toBe("false");
    expect(expandBtn.getAttribute("aria-controls")).toBe(p.id);

    // 折叠状态下点击复制，依然复制完整正文
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: t.copy }));
    });
    expect(writeText).toHaveBeenCalledExactlyOnceWith(longText);

    // 点击展开全文
    fireEvent.click(expandBtn);
    expect(p.className).not.toContain("user-bubble-collapsed");
    expect(p.style.maxHeight).toBe("");
    expect(p.parentElement?.querySelector(".user-bubble-fade")).toBeNull();
    const collapseBtn = screen.getByRole("button", { name: t.collapseMessage });
    expect(collapseBtn.getAttribute("aria-expanded")).toBe("true");

    // 再次点击收起
    fireEvent.click(collapseBtn);
    expect(p.className).toContain("user-bubble-collapsed");
    expect(
      screen.getByRole("button", { name: t.expandMessage }).getAttribute("aria-expanded"),
    ).toBe("false");
  });

  it("隐藏态（尺寸为 0）不误清折叠状态；窗口变宽后不足 6 行则隐藏展开按钮", () => {
    let height = 300;
    let width = 320;
    mockTextMetrics(
      () => height,
      () => width,
    );
    let onResize: (() => void) | undefined;
    globalThis.ResizeObserver = class {
      constructor(cb: ResizeObserverCallback) {
        onResize = () => cb([], this as unknown as ResizeObserver);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;

    render(<UserBubble index={0} text={"一段较长的连续正文".repeat(30)} />);
    expect(screen.getByRole("button", { name: t.expandMessage })).toBeTruthy();

    // 切标签 / 进设置导致隐藏（display: none）时尺寸归零，保持折叠态
    height = 0;
    width = 0;
    act(() => onResize?.());
    expect(screen.getByRole("button", { name: t.expandMessage })).toBeTruthy();

    // 窗口拉宽后正文只占 4 行，不再显示展开按钮
    height = 90;
    width = 900;
    act(() => onResize?.());
    expect(screen.queryByRole("button", { name: t.expandMessage })).toBeNull();
  });
});
