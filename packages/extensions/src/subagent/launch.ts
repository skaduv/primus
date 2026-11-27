// 子 Core 的启动参数与环境（ADR 0025）。
// - 入口、第一方扩展只从父进程 argv 按白名单取：argv[1]（rpc-entry.js）、`-e` / `--extension` 的值与 `--offline`；
//   父进程其余参数（--session、--session-id 等）绝不透传。node 用父进程的 process.execPath。
// - 一律 `--no-mcp`：`--tools` 里没有 `mcp__` 条目时 Core 会保留全部 MCP 工具，每个子进程还会把用户的 MCP 全连一遍。
// - `--append-system-prompt` 直接传文本（Core 找不到同名文件时按文本处理），不建临时文件。
// - 强制结束时 Windows 用 `taskkill /T /F` 结束整棵进程树（子 Core 拉起的 PowerShell / Git Bash 一并结束）。

import { execFile } from "node:child_process";
import { SUBAGENT_ENV, SUBAGENT_MODE_ENV, SUBAGENT_PLAN_ENV, SUBAGENT_WEB_ENV } from "./env.ts";

export interface LaunchInput {
  execPath: string;
  argv: readonly string[];
  /** 父进程 Node 运行参数（默认 process.execArgv）；密封模式下只按白名单透传 --import */
  execArgv?: readonly string[];
  env: Record<string, string | undefined>;
  /** 父会话是否信任项目（决定 --approve / --no-approve） */
  trusted: boolean;
  tools: readonly string[];
  /** `<渠道 ID>/<模型 ID>`；缺省时子 Core 用默认模型 */
  model?: string;
  thinking?: string;
  /** 子会话 JSONL；缺省时 --no-session */
  transcript?: string;
  systemPrompt: string;
  mode: string;
  planReadOnly: boolean;
  web: boolean;
  /** 密封 Core 模式下分配给本次子进程的一次性密钥管道名（仅子进程 PID 可读） */
  sealedPipeName?: string;
}

export interface Launch {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/** 从父进程 argv 取第一方扩展的路径（最后一个 -e / --extension 的值） */
export function extensionFromArgv(argv: readonly string[]): string | undefined {
  let found: string | undefined;
  for (let i = 0; i < argv.length - 1; i++) {
    if (argv[i] === "-e" || argv[i] === "--extension") found = argv[i + 1];
  }
  return found;
}

/** 从父进程 execArgv 中仅提取 `--import <spec>` / `--import=<spec>` 参数（用于密封 Core 引导） */
export function importArgsFromExecArgv(execArgv: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < execArgv.length; i++) {
    const arg = execArgv[i];
    if (arg === "--import" && i + 1 < execArgv.length) {
      out.push("--import", execArgv[i + 1]);
      i += 1;
    } else if (arg.startsWith("--import=") && arg.length > "--import=".length) {
      out.push(arg);
    }
  }
  return out;
}

export function buildLaunch(input: LaunchInput): Launch | { error: string } {
  const entry = input.argv[1];
  const extension = extensionFromArgv(input.argv);
  if (!entry || !extension) return { error: "找不到 Core 入口或第一方扩展，无法启动子 Agent" };
  const importArgs = importArgsFromExecArgv(input.execArgv ?? []);
  const args = [
    ...importArgs,
    entry,
    ...(input.transcript ? ["--session", input.transcript] : ["--no-session"]),
    input.trusted ? "--approve" : "--no-approve",
    "-e",
    extension,
    ...(input.argv.includes("--offline") ? ["--offline"] : []),
    "--no-mcp",
    "--tools",
    input.tools.join(","),
    ...(input.model ? ["--model", input.model] : []),
    ...(input.thinking ? ["--thinking", input.thinking] : []),
    "--append-system-prompt",
    input.systemPrompt,
  ];
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.env)) if (v !== undefined) env[k] = v;
  delete env.NODE_OPTIONS;
  delete env.PRIMUS_CORE_PIPE;
  if (input.sealedPipeName) env.PRIMUS_CORE_PIPE = input.sealedPipeName;
  env[SUBAGENT_ENV] = "1";
  env[SUBAGENT_MODE_ENV] = input.mode;
  env[SUBAGENT_PLAN_ENV] = input.planReadOnly ? "1" : "0";
  env[SUBAGENT_WEB_ENV] = input.web ? "1" : "0";
  return { command: input.execPath, args, env };
}

/** 强制结束子进程及其子孙：Windows 用 taskkill /T /F，其他平台发 SIGKILL */
export function killTree(
  pid: number | undefined,
  platform: NodeJS.Platform = process.platform,
  run: (file: string, args: string[]) => void = (file, args) => {
    execFile(file, args, { windowsHide: true }, () => {});
  },
  kill: (pid: number, signal: NodeJS.Signals) => void = (p, s) => {
    process.kill(p, s);
  },
): void {
  if (!pid) return;
  try {
    if (platform === "win32") run("taskkill", ["/T", "/F", "/PID", String(pid)]);
    else kill(pid, "SIGKILL");
  } catch {}
}
