import { beforeEach, describe, expect, it, vi } from "vitest";

const settingsGet = vi.fn<() => Promise<Record<string, unknown>>>();
const settingsSet = vi.fn<(patch: Record<string, unknown>) => Promise<void>>();
vi.mock("@/lib/platform", () => ({
  getPlatform: async () => ({ settingsGet, settingsSet }),
}));

import { initialAppState, useAppStore } from "./app-store";
import { resetSettingsStoreForTesting, useSettingsStore } from "./settings-store";

function deferred() {
  let resolve!: () => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("设置保存", () => {
  beforeEach(() => {
    settingsGet.mockReset();
    settingsSet.mockReset();
    useAppStore.setState(initialAppState);
    resetSettingsStoreForTesting();
  });

  it("较早请求失败时不回滚较晚请求已保存的字段", async () => {
    const a = deferred();
    settingsSet.mockImplementationOnce(() => a.promise).mockResolvedValueOnce(undefined);
    const store = useSettingsStore.getState();
    const first = store.patch({ advancedEnabled: true });
    await store.patch({ agentReplyStyle: "详细" });
    expect(useSettingsStore.getState().saving).toBe(true);
    a.reject(new Error("写入失败"));
    await first;
    const state = useSettingsStore.getState();
    expect(state.agentReplyStyle).toBe("详细");
    expect(state.advancedEnabled).toBe(false);
    expect(state.saving).toBe(false);
    expect(state.error).toBe("写入失败");
  });

  it("同一字段被较晚请求改写后，较早请求失败不恢复旧值", async () => {
    const a = deferred();
    settingsSet.mockImplementationOnce(() => a.promise).mockResolvedValueOnce(undefined);
    const store = useSettingsStore.getState();
    const first = store.patch({ autoCompaction: false });
    await store.patch({ autoCompaction: true });
    a.reject(new Error("x"));
    await first;
    expect(useAppStore.getState().autoCompaction).toBe(true);
  });

  it("单个请求失败时回滚本次修改", async () => {
    settingsSet.mockResolvedValueOnce(undefined);
    expect(await useSettingsStore.getState().patch({ minimizeToTray: true })).toBe(true);
    settingsSet.mockRejectedValueOnce(new Error("x"));
    expect(await useSettingsStore.getState().patch({ minimizeToTray: false })).toBe(false);
    expect(useSettingsStore.getState().minimizeToTray).toBe(true);
  });

  it("读取设置时忽略历史残留的 permissionMode，不覆盖当前选择的权限模式", async () => {
    useAppStore.getState().setPermissionMode("full");
    settingsGet.mockResolvedValueOnce({
      permissionMode: "ask",
      minimizeToTray: true,
    });
    await useSettingsStore.getState().load();
    expect(useAppStore.getState().permissionMode).toBe("full");
    expect(useSettingsStore.getState().minimizeToTray).toBe(true);
  });

  it("读取设置时过滤历史内置示例服务器，只保留用户保存的配置", async () => {
    settingsGet.mockResolvedValueOnce({
      sshServers: [
        {
          id: "teaching",
          name: "教学服务器",
          address: "teaching.example.com",
          port: "22",
          username: "teacher",
          example: true,
        },
        {
          id: "user-1",
          name: " 我的节点 ",
          address: " 10.0.0.8 ",
          port: "2222",
          username: "dev",
        },
      ],
    });
    await useSettingsStore.getState().load();
    expect(useSettingsStore.getState().sshServers).toEqual([
      {
        id: "user-1",
        name: "我的节点",
        address: "10.0.0.8",
        port: "2222",
        username: "dev",
      },
    ]);
  });
});
