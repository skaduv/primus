import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { strings } from "@/lib/strings";
import { ApprovalCard } from "./approval-card";

const t = strings.chat.approval;

describe("ApprovalCard", () => {
  it("子 Agent 转来的确认显示来源标签，标题去掉前缀", () => {
    const onRespond = vi.fn();
    render(
      <ApprovalCard
        request={{
          type: "extension_ui_request",
          id: "q1",
          method: "select",
          title: "子 Agent · 改配置：写入文件 /w/a.ts",
          options: ["允许", "本子任务内始终允许", "拒绝"],
        }}
        onRespond={onRespond}
      />,
    );
    expect(screen.getByText(`${t.subagentSource}改配置`)).toBeTruthy();
    expect(screen.getByText("写入文件 /w/a.ts")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "拒绝" }));
    expect(onRespond).toHaveBeenCalledWith({
      type: "extension_ui_response",
      id: "q1",
      value: "拒绝",
    });
  });

  it("主会话的确认没有来源标签", () => {
    render(
      <ApprovalCard
        request={{
          type: "extension_ui_request",
          id: "q2",
          method: "confirm",
          title: "运行命令：ls",
          message: "",
        }}
        onRespond={vi.fn()}
      />,
    );
    expect(screen.queryByText(new RegExp(t.subagentSource))).toBeNull();
    expect(screen.getByText("运行命令：ls")).toBeTruthy();
  });
});
