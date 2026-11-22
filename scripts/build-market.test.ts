import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseMarketIndex } from "../packages/protocol/src/market.ts";
import {
  buildMarket,
  deterministicZip,
  MarketError,
  parseArgs,
  scanSecrets,
  writeMarket,
} from "./build-market.mjs";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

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
    expectHit("mcp/amap", "只支持技能");
    expectHit("plugins/nodesc", "重名");
    expect(errors.join("\n")).not.toContain("a".repeat(32));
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
    symlinkSync("/etc/hostname", join(root, "skills/alpha/link.md"));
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
