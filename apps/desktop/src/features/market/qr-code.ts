// 零依赖 ISO/IEC 18004 二维码矩阵生成（Byte 模式，ECC Level L，版本 1–10，最多支持 271 UTF-8 字节）。
// 仅在客户端本地把微信返回的登录链接渲染为 SVG 二维码，不访问任何第三方在线二维码接口。

export interface QrMatrix {
  size: number;
  modules: boolean[];
  /** 选用的掩码编号（0–7） */
  mask: number;
}

export interface EncodeQrOptions {
  /** 强制使用指定掩码（0–7），仅用于测试比对；缺省按罚分自动选择。 */
  mask?: number;
}

// 版本 1–10 在 ECC Level L 下的配置：总码字、数据码字、RS 块数、每块纠错码字数、对齐图形坐标
interface VersionSpec {
  version: number;
  totalCodewords: number;
  dataCodewords: number;
  ecPerBlock: number;
  blocks: number;
  align: readonly number[];
}

const VERSIONS: readonly VersionSpec[] = [
  { version: 1, totalCodewords: 26, dataCodewords: 19, ecPerBlock: 7, blocks: 1, align: [] },
  { version: 2, totalCodewords: 44, dataCodewords: 34, ecPerBlock: 10, blocks: 1, align: [6, 18] },
  { version: 3, totalCodewords: 70, dataCodewords: 55, ecPerBlock: 15, blocks: 1, align: [6, 22] },
  { version: 4, totalCodewords: 100, dataCodewords: 80, ecPerBlock: 20, blocks: 1, align: [6, 26] },
  {
    version: 5,
    totalCodewords: 134,
    dataCodewords: 108,
    ecPerBlock: 26,
    blocks: 1,
    align: [6, 30],
  },
  {
    version: 6,
    totalCodewords: 172,
    dataCodewords: 136,
    ecPerBlock: 18,
    blocks: 2,
    align: [6, 34],
  },
  {
    version: 7,
    totalCodewords: 196,
    dataCodewords: 156,
    ecPerBlock: 20,
    blocks: 2,
    align: [6, 22, 38],
  },
  {
    version: 8,
    totalCodewords: 242,
    dataCodewords: 194,
    ecPerBlock: 24,
    blocks: 2,
    align: [6, 24, 42],
  },
  {
    version: 9,
    totalCodewords: 292,
    dataCodewords: 232,
    ecPerBlock: 30,
    blocks: 2,
    align: [6, 26, 46],
  },
  {
    version: 10,
    totalCodewords: 346,
    dataCodewords: 274,
    ecPerBlock: 18,
    blocks: 4,
    align: [6, 28, 50],
  },
];

// 版本 7–10 的 18 位版本信息（BCH(18, 6)）
const VERSION_INFO: Record<number, number> = {
  7: 0x07c94,
  8: 0x085bc,
  9: 0x09a99,
  10: 0x0a4d3,
};

// GF(256)，本原多项式 x^8 + x^4 + x^3 + x^2 + 1 (0x11d)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255] ?? 0;
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[(GF_LOG[a] ?? 0) + (GF_LOG[b] ?? 0)] ?? 0;
}

function rsGenerator(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i] ?? 1;
    for (let j = 0; j < poly.length; j++) {
      next[j] = (next[j] ?? 0) ^ (poly[j] ?? 0);
      next[j + 1] = (next[j + 1] ?? 0) ^ gfMul(poly[j] ?? 0, factor);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGenerator(ecCount);
  const rem = new Uint8Array(ecCount);
  for (const byte of data) {
    const factor = byte ^ (rem[0] ?? 0);
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    for (let i = 0; i < ecCount; i++) {
      rem[i] = (rem[i] ?? 0) ^ gfMul(gen[i + 1] ?? 0, factor);
    }
  }
  return rem;
}

function chooseVersion(byteLen: number): VersionSpec {
  for (const spec of VERSIONS) {
    const countBits = spec.version <= 9 ? 8 : 16;
    const capacityBytes = Math.floor((spec.dataCodewords * 8 - 4 - countBits) / 8);
    if (byteLen <= capacityBytes) return spec;
  }
  throw new Error("二维码内容过长");
}

function encodeCodewords(bytes: Uint8Array, spec: VersionSpec): Uint8Array {
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  // Byte mode indicator: 0100
  pushBits(0b0100, 4);
  pushBits(bytes.length, spec.version <= 9 ? 8 : 16);
  for (const b of bytes) pushBits(b, 8);
  const maxBits = spec.dataCodewords * 8;
  pushBits(0, Math.min(4, maxBits - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);

  const data = new Uint8Array(spec.dataCodewords);
  for (let i = 0; i < bits.length / 8; i++) {
    let v = 0;
    for (let b = 0; b < 8; b++) v = (v << 1) | (bits[i * 8 + b] ?? 0);
    data[i] = v;
  }
  let padIdx = 0;
  for (let i = bits.length / 8; i < spec.dataCodewords; i++) {
    data[i] = padIdx++ % 2 === 0 ? 0xec : 0x11;
  }

  // 分块与交错（ECC Level L 版本 1–10：总码字 / 块数可能存在短块与长块）
  const numShort = spec.blocks - (spec.totalCodewords % spec.blocks);
  const shortTotal = Math.floor(spec.totalCodewords / spec.blocks);
  const shortData = shortTotal - spec.ecPerBlock;

  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;
  for (let i = 0; i < spec.blocks; i++) {
    const len = i < numShort ? shortData : shortData + 1;
    const block = data.subarray(offset, offset + len);
    offset += len;
    dataBlocks.push(block);
    ecBlocks.push(rsRemainder(block, spec.ecPerBlock));
  }

  const out = new Uint8Array(spec.totalCodewords);
  let k = 0;
  const maxDataLen = shortData + (numShort < spec.blocks ? 1 : 0);
  for (let i = 0; i < maxDataLen; i++) {
    for (const block of dataBlocks) {
      if (i < block.length) out[k++] = block[i] ?? 0;
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (const ec of ecBlocks) out[k++] = ec[i] ?? 0;
  }
  return out;
}

// Format Info for ECC Level L (01) + Mask 0..7，已做 BCH(15, 5) 与 0x5412 异或
const FORMAT_BITS_L = [0x77c4, 0x72f3, 0x7daa, 0x789d, 0x662f, 0x6318, 0x6c41, 0x6976] as const;

function maskBit(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0:
      return (r + c) % 2 === 0;
    case 1:
      return r % 2 === 0;
    case 2:
      return c % 3 === 0;
    case 3:
      return (r + c) % 3 === 0;
    case 4:
      return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5:
      return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6:
      return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    default:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
  }
}

function penalty(modules: boolean[], size: number): number {
  let score = 0;
  // 按 ISO/IEC 18004 掩码评估规则 1–4 计分，写入格式信息后整体评估
  // 1. 行/列连续 5+ 同色
  for (let r = 0; r < size; r++) {
    let runColor = false;
    let runLen = 0;
    for (let c = 0; c < size; c++) {
      const m = modules[r * size + c] ?? false;
      if (c === 0 || m !== runColor) {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = m;
        runLen = 1;
      } else runLen++;
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }
  for (let c = 0; c < size; c++) {
    let runColor = false;
    let runLen = 0;
    for (let r = 0; r < size; r++) {
      const m = modules[r * size + c] ?? false;
      if (r === 0 || m !== runColor) {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = m;
        runLen = 1;
      } else runLen++;
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }
  // 2. 2×2 同色块
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const a = modules[r * size + c];
      if (
        a === modules[r * size + c + 1] &&
        a === modules[(r + 1) * size + c] &&
        a === modules[(r + 1) * size + c + 1]
      )
        score += 3;
    }
  }
  // 3. 行/列中出现类定位图形 1:1:3:1:1 且一侧带 4 个浅色模块（10111010000 / 00001011101），每处 40 分
  const at = (r: number, c: number) => modules[r * size + c] ?? false;
  const finderLike = (get: (k: number) => boolean) =>
    !get(1) &&
    get(4) &&
    !get(5) &&
    get(6) &&
    !get(9) &&
    ((get(0) && get(2) && get(3) && !get(7) && !get(8) && !get(10)) ||
      (!get(0) && !get(2) && !get(3) && get(7) && get(8) && get(10)));
  for (let i = 0; i < size; i++) {
    for (let j = 0; j + 10 < size; j++) {
      if (finderLike((k) => at(i, j + k))) score += 40;
      if (finderLike((k) => at(j + k, i))) score += 40;
    }
  }
  // 4. 深色模块占比偏离 50% 每 5% 计 10 分
  let dark = 0;
  for (const m of modules) if (m) dark++;
  score += Math.floor(Math.abs((dark / (size * size)) * 100 - 50) / 5) * 10;
  return score;
}

/** 生成二维码布尔矩阵（true 为深色模块）。 */
export function encodeQr(text: string, options: EncodeQrOptions = {}): QrMatrix {
  const bytes = new TextEncoder().encode(text);
  const spec = chooseVersion(bytes.length);
  const size = spec.version * 4 + 17;
  const base = new Array<boolean>(size * size).fill(false);
  const isFunc = new Array<boolean>(size * size).fill(false);

  const setFunc = (r: number, c: number, dark: boolean) => {
    if (r >= 0 && r < size && c >= 0 && c < size) {
      base[r * size + c] = dark;
      isFunc[r * size + c] = true;
    }
  };

  // Finder patterns + separators
  const drawFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
        setFunc(r, c, dist !== 2 && dist !== 4);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // Alignment patterns（只跳过三个定位图形角，允许版本 7+ 跨时序线的对齐图形）
  const overlapsFinder = (r: number, c: number) =>
    (r <= 8 && c <= 8) || (r <= 8 && c >= size - 9) || (r >= size - 9 && c <= 8);
  for (const r of spec.align) {
    for (const c of spec.align) {
      if (overlapsFinder(r, c)) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          setFunc(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
        }
      }
    }
  }

  // Dark module & reserve format areas
  setFunc(size - 8, 8, true);
  for (let i = 0; i <= 8; i++) {
    if (!isFunc[8 * size + i]) setFunc(8, i, false);
    if (!isFunc[i * size + 8]) setFunc(i, 8, false);
  }
  for (let i = 0; i < 8; i++) {
    setFunc(8, size - 1 - i, false);
    if (i < 7) setFunc(size - 1 - i, 8, false);
  }

  // Version info (v7+)
  const vBits = VERSION_INFO[spec.version];
  if (vBits !== undefined) {
    for (let i = 0; i < 18; i++) {
      const bit = ((vBits >>> i) & 1) === 1;
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      setFunc(a, b, bit);
      setFunc(b, a, bit);
    }
  }

  // Place data codewords in zig-zag order
  const codewords = encodeCodewords(bytes, spec);
  let bitIdx = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const upward = ((right + 1) & 2) === 0;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const c = right - dx;
        if (isFunc[r * size + c]) continue;
        const cw = codewords[bitIdx >>> 3] ?? 0;
        base[r * size + c] = ((cw >>> (7 - (bitIdx & 7))) & 1) === 1;
        bitIdx++;
      }
    }
  }

  // Choose lowest-penalty mask
  let bestMask = 0;
  let bestScore = Number.POSITIVE_INFINITY;
  let bestModules = base;

  const forced = options.mask;
  if (forced !== undefined && !(Number.isInteger(forced) && forced >= 0 && forced < 8)) {
    throw new Error("掩码编号须为 0–7");
  }
  for (let mask = 0; mask < 8; mask++) {
    if (forced !== undefined && mask !== forced) continue;
    const candidate = base.slice();
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (!isFunc[r * size + c] && maskBit(mask, r, c)) {
          candidate[r * size + c] = !candidate[r * size + c];
        }
      }
    }
    const fmt = FORMAT_BITS_L[mask] ?? 0;
    for (let i = 0; i <= 5; i++) candidate[8 * size + i] = ((fmt >>> (14 - i)) & 1) === 1;
    candidate[8 * size + 7] = ((fmt >>> 8) & 1) === 1;
    candidate[8 * size + 8] = ((fmt >>> 7) & 1) === 1;
    candidate[7 * size + 8] = ((fmt >>> 6) & 1) === 1;
    for (let i = 9; i < 15; i++) candidate[(14 - i) * size + 8] = ((fmt >>> (14 - i)) & 1) === 1;
    for (let i = 0; i < 8; i++) candidate[8 * size + (size - 1 - i)] = ((fmt >>> i) & 1) === 1;
    for (let i = 0; i < 7; i++)
      candidate[(size - 1 - i) * size + 8] = ((fmt >>> (14 - i)) & 1) === 1;

    const score = forced !== undefined ? 0 : penalty(candidate, size);
    if (score < bestScore) {
      bestScore = score;
      bestMask = mask;
      bestModules = candidate;
    }
  }
  return { size, modules: bestModules, mask: bestMask };
}

/** 将矩阵转为单路径 SVG `d` 字符串（含 2 模块静区偏移），便于直接在前端渲染清晰矢量二维码。 */
export function qrToPath(qr: QrMatrix, quietZone = 2): { viewBoxSize: number; path: string } {
  const parts: string[] = [];
  for (let r = 0; r < qr.size; r++) {
    for (let c = 0; c < qr.size; c++) {
      if (qr.modules[r * qr.size + c]) {
        parts.push(`M${c + quietZone},${r + quietZone}h1v1h-1z`);
      }
    }
  }
  return { viewBoxSize: qr.size + quietZone * 2, path: parts.join("") };
}
