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
const CDN_TIMEOUT_MS = 30000;
const TYPING_TICKET_TTL_MS = 23 * 60 * 60 * 1000;
const TYPING_KEEPALIVE_MS = 5000;
const DEFAULT_POLL_TIMEOUT_MS = 35000;
const ALLOWED_WEIXIN_HOST_RE = /(?:^|\.)weixin\.qq\.com$/i;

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
  if (!buf || buf.length < 3) return null;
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
  return null;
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

function parseValidBaseUrl(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (!parsed.hostname || parsed.username || parsed.password) return null;
  if (parsed.search || parsed.hash) return null;
  if (!ALLOWED_WEIXIN_HOST_RE.test(parsed.hostname)) return null;
  const pathname = parsed.pathname.replace(/\/+$/, "");
  if (pathname.split("/").includes("..")) return null;
  return `${parsed.origin}${pathname}`;
}

function normalizeBaseUrl(raw) {
  return parseValidBaseUrl(raw) || DEFAULT_BASE_URL;
}

function assertSendOk(res) {
  if (!res || typeof res !== "object") return;
  if (res.ret !== undefined && res.ret !== 0) {
    throw new Error(res.errmsg || `发送消息失败（错误码 ${res.ret}）`);
  }
  if (res.errcode !== undefined && res.errcode !== 0) {
    throw new Error(res.errmsg || `发送消息失败（错误码 ${res.errcode}）`);
  }
}

function createTimeoutController(timeoutMs, parentSignal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("请求超时")), timeoutMs);
  const onParentAbort = () => controller.abort(parentSignal.reason);
  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
  }
  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timer);
      parentSignal?.removeEventListener("abort", onParentAbort);
    },
  };
}

function isInsideDir(rootDir, targetPath) {
  try {
    const realRoot = fs.realpathSync(rootDir);
    const realTarget = fs.realpathSync(targetPath);
    const norm = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
    const rel = path.relative(norm(realRoot), norm(realTarget));
    return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
  } catch {
    return false;
  }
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
    this.imagesDir = options.imagesDir || path.resolve(this.dataDir, "..", "..", "..", "images");
    this.qrPollIntervalMs = options.qrPollIntervalMs ?? 1000;
    this.cdnTimeoutMs = options.cdnTimeoutMs ?? CDN_TIMEOUT_MS;
    this.maxMediaBytes = options.maxMediaBytes ?? MAX_MEDIA_BYTES;

    this.creds = null;
    this.state = { getUpdatesBuf: "", contextTokens: {}, seenIds: [] };
    this.typingTickets = new Map();
    this.typingTimers = new Map();
    this.typingSeq = new Map();
    this.loopAbort = null;
    this.authAbort = null;
    this.pendingVerifyCode = null;
    this.verifyCodeWaiter = null;
    this.stopping = false;
  }

  loadLocal() {
    const creds = readJsonSafe(this.credsPath);
    const token = typeof creds?.token === "string" ? creds.token.trim() : "";
    const userId = typeof creds?.userId === "string" ? creds.userId.trim() : "";
    if (token && userId) {
      this.creds = {
        token,
        baseUrl: normalizeBaseUrl(creds.baseUrl),
        accountId: typeof creds.accountId === "string" ? creds.accountId : "",
        userId,
        savedAt: typeof creds.savedAt === "string" ? creds.savedAt : "",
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
    let deleteErr = null;
    for (const file of [this.credsPath, this.statePath]) {
      try {
        fs.unlinkSync(file);
      } catch (err) {
        if (err?.code !== "ENOENT" && !deleteErr) {
          deleteErr = err;
        }
      }
    }
    if (deleteErr) throw deleteErr;
    this.creds = null;
    this.state = { getUpdatesBuf: "", contextTokens: {}, seenIds: [] };
    this.typingTickets.clear();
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
    this.stopping = false;
    this.loadLocal();
    if (!this.creds?.token || !this.creds?.userId) {
      this.emitStatus("disconnected");
      return;
    }
    this.emitStatus("connected", { account: maskAccount(this.creds.accountId) });
    void this.runPollLoop();
  }

  waitForVerifyCode(signal) {
    if (this.pendingVerifyCode || signal?.aborted || this.stopping) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        if (this.verifyCodeWaiter === finish) this.verifyCodeWaiter = null;
        signal?.removeEventListener("abort", finish);
        resolve();
      };
      this.verifyCodeWaiter = finish;
      signal?.addEventListener("abort", finish, { once: true });
    });
  }

  async startAuth() {
    this.stopping = false;
    this.stopLoops();
    const abort = new AbortController();
    this.authAbort = abort;
    const base = DEFAULT_BASE_URL;
    let pollBase = base;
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
          let statusUrl = `${pollBase}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qr.qrcode)}`;
          if (this.pendingVerifyCode) {
            statusUrl += `&verify_code=${encodeURIComponent(this.pendingVerifyCode)}`;
            this.pendingVerifyCode = null;
          }
          const stRes = await this.fetchImpl(statusUrl, {
            method: "GET",
            headers: { "iLink-App-ClientVersion": "1" },
            signal: pollCtrl.signal,
          });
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
          await sleep(this.qrPollIntervalMs, abort.signal);
        } else if (st === "scaned_but_redirect") {
          this.emitStatus("scanned");
          if (typeof statusData.redirect_host === "string" && statusData.redirect_host.trim()) {
            const nextBase = parseValidBaseUrl(statusData.redirect_host);
            if (!nextBase) {
              throw new Error("微信返回了无效的重定向地址");
            }
            pollBase = nextBase;
          }
        } else if (st === "need_verifycode") {
          this.emitStatus("need_pin");
          await this.waitForVerifyCode(abort.signal);
        } else if (st === "confirmed") {
          const token = typeof statusData.bot_token === "string" ? statusData.bot_token.trim() : "";
          const userId =
            typeof statusData.ilink_user_id === "string" ? statusData.ilink_user_id.trim() : "";
          if (!token) {
            throw new Error("确认成功但未返回 bot_token");
          }
          if (!userId) {
            throw new Error("确认成功但未返回 ilink_user_id");
          }
          // 重登清空旧游标与上下文，避免残留状态干扰新会话
          this.clearLocal();
          this.saveCreds({
            token,
            baseUrl: normalizeBaseUrl(statusData.baseurl),
            accountId: typeof statusData.ilink_bot_id === "string" ? statusData.ilink_bot_id : "",
            userId,
            savedAt: new Date().toISOString(),
          });
          this.emitStatus("connected", { account: maskAccount(this.creds.accountId) });
          void this.runPollLoop();
          return;
        } else if (st === "expired") {
          this.emitStatus("expired");
          return;
        } else {
          await sleep(this.qrPollIntervalMs, abort.signal);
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
    const isPollActive = () =>
      !abort.signal.aborted &&
      !this.stopping &&
      this.loopAbort === abort &&
      Boolean(this.creds?.token) &&
      Boolean(this.creds?.userId);

    while (isPollActive()) {
      try {
        const res = await this.apiPost(
          "/ilink/bot/getupdates",
          { get_updates_buf: this.state.getUpdatesBuf || "" },
          pollTimeout + 5000,
          abort.signal,
        );
        if (!isPollActive()) return;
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
        const nextBuf =
          typeof res?.get_updates_buf === "string" && res.get_updates_buf
            ? res.get_updates_buf
            : null;
        const msgs = Array.isArray(res?.msgs) ? res.msgs : [];
        for (const msg of msgs) {
          if (!isPollActive()) return;
          const changed = await this.processInbound(msg, abort.signal, isPollActive);
          if (!isPollActive()) return;
          if (changed) stateDirty = true;
        }
        if (!isPollActive()) return;
        if (nextBuf) {
          this.state.getUpdatesBuf = nextBuf;
          stateDirty = true;
        }
        if (stateDirty) this.saveState();
      } catch (err) {
        if (!isPollActive()) break;
        if (err?.name === "AbortError") continue;
        consecutiveErrors++;
        const delay = consecutiveErrors >= 3 ? 30000 : 2000;
        await sleep(delay, abort.signal);
      }
    }
  }

  async processInbound(msg, signal, isActive) {
    if (msg?.message_type !== 1) return false;
    const sender = typeof msg.from_user_id === "string" ? msg.from_user_id : "";
    if (!sender) return false;
    // 只放行扫码绑定本人，缺少 userId 或不匹配一律拒绝
    if (!this.creds?.userId || sender !== this.creds.userId) return false;

    const stillValid = () =>
      !signal?.aborted &&
      !this.stopping &&
      Boolean(this.creds?.userId) &&
      sender === this.creds.userId &&
      (!isActive || isActive());

    const msgId = msg.message_id !== undefined ? String(msg.message_id) : "";
    if (msgId && this.state.seenIds.includes(msgId)) return false;

    const items = Array.isArray(msg.item_list) ? msg.item_list : [];
    const texts = [];
    const images = [];
    let hasUnsupported = false;

    for (const item of items) {
      if (!stillValid()) return false;
      if (item?.type === 1 && typeof item.text_item?.text === "string") {
        const t = item.text_item.text.trim();
        if (t) texts.push(t);
      } else if (item?.type === 2 && item.image_item) {
        const saved = await this.downloadImage(item.image_item, signal);
        if (!stillValid()) return false;
        if (saved) images.push(saved);
      } else if (item?.type) {
        hasUnsupported = true;
      }
    }

    if (!stillValid()) return false;

    if (msgId) {
      this.state.seenIds.push(msgId);
      if (this.state.seenIds.length > MAX_SEEN_IDS) {
        this.state.seenIds = this.state.seenIds.slice(-MAX_SEEN_IDS);
      }
    }
    if (typeof msg.context_token === "string" && msg.context_token) {
      this.state.contextTokens[sender] = msg.context_token;
    }

    if (texts.length === 0 && images.length === 0) {
      if (hasUnsupported) {
        try {
          await this.sendReply(sender, "暂只支持文字和图片消息。", []);
        } catch (err) {
          process.stderr.write(`[weixin] 发送不支持消息提示失败：${err?.message || err}\n`);
        }
      }
      return stillValid();
    }

    if (!stillValid()) return false;
    this.emit({
      type: "inbound",
      conversationId: sender,
      text: texts.join("\n"),
      images,
    });
    return true;
  }

  async readLimitedBody(res, maxBytes, signal) {
    const contentLength = Number(res.headers?.get?.("content-length"));
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      await res.body?.cancel?.().catch(() => {});
      return null;
    }
    if (res.body && typeof res.body.getReader === "function") {
      const reader = res.body.getReader();
      const onAbort = () => {
        void reader.cancel().catch(() => {});
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const chunks = [];
      let total = 0;
      try {
        while (true) {
          if (signal?.aborted) {
            await reader.cancel().catch(() => {});
            return null;
          }
          const { done, value } = await reader.read();
          if (signal?.aborted) {
            await reader.cancel().catch(() => {});
            return null;
          }
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            return null;
          }
          chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
        }
      } finally {
        signal?.removeEventListener("abort", onAbort);
        reader.releaseLock();
      }
      if (total === 0) return null;
      return Buffer.concat(chunks, total);
    }
    const arr = await res.arrayBuffer();
    if (signal?.aborted || arr.byteLength === 0 || arr.byteLength > maxBytes) return null;
    return Buffer.from(arr);
  }

  async downloadImage(imageItem, signal) {
    const param = imageItem?.media?.encrypt_query_param;
    if (typeof param !== "string" || !param) return null;
    const url = `${this.cdnUrl}/download?encrypted_query_param=${encodeURIComponent(param)}`;
    const dlTimeout = createTimeoutController(this.cdnTimeoutMs, signal);
    try {
      const res = await this.fetchImpl(url, { method: "GET", signal: dlTimeout.signal });
      if (!res.ok) {
        await res.body?.cancel?.().catch(() => {});
        return null;
      }
      let buf = await this.readLimitedBody(res, this.maxMediaBytes, dlTimeout.signal);
      if (!buf) return null;
      const key = decodeAesKey(imageItem?.media?.aes_key, imageItem?.aeskey);
      if (key) {
        buf = decryptAesEcb(buf, key);
      }
      const ext = sniffImageExt(buf);
      if (!ext) return null;
      fs.mkdirSync(this.mediaDir, { recursive: true });
      const outPath = path.join(this.mediaDir, `${crypto.randomUUID()}${ext}`);
      fs.writeFileSync(outPath, buf);
      return outPath;
    } catch {
      return null;
    } finally {
      dlTimeout.cleanup();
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
    if (!userId) return;
    const seq = (this.typingSeq.get(userId) || 0) + 1;
    this.typingSeq.set(userId, seq);

    const existing = this.typingTimers.get(userId);
    if (existing) {
      clearInterval(existing);
      this.typingTimers.delete(userId);
    }
    if (!this.creds?.token) return;
    const ticket = await this.getTypingTicket(userId);
    if (!ticket || this.typingSeq.get(userId) !== seq || this.stopping) return;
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
      if (this.typingSeq.get(userId) !== seq || this.stopping || !this.creds?.token) return;
      const timer = setInterval(() => {
        if (this.typingSeq.get(userId) !== seq || this.stopping || !this.creds?.token) {
          clearInterval(timer);
          if (this.typingTimers.get(userId) === timer) this.typingTimers.delete(userId);
          return;
        }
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
      const res = await this.apiPost("/ilink/bot/sendmessage", {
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
      assertSendOk(res);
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
      const st = fs.lstatSync(imagePath);
      if (st.isSymbolicLink() || !st.isFile() || st.size === 0 || st.size > this.maxMediaBytes) {
        return;
      }
      const inAllowed =
        isInsideDir(this.imagesDir, imagePath) || isInsideDir(this.dataDir, imagePath);
      if (!inAllowed) return;
      raw = fs.readFileSync(imagePath);
      if (!sniffImageExt(raw)) return;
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
    const uploadTimeout = createTimeoutController(this.cdnTimeoutMs);
    let encryptedParam = null;
    try {
      const cdnRes = await this.fetchImpl(cdnUrl, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: encrypted,
        signal: uploadTimeout.signal,
      });
      if (!cdnRes.ok) {
        await cdnRes.body?.cancel?.().catch(() => {});
        return;
      }
      encryptedParam = cdnRes.headers.get("x-encrypted-param");
      await cdnRes.arrayBuffer().catch(() => {});
    } finally {
      uploadTimeout.cleanup();
    }
    if (!encryptedParam) return;

    const sendRes = await this.apiPost("/ilink/bot/sendmessage", {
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
    assertSendOk(sendRes);
  }

  stopLoops() {
    if (this.authAbort) {
      this.authAbort.abort();
      this.authAbort = null;
    }
    if (this.verifyCodeWaiter) {
      const wake = this.verifyCodeWaiter;
      this.verifyCodeWaiter = null;
      wake();
    }
    this.pendingVerifyCode = null;
    if (this.loopAbort) {
      this.loopAbort.abort();
      this.loopAbort = null;
    }
    for (const timer of this.typingTimers.values()) clearInterval(timer);
    this.typingTimers.clear();
    for (const [uid, seq] of this.typingSeq.entries()) {
      this.typingSeq.set(uid, seq + 1);
    }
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
      case "auth_submit": {
        const code = typeof cmd.code === "string" ? cmd.code.trim() : "";
        if (code) {
          this.pendingVerifyCode = code;
          if (this.verifyCodeWaiter) {
            const wake = this.verifyCodeWaiter;
            this.verifyCodeWaiter = null;
            wake();
          }
        }
        break;
      }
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
        try {
          this.clearLocal();
        } catch (err) {
          this.stopping = false;
          this.emitStatus("error", { message: err?.message || "清理本地凭据失败" });
          throw err;
        }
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
      void bridge.handleCommand(cmd).catch((err) => {
        process.stderr.write(`[weixin] 命令处理失败：${err?.message || err}\n`);
      });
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
  parseValidBaseUrl,
  sniffImageExt,
  stripMarkdown,
};
