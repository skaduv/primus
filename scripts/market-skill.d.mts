// scripts/market-skill.mjs 的类型声明（apps/desktop 的一致性测试导入它）。
export const MAX_NAME_LENGTH: number;
export const MAX_DESCRIPTION_LENGTH: number;
export function extractFrontmatter(content: string): string | null;
export function stripFrontmatter(content: string): string;
export function nameWarnings(name: string): string[];
export function checkSkill(
  content: string,
  dirName: string,
): { name: string; description: string | null; errors: string[]; warnings: string[] };
