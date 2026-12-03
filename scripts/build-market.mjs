#!/usr/bin/env node
// 能力市场生成器（ADR 0024 第 6 节）：校验 primus-releases 根目录的 skills/、mcp/、plugins/，为每个条目打安装包，
// 生成 `primus-market` format 1 索引 index.json 与图标、README 附件，供发布仓的工作流发布到固定 Release `market`。
//
//   node scripts/build-market.mjs --root <primus-releases 检出目录> [--out <输出目录，默认 dist/market>]
//     [--previous <已发布的 index.json>] [--commit <提交哈希>] [--generated-at <Unix 秒>]
//     [--keep-list <文件>] [--prebuilt <预装依赖的目录>] [--smoked <冒烟记录所在的预装目录>]
//
// - 校验：条目名（字母、数字、-、_，三类之间不区分大小写不重名）、market.yaml（已知键严格、未知键报错）、
//   技能按 Core 规则解析 SKILL.md（scripts/market-skill.mjs，Core 不加载或只告警的都拒绝，name 须与目录名相同）、
//   密钥扫描（仓库里不得出现真实 Key）、链接（拒绝）、数量与大小上限（与薄壳 skill_archive.rs 一致）。
// - 技能、MCP 与 Core 插件；插件可声明 HTTPS 连接，不接受内嵌的 stdio MCP。
// - MCP（mcp/README.md）：market.yaml 另有运行时、入口、参数、架构、环境变量声明；`server/` 的内容即安装包根目录。
//   有依赖（package.json 的 dependencies 或 optionalDependencies / requirements.txt）的条目需要 --prebuilt：`<目录>/<arch>/<名>/` 是 CI 在
//   对应架构的 Windows 上用内置运行时装好依赖（scripts/market-mcp.mjs prepare）并冒烟通过的副本；生成器核对其中的
//   源码与仓库逐字节一致、多出的文件只在 node_modules/（Node）或 site-packages/（Python）下，再按架构打包
//   `mcp-<名>-<版本>-<arch>.zip`。没有依赖的条目直接打包源码。索引记下源码的 SHA-256（sourceSha256）：同名同版本
//   源码没变就沿用已发布的安装包（依赖重装的字节未必相同），源码变了而版本号没升则失败。
// - 安装包：确定性 zip（条目按路径排序、固定时间戳、stored 不压缩、无额外字段），同样的内容永远得到同样的 SHA-256，
//   与 zlib 版本无关。包内是条目目录下除 market.yaml、README.md、图标与 `.` 开头的项以外的全部文件，解压即
//   `<用户根>/skills/<名>/`。
// - 版本：给出 --previous 时保留已发布的旧版本（供“安装旧版本”与回退）；同名同版本内容变了（SHA-256 或大小不同）、
//   或新版本号低于已发布的最高版本，构建失败。重新构建未改动的条目沿用原来的发布时间。
// - 输出目录先清空；写出 index.json、`<类>-<名>-<版本>.zip`、`icon-<名>.<svg|png>`、`readme-<名>.md`。GitHub Release
//   的附件没有目录，所以图标与 README 是平铺的附件名，相对索引所在的 Release 解析。
// - --smoked：`<目录>/<arch>/smoked-<arch>.json` 是 mcp 作业冒烟过的 MCP 安装包（文件名 → SHA-256）；给出时要发布的
//   新包与要沿用的已发布包都必须与之逐个一致（冒烟的就是最终发布的字节），否则失败。
// - --keep-list：写出发布后 Release 应有的全部附件名（本次输出 + 索引引用的旧版本安装包），工作流据此删除其余附件。
// 单测：scripts/build-market.test.ts。

import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32 } from "node:zlib";
import { parse as parseYaml } from "yaml";
import {
  compareSemVer,
  isReservedEnvName,
  isSafeArg,
  isSafeRelativePath,
  isValidEnvName,
  isValidRange,
  MARKET_ARCHES,
  MARKET_NAME_RE,
  MARKET_PACKAGE_LIMITS,
  parseMarketIndex,
  parseSemVer,
  pluginChannel,
  pluginChannelContract,
  pluginConnector,
  versionPackages,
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
const PLUGIN_YAML_KEYS = new Set([...SKILL_YAML_KEYS, "mcp", "channel"]);

/** MCP market.yaml 在技能之外的已知键 */
const MCP_YAML_KEYS = new Set([
  ...SKILL_YAML_KEYS,
  "runtime",
  "entry",
  "args",
  "arch",
  "env",
  "exposure",
]);
/** 环境变量声明的已知键 */
const MCP_ENV_KEYS = new Set(["label", "description", "required", "secret", "helpUrl"]);
/** Core 认识的暴露方式（apps/desktop 的 mcp-config.ts） */
const MCP_EXPOSURES = ["codemode", "deferred", "direct", "hidden"];
/** MCP 与插件包的上限：与薄壳 market/install.rs 的 LARGE_LIMITS 一致 */
export const MCP_MAX_ENTRIES = 20_000;
export const MCP_MAX_FILE_BYTES = 128 * 1024 * 1024;
/** 各运行时随包依赖所在的目录（只有这里可以出现仓库里没有的文件） */
export const DEP_DIRS = { node: "node_modules", python: "site-packages" };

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
function listFiles(dir, rel, errors, out, keepDot = () => false) {
  for (const name of readdirSync(dir).sort()) {
    const path = rel ? `${rel}/${name}` : name;
    // `.` 开头的项不打包；预装的依赖目录里的除外（依赖自带的 .data 等运行时会读）
    if (name.startsWith(".") && !keepDot(path)) continue;
    const abs = join(dir, name);
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) errors.push(`${path} 是链接，市场条目不能包含链接`);
    else if (st.isDirectory()) listFiles(abs, path, errors, out, keepDot);
    else if (st.isFile()) out.push({ path, abs, size: st.size });
    else errors.push(`${path} 不是普通文件`);
  }
  return out;
}

/** 读条目目录下的 market.yaml（YAML 解析）；读不出或不是有效的 YAML 时抛出。scripts/market-mcp.mjs 也用它 */
export function readManifest(dir) {
  return parseYaml(readFileSync(join(dir, "market.yaml"), "utf8")) ?? {};
}

/** MCP 清单声明的架构（缺省为全部架构）；不合法的写法原样返回，由 readMcp 报错 */
export function manifestArches(meta) {
  return (meta && typeof meta === "object" ? meta.arch : undefined) ?? [...MARKET_ARCHES];
}

/** Node 依赖：package.json 的 dependencies 与 optionalDependencies（预编译的原生模块以可选依赖提供） */
export function nodeDependencyNames(pkg) {
  const names = (v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.keys(v) : []);
  return [...new Set([...names(pkg?.dependencies), ...names(pkg?.optionalDependencies)])];
}

/** 读 market.yaml 并校验与技能共有的键：返回 { meta, common }，问题经 fail 报告 */
function readMeta(dir, keys, fail) {
  let meta = {};
  try {
    meta = readManifest(dir);
  } catch (e) {
    fail(`market.yaml 读不出或不是有效的 YAML（${e instanceof Error ? e.message : e}）`);
  }
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
    fail("market.yaml 应为对象");
    meta = {};
  }
  for (const key of Object.keys(meta)) {
    if (!keys.has(key)) fail(`market.yaml 有未知的键 ${key}`);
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

  // 图标作为单独的附件，不进安装包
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
        icon = { data, ext };
        iconFile = meta.icon;
      } catch {
        fail(`找不到图标 ${meta.icon}`);
      }
    }
  }
  let readme;
  try {
    readme = readFileSync(join(dir, "README.md"));
  } catch {
    readme = undefined;
  }
  for (const [label, data] of [
    ["market.yaml", Buffer.from(JSON.stringify(meta))],
    ["README.md", readme ?? Buffer.alloc(0)],
  ]) {
    for (const hit of scanSecrets(data)) fail(`${label} 疑似包含${hit}，仓库里不得出现真实密钥`);
  }
  return {
    meta,
    common: { title, description, changelog, version, engines, labels, icon, iconFile, readme },
  };
}

/** 由共有字段组成索引条目（不含 versions）与版本信息（不含发布时间与安装包） */
function entryOf(kind, name, common, category) {
  const entry = { name, kind, title: common.title };
  if (common.description) entry.description = common.description;
  if (common.icon) entry.icon = `icon-${name}.${common.icon.ext}`;
  if (common.readme?.length) entry.readme = `readme-${name}.md`;
  entry.metadata = { labels: [...new Set(common.labels)] };
  if (category !== undefined) entry.metadata.category = category;
  const v = { version: common.version };
  if (common.engines) v.engines = common.engines;
  if (common.changelog) v.changelog = common.changelog;
  return {
    entry,
    version: v,
    icon: common.icon ? { name: entry.icon, data: common.icon.data } : undefined,
  };
}

/** 薄壳解压（skill_archive.rs 的 safe_parts）接受的条目名上限（UTF-8 字节） */
export const MAX_ARCHIVE_NAME_BYTES = 1024;

/** Windows 保留的设备名（不分大小写、不论扩展名），与薄壳 skill_archive.rs 的 is_reserved_windows_name 一致 */
function isReservedWindowsName(part) {
  const stem = part.split(".")[0].toUpperCase();
  if (["CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$"].includes(stem)) return true;
  return /^(COM|LPT)[0-9¹²³]$/u.test(stem);
}

/**
 * 安装包里的路径（`/` 分隔）是否能被薄壳解压：与 skill_archive.rs 的 safe_parts 同一套规则（不超过 1024 字节、
 * 不以 / 开头、没有空段、. 与 ..、控制字符与 \ : < > " | ? *、不以点或空格结尾、不是设备名）。
 * 生成器据此拒绝打包，CI 冒烟解压已发布的包时也用它，保证“冒烟能过”即“用户能装”
 */
export function archivePathOk(path) {
  if (!path || Buffer.byteLength(path, "utf8") > MAX_ARCHIVE_NAME_BYTES || path.startsWith("/"))
    return false;
  return path.split("/").every(
    (part) =>
      part !== "" &&
      part !== "." &&
      part !== ".." &&
      // Rust 的 char::is_control：C0、DEL 与 C1 控制字符
      ![...part].some((c) => {
        const cp = c.codePointAt(0) ?? 0;
        return cp < 0x20 || (cp >= 0x7f && cp <= 0x9f);
      }) &&
      !/[\\:<>"|?*]/.test(part) &&
      !part.endsWith(".") &&
      !part.endsWith(" ") &&
      !isReservedWindowsName(part),
  );
}

/**
 * 只差大小写的路径（Windows 的目录不区分大小写，解压后会互相覆盖）：返回 [后出现的路径, 先出现的路径]。
 * 文件与别的路径的上级目录只差大小写也算（如 `data` 与 `DATA/x.json`）；共用同一写法的目录照常。
 * 纯函数，测试不依赖文件系统是否区分大小写
 */
export function caseCollisions(paths) {
  /** 小写写法 → [原文写法, 首次出现在哪个路径] */
  const seen = new Map();
  const out = [];
  for (const path of paths) {
    const parts = path.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const name = parts.slice(0, i).join("/");
      const key = name.toLowerCase();
      const other = seen.get(key);
      if (!other) seen.set(key, [name, path]);
      else if (other[0] !== name || (i === parts.length && other[1] !== path)) {
        out.push([path, other[1]]);
        break;
      }
    }
  }
  return out;
}

/** 读取文件内容前的元数据检查（文件数、大小写冲突、路径安全、单文件与合计大小上限）：返回是否允许继续读文件内容 */
function checkFileLimits(files, limits, fail) {
  let ok = true;
  if (files.length > limits.entries) {
    fail(`文件超过 ${limits.entries} 个`);
    ok = false;
  }
  for (const [path, other] of caseCollisions(files.map((f) => f.path)))
    fail(`${path} 与 ${other} 只差大小写，Windows 上会互相覆盖`);
  let total = 0;
  for (const f of files) {
    if (!archivePathOk(f.path))
      fail(
        `${f.path}：路径不能被安装器解压（超过 1024 字节、含 Windows 不允许的字符或设备名、以点或空格结尾）`,
      );
    if (f.size > limits.file) {
      fail(`${f.path} 超过 ${limits.file / 1024 / 1024} MiB`);
      ok = false;
    }
    total += f.size;
  }
  if (total > limits.total) {
    fail(`文件合计超过 ${limits.total / 1024 / 1024} MiB`);
    ok = false;
  }
  return ok;
}

/** 读出要打包的文件并扫描密钥、检查上限（在读取任何文件内容前先检查数量、路径与大小上限）：返回 [{ path, data }] */
function packFiles(files, limits, fail, checked = false) {
  if (!checked && !checkFileLimits(files, limits, fail)) return [];
  const packed = [];
  for (const f of files) {
    const data = readFileSync(f.abs);
    for (const hit of scanSecrets(data)) fail(`${f.path} 疑似包含${hit}，仓库里不得出现真实密钥`);
    packed.push({ path: f.path, data });
  }
  return packed;
}

const SKILL_LIMITS = {
  entries: MAX_ENTRIES,
  file: MAX_FILE_BYTES,
  total: MARKET_PACKAGE_LIMITS.skill,
};
const MCP_LIMITS = {
  entries: MCP_MAX_ENTRIES,
  file: MCP_MAX_FILE_BYTES,
  total: MARKET_PACKAGE_LIMITS.mcp,
};
const PLUGIN_LIMITS = { ...MCP_LIMITS, total: MARKET_PACKAGE_LIMITS.plugin };

/** 读并校验一个技能条目，返回 { entry（索引条目，不含 versions）, version, packages, icon, readme } */
function readSkill(root, name, errors) {
  const dir = join(root, KIND_DIRS.skill, name);
  const where = `skills/${name}`;
  const local = [];
  const fail = (m) => local.push(`${where}：${m}`);
  const { meta, common } = readMeta(dir, SKILL_YAML_KEYS, fail);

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
  if (!common.readme && skillMd) common.readme = Buffer.from(stripFrontmatter(skillMd), "utf8");

  const fileErrors = [];
  const files = listFiles(dir, "", fileErrors, []).filter(
    (f) => f.path !== "market.yaml" && f.path !== "README.md" && f.path !== common.iconFile,
  );
  for (const e of fileErrors) fail(e);
  const packed = packFiles(files, SKILL_LIMITS, fail);
  errors.push(...local);
  if (local.length) return null;
  const { entry, version, icon } = entryOf("skill", name, common, meta.category);
  return { entry, version, packages: [{ arch: null, files: packed }], icon, readme: common.readme };
}

/** Core 约定目录自动发现；渠道插件允许 channel/*.js；独立插件不使用自定义 package.json 入口或 MCP。 */
function pluginResource(path) {
  const [top, ...rest] = path.split("/");
  if (!rest.length) return false;
  const file = rest.at(-1);
  switch (top) {
    case "extensions":
      return (
        !file.endsWith(".d.ts") &&
        ((rest.length === 1 && /\.(js|ts)$/.test(file)) ||
          (rest.length === 2 && /^index\.(js|ts)$/.test(file)))
      );
    case "channel":
      return (
        (rest.length === 1 && file.endsWith(".js")) || (rest.length === 2 && file === "index.js")
      );
    case "skills":
      return rest.length === 1 ? file.endsWith(".md") : file === "SKILL.md";
    case "prompts":
      return file.endsWith(".md");
    case "themes":
      return file.endsWith(".json");
    default:
      return false;
  }
}

function readPlugin(root, name, errors) {
  const dir = join(root, KIND_DIRS.plugin, name);
  const local = [];
  const fail = (m) => local.push(`plugins/${name}：${m}`);
  const { meta, common } = readMeta(dir, PLUGIN_YAML_KEYS, fail);
  let connector;
  if (meta.mcp !== undefined) {
    const raw = meta.mcp;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      fail("market.yaml mcp 应为远程连接声明");
    } else {
      for (const key of Object.keys(raw))
        if (!["transport", "url", "auth", "exposure", "headers"].includes(key))
          fail(`market.yaml mcp 有未知的键 ${key}`);
      const headers = mcpEnv(raw.headers, fail, "mcp.headers");
      connector = pluginConnector({ ...raw, headers });
      if (!connector)
        fail(
          "插件 mcp 须为不含凭据、查询或片段的 HTTPS 端点；OAuth 不带请求头，apiKey 至少声明一个必填请求头",
        );
    }
  }
  let channel;
  if (meta.channel !== undefined) {
    const raw = meta.channel;
    if (meta.mcp !== undefined) {
      fail("market.yaml 不能同时声明 mcp 与 channel");
    } else if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      fail("market.yaml channel 应为渠道声明对象");
    } else {
      for (const key of Object.keys(raw))
        if (!["runtime", "entry", "auth"].includes(key))
          fail(`market.yaml channel 有未知的键 ${key}`);
      channel = pluginChannel(raw);
      if (!channel) fail("插件 channel 须声明 runtime: node、entry: channel/*.js、auth: qr");
    }
  }
  const fileErrors = [];
  const files = listFiles(dir, "", fileErrors, []).filter(
    (f) => f.path !== "market.yaml" && f.path !== "README.md" && f.path !== common.iconFile,
  );
  for (const e of fileErrors) fail(e);
  for (const { path } of files) {
    const parts = path.toLowerCase().split("/");
    if (["install.json", "mcp"].includes(parts[0]))
      fail(`${path}：不支持内嵌 MCP，且根目录的 install.json 为安装记录保留`);
    if (parts.includes("package.json") || parts.includes("node_modules"))
      fail(`${path}：插件使用约定目录，不支持自定义包清单或 node_modules，请将依赖打进扩展`);
  }
  if (channel && !files.some((f) => f.path === channel.entry))
    fail(`缺少 channel.entry 指定的入口文件 ${channel.entry}`);
  if (!files.some((f) => pluginResource(f.path)))
    fail("缺少可加载的资源（extensions/、channel/、skills/、prompts/ 或 themes/）");

  const packed = packFiles(files, PLUGIN_LIMITS, fail);
  errors.push(...local);
  if (local.length) return null;
  const { entry, version, icon } = entryOf("plugin", name, common, meta.category);
  if (connector) version.mcp = { transport: "http", ...connector };
  if (channel) version.channel = channel;
  return { entry, version, packages: [{ arch: null, files: packed }], icon, readme: common.readme };
}

/** 校验 MCP 的环境变量声明，返回索引里的写法 */
function mcpEnv(value, fail, group = "env") {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    fail(`market.yaml ${group} 应为 { 名字: 声明 } 对象`);
    return undefined;
  }
  const out = {};
  for (const [name, spec] of Object.entries(value)) {
    const p = `market.yaml ${group}.${name}`;
    if (!isValidEnvName(name)) {
      fail(`${p}：变量名只能是字母或 _ 开头的字母、数字、_ 与 -（不能为 __proto__）`);
      continue;
    }
    if (group === "env" && isReservedEnvName(name)) {
      fail(`${p}：是保留的环境变量名（PRIMUS_ 开头、PATH、NODE_OPTIONS、PYTHONPATH 等）`);
      continue;
    }
    if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
      fail(`${p} 应为对象（label、description、required、secret、helpUrl）`);
      continue;
    }
    for (const key of Object.keys(spec)) if (!MCP_ENV_KEYS.has(key)) fail(`${p} 有未知的键 ${key}`);
    const errs = [];
    const field = { required: spec.required === true };
    if (spec.required !== undefined && typeof spec.required !== "boolean")
      errs.push("required 应为 true 或 false");
    if (spec.secret !== undefined && typeof spec.secret !== "boolean")
      errs.push("secret 应为 true 或 false");
    const label = localizedField(spec.label, "label", errs);
    if (!label) errs.push("缺少 label（表单上显示的名字）");
    else field.label = label;
    const description = localizedField(spec.description, "description", errs);
    if (description) field.description = description;
    if (spec.secret === true) field.secret = true;
    if (spec.helpUrl !== undefined) {
      if (typeof spec.helpUrl !== "string" || !/^https:\/\/[^\s/]+[^\s]*$/.test(spec.helpUrl))
        errs.push("helpUrl 应为 https 地址");
      else field.helpUrl = spec.helpUrl;
    }
    for (const e of errs) fail(`${p} ${e}`);
    if (!errs.length) out[name] = field;
  }
  return out;
}

/** 依赖清单：Node 看 package.json 的 dependencies 与 optionalDependencies（需要 package-lock.json），Python 看 requirements.txt（版本须用 == 锁定） */
function mcpDeps(serverDir, runtime, fail) {
  const has = (f) => {
    try {
      return lstatSync(join(serverDir, f)).isFile();
    } catch {
      return false;
    }
  };
  if (runtime === "node") {
    if (has("requirements.txt")) fail("Node 运行时的 MCP 不能有 requirements.txt");
    if (!has("package.json")) return false;
    let pkg;
    try {
      pkg = JSON.parse(readFileSync(join(serverDir, "package.json"), "utf8"));
    } catch {
      fail("server/package.json 不是有效的 JSON");
      return false;
    }
    const deps = nodeDependencyNames(pkg);
    if (deps.length && !has("package-lock.json"))
      fail("server/package.json 有依赖时必须提交 package-lock.json（CI 用 npm ci 按锁定版本安装）");
    return deps.length > 0;
  }
  if (has("package.json")) fail("Python 运行时的 MCP 不能有 package.json");
  if (!has("requirements.txt")) return false;
  const { lines, invalidLines } = parsePythonRequirements(
    readFileSync(join(serverDir, "requirements.txt"), "utf8"),
  );
  for (const lineNo of invalidLines)
    fail(`server/requirements.txt 第 ${lineNo} 行应写成 包名==版本（锁定精确版本）`);
  return lines.length > 0;
}

const PYTHON_PIN_RE =
  /^[A-Za-z0-9][A-Za-z0-9._-]*(\[[A-Za-z0-9._,-]+\])?==[A-Za-z0-9.!+_-]+(\s*;.+)?$/;

/** 解析并校验 requirements.txt：每条有效依赖必须用 == 锁定精确版本，错误只返回 1-based 行号避免把可能含凭证的原文写入日志 */
export function parsePythonRequirements(text) {
  const lines = [];
  const invalidLines = [];
  const raw = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  for (let i = 0; i < raw.length; i++) {
    const line = raw[i].replace(/#.*$/, "").trim();
    if (!line) continue;
    lines.push(line);
    if (!PYTHON_PIN_RE.test(line)) invalidLines.push(i + 1);
  }
  return { lines, invalidLines };
}

/** 递归列出目录下的文件（跳过 . 开头的项，`keepDot` 认可的除外），目录不存在时返回 null */
function listDir(dir, fail, keepDot) {
  try {
    if (!lstatSync(dir).isDirectory()) return null;
  } catch {
    return null;
  }
  const errs = [];
  const files = listFiles(dir, "", errs, [], keepDot);
  for (const e of errs) fail(e);
  return files;
}

/**
 * 读并校验一个 MCP 条目的清单与源码（不读预装依赖目录，供 buildMarket 先判断能否复用已发布包）。
 * 返回 { entry, version（含 mcp 模板与 sourceSha256）, arches, runtime, needsDeps, sourcePacked, icon, readme }
 */
function readMcp(root, name, errors) {
  const dir = join(root, KIND_DIRS.mcp, name);
  const where = `mcp/${name}`;
  const local = [];
  const fail = (m) => local.push(`${where}：${m}`);
  const { meta, common } = readMeta(dir, MCP_YAML_KEYS, fail);

  const runtime = meta.runtime;
  if (runtime !== "node" && runtime !== "python") fail("market.yaml runtime 应为 node 或 python");
  if (typeof meta.entry !== "string" || !isSafeRelativePath(meta.entry))
    fail("market.yaml entry 应为 server/ 内的相对路径（/ 分隔），如 index.mjs");
  if (meta.args !== undefined && (!Array.isArray(meta.args) || !meta.args.every(isSafeArg)))
    fail("market.yaml args 应为字符串数组（每项不超过 1024 个字符，不含控制字符）");
  const arches = manifestArches(meta);
  if (
    !Array.isArray(arches) ||
    !arches.length ||
    arches.some((a) => !MARKET_ARCHES.includes(a)) ||
    new Set(arches).size !== arches.length
  )
    fail(`market.yaml arch 应为 ${MARKET_ARCHES.join("、")} 中不重复的若干项`);
  if (meta.exposure !== undefined && !MCP_EXPOSURES.includes(meta.exposure))
    fail(`market.yaml exposure 只能是 ${MCP_EXPOSURES.join("、")}`);
  const env = mcpEnv(meta.env, fail);

  // 源码：server/ 下提交到仓库的文件即安装包根目录
  const serverDir = join(dir, "server");
  const source = listDir(serverDir, fail);
  if (!source) fail("缺少 server/ 目录（stdio 服务器的源码）");
  // 条目根目录的链接（如指向外部文件的 README.md）同样拒绝；server/ 下的问题由上面的 listDir 报告
  const rootErrors = [];
  const rootFiles = listFiles(dir, "", rootErrors, []).filter((f) => !f.path.startsWith("server/"));
  for (const e of rootErrors) if (!e.startsWith("server/")) fail(e);
  for (const f of rootFiles) {
    if (!["market.yaml", "README.md", common.iconFile].includes(f.path))
      fail(`${f.path}：条目目录下只能放 market.yaml、README.md、图标与 server/`);
  }
  const runtimeOk = runtime === "node" || runtime === "python";
  if (source && runtimeOk) {
    for (const f of source) {
      if (f.path.split("/", 1)[0].toLowerCase() === "install.json")
        fail(`server/${f.path}：安装包根目录的 install.json 为安装记录保留`);
      if (
        f.path
          .split("/")
          .some((seg) => Object.values(DEP_DIRS).includes(seg) || seg === "__pycache__")
      )
        fail(`server/${f.path}：不要提交依赖或缓存目录，依赖由 CI 预装`);
    }
    if (typeof meta.entry === "string" && !source.some((f) => f.path === meta.entry))
      fail(`server/ 里没有入口文件 ${meta.entry}`);
  }
  const needsDeps = source && runtimeOk ? mcpDeps(serverDir, runtime, fail) : false;
  const sourcePacked = source ? packFiles(source, MCP_LIMITS, fail) : [];
  const sourceSha256 = sha256(deterministicZip(sourcePacked));

  errors.push(...local);
  if (local.length) return null;
  const { entry, version, icon } = entryOf("mcp", name, common, meta.category);
  const mcp = { transport: "stdio", runtime, entry: meta.entry };
  if (meta.args?.length) mcp.args = [...meta.args];
  if (env && Object.keys(env).length) mcp.env = env;
  if (meta.exposure !== undefined) mcp.exposure = meta.exposure;
  version.mcp = mcp;
  version.sourceSha256 = sourceSha256;
  // arches：清单声明的全部架构（只打一个架构的冒烟也按它判断能否沿用已发布的包）
  return {
    entry,
    version,
    arches,
    runtime,
    needsDeps,
    sourcePacked,
    icon,
    readme: common.readme,
  };
}

/** 是否是 npm 生成的 `node_modules/.bin`（含嵌套依赖的 `.../node_modules/.bin`）；依赖包自身的数据目录 `.bin` 不在此列 */
function isNpmBinPath(path) {
  const segs = path.split("/");
  return segs.some((seg, i) => seg === ".bin" && i > 0 && segs[i - 1] === "node_modules");
}

/** 需要发布新包时才读取并校验 MCP 各架构的预装依赖，在读取文件内容前按 256 MiB 拒绝超限输入 */
function loadMcpPackages(item, name, prebuilt, onlyArch, errors) {
  const where = `mcp/${name}`;
  const local = [];
  const fail = (m) => local.push(`${where}：${m}`);
  const packages = [];
  for (const arch of item.arches) {
    if (onlyArch && arch !== onlyArch) continue;
    if (!item.needsDeps) {
      packages.push({ arch, files: item.sourcePacked });
      continue;
    }
    if (!prebuilt) {
      fail(
        `有依赖，需要 --prebuilt 提供 ${arch} 上预装好依赖的副本（scripts/market-mcp.mjs prepare）`,
      );
      continue;
    }
    const depDir = DEP_DIRS[item.runtime];
    // 依赖目录里 `.` 开头的数据要保留；仅排除 npm 生成的 node_modules/.bin（命令行入口，Unix 上是链接），
    // 保留 Python 轮子和 Node 依赖包自身的 .bin 数据目录
    const built = listDir(
      join(prebuilt, arch, name),
      fail,
      (p) => p.startsWith(`${depDir}/`) && !(item.runtime === "node" && isNpmBinPath(p)),
    );
    if (!built) {
      fail(`预装目录里没有 ${arch}/${name}`);
      continue;
    }
    const sourcePaths = new Set(item.sourcePacked.map((f) => f.path));
    for (const f of built) {
      if (!sourcePaths.has(f.path) && !f.path.startsWith(`${depDir}/`))
        fail(`预装的 ${arch}/${name}/${f.path} 不是源码，也不在 ${depDir}/ 下`);
    }
    // 在读取任何预装文件内容（包括与源码逐字节比较）之前先按元数据校验单文件与合计大小上限
    if (!checkFileLimits(built, MCP_LIMITS, fail)) continue;
    const byPath = new Map(built.map((f) => [f.path, f]));
    for (const f of item.sourcePacked) {
      const b = byPath.get(f.path);
      if (!b || b.size !== f.data.length || !readFileSync(b.abs).equals(f.data))
        fail(`预装的 ${arch}/${name}/${f.path} 与仓库里的源码不一致`);
    }
    packages.push({ arch, files: packFiles(built, MCP_LIMITS, fail, true) });
  }
  errors.push(...local);
  return local.length ? null : packages;
}

/** MCP 模板里决定安装与启动行为的部分（规范化成字符串比较）；展示用的文案不算 */
export function mcpContract(mcp) {
  if (!mcp) return "";
  const fields = (decl) =>
    Object.keys(decl ?? {})
      .sort()
      .map((k) => [k, decl[k]?.required === true, decl[k]?.secret === true]);
  return JSON.stringify([
    mcp.transport,
    mcp.runtime ?? null,
    mcp.entry ?? null,
    mcp.args ?? [],
    mcp.exposure ?? null,
    fields(mcp.env),
    mcp.url ?? null,
    mcp.auth ?? null,
    fields(mcp.headers),
  ]);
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
 * 生成市场（`onlyArch` 只给 scripts/market-mcp.mjs 的冒烟用：MCP 只处理这一个架构，不支持它的条目跳过；
 * `smoked` 为冒烟记录 `{ <arch>: { <安装包文件名>: <SHA-256> } }`，给出时新 MCP 包必须与之一致）：返回 { index, files: [{ name, data }]（写进输出目录的附件）, keep（发布后 Release 应有的全部附件名） }。
 * 校验不通过时抛出 MarketError（列出全部问题）。
 */
export function buildMarket({ root, previous, commit, generatedAt, prebuilt, onlyArch, smoked }) {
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
  let prev = null;
  if (previous !== undefined && previous !== null) {
    const parsed = parseMarketIndex(previous);
    if (!parsed.ok) throw new MarketError([`已发布的索引无法解析：${parsed.errors.join("；")}`]);
    prev = parsed.index;
  }
  const prevByName = new Map((prev?.entries ?? []).map((e) => [e.name.toLowerCase(), e]));

  const files = [];
  const entries = [];
  /** 生成器当前处理的源清单版本（条目名 → 版本号），用 Map 保留包括 __proto__ 在内的所有合法条目名 */
  const currentVersions = new Map();
  const items = [
    ...names.skill.map((name) => ["skill", name]),
    ...names.mcp.map((name) => ["mcp", name]),
    ...names.plugin.map((name) => ["plugin", name]),
  ];
  const readers = { skill: readSkill, mcp: readMcp, plugin: readPlugin };
  for (const [kind, name] of items) {
    const where = `${KIND_DIRS[kind]}/${name}`;
    const item = readers[kind](root, name, errors);
    if (!item) continue;
    // 只看一个架构（冒烟）：不支持该架构的 MCP 跳过
    if (kind === "mcp" && onlyArch && !item.arches.includes(onlyArch)) continue;
    const ver = item.version.version;
    const old = prevByName.get(name.toLowerCase());
    const versions = [];
    let publishTimestamp = generatedAt;
    let reuse = null;
    let same = null;
    if (old) {
      if (old.kind !== kind || old.name !== name) {
        errors.push(
          `${where}：已发布的同名条目是 ${old.kind}/${old.name}，不能改变类别或名字的大小写`,
        );
        continue;
      }
      same = old.versions.find((v) => v.version === ver) ?? null;
      // MCP 的安装契约（运行时、入口、参数、暴露方式、环境变量名与必填 / 密码属性）变了必须升版本：
      // 已安装同一版本的用户不会更新，新模板也不能配旧安装包。只改展示文案（label、description、helpUrl）可以复用
      if (same && kind !== "skill" && mcpContract(same.mcp) !== mcpContract(item.version.mcp)) {
        errors.push(
          `${where}：版本 ${ver} 已发布，但 MCP 的启动模板变了（运行时、入口、远端连接或字段声明）；请在 market.yaml 里升版本号`,
        );
        continue;
      }
      if (
        same &&
        kind === "plugin" &&
        pluginChannelContract(same.channel) !== pluginChannelContract(item.version.channel)
      ) {
        errors.push(`${where}：版本 ${ver} 已发布，但渠道声明变了；请在 market.yaml 里升版本号`);
        continue;
      }
      if (same) {
        publishTimestamp = same.publishTimestamp;
        // 先于读取预装文件与生成 ZIP 判断能否复用：MCP 源码与架构集合都没变时直接沿用已发布的安装包
        const sameArches =
          kind === "mcp" &&
          JSON.stringify(Object.keys(same.packages ?? {}).sort()) ===
            JSON.stringify([...item.arches].sort());
        if (
          kind === "mcp" &&
          same.sourceSha256 &&
          same.sourceSha256 === item.version.sourceSha256 &&
          sameArches
        )
          reuse = same;
      } else {
        const highest = old.versions.reduce(
          (a, v) => (compareSemVer(v.version, a) > 0 ? v.version : a),
          old.versions[0].version,
        );
        if (compareSemVer(ver, highest) < 0) {
          errors.push(`${where}：版本 ${ver} 低于已发布的 ${highest}，版本只增不减`);
          continue;
        }
      }
      versions.push(...old.versions.filter((v) => v.version !== ver));
    }
    if (reuse) {
      // 给出冒烟记录时，沿用的已发布包也必须正是 mcp 作业冒烟过的那个（两个作业之间 Release 上的索引变了也不放过）
      const unsmokedReuse = smoked
        ? Object.entries(reuse.packages ?? {}).find(
            ([arch, p]) => smoked[arch]?.[p.file] !== p.sha256,
          )
        : undefined;
      if (unsmokedReuse) {
        errors.push(
          `${where}：沿用的已发布安装包 ${unsmokedReuse[1].file} 没有经过本次冒烟，或与冒烟时的字节不同，不发布`,
        );
        continue;
      }
      versions.push({ ...item.version, packages: reuse.packages, publishTimestamp });
    } else {
      const packages =
        kind === "mcp" ? loadMcpPackages(item, name, prebuilt, onlyArch, errors) : item.packages;
      if (!packages) continue;
      // 技能与插件各一个安装包，MCP 每个架构一个。
      const built = packages.map(({ arch, files: packed }) => {
        const zip = deterministicZip(packed);
        const file = arch ? `${kind}-${name}-${ver}-${arch}.zip` : `${kind}-${name}-${ver}.zip`;
        return { arch, zip, pkg: { file, size: zip.length, sha256: sha256(zip) } };
      });
      const fresh = { ...item.version };
      if (kind === "mcp") fresh.packages = Object.fromEntries(built.map((b) => [b.arch, b.pkg]));
      else fresh.package = built[0].pkg;
      if (same) {
        const a = versionPackages(same);
        const b = versionPackages(fresh);
        const identical =
          a.length === b.length &&
          a.every(
            (p, i) => p.sha256 === b[i].sha256 && p.size === b[i].size && p.file === b[i].file,
          );
        if (!identical) {
          errors.push(
            `${where}：版本 ${ver} 已发布，但内容变了；已发布的版本号不能复用，请在 market.yaml 里升版本号`,
          );
          continue;
        }
      }
      // 兜底检查 ZIP 头开销使总包超限的边界情况（原始文件大小总和已在 packFiles 读取内容前检查）
      const tooBig = built.find((b) => b.zip.length > MARKET_PACKAGE_LIMITS[kind]);
      if (tooBig) {
        errors.push(
          `${where}：安装包 ${tooBig.pkg.file} 超过 ${MARKET_PACKAGE_LIMITS[kind] / 1024 / 1024} MiB`,
        );
        continue;
      }
      // 给出冒烟记录（publish 作业）时：要发布的新 MCP 包必须正是 mcp 作业冒烟过的字节
      const unsmoked =
        kind === "mcp" && smoked
          ? built.find((b) => smoked[b.arch]?.[b.pkg.file] !== b.pkg.sha256)
          : undefined;
      if (unsmoked) {
        errors.push(
          `${where}：安装包 ${unsmoked.pkg.file} 没有经过冒烟，或与冒烟时的字节不同（SHA-256 不符），不发布`,
        );
        continue;
      }
      versions.push({ ...fresh, publishTimestamp });
      for (const b of built) files.push({ name: b.pkg.file, data: b.zip });
    }
    currentVersions.set(name, ver);
    versions.sort((a, b) => compareSemVer(b.version, a.version));
    entries.push({ ...item.entry, versions });
    if (item.icon) files.push(item.icon);
    if (item.readme?.length) files.push({ name: item.entry.readme, data: item.readme });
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
  for (const e of entries)
    for (const v of e.versions) for (const p of versionPackages(v)) keep.add(p.file);
  return { index, files, keep: [...keep].sort(), currentVersions };
}

/** 冒烟记录的文件名（scripts/market-mcp.mjs smoke 写在 `<预装目录>/<arch>/` 下，随预装工件交给 publish 作业） */
export const smokedFile = (arch) => `smoked-${arch}.json`;

/** 读出各架构的冒烟记录：`{ <arch>: { <安装包文件名>: <SHA-256> } }`；某个架构没有记录时为空 */
export function readSmoked(dir) {
  const out = {};
  for (const arch of MARKET_ARCHES) {
    const file = join(dir, arch, smokedFile(arch));
    out[arch] = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  }
  return out;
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
    "--prebuilt": "prebuilt",
    "--smoked": "smoked",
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

/** CLI 必须指向完整资源仓，避免把漏检出目录误当成下架。 */
export function resolveMarketRoot(root) {
  if (!root) throw new Error("需要 --root 指向 primus-releases 检出目录");
  const dir = resolve(root);
  for (const name of Object.values(KIND_DIRS)) {
    if (!lstatSync(join(dir, name), { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`市场源缺少普通目录 ${name}/：${dir}`);
    }
  }
  return dir;
}

function main() {
  const repo = fileURLToPath(new URL("..", import.meta.url));
  const opts = parseArgs(process.argv.slice(2));
  const root = resolveMarketRoot(opts.root);
  const out = resolve(opts.out ?? join(repo, "dist/market"));
  const previous = opts.previous ? JSON.parse(readFileSync(opts.previous, "utf8")) : undefined;
  const result = buildMarket({
    root,
    previous,
    commit: opts.commit,
    generatedAt: opts.generatedAt ?? Math.floor(Date.now() / 1000),
    prebuilt: opts.prebuilt ? resolve(opts.prebuilt) : undefined,
    smoked: opts.smoked ? readSmoked(resolve(opts.smoked)) : undefined,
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
