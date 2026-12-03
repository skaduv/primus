import crypto from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { buildMarket } from "../../build-market.mjs";
import weixinMod from "./channel/index.js";

const {
  WeixinBridge,
  chunkText,
  decodeAesKey,
  decryptAesEcb,
  encryptAesEcb,
  maskAccount,
  sniffImageExt,
  stripMarkdown,
} = weixinMod;

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url));
const temps: string[] = [];

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length) {
    const dir = temps.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("weixin plugin helpers", () => {
  it("decodes all three AES-128 key formats and round-trips AES-128-ECB", () => {
    const rawKey = Buffer.from("00112233445566778899aabbccddeeff", "hex");
    const hex = rawKey.toString("hex");
    const fmtA = rawKey.toString("base64");
    const fmtB = Buffer.from(hex, "utf8").toString("base64");

    expect(decodeAesKey(undefined, hex)).toEqual(rawKey);
    expect(decodeAesKey(fmtA, undefined)).toEqual(rawKey);
    expect(decodeAesKey(fmtB, undefined)).toEqual(rawKey);
    expect(decodeAesKey("", "")).toBeNull();

    const plain = Buffer.from("hello weixin ilink image payload");
    const enc = encryptAesEcb(plain, rawKey);
    expect(enc).not.toEqual(plain);
    expect(decryptAesEcb(enc, rawKey)).toEqual(plain);
  });

  it("strips markdown and chunks long text at boundary within limit", () => {
    const cleaned = stripMarkdown("## 标题\n\n**加粗** 与 `code` [链接](https://example.com)");
    expect(cleaned).toBe("标题\n\n加粗 与 code 链接 (https://example.com)");

    const long = `${"a".repeat(1500)}\n\n${"b".repeat(1500)}`;
    const chunks = chunkText(long, 2000);
    expect(chunks).toHaveLength(2);
    expect(chunks[0]).toBe("a".repeat(1500));
    expect(chunks[1]).toBe("b".repeat(1500));
  });

  it("sniffs image extensions and masks account ids", () => {
    expect(sniffImageExt(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(
      ".png",
    );
    expect(sniffImageExt(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe(".jpg");
    expect(maskAccount("44b9b8ec@im.bot")).toBe("44b9…ec");
  });
});

describe("weixin plugin market packaging", () => {
  it("builds cleanly with scripts/build-market.mjs", () => {
    const root = makeTemp("primus-weixin-market-");
    cpSync(PLUGIN_DIR, join(root, "plugins/weixin"), {
      recursive: true,
      filter: (src) => !src.endsWith(".test.ts"),
    });
    mkdirSync(join(root, "skills"), { recursive: true });
    mkdirSync(join(root, "mcp"), { recursive: true });
    writeFileSync(join(root, "skills/.gitkeep"), "");
    writeFileSync(join(root, "mcp/.gitkeep"), "");

    const built = buildMarket({ root, generatedAt: 1796000000 });
    expect(built.index.entries).toHaveLength(1);
    const entry = built.index.entries[0];
    expect(entry?.kind).toBe("plugin");
    expect(entry?.name).toBe("weixin");
    expect(entry?.versions[0]?.channel).toEqual({
      runtime: "node",
      entry: "channel/index.js",
      auth: "qr",
    });
  });
});

describe("WeixinBridge protocol flow", () => {
  it("completes QR login, saves plaintext credentials, receives text+image, sends text+image, and handles -14 expiry", async () => {
    const dataDir = makeTemp("primus-weixin-bridge-");
    const events: Record<string, unknown>[] = [];
    const sentMessages: unknown[] = [];

    const aesKey = crypto.randomBytes(16);
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
    const encInboundImg = encryptAesEcb(pngBytes, aesKey);

    let qrPollCount = 0;
    let updatesCount = 0;

    const mockFetch = async (url: string, init?: RequestInit) => {
      // 确保未手动设置 Content-Length（Node 24 undici 兼容性）
      const headers = (init?.headers ?? {}) as Record<string, string>;
      expect(headers["Content-Length"]).toBeUndefined();

      if (url.includes("/ilink/bot/get_bot_qrcode")) {
        return new Response(
          JSON.stringify({ qrcode: "qrc_1", qrcode_img_content: "https://weixin.qq.com/x/test" }),
          { status: 200 },
        );
      }
      if (url.includes("/ilink/bot/get_qrcode_status")) {
        qrPollCount++;
        if (qrPollCount === 1) {
          return new Response(JSON.stringify({ status: "scaned" }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            status: "confirmed",
            bot_token: "tok_secret_demo",
            ilink_bot_id: "bot12345@im.bot",
            ilink_user_id: "owner@im.wechat",
            baseurl: "https://ilinkai.weixin.qq.com",
          }),
          { status: 200 },
        );
      }
      if (url.includes("/ilink/bot/getupdates")) {
        updatesCount++;
        if (updatesCount === 1) {
          return new Response(
            JSON.stringify({
              ret: 0,
              get_updates_buf: "buf_1",
              msgs: [
                // 非本人消息应被丢弃
                {
                  message_id: 1,
                  from_user_id: "stranger@im.wechat",
                  message_type: 1,
                  context_token: "ctx_bad",
                  item_list: [{ type: 1, text_item: { text: "hack" } }],
                },
                // 本人文本 + 图片消息
                {
                  message_id: 2,
                  from_user_id: "owner@im.wechat",
                  message_type: 1,
                  context_token: "ctx_ok",
                  item_list: [
                    { type: 1, text_item: { text: "看看这张图" } },
                    {
                      type: 2,
                      image_item: {
                        aeskey: aesKey.toString("hex"),
                        media: { encrypt_query_param: "dl_param_1" },
                      },
                    },
                  ],
                },
              ],
            }),
            { status: 200 },
          );
        }
        // 第二次轮询返回会话过期
        return new Response(JSON.stringify({ ret: -14, errcode: -14 }), { status: 200 });
      }
      if (url.includes("/download?")) {
        return new Response(encInboundImg, { status: 200 });
      }
      if (url.includes("/ilink/bot/getuploadurl")) {
        return new Response(JSON.stringify({ upload_param: "up_param_1" }), { status: 200 });
      }
      if (url.includes("/upload?")) {
        return new Response("", {
          status: 200,
          headers: { "x-encrypted-param": "cdn_enc_out_1" },
        });
      }
      if (url.includes("/ilink/bot/sendmessage")) {
        sentMessages.push(JSON.parse(String(init?.body ?? "{}")));
        return new Response("{}", { status: 200 });
      }
      return new Response("{}", { status: 200 });
    };

    const bridge = new WeixinBridge({
      dataDir,
      fetch: mockFetch,
      emit: (e: Record<string, unknown>) => events.push(e),
    });

    await bridge.startAuth();
    // 等待轮询处理第一批消息并在第二轮遇到 -14 退出
    await new Promise((r) => setTimeout(r, 80));

    const states = events.filter((e) => e.type === "status").map((e) => e.state);
    expect(states).toContain("qr");
    expect(states).toContain("scanned");
    expect(states).toContain("connected");

    const inbounds = events.filter((e) => e.type === "inbound");
    expect(inbounds).toHaveLength(1);
    expect(inbounds[0]?.conversationId).toBe("owner@im.wechat");
    expect(inbounds[0]?.text).toBe("看看这张图");
    const inboundImgs = inbounds[0]?.images as string[];
    expect(inboundImgs).toHaveLength(1);
    expect(readFileSync(inboundImgs[0] as string)).toEqual(pngBytes);

    // -14 后本地凭据已清除并上报 expired
    expect(states.at(-1)).toBe("expired");
    expect(existsSync(join(dataDir, "credentials.json"))).toBe(false);

    // 验证出站文本 + 图片发送
    bridge.saveCreds({
      token: "tok_2",
      baseUrl: "https://ilinkai.weixin.qq.com",
      accountId: "bot12345@im.bot",
      userId: "owner@im.wechat",
      savedAt: new Date().toISOString(),
    });
    bridge.state.contextTokens["owner@im.wechat"] = "ctx_ok";
    const outImg = join(dataDir, "reply.png");
    writeFileSync(outImg, pngBytes);
    await bridge.sendReply("owner@im.wechat", "**收到**", [outImg]);
    expect(sentMessages).toHaveLength(2);
    expect(
      (sentMessages[0] as { msg: { item_list: [{ text_item: { text: string } }] } }).msg
        .item_list[0].text_item.text,
    ).toBe("收到");
    expect(
      (sentMessages[1] as { msg: { item_list: [{ type: number }] } }).msg.item_list[0].type,
    ).toBe(2);

    // 登出清理凭据
    await bridge.handleCommand({ type: "logout" });
    expect(existsSync(join(dataDir, "credentials.json"))).toBe(false);
  });
});
