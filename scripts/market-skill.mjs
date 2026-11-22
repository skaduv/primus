// 技能文件（SKILL.md）的 Core 加载规则，供能力市场生成器（build-market.mjs）在 Node 中使用（ADR 0024 第 6 节）。
// 规则与前端 apps/desktop/src/features/capabilities/skill-frontmatter.ts 逐条一致（那里带界面文案、依赖 `@/` 别名，
// Node 脚本无法直接导入）；两边的一致性由 apps/desktop/src/features/market/skill-parity.test.ts 用同一组样例核对：
// - frontmatter：去掉开头的 BOM、换行统一为 \n 后以 `---` 开头，到下一个 `\n---` 为止；没有时视为空；
//   YAML 用 Core 同一个解析器（`yaml` 包）的 `parse`，解析失败时 Core 不加载；
// - description 不是字符串或为空白时 Core 不加载；name 缺省（或不是非空字符串）时用目录名；
// - 名称（小写字母、数字、连字符，最长 64，不以连字符开头或结尾、不含连续连字符）与 description 长度（最长 1024）的问题
//   Core 只告警。市场对第一方技能更严格：生成器把告警也当作错误。

import { parse } from "yaml";

export const MAX_NAME_LENGTH = 64;
export const MAX_DESCRIPTION_LENGTH = 1024;

const normalizeNewlines = (value) => value.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
const stripBom = (value) => (value.charCodeAt(0) === 0xfeff ? value.slice(1) : value);

/** 取出 frontmatter 的 YAML 文本；没有时为 null */
export function extractFrontmatter(content) {
  const normalized = normalizeNewlines(stripBom(content));
  if (!normalized.startsWith("---")) return null;
  const endIndex = normalized.indexOf("\n---", 3);
  if (endIndex === -1) return null;
  return normalized.slice(4, endIndex);
}

/** 去掉 frontmatter 后的正文（市场详情页的 README 缺省时用它） */
export function stripFrontmatter(content) {
  const normalized = normalizeNewlines(stripBom(content));
  if (extractFrontmatter(content) === null) return normalized;
  const endIndex = normalized.indexOf("\n---", 3);
  const rest = normalized.slice(endIndex + 4);
  const newline = rest.indexOf("\n");
  return (newline === -1 ? "" : rest.slice(newline + 1)).replace(/^\n+/, "");
}

const field = (data, key) => (data !== null && typeof data === "object" ? data[key] : undefined);

/** 名称规则（Core 只告警） */
export function nameWarnings(name) {
  const w = [];
  if (name.length > MAX_NAME_LENGTH) w.push(`名称超过 ${MAX_NAME_LENGTH} 个字符`);
  if (!/^[a-z0-9-]+$/.test(name)) w.push("名称只能包含小写字母、数字和连字符");
  if (name.startsWith("-") || name.endsWith("-")) w.push("名称不能以连字符开头或结尾");
  if (name.includes("--")) w.push("名称不能包含连续的连字符");
  return w;
}

/**
 * 校验技能文件：返回 { name, description, errors（Core 不加载的原因）, warnings（Core 只告警的问题） }。
 * `dirName` 是技能文件所在目录的名字。
 */
export function checkSkill(content, dirName) {
  let data;
  try {
    const yamlString = extractFrontmatter(content);
    data = yamlString ? (parse(yamlString) ?? {}) : {};
  } catch (e) {
    return {
      name: dirName,
      description: null,
      errors: [`frontmatter 不是有效的 YAML：${e instanceof Error ? e.message : String(e)}`],
      warnings: [],
    };
  }
  const rawName = field(data, "name");
  const name = typeof rawName === "string" && rawName ? rawName : dirName;
  const rawDescription = field(data, "description");
  const description = typeof rawDescription === "string" ? rawDescription : null;
  const errors = [];
  const warnings = nameWarnings(name);
  if (description === null || description.trim() === "") errors.push("缺少 description");
  else if (description.length > MAX_DESCRIPTION_LENGTH)
    warnings.push(`description 超过 ${MAX_DESCRIPTION_LENGTH} 个字符`);
  return { name, description, errors, warnings };
}
