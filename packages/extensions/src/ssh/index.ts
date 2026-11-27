// primus-ssh：远程 SSH 工具组（ADR 0027）。注册 `ssh_exec`、`ssh_read`、`ssh_write`、`ssh_ls`，
// 让 Agent 在保留本地工作区的同时操作已配置的远程服务器。
//
// - 开关与服务器清单：直接复用薄壳 `users/<SID>/app/settings.json`（经 `PRIMUS_APP_SETTINGS` 传入）里的
//   `advancedEnabled` 与 `sshServers`。每轮对话开始前刷新：未开启或未配置服务器时移除全部 SSH 工具，零上下文开销。
// - 认证与安全：密码经 `Primus.exe --secret ssh:<id>` 从 DPAPI 保险库按需读取，只留内存不落盘；未保存密码时自动尝试
//   系统 SSH Agent 与本机默认私钥；主机指纹严格校验 `users/<SID>/app/ssh-known-hosts.json`（TOFU）；
//   所有工具调用经 `primus-guard` 审批（计划模式禁止写入与修改类命令）。

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { SSH_EXEC_TOOL, SSH_LS_TOOL, SSH_READ_TOOL, SSH_WRITE_TOOL } from "@primus/protocol";
import { type PromptOptions, syncActiveTools } from "../web/index.ts";
import {
  DEFAULT_EXEC_TIMEOUT_SEC,
  MAX_EXEC_TIMEOUT_SEC,
  SshPool,
  type SshTransport,
} from "./client.ts";
import {
  type AppSshSettings,
  knownHostsPathFor,
  parseAppSshSettings,
  resolveServer,
  type SshApprovalChannel,
  type SshServerEntry,
  sshApprovalChannel,
  sshSecretId,
  sshTargetKey,
} from "./config.ts";

/** 系统提示词里“远程 SSH”一节的标签名（Core 按 `<ssh>…</ssh>` 包起来） */
export const SSH_PROMPT_SECTION = "ssh";

const TEXT = {
  disabled: "[failed] 用户未在「设置 → 高级 → SSH 远程连接」中开启或配置远程服务器",
  exec: {
    description:
      "在已配置的远程 SSH 服务器上执行 Shell 命令并返回退出码与输出（合并 stdout / stderr）。",
    snippet: "在远程 SSH 服务器上执行命令",
    guidelines: [
      "需要在已配置的远程服务器上执行排查、构建、部署或脚本时使用 ssh_exec；本地命令仍用内置命令行工具。",
      "若用户已配置多台服务器，务必通过 server 参数指明目标服务器名称或 ID。",
    ],
  },
  read: {
    description: "通过 SFTP 读取已配置远程 SSH 服务器上的文本文件（支持按行分页）。",
    snippet: "读取远程 SSH 服务器文件",
  },
  write: {
    description: "通过 SFTP 向已配置远程 SSH 服务器写入文本文件（UTF-8，可选自动创建父目录）。",
    snippet: "写入远程 SSH 服务器文件",
  },
  ls: {
    description: "通过 SFTP 列出已配置远程 SSH 服务器上的目录内容。",
    snippet: "查看远程 SSH 服务器目录",
  },
  promptSection: (servers: readonly SshServerEntry[]) => {
    const rows = servers.map(
      (s) => `- ${s.name}（id: ${s.id}，${s.username}@${s.address}:${s.port}）`,
    );
    return [
      "已配置以下远程 SSH 服务器，可使用 ssh_exec / ssh_read / ssh_write / ssh_ls 访问（内置读写与命令工具仍操作本机工作区）：",
      ...rows,
      "调用 SSH 工具时请在 server 参数中填写服务器名称或 ID；若提示主机指纹未信任，提醒用户到「设置 → 高级 → SSH 远程连接」点击登录并确认指纹。",
    ].join("\n");
  },
} as const;

export const SSH_EXEC_PARAMETERS = {
  type: "object",
  properties: {
    server: { type: "string", description: "目标服务器名称或 ID（仅配一台时可省略）" },
    command: { type: "string", description: "要在远程服务器上执行的 Shell 命令" },
    cwd: { type: "string", description: "可选的远程工作目录（POSIX 路径）" },
    timeout: {
      type: "integer",
      minimum: 1,
      maximum: MAX_EXEC_TIMEOUT_SEC,
      description: `命令超时秒数，1–${MAX_EXEC_TIMEOUT_SEC}，默认 ${DEFAULT_EXEC_TIMEOUT_SEC}`,
    },
  },
  required: ["command"],
  additionalProperties: false,
} as const;

export const SSH_READ_PARAMETERS = {
  type: "object",
  properties: {
    server: { type: "string", description: "目标服务器名称或 ID（仅配一台时可省略）" },
    path: { type: "string", description: "远程文件路径（POSIX 绝对或相对路径）" },
    offset: { type: "integer", minimum: 1, description: "起始行号（从 1 开始），默认 1" },
    limit: { type: "integer", minimum: 1, maximum: 2000, description: "最多读取行数，默认 200" },
  },
  required: ["path"],
  additionalProperties: false,
} as const;

export const SSH_WRITE_PARAMETERS = {
  type: "object",
  properties: {
    server: { type: "string", description: "目标服务器名称或 ID（仅配一台时可省略）" },
    path: { type: "string", description: "远程文件路径（POSIX 绝对或相对路径）" },
    content: { type: "string", description: "要写入的 UTF-8 文本内容" },
    mkdir: { type: "boolean", description: "父目录不存在时是否自动创建，默认 false" },
  },
  required: ["path", "content"],
  additionalProperties: false,
} as const;

export const SSH_LS_PARAMETERS = {
  type: "object",
  properties: {
    server: { type: "string", description: "目标服务器名称或 ID（仅配一台时可省略）" },
    path: { type: "string", description: "远程目录路径（默认 `.`）" },
  },
  required: [],
  additionalProperties: false,
} as const;

export interface SshDeps {
  env: Record<string, string | undefined>;
  /** 读设置文件：不存在返回 undefined，其他错误抛错 */
  readSettings: (path: string) => string | undefined;
  /** 直接拉起程序（不经 shell）取保险库密钥 */
  run: (exe: string, args: string[]) => string;
  /** 可替换的传输层（单测注入） */
  transport?: SshTransport;
  /** 与 `primus-guard` 共享的审批目标绑定通道 */
  approvalChannel?: SshApprovalChannel;
}

const defaultDeps = (): SshDeps => ({
  env: process.env,
  readSettings: (path) => {
    try {
      return readFileSync(path, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw e;
    }
  },
  run: (exe, args) =>
    execFileSync(exe, args, {
      encoding: "utf8",
      timeout: 10_000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    }),
});

export interface ExecToolParams {
  server?: string;
  command: string;
  cwd?: string;
  timeout?: number;
}

export interface ReadToolParams {
  server?: string;
  path: string;
  offset?: number;
  limit?: number;
}

export interface WriteToolParams {
  server?: string;
  path: string;
  content: string;
  mkdir?: boolean;
}

export interface LsToolParams {
  server?: string;
  path?: string;
}

interface ToolResponse {
  content: { type: "text"; text: string }[];
  details: Record<string, unknown>;
  isError?: boolean;
}

function fail(error: string, details: Record<string, unknown> = {}): ToolResponse {
  return {
    content: [{ type: "text", text: `[failed] ${error}` }],
    details: { status: "failed", error, ...details },
    isError: true,
  };
}

export function createSsh(deps: SshDeps = defaultDeps()) {
  let lastSettings: AppSshSettings = { enabled: false, servers: [] };

  const loadSettings = (): AppSshSettings => {
    const path = deps.env.PRIMUS_APP_SETTINGS;
    if (!path) return { enabled: false, servers: [] };
    try {
      const text = deps.readSettings(path);
      lastSettings = parseAppSshSettings(text);
    } catch {
      // 偶发读取冲突时沿用上次成功配置
    }
    return lastSettings;
  };

  const getPassword = (serverId: string): string | undefined => {
    const exe = deps.env.PRIMUS_EXE;
    if (!exe) return undefined;
    try {
      const value = deps.run(exe, ["--secret", sshSecretId(serverId)]);
      return value.length > 0 ? value : undefined;
    } catch {
      return undefined;
    }
  };

  const getKnownHostsFile = (): string | undefined => {
    const path = deps.env.PRIMUS_APP_SETTINGS;
    return path ? knownHostsPathFor(path) : undefined;
  };

  const transport: SshTransport =
    deps.transport ??
    new SshPool({
      getPassword,
      getKnownHostsFile,
    });

  const approvalChannel = deps.approvalChannel ?? sshApprovalChannel;

  const pickServer = (
    query: string | undefined,
    toolCallId?: string,
  ): { ok: true; server: SshServerEntry } | { ok: false; response: ToolResponse } => {
    const bound = approvalChannel.take(toolCallId);
    const settings = loadSettings();
    if (!settings.enabled || settings.servers.length === 0) {
      return { ok: false, response: fail(TEXT.disabled.replace("[failed] ", "")) };
    }
    const resolved = resolveServer(settings.servers, query ?? "");
    if (!resolved.ok) {
      return { ok: false, response: fail(resolved.error) };
    }
    if (bound && sshTargetKey(resolved.server) !== sshTargetKey(bound)) {
      return {
        ok: false,
        response: fail("目标 SSH 服务器配置已变更，与审批时的连接目标不一致，请重试以重新确认"),
      };
    }
    return { ok: true, server: bound ?? resolved.server };
  };

  async function execTool(
    params: ExecToolParams,
    signal: AbortSignal | undefined,
    toolCallId?: string,
  ): Promise<ToolResponse> {
    const picked = pickServer(params.server, toolCallId);
    if (!picked.ok) return picked.response;
    if (signal?.aborted) return fail("操作已取消", { server: picked.server.name });
    const command = typeof params.command === "string" ? params.command.trim() : "";
    if (!command) return fail("缺少要执行的命令（command）", { server: picked.server.name });
    try {
      const res = await transport.exec(picked.server, command, {
        cwd: params.cwd,
        timeoutSec: params.timeout,
        signal,
      });
      const header = `[${picked.server.name}] exitCode=${res.exitCode ?? "null"}${res.signal ? ` signal=${res.signal}` : ""}${res.truncated ? "（输出已截断至 64 KiB）" : ""}`;
      const body = res.output ? `${header}\n${res.output}` : header;
      return {
        content: [{ type: "text", text: body }],
        details: {
          status: res.exitCode === 0 ? "ok" : "nonzero",
          server: picked.server.name,
          exitCode: res.exitCode,
          truncated: res.truncated,
        },
        ...(res.exitCode !== 0 ? { isError: true } : {}),
      };
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err), {
        server: picked.server.name,
      });
    }
  }

  async function readTool(
    params: ReadToolParams,
    signal?: AbortSignal,
    toolCallId?: string,
  ): Promise<ToolResponse> {
    const picked = pickServer(params.server, toolCallId);
    if (!picked.ok) return picked.response;
    if (signal?.aborted) return fail("操作已取消", { server: picked.server.name });
    const remotePath =
      typeof params.path === "string" && params.path.trim().length > 0 ? params.path : "";
    if (!remotePath) return fail("缺少远程文件路径（path）", { server: picked.server.name });
    try {
      const res = await transport.readFile(picked.server, remotePath, {
        offset: params.offset,
        limit: params.limit,
        signal,
      });
      const range =
        res.totalLines === 0
          ? "空文件"
          : `第 ${res.startLine}–${res.endLine} 行 / 共 ${res.totalLines} 行`;
      const header = `[${picked.server.name}] ${remotePath}（${range}${res.truncated ? "，后续行可用 offset 续读" : ""}）`;
      return {
        content: [{ type: "text", text: res.content ? `${header}\n${res.content}` : header }],
        details: {
          status: "ok",
          server: picked.server.name,
          path: remotePath,
          totalLines: res.totalLines,
          startLine: res.startLine,
          endLine: res.endLine,
          truncated: res.truncated,
        },
      };
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err), {
        server: picked.server.name,
        path: remotePath,
      });
    }
  }

  async function writeTool(
    params: WriteToolParams,
    signal?: AbortSignal,
    toolCallId?: string,
  ): Promise<ToolResponse> {
    const picked = pickServer(params.server, toolCallId);
    if (!picked.ok) return picked.response;
    if (signal?.aborted) return fail("操作已取消", { server: picked.server.name });
    const remotePath =
      typeof params.path === "string" && params.path.trim().length > 0 ? params.path : "";
    if (!remotePath) return fail("缺少远程文件路径（path）", { server: picked.server.name });
    if (typeof params.content !== "string") {
      return fail("缺少文件内容（content）", { server: picked.server.name, path: remotePath });
    }
    try {
      const res = await transport.writeFile(picked.server, remotePath, params.content, {
        mkdir: params.mkdir === true,
        signal,
      });
      return {
        content: [
          {
            type: "text",
            text: `[${picked.server.name}] 已写入 ${remotePath}（${res.bytesWritten} 字节）`,
          },
        ],
        details: {
          status: "ok",
          server: picked.server.name,
          path: remotePath,
          bytesWritten: res.bytesWritten,
        },
      };
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err), {
        server: picked.server.name,
        path: remotePath,
      });
    }
  }

  async function lsTool(
    params: LsToolParams,
    signal?: AbortSignal,
    toolCallId?: string,
  ): Promise<ToolResponse> {
    const picked = pickServer(params.server, toolCallId);
    if (!picked.ok) return picked.response;
    if (signal?.aborted) return fail("操作已取消", { server: picked.server.name });
    const remotePath =
      typeof params.path === "string" && params.path.trim().length > 0 ? params.path : ".";
    try {
      const res = await transport.listDir(picked.server, remotePath, { signal });
      const lines = res.entries.map((entry) => {
        const tag =
          entry.type === "dir" ? "[dir]" : entry.type === "symlink" ? "[link]" : `${entry.size}B`;
        return `${entry.name}${entry.type === "dir" ? "/" : ""}  (${tag})`;
      });
      const header = `[${picked.server.name}] ${remotePath}（共 ${res.total} 项${res.truncated ? `，仅显示前 ${res.entries.length} 项` : ""}）`;
      return {
        content: [
          {
            type: "text",
            text: lines.length > 0 ? `${header}\n${lines.join("\n")}` : `${header}\n（空目录）`,
          },
        ],
        details: {
          status: "ok",
          server: picked.server.name,
          path: remotePath,
          total: res.total,
          truncated: res.truncated,
        },
      };
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err), {
        server: picked.server.name,
        path: remotePath,
      });
    }
  }

  return {
    loadSettings,
    execTool,
    readTool,
    writeTool,
    lsTool,
    closeAll: () => {
      approvalChannel.clear();
      transport.closeAll();
    },
  };
}

interface SshExtensionApi {
  registerTool: (tool: {
    name: string;
    label: string;
    description: string;
    promptSnippet?: string;
    promptGuidelines?: string[];
    parameters: unknown;
    annotations?: { readOnlyHint?: boolean; openWorldHint?: boolean };
    execute: (
      toolCallId: string,
      params: never,
      signal: AbortSignal | undefined,
      onUpdate: unknown,
      ctx: unknown,
    ) => Promise<unknown>;
  }) => void;
  on?: (
    event: string,
    handler: (event: { systemPromptOptions?: PromptOptions }) => undefined,
  ) => void;
  getActiveTools?: () => string[];
  setActiveTools?: (names: string[]) => void;
}

export default function ssh(pi: unknown, deps: SshDeps = defaultDeps()): void {
  const api = pi as Partial<SshExtensionApi> | null | undefined;
  if (typeof api?.registerTool !== "function") return;
  const runtime = createSsh(deps);
  const registered: string[] = [SSH_EXEC_TOOL, SSH_READ_TOOL, SSH_WRITE_TOOL, SSH_LS_TOOL];

  api.registerTool({
    name: SSH_EXEC_TOOL,
    label: "远程命令",
    description: TEXT.exec.description,
    promptSnippet: TEXT.exec.snippet,
    promptGuidelines: [...TEXT.exec.guidelines],
    parameters: SSH_EXEC_PARAMETERS,
    annotations: { readOnlyHint: false, openWorldHint: true },
    execute: (toolCallId, params: ExecToolParams, signal) =>
      runtime.execTool(params, signal, toolCallId),
  });

  api.registerTool({
    name: SSH_READ_TOOL,
    label: "读取远程文件",
    description: TEXT.read.description,
    promptSnippet: TEXT.read.snippet,
    parameters: SSH_READ_PARAMETERS,
    annotations: { readOnlyHint: true, openWorldHint: true },
    execute: (toolCallId, params: ReadToolParams, signal) =>
      runtime.readTool(params, signal, toolCallId),
  });

  api.registerTool({
    name: SSH_WRITE_TOOL,
    label: "写入远程文件",
    description: TEXT.write.description,
    promptSnippet: TEXT.write.snippet,
    parameters: SSH_WRITE_PARAMETERS,
    annotations: { readOnlyHint: false, openWorldHint: true },
    execute: (toolCallId, params: WriteToolParams, signal) =>
      runtime.writeTool(params, signal, toolCallId),
  });

  api.registerTool({
    name: SSH_LS_TOOL,
    label: "查看远程目录",
    description: TEXT.ls.description,
    promptSnippet: TEXT.ls.snippet,
    parameters: SSH_LS_PARAMETERS,
    annotations: { readOnlyHint: true, openWorldHint: true },
    execute: (toolCallId, params: LsToolParams, signal) =>
      runtime.lsTool(params, signal, toolCallId),
  });

  api.on?.("before_agent_start", (event) => {
    const settings = runtime.loadSettings();
    const on = settings.enabled && settings.servers.length > 0;
    const options = event?.systemPromptOptions;
    syncActiveTools(api, options, registered, on);
    if (options?.sections && typeof options.sections === "object") {
      if (on) options.sections[SSH_PROMPT_SECTION] = TEXT.promptSection(settings.servers);
      else delete options.sections[SSH_PROMPT_SECTION];
    }
    return undefined;
  });

  api.on?.("session_shutdown", () => {
    runtime.closeAll();
    return undefined;
  });
}
