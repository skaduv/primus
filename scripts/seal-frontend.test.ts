import { createDecipheriv, createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  ENTRY_AAD_PREFIX,
  extractInlineScriptCspHashes,
  INDEX_AAD,
  normalizeAssetKey,
  PAK_HEADER_LEN,
  PAK_MAGIC,
  sealFrontend,
} from "./seal-frontend.mjs";

const tempDirs: string[] = [];
function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), "primus-seal-fe-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("seal-frontend", () => {
  it("extractInlineScriptCspHashes 仅提取非空内联 <script> 并归一化换行，绝不包含 <style>", () => {
    const html = [
      "<!doctype html><html><head>",
      "<style>body { color: red; }</style>",
      '<script src="/theme-init.js"></script>',
      "<script>window.__a = 1;\r\nwindow.__b = 2;</script>",
      "<script>window.__a = 1;\nwindow.__b = 2;</script>",
      "<script></script>",
      "</head><body>ok</body></html>",
    ].join("");
    const hashes = extractInlineScriptCspHashes(html);
    const expected = `'sha256-${createHash("sha256")
      .update("window.__a = 1;\nwindow.__b = 2;", "utf8")
      .digest("base64")}'`;
    expect(hashes).toEqual([expected]);
  });

  it("密封 frontend.pak 不含明文路径与业务源码，且可完整解包并校验 AAD", () => {
    const dir = makeTempDir();
    const inDir = join(dir, "out");
    const outDir = join(dir, "sealed");
    const emptyDir = join(dir, "empty");
    const metaFile = join(dir, "meta.json");

    mkdirSync(join(inDir, "_next", "static", "chunks"), { recursive: true });
    writeFileSync(
      join(inDir, "index.html"),
      '<!doctype html><html><head><style>.a{color:red}</style><script src="/theme-init.js"></script><script>self.__next_f.push([1,"hello"])</script></head><body>乾元 Primus</body></html>',
    );
    writeFileSync(
      join(inDir, "theme-init.js"),
      '(() => { const key = "primus.appearance"; console.log(key); })();',
    );
    writeFileSync(
      join(inDir, "_next", "static", "chunks", "app.js"),
      'console.log("SECRET_APP_CHUNK_MARKER");',
    );
    writeFileSync(join(inDir, "_next", "static", "chunks", "app.js.map"), '{"mappings":""}');

    const keyHex = "0123456789abcdef".repeat(4);
    const { pakPath, meta } = sealFrontend({
      inDir,
      outDir,
      metaFile,
      emptyDistDir: emptyDir,
      obfuscatePublic: true,
      keyHex,
    });

    expect(meta.fileCount).toBe(3); // 跳过 .map 文件
    expect(existsSync(join(emptyDir, "index.html"))).toBe(true);
    expect(existsSync(join(outDir, "meta.json"))).toBe(false); // 元数据不在出包目录内

    const pak = readFileSync(pakPath);
    expect(pak.subarray(0, 4).equals(PAK_MAGIC)).toBe(true);
    expect(pak.readUInt32LE(4)).toBe(1);
    expect(createHash("sha256").update(pak).digest("hex")).toBe(meta.sha256);

    // 密文中不应出现明文路径或业务字符串
    expect(pak.includes(Buffer.from("SECRET_APP_CHUNK_MARKER"))).toBe(false);
    expect(pak.includes(Buffer.from("primus.appearance"))).toBe(false);
    expect(pak.includes(Buffer.from("_next/static/chunks"))).toBe(false);

    // 按格式完整解包索引并还原 /theme-init.js 与 /index.html
    const key = Buffer.from(keyHex, "hex");
    const indexOffset = Number(pak.readBigUInt64LE(8));
    const indexLen = pak.readUInt32LE(16);
    const indexNonce = pak.subarray(20, PAK_HEADER_LEN);
    const indexCipher = pak.subarray(indexOffset, indexOffset + indexLen);
    const decIndex = createDecipheriv("chacha20-poly1305", key, indexNonce, { authTagLength: 16 });
    decIndex.setAAD(INDEX_AAD);
    decIndex.setAuthTag(indexCipher.subarray(indexCipher.length - 16));
    const indexRaw = brotliDecompressSync(
      Buffer.concat([decIndex.update(indexCipher.subarray(0, -16)), decIndex.final()]),
    );

    const entryCount = indexRaw.readUInt32LE(0);
    expect(entryCount).toBe(3);

    let pos = 4;
    const entries = new Map<
      string,
      { offset: number; cipherLen: number; plainLen: number; nonce: Buffer; csp: string[] }
    >();
    for (let i = 0; i < entryCount; i++) {
      const hashHex = indexRaw.subarray(pos, pos + 32).toString("hex");
      const offset = Number(indexRaw.readBigUInt64LE(pos + 32));
      const cipherLen = indexRaw.readUInt32LE(pos + 40);
      const plainLen = indexRaw.readUInt32LE(pos + 44);
      const nonce = indexRaw.subarray(pos + 48, pos + 60);
      const cspCount = indexRaw.readUInt16LE(pos + 60);
      pos += 62;
      const csp: string[] = [];
      for (let j = 0; j < cspCount; j++) {
        const len = indexRaw.readUInt16LE(pos);
        pos += 2;
        csp.push(indexRaw.subarray(pos, pos + len).toString("utf8"));
        pos += len;
      }
      entries.set(hashHex, { offset, cipherLen, plainLen, nonce, csp });
    }

    const indexHashHex = createHash("sha256").update(normalizeAssetKey("index.html")).digest("hex");
    const indexEntry = entries.get(indexHashHex);
    expect(indexEntry).toBeDefined();
    expect(indexEntry?.csp).toHaveLength(1);

    const themeHash = createHash("sha256").update("/theme-init.js").digest();
    const themeEntry = entries.get(themeHash.toString("hex"));
    expect(themeEntry).toBeDefined();
    if (!themeEntry) {
      throw new Error("themeEntry missing");
    }
    const themeCipher = pak.subarray(themeEntry.offset, themeEntry.offset + themeEntry.cipherLen);
    const decTheme = createDecipheriv("chacha20-poly1305", key, themeEntry.nonce, {
      authTagLength: 16,
    });
    decTheme.setAAD(Buffer.concat([ENTRY_AAD_PREFIX, themeHash]));
    decTheme.setAuthTag(themeCipher.subarray(themeCipher.length - 16));
    const themePlain = brotliDecompressSync(
      Buffer.concat([decTheme.update(themeCipher.subarray(0, -16)), decTheme.final()]),
    ).toString("utf8");
    expect(themePlain.length).toBe(themeEntry.plainLen);
    // theme-init.js 已混淆，不含原始未混淆源码字面量，且严禁生成 Function( / eval(
    expect(themePlain).not.toContain('const key = "primus.appearance"');
    expect(themePlain).not.toContain("Function(");
    expect(themePlain).not.toContain("eval(");
  });

  it("frontend-obfuscate-loader 禁用旋转循环，且多模块同作用域合并后可无冲突执行", async () => {
    const { createRequire } = await import("node:module");
    const vm = await import("node:vm");
    const req = createRequire(import.meta.url);
    const loader = req("./frontend-obfuscate-loader.cjs") as ((
      this: { resourcePath?: string },
      src: string,
    ) => string) & {
      BROWSER_OBFUSCATE_OPTIONS: Record<string, unknown>;
    };

    expect(loader.BROWSER_OBFUSCATE_OPTIONS.selfDefending).toBe(false);
    expect(loader.BROWSER_OBFUSCATE_OPTIONS.disableConsoleOutput).toBe(false);
    expect(loader.BROWSER_OBFUSCATE_OPTIONS.stringArrayRotate).toBe(false);
    expect(loader.BROWSER_OBFUSCATE_OPTIONS.stringArrayWrappersType).toBe("function");
    expect(loader.BROWSER_OBFUSCATE_OPTIONS.stringArrayThreshold).toBe(1);

    const modA = loader.call(
      { resourcePath: "/app/a.ts" },
      '"use client";\nconst labelA = "左侧会话栏标题";\nglobalThis.__resA = labelA;',
    );
    const modB = loader.call(
      { resourcePath: "/app/b.ts" },
      'const labelB = "展开右侧面板开关";\nglobalThis.__resB = labelB;',
    );
    expect(modA.startsWith('"use client";\n')).toBe(true);
    expect(modA).not.toContain("左侧会话栏标题");
    expect(modB).not.toContain("展开右侧面板开关");

    // 模拟 Webpack ModuleConcatenationPlugin 将多个混淆模块拼接进同一函数作用域执行
    const concatenated = `(function() {\n${modA.replace(/^"use client";\n/, "")}\n${modB}\n})();`;
    const ctx: Record<string, unknown> = {};
    ctx.globalThis = ctx;
    vm.runInNewContext(concatenated, ctx, { timeout: 500 });
    expect(ctx.__resA).toBe("左侧会话栏标题");
    expect(ctx.__resB).toBe("展开右侧面板开关");
  });
});
