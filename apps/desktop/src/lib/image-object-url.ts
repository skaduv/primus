"use client";

import type { ImageContent } from "@primus/protocol";
import { useEffect, useState } from "react";

/**
 * 消息里的 base64 图片（Core 的 image 块）换成 Blob URL 再显示。
 *
 * 历史会话的 `get_messages` 原样带着图片的 base64（Core 协议，薄壳不改 RPC 内容），这一步省不掉；
 * 但不把几 MB 的 `data:` 字符串塞进 DOM 属性（每次渲染重建、比较与样式计算都要扫一遍），
 * 而是在元素挂载后（虚拟列表里只有可见的消息挂载）才解码成 Blob，卸载时释放。
 * 返回 null 表示还没准备好（首帧先占位）。
 * 按内容（data / mimeType 两个字符串）而不是对象引用决定是否重新解码：调用方每次渲染现场构造 image 对象
 * 也不会反复解码、换 URL 而陷入渲染循环。
 */
export function useImageObjectUrl(image: ImageContent | null | undefined): string | null {
  const [url, setUrl] = useState<string | null>(null);
  const data = image?.data;
  const mimeType = image?.mimeType;
  useEffect(() => {
    if (data === undefined || mimeType === undefined) {
      setUrl(null);
      return;
    }
    const content: ImageContent = { type: "image", data, mimeType };
    let objectUrl: string | null = null;
    try {
      objectUrl = URL.createObjectURL(base64ToBlob(content));
    } catch {
      // 解码失败（数据损坏）或环境不支持 Blob URL：退回 data URL，至少能显示
      setUrl(imageDataUrl(content));
      return;
    }
    setUrl(objectUrl);
    return () => {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [data, mimeType]);
  return url;
}

/** base64 图片 → Blob */
export function base64ToBlob(image: ImageContent): Blob {
  const bin = atob(image.data);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: image.mimeType });
}

/** 打开大图等一次性场景用的 data URL */
export function imageDataUrl(image: ImageContent): string {
  return `data:${image.mimeType};base64,${image.data}`;
}
