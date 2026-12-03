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

  it("places alignment patterns over timing lines for versions 7–10 while preserving versions 1–6", () => {
    const hasAlignment = (qr: ReturnType<typeof encodeQr>, cr: number, cc: number) => {
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const expected = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          if (qr.modules[(cr + dr) * qr.size + (cc + dc)] !== expected) return false;
        }
      }
      return true;
    };

    // Versions 7–10: 6 个对齐图形全部存在，含跨时序线的 (6, mid) 与 (mid, 6)
    const v7To10: Array<{ len: number; size: number; align: readonly [number, number, number] }> = [
      { len: 140, size: 45, align: [6, 22, 38] }, // v7
      { len: 170, size: 49, align: [6, 24, 42] }, // v8
      { len: 210, size: 53, align: [6, 26, 46] }, // v9
      { len: 250, size: 57, align: [6, 28, 50] }, // v10
    ];
    for (const { len, size, align } of v7To10) {
      const qr = encodeQr("a".repeat(len));
      expect(qr.size).toBe(size);
      const [, mid, last] = align;
      // 跨时序线的两个对齐图形必须完整绘制
      expect(hasAlignment(qr, 6, mid)).toBe(true);
      expect(hasAlignment(qr, mid, 6)).toBe(true);
      // 其余 4 个非定位角对齐图形同样完整
      expect(hasAlignment(qr, mid, mid)).toBe(true);
      expect(hasAlignment(qr, mid, last)).toBe(true);
      expect(hasAlignment(qr, last, mid)).toBe(true);
      expect(hasAlignment(qr, last, last)).toBe(true);
    }

    // Versions 2–6：唯一对齐图形 (size - 7, size - 7) 保持不变；Version 1 无对齐图形
    const v1 = encodeQr("hello");
    expect(v1.size).toBe(21);
    const v2To6: Array<{ len: number; size: number }> = [
      { len: 25, size: 25 }, // v2
      { len: 45, size: 29 }, // v3
      { len: 70, size: 33 }, // v4
      { len: 95, size: 37 }, // v5
      { len: 120, size: 41 }, // v6
    ];
    for (const { len, size } of v2To6) {
      const qr = encodeQr("a".repeat(len));
      expect(qr.size).toBe(size);
      expect(hasAlignment(qr, size - 7, size - 7)).toBe(true);
    }
  });
});
