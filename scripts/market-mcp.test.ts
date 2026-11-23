import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkCoreList,
  parseArgs,
  prepare,
  prepareCommands,
  runtimeExe,
  SMOKE_PLACEHOLDER,
  smoke,
  smokeEntry,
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

describe("market-mcp：预装依赖与冒烟（ADR 0024 第 6 节第 2、3 步）", () => {
  it("装依赖的命令：Node 用 npm ci 不跑安装脚本，Python 用内置 pip 只装轮子", () => {
    expect(prepareCommands("node", { runtimeDir: "R", hasDeps: false })).toEqual([]);
    const [[npm, npmArgs]] = prepareCommands("node", { runtimeDir: "R", hasDeps: true });
    expect(npm).toMatch(/^npm(\.cmd)?$/);
    expect(npmArgs).toEqual(["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"]);
    const [[py, pyArgs]] = prepareCommands("python", { runtimeDir: "R", hasDeps: true });
    expect(py).toBe(join("R", "python", "python.exe"));
    expect(pyArgs).toEqual(
      expect.arrayContaining(["--target", "site-packages", "--no-compile", "--only-binary=:all:"]),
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
    const out = join(temp(), "prebuilt");
    prepare({ root: repoRoot, arch: "x64", runtimeDir: "R", out, run: () => {} });
    const results = await smoke({
      root: repoRoot,
      arch: "x64",
      runtimeDir: "R",
      prebuilt: out,
      command: () => process.execPath,
    });
    const byName = Object.fromEntries(results.map((r: { name: string }) => [r.name, r]));
    expect(byName.datetime).toEqual({
      name: "datetime",
      tools: ["current_time", "format_time", "date_diff"],
    });
    expect(byName["amap-weather"]).toEqual({
      name: "amap-weather",
      tools: ["weather_now", "weather_forecast"],
    });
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
  });
});
