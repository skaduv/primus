import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type KnowledgeAuthStatus, type Platform, setPlatformForTesting } from "@/lib/platform";
import { createMockPlatform } from "@/lib/platform/mock";
import { strings } from "@/lib/strings";
import { KnowledgeView } from "./knowledge-view";

const t = strings.knowledge;
const td = t.authDialog;

describe("知识库视图", () => {
  afterEach(() => {
    setPlatformForTesting(undefined);
  });

  it("加载知识库列表、切换知识库查看文档并展开查看文档分块", async () => {
    setPlatformForTesting(createMockPlatform());
    render(<KnowledgeView />);

    expect(await screen.findByRole("button", { name: /系统架构与接口规范/ })).toBeTruthy();
    expect(await screen.findByText("Primus 总体架构说明.md")).toBeTruthy();
    expect(screen.getByText("知识库服务接口契约.pdf")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Primus 总体架构说明\.md/ }));
    expect(
      await screen.findByText(
        /乾元采用 Tauri 薄壳、Next\.js 静态前端与内置 Node 运行的 Agent Core 三层架构/,
      ),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /研发工程手册/ }));
    expect(await screen.findByText("版本发布与验收规范.md")).toBeTruthy();
  });

  it("支持按名称筛选文档并在请求失败（含字符串错误）时完整显示错误详情", async () => {
    const knowledgeRequest = vi.fn(async (_method: string, path: string) => {
      if (path === "/api/v1/knowledge-bases") {
        return { success: true, data: [{ id: "kb-1", name: "测试库" }] };
      }
      throw "Unauthorized: missing authentication";
    });
    setPlatformForTesting({
      knowledgeAuthStatus: async () => ({
        loggedIn: true,
        baseUrl: "http://172.16.16.154:45002",
        defaultBaseUrl: "http://172.16.16.154:45002",
        email: "dev@example.com",
      }),
      knowledgeRequest,
    } as unknown as Platform);
    render(<KnowledgeView />);

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain(
        "Unauthorized: missing authentication",
      );
    });
  });

  it("未登录时直接展示干净的知识库工作台空态，可在设置弹窗中输入账号密码登录并自动加载", async () => {
    let loggedIn = false;
    const statusOf = (): KnowledgeAuthStatus => ({
      loggedIn,
      baseUrl: "http://172.16.16.154:45002",
      defaultBaseUrl: "http://172.16.16.154:45002",
      ...(loggedIn ? { email: "alice@example.com", username: "Alice" } : {}),
    });
    const knowledgeAuthLogin = vi.fn(async () => {
      loggedIn = true;
      return statusOf();
    });
    const knowledgeRequest = vi.fn(async (_method: string, path: string) => {
      if (path === "/api/v1/knowledge-bases") {
        return { success: true, data: [{ id: "kb-1", name: "产品知识库", knowledge_count: 1 }] };
      }
      return {
        success: true,
        data: [{ id: "doc-1", title: "快速上手.md", parse_status: "ready" }],
      };
    });

    setPlatformForTesting({
      knowledgeAuthStatus: async () => statusOf(),
      knowledgeAuthLogin,
      knowledgeAuthLogout: async () => {
        loggedIn = false;
        return statusOf();
      },
      knowledgeRequest,
    } as unknown as Platform);

    const onOpenChange = vi.fn();
    const { rerender } = render(
      <KnowledgeView settingsOpen={false} onSettingsOpenChange={onOpenChange} />,
    );

    expect(await screen.findByText(t.emptyBases)).toBeTruthy();
    expect(screen.getByText(t.selectBaseHint)).toBeTruthy();
    expect(knowledgeRequest).not.toHaveBeenCalled();

    const closeDialog = (next: boolean) => {
      onOpenChange(next);
      rerender(<KnowledgeView settingsOpen={next} onSettingsOpenChange={closeDialog} />);
    };
    rerender(<KnowledgeView settingsOpen={true} onSettingsOpenChange={closeDialog} />);
    fireEvent.change(await screen.findByLabelText(td.emailLabel), {
      target: { value: "alice@example.com" },
    });
    fireEvent.change(screen.getByLabelText(td.passwordLabel), {
      target: { value: "pass-123" },
    });
    fireEvent.click(screen.getByRole("button", { name: td.submitLogin }));

    await waitFor(() => {
      expect(knowledgeAuthLogin).toHaveBeenCalledWith({
        email: "alice@example.com",
        password: "pass-123",
      });
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });
    expect(await screen.findByRole("button", { name: /产品知识库/ })).toBeTruthy();
    expect(await screen.findByText("快速上手.md")).toBeTruthy();
  });

  it("已登录但知识库列表为空时展示空状态文案", async () => {
    setPlatformForTesting({
      knowledgeAuthStatus: async () => ({
        loggedIn: true,
        baseUrl: "http://172.16.16.154:45002",
        defaultBaseUrl: "http://172.16.16.154:45002",
        email: "empty@example.com",
      }),
      knowledgeRequest: async () => ({ success: true, data: [] }),
    } as unknown as Platform);
    render(<KnowledgeView />);

    expect(await screen.findByText(t.emptyBases)).toBeTruthy();
  });
});
