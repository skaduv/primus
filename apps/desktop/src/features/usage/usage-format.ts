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
  minimumFractionDigits: 4,
  maximumFractionDigits: 4,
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

const CURRENCY_SYMBOLS: Record<string, string> = {
  CNY: "¥",
  RMB: "¥",
  USD: "$",
  EUR: "€",
  GBP: "£",
};

export function formatCost(cost: UsageCost): string {
  const amount = moneyFmt.format(cost.amount);
  const currency = cost.currency.trim().toUpperCase();
  const symbol = CURRENCY_SYMBOLS[currency];
  if (symbol) return `${symbol}${amount}`;
  return currency ? `${currency} ${amount}` : amount;
}

export interface UsageDelta {
  label: string;
  direction: "up" | "down" | "flat";
}

/** 把紧凑数字末尾的单位后缀（万 / 亿 / %）拆出，用于主数字与单位的阶梯排版。 */
export function splitCompactValue(formatted: string): { main: string; suffix?: string } {
  const match = formatted.match(/^(.+?)(万|亿|%)$/);
  if (!match) return { main: formatted };
  const main = match[1];
  const suffix = match[2];
  return main && suffix ? { main, suffix } : { main: formatted };
}

/** 计算当前周期相对上一等长周期的相对变化百分比。 */
export function formatRelativeDelta(
  current: number | null,
  previous: number | null,
): UsageDelta | null {
  if (current == null || previous == null || previous <= 0) return null;
  const pct = ((current - previous) / previous) * 100;
  if (Math.abs(pct) < 0.5) return { label: "0%", direction: "flat" };
  if (pct > 999) return { label: ">999%", direction: "up" };
  const abs = Math.abs(pct);
  const text =
    abs < 10 && !Number.isInteger(Math.round(abs * 10) / 10)
      ? decimalFmt.format(abs)
      : String(Math.round(abs));
  return pct > 0
    ? { label: `↑ ${text}%`, direction: "up" }
    : { label: `↓ ${text}%`, direction: "down" };
}

/** 计算百分比指标（如缓存命中率）的百分点差值（pp）。 */
export function formatPointDelta(
  current: number | null,
  previous: number | null,
): UsageDelta | null {
  if (current == null || previous == null) return null;
  const diffPp = (current - previous) * 100;
  if (Math.abs(diffPp) < 0.1) return { label: "0pp", direction: "flat" };
  const text = decimalFmt.format(Math.abs(diffPp));
  return diffPp > 0
    ? { label: `↑ ${text}pp`, direction: "up" }
    : { label: `↓ ${text}pp`, direction: "down" };
}
