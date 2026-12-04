import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { SSH_EXEC_TOOL, SSH_LS_TOOL, SSH_READ_TOOL, SSH_WRITE_TOOL } from "@primus/protocol";
import { Server as SshServer } from "ssh2";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  approvalKey,
  CHOICES,
  createGuard,
  decide,
  decidePlan,
  describeCall,
} from "../guard/index.ts";
import { probeSshConnection, SshPool, type SshTransport } from "./client.ts";
import {
  checkHostKey,
  createSshApprovalChannel,
  fingerprintSha256,
  hostKeyId,
  isValidHost,
  normalizeHost,
  normalizeServerId,
  parseAppSshSettings,
  parseHostKeyAlgorithm,
  readKnownHosts,
  resolveServer,
  trustKnownHost,
} from "./config.ts";
import ssh, { createSsh, SSH_PROMPT_SECTION } from "./index.ts";
import { runSshProbe, writeProbeResult } from "./probe.ts";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "primus-ssh-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

/** 生成一次性测试用 ECDSA P-256 PEM 私钥（仅内存，不落盘，供本地回环 ssh2.Server 使用；毫秒级生成） */
function generateTestHostKeyPem(): string {
  const { privateKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
    privateKeyEncoding: { type: "sec1", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  return privateKey;
}

describe("primus-ssh 配置解析与主机指纹（TOFU）", () => {
  it("忽略非法地址/端口/ID 与示例条目，仅保留合法服务器", () => {
    const raw = JSON.stringify({
      advancedEnabled: true,
      sshServers: [
        { id: "srv-1", name: "生产机", address: "10.0.0.1", port: "22", username: "ops" },
        { id: "bad host", name: "非法ID", address: "10.0.0.2", port: "22", username: "ops" },
        {
          id: "srv-2",
          name: "注入地址",
          address: "-oProxyCommand=evil",
          port: "22",
          username: "ops",
        },
        { id: "srv-3", name: "非法端口", address: "10.0.0.3", port: "99999", username: "ops" },
        {
          id: "srv-4",
          name: "示例",
          address: "10.0.0.4",
          port: "22",
          username: "ops",
          example: true,
        },
      ],
    });
    const parsed = parseAppSshSettings(raw);
    expect(parsed.enabled).toBe(true);
    expect(parsed.servers).toEqual([
      { id: "srv-1", name: "生产机", address: "10.0.0.1", port: 22, username: "ops" },
    ]);
  });

  it("按 ID、名称与地址解析目标服务器，且单台时可省略", () => {
    const servers = [
      { id: "a1", name: "GPU-1", address: "192.168.1.10", port: 22, username: "root" },
      { id: "b2", name: "Web", address: "web.example.com", port: 2222, username: "deploy" },
    ];
    expect(resolveServer(servers, "a1")).toEqual({ ok: true, server: servers[0] });
    expect(resolveServer(servers, "gpu-1")).toEqual({ ok: true, server: servers[0] });
    expect(resolveServer(servers, "deploy@web.example.com:2222")).toEqual({
      ok: true,
      server: servers[1],
    });
    expect(resolveServer(servers, "").ok).toBe(false);
    expect(resolveServer([servers[0]], "")).toEqual({ ok: true, server: servers[0] });
  });

  it("首次未知指纹拒绝，显式信任后原子保存，指纹变更再次拒绝", () => {
    const dir = makeTempDir();
    const known = join(dir, "ssh-known-hosts.json");
    const algo = Buffer.from("ssh-ed25519", "ascii");
    const key1 = Buffer.concat([Buffer.from([0, 0, 0, algo.length]), algo, Buffer.from("key-one")]);
    const key2 = Buffer.concat([Buffer.from([0, 0, 0, algo.length]), algo, Buffer.from("key-two")]);

    expect(parseHostKeyAlgorithm(key1)).toBe("ssh-ed25519");
    expect(hostKeyId("::1", 22)).toBe("[::1]:22");

    const first = checkHostKey(known, "10.0.0.1", 22, key1);
    expect(first).toMatchObject({
      ok: false,
      code: "host_key_unknown",
      algorithm: "ssh-ed25519",
      fingerprint: fingerprintSha256(key1),
    });

    const trusted = checkHostKey(known, "10.0.0.1", 22, key1, fingerprintSha256(key1));
    expect(trusted.ok).toBe(true);
    expect(readKnownHosts(known).hosts["10.0.0.1:22"]?.sha256).toBe(fingerprintSha256(key1));

    const second = checkHostKey(known, "10.0.0.1", 22, key1);
    expect(second.ok).toBe(true);

    const changed = checkHostKey(known, "10.0.0.1", 22, key2);
    expect(changed).toMatchObject({
      ok: false,
      code: "host_key_changed",
      fingerprint: fingerprintSha256(key2),
      expectedFingerprint: fingerprintSha256(key1),
    });
  });

  it("拒绝非 ASCII 服务器 ID、支持大写 ASCII UUID，并规范化带方括号 IPv6 地址", () => {
    expect(normalizeServerId("Key")).toBeUndefined();
    expect(normalizeServerId("550E8400-e29b-41d4-a716-446655440000")).toBe(
      "550e8400-e29b-41d4-a716-446655440000",
    );
    expect(isValidHost("[::1]")).toBe(true);
    expect(isValidHost("::1")).toBe(true);
    expect(isValidHost("[not-ipv6]")).toBe(false);
    expect(isValidHost("[::1")).toBe(false);
    expect(normalizeHost("[::1]")).toBe("::1");
    expect(hostKeyId("[::1]", 22)).toBe("[::1]:22");

    const parsed = parseAppSshSettings(
      JSON.stringify({
        advancedEnabled: true,
        sshServers: [
          { id: "Key", name: "非ASCII", address: "10.0.0.1", port: "22", username: "ops" },
          {
            id: "550E8400-E29B-41D4-A716-446655440000",
            name: "IPv6主机",
            address: "[::1]",
            port: "2222",
            username: "ops",
          },
        ],
      }),
    );
    expect(parsed.servers).toEqual([
      {
        id: "550e8400-e29b-41d4-a716-446655440000",
        name: "IPv6主机",
        address: "::1",
        port: 2222,
        username: "ops",
      },
    ]);
  });

  it("trustKnownHost 在临界区内合并多个主机且不遗留锁文件", () => {
    const dir = makeTempDir();
    const known = join(dir, "ssh-known-hosts.json");
    const algo = Buffer.from("ssh-ed25519", "ascii");
    const k1 = Buffer.concat([Buffer.from([0, 0, 0, algo.length]), algo, Buffer.from("host-a")]);
    const k2 = Buffer.concat([Buffer.from([0, 0, 0, algo.length]), algo, Buffer.from("host-b")]);
    trustKnownHost(known, "10.0.0.1", 22, k1);
    trustKnownHost(known, "[::1]", 2222, k2);
    const store = readKnownHosts(known);
    expect(Object.keys(store.hosts).sort()).toEqual(["10.0.0.1:22", "[::1]:2222"]);
    expect(existsSync(`${known}.lock`)).toBe(false);
  });

  it("writeProbeResult 等待异步 stdout 写入完成后再退出，并处理写入错误", async () => {
    const written: string[] = [];
    const exitCodes: number[] = [];
    const asyncOut = new Writable({
      write(chunk, _enc, cb) {
        setTimeout(() => {
          written.push(chunk.toString("utf8"));
          cb();
        }, 15);
      },
    });
    const code = await writeProbeResult({ status: "connected", message: "ok" }, asyncOut, (c) =>
      exitCodes.push(c),
    );
    expect(code).toBe(0);
    expect(exitCodes).toEqual([0]);
    expect(JSON.parse(written.join(""))).toEqual({ status: "connected", message: "ok" });

    const errCodes: number[] = [];
    const failOut = new Writable({
      write(_chunk, _enc, cb) {
        cb(new Error("broken pipe"));
      },
    });
    const failCode = await writeProbeResult(
      { status: "connect_failed", message: "too large" },
      failOut,
      (c) => errCodes.push(c),
    );
    expect(failCode).toBe(1);
    expect(errCodes).toEqual([1]);
  });
});

describe("primus-ssh 扩展工具注册、开关联动与 guard 审批", () => {
  it("关闭或无服务器时从活动工具中移除，开启后启用并注入 <ssh> 系统提示词", async () => {
    let settingsText = JSON.stringify({ advancedEnabled: false, sshServers: [] });
    const tools = new Map<string, { execute: (id: string, params: unknown) => Promise<unknown> }>();
    let activeTools = ["read", "bash", SSH_EXEC_TOOL, SSH_READ_TOOL, SSH_WRITE_TOOL, SSH_LS_TOOL];
    let beforeStart:
      | ((event: { systemPromptOptions?: Record<string, unknown> }) => void)
      | undefined;

    const mockTransport: SshTransport = {
      exec: vi.fn(async () => ({ exitCode: 0, output: "Linux ok\n", truncated: false })),
      readFile: vi.fn(async () => ({
        content: "hello\nworld",
        totalLines: 2,
        startLine: 1,
        endLine: 2,
        truncated: false,
        sizeBytes: 11,
      })),
      writeFile: vi.fn(async () => ({ bytesWritten: 5 })),
      listDir: vi.fn(async () => ({
        entries: [{ name: "app", type: "dir", size: 0, mtime: 0 }],
        total: 1,
        truncated: false,
      })),
      closeAll: vi.fn(),
    };

    ssh(
      {
        registerTool: (tool: {
          name: string;
          execute: (id: string, params: unknown) => Promise<unknown>;
        }) => {
          tools.set(tool.name, tool);
        },
        on: (
          event: string,
          handler: (event: { systemPromptOptions?: Record<string, unknown> }) => void,
        ) => {
          if (event === "before_agent_start") beforeStart = handler;
        },
        getActiveTools: () => activeTools,
        setActiveTools: (next: string[]) => {
          activeTools = next;
        },
      },
      {
        env: { PRIMUS_APP_SETTINGS: "/fake/settings.json" },
        readSettings: () => settingsText,
        run: () => "",
        transport: mockTransport,
      },
    );

    // 关闭时移除 4 个 SSH 工具
    const optsOff: { selectedTools: string[]; sections: Record<string, string> } = {
      selectedTools: [...activeTools],
      sections: {},
    };
    beforeStart?.({ systemPromptOptions: optsOff });
    expect(activeTools).toEqual(["read", "bash"]);
    expect(optsOff.selectedTools).toEqual(["read", "bash"]);
    expect(optsOff.sections[SSH_PROMPT_SECTION]).toBeUndefined();

    // 开启并配置一台服务器后补回工具，且不写入 <ssh> 系统提示词小节
    settingsText = JSON.stringify({
      advancedEnabled: true,
      sshServers: [
        { id: "srv-1", name: "测试机", address: "10.0.0.1", port: "22", username: "dev" },
      ],
    });
    const optsOn: { selectedTools: string[]; sections: Record<string, string> } = {
      selectedTools: [...activeTools],
      sections: { [SSH_PROMPT_SECTION]: "旧" },
    };
    beforeStart?.({ systemPromptOptions: optsOn });
    expect(activeTools).toEqual([
      "read",
      "bash",
      SSH_EXEC_TOOL,
      SSH_READ_TOOL,
      SSH_WRITE_TOOL,
      SSH_LS_TOOL,
    ]);
    expect(optsOn.sections[SSH_PROMPT_SECTION]).toBeUndefined();

    // 调用 4 个工具
    const execRes = (await tools.get(SSH_EXEC_TOOL)?.execute("1", { command: "uname" })) as {
      content: { text: string }[];
      isError?: boolean;
    };
    expect(execRes.isError).toBeUndefined();
    expect(execRes.content[0]?.text).toContain("Linux ok");

    const readRes = (await tools.get(SSH_READ_TOOL)?.execute("2", { path: "/etc/hosts" })) as {
      content: { text: string }[];
    };
    expect(readRes.content[0]?.text).toContain("hello");

    const writeRes = (await tools
      .get(SSH_WRITE_TOOL)
      ?.execute("3", { path: "/tmp/a.txt", content: "12345" })) as {
      content: { text: string }[];
    };
    expect(writeRes.content[0]?.text).toContain("5 字节");

    const lsRes = (await tools.get(SSH_LS_TOOL)?.execute("4", { path: "/srv" })) as {
      content: { text: string }[];
    };
    expect(lsRes.content[0]?.text).toContain("app/");
  });

  it("primus-guard 在计划模式禁止 ssh_write 与修改类 ssh_exec，并按服务器区分审批键", () => {
    expect(
      decidePlan({ toolName: SSH_WRITE_TOOL, input: { server: "prod", path: "/a", content: "x" } }),
    ).toBe("deny");
    expect(
      decidePlan({ toolName: SSH_EXEC_TOOL, input: { server: "prod", command: "rm -rf /tmp/x" } }),
    ).toBe("deny");
    expect(
      decidePlan({ toolName: SSH_EXEC_TOOL, input: { server: "prod", command: "ls -la" } }),
    ).toBe("ask");
    expect(
      decide("ask", { toolName: SSH_READ_TOOL, input: { server: "prod", path: "/a" } }, "/local", {
        readOnlyHint: true,
        openWorldHint: true,
      }),
    ).toBe("ask");
    expect(
      decide(
        "full",
        { toolName: SSH_EXEC_TOOL, input: { server: "prod", command: "ls" } },
        "/local",
      ),
    ).toBe("allow");

    const k1 = approvalKey(
      { toolName: SSH_WRITE_TOOL, input: { server: "a", path: "/tmp/x" } },
      "/",
    );
    const k2 = approvalKey(
      { toolName: SSH_WRITE_TOOL, input: { server: "b", path: "/tmp/x" } },
      "/",
    );
    expect(k1).not.toBe(k2);
    expect(
      describeCall({ toolName: SSH_EXEC_TOOL, input: { server: "prod", command: "uptime" } }, "/"),
    ).toContain("prod");
  });

  it("SSH 文件工具保留路径原始尾随空格，并透传 AbortSignal 拒绝已取消调用", async () => {
    const readFile = vi.fn(async () => ({
      content: "ok",
      totalLines: 1,
      startLine: 1,
      endLine: 1,
      truncated: false,
      sizeBytes: 2,
    }));
    const writeFile = vi.fn(async () => ({ bytesWritten: 3 }));
    const listDir = vi.fn(async () => ({ entries: [], total: 0, truncated: false }));
    const mockTransport: SshTransport = {
      exec: vi.fn(async () => ({ exitCode: 0, output: "", truncated: false })),
      readFile,
      writeFile,
      listDir,
      closeAll: vi.fn(),
    };
    const settingsText = JSON.stringify({
      advancedEnabled: true,
      sshServers: [
        { id: "srv-1", name: "测试机", address: "10.0.0.1", port: "22", username: "ops" },
      ],
    });
    const tools = new Map<
      string,
      { execute: (id: string, params: unknown, signal?: AbortSignal) => Promise<unknown> }
    >();
    ssh(
      {
        registerTool: (tool: {
          name: string;
          execute: (id: string, params: unknown, signal?: AbortSignal) => Promise<unknown>;
        }) => {
          tools.set(tool.name, tool);
        },
      },
      {
        env: { PRIMUS_APP_SETTINGS: "/fake/settings.json" },
        readSettings: () => settingsText,
        run: () => "",
        transport: mockTransport,
      },
    );

    const ac = new AbortController();
    await tools
      .get(SSH_WRITE_TOOL)
      ?.execute("w1", { path: "/srv/report.txt ", content: "abc" }, ac.signal);
    expect(writeFile).toHaveBeenCalledWith(
      expect.objectContaining({ id: "srv-1" }),
      "/srv/report.txt ",
      "abc",
      { mkdir: false, signal: ac.signal },
    );

    await tools.get(SSH_READ_TOOL)?.execute("r1", { path: "/srv/report.txt " }, ac.signal);
    expect(readFile).toHaveBeenCalledWith(
      expect.objectContaining({ id: "srv-1" }),
      "/srv/report.txt ",
      { offset: undefined, limit: undefined, signal: ac.signal },
    );

    await tools.get(SSH_LS_TOOL)?.execute("l1", { path: "/srv/dir " }, ac.signal);
    expect(listDir).toHaveBeenCalledWith(expect.objectContaining({ id: "srv-1" }), "/srv/dir ", {
      signal: ac.signal,
    });

    // 已取消的 signal 不应执行任何写入
    const aborted = new AbortController();
    aborted.abort();
    const res = (await tools
      .get(SSH_WRITE_TOOL)
      ?.execute("w2", { path: "/srv/x.txt", content: "no" }, aborted.signal)) as {
      isError?: boolean;
      content: { text: string }[];
    };
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toContain("取消");
    expect(writeFile).toHaveBeenCalledTimes(1);
  });

  it("SSH 审批键绑定解析后的服务器身份与连接目标：配置变更后不复用旧“始终允许”且执行核验目标一致", async () => {
    const channel = createSshApprovalChannel();
    let settings = {
      enabled: true,
      servers: [{ id: "dev-1", name: "开发机", address: "10.0.0.1", port: 22, username: "dev" }],
    };
    let toolCallHandler: ((event: unknown, ctx: unknown) => Promise<unknown>) | undefined;
    const { guard } = createGuard("ask", undefined, undefined, false, {
      loadSshSettings: () => ({ configured: true, settings }),
      sshChannel: channel,
    });
    guard({
      registerCommand: () => {},
      on: (event: string, handler: (e: unknown, c: unknown) => Promise<unknown>) => {
        if (event === "tool_call") toolCallHandler = handler;
      },
      getAllTools: () => [{ name: SSH_EXEC_TOOL, annotations: { openWorldHint: true } }],
    });

    const select = vi.fn(async () => CHOICES.always);
    const ctx = { hasUI: true, cwd: "/work", ui: { select } };

    // 1. 省略 server 对开发机选“始终允许”
    const firstDecision = await toolCallHandler?.(
      { toolCallId: "tc-1", toolName: SSH_EXEC_TOOL, input: { command: "uname" } },
      ctx,
    );
    expect(firstDecision).toBeUndefined();
    expect(select).toHaveBeenCalledTimes(1);
    expect(select.mock.calls[0]?.[0]).toContain("dev@10.0.0.1:22");

    // 2. 配置未变，再次省略 server 命中缓存，无需再次弹窗
    const secondDecision = await toolCallHandler?.(
      { toolCallId: "tc-2", toolName: SSH_EXEC_TOOL, input: { command: "uname" } },
      ctx,
    );
    expect(secondDecision).toBeUndefined();
    expect(select).toHaveBeenCalledTimes(1);

    // 3. 把唯一服务器换成生产机（即使沿用同一 id 但改了地址/端口/用户名），旧审批不得复用
    settings = {
      enabled: true,
      servers: [{ id: "dev-1", name: "生产机", address: "10.0.0.9", port: 2222, username: "root" }],
    };
    select.mockResolvedValueOnce(CHOICES.deny);
    const thirdDecision = await toolCallHandler?.(
      { toolCallId: "tc-3", toolName: SSH_EXEC_TOOL, input: { command: "uname" } },
      ctx,
    );
    expect(select).toHaveBeenCalledTimes(2);
    expect(select.mock.calls[1]?.[0]).toContain("root@10.0.0.9:2222");
    expect(thirdDecision).toMatchObject({ block: true });

    // 4. 审批通过（绑定 tc-2 对应开发机），但在执行前配置已变更为生产机 → 执行阶段拒绝发送给新目标
    const execMock = vi.fn(async () => ({ exitCode: 0, output: "ok", truncated: false }));
    const runtime = createSsh({
      env: { PRIMUS_APP_SETTINGS: "/fake/settings.json" },
      readSettings: () =>
        JSON.stringify({
          advancedEnabled: true,
          sshServers: settings.servers.map((s) => ({ ...s, port: String(s.port) })),
        }),
      run: () => "",
      approvalChannel: channel,
      transport: {
        exec: execMock,
        readFile: vi.fn(),
        writeFile: vi.fn(),
        listDir: vi.fn(),
        closeAll: vi.fn(),
      },
    });
    const execRes = await runtime.execTool({ command: "uname" }, undefined, "tc-2");
    expect(execRes.isError).toBe(true);
    expect(execRes.content[0]?.text).toContain("配置已变更");
    expect(execMock).not.toHaveBeenCalled();
  });
});

describe("primus-ssh 本地回环 ssh2.Server 真实握手与执行", () => {
  it("端到端完成 TOFU 首次指纹拦截 → 信任连接 → 密码认证 → 远程 exec 与 SFTP", async () => {
    const dir = makeTempDir();
    const knownHostsFile = join(dir, "ssh-known-hosts.json");
    const hostKey = generateTestHostKeyPem();
    const virtualFiles = new Map<string, Buffer>([["/hello.txt", Buffer.from("line1\nline2\n")]]);

    const server = new SshServer({ hostKeys: [hostKey] }, (client) => {
      // TOFU 首次拒绝主机指纹时客户端会发送 DISCONNECT，服务端触发 client error 属预期行为
      client.on("error", () => {});
      client.on("authentication", (ctx) => {
        if (
          ctx.method === "password" &&
          ctx.username === "alice" &&
          ctx.password === "secret-123"
        ) {
          ctx.accept();
        } else {
          ctx.reject(["password"]);
        }
      });
      client.on("ready", () => {
        client.on("session", (accept) => {
          const session = accept();
          session.on("exec", (acceptExec, _reject, info) => {
            const stream = acceptExec();
            stream.write(`ran:${info.command}`);
            stream.exit(0);
            stream.end();
          });
          session.on("sftp", (acceptSftp) => {
            const sftp = acceptSftp();
            let nextHandle = 1;
            const handles = new Map<number, { path: string; offset: number; chunks?: Buffer[] }>();
            sftp.on("OPEN", (reqid, filename) => {
              const id = nextHandle++;
              handles.set(id, { path: filename, offset: 0, chunks: [] });
              const buf = Buffer.alloc(4);
              buf.writeUInt32BE(id, 0);
              sftp.handle(reqid, buf);
            });
            sftp.on("READ", (reqid, handle, offset, len) => {
              const h = handles.get(handle.readUInt32BE(0));
              const data = h ? virtualFiles.get(h.path) : undefined;
              if (!data) {
                sftp.status(reqid, 2); // NO_SUCH_FILE
                return;
              }
              if (offset >= data.length) {
                sftp.status(reqid, 1); // EOF
                return;
              }
              sftp.data(reqid, data.subarray(offset, offset + len));
            });
            sftp.on("WRITE", (reqid, handle, _offset, data) => {
              const h = handles.get(handle.readUInt32BE(0));
              if (h?.chunks) h.chunks.push(Buffer.from(data));
              sftp.status(reqid, 0);
            });
            sftp.on("CLOSE", (reqid, handle) => {
              const id = handle.readUInt32BE(0);
              const h = handles.get(id);
              if (h?.chunks && h.chunks.length > 0) {
                virtualFiles.set(h.path, Buffer.concat(h.chunks));
              }
              handles.delete(id);
              sftp.status(reqid, 0);
            });
            sftp.on("OPENDIR", (reqid, path) => {
              const id = nextHandle++;
              handles.set(id, { path, offset: 0 });
              const buf = Buffer.alloc(4);
              buf.writeUInt32BE(id, 0);
              sftp.handle(reqid, buf);
            });
            sftp.on("READDIR", (reqid, handle) => {
              const h = handles.get(handle.readUInt32BE(0));
              if (!h || h.offset > 0) {
                sftp.status(reqid, 1); // EOF
                return;
              }
              h.offset = 1;
              sftp.name(reqid, [
                {
                  filename: "hello.txt",
                  longname: "-rw-r--r-- 1 alice alice 12 Jan 1 00:00 hello.txt",
                  attrs: { mode: 0o100644, uid: 1000, gid: 1000, size: 12, atime: 0, mtime: 0 },
                },
              ]);
            });
          });
        });
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;

    try {
      // 1. 首次连接应返回 host_key_unknown 并附带 SHA256 指纹
      const first = await probeSshConnection(
        { address: "127.0.0.1", port, username: "alice" },
        { password: "secret-123", knownHostsFile, home: dir },
      );
      expect(first.status).toBe("host_key_unknown");
      expect(first.fingerprint).toMatch(/^SHA256:/);

      // 2. 带上 acceptFingerprint 的探针应保存指纹并认证成功
      const trusted = await runSshProbe(
        JSON.stringify({
          address: "127.0.0.1",
          port,
          username: "alice",
          password: "secret-123",
          knownHostsFile,
          acceptFingerprint: first.fingerprint,
        }),
      );
      expect(trusted.status).toBe("connected");
      expect(trusted.authMethod).toBe("password");

      // 3. 密码错误返回 auth_failed
      const badPwd = await probeSshConnection(
        { address: "127.0.0.1", port, username: "alice" },
        { password: "wrong", knownHostsFile, home: dir },
      );
      expect(badPwd.status).toBe("auth_failed");

      // 4. SshPool 复用已信任指纹执行 exec / readFile / writeFile / listDir
      const pool = new SshPool({
        getPassword: () => "secret-123",
        getKnownHostsFile: () => knownHostsFile,
      });
      const target = {
        id: "local-test",
        name: "本地回环",
        address: "127.0.0.1",
        port,
        username: "alice",
      };
      try {
        const execOut = await pool.exec(target, "echo hi", { cwd: "/work" });
        expect(execOut.exitCode).toBe(0);
        expect(execOut.output).toBe("ran:cd '/work' && echo hi");

        const readOut = await pool.readFile(target, "/hello.txt", { offset: 2, limit: 1 });
        expect(readOut.content).toBe("line2");
        expect(readOut.totalLines).toBe(2);

        const writeOut = await pool.writeFile(target, "/new.txt", "saved!");
        expect(writeOut.bytesWritten).toBe(6);
        expect(virtualFiles.get("/new.txt")?.toString("utf8")).toBe("saved!");

        const listOut = await pool.listDir(target, "/");
        expect(listOut.entries).toEqual([
          expect.objectContaining({ name: "hello.txt", type: "file", size: 12 }),
        ]);
      } finally {
        pool.closeAll();
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("Agent 不可用时回退本机私钥，并跳过带口令的默认私钥", async () => {
    const dir = makeTempDir();
    const knownHostsFile = join(dir, "ssh-known-hosts.json");
    const hostKey = generateTestHostKeyPem();

    // id_ed25519 带口令（应跳过），id_rsa 为无口令合法私钥（应被回退命中）
    const sshDir = join(dir, ".ssh");
    mkdirSync(sshDir, { recursive: true });
    const encryptedKey = generateKeyPairSync("ec", {
      namedCurve: "prime256v1",
      privateKeyEncoding: {
        type: "pkcs8",
        format: "pem",
        cipher: "aes-256-cbc",
        passphrase: "locked",
      },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    const plainKey = generateTestHostKeyPem();
    writeFileSync(join(sshDir, "id_ed25519"), encryptedKey.privateKey, "utf8");
    writeFileSync(join(sshDir, "id_rsa"), plainKey, "utf8");

    const server = new SshServer({ hostKeys: [hostKey] }, (client) => {
      client.on("error", () => {});
      client.on("authentication", (ctx) => {
        if (ctx.method === "publickey" || (ctx.method === "password" && ctx.password === "pw")) {
          ctx.accept();
        } else {
          ctx.reject(["publickey", "password"]);
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const fakeAgentPath = join(dir, "broken-agent.sock");
      writeFileSync(fakeAgentPath, "", "utf8");
      const first = await probeSshConnection(
        { address: "127.0.0.1", port, username: "alice" },
        { password: "pw", knownHostsFile, home: dir },
      );
      expect(first.status).toBe("host_key_unknown");

      const byKeyFallback = await probeSshConnection(
        { address: "127.0.0.1", port, username: "alice" },
        {
          knownHostsFile,
          acceptFingerprint: first.fingerprint,
          platform: "linux",
          env: { SSH_AUTH_SOCK: fakeAgentPath },
          home: dir,
        },
      );
      expect(byKeyFallback.status).toBe("connected");
      expect(byKeyFallback.authMethod).toBe("key");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 15_000);

  it("SFTP 空行读取、大目录分批 Top-K 与句柄关闭、SFTP 通道关闭自动重开及空闲回收保护", async () => {
    const dir = makeTempDir();
    const knownHostsFile = join(dir, "ssh-known-hosts.json");
    const hostKey = generateTestHostKeyPem();
    const virtualFiles = new Map<string, Buffer>([
      ["/empty.txt", Buffer.from("")],
      ["/one-lf.txt", Buffer.from("\n")],
      ["/one-crlf.txt", Buffer.from("\r\n")],
    ]);
    let sftpOpens = 0;
    let lastSftpEnd: (() => Promise<void>) | undefined;
    let closedDirHandles = 0;
    let holdExecMs = 0;

    const server = new SshServer({ hostKeys: [hostKey] }, (client) => {
      client.on("error", () => {});
      client.on("authentication", (ctx) => {
        if (ctx.method === "password" && ctx.password === "pw") ctx.accept();
        else ctx.reject(["password"]);
      });
      client.on("ready", () => {
        client.on("session", (accept) => {
          const session = accept();
          session.on("exec", (acceptExec, _reject, info) => {
            const stream = acceptExec();
            const finish = () => {
              stream.write(`ok:${info.command}`);
              stream.exit(0);
              stream.end();
            };
            if (holdExecMs > 0) setTimeout(finish, holdExecMs);
            else finish();
          });
          session.on("sftp", (acceptSftp) => {
            sftpOpens += 1;
            const sftp = acceptSftp();
            lastSftpEnd = () =>
              new Promise<void>((resolve) => {
                session.once("close", resolve);
                sftp.once("close", resolve);
                sftp.end();
              });
            let nextHandle = 1;
            const handles = new Map<number, { path: string; batch: number; isDir: boolean }>();
            sftp.on("OPEN", (reqid, filename) => {
              const id = nextHandle++;
              handles.set(id, { path: filename, batch: 0, isDir: false });
              const buf = Buffer.alloc(4);
              buf.writeUInt32BE(id, 0);
              sftp.handle(reqid, buf);
            });
            sftp.on("READ", (reqid, handle, offset, len) => {
              const h = handles.get(handle.readUInt32BE(0));
              const data = h ? virtualFiles.get(h.path) : undefined;
              if (!data) {
                sftp.status(reqid, 2);
                return;
              }
              if (offset >= data.length) {
                sftp.status(reqid, 1);
                return;
              }
              sftp.data(reqid, data.subarray(offset, offset + len));
            });
            sftp.on("CLOSE", (reqid, handle) => {
              const id = handle.readUInt32BE(0);
              const h = handles.get(id);
              if (h?.isDir) closedDirHandles += 1;
              handles.delete(id);
              sftp.status(reqid, 0);
            });
            sftp.on("OPENDIR", (reqid, path) => {
              const id = nextHandle++;
              handles.set(id, { path, batch: 0, isDir: true });
              const buf = Buffer.alloc(4);
              buf.writeUInt32BE(id, 0);
              sftp.handle(reqid, buf);
            });
            sftp.on("READDIR", (reqid, handle) => {
              const h = handles.get(handle.readUInt32BE(0));
              if (!h || h.path === "/err-dir") {
                sftp.status(reqid, 4);
                return;
              }
              if (h.batch >= 5) {
                sftp.status(reqid, 1);
                return;
              }
              const batchIndex = h.batch++;
              const list = [];
              for (let i = 0; i < 50; i++) {
                const idx = batchIndex * 50 + i;
                const isDir = idx >= 247;
                const filename = isDir
                  ? `dir-${String(250 - idx).padStart(3, "0")}`
                  : `file-${String(250 - idx).padStart(3, "0")}.txt`;
                list.push({
                  filename,
                  longname: `${isDir ? "d" : "-"}rw-r--r-- 1 a a 1 Jan 1 00:00 ${filename}`,
                  attrs: {
                    mode: isDir ? 0o040755 : 0o100644,
                    uid: 0,
                    gid: 0,
                    size: 1,
                    atime: 0,
                    mtime: 0,
                  },
                });
              }
              sftp.name(reqid, list);
            });
          });
        });
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const first = await probeSshConnection(
        { address: "127.0.0.1", port, username: "alice" },
        { password: "pw", knownHostsFile, home: dir },
      );
      expect(first.status).toBe("host_key_unknown");
      const trusted = await probeSshConnection(
        { address: "127.0.0.1", port, username: "alice" },
        { password: "pw", knownHostsFile, acceptFingerprint: first.fingerprint, home: dir },
      );
      expect(trusted.status).toBe("connected");

      const pool = new SshPool({
        getPassword: () => "pw",
        getKnownHostsFile: () => knownHostsFile,
        idleCloseMs: 120,
      });
      const target = {
        id: "srv-a",
        name: "测试机",
        address: "127.0.0.1",
        port,
        username: "alice",
      };
      try {
        expect((await pool.readFile(target, "/empty.txt")).totalLines).toBe(0);
        expect((await pool.readFile(target, "/one-lf.txt")).totalLines).toBe(1);
        expect((await pool.readFile(target, "/one-crlf.txt")).totalLines).toBe(1);

        const big = await pool.listDir(target, "/big");
        expect(big.total).toBe(250);
        expect(big.truncated).toBe(true);
        expect(big.entries.length).toBe(200);
        expect(big.entries.slice(0, 3).map((e) => e.name)).toEqual([
          "dir-001",
          "dir-002",
          "dir-003",
        ]);
        expect(big.entries[3]?.name).toBe("file-004.txt");
        expect(closedDirHandles).toBe(1);

        await expect(pool.listDir(target, "/err-dir")).rejects.toThrow();
        expect(closedDirHandles).toBe(2);

        // 远端关闭 SFTP 通道后，下一次读取自动重开新通道而非卡死
        const opensBefore = sftpOpens;
        await lastSftpEnd?.();
        await new Promise((r) => setTimeout(r, 20));
        expect((await pool.readFile(target, "/one-lf.txt")).totalLines).toBe(1);
        expect(sftpOpens).toBeGreaterThan(opensBefore);

        // 进行中的命令耗时超过 idleCloseMs(120ms) 时不得被空闲计时器切断
        holdExecMs = 260;
        const longRes = await pool.exec(target, "long-op");
        holdExecMs = 0;
        expect(longRes.output).toBe("ok:long-op");
      } finally {
        pool.closeAll();
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 15_000);

  it("exec 等待确认时取消/超时并清理迟到通道、writeFile 握手中取消不写入、closeAll 不让进行中握手入池", async () => {
    const dir = makeTempDir();
    const knownHostsFile = join(dir, "ssh-known-hosts.json");
    const hostKey = generateTestHostKeyPem();
    const virtualFiles = new Map<string, Buffer>();
    let onExecStalled: ((acceptAndWaitClose: () => Promise<void>) => void) | undefined;
    let onAuthPaused: ((release: () => void) => void) | undefined;
    let onClientReady: (() => void) | undefined;
    let onZeroConnections: (() => void) | undefined;
    let openConnections = 0;

    const waitZeroConnections = () =>
      openConnections === 0
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            onZeroConnections = resolve;
          });

    const server = new SshServer({ hostKeys: [hostKey] }, (client) => {
      openConnections += 1;
      client.on("close", () => {
        openConnections = Math.max(0, openConnections - 1);
        if (openConnections === 0) {
          const cb = onZeroConnections;
          onZeroConnections = undefined;
          cb?.();
        }
      });
      client.on("error", () => {});
      client.on("authentication", (ctx) => {
        const respond = () => {
          if (ctx.method === "password" && ctx.password === "pw") ctx.accept();
          else ctx.reject(["password"]);
        };
        if (onAuthPaused && ctx.method === "password") {
          const notify = onAuthPaused;
          onAuthPaused = undefined;
          notify(respond);
        } else {
          respond();
        }
      });
      client.on("ready", () => {
        const readyCb = onClientReady;
        onClientReady = undefined;
        readyCb?.();
        client.on("session", (accept) => {
          const session = accept();
          session.on("exec", (acceptExec) => {
            if (onExecStalled) {
              const notify = onExecStalled;
              onExecStalled = undefined;
              notify(() => {
                return new Promise<void>((resolve) => {
                  const stream = acceptExec();
                  stream.resume();
                  session.once("close", resolve);
                  stream.once("close", resolve);
                });
              });
              return;
            }
            const stream = acceptExec();
            stream.exit(0);
            stream.end();
          });
          session.on("sftp", (acceptSftp) => {
            const sftp = acceptSftp();
            let nextHandle = 1;
            const handles = new Map<number, { path: string; chunks: Buffer[] }>();
            sftp.on("OPEN", (reqid, filename) => {
              const id = nextHandle++;
              handles.set(id, { path: filename, chunks: [] });
              const buf = Buffer.alloc(4);
              buf.writeUInt32BE(id, 0);
              sftp.handle(reqid, buf);
            });
            sftp.on("WRITE", (reqid, handle, _offset, data) => {
              const h = handles.get(handle.readUInt32BE(0));
              if (h) h.chunks.push(Buffer.from(data));
              sftp.status(reqid, 0);
            });
            sftp.on("CLOSE", (reqid, handle) => {
              const id = handle.readUInt32BE(0);
              const h = handles.get(id);
              if (h && h.chunks.length > 0) virtualFiles.set(h.path, Buffer.concat(h.chunks));
              handles.delete(id);
              sftp.status(reqid, 0);
            });
          });
        });
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const target = {
      id: "srv-b",
      name: "测试机B",
      address: "127.0.0.1",
      port,
      username: "alice",
    };

    try {
      const first = await probeSshConnection(
        { address: "127.0.0.1", port, username: "alice" },
        { password: "pw", knownHostsFile, home: dir },
      );
      expect(first.status).toBe("host_key_unknown");
      const trusted = await probeSshConnection(
        { address: "127.0.0.1", port, username: "alice" },
        { password: "pw", knownHostsFile, acceptFingerprint: first.fingerprint, home: dir },
      );
      expect(trusted.status).toBe("connected");
      await waitZeroConnections();

      // 1. 远端迟迟不确认 exec 时，取消监听器与超时计时器已提前生效，迟到交付的通道会被立即关闭
      const execPool = new SshPool({
        getPassword: () => "pw",
        getKnownHostsFile: () => knownHostsFile,
      });
      try {
        const cancelArrived = new Promise<() => Promise<void>>((resolve) => {
          onExecStalled = resolve;
        });
        const cancelAc = new AbortController();
        const cancelledExec = execPool.exec(target, "stall-cancel", {
          timeoutSec: 5,
          signal: cancelAc.signal,
        });
        const acceptCancelled = await cancelArrived;
        cancelAc.abort();
        await expect(cancelledExec).rejects.toThrow("取消");
        await acceptCancelled();

        const timeoutArrived = new Promise<() => Promise<void>>((resolve) => {
          onExecStalled = resolve;
        });
        const timedOutExec = execPool.exec(target, "stall-timeout", { timeoutSec: 1 });
        const acceptTimedOut = await timeoutArrived;
        await expect(timedOutExec).rejects.toThrow("超时");
        await acceptTimedOut();
      } finally {
        execPool.closeAll();
        await waitZeroConnections();
      }

      // 2. writeFile 在连接建立期间取消：握手完成后绝不写入远程文件
      const writePool = new SshPool({
        getPassword: () => "pw",
        getKnownHostsFile: () => knownHostsFile,
      });
      try {
        const writeAuthReached = new Promise<() => void>((resolve) => {
          onAuthPaused = resolve;
        });
        const writeReady = new Promise<void>((resolve) => {
          onClientReady = resolve;
        });
        const writeAc = new AbortController();
        const pendingWrite = writePool.writeFile(target, "/never-written.txt", "secret", {
          signal: writeAc.signal,
        });
        const releaseWriteAuth = await writeAuthReached;
        writeAc.abort();
        await expect(pendingWrite).rejects.toThrow("取消");
        releaseWriteAuth();
        await writeReady;
        await new Promise((r) => setTimeout(r, 30));
        expect(virtualFiles.has("/never-written.txt")).toBe(false);
      } finally {
        writePool.closeAll();
        await waitZeroConnections();
      }

      // 3. closeAll() 在握手进行中调用：握手完成后新连接立即关闭，不进入池中
      const closePool = new SshPool({
        getPassword: () => "pw",
        getKnownHostsFile: () => knownHostsFile,
      });
      const closeAuthReached = new Promise<() => void>((resolve) => {
        onAuthPaused = resolve;
      });
      const pendingExec = closePool.exec(target, "after-close");
      const releaseCloseAuth = await closeAuthReached;
      const zeroAfterClose = waitZeroConnections();
      closePool.closeAll();
      releaseCloseAuth();
      await expect(pendingExec).rejects.toThrow("关闭");
      await zeroAfterClose;
      expect(openConnections).toBe(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 15_000);
});
