#!/usr/bin/env node
// 构建第一方 Core 扩展 primus-bundle.js（技术方案附录 A）。
// ssh2 依赖的两个可选原生模块（cpu-features、sshcrypto.node）用空桩替换，
// 使其始终走 Node 内置 node:crypto 纯 JS 实现，Windows x64 / ARM64 零原生编译且导入图零未解析项。

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));

/** @type {import("esbuild").Plugin} */
const stubOptionalSshNative = {
  name: "stub-optional-ssh-native",
  setup(b) {
    b.onResolve({ filter: /^cpu-features$/ }, () => ({
      path: "cpu-features",
      namespace: "primus-ssh-stub",
    }));
    b.onResolve({ filter: /sshcrypto\.node$/ }, (args) => ({
      path: args.path,
      namespace: "primus-ssh-stub",
    }));
    b.onLoad({ filter: /.*/, namespace: "primus-ssh-stub" }, (args) => ({
      contents: `throw new Error(${JSON.stringify(`optional native addon disabled: ${args.path}`)});`,
      loader: "js",
    }));
  },
};

await build({
  entryPoints: [resolve(here, "src/index.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  outfile: resolve(here, "../../dist/agent-core/extensions/primus-bundle.js"),
  banner: {
    js: [
      'import { createRequire as __primusCreateRequire } from "node:module";',
      'import { dirname as __primusDirname } from "node:path";',
      'import { fileURLToPath as __primusFileURLToPath } from "node:url";',
      "const require = __primusCreateRequire(import.meta.url);",
      "const __filename = __primusFileURLToPath(import.meta.url);",
      "const __dirname = __primusDirname(__filename);",
    ].join(" "),
  },
  plugins: [stubOptionalSshNative],
});
