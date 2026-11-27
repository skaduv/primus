#!/usr/bin/env node
// Agent Core 与第一方扩展分级 AST 强混淆脚本（ADR 0028 M3）：
//   dist/agent-core/** → dist/agent-core-obf/**
//
// 顺序要求（先审计、再混淆、后密封）：
//   本脚本在明文构建产物通过 build:sbom / check-forbidden-sdk --strict / smoke / contract 之后执行，
//   产出写入独立目录 dist/agent-core-obf/，不污染明文 dist/agent-core/。
//
// 分级策略：
//   1. 第一方扩展（extensions/primus-bundle.js）：先 esbuild 压缩标识符，再做高强度 AST 混淆
//      （RC4 字符串数组、字符串拆分、控制流平坦化 0.45、死代码注入 0.2、禁用 selfDefending/disableConsoleOutput）；
//   2. Core 中含乾元自研系统提示的 bundle 分片（匹配“乾元”或“小元”）与 export-html/template.js：
//      中强度 AST 混淆（RC4 字符串数组、控制流平坦化 0.25、禁用 deadCodeInjection/selfDefending）；
//   3. codemode-worker.js 专项断言：不含 import.meta、外部静态 import 均为 Node 内置模块；
//   4. 重算 outDir/manifest.json，供 PRIMUS_CORE_DIST_DIR=dist/agent-core-obf pnpm smoke:core:dist 与 contract:core:dist 复验。
//
// 用法：node scripts/obfuscate-core.mjs [--in-dir <目录>] [--out-dir <目录>]
import {
  cpSync,
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { transformSync } from "esbuild";
import { MANIFEST_FILE, sha256 } from "./core-dist.mjs";

const require = createRequire(import.meta.url);
const JavaScriptObfuscator = require("javascript-obfuscator");

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

/** 第一方扩展（primus-bundle.js）高强度混淆配置：关闭 selfDefending / disableConsoleOutput */
export const EXTENSION_OBFUSCATE_OPTIONS = {
  compact: true,
  controlFlowFlattening: true,
  controlFlowFlatteningThreshold: 0.45,
  deadCodeInjection: true,
  deadCodeInjectionThreshold: 0.2,
  debugProtection: false,
  disableConsoleOutput: false,
  identifierNamesGenerator: "hexadecimal",
  identifiersPrefix: "_0xpe",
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
  stringArrayRotate: true,
  stringArrayShuffle: true,
  stringArrayWrappersCount: 2,
  stringArrayWrappersChainedCalls: true,
  stringArrayWrappersParametersMaxCount: 4,
  stringArrayWrappersType: "function",
  stringArrayThreshold: 0.8,
  target: "node",
  transformObjectKeys: false,
  unicodeEscapeSequence: false,
};

/** Core 自研提示词与模板中等强度混淆配置（控制体积与启动延迟，不注入死代码） */
export const CORE_CHUNK_OBFUSCATE_OPTIONS = {
  compact: true,
  controlFlowFlattening: true,
  controlFlowFlatteningThreshold: 0.25,
  deadCodeInjection: false,
  debugProtection: false,
  disableConsoleOutput: false,
  identifierNamesGenerator: "hexadecimal",
  identifiersPrefix: "_0xpc",
  ignoreImports: true,
  log: false,
  numbersToExpressions: true,
  renameGlobals: false,
  selfDefending: false,
  simplify: true,
  splitStrings: true,
  splitStringsChunkLength: 12,
  stringArray: true,
  stringArrayCallsTransform: true,
  stringArrayCallsTransformThreshold: 0.75,
  stringArrayEncoding: ["rc4"],
  stringArrayIndexShift: true,
  stringArrayRotate: true,
  stringArrayShuffle: true,
  stringArrayWrappersCount: 1,
  stringArrayWrappersChainedCalls: true,
  stringArrayWrappersParametersMaxCount: 2,
  stringArrayWrappersType: "function",
  stringArrayThreshold: 0.75,
  target: "node",
  transformObjectKeys: false,
  unicodeEscapeSequence: false,
};

function walkFiles(dir, root = dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      walkFiles(full, root, out);
    } else if (st.isFile()) {
      out.push({ full, rel: relative(root, full).split(sep).join("/") });
    }
  }
  return out;
}

/** 校验 codemode-worker.js 不含 import.meta，且全部静态外部 import / 再导出均为 Node 内置模块（含无空格紧凑语法） */
export function verifyCodemodeWorker(source, fileLabel = "codemode-worker.js") {
  if (/\bimport\.meta\b/.test(source)) {
    throw new Error(`${fileLabel} 不允许包含 import.meta（codemode worker 以 data: URL 运行）`);
  }
  const importRe =
    /\b(?:import\s*(?:[\w$]+(?:\s*,\s*(?:\*\s*as\s+[\w$]+|\{[^}]*\}))?\s*from\s*|\*\s*as\s+[\w$]+\s*from\s*|\{[^}]*\}\s*from\s*)?|export\s*(?:\*(?:\s*as\s+[\w$]+)?|\{[^}]*\})\s*from\s*)["']([^"']+)["']/g;
  const bad = [];
  for (const match of source.matchAll(importRe)) {
    const spec = match[1];
    if (!isBuiltin(spec)) {
      bad.push(spec);
    }
  }
  if (bad.length > 0) {
    throw new Error(`${fileLabel} 包含非 Node 内置模块导入：${bad.join(", ")}`);
  }
}

/** 检测某段 Core bundle 代码是否包含乾元自研系统提示（匹配“乾元”或“小元”） */
export function isCustomPromptChunk(source) {
  return source.includes("乾元") || source.includes("小元");
}

function obfuscateJs(source, options, { minifyFirst = false } = {}) {
  let input = source;
  if (minifyFirst) {
    input = transformSync(source, {
      loader: "js",
      format: "esm",
      target: "node24",
      minify: true,
      legalComments: "none",
    }).code;
  }
  return JavaScriptObfuscator.obfuscate(input, options).getObfuscatedCode();
}

function assertDisjointDirectories(inDir, outDir) {
  const absIn = resolve(inDir);
  const absOut = resolve(outDir);
  const relInToOut = relative(absIn, absOut);
  const relOutToIn = relative(absOut, absIn);
  const isInside = (rel) =>
    rel === "" || (!rel.startsWith("..") && !rel.includes(":") && !rel.startsWith(sep));
  if (isInside(relInToOut) || isInside(relOutToIn)) {
    throw new Error(
      `outDir 不能与 inDir 相同或互为祖先/后代目录（in=${absIn}, out=${absOut}），必须保护明文输入目录`,
    );
  }
}

/**
 * 把明文 dist/agent-core 复制到 outDir，对自研扩展、自研系统提示分片与模板做分级 AST 混淆，
 * 校验 codemode-worker，并同步更新 outDir/manifest.json。
 */
export function obfuscateCore({ inDir, outDir }) {
  if (!existsSync(inDir)) {
    throw new Error(`未找到明文 Agent Core 目录：${inDir}`);
  }
  assertDisjointDirectories(inDir, outDir);

  rmSync(outDir, { recursive: true, force: true });
  cpSync(inDir, outDir, { recursive: true });

  const obfuscatedFiles = [];
  const allFiles = walkFiles(outDir);

  // 1. 第一方扩展 primus-bundle.js（高强度）
  const extPath = join(outDir, "extensions", "primus-bundle.js");
  if (existsSync(extPath)) {
    const raw = readFileSync(extPath, "utf8");
    const obf = obfuscateJs(raw, EXTENSION_OBFUSCATE_OPTIONS, { minifyFirst: true });
    writeFileSync(extPath, obf, "utf8");
    obfuscatedFiles.push("extensions/primus-bundle.js");
  }

  // 2. Core 自研提示词分片与 export-html/template.js（中等强度）
  let verifiedCodemode = false;
  for (const file of allFiles) {
    if (file.rel.endsWith("/codemode-worker.js") || file.rel === "codemode-worker.js") {
      verifyCodemodeWorker(readFileSync(file.full, "utf8"), file.rel);
      verifiedCodemode = true;
      continue;
    }
    if (file.rel === "dist/core/export-html/template.js") {
      const raw = readFileSync(file.full, "utf8");
      const obf = obfuscateJs(raw, CORE_CHUNK_OBFUSCATE_OPTIONS, { minifyFirst: true });
      writeFileSync(file.full, obf, "utf8");
      obfuscatedFiles.push(file.rel);
      continue;
    }
    if (file.rel.startsWith("dist/bundle/") && file.rel.endsWith(".js")) {
      const raw = readFileSync(file.full, "utf8");
      if (isCustomPromptChunk(raw)) {
        const obf = obfuscateJs(raw, CORE_CHUNK_OBFUSCATE_OPTIONS);
        writeFileSync(file.full, obf, "utf8");
        obfuscatedFiles.push(file.rel);
      }
    }
  }

  // 3. 若存在 manifest.json，按混淆后实际字节重算（保留顶层元字段与 extensions 跳过约定）
  const manifestPath = join(outDir, MANIFEST_FILE);
  if (existsSync(manifestPath)) {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    const updatedFiles = walkFiles(outDir)
      .filter((f) => f.rel !== MANIFEST_FILE && !f.rel.startsWith("extensions/"))
      .sort((a, b) => a.rel.localeCompare(b.rel))
      .map((f) => {
        const bytes = readFileSync(f.full);
        return { path: f.rel, size: bytes.length, sha256: sha256(bytes) };
      });
    manifest.files = updatedFiles;
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  }

  return { outDir, obfuscatedFiles, verifiedCodemode };
}

function main() {
  const { values } = parseArgs({
    options: {
      "in-dir": { type: "string", default: join(repoRoot, "dist/agent-core") },
      "out-dir": { type: "string", default: join(repoRoot, "dist/agent-core-obf") },
    },
  });

  const result = obfuscateCore({
    inDir: resolve(values["in-dir"]),
    outDir: resolve(values["out-dir"]),
  });
  console.log(
    `✓ Core 分级混淆完成：${result.obfuscatedFiles.length} 个文件（${result.obfuscatedFiles.join(", ") || "无"}）→ ${result.outDir}`,
  );
  if (result.verifiedCodemode) {
    console.log("✓ codemode-worker.js 已校验（零 import.meta、仅 Node 内置导入）");
  }
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  main();
}
