import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { setPlatformForTesting } from "@/lib/platform";
import { createMockPlatform } from "@/lib/platform/mock";
import { strings } from "@/lib/strings";
import { describeSpec, needsFullAck, ScheduleSettings } from "./schedule-settings";

const t = strings.schedules;

describe("设置 · 定时任务", () => {
  it("新建完全访问的任务要勾选确认；保存后出现在列表，立即运行后能看到运行记录", async () => {
    const platform = createMockPlatform();
    setPlatformForTesting(platform);
    render(<ScheduleSettings />);
    expect(await screen.findByText(t.empty)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: new RegExp(t.create) }));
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
    const [item] = await platform.scheduleList();
    expect(item?.task).toMatchObject({
      name: "日报",
      permissionMode: "full",
      schedule: { kind: "daily", time: "09:00", weekdays: [] },
    });

    fireEvent.click(screen.getByRole("button", { name: t.runNow }));
    fireEvent.click(screen.getByRole("button", { name: t.history }));
    await waitFor(() => expect(screen.getByText(t.states.done)).toBeTruthy());

    // 删除要点两次
    fireEvent.click(screen.getByRole("button", { name: t.delete }));
    fireEvent.click(screen.getByRole("button", { name: t.confirmDelete }));
    expect(await screen.findByText(t.empty)).toBeTruthy();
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
