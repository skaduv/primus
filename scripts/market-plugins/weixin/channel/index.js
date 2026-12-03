// 乾元微信渠道插件（iLink Bot API，仅支持文本 + 图片，token 明文保存在 PRIMUS_CHANNEL_DATA_DIR）。
// 零第三方依赖，直接由内置 Node.js 24 运行；通过 stdin/stdout JSONL 与薄壳 ChannelHost 通信。

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");

const DEFAULT_BASE_URL = "https://ilinkai.weixin.qq.com";
const DEFAULT_CDN_URL = "https://novac2c.cdn.weixin.qq.com/c2c";
const CHANNEL_VERSION = "1.0.0";
const MAX_TEXT_CHUNK = 2000;
const MAX_SEEN_IDS = 500;
const MAX_MEDIA_BYTES = 20 * 1024 * 1024;
const TYPING_TICKET_TTL_MS = 23 * 60 * 60 * 1000;
const TYPING_KEEPALIVE_MS = 5000;
const DEFAULT_POLL_TIMEOUT_MS = 35000;

function randomWechatUin() {
  const n = crypto.randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(n), "utf8").toString("base64");
}

/** 解码微信 CDN AES-128 密钥：支持 32 位 hex、base64(16 字节)、base64(32 位 hex)。 */
function decodeAesKey(mediaAesKey, imageHexKey) {
  if (typeof imageHexKey === "string" && /^[0-9a-fA-F]{32}$/.test(imageHexKey.trim())) {
    return Buffer.from(imageHexKey.trim(), "hex");
  }
  if (typeof mediaAesKey !== "string" || !mediaAesKey.trim()) return null;
  const raw = Buffer.from(mediaAesKey.trim(), "base64");
  if (raw.length === 16) return raw;
  if (raw.length === 32) {
    const ascii = raw.toString("ascii");
    if (/^[0-9a-fA-F]{32}$/.test(ascii)) return Buffer.from(ascii, "hex");
  }
  return null;
}

function encryptAesEcb(plaintext, key) {
  const cipher = crypto.createCipheriv("aes-128-ecb", key, null);
  return Buffer.concat([cipher.update(plaintext), cipher.final()]);
}

function decryptAesEcb(ciphertext, key) {
  const decipher = crypto.createDecipheriv("aes-128-ecb", key, null);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function sniffImageExt(buf) {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return ".png";
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return ".jpg";
  }
  if (buf.length >= 6 && buf.subarray(0, 6).toString("ascii").startsWith("GIF8")) {
    return ".gif";
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return ".webp";
  }
  return ".jpg";
}

/** 轻量清理 Markdown，保留清晰可读的微信纯文本。 */
function stripMarkdown(input) {
  if (typeof input !== "string") return "";
  return input
    .replace(/\r\n/g, "\n")
    .replace(/```[a-zA-Z0-9_-]*\n([\s\S]*?)```/g, (_, code) => code.trimEnd())
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, (_, alt) => (alt ? `[图片: ${alt}]` : ""))
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, "$1 ($2)")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/(^|\s)\*([^*\n]+)\*(?=\s|$)/g, "$1$2")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** 按保守 2000 字符上限切分回复，优先在段落与换行边界切开。 */
function chunkText(text, limit = MAX_TEXT_CHUNK) {
  const chars = Array.from(text);
  if (chars.length <= limit) return text ? [text] : [];
  const out = [];
  let start = 0;
  while (start < chars.length) {
    if (chars.length - start <= limit) {
      out.push(chars.slice(start).join(""));
      break;
    }
    const slice = chars.slice(start, start + limit).join("");
    let cut = slice.lastIndexOf("\n\n");
    if (cut < Math.floor(limit / 3)) cut = slice.lastIndexOf("\n");
    if (cut < Math.floor(limit / 3)) cut = slice.lastIndexOf(" ");
    if (cut < 1) {
      out.push(slice);
      start += limit;
    } else {
      const piece = slice.slice(0, cut).trimEnd();
      if (piece) out.push(piece);
      start += Array.from(slice.slice(0, cut)).length;
      while (start < chars.length && (chars[start] === "\n" || chars[start] === " ")) start++;
    }
  }
  return out.filter((s) => s.length > 0);
}

function maskAccount(accountId) {
  if (typeof accountId !== "string" || !accountId) return undefined;
  const at = accountId.indexOf("@");
  const head = at > 0 ? accountId.slice(0, at) : accountId;
  if (head.length <= 4) return head;
  return `${head.slice(0, 4)}…${head.slice(-2)}`;
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function normalizeBaseUrl(raw) {
  const value = typeof raw === "string" && raw.trim() ? raw.trim() : DEFAULT_BASE_URL;
  return value.replace(/\/+$/, "");
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

class WeixinBridge {
  constructor(options = {}) {
    this.dataDir = options.dataDir || process.env.PRIMUS_CHANNEL_DATA_DIR || process.cwd();
    this.fetchImpl = options.fetch || globalThis.fetch;
    this.emit = options.emit || ((obj) => process.stdout.write(`${JSON.stringify(obj)}\n`));
    this.cdnUrl = (options.cdnUrl || DEFAULT_CDN_URL).replace(/\/+$/, "");
    this.credsPath = path.join(this.dataDir, "credentials.json");
    this.statePath = path.join(this.dataDir, "state.json");
    this.mediaDir = path.join(this.dataDir, "media");

    this.creds = null;
    this.state = { getUpdatesBuf: "", contextTokens: {}, seenIds: [] };
    this.typingTickets = new Map();
    this.typingTimers = new Map();
    this.loopAbort = null;
    this.authAbort = null;
    this.stopping = false;
  }

  loadLocal() {
    const creds = readJsonSafe(this.credsPath);
    if (creds && typeof creds.token === "string" && creds.token) {
      this.creds = {
        token: creds.token,
        baseUrl: normalizeBaseUrl(creds.baseUrl),
        accountId: creds.accountId || "",
        userId: creds.userId || "",
        savedAt: creds.savedAt || "",
      };
    } else {
      this.creds = null;
    }
    const saved = readJsonSafe(this.statePath);
    if (saved && typeof saved === "object") {
      this.state = {
        getUpdatesBuf: typeof saved.getUpdatesBuf === "string" ? saved.getUpdatesBuf : "",
        contextTokens:
          saved.contextTokens && typeof saved.contextTokens === "object" ? saved.contextTokens : {},
        seenIds: Array.isArray(saved.seenIds) ? saved.seenIds.slice(-MAX_SEEN_IDS) : [],
      };
    } else {
      this.state = { getUpdatesBuf: "", contextTokens: {}, seenIds: [] };
    }
  }

  saveCreds(creds) {
    this.creds = creds;
    writeJsonAtomic(this.credsPath, creds);
  }

  saveState() {
    writeJsonAtomic(this.statePath, {
      getUpdatesBuf: this.state.getUpdatesBuf,
      contextTokens: this.state.contextTokens,
      seenIds: this.state.seenIds.slice(-MAX_SEEN_IDS),
    });
  }

  clearLocal() {
    this.creds = null;
    this.state = { getUpdatesBuf: "", contextTokens: {}, seenIds: [] };
    this.typingTickets.clear();
    for (const file of [this.credsPath, this.statePath]) {
      try {
        fs.unlinkSync(file);
      } catch {}
    }
  }

  emitStatus(state, extra = {}) {
    this.emit({ type: "status", state, ...extra });
  }

  async apiPost(endpoint, body, timeoutMs = 15000, signal) {
    if (!this.creds?.token) throw new Error("未登录");
    const url = `${normalizeBaseUrl(this.creds.baseUrl)}${endpoint}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onOuterAbort = () => controller.abort();
    signal?.addEventListener("abort", onOuterAbort, { once: true });
    try {
      // Node 24 undici 禁止手动设 Content-Length，交由 fetch 自动计算
      const res = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          AuthorizationType: "ilink_bot_token",
          Authorization: `Bearer ${this.creds.token}`,
          "X-WECHAT-UIN": randomWechatUin(),
        },
        body: JSON.stringify({
          ...body,
          base_info: { channel_version: CHANNEL_VERSION },
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const text = await res.text();
      if (!text.trim()) return {};
      return JSON.parse(text);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onOuterAbort);
    }
  }

  async startWithSaved() {
    this.loadLocal();
    if (!this.creds?.token) {
      this.emitStatus("disconnected");
      return;
    }
    this.emitStatus("connected", { account: maskAccount(this.creds.accountId) });
    void this.runPollLoop();
  }

  async startAuth() {
    this.stopLoops();
    const abort = new AbortController();
    this.authAbort = abort;
    const base = DEFAULT_BASE_URL;
    this.emitStatus("connecting");
    try {
      const qrRes = await this.fetchImpl(`${base}/ilink/bot/get_bot_qrcode?bot_type=3`, {
        method: "GET",
        signal: abort.signal,
      });
      if (!qrRes.ok) throw new Error(`获取二维码失败（HTTP ${qrRes.status}）`);
      const qr = await qrRes.json();
      if (!qr?.qrcode || !qr?.qrcode_img_content) {
        throw new Error("微信未返回有效二维码");
      }
      this.emitStatus("qr", { qrUrl: qr.qrcode_img_content });

      while (!abort.signal.aborted && !this.stopping) {
        let statusData = { status: "wait" };
        const pollCtrl = new AbortController();
        const timer = setTimeout(() => pollCtrl.abort(), DEFAULT_POLL_TIMEOUT_MS);
        const onOuter = () => pollCtrl.abort();
        abort.signal.addEventListener("abort", onOuter, { once: true });
        try {
          const stRes = await this.fetchImpl(
            `${base}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qr.qrcode)}`,
            {
              method: "GET",
              headers: { "iLink-App-ClientVersion": "1" },
              signal: pollCtrl.signal,
            },
          );
          if (stRes.ok) {
            statusData = await stRes.json();
          }
        } catch (err) {
          if (abort.signal.aborted) break;
          if (err?.name !== "AbortError") {
            await sleep(2000, abort.signal);
            continue;
          }
        } finally {
          clearTimeout(timer);
          abort.signal.removeEventListener("abort", onOuter);
        }

        const st = statusData?.status;
        if (st === "scaned" || st === "scanned") {
          this.emitStatus("scanned");
          await sleep(1000, abort.signal);
        } else if (st === "confirmed") {
          if (!statusData.bot_token) {
            throw new Error("确认成功但未返回 bot_token");
          }
          // 重登清空旧游标与上下文，避免残留状态干扰新会话
          this.clearLocal();
          this.saveCreds({
            token: statusData.bot_token,
            baseUrl: normalizeBaseUrl(statusData.baseurl),
            accountId: statusData.ilink_bot_id || "",
            userId: statusData.ilink_user_id || "",
            savedAt: new Date().toISOString(),
          });
          this.emitStatus("connected", { account: maskAccount(this.creds.accountId) });
          void this.runPollLoop();
          return;
        } else if (st === "expired") {
          this.emitStatus("expired");
          return;
        } else {
          await sleep(1000, abort.signal);
        }
      }
    } catch (err) {
      if (!abort.signal.aborted && !this.stopping) {
        this.emitStatus("error", { message: err?.message || "微信连接失败" });
      }
    }
  }

  async runPollLoop() {
    if (this.loopAbort) this.loopAbort.abort();
    const abort = new AbortController();
    this.loopAbort = abort;
    let consecutiveErrors = 0;
    let pollTimeout = DEFAULT_POLL_TIMEOUT_MS;

    while (!abort.signal.aborted && !this.stopping && this.creds?.token) {
      try {
        const res = await this.apiPost(
          "/ilink/bot/getupdates",
          { get_updates_buf: this.state.getUpdatesBuf || "" },
          pollTimeout + 5000,
          abort.signal,
        );
        if (res?.ret === -14 || res?.errcode === -14) {
          this.clearLocal();
          this.emitStatus("expired");
          return;
        }
        if ((res?.ret !== undefined && res.ret !== 0) || (res?.errcode && res.errcode !== 0)) {
          throw new Error(res?.errmsg || `错误码 ${res?.errcode ?? res?.ret}`);
        }
        consecutiveErrors = 0;
        if (typeof res?.longpolling_timeout_ms === "number" && res.longpolling_timeout_ms >= 5000) {
          pollTimeout = Math.min(res.longpolling_timeout_ms, 60000);
        }
        let stateDirty = false;
        if (typeof res?.get_updates_buf === "string" && res.get_updates_buf) {
          this.state.getUpdatesBuf = res.get_updates_buf;
          stateDirty = true;
        }
        const msgs = Array.isArray(res?.msgs) ? res.msgs : [];
        for (const msg of msgs) {
          const changed = await this.processInbound(msg, abort.signal);
          if (changed) stateDirty = true;
        }
        if (stateDirty) this.saveState();
      } catch (err) {
        if (abort.signal.aborted || this.stopping) break;
        if (err?.name === "AbortError") continue;
        consecutiveErrors++;
        const delay = consecutiveErrors >= 3 ? 30000 : 2000;
        await sleep(delay, abort.signal);
      }
    }
  }

  async processInbound(msg, signal) {
    if (msg?.message_type !== 1) return false;
    const sender = typeof msg.from_user_id === "string" ? msg.from_user_id : "";
    if (!sender) return false;
    // 只放行扫码绑定本人，防止陌生人操作本机乾元
    if (this.creds?.userId && sender !== this.creds.userId) return false;

    const msgId = msg.message_id !== undefined ? String(msg.message_id) : "";
    if (msgId && this.state.seenIds.includes(msgId)) return false;
    if (msgId) {
      this.state.seenIds.push(msgId);
      if (this.state.seenIds.length > MAX_SEEN_IDS) {
        this.state.seenIds = this.state.seenIds.slice(-MAX_SEEN_IDS);
      }
    }
    if (typeof msg.context_token === "string" && msg.context_token) {
      this.state.contextTokens[sender] = msg.context_token;
    }

    const items = Array.isArray(msg.item_list) ? msg.item_list : [];
    const texts = [];
    const images = [];
    let hasUnsupported = false;

    for (const item of items) {
      if (item?.type === 1 && typeof item.text_item?.text === "string") {
        const t = item.text_item.text.trim();
        if (t) texts.push(t);
      } else if (item?.type === 2 && item.image_item) {
        const saved = await this.downloadImage(item.image_item, signal);
        if (saved) images.push(saved);
      } else if (item?.type) {
        hasUnsupported = true;
      }
    }

    if (texts.length === 0 && images.length === 0) {
      if (hasUnsupported) {
        await this.sendReply(sender, "暂只支持文字和图片消息。", []);
      }
      return true;
    }

    this.emit({
      type: "inbound",
      conversationId: sender,
      text: texts.join("\n"),
      images,
    });
    return true;
  }

  async downloadImage(imageItem, signal) {
    const param = imageItem?.media?.encrypt_query_param;
    if (typeof param !== "string" || !param) return null;
    const url = `${this.cdnUrl}/download?encrypted_query_param=${encodeURIComponent(param)}`;
    try {
      const res = await this.fetchImpl(url, { method: "GET", signal });
      if (!res.ok) return null;
      const arr = await res.arrayBuffer();
      if (arr.byteLength === 0 || arr.byteLength > MAX_MEDIA_BYTES) return null;
      let buf = Buffer.from(arr);
      const key = decodeAesKey(imageItem?.media?.aes_key, imageItem?.aeskey);
      if (key) {
        buf = decryptAesEcb(buf, key);
      }
      fs.mkdirSync(this.mediaDir, { recursive: true });
      const ext = sniffImageExt(buf);
      const outPath = path.join(this.mediaDir, `${crypto.randomUUID()}${ext}`);
      fs.writeFileSync(outPath, buf);
      return outPath;
    } catch {
      return null;
    }
  }

  async getTypingTicket(userId) {
    const cached = this.typingTickets.get(userId);
    if (cached && cached.expiresAt > Date.now()) return cached.ticket;
    const contextToken = this.state.contextTokens[userId];
    try {
      const res = await this.apiPost("/ilink/bot/getconfig", {
        ilink_user_id: userId,
        ...(contextToken ? { context_token: contextToken } : {}),
      });
      if (res?.ret === 0 && typeof res.typing_ticket === "string" && res.typing_ticket) {
        this.typingTickets.set(userId, {
          ticket: res.typing_ticket,
          expiresAt: Date.now() + TYPING_TICKET_TTL_MS,
        });
        return res.typing_ticket;
      }
    } catch {}
    return null;
  }

  async setTyping(userId, active) {
    const existing = this.typingTimers.get(userId);
    if (existing) {
      clearInterval(existing);
      this.typingTimers.delete(userId);
    }
    if (!this.creds?.token || !userId) return;
    const ticket = await this.getTypingTicket(userId);
    if (!ticket) return;
    const send = async (status) => {
      try {
        await this.apiPost("/ilink/bot/sendtyping", {
          ilink_user_id: userId,
          typing_ticket: ticket,
          status,
        });
      } catch {}
    };
    if (active) {
      await send(1);
      const timer = setInterval(() => {
        void send(1);
      }, TYPING_KEEPALIVE_MS);
      this.typingTimers.set(userId, timer);
    } else {
      await send(2);
    }
  }

  async sendReply(userId, text, images = []) {
    if (!this.creds?.token || !userId) return;
    const contextToken = this.state.contextTokens[userId];
    if (!contextToken) return;

    const clean = stripMarkdown(text || "");
    for (const chunk of chunkText(clean)) {
      await this.apiPost("/ilink/bot/sendmessage", {
        msg: {
          from_user_id: "",
          to_user_id: userId,
          client_id: `primus:${Date.now()}-${crypto.randomBytes(4).toString("hex")}`,
          message_type: 2,
          message_state: 2,
          context_token: contextToken,
          item_list: [{ type: 1, text_item: { text: chunk } }],
        },
      });
    }

    for (const imagePath of Array.isArray(images) ? images : []) {
      if (typeof imagePath === "string" && imagePath) {
        await this.sendImage(userId, contextToken, imagePath);
      }
    }
  }

  async sendImage(userId, contextToken, imagePath) {
    let raw;
    try {
      const st = fs.statSync(imagePath);
      if (!st.isFile() || st.size === 0 || st.size > MAX_MEDIA_BYTES) return;
      raw = fs.readFileSync(imagePath);
    } catch {
      return;
    }
    const aesKey = crypto.randomBytes(16);
    const aesKeyHex = aesKey.toString("hex");
    const encrypted = encryptAesEcb(raw, aesKey);
    const filekey = crypto.randomBytes(16).toString("hex");
    const rawfilemd5 = crypto.createHash("md5").update(raw).digest("hex");

    const upRes = await this.apiPost("/ilink/bot/getuploadurl", {
      filekey,
      media_type: 1,
      to_user_id: userId,
      rawsize: raw.length,
      rawfilemd5,
      filesize: encrypted.length,
      no_need_thumb: true,
      aeskey: aesKeyHex,
    });
    const uploadParam = upRes?.upload_param;
    if (typeof uploadParam !== "string" || !uploadParam) return;

    const cdnUrl = `${this.cdnUrl}/upload?encrypted_query_param=${encodeURIComponent(uploadParam)}&filekey=${encodeURIComponent(filekey)}`;
    const cdnRes = await this.fetchImpl(cdnUrl, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: encrypted,
    });
    if (!cdnRes.ok) return;
    const encryptedParam = cdnRes.headers.get("x-encrypted-param");
    if (!encryptedParam) return;

    await this.apiPost("/ilink/bot/sendmessage", {
      msg: {
        from_user_id: "",
        to_user_id: userId,
        client_id: `primus:${Date.now()}-${crypto.randomBytes(4).toString("hex")}`,
        message_type: 2,
        message_state: 2,
        context_token: contextToken,
        item_list: [
          {
            type: 2,
            image_item: {
              media: {
                encrypt_query_param: encryptedParam,
                aes_key: Buffer.from(aesKeyHex, "utf8").toString("base64"),
                encrypt_type: 1,
              },
              mid_size: encrypted.length,
            },
          },
        ],
      },
    });
  }

  stopLoops() {
    if (this.authAbort) {
      this.authAbort.abort();
      this.authAbort = null;
    }
    if (this.loopAbort) {
      this.loopAbort.abort();
      this.loopAbort = null;
    }
    for (const timer of this.typingTimers.values()) clearInterval(timer);
    this.typingTimers.clear();
  }

  async handleCommand(cmd) {
    if (!cmd || typeof cmd.type !== "string") return;
    switch (cmd.type) {
      case "start":
        await this.startWithSaved();
        break;
      case "auth_start":
        void this.startAuth();
        break;
      case "typing":
        await this.setTyping(cmd.conversationId, cmd.active === true);
        break;
      case "send_reply":
        try {
          await this.sendReply(cmd.conversationId, cmd.text, cmd.images);
        } catch (err) {
          process.stderr.write(`[weixin] send_reply 失败：${err?.message || err}\n`);
        }
        break;
      case "logout":
        this.stopping = true;
        this.stopLoops();
        this.clearLocal();
        this.emitStatus("disconnected");
        break;
      case "stop":
        this.stopping = true;
        this.stopLoops();
        break;
      default:
        break;
    }
  }
}

function runCli() {
  const bridge = new WeixinBridge();
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Number.POSITIVE_INFINITY,
  });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const cmd = JSON.parse(trimmed);
      void bridge.handleCommand(cmd);
    } catch {}
  });
  rl.on("close", () => {
    bridge.stopping = true;
    bridge.stopLoops();
    process.exit(0);
  });
}

if (require.main === module) {
  runCli();
}

module.exports = {
  WeixinBridge,
  chunkText,
  decodeAesKey,
  decryptAesEcb,
  encryptAesEcb,
  maskAccount,
  sniffImageExt,
  stripMarkdown,
};
