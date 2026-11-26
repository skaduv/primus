import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setPlatformForTesting } from "@/lib/platform";
import { createMockPlatform } from "@/lib/platform/mock";
import { strings } from "@/lib/strings";
import { SubagentSettings } from "./subagent-settings";

const t = strings.settings.capabilities.subagent;

function pickOption(name: string, option: string) {
  const trigger = screen.getByRole("combobox", { name });
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole("option", { name: option }));
  return trigger;
}

describe("SubagentSettings", () => {
  afterEach(() => {
    setPlatformForTesting(undefined);
  });

  it("通过界面选择器保存模型、最高思考档位与并发，切回默认模型清除 model，失败时回滚", async () => {
    const platform = createMockPlatform();
    const models = (await platform.modelsGet()).models;
    const firstModel = models[0];
    if (!firstModel) throw new Error("mock 平台缺少模型");
    const set = vi.spyOn(platform, "subagentSettingsSet");
    setPlatformForTesting(platform);

    render(<SubagentSettings />);
    const concurrency = await screen.findByRole("combobox", { name: t.concurrency });
    expect(concurrency.textContent).toContain("3 个");
    expect((screen.getByRole("combobox", { name: t.thinking }) as HTMLButtonElement).disabled).toBe(
      true,
    );

    // 选择模型后，思考强度变为可调并可选择 max（最高）
    pickOption(t.model, firstModel.name || firstModel.key);
    await waitFor(() =>
      expect(set).toHaveBeenLastCalledWith(expect.objectContaining({ model: firstModel.key })),
    );
    await waitFor(() =>
      expect(
        (screen.getByRole("combobox", { name: t.thinking }) as HTMLButtonElement).disabled,
      ).toBe(false),
    );

    pickOption(t.thinking, t.thinkingLevels.max);
    await waitFor(() =>
      expect(set).toHaveBeenLastCalledWith(
        expect.objectContaining({ model: firstModel.key, thinking: "max" }),
      ),
    );
    expect(screen.getByRole("combobox", { name: t.thinking }).textContent).toContain(
      t.thinkingLevels.max,
    );

    // 切回“与当前会话相同”时，发送的设置不再包含 model
    pickOption(t.model, t.sameAsSession);
    await waitFor(() => {
      const last = set.mock.calls.at(-1)?.[0];
      expect(last).toBeDefined();
      expect(last?.model).toBeUndefined();
    });
    expect((screen.getByRole("combobox", { name: t.thinking }) as HTMLButtonElement).disabled).toBe(
      true,
    );

    // 薄壳返回夹取后的值时界面展示返回值；保存失败时回滚为旧值并显示错误
    set.mockResolvedValueOnce({
      thinking: "max",
      maxConcurrency: 2,
      timeoutMinutes: 45,
      maxTurns: 50,
    });
    pickOption(t.concurrency, "1 个");
    await waitFor(() => {
      expect(screen.getByRole("combobox", { name: t.concurrency }).textContent).toContain("2 个");
      expect(screen.getByRole("combobox", { name: t.timeout }).textContent).toContain("45 分钟");
    });

    set.mockRejectedValueOnce(new Error("写入失败"));
    pickOption(t.concurrency, "1 个");
    await waitFor(() => {
      expect(screen.getByText("写入失败")).toBeTruthy();
      expect(screen.getByRole("combobox", { name: t.concurrency }).textContent).toContain("2 个");
    });
  });

  it("读取 thinking=max 与非档位时长配置时能正确展示", async () => {
    const platform = createMockPlatform();
    await platform.subagentSettingsSet({
      thinking: "max",
      maxConcurrency: 2,
      timeoutMinutes: 45,
      maxTurns: 50,
    });
    setPlatformForTesting(platform);
    render(<SubagentSettings />);
    await waitFor(() => {
      expect(screen.getByRole("combobox", { name: t.thinking }).textContent).toContain(
        t.thinkingLevels.max,
      );
      expect(screen.getByRole("combobox", { name: t.timeout }).textContent).toContain("45 分钟");
    });
  });
});
