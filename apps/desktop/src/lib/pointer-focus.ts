// 鼠标点过的按钮不要一直“亮着”。
//
// 弹出菜单、弹层、对话框关闭时，Radix 会用 element.focus() 把焦点还给触发按钮。Chromium（WebView2）对这种
// 程序聚焦一律判为 :focus-visible，于是按钮上的 focus-visible 样式（hover 底色、描边）一直留着：
// 鼠标早已移开，看起来还像悬停 / 按着，直到点别处才消失。
//
// 这里记下最近一次是鼠标/触摸还是键盘操作：鼠标操作之后的程序聚焦带上 focusVisible: false，
// 焦点照常还给按钮（键盘接着操作不受影响），只是不显示键盘焦点样式；用键盘操作时保持原样，
// Tab、方向键、Esc 关菜单后照常显示焦点环。输入框、文本域、可编辑区域不处理，保持浏览器默认行为。

/** 只按下修饰键不算键盘操作（Ctrl+点击之类仍算鼠标操作） */
const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "AltGraph", "CapsLock"]);

/** 文字输入控件：保持浏览器默认的聚焦表现（可编辑区域另按 isContentEditable 判断，含继承的可编辑状态） */
const TEXT_ENTRY =
  "textarea, select, [contenteditable=''], [contenteditable='true'], [contenteditable='plaintext-only'], input:not([type=button], [type=submit], [type=reset], [type=checkbox], [type=radio], [type=range], [type=color], [type=file], [type=image])";

let installs = 0;
let lastPointer = false;
let originalFocus: HTMLElement["focus"] | null = null;

const onPointerDown = () => {
  lastPointer = true;
};
const onKeyDown = (e: KeyboardEvent) => {
  if (!MODIFIER_KEYS.has(e.key)) lastPointer = false;
};

/** 最近一次操作是鼠标/触摸（测试用） */
export function pointerModality(): boolean {
  return lastPointer;
}

/**
 * 安装全局处理，返回卸载函数。可重复调用（按次数计数，最后一个卸载时才真正还原）。
 */
export function installPointerFocus(): () => void {
  installs += 1;
  if (installs === 1) {
    const focus = HTMLElement.prototype.focus;
    originalFocus = focus;
    HTMLElement.prototype.focus = function focusWithModality(
      this: HTMLElement,
      options?: FocusOptions,
    ) {
      // 调用方明确指定了 focusVisible 就照办
      if (
        lastPointer &&
        options?.focusVisible === undefined &&
        !this.isContentEditable &&
        !this.matches(TEXT_ENTRY)
      ) {
        return focus.call(this, { ...options, focusVisible: false });
      }
      return focus.call(this, options);
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
  }
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    installs -= 1;
    if (installs > 0) return;
    if (originalFocus) HTMLElement.prototype.focus = originalFocus;
    originalFocus = null;
    lastPointer = false;
    window.removeEventListener("pointerdown", onPointerDown, true);
    window.removeEventListener("keydown", onKeyDown, true);
  };
}
