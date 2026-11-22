"use client";

// 鼠标操作后弹出菜单 / 对话框把焦点还给按钮时，不显示键盘焦点样式（见 lib/pointer-focus.ts）
import { useEffect } from "react";
import { installPointerFocus } from "@/lib/pointer-focus";

export function PointerFocus() {
  useEffect(() => installPointerFocus(), []);
  return null;
}
