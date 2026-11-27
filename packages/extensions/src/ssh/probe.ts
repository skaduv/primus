// primus-ssh 探测 CLI 入口（供薄壳设置页「登录 / 信任主机指纹」经内置 node.exe 调用）：
// 密码与请求体只通过 stdin 传入，绝不出现在命令行参数、环境变量或日志中；结果以单行 JSON 输出到 stdout。

import type { SshConnectResult } from "@primus/protocol";
import { probeSshConnection } from "./client.ts";
import { isValidHost, isValidUsername, normalizeHost, parsePort } from "./config.ts";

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
  const rawAddress = typeof req.address === "string" ? req.address.trim() : "";
  const port = parsePort(req.port);
  const username = typeof req.username === "string" ? req.username.trim() : "";
  if (!isValidHost(rawAddress)) {
    return { status: "connect_failed", message: "服务器地址格式无效" };
  }
  const address = normalizeHost(rawAddress);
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

/** 将单行 JSON 探针结果完整写出到 stdout 后再退出（避免异步管道被提前截断） */
export function writeProbeResult(
  result: SshConnectResult,
  stdout: NodeJS.WritableStream = process.stdout,
  exit: (code: number) => void = (code) => process.exit(code),
): Promise<number> {
  return new Promise((resolve) => {
    const line = `${JSON.stringify(result)}\n`;
    let done = false;
    const finish = (code: number) => {
      if (done) return;
      done = true;
      resolve(code);
      exit(code);
    };
    // 保留 error 监听器：Node Writable 在 write 回调报错后仍会异步 emit error，提前移除会触发未捕获异常
    stdout.on("error", () => finish(1));
    try {
      stdout.write(line, "utf8", (err?: Error | null) => {
        finish(err ? 1 : 0);
      });
    } catch {
      finish(1);
    }
  });
}

/** 从 stdin 读取请求并运行探测，输出单行 JSON 后退出（仅在直接以 `--ssh-probe` 执行 bundle 时触发） */
export async function runProbeFromStdin(): Promise<void> {
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of process.stdin) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_STDIN_BYTES) {
        await writeProbeResult({ status: "connect_failed", message: "探测请求过大" });
        return;
      }
      chunks.push(buf);
    }
    const result = await runSshProbe(Buffer.concat(chunks).toString("utf8"));
    await writeProbeResult(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await writeProbeResult({ status: "connect_failed", message: `探测执行失败：${message}` });
  }
}
