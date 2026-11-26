// 右栏“变更”页的数据来源（ADR 0026）：右栏全局唯一，变更清单却属于各个会话标签。
// 当前标签的对话区把自己会话的 primus:changes / primus:change-diff 与发命令的函数登记到这里；
// 切到别的标签时由那个标签接手，标签关闭时清空。右栏只读这里。
import type { ChangeDiffData, ChangesData } from "@primus/protocol";
import { useEffect } from "react";
import { create } from "zustand";
import type { CheckpointCommand } from "@/features/chat/use-chat-session";
import { useSessionsStore } from "@/features/sessions/sessions-store";

export type InspectorTab = "changes" | "preview";

interface ChangesState {
  /** 登记数据的标签；没有时为 undefined */
  owner?: string;
  data?: ChangesData;
  diff?: ChangeDiffData;
  /** Agent 正在运行（撤销按钮不可用） */
  running: boolean;
  /** 发检查点命令；会话未打开时为 undefined */
  run?: (command: CheckpointCommand, arg: string) => Promise<boolean>;
  /** 右栏当前页 */
  tab: InspectorTab;
}

export const useChangesStore = create<ChangesState>()(() => ({ running: false, tab: "preview" }));

export const setInspectorTab = (tab: InspectorTab) => useChangesStore.setState({ tab });

/**
 * 当前标签把本会话的变更数据登记到右栏。`owner` 为标签 ID（独立会话传 "default"）；
 * 不是当前标签时不登记，卸载时只清掉自己登记的
 */
export function useChangesBridge(
  owner: string,
  tabId: string | undefined,
  data: ChangesData | undefined,
  diff: ChangeDiffData | undefined,
  running: boolean,
  run: ((command: CheckpointCommand, arg: string) => Promise<boolean>) | undefined,
): void {
  const activeTabId = useSessionsStore((s) => s.activeTabId);
  const active = tabId === undefined || tabId === activeTabId;
  useEffect(() => {
    if (!active) return;
    useChangesStore.setState({ owner, data, diff, running, run });
  }, [active, owner, data, diff, running, run]);
  useEffect(
    () => () => {
      if (useChangesStore.getState().owner === owner)
        useChangesStore.setState({
          owner: undefined,
          data: undefined,
          diff: undefined,
          running: false,
          run: undefined,
        });
    },
    [owner],
  );
}
