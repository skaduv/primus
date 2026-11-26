"use client";

// 右栏“变更”页（第 15.3 节、ADR 0026）：本会话 Agent 改过的文件，每个文件可看修改、可撤销（恢复到本会话第一次修改之前）；
// 底部“撤销全部修改”= `/primus-restore base`。数据来自 primus-checkpoint 的 primus:changes，经 changes-store 取当前标签的。
import {
  CHANGE_DIFF_COMMAND,
  type ChangedFile,
  type ChangesData,
  RESTORE_BASE,
  RESTORE_COMMAND,
  REVERT_FILE_COMMAND,
} from "@primus/protocol";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { FileIcon, Icon } from "@/components/icons";
import {
  GlassDialog,
  GlassDialogClose,
  GlassDialogContent,
  GlassDialogDescription,
  GlassDialogTitle,
} from "@/components/ui/glass-dialog";
import { Tooltip } from "@/components/ui/tooltip";
import { fill } from "@/features/capabilities/ui";
import { fileIconForName } from "@/features/chat/file-ref";
import { strings } from "@/lib/strings";
import { cn } from "@/lib/utils";
import { useChangesStore } from "./changes-store";

const t = strings.changes;

type RevertTarget = { kind: "file"; path: string; owner: string } | { kind: "all"; owner: string };

const STATUS_CLASS: Record<ChangedFile["status"], string> = {
  added: "text-success",
  modified: "text-warning",
  deleted: "text-danger",
};

/** Diff 的一行按首字符上色 */
export function diffLineClass(line: string): string {
  if (line.startsWith("+++") || line.startsWith("---")) return "text-muted";
  if (line.startsWith("@@")) return "text-accent";
  if (line.startsWith("+")) return "text-success";
  if (line.startsWith("-")) return "text-danger";
  return "text-fg/80";
}

function DiffBlock({ path }: { path: string }) {
  const diff = useChangesStore((s) => (s.diff?.path === path ? s.diff : undefined));
  if (!diff) return <p className="px-2 py-1 text-2xs text-muted">{t.diffLoading}</p>;
  if (diff.binary) return <p className="px-2 py-1 text-2xs text-muted">{t.diffBinary}</p>;
  const lines = diff.diff.replace(/\n$/, "").split("\n");
  return (
    <div className="mx-1 mb-1 overflow-hidden rounded-md border border-border">
      <pre className="max-h-80 overflow-auto px-2 py-1 font-mono text-2xs leading-relaxed">
        {lines.map((line, i) => (
          // Diff 是一次性渲染的只读文本，行号就是行的身份
          // biome-ignore lint/suspicious/noArrayIndexKey: 只读文本的行号
          <div key={i} className={cn("whitespace-pre", diffLineClass(line))}>
            {line || " "}
          </div>
        ))}
      </pre>
      {diff.truncated && <p className="px-2 py-1 text-2xs text-muted">{t.diffTruncated}</p>}
    </div>
  );
}

function FileRow({
  file,
  open,
  onToggle,
  onRevert,
  canRevert,
}: {
  file: ChangedFile;
  open: boolean;
  onToggle: () => void;
  onRevert: () => void;
  canRevert: boolean;
}) {
  const name = file.path.split("/").pop() ?? file.path;
  const dir = file.path.slice(0, file.path.length - name.length).replace(/\/$/, "");
  return (
    <li className="flex flex-col">
      <div className="group flex items-center gap-1 rounded-md px-1 py-0.5 hover:bg-hover">
        <Tooltip content={open ? t.hideDiff : t.showDiff}>
          <button
            type="button"
            onClick={onToggle}
            aria-expanded={open}
            className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md py-0.5 text-left text-xs outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
          >
            <Icon
              name="chevron-right"
              size="xs"
              className={cn("shrink-0 text-muted transition-[rotate]", open && "rotate-90")}
            />
            <FileIcon name={fileIconForName(name)} size="sm" className="shrink-0" />
            <span className={cn("truncate text-fg", file.status === "deleted" && "line-through")}>
              {name}
            </span>
            {dir && <span className="truncate text-2xs text-muted">{dir}</span>}
          </button>
        </Tooltip>
        <span className={cn("shrink-0 text-2xs", STATUS_CLASS[file.status])}>{t[file.status]}</span>
        {file.binary ? (
          <span className="shrink-0 text-2xs text-muted">{t.binary}</span>
        ) : (
          <span className="shrink-0 font-mono text-2xs">
            <span className="text-success">+{file.additions ?? 0}</span>{" "}
            <span className="text-danger">−{file.deletions ?? 0}</span>
          </span>
        )}
        <Tooltip content={canRevert ? t.revert : t.busy} wrap>
          <button
            type="button"
            onClick={onRevert}
            disabled={!canRevert}
            aria-label={`${t.revert} ${file.path}`}
            className="shrink-0 rounded-md p-0.5 text-muted outline-none transition-colors hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-40"
          >
            <Icon name="retry" size="sm" />
          </button>
        </Tooltip>
      </div>
      {open && <DiffBlock path={file.path} />}
    </li>
  );
}

/** 撤销前的确认 */
function ConfirmRevert({
  target,
  count,
  onCancel,
  onConfirm,
}: {
  target: RevertTarget | null;
  count: number;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const all = target?.kind === "all";
  return (
    <GlassDialog open={target !== null} onOpenChange={(o) => !o && onCancel()}>
      <GlassDialogContent>
        <GlassDialogTitle>
          {all
            ? t.revertAllTitle
            : fill(t.revertTitle, { path: target?.kind === "file" ? target.path : "" })}
        </GlassDialogTitle>
        <GlassDialogDescription>
          {all ? fill(t.revertAllDescription, { n: count }) : t.revertDescription}
        </GlassDialogDescription>
        <div className="mt-5 flex justify-end gap-2 text-sm">
          <GlassDialogClose asChild>
            <button type="button" className="rounded-full bg-hover px-4 py-1.5">
              {t.cancel}
            </button>
          </GlassDialogClose>
          <button
            type="button"
            onClick={onConfirm}
            className="rounded-full bg-hover px-4 py-1.5 font-medium text-danger ring-1 ring-danger/40"
          >
            {t.confirm}
          </button>
        </div>
      </GlassDialogContent>
    </GlassDialog>
  );
}

export function ChangesView() {
  const data = useChangesStore((s) => s.data);
  const running = useChangesStore((s) => s.running);
  const run = useChangesStore((s) => s.run);
  const owner = useChangesStore((s) => s.owner);
  const [open, setOpen] = useState<string | null>(null);
  /** 等待确认的撤销目标（带所属会话，避免切换会话后作用到新会话） */
  const [pending, setPending] = useState<RevertTarget | null>(null);
  const requestedRef = useRef<{ owner?: string; data?: ChangesData; path: string } | null>(null);

  // 切换会话（或会话清空）时清掉展开与待确认状态
  useEffect(() => {
    void owner;
    setOpen(null);
    setPending(null);
    requestedRef.current = null;
  }, [owner]);

  const openInList = !!open && !!data?.available && data.files.some((f) => f.path === open);
  // 展开文件或清单更新（使旧 Diff 失效）时请求最新 Diff；同一快照下不重复请求
  useEffect(() => {
    if (!owner || !open || !openInList || !run) return;
    const prev = requestedRef.current;
    if (prev && prev.owner === owner && prev.data === data && prev.path === open) return;
    if (useChangesStore.getState().diff?.path === open) return;
    requestedRef.current = { owner, data, path: open };
    void run(CHANGE_DIFF_COMMAND, open);
  }, [owner, open, openInList, data, run]);

  if (!owner) return <Empty>{t.noSession}</Empty>;
  if (!data) return <Empty>{run ? t.loading : t.noSession}</Empty>;

  const canRevert = !!run && !running;
  const toggle = (path: string) => {
    if (open === path) {
      setOpen(null);
      requestedRef.current = null;
      return;
    }
    requestedRef.current = null;
    setOpen(path);
  };
  const activePending = pending?.owner === owner ? pending : null;
  const confirm = () => {
    const target = activePending;
    setPending(null);
    if (!target || !run) return;
    if (target.kind === "all") void run(RESTORE_COMMAND, RESTORE_BASE);
    else void run(REVERT_FILE_COMMAND, target.path);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      {!data.available ? (
        <Empty icon="alert-circle">{data.message ?? t.empty}</Empty>
      ) : data.files.length === 0 ? (
        <Empty>{t.empty}</Empty>
      ) : (
        <>
          <p className="px-1 text-2xs text-muted">{fill(t.count, { n: data.files.length })}</p>
          <ul className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-auto">
            {data.files.map((f) => (
              <FileRow
                key={f.path}
                file={f}
                open={open === f.path}
                onToggle={() => toggle(f.path)}
                onRevert={() => setPending({ kind: "file", path: f.path, owner })}
                canRevert={canRevert}
              />
            ))}
          </ul>
          {data.truncated && (
            <p className="px-1 text-2xs text-muted">
              {fill(t.truncated, { n: data.files.length })}
            </p>
          )}
          <div className="flex items-center justify-between gap-2 px-1">
            <p className="text-2xs text-muted">{t.limits}</p>
            <Tooltip content={canRevert ? undefined : t.busy} wrap>
              <button
                type="button"
                onClick={() => setPending({ kind: "all", owner })}
                disabled={!canRevert}
                className="shrink-0 rounded-full border border-border px-2.5 py-0.5 text-2xs text-fg outline-none transition-colors hover:bg-hover focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-40"
              >
                {t.revertAll}
              </button>
            </Tooltip>
          </div>
        </>
      )}
      {data.notice && (
        <p
          role="status"
          className={cn(
            "px-1 text-2xs",
            data.notice.type === "error"
              ? "text-danger"
              : data.notice.type === "warning"
                ? "text-warning"
                : "text-muted",
          )}
        >
          {data.notice.message}
        </p>
      )}
      <ConfirmRevert
        target={activePending}
        count={data.files.length}
        onCancel={() => setPending(null)}
        onConfirm={confirm}
      />
    </div>
  );
}

function Empty({
  icon = "diff",
  children,
}: {
  icon?: "diff" | "alert-circle";
  children: ReactNode;
}) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center text-sm text-muted">
      <Icon name={icon} size="lg" />
      <p>{children}</p>
    </div>
  );
}
