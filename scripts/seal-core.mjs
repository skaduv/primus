#!/usr/bin/env node
// 密封 Agent Core 与第一方扩展（ADR 0028 M4）：
//   dist/agent-core-obf/** + scripts/core-vfs-runtime.cjs → dist/agent-core-sealed/{core.dat, boot.mjs, [primus_loader.node], LICENSE}
//
// - 归档格式 PRCD v1：32 字节文件头 + 逐文件 Brotli + ChaCha20-Poly1305（AAD = "PRCD1:" || sha256(relPath)）
//   + 加密二进制索引（AAD = "PRCD1:INDEX"）。安装目录零业务明文 .js、零 manifest.json。
// - 支持两种构建期加载模式（--loader / PRIMUS_CORE_LOADER）：
//   - native（默认）：编译并携带 Context-Aware Rust N-API 加载器 primus_loader.node，主密钥全程不进入 V8 JS 堆；
//   - js（回退方案）：纯 Node 内置模块实现（零未签名原生 DLL），子 Agent 密钥管道复用 Primus.exe 主进程的内核 PID 校验管道服务。
// - 元数据（keyHex + 各文件 SHA-256 + coreVersion + loaderMode）写到 --meta 指定的外部文件，
//   仅供 build.rs 编译期固化，绝不打进 MSI。
import { spawnSync } from "node:child_process";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { brotliCompressSync, constants as zlibConstants } from "node:zlib";
import { transformSync } from "esbuild";
import { CORE_LICENSE_FILE, MANIFEST_FILE } from "./core-dist.mjs";

const require = createRequire(import.meta.url);
const JavaScriptObfuscator = require("javascript-obfuscator");

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const tauriDir = join(repoRoot, "apps/desktop/src-tauri");
const vfsRuntimePath = join(repoRoot, "scripts/core-vfs-runtime.cjs");

export const CORE_MAGIC = Buffer.from("PRCD", "ascii");
export const CORE_VERSION = 1;
export const CORE_HEADER_LEN = 32;
export const INDEX_AAD = Buffer.from("PRCD1:INDEX", "ascii");
export const ENTRY_AAD_PREFIX = Buffer.from("PRCD1:", "ascii");
export const VFS_RUNTIME_ENTRY = "__primus_vfs__.cjs";
/** 与原生 core-loader/src/archive.rs 中 MAX_ENTRY_PLAIN_BYTES 一致的单文件明文上限（128 MiB） */
export const MAX_ENTRY_PLAIN_BYTES = 128 * 1024 * 1024;

const BOOT_OBFUSCATE_OPTIONS = {
  compact: true,
  controlFlowFlattening: true,
  controlFlowFlatteningThreshold: 0.35,
  deadCodeInjection: false,
  debugProtection: false,
  disableConsoleOutput: false,
  identifierNamesGenerator: "hexadecimal",
  identifiersPrefix: "_0xpb",
  ignoreImports: true,
  log: false,
  numbersToExpressions: true,
  renameGlobals: false,
  selfDefending: false,
  simplify: true,
  splitStrings: true,
  splitStringsChunkLength: 10,
  stringArray: true,
  stringArrayCallsTransform: true,
  stringArrayCallsTransformThreshold: 0.75,
  stringArrayEncoding: ["rc4"],
  stringArrayIndexShift: true,
  stringArrayRotate: false,
  stringArrayShuffle: true,
  stringArrayThreshold: 1,
  stringArrayWrappersCount: 1,
  stringArrayWrappersType: "function",
  target: "node",
  transformObjectKeys: false,
  unicodeEscapeSequence: false,
};

function sha256Hex(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function brotliCompress(buf) {
  return brotliCompressSync(buf, {
    params: {
      [zlibConstants.BROTLI_PARAM_QUALITY]: 6,
      [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_GENERIC,
    },
  });
}

function encryptAead(key, nonce, plain, aad) {
  const cipher = createCipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
  cipher.setAAD(aad);
  const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([enc, tag]);
}

function assertDisjointDirectories(inDir, outDir) {
  const absIn = resolve(inDir);
  const absOut = resolve(outDir);
  const relInToOut = relative(absIn, absOut);
  const relOutToIn = relative(absOut, absIn);
  const isInside = (rel) => rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  if (isInside(relInToOut) || isInside(relOutToIn)) {
    throw new Error(`输入目录与输出目录不得相同或互为父子目录：in=${absIn}, out=${absOut}`);
  }
}

function collectCoreFiles(rootDir, currentDir = rootDir, out = []) {
  const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    if (entry.name === ".DS_Store" || entry.name === "Thumbs.db") continue;
    const full = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      collectCoreFiles(rootDir, full, out);
    } else if (entry.isFile()) {
      const rel = relative(rootDir, full).split(sep).join("/");
      // manifest.json 不入密封归档，避免泄漏文件清单与原始哈希
      if (rel === MANIFEST_FILE) continue;
      const st = statSync(full);
      out.push({ full, rel, mtimeMs: Math.trunc(st.mtimeMs) });
    }
  }
  return out;
}

function encodeIndex(records) {
  const parts = [];
  const countBuf = Buffer.alloc(4);
  countBuf.writeUInt32LE(records.length, 0);
  parts.push(countBuf);

  for (const rec of records) {
    const relBytes = Buffer.from(rec.rel, "utf8");
    const lenBuf = Buffer.alloc(2);
    lenBuf.writeUInt16LE(relBytes.length, 0);
    const meta = Buffer.alloc(8 + 4 + 4 + 12 + 8);
    meta.writeBigUInt64LE(BigInt(rec.offset), 0);
    meta.writeUInt32LE(rec.cipherLen, 8);
    meta.writeUInt32LE(rec.plainLen, 12);
    rec.nonce.copy(meta, 16);
    meta.writeBigUInt64LE(BigInt(rec.mtimeMs), 28);
    parts.push(lenBuf, relBytes, meta);
  }
  return Buffer.concat(parts);
}

/** 生成 native 模式 boot.mjs（极简外部引导：经 primus_loader.node 按需解密并执行内置 VFS） */
export function buildNativeBootSource() {
  return [
    'import Module, { createRequire } from "node:module";',
    'import { dirname, join } from "node:path";',
    'import { fileURLToPath } from "node:url";',
    "",
    "const __dir = dirname(fileURLToPath(import.meta.url));",
    'const pipeName = process.env.PRIMUS_CORE_PIPE || "";',
    "delete process.env.PRIMUS_CORE_PIPE;",
    "delete process.env.PRIMUS_SEALED_IPC_URL;",
    "delete process.env.PRIMUS_SEALED_IPC_TOKEN;",
    "",
    "const req = createRequire(import.meta.url);",
    'const native = req(join(__dir, "primus_loader.node"));',
    'const initRes = native.init(join(__dir, "core.dat"), pipeName);',
    "",
    'const vfsPath = join(__dir, "__primus_vfs__.cjs");',
    "const vfsMod = new Module(vfsPath);",
    "vfsMod.filename = vfsPath;",
    "vfsMod.paths = Module._nodeModulePaths(__dir);",
    'vfsMod._compile(initRes.vfsCode.toString("utf8"), vfsPath);',
    "vfsMod.exports({ coreRoot: __dir, bootUrl: import.meta.url, vfs: native, pipeCtl: initRes.pipeCtl });",
    "",
  ].join("\n");
}

/**
 * 生成纯 JS 回退模式 boot.mjs（零未签名原生 DLL）：
 * - 按需解密 core.dat，Worker 线程复用 worker_threads environmentData；
 * - 子 Agent 密钥下发严格委托给主进程（Primus.exe）的内核 PID + 进程句柄校验管道服务（PRIMUS_SEALED_IPC_URL），
 *   绝不在 JS 侧开启无 PID 校验的裸监听，且非目标进程连接不会消耗合法子进程的单次交付机会。
 */
export function buildJsFallbackBootSource() {
  return `import { createDecipheriv, createHash } from "node:crypto";
import { openSync, readSync, fstatSync } from "node:fs";
import http from "node:http";
import Module from "node:module";
import net from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getEnvironmentData, isMainThread, setEnvironmentData } from "node:worker_threads";
import { brotliDecompressSync } from "node:zlib";

const __dir = dirname(fileURLToPath(import.meta.url));
const pipeName = process.env.PRIMUS_CORE_PIPE || "";
const ipcUrl = process.env.PRIMUS_SEALED_IPC_URL || "";
const ipcToken = process.env.PRIMUS_SEALED_IPC_TOKEN || "";
delete process.env.PRIMUS_CORE_PIPE;
delete process.env.PRIMUS_SEALED_IPC_URL;
delete process.env.PRIMUS_SEALED_IPC_TOKEN;

const ENV_KEY = "primus.sealed.k";
const HEADER_LEN = 32;
const AEAD_TAG_LEN = 16;
const MAX_INDEX_CIPHER_BYTES = 64 * 1024 * 1024 + AEAD_TAG_LEN + 4096;
const INDEX_AAD = Buffer.from("PRCD1:INDEX", "ascii");
const ENTRY_AAD_PREFIX = Buffer.from("PRCD1:", "ascii");
const PIPE_ACK = Buffer.from([0xa5]);

function receiveKeyFromPipe(target) {
  return new Promise((resolveKey, rejectKey) => {
    if (!target) {
      rejectKey(new Error("缺少密封内核密钥管道名"));
      return;
    }
    const deadline = Date.now() + 5000;
    const tryConnect = () => {
      const sock = net.createConnection(target);
      const chunks = [];
      let total = 0;
      let done = false;
      const finish = (err, val) => {
        if (done) return;
        done = true;
        if (err) {
          sock.destroy();
          rejectKey(err);
        } else {
          sock.end(PIPE_ACK, () => {
            sock.destroy();
            resolveKey(val);
          });
        }
      };
      sock.setTimeout(5000, () => finish(new Error("读取密封密钥超时")));
      sock.on("data", (chunk) => {
        chunks.push(chunk);
        total += chunk.length;
        if (total >= 32) {
          finish(null, Buffer.concat(chunks, total).subarray(0, 32));
        }
      });
      sock.on("end", () => {
        if (!done) finish(new Error("密钥管道提前关闭"));
      });
      sock.on("error", (err) => {
        if (done) return;
        if (Date.now() < deadline && (err.code === "ENOENT" || err.code === "ECONNREFUSED" || err.code === "EBUSY")) {
          setTimeout(tryConnect, 20);
        } else {
          finish(err);
        }
      });
    };
    tryConnect();
  });
}

let keyBytes = getEnvironmentData(ENV_KEY);
if (keyBytes) {
  keyBytes = Buffer.from(keyBytes);
} else {
  keyBytes = await receiveKeyFromPipe(pipeName);
  setEnvironmentData(ENV_KEY, new Uint8Array(keyBytes));
}

function readExactAt(fd, offset, len) {
  const buf = Buffer.allocUnsafe(len);
  let got = 0;
  while (got < len) {
    const n = readSync(fd, buf, got, len - got, offset + got);
    if (n <= 0) throw new Error("unexpected EOF in core.dat");
    got += n;
  }
  return buf;
}

function decryptAead(key, nonce, cipherBuf, aad) {
  const dec = createDecipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
  dec.setAAD(aad);
  dec.setAuthTag(cipherBuf.subarray(cipherBuf.length - 16));
  return Buffer.concat([dec.update(cipherBuf.subarray(0, cipherBuf.length - 16)), dec.final()]);
}

function normalizeRel(rel) {
  const parts = [];
  for (const seg of String(rel).replaceAll("\\\\", "/").split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return parts.join("/");
}

const datPath = join(__dir, "core.dat");
const fd = openSync(datPath, "r");
const fileSize = fstatSync(fd).size;
if (fileSize < HEADER_LEN) throw new Error("core.dat 文件头不完整");
const header = readExactAt(fd, 0, HEADER_LEN);
if (header.subarray(0, 4).toString("ascii") !== "PRCD" || header.readUInt32LE(4) !== 1) {
  throw new Error("core.dat 格式或版本不匹配");
}
const indexOffset = Number(header.readBigUInt64LE(8));
const indexCipherLen = header.readUInt32LE(16);
if (indexOffset < HEADER_LEN || indexCipherLen < AEAD_TAG_LEN || indexCipherLen > MAX_INDEX_CIPHER_BYTES || indexOffset + indexCipherLen > fileSize) {
  throw new Error("core.dat 索引范围无效");
}
const indexNonce = header.subarray(20, 32);
const indexCipher = readExactAt(fd, indexOffset, indexCipherLen);
const indexPlain = brotliDecompressSync(decryptAead(keyBytes, indexNonce, indexCipher, INDEX_AAD));

const files = new Map();
const dirSets = new Map([["", new Set()]]);
let defaultMtime = 0;
let pos = 0;
const count = indexPlain.readUInt32LE(pos);
pos += 4;
for (let i = 0; i < count; i++) {
  const relLen = indexPlain.readUInt16LE(pos);
  pos += 2;
  const rel = normalizeRel(indexPlain.subarray(pos, pos + relLen).toString("utf8"));
  pos += relLen;
  const offset = Number(indexPlain.readBigUInt64LE(pos));
  pos += 8;
  const cipherLen = indexPlain.readUInt32LE(pos);
  pos += 4;
  const plainLen = indexPlain.readUInt32LE(pos);
  pos += 4;
  const nonce = Buffer.from(indexPlain.subarray(pos, pos + 12));
  pos += 12;
  const mtimeMs = Number(indexPlain.readBigUInt64LE(pos));
  pos += 8;
  if (!defaultMtime) defaultMtime = mtimeMs;

  if (rel !== "__primus_vfs__.cjs") {
    const parts = rel.split("/");
    for (let d = 0; d < parts.length; d++) {
      const parent = d === 0 ? "" : parts.slice(0, d).join("/");
      if (!dirSets.has(parent)) dirSets.set(parent, new Set());
      dirSets.get(parent).add(parts[d]);
      if (d + 1 < parts.length) {
        const sub = parts.slice(0, d + 1).join("/");
        if (!dirSets.has(sub)) dirSets.set(sub, new Set());
      }
    }
  }
  const pathHash = createHash("sha256").update(rel, "utf8").digest();
  files.set(rel, { offset, cipherLen, plainLen, nonce, mtimeMs, pathHash });
}
const dirs = new Map();
for (const [k, s] of dirSets.entries()) dirs.set(k, Array.from(s).sort());

function callMainPipeService(subpath, payload) {
  return new Promise((resolveCall, rejectCall) => {
    if (!ipcUrl || !ipcToken) {
      rejectCall(new Error("缺少主进程 PID 校验密钥管道服务配置"));
      return;
    }
    const target = new URL(ipcUrl.replace(/\\/+$/, "") + subpath);
    const bodyBuf = Buffer.from(JSON.stringify(payload || {}), "utf8");
    const req = http.request(
      {
        hostname: target.hostname,
        port: Number(target.port),
        path: target.pathname,
        method: "POST",
        headers: {
          Authorization: "Bearer " + ipcToken,
          "Content-Type": "application/json",
          "Content-Length": bodyBuf.length,
          Connection: "close",
        },
        timeout: 5000,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          if (res.statusCode === 200) {
            try {
              resolveCall(JSON.parse(text));
            } catch (e) {
              rejectCall(e);
            }
          } else {
            rejectCall(new Error("sealed-pipe service HTTP " + res.statusCode + ": " + text));
          }
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error("sealed-pipe service timeout"));
    });
    req.on("error", rejectCall);
    req.end(bodyBuf);
  });
}

const pipeCtl = isMainThread && ipcUrl && ipcToken
  ? {
      async createChildPipe() {
        return await callMainPipeService("/create", {});
      },
      async bindVerifiedChild(id, childPid) {
        try {
          const r = await callMainPipeService("/arm", { id, childPid, parentPid: process.pid });
          return Boolean(r && r.ok);
        } catch {
          return false;
        }
      },
      async cancelChildPipe(id) {
        try {
          await callMainPipeService("/cancel", { id });
        } catch {}
      },
    }
  : undefined;

const vfs = {
  has(rel) {
    const n = normalizeRel(rel);
    return files.has(n) || dirs.has(n);
  },
  isDir(rel) {
    return dirs.has(normalizeRel(rel));
  },
  stat(rel) {
    const n = normalizeRel(rel);
    const f = files.get(n);
    if (f) return { size: f.plainLen, isFile: true, isDirectory: false, mtimeMs: f.mtimeMs };
    if (dirs.has(n)) return { size: 0, isFile: false, isDirectory: true, mtimeMs: defaultMtime };
    return null;
  },
  readdir(rel) {
    return dirs.get(normalizeRel(rel)) || null;
  },
  read(rel) {
    const n = normalizeRel(rel);
    const f = files.get(n);
    if (!f) return null;
    const cipherBuf = readExactAt(fd, f.offset, f.cipherLen);
    const aad = Buffer.concat([ENTRY_AAD_PREFIX, f.pathHash]);
    const plain = brotliDecompressSync(decryptAead(keyBytes, f.nonce, cipherBuf, aad));
    if (plain.length !== f.plainLen) throw new Error("core.dat 条目长度不符");
    return plain;
  },
};

const vfsCode = vfs.read("__primus_vfs__.cjs");
if (!vfsCode) throw new Error("core.dat 缺少内置虚拟文件系统脚本");
const vfsPath = join(__dir, "__primus_vfs__.cjs");
const vfsMod = new Module(vfsPath);
vfsMod.filename = vfsPath;
vfsMod.paths = Module._nodeModulePaths(__dir);
vfsMod._compile(vfsCode.toString("utf8"), vfsPath);
vfsMod.exports({ coreRoot: __dir, bootUrl: import.meta.url, vfs, pipeCtl });
`;
}

/** 根据 Rust 目标三元组定位编译产出的原生加载器动态库路径 */
export function resolveCompiledLoaderPath({ target, profile = "release" } = {}) {
  const isWinTarget = target ? target.includes("windows") : process.platform === "win32";
  const isMacTarget = target ? target.includes("darwin") : process.platform === "darwin";
  const filename = isWinTarget
    ? "primus_loader.dll"
    : isMacTarget
      ? "libprimus_loader.dylib"
      : "libprimus_loader.so";
  return target
    ? join(tauriDir, "target", target, profile, filename)
    : join(tauriDir, "target", profile, filename);
}

/** 编译 primus-core-loader 并返回产出文件路径 */
export function buildNativeLoader({ target, profile = "release", env = process.env } = {}) {
  const args = ["build", "--locked", "-p", "primus-core-loader"];
  if (profile === "release") args.push("--release");
  if (target) args.push("--target", target);
  const res = spawnSync("cargo", args, {
    cwd: tauriDir,
    env,
    stdio: "inherit",
  });
  if (res.status !== 0) {
    throw new Error(`编译 primus-core-loader 失败（退出码 ${res.status ?? "null"}）`);
  }
  const out = resolveCompiledLoaderPath({ target, profile });
  if (!existsSync(out)) {
    throw new Error(`未找到编译产出的加载器：${out}`);
  }
  return out;
}

/**
 * 密封 Agent Core 目录为 PRCD v1 归档。
 */
export function sealCore({
  inDir,
  outDir,
  metaFile,
  loaderMode = "native",
  loaderBin,
  target,
  keyHex,
  obfuscateBoot = true,
}) {
  if (loaderMode !== "native" && loaderMode !== "js") {
    throw new Error(`不支持的 --loader 模式：${loaderMode}（只允许 native | js）`);
  }
  if (!existsSync(inDir)) {
    throw new Error(`未找到待密封的 Agent Core 目录：${inDir}`);
  }
  assertDisjointDirectories(inDir, outDir);

  const files = collectCoreFiles(inDir);
  if (files.length === 0) {
    throw new Error(`Agent Core 目录为空：${inDir}`);
  }

  let coreVersion = "";
  const pkgPath = join(inDir, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
      if (typeof pkg.version === "string") coreVersion = pkg.version;
    } catch {
      // 忽略无效 package.json
    }
  }

  const key = keyHex ? Buffer.from(keyHex, "hex") : randomBytes(32);
  if (key.length !== 32) {
    throw new Error("keyHex 必须是 64 位十六进制（32 字节）");
  }

  // 准备内置 VFS 运行时（压缩并混淆后一并密封进 core.dat）
  let vfsSource = readFileSync(vfsRuntimePath, "utf8");
  vfsSource = transformSync(vfsSource, {
    loader: "js",
    format: "cjs",
    target: "node24",
    minify: true,
    legalComments: "none",
  }).code;
  if (obfuscateBoot) {
    vfsSource = JavaScriptObfuscator.obfuscate(vfsSource, {
      ...BOOT_OBFUSCATE_OPTIONS,
      identifiersPrefix: "_0xpv",
    }).getObfuscatedCode();
  }

  const allEntries = [
    { rel: VFS_RUNTIME_ENTRY, raw: Buffer.from(vfsSource, "utf8"), mtimeMs: Date.now() },
    ...files.map((f) => ({ rel: f.rel, raw: readFileSync(f.full), mtimeMs: f.mtimeMs })),
  ];

  const chunks = [];
  const records = [];
  let offset = CORE_HEADER_LEN;
  let totalPlainBytes = 0;

  for (const item of allEntries) {
    if (item.raw.length > MAX_ENTRY_PLAIN_BYTES) {
      throw new Error(
        `待密封文件超过单文件明文上限（${item.raw.length} > ${MAX_ENTRY_PLAIN_BYTES} 字节）：${item.rel}`,
      );
    }
    const pathHash = createHash("sha256").update(item.rel, "utf8").digest();
    const compressed = brotliCompress(item.raw);
    const nonce = randomBytes(12);
    const aad = Buffer.concat([ENTRY_AAD_PREFIX, pathHash]);
    const cipher = encryptAead(key, nonce, compressed, aad);

    records.push({
      rel: item.rel,
      offset,
      cipherLen: cipher.length,
      plainLen: item.raw.length,
      nonce,
      mtimeMs: item.mtimeMs,
    });
    chunks.push(cipher);
    offset += cipher.length;
    totalPlainBytes += item.raw.length;
  }

  const indexOffset = offset;
  const indexPlain = encodeIndex(records);
  const indexCompressed = brotliCompress(indexPlain);
  const indexNonce = randomBytes(12);
  const indexCipher = encryptAead(key, indexNonce, indexCompressed, INDEX_AAD);

  const header = Buffer.alloc(CORE_HEADER_LEN);
  CORE_MAGIC.copy(header, 0);
  header.writeUInt32LE(CORE_VERSION, 4);
  header.writeBigUInt64LE(BigInt(indexOffset), 8);
  header.writeUInt32LE(indexCipher.length, 16);
  indexNonce.copy(header, 20);

  const coreDatBytes = Buffer.concat([header, ...chunks, indexCipher]);
  const coreDatSha256 = sha256Hex(coreDatBytes);

  // 生成 boot.mjs（纯 JS 回退模式混淆后再输出；native 模式本身仅极简胶水）
  let bootSource = loaderMode === "native" ? buildNativeBootSource() : buildJsFallbackBootSource();
  if (loaderMode === "js" && obfuscateBoot) {
    bootSource = JavaScriptObfuscator.obfuscate(
      bootSource,
      BOOT_OBFUSCATE_OPTIONS,
    ).getObfuscatedCode();
  }
  const bootBytes = Buffer.from(bootSource, "utf8");
  const bootSha256 = sha256Hex(bootBytes);

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "core.dat"), coreDatBytes);
  writeFileSync(join(outDir, "boot.mjs"), bootBytes);

  let loaderSha256 = "";
  if (loaderMode === "native") {
    const resolvedBin = loaderBin ? resolve(loaderBin) : buildNativeLoader({ target });
    if (!existsSync(resolvedBin)) {
      throw new Error(`未找到原生加载器：${resolvedBin}`);
    }
    const loaderDest = join(outDir, "primus_loader.node");
    copyFileSync(resolvedBin, loaderDest);
    loaderSha256 = sha256Hex(readFileSync(loaderDest));
  }

  // MIT 许可要求随软件副本附带明文 LICENSE
  const licenseSrc = join(inDir, CORE_LICENSE_FILE);
  if (existsSync(licenseSrc)) {
    copyFileSync(licenseSrc, join(outDir, CORE_LICENSE_FILE));
  }

  const meta = {
    v: 1,
    loaderMode,
    keyHex: key.toString("hex"),
    coreDatSha256,
    bootSha256,
    loaderSha256,
    coreVersion,
    fileCount: records.length,
    totalPlainBytes,
    coreDatBytes: coreDatBytes.length,
  };
  if (metaFile) {
    mkdirSync(dirname(metaFile), { recursive: true });
    writeFileSync(metaFile, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
  }

  return { outDir, meta };
}

function main() {
  const { values } = parseArgs({
    options: {
      "in-dir": { type: "string", default: join(repoRoot, "dist/agent-core-obf") },
      "out-dir": { type: "string", default: join(repoRoot, "dist/agent-core-sealed") },
      meta: { type: "string", default: join(repoRoot, "dist/agent-core-sealed-meta.json") },
      loader: { type: "string", default: process.env.PRIMUS_CORE_LOADER || "native" },
      "loader-bin": { type: "string" },
      target: { type: "string" },
    },
  });

  const result = sealCore({
    inDir: resolve(values["in-dir"]),
    outDir: resolve(values["out-dir"]),
    metaFile: resolve(values.meta),
    loaderMode: values.loader,
    loaderBin: values["loader-bin"],
    target: values.target,
  });
  const plainMiB = (result.meta.totalPlainBytes / 1024 / 1024).toFixed(2);
  const sealedMiB = (result.meta.coreDatBytes / 1024 / 1024).toFixed(2);
  console.log(
    `✓ 密封 Agent Core 完成（mode=${result.meta.loaderMode}）：${result.outDir}/core.dat` +
      `（${result.meta.fileCount} 个文件，原始 ${plainMiB} MiB → 密文 ${sealedMiB} MiB，SHA-256 ${result.meta.coreDatSha256.slice(0, 16)}…）`,
  );
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  main();
}
