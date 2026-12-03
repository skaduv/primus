"use client";

// 液态玻璃下拉选择框：对齐主界面 GlassPopover + GlassSurface 视觉（圆角高亮、右侧对勾、玻璃材质与弹入动画），
// 无障碍原语采用 Radix Select（combobox / listbox / option 语义及完整键盘导航）。
import { Select as SelectPrimitive } from "radix-ui";
import type { ComponentProps } from "react";
import { Icon } from "@/components/icons";
import { useGlassDark } from "@/components/ui/glass";
import { GlassSurface } from "@/components/ui/glass-surface";
import { cn } from "@/lib/utils";

const GlassSelect = SelectPrimitive.Root;
const GlassSelectGroup = SelectPrimitive.Group;
const GlassSelectValue = SelectPrimitive.Value;

const TRIGGER_SIZES = {
  sm: "h-7 rounded-full px-3 text-xs font-medium",
  md: "h-8 rounded-lg px-3 text-sm font-medium",
  lg: "h-9 w-full rounded-lg px-3 text-sm font-normal",
} as const;

interface GlassSelectTriggerProps extends ComponentProps<typeof SelectPrimitive.Trigger> {
  size?: keyof typeof TRIGGER_SIZES;
}

function GlassSelectTrigger({
  size = "md",
  className,
  children,
  ...props
}: GlassSelectTriggerProps) {
  return (
    <SelectPrimitive.Trigger
      className={cn(
        "group inline-flex max-w-full cursor-pointer items-center justify-between gap-2 whitespace-nowrap bg-surface text-fg shadow-[0_1px_2px_rgb(0_0_0/0.05)] outline-none ring-1 ring-inset ring-black/[0.09] transition-[background-color,box-shadow,color] duration-150 hover:bg-black/[0.03] data-[state=open]:bg-black/[0.04] focus-visible:ring-2 focus-visible:ring-accent/45 disabled:cursor-not-allowed disabled:bg-black/[0.03] disabled:text-muted disabled:shadow-none disabled:hover:bg-black/[0.03] motion-reduce:transition-none dark:bg-white/[0.07] dark:shadow-none dark:ring-white/[0.1] dark:hover:bg-white/[0.11] dark:data-[state=open]:bg-white/[0.12] dark:disabled:bg-white/[0.03] dark:disabled:hover:bg-white/[0.03]",
        TRIGGER_SIZES[size],
        className,
      )}
      {...props}
    >
      <span className="min-w-0 truncate">{children}</span>
      <SelectPrimitive.Icon asChild>
        <Icon
          name="chevron-down"
          size="xs"
          className="shrink-0 text-muted transition-transform duration-200 group-data-[state=open]:rotate-180 motion-reduce:transition-none"
        />
      </SelectPrimitive.Icon>
    </SelectPrimitive.Trigger>
  );
}

interface GlassSelectContentProps extends ComponentProps<typeof SelectPrimitive.Content> {
  tint?: number;
  tintColor?: string;
  /** 弹层最小宽度（px），默认不小于触发器宽度 */
  minWidth?: number;
}

function GlassSelectContent({
  position = "popper",
  align = "start",
  sideOffset = 8,
  collisionPadding = 12,
  tint = 0.85,
  tintColor,
  minWidth,
  className,
  children,
  ...props
}: GlassSelectContentProps) {
  const dark = useGlassDark();
  return (
    <SelectPrimitive.Portal>
      <SelectPrimitive.Content
        position={position}
        align={align}
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        className={cn(
          "glass-pop z-[60] outline-none [--glass-origin:var(--radix-select-content-transform-origin)]",
          className,
        )}
        {...props}
      >
        <GlassSurface
          blur={30}
          radius={22}
          tint={tint}
          tintColor={tintColor ?? (dark ? "32,32,36" : undefined)}
          veil={dark ? 0.88 : 0.92}
        >
          <SelectPrimitive.Viewport
            className="scroll-none max-h-[min(20rem,var(--radix-select-content-available-height,20rem))] min-w-[max(var(--radix-select-trigger-width),140px)] overflow-y-auto py-1.5"
            style={
              minWidth
                ? { minWidth: `max(var(--radix-select-trigger-width), ${minWidth}px)` }
                : undefined
            }
          >
            {children}
          </SelectPrimitive.Viewport>
        </GlassSurface>
      </SelectPrimitive.Content>
    </SelectPrimitive.Portal>
  );
}

function GlassSelectLabel({ className, ...props }: ComponentProps<typeof SelectPrimitive.Label>) {
  return (
    <SelectPrimitive.Label
      className={cn("px-4 pt-1 pb-0.5 text-2xs font-medium text-muted", className)}
      {...props}
    />
  );
}

function GlassSelectItem({
  className,
  children,
  ...props
}: ComponentProps<typeof SelectPrimitive.Item>) {
  return (
    <SelectPrimitive.Item
      className={cn(
        "mx-1.5 flex cursor-default select-none items-center justify-between gap-2.5 rounded-[10px] px-2.5 py-[7px] text-sm text-fg outline-none data-[highlighted]:bg-black/[0.06] data-[disabled]:pointer-events-none data-[disabled]:opacity-45 dark:data-[highlighted]:bg-white/[0.1]",
        className,
      )}
      {...props}
    >
      <SelectPrimitive.ItemText className="min-w-0 truncate">{children}</SelectPrimitive.ItemText>
      <span aria-hidden className="flex w-3.5 shrink-0 justify-center">
        <SelectPrimitive.ItemIndicator>
          <Icon name="check" size="sm" />
        </SelectPrimitive.ItemIndicator>
      </span>
    </SelectPrimitive.Item>
  );
}

function GlassSelectSeparator({
  className,
  ...props
}: ComponentProps<typeof SelectPrimitive.Separator>) {
  return (
    <SelectPrimitive.Separator
      className={cn("mx-3 my-1 h-px bg-black/[0.07] dark:bg-white/[0.09]", className)}
      {...props}
    />
  );
}

export type { GlassSelectContentProps, GlassSelectTriggerProps };
export {
  GlassSelect,
  GlassSelectContent,
  GlassSelectGroup,
  GlassSelectItem,
  GlassSelectLabel,
  GlassSelectSeparator,
  GlassSelectTrigger,
  GlassSelectValue,
};
