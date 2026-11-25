import type { SubagentDetails } from "@primus/protocol";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { strings } from "@/lib/strings";
import { LipSubagents } from "./composer-lip";
import {
  asSubagentDetails,
  SubagentCard,
  SubagentGroup,
  statusOf,
  transcriptItems,
} from "./subagent-card";

const t = strings.chat.work.subagent;

const platform = { subagentTranscript: vi.fn(), gitBranch: vi.fn() };
vi.mock("@/lib/platform", () => ({ getPlatform: async () => platform }));

const TRANSCRIPT = "C:\\data\\users\\S-1\\artifacts\\subagents\\s\\c1.jsonl";

const details = (over: Partial<SubagentDetails> = {}): SubagentDetails => ({
  v: 1,
  id: "c1",
  name: "查调用点",
  task: "找出所有调用 loadConfig 的地方",
  status: "done",
  tools: ["read", "grep", "find", "ls"],
  model: "gw/m1",
  steps: [
    { tool: "grep", summary: "loadConfig  src" },
    { tool: "read", summary: "C:\\proj\\src\\app.ts" },
  ],
  stepCount: 5,
  usage: { input: 1200, output: 300, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 3 },
  transcript: TRANSCRIPT,
  startedAt: 1000,
  endedAt: 43_000,
  ...over,
});

const call = {
  id: "c1",
  name: "subagent",
  arguments: { task: "找出所有调用 loadConfig 的地方", name: "查调用点" },
};

beforeEach(() => {
  platform.subagentTranscript.mockReset();
});

describe("SubagentCard", () => {
  it("完成：一行显示名称、状态与用时，展开看任务、过程、用量", () => {
    render(<SubagentCard call={call} info={{ status: "done", content: [], details: details() }} />);
    const button = screen.getByRole("button", { name: /查调用点/ });
    expect(button.textContent).toContain(t.status.done);
    expect(button.textContent).toContain("42s");
    fireEvent.click(button);
    expect(screen.getByText("找出所有调用 loadConfig 的地方")).toBeTruthy();
    expect(screen.getByText("loadConfig src")).toBeTruthy();
    // 5 次调用只保留了最近 2 条
    expect(screen.getByText(t.moreSteps.replace("{n}", "3"))).toBeTruthy();
    expect(screen.getByText(t.tools.replace("{n}", "5"))).toBeTruthy();
  });

  it("运行中：显示当前工具", () => {
    render(
      <SubagentCard
        call={call}
        info={{
          status: "running",
          content: [],
          details: details({
            status: "running",
            endedAt: undefined,
            steps: [{ tool: "read", summary: "a.ts", running: true }],
          }),
        }}
      />,
    );
    const button = screen.getByRole("button", { name: /查调用点/ });
    expect(button.textContent).toContain(t.status.running);
    expect(button.textContent).toContain("read a.ts");
  });

  it("失败：显示原因", () => {
    render(
      <SubagentCard
        call={call}
        info={{
          status: "error",
          content: [],
          details: details({ status: "failed", error: "429 限流" }),
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /查调用点/ }));
    expect(screen.getByText("429 限流")).toBeTruthy();
  });

  it("没有 details 时按参数与运行状态显示", () => {
    render(<SubagentCard call={call} info={{ status: "running", content: [] }} />);
    expect(screen.getByRole("button", { name: /查调用点/ }).textContent).toContain(
      t.status.running,
    );
  });

  it("查看完整过程：经平台读取子会话并只读显示", async () => {
    platform.subagentTranscript.mockResolvedValue({
      truncated: true,
      entries: [
        { type: "session", id: "x" },
        {
          type: "message",
          message: { role: "user", content: [{ type: "text", text: "任务说明" }] },
        },
        {
          type: "message",
          message: {
            role: "assistant",
            content: [{ type: "toolCall", id: "t1", name: "grep", arguments: { pattern: "foo" } }],
          },
        },
        {
          type: "message",
          message: {
            role: "toolResult",
            toolCallId: "t1",
            content: [{ type: "text", text: "a.ts:1" }],
            isError: false,
          },
        },
      ],
    });
    render(<SubagentCard call={call} info={{ status: "done", content: [], details: details() }} />);
    fireEvent.click(screen.getByRole("button", { name: /查调用点/ }));
    fireEvent.click(screen.getByRole("button", { name: t.transcript }));
    await waitFor(() => expect(screen.getByText("任务说明")).toBeTruthy());
    expect(platform.subagentTranscript).toHaveBeenCalledWith(TRANSCRIPT);
    expect(screen.getByText("foo")).toBeTruthy();
    expect(screen.getByText("a.ts:1")).toBeTruthy();
    expect(screen.getByText(t.truncated)).toBeTruthy();
  });

  it("读取失败时显示错误", async () => {
    platform.subagentTranscript.mockRejectedValue(new Error("子 Agent 的过程记录已不存在"));
    render(<SubagentCard call={call} info={{ status: "done", content: [], details: details() }} />);
    fireEvent.click(screen.getByRole("button", { name: /查调用点/ }));
    fireEvent.click(screen.getByRole("button", { name: t.transcript }));
    await waitFor(() => expect(screen.getByText("子 Agent 的过程记录已不存在")).toBeTruthy());
  });
});

describe("SubagentGroup", () => {
  it("多个时显示“n 个子 Agent”", () => {
    const calls = [call, { ...call, id: "c2", arguments: { task: "第二个任务" } }];
    render(<SubagentGroup calls={calls} infoOf={() => ({ status: "running", content: [] })} />);
    expect(screen.getByText(t.group.replace("{n}", "2"))).toBeTruthy();
    expect(screen.getByRole("button", { name: /第二个任务/ })).toBeTruthy();
  });
});

describe("工具函数", () => {
  it("asSubagentDetails 只认版本 1", () => {
    expect(asSubagentDetails({ v: 2, status: "done" })).toBeUndefined();
    expect(asSubagentDetails(null)).toBeUndefined();
    expect(asSubagentDetails(details())?.name).toBe("查调用点");
  });
  it("statusOf：结果已定稿但 details 停在运行中时按结果判断", () => {
    expect(statusOf({ status: "done", content: [] }, details({ status: "running" }))).toBe("done");
    expect(statusOf({ status: "error", content: [] }, details({ status: "queued" }))).toBe(
      "failed",
    );
    expect(statusOf({ status: "running", content: [] }, details({ status: "queued" }))).toBe(
      "queued",
    );
    expect(statusOf({ status: "error", content: [] })).toBe("failed");
  });
  it("transcriptItems 只取消息条目，工具结果保留全文（显示时再折叠）", () => {
    const items = transcriptItems([
      { type: "model_change" },
      {
        type: "message",
        message: {
          role: "toolResult",
          content: [{ type: "text", text: "x".repeat(3000) }],
          isError: true,
        },
      },
      null,
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]?.text.length).toBe(3000);
    expect(items[0]?.isError).toBe(true);
  });
});

describe("唇条上的子 Agent", () => {
  it("显示运行与排队数，没有时不显示", () => {
    const { container, rerender } = render(<LipSubagents active={[]} />);
    expect(container.textContent).toBe("");
    rerender(
      <LipSubagents
        active={[
          { id: "a", name: "查调用点", status: "running", currentTool: "grep" },
          { id: "b", name: "看文档", status: "queued" },
        ]}
      />,
    );
    expect(container.textContent).toContain(t.lipRunning.replace("{n}", "1"));
    expect(container.textContent).toContain(t.lipQueued.replace("{n}", "1"));
  });
});
