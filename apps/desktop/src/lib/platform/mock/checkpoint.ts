// mock 内核的检查点演示（primus-checkpoint，ADR 0026）：普通对话第一轮结束后推一份变更清单，
// 支持 `/primus-change-diff`、`/primus-revert-file`、`/primus-restore base`。不读写任何真实文件。
import {
  type ChangeDiffData,
  type ChangedFile,
  type ChangesData,
  RESTORE_BASE,
} from "@primus/protocol";

export const MOCK_CHANGED_FILES: ChangedFile[] = [
  { path: "src/config/loader.ts", status: "modified", additions: 12, deletions: 4 },
  { path: "src/config/schema.ts", status: "added", additions: 38, deletions: 0 },
  { path: "src/legacy/old-config.js", status: "deleted", additions: 0, deletions: 57 },
  { path: "assets/logo.png", status: "modified", binary: true },
];

/** 一个文件的示例 Diff */
export function mockChangeDiff(file: ChangedFile): ChangeDiffData {
  if (file.binary) return { path: file.path, diff: "", binary: true };
  const lines =
    file.status === "added"
      ? [
          "--- /dev/null",
          `+++ b/${file.path}`,
          "@@ -0,0 +1,3 @@",
          "+export const schema = {",
          "+  version: 1,",
          "+};",
        ]
      : file.status === "deleted"
        ? [
            `--- a/${file.path}`,
            "+++ /dev/null",
            "@@ -1,2 +0,0 @@",
            "-module.exports = {};",
            "-// 旧配置",
          ]
        : [
            `--- a/${file.path}`,
            `+++ b/${file.path}`,
            "@@ -1,4 +1,5 @@",
            ' import { readFile } from "node:fs/promises";',
            "-export function load(path) {",
            "+export async function load(path: string) {",
            "+  // 先校验再合并",
            "   return merge(defaults, parse(path));",
          ];
  return { path: file.path, diff: `${lines.join("\n")}\n` };
}

/** 当前 mock 变更清单的 primus:changes 数据 */
export function mockChanges(
  files: ChangedFile[],
  notice?: { type: "info" | "warning" | "error"; message: string },
): ChangesData {
  return {
    available: true,
    files,
    checkpoints: [{ id: "0123456789abcdef0123456789abcdef01234567", at: Date.now() }],
    ...(notice ? { notice: { ...notice, at: Date.now() } } : {}),
  };
}

/** 执行检查点命令后的变更清单；`/primus-change-diff` 不改清单，返回 undefined */
export function mockRevert(files: ChangedFile[], command: "revert" | "restore", arg: string) {
  if (command === "restore")
    return arg === RESTORE_BASE
      ? { files: [], message: `已恢复 ${files.length} 个文件。` }
      : { files, message: `找不到检查点 ${arg}。` };
  const left = files.filter((f) => f.path !== arg);
  return left.length === files.length
    ? { files, message: `${arg} 不在本会话的变更清单里。` }
    : { files: left, message: `已撤销本会话对 ${arg} 的修改。` };
}
