"use client";

// 输入框上沿后面的“唇条”：一条灰色小舌，显示当前 Git 分支与工作区（工作区选择从底栏移到这里，功能不变）。
// 不是 Git 仓库时不显示分支；会话开始后工作区锁定，只显示名称。
// 计划进度在唇条正中（agent-progress.tsx 的 LipProgress），悬停时向上弹出全部步骤。
// 右侧是本会话正在运行 / 排队的子 Agent 数（primus:subagents，ADR 0025），悬停列出名称与当前工具。
import type { SubagentsData } from "@primus/protocol";
import { type ReactNode, useEffect, useState } from "react";
import { Icon } from "@/components/icons";
import { Tooltip } from "@/components/ui/tooltip";
import { getPlatform } from "@/lib/platform";
import type { GitBranch as Branch, WorkspaceInfo } from "@/lib/platform/types";
import { strings } from "@/lib/strings";
import { WorkspacePicker } from "./composer-menus";

const t = strings.chat;

/** 工作区所在仓库的当前分支；路径变化时重新读取，迟到的旧结果丢弃 */
function useGitBranch(path: string | null): Branch | null {
  const [branch, setBranch] = useState<{ path: string; value: Branch | null } | null>(null);
  useEffect(() => {
    if (!path) return;
    let cancelled = false;
    getPlatform()
      .then((p) => p.gitBranch(path))
      .then((value) => !cancelled && setBranch({ path, value }))
      .catch(() => !cancelled && setBranch({ path, value: null }));
    return () => {
      cancelled = true;
    };
  }, [path]);
  return path && branch?.path === path ? branch.value : null;
}

const fill = (template: string, values: Record<string, string | number>) =>
  template.replace(/\{(\w+)\}/g, (all, k: string) => (k in values ? String(values[k]) : all));

/** 运行中 / 排队的子 Agent 数的文字（唇条与读屏播报共用） */
function subagentsLabel(active: SubagentsData["active"]): string {
  const ts = strings.chat.work.subagent;
  const running = active.filter((a) => a.status === "running").length;
  const queued = active.length - running;
  return [
    running > 0 ? fill(ts.lipRunning, { n: running }) : "",
    queued > 0 ? fill(ts.lipQueued, { n: queued }) : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

/**
 * 子 Agent 数量的读屏播报（礼貌）：始终挂载，唇条隐藏时也在；数量或排队状态变化时播报，
 * 全部结束时播报一次“已全部结束”。不放每秒变化的计时。
 */
export function SubagentsAnnouncer({ active }: { active: SubagentsData["active"] }) {
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    if (active.length > 0) setSeen(true);
  }, [active.length]);
  const text =
    active.length > 0 ? subagentsLabel(active) : seen ? strings.chat.work.subagent.lipIdle : "";
  return (
    <span role="status" aria-live="polite" className="sr-only">
      {text}
    </span>
  );
}

/** 唇条右侧：运行中 / 排队的子 Agent 数，悬停列出每个的名称与当前工具 */
export function LipSubagents({ active }: { active: SubagentsData["active"] }) {
  if (active.length === 0) return null;
  const ts = strings.chat.work.subagent;
  const running = active.filter((a) => a.status === "running").length;
  const label = subagentsLabel(active);
  const detail = active
    .map((a) => `${a.name}：${ts.status[a.status]}${a.currentTool ? `（${a.currentTool}）` : ""}`)
    .join("\n");
  return (
    <Tooltip content={detail}>
      <span className="lip-item-in flex min-w-0 items-center gap-1.5">
        <Icon name="layers" size="sm" />
        <span className={running > 0 ? "truncate text-pulse" : "truncate"}>{label}</span>
      </span>
    </Tooltip>
  );
}

export function ComposerLip({
  workspace,
  locked,
  onPicked,
  onClear,
  onError,
  progress,
  subagents = [],
}: {
  /** 正中的计划进度（没有待办时为空） */
  progress?: ReactNode;
  /** 本会话正在运行 / 排队的子 Agent（primus:subagents） */
  subagents?: SubagentsData["active"];
  workspace: WorkspaceInfo | null;
  /** 会话已开始：工作区不能再切换 */
  locked: boolean;
  onPicked: (ws: WorkspaceInfo) => void;
  onClear: () => void;
  onError: (message: string | null) => void;
}) {
  const branch = useGitBranch(workspace?.path ?? null);
  // 不能选工作区（未授权或已锁定且没有工作区）时只在有计划进度时显示
  const showWorkspace = !(!workspace && locked);
  if (!showWorkspace && !progress && subagents.length === 0) return null;
  const item = "lip-item-in flex min-w-0 items-center gap-1.5";
  return (
    <div className="composer-lip relative mx-3.5 -mb-3 grid h-11 grid-cols-[minmax(0,1fr)_minmax(0,auto)_minmax(0,1fr)] items-center gap-4 rounded-t-2xl bg-lip px-3.5 pb-3 text-xs text-muted shadow-[inset_0_0_0_1px_var(--color-border)]">
      <div className="flex min-w-0 items-center gap-4">
        {showWorkspace && branch && (
          <Tooltip
            key={`${workspace?.path}:${branch.name}`}
            content={`${t.lip.branch}：${branch.name}${branch.detached ? `（${t.lip.detached}）` : ""}`}
          >
            <span className={item}>
              <Icon name="git-branch" size="sm" />
              <span className="max-w-40 truncate">{branch.name}</span>
            </span>
          </Tooltip>
        )}
        {!showWorkspace ? null : !workspace ? (
          <WorkspacePicker current={null} onPicked={onPicked} onError={onError}>
            <button
              type="button"
              className="flex items-center gap-1.5 font-medium text-control-fg outline-none transition-colors hover:text-fg focus-visible:text-fg data-[state=open]:text-fg"
            >
              <Icon name="folder-open" size="sm" />
              <span>{t.chooseFolder}</span>
            </button>
          </WorkspacePicker>
        ) : locked ? (
          // 会话已绑定到开始时的工作区，之后不能切换，避免界面与 Core 实际工作区不一致
          <Tooltip content={`${t.currentWorkspace}：${workspace.path}\n${t.workspaceLocked}`}>
            <span className={item}>
              <Icon name="folder" size="sm" />
              <span className="max-w-48 truncate">{workspace.name}</span>
            </span>
          </Tooltip>
        ) : (
          // 悬停（或键盘聚焦）时文件夹图标换成关闭按钮，取消已选的工作区。
          // 关闭按钮是触发器的兄弟元素、叠在图标位置上（按钮里不能嵌套按钮），点它不会打开菜单
          <span key={workspace.path} className={`${item} group/ws relative`}>
            <WorkspacePicker current={workspace} onPicked={onPicked} onError={onError}>
              <Tooltip content={`${t.currentWorkspace}：${workspace.path}`}>
                <button
                  type="button"
                  className="flex min-w-0 items-center gap-1.5 outline-none transition-colors hover:text-fg focus-visible:text-fg data-[state=open]:text-fg"
                >
                  <Icon
                    name="folder"
                    size="sm"
                    className="transition-opacity group-focus-within/ws:opacity-0 group-hover/ws:opacity-0"
                  />
                  <span className="max-w-48 truncate">{workspace.name}</span>
                </button>
              </Tooltip>
            </WorkspacePicker>
            <Tooltip content={t.clearWorkspace}>
              <button
                type="button"
                aria-label={`${t.clearWorkspace} ${workspace.name}`}
                onClick={onClear}
                className="absolute -left-[3px] top-1/2 grid size-[19px] -translate-y-1/2 place-items-center rounded-full opacity-0 outline-none transition-opacity hover:bg-hover hover:text-fg focus-visible:opacity-100 group-focus-within/ws:opacity-100 group-hover/ws:opacity-100"
              >
                <Icon name="x" size="xs" />
              </button>
            </Tooltip>
          </span>
        )}
      </div>
      {/* 计划进度在唇条正中 */}
      <div className="flex min-w-0 justify-center">{progress}</div>
      <div className="flex min-w-0 justify-end">
        <LipSubagents active={subagents} />
      </div>
    </div>
  );
}
