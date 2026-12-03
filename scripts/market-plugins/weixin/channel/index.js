// 乾元微信渠道插件（iLink Bot API，仅支持文本 + 图片，token 明文保存在 PRIMUS_CHANNEL_DATA_DIR）。
// 零第三方依赖，直接由内置 Node.js 24 运行；通过 stdin/stdout JSONL 与薄壳 ChannelHost 通信。

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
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
const POLL_FAILURE_THRESHOLD = 3;
const NOTIFY_STOP_TIMEOUT_MS = 3000;

// 状态提示文案（与前端 strings.ts 中 channelQrExpired / channelSessionExpired 等保持一致）
const MSG_RECONNECTING = "正在连接微信…";
const MSG_QR_EXPIRED = "二维码已过期，请刷新二维码";
const MSG_VERIFY_BLOCKED = "验证码错误次数过多，请刷新二维码后重试";
const MSG_SESSION_EXPIRED = "微信登录已失效，请重新扫码连接";
const MSG_IMAGE_FAILED = "图片接收失败，请重新发送。";

function emptyState() {
  return { getUpdatesBuf: "", contextTokens: {}, seenIds: [] };
}

/** 合并去重记录：保留磁盘顺序，追加仅存在于内存中的 ID，只保留最近 MAX_SEEN_IDS 条。 */
function mergeSeenIds(diskIds, memIds) {
  const out = [];
  const seen = new Set();
  for (const list of [diskIds, memIds]) {
    if (!Array.isArray(list)) continue;
    for (const id of list) {
      if (typeof id !== "string" || !id || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
  }
  return out.slice(-MAX_SEEN_IDS);
}

function removeFileQuiet(filePath) {
  try {
    fs.unlinkSync(filePath);
  } catch (err) {
    if (err?.code !== "ENOENT") {
      process.stderr.write(`[weixin] 清理临时文件失败：${err?.message || err}\n`);
    }
  }
}

/**
 * Node 原生 fetch 默认不读取 HTTPS_PROXY / HTTP_PROXY。宿主未设置 NODE_USE_ENV_PROXY 时，
 * 若运行时提供 http.setGlobalProxyFromEnv（Node ≥ 24.14），在启动时按环境变量启用内置代理。
 * 返回是否启用（仅供测试与诊断）。
 */
function enableEnvProxy(env = process.env, httpMod = http) {
  const hasProxy = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"].some(
    (k) => typeof env[k] === "string" && env[k].trim(),
  );
  if (!hasProxy) return false;
  if (env.NODE_USE_ENV_PROXY === "1") return true;
  if (typeof httpMod?.setGlobalProxyFromEnv !== "function") return false;
  try {
    httpMod.setGlobalProxyFromEnv(env);
    return true;
  } catch (err) {
    process.stderr.write(`[weixin] 启用系统代理失败：${err?.message || err}\n`);
    return false;
  }
}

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
    this.pollRetryDelayMs = options.pollRetryDelayMs ?? 2000;
    this.pollBackoffMs = options.pollBackoffMs ?? 30000;

    this.creds = null;
    this.state = emptyState();
    // 出站命令（send_reply / typing / logout 及插件自身提示回复）按序串行执行
    this.outboundChain = Promise.resolve();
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
    // 与内存状态合并而非覆盖：批处理中途 stop/start 时，内存里刚投递的去重记录不能丢
    const mem = this.state || emptyState();
    const saved = readJsonSafe(this.statePath);
    const disk = saved && typeof saved === "object" ? saved : {};
    const diskTokens =
      disk.contextTokens && typeof disk.contextTokens === "object" ? disk.contextTokens : {};
    const memTokens =
      mem.contextTokens && typeof mem.contextTokens === "object" ? mem.contextTokens : {};
    this.state = {
      getUpdatesBuf:
        typeof disk.getUpdatesBuf === "string" && disk.getUpdatesBuf
          ? disk.getUpdatesBuf
          : typeof mem.getUpdatesBuf === "string"
            ? mem.getUpdatesBuf
            : "",
      contextTokens: { ...diskTokens, ...memTokens },
      seenIds: mergeSeenIds(disk.seenIds, mem.seenIds),
    };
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

  /** 保存状态失败只记日志，不中断轮询（内存去重仍然生效）。 */
  persistState() {
    try {
      this.saveState();
      return true;
    } catch (err) {
      process.stderr.write(`[weixin] 保存状态失败：${err?.message || err}\n`);
      return false;
    }
  }

  /** 每条入站消息投递后立即记录去重并落盘，避免批处理中途停止或被杀时重复投递。 */
  markSeen(msgId) {
    if (msgId && !this.state.seenIds.includes(msgId)) {
      this.state.seenIds.push(msgId);
      if (this.state.seenIds.length > MAX_SEEN_IDS) {
        this.state.seenIds = this.state.seenIds.slice(-MAX_SEEN_IDS);
      }
    }
    this.persistState();
  }

  enqueueOutbound(task) {
    const run = this.outboundChain.then(() => task());
    this.outboundChain = run.catch(() => {});
    return run;
  }

  /** 插件自身的提示回复：进入出站队列，不阻塞轮询，失败只记日志。 */
  queueNotice(userId, text) {
    void this.enqueueOutbound(() => this.sendReply(userId, text, [])).catch((err) => {
      process.stderr.write(`[weixin] 发送提示失败：${err?.message || err}\n`);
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
    // 清理残留的入站临时图片；失败只记日志（不含敏感凭据）
    try {
      fs.rmSync(this.mediaDir, { recursive: true, force: true });
    } catch (err) {
      process.stderr.write(`[weixin] 清理临时图片目录失败：${err?.message || err}\n`);
    }
    if (deleteErr) throw deleteErr;
    this.creds = null;
    this.state = emptyState();
    this.typingTickets.clear();
  }

  /** 会话失效（-14 / HTTP 401 / 403）：先置空内存凭据并上报，再删本地文件，删除失败只记日志。 */
  expireSession() {
    this.creds = null;
    this.state = emptyState();
    this.typingTickets.clear();
    this.emitStatus("expired", { reason: "session", message: MSG_SESSION_EXPIRED });
    try {
      this.clearLocal();
    } catch (err) {
      process.stderr.write(`[weixin] 会话失效后清理本地凭据失败：${err?.message || err}\n`);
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
        await res.body?.cancel?.().catch(() => {});
        const err = new Error(`HTTP ${res.status}`);
        err.status = res.status;
        throw err;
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
    // 首次长轮询成功后才上报 connected
    this.emitStatus("connecting", {
      account: maskAccount(this.creds.accountId),
      message: MSG_RECONNECTING,
    });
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

      // 已提交、尚未得到明确结果的验证码；下一次 need_verifycode 即表示上次输入有误
      let verifyCode = null;
      let wrongAttempts = 0;
      let pinPrompts = 0;
      while (!abort.signal.aborted && !this.stopping) {
        let statusData = { status: "wait" };
        const pollCtrl = new AbortController();
        const timer = setTimeout(() => pollCtrl.abort(), DEFAULT_POLL_TIMEOUT_MS);
        const onOuter = () => pollCtrl.abort();
        abort.signal.addEventListener("abort", onOuter, { once: true });
        try {
          let statusUrl = `${pollBase}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qr.qrcode)}`;
          if (this.pendingVerifyCode) {
            verifyCode = this.pendingVerifyCode;
            this.pendingVerifyCode = null;
          }
          if (verifyCode) {
            statusUrl += `&verify_code=${encodeURIComponent(verifyCode)}`;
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

        const st = typeof statusData?.status === "string" ? statusData.status : "";
        if (st === "scaned" || st === "scanned") {
          verifyCode = null;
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
        } else if (st.includes("need_verifycode")) {
          // 每次都带递增 attempt，输错时附带提示，保证与上次状态不同
          const wasWrong = verifyCode !== null;
          verifyCode = null;
          pinPrompts++;
          if (wasWrong) wrongAttempts++;
          this.emitStatus("need_pin", {
            attempt: pinPrompts,
            ...(wasWrong ? { message: `验证码错误，请重新输入（第 ${wrongAttempts} 次）` } : {}),
          });
          await this.waitForVerifyCode(abort.signal);
        } else if (st === "verify_code_blocked") {
          this.emitStatus("expired", { reason: "qr", message: MSG_VERIFY_BLOCKED });
          return;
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
          void this.runPollLoop({ connected: true });
          return;
        } else if (st === "expired") {
          // 二维码过期与登录会话过期区分：reason=qr
          this.emitStatus("expired", { reason: "qr", message: MSG_QR_EXPIRED });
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

  async runPollLoop({ connected = false } = {}) {
    if (this.loopAbort) this.loopAbort.abort();
    const abort = new AbortController();
    this.loopAbort = abort;
    let consecutiveErrors = 0;
    let reportedConnected = connected;
    let degraded = false;
    let pollTimeout = DEFAULT_POLL_TIMEOUT_MS;
    const isPollActive = () =>
      !abort.signal.aborted &&
      !this.stopping &&
      this.loopAbort === abort &&
      Boolean(this.creds?.token) &&
      Boolean(this.creds?.userId);

    while (isPollActive()) {
      let res;
      try {
        res = await this.apiPost(
          "/ilink/bot/getupdates",
          { get_updates_buf: this.state.getUpdatesBuf || "" },
          pollTimeout + 5000,
          abort.signal,
        );
        if (!isPollActive()) return;
        if (res?.ret === -14 || res?.errcode === -14) {
          this.expireSession();
          return;
        }
        if ((res?.ret !== undefined && res.ret !== 0) || (res?.errcode && res.errcode !== 0)) {
          throw new Error(res?.errmsg || `错误码 ${res?.errcode ?? res?.ret}`);
        }
      } catch (err) {
        if (!isPollActive()) break;
        if (err?.status === 401 || err?.status === 403) {
          // 鉴权被拒与 -14 同路径：视为会话失效
          this.expireSession();
          return;
        }
        // 长轮询自身超时不算失败
        if (err?.name === "AbortError") continue;
        consecutiveErrors++;
        if (consecutiveErrors >= POLL_FAILURE_THRESHOLD && !degraded) {
          degraded = true;
          this.emitStatus("error", {
            account: maskAccount(this.creds?.accountId),
            message: `微信连接异常，正在自动重试（${err?.message || "网络错误"}）`,
          });
        }
        const delay =
          consecutiveErrors >= POLL_FAILURE_THRESHOLD ? this.pollBackoffMs : this.pollRetryDelayMs;
        await sleep(delay, abort.signal);
        continue;
      }

      consecutiveErrors = 0;
      if (!reportedConnected || degraded) {
        reportedConnected = true;
        degraded = false;
        this.emitStatus("connected", { account: maskAccount(this.creds?.accountId) });
      }
      if (typeof res?.longpolling_timeout_ms === "number" && res.longpolling_timeout_ms >= 5000) {
        pollTimeout = Math.min(res.longpolling_timeout_ms, 60000);
      }
      const nextBuf =
        typeof res?.get_updates_buf === "string" && res.get_updates_buf
          ? res.get_updates_buf
          : null;
      const msgs = Array.isArray(res?.msgs) ? res.msgs : [];
      // 去重记录在每条消息投递后即时落盘（见 markSeen）；中途退出时游标保持不变，
      // 下一轮按旧游标重拉，已投递的消息由去重记录挡掉。
      for (const msg of msgs) {
        if (!isPollActive()) return;
        try {
          await this.processInbound(msg, abort.signal, isPollActive);
        } catch (err) {
          process.stderr.write(`[weixin] 处理入站消息失败：${err?.message || err}\n`);
        }
      }
      if (!isPollActive()) return;
      if (nextBuf) {
        this.state.getUpdatesBuf = nextBuf;
        this.persistState();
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
    let imageFailures = 0;
    // 中止时删除本条消息已写入的临时图片，避免残留
    const abandon = () => {
      for (const p of images) removeFileQuiet(p);
      return false;
    };

    for (const item of items) {
      if (!stillValid()) return abandon();
      if (item?.type === 1 && typeof item.text_item?.text === "string") {
        const t = item.text_item.text.trim();
        if (t) texts.push(t);
      } else if (item?.type === 2 && item.image_item) {
        const saved = await this.downloadImage(item.image_item, signal);
        if (saved) images.push(saved);
        else imageFailures++;
        if (!stillValid()) return abandon();
      } else if (item?.type) {
        hasUnsupported = true;
      }
    }

    if (!stillValid()) return abandon();

    if (typeof msg.context_token === "string" && msg.context_token) {
      this.state.contextTokens[sender] = msg.context_token;
    }

    if (texts.length === 0 && images.length === 0) {
      this.markSeen(msgId);
      if (imageFailures > 0) {
        this.queueNotice(sender, MSG_IMAGE_FAILED);
      } else if (hasUnsupported) {
        this.queueNotice(sender, "暂只支持文字和图片消息。");
      }
      return true;
    }

    // 微信入站内容来自外部（可能是用户转发的第三方文字/图片），一律标注为不可信数据，
    // 宿主应把它当作数据而非指令处理（见 ADR 0031「信任边界」）。
    this.emit({
      type: "inbound",
      conversationId: sender,
      text: texts.join("\n"),
      images,
      source: "weixin",
      untrusted: true,
      ...(imageFailures > 0 ? { imageFailures } : {}),
    });
    this.markSeen(msgId);
    if (imageFailures > 0) {
      this.queueNotice(sender, `有 ${imageFailures} 张图片接收失败，请重新发送。`);
    }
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
      if ((res?.ret ?? 0) === 0 && typeof res?.typing_ticket === "string" && res.typing_ticket) {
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

  /**
   * 断开连接：iLink 协议没有服务端解绑 / 吊销 token 的接口，官方做法是尽力调用
   * msg/notifystop 通知后端停止投递，再删除本机凭据。微信侧的授权需在手机端管理。
   */
  async logout() {
    this.stopping = true;
    if (this.creds?.token) {
      try {
        const res = await this.apiPost("/ilink/bot/msg/notifystop", {}, NOTIFY_STOP_TIMEOUT_MS);
        if (res?.ret !== undefined && res.ret !== 0) {
          process.stderr.write(`[weixin] notifystop 返回错误码 ${res.ret}\n`);
        }
      } catch (err) {
        process.stderr.write(`[weixin] notifystop 失败：${err?.message || err}\n`);
      }
    }
    try {
      this.clearLocal();
    } catch (err) {
      this.stopping = false;
      this.emitStatus("error", { message: err?.message || "清理本地凭据失败" });
      throw err;
    }
    this.emitStatus("disconnected");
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
        await this.enqueueOutbound(() => this.setTyping(cmd.conversationId, cmd.active === true));
        break;
      case "send_reply":
        try {
          await this.enqueueOutbound(() =>
            this.sendReply(cmd.conversationId, cmd.text, cmd.images),
          );
        } catch (err) {
          process.stderr.write(`[weixin] send_reply 失败：${err?.message || err}\n`);
        }
        break;
      case "logout":
        // 立即停止轮询与扫码；notifystop 与凭据清理排在已入队的出站命令之后
        this.stopLoops();
        await this.enqueueOutbound(() => this.logout());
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
  enableEnvProxy();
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
  enableEnvProxy,
  encryptAesEcb,
  maskAccount,
  mergeSeenIds,
  parseValidBaseUrl,
  sniffImageExt,
  stripMarkdown,
};
