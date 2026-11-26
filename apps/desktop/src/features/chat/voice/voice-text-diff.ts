// 语音听写文本分段：追踪每次新识别出的增量片段，让刚听到的文字先由飞升光点拼出字形，
// 再平滑显露真实排版；已定稿与仍识别中的片段分别着色，已落稳的旧片段自动合并，避免 DOM 节点膨胀。

export interface VoiceChunk {
  /** 稳定标识（已合并的落稳前缀固定为 0） */
  id: number;
  text: string;
  /** 本段在整段听写文本（dictatedFinal + interim）中的起始偏移 */
  start: number;
  /** 片段生成时间戳（performance.now / Date.now） */
  bornAt: number;
  /** 真实文字开始淡入前的等待时长（与光点飞行对齐） */
  revealDelayMs: number;
  /** 真实文字淡入落稳时长 */
  settleMs: number;
  /** 是否需要飞点显露（合并后的旧前缀或降级模式为 false） */
  animate: boolean;
}

export interface ChunkDiffResult {
  chunks: VoiceChunk[];
  /** 本次新产生的、需要发射飞点的片段 */
  added: VoiceChunk[];
  nextId: number;
}

export interface RenderedVoicePart {
  key: string;
  chunkId: number;
  text: string;
  isInterim: boolean;
  animate: boolean;
  revealDelayMs: number;
  settleMs: number;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** 两个字符串的最长公共前缀长度（不落在 UTF-16 代理对中间） */
export function commonPrefixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a.charCodeAt(i) === b.charCodeAt(i)) i += 1;
  if (
    i > 0 &&
    isHighSurrogate(a.charCodeAt(i - 1)) &&
    ((i < a.length && isLowSurrogate(a.charCodeAt(i))) ||
      (i < b.length && isLowSurrogate(b.charCodeAt(i))))
  ) {
    i -= 1;
  }
  return i;
}

/**
 * 根据最新听写全文 `nextText`（本次会话的定稿 + 临时文本）增量更新片段列表：
 * - 文本完全不变（例如临时文本原样转定稿）时原样返回，避免重复触发飞点；
 * - 识别修正末尾字符时截断被改写的部分，只对新出现的后缀生成新片段；
 * - 已完全落稳的头部片段自动合并为一个静态前缀，长篇口述也不会堆积大量 span。
 */
export function diffVoiceChunks(
  prevChunks: VoiceChunk[],
  prevText: string,
  nextText: string,
  opts: {
    now: number;
    nextId: number;
    revealDelayMs: number;
    settleMs: number;
    animate: boolean;
  },
): ChunkDiffResult {
  if (prevText === nextText) {
    return { chunks: prevChunks, added: [], nextId: opts.nextId };
  }
  if (!nextText) {
    return { chunks: [], added: [], nextId: opts.nextId };
  }

  const prefixLen = commonPrefixLength(prevText, nextText);
  const kept: VoiceChunk[] = [];
  let cursor = 0;

  for (const chunk of prevChunks) {
    const end = cursor + chunk.text.length;
    if (cursor >= prefixLen) break;
    if (end <= prefixLen) {
      kept.push(chunk);
    } else {
      const cut = prefixLen - cursor;
      kept.push({ ...chunk, text: chunk.text.slice(0, cut) });
      break;
    }
    cursor = end;
  }

  // 把头部已完全落稳的片段合并成一个静态前缀，减少长听写时的 DOM 节点数
  const settleMarginMs = 200;
  let mergedPrefix = "";
  let firstActive = 0;
  while (firstActive < kept.length) {
    const c = kept[firstActive];
    if (!c) break;
    const done = !c.animate || opts.now - c.bornAt >= c.revealDelayMs + c.settleMs + settleMarginMs;
    if (!done) break;
    mergedPrefix += c.text;
    firstActive += 1;
  }

  const normalized: VoiceChunk[] = [];
  if (mergedPrefix) {
    normalized.push({
      id: 0,
      text: mergedPrefix,
      start: 0,
      bornAt: 0,
      revealDelayMs: 0,
      settleMs: 0,
      animate: false,
    });
  }
  for (let i = firstActive; i < kept.length; i++) {
    const c = kept[i];
    if (c) normalized.push(c);
  }

  let nextId = opts.nextId;
  const added: VoiceChunk[] = [];
  if (nextText.length > prefixLen) {
    const delta = nextText.slice(prefixLen);
    // 只有非空白字符才需要飞点显露；纯空白直接静态追加
    const hasVisible = /\S/.test(delta);
    const chunk: VoiceChunk = {
      id: nextId++,
      text: delta,
      start: prefixLen,
      bornAt: opts.now,
      revealDelayMs: opts.revealDelayMs,
      settleMs: opts.settleMs,
      animate: opts.animate && hasVisible,
    };
    normalized.push(chunk);
    if (chunk.animate) added.push(chunk);
  }

  return { chunks: normalized, added, nextId };
}

/**
 * 把片段列表按 `finalLen`（已定稿长度）切分成定稿/临时两类渲染项，
 * 同一片段保持稳定 key，临时转定稿时平滑过渡文字颜色而不重播显露动画。
 */
export function splitChunksByFinal(chunks: VoiceChunk[], finalLen: number): RenderedVoicePart[] {
  const out: RenderedVoicePart[] = [];
  let offset = 0;
  for (const chunk of chunks) {
    const end = offset + chunk.text.length;
    if (end <= finalLen) {
      out.push({
        key: `c-${chunk.id}`,
        chunkId: chunk.id,
        text: chunk.text,
        isInterim: false,
        animate: chunk.animate,
        revealDelayMs: chunk.revealDelayMs,
        settleMs: chunk.settleMs,
      });
    } else if (offset >= finalLen) {
      out.push({
        key: `c-${chunk.id}`,
        chunkId: chunk.id,
        text: chunk.text,
        isInterim: true,
        animate: chunk.animate,
        revealDelayMs: chunk.revealDelayMs,
        settleMs: chunk.settleMs,
      });
    } else {
      const splitAt = finalLen - offset;
      out.push({
        key: `c-${chunk.id}`,
        chunkId: chunk.id,
        text: chunk.text.slice(0, splitAt),
        isInterim: false,
        animate: chunk.animate,
        revealDelayMs: chunk.revealDelayMs,
        settleMs: chunk.settleMs,
      });
      out.push({
        key: `c-${chunk.id}-m`,
        chunkId: chunk.id,
        text: chunk.text.slice(splitAt),
        isInterim: true,
        animate: chunk.animate,
        revealDelayMs: chunk.revealDelayMs,
        settleMs: chunk.settleMs,
      });
    }
    offset = end;
  }
  return out;
}
