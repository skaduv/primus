import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setPlatformForTesting } from "@/lib/platform";
import { createMockPlatform } from "@/lib/platform/mock";
import type { WorkspaceInfo } from "@/lib/platform/types";
import { strings } from "@/lib/strings";
import { WorkspacePicker } from "./composer-menus";

const t = strings.chat;
const ws = (name: string): WorkspaceInfo => ({
  path: `C:\\Users\\mock\\${name}`,
  name,
  trusted: true,
  needsTrust: false,
});
const A = ws("tihu");
const B = ws("xunjian");

function setup(current: WorkspaceInfo | null = null) {
  const base = createMockPlatform();
  const workspaceRemove = vi.fn(async (_path: string) => {});
  const workspaceOpen = vi.fn(async (path: string) => (path === A.path ? A : B));
  setPlatformForTesting({
    ...base,
    workspaceList: async () => [A, B],
    workspaceRemove,
    workspaceOpen,
  });
  const onPicked = vi.fn();
  render(
    <WorkspacePicker current={current} onPicked={onPicked}>
      <button type="button">工作区</button>
    </WorkspacePicker>,
  );
  fireEvent.keyDown(screen.getByRole("button", { name: "工作区" }), { key: "Enter" });
  return { workspaceRemove, workspaceOpen, onPicked };
}

const removeButton = (name: string) =>
  screen.queryByRole("button", { name: `${t.removeWorkspace}：${name}` });

describe("工作区选择器", () => {
  afterEach(() => setPlatformForTesting(undefined));

  it("点 × 只从列表移除该工作区，不选中它", async () => {
    const { workspaceRemove, workspaceOpen, onPicked } = setup();
    await screen.findByRole("menuitem", { name: /tihu/ });

    fireEvent.click(removeButton("tihu") as HTMLElement);

    await waitFor(() => expect(screen.queryByRole("menuitem", { name: /tihu/ })).toBeNull());
    expect(workspaceRemove).toHaveBeenCalledWith(A.path);
    expect(workspaceOpen).not.toHaveBeenCalled();
    expect(onPicked).not.toHaveBeenCalled();
    expect(screen.getByRole("menuitem", { name: /xunjian/ })).toBeTruthy();
  });

  it("当前工作区不显示 ×，按 Delete 也不移除", async () => {
    const { workspaceRemove } = setup(A);
    const row = await screen.findByRole("menuitem", { name: /tihu/ });
    expect(removeButton("tihu")).toBeNull();
    expect(removeButton("xunjian")).toBeTruthy();

    fireEvent.keyDown(row, { key: "Delete" });
    expect(workspaceRemove).not.toHaveBeenCalled();
  });

  it("高亮行按 Delete 移除", async () => {
    const { workspaceRemove } = setup();
    const row = await screen.findByRole("menuitem", { name: /xunjian/ });
    fireEvent.keyDown(row, { key: "Delete" });
    await waitFor(() => expect(workspaceRemove).toHaveBeenCalledWith(B.path));
  });

  it("打开请求在途时不能移除同一工作区", async () => {
    const base = createMockPlatform();
    const workspaceRemove = vi.fn(async (_path: string) => {});
    setPlatformForTesting({
      ...base,
      workspaceList: async () => [A, B],
      workspaceRemove,
      workspaceOpen: () => new Promise<WorkspaceInfo>(() => {}),
    });
    render(
      <WorkspacePicker current={null} onPicked={() => {}}>
        <button type="button">工作区</button>
      </WorkspacePicker>,
    );
    const trigger = screen.getByRole("button", { name: "工作区" });
    fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: /xunjian/ }));
    await waitFor(() => expect(screen.queryByRole("menuitem", { name: /xunjian/ })).toBeNull());

    fireEvent.keyDown(trigger, { key: "Enter" });
    await screen.findByRole("menuitem", { name: /xunjian/ });
    fireEvent.click(removeButton("xunjian") as HTMLElement);
    fireEvent.click(removeButton("tihu") as HTMLElement);
    await waitFor(() => expect(workspaceRemove).toHaveBeenCalledWith(A.path));
    expect(workspaceRemove).not.toHaveBeenCalledWith(B.path);
  });

  it("移除失败时提示原因并保留该行", async () => {
    const base = createMockPlatform();
    setPlatformForTesting({
      ...base,
      workspaceList: async () => [A, B],
      workspaceRemove: async () => {
        throw new Error("拒绝访问");
      },
    });
    render(
      <WorkspacePicker current={null} onPicked={() => {}}>
        <button type="button">工作区</button>
      </WorkspacePicker>,
    );
    fireEvent.keyDown(screen.getByRole("button", { name: "工作区" }), { key: "Enter" });
    await screen.findByRole("menuitem", { name: /tihu/ });

    fireEvent.click(removeButton("tihu") as HTMLElement);

    expect((await screen.findByRole("alert")).textContent).toContain("拒绝访问");
    expect(screen.getByRole("menuitem", { name: /tihu/ })).toBeTruthy();
  });
});
