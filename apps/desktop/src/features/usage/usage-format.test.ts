import { describe, expect, it } from "vitest";
import { formatCost } from "./usage-format";

describe("formatCost", () => {
  it("按币种显示符号或代码，并保留 4 位小数", () => {
    expect(formatCost({ amount: 1.5, currency: "CNY", estimated: false })).toBe("¥1.5000");
    expect(formatCost({ amount: 0.25, currency: "cny", estimated: true })).toBe("¥0.2500");
    expect(formatCost({ amount: 1, currency: "USD", estimated: false })).toBe("$1.0000");
    expect(formatCost({ amount: 0.2, currency: "EUR", estimated: false })).toBe("€0.2000");
    expect(formatCost({ amount: 2.5, currency: "GBP", estimated: false })).toBe("£2.5000");
    expect(formatCost({ amount: 100, currency: "JPY", estimated: false })).toBe("JPY 100.0000");
    expect(formatCost({ amount: 3.12345, currency: " hkd ", estimated: false })).toBe("HKD 3.1235");
  });
});
