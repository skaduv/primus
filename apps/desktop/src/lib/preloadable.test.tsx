import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { preloadable } from "./preloadable";
import { strings } from "./strings";

function Hello({ name }: { name: string }) {
  return <p>你好 {name}</p>;
}

describe("preloadable", () => {
  it("第一次用到时才加载，加载前显示占位", async () => {
    const load = vi.fn(async () => Hello);
    const { Component } = preloadable(load);
    expect(load).not.toHaveBeenCalled();
    render(<Component name="乾元" fallback={<span>加载中</span>} />);
    expect(screen.getByText("加载中")).toBeTruthy();
    expect(await screen.findByText("你好 乾元")).toBeTruthy();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("预取过的组件同步渲染，不重复加载", async () => {
    const load = vi.fn(async () => Hello);
    const { Component, preload } = preloadable(load);
    await preload();
    render(<Component name="Primus" fallback={<span>加载中</span>} />);
    expect(screen.getByText("你好 Primus")).toBeTruthy();
    expect(screen.queryByText("加载中")).toBeNull();
    await preload();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("加载失败时显示错误与重试，重试成功后渲染组件并复用", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    let fail = true;
    const load = vi.fn(async () => {
      if (fail) throw new Error("网络断了");
      return Hello;
    });
    const { Component, preload } = preloadable(load);
    await preload();
    const { unmount } = render(<Component name="x" fallback={<span>加载中</span>} />);
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.queryByText("加载中")).toBeNull();
    // 原地重试：重新请求，仍失败时继续显示错误
    const before = load.mock.calls.length;
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: strings.errors.retry }));
    });
    expect(load).toHaveBeenCalledTimes(before + 1);
    expect(await screen.findByRole("alert")).toBeTruthy();
    fail = false;
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: strings.errors.retry }));
    });
    expect(await screen.findByText("你好 x")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    unmount();
    // 成功后复用，不再请求
    const calls = load.mock.calls.length;
    render(<Component name="y" />);
    expect(screen.getByText("你好 y")).toBeTruthy();
    expect(load).toHaveBeenCalledTimes(calls);
    error.mockRestore();
  });

  it("下次挂载时重试", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    let fail = true;
    const load = vi.fn(async () => {
      if (fail) throw new Error("网络断了");
      return Hello;
    });
    const { Component } = preloadable(load);
    const { unmount } = render(
      <Component
        name="x"
        renderError={(retry) => (
          <button type="button" onClick={retry}>
            自定义错误
          </button>
        )}
      />,
    );
    expect(await screen.findByText("自定义错误")).toBeTruthy();
    unmount();
    fail = false;
    render(<Component name="y" />);
    expect(await screen.findByText("你好 y")).toBeTruthy();
    error.mockRestore();
  });
});
