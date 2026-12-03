import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type KnowledgeAuthStatus, type Platform, setPlatformForTesting } from "@/lib/platform";
import { strings } from "@/lib/strings";
import { buildLoginInput } from "./auth-dialog";
import { KnowledgeView } from "./knowledge-view";

const t = strings.knowledge;
const td = t.authDialog;
const tc = t.cardMenu;
const tCreate = t.createDialog;

const DEFAULT_URL = "https://primind.default.example";

type Handler = (method: string, path: string, body?: unknown) => Promise<unknown>;

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function status(partial: Partial<KnowledgeAuthStatus> = {}): KnowledgeAuthStatus {
  return { loggedIn: true, baseUrl: DEFAULT_URL, defaultBaseUrl: DEFAULT_URL, ...partial };
}

function installPlatform(opts: {
  request: Handler;
  authStatus?: () => Promise<KnowledgeAuthStatus>;
  login?: (input: unknown) => Promise<KnowledgeAuthStatus>;
  logout?: () => Promise<KnowledgeAuthStatus>;
}) {
  const knowledgeRequest = vi.fn(opts.request);
  const knowledgeAuthLogin = vi.fn(opts.login ?? (async () => status()));
  const knowledgeAuthLogout = vi.fn(opts.logout ?? (async () => status({ loggedIn: false })));
  setPlatformForTesting({
    knowledgeAuthStatus: opts.authStatus ?? (async () => status({ email: "alice@example.com" })),
    knowledgeAuthLogin,
    knowledgeAuthLogout,
    knowledgeRequest,
  } as unknown as Platform);
  return { knowledgeRequest, knowledgeAuthLogin, knowledgeAuthLogout };
}

const basesPayload = (...names: string[]) => ({
  success: true,
  data: names.map((name, i) => ({ id: `kb-${name}`, name, knowledge_count: i + 1 })),
});

/** 受控的设置弹窗：onSettingsOpenChange 会同步回写 settingsOpen；refresh() 模拟页头刷新按钮 */
function renderWithSettings(initialOpen = false) {
  const onOpenChange = vi.fn();
  let settingsOpen = initialOpen;
  let refreshTrigger = 0;
  const utils = render(<KnowledgeView settingsOpen={initialOpen} refreshTrigger={0} />);
  const draw = () =>
    utils.rerender(
      <KnowledgeView
        settingsOpen={settingsOpen}
        onSettingsOpenChange={handle}
        refreshTrigger={refreshTrigger}
      />,
    );
  function handle(next: boolean) {
    onOpenChange(next);
    settingsOpen = next;
    draw();
  }
  draw();
  return {
    ...utils,
    onOpenChange,
    open: () => handle(true),
    refresh: () => {
      refreshTrigger++;
      draw();
    },
  };
}

describe("知识库视图：账号与服务地址", () => {
  afterEach(() => setPlatformForTesting(undefined));

  it("buildLoginInput：服务地址留空时显式传默认地址，自定义地址原样传", () => {
    const s = status({ baseUrl: "http://custom:9000" });
    expect(buildLoginInput(" a@b.c ", "pw", "", s)).toEqual({
      email: "a@b.c",
      password: "pw",
      baseUrl: DEFAULT_URL,
    });
    expect(buildLoginInput("a@b.c", "pw", " http://x:1 ", s).baseUrl).toBe("http://x:1");
    expect(buildLoginInput("a@b.c", "pw", "", null)).toEqual({ email: "a@b.c", password: "pw" });
  });

  it("点「恢复默认」后登录，会把默认服务地址传给后端（重置已保存的自定义地址）", async () => {
    const { knowledgeAuthLogin } = installPlatform({
      authStatus: async () => status({ email: "alice@example.com", baseUrl: "http://custom:9000" }),
      request: async () => basesPayload("A"),
    });
    const view = renderWithSettings();
    await screen.findByRole("button", { name: /A/ });
    act(() => view.open());

    const urlInput = (await screen.findByLabelText(td.baseUrlLabel)) as HTMLInputElement;
    expect(urlInput.value).toBe("http://custom:9000");
    fireEvent.click(screen.getByRole("button", { name: td.resetDefaultUrl }));
    expect(urlInput.value).toBe("");
    fireEvent.change(screen.getByLabelText(td.passwordLabel), { target: { value: "pw" } });
    fireEvent.click(screen.getByRole("button", { name: td.submitRelogin }));

    await waitFor(() => {
      expect(knowledgeAuthLogin).toHaveBeenCalledWith({
        email: "alice@example.com",
        password: "pw",
        baseUrl: DEFAULT_URL,
      });
    });
  });

  it("登录状态检查中打开账号弹窗并输入，状态返回后不会清空已输入内容", async () => {
    const auth = deferred<KnowledgeAuthStatus>();
    installPlatform({
      authStatus: () => auth.promise,
      request: async () => basesPayload("A"),
    });
    renderWithSettings(true);
    const emailInput = (await screen.findByLabelText(td.emailLabel)) as HTMLInputElement;
    fireEvent.change(emailInput, { target: { value: "typed@example.com" } });
    fireEvent.change(screen.getByLabelText(td.passwordLabel), { target: { value: "secret" } });

    await act(async () => {
      auth.resolve(status({ email: "server@example.com" }));
    });
    expect(emailInput.value).toBe("typed@example.com");
    expect((screen.getByLabelText(td.passwordLabel) as HTMLInputElement).value).toBe("secret");
  });

  it("登录状态检查中点刷新：检查结果为未登录时弹出账号设置，而不是请求列表报错", async () => {
    const auth = deferred<KnowledgeAuthStatus>();
    const { knowledgeRequest } = installPlatform({
      authStatus: () => auth.promise,
      request: async () => {
        throw "Unauthorized";
      },
    });
    const onSettingsOpenChange = vi.fn();
    const { rerender } = render(
      <KnowledgeView
        settingsOpen={false}
        onSettingsOpenChange={onSettingsOpenChange}
        refreshTrigger={0}
      />,
    );
    rerender(
      <KnowledgeView
        settingsOpen={false}
        onSettingsOpenChange={onSettingsOpenChange}
        refreshTrigger={1}
      />,
    );
    expect(knowledgeRequest).not.toHaveBeenCalled();

    await act(async () => {
      auth.resolve(status({ loggedIn: false }));
    });
    expect(onSettingsOpenChange).toHaveBeenCalledWith(true);
    expect(knowledgeRequest).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("登录已过期：顶部提示重新登录且不请求列表，点「重新登录」打开账号弹窗并标注过期", async () => {
    const { knowledgeRequest } = installPlatform({
      authStatus: async () => status({ email: "alice@example.com", needsRelogin: true }),
      request: async () => basesPayload("A"),
    });
    const view = renderWithSettings();
    const relogin = await screen.findByRole("button", { name: t.reloginAction });
    expect(screen.getAllByText(t.needsRelogin).length).toBeGreaterThan(0);
    expect(knowledgeRequest).not.toHaveBeenCalled();
    fireEvent.click(relogin);
    expect(view.onOpenChange).toHaveBeenCalledWith(true);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getAllByText(t.needsRelogin).length).toBeGreaterThan(0);
    expect(within(dialog).queryByText(t.connected)).toBeNull();
  });

  it("http 明文服务：页面顶部与账号弹窗都提示连接未加密；https 时不提示", async () => {
    installPlatform({
      authStatus: async () =>
        status({ email: "alice@example.com", baseUrl: "http://10.0.0.2:8080", insecure: true }),
      request: async () => basesPayload("A"),
    });
    const view = renderWithSettings();
    await screen.findByRole("button", { name: /A/ });
    expect(screen.getAllByText(t.insecureNotice)).toHaveLength(1);
    act(() => view.open());
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(t.insecureNotice)).toBeTruthy();
    view.unmount();

    installPlatform({ request: async () => basesPayload("B") });
    renderWithSettings();
    await screen.findByRole("button", { name: /B/ });
    expect(screen.queryByText(t.insecureNotice)).toBeNull();
  });

  it("退出登录后清空知识库列表，迟到的旧列表响应不会再写回", async () => {
    let call = 0;
    const late = deferred<unknown>();
    installPlatform({
      request: async (_m, path) => {
        if (path !== "/api/v1/knowledge-bases") return { success: true, data: [] };
        call++;
        return call === 1 ? basesPayload("旧账号库") : late.promise;
      },
    });
    const view = renderWithSettings();
    await screen.findByRole("button", { name: /旧账号库/ });

    // 发起一次刷新，让它挂起
    act(() => view.refresh());
    act(() => view.open());
    fireEvent.click(await screen.findByRole("button", { name: td.logout }));
    await waitFor(() => expect(view.onOpenChange).toHaveBeenLastCalledWith(false));
    expect(await screen.findByText(t.emptyBases)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /旧账号库/ })).toBeNull();

    await act(async () => {
      late.resolve(basesPayload("旧账号库", "迟到库"));
    });
    expect(screen.queryByRole("button", { name: /迟到库/ })).toBeNull();
    expect(screen.getByText(t.emptyBases)).toBeTruthy();
  });

  it("切换账号登录成功后清掉旧账号的知识库；新账号读取失败时不会残留旧卡片", async () => {
    let account = "alice";
    installPlatform({
      request: async (_m, path) => {
        if (path !== "/api/v1/knowledge-bases") return { success: true, data: [] };
        if (account === "alice") return basesPayload("Alice 的库");
        throw "Forbidden: tenant mismatch";
      },
      login: async () => {
        account = "bob";
        return status({ email: "bob@example.com" });
      },
    });
    const view = renderWithSettings();
    await screen.findByRole("button", { name: /Alice 的库/ });
    act(() => view.open());

    fireEvent.change(await screen.findByLabelText(td.emailLabel), {
      target: { value: "bob@example.com" },
    });
    fireEvent.change(screen.getByLabelText(td.passwordLabel), { target: { value: "pw" } });
    fireEvent.click(screen.getByRole("button", { name: td.submitRelogin }));

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Forbidden: tenant mismatch");
    });
    expect(screen.queryByRole("button", { name: /Alice 的库/ })).toBeNull();
  });
});

describe("知识库视图：列表、删除与乱序", () => {
  afterEach(() => setPlatformForTesting(undefined));

  it("连续刷新时丢弃先发后到的过期列表响应", async () => {
    const first = deferred<unknown>();
    const second = deferred<unknown>();
    let call = 0;
    installPlatform({
      request: async (_m, path) => {
        if (path !== "/api/v1/knowledge-bases") return { success: true, data: [] };
        call++;
        if (call === 1) return basesPayload("初始库");
        return call === 2 ? first.promise : second.promise;
      },
    });
    const { rerender } = render(<KnowledgeView refreshTrigger={0} />);
    await screen.findByRole("button", { name: /初始库/ });
    rerender(<KnowledgeView refreshTrigger={1} />);
    rerender(<KnowledgeView refreshTrigger={2} />);

    await act(async () => {
      second.resolve(basesPayload("最新库"));
    });
    expect(await screen.findByRole("button", { name: /最新库/ })).toBeTruthy();
    await act(async () => {
      first.resolve(basesPayload("过期库"));
    });
    expect(screen.queryByRole("button", { name: /过期库/ })).toBeNull();
    expect(screen.getByRole("button", { name: /最新库/ })).toBeTruthy();
  });

  it("删除需二次确认，名称中的 $& 等字符原样显示，确认后删除并移除卡片", async () => {
    const name = "A$&B$'C";
    let deleted = false;
    const { knowledgeRequest } = installPlatform({
      request: async (method, path) => {
        if (method === "DELETE") {
          deleted = true;
          return { success: true };
        }
        if (path === "/api/v1/knowledge-bases") {
          return deleted ? basesPayload("保留库") : basesPayload(name, "保留库");
        }
        return { success: true, data: [] };
      },
    });
    render(<KnowledgeView />);
    await screen.findByRole("button", { name: /保留库/ });

    const moreButtons = screen.getAllByRole("button", { name: tc.moreAriaLabel });
    fireEvent.keyDown(moreButtons[0] as HTMLElement, { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: tc.delete }));

    const dialog = await screen.findByRole("dialog");
    expect(
      within(dialog).getByText(`「${name}」及其中的索引将被删除，操作不可撤销。`),
    ).toBeTruthy();
    expect(knowledgeRequest).not.toHaveBeenCalledWith("DELETE", expect.anything());

    fireEvent.click(within(dialog).getByRole("button", { name: tc.confirmDelete }));
    await waitFor(() => {
      expect(knowledgeRequest).toHaveBeenCalledWith(
        "DELETE",
        `/api/v1/knowledge-bases/kb-${encodeURIComponent(name)}`,
      );
    });
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /A\$&B/ })).toBeNull();
    });
    expect(screen.getByRole("button", { name: /保留库/ })).toBeTruthy();
  });

  it("新建弹窗获取模型失败时提示将使用默认模型，而不是静默隐藏", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    installPlatform({
      request: async (_m, path) => {
        if (path === "/api/v1/models") throw new Error("models down");
        return basesPayload("A");
      },
    });
    render(<KnowledgeView createOpen={true} onCreateOpenChange={() => {}} />);
    expect(await screen.findByText(tCreate.modelsLoadFailed)).toBeTruthy();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe("知识库视图：文档弹窗", () => {
  afterEach(() => setPlatformForTesting(undefined));

  const docsOf = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, i) => ({
      id: `doc-${from + i}`,
      title: `doc-${from + i}.md`,
      parse_status: "completed",
    }));

  function pagedDocsPlatform() {
    return installPlatform({
      request: async (_m, path) => {
        if (path === "/api/v1/knowledge-bases") return basesPayload("大库");
        const url = new URL(path, "http://x");
        if (url.pathname.endsWith("/knowledge")) {
          // 模拟不支持 keyword 的旧版服务：忽略关键字，只分页
          const page = Number(url.searchParams.get("page"));
          return page === 1
            ? { success: true, data: docsOf(1, 50), total: 60 }
            : { success: true, data: docsOf(51, 60), total: 60 };
        }
        if (url.pathname.startsWith("/api/v1/chunks/")) {
          const page = Number(url.searchParams.get("page"));
          const base = (page - 1) * 20;
          const count = page === 1 ? 20 : 5;
          return {
            success: true,
            data: Array.from({ length: count }, (_, i) => ({
              id: `c-${base + i}`,
              chunk_index: base + i,
              content: `分块内容 ${base + i}`,
            })),
            total: 25,
          };
        }
        return { success: true, data: [] };
      },
    });
  }

  it("文档与分块都支持分页「加载更多」", async () => {
    const { knowledgeRequest } = pagedDocsPlatform();
    render(<KnowledgeView />);
    fireEvent.click(await screen.findByRole("button", { name: /大库/ }));
    expect(await screen.findByText("doc-50.md")).toBeTruthy();
    expect(screen.queryByText("doc-51.md")).toBeNull();
    expect(screen.getByText(`50 / 60 ${t.docCountUnit}`)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: t.loadMoreDocs }));
    expect(await screen.findByText("doc-60.md")).toBeTruthy();
    expect(screen.queryByRole("button", { name: t.loadMoreDocs })).toBeNull();
    expect(knowledgeRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/knowledge-bases/kb-%E5%A4%A7%E5%BA%93/knowledge?page=2&page_size=50",
    );

    const docBtn = screen.getByRole("button", { name: /doc-1\.md/ });
    fireEvent.click(docBtn);
    expect(await screen.findByText("分块内容 19")).toBeTruthy();
    const regionId = docBtn.getAttribute("aria-controls");
    expect(regionId).toBeTruthy();
    expect(document.getElementById(regionId as string)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: t.loadMoreChunks }));
    expect(await screen.findByText("分块内容 24")).toBeTruthy();
    expect(screen.queryByRole("button", { name: t.loadMoreChunks })).toBeNull();
  });

  it("筛选只命中已加载页时仍可「加载更多」，并提示仅在已加载文档中筛选；同时向服务端传 keyword", async () => {
    const { knowledgeRequest } = pagedDocsPlatform();
    render(<KnowledgeView />);
    fireEvent.click(await screen.findByRole("button", { name: /大库/ }));
    await screen.findByText("doc-1.md");

    fireEvent.change(screen.getByLabelText(t.searchDocsPlaceholder), {
      target: { value: "doc-55" },
    });
    expect(screen.getByText(t.emptyFilteredDocs)).toBeTruthy();
    expect(screen.getByText(t.filterLoadedOnlyHint.replace("{count}", () => "50"))).toBeTruthy();
    expect(screen.getByRole("button", { name: t.loadMoreDocs })).toBeTruthy();

    await waitFor(() => {
      expect(knowledgeRequest).toHaveBeenCalledWith(
        "GET",
        "/api/v1/knowledge-bases/kb-%E5%A4%A7%E5%BA%93/knowledge?page=1&page_size=50&keyword=doc-55",
      );
    });
    // 关键字重新拉取完成后仍可继续加载
    fireEvent.click(await screen.findByRole("button", { name: t.loadMoreDocs }));
    expect(await screen.findByText("doc-55.md")).toBeTruthy();
  });

  it("关闭弹窗后迟到的文档响应不会出现在下一次打开的知识库里", async () => {
    const slowA = deferred<unknown>();
    installPlatform({
      request: async (_m, path) => {
        if (path === "/api/v1/knowledge-bases") return basesPayload("库A", "库B");
        if (path.includes("kb-%E5%BA%93A")) return slowA.promise;
        if (path.includes("kb-%E5%BA%93B")) throw "B 读取失败";
        return { success: true, data: [] };
      },
    });
    render(<KnowledgeView />);
    fireEvent.click(await screen.findByRole("button", { name: /库A/ }));
    fireEvent.click(await screen.findByRole("button", { name: t.closeDialog }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: /库B/ }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("B 读取失败");
    });
    await act(async () => {
      slowA.resolve({ success: true, data: [{ id: "a-1", title: "A 的文档.md" }] });
    });
    expect(screen.queryByText("A 的文档.md")).toBeNull();
  });

  it("复制分块后按钮名称变为「已复制」并通过 aria-live 播报", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    pagedDocsPlatform();
    render(<KnowledgeView />);
    fireEvent.click(await screen.findByRole("button", { name: /大库/ }));
    fireEvent.click(await screen.findByRole("button", { name: /doc-1\.md/ }));
    await screen.findByText("分块内容 0");
    const copyButtons = screen.getAllByRole("button", { name: t.copyChunk });
    await act(async () => {
      fireEvent.click(copyButtons[0] as HTMLElement);
    });
    expect(writeText).toHaveBeenCalledWith("分块内容 0");
    expect(screen.getByRole("button", { name: t.copiedChunk })).toBeTruthy();
    expect(screen.getByText(t.copiedChunkAnnounce).getAttribute("aria-live")).toBe("polite");
  });
});
