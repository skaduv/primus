// Next.js Webpack 后置加载器（ADR 0028）：在构建期仅对自研前端源码做 AST 级强混淆，
// 不碰 node_modules（React / Next / Radix / Tailwind / markdown-it 等第三方库），
// 严格兼容 Tauri 无 unsafe-eval 的 CSP（disableConsoleOutput: false）与零杀软误报红线（selfDefending: false）。
const JavaScriptObfuscator = require("javascript-obfuscator");

/** 浏览器端严格 CSP 兼容、低误报的强混淆配置（同时供 seal-frontend.mjs 混淆 theme-init.js 复用） */
const BROWSER_OBFUSCATE_OPTIONS = {
  compact: true,
  controlFlowFlattening: true,
  controlFlowFlatteningThreshold: 0.45,
  deadCodeInjection: false,
  debugProtection: false,
  disableConsoleOutput: false,
  identifierNamesGenerator: "hexadecimal",
  ignoreImports: true,
  log: false,
  numbersToExpressions: true,
  renameGlobals: false,
  renameProperties: false,
  selfDefending: false,
  simplify: true,
  sourceMap: false,
  splitStrings: true,
  splitStringsChunkLength: 10,
  stringArray: true,
  stringArrayCallsTransform: true,
  stringArrayCallsTransformThreshold: 0.5,
  stringArrayEncoding: ["rc4"],
  stringArrayIndexShift: true,
  stringArrayRotate: false,
  stringArrayShuffle: true,
  stringArrayThreshold: 1,
  stringArrayWrappersCount: 1,
  stringArrayWrappersType: "function",
  target: "browser",
  transformObjectKeys: false,
  unicodeEscapeSequence: false,
};

let moduleCounter = 0;

/** 检测并保留文件开头的指令序言（如 "use client"; / "use strict";），避免破坏框架语义 */
function splitDirectivePrologue(source) {
  const directives = [];
  let rest = source;
  const re =
    /^\s*(?:"(?:use client|use strict|use server)"|'(?:use client|use strict|use server)')\s*;?\r?\n?/;
  while (true) {
    const m = re.exec(rest);
    if (!m) break;
    directives.push(m[0].trim().replace(/;?$/, ";"));
    rest = rest.slice(m[0].length);
  }
  return { directives, body: rest };
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 提取模块内 `new URL("<literal>", import.meta.url)` 的静态路径字面量并生成精确正则，
 * 供 `reservedStrings` 保留，防止 `stringArrayThreshold: 1` / `splitStrings: true`
 * 拆碎 Worker 或静态资源 URL 导致 Webpack 静态分析退化。
 */
function extractStaticImportMetaUrls(source) {
  const out = new Set();
  const re = /new\s+URL\(\s*(["'])([^"'\r\n]+)\1\s*,\s*import\.meta\.url\s*\)/g;
  for (const m of source.matchAll(re)) {
    out.add(`^${escapeRegExp(m[2])}$`);
  }
  return [...out];
}

function frontendObfuscateLoader(source) {
  if (typeof source !== "string" || source.trim().length === 0) {
    return source;
  }
  // 跳过 JSON / CSS 模块（保险起见）
  if (this.resourcePath && !/\.[cm]?[jt]sx?$/i.test(this.resourcePath)) {
    return source;
  }
  const { directives, body } = splitDirectivePrologue(source);
  if (body.trim().length === 0) {
    return source;
  }
  // 为每个模块分配严格递增的唯一标识符前缀，防止 Webpack ModuleConcatenationPlugin 合并作用域时重名冲突
  moduleCounter += 1;
  const prefix = `_0xm${moduleCounter.toString(36)}_`;
  const reservedStrings = extractStaticImportMetaUrls(body);
  const obfuscated = JavaScriptObfuscator.obfuscate(body, {
    ...BROWSER_OBFUSCATE_OPTIONS,
    identifiersPrefix: prefix,
    ...(reservedStrings.length > 0 ? { reservedStrings } : {}),
  }).getObfuscatedCode();
  return directives.length > 0 ? `${directives.join("\n")}\n${obfuscated}` : obfuscated;
}

module.exports = frontendObfuscateLoader;
module.exports.BROWSER_OBFUSCATE_OPTIONS = BROWSER_OBFUSCATE_OPTIONS;
module.exports.splitDirectivePrologue = splitDirectivePrologue;
module.exports.extractStaticImportMetaUrls = extractStaticImportMetaUrls;
