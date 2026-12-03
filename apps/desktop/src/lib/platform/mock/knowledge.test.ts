import { describe, expect, it } from "vitest";
import {
  createMockKnowledgeClient,
  mockKnowledgeRequest,
  validateMockApiPath,
  validateMockBaseUrl,
} from "./knowledge";

describe("知识库模拟客户端与薄壳契约一致", () => {
  it("路径只接受 /api/v1/ 前缀并拒绝路径穿越与编码绕过", async () => {
    expect(validateMockApiPath("/api/v1/knowledge-bases?page=1")).toBe(
      "/api/v1/knowledge-bases?page=1",
    );
    for (const bad of [
      "/api/v1",
      "/api/v10/knowledge-bases",
      "/api/v1x/a",
      "/api/v1/../auth/login",
      "/api/v1/%2e%2e/auth",
      "/api/v1/%2E%2E/auth",
      "/api/v1/a%2fb",
      "/api/v1/a\\b",
      "/api/v1/a#b",
    ]) {
      expect(() => validateMockApiPath(bad), bad).toThrow();
      await expect(mockKnowledgeRequest("GET", bad)).rejects.toThrow();
    }
  });

  it("登录校验服务地址：公网 http 拒绝，显式传默认地址即恢复默认，状态带 insecure / needsRelogin", async () => {
    expect(validateMockBaseUrl("https://kb.example.com/")).toBe("https://kb.example.com");
    expect(() => validateMockBaseUrl("http://kb.example.com")).toThrow(/https/);
    expect(() => validateMockBaseUrl("https://u:p@kb.example.com")).toThrow();

    const client = createMockKnowledgeClient();
    const initial = await client.authStatus();
    expect(initial.insecure).toBe(true);
    expect(initial.needsRelogin).toBe(false);

    await expect(
      client.authLogin({ email: "a@b.c", password: "pw", baseUrl: "http://kb.example.com" }),
    ).rejects.toThrow();
    const custom = await client.authLogin({
      email: "a@b.c",
      password: "pw",
      baseUrl: "https://kb.example.com",
    });
    expect(custom.baseUrl).toBe("https://kb.example.com");
    expect(custom.insecure).toBe(false);
    const kept = await client.authLogin({ email: "a@b.c", password: "pw" });
    expect(kept.baseUrl).toBe("https://kb.example.com");
    const reset = await client.authLogin({
      email: "a@b.c",
      password: "pw",
      baseUrl: initial.defaultBaseUrl,
    });
    expect(reset.baseUrl).toBe(initial.defaultBaseUrl);
  });
});
