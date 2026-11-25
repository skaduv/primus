// 浏览器预览：子 Agent 完整过程（subagent_transcript）的示例数据，格式同 Core 的会话文件（每行一个条目）。

import type { SubagentTranscript } from "../types";

export function mockSubagentTranscript(): SubagentTranscript {
  const ts = (s: number) => new Date(Date.UTC(2026, 10, 25, 9, 0, s)).toISOString();
  const msg = (id: string, s: number, message: Record<string, unknown>) => ({
    type: "message",
    id,
    parentId: null,
    timestamp: ts(s),
    message: { timestamp: Date.UTC(2026, 10, 25, 9, 0, s), ...message },
  });
  return {
    truncated: false,
    entries: [
      {
        type: "session",
        version: 3,
        id: "mock-sub",
        timestamp: ts(0),
        cwd: "C:\\Users\\demo\\项目",
      },
      msg("1", 1, {
        role: "user",
        content: [{ type: "text", text: "找出所有调用 loadConfig 的地方并说明用法" }],
      }),
      msg("2", 3, {
        role: "assistant",
        content: [
          { type: "text", text: "先在源码里搜索调用点。" },
          {
            type: "toolCall",
            id: "t1",
            name: "grep",
            arguments: { pattern: "loadConfig\\(", path: "src" },
          },
        ],
        stopReason: "toolUse",
      }),
      msg("3", 4, {
        role: "toolResult",
        toolCallId: "t1",
        toolName: "grep",
        content: [
          {
            type: "text",
            text: "src/app.ts:12: const cfg = loadConfig(env)\nsrc/cli.ts:40: loadConfig(args.config)",
          },
        ],
        isError: false,
      }),
      msg("4", 9, {
        role: "assistant",
        content: [
          {
            type: "text",
            text: "共 2 处调用：\n\n- `src/app.ts:12`：启动时按环境变量加载\n- `src/cli.ts:40`：命令行 `--config` 指定的文件",
          },
        ],
        stopReason: "stop",
      }),
    ],
  };
}
