import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseMarketIndex } from "../packages/protocol/src/market.ts";

const readLog = vi.hoisted(() => ({ paths: [] as string[] }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: ((...args: Parameters<typeof actual.readFileSync>) => {
      readLog.paths.push(String(args[0]));
      return actual.readFileSync(...args);
    }) as typeof actual.readFileSync,
  };
});

import {
  archivePathOk,
  buildMarket,
  caseCollisions,
  deterministicZip,
  MarketError,
  parseArgs,
  resolveMarketRoot,
  scanSecrets,
  writeMarket,
} from "./build-market.mjs";
import { marketMcpFixtures } from "./fixtures/market-mcp";
import { pluginFiles, pluginName } from "./fixtures/market-plugin.mjs";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Windows 普通账户没有建符号链接的权限（EPERM）：建不了时返回 false，由调用处跳过依赖链接的断言 */
function linkOrSkip(target: string, path: string): boolean {
  try {
    symlinkSync(target, path);
    return true;
  } catch (e) {
    if (process.platform === "win32" && (e as NodeJS.ErrnoException).code === "EPERM") return false;
    throw e;
  }
}

function repo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "primus-market-"));
  dirs.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const skillMd = (name: string, description = "测试技能。") =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\n正文。\n`;
const yaml = (extra = "") =>
  `title: 测试\ndescription: 一句话\nversion: 1.0.0\ncategory: office\n${extra}`;

function skill(
  name: string,
  opts: { md?: string; yaml?: string; files?: Record<string, string> } = {},
) {
  const out: Record<string, string> = {
    [`skills/${name}/SKILL.md`]: opts.md ?? skillMd(name),
    [`skills/${name}/market.yaml`]: opts.yaml ?? yaml(),
  };
  for (const [p, t] of Object.entries(opts.files ?? {})) out[`skills/${name}/${p}`] = t;
  return out;
}

/** 读 stored zip 的中央目录：返回 [路径, 内容] */
function readZip(data: Buffer): [string, string][] {
  const eocd = data.length - 22;
  expect(data.readUInt32LE(eocd)).toBe(0x06054b50);
  const count = data.readUInt16LE(eocd + 10);
  let at = data.readUInt32LE(eocd + 16);
  const out: [string, string][] = [];
  for (let i = 0; i < count; i++) {
    expect(data.readUInt32LE(at)).toBe(0x02014b50);
    expect(data.readUInt16LE(at + 4) >> 8).toBe(0); // 创建系统 DOS：薄壳不读 Unix 属性
    expect(data.readUInt16LE(at + 10)).toBe(0); // stored
    const size = data.readUInt32LE(at + 24);
    const nameLen = data.readUInt16LE(at + 28);
    const local = data.readUInt32LE(at + 42);
    const name = data.subarray(at + 46, at + 46 + nameLen).toString("utf8");
    const start = local + 30 + data.readUInt16LE(local + 26) + data.readUInt16LE(local + 28);
    out.push([name, data.subarray(start, start + size).toString("utf8")]);
    at += 46 + nameLen;
  }
  return out;
}

const errorsOf = (fn: () => unknown): string[] => {
  try {
    fn();
  } catch (e) {
    if (e instanceof MarketError) return e.errors;
    throw e;
  }
  throw new Error("应当失败");
};

describe("build-market：生成索引与安装包（ADR 0024 第 6 节）", () => {
  it("CLI 要求完整的上游目录，不把缺失目录当成空市场", () => {
    expect(() => resolveMarketRoot(undefined)).toThrow("--root");
    const incomplete = repo({ "skills/README.md": "", "mcp/README.md": "" });
    expect(() => resolveMarketRoot(incomplete)).toThrow("plugins/");
    const empty = repo({
      "skills/README.md": "",
      "mcp/README.md": "",
      "plugins/README.md": "",
    });
    expect(resolveMarketRoot(empty)).toBe(empty);
    expect(buildMarket({ root: empty, generatedAt: 1 }).index.entries).toEqual([]);
  });

  it("打包技能：确定性 zip、排除元数据与点文件，README 与图标作为单独附件", () => {
    const root = repo({
      ...skill("alpha", {
        yaml: yaml('labels: [featured]\nicon: icon.svg\nengines:\n  primus: ">=0.1.0"\n'),
        files: {
          "README.md": "# Alpha 说明",
          "icon.svg": '<svg xmlns="http://www.w3.org/2000/svg"/>',
          "scripts/run.ps1": "Write-Host 你好",
          ".hidden": "x",
        },
      }),
      ...skill("beta"),
      "skills/README.md": "规范",
      "mcp/.gitkeep": "",
      "plugins/README.md": "",
    });
    const a = buildMarket({ root, generatedAt: 100, commit: "abcdef0" });
    const b = buildMarket({ root, generatedAt: 200 });
    const zipA = a.files.find((f) => f.name === "skill-alpha-1.0.0.zip")?.data as Buffer;
    const zipB = b.files.find((f) => f.name === "skill-alpha-1.0.0.zip")?.data as Buffer;
    expect(zipA.equals(zipB)).toBe(true);
    expect(readZip(zipA)).toEqual([
      ["SKILL.md", skillMd("alpha")],
      ["scripts/run.ps1", "Write-Host 你好"],
    ]);
    const entry = a.index.entries[0];
    expect(entry).toMatchObject({
      name: "alpha",
      kind: "skill",
      title: { zh: "测试" },
      icon: "icon-alpha.svg",
      readme: "readme-alpha.md",
      metadata: { category: "office", labels: ["featured"] },
    });
    expect(entry.versions[0]).toEqual({
      version: "1.0.0",
      engines: { primus: ">=0.1.0" },
      publishTimestamp: 100,
      package: {
        file: "skill-alpha-1.0.0.zip",
        size: zipA.length,
        sha256: createHash("sha256").update(zipA).digest("hex"),
      },
    });
    // 没有 README.md 时用去掉 frontmatter 的 SKILL.md 正文
    const readmeBeta = a.files.find((f) => f.name === "readme-beta.md")?.data.toString();
    expect(readmeBeta).toBe("# beta\n\n正文。\n");
    expect(a.files.find((f) => f.name === "readme-alpha.md")?.data.toString()).toBe("# Alpha 说明");
    expect(parseMarketIndex(a.index, { strict: true }).ok).toBe(true);
    expect(a.keep).toEqual([
      "icon-alpha.svg",
      "index.json",
      "readme-alpha.md",
      "readme-beta.md",
      "skill-alpha-1.0.0.zip",
      "skill-beta-1.0.0.zip",
    ]);
    const out = join(root, "out");
    writeFileSync(join(root, "stale"), "");
    writeMarket(out, a);
    expect(JSON.parse(readFileSync(join(out, "index.json"), "utf8")).commit).toBe("abcdef0");
  });

  it("下架最后一个技能后，旧索引与保留清单不会带回技能及其附件", () => {
    const before = buildMarket({
      root: repo({ ...skill("alpha"), ...mcp("clock") }),
      generatedAt: 100,
    });
    expect(before.index.entries.some((entry) => entry.kind === "skill")).toBe(true);
    const after = buildMarket({
      root: repo({ "skills/README.md": "规范", ...mcp("clock") }),
      generatedAt: 200,
      previous: before.index,
    });
    expect(after.index.entries.map((entry) => entry.name)).toEqual(["clock"]);
    expect(after.keep).toEqual(
      before.keep.filter((name) => name !== "skill-alpha-1.0.0.zip" && name !== "readme-alpha.md"),
    );
  });

  it("版本：同版本内容不变沿用发布时间；内容变了或版本降低失败；升版本保留旧版本", () => {
    const root = repo(skill("alpha"));
    const first = buildMarket({ root, generatedAt: 100 });
    const again = buildMarket({ root, generatedAt: 500, previous: first.index });
    expect(again.index.entries[0].versions).toEqual(first.index.entries[0].versions);

    writeFileSync(join(root, "skills/alpha/extra.md"), "新增文件");
    expect(errorsOf(() => buildMarket({ root, generatedAt: 500, previous: first.index }))).toEqual([
      expect.stringContaining("已发布的版本号不能复用"),
    ]);

    writeFileSync(join(root, "skills/alpha/market.yaml"), yaml().replace("1.0.0", "1.1.0"));
    const bumped = buildMarket({ root, generatedAt: 600, previous: first.index });
    expect(bumped.index.entries[0].versions.map((v) => [v.version, v.publishTimestamp])).toEqual([
      ["1.1.0", 600],
      ["1.0.0", 100],
    ]);
    // 旧版本的安装包不在本次输出里，但要留在 Release 上
    expect(bumped.files.some((f) => f.name === "skill-alpha-1.0.0.zip")).toBe(false);
    expect(bumped.keep).toContain("skill-alpha-1.0.0.zip");

    writeFileSync(join(root, "skills/alpha/market.yaml"), yaml().replace("1.0.0", "0.9.0"));
    expect(errorsOf(() => buildMarket({ root, generatedAt: 700, previous: bumped.index }))).toEqual(
      [expect.stringContaining("版本只增不减")],
    );
    expect(() => buildMarket({ root, generatedAt: 1, previous: { format: 9 } })).toThrow(
      MarketError,
    );
  });

  it("校验：Core 不加载或告警的技能、元数据错误、密钥、未支持的类别、重名与目录结构", () => {
    const root = repo({
      ...skill("nodesc", { md: "---\nname: nodesc\n---\n" }),
      ...skill("Upper", { md: skillMd("Upper") }),
      ...skill("mismatch", { md: skillMd("other") }),
      ...skill("badyaml", { yaml: `${yaml()}tags: [x]\n` }),
      ...skill("badcat", { yaml: yaml().replace("office", "nope") }),
      ...skill("badver", { yaml: yaml().replace("1.0.0", "v1") }),
      ...skill("badlabel", { yaml: `${yaml()}labels: [hot]\n` }),
      ...skill("badengine", { yaml: `${yaml()}engines:\n  primus: "^1.0.0"\n` }),
      ...skill("leak", { files: { "notes.md": `key = sk-${"a".repeat(32)}` } }),
      ...skill("nomd", { md: "" }),
      "skills/bad name/SKILL.md": skillMd("x"),
      "skills/stray.txt": "x",
      "mcp/amap/market.yaml": "title: 高德",
      "plugins/nodesc/market.yaml": "title: 重名",
    });
    rmSync(join(root, "skills/nomd/SKILL.md"));
    const errors = errorsOf(() => buildMarket({ root, generatedAt: 1 }));
    const expectHit = (where: string, text: string) =>
      expect(
        errors.some((e) => e.includes(where) && e.includes(text)),
        `${where} ${text}\n${errors.join("\n")}`,
      ).toBe(true);
    expectHit("skills/nodesc", "缺少 description");
    expectHit("skills/Upper", "小写字母");
    expectHit("skills/mismatch", "应与目录名相同");
    expectHit("skills/badyaml", "未知的键 tags");
    expectHit("skills/badcat", "category");
    expectHit("skills/badver", "SemVer");
    expectHit("skills/badlabel", "labels");
    expectHit("skills/badengine", "engines");
    expectHit("skills/leak", "notes.md 疑似包含OpenAI");
    expectHit("skills/nomd", "缺少 SKILL.md");
    expectHit("skills/bad name", "条目名");
    expectHit("skills/stray.txt", "目录根下");
    expectHit("mcp/amap", "缺少 server/");
    expectHit("plugins/nodesc", "重名");
    expectHit("plugins/nodesc", "缺少可加载的资源");
    expect(errors.join("\n")).not.toContain("a".repeat(32));
  });

  it("独立插件打成一个跨架构包，同版本改内容时拒绝发布", () => {
    const root = repo(
      Object.fromEntries(
        Object.entries(pluginFiles).map(([file, text]) => [`plugins/${pluginName}/${file}`, text]),
      ),
    );
    const build = (generatedAt: number, previous?: unknown) =>
      buildMarket({ root, generatedAt, previous });
    const first = build(1);
    const file = `plugin-${pluginName}-1.0.0.zip`;
    const zip = first.files.find((f) => f.name === file)?.data as Buffer;
    expect(readZip(zip)).toEqual([["extensions/probe.js", pluginFiles["extensions/probe.js"]]]);
    expect(first.index.entries[0]).toMatchObject({
      kind: "plugin",
      name: pluginName,
      versions: [
        {
          package: {
            file,
            size: zip.length,
            sha256: createHash("sha256").update(zip).digest("hex"),
          },
        },
      ],
    });
    expect(first.keep).toContain(file);
    expect(build(2, first.index).files.find((f) => f.name === file)?.data).toEqual(zip);
    writeFileSync(
      join(root, "plugins", pluginName, "extensions/probe.js"),
      "export default () => {}",
    );
    expect(() => build(3, first.index)).toThrow("版本 1.0.0 已发布，但内容变了");
  });

  it("独立插件不接受 MCP、包清单、保留文件或只有声明的扩展", () => {
    const prefix = "plugins/unsafe";
    const root = repo({
      [`${prefix}/market.yaml`]: `${yaml()}mcp: { transport: http }\n`,
      [`${prefix}/mcp/index.js`]: "",
      [`${prefix}/extensions/unsafe/package.json`]: "{}",
      [`${prefix}/extensions/helper.d.ts`]: "",
      [`${prefix}/Install.JSON`]: "{}",
    });
    const errors = errorsOf(() => buildMarket({ root, generatedAt: 1 })).join("\n");
    expect(errors).toContain("插件 mcp 须为");
    expect(errors).toContain("内嵌 MCP");
    expect(errors).toContain("自定义包清单");
    expect(errors).toContain("Install.JSON");
    expect(errors).toContain("缺少可加载的资源");
  });

  it("插件远端声明进索引；不把凭据打包，端点或认证契约变更必须升版本", () => {
    const declaration =
      "mcp:\n  transport: http\n  url: https://service.example/mcp\n  auth: apiKey\n  headers:\n    Authorization: { label: 服务令牌, required: true, secret: true }\n";
    const root = repo({
      "plugins/service/market.yaml": yaml(declaration),
      "plugins/service/prompts/service.md": "服务说明",
    });
    const build = (previous?: unknown) => buildMarket({ root, previous, generatedAt: 1 });
    const first = build();
    expect(first.index.entries[0].versions[0].mcp).toMatchObject({
      auth: "apiKey",
      headers: { Authorization: { required: true, label: { zh: "服务令牌" } } },
    });
    const archive = first.files.find((f) => f.name.endsWith(".zip"));
    if (!archive) throw new Error("缺少插件安装包");
    expect(readZip(archive.data)).toEqual([["prompts/service.md", "服务说明"]]);
    const manifest = join(root, "plugins/service/market.yaml");
    writeFileSync(manifest, yaml(declaration.replace("服务令牌", "完整请求头")));
    expect(() => build(first.index)).not.toThrow();
    for (const next of [
      declaration.replace("service.example", "new.example"),
      declaration.replace("Authorization:", "X-Service-Key:"),
      declaration.slice(0, declaration.indexOf("  headers:")).replace("apiKey", "oauth"),
      "",
    ]) {
      writeFileSync(manifest, yaml(next));
      expect(() => build(first.index)).toThrow("启动模板变了");
    }
    writeFileSync(manifest, yaml(declaration.replace("secret: true", "value: sample-only")));
    expect(() => build()).toThrow("未知的键 value");
  });

  it("渠道插件允许三级入口路径（如 channel/sub/worker.js）作为可加载资源", () => {
    const root = repo({
      "plugins/chan/market.yaml": yaml(
        "channel:\n  runtime: node\n  entry: channel/sub/worker.js\n  auth: qr\n",
      ),
      "plugins/chan/channel/sub/worker.js": "console.log('ready');\n",
    });
    const built = buildMarket({ root, generatedAt: 1 });
    expect(built.index.entries[0]?.versions[0]?.channel).toEqual({
      runtime: "node",
      entry: "channel/sub/worker.js",
      auth: "qr",
    });
  });

  it("渠道入口最多一层子目录，更深路径与点开头的段一律拒绝", () => {
    for (const entry of ["channel/a/b/worker.js", "channel/.hidden/worker.js", "channel/../x.js"]) {
      const root = repo({
        "plugins/chan/market.yaml": yaml(
          `channel:\n  runtime: node\n  entry: ${entry}\n  auth: qr\n`,
        ),
        "plugins/chan/channel/index.js": "console.log('ready');\n",
      });
      const errors = errorsOf(() => buildMarket({ root, generatedAt: 1 }));
      expect(
        errors.some((e) => e.includes("channel/[子目录/]*.js")),
        entry,
      ).toBe(true);
    }
  });

  it("图标同样扫描密钥，错误里不回显匹配到的内容", () => {
    const token = `ghp_${"B".repeat(36)}`;
    const root = repo(
      skill("iconleak", {
        yaml: yaml("icon: icon.svg\n"),
        files: { "icon.svg": `<svg xmlns="http://www.w3.org/2000/svg"><!-- ${token} --></svg>` },
      }),
    );
    const errors = errorsOf(() => buildMarket({ root, generatedAt: 1 }));
    expect(errors.some((e) => e.includes("icon.svg") && e.includes("GitHub 令牌"))).toBe(true);
    expect(errors.join("\n")).not.toContain(token);
  });

  it("index.json 超过客户端 4 MiB 上限时构建失败", () => {
    const long = "长".repeat(1.5 * 1024 * 1024);
    const root = repo(skill("huge", { yaml: yaml().replace("title: 测试", `title: ${long}`) }));
    const errors = errorsOf(() => buildMarket({ root, generatedAt: 1 }));
    expect(errors.some((e) => e.includes("index.json") && e.includes("4 MiB"))).toBe(true);
  });

  it("拒绝链接", () => {
    const root = repo(skill("alpha"));
    const target = repo({ "hostname.txt": "x" });
    if (!linkOrSkip(join(target, "hostname.txt"), join(root, "skills/alpha/link.md"))) return;
    expect(errorsOf(() => buildMarket({ root, generatedAt: 1 }))).toEqual([
      expect.stringContaining("link.md 是链接"),
    ]);
  });

  it("密钥扫描与参数", () => {
    expect(scanSecrets(`ghp_${"A".repeat(36)}`)).toEqual(["GitHub 令牌"]);
    expect(scanSecrets("-----BEGIN OPENSSH PRIVATE KEY-----")).toEqual(["私钥"]);
    expect(scanSecrets("密钥写在 `--secret provider:<id>` 里")).toEqual([]);
    expect(parseArgs(["--out", "x", "--generated-at", "5", "--commit", "abcdef01"])).toEqual({
      out: "x",
      generatedAt: 5,
      commit: "abcdef01",
    });
    expect(() => parseArgs(["--nope", "1"])).toThrow();
    expect(() => parseArgs(["--generated-at", "-1"])).toThrow();
    expect(() => parseArgs(["--commit", "main"])).toThrow();
    const zip = deterministicZip([
      { path: "b.md", data: Buffer.from("b") },
      { path: "a/中文.md", data: Buffer.from("a") },
    ]);
    expect(readZip(zip).map(([p]) => p)).toEqual(["a/中文.md", "b.md"]);
  });
});

const mcpYaml = (extra = "") =>
  `title: 演示\ndescription: 一句话\nversion: 1.0.0\ncategory: life\nruntime: node\nentry: index.mjs\n${extra}`;

function mcp(name: string, opts: { yaml?: string; files?: Record<string, string> } = {}) {
  const out: Record<string, string> = {
    [`mcp/${name}/market.yaml`]: opts.yaml ?? mcpYaml(),
    [`mcp/${name}/server/index.mjs`]: "console.log('mcp');\n",
  };
  for (const [p, t] of Object.entries(opts.files ?? {})) out[`mcp/${name}/${p}`] = t;
  return out;
}

const depPkg = JSON.stringify({ name: "demo", private: true, dependencies: { dep: "1.0.0" } });

describe("build-market：MCP（ADR 0024 M2）", () => {
  it("没有依赖的 MCP：按架构出包、源码即包根目录、模板与环境变量声明进索引", () => {
    const root = repo(
      mcp("demo", {
        yaml: mcpYaml(
          [
            "args: [--stdio]",
            "exposure: direct",
            "icon: icon.svg",
            "env:",
            "  DEMO_KEY:",
            "    label: 演示 Key",
            "    description: 在控制台申请",
            "    required: true",
            "    secret: true",
            "    helpUrl: https://example.com/key",
            "  DEMO_REGION:",
            "    label: 区域",
            "",
          ].join("\n"),
        ),
        files: {
          "README.md": "# 演示\n",
          "icon.svg": '<svg xmlns="http://www.w3.org/2000/svg"/>',
          "server/lib/util.mjs": "export const x = 1;\n",
        },
      }),
    );
    const result = buildMarket({ root, generatedAt: 10 });
    const parsed = parseMarketIndex(result.index, { strict: true });
    expect(parsed.ok).toBe(true);
    const [entry] = result.index.entries;
    expect(entry).toMatchObject({ name: "demo", kind: "mcp", icon: "icon-demo.svg" });
    const [v] = entry.versions;
    expect(v.package).toBeUndefined();
    expect(Object.keys(v.packages)).toEqual(["x64", "arm64"]);
    expect(v.packages.x64.file).toBe("mcp-demo-1.0.0-x64.zip");
    expect(v.sourceSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(v.mcp).toEqual({
      transport: "stdio",
      runtime: "node",
      entry: "index.mjs",
      args: ["--stdio"],
      exposure: "direct",
      env: {
        DEMO_KEY: {
          required: true,
          secret: true,
          label: { zh: "演示 Key" },
          description: { zh: "在控制台申请" },
          helpUrl: "https://example.com/key",
        },
        DEMO_REGION: { required: false, label: { zh: "区域" } },
      },
    });
    const zip = result.files.find((f) => f.name === "mcp-demo-1.0.0-arm64.zip");
    expect(readZip(zip?.data as Buffer).map(([p]) => p)).toEqual(["index.mjs", "lib/util.mjs"]);
    expect(result.keep).toEqual(
      expect.arrayContaining(["mcp-demo-1.0.0-x64.zip", "mcp-demo-1.0.0-arm64.zip"]),
    );
    // 只声明一个架构
    const one = repo(mcp("one", { yaml: mcpYaml("arch: [arm64]\n") }));
    expect(
      Object.keys(buildMarket({ root: one, generatedAt: 1 }).index.entries[0].versions[0].packages),
    ).toEqual(["arm64"]);
  });

  it("包根保留 install.json（含大小写变体与同名目录），子目录不受限", () => {
    for (const path of ["install.json", "INSTALL.JSON", "Install.Json/child"]) {
      const root = repo(mcp("demo", { files: { [`server/${path}`]: "{}" } }));
      expect(errorsOf(() => buildMarket({ root, generatedAt: 1 })).join("；")).toContain(
        "install.json 为安装记录保留",
      );
    }
    const root = repo(mcp("demo", { files: { "server/data/install.json": "{}" } }));
    expect(buildMarket({ root, generatedAt: 1 }).index.entries).toHaveLength(1);
  });

  it("校验 MCP 的 market.yaml、环境变量声明与目录结构", () => {
    const root = repo({
      ...mcp("unknown", { yaml: mcpYaml("command: node\n") }),
      ...mcp("runtime", { yaml: mcpYaml().replace("node", "ruby") }),
      ...mcp("entry", { yaml: mcpYaml().replace("index.mjs", "../index.mjs") }),
      ...mcp("noentry", { yaml: mcpYaml().replace("index.mjs", "main.mjs") }),
      ...mcp("arch", { yaml: mcpYaml("arch: [x86]\n") }),
      ...mcp("expo", { yaml: mcpYaml("exposure: loud\n") }),
      ...mcp("args", { yaml: mcpYaml("args: --x\n") }),
      ...mcp("reserved", { yaml: mcpYaml("env:\n  PRIMUS_X:\n    label: x\n") }),
      ...mcp("path", { yaml: mcpYaml("env:\n  Path:\n    label: x\n") }),
      ...mcp("nolabel", { yaml: mcpYaml("env:\n  K:\n    required: true\n") }),
      ...mcp("envkey", { yaml: mcpYaml("env:\n  K:\n    label: x\n    value: v\n") }),
      ...mcp("envurl", { yaml: mcpYaml("env:\n  K:\n    label: x\n    helpUrl: http://x\n") }),
      ...mcp("envbool", { yaml: mcpYaml("env:\n  K:\n    label: x\n    secret: yes please\n") }),
      ...mcp("stray", { files: { "notes.txt": "x" } }),
      ...mcp("nodemods", { files: { "server/node_modules/x/index.js": "x" } }),
      ...mcp("leak", {
        files: { "server/config.mjs": `export const k = "AKIA${"A".repeat(16)}";` },
      }),
      ...mcp("nolock", { files: { "server/package.json": depPkg } }),
      ...mcp("pyreq", {
        yaml: mcpYaml().replace("node", "python").replace("index.mjs", "server.py"),
        files: { "server/server.py": "print(1)\n", "server/requirements.txt": "mcp>=1.0\n" },
      }),
      ...mcp("mixed", { files: { "server/requirements.txt": "x==1\n" } }),
      "mcp/noserver/market.yaml": mcpYaml(),
    });
    const errors = errorsOf(() => buildMarket({ root, generatedAt: 1 }));
    const expectHit = (where: string, text: string) =>
      expect(
        errors.some((e) => e.includes(`${where}：`) && e.includes(text)),
        `${where} ${text}\n${errors.join("\n")}`,
      ).toBe(true);
    expectHit("mcp/unknown", "未知的键 command");
    expectHit("mcp/runtime", "runtime");
    expectHit("mcp/entry", "entry");
    expectHit("mcp/noentry", "没有入口文件 main.mjs");
    expectHit("mcp/arch", "arch");
    expectHit("mcp/expo", "exposure");
    expectHit("mcp/args", "args");
    expectHit("mcp/reserved", "保留");
    expectHit("mcp/path", "保留");
    expectHit("mcp/nolabel", "缺少 label");
    expectHit("mcp/envkey", "未知的键 value");
    expectHit("mcp/envurl", "helpUrl");
    expectHit("mcp/envbool", "secret");
    expectHit("mcp/stray", "notes.txt");
    expectHit("mcp/nodemods", "不要提交依赖");
    expectHit("mcp/leak", "AWS");
    expectHit("mcp/nolock", "package-lock.json");
    expectHit("mcp/pyreq", "包名==版本");
    expectHit("mcp/mixed", "requirements.txt");
    expectHit("mcp/noserver", "缺少 server/");
    expect(errors.join("\n")).not.toContain("A".repeat(16));
  });

  it("有依赖的 MCP 用 --prebuilt：核对源码一致、依赖只在 node_modules/ 下", () => {
    const files = {
      "server/package.json": depPkg,
      "server/package-lock.json": "{}",
    };
    const root = repo(mcp("deps", { files }));
    expect(errorsOf(() => buildMarket({ root, generatedAt: 1 }))).toEqual([
      expect.stringContaining("需要 --prebuilt"),
      expect.stringContaining("需要 --prebuilt"),
    ]);
    const prebuilt = repo({});
    const prepare = (arch: string, extra: Record<string, string>) => {
      const base = join(prebuilt, arch, "deps");
      const all: Record<string, string> = {
        "index.mjs": "console.log('mcp');\n",
        "package.json": depPkg,
        "package-lock.json": "{}",
        ...extra,
      };
      for (const [p, t] of Object.entries(all)) {
        mkdirSync(dirname(join(base, p)), { recursive: true });
        writeFileSync(join(base, p), t);
      }
    };
    prepare("x64", { "node_modules/dep/index.js": "x64" });
    expect(
      errorsOf(() => buildMarket({ root, generatedAt: 1, prebuilt })).some((e) =>
        e.includes("预装目录里没有 arm64/deps"),
      ),
    ).toBe(true);
    prepare("arm64", { "node_modules/dep/index.js": "arm64" });
    const result = buildMarket({ root, generatedAt: 1, prebuilt });
    const v = result.index.entries[0].versions[0];
    const arm = result.files.find((f) => f.name === v.packages.arm64.file);
    expect(readZip(arm?.data as Buffer)).toContainEqual(["node_modules/dep/index.js", "arm64"]);
    expect(v.packages.x64.sha256).not.toBe(v.packages.arm64.sha256);

    // 冒烟记录（publish 作业的 --smoked）：要发布的新包必须正是冒烟过的字节
    const smoked = {
      x64: { [v.packages.x64.file]: v.packages.x64.sha256 },
      arm64: { [v.packages.arm64.file]: v.packages.arm64.sha256 },
    };
    expect(buildMarket({ root, generatedAt: 1, prebuilt, smoked }).index).toEqual(result.index);
    expect(
      errorsOf(() =>
        buildMarket({ root, generatedAt: 1, prebuilt, smoked: { ...smoked, arm64: {} } }),
      ),
    ).toEqual([expect.stringContaining("没有经过冒烟")]);

    // 依赖重装的字节变了、源码没变：同版本沿用已发布的安装包，不再输出
    writeFileSync(join(prebuilt, "arm64/deps/node_modules/dep/index.js"), "arm64 rebuilt");
    const again = buildMarket({ root, generatedAt: 2, prebuilt, previous: result.index });
    const v2 = again.index.entries[0].versions[0];
    expect(v2.packages).toEqual(v.packages);
    expect(v2.publishTimestamp).toBe(1);
    expect(again.files.some((f) => f.name.startsWith("mcp-deps-"))).toBe(false);
    expect(again.keep).toEqual(
      expect.arrayContaining([v.packages.x64.file, v.packages.arm64.file]),
    );
    // 只打一个架构（冒烟的发布计划）：按清单声明的全部架构判断能否沿用，与发布时同一结论；沿用时不要求冒烟记录
    const one = buildMarket({
      root,
      generatedAt: 2,
      prebuilt,
      previous: result.index,
      onlyArch: "x64",
    });
    expect(one.index.entries[0].versions[0].packages).toEqual(v.packages);
    expect(one.files.some((f) => f.name.startsWith("mcp-deps-"))).toBe(false);
    // 沿用时冒烟记录同样要覆盖被沿用的包：没冒烟过（或字节不同）就不发布
    expect(
      buildMarket({ root, generatedAt: 2, prebuilt, previous: result.index, smoked }).index
        .entries[0].versions[0].packages,
    ).toEqual(v.packages);
    expect(
      errorsOf(() =>
        buildMarket({
          root,
          generatedAt: 2,
          prebuilt,
          previous: result.index,
          smoked: { x64: {} },
        }),
      ),
    ).toEqual([expect.stringContaining("沿用的已发布安装包")]);

    // 源码变了而版本没升：失败
    writeFileSync(join(root, "mcp/deps/server/index.mjs"), "changed\n");
    writeFileSync(join(prebuilt, "x64/deps/index.mjs"), "changed\n");
    writeFileSync(join(prebuilt, "arm64/deps/index.mjs"), "changed\n");
    expect(
      errorsOf(() => buildMarket({ root, generatedAt: 3, prebuilt, previous: result.index })),
    ).toEqual([expect.stringContaining("版本号不能复用")]);

    // 预装副本里的源码被改动、或依赖之外多了文件：拒绝
    writeFileSync(join(prebuilt, "x64/deps/index.mjs"), "tampered\n");
    writeFileSync(join(prebuilt, "arm64/deps/extra.js"), "x");
    const errors = errorsOf(() => buildMarket({ root, generatedAt: 4, prebuilt }));
    expect(errors.some((e) => e.includes("x64/deps/index.mjs 与仓库里的源码不一致"))).toBe(true);
    expect(errors.some((e) => e.includes("arm64/deps/extra.js 不是源码"))).toBe(true);
  });

  it("只有 optionalDependencies 的 Node MCP 也算有依赖：用预装副本打包，不直接打包源码", () => {
    const optPkg = JSON.stringify({
      name: "opt",
      private: true,
      optionalDependencies: { n: "1.0.0" },
    });
    const noLock = repo(mcp("opt", { files: { "server/package.json": optPkg } }));
    expect(errorsOf(() => buildMarket({ root: noLock, generatedAt: 1 }))).toContainEqual(
      expect.stringContaining("package-lock.json"),
    );
    const files = { "server/package.json": optPkg, "server/package-lock.json": "{}" };
    const root = repo(mcp("opt", { files }));
    expect(errorsOf(() => buildMarket({ root, generatedAt: 1 }))).toEqual([
      expect.stringContaining("需要 --prebuilt"),
      expect.stringContaining("需要 --prebuilt"),
    ]);
    const prebuilt = repo({});
    for (const arch of ["x64", "arm64"]) {
      const all: Record<string, string> = {
        "index.mjs": "console.log('mcp');\n",
        "package.json": optPkg,
        "package-lock.json": "{}",
        [`node_modules/n-${arch}/index.node`]: arch,
      };
      for (const [p, t] of Object.entries(all)) {
        mkdirSync(dirname(join(prebuilt, arch, "opt", p)), { recursive: true });
        writeFileSync(join(prebuilt, arch, "opt", p), t);
      }
    }
    const result = buildMarket({ root, generatedAt: 1, prebuilt });
    const v = result.index.entries[0].versions[0];
    const arm = result.files.find((f) => f.name === v.packages.arm64.file);
    expect(readZip(arm?.data as Buffer)).toContainEqual([
      "node_modules/n-arm64/index.node",
      "arm64",
    ]);
    // 真正零依赖的条目仍直接打包源码
    const plain = buildMarket({ root: repo(mcp("plain")), generatedAt: 1 });
    const pv = plain.index.entries[0].versions[0];
    const x64 = plain.files.find((f) => f.name === pv.packages.x64.file);
    expect(readZip(x64?.data as Buffer).map(([p]) => p)).toEqual(["index.mjs"]);
  });

  it("同版本的 MCP 启动模板变了必须升版本；只改展示文案可以沿用", () => {
    const root = repo(mcp("demo", { yaml: mcpYaml("env:\n  K:\n    label: 甲\n") }));
    const first = buildMarket({ root, generatedAt: 1 });
    writeFileSync(join(root, "mcp/demo/market.yaml"), mcpYaml("env:\n  K:\n    label: 乙\n"));
    expect(buildMarket({ root, generatedAt: 2, previous: first.index }).index.entries).toHaveLength(
      1,
    );
    writeFileSync(
      join(root, "mcp/demo/market.yaml"),
      mcpYaml("args: [--write]\nenv:\n  K:\n    label: 甲\n"),
    );
    expect(errorsOf(() => buildMarket({ root, generatedAt: 3, previous: first.index }))).toEqual([
      expect.stringContaining("启动模板变了"),
    ]);
    writeFileSync(
      join(root, "mcp/demo/market.yaml"),
      mcpYaml("env:\n  K:\n    label: 甲\n    required: true\n"),
    );
    expect(errorsOf(() => buildMarket({ root, generatedAt: 3, previous: first.index }))).toEqual([
      expect.stringContaining("启动模板变了"),
    ]);
  });

  it("预装依赖里 . 开头的数据目录照常打包（仅排除 npm 的 node_modules/.bin）；只差大小写的路径拒绝", () => {
    const optPkg = JSON.stringify({ name: "d", private: true, dependencies: { n: "1.0.0" } });
    const files = { "server/package.json": optPkg, "server/package-lock.json": "{}" };
    const root = repo(mcp("dot", { files, yaml: mcpYaml("arch: [x64]\n") }));
    const prebuilt = repo({
      "x64/dot/index.mjs": "console.log('mcp');\n",
      "x64/dot/package.json": optPkg,
      "x64/dot/package-lock.json": "{}",
      "x64/dot/node_modules/n/.data/schema.json": "{}",
      "x64/dot/node_modules/n/.bin/table.json": "{}",
      "x64/dot/node_modules/n/node_modules/.bin/sub.cmd": "x",
      "x64/dot/node_modules/.bin/n.cmd": "x",
      "x64/dot/.npmrc": "x",
    });
    const result = buildMarket({ root, generatedAt: 1, prebuilt });
    const v = result.index.entries[0].versions[0];
    const zip = result.files.find((f) => f.name === v.packages.x64.file);
    const paths = readZip(zip?.data as Buffer).map(([p]) => p);
    expect(paths).toContain("node_modules/n/.data/schema.json");
    expect(paths).toContain("node_modules/n/.bin/table.json");
    expect(
      paths.some(
        (p) =>
          p.startsWith("node_modules/.bin/") || p.includes("/node_modules/.bin/") || p === ".npmrc",
      ),
    ).toBe(false);

    // Python 依赖包自身的 .bin 数据目录同样保留
    const pyRoot = repo({
      "mcp/pydot/market.yaml": mcpYaml("arch: [x64]\n")
        .replace("runtime: node", "runtime: python")
        .replace("entry: index.mjs", "entry: app.py"),
      "mcp/pydot/server/app.py": "print(1)\n",
      "mcp/pydot/server/requirements.txt": "demo==1.0.0\n",
    });
    const pyPrebuilt = repo({
      "x64/pydot/app.py": "print(1)\n",
      "x64/pydot/requirements.txt": "demo==1.0.0\n",
      "x64/pydot/site-packages/demo/.bin/table.json": "{}",
    });
    const pyResult = buildMarket({ root: pyRoot, generatedAt: 1, prebuilt: pyPrebuilt });
    const pyZip = pyResult.files.find(
      (f) => f.name === pyResult.index.entries[0].versions[0].packages.x64.file,
    );
    expect(readZip(pyZip?.data as Buffer).map(([p]) => p)).toContain(
      "site-packages/demo/.bin/table.json",
    );

    // 用内存里的路径检查：Windows 默认不区分大小写，夹具写不出两个只差大小写的文件
    expect(caseCollisions(["server/Lib.js", "server/index.mjs", "server/lib.js"])).toEqual([
      ["server/lib.js", "server/Lib.js"],
    ]);
    expect(caseCollisions(["a/b.js", "a/c.js"])).toEqual([]);
    // 文件与另一路径的上级目录只差大小写：Windows 上建不出同名的文件与目录
    expect(caseCollisions(["server/data", "server/DATA/config.json"])).toEqual([
      ["server/DATA/config.json", "server/data"],
    ]);
    expect(caseCollisions(["server/data/a.json", "server/data/b.json"])).toEqual([]);
  });

  it("安装包路径按薄壳的解压规则检查；条目根目录的链接拒绝", () => {
    expect(archivePathOk("node_modules/a/index.js")).toBe(true);
    expect(archivePathOk(`${"a/".repeat(200)}x.js`)).toBe(true); // 超过 260 字符、不超过 1024 字节
    expect(archivePathOk(`${"a/".repeat(520)}x.js`)).toBe(false);
    for (const bad of ["a/../b", "/a", "a//b", "con.txt", "x/LPT1", "a.", "a ", "a:b", "a\u0085b"])
      expect(archivePathOk(bad), bad).toBe(false);
    // 生成器确实用这套规则拦截：Windows 上建不出设备名文件（aux.js），改用各平台都能建的 C1 控制字符（U+0085）
    const c1 = "server/a\u0085b.js";
    const root = repo(mcp("bad", { files: { [c1]: "x" } }));
    expect(errorsOf(() => buildMarket({ root, generatedAt: 1 })).join("\n")).toContain(
      "不能被安装器解压",
    );
    const linked = repo(mcp("linked"));
    const outside = repo({ "secret.txt": "外部文件" });
    if (linkOrSkip(join(outside, "secret.txt"), join(linked, "mcp/linked/README.md")))
      expect(errorsOf(() => buildMarket({ root: linked, generatedAt: 1 })).join("\n")).toContain(
        "README.md 是链接",
      );
  });

  it("拒绝 __proto__ 环境变量声明；先判断复用再读预装，超限新包在读取内容前拒绝", () => {
    // market.yaml 里声明 __proto__ 不能被静默丢弃
    const protoRoot = repo(
      mcp("proto", {
        yaml: mcpYaml("env:\n  __proto__:\n    required: true\n    label: 坏名字\n"),
      }),
    );
    expect(errorsOf(() => buildMarket({ root: protoRoot, generatedAt: 1 })).join("\n")).toContain(
      "__proto__",
    );

    // 首次发布带依赖 MCP，之后源码与架构未变：复用判断在读预装之前，不传 prebuilt 也直接复用
    const depPkg = JSON.stringify({ name: "d", private: true, dependencies: { n: "1.0.0" } });
    const files = { "server/package.json": depPkg, "server/package-lock.json": "{}" };
    const root = repo(mcp("big", { files, yaml: mcpYaml("arch: [x64]\n") }));
    const okPrebuilt = repo({
      "x64/big/index.mjs": "console.log('mcp');\n",
      "x64/big/package.json": depPkg,
      "x64/big/package-lock.json": "{}",
      "x64/big/node_modules/n/index.js": "module.exports = 1;\n",
    });
    const published = buildMarket({ root, generatedAt: 1, prebuilt: okPrebuilt });
    // 不传 prebuilt 且不读取预装文件，沿用已发布包直接成功
    const reused = buildMarket({ root, generatedAt: 2, previous: published.index });
    expect(reused.index.entries[0].versions[0].packages.x64).toEqual(
      published.index.entries[0].versions[0].packages.x64,
    );
    expect(reused.files.some((f: { name: string }) => f.name.endsWith(".zip"))).toBe(false);

    // 同一份超限候选（3 个各 90 MiB，合计 270 MiB > 256 MiB，单个均小于 128 MiB）：
    // 沿用旧包时不读取也不报错；首次发布（无 previous）在读取文件内容前即按总大小拒绝
    const hugePrebuilt = repo({
      "x64/big/index.mjs": "console.log('mcp');\n",
      "x64/big/package.json": depPkg,
      "x64/big/package-lock.json": "{}",
      "x64/big/node_modules/n/a.bin": "",
      "x64/big/node_modules/n/b.bin": "",
      "x64/big/node_modules/n/c.bin": "",
    });
    for (const part of ["a.bin", "b.bin", "c.bin"])
      truncateSync(join(hugePrebuilt, "x64/big/node_modules/n", part), 90 * 1024 * 1024);
    readLog.paths = [];
    expect(
      buildMarket({ root, generatedAt: 3, previous: published.index, prebuilt: hugePrebuilt }).index
        .entries,
    ).toHaveLength(1);
    expect(readLog.paths.filter((p) => p.endsWith(".bin"))).toEqual([]);
    readLog.paths = [];
    expect(
      errorsOf(() => buildMarket({ root, generatedAt: 3, prebuilt: hugePrebuilt })).join("\n"),
    ).toContain("256 MiB");
    // 确认在读取任何超大 .bin 文件内容之前即被元数据限额拒绝（读取次数为 0）
    expect(readLog.paths.filter((p) => p.endsWith(".bin"))).toEqual([]);

    // 预装副本里的源码文件本身被替换为超限文件：同样在 readFileSync 比较内容前被拒绝
    const hugeSourcePrebuilt = repo({
      "x64/big/index.mjs": "",
      "x64/big/package.json": depPkg,
      "x64/big/package-lock.json": "{}",
      "x64/big/node_modules/n/index.js": "module.exports = 1;\n",
    });
    const hugeIndexPath = join(hugeSourcePrebuilt, "x64/big/index.mjs");
    truncateSync(hugeIndexPath, 130 * 1024 * 1024);
    readLog.paths = [];
    expect(
      errorsOf(() => buildMarket({ root, generatedAt: 3, prebuilt: hugeSourcePrebuilt })).join(
        "\n",
      ),
    ).toContain("128 MiB");
    expect(readLog.paths.filter((p) => p === hugeIndexPath)).toEqual([]);
  });

  it("固定示例夹具能通过构建并满足索引契约（含 datetime 与 amap-weather）", () => {
    const fixture = repo({ ...skill("sample-skill"), ...marketMcpFixtures });
    const result = buildMarket({ root: fixture, generatedAt: 1 });
    const kinds = result.index.entries.map(
      (e: { kind: string; name: string }) => `${e.kind}/${e.name}`,
    );
    expect(kinds).toEqual(
      expect.arrayContaining(["skill/sample-skill", "mcp/datetime", "mcp/amap-weather"]),
    );
    const amap = result.index.entries.find((e: { name: string }) => e.name === "amap-weather");
    expect(amap.versions[0].mcp.env.AMAP_KEY).toMatchObject({ required: true, secret: true });
    expect(parseArgs(["--prebuilt", "p"])).toEqual({ prebuilt: "p" });
  });
});
