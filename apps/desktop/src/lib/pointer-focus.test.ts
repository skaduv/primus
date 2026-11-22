import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installPointerFocus, pointerModality } from "./pointer-focus";

describe("pointer-focus", () => {
  let uninstall: () => void;
  let calls: Array<FocusOptions | undefined>;
  let original: HTMLElement["focus"];

  beforeEach(() => {
    calls = [];
    original = HTMLElement.prototype.focus;
    // 记下最终交给浏览器的参数
    HTMLElement.prototype.focus = vi.fn(function (this: HTMLElement, options?: FocusOptions) {
      calls.push(options);
    });
    uninstall = installPointerFocus();
  });

  afterEach(() => {
    uninstall();
    HTMLElement.prototype.focus = original;
    document.body.innerHTML = "";
  });

  function button() {
    const b = document.createElement("button");
    document.body.append(b);
    return b;
  }

  it("鼠标操作后的程序聚焦不显示键盘焦点样式", () => {
    window.dispatchEvent(new Event("pointerdown"));
    expect(pointerModality()).toBe(true);
    button().focus({ preventScroll: true });
    expect(calls).toEqual([{ preventScroll: true, focusVisible: false }]);
  });

  it("键盘操作后保持原样（Esc 关菜单后照常显示焦点环）", () => {
    window.dispatchEvent(new Event("pointerdown"));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    button().focus();
    expect(calls).toEqual([undefined]);
  });

  it("只按修饰键仍算鼠标操作", () => {
    window.dispatchEvent(new Event("pointerdown"));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Control" }));
    button().focus();
    expect(calls).toEqual([{ focusVisible: false }]);
  });

  it("输入框、文本域不处理；调用方指定了 focusVisible 就照办", () => {
    window.dispatchEvent(new Event("pointerdown"));
    const t = document.createElement("textarea");
    document.body.append(t);
    t.focus();
    button().focus({ focusVisible: true });
    expect(calls).toEqual([undefined, { focusVisible: true }]);
  });

  it("可编辑区域不处理：plaintext-only 与继承的可编辑状态", () => {
    window.dispatchEvent(new Event("pointerdown"));
    const plain = document.createElement("div");
    plain.setAttribute("contenteditable", "plaintext-only");
    plain.tabIndex = 0;
    document.body.append(plain);
    plain.focus();
    // 继承父元素可编辑状态的子元素：按 isContentEditable 判断（jsdom 不实现，这里模拟浏览器的值）
    const child = document.createElement("span");
    child.tabIndex = 0;
    Object.defineProperty(child, "isContentEditable", { value: true });
    plain.append(child);
    child.focus();
    button().focus();
    expect(calls).toEqual([undefined, undefined, { focusVisible: false }]);
  });

  it("卸载后还原 focus", () => {
    uninstall();
    window.dispatchEvent(new Event("pointerdown"));
    button().focus();
    expect(calls).toEqual([undefined]);
    uninstall = installPointerFocus();
  });
});
