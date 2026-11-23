#!/usr/bin/env node
// 能力市场 MCP 的预打包与冒烟（ADR 0024 第 6 节第 2、3 步）。在 .github/workflows/market.yml 的 mcp 作业里，
// 于对应架构的 Windows 运行器（x64：windows-2025，ARM64：windows-11-arm）上、用与发布版相同的内置运行时运行：
//
//   node scripts/market-mcp.mjs prepare --arch <x64|arm64> --runtime dist/runtime --out market-prebuilt
//   node scripts/market-mcp.mjs smoke --arch <x64|arm64> --runtime dist/runtime --prebuilt market-prebuilt
//     [--core dist/agent-core]
//
// - prepare：把每个 MCP 的 server/（不含 . 开头的项与依赖目录）复制到 `<out>/<arch>/<名>/`，有依赖的再装依赖：
//   Node 用运行器上的 npm 执行 `npm ci --omit=dev --ignore-scripts`（内置 node.exe 没有 npm；不跑安装脚本，原生模块
//   须以预编译的可选依赖提供）；Python 用内置 `python.exe -m pip install --target site-packages --no-compile
//   --only-binary=:all:`（只装轮子、不写字节码）。生成器 build-market.mjs 再核对源码一致、按架构打包。
// - smoke：用生成器同一套校验读出每个 MCP 的模板，按 `@primus/protocol` 的 marketMcpServerEntry 合成与用户机器上
//   完全相同的 mcp.json 条目（声明的环境变量填占位值），然后
//   1. 直接按 MCP stdio 协议拉起：initialize → tools/list，至少列出一个工具；
//   2. 给出 --core 时再用 Core 命令行 `cli.js mcp list --json`（临时的 PRIMUS_CODING_AGENT_DIR）实测：
//      状态为 connected 且列出工具。
//   任何一个 MCP 失败即退出码 1。
// 单测：scripts/market-mcp.test.ts（用当前 node 实测示例条目）。

import { spawn, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { localized, MARKET_ARCHES, marketMcpServerEntry } from "../packages/protocol/src/market.ts";
import { buildMarket, DEP_DIRS } from "./build-market.mjs";

/** 冒烟时给声明的环境变量填的占位值（不是真实 Key；需要 Key 的 MCP 在 tools/list 阶段不应校验它） */
export const SMOKE_PLACEHOLDER = "primus-smoke-placeholder";
const SMOKE_TIMEOUT_MS = 30_000;

/** 内置运行时的可执行文件（Windows 运行器上的 dist/runtime 布局，与薄壳 CoreLayout 一致） */
export function runtimeExe(runtimeDir, runtime) {
  return runtime === "python"
    ? join(runtimeDir, "python", "python.exe")
    : join(runtimeDir, "node.exe");
}

/** 装依赖的命令：返回 [程序, 参数] 列表；没有依赖时为空 */
export function prepareCommands(runtime, { runtimeDir, hasDeps }) {
  if (!hasDeps) return [];
  if (runtime === "node")
    return [
      [
        process.platform === "win32" ? "npm.cmd" : "npm",
        ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"],
      ],
    ];
  return [
    [
      runtimeExe(runtimeDir, "python"),
      [
        "-m",
        "pip",
        "install",
        "--target",
        DEP_DIRS.python,
        "--no-compile",
        "--only-binary=:all:",
        "--no-input",
        "--disable-pip-version-check",
        "-r",
        "requirements.txt",
      ],
    ],
  ];
}

/** server/ 的内容是否需要装依赖（与生成器的判断一致：有 dependencies 或 requirements.txt 非空） */
export function hasDeps(serverDir, runtime) {
  if (runtime === "node") {
    const file = join(serverDir, "package.json");
    if (!existsSync(file)) return false;
    try {
      return Object.keys(JSON.parse(readText(file)).dependencies ?? {}).length > 0;
    } catch {
      return false;
    }
  }
  const req = join(serverDir, "requirements.txt");
  return (
    existsSync(req) &&
    readText(req)
      .split(/\r?\n/)
      .some((l) => l.replace(/#.*$/, "").trim())
  );
}

/** 读 UTF-8 文本（去掉 BOM） */
function readText(file) {
  return readFileSync(file, "utf8").replace(/^\uFEFF/, "");
}

/** 列出仓库里支持 `arch` 的 MCP 条目与模板（经生成器同一套校验，含预装副本的核对） */
export function mcpEntries(root, prebuilt, arch) {
  const { index } = buildMarket({ root, generatedAt: 0, prebuilt, onlyArch: arch });
  return index.entries
    .filter((e) => e.kind === "mcp")
    .map((e) => ({ name: e.name, title: localized(e.title), template: e.versions[0].mcp }));
}

/** prepare：复制 server/ 并装依赖到 `<out>/<arch>/<名>/` */
export function prepare({ root, arch, runtimeDir, out, run = runSync }) {
  const mcpRoot = join(root, "mcp");
  const names = existsSync(mcpRoot)
    ? readdirSync(mcpRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.name.startsWith("."))
        .map((d) => d.name)
        .sort()
    : [];
  const done = [];
  for (const name of names) {
    const server = join(mcpRoot, name, "server");
    if (!existsSync(server)) continue;
    const runtime = /^\s*runtime:\s*python\s*$/m.test(readText(join(mcpRoot, name, "market.yaml")))
      ? "python"
      : "node";
    const dest = join(out, arch, name);
    rmSync(dest, { recursive: true, force: true });
    mkdirSync(dest, { recursive: true });
    cpSync(server, dest, {
      recursive: true,
      filter: (src) => {
        const base = src.split(/[\\/]/).pop() ?? "";
        return (
          src === server ||
          (!base.startsWith(".") &&
            !Object.values(DEP_DIRS).includes(base) &&
            base !== "__pycache__")
        );
      },
    });
    for (const [cmd, args] of prepareCommands(runtime, {
      runtimeDir,
      hasDeps: hasDeps(dest, runtime),
    }))
      run(cmd, args, dest);
    done.push(name);
  }
  return done;
}

function runSync(cmd, args, cwd) {
  // Windows 上的 npm.cmd 只能经 shell 拉起（Node 不再直接执行 .cmd）；参数都是上面写死的常量
  const shell = process.platform === "win32" && cmd.endsWith(".cmd");
  const r = spawnSync(cmd, args, { cwd, stdio: "inherit", shell });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} 失败（退出码 ${r.status}）`);
}

/** 冒烟用的 mcp.json 条目：声明的环境变量都填占位值 */
export function smokeEntry(template, dir, command) {
  const values = Object.fromEntries(
    Object.keys(template.env ?? {}).map((k) => [k, SMOKE_PLACEHOLDER]),
  );
  return marketMcpServerEntry(template, dir, command, values);
}

/**
 * 直接按 MCP stdio 协议冒烟：拉起条目里的命令，initialize → notifications/initialized → tools/list，
 * 返回工具名列表；超时、进程提前退出或返回错误时抛出
 */
export function smokeStdio(entry, timeoutMs = SMOKE_TIMEOUT_MS) {
  return new Promise((resolvePromise, reject) => {
    const env = { ...process.env, ...(entry.env ?? {}) };
    delete env.NODE_OPTIONS;
    const child = spawn(entry.command, entry.args ?? [], {
      cwd: entry.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let buf = "";
    let stderr = "";
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      if (err) reject(err);
      else resolvePromise(value);
    };
    const timer = setTimeout(
      () => finish(new Error(`${timeoutMs / 1000} 秒内没有完成握手与 tools/list`)),
      timeoutMs,
    );
    const send = (msg) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
    child.on("error", (e) => finish(new Error(`无法启动：${e.message}`)));
    child.on("exit", (code) =>
      finish(new Error(`进程提前退出（${code}）${stderr ? `：${stderr.trim().slice(-500)}` : ""}`)),
    );
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    child.stdout.on("data", (d) => {
      buf += d;
      let at = buf.indexOf("\n");
      while (at >= 0) {
        const line = buf.slice(0, at).trim();
        buf = buf.slice(at + 1);
        at = buf.indexOf("\n");
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          finish(new Error(`stdout 出现非 JSON-RPC 内容：${line.slice(0, 200)}`));
          return;
        }
        if (msg.error) {
          finish(
            new Error(
              `${msg.id === 1 ? "initialize" : "tools/list"} 返回错误：${msg.error.message}`,
            ),
          );
          return;
        }
        if (msg.id === 1) {
          send({ method: "notifications/initialized" });
          send({ id: 2, method: "tools/list", params: {} });
        } else if (msg.id === 2) {
          const tools = Array.isArray(msg.result?.tools)
            ? msg.result.tools.map((t) => t?.name)
            : [];
          finish(
            null,
            tools.filter((t) => typeof t === "string"),
          );
        }
      }
    });
    send({
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "primus-market-smoke", version: "1.0.0" },
      },
    });
  });
}

/** Core `mcp list --json` 的输出里，指定服务器是否已连接并列出了工具；返回错误说明或 null */
export function checkCoreList(stdout, name) {
  const start = stdout.indexOf("{");
  let value;
  try {
    value = JSON.parse(stdout.slice(start));
  } catch {
    return "Core 命令行的输出不是 JSON";
  }
  const server = (value?.servers ?? []).find((s) => s?.name === name);
  if (!server)
    return `Core 没有列出 ${name}（配置错误：${(value?.errors ?? []).join("；") || "无"}）`;
  if (server.state !== "connected")
    return `Core 连接 ${name} 的状态为 ${server.state}${server.error ? `：${server.error}` : ""}`;
  if (!Array.isArray(server.tools) || !server.tools.length)
    return `Core 没有从 ${name} 列出任何工具`;
  return null;
}

/** 用 Core 命令行实测：临时的 Core 用户目录里只放这一个服务器 */
function smokeCore(name, entry, { node, core }) {
  const agentDir = mkdtempSync(join(tmpdir(), "primus-market-smoke-"));
  try {
    writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { [name]: entry } }));
    const env = {
      ...process.env,
      PRIMUS_CODING_AGENT_DIR: agentDir,
      PRIMUS_SKIP_VERSION_CHECK: "1",
    };
    delete env.NODE_OPTIONS;
    const r = spawnSync(node, [join(core, "cli.js"), "mcp", "list", "--json"], {
      cwd: agentDir,
      env,
      encoding: "utf8",
      timeout: 120_000,
      windowsHide: true,
    });
    return checkCoreList(r.stdout ?? "", name);
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
  }
}

/** smoke：逐个冒烟，返回 [{ name, tools?, error? }] */
export async function smoke({ root, arch, runtimeDir, prebuilt, core, command }) {
  const results = [];
  for (const { name, template } of mcpEntries(root, prebuilt, arch)) {
    const dir = resolve(prebuilt, arch, name);
    const exe = command?.(template.runtime) ?? runtimeExe(runtimeDir, template.runtime);
    const entry = smokeEntry(template, dir, exe);
    try {
      const tools = await smokeStdio(entry);
      if (!tools.length) throw new Error("tools/list 没有返回任何工具");
      if (core) {
        const err = smokeCore(name, entry, { node: runtimeExe(runtimeDir, "node"), core });
        if (err) throw new Error(err);
      }
      results.push({ name, tools });
    } catch (e) {
      results.push({ name, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return results;
}

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (command !== "prepare" && command !== "smoke")
    throw new Error("用法：market-mcp.mjs prepare|smoke …");
  const known = {
    "--arch": "arch",
    "--runtime": "runtimeDir",
    "--out": "out",
    "--prebuilt": "prebuilt",
    "--core": "core",
    "--root": "root",
  };
  const opts = { command };
  for (let i = 0; i < rest.length; i++) {
    const key = known[rest[i]];
    if (!key || i + 1 >= rest.length) throw new Error(`未知参数或缺少值：${rest[i]}`);
    opts[key] = rest[++i];
  }
  if (!MARKET_ARCHES.includes(opts.arch))
    throw new Error(`--arch 应为 ${MARKET_ARCHES.join(" 或 ")}`);
  if (!opts.runtimeDir) throw new Error("缺少 --runtime");
  if (command === "prepare" && !opts.out) throw new Error("prepare 需要 --out");
  if (command === "smoke" && !opts.prebuilt) throw new Error("smoke 需要 --prebuilt");
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const root = resolve(opts.root ?? fileURLToPath(new URL("..", import.meta.url)));
  const runtimeDir = resolve(opts.runtimeDir);
  if (opts.command === "prepare") {
    const done = prepare({ root, arch: opts.arch, runtimeDir, out: resolve(opts.out) });
    console.error(`✓ ${opts.arch}：预装 ${done.length} 个 MCP（${done.join("、") || "无"}）`);
    return;
  }
  const results = await smoke({
    root,
    arch: opts.arch,
    runtimeDir,
    prebuilt: resolve(opts.prebuilt),
    core: opts.core ? resolve(opts.core) : undefined,
  });
  let failed = 0;
  for (const r of results) {
    if (r.error) {
      failed++;
      console.error(`✗ ${r.name}：${r.error}`);
    } else console.error(`✓ ${r.name}：${r.tools.join("、")}`);
  }
  if (failed) process.exit(1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
