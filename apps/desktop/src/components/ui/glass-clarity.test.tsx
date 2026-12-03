import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { GlassButton } from "./glass-button";
import {
  GlassDialog,
  GlassDialogContent,
  GlassDialogDescription,
  GlassDialogTitle,
} from "./glass-dialog";
import { Tabs, TabsList, TabsTrigger } from "./glass-tabs";

describe("高分屏 / 4K 清晰度防退化检查", () => {
  it("GlassButton 静止时不常驻 will-change: transform（避免按钮文字与图标留在离屏层发虚）", () => {
    render(
      <GlassButton variant="capsule" size={36}>
        <span>新建会话</span>
      </GlassButton>,
    );
    const btn = screen.getByRole("button", { name: "新建会话" });
    const inner = btn.firstElementChild as HTMLElement;
    expect(inner.style.willChange).toBe("");
    expect(inner.style.transform).toBe("");
  });

  it("GlassDialogContent 使用整数像素居中，不用 translate(-50%, -50%) 亚像素偏移", () => {
    render(
      <GlassDialog open>
        <GlassDialogContent>
          <GlassDialogTitle>确认操作</GlassDialogTitle>
          <GlassDialogDescription>此操作不可撤销</GlassDialogDescription>
        </GlassDialogContent>
      </GlassDialog>,
    );
    const dialog = screen.getByRole("dialog", { name: "确认操作" });
    expect(dialog.className).not.toContain("-translate-x-1/2");
    expect(dialog.className).not.toContain("-translate-y-1/2");
    expect(dialog.className).toContain("m-auto");
    const desc = screen.getByText("此操作不可撤销");
    expect(desc.className).toContain("text-muted");
    expect(desc.className).not.toContain("opacity-65");
  });

  it("GlassTabs 静止时不常驻 will-change-transform，且不在文字上方开启 backdropFilter", () => {
    const { container } = render(
      <Tabs defaultValue="a">
        <TabsList>
          <TabsTrigger value="a">浅色</TabsTrigger>
          <TabsTrigger value="b">深色</TabsTrigger>
        </TabsList>
      </Tabs>,
    );
    expect(container.querySelector(".will-change-transform")).toBeNull();
    const list = screen.getByRole("tablist");
    for (const el of list.querySelectorAll<HTMLElement>("[aria-hidden='true']")) {
      if (el.style.visibility === "hidden") {
        expect(el.style.backdropFilter).toBe("none");
      }
    }
  });
});
