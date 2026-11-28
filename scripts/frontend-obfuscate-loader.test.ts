import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const frontendObfuscateLoader = require("./frontend-obfuscate-loader.cjs") as ((
  this: { resourcePath?: string },
  source: string,
) => string) & {
  splitDirectivePrologue: (source: string) => { directives: string[]; body: string };
  extractStaticImportMetaUrls: (source: string) => string[];
};

describe("frontend-obfuscate-loader（ADR 0028）", () => {
  it("保留开头 use client 指令，同时对普通业务字符串做全量混淆", () => {
    const input = [
      '"use client";',
      'const secretLabel = "internal- timeline-banner-secret-token";',
      "export function greet() { return secretLabel; }",
    ].join("\n");
    const out = frontendObfuscateLoader.call({ resourcePath: "/app/page.tsx" }, input);
    expect(out.startsWith('"use client";\n')).toBe(true);
    expect(out).not.toContain("internal- timeline-banner-secret-token");
  });

  it("保留动态 import() 与 new URL(..., import.meta.url) 静态字面量供 Webpack 分析", () => {
    const input = [
      "export async function bootWorker() {",
      '  const mod = await import("./tauri/bridge");',
      '  const worker = new Worker(new URL("./calc.worker.ts", import.meta.url), { type: "module" });',
      '  const tag = "primus-confidential-business-string";',
      "  return { mod, worker, tag };",
      "}",
    ].join("\n");

    expect(frontendObfuscateLoader.extractStaticImportMetaUrls(input)).toEqual([
      "^\\./calc\\.worker\\.ts$",
    ]);

    const out = frontendObfuscateLoader.call({ resourcePath: "/src/worker-host.ts" }, input);
    expect(out).toContain("./tauri/bridge");
    expect(out).toContain("./calc.worker.ts");
    expect(out).not.toContain("primus-confidential-business-string");
  });

  it("非脚本资源与空模块原样透传", () => {
    const css = ".btn { color: red; }";
    expect(frontendObfuscateLoader.call({ resourcePath: "/src/globals.css" }, css)).toBe(css);
    expect(frontendObfuscateLoader.call({ resourcePath: "/src/empty.ts" }, "   \n")).toBe("   \n");
  });
});
