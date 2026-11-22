// 市场生成器（scripts/market-skill.mjs，Node 中运行）与能力中心（skill-frontmatter.ts）的技能规则必须一致：
// 同一组样例逐个比较 Core 是否加载、生效的名称、description 与告警数量。
import { describe, expect, it } from "vitest";
import * as node from "../../../../../scripts/market-skill.mjs";
import { checkSkill, extractFrontmatter } from "../capabilities/skill-frontmatter";

const samples: [string, string][] = [
  ["ok", "---\nname: ok\ndescription: 正常\n---\n正文"],
  ["dir", "---\ndescription: 没写 name 用目录名\n---\n"],
  ["bom", "\ufeff---\r\nname: bom\r\ndescription: 带 BOM 与 CRLF\r\n---\r\n"],
  ["nodesc", "---\nname: nodesc\n---\n"],
  ["blank", "---\nname: blank\ndescription: '   '\n---\n"],
  ["notstr", "---\nname: x\ndescription: [1, 2]\n---\n"],
  ["bad", "---\nname: [unclosed\n---\n"],
  ["none", "没有 frontmatter"],
  ["Upper", "---\nname: Bad--Name-\ndescription: 名称告警\n---\n"],
  ["long", `---\nname: long\ndescription: ${"长".repeat(1100)}\n---\n`],
  ["scalar", "---\njust a string\n---\n"],
];

describe("技能规则：生成器与能力中心一致", () => {
  it.each(samples)("%s", (dir, content) => {
    const a = checkSkill(content, dir);
    const b = node.checkSkill(content, dir);
    expect(b.name).toBe(a.name);
    expect(b.description).toBe(a.description);
    expect(b.errors.length).toBe(a.errors.length);
    expect(b.warnings.length).toBe(a.warnings.length);
    expect(node.extractFrontmatter(content)).toBe(extractFrontmatter(content));
  });
});
