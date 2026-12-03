import { describe, expect, it } from "vitest";
import { encodeQr, qrToPath } from "./qr-code";

describe("qr-code", () => {
  it("encodes typical WeChat login URLs into a valid QR matrix with finder patterns", () => {
    const qr = encodeQr("https://weixin.qq.com/x/cAbCdEfGhIj1234567890");
    // 43 字节应落在 Version 3（29×29）
    expect(qr.size).toBe(29);
    expect(qr.modules).toHaveLength(29 * 29);

    const at = (r: number, c: number) => qr.modules[r * qr.size + c];
    // 三个定位图形的中心点（3,3）、（3,size-4）、（size-4,3）必为深色
    expect(at(3, 3)).toBe(true);
    expect(at(3, qr.size - 4)).toBe(true);
    expect(at(qr.size - 4, 3)).toBe(true);
    // 固定深色模块 (size-8, 8)
    expect(at(qr.size - 8, 8)).toBe(true);

    const svg = qrToPath(qr, 2);
    expect(svg.viewBoxSize).toBe(33);
    expect(svg.path).toContain("M2,2h1v1h-1z");
  });

  it("supports up to version 10 and throws for oversized payloads", () => {
    const qr = encodeQr(`https://weixin.qq.com/x/${"a".repeat(230)}`);
    expect(qr.size).toBe(57);
    expect(() => encodeQr("x".repeat(300))).toThrow("过长");
  });
});
