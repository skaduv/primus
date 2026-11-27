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
import http from "node:http";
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

/** 启动一个一次性密钥管道，在收到客户端读取后等待或忽略 1 字节 ACK 并关闭清理 */
async function startOneShotKeyPipe(keyBytes: Buffer): Promise<{
  pipeName: string;
  close: () => void;
}> {
  const token = randomBytes(9).toString("hex");
  const pipeName =
    process.platform === "win32"
      ? `\\\\.\\pipe\\primus-test-${token}`
      : join(tmpdir(), `pt-${token}.s`);

  let closed = false;
  let served = false;
  const server = net.createServer((sock) => {
    if (served || closed) {
      sock.destroy();
      return;
    }
    served = true;
    sock.write(keyBytes);
    const doneTimer = setTimeout(() => {
      sock.destroy();
      cleanup();
    }, 200);
    doneTimer.unref();
    sock.once("data", () => {
      clearTimeout(doneTimer);
      sock.end(() => cleanup());
    });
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

/** 模拟 Primus.exe 本地回环 `/internal/v1/sealed-pipe` 服务（供 `--loader js` 测试端到端调用） */
async function startMockMainPipeService(keyBytes: Buffer): Promise<{
  ipcUrl: string;
  ipcToken: string;
  close: () => Promise<void>;
}> {
  const ipcToken = randomBytes(16).toString("hex");
  let nextSlotId = 1;
  const slots = new Map<
    number,
    {
      pipeName: string;
      arm: (childPid: number, parentPid: number) => boolean;
      cancel: () => void;
    }
  >();

  const createSlot = async () => {
    const id = nextSlotId++;
    const tok = randomBytes(9).toString("hex");
    const pipeName =
      process.platform === "win32"
        ? `\\\\.\\pipe\\primus-ipc-${tok}`
        : join(tmpdir(), `pi-${tok}.s`);
    let armedPid: number | null = null;
    let closed = false;
    let served = false;
    const waitingSockets: net.Socket[] = [];

    const cleanup = () => {
      if (closed) return;
      closed = true;
      slots.delete(id);
      for (const s of waitingSockets.splice(0)) s.destroy();
      try {
        pipeSrv.close();
      } catch {}
      if (process.platform !== "win32") {
        try {
          rmSync(pipeName, { force: true });
        } catch {}
      }
    };

    const tryDeliver = (sock: net.Socket) => {
      if (served || closed || armedPid === null) return;
      served = true;
      sock.write(keyBytes);
      const t = setTimeout(() => {
        sock.destroy();
        cleanup();
      }, 200);
      t.unref();
      sock.once("data", () => {
        clearTimeout(t);
        sock.end(() => cleanup());
      });
    };

    const pipeSrv = net.createServer((sock) => {
      if (served || closed) {
        sock.destroy();
        return;
      }
      if (armedPid === null) {
        waitingSockets.push(sock);
        return;
      }
      tryDeliver(sock);
    });

    await new Promise<void>((res, rej) => {
      pipeSrv.once("error", rej);
      pipeSrv.listen(pipeName, () => {
        if (process.platform !== "win32") {
          try {
            chmodSync(pipeName, 0o600);
          } catch {}
        }
        res();
      });
    });

    slots.set(id, {
      pipeName,
      arm(childPid, parentPid) {
        if (closed || childPid <= 0 || parentPid <= 0 || childPid === parentPid) return false;
        if (process.platform === "linux") {
          try {
            const stat = readFileSync(`/proc/${childPid}/stat`, "utf8");
            const after = stat
              .slice(stat.lastIndexOf(")") + 2)
              .trim()
              .split(/\s+/);
            const ppid = Number(after[1]);
            if (ppid !== parentPid) return false;
          } catch {
            return false;
          }
        }
        armedPid = childPid;
        const first = waitingSockets.shift();
        for (const extra of waitingSockets.splice(0)) extra.destroy();
        if (first) tryDeliver(first);
        return true;
      },
      cancel: cleanup,
    });
    return { id, pipeName };
  };

  const httpSrv = http.createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${ipcToken}` || req.method !== "POST") {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end('{"error":"unauthorized"}');
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};

    if (req.url === "/internal/v1/sealed-pipe/create") {
      const slot = await createSlot();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(slot));
      return;
    }
    if (req.url === "/internal/v1/sealed-pipe/arm") {
      const slot = slots.get(Number(body.id));
      const ok = Boolean(slot?.arm(Number(body.childPid), Number(body.parentPid)));
      res.writeHead(ok ? 200 : 403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok }));
      return;
    }
    if (req.url === "/internal/v1/sealed-pipe/cancel") {
      slots.get(Number(body.id))?.cancel();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"ok":true}');
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((res) => httpSrv.listen(0, "127.0.0.1", () => res()));
  const addr = httpSrv.address() as net.AddressInfo;
  return {
    ipcUrl: `http://127.0.0.1:${addr.port}/internal/v1/sealed-pipe`,
    ipcToken,
    close: async () => {
      for (const s of slots.values()) s.cancel();
      await new Promise<void>((res) => httpSrv.close(() => res()));
    },
  };
}

function buildCoreFixture(inDir: string) {
  mkdirSync(join(inDir, "dist/bundle"), { recursive: true });
  mkdirSync(join(inDir, "extensions"), { recursive: true });
  mkdirSync(join(inDir, "node_modules/fake-wasm-pkg"), { recursive: true });
  mkdirSync(join(inDir, "node_modules/untyped-cjs-pkg"), { recursive: true });
  mkdirSync(join(inDir, "node_modules/dot-main-pkg"), { recursive: true });
  mkdirSync(join(inDir, "node_modules/dual-pkg"), { recursive: true });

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

  // 未声明 "type" 的依赖包即使在 ESM 根目录下也必须按 CommonJS 加载（不继承根包 type: module）
  writeFileSync(
    join(inDir, "node_modules/untyped-cjs-pkg/package.json"),
    JSON.stringify({ name: "untyped-cjs-pkg", version: "1.0.0" }),
  );
  writeFileSync(
    join(inDir, "node_modules/untyped-cjs-pkg/index.js"),
    'module.exports = { kind: "untyped-cjs-ok" };\n',
  );

  // main 为 "." 时不得触发无限递归
  writeFileSync(
    join(inDir, "node_modules/dot-main-pkg/package.json"),
    JSON.stringify({ name: "dot-main-pkg", version: "1.0.0", main: "." }),
  );
  writeFileSync(
    join(inDir, "node_modules/dot-main-pkg/index.js"),
    'module.exports = { dotMain: "dot-main-ok" };\n',
  );

  // 同时提供 import（含顶层 await）与 require 的双导出包 + exports 封装边界校验
  writeFileSync(
    join(inDir, "node_modules/dual-pkg/package.json"),
    JSON.stringify({
      name: "dual-pkg",
      version: "1.0.0",
      exports: {
        ".": {
          import: "./esm.mjs",
          require: "./cjs.cjs",
        },
      },
    }),
  );
  writeFileSync(
    join(inDir, "node_modules/dual-pkg/esm.mjs"),
    'await Promise.resolve();\nexport const entry = "dual-esm";\n',
  );
  writeFileSync(
    join(inDir, "node_modules/dual-pkg/cjs.cjs"),
    'module.exports = { entry: "dual-cjs" };\n',
  );
  writeFileSync(
    join(inDir, "node_modules/dual-pkg/unexported.cjs"),
    "module.exports = { secret: true };\n",
  );

  // ?query 与 ..config.js 边界文件
  writeFileSync(
    join(inDir, "rev-mod.js"),
    "export const urlSuffix = new URL(import.meta.url).search;\n",
  );
  writeFileSync(join(inDir, "..config.js"), 'export const dotDotCfg = "dotdot-ok";\n');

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
      'import fs from "node:fs";',
      'import { createRequire } from "node:module";',
      'import { dirname, join } from "node:path";',
      'import { fileURLToPath } from "node:url";',
      'import { Worker } from "node:worker_threads";',
      'import { EXT_SECRET } from "./extensions/primus-bundle.js";',
      'import { dotDotCfg } from "./..config.js";',
      'import { urlSuffix as rev1 } from "./rev-mod.js?rev=1";',
      'import { urlSuffix as rev2 } from "./rev-mod.js?rev=2";',
      'import { entry as dualEsm } from "dual-pkg";',
      "",
      "const root = dirname(fileURLToPath(import.meta.url));",
      "const req = createRequire(import.meta.url);",
      'if (process.argv.includes("--child")) {',
      '  const pkg = JSON.parse(fs.readFileSync(join(root, "package.json"), "utf8"));',
      "  console.log(JSON.stringify({ childOk: true, version: pkg.version, ext: EXT_SECRET }));",
      "  process.exit(0);",
      "}",
      "",
      'const pkgPath = join(root, "package.json");',
      'const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));',
      "const bigSt = fs.statSync(pkgPath, { bigint: true });",
      "const bigintOk = typeof bigSt.size === 'bigint' && bigSt.size > 0n;",
      "const dirBufs = fs.readdirSync(root, { encoding: 'buffer' });",
      "const readdirBufferOk = Array.isArray(dirBufs) && dirBufs.length > 0 && Buffer.isBuffer(dirBufs[0]);",
      "let writeFlagRejected = false;",
      "try { fs.readFileSync(pkgPath, { flag: 'r+' }); } catch (e) { writeFlagRejected = e.code === 'EACCES'; }",
      "",
      "const cbSingleCallOk = await new Promise((resolveCb) => {",
      "  let calls = 0;",
      "  queueMicrotask(() => {});",
      "  fs.readFile(pkgPath, 'utf8', () => {",
      "    calls += 1;",
      "    if (calls === 1) {",
      "      setTimeout(() => resolveCb(calls === 1), 15);",
      "      throw new Error('user-cb-boom');",
      "    }",
      "  });",
      "  process.once('uncaughtException', (err) => {",
      "    if (err && err.message === 'user-cb-boom') return;",
      "    throw err;",
      "  });",
      "});",
      "",
      'const cjsMod = req("fake-wasm-pkg");',
      'const untypedCjs = req("untyped-cjs-pkg");',
      'const dotMain = req("dot-main-pkg");',
      'const dualCjs = req("dual-pkg");',
      "let unexportedBlocked = false;",
      'try { req("dual-pkg/unexported.cjs"); } catch { unexportedBlocked = true; }',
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
      "// 通过受信任启动器派发密封子 Agent（不暴露任意 PID 绑定接口）",
      'const launcher = globalThis[Symbol.for("primus.sealed.subagentLauncher")];',
      "const childProc = await launcher.spawn(",
      "  process.execPath,",
      "  ['--import', launcher.bootUrl, fileURLToPath(import.meta.url), '--child'],",
      "  { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] },",
      ");",
      "const childOut = await new Promise((resolveChild, rejectChild) => {",
      "  let out = '';",
      "  let err = '';",
      "  childProc.stdout.on('data', (d) => { out += d; });",
      "  childProc.stderr.on('data', (d) => { err += d; });",
      "  childProc.once('error', rejectChild);",
      "  childProc.once('close', (code) => resolveChild({ code, out: out.trim(), err: err.trim() }));",
      "});",
      "",
      "console.log(JSON.stringify({",
      "  pipeEnvLeaked: process.env.PRIMUS_CORE_PIPE ?? null,",
      "  ipcEnvLeaked: process.env.PRIMUS_SEALED_IPC_TOKEN ?? null,",
      "  version: pkg.version,",
      "  ext: EXT_SECRET,",
      "  cjsMagic: cjsMod.magic,",
      "  untypedCjs: untypedCjs.kind,",
      "  dotMain: dotMain.dotMain,",
      "  dualEsm,",
      "  dualCjs: dualCjs.entry,",
      "  unexportedBlocked,",
      "  dotDotCfg,",
      "  revs: [rev1, rev2],",
      "  bigintOk,",
      "  readdirBufferOk,",
      "  writeFlagRejected,",
      "  cbSingleCallOk,",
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

  // 2. 无密钥管道时独立运行必须限时失败且非信号崩溃，并包含缺管道诊断
  const bootUrl = pathToFileURL(join(outDir, "boot.mjs")).href;
  const virtualEntry = join(outDir, "rpc-entry.js");
  const standalone = spawnSync(process.execPath, ["--import", bootUrl, virtualEntry], {
    env: { ...process.env, PRIMUS_CORE_PIPE: "" },
    encoding: "utf8",
    timeout: 15_000,
    killSignal: "SIGKILL",
  });
  expect(standalone.error).toBeUndefined();
  expect(standalone.signal).toBeNull();
  expect(typeof standalone.status).toBe("number");
  expect(standalone.status).not.toBe(0);
  expect(`${standalone.stderr}\n${standalone.stdout}`).toContain("缺少密封内核密钥管道名");

  // 3. 通过一次性密钥管道启动：验证全量虚拟文件系统、双包条件导出、Worker Thread 与受信任子 Agent 启动器
  const keyBuf = Buffer.from(meta.keyHex, "hex");
  const pipe = await startOneShotKeyPipe(keyBuf);
  const mockIpc = loaderMode === "js" ? await startMockMainPipeService(keyBuf) : undefined;
  try {
    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
      (resolveRun, rejectRun) => {
        const child = spawn(process.execPath, ["--import", bootUrl, virtualEntry], {
          env: {
            ...process.env,
            PRIMUS_CORE_PIPE: pipe.pipeName,
            ...(mockIpc
              ? {
                  PRIMUS_SEALED_IPC_URL: mockIpc.ipcUrl,
                  PRIMUS_SEALED_IPC_TOKEN: mockIpc.ipcToken,
                }
              : {}),
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        const timer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {}
          child.once("close", () => {
            rejectRun(new Error(`sealed core child timed out; stdout=${stdout}; stderr=${stderr}`));
          });
        }, 15_000);
        child.stdout.on("data", (d) => {
          stdout += d.toString("utf8");
        });
        child.stderr.on("data", (d) => {
          stderr += d.toString("utf8");
        });
        child.once("error", (err) => {
          clearTimeout(timer);
          rejectRun(err);
        });
        child.once("close", (code) => {
          clearTimeout(timer);
          resolveRun({ code, stdout, stderr });
        });
      },
    );
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    const report = JSON.parse(result.stdout.trim());
    expect(report).toEqual({
      pipeEnvLeaked: null,
      ipcEnvLeaked: null,
      version: "1.5.2",
      ext: "primus-extension-virtual-loaded",
      cjsMagic: "cjs-virtual-ok",
      untypedCjs: "untyped-cjs-ok",
      dotMain: "dot-main-ok",
      dualEsm: "dual-esm",
      dualCjs: "dual-cjs",
      unexportedBlocked: true,
      dotDotCfg: "dotdot-ok",
      revs: ["?rev=1", "?rev=2"],
      bigintOk: true,
      readdirBufferOk: true,
      writeFlagRejected: true,
      cbSingleCallOk: true,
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
    if (mockIpc) await mockIpc.close();
  }
}

describe("seal-core", () => {
  it("拒绝重叠的输入输出目录以保护明文输入", () => {
    const work = mkdtempSync(join(tmpdir(), "primus-seal-overlap-"));
    tempDirs.push(work);
    writeFileSync(join(work, "rpc-entry.js"), "console.log(1);\n");
    expect(() =>
      sealCore({
        inDir: work,
        outDir: work,
        loaderMode: "js",
        obfuscateBoot: false,
      }),
    ).toThrow(/不得相同或互为父子目录/);
    expect(() =>
      sealCore({
        inDir: work,
        outDir: join(work, "nested-out"),
        loaderMode: "js",
        obfuscateBoot: false,
      }),
    ).toThrow(/不得相同或互为父子目录/);
  });

  it("纯 JS 回退模式（零原生 DLL）：完整运行虚拟 ESM/CJS/双包条件导出/WASM/Worker 与主进程 PID 校验子管道", async () => {
    await runSealedCoreCase("js");
  }, 25_000);

  const debugLoader = resolveCompiledLoaderPath({ profile: "debug" });
  const releaseLoader = resolveCompiledLoaderPath({ profile: "release" });
  const availableLoader = existsSync(releaseLoader)
    ? releaseLoader
    : existsSync(debugLoader)
      ? debugLoader
      : undefined;

  it.skipIf(!availableLoader)(
    "原生 Context-Aware N-API 加载器（primus_loader.node）：完整运行虚拟 ESM/CJS/双包条件导出/WASM/Worker 与内核子进程句柄绑定管道",
    async () => {
      await runSealedCoreCase("native", availableLoader);
    },
    25_000,
  );
});
