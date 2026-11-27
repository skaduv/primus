import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { CORE_LICENSE_FILE, MIT_LICENSE_BODY } from "./core-dist.mjs";
import { resolveCompiledLoaderPath, sealCore } from "./seal-core.mjs";

const tempDirs: string[] = [];

afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

/** 启动一个一次性密钥管道，仅在首个连接到达时写出 32 字节密钥并立即关闭清理 */
async function startOneShotKeyPipe(keyBytes: Buffer): Promise<{
  pipeName: string;
  close: () => void;
}> {
  const token = randomBytes(12).toString("hex");
  const pipeName =
    process.platform === "win32"
      ? `\\\\.\\pipe\\primus-test-${token}`
      : join(tmpdir(), `primus-test-${token}.sock`);

  let closed = false;
  let served = false;
  const server = net.createServer((sock) => {
    if (served || closed) {
      sock.destroy();
      return;
    }
    served = true;
    sock.end(keyBytes, () => cleanup());
  });
  const cleanup = () => {
    if (closed) return;
    closed = true;
    try {
      server.close();
    } catch {}
    if (process.platform !== "win32") {
      try {
        rmSync(pipeName, { force: true });
      } catch {}
    }
  };
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(pipeName, () => {
      if (process.platform !== "win32") {
        try {
          chmodSync(pipeName, 0o600);
        } catch {}
      }
      resolveListen();
    });
  });
  return { pipeName, close: cleanup };
}

function buildCoreFixture(inDir: string) {
  mkdirSync(join(inDir, "dist/bundle"), { recursive: true });
  mkdirSync(join(inDir, "extensions"), { recursive: true });
  mkdirSync(join(inDir, "node_modules/fake-wasm-pkg"), { recursive: true });

  writeFileSync(
    join(inDir, "package.json"),
    JSON.stringify({ name: "primus-core", version: "1.5.2", type: "module" }),
  );
  writeFileSync(
    join(inDir, CORE_LICENSE_FILE),
    `MIT License\n\nCopyright (c) Test\n\n${MIT_LICENSE_BODY}\n`,
  );
  writeFileSync(join(inDir, "manifest.json"), JSON.stringify({ v: 1, files: [] }));

  writeFileSync(
    join(inDir, "node_modules/fake-wasm-pkg/package.json"),
    JSON.stringify({ name: "fake-wasm-pkg", version: "1.0.0", main: "index.cjs" }),
  );
  writeFileSync(
    join(inDir, "node_modules/fake-wasm-pkg/index.cjs"),
    'module.exports = { magic: "cjs-virtual-ok" };\n',
  );
  writeFileSync(
    join(inDir, "node_modules/fake-wasm-pkg/demo.wasm"),
    Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
  );

  writeFileSync(
    join(inDir, "dist/bundle/test-worker.js"),
    [
      'import { readFileSync } from "node:fs";',
      'import { dirname, join } from "node:path";',
      'import { fileURLToPath } from "node:url";',
      'import { parentPort } from "node:worker_threads";',
      "const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));",
      'const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));',
      "parentPort.postMessage({ workerPkgVersion: pkg.version, pipeEnv: process.env.PRIMUS_CORE_PIPE ?? null });",
      "",
    ].join("\n"),
  );

  writeFileSync(
    join(inDir, "extensions/primus-bundle.js"),
    'export const EXT_SECRET = "primus-extension-virtual-loaded";\n',
  );

  writeFileSync(
    join(inDir, "rpc-entry.js"),
    [
      'import { spawnSync } from "node:child_process";',
      'import fs from "node:fs";',
      'import { createRequire } from "node:module";',
      'import { dirname, join } from "node:path";',
      'import { fileURLToPath } from "node:url";',
      'import { Worker } from "node:worker_threads";',
      'import { EXT_SECRET } from "./extensions/primus-bundle.js";',
      "",
      "const root = dirname(fileURLToPath(import.meta.url));",
      "const req = createRequire(import.meta.url);",
      'if (process.argv.includes("--child")) {',
      '  const pkg = JSON.parse(fs.readFileSync(join(root, "package.json"), "utf8"));',
      "  console.log(JSON.stringify({ childOk: true, version: pkg.version, ext: EXT_SECRET }));",
      "  process.exit(0);",
      "}",
      "",
      'const pkg = JSON.parse(fs.readFileSync(join(root, "package.json"), "utf8"));',
      'const cjsMod = req("fake-wasm-pkg");',
      'const wasmPath = req.resolve("fake-wasm-pkg/demo.wasm");',
      "const wasmBytes = fs.readFileSync(wasmPath);",
      'const srcExists = fs.existsSync(join(root, "src"));',
      'const readFileWritable = Boolean(Object.getOwnPropertyDescriptor(fs, "readFileSync")?.writable);',
      "",
      "const workerRes = await new Promise((resolveWorker, rejectWorker) => {",
      '  const w = new Worker(new URL("./dist/bundle/test-worker.js", import.meta.url));',
      "  w.once('message', resolveWorker);",
      "  w.once('error', rejectWorker);",
      "});",
      "",
      "// 模拟 subagent 子 Core 派发：透传 --import + 经原生/回退管道安全交付密钥",
      'const bridge = globalThis[Symbol.for("primus.sealed.subagentPipe")];',
      "const childPipe = bridge.create();",
      "const childOut = await new Promise((resolveChild, rejectChild) => {",
      "  import('node:child_process').then(({ spawn }) => {",
      "    const child = spawn(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), '--child'], {",
      "      env: { ...process.env, PRIMUS_CORE_PIPE: childPipe.pipeName },",
      "      stdio: ['ignore', 'pipe', 'pipe'],",
      "    });",
      "    if (child.pid) bridge.arm(childPipe.id, child.pid);",
      "    let out = '';",
      "    let err = '';",
      "    child.stdout.on('data', (d) => { out += d; });",
      "    child.stderr.on('data', (d) => { err += d; });",
      "    child.once('error', (e) => { bridge.cancel(childPipe.id); rejectChild(e); });",
      "    child.once('close', (code) => resolveChild({ code, out: out.trim(), err: err.trim() }));",
      "  });",
      "});",
      "",
      "console.log(JSON.stringify({",
      "  pipeEnvLeaked: process.env.PRIMUS_CORE_PIPE ?? null,",
      "  version: pkg.version,",
      "  ext: EXT_SECRET,",
      "  cjsMagic: cjsMod.magic,",
      "  wasmHeaderHex: wasmBytes.subarray(0, 4).toString('hex'),",
      "  srcExists,",
      "  readFileWritable,",
      "  workerRes,",
      "  childRes: childOut.code === 0 ? JSON.parse(childOut.out) : childOut,",
      "}));",
      "",
    ].join("\n"),
  );
}

async function runSealedCoreCase(loaderMode: "native" | "js", loaderBin?: string) {
  const work = mkdtempSync(join(tmpdir(), `primus-seal-core-${loaderMode}-`));
  tempDirs.push(work);
  const inDir = join(work, "in");
  const outDir = join(work, "sealed");
  const metaFile = join(work, "meta.json");
  buildCoreFixture(inDir);

  const { meta } = sealCore({
    inDir,
    outDir,
    metaFile,
    loaderMode,
    loaderBin,
    obfuscateBoot: loaderMode === "js",
  });

  // 1. 输出目录绝不含业务 .js 或 manifest.json，且 core.dat 不含明文源码或路径
  const diskFiles = readdirSync(outDir).sort();
  if (loaderMode === "native") {
    expect(diskFiles).toEqual(["LICENSE", "boot.mjs", "core.dat", "primus_loader.node"]);
  } else {
    expect(diskFiles).toEqual(["LICENSE", "boot.mjs", "core.dat"]);
  }
  expect(meta.coreVersion).toBe("1.5.2");
  expect(meta.loaderMode).toBe(loaderMode);

  const datBytes = readFileSync(join(outDir, "core.dat"));
  expect(datBytes.subarray(0, 4).toString("ascii")).toBe("PRCD");
  expect(datBytes.includes(Buffer.from("primus-extension-virtual-loaded"))).toBe(false);
  expect(datBytes.includes(Buffer.from("rpc-entry.js"))).toBe(false);

  // 2. 无密钥管道时独立运行必须失败（防止脱离 Primus.exe 解包运行）
  const bootUrl = pathToFileURL(join(outDir, "boot.mjs")).href;
  const virtualEntry = join(outDir, "rpc-entry.js");
  const standalone = spawnSync(process.execPath, ["--import", bootUrl, virtualEntry], {
    env: { ...process.env, PRIMUS_CORE_PIPE: "" },
    encoding: "utf8",
  });
  expect(standalone.status).not.toBe(0);

  // 3. 通过一次性密钥管道启动：验证 ESM / CJS / WASM / fs / Worker Thread / 子 Agent 管道交付全通
  const keyBuf = Buffer.from(meta.keyHex, "hex");
  const pipe = await startOneShotKeyPipe(keyBuf);
  try {
    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
      (resolveRun, rejectRun) => {
        const child = spawn(process.execPath, ["--import", bootUrl, virtualEntry], {
          env: { ...process.env, PRIMUS_CORE_PIPE: pipe.pipeName },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => {
          stdout += d.toString("utf8");
        });
        child.stderr.on("data", (d) => {
          stderr += d.toString("utf8");
        });
        child.once("error", rejectRun);
        child.once("close", (code) => resolveRun({ code, stdout, stderr }));
      },
    );
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    const report = JSON.parse(result.stdout.trim());
    expect(report).toEqual({
      pipeEnvLeaked: null,
      version: "1.5.2",
      ext: "primus-extension-virtual-loaded",
      cjsMagic: "cjs-virtual-ok",
      wasmHeaderHex: "0061736d",
      srcExists: false,
      readFileWritable: true,
      workerRes: {
        workerPkgVersion: "1.5.2",
        pipeEnv: null,
      },
      childRes: {
        childOk: true,
        version: "1.5.2",
        ext: "primus-extension-virtual-loaded",
      },
    });
  } finally {
    pipe.close();
  }
}

describe("seal-core", () => {
  it("纯 JS 回退模式（零原生 DLL）：完整运行虚拟 ESM/CJS/WASM/Worker 与子 Agent 管道交付", async () => {
    await runSealedCoreCase("js");
  }, 20_000);

  const debugLoader = resolveCompiledLoaderPath({ profile: "debug" });
  const releaseLoader = resolveCompiledLoaderPath({ profile: "release" });
  const availableLoader = existsSync(releaseLoader)
    ? releaseLoader
    : existsSync(debugLoader)
      ? debugLoader
      : undefined;

  it.skipIf(!availableLoader)(
    "原生 Context-Aware N-API 加载器（primus_loader.node）：完整运行虚拟 ESM/CJS/WASM/Worker 与子 Agent PID 校验管道",
    async () => {
      await runSealedCoreCase("native", availableLoader);
    },
    20_000,
  );
});
