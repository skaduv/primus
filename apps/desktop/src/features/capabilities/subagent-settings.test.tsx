import { act, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { setPlatformForTesting } from "@/lib/platform";
import { createMockPlatform } from "@/lib/platform/mock";
import { strings } from "@/lib/strings";
import { SubagentSettings } from "./subagent-settings";

const t = strings.settings.capabilities.subagent;

describe("SubagentSettings", () => {
  it("读取设置；未指定模型时思考强度不可调；保存后显示薄壳返回的值", async () => {
    const platform = createMockPlatform();
    const set = vi.spyOn(platform, "subagentSettingsSet");
    setPlatformForTesting(platform);
    render(<SubagentSettings />);
    const concurrency = await screen.findByRole("combobox", { name: t.concurrency });
    expect(concurrency.textContent).toContain("3 个");
    expect((screen.getByRole("combobox", { name: t.thinking }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    await act(async () => {
      await platform.subagentSettingsSet({
        thinking: "high",
        maxConcurrency: 9,
        timeoutMinutes: 45,
        maxTurns: 50,
      });
    });
    expect(set).toHaveBeenCalled();
    expect((await platform.subagentSettingsGet()).maxConcurrency).toBe(3);
    // 文件里的非档位值也能显示
    const { unmount } = render(<SubagentSettings />);
    await waitFor(() =>
      expect(screen.getAllByRole("combobox", { name: t.timeout }).at(-1)?.textContent).toContain(
        "45 分钟",
      ),
    );
    unmount();
  });
});
