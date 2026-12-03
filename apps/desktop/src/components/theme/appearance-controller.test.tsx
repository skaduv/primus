import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { initialAppearance, useAppearanceStore } from "@/stores/appearance-store";
import { AppearanceController } from "./appearance-controller";

describe("外观控制器", () => {
  afterEach(() => {
    useAppearanceStore.setState(initialAppearance);
    document.documentElement.classList.remove("dark", "glass-clear", "page-hidden");
  });

  it("玻璃效果拉到最低时窗口背景完全透明，其余档位保持磨砂", () => {
    render(<AppearanceController />);
    expect(document.documentElement.classList.contains("glass-clear")).toBe(false);
    act(() => useAppearanceStore.getState().setGlassTint(0));
    expect(document.documentElement.classList.contains("glass-clear")).toBe(true);
    act(() => useAppearanceStore.getState().setGlassTint(0.01));
    expect(document.documentElement.classList.contains("glass-clear")).toBe(false);
  });

  it("页面不可见时给 <html> 加 page-hidden（暂停 CSS 动画），回到前台去掉", () => {
    let hidden = false;
    const desc = Object.getOwnPropertyDescriptor(Document.prototype, "hidden");
    Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
    try {
      const { unmount } = render(<AppearanceController />);
      const root = document.documentElement.classList;
      expect(root.contains("page-hidden")).toBe(false);
      hidden = true;
      act(() => void document.dispatchEvent(new Event("visibilitychange")));
      expect(root.contains("page-hidden")).toBe(true);
      hidden = false;
      act(() => void document.dispatchEvent(new Event("visibilitychange")));
      expect(root.contains("page-hidden")).toBe(false);
      hidden = true;
      act(() => void document.dispatchEvent(new Event("visibilitychange")));
      unmount();
      expect(root.contains("page-hidden")).toBe(false);
    } finally {
      // 恢复原型上的 getter
      delete (document as { hidden?: boolean }).hidden;
      if (desc) expect(Object.getOwnPropertyDescriptor(document, "hidden")).toBeUndefined();
    }
  });

  it("空闲时没有常驻的装饰性无限动画：欢迎页标志浮动有限次，隐藏时全部暂停", () => {
    const css = readFileSync(resolve(__dirname, "../../app/globals.css"), "utf8");
    const float = css.match(/\.logo-assemble-float\s*\{[^}]*\}/)?.[0] ?? "";
    expect(float).toMatch(/animation:\s*logo-float[^;]*\s3;/);
    expect(float).not.toContain("infinite");
    expect(css).toMatch(
      /html\.page-hidden \*[^{]*\{[^}]*animation-play-state:\s*paused !important;/,
    );
  });

  it("按主题切换 <html> 的 dark 类", () => {
    render(<AppearanceController />);
    // 测试环境的系统偏好为浅色
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    act(() => useAppearanceStore.getState().setTheme("dark"));
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    act(() => useAppearanceStore.getState().setTheme("light"));
    expect(document.documentElement.classList.contains("dark")).toBe(false);
  });
});
