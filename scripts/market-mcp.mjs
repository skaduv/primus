#!/usr/bin/env node
// 能力市场 MCP 的预打包与冒烟（ADR 0024 第 6 节第 2、3 步）。在 .github/workflows/market.yml 的 mcp 作业里，
// 于对应架构的 Windows 运行器（x64：windows-2025，ARM64：windows-11-arm）上、用与发布版相同的内置运行时运行：
//
//   node scripts/market-mcp.mjs prepare --arch <x64|arm64> --runtime dist/runtime --out market-prebuilt
//   node scripts/market-mcp.mjs smoke --arch <x64|arm64> --runtime dist/runtime --prebuilt market-prebuilt
//     [--core dist/agent-core] [--published <已发布 Release 的下载地址>]
//
// - prepare：先用生成器同一个 YAML 解析读出每个 MCP 的 market.yaml，跳过不支持 `--arch` 的条目（`arch` 声明）；
//   再把 server/（不含 . 开头的项与依赖目录）复制到 `<out>/<arch>/<名>/`，有依赖的再装依赖：
//   Node 用运行器上的 npm 执行 `npm ci --omit=dev --ignore-scripts`（内置 node.exe 没有 npm；不跑安装脚本，原生模块
//   须以预编译的可选依赖提供）；Python 用内置 `python.exe -m pip install --target site-packages --no-compile
//   --only-binary=:all: --no-deps`（只装轮子、不写字节码、只装清单里锁定的包，传递依赖也要写进 requirements.txt）。生成器 build-market.mjs 再核对源码一致、按架构打包。
// - smoke：用生成器同一套校验读出每个 MCP 的模板，按 `@primus/protocol` 的 marketMcpServerEntry 合成与用户机器上
//   完全相同的 mcp.json 条目（声明的环境变量填占位值），然后
//   1. 直接按 MCP stdio 协议拉起：initialize → tools/list，至少列出一个工具；
//   2. 给出 --core 时再用 Core 命令行 `cli.js mcp list --json`（临时的 PRIMUS_CODING_AGENT_DIR）实测：
//      状态为 connected 且列出工具。
//   3. 给出 --published 时，发布会沿用的已发布安装包（同名同版本、源码 SHA-256 未变，生成器不重新打包）同样
//      下载、核对大小与 SHA-256、解压后做第 1、2 步，免得依赖或内置运行时变了而旧包已无法启动却照常发布。
//   任何一个 MCP 失败即退出码 1（mcp 作业失败，publish 作业不会运行）。
// 单测：scripts/market-mcp.test.ts（用当前 node 实测示例条目）。

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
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
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32 } from "node:zlib";
import {
  localized,
  MARKET_ARCHES,
  MARKET_PACKAGE_LIMITS,
  marketMcpServerEntry,
  parseMarketIndex,
} from "../packages/protocol/src/market.ts";
import {
  archivePathOk,
  buildMarket,
  DEP_DIRS,
  manifestArches,
  nodeDependencyNames,
  readManifest,
} from "./build-market.mjs";

/** 冒烟时给声明的环境变量填的占位值（不是真实 Key；需要 Key 的 MCP 在 tools/list 阶段不应校验它） */
export const SMOKE_PLACEHOLDER = "primus-smoke-placeholder";
const SMOKE_TIMEOUT_MS = 30_000;
/** 已发布索引的读取上限（与薄壳 market.rs 的 INDEX_MAX_BYTES 一致） */
const MAX_PUBLISHED_INDEX = 4 * 1024 * 1024;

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
        // 只装 requirements.txt 里锁定的包：传递依赖也必须逐个写进清单（包名==版本），不让 pip 现场解析出未锁定的版本
        "--no-deps",
        "--no-input",
        "--disable-pip-version-check",
        "-r",
        "requirements.txt",
      ],
    ],
  ];
}

/** server/ 的内容是否需要装依赖（与生成器的判断一致：有 dependencies / optionalDependencies 或 requirements.txt 非空） */
export function hasDeps(serverDir, runtime) {
  if (runtime === "node") {
    const file = join(serverDir, "package.json");
    if (!existsSync(file)) return false;
    try {
      return nodeDependencyNames(JSON.parse(readText(file))).length > 0;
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
    .map((e) => ({
      name: e.name,
      title: localized(e.title),
      version: e.versions[0].version,
      sourceSha256: e.versions[0].sourceSha256,
      template: e.versions[0].mcp,
    }));
}

/** prepare：复制 server/ 并装依赖到 `<out>/<arch>/<名>/`；清单不支持 `arch` 的条目跳过 */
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
    // 与生成器同一个 YAML 解析：带引号、行尾注释的写法也能读对；清单写错时由生成器报出具体问题
    let meta;
    try {
      meta = readManifest(join(mcpRoot, name));
    } catch (e) {
      throw new Error(
        `mcp/${name}/market.yaml 读不出或不是有效的 YAML（${e instanceof Error ? e.message : e}）`,
      );
    }
    const arches = manifestArches(meta);
    if (Array.isArray(arches) && !arches.includes(arch)) continue;
    const runtime = meta?.runtime === "python" ? "python" : "node";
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
          // 握手须真正完成：返回协商的协议版本，并声明 tools 能力
          const result = msg.result;
          if (typeof result?.protocolVersion !== "string" || !result.protocolVersion) {
            finish(new Error("initialize 没有返回协商的 protocolVersion"));
            return;
          }
          if (!result.capabilities || typeof result.capabilities.tools !== "object") {
            finish(new Error("initialize 返回的 capabilities 没有声明 tools"));
            return;
          }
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
    // 命令本身失败（无法启动、超时、非零退出）时不看 stdout：已输出的 connected 不代表连接测试完成
    if (r.error) return `Core 命令行无法运行：${r.error.message}`;
    if (r.status !== 0)
      return `Core 命令行以 ${r.status ?? r.signal} 退出${r.stderr ? `：${String(r.stderr).trim().slice(-500)}` : ""}`;
    return checkCoreList(r.stdout ?? "", name);
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
  }
}

/** 一个 MCP 的冒烟：stdio 握手与 tools/list，给出 core 时再用 Core 命令行实测；返回工具名，失败时抛出 */
async function smokeOne(name, template, dir, { runtimeDir, core, command }) {
  const exe = command?.(template.runtime) ?? runtimeExe(runtimeDir, template.runtime);
  const entry = smokeEntry(template, dir, exe);
  const tools = await smokeStdio(entry);
  if (!tools.length) throw new Error("tools/list 没有返回任何工具");
  if (core) {
    const err = smokeCore(name, entry, { node: runtimeExe(runtimeDir, "node"), core });
    if (err) throw new Error(err);
  }
  return tools;
}

const errorMessage = (e) => (e instanceof Error ? e.message : String(e));

/** smoke：逐个冒烟，返回 [{ name, tools?, error? }] */
export async function smoke({ root, arch, runtimeDir, prebuilt, core, command }) {
  const results = [];
  for (const { name, template } of mcpEntries(root, prebuilt, arch)) {
    try {
      const tools = await smokeOne(name, template, resolve(prebuilt, arch, name), {
        runtimeDir,
        core,
        command,
      });
      results.push({ name, tools });
    } catch (e) {
      results.push({ name, error: errorMessage(e) });
    }
  }
  return results;
}

/**
 * 发布时会沿用的已发布安装包：与生成器（build-market.mjs）的判断一致，同名同版本、已发布版本记下的 sourceSha256 与
 * 仓库源码相同，且已发布的版本有 `arch` 的包。返回 [{ name, template（仓库里当前的模板，即发布后索引里的写法）, pkg }]
 */
export function reusedPackages(entries, previous, arch) {
  const published = new Map(
    (previous?.entries ?? []).filter((e) => e.kind === "mcp").map((e) => [e.name, e]),
  );
  const out = [];
  for (const e of entries) {
    const same = published.get(e.name)?.versions.find((v) => v.version === e.version);
    const pkg = same?.packages?.[arch];
    if (pkg && same.sourceSha256 && same.sourceSha256 === e.sourceSha256)
      out.push({ name: e.name, template: e.template, pkg });
  }
  return out;
}

/**
 * 解压市场安装包（生成器写出的 stored zip，见 build-market.mjs 的 deterministicZip）到 `dest`：
 * 只接受不压缩的条目，路径须是安全的相对路径，逐个核对 CRC-32
 */
export function extractPackage(data, dest) {
  const fail = (m) => {
    throw new Error(`安装包无法解压：${m}`);
  };
  let eocd = -1;
  for (let at = data.length - 22; at >= Math.max(0, data.length - 22 - 0xffff); at--) {
    if (data.readUInt32LE(at) === 0x06054b50) {
      eocd = at;
      break;
    }
  }
  if (eocd < 0) fail("找不到中央目录");
  const count = data.readUInt16LE(eocd + 10);
  let at = data.readUInt32LE(eocd + 16);
  mkdirSync(dest, { recursive: true });
  for (let i = 0; i < count; i++) {
    if (at + 46 > data.length || data.readUInt32LE(at) !== 0x02014b50) fail("中央目录损坏");
    const flags = data.readUInt16LE(at + 8);
    const method = data.readUInt16LE(at + 10);
    const crc = data.readUInt32LE(at + 16);
    const size = data.readUInt32LE(at + 20);
    const nameLen = data.readUInt16LE(at + 28);
    const extraLen = data.readUInt16LE(at + 30);
    const commentLen = data.readUInt16LE(at + 32);
    const local = data.readUInt32LE(at + 42);
    const name = data.subarray(at + 46, at + 46 + nameLen).toString("utf8");
    at += 46 + nameLen + extraLen + commentLen;
    if (flags & 1 || method !== 0) fail(`${name} 不是未加密、未压缩的条目`);
    const isDir = name.endsWith("/");
    const path = isDir ? name.slice(0, -1) : name;
    if (!archivePathOk(path)) fail(`条目路径不安全：${name}`);
    const target = join(dest, ...path.split("/"));
    if (isDir) {
      mkdirSync(target, { recursive: true });
      continue;
    }
    if (local + 30 > data.length || data.readUInt32LE(local) !== 0x04034b50)
      fail(`${name} 的本地头损坏`);
    const start = local + 30 + data.readUInt16LE(local + 26) + data.readUInt16LE(local + 28);
    if (start + size > data.length) fail(`${name} 超出安装包末尾`);
    const body = data.subarray(start, start + size);
    if (crc32(body) !== crc) fail(`${name} 的 CRC-32 不符`);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, body);
  }
}

/** 从已发布的 Release（`base` 为下载地址）取附件；404 时返回 null */
export async function fetchPublished(base, file, maxBytes) {
  const res = await fetch(`${base.replace(/\/+$/, "")}/${encodeURIComponent(file)}`, {
    redirect: "follow",
    signal: AbortSignal.timeout(120_000),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`下载 ${file} 失败（HTTP ${res.status}）`);
  const data = Buffer.from(await res.arrayBuffer());
  if (data.length > maxBytes) throw new Error(`${file} 超过 ${maxBytes} 字节`);
  return data;
}

/**
 * 冒烟发布会沿用的已发布安装包（`previous` 为已发布的 index.json 原文对象，没有时什么也不做）：下载（`download(file)`
 * 返回字节或 null），核对大小与 SHA-256，解压到临时目录，再做与新包相同的冒烟。返回 [{ name, reused: true, tools?, error? }]
 */
export async function smokeReused({
  root,
  arch,
  runtimeDir,
  prebuilt,
  core,
  command,
  previous,
  download,
}) {
  if (!previous) return [];
  const parsed = parseMarketIndex(previous);
  if (!parsed.ok) throw new Error(`已发布的索引无法解析：${parsed.errors.join("；")}`);
  const reused = reusedPackages(mcpEntries(root, prebuilt, arch), parsed.index, arch);
  const results = [];
  const work = mkdtempSync(join(tmpdir(), "primus-market-reused-"));
  try {
    for (const { name, template, pkg } of reused) {
      try {
        const data = await download(pkg.file);
        if (!data) throw new Error(`已发布的 Release 上没有 ${pkg.file}`);
        if (data.length !== pkg.size || sha256(data) !== pkg.sha256)
          throw new Error(`已发布的 ${pkg.file} 大小或 SHA-256 与索引不符`);
        const dir = join(work, arch, name);
        extractPackage(data, dir);
        const tools = await smokeOne(name, template, dir, { runtimeDir, core, command });
        results.push({ name, reused: true, tools });
      } catch (e) {
        results.push({
          name,
          reused: true,
          error: `沿用的已发布安装包 ${pkg.file}：${errorMessage(e)}`,
        });
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  return results;
}

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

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
    "--published": "published",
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
  if (opts.published !== undefined && (command !== "smoke" || !/^https:\/\//.test(opts.published)))
    throw new Error("--published 只用于 smoke，应为 https 下载地址");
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
  const common = {
    root,
    arch: opts.arch,
    runtimeDir,
    prebuilt: resolve(opts.prebuilt),
    core: opts.core ? resolve(opts.core) : undefined,
  };
  const results = await smoke(common);
  if (opts.published) {
    // 已发布的索引：404（Release 或索引还不存在）为首次发布，没有可沿用的包；其他错误一律失败
    const raw = await fetchPublished(opts.published, "index.json", MAX_PUBLISHED_INDEX);
    const previous = raw ? JSON.parse(raw.toString("utf8")) : null;
    results.push(
      ...(await smokeReused({
        ...common,
        previous,
        download: (file) => fetchPublished(opts.published, file, MARKET_PACKAGE_LIMITS.mcp),
      })),
    );
  }
  let failed = 0;
  for (const r of results) {
    const label = r.reused ? `${r.name}（沿用的已发布包）` : r.name;
    if (r.error) {
      failed++;
      console.error(`✗ ${label}：${r.error}`);
    } else console.error(`✓ ${label}：${r.tools.join("、")}`);
  }
  if (failed) process.exit(1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
