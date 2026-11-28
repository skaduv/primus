#!/usr/bin/env node
// 密封 Next.js 静态前端导出（ADR 0028 M2）：
//   apps/desktop/out/** → dist/frontend-sealed/frontend.pak（Brotli + ChaCha20-Poly1305 + 路径哈希索引）
//
// - 独立为外部资源文件 resources/frontend.pak，不通过 include_bytes! 塞进无签名 Primus.exe（防止 PE 熵飙升误报）。
// - 索引仅保存 SHA-256(assetKey) 与每个 HTML 页面的内联 <script> CSP 哈希（绝不生成 CspHash::Style，避免破坏
//   style-src 'unsafe-inline' 与 React 内联 style）。
// - 同时混淆 public/theme-init.js（严格 CSP 安全配置，selfDefending: false）。
// - 元数据（含 256-bit 密钥与 frontend.pak SHA-256）写到 out-dir 之外的 meta 文件，仅供 build.rs 编译期消费，绝不打进 MSI。
//
// 用法：node scripts/seal-frontend.mjs [--in-dir <目录>] [--out-dir <目录>] [--meta <文件>] [--empty-dist <目录>]
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { brotliCompressSync, constants as zlibConstants } from "node:zlib";
import { parse as parseHtml } from "parse5";

const require = createRequire(import.meta.url);
const JavaScriptObfuscator = require("javascript-obfuscator");
const { BROWSER_OBFUSCATE_OPTIONS } = require("./frontend-obfuscate-loader.cjs");

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

export const PAK_MAGIC = Buffer.from("PRFP", "ascii");
export const PAK_VERSION = 1;
export const PAK_HEADER_LEN = 32;
export const INDEX_AAD = Buffer.from("PRFP1:INDEX", "ascii");
export const ENTRY_AAD_PREFIX = Buffer.from("PRFP1:", "ascii");

/** 与 tauri-utils::html2::normalize_script_for_csp 一致：把 CRLF 和孤立 CR 统一成 LF */
export function normalizeScriptForCsp(scriptText) {
  return scriptText.replace(/\r\n?/g, "\n");
}

/**
 * 解析 HTML 并提取全部非空内联 <script> 的 CSP SHA-256 哈希（格式 `"'sha256-<base64>'"`）。
 * 绝不提取 <style> 哈希：style-src 依赖 `'unsafe-inline'` 以支持 React 内联样式。
 */
export function extractInlineScriptCspHashes(html) {
  const doc = parseHtml(html);
  const seen = new Set();
  const hashes = [];

  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (node.nodeName === "script" && Array.isArray(node.childNodes)) {
      let text = "";
      for (const child of node.childNodes) {
        if (child.nodeName === "#text" && typeof child.value === "string") {
          text += child.value;
        }
      }
      if (text.length > 0) {
        const normalized = normalizeScriptForCsp(text);
        const digest = createHash("sha256").update(normalized, "utf8").digest("base64");
        const formatted = `'sha256-${digest}'`;
        if (!seen.has(formatted)) {
          seen.add(formatted);
          hashes.push(formatted);
        }
      }
    }
    if (Array.isArray(node.childNodes)) {
      for (const child of node.childNodes) visit(child);
    }
    // <template> 的内容挂在 node.content 下
    if (node.content) visit(node.content);
  };

  visit(doc);
  return hashes;
}

/** 将相对路径规范化为 Tauri AssetKey（以 `/` 开头、POSIX 分隔符、无尾部 `/`） */
export function normalizeAssetKey(relPath) {
  const clean = relPath.replaceAll("\\", "/").replace(/^\/+/, "").replace(/\/+$/, "");
  return `/${clean}`;
}

function collectFiles(rootDir, currentDir = rootDir, out = []) {
  const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    if (entry.name === ".DS_Store" || entry.name === "Thumbs.db") continue;
    const full = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      collectFiles(rootDir, full, out);
    } else if (entry.isFile()) {
      if (entry.name.endsWith(".map")) continue;
      const rel = relative(rootDir, full).split("\\").join(posix.sep);
      out.push({ full, assetKey: normalizeAssetKey(rel) });
    }
  }
  return out;
}

function encryptAead(key, nonce, plain, aad) {
  const cipher = createCipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
  cipher.setAAD(aad);
  const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([enc, tag]);
}

function brotliCompress(buf) {
  return brotliCompressSync(buf, {
    params: {
      [zlibConstants.BROTLI_PARAM_QUALITY]: 9,
      [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_GENERIC,
    },
  });
}

function encodeIndex(records) {
  const parts = [];
  const countBuf = Buffer.alloc(4);
  countBuf.writeUInt32LE(records.length, 0);
  parts.push(countBuf);

  for (const rec of records) {
    const fixed = Buffer.alloc(32 + 8 + 4 + 4 + 12 + 2);
    rec.keyHash.copy(fixed, 0);
    fixed.writeBigUInt64LE(BigInt(rec.offset), 32);
    fixed.writeUInt32LE(rec.cipherLen, 40);
    fixed.writeUInt32LE(rec.plainLen, 44);
    rec.nonce.copy(fixed, 48);
    fixed.writeUInt16LE(rec.cspScripts.length, 60);
    parts.push(fixed);

    for (const h of rec.cspScripts) {
      const hb = Buffer.from(h, "utf8");
      const lenBuf = Buffer.alloc(2);
      lenBuf.writeUInt16LE(hb.length, 0);
      parts.push(lenBuf, hb);
    }
  }
  return Buffer.concat(parts);
}

export function sealFrontend({
  inDir,
  outDir,
  metaFile,
  emptyDistDir,
  obfuscatePublic = true,
  keyHex,
}) {
  const files = collectFiles(inDir);
  if (files.length === 0) {
    throw new Error(`前端静态导出目录为空：${inDir}`);
  }
  const hasIndex = files.some((f) => f.assetKey === "/index.html");
  if (!hasIndex) {
    throw new Error(`前端静态导出目录缺少 /index.html：${inDir}`);
  }

  const key = keyHex ? Buffer.from(keyHex, "hex") : randomBytes(32);
  if (key.length !== 32) {
    throw new Error("keyHex 必须是 64 位十六进制（32 字节）");
  }

  const chunks = [];
  const records = [];
  let offset = PAK_HEADER_LEN;
  let totalPlainBytes = 0;

  for (const file of files) {
    let raw = readFileSync(file.full);
    if (obfuscatePublic && file.assetKey === "/theme-init.js") {
      const code = raw.toString("utf8");
      const obf = JavaScriptObfuscator.obfuscate(code, {
        ...BROWSER_OBFUSCATE_OPTIONS,
        identifiersPrefix: "_0xti",
      }).getObfuscatedCode();
      raw = Buffer.from(obf, "utf8");
    }

    const cspScripts = file.assetKey.endsWith(".html")
      ? extractInlineScriptCspHashes(raw.toString("utf8"))
      : [];

    const keyHash = createHash("sha256").update(file.assetKey, "utf8").digest();
    const compressed = brotliCompress(raw);
    const nonce = randomBytes(12);
    const aad = Buffer.concat([ENTRY_AAD_PREFIX, keyHash]);
    const cipher = encryptAead(key, nonce, compressed, aad);

    records.push({
      assetKey: file.assetKey,
      keyHash,
      offset,
      cipherLen: cipher.length,
      plainLen: raw.length,
      nonce,
      cspScripts,
    });
    chunks.push(cipher);
    offset += cipher.length;
    totalPlainBytes += raw.length;
  }

  const indexOffset = offset;
  const indexPlain = encodeIndex(records);
  const indexCompressed = brotliCompress(indexPlain);
  const indexNonce = randomBytes(12);
  const indexCipher = encryptAead(key, indexNonce, indexCompressed, INDEX_AAD);

  const header = Buffer.alloc(PAK_HEADER_LEN);
  PAK_MAGIC.copy(header, 0);
  header.writeUInt32LE(PAK_VERSION, 4);
  header.writeBigUInt64LE(BigInt(indexOffset), 8);
  header.writeUInt32LE(indexCipher.length, 16);
  indexNonce.copy(header, 20);

  const pakBytes = Buffer.concat([header, ...chunks, indexCipher]);
  const pakSha256 = createHash("sha256").update(pakBytes).digest("hex");

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const pakPath = join(outDir, "frontend.pak");
  writeFileSync(pakPath, pakBytes);

  if (emptyDistDir) {
    rmSync(emptyDistDir, { recursive: true, force: true });
    mkdirSync(emptyDistDir, { recursive: true });
    writeFileSync(
      join(emptyDistDir, "index.html"),
      '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>乾元 Primus</title></head><body></body></html>\n',
    );
  }

  const meta = {
    v: 1,
    sha256: pakSha256,
    keyHex: key.toString("hex"),
    fileCount: records.length,
    totalPlainBytes,
    pakBytes: pakBytes.length,
  };
  if (metaFile) {
    mkdirSync(dirname(metaFile), { recursive: true });
    writeFileSync(metaFile, `${JSON.stringify(meta, null, 2)}\n`);
  }

  return { pakPath, meta, records };
}

function main() {
  const { values } = parseArgs({
    options: {
      "in-dir": { type: "string" },
      "out-dir": { type: "string" },
      meta: { type: "string" },
      "empty-dist": { type: "string" },
      "no-obfuscate-public": { type: "boolean", default: false },
    },
  });

  const inDir = resolve(values["in-dir"] ?? join(repoRoot, "apps/desktop/out"));
  const outDir = resolve(values["out-dir"] ?? join(repoRoot, "dist/frontend-sealed"));
  const metaFile = resolve(values.meta ?? join(repoRoot, "dist/frontend-sealed-meta.json"));
  const emptyDistDir = resolve(
    values["empty-dist"] ?? join(repoRoot, "dist/frontend-sealed-empty"),
  );

  const { pakPath, meta } = sealFrontend({
    inDir,
    outDir,
    metaFile,
    emptyDistDir,
    obfuscatePublic: !values["no-obfuscate-public"],
  });
  console.log(
    `✓ 密封前端完成：${pakPath}（${meta.fileCount} 个文件，原始 ${(meta.totalPlainBytes / 1024 / 1024).toFixed(2)} MiB → 密文 ${(meta.pakBytes / 1024 / 1024).toFixed(2)} MiB，SHA-256 ${meta.sha256.slice(0, 16)}…）`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
