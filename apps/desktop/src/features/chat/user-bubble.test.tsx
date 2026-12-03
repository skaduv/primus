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
