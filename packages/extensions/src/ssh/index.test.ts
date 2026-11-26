import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SSH_EXEC_TOOL, SSH_LS_TOOL, SSH_READ_TOOL, SSH_WRITE_TOOL } from "@primus/protocol";
import { Server as SshServer } from "ssh2";
import { afterEach, describe, expect, it, vi } from "vitest";
import { approvalKey, decide, decidePlan, describeCall } from "../guard/index.ts";
import { probeSshConnection, SshPool, type SshTransport } from "./client.ts";
import {
  checkHostKey,
  fingerprintSha256,
  hostKeyId,
  parseAppSshSettings,
  parseHostKeyAlgorithm,
  readKnownHosts,
  resolveServer,
} from "./config.ts";
import ssh, { SSH_PROMPT_SECTION } from "./index.ts";
import { runSshProbe } from "./probe.ts";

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

/** 生成一次性测试用 RSA PEM 私钥（仅内存，不落盘，供本地回环 ssh2.Server 使用） */
function generateTestHostKeyPem(): string {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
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

    // 开启并配置一台服务器后补回工具并写入 <ssh> 小节
    settingsText = JSON.stringify({
      advancedEnabled: true,
      sshServers: [
        { id: "srv-1", name: "测试机", address: "10.0.0.1", port: "22", username: "dev" },
      ],
    });
    const optsOn: { selectedTools: string[]; sections: Record<string, string> } = {
      selectedTools: [...activeTools],
      sections: {},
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
    expect(optsOn.sections[SSH_PROMPT_SECTION]).toContain("测试机");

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
});
