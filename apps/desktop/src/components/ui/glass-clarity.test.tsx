import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { composerGhostClass } from "@/features/chat/composer-ghost";
import { ModelPicker } from "@/features/chat/model-picker";
import { GlassButton } from "./glass-button";
import {
  GlassDialog,
  GlassDialogContent,
  GlassDialogDescription,
  GlassDialogTitle,
} from "./glass-dialog";
import { resolveMapSize } from "./glass-surface";
import { Tabs, TabsList, TabsTrigger } from "./glass-tabs";

describe("高分屏 / 4K 清晰度防退化检查", () => {
  it("Windows：字体优先回落标准 Microsoft YaHei（先于 YaHei UI），避免细横画压扁断笔", () => {
    const css = readFileSync(resolve(__dirname, "../../app/globals.css"), "utf8");
    const yaheiIdx = css.indexOf('"Microsoft YaHei"');
    const yaheiUiIdx = css.indexOf('"Microsoft YaHei UI"');
    expect(yaheiIdx).toBeGreaterThan(-1);
    expect(yaheiUiIdx).toBeGreaterThan(yaheiIdx);
  });

  it("macOS：body 使用灰度抗锯齿（-webkit-font-smoothing 仅 macOS 生效，不作为 Windows 清晰度保障）", () => {
    const css = readFileSync(resolve(__dirname, "../../app/globals.css"), "utf8");
    expect(css).toMatch(/body\s*\{[^}]*-webkit-font-smoothing:\s*antialiased;/);
    expect(css).not.toMatch(/-webkit-font-smoothing:\s*auto;/);
  });

  it("折射贴图：小面板（弹窗/菜单/按钮）在高分屏也保持 256，只有大面板升到 384 / 512", () => {
    const prev = window.devicePixelRatio;
    Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: 2 });
    try {
      expect(resolveMapSize(480, 360)).toBe(256);
      expect(resolveMapSize(480, 360, false)).toBe(256);
      expect(resolveMapSize(480, 360, true)).toBe(512);
      expect(resolveMapSize(160, 100, true)).toBe(256);
      expect(resolveMapSize(200, 100, true)).toBe(384);
    } finally {
      Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: prev });
    }
  });

  it("输入框底栏幽灵按钮采用 text-sm font-medium，模型按钮主名称与思考档位主次分明", () => {
    expect(composerGhostClass()).toContain("text-sm");
    expect(composerGhostClass()).toContain("font-medium");

    render(
      <ModelPicker
        models={[
          {
            key: "openai/deepseek-v4.1-flash",
            provider: "openai",
            id: "deepseek-v4.1-flash",
            name: "deepseek-v4.1-flash",
            api: "openai-responses",
            reasoning: true,
            image: false,
            contextWindow: 128000,
            maxTokens: 8192,
          },
        ]}
        current="openai/deepseek-v4.1-flash"
        thinkingLevel="high"
        thinkingLevels={["low", "high", "xhigh", "max"]}
        onOpenSettings={() => {}}
        onSelectModel={() => {}}
        onSelectThinking={() => {}}
      />,
    );
    const modelName = screen.getByText("deepseek-v4.1-flash");
    const level = screen.getByText("· 高");
    expect(modelName.className).toContain("text-fg");
    expect(level.className).toContain("text-muted");
    expect(level.className).toContain("font-normal");
  });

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
