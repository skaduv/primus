import type { UsageCost } from "@primus/protocol";
import { strings } from "@/lib/strings";

const t = strings.settings.usage;

export const integerFmt = new Intl.NumberFormat("zh-CN");
const compactFmt = new Intl.NumberFormat("zh-CN", {
  notation: "compact",
  maximumFractionDigits: 1,
});
const decimalFmt = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 });
const percentFmt = new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 1 });
const moneyFmt = new Intl.NumberFormat("zh-CN", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 6,
});
const overviewMoneyFmt = new Intl.NumberFormat("zh-CN", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

export function formatCount(value: number | null, compact = false): string {
  return value == null ? t.unavailable : (compact ? compactFmt : integerFmt).format(value);
}

export function formatPercent(value: number | null): string {
  return value == null ? t.unavailable : percentFmt.format(value);
}

export function formatSpeed(value: number | null): string {
  return value == null ? t.unavailable : `${decimalFmt.format(value)} ${t.speedUnit}`;
}

export function formatCost(cost: UsageCost, compact = false): string {
  const formatter = compact && cost.amount >= 0.01 ? overviewMoneyFmt : moneyFmt;
  return `${cost.currency} ${formatter.format(cost.amount)}`;
}
