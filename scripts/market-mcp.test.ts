import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildMarket, deterministicZip } from "./build-market.mjs";
import {
  checkCoreList,
  extractPackage,
  parseArgs,
  prepare,
  prepareCommands,
  runtimeExe,
  SMOKE_PLACEHOLDER,
  smoke,
  smokedRecord,
  smokeEntry,
  smokePlan,
  smokeStdio,
} from "./market-mcp.mjs";

const repoRoot = join(import.meta.dirname, "..");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), "primus-market-mcp-"));
  dirs.push(d);
  return d;
};
const write = (root: string, files: Record<string, string>) => {
  for (const [p, t] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), t);
  }
};
/** 仅包含零依赖官方示例（datetime 与 amap-weather）的固定市场目录，与仓库未来新增带依赖条目解耦 */
const officialExamplesRoot = () => {
  const root = temp();
  for (const name of ["datetime", "amap-weather"])
    cpSync(join(repoRoot, "mcp", name), join(root, "mcp", name), { recursive: true });
  return root;
};

describe("market-mcp：预装依赖与冒烟（ADR 0024 第 6 节第 2、3 步）", () => {
  it("装依赖的命令：Node 用 npm ci 不跑安装脚本，Python 用内置 pip 只装轮子", () => {
    expect(prepareCommands("node", { runtimeDir: "R", hasDeps: false })).toEqual([]);
    const [[npm, npmArgs]] = prepareCommands("node", { runtimeDir: "R", hasDeps: true });
    expect(npm).toMatch(/^npm(\.cmd)?$/);
    expect(npmArgs).toEqual(["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"]);
    const [[py, pyArgs]] = prepareCommands("python", { runtimeDir: "R", hasDeps: true });
    expect(py).toBe(join("R", "python", "python.exe"));
    expect(pyArgs).toEqual(
      expect.arrayContaining([
        "--target",
        "site-packages",
        "--no-compile",
        "--only-binary=:all:",
        "--no-deps",
      ]),
    );
    expect(runtimeExe("R", "node")).toBe(join("R", "node.exe"));
  });

  it("prepare：复制 server/（不含点文件与依赖目录），有依赖时在副本里装", () => {
    const root = temp();
    write(root, {
      "mcp/plain/market.yaml": "runtime: node\n",
      "mcp/plain/server/index.mjs": "x",
      "mcp/plain/server/.env": "SECRET=1",
      "mcp/plain/server/node_modules/x/a.js": "x",
      "mcp/deps/market.yaml": "runtime: node\n",
      "mcp/deps/server/index.mjs": "x",
      "mcp/deps/server/package.json": JSON.stringify({ dependencies: { a: "1.0.0" } }),
      "mcp/py/market.yaml": "title: x\nruntime: python\n",
      "mcp/py/server/server.py": "print(1)",
      "mcp/py/server/requirements.txt": "# 注释\nmcp==1.0.0\n",
      "mcp/README.md": "x",
    });
    const out = join(temp(), "prebuilt");
    const calls: [string, string[], string][] = [];
    const done = prepare({
      root,
      arch: "arm64",
      runtimeDir: "R",
      out,
      run: (cmd: string, args: string[], cwd: string) => calls.push([cmd, args, cwd]),
    });
    expect(done).toEqual(["deps", "plain", "py"]);
    expect(existsSync(join(out, "arm64/plain/index.mjs"))).toBe(true);
    expect(existsSync(join(out, "arm64/plain/.env"))).toBe(false);
    expect(existsSync(join(out, "arm64/plain/node_modules"))).toBe(false);
    expect(calls.map(([cmd, , cwd]) => [cmd.replace(/\.cmd$/, ""), cwd])).toEqual([
      ["npm", join(out, "arm64/deps")],
      [join("R", "python", "python.exe"), join(out, "arm64/py")],
    ]);
  });

  it("prepare：用 YAML 解析清单，按 arch 过滤（ARM64 跳过只支持 x64 的条目），带引号与行尾注释的 runtime 也认", () => {
    const root = temp();
    write(root, {
      "mcp/x64only/market.yaml": "runtime: python\narch: [x64]\n",
      "mcp/x64only/server/server.py": "print(1)",
      "mcp/x64only/server/requirements.txt": "mcp==1.0.0\n",
      "mcp/quoted/market.yaml": 'runtime: "python"\n',
      "mcp/quoted/server/server.py": "print(1)",
      "mcp/quoted/server/requirements.txt": "mcp==1.0.0\n",
      "mcp/comment/market.yaml": "runtime: python # 用内置 Python\narch:\n  - x64\n  - arm64\n",
      "mcp/comment/server/server.py": "print(1)",
      "mcp/comment/server/requirements.txt": "mcp==1.0.0\n",
      "mcp/node/market.yaml": "runtime: node\n",
      "mcp/node/server/index.mjs": "x",
      "mcp/node/server/package.json": JSON.stringify({ dependencies: { a: "1.0.0" } }),
    });
    const py = join("R", "python", "python.exe");
    const run = (arch: string) => {
      const out = join(temp(), "prebuilt");
      const calls: [string, string][] = [];
      const done = prepare({
        root,
        arch,
        runtimeDir: "R",
        out,
        run: (cmd: string, _args: string[], cwd: string) =>
          calls.push([cmd.replace(/\.cmd$/, ""), cwd]),
      });
      return { out, calls, done };
    };
    const arm = run("arm64");
    expect(arm.done).toEqual(["comment", "node", "quoted"]);
    expect(existsSync(join(arm.out, "arm64/x64only"))).toBe(false);
    expect(arm.calls).toEqual([
      [py, join(arm.out, "arm64/comment")],
      ["npm", join(arm.out, "arm64/node")],
      [py, join(arm.out, "arm64/quoted")],
    ]);
    const x64 = run("x64");
    expect(x64.done).toEqual(["comment", "node", "quoted", "x64only"]);
    expect(x64.calls).toContainEqual([py, join(x64.out, "x64/x64only")]);

    write(root, { "mcp/broken/market.yaml": "runtime: [\n", "mcp/broken/server/a.mjs": "x" });
    expect(() => run("x64")).toThrow("mcp/broken/market.yaml");
  });

  it("prepare：只有 optionalDependencies 的 Node 条目同样装依赖", () => {
    const root = temp();
    write(root, {
      "mcp/opt/market.yaml": "runtime: node\n",
      "mcp/opt/server/index.mjs": "x",
      "mcp/opt/server/package.json": JSON.stringify({ optionalDependencies: { a: "1.0.0" } }),
    });
    const calls: string[] = [];
    prepare({
      root,
      arch: "x64",
      runtimeDir: "R",
      out: join(temp(), "prebuilt"),
      run: (cmd: string) => calls.push(cmd.replace(/\.cmd$/, "")),
    });
    expect(calls).toEqual(["npm"]);
  });

  it("冒烟用的条目：声明的环境变量填占位值，与安装时的合成方式相同", () => {
    const entry = smokeEntry(
      {
        transport: "stdio",
        runtime: "node",
        entry: "index.mjs",
        env: { K: { required: true, secret: true } },
      },
      "/p/x64/demo",
      "/rt/node.exe",
    );
    expect(entry).toEqual({
      command: "/rt/node.exe",
      args: ["/p/x64/demo/index.mjs"],
      cwd: "/p/x64/demo",
      env: { K: SMOKE_PLACEHOLDER },
    });
  });

  it("示例 MCP 实测：按 stdio 协议握手并列出工具", async () => {
    const root = officialExamplesRoot();
    const out = join(temp(), "prebuilt");
    prepare({ root, arch: "x64", runtimeDir: "R", out, run: () => {} });
    const results = await smoke({
      root,
      arch: "x64",
      runtimeDir: "R",
      prebuilt: out,
      command: () => process.execPath,
    });
    const byName = Object.fromEntries(results.map((r: { name: string }) => [r.name, r]));
    // 首次发布：冒烟的是生成器输出的 ZIP（解压后），记下要发布的文件名与 SHA-256
    expect(byName.datetime).toMatchObject({
      name: "datetime",
      tools: ["current_time", "format_time", "date_diff"],
      file: "mcp-datetime-1.0.0-x64.zip",
    });
    expect(byName.datetime.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(byName["amap-weather"]).toMatchObject({
      name: "amap-weather",
      tools: ["weather_now", "weather_forecast"],
    });
    expect(Object.keys(smokedRecord(results)).sort()).toEqual(
      results.map((r: { file: string }) => r.file).sort(),
    );
  });

  it("沿用的已发布安装包：核对 SHA-256、解压后同样冒烟，启动不了或字节不符时失败", async () => {
    const server = readFileSync(join(repoRoot, "mcp/datetime/server/index.mjs"), "utf8");
    const root = temp();
    const yaml =
      "title: 时间\ndescription: x\nversion: 1.0.0\ncategory: life\nruntime: node\nentry: index.mjs\n";
    write(root, { "mcp/clock/market.yaml": yaml, "mcp/clock/server/index.mjs": server });
    const published = buildMarket({ root, generatedAt: 1 });
    const assets = new Map(
      published.files.map((f: { name: string; data: Buffer }) => [f.name, f.data]),
    );
    const base = {
      root,
      arch: "x64",
      runtimeDir: "R",
      command: () => process.execPath,
    };
    // 没有已发布的索引：首次发布，冒烟新包
    const [fresh] = await smoke({ ...base, previous: null });
    expect(fresh).toMatchObject({ name: "clock", file: "mcp-clock-1.0.0-x64.zip" });
    expect(fresh.reused).toBeUndefined();
    const ok = await smoke({
      ...base,
      previous: published.index,
      download: async (file: string) => assets.get(file) ?? null,
    });
    expect(ok).toEqual([
      {
        name: "clock",
        reused: true,
        tools: ["current_time", "format_time", "date_diff"],
        file: published.index.entries[0].versions[0].packages.x64.file,
        sha256: published.index.entries[0].versions[0].packages.x64.sha256,
      },
    ]);
    // 沿用的包同样记进冒烟记录（publish 只沿用冒烟过的字节）
    expect(smokedRecord(ok)).toEqual({
      [published.index.entries[0].versions[0].packages.x64.file]:
        published.index.entries[0].versions[0].packages.x64.sha256,
    });

    // 已发布的旧包（源码 SHA-256 与仓库相同、会被沿用）已经启动不了：失败
    const brokenRoot = temp();
    write(brokenRoot, {
      "mcp/clock/market.yaml": yaml,
      "mcp/clock/server/index.mjs": "process.exit(3);\n",
    });
    const broken = buildMarket({ root: brokenRoot, generatedAt: 1 });
    const brokenIndex = structuredClone(broken.index);
    brokenIndex.entries[0].versions[0].sourceSha256 =
      published.index.entries[0].versions[0].sourceSha256;
    const brokenAssets = new Map(
      broken.files.map((f: { name: string; data: Buffer }) => [f.name, f.data]),
    );
    const [bad] = await smoke({
      ...base,
      previous: brokenIndex,
      download: async (file: string) => brokenAssets.get(file) ?? null,
    });
    expect(bad).toMatchObject({ name: "clock", reused: true });
    expect(bad.error).toContain("提前退出");

    // 下载到的字节与索引不符、或 Release 上没有：失败
    const [tampered] = await smoke({
      ...base,
      previous: published.index,
      download: async () => Buffer.from("x"),
    });
    expect(tampered.error).toContain("SHA-256");
    const [gone] = await smoke({ ...base, previous: published.index, download: async () => null });
    expect(gone.error).toContain("没有");

    // 版本升了（源码变了）：不沿用，冒烟新包，不下载旧包
    write(root, { "mcp/clock/market.yaml": yaml.replace("1.0.0", "1.1.0") });
    const [bumped] = await smoke({
      ...base,
      previous: published.index,
      download: async () => {
        throw new Error("不应下载");
      },
    });
    expect(bumped).toMatchObject({ name: "clock", file: "mcp-clock-1.1.0-x64.zip" });
    expect(bumped.error).toBeUndefined();
  });

  it("发布计划：可沿用已发布的包时不冒烟重装出的包；新包冒烟的是生成器输出的 ZIP，压缩时排除的文件不会让冒烟误过", async () => {
    const root = temp();
    const prebuilt = temp();
    const yaml =
      "title: 依赖\ndescription: x\nversion: 1.0.0\ncategory: life\nruntime: node\nentry: index.mjs\narch: [x64]\n";
    // 入口依赖 node_modules/.bin 里的文件：预装目录里有，但生成器打包时排除 .bin
    const entrySrc =
      'import { readFileSync } from "node:fs";\nreadFileSync(new URL("./node_modules/.bin/helper", import.meta.url));\n' +
      readFileSync(join(repoRoot, "mcp/datetime/server/index.mjs"), "utf8");
    const pkgJson = JSON.stringify({ name: "dep", dependencies: { helper: "1.0.0" } });
    write(root, {
      "mcp/dep/market.yaml": yaml,
      "mcp/dep/server/index.mjs": entrySrc,
      "mcp/dep/server/package.json": pkgJson,
      "mcp/dep/server/package-lock.json": "{}",
    });
    write(prebuilt, {
      "x64/dep/index.mjs": entrySrc,
      "x64/dep/package.json": pkgJson,
      "x64/dep/package-lock.json": "{}",
      "x64/dep/node_modules/helper/index.js": "",
      "x64/dep/node_modules/.bin/helper": "#!/bin/sh\n",
    });
    const base = { root, arch: "x64", runtimeDir: "R", prebuilt, command: () => process.execPath };
    const [res] = await smoke({ ...base });
    expect(res.error).toContain("提前退出");
    expect(smokedRecord([res])).toEqual({});

    // 源码与架构没变：按发布计划沿用已发布的包，本次重装出的包不冒烟、不查大小（大小规则见 build-market.test.ts）
    const ok = temp();
    write(ok, {
      "mcp/dep/market.yaml": yaml,
      "mcp/dep/server/index.mjs": readFileSync(
        join(repoRoot, "mcp/datetime/server/index.mjs"),
        "utf8",
      ),
    });
    const published = buildMarket({ root: ok, generatedAt: 1 });
    const plan = smokePlan({ root: ok, arch: "x64", previous: published.index });
    expect(plan.map((p: { zip: unknown }) => p.zip)).toEqual([null]);
    // 首次发布（没有已发布的索引）时生成器照常检查新包，超过上限就失败（见 build-market.test.ts）
    expect(smokePlan({ root: ok, arch: "x64", previous: null })[0].zip).toBeInstanceOf(Buffer);
  });

  it("解压安装包：拒绝不安全的路径与 CRC 不符", () => {
    const dest = join(temp(), "out");
    extractPackage(deterministicZip([{ path: "a/b.txt", data: Buffer.from("hi") }]), dest);
    expect(readFileSync(join(dest, "a/b.txt"), "utf8")).toBe("hi");
    expect(() =>
      extractPackage(deterministicZip([{ path: "../x", data: Buffer.from("x") }]), temp()),
    ).toThrow("不安全");
    const zip = deterministicZip([{ path: "c.txt", data: Buffer.from("abc") }]);
    zip[zip.indexOf("abc")] = 0x41;
    expect(() => extractPackage(zip, temp())).toThrow("CRC");
  });

  it("冒烟失败：进程退出、非 JSON 输出", async () => {
    await expect(
      smokeStdio({ command: process.execPath, args: ["-e", "process.exit(3)"] }, 5000),
    ).rejects.toThrow("提前退出");
    await expect(
      smokeStdio({ command: process.execPath, args: ["-e", "console.log('hello')"] }, 5000),
    ).rejects.toThrow("非 JSON-RPC");
    await expect(
      smokeStdio({ command: process.execPath, args: ["-e", "setTimeout(() => {}, 5000)"] }, 300),
    ).rejects.toThrow("秒内");
    // 握手没有真正完成：initialize 返回空结果、或没有声明 tools
    const reply = (result: unknown) =>
      `process.stdin.once("data", () => { console.log(JSON.stringify({ jsonrpc: "2.0", id: 1, result: ${JSON.stringify(
        result,
      )} })); setTimeout(() => {}, 5000); });`;
    await expect(
      smokeStdio({ command: process.execPath, args: ["-e", reply({})] }, 5000),
    ).rejects.toThrow("protocolVersion");
    // 握手期间服务器先发 ping（与 initialize 同一个 id 也行）：回空结果，等到真正的响应再继续
    const pinging = `
      const out = (m) => console.log(JSON.stringify({ jsonrpc: "2.0", ...m }));
      let buf = "";
      process.stdin.on("data", (d) => {
        buf += d;
        for (const line of buf.split("\\n").slice(0, -1)) {
          const m = JSON.parse(line);
          if (m.method === "initialize") out({ id: 1, method: "ping" });
          else if (m.id === 1 && m.result) out({ id: 1, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } });
          else if (m.method === "tools/list") out({ id: m.id, result: { tools: [{ name: "t" }] } });
        }
        buf = buf.slice(buf.lastIndexOf("\\n") + 1);
      });`;
    await expect(
      smokeStdio({ command: process.execPath, args: ["-e", pinging] }, 5000),
    ).resolves.toEqual(["t"]);
    await expect(
      smokeStdio(
        {
          command: process.execPath,
          args: ["-e", reply({ protocolVersion: "2025-06-18", capabilities: {} })],
        },
        5000,
      ),
    ).rejects.toThrow("tools");
    // 不支持的协议版本与 capabilities.tools 为 null / 数组均拒绝
    await expect(
      smokeStdio(
        {
          command: process.execPath,
          args: ["-e", reply({ protocolVersion: "not-mcp", capabilities: { tools: {} } })],
        },
        5000,
      ),
    ).rejects.toThrow("protocolVersion");
    await expect(
      smokeStdio(
        {
          command: process.execPath,
          args: ["-e", reply({ protocolVersion: "2025-06-18", capabilities: { tools: null } })],
        },
        5000,
      ),
    ).rejects.toThrow("tools");
    await expect(
      smokeStdio(
        {
          command: process.execPath,
          args: ["-e", reply({ protocolVersion: "2025-06-18", capabilities: { tools: [] } })],
        },
        5000,
      ),
    ).rejects.toThrow("tools");
    // 无效 JSON-RPC 信封（如 null）归为冒烟失败而不是未捕获异常
    await expect(
      smokeStdio({ command: process.execPath, args: ["-e", "console.log('null')"] }, 5000),
    ).rejects.toThrow("无效 JSON-RPC 信封");
    // 多字节 UTF-8 工具名跨 stdout chunk 边界仍完整解码
    const splitUtf8 = `
      const writeChunks = (s) => {
        const b = Buffer.from(s + "\\n", "utf8");
        const mid = b.indexOf(0xe6) + 1;
        process.stdout.write(b.subarray(0, mid));
        setTimeout(() => process.stdout.write(b.subarray(mid)), 10);
      };
      let buf = "";
      process.stdin.on("data", (d) => {
        buf += d;
        for (const line of buf.split("\\n").slice(0, -1)) {
          const m = JSON.parse(line);
          if (m.method === "initialize")
            console.log(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } }));
          else if (m.method === "tools/list")
            writeChunks(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "时间查询" }] } }));
        }
        buf = buf.slice(buf.lastIndexOf("\\n") + 1);
      });`;
    await expect(
      smokeStdio({ command: process.execPath, args: ["-e", splitUtf8] }, 5000),
    ).resolves.toEqual(["时间查询"]);
    // 缺少结尾 LF 就关闭 stdout：必须报未完成帧，不能当作合法响应放过
    const noTrailingLf = `
      let buf = "";
      process.stdin.on("data", (d) => {
        buf += d;
        for (const line of buf.split("\\n").slice(0, -1)) {
          const m = JSON.parse(line);
          if (m.method === "initialize")
            console.log(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } }));
          else if (m.method === "tools/list") {
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "t" }] } }), () => process.exit(0));
          }
        }
        buf = buf.slice(buf.lastIndexOf("\\n") + 1);
      });`;
    await expect(
      smokeStdio({ command: process.execPath, args: ["-e", noTrailingLf] }, 5000),
    ).rejects.toThrow("未以换行结尾");
  });

  it("源清单恢复到已发布的旧版本时，smokePlan 按当前源版本而非历史最高版本选包", () => {
    const server1 = readFileSync(join(repoRoot, "mcp/datetime/server/index.mjs"), "utf8");
    const server2 = `${server1}\n// v2\n`;
    const root = temp();
    const yaml = (v: string, archLine: string) =>
      `title: 时间\ndescription: x\nversion: ${v}\ncategory: life\nruntime: node\nentry: index.mjs\n${archLine}`;
    // 先发布 1.0.0（x64 + arm64），再发布 2.0.0（仅 x64）
    write(root, {
      "mcp/clock/market.yaml": yaml("1.0.0", ""),
      "mcp/clock/server/index.mjs": server1,
    });
    const pub1 = buildMarket({ root, generatedAt: 1 });
    write(root, {
      "mcp/clock/market.yaml": yaml("2.0.0", "arch: [x64]\n"),
      "mcp/clock/server/index.mjs": server2,
    });
    const pub2 = buildMarket({ root, generatedAt: 2, previous: pub1.index });
    // 把源清单恢复为未修改的 1.0.0：历史索引仍以 2.0.0 排首位，且 2.0.0 没有 arm64 包
    write(root, {
      "mcp/clock/market.yaml": yaml("1.0.0", ""),
      "mcp/clock/server/index.mjs": server1,
    });
    const planX64 = smokePlan({ root, arch: "x64", previous: pub2.index });
    // __proto__ 作为合法条目名同样能按当前版本精确定位（不因原型链丢键回退到历史首项）
    const protoRoot = temp();
    write(protoRoot, {
      "mcp/__proto__/market.yaml": yaml("1.0.0", ""),
      "mcp/__proto__/server/index.mjs": server1,
    });
    const protoPub1 = buildMarket({ root: protoRoot, generatedAt: 1 });
    write(protoRoot, {
      "mcp/__proto__/market.yaml": yaml("2.0.0", "arch: [x64]\n"),
      "mcp/__proto__/server/index.mjs": server2,
    });
    const protoPub2 = buildMarket({ root: protoRoot, generatedAt: 2, previous: protoPub1.index });
    write(protoRoot, {
      "mcp/__proto__/market.yaml": yaml("1.0.0", ""),
      "mcp/__proto__/server/index.mjs": server1,
    });
    expect(
      smokePlan({ root: protoRoot, arch: "arm64", previous: protoPub2.index })[0],
    ).toMatchObject({
      name: "__proto__",
      version: "1.0.0",
      pkg: { file: "mcp-__proto__-1.0.0-arm64.zip" },
      zip: null,
    });
    const planArm64 = smokePlan({ root, arch: "arm64", previous: pub2.index });
    expect(planX64[0]).toMatchObject({
      name: "clock",
      version: "1.0.0",
      pkg: { file: "mcp-clock-1.0.0-x64.zip" },
      zip: null,
    });
    expect(planArm64[0]).toMatchObject({
      name: "clock",
      version: "1.0.0",
      pkg: { file: "mcp-clock-1.0.0-arm64.zip" },
      zip: null,
    });
    // 用这两份计划对应的冒烟记录调用 publish，可以通过门禁
    const smoked = {
      x64: { [planX64[0].pkg.file]: planX64[0].pkg.sha256 },
      arm64: { [planArm64[0].pkg.file]: planArm64[0].pkg.sha256 },
    };
    expect(
      buildMarket({ root, generatedAt: 3, previous: pub2.index, smoked }).index.entries,
    ).toHaveLength(1);
  });

  it("prepare 在调用 pip 前拒绝未锁定精确版本的 Python 依赖", () => {
    const bad = temp();
    write(bad, {
      "mcp/py/market.yaml":
        "title: Py\ndescription: x\nversion: 1.0.0\ncategory: dev\nruntime: python\nentry: app.py\n",
      "mcp/py/server/app.py": "print(1)\n",
      "mcp/py/server/requirements.txt": "# 注释\nhttps://user:secret-token@example.com/pkg.whl\n",
    });
    const ran: string[] = [];
    let errMsg = "";
    try {
      prepare({
        root: bad,
        arch: "x64",
        runtimeDir: "R",
        out: join(temp(), "out"),
        run: (cmd: string) => ran.push(cmd),
      });
    } catch (e) {
      errMsg = e instanceof Error ? e.message : String(e);
    }
    expect(errMsg).toContain("第 2 行");
    expect(errMsg).toContain("包名==版本");
    expect(errMsg).not.toContain("secret-token");
    expect(ran).toEqual([]);

    const ok = temp();
    write(ok, {
      "mcp/py/market.yaml":
        "title: Py\ndescription: x\nversion: 1.0.0\ncategory: dev\nruntime: python\nentry: app.py\n",
      "mcp/py/server/app.py": "print(1)\n",
      "mcp/py/server/requirements.txt": "mcp==1.0.0\n",
    });
    prepare({
      root: ok,
      arch: "x64",
      runtimeDir: "R",
      out: join(temp(), "out"),
      run: (cmd: string) => ran.push(cmd),
    });
    expect(ran).toEqual([join("R", "python", "python.exe")]);
  });

  it("Core 命令行非零退出时，即使 stdout 已列出 connected 也判失败", async () => {
    const root = officialExamplesRoot();
    const out = join(temp(), "prebuilt");
    prepare({ root, arch: "x64", runtimeDir: "R", out, run: () => {} });
    const runtimeDir = temp();
    // Windows 上普通账户不能建符号链接：复制一份
    if (process.platform === "win32") copyFileSync(process.execPath, join(runtimeDir, "node.exe"));
    else symlinkSync(process.execPath, join(runtimeDir, "node.exe"));
    const core = temp();
    const list = JSON.stringify({
      servers: ["datetime", "amap-weather"].map((name) => ({
        name,
        state: "connected",
        tools: ["t"],
      })),
      errors: [],
    });
    write(core, { "cli.js": `console.log(${JSON.stringify(list)}); process.exit(2);\n` });
    const results = await smoke({
      root,
      arch: "x64",
      runtimeDir,
      prebuilt: out,
      core,
      command: () => process.execPath,
    });
    expect(results.find((r: { name: string }) => r.name === "datetime")?.error).toContain(
      "以 2 退出",
    );
    write(core, { "cli.js": `console.log(${JSON.stringify(list)});\n` });
    const ok = await smoke({
      root,
      arch: "x64",
      runtimeDir,
      prebuilt: out,
      core,
      command: () => process.execPath,
    });
    expect(ok.every((r: { error?: string }) => !r.error)).toBe(true);
  });

  it("Core mcp list --json 的判定", () => {
    const out = (servers: unknown[], errors: string[] = []) =>
      `日志\n${JSON.stringify({ servers, errors })}`;
    expect(checkCoreList(out([{ name: "a", state: "connected", tools: ["t"] }]), "a")).toBeNull();
    expect(checkCoreList(out([{ name: "a", state: "failed", error: "boom" }]), "a")).toContain(
      "boom",
    );
    expect(checkCoreList(out([{ name: "a", state: "connected", tools: [] }]), "a")).toContain(
      "工具",
    );
    expect(checkCoreList(out([], ["坏配置"]), "a")).toContain("坏配置");
    expect(checkCoreList("not json", "a")).toContain("不是 JSON");
  });

  it("参数", () => {
    expect(parseArgs(["prepare", "--arch", "x64", "--runtime", "r", "--out", "o"])).toEqual({
      command: "prepare",
      arch: "x64",
      runtimeDir: "r",
      out: "o",
    });
    expect(() => parseArgs(["smoke", "--arch", "x64", "--runtime", "r"])).toThrow("--prebuilt");
    expect(() => parseArgs(["prepare", "--arch", "x86", "--runtime", "r", "--out", "o"])).toThrow();
    expect(() => parseArgs(["publish"])).toThrow();
    expect(
      parseArgs([
        "smoke",
        "--arch",
        "arm64",
        "--runtime",
        "r",
        "--prebuilt",
        "p",
        "--published",
        "https://example.com/market",
      ]).published,
    ).toBe("https://example.com/market");
    expect(() =>
      parseArgs(["prepare", "--arch", "x64", "--runtime", "r", "--out", "o", "--published", "x"]),
    ).toThrow("--published");
  });
});
