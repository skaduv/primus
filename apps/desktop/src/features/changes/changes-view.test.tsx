import type { ChangesData } from "@primus/protocol";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { strings } from "@/lib/strings";
import { setInspectorTab, useChangesStore } from "./changes-store";
import { ChangesView, diffLineClass } from "./changes-view";

const t = strings.changes;

const DATA: ChangesData = {
  available: true,
  files: [
    { path: "src/a.ts", status: "modified", additions: 3, deletions: 1 },
    { path: "img.png", status: "added", binary: true },
  ],
  checkpoints: [{ id: "c1", at: 1 }],
};

afterEach(() => {
  useChangesStore.setState({
    owner: undefined,
    data: undefined,
    diff: undefined,
    running: false,
    run: undefined,
  });
  setInspectorTab("preview");
});

describe("ChangesView", () => {
  it("没有会话时提示打开会话", () => {
    render(<ChangesView />);
    expect(screen.getByText(t.noSession)).toBeTruthy();
  });

  it("不可用时显示原因", () => {
    useChangesStore.setState({
      owner: "t1",
      data: {
        available: false,
        reason: "no-git",
        message: "未找到 Git",
        files: [],
        checkpoints: [],
      },
    });
    render(<ChangesView />);
    expect(screen.getByText("未找到 Git")).toBeTruthy();
  });

  it("列出文件；展开时请求 Diff 并显示；撤销需确认", async () => {
    const run = vi.fn(async () => true);
    useChangesStore.setState({ owner: "t1", data: DATA, run });
    render(<ChangesView />);
    expect(screen.getByText("a.ts")).toBeTruthy();
    expect(screen.getByText("+3")).toBeTruthy();
    expect(screen.getByText(t.binary)).toBeTruthy();

    fireEvent.click(screen.getByText("a.ts"));
    expect(run).toHaveBeenCalledWith("primus-change-diff", "src/a.ts");
    expect(screen.getByText(t.diffLoading)).toBeTruthy();
    act(() =>
      useChangesStore.setState({ diff: { path: "src/a.ts", diff: "@@ -1 +1 @@\n-old\n+new\n" } }),
    );
    expect(screen.getByText("+new").className).toContain("text-success");

    fireEvent.click(screen.getByRole("button", { name: `${t.revert} src/a.ts` }));
    fireEvent.click(await screen.findByRole("button", { name: t.confirm }));
    expect(run).toHaveBeenCalledWith("primus-revert-file", "src/a.ts");

    fireEvent.click(screen.getByRole("button", { name: t.revertAll }));
    fireEvent.click(await screen.findByRole("button", { name: t.confirm }));
    expect(run).toHaveBeenCalledWith("primus-restore", "base");
  });

  it("Agent 运行中撤销按钮不可用；命令结果显示为提示", () => {
    useChangesStore.setState({
      owner: "t1",
      running: true,
      run: vi.fn(),
      data: { ...DATA, notice: { type: "warning", message: "x 不在清单里", at: 1 } },
    });
    render(<ChangesView />);
    expect(
      (screen.getByRole("button", { name: `${t.revert} src/a.ts` }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect((screen.getByRole("button", { name: t.revertAll }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(screen.getByRole("status").textContent).toBe("x 不在清单里");
  });

  it("Diff 行按首字符上色", () => {
    expect(diffLineClass("+++ b/x")).toBe("text-muted");
    expect(diffLineClass("@@ -1 +1 @@")).toBe("text-accent");
    expect(diffLineClass("+a")).toBe("text-success");
    expect(diffLineClass("-a")).toBe("text-danger");
    expect(diffLineClass(" a")).toBe("text-fg/80");
  });
});
