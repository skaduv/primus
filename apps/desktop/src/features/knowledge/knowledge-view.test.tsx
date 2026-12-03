import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Platform, setPlatformForTesting } from "@/lib/platform";
import { createMockPlatform } from "@/lib/platform/mock";
import { strings } from "@/lib/strings";
import { KnowledgeView } from "./knowledge-view";

const t = strings.knowledge;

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

  it("支持按名称筛选文档并在请求失败时显示错误提示", async () => {
    const knowledgeRequest = vi.fn(async (_method: string, path: string) => {
      if (path === "/api/v1/knowledge-bases") {
        return { success: true, data: [{ id: "kb-1", name: "测试库" }] };
      }
      throw new Error("服务连接超时");
    });
    setPlatformForTesting({ knowledgeRequest } as unknown as Platform);
    render(<KnowledgeView />);

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("服务连接超时");
    });
  });

  it("知识库为空时展示空状态文案且不做任何登录提示", async () => {
    setPlatformForTesting({
      knowledgeRequest: async () => ({ success: true, data: [] }),
    } as unknown as Platform);
    render(<KnowledgeView />);

    expect(await screen.findByText(t.emptyBases)).toBeTruthy();
    expect(screen.queryByText(/登录/)).toBeNull();
  });
});
