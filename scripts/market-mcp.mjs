#!/usr/bin/env node
// 能力市场 MCP 的预打包与冒烟（ADR 0024 第 6 节第 2、3 步）。在发布仓 market.yml 的 mcp 作业里，
// 于对应架构的 Windows 运行器（x64：windows-2025，ARM64：windows-11-arm）上、用与发布版相同的内置运行时运行：
//
//   node scripts/market-mcp.mjs prepare --root <发布仓> --arch <x64|arm64> --runtime dist/runtime --out market-prebuilt
//   node scripts/market-mcp.mjs smoke --root <发布仓> --arch <x64|arm64> --runtime dist/runtime --prebuilt market-prebuilt
//     [--core dist/agent-core] [--published <已发布 Release 的下载地址>]
//   （publish 作业：node scripts/build-market.mjs --root <发布仓> … --prebuilt market-prebuilt --smoked market-prebuilt）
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
//   冒烟对象由“发布计划”决定：带上 --published 的已发布索引跑一次生成器（与 publish 作业同一套判断，先决定沿用
//   再查新包大小），发布新包的条目把生成器输出的 ZIP 解压到独立目录后冒烟（冒烟的就是要上传的字节，压缩时排除的
//   文件如 node_modules/.bin 不会让冒烟误过），沿用已发布包的条目下载、核对大小与 SHA-256、解压后同样冒烟。
//   全部通过后把新包的文件名与 SHA-256 写进 `<prebuilt>/<arch>/smoked-<arch>.json`，随预装工件交给 publish 作业，
//   生成器（--smoked）只发布与之一致的字节。任何一个 MCP 失败即退出码 1（mcp 作业失败，publish 作业不会运行）。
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
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { crc32 } from "node:zlib";
import { SUPPORTED_PROTOCOL_VERSIONS } from "../agent-core/packages/mcp/src/protocol/types.ts";
import {
  localized,
  MARKET_ARCHES,
  MARKET_PACKAGE_LIMITS,
  marketMcpServerEntry,
} from "../packages/protocol/src/market.ts";
import {
  archivePathOk,
  buildMarket,
  DEP_DIRS,
  manifestArches,
  nodeDependencyNames,
  parsePythonRequirements,
  readManifest,
  resolveMarketRoot,
  smokedFile,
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
  return existsSync(req) && parsePythonRequirements(readText(req)).lines.length > 0;
}

/** 读 UTF-8 文本（去掉 BOM） */
function readText(file) {
  return readFileSync(file, "utf8").replace(/^\uFEFF/, "");
}

/**
 * 本次发布对 `arch` 的计划：与 publish 作业的生成器同一次判断（带上已发布的索引 `previous`，没有时为首次发布）——
 * 先决定沿用，只对要发布的新包检查大小。返回支持 `arch` 的每个 MCP：{ name, title, version, template, pkg,
 * zip }，`zip` 为要发布的新包字节（生成器的输出），沿用已发布的包时为 null（`pkg` 是已发布的那个）
 */
export function smokePlan({ root, prebuilt, arch, previous }) {
  const { index, files, currentVersions } = buildMarket({
    root,
    generatedAt: 0,
    prebuilt,
    onlyArch: arch,
    previous: previous ?? undefined,
  });
  const output = new Map(files.map((f) => [f.name, f.data]));
  return index.entries
    .filter((e) => e.kind === "mcp")
    .map((e) => {
      const currentVer = currentVersions.get(e.name);
      if (!currentVer) throw new Error(`发布计划缺少 MCP 条目 ${e.name} 的当前版本`);
      const v = e.versions.find((x) => x.version === currentVer);
      if (!v) throw new Error(`发布计划的索引中找不到 ${e.name} ${currentVer}`);
      const pkg = v.packages[arch];
      return {
        name: e.name,
        title: localized(e.title),
        version: v.version,
        template: v.mcp,
        pkg,
        zip: output.get(pkg.file) ?? null,
      };
    });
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
    if (runtime === "python") {
      const req = join(dest, "requirements.txt");
      if (existsSync(req)) {
        const { invalidLines } = parsePythonRequirements(readText(req));
        if (invalidLines.length)
          throw new Error(
            `mcp/${name}/server/requirements.txt 第 ${invalidLines[0]} 行应写成 包名==版本（锁定精确版本）`,
          );
      }
    }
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
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    let buf = "";
    let stderr = "";
    let settled = false;
    let closed = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const done = () => (err ? reject(err) : resolvePromise(value));
      if (closed) return done();
      // 等进程真正退出、释放文件后再交回结果（Windows 上解压目录随后要删除）；最多等 5 秒
      const wait = setTimeout(done, 5000);
      child.once("close", () => {
        clearTimeout(wait);
        done();
      });
      child.kill();
    };
    const timer = setTimeout(
      () => finish(new Error(`${timeoutMs / 1000} 秒内没有完成握手与 tools/list`)),
      timeoutMs,
    );
    const send = (msg) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
    child.on("error", (e) => finish(new Error(`无法启动：${e.message}`)));
    child.stdin.on("error", (e) => finish(new Error(`无法写入 stdin：${e.message}`)));
    // 等 close（而非 exit）：保证 stdout / stderr 的 data 与 end 全部派发完后再判定进程提前退出，
    // 避免缺少换行结尾的残余帧与 exit 竞态
    child.on("close", (code) => {
      closed = true;
      stderr += stderrDecoder.end();
      finish(new Error(`进程提前退出（${code}）${stderr ? `：${stderr.trim().slice(-500)}` : ""}`));
    });
    child.stderr.on("data", (d) => {
      stderr += typeof d === "string" ? d : stderrDecoder.write(d);
    });
    const handleLine = (line) => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        finish(new Error(`stdout 出现非 JSON-RPC 内容：${line.slice(0, 200)}`));
        return false;
      }
      if (!msg || typeof msg !== "object" || Array.isArray(msg) || msg.jsonrpc !== "2.0") {
        finish(new Error(`stdout 出现无效 JSON-RPC 信封：${line.slice(0, 200)}`));
        return false;
      }
      // 服务器发来的请求或通知（有 method）：握手期间可能 ping，按规范回空结果；别的请求回“不支持”，通知忽略
      if (typeof msg.method === "string") {
        if (msg.id !== undefined && msg.id !== null)
          send(
            msg.method === "ping"
              ? { id: msg.id, result: {} }
              : { id: msg.id, error: { code: -32601, message: "Method not found" } },
          );
        return true;
      }
      if (msg.error) {
        finish(
          new Error(
            `${msg.id === 1 ? "initialize" : "tools/list"} 返回错误：${msg.error?.message ?? String(msg.error)}`,
          ),
        );
        return false;
      }
      if (msg.id === 1) {
        // 握手须真正完成：返回客户端支持的协议版本，并声明非 null 非数组对象的 tools 能力
        const result = msg.result;
        if (
          typeof result?.protocolVersion !== "string" ||
          !SUPPORTED_PROTOCOL_VERSIONS.includes(result.protocolVersion)
        ) {
          finish(
            new Error(
              `initialize 返回的 protocolVersion 不受支持：${String(result?.protocolVersion ?? "")}`,
            ),
          );
          return false;
        }
        const toolsCap = result.capabilities?.tools;
        if (!toolsCap || typeof toolsCap !== "object" || Array.isArray(toolsCap)) {
          finish(new Error("initialize 返回的 capabilities 没有声明 tools"));
          return false;
        }
        send({ method: "notifications/initialized" });
        send({ id: 2, method: "tools/list", params: {} });
      } else if (msg.id === 2) {
        const tools = Array.isArray(msg.result?.tools) ? msg.result.tools.map((t) => t?.name) : [];
        finish(
          null,
          tools.filter((t) => typeof t === "string"),
        );
        return false;
      }
      return true;
    };
    child.stdout.on("data", (d) => {
      buf += typeof d === "string" ? d : stdoutDecoder.write(d);
      let at = buf.indexOf("\n");
      while (at >= 0) {
        const line = buf.slice(0, at).trim();
        buf = buf.slice(at + 1);
        at = buf.indexOf("\n");
        if (!line) continue;
        if (!handleLine(line)) return;
      }
    });
    child.stdout.on("end", () => {
      buf += stdoutDecoder.end();
      const trailing = buf.trim();
      buf = "";
      // MCP stdio 传输要求消息以 LF 分帧：流结束时若仍有非空残余，判定为未完成的帧而不是合法响应
      if (trailing)
        finish(new Error(`stdout 结束时存在未以换行结尾的残余帧：${trailing.slice(0, 200)}`));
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
    removeQuietly(agentDir);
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

/**
 * smoke：按发布计划逐个冒烟（`previous` 为已发布的 index.json 原文对象，没有时为首次发布；`download(file)` 取已发布的
 * 附件，返回字节或 null）。新包解压生成器输出的 ZIP、沿用的包解压下载并核对过的 ZIP，都在独立目录里冒烟。
 * 返回 [{ name, reused?, tools?, error?, file?, sha256? }]（新包带文件名与 SHA-256，写进冒烟记录）
 */
export async function smoke({
  root,
  arch,
  runtimeDir,
  prebuilt,
  core,
  command,
  previous = null,
  download = async () => null,
}) {
  const results = [];
  const work = mkdtempSync(join(tmpdir(), "primus-market-smoke-pkg-"));
  try {
    for (const { name, template, pkg, zip } of smokePlan({ root, prebuilt, arch, previous })) {
      const reused = zip === null;
      try {
        let data = zip;
        if (reused) {
          data = await download(pkg.file);
          if (!data) throw new Error(`已发布的 Release 上没有 ${pkg.file}`);
          if (data.length !== pkg.size || sha256(data) !== pkg.sha256)
            throw new Error(`已发布的 ${pkg.file} 大小或 SHA-256 与索引不符`);
        }
        const dir = join(work, name);
        extractPackage(data, dir);
        const tools = await smokeOne(name, template, dir, { runtimeDir, core, command });
        results.push({
          name,
          ...(reused ? { reused: true } : {}),
          tools,
          file: pkg.file,
          sha256: pkg.sha256,
        });
      } catch (e) {
        results.push(
          reused
            ? { name, reused: true, error: `沿用的已发布安装包 ${pkg.file}：${errorMessage(e)}` }
            : { name, error: errorMessage(e) },
        );
      }
    }
  } finally {
    removeQuietly(work);
  }
  return results;
}

/**
 * 冒烟记录：通过冒烟的安装包（新包与沿用的已发布包）→ SHA-256。publish 作业的生成器只发布、只沿用与之一致的字节，
 * 两个作业之间 Release 上的索引即使变了也不会带出没冒烟过的包
 */
export function smokedRecord(results) {
  return Object.fromEntries(
    results.filter((r) => !r.error && r.file).map((r) => [r.file, r.sha256]),
  );
}

/** 删除临时目录：Windows 上刚退出的进程可能还占着文件，重试几次；仍删不掉只告警，不让已通过的冒烟失败 */
function removeQuietly(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (e) {
    console.warn(`临时目录 ${dir} 没能删除：${errorMessage(e)}`);
  }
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
  const root = resolveMarketRoot(opts.root);
  const runtimeDir = resolve(opts.runtimeDir);
  if (opts.command === "prepare") {
    const done = prepare({ root, arch: opts.arch, runtimeDir, out: resolve(opts.out) });
    console.error(`✓ ${opts.arch}：预装 ${done.length} 个 MCP（${done.join("、") || "无"}）`);
    return;
  }
  // 已发布的索引：404（Release 或索引还不存在）为首次发布，没有可沿用的包；其他错误一律失败
  const raw = opts.published
    ? await fetchPublished(opts.published, "index.json", MAX_PUBLISHED_INDEX)
    : null;
  const prebuilt = resolve(opts.prebuilt);
  const results = await smoke({
    root,
    arch: opts.arch,
    runtimeDir,
    prebuilt,
    core: opts.core ? resolve(opts.core) : undefined,
    previous: raw ? JSON.parse(raw.toString("utf8")) : null,
    download: (file) =>
      opts.published
        ? fetchPublished(opts.published, file, MARKET_PACKAGE_LIMITS.mcp)
        : Promise.resolve(null),
  });
  let failed = 0;
  for (const r of results) {
    const label = r.reused ? `${r.name}（沿用的已发布包）` : r.name;
    if (r.error) {
      failed++;
      console.error(`✗ ${label}：${r.error}`);
    } else console.error(`✓ ${label}：${r.tools.join("、")}`);
  }
  if (failed) process.exit(1);
  // 全部通过才写冒烟记录：publish 作业只发布这里记下的新包字节
  const record = join(prebuilt, opts.arch, smokedFile(opts.arch));
  mkdirSync(dirname(record), { recursive: true });
  writeFileSync(record, `${JSON.stringify(smokedRecord(results), null, 2)}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
