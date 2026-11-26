// primus-ssh 探测 CLI 入口（供薄壳设置页「登录 / 信任主机指纹」经内置 node.exe 调用）：
// 密码与请求体只通过 stdin 传入，绝不出现在命令行参数、环境变量或日志中；结果以单行 JSON 输出到 stdout。

import type { SshConnectResult } from "@primus/protocol";
import { probeSshConnection } from "./client.ts";
import { isValidHost, isValidUsername, parsePort } from "./config.ts";

export interface SshProbeInput {
  address: string;
  port: number | string;
  username: string;
  password?: string;
  knownHostsFile?: string;
  acceptFingerprint?: string;
  timeoutMs?: number;
}

const MAX_STDIN_BYTES = 64 * 1024;

export async function runSshProbe(rawJson: string): Promise<SshConnectResult> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { status: "connect_failed", message: "探测请求格式无效" };
  }
  if (!parsed || typeof parsed !== "object") {
    return { status: "connect_failed", message: "探测请求格式无效" };
  }
  const req = parsed as Partial<SshProbeInput>;
  const address = typeof req.address === "string" ? req.address.trim() : "";
  const port = parsePort(req.port);
  const username = typeof req.username === "string" ? req.username.trim() : "";
  if (!isValidHost(address)) {
    return { status: "connect_failed", message: "服务器地址格式无效" };
  }
  if (port === undefined) {
    return { status: "connect_failed", message: "端口必须是 1–65535 的整数" };
  }
  if (!isValidUsername(username)) {
    return { status: "connect_failed", message: "用户名格式无效" };
  }
  const password =
    typeof req.password === "string" && req.password.length > 0 ? req.password : undefined;
  const knownHostsFile =
    typeof req.knownHostsFile === "string" && req.knownHostsFile.trim().length > 0
      ? req.knownHostsFile.trim()
      : undefined;
  const acceptFingerprint =
    typeof req.acceptFingerprint === "string" && req.acceptFingerprint.trim().length > 0
      ? req.acceptFingerprint.trim()
      : undefined;
  const timeoutMs =
    typeof req.timeoutMs === "number" && req.timeoutMs > 0 && req.timeoutMs <= 60_000
      ? req.timeoutMs
      : undefined;

  return probeSshConnection(
    { address, port, username },
    { password, knownHostsFile, acceptFingerprint, timeoutMs },
  );
}

/** 从 stdin 读取请求并运行探测，输出单行 JSON 后退出（仅在直接以 `--ssh-probe` 执行 bundle 时触发） */
export async function runProbeFromStdin(): Promise<void> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_STDIN_BYTES) {
      process.stdout.write(
        `${JSON.stringify({ status: "connect_failed", message: "探测请求过大" })}\n`,
      );
      process.exit(0);
    }
    chunks.push(buf);
  }
  const result = await runSshProbe(Buffer.concat(chunks).toString("utf8"));
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exit(0);
}
