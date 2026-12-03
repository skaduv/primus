import crypto from "node:crypto";
import fs, {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildMarket } from "../../build-market.mjs";
import weixinMod from "./channel/index.js";

const {
  WeixinBridge,
  chunkText,
  decodeAesKey,
  decryptAesEcb,
  encryptAesEcb,
  maskAccount,
  parseValidBaseUrl,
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
  vi.restoreAllMocks();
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

  it("sniffs image extensions (returning null for unknown) and masks account ids", () => {
    expect(sniffImageExt(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(
      ".png",
    );
    expect(sniffImageExt(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe(".jpg");
    expect(sniffImageExt(Buffer.from("GIF89a", "ascii"))).toBe(".gif");
    expect(sniffImageExt(Buffer.from("RIFF\x00\x00\x00\x00WEBP", "latin1"))).toBe(".webp");
    expect(sniffImageExt(Buffer.from("not-an-image-payload", "utf8"))).toBeNull();
    expect(sniffImageExt(Buffer.alloc(0))).toBeNull();
    expect(maskAccount("44b9b8ec@im.bot")).toBe("44b9…ec");
    expect(parseValidBaseUrl("sz.ilinkai.weixin.qq.com")).toBe("https://sz.ilinkai.weixin.qq.com");
    expect(parseValidBaseUrl("http://sz.ilinkai.weixin.qq.com")).toBeNull();
    expect(parseValidBaseUrl("https://evil.example.com")).toBeNull();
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
    let secondPollReached!: () => void;
    const onSecondPoll = new Promise<void>((r) => {
      secondPollReached = r;
    });
    let releaseSecondPoll!: () => void;
    const secondPollGate = new Promise<void>((r) => {
      releaseSecondPoll = r;
    });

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
        // 暂停在第二轮 -14 之前，供测试先校验 credentials.json 已落盘
        secondPollReached();
        await secondPollGate;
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
      qrPollIntervalMs: 10,
      fetch: mockFetch,
      emit: (e: Record<string, unknown>) => events.push(e),
    });

    await bridge.startAuth();
    // 第一轮消息处理完并进入第二轮长轮询前，先验证凭据已落盘
    await onSecondPoll;
    const credsFile = join(dataDir, "credentials.json");
    expect(existsSync(credsFile)).toBe(true);
    const savedCreds = JSON.parse(readFileSync(credsFile, "utf8")) as Record<string, unknown>;
    expect(savedCreds.token).toBe("tok_secret_demo");
    expect(savedCreds.userId).toBe("owner@im.wechat");

    // 放行第二轮 -14，等待凭据清除与 expired 上报
    releaseSecondPoll();
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === "status" && e.state === "expired")).toBe(true);
    });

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
    expect(existsSync(credsFile)).toBe(false);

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
    expect(existsSync(credsFile)).toBe(false);
  });

  it("handles scaned_but_redirect host switching and need_verifycode + auth_submit", async () => {
    const dataDir = makeTemp("primus-weixin-auth-");
    const events: Record<string, unknown>[] = [];
    const statusUrls: string[] = [];
    let pollIdx = 0;

    const bridge = new WeixinBridge({
      dataDir,
      qrPollIntervalMs: 10,
      emit: (e: Record<string, unknown>) => events.push(e),
      fetch: async (url: string) => {
        if (url.includes("/get_bot_qrcode")) {
          return new Response(
            JSON.stringify({ qrcode: "qrc_2", qrcode_img_content: "https://weixin.qq.com/x/r2" }),
            { status: 200 },
          );
        }
        if (url.includes("/get_qrcode_status")) {
          statusUrls.push(url);
          pollIdx++;
          if (pollIdx === 1) {
            return new Response(
              JSON.stringify({
                status: "scaned_but_redirect",
                redirect_host: "sz.ilinkai.weixin.qq.com",
              }),
              { status: 200 },
            );
          }
          if (pollIdx === 2) {
            return new Response(JSON.stringify({ status: "need_verifycode" }), { status: 200 });
          }
          return new Response(
            JSON.stringify({
              status: "confirmed",
              bot_token: "tok_redirect",
              ilink_bot_id: "bot9@im.bot",
              ilink_user_id: "u_ok@im.wechat",
            }),
            { status: 200 },
          );
        }
        // 阻止 runPollLoop 退出即可
        return new Promise<Response>(() => {});
      },
    });

    const authPromise = bridge.startAuth();
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === "status" && e.state === "need_pin")).toBe(true);
    });
    await bridge.handleCommand({ type: "auth_submit", code: "654321" });
    await authPromise;
    bridge.stopLoops();

    expect(statusUrls).toHaveLength(3);
    expect(statusUrls[0]).toMatch(
      /^https:\/\/ilinkai\.weixin\.qq\.com\/ilink\/bot\/get_qrcode_status/,
    );
    expect(statusUrls[1]).toMatch(
      /^https:\/\/sz\.ilinkai\.weixin\.qq\.com\/ilink\/bot\/get_qrcode_status/,
    );
    expect(statusUrls[2]).toContain("https://sz.ilinkai.weixin.qq.com/ilink/bot/get_qrcode_status");
    expect(statusUrls[2]).toContain("verify_code=654321");
    expect(events.some((e) => e.type === "status" && e.state === "connected")).toBe(true);
  });

  it("rejects invalid redirect_host and missing userId in QR confirm, loadLocal, and processInbound", async () => {
    const dataDir = makeTemp("primus-weixin-userid-");
    const events: Record<string, unknown>[] = [];
    const requestedUrls: string[] = [];

    const badRedirectBridge = new WeixinBridge({
      dataDir,
      qrPollIntervalMs: 10,
      emit: (e: Record<string, unknown>) => events.push(e),
      fetch: async (url: string) => {
        requestedUrls.push(url);
        if (url.includes("/get_bot_qrcode")) {
          return new Response(
            JSON.stringify({ qrcode: "qrc_bad", qrcode_img_content: "https://weixin.qq.com/x/b" }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            status: "scaned_but_redirect",
            redirect_host: "https://evil.example.com",
          }),
          { status: 200 },
        );
      },
    });
    await badRedirectBridge.startAuth();
    expect(requestedUrls.some((u) => u.includes("evil.example.com"))).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "status", state: "error" });

    // 确认缺少 ilink_user_id 时报错且不保存凭据
    const events2: Record<string, unknown>[] = [];
    const noUserBridge = new WeixinBridge({
      dataDir,
      qrPollIntervalMs: 10,
      emit: (e: Record<string, unknown>) => events2.push(e),
      fetch: async (url: string) => {
        if (url.includes("/get_bot_qrcode")) {
          return new Response(
            JSON.stringify({ qrcode: "qrc_nu", qrcode_img_content: "https://weixin.qq.com/x/nu" }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ status: "confirmed", bot_token: "tok_no_uid" }), {
          status: 200,
        });
      },
    });
    await noUserBridge.startAuth();
    expect(events2.at(-1)).toMatchObject({ type: "status", state: "error" });
    expect(existsSync(join(dataDir, "credentials.json"))).toBe(false);

    // 磁盘凭据缺 userId 时 loadLocal 拒收
    writeFileSync(join(dataDir, "credentials.json"), JSON.stringify({ token: "tok_only" }));
    noUserBridge.loadLocal();
    expect(noUserBridge.creds).toBeNull();

    // processInbound 在 creds.userId 缺失时一律拒收
    noUserBridge.creds = {
      token: "tok_only",
      baseUrl: "https://ilinkai.weixin.qq.com",
      accountId: "",
      userId: "",
    };
    const accepted = await noUserBridge.processInbound({
      message_id: 9,
      message_type: 1,
      from_user_id: "anyone@im.wechat",
      item_list: [{ type: 1, text_item: { text: "hello" } }],
    });
    expect(accepted).toBe(false);
  });

  it("propagates non-ENOENT clearLocal errors on logout without emitting disconnected, allowing retry", async () => {
    const dataDir = makeTemp("primus-weixin-logout-");
    const events: Record<string, unknown>[] = [];
    const bridge = new WeixinBridge({
      dataDir,
      emit: (e: Record<string, unknown>) => events.push(e),
      fetch: async () => new Response("{}", { status: 200 }),
    });
    bridge.saveCreds({
      token: "tok_1",
      baseUrl: "https://ilinkai.weixin.qq.com",
      accountId: "b1",
      userId: "u1",
      savedAt: new Date().toISOString(),
    });

    const realUnlink = fs.unlinkSync.bind(fs);
    let failOnce = true;
    vi.spyOn(fs, "unlinkSync").mockImplementation((p) => {
      if (failOnce && String(p).endsWith("credentials.json")) {
        failOnce = false;
        const err = Object.assign(new Error("EBUSY"), { code: "EBUSY" });
        throw err;
      }
      return realUnlink(p);
    });

    await expect(bridge.handleCommand({ type: "logout" })).rejects.toThrow("EBUSY");
    expect(events.some((e) => e.type === "status" && e.state === "disconnected")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "status", state: "error" });

    // 重试登出成功并上报 disconnected
    await bridge.handleCommand({ type: "logout" });
    expect(events.at(-1)).toMatchObject({ type: "status", state: "disconnected" });
    expect(existsSync(join(dataDir, "credentials.json"))).toBe(false);
  });

  it("checks ret on sendmessage in both text and image paths and isolates unsupported reply failures", async () => {
    const dataDir = makeTemp("primus-weixin-send-");
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
    let sendRet = 5001;
    const events: Record<string, unknown>[] = [];

    const bridge = new WeixinBridge({
      dataDir,
      emit: (e: Record<string, unknown>) => events.push(e),
      fetch: async (url: string) => {
        if (url.includes("/getuploadurl")) {
          return new Response(JSON.stringify({ upload_param: "p1" }), { status: 200 });
        }
        if (url.includes("/upload?")) {
          return new Response("", { status: 200, headers: { "x-encrypted-param": "enc1" } });
        }
        if (url.includes("/sendmessage")) {
          return new Response(JSON.stringify({ ret: sendRet, errmsg: "send rejected" }), {
            status: 200,
          });
        }
        return new Response("", { status: 200 });
      },
    });
    bridge.saveCreds({
      token: "tok_s",
      baseUrl: "https://ilinkai.weixin.qq.com",
      accountId: "b",
      userId: "u1",
      savedAt: "",
    });
    bridge.state.contextTokens.u1 = "ctx_1";

    await expect(bridge.sendReply("u1", "hi", [])).rejects.toThrow("send rejected");

    const imgPath = join(dataDir, "out.png");
    writeFileSync(imgPath, pngBytes);
    await expect(bridge.sendReply("u1", "", [imgPath])).rejects.toThrow("send rejected");

    // 同一批入站中，不支持消息的提示回复失败不应阻断后续文本消息入站
    const ok1 = await bridge.processInbound({
      message_id: 101,
      message_type: 1,
      from_user_id: "u1",
      context_token: "ctx_1",
      item_list: [{ type: 99 }],
    });
    const ok2 = await bridge.processInbound({
      message_id: 102,
      message_type: 1,
      from_user_id: "u1",
      context_token: "ctx_1",
      item_list: [{ type: 1, text_item: { text: "紧随其后的文字" } }],
    });
    expect(ok1).toBe(true);
    expect(ok2).toBe(true);
    expect(events.filter((e) => e.type === "inbound")).toHaveLength(1);
    expect(events[0]?.text).toBe("紧随其后的文字");

    // ret === 0 正常放行
    sendRet = 0;
    await expect(bridge.sendReply("u1", "ok", [imgPath])).resolves.toBeUndefined();
  });

  it("drops stale inbound when poll is cancelled during async image download and enforces streaming size limit & timeout", async () => {
    const dataDir = makeTemp("primus-weixin-stream-");
    const events: Record<string, unknown>[] = [];
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
    let cancelledChunks = false;

    const bridge = new WeixinBridge({
      dataDir,
      maxMediaBytes: 16,
      cdnTimeoutMs: 50,
      emit: (e: Record<string, unknown>) => events.push(e),
      fetch: async (url: string) => {
        if (url.includes("too_big")) {
          const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.enqueue(new Uint8Array(10));
            },
            cancel() {
              cancelledChunks = true;
            },
          });
          return new Response(stream, { status: 200 });
        }
        if (url.includes("empty")) {
          return new Response(new Uint8Array(0), { status: 200 });
        }
        if (url.includes("stall")) {
          const stream = new ReadableStream<Uint8Array>({
            start() {},
          });
          return new Response(stream, { status: 200 });
        }
        if (url.includes("slow_cancel")) {
          await new Promise((r) => setTimeout(r, 25));
          return new Response(pngBytes, { status: 200 });
        }
        return new Response("not-image", { status: 200 });
      },
    });
    bridge.creds = {
      token: "tok",
      baseUrl: "https://ilinkai.weixin.qq.com",
      accountId: "b",
      userId: "u1",
    };

    // 超大流立即 cancel 并返回 null
    const tooBig = await bridge.downloadImage({ media: { encrypt_query_param: "too_big" } });
    expect(tooBig).toBeNull();
    expect(cancelledChunks).toBe(true);

    // 空响应与未知格式返回 null
    expect(await bridge.downloadImage({ media: { encrypt_query_param: "empty" } })).toBeNull();
    expect(await bridge.downloadImage({ media: { encrypt_query_param: "unknown" } })).toBeNull();

    // 卡住的响应流在 cdnTimeoutMs 后超时返回 null
    expect(await bridge.downloadImage({ media: { encrypt_query_param: "stall" } })).toBeNull();

    // 轮询在异步下载期间取消后，不得发出 inbound 也不得保存状态
    const ctrl = new AbortController();
    const p = bridge.processInbound(
      {
        message_id: 201,
        message_type: 1,
        from_user_id: "u1",
        item_list: [
          { type: 1, text_item: { text: "late" } },
          { type: 2, image_item: { media: { encrypt_query_param: "slow_cancel" } } },
        ],
      },
      ctrl.signal,
    );
    ctrl.abort();
    expect(await p).toBe(false);
    expect(events).toHaveLength(0);
    expect(bridge.state.seenIds).not.toContain("201");
  });

  it("prevents typing keepalive timer registration when stop overtakes an in-flight start", async () => {
    const dataDir = makeTemp("primus-weixin-typing-");
    let releaseStartTyping!: () => void;
    const startGate = new Promise<void>((r) => {
      releaseStartTyping = r;
    });

    const bridge = new WeixinBridge({
      dataDir,
      emit: () => {},
      fetch: async (url: string, init?: RequestInit) => {
        if (url.includes("/getconfig")) {
          return new Response(JSON.stringify({ ret: 0, typing_ticket: "tk_1" }), { status: 200 });
        }
        if (url.includes("/sendtyping")) {
          const payload = JSON.parse(String(init?.body ?? "{}")) as { status?: number };
          if (payload.status === 1) {
            await startGate;
          }
          return new Response("{}", { status: 200 });
        }
        return new Response("{}", { status: 200 });
      },
    });
    bridge.creds = {
      token: "tok",
      baseUrl: "https://ilinkai.weixin.qq.com",
      accountId: "b",
      userId: "u1",
    };

    const startPromise = bridge.setTyping("u1", true);
    // 在 send(1) 尚未返回前取消输入状态
    await new Promise((r) => setTimeout(r, 15));
    const stopPromise = bridge.setTyping("u1", false);
    await stopPromise;
    releaseStartTyping();
    await startPromise;

    expect(bridge.typingTimers.has("u1")).toBe(false);
  });

  it("rejects sendImage for files outside allowed dirs or symlinks", async () => {
    const dataDir = makeTemp("primus-weixin-img-data-");
    const outsideDir = makeTemp("primus-weixin-img-out-");
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
    const uploaded: string[] = [];

    const bridge = new WeixinBridge({
      dataDir,
      emit: () => {},
      fetch: async (url: string) => {
        uploaded.push(url);
        return new Response("{}", { status: 200 });
      },
    });
    bridge.creds = {
      token: "tok",
      baseUrl: "https://ilinkai.weixin.qq.com",
      accountId: "b",
      userId: "u1",
    };
    bridge.state.contextTokens.u1 = "ctx";

    const outsideImg = join(outsideDir, "secret.png");
    writeFileSync(outsideImg, pngBytes);
    await bridge.sendImage("u1", "ctx", outsideImg);
    expect(uploaded).toHaveLength(0);

    // 符号链接文件同样拒收（Windows 无符号链接权限时跳过此子断言）
    const linkImg = join(dataDir, "link.png");
    let linked = false;
    try {
      symlinkSync(outsideImg, linkImg);
      linked = true;
    } catch (e) {
      if (process.platform !== "win32" || (e as NodeJS.ErrnoException).code !== "EPERM") throw e;
    }
    if (linked) {
      await bridge.sendImage("u1", "ctx", linkImg);
      expect(uploaded).toHaveLength(0);
    }
  });
});
