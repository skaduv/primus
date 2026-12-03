import type { CSSProperties } from "react";

/** 外侧圆角；接缝处是直角 + seam-mask 刻出的平滑凹口，两块面板贴合后像液体融在一起 */
export const OUTER_RADIUS = 16;
/** 接缝凹口宽度（每块面板各刻一半，深度为宽度的 6/14，见 globals.css .seam-mask） */
export const SEAM_NOTCH = 14;

/** 接缝凹口深度（px，宽度 14px × 6/14 = 6px）；前景滚动画布上下避开此区域以保留凹口且无需套遮罩 */
export const SEAM_NOTCH_DEPTH = 6;

/** 侧栏外层圆角（贴合中央一侧直角，外侧圆角） */
export function sidePanelRadius(side: "left" | "right"): string {
  return side === "left"
    ? `${OUTER_RADIUS}px 0 0 ${OUTER_RADIUS}px`
    : `0 ${OUTER_RADIUS}px ${OUTER_RADIUS}px 0`;
}

/** 侧栏背景层贴合中央那一侧的形状：直角 + 凹口（只套在背景 `.seam-mask` 层，不包前景文字） */
export function sidePanelSeamStyle(side: "left" | "right"): CSSProperties {
  return side === "left"
    ? {
        borderRadius: sidePanelRadius(side),
        ["--nr" as string]: `${SEAM_NOTCH}px`,
      }
    : {
        borderRadius: sidePanelRadius(side),
        ["--nl" as string]: `${SEAM_NOTCH}px`,
      };
}

/**
 * 侧栏玻璃在接缝一侧多出的宽度：玻璃的高光描边与折射边带（最宽约 24px）被推到裁剪区之外，
 * 接缝处只剩干净的玻璃，不露线。背景 `.seam-mask` 层负责凹口，外层只负责圆角裁剪与投影。
 */
export const SEAM_BLEED = 28;
export function seamBleedStyle(side: "left" | "right", width: number): CSSProperties {
  return side === "left"
    ? {
        width: width + SEAM_BLEED,
        borderRadius: `${OUTER_RADIUS}px 0 0 ${OUTER_RADIUS}px`,
      }
    : {
        width: width + SEAM_BLEED,
        marginLeft: -SEAM_BLEED,
        borderRadius: `0 ${OUTER_RADIUS}px ${OUTER_RADIUS}px 0`,
      };
}

/** 侧栏外层：圆角裁剪与投影；不带 `.seam-mask`，避免 `mask-image + translateZ(0)` 模糊前景字体与按钮 */
export const sideShellClass =
  "relative isolate flex shrink-0 overflow-hidden shadow-[0_14px_24px_-18px_rgb(0_0_0/0.35)]";

/** 中央面板外层外壳：圆角与底部投影（不带 `--nl`/`--nr` 遮罩变量，前景文字保留 ClearType） */
export function centerShellStyle(leftAttached: boolean, rightAttached: boolean): CSSProperties {
  const l = leftAttached ? 0 : OUTER_RADIUS;
  const r = rightAttached ? 0 : OUTER_RADIUS;
  return {
    borderRadius: `${l}px ${r}px ${r}px ${l}px`,
    boxShadow: "0 14px 24px -18px rgb(0 0 0 / 0.35)",
  };
}

/** 中央面板背景层的接缝形状：贴着侧栏的一边直角 + 凹口，另一边保持外侧圆角 */
export function centerSeamStyle(leftAttached: boolean, rightAttached: boolean): CSSProperties {
  const l = leftAttached ? 0 : OUTER_RADIUS;
  const r = rightAttached ? 0 : OUTER_RADIUS;
  return {
    borderRadius: `${l}px ${r}px ${r}px ${l}px`,
    ["--nl" as string]: `${leftAttached ? SEAM_NOTCH : 0}px`,
    ["--nr" as string]: `${rightAttached ? SEAM_NOTCH : 0}px`,
  };
}
