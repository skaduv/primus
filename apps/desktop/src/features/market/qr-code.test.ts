import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { encodeQr, qrToPath } from "./qr-code";

// 参考向量由 python-qrcode 8.x 生成（Byte 模式、ECC L、指定版本、border=0）：
// digest 为掩码 0–7 各自矩阵（行优先 0/1 串）以 "|" 连接后的 SHA-256；
// mask 为对这 8 个完整矩阵（含格式信息）按 qrcode.util.lost_point（规则 1–4）取最小罚分的掩码（并列取小号）。
// 生成时另用 OpenCV QRCodeDetector 解码确认 encodeQr 自动选出的矩阵均可正确读出。
const REFERENCE_VECTORS: ReadonlyArray<{
  text: string;
  size: number;
  mask: number;
  digest: string;
}> = [
  {
    text: "hello",
    size: 21,
    mask: 7,
    digest: "9ca25f6ce36e695bf5ae06d0b860b12704b1115dd2b32d682dc33e77732f561f",
  },
  {
    text: "https://weixin.qq.com/x/cAbCdEfGhIj1234567890",
    size: 29,
    mask: 2,
    digest: "ec357bfe8aebf83468f3b6e2e7a2169267958f004479e2cc362de6b55219f5cb",
  },
  {
    text: "https://liteapp.weixin.qq.com/q/7GiQu1?qrcode=0f3a9c2b8e7d4f6a1b2c3d4e5f60718293a4b5c6&bot_type=3",
    size: 37,
    mask: 2,
    digest: "3114f3c40ec2d94fe90516977b09e1438c3c6f1c6379ccb7097a32b6254f2487",
  },
  {
    text: "微信 ClawBot 扫码登录测试",
    size: 29,
    mask: 5,
    digest: "23b1b9dd7627dbe5c210f621290a96cdfa70367cd48de0b1f2f116ef4dfbff55",
  },
  {
    text: "HTTPS://WEIXIN.QQ.COM/X/UPPER1234",
    size: 29,
    mask: 1,
    digest: "48ff083afe9cf54baf9ee4e954045fedc915acbaeff351a89b6205eec9ceecd6",
  },
  {
    text: "a".repeat(95),
    size: 37,
    mask: 0,
    digest: "55838650a40c1a004ed81b022285e7fea3f392c4f94f670d58330fe0f4bf7978",
  },
  {
    text: `https://weixin.qq.com/x/${"A".repeat(120)}`,
    size: 45,
    mask: 3,
    digest: "e7dfc4705a78901b07b6c07a45a5558fbe66606cb1c624383ee58a499ca803e5",
  },
  {
    text: `https://weixin.qq.com/x/${"0123456789abcdefghijklmnopqrstuvwxyz".repeat(6)}0123456789`,
    size: 57,
    mask: 2,
    digest: "c32c35744bbf5cf29f40b377be4fccfa775ccc459cacbe0f214dc09ae4069bc0",
  },
];

// python-qrcode 对 "hello"（版本 1、ECC L、掩码 7）的完整矩阵快照，# 为深色模块
const HELLO_V1_MASK7 = [
  "#######..#.##.#######",
  "#.....#.##.#..#.....#",
  "#.###.#.##..#.#.###.#",
  "#.###.#..#.#..#.###.#",
  "#.###.#.#...#.#.###.#",
  "#.....#.#..##.#.....#",
  "#######.#.#.#.#######",
  "........#####........",
  "##.#..##.##...###.##.",
  ".#####.###....#....##",
  "..##.####.#.##...##.#",
  "...#.#..#..#.....#.##",
  "....#.##.##.#.#.#....",
  "........####...##.#.#",
  "#######.###..#.#.###.",
  "#.....#..#####.##....",
  "#.###.#..#.#..###...#",
  "#.###.#.#.##...#.####",
  "#.###.#..##.#...#.#.#",
  "#.....#.###..##......",
  "#######.#.###..#.#.#.",
];

function bits(modules: boolean[]): string {
  return modules.map((m) => (m ? "1" : "0")).join("");
}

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

  it("matches python-qrcode bit-for-bit for every mask and picks the reference lowest-penalty mask", () => {
    // 参考向量中的拼接文本需与 python 生成时一致
    expect(REFERENCE_VECTORS[5]?.text).toHaveLength(95);
    expect(REFERENCE_VECTORS[6]?.text).toHaveLength(144);
    expect(new TextEncoder().encode(REFERENCE_VECTORS[7]?.text).length).toBe(250);
    for (const v of REFERENCE_VECTORS) {
      const forced = Array.from({ length: 8 }, (_, mask) => {
        const qr = encodeQr(v.text, { mask });
        expect(qr.size).toBe(v.size);
        expect(qr.mask).toBe(mask);
        return bits(qr.modules);
      });
      const digest = createHash("sha256").update(forced.join("|")).digest("hex");
      expect(digest, v.text).toBe(v.digest);
      const auto = encodeQr(v.text);
      expect(auto.mask, v.text).toBe(v.mask);
      expect(bits(auto.modules)).toBe(forced[v.mask]);
    }
  });

  it("reproduces the python-qrcode reference matrix for a version 1 symbol", () => {
    const qr = encodeQr("hello");
    expect(qr.mask).toBe(7);
    const rows = Array.from({ length: qr.size }, (_, r) =>
      qr.modules
        .slice(r * qr.size, (r + 1) * qr.size)
        .map((m) => (m ? "#" : "."))
        .join(""),
    );
    expect(rows).toEqual(HELLO_V1_MASK7);
    expect(() => encodeQr("hello", { mask: 8 })).toThrow("掩码");
  });
});
