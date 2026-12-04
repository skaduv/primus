import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { setPlatformForTesting } from "@/lib/platform";
import { createMockPlatform } from "@/lib/platform/mock";
import { strings } from "@/lib/strings";
import { describeSpec, needsFullAck, ScheduleSettings } from "./schedule-settings";

const t = strings.schedules;

describe("设置 · 定时任务", () => {
  it("空态居中展示新建且无冗余提示，新建完全访问任务需勾选确认，有任务后通知页头显示新建按钮", async () => {
    const platform = createMockPlatform();
    setPlatformForTesting(platform);
    const onHeaderCreateVisibleChange = vi.fn();
    render(<ScheduleSettings onHeaderCreateVisibleChange={onHeaderCreateVisibleChange} />);

    const emptyCreate = await screen.findByRole("button", { name: t.create });
    expect(screen.queryByText(/应用须在运行/)).toBeNull();
    expect(screen.queryByText(/还没有定时任务/)).toBeNull();
    expect(onHeaderCreateVisibleChange).toHaveBeenLastCalledWith(false);

    fireEvent.click(emptyCreate);
    expect(screen.queryByText(/完全访问：到点后无人值守/)).toBeNull();
    fireEvent.change(screen.getByLabelText(t.form.name), { target: { value: "日报" } });
    fireEvent.change(screen.getByLabelText(t.form.prompt), {
      target: { value: "总结昨天的提交" },
    });
    const save = screen.getByRole("button", { name: t.form.save }) as HTMLButtonElement;
    // 默认完全访问：没勾选“我了解”不能保存
    expect(save.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText(t.form.fullAck));
    expect(save.disabled).toBe(false);
    // 勾选后又改了要做的事：要重新勾选
    fireEvent.change(screen.getByLabelText(t.form.prompt), { target: { value: "总结提交" } });
    expect(save.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText(t.form.fullAck));
    fireEvent.click(save);

    expect(await screen.findByText("日报")).toBeTruthy();
    await waitFor(() => expect(onHeaderCreateVisibleChange).toHaveBeenLastCalledWith(true));
    // 由宿主负责页头右上角新建按钮时，正文不重复渲染新建按钮
    expect(screen.queryByRole("button", { name: t.create })).toBeNull();
    const [item] = await platform.scheduleList();
    expect(item?.task).toMatchObject({
      name: "日报",
      permissionMode: "full",
      schedule: { kind: "daily", time: "09:00", weekdays: [] },
    });

    fireEvent.click(screen.getByRole("button", { name: t.runNow }));
    fireEvent.click(screen.getByRole("button", { name: t.history }));
    await waitFor(() => expect(screen.getByText(t.states.done)).toBeTruthy());

    // 删除要点两次；删空后恢复居中新建按钮并隐藏页头按钮
    fireEvent.click(screen.getByRole("button", { name: t.delete }));
    fireEvent.click(screen.getByRole("button", { name: t.confirmDelete }));
    expect(await screen.findByRole("button", { name: t.create })).toBeTruthy();
    await waitFor(() => expect(onHeaderCreateVisibleChange).toHaveBeenLastCalledWith(false));
  });

  it("只改名字不需要再次确认；改成完全访问或改提示词要确认", () => {
    const base = {
      name: "a",
      prompt: "p",
      workspace: "",
      kind: "daily" as const,
      time: "09:00",
      weekdays: [],
      minutes: 60,
      at: "",
      permissionMode: "full" as const,
      model: "",
      enabled: true,
    };
    expect(needsFullAck(base)).toBe(true);
    const original = { permissionMode: "full" as const, prompt: "p", workspace: "" };
    expect(needsFullAck({ ...base, original, name: "b" })).toBe(false);
    expect(needsFullAck({ ...base, original, prompt: "q" })).toBe(true);
    expect(needsFullAck({ ...base, original: { ...original, permissionMode: "edit" } })).toBe(true);
    expect(needsFullAck({ ...base, permissionMode: "edit" })).toBe(false);
  });

  it("计划的描述", () => {
    expect(describeSpec({ kind: "daily", time: "09:00", weekdays: [] })).toBe("每天 09:00");
    expect(describeSpec({ kind: "daily", time: "09:00", weekdays: [1, 5] })).toBe(
      "每周一、五 09:00",
    );
    expect(describeSpec({ kind: "interval", minutes: 30 })).toBe("每 30 分钟");
  });
});
