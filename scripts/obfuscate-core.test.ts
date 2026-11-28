import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { verifyManifest } from "./core-dist.mjs";
import {
  CORE_CHUNK_OBFUSCATE_OPTIONS,
  EXTENSION_OBFUSCATE_OPTIONS,
  obfuscateCore,
  verifyCodemodeWorker,
} from "./obfuscate-core.mjs";

const tempDirs: string[] = [];

afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

describe("obfuscate-core", () => {
  it("配置项严禁开启 selfDefending、disableConsoleOutput 与运行期旋转死循环，且字符串全量入池", () => {
    expect(EXTENSION_OBFUSCATE_OPTIONS.selfDefending).toBe(false);
    expect(EXTENSION_OBFUSCATE_OPTIONS.disableConsoleOutput).toBe(false);
    expect(EXTENSION_OBFUSCATE_OPTIONS.stringArrayRotate).toBe(false);
    expect(EXTENSION_OBFUSCATE_OPTIONS.stringArrayThreshold).toBe(1);
    expect(CORE_CHUNK_OBFUSCATE_OPTIONS.selfDefending).toBe(false);
    expect(CORE_CHUNK_OBFUSCATE_OPTIONS.disableConsoleOutput).toBe(false);
    expect(CORE_CHUNK_OBFUSCATE_OPTIONS.stringArrayRotate).toBe(false);
    expect(CORE_CHUNK_OBFUSCATE_OPTIONS.stringArrayThreshold).toBe(1);
  });

  it("verifyCodemodeWorker 拦截 import.meta 与非内置导入（含紧凑无空格语法与再导出）", () => {
    expect(() =>
      verifyCodemodeWorker(
        'import fs from "node:fs";import{join}from"path";import*as url from"node:url";export{sep}from"node:path";export const ok = 1;',
      ),
    ).not.toThrow();
    expect(() => verifyCodemodeWorker("const u = import.meta.url;")).toThrow(/import\.meta/);
    expect(() => verifyCodemodeWorker('import x from "lodash";')).toThrow(/lodash/);
    expect(() => verifyCodemodeWorker('import{a}from"./local.js";')).toThrow(/\.\/local\.js/);
    expect(() => verifyCodemodeWorker('import*as ns from"pkg-a";')).toThrow(/pkg-a/);
    expect(() => verifyCodemodeWorker('import"side-effect-pkg";')).toThrow(/side-effect-pkg/);
    expect(() => verifyCodemodeWorker('export{x}from"./reexport.js";')).toThrow(/\.\/reexport\.js/);
    expect(() => verifyCodemodeWorker('export*from"ext-pkg";')).toThrow(/ext-pkg/);
  });

  it("拒绝相同或互为祖先/后代的 inDir 与 outDir，防止误删明文输入目录", () => {
    const work = mkdtempSync(join(tmpdir(), "primus-obf-overlap-"));
    tempDirs.push(work);
    const inDir = join(work, "plain");
    mkdirSync(inDir, { recursive: true });
    writeFileSync(join(inDir, "rpc-entry.js"), "export const keep = 1;\n");

    expect(() => obfuscateCore({ inDir, outDir: inDir })).toThrow(/祖先\/后代/);
    expect(() => obfuscateCore({ inDir, outDir: join(inDir, "sub") })).toThrow(/祖先\/后代/);
    expect(() => obfuscateCore({ inDir, outDir: work })).toThrow(/祖先\/后代/);
    expect(readFileSync(join(inDir, "rpc-entry.js"), "utf8")).toBe("export const keep = 1;\n");
  });

  it("混淆第一方扩展与自研提示词分片后 ESM 可正常加载，且 manifest 与原目录均一致", async () => {
    const work = mkdtempSync(join(tmpdir(), "primus-obf-core-"));
    tempDirs.push(work);
    const inDir = join(work, "in");
    const outDir = join(work, "out");
    mkdirSync(join(inDir, "extensions"), { recursive: true });
    mkdirSync(join(inDir, "dist/bundle/chunks"), { recursive: true });
    mkdirSync(join(inDir, "dist/core/export-html"), { recursive: true });

    const extSrc = [
      'import { basename } from "node:path";',
      "export function describeTool(filePath) {",
      '  const prefix = "primus-secret-prompt-banner";',
      '  return prefix + ":" + basename(filePath);',
      "}",
      "",
    ].join("\n");
    const promptChunkSrc = [
      'export const SYSTEM_PROMPT = "你是乾元（Primus），也叫小元，是用户的桌面通用助手。";',
      "export function getGreeting() { return SYSTEM_PROMPT; }",
      "",
    ].join("\n");
    const vendorChunkSrc = 'export const VENDOR_VALUE = "plain-third-party-lib";\n';
    const templateSrc = 'export function renderHeader(t) { return "<title>" + t + "</title>"; }\n';
    const codemodeSrc =
      'import { parentPort } from "node:worker_threads"; export const ready = !!parentPort;\n';

    writeFileSync(join(inDir, "extensions/primus-bundle.js"), extSrc);
    writeFileSync(join(inDir, "dist/bundle/chunks/prompt-abc.js"), promptChunkSrc);
    writeFileSync(join(inDir, "dist/bundle/chunks/vendor-xyz.js"), vendorChunkSrc);
    writeFileSync(join(inDir, "dist/bundle/codemode-worker.js"), codemodeSrc);
    writeFileSync(join(inDir, "dist/core/export-html/template.js"), templateSrc);
    writeFileSync(join(inDir, "manifest.json"), JSON.stringify({ v: 1, files: [] }, null, 2));

    const res = obfuscateCore({ inDir, outDir });
    expect(res.verifiedCodemode).toBe(true);
    expect(res.obfuscatedFiles).toEqual([
      "extensions/primus-bundle.js",
      "dist/bundle/chunks/prompt-abc.js",
      "dist/core/export-html/template.js",
    ]);

    // 原始明文目录保持不变
    expect(readFileSync(join(inDir, "extensions/primus-bundle.js"), "utf8")).toBe(extSrc);

    // 混淆后的扩展不含明文提示字面量，但运行语义完全一致
    const obfExtText = readFileSync(join(outDir, "extensions/primus-bundle.js"), "utf8");
    expect(obfExtText).not.toContain("primus-secret-prompt-banner");
    const extMod = await import(pathToFileURL(join(outDir, "extensions/primus-bundle.js")).href);
    expect(extMod.describeTool("/tmp/demo.txt")).toBe("primus-secret-prompt-banner:demo.txt");

    // 混淆后的自研提示词分片不含明文“乾元”，但返回值与原值一致
    const obfPromptText = readFileSync(join(outDir, "dist/bundle/chunks/prompt-abc.js"), "utf8");
    expect(obfPromptText).not.toContain("你是乾元（Primus）");
    const promptMod = await import(
      pathToFileURL(join(outDir, "dist/bundle/chunks/prompt-abc.js")).href
    );
    expect(promptMod.getGreeting()).toBe("你是乾元（Primus），也叫小元，是用户的桌面通用助手。");

    // 纯第三方分片未被无谓二次膨胀混淆
    expect(readFileSync(join(outDir, "dist/bundle/chunks/vendor-xyz.js"), "utf8")).toBe(
      vendorChunkSrc,
    );

    // 重算后的 manifest.json 校验通过
    const manifest = JSON.parse(readFileSync(join(outDir, "manifest.json"), "utf8"));
    expect(verifyManifest(outDir, manifest, { skip: ["extensions"] })).toEqual([]);
  });
});
