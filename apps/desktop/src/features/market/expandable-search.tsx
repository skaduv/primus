"use client";

import { type FocusEvent, useEffect, useId, useRef } from "react";
import { Icon } from "@/components/icons";
import { Tooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { settingsIconButtonClass, settingsInputClass } from "../settings/settings-section";

/**
 * 右上角可展开搜索控件：平时收起为紧凑图标按钮，点击后展开内联搜索框并自动聚焦；
 * 清空后失焦、按 Escape 或点击收起按钮时自动收回。
 */
export function ExpandableSearch({
  value,
  open,
  onOpenChange,
  onChange,
  label,
  placeholder,
  clearLabel,
  closeLabel,
  disabled = false,
}: {
  value: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onChange: (value: string) => void;
  label: string;
  placeholder: string;
  clearLabel: string;
  closeLabel: string;
  disabled?: boolean;
}) {
  const expanded = open || value.length > 0;
  const inputId = useId();
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const wasExpanded = useRef(expanded);
  const userOpenedRef = useRef(false);

  useEffect(() => {
    if (expanded && !wasExpanded.current && userOpenedRef.current) {
      inputRef.current?.focus();
    }
    userOpenedRef.current = false;
    wasExpanded.current = expanded;
  }, [expanded]);

  const handleContainerBlur = (e: FocusEvent<HTMLElement>) => {
    const next = e.relatedTarget as Node | null;
    if (next && containerRef.current?.contains(next)) return;
    if (!value.trim()) onOpenChange(false);
  };

  if (!expanded) {
    return (
      <Tooltip content={placeholder}>
        <button
          ref={triggerRef}
          type="button"
          aria-label={label}
          aria-expanded={false}
          disabled={disabled}
          onClick={() => {
            userOpenedRef.current = true;
            onOpenChange(true);
          }}
          className={cn(
            settingsIconButtonClass,
            "bg-surface shadow-[0_1px_2px_rgb(0_0_0/0.05)] ring-1 ring-inset ring-black/[0.08] dark:bg-white/[0.07] dark:shadow-none dark:ring-white/[0.1]",
          )}
        >
          <Icon name="search" size="sm" />
        </button>
      </Tooltip>
    );
  }

  return (
    <div
      ref={containerRef}
      className="market-search-in relative flex h-8 w-52 items-center sm:w-64"
    >
      <label htmlFor={inputId} className="sr-only">
        {label}
      </label>
      <Icon name="search" size="xs" className="pointer-events-none absolute left-2.5 text-muted" />
      <input
        ref={inputRef}
        id={inputId}
        type="search"
        aria-label={label}
        placeholder={placeholder}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.currentTarget.value)}
        onBlur={handleContainerBlur}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            if (e.nativeEvent.isComposing) return;
            e.preventDefault();
            onChange("");
            onOpenChange(false);
            requestAnimationFrame(() => triggerRef.current?.focus());
          }
        }}
        className={cn(settingsInputClass, "h-8 py-1 pr-7 pl-8 text-xs")}
      />
      <button
        type="button"
        aria-label={value ? clearLabel : closeLabel}
        onMouseDown={(e) => e.preventDefault()}
        onBlur={handleContainerBlur}
        onClick={() => {
          if (value) {
            onChange("");
            inputRef.current?.focus();
          } else {
            onOpenChange(false);
            requestAnimationFrame(() => triggerRef.current?.focus());
          }
        }}
        className="absolute right-1 inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-muted transition-colors duration-150 hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/45 motion-reduce:transition-none"
      >
        <Icon name="x" size="xs" />
      </button>
    </div>
  );
}
