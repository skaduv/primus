"use client";

// 时间线里的一条用户消息：附件标签 + 正文气泡，下方右对齐的操作行（复制正文）。
// 长篇正文超过 6 行时默认折叠（高度 = 计算行高 × 6）并在底部叠一层与气泡同色的渐隐盖层，
// 不用 mask-image（会把文字挪到离屏合成层，非整数缩放下发虚），提供「展开全部 / 收起」按钮。
// 操作行悬停或键盘焦点进入时显示，触屏常显；与助手回复的操作行同一套按钮与显隐规则。
import { type ImageContent, splitFileTags } from "@primus/protocol";
import { memo, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Icon } from "@/components/icons";
import { strings } from "@/lib/strings";
import { cn } from "@/lib/utils";
import { SentFiles, SentImages } from "./attachments/sent-files";
import { parseCapabilities } from "./composer-capabilities";
import { CopyButton, revealOnUserHover } from "./copy-button";

const t = strings.chat;
const NO_IMAGES: readonly ImageContent[] = [];

/** 用户消息超过该行数时默认折叠，点击按钮展开全文 */
export const USER_BUBBLE_COLLAPSED_LINES = 6;
/** text-base（14px × 1.6）的兜底行高，用于样式未计算或测试环境 */
const FALLBACK_LINE_PX = 22.4;
/** 避免恰好 6 行时因亚像素四舍五入误判为溢出 */
const OVERFLOW_TOLERANCE_PX = 4;

function collapsedHeightPx(el: HTMLElement): number {
  const raw = getComputedStyle(el).lineHeight;
  const px = raw.endsWith("px") ? Number.parseFloat(raw) : Number.NaN;
  const line = Number.isFinite(px) && px > 0 ? px : FALLBACK_LINE_PX;
  return line * USER_BUBBLE_COLLAPSED_LINES;
}

export const UserBubble = memo(function UserBubble({
  text,
  index,
  images = NO_IMAGES,
}: {
  text: string;
  index: number;
  /** 随消息发给模型的图片（用户消息里的 image 块） */
  images?: readonly ImageContent[];
}) {
  // 末尾的 `<file>` 引用显示成文件标签（内联的文件内容不铺在气泡里）；图片另显示成缩略图。
  // image 块不带路径，对不上是哪个文件，所以文件标签全部保留
  const { message: raw, files } = useMemo(
    () => splitFileTags(text, { imageHints: images.length > 0 }),
    [text, images.length],
  );
  // 开头的能力说明（图片生成、技能、MCP）不显示原文，改成气泡上方的标签
  const caps = useMemo(() => parseCapabilities(raw), [raw]);
  const message = caps.body;

  const bodyId = useId();
  const textRef = useRef<HTMLParagraphElement>(null);
  const [overflowing, setOverflowing] = useState(false);
  const [expanded, setExpanded] = useState(false);
  // 折叠高度与溢出判断用同一个计算行高，行高令牌改动后两者仍一致
  const [collapsedMaxPx, setCollapsedMaxPx] = useState(
    FALLBACK_LINE_PX * USER_BUBBLE_COLLAPSED_LINES,
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: 正文变化时重新测量是否需要折叠
  useLayoutEffect(() => {
    const el = textRef.current;
    if (!el) {
      setOverflowing(false);
      return;
    }
    const measure = () => {
      // 隐藏态（切标签 / 进设置）尺寸为 0，不覆盖已有折叠判断
      if (el.clientWidth === 0 && el.scrollHeight === 0) return;
      const limit = collapsedHeightPx(el);
      setCollapsedMaxPx(limit);
      setOverflowing(el.scrollHeight > limit + OVERFLOW_TOLERANCE_PX);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [message]);

  const collapsed = overflowing && !expanded;

  return (
    <article
      aria-label={t.you}
      data-msg-index={index}
      className="msg-in group/user flex max-w-[80%] scroll-mt-6 flex-col items-end gap-1.5 self-end"
    >
      <SentImages images={images} />
      <SentFiles files={files} />
      <SentCapabilities image={caps.image} skills={caps.skills} mcp={caps.mcp} />
      {message && (
        <div className="max-w-full rounded-[18px] rounded-br-md bg-bubble px-3.5 py-2 text-base text-fg">
          <div className="relative">
            <p
              id={bodyId}
              ref={textRef}
              data-copy-pre=""
              className={cn(
                "whitespace-pre-wrap break-words",
                collapsed && "user-bubble-collapsed overflow-hidden",
              )}
              style={collapsed ? { maxHeight: `${collapsedMaxPx}px` } : undefined}
            >
              {message}
            </p>
            {collapsed && <div aria-hidden="true" className="user-bubble-fade" />}
          </div>
          {overflowing && (
            <div className="mt-1 flex justify-end">
              <button
                type="button"
                aria-expanded={expanded}
                aria-controls={bodyId}
                onClick={() => setExpanded((v) => !v)}
                className="inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-muted outline-none transition-colors hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-accent/40"
              >
                <span>{expanded ? t.collapseMessage : t.expandMessage}</span>
                <Icon
                  name="chevron-down"
                  size="xs"
                  className={cn(
                    "transition-transform duration-200 motion-reduce:transition-none",
                    expanded && "rotate-180",
                  )}
                />
              </button>
            </div>
          )}
        </div>
      )}
      {/* 操作行：只复制正文（不含附件的 `<file>` 引用），与助手回复的复制按钮一致 */}
      {message && (
        <div className={cn("-mt-1 -mr-1.5 flex", revealOnUserHover)}>
          <CopyButton text={message} />
        </div>
      )}
    </article>
  );
});

/** 随消息发送的能力标签（与输入框上方的标签同款，只读） */
function SentCapabilities({
  image,
  skills,
  mcp,
}: {
  image: boolean;
  skills: string[];
  mcp: string[];
}) {
  const s = t.capabilities;
  const tags = [
    ...(image ? [{ key: "image", icon: "image" as const, label: s.image }] : []),
    ...skills.map((n) => ({ key: `skill:${n}`, icon: "bulb" as const, label: `/${n}` })),
    ...mcp.map((n) => ({ key: `mcp:${n}`, icon: "server" as const, label: `/${n}` })),
  ];
  if (tags.length === 0) return null;
  return (
    <ul aria-label={s.sentLabel} className="flex flex-wrap justify-end gap-1.5">
      {tags.map((c) => (
        <li
          key={c.key}
          className="flex h-7 max-w-56 items-center gap-1.5 rounded-[9px] bg-accent/10 px-2 text-xs text-accent ring-1 ring-accent/20"
        >
          <Icon name={c.icon} size="sm" className="shrink-0" />
          <span className="min-w-0 truncate">{c.label}</span>
        </li>
      ))}
    </ul>
  );
}
