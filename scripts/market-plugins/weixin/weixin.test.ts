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
  enableEnvProxy,
  encryptAesEcb,
  maskAccount,
  mergeSeenIds,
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

    // 入站消息已带不可信标注，图片在会话失效清理前可读
    const earlyInbound = events.find((e) => e.type === "inbound");
    expect(earlyInbound).toMatchObject({ source: "weixin", untrusted: true });
    const earlyImg = ((earlyInbound?.images ?? []) as string[])[0] as string;
    expect(readFileSync(earlyImg)).toEqual(pngBytes);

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

    // -14 后本地凭据与临时图片已清除并上报会话过期
    expect(states.at(-1)).toBe("expired");
    expect(events.at(-1)).toMatchObject({ reason: "session" });
    expect(existsSync(credsFile)).toBe(false);
    expect(existsSync(inboundImgs[0] as string)).toBe(false);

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

type Ev = Record<string, unknown>;

const OWNER = "owner@im.wechat";
const CREDS = {
  token: "tok_r",
  baseUrl: "https://ilinkai.weixin.qq.com",
  accountId: "bot@im.bot",
  userId: OWNER,
  savedAt: "",
};

function textMsg(id: number, text: string) {
  return {
    message_id: id,
    from_user_id: OWNER,
    message_type: 1,
    context_token: "ctx_r",
    item_list: [{ type: 1, text_item: { text } }],
  };
}

function never(): Promise<Response> {
  return new Promise<Response>(() => {});
}

function bodyOf(init?: RequestInit): Record<string, unknown> {
  return JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
}

function statusEvents(events: Ev[]) {
  return events.filter((e) => e.type === "status");
}

describe("WeixinBridge review fixes", () => {
  it("does not redeliver messages when stop/start or a process kill happens mid-batch", async () => {
    const dataDir = makeTemp("primus-weixin-dedupe-");
    writeFileSync(join(dataDir, "credentials.json"), JSON.stringify(CREDS));
    const delivered: string[] = [];
    const batch = {
      ret: 0,
      get_updates_buf: "b1",
      msgs: [textMsg(1, "hello"), textMsg(2, "world")],
    };
    const fetchImpl = async (url: string, init?: RequestInit) => {
      if (url.includes("/getupdates")) {
        const buf = bodyOf(init).get_updates_buf;
        if (buf === "") return new Response(JSON.stringify(batch), { status: 200 });
        return never();
      }
      return new Response("{}", { status: 200 });
    };

    // 1) 同一进程：第一条投递后立刻 stop 再 start
    let bridge!: InstanceType<typeof WeixinBridge>;
    let restarted = false;
    bridge = new WeixinBridge({
      dataDir,
      fetch: fetchImpl,
      emit: (e: Ev) => {
        if (e.type !== "inbound") return;
        delivered.push(String(e.text));
        if (!restarted) {
          restarted = true;
          void bridge
            .handleCommand({ type: "stop" })
            .then(() => bridge.handleCommand({ type: "start" }));
        }
      },
    });
    await bridge.handleCommand({ type: "start" });
    await vi.waitFor(() => expect(delivered).toEqual(["hello", "world"]));
    await new Promise((r) => setTimeout(r, 20));
    expect(delivered).toEqual(["hello", "world"]);
    bridge.stopLoops();

    // 2) 进程被杀：新实例按旧游标重拉，去重记录已落盘
    rmSync(join(dataDir, "state.json"), { force: true });
    const delivered2: string[] = [];
    const first = new WeixinBridge({
      dataDir,
      fetch: fetchImpl,
      emit: (e: Ev) => {
        if (e.type !== "inbound") return;
        delivered2.push(String(e.text));
        // 模拟在第一条投递后被杀：直接废弃该实例
        first.stopping = true;
      },
    });
    await first.handleCommand({ type: "start" });
    await vi.waitFor(() => expect(delivered2).toEqual(["hello"]));
    const saved = JSON.parse(readFileSync(join(dataDir, "state.json"), "utf8"));
    expect(saved.seenIds).toEqual(["1"]);
    expect(saved.getUpdatesBuf).toBe("");

    const second = new WeixinBridge({
      dataDir,
      fetch: fetchImpl,
      emit: (e: Ev) => {
        if (e.type === "inbound") delivered2.push(String(e.text));
      },
    });
    await second.handleCommand({ type: "start" });
    await vi.waitFor(() => expect(delivered2).toEqual(["hello", "world"]));
    second.stopLoops();
  });

  it("merges in-memory and on-disk dedupe records in loadLocal", () => {
    const dataDir = makeTemp("primus-weixin-merge-");
    writeFileSync(join(dataDir, "credentials.json"), JSON.stringify(CREDS));
    writeFileSync(
      join(dataDir, "state.json"),
      JSON.stringify({ getUpdatesBuf: "disk", contextTokens: { a: "1" }, seenIds: ["1", "2"] }),
    );
    const bridge = new WeixinBridge({ dataDir, emit: () => {}, fetch: never });
    bridge.state = { getUpdatesBuf: "", contextTokens: { b: "2" }, seenIds: ["2", "3"] };
    bridge.loadLocal();
    expect(bridge.state.seenIds).toEqual(["1", "2", "3"]);
    expect(bridge.state.getUpdatesBuf).toBe("disk");
    expect(bridge.state.contextTokens).toEqual({ a: "1", b: "2" });
    expect(
      mergeSeenIds(
        Array.from({ length: 600 }, (_, i) => String(i)),
        ["x"],
      ),
    ).toHaveLength(500);
  });

  it("reports connecting until the first poll succeeds, error after 3 failures, connected on recovery", async () => {
    const dataDir = makeTemp("primus-weixin-health-");
    writeFileSync(join(dataDir, "credentials.json"), JSON.stringify(CREDS));
    const events: Ev[] = [];
    let call = 0;
    const bridge = new WeixinBridge({
      dataDir,
      pollRetryDelayMs: 1,
      pollBackoffMs: 1,
      emit: (e: Ev) => events.push(e),
      fetch: async (url: string) => {
        if (!url.includes("/getupdates")) return new Response("{}", { status: 200 });
        call++;
        if (call === 1 || call === 5) {
          return new Response(JSON.stringify({ ret: 0, msgs: [] }), { status: 200 });
        }
        if (call <= 4) return new Response("busy", { status: 502 });
        return never();
      },
    });
    await bridge.handleCommand({ type: "start" });
    expect(statusEvents(events).map((e) => e.state)).toEqual(["connecting"]);
    await vi.waitFor(() => expect(call).toBeGreaterThanOrEqual(6));
    const states = statusEvents(events).map((e) => e.state);
    expect(states).toEqual(["connecting", "connected", "error", "connected"]);
    expect(String(statusEvents(events)[2]?.message)).toContain("HTTP 502");
    bridge.stopLoops();
  });

  it("treats HTTP 401/403 on getupdates as session expiry", async () => {
    for (const code of [401, 403]) {
      const dataDir = makeTemp("primus-weixin-401-");
      writeFileSync(join(dataDir, "credentials.json"), JSON.stringify(CREDS));
      const events: Ev[] = [];
      let polls = 0;
      const bridge = new WeixinBridge({
        dataDir,
        emit: (e: Ev) => events.push(e),
        fetch: async (url: string) => {
          if (url.includes("/getupdates")) polls++;
          return new Response("denied", { status: code });
        },
      });
      await bridge.handleCommand({ type: "start" });
      await vi.waitFor(() => expect(events.at(-1)).toMatchObject({ state: "expired" }));
      expect(events.at(-1)).toMatchObject({ reason: "session" });
      expect(existsSync(join(dataDir, "credentials.json"))).toBe(false);
      expect(polls).toBe(1);
    }
  });

  it("emits expired once and stops polling when -14 cleanup fails to delete files", async () => {
    const dataDir = makeTemp("primus-weixin-14-");
    writeFileSync(join(dataDir, "credentials.json"), JSON.stringify(CREDS));
    const events: Ev[] = [];
    let polls = 0;
    const realUnlink = fs.unlinkSync.bind(fs);
    vi.spyOn(fs, "unlinkSync").mockImplementation((p) => {
      if (String(p).endsWith("credentials.json")) {
        throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
      }
      return realUnlink(p);
    });
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const bridge = new WeixinBridge({
      dataDir,
      pollRetryDelayMs: 1,
      emit: (e: Ev) => events.push(e),
      fetch: async (url: string) => {
        if (url.includes("/getupdates")) polls++;
        return new Response(JSON.stringify({ ret: -14 }), { status: 200 });
      },
    });
    await bridge.handleCommand({ type: "start" });
    await vi.waitFor(() => expect(events.at(-1)).toMatchObject({ state: "expired" }));
    await new Promise((r) => setTimeout(r, 30));
    expect(polls).toBe(1);
    expect(events.filter((e) => e.state === "expired")).toHaveLength(1);
    expect(bridge.creds).toBeNull();
  });

  it("serializes concurrent send_reply / typing / logout in arrival order", async () => {
    const dataDir = makeTemp("primus-weixin-order-");
    const order: string[] = [];
    const bridge = new WeixinBridge({
      dataDir,
      emit: () => {},
      fetch: async (url: string, init?: RequestInit) => {
        if (url.includes("/sendmessage")) {
          const msg = bodyOf(init).msg as { item_list: [{ text_item: { text: string } }] };
          const text = msg.item_list[0].text_item.text;
          // 先发的消息故意更慢，验证不会被后发的抢先
          await new Promise((r) => setTimeout(r, text === "第一条" ? 40 : 1));
          order.push(text);
        } else if (url.includes("/notifystop")) {
          order.push("notifystop");
        } else if (url.includes("/getconfig")) {
          return new Response(JSON.stringify({ typing_ticket: "tk" }), { status: 200 });
        } else if (url.includes("/sendtyping")) {
          order.push(`typing:${bodyOf(init).status}`);
        }
        return new Response("{}", { status: 200 });
      },
    });
    bridge.saveCreds(CREDS);
    bridge.state.contextTokens[OWNER] = "ctx";
    const all = Promise.all([
      bridge.handleCommand({ type: "send_reply", conversationId: OWNER, text: "第一条" }),
      bridge.handleCommand({ type: "send_reply", conversationId: OWNER, text: "第二条" }),
      bridge.handleCommand({ type: "typing", conversationId: OWNER, active: false }),
      bridge.handleCommand({ type: "send_reply", conversationId: OWNER, text: "第三条" }),
      bridge.handleCommand({ type: "logout" }),
    ]);
    await all;
    // typing ticket 无 ret 字段也视为成功
    expect(order).toEqual(["第一条", "第二条", "typing:2", "第三条", "notifystop"]);
    expect(existsSync(join(dataDir, "credentials.json"))).toBe(false);
  });

  it("replies to the user when a pure image message fails to download, and removes images of abandoned messages", async () => {
    const dataDir = makeTemp("primus-weixin-imgfail-");
    const events: Ev[] = [];
    const sent: string[] = [];
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
    let active = true;
    const bridge = new WeixinBridge({
      dataDir,
      emit: (e: Ev) => events.push(e),
      fetch: async (url: string, init?: RequestInit) => {
        if (url.includes("broken")) return new Response("x", { status: 404 });
        if (url.includes("ok_then_abort")) {
          active = false;
          return new Response(pngBytes, { status: 200 });
        }
        if (url.includes("/sendmessage")) {
          const msg = bodyOf(init).msg as { item_list: [{ text_item: { text: string } }] };
          sent.push(msg.item_list[0].text_item.text);
        }
        return new Response("{}", { status: 200 });
      },
    });
    bridge.saveCreds(CREDS);

    const ok = await bridge.processInbound({
      message_id: 301,
      message_type: 1,
      from_user_id: OWNER,
      context_token: "ctx_img",
      item_list: [{ type: 2, image_item: { media: { encrypt_query_param: "broken" } } }],
    });
    expect(ok).toBe(true);
    await vi.waitFor(() => expect(sent).toEqual(["图片接收失败，请重新发送。"]));
    expect(events.filter((e) => e.type === "inbound")).toHaveLength(0);
    expect(bridge.state.seenIds).toContain("301");

    // 文字 + 失败图片：仍投递文字，并标注失败张数
    await bridge.processInbound({
      message_id: 302,
      message_type: 1,
      from_user_id: OWNER,
      context_token: "ctx_img",
      item_list: [
        { type: 1, text_item: { text: "看图" } },
        { type: 2, image_item: { media: { encrypt_query_param: "broken" } } },
      ],
    });
    expect(events.find((e) => e.type === "inbound")).toMatchObject({
      text: "看图",
      images: [],
      imageFailures: 1,
      untrusted: true,
    });
    await vi.waitFor(() => expect(sent).toContain("有 1 张图片接收失败，请重新发送。"));

    // 下载完成后轮询失效：已写入的图片被删除，不投递
    const dropped = await bridge.processInbound(
      {
        message_id: 303,
        message_type: 1,
        from_user_id: OWNER,
        item_list: [{ type: 2, image_item: { media: { encrypt_query_param: "ok_then_abort" } } }],
      },
      undefined,
      () => active,
    );
    expect(dropped).toBe(false);
    const mediaDir = join(dataDir, "media");
    expect(existsSync(mediaDir) ? fs.readdirSync(mediaDir) : []).toEqual([]);
    expect(bridge.state.seenIds).not.toContain("303");

    // clearLocal 同时清理 media/
    mkdirSync(mediaDir, { recursive: true });
    writeFileSync(join(mediaDir, "left.png"), pngBytes);
    bridge.clearLocal();
    expect(existsSync(mediaDir)).toBe(false);
  });

  it("flags wrong verification codes and distinguishes QR expiry from session expiry", async () => {
    const dataDir = makeTemp("primus-weixin-pin-");
    const events: Ev[] = [];
    const statusUrls: string[] = [];
    const script = ["need_verifycode", "need_verifycode", "wait", "expired"];
    const bridge = new WeixinBridge({
      dataDir,
      qrPollIntervalMs: 1,
      emit: (e: Ev) => events.push(e),
      fetch: async (url: string) => {
        if (url.includes("/get_bot_qrcode")) {
          return new Response(
            JSON.stringify({ qrcode: "q", qrcode_img_content: "https://weixin.qq.com/x/q" }),
            { status: 200 },
          );
        }
        statusUrls.push(url);
        return new Response(JSON.stringify({ status: script.shift() ?? "expired" }), {
          status: 200,
        });
      },
    });
    const auth = bridge.startAuth();
    await vi.waitFor(() => expect(events.filter((e) => e.state === "need_pin")).toHaveLength(1));
    await bridge.handleCommand({ type: "auth_submit", code: "111111" });
    await vi.waitFor(() => expect(events.filter((e) => e.state === "need_pin")).toHaveLength(2));
    const pins = events.filter((e) => e.state === "need_pin");
    expect(pins[0]?.message).toBeUndefined();
    expect(pins[1]).toMatchObject({ attempt: 2 });
    expect(String(pins[1]?.message)).toContain("验证码错误");
    expect(pins[1]).not.toEqual(pins[0]);
    await bridge.handleCommand({ type: "auth_submit", code: "222222" });
    await auth;
    expect(statusUrls[1]).toContain("verify_code=111111");
    // 未得到明确结果（wait）前持续携带同一验证码
    expect(statusUrls[2]).toContain("verify_code=222222");
    expect(statusUrls[3]).toContain("verify_code=222222");
    expect(events.at(-1)).toMatchObject({ state: "expired", reason: "qr" });
    expect(String(events.at(-1)?.message)).toContain("二维码已过期");
  });

  it("enables Node built-in env proxy support only when a proxy is configured", () => {
    const calls: unknown[] = [];
    const fakeHttp = { setGlobalProxyFromEnv: (env: unknown) => calls.push(env) };
    expect(enableEnvProxy({}, fakeHttp)).toBe(false);
    expect(calls).toHaveLength(0);
    expect(enableEnvProxy({ HTTPS_PROXY: "http://127.0.0.1:7890" }, fakeHttp)).toBe(true);
    expect(calls).toHaveLength(1);
    expect(enableEnvProxy({ HTTPS_PROXY: "http://p", NODE_USE_ENV_PROXY: "1" }, fakeHttp)).toBe(
      true,
    );
    expect(calls).toHaveLength(1);
    expect(enableEnvProxy({ HTTP_PROXY: "http://p" }, {})).toBe(false);
  });
});
