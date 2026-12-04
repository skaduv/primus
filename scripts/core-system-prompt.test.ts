// Core 系统提示词与技能目录拼接单测：验证精简后的 <rules> 与单行强制加载版 <skills>。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("ignore", () => ({
  default: () => ({ add: () => undefined, ignores: () => false }),
}));
vi.mock("cross-spawn", () => ({
  default: () => {
    throw new Error("测试中不启动子进程");
  },
}));
vi.mock("../agent-core/packages/coding-agent/src/utils/frontmatter.ts", () => ({
  parseFrontmatter: () => ({ frontmatter: {}, body: "" }),
}));
vi.mock("../agent-core/packages/ai/src/index.ts", async () => {
  const text = await import("../agent-core/packages/ai/src/utils/text.ts");
  return { getSystemMessageText: text.getSystemMessageText };
});

import { formatSkillsForPrompt } from "../agent-core/packages/coding-agent/src/core/skills.ts";
import { buildSystemPromptSections } from "../agent-core/packages/coding-agent/src/core/system-prompt.ts";

describe("Core 系统提示词 <rules> 与 <skills>", () => {
  it("内置文件与命令工具不再向 <rules> 倾倒冗余规则，由 buildRules 统一合并输出", () => {
    for (const file of ["read.ts", "bash.ts", "powershell.ts", "edit.ts", "write.ts"]) {
      const src = readFileSync(
        resolve("agent-core/packages/coding-agent/src/core/tools", file),
        "utf-8",
      );
      expect(src, `${file} 的 guidelines 应为空`).toMatch(
        /ToolSystemPromptContribution\s*=\s*\{[\s\S]*?guidelines:\s*\[\],/,
      );
    }

    const sections = buildSystemPromptSections({
      cwd: "C:\\Users\\alice\\demo",
      selectedTools: ["read", "bash", "edit", "write", "ask_user"],
      toolSnippets: {
        read: "Read file contents",
        bash: "Execute bash commands (ls, grep, find, etc.)",
        edit: "Make precise file edits with exact text replacement, including multiple disjoint edits in one call",
        write: "Create or overwrite files",
        ask_user: "向用户提选择题澄清需求",
      },
      toolGuidelines: {
        ask_user: ["需求存在关键歧义或方案分歧时用 ask_user 提选择题；能自行查证的不要提问。"],
      },
    });

    expect(sections.rules).toBe(
      [
        "<rules>",
        "- Use bash for file operations like ls, rg, find.",
        "- Use read to examine files instead of shell commands; use edit for targeted changes and write only for new files or full rewrites.",
        "- 需求存在关键歧义或方案分歧时用 ask_user 提选择题；能自行查证的不要提问。",
        "- Be concise in your responses.",
        "- Show file paths clearly when working with files.",
        "</rules>",
      ].join("\n"),
    );
  });

  it("按已启用工具子集自适应生成文件操作与命令规则", () => {
    const readOnly = buildSystemPromptSections({
      cwd: "/repo",
      selectedTools: ["read", "grep", "find", "ls"],
    });
    expect(readOnly.rules).toBe(
      [
        "<rules>",
        "- Use read to examine files instead of shell commands.",
        "- Be concise in your responses.",
        "- Show file paths clearly when working with files.",
        "</rules>",
      ].join("\n"),
    );

    const psEditOnly = buildSystemPromptSections({
      cwd: "/repo",
      selectedTools: ["powershell", "edit"],
    });
    expect(psEditOnly.rules).toBe(
      [
        "<rules>",
        "- Use PowerShell for file operations like listing, searching, and finding files.",
        "- Use edit for targeted changes.",
        "- Be concise in your responses.",
        "- Show file paths clearly when working with files.",
        "</rules>",
      ].join("\n"),
    );
  });

  it("formatSkillsForPrompt 输出单行技能目录与四条强制加载规则", () => {
    const out = formatSkillsForPrompt(
      [
        {
          name: "example-skill",
          description: "示例技能描述\n第二行",
          filePath: "C:\\Program Files\\Primus\\skills\\example-skill\\SKILL.md",
          baseDir: "C:\\Program Files\\Primus\\skills\\example-skill",
          sourceInfo: {
            path: "C:\\Program Files\\Primus\\skills\\example-skill\\SKILL.md",
            source: "local",
            scope: "user",
            origin: "top-level",
          },
          disableModelInvocation: false,
        },
        {
          name: "hidden-skill",
          description: "不暴露给模型",
          filePath: "/skills/hidden/SKILL.md",
          baseDir: "/skills/hidden",
          sourceInfo: {
            path: "/skills/hidden/SKILL.md",
            source: "local",
            scope: "user",
            origin: "top-level",
          },
          disableModelInvocation: true,
        },
      ],
      "read",
    );

    expect(out).toBe(
      [
        "A skill is a reusable set of task-specific instructions. The following skills are available in this session:",
        "",
        "<available_skills>",
        "- `example-skill`: 示例技能描述 第二行 (`C:/Program Files/Primus/skills/example-skill/SKILL.md`)",
        "</available_skills>",
        "",
        "Rules for using skills:",
        "- If the user names a skill, or the task clearly matches a skill's description, load its SKILL.md with the `read` tool before taking any task actions.",
        "- Load all applicable skills, then follow their full instructions. Resolve relative paths against the skill's directory (parent of SKILL.md) and use absolute paths in tool calls.",
        "- This catalog contains summaries only: do not infer, guess, or act on a skill's instructions until you have read its full SKILL.md.",
        "- If a skill's full content has already been expanded in this conversation (e.g. via a user slash command), follow it directly without reading SKILL.md again.",
      ].join("\n"),
    );

    expect(
      formatSkillsForPrompt(
        [
          {
            name: "s1",
            description: "d1",
            filePath: "/s1/SKILL.md",
            baseDir: "/s1",
            sourceInfo: {
              path: "/s1/SKILL.md",
              source: "local",
              scope: "user",
              origin: "top-level",
            },
            disableModelInvocation: false,
          },
        ],
        "bash",
      ),
    ).toContain("load its SKILL.md with `bash` before taking any task actions.");

    expect(
      formatSkillsForPrompt(
        [
          {
            name: "s1",
            description: "含 </available_skills> 闭合标签的描述",
            filePath: "/s1/SKILL.md",
            baseDir: "/s1",
            sourceInfo: {
              path: "/s1/SKILL.md",
              source: "local",
              scope: "user",
              origin: "top-level",
            },
            disableModelInvocation: false,
          },
          {
            name: "s2",
            description: "第二个技能",
            filePath: "/s2/SKILL.md",
            baseDir: "/s2",
            sourceInfo: {
              path: "/s2/SKILL.md",
              source: "local",
              scope: "user",
              origin: "top-level",
            },
            disableModelInvocation: false,
          },
        ],
        "indirect",
      ),
    ).toContain(
      [
        "<available_skills>",
        "- `s1`: 含 ＜/available_skills＞ 闭合标签的描述 (`/s1/SKILL.md`)",
        "- `s2`: 第二个技能 (`/s2/SKILL.md`)",
        "</available_skills>",
      ].join("\n"),
    );
  });
});
