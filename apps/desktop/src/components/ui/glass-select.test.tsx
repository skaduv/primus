import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { SettingsSelect } from "@/features/settings/settings-section";

describe("液态玻璃下拉框（SettingsSelect / GlassSelect）", () => {
  const options = [
    { value: "a", label: "推荐" },
    { value: "b", label: "最新上架" },
    { value: "c", label: "不可用", disabled: true },
  ] as const;

  it("显示当前值，展开 listbox 后可选择选项并忽略禁用项", () => {
    const onValueChange = vi.fn();
    render(
      <SettingsSelect
        aria-label="排序"
        value="a"
        onValueChange={onValueChange}
        options={options}
      />,
    );

    const trigger = screen.getByRole("combobox", { name: "排序" });
    expect(trigger.textContent).toContain("推荐");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    const listbox = screen.getByRole("listbox");
    expect(listbox).toBeTruthy();

    const disabledOption = screen.getByRole("option", { name: "不可用" });
    expect(disabledOption.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(disabledOption);
    expect(onValueChange).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("option", { name: "最新上架" }));
    expect(onValueChange).toHaveBeenCalledWith("b");
  });

  it("支持通过 <label htmlFor> 关联触发器", () => {
    render(
      <div>
        <label htmlFor="proto-select">协议</label>
        <SettingsSelect
          id="proto-select"
          size="lg"
          value="a"
          onValueChange={() => {}}
          options={options}
        />
      </div>,
    );
    expect(screen.getByLabelText("协议").getAttribute("role")).toBe("combobox");
  });
});
