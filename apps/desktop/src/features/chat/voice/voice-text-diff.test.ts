import { describe, expect, it } from "vitest";
import { commonPrefixLength, diffVoiceChunks, splitChunksByFinal } from "./voice-text-diff";

describe("语音听写增量分段", () => {
  it("逐字流式增长时每次只为新增后缀生成飞点片段；原文定稿不重复发射", () => {
    let chunks = diffVoiceChunks([], "", "帮", {
      now: 100,
      nextId: 1,
      revealDelayMs: 400,
      settleMs: 360,
      animate: true,
    });
    expect(chunks.added.map((c) => c.text)).toEqual(["帮"]);
    expect(chunks.chunks.map((c) => c.text)).toEqual(["帮"]);

    chunks = diffVoiceChunks(chunks.chunks, "帮", "帮我看下", {
      now: 250,
      nextId: chunks.nextId,
      revealDelayMs: 420,
      settleMs: 360,
      animate: true,
    });
    expect(chunks.added.map((c) => c.text)).toEqual(["我看下"]);
    expect(chunks.chunks.map((c) => c.text)).toEqual(["帮", "我看下"]);

    // 临时文本原样转定稿（heard 全文未变）：原样返回，不重播飞点
    const same = diffVoiceChunks(chunks.chunks, "帮我看下", "帮我看下", {
      now: 400,
      nextId: chunks.nextId,
      revealDelayMs: 400,
      settleMs: 360,
      animate: true,
    });
    expect(same.added).toEqual([]);
    expect(same.chunks).toBe(chunks.chunks);
  });

  it("识别修正末尾文字时截断旧后缀，只对新修正字生成片段", () => {
    let res = diffVoiceChunks([], "", "帮我看吓", {
      now: 100,
      nextId: 1,
      revealDelayMs: 400,
      settleMs: 360,
      animate: true,
    });
    res = diffVoiceChunks(res.chunks, "帮我看吓", "帮我看下", {
      now: 220,
      nextId: res.nextId,
      revealDelayMs: 400,
      settleMs: 360,
      animate: true,
    });
    expect(commonPrefixLength("帮我看吓", "帮我看下")).toBe(3);
    expect(res.chunks.map((c) => c.text)).toEqual(["帮我看", "下"]);
    expect(res.added.map((c) => c.text)).toEqual(["下"]);
  });

  it("已落稳的早期片段自动合并为静态前缀，纯空白不触发飞点", () => {
    let res = diffVoiceChunks([], "", "第一句", {
      now: 0,
      nextId: 1,
      revealDelayMs: 300,
      settleMs: 300,
      animate: true,
    });
    // 2 秒后第一句早已落稳，新增第二句时头部自动折叠为 id=0 的静态前缀
    res = diffVoiceChunks(res.chunks, "第一句", "第一句第二句", {
      now: 2000,
      nextId: res.nextId,
      revealDelayMs: 300,
      settleMs: 300,
      animate: true,
    });
    expect(res.chunks).toHaveLength(2);
    expect(res.chunks[0]).toMatchObject({ id: 0, text: "第一句", animate: false });
    expect(res.chunks[1]).toMatchObject({ text: "第二句", animate: true });

    const spaceOnly = diffVoiceChunks(res.chunks, "第一句第二句", "第一句第二句 ", {
      now: 2100,
      nextId: res.nextId,
      revealDelayMs: 300,
      settleMs: 300,
      animate: true,
    });
    expect(spaceOnly.added).toEqual([]);
  });

  it("按定稿长度切分片段时保留稳定 key 并准确区分定稿与临时状态", () => {
    const res = diffVoiceChunks([], "", "你好世界", {
      now: 100,
      nextId: 1,
      revealDelayMs: 400,
      settleMs: 360,
      animate: true,
    });
    const parts = splitChunksByFinal(res.chunks, 2);
    expect(parts).toHaveLength(2);
    expect(parts[0]).toMatchObject({ key: "c-1", text: "你好", isInterim: false });
    expect(parts[1]).toMatchObject({ key: "c-1-m", text: "世界", isInterim: true });
  });

  it("修正非 BMP 字符（如 😀 → 😁）时不在 UTF-16 代理对中间切分片段", () => {
    expect(commonPrefixLength("😀", "😁")).toBe(0);
    expect(commonPrefixLength("你好😀", "你好😁")).toBe(2);
    expect(commonPrefixLength("😀a", "😀b")).toBe(2);

    let res = diffVoiceChunks([], "", "😀", {
      now: 100,
      nextId: 1,
      revealDelayMs: 400,
      settleMs: 360,
      animate: true,
    });
    res = diffVoiceChunks(res.chunks, "😀", "😁", {
      now: 220,
      nextId: res.nextId,
      revealDelayMs: 400,
      settleMs: 360,
      animate: true,
    });
    expect(res.chunks.map((c) => c.text)).toEqual(["😁"]);
    expect(res.added.map((c) => c.text)).toEqual(["😁"]);

    let prefixed = diffVoiceChunks([], "", "你好😀", {
      now: 100,
      nextId: 1,
      revealDelayMs: 400,
      settleMs: 360,
      animate: true,
    });
    prefixed = diffVoiceChunks(prefixed.chunks, "你好😀", "你好😁", {
      now: 220,
      nextId: prefixed.nextId,
      revealDelayMs: 400,
      settleMs: 360,
      animate: true,
    });
    expect(prefixed.chunks.map((c) => c.text)).toEqual(["你好", "😁"]);
    expect(prefixed.added.map((c) => c.text)).toEqual(["😁"]);
  });
});
