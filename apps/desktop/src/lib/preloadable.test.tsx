import { act, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { preloadable } from "./preloadable";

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

  it("加载失败后下次再试", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    let fail = true;
    const load = vi.fn(async () => {
      if (fail) throw new Error("网络断了");
      return Hello;
    });
    const { Component, preload } = preloadable(load);
    await preload();
    const { unmount } = render(<Component name="x" fallback={<span>加载中</span>} />);
    await act(async () => {});
    expect(screen.getByText("加载中")).toBeTruthy();
    unmount();
    fail = false;
    render(<Component name="y" />);
    expect(await screen.findByText("你好 y")).toBeTruthy();
    error.mockRestore();
  });
});
