import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type KnowledgeAuthStatus, type Platform, setPlatformForTesting } from "@/lib/platform";
import { createMockPlatform } from "@/lib/platform/mock";
import { strings } from "@/lib/strings";
import { KnowledgeView } from "./knowledge-view";

const t = strings.knowledge;
const td = t.authDialog;
const tCreate = t.createDialog;

describe("知识库视图", () => {
  afterEach(() => {
    setPlatformForTesting(undefined);
  });

  it("默认展示知识库卡片网格且不展开文件列表，点击卡片后弹出文件列表并支持展开分块", async () => {
    setPlatformForTesting(createMockPlatform());
    render(<KnowledgeView />);

    const ragCard = await screen.findByRole("button", { name: /RAG/ });
    expect(ragCard).toBeTruthy();
    expect(ragCard.textContent).not.toContain("(12)");
    expect(screen.getByText(t.emptyDescription)).toBeTruthy();
    expect(screen.getByRole("button", { name: /研发工程手册/ })).toBeTruthy();
    // 默认不展开文件列表
    expect(screen.queryByText("Primus 总体架构说明.md")).toBeNull();

    // 点击知识库卡片弹出所有文件
    fireEvent.click(ragCard);
    expect(await screen.findByText("Primus 总体架构说明.md")).toBeTruthy();
    expect(screen.getByText("知识库服务接口契约.pdf")).toBeTruthy();

    // 点击文档展开查看分块内容
    fireEvent.click(screen.getByRole("button", { name: /Primus 总体架构说明\.md/ }));
    expect(
      await screen.findByText(
        /乾元采用 Tauri 薄壳、Next\.js 静态前端与内置 Node 运行的 Agent Core 三层架构/,
      ),
    ).toBeTruthy();
  });

  it("支持点击卡片右上角置顶按钮切换置顶状态", async () => {
    setPlatformForTesting(createMockPlatform());
    render(<KnowledgeView />);

    // 初始 RAG 已置顶，研发工程手册未置顶
    const pinBtn = await screen.findByRole("button", { name: t.cardMenu.pin });
    expect(pinBtn.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(pinBtn);

    await waitFor(() => {
      expect(screen.getAllByRole("button", { name: t.cardMenu.unpin })).toHaveLength(2);
    });
  });

  it("支持通过新建知识库弹窗创建知识库并刷新列表", async () => {
    setPlatformForTesting(createMockPlatform());
    const onCreateOpenChange = vi.fn();
    const { rerender } = render(
      <KnowledgeView createOpen={true} onCreateOpenChange={onCreateOpenChange} />,
    );

    const handleClose = (next: boolean) => {
      onCreateOpenChange(next);
      rerender(<KnowledgeView createOpen={next} onCreateOpenChange={handleClose} />);
    };
    rerender(<KnowledgeView createOpen={true} onCreateOpenChange={handleClose} />);

    fireEvent.change(await screen.findByLabelText(tCreate.nameLabel), {
      target: { value: "前端架构库" },
    });
    fireEvent.change(screen.getByLabelText(tCreate.descriptionLabel), {
      target: { value: "组件与规范文档" },
    });
    const modelToggle = await screen.findByRole("button", { name: tCreate.advancedToggle });
    fireEvent.click(modelToggle);
    expect(screen.queryByText(/已自动选用 Primind 可用模型/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: tCreate.submit }));

    await waitFor(() => {
      expect(onCreateOpenChange).toHaveBeenCalledWith(false);
    });
    expect(await screen.findByRole("button", { name: /前端架构库/ })).toBeTruthy();
    expect(screen.getByText("组件与规范文档")).toBeTruthy();
  });

  it("请求失败（含字符串错误）时完整显示错误详情", async () => {
    const knowledgeRequest = vi.fn(async (_method: string, path: string) => {
      if (path === "/api/v1/knowledge-bases") {
        return { success: true, data: [{ id: "kb-1", name: "测试库", knowledge_count: 1 }] };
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

    fireEvent.click(await screen.findByRole("button", { name: /测试库/ }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain(
        "Unauthorized: missing authentication",
      );
    });
  });

  it("未登录时直接展示空态，可在设置弹窗中登录并自动加载知识库卡片", async () => {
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
        return { success: true, data: [{ id: "kb-1", name: "产品知识库", knowledge_count: 2 }] };
      }
      return { success: true, data: [] };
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
      // 服务地址留空时显式带上默认地址，后端据此重置为默认
      expect(knowledgeAuthLogin).toHaveBeenCalledWith({
        email: "alice@example.com",
        password: "pass-123",
        baseUrl: "http://172.16.16.154:45002",
      });
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });
    expect(await screen.findByRole("button", { name: /产品知识库/ })).toBeTruthy();
  });
});
