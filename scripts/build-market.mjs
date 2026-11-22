#!/usr/bin/env node
// 能力市场生成器（ADR 0024 第 6 节）：校验仓库根目录的 skills/、mcp/、plugins/，为每个条目打安装包，
// 生成 `primus-market` format 1 索引 index.json 与图标、README 附件，交给 .github/workflows/market.yml 发布到
// skaduv/primus-releases 的固定 Release `market`。
//
//   node scripts/build-market.mjs [--root <仓库根>] [--out <输出目录，默认 dist/market>]
//     [--previous <已发布的 index.json>] [--commit <提交哈希>] [--generated-at <Unix 秒>]
//     [--keep-list <文件>]
//
// - 校验：条目名（字母、数字、-、_，三类之间不区分大小写不重名）、market.yaml（已知键严格、未知键报错）、
//   技能按 Core 规则解析 SKILL.md（scripts/market-skill.mjs，Core 不加载或只告警的都拒绝，name 须与目录名相同）、
//   密钥扫描（仓库里不得出现真实 Key）、链接（拒绝）、数量与大小上限（与薄壳 skill_archive.rs 一致）。
// - M1 只支持技能：mcp/、plugins/ 下出现条目即失败（流水线在 M2 / M3 加入）。
// - 安装包：确定性 zip（条目按路径排序、固定时间戳、stored 不压缩、无额外字段），同样的内容永远得到同样的 SHA-256，
//   与 zlib 版本无关。包内是条目目录下除 market.yaml、README.md、图标与 `.` 开头的项以外的全部文件，解压即
//   `<用户根>/skills/<名>/`。
// - 版本：给出 --previous 时保留已发布的旧版本（供“安装旧版本”与回退）；同名同版本内容变了（SHA-256 或大小不同）、
//   或新版本号低于已发布的最高版本，构建失败。重新构建未改动的条目沿用原来的发布时间。
// - 输出目录先清空；写出 index.json、`<类>-<名>-<版本>.zip`、`icon-<名>.<svg|png>`、`readme-<名>.md`。GitHub Release
//   的附件没有目录，所以图标与 README 是平铺的附件名，相对索引所在的 Release 解析。
// - --keep-list：写出发布后 Release 应有的全部附件名（本次输出 + 索引引用的旧版本安装包），工作流据此删除其余附件。
// 单测：scripts/build-market.test.ts。

import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32 } from "node:zlib";
import { parse as parseYaml } from "yaml";
import {
  compareSemVer,
  isValidRange,
  MARKET_NAME_RE,
  MARKET_PACKAGE_LIMITS,
  parseMarketIndex,
  parseSemVer,
} from "../packages/protocol/src/market.ts";
import { checkSkill, stripFrontmatter } from "./market-skill.mjs";

/** 官方市场的索引级元数据：分类与标签在这里声明，条目的 market.yaml 只能引用这里有的键 */
export const MARKET_META = {
  id: "official",
  title: { zh: "乾元官方市场", en: "Primus Official" },
  categories: {
    office: { title: { zh: "办公" } },
    writing: { title: { zh: "写作" } },
    dev: { title: { zh: "开发" } },
    data: { title: { zh: "数据" } },
    learning: { title: { zh: "学习" } },
    life: { title: { zh: "生活" } },
  },
  labels: {
    featured: { title: { zh: "精选" } },
  },
};

/** 三个目录与条目类别 */
export const KIND_DIRS = { skill: "skills", mcp: "mcp", plugin: "plugins" };
/** 每类目录根下允许的非条目文件 */
const ROOT_FILES = new Set(["README.md", ".gitkeep"]);
/** 与薄壳 skill_archive.rs 一致的上限 */
export const MAX_ENTRIES = 5000;
export const MAX_FILE_BYTES = 32 * 1024 * 1024;
/** 图标最大字节数 */
export const MAX_ICON_BYTES = 256 * 1024;
/** 与薄壳 `market.rs` 的 `INDEX_MAX_BYTES` 一致：超过它的索引客户端拒收，市场就再也刷新不了 */
export const MAX_INDEX_BYTES = 4 * 1024 * 1024;
const ICON_EXTS = ["svg", "png"];
/** 技能 market.yaml 的已知键 */
const SKILL_YAML_KEYS = new Set([
  "title",
  "description",
  "category",
  "labels",
  "version",
  "engines",
  "changelog",
  "icon",
]);

/** 密钥扫描规则：只报文件与规则名，不打印匹配到的内容 */
export const SECRET_PATTERNS = [
  ["OpenAI / Anthropic 风格密钥", /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/],
  ["GitHub 令牌", /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}\b|\bgithub_pat_[A-Za-z0-9_]{22,}/],
  ["AWS 访问密钥", /\bAKIA[0-9A-Z]{16}\b/],
  ["Google API Key", /\bAIza[0-9A-Za-z_-]{35}\b/],
  ["Slack 令牌", /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ["私钥", /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/],
];

export class MarketError extends Error {
  constructor(errors) {
    super(`能力市场构建失败：\n${errors.map((e) => `  - ${e}`).join("\n")}`);
    this.errors = errors;
  }
}

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

/** 扫描内容中的密钥，返回命中的规则名 */
export function scanSecrets(data) {
  const text = Buffer.isBuffer(data) ? data.toString("latin1") : String(data);
  return SECRET_PATTERNS.filter(([, re]) => re.test(text)).map(([name]) => name);
}

/**
 * 确定性 zip（stored）：条目按路径的 UTF-8 字节序排序，时间戳固定为 1980-01-01 00:00，UTF-8 文件名标志，
 * 创建系统记为 DOS（不写 Unix 属性），没有额外字段与注释。`files` 为 [{ path, data }]，path 用 `/` 分隔。
 */
export function deterministicZip(files) {
  const sorted = [...files].sort((a, b) =>
    Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)),
  );
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { path, data } of sorted) {
    const name = Buffer.from(path, "utf8");
    const crc = crc32(data);
    const header = (central) => {
      const b = Buffer.alloc(central ? 46 : 30);
      let o = 0;
      const u16 = (v) => {
        b.writeUInt16LE(v, o);
        o += 2;
      };
      const u32 = (v) => {
        b.writeUInt32LE(v >>> 0, o);
        o += 4;
      };
      u32(central ? 0x02014b50 : 0x04034b50);
      if (central) u16(20); // made by：DOS，2.0
      u16(20); // version needed
      u16(0x0800); // UTF-8 文件名
      u16(0); // stored
      u16(0); // 时间 00:00:00
      u16(0x0021); // 日期 1980-01-01
      u32(crc);
      u32(data.length);
      u32(data.length);
      u16(name.length);
      u16(0); // extra
      if (central) {
        u16(0); // comment
        u16(0); // disk
        u16(0); // internal attrs
        u32(0); // external attrs
        u32(offset);
      }
      return Buffer.concat([b, name]);
    };
    const local = header(false);
    locals.push(local, data);
    centrals.push(header(true));
    offset += local.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(sorted.length, 8);
  end.writeUInt16LE(sorted.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

/** market.yaml 的文本字段：字符串视为中文，或 { 语言: 文本 } */
function localizedField(value, path, errors) {
  if (value === undefined) return undefined;
  if (typeof value === "string" && value.trim()) return { zh: value.trim() };
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const out = {};
    for (const [lang, v] of Object.entries(value)) {
      if (typeof v === "string" && v.trim()) out[lang] = v.trim();
      else errors.push(`${path}.${lang} 应为非空字符串`);
    }
    if (Object.keys(out).length) return out;
  }
  errors.push(`${path} 应为非空字符串或 { 语言: 文本 }`);
  return undefined;
}

/** 递归列出条目目录下的文件（`/` 分隔的相对路径）；拒绝链接，跳过 `.` 开头的项 */
function listFiles(dir, rel, errors, out) {
  for (const name of readdirSync(dir).sort()) {
    if (name.startsWith(".")) continue;
    const abs = join(dir, name);
    const path = rel ? `${rel}/${name}` : name;
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) errors.push(`${path} 是链接，市场条目不能包含链接`);
    else if (st.isDirectory()) listFiles(abs, path, errors, out);
    else if (st.isFile()) out.push({ path, abs, size: st.size });
    else errors.push(`${path} 不是普通文件`);
  }
  return out;
}

/** 读并校验一个技能条目，返回 { entry（索引条目，不含 versions）, version, files（打包的文件）, assets } */
function readSkill(root, name, errors) {
  const dir = join(root, KIND_DIRS.skill, name);
  const where = `skills/${name}`;
  const local = [];
  const fail = (m) => local.push(`${where}：${m}`);
  let meta = {};
  try {
    meta = parseYaml(readFileSync(join(dir, "market.yaml"), "utf8")) ?? {};
  } catch (e) {
    fail(`market.yaml 读不出或不是有效的 YAML（${e instanceof Error ? e.message : e}）`);
  }
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
    fail("market.yaml 应为对象");
    meta = {};
  }
  for (const key of Object.keys(meta)) {
    if (!SKILL_YAML_KEYS.has(key)) fail(`market.yaml 有未知的键 ${key}`);
  }
  const yamlErrors = [];
  const title = localizedField(meta.title, "title", yamlErrors);
  if (!title) yamlErrors.push("缺少 title");
  const description = localizedField(meta.description, "description", yamlErrors);
  const changelog = localizedField(meta.changelog, "changelog", yamlErrors);
  for (const e of yamlErrors) fail(`market.yaml ${e}`);
  const version = typeof meta.version === "string" ? meta.version : String(meta.version ?? "");
  if (!parseSemVer(version)) fail(`market.yaml version（${version}）不是 SemVer 版本号`);
  let engines;
  if (meta.engines !== undefined) {
    const primus = meta.engines?.primus;
    const keys = meta.engines && typeof meta.engines === "object" ? Object.keys(meta.engines) : [];
    if (keys.some((k) => k !== "primus") || typeof primus !== "string" || !isValidRange(primus))
      fail("market.yaml engines 只能是 { primus: <兼容范围> }，如 >=0.9.0");
    else engines = { primus };
  }
  if (meta.category !== undefined && !(meta.category in MARKET_META.categories))
    fail(`market.yaml category（${meta.category}）未在 MARKET_META.categories 中声明`);
  const labels = meta.labels ?? [];
  if (!Array.isArray(labels) || labels.some((l) => !(l in MARKET_META.labels)))
    fail("market.yaml labels 只能引用 MARKET_META.labels 中声明的标签");

  // SKILL.md：按 Core 规则解析
  let skillMd = "";
  try {
    skillMd = readFileSync(join(dir, "SKILL.md"), "utf8");
  } catch {
    fail("缺少 SKILL.md（技能目录的根上必须有 SKILL.md）");
  }
  if (skillMd) {
    const check = checkSkill(skillMd, name);
    for (const e of check.errors) fail(`SKILL.md Core 不会加载：${e}`);
    for (const w of check.warnings) fail(`SKILL.md ${w}`);
    if (check.name !== name) fail(`SKILL.md 的 name（${check.name}）应与目录名相同`);
  }

  // 图标与 README 作为单独的附件，不进安装包
  let icon;
  let iconFile;
  if (meta.icon !== undefined) {
    const ext = String(meta.icon).split(".").pop()?.toLowerCase();
    if (typeof meta.icon !== "string" || meta.icon.includes("/") || !ICON_EXTS.includes(ext))
      fail("market.yaml icon 应为条目目录下的 .svg 或 .png 文件名");
    else {
      try {
        const data = readFileSync(join(dir, meta.icon));
        if (data.length > MAX_ICON_BYTES) fail(`图标超过 ${MAX_ICON_BYTES / 1024} KiB`);
        if (ext === "svg" && /<script|\son[a-z]+\s*=|javascript:/i.test(data.toString("utf8")))
          fail("SVG 图标不能包含脚本或事件属性");
        // 图标不进安装包，单独作为公开附件发布，同样要扫描密钥（SVG 注释里也可能夹带）
        for (const hit of scanSecrets(data))
          fail(`图标 ${meta.icon} 疑似包含${hit}，仓库里不得出现真实密钥`);
        icon = { name: `icon-${name}.${ext}`, data };
        iconFile = meta.icon;
      } catch {
        fail(`找不到图标 ${meta.icon}`);
      }
    }
  }
  const fileErrors = [];
  const files = listFiles(dir, "", fileErrors, []).filter(
    (f) => f.path !== "market.yaml" && f.path !== "README.md" && f.path !== iconFile,
  );
  for (const e of fileErrors) fail(e);
  let readme;
  try {
    readme = readFileSync(join(dir, "README.md"));
  } catch {
    readme = skillMd ? Buffer.from(stripFrontmatter(skillMd), "utf8") : undefined;
  }

  if (files.length > MAX_ENTRIES) fail(`文件超过 ${MAX_ENTRIES} 个`);
  const packed = [];
  let total = 0;
  for (const f of files) {
    if (f.size > MAX_FILE_BYTES) fail(`${f.path} 超过 ${MAX_FILE_BYTES / 1024 / 1024} MiB`);
    total += f.size;
    const data = readFileSync(f.abs);
    for (const hit of scanSecrets(data)) fail(`${f.path} 疑似包含${hit}，仓库里不得出现真实密钥`);
    packed.push({ path: f.path, data });
  }
  for (const [label, data] of [
    ["market.yaml", Buffer.from(JSON.stringify(meta))],
    ["README.md", readme ?? Buffer.alloc(0)],
  ]) {
    for (const hit of scanSecrets(data)) fail(`${label} 疑似包含${hit}，仓库里不得出现真实密钥`);
  }
  if (total > MARKET_PACKAGE_LIMITS.skill)
    fail(`文件合计超过 ${MARKET_PACKAGE_LIMITS.skill / 1024 / 1024} MiB`);
  errors.push(...local);
  if (local.length) return null;

  const entry = { name, kind: "skill", title };
  if (description) entry.description = description;
  if (icon) entry.icon = icon.name;
  if (readme?.length) entry.readme = `readme-${name}.md`;
  entry.metadata = { labels: [...new Set(labels)] };
  if (meta.category !== undefined) entry.metadata.category = meta.category;
  const v = { version };
  if (engines) v.engines = engines;
  if (changelog) v.changelog = changelog;
  return { entry, version: v, files: packed, icon, readme };
}

/** 列出一类目录下的条目名；根下只允许 README.md 与 .gitkeep */
function listEntries(root, kind, errors) {
  const dir = join(root, KIND_DIRS[kind]);
  let names = [];
  try {
    names = readdirSync(dir).sort();
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    const st = lstatSync(join(dir, name));
    if (st.isDirectory() && !st.isSymbolicLink()) {
      if (!MARKET_NAME_RE.test(name))
        errors.push(`${KIND_DIRS[kind]}/${name}：条目名只能包含字母、数字、- 与 _，最长 64`);
      else out.push(name);
    } else if (!ROOT_FILES.has(name)) {
      errors.push(`${KIND_DIRS[kind]}/${name}：目录根下只能放条目文件夹、README.md 与 .gitkeep`);
    }
  }
  return out;
}

/**
 * 生成市场：返回 { index, files: [{ name, data }]（写进输出目录的附件）, keep（发布后 Release 应有的全部附件名） }。
 * 校验不通过时抛出 MarketError（列出全部问题）。
 */
export function buildMarket({ root, previous, commit, generatedAt }) {
  const errors = [];
  const seen = new Map();
  const names = {};
  for (const kind of Object.keys(KIND_DIRS)) {
    names[kind] = listEntries(root, kind, errors);
    for (const name of names[kind]) {
      const key = name.toLowerCase();
      if (seen.has(key))
        errors.push(
          `${KIND_DIRS[kind]}/${name} 与 ${seen.get(key)} 重名（安装 ID 在三类之间唯一）`,
        );
      else seen.set(key, `${KIND_DIRS[kind]}/${name}`);
    }
  }
  for (const kind of ["mcp", "plugin"]) {
    for (const name of names[kind])
      errors.push(
        `${KIND_DIRS[kind]}/${name}：当前版本（M1）只支持技能，${kind === "mcp" ? "MCP" : "插件"}条目的打包流水线尚未加入`,
      );
  }

  let prev = null;
  if (previous !== undefined && previous !== null) {
    const parsed = parseMarketIndex(previous);
    if (!parsed.ok) throw new MarketError([`已发布的索引无法解析：${parsed.errors.join("；")}`]);
    prev = parsed.index;
  }
  const prevByName = new Map((prev?.entries ?? []).map((e) => [e.name.toLowerCase(), e]));

  const files = [];
  const entries = [];
  for (const name of names.skill) {
    const skill = readSkill(root, name, errors);
    if (!skill) continue;
    const zip = deterministicZip(skill.files);
    const pkg = {
      file: `skill-${name}-${skill.version.version}.zip`,
      size: zip.length,
      sha256: sha256(zip),
    };
    if (zip.length > MARKET_PACKAGE_LIMITS.skill) {
      errors.push(`skills/${name}：安装包超过 ${MARKET_PACKAGE_LIMITS.skill / 1024 / 1024} MiB`);
      continue;
    }
    const old = prevByName.get(name.toLowerCase());
    const versions = [];
    let publishTimestamp = generatedAt;
    if (old) {
      if (old.kind !== "skill" || old.name !== name) {
        errors.push(
          `skills/${name}：已发布的同名条目是 ${old.kind}/${old.name}，不能改变类别或名字的大小写`,
        );
        continue;
      }
      const same = old.versions.find((v) => v.version === skill.version.version);
      if (same) {
        if (
          same.package.sha256 !== pkg.sha256 ||
          same.package.size !== pkg.size ||
          same.package.file !== pkg.file
        ) {
          errors.push(
            `skills/${name}：版本 ${skill.version.version} 已发布，但内容变了；已发布的版本号不能复用，请在 market.yaml 里升版本号`,
          );
          continue;
        }
        publishTimestamp = same.publishTimestamp;
      } else {
        const highest = old.versions.reduce(
          (a, v) => (compareSemVer(v.version, a) > 0 ? v.version : a),
          old.versions[0].version,
        );
        if (compareSemVer(skill.version.version, highest) < 0) {
          errors.push(
            `skills/${name}：版本 ${skill.version.version} 低于已发布的 ${highest}，版本只增不减`,
          );
          continue;
        }
      }
      versions.push(...old.versions.filter((v) => v.version !== skill.version.version));
    }
    versions.push({ ...skill.version, publishTimestamp, package: pkg });
    versions.sort((a, b) => compareSemVer(b.version, a.version));
    entries.push({ ...skill.entry, versions });
    files.push({ name: pkg.file, data: zip });
    if (skill.icon) files.push(skill.icon);
    if (skill.readme?.length) files.push({ name: skill.entry.readme, data: skill.readme });
  }
  if (errors.length) throw new MarketError(errors);

  const index = {
    format: 1,
    id: MARKET_META.id,
    title: MARKET_META.title,
    ...(commit ? { commit } : {}),
    generatedAt,
    metadata: { categories: MARKET_META.categories, labels: MARKET_META.labels },
    entries,
  };
  const check = parseMarketIndex(index, { strict: true });
  if (!check.ok) throw new MarketError(check.errors.map((e) => `生成的索引不合格：${e}`));
  const indexData = Buffer.from(`${JSON.stringify(index, null, 2)}\n`, "utf8");
  if (indexData.length > MAX_INDEX_BYTES)
    throw new MarketError([
      `index.json 有 ${indexData.length} 字节，超过客户端上限 ${MAX_INDEX_BYTES / 1024 / 1024} MiB`,
    ]);
  files.push({ name: "index.json", data: indexData });
  const keep = new Set(files.map((f) => f.name));
  for (const e of entries) for (const v of e.versions) keep.add(v.package.file);
  return { index, files, keep: [...keep].sort() };
}

/** 清空输出目录并写出附件 */
export function writeMarket(out, result) {
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  for (const f of result.files) writeFileSync(join(out, f.name), f.data);
}

export function parseArgs(argv) {
  const opts = {};
  const known = {
    "--root": "root",
    "--out": "out",
    "--previous": "previous",
    "--commit": "commit",
    "--generated-at": "generatedAt",
    "--keep-list": "keepList",
  };
  for (let i = 0; i < argv.length; i++) {
    const key = known[argv[i]];
    if (!key || i + 1 >= argv.length) throw new Error(`未知参数或缺少值：${argv[i]}`);
    opts[key] = argv[++i];
  }
  if (opts.generatedAt !== undefined) {
    const n = Number(opts.generatedAt);
    if (!Number.isSafeInteger(n) || n < 0) throw new Error("--generated-at 应为 Unix 秒");
    opts.generatedAt = n;
  }
  if (opts.commit !== undefined && !/^[0-9a-f]{7,64}$/.test(opts.commit))
    throw new Error("--commit 应为提交哈希");
  return opts;
}

function main() {
  const repo = fileURLToPath(new URL("..", import.meta.url));
  const opts = parseArgs(process.argv.slice(2));
  const root = resolve(opts.root ?? repo);
  const out = resolve(opts.out ?? join(repo, "dist/market"));
  const previous = opts.previous ? JSON.parse(readFileSync(opts.previous, "utf8")) : undefined;
  const result = buildMarket({
    root,
    previous,
    commit: opts.commit,
    generatedAt: opts.generatedAt ?? Math.floor(Date.now() / 1000),
  });
  writeMarket(out, result);
  if (opts.keepList) writeFileSync(opts.keepList, `${result.keep.join("\n")}\n`);
  for (const f of result.files) console.log(`${f.name}\t${f.data.length}`);
  console.error(`✓ ${result.index.entries.length} 个条目 → ${out}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  }
}
