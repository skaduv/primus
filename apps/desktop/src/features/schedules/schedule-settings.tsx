"use client";

// 设置 → 定时任务（ADR 0030）：列出任务（下次运行、上次结果、启用开关、立即运行 / 停止），新建与编辑，查看运行记录。
// 计时与执行在薄壳，这里只读写任务；任务或运行变化时薄壳经 scheduleWatch 通知刷新。

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "@/components/icons";
import { Switch } from "@/components/ui/switch";
import { Tooltip } from "@/components/ui/tooltip";
import { useSessionsStore } from "@/features/sessions/sessions-store";
import {
  getPlatform,
  type ScheduleInput,
  type ScheduleItem,
  type SchedulePermission,
  type ScheduleRun,
  type ScheduleSpec,
  type WorkspaceInfo,
} from "@/lib/platform";
import { strings } from "@/lib/strings";
import { cn } from "@/lib/utils";
import {
  Row,
  Section,
  SettingsAlert,
  SettingsSelect,
  StatusPill,
  settingsButtonClass,
  settingsDangerButtonClass,
  settingsInputClass,
  settingsPrimaryButtonClass,
} from "../settings/settings-section";

const t = strings.schedules;
const f = t.form;

/** 计划的中文描述 */
export function describeSpec(spec: ScheduleSpec): string {
  switch (spec.kind) {
    case "once":
      return `${f.kinds.once} ${formatTime(spec.at)}`;
    case "daily":
      return spec.weekdays.length === 0
        ? `${f.kinds.daily} ${spec.time}`
        : `每周${spec.weekdays.map((d) => f.weekdayNames[d - 1]).join("、")} ${spec.time}`;
    case "interval":
      return `每 ${spec.minutes} 分钟`;
  }
}

/** 本地时间 `MM-DD HH:mm` */
export function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 工作区选项里“闲聊目录”的值：Radix Select 不接受空字符串，草稿里仍存 "" */
const CHAT_DIR = "__chat_dir__";

/** `<input type="datetime-local">` 的值（本地时间） */
function toLocalInput(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

interface Draft {
  id?: string;
  name: string;
  prompt: string;
  workspace: string;
  kind: ScheduleSpec["kind"];
  time: string;
  weekdays: number[];
  minutes: number;
  at: string;
  permissionMode: SchedulePermission;
  model: string;
  enabled: boolean;
  /** 打开编辑时的权限与内容：完全访问只有在新建、改成完全访问或改了内容时才要再次确认 */
  original?: {
    permissionMode: SchedulePermission;
    prompt: string;
    workspace: string;
    /** 单次任务原来的完整时刻（含秒）：没改时间时原样保存，不截到整分钟 */
    at?: string;
  };
}

function emptyDraft(workspace: string): Draft {
  const later = new Date(Date.now() + 60 * 60 * 1000);
  later.setSeconds(0, 0);
  return {
    name: "",
    prompt: "",
    workspace,
    kind: "daily",
    time: "09:00",
    weekdays: [],
    minutes: 60,
    at: toLocalInput(later.toISOString()),
    permissionMode: "full",
    model: "",
    enabled: true,
  };
}

function draftOf(item: ScheduleItem): Draft {
  const { task } = item;
  const s = task.schedule;
  return {
    ...emptyDraft(task.workspace),
    id: task.id,
    name: task.name,
    prompt: task.prompt,
    kind: s.kind,
    ...(s.kind === "daily" ? { time: s.time, weekdays: s.weekdays } : {}),
    ...(s.kind === "interval" ? { minutes: s.minutes } : {}),
    ...(s.kind === "once" ? { at: toLocalInput(s.at) } : {}),
    permissionMode: task.permissionMode,
    model: task.model,
    enabled: task.enabled,
    original: {
      permissionMode: task.permissionMode,
      prompt: task.prompt,
      workspace: task.workspace,
      ...(s.kind === "once" ? { at: s.at } : {}),
    },
  };
}

function specOf(d: Draft): ScheduleSpec {
  if (d.kind === "daily") return { kind: "daily", time: d.time, weekdays: d.weekdays };
  if (d.kind === "interval") return { kind: "interval", minutes: d.minutes };
  const orig = d.original?.at;
  if (orig && d.at === toLocalInput(orig)) return { kind: "once", at: orig };
  const at = new Date(d.at);
  return { kind: "once", at: Number.isNaN(at.getTime()) ? d.at : at.toISOString() };
}

/** 保存前是否要勾选“我了解”：完全访问且（新建、改成完全访问、或改了提示词 / 工作区） */
export function needsFullAck(d: Draft): boolean {
  if (d.permissionMode !== "full") return false;
  const o = d.original;
  return (
    o?.permissionMode !== "full" || o.prompt !== d.prompt.trim() || o.workspace !== d.workspace
  );
}

export interface ScheduleSettingsProps {
  /** 页头右上角「新建」按钮触发序号（由 SettingsView 递增传入） */
  createTrigger?: number;
  /** 通知宿主（SettingsView）是否在页头右上角显示「新建」按钮 */
  onHeaderCreateVisibleChange?: (visible: boolean) => void;
}

export function ScheduleSettings({
  createTrigger = 0,
  onHeaderCreateVisibleChange,
}: ScheduleSettingsProps = {}) {
  const router = useRouter();
  const [items, setItems] = useState<ScheduleItem[] | null>(null);
  const [workspaces, setWorkspaces] = useState<WorkspaceInfo[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  /** 每打开一次编辑器加一：保存成功只关闭发起保存的那个编辑器 */
  const editorKey = useRef(0);
  const openEditor = useCallback((d: Draft) => {
    editorKey.current += 1;
    setDraft(d);
  }, []);
  const workspacesRef = useRef(workspaces);
  workspacesRef.current = workspaces;
  const lastCreateTrigger = useRef(createTrigger);
  useEffect(() => {
    if (createTrigger === lastCreateTrigger.current) return;
    lastCreateTrigger.current = createTrigger;
    openEditor(emptyDraft(workspacesRef.current[0]?.path ?? ""));
  }, [createTrigger, openEditor]);

  const showHeaderCreate = Boolean(items && items.length > 0 && !draft);
  const onHeaderCreateVisibleChangeRef = useRef(onHeaderCreateVisibleChange);
  onHeaderCreateVisibleChangeRef.current = onHeaderCreateVisibleChange;
  useEffect(() => {
    onHeaderCreateVisibleChangeRef.current?.(showHeaderCreate);
  }, [showHeaderCreate]);
  useEffect(() => () => onHeaderCreateVisibleChangeRef.current?.(false), []);

  const [expanded, setExpanded] = useState<string | null>(null);
  /** 运行记录连同所属任务：只显示当前展开任务的记录 */
  const [runs, setRuns] = useState<{
    id: string;
    list: ScheduleRun[] | null;
    failed: boolean;
  } | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  /** 每次重新拉取任务列表加一：展开的运行记录随之刷新 */
  const [version, setVersion] = useState(0);

  const reload = useCallback(async () => {
    try {
      const p = await getPlatform();
      setItems(await p.scheduleList());
      setVersion((v) => v + 1);
      setError(null);
    } catch (e) {
      setError(`${t.loadFailed}：${(e as Error)?.message ?? e}`);
      setItems((prev) => prev ?? []);
    }
  }, []);

  useEffect(() => {
    let active = true;
    void reload();
    void getPlatform()
      .then((p) => {
        void p.scheduleWatch(() => {
          if (active) void reload();
        });
        return p.workspaceList();
      })
      .then((list) => {
        if (active) setWorkspaces(list);
      })
      .catch(() => {});
    // 下次运行时间随时间推移变化：每分钟刷新一次
    const timer = setInterval(() => void reload(), 60_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [reload]);

  useEffect(() => {
    if (!expanded || version < 0) return;
    let active = true;
    const id = expanded;
    // 换了任务先显示读取中；同一任务刷新时保留旧记录
    setRuns((prev) => (prev?.id === id ? prev : { id, list: null, failed: false }));
    void getPlatform()
      .then((p) => p.scheduleRuns(id))
      .then((list) => {
        if (active) setRuns({ id, list: list.slice(0, 10), failed: false });
      })
      .catch(() => {
        if (active)
          setRuns((prev) => ({ id, list: prev?.id === id ? prev.list : null, failed: true }));
      });
    return () => {
      active = false;
    };
  }, [expanded, version]);

  const act = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      await reload();
    } catch (e) {
      setError(`${t.actionFailed}：${(e as Error)?.message ?? e}`);
    }
  };

  const openRun = (run: ScheduleRun) => {
    if (!run.sessionFile) return;
    const workspace =
      run.workspace ?? items?.find((i) => i.task.id === run.scheduleId)?.task.workspace ?? "";
    useSessionsStore.getState().openSession({ path: run.sessionFile, id: "", workspace });
    router.push("/");
  };

  if (draft) {
    return (
      <ScheduleEditor
        key={editorKey.current}
        draft={draft}
        workspaces={workspaces}
        onChange={setDraft}
        onCancel={() => {
          editorKey.current += 1;
          setDraft(null);
        }}
        onSaved={(key) => {
          if (key === editorKey.current) setDraft(null);
          void reload();
        }}
        editorKey={editorKey.current}
      />
    );
  }

  return (
    <div className="flex flex-col gap-5">
      {error && <SettingsAlert tone="danger" message={error} />}
      {items === null ? null : items.length === 0 ? (
        <div className="settings-card flex min-h-[260px] flex-col items-center justify-center gap-4 rounded-2xl px-6 py-12 text-center">
          <span
            aria-hidden="true"
            className="grid size-11 place-items-center rounded-xl bg-black/[0.04] text-muted ring-1 ring-inset ring-black/[0.05] dark:bg-white/[0.06] dark:ring-white/[0.08]"
          >
            <Icon name="calendar" size="md" />
          </span>
          <button
            type="button"
            className={settingsPrimaryButtonClass}
            onClick={() => openEditor(emptyDraft(workspaces[0]?.path ?? ""))}
          >
            <Icon name="plus" size="sm" />
            <span>{t.create}</span>
          </button>
        </div>
      ) : (
        <>
          {!onHeaderCreateVisibleChange && (
            <div className="flex justify-end">
              <button
                type="button"
                className={settingsPrimaryButtonClass}
                onClick={() => openEditor(emptyDraft(workspaces[0]?.path ?? ""))}
              >
                <Icon name="plus" size="sm" />
                <span>{t.create}</span>
              </button>
            </div>
          )}
          <div className="settings-card divide-y divide-black/[0.055] overflow-hidden rounded-2xl dark:divide-white/[0.06]">
            {items.map((item) => {
              const { task } = item;
              const busy = item.running || item.queued;
              const last = item.lastRun;
              const hint = [
                describeSpec(task.schedule),
                task.enabled && item.nextDue ? `${t.next} ${formatTime(item.nextDue)}` : null,
                last ? `${t.states[last.state]} ${formatTime(last.at)}` : null,
              ]
                .filter(Boolean)
                .join(" · ");
              return (
                <div key={task.id}>
                  <Row
                    label={task.name}
                    hint={hint}
                    icon="calendar"
                    badge={
                      <>
                        {item.running && <StatusPill tone="success">{t.running}</StatusPill>}
                        {item.queued && <StatusPill tone="neutral">{t.queued}</StatusPill>}
                        {task.createdBy === "agent" && (
                          <StatusPill tone="neutral">{t.byAgent}</StatusPill>
                        )}
                      </>
                    }
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        className={settingsButtonClass}
                        onClick={() =>
                          void act(async () => {
                            const p = await getPlatform();
                            await (busy ? p.scheduleStop(task.id) : p.scheduleRunNow(task.id));
                          })
                        }
                      >
                        {busy ? t.stop : t.runNow}
                      </button>
                      <button
                        type="button"
                        className={settingsButtonClass}
                        onClick={() => setExpanded(expanded === task.id ? null : task.id)}
                        aria-expanded={expanded === task.id}
                      >
                        {t.history}
                      </button>
                      <button
                        type="button"
                        className={settingsButtonClass}
                        onClick={() => openEditor(draftOf(item))}
                      >
                        {t.edit}
                      </button>
                      <button
                        type="button"
                        className={settingsDangerButtonClass}
                        onClick={() => {
                          if (deleting !== task.id) {
                            setDeleting(task.id);
                            return;
                          }
                          setDeleting(null);
                          void act(async () => (await getPlatform()).scheduleDelete(task.id));
                        }}
                        onBlur={() => setDeleting(null)}
                      >
                        {deleting === task.id ? t.confirmDelete : t.delete}
                      </button>
                      <Switch
                        ariaLabel={`${t.enable} ${task.name}`}
                        checked={task.enabled}
                        onCheckedChange={(checked) =>
                          void act(async () =>
                            (await getPlatform()).scheduleSetEnabled(task.id, checked),
                          )
                        }
                      />
                    </div>
                  </Row>
                  {expanded === task.id && (
                    <ul className="flex flex-col gap-1 px-4 pb-3.5 pl-[60px] text-xs text-muted">
                      {runs?.id !== task.id || (runs.list === null && !runs.failed) ? (
                        <li>{t.runsLoading}</li>
                      ) : runs.list === null || runs.failed ? (
                        <li>{t.runsFailed}</li>
                      ) : runs.list.length === 0 ? (
                        <li>{t.noRuns}</li>
                      ) : (
                        runs.list.map((run) => (
                          <li key={run.runId} className="flex min-w-0 items-baseline gap-2">
                            <span className="shrink-0 tabular-nums">{formatTime(run.due)}</span>
                            <span
                              className={cn(
                                "shrink-0",
                                run.state === "error" && "text-danger",
                                run.state === "done" && "text-fg",
                              )}
                            >
                              {t.states[run.state]}
                            </span>
                            <Tooltip content={run.summary} wrap>
                              <span className="min-w-0 flex-1 truncate">{run.summary}</span>
                            </Tooltip>
                            {run.sessionFile && run.state !== "running" && (
                              <button
                                type="button"
                                className="shrink-0 cursor-pointer text-fg underline-offset-2 hover:underline"
                                onClick={() => openRun(run)}
                              >
                                {t.openSession}
                              </button>
                            )}
                          </li>
                        ))
                      )}
                    </ul>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}

function ScheduleEditor({
  draft,
  workspaces,
  editorKey,
  onChange,
  onCancel,
  onSaved,
}: {
  draft: Draft;
  workspaces: WorkspaceInfo[];
  /** 打开这个编辑器时的编号，保存成功时交回 */
  editorKey: number;
  onChange: (d: Draft) => void;
  onCancel: () => void;
  onSaved: (editorKey: number) => void;
}) {
  /** 勾选“我了解”时的内容（提示词、工作区、权限）；之后改了这些就要重新勾选 */
  const signature = JSON.stringify([draft.prompt.trim(), draft.workspace, draft.permissionMode]);
  const [ackFor, setAckFor] = useState<string | null>(null);
  const ack = ackFor === signature;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = (patch: Partial<Draft>) => onChange({ ...draft, ...patch });
  const mustAck = needsFullAck(draft);
  const canSave =
    draft.name.trim() !== "" && draft.prompt.trim() !== "" && (!mustAck || ack) && !saving;

  const workspaceOptions = [
    { value: CHAT_DIR, label: f.chatDir },
    ...workspaces.map((w) => ({ value: w.path, label: w.name || w.path })),
    ...(draft.workspace && !workspaces.some((w) => w.path === draft.workspace)
      ? [{ value: draft.workspace, label: draft.workspace }]
      : []),
  ];

  const save = async () => {
    setSaving(true);
    setError(null);
    const input: ScheduleInput = {
      ...(draft.id ? { id: draft.id } : {}),
      name: draft.name.trim(),
      prompt: draft.prompt.trim(),
      workspace: draft.workspace,
      schedule: specOf(draft),
      permissionMode: draft.permissionMode,
      model: draft.model,
      enabled: draft.enabled,
    };
    try {
      await (await getPlatform()).scheduleSave(input);
      onSaved(editorKey);
    } catch (e) {
      setError(`${f.saveFailed}：${(e as Error)?.message ?? e}`);
      setSaving(false);
    }
  };

  return (
    <div className="flex flex-col gap-7">
      {error && <SettingsAlert tone="danger" message={error} />}
      <Section title={draft.id ? f.editTitle : f.newTitle}>
        <Row label={f.name}>
          <input
            className={cn(settingsInputClass, "max-w-xs")}
            value={draft.name}
            maxLength={60}
            placeholder={f.namePlaceholder}
            aria-label={f.name}
            onChange={(e) => set({ name: e.target.value })}
          />
        </Row>
        <div className="flex flex-col gap-2 px-4 py-3.5">
          <p className="text-sm font-medium text-fg">{f.prompt}</p>
          <p className="text-xs text-muted">{f.promptHint}</p>
          <textarea
            className={cn(settingsInputClass, "min-h-28 resize-y")}
            value={draft.prompt}
            maxLength={8000}
            aria-label={f.prompt}
            onChange={(e) => set({ prompt: e.target.value })}
          />
        </div>
        <Row label={f.workspace}>
          <SettingsSelect
            aria-label={f.workspace}
            value={draft.workspace || CHAT_DIR}
            onValueChange={(value) => set({ workspace: value === CHAT_DIR ? "" : value })}
            options={workspaceOptions}
          />
        </Row>
        <Row label={f.kind}>
          <SettingsSelect
            aria-label={f.kind}
            value={draft.kind}
            onValueChange={(value) => set({ kind: value as Draft["kind"] })}
            options={(["daily", "interval", "once"] as const).map((k) => ({
              value: k,
              label: f.kinds[k],
            }))}
          />
        </Row>
        {draft.kind === "daily" && (
          <>
            <Row label={f.time}>
              <input
                type="time"
                className={cn(settingsInputClass, "w-32")}
                value={draft.time}
                aria-label={f.time}
                onChange={(e) => set({ time: e.target.value })}
              />
            </Row>
            <Row label={f.weekdays} hint={f.everyDay}>
              <fieldset className="flex gap-1" aria-label={f.weekdays}>
                {f.weekdayNames.map((name, i) => {
                  const day = i + 1;
                  const on = draft.weekdays.includes(day);
                  return (
                    <button
                      key={name}
                      type="button"
                      aria-pressed={on}
                      className={cn(
                        settingsButtonClass,
                        "w-8 px-0",
                        on && "bg-fg text-surface enabled:hover:bg-fg/90",
                      )}
                      onClick={() =>
                        set({
                          weekdays: on
                            ? draft.weekdays.filter((d) => d !== day)
                            : [...draft.weekdays, day].sort((a, b) => a - b),
                        })
                      }
                    >
                      {name}
                    </button>
                  );
                })}
              </fieldset>
            </Row>
          </>
        )}
        {draft.kind === "interval" && (
          <Row label={f.minutes}>
            <input
              type="number"
              min={15}
              max={10080}
              className={cn(settingsInputClass, "w-28")}
              value={draft.minutes}
              aria-label={f.minutes}
              onChange={(e) => set({ minutes: Number(e.target.value) })}
            />
          </Row>
        )}
        {draft.kind === "once" && (
          <Row label={f.at}>
            <input
              type="datetime-local"
              className={cn(settingsInputClass, "w-56")}
              value={draft.at}
              aria-label={f.at}
              onChange={(e) => set({ at: e.target.value })}
            />
          </Row>
        )}
        <Row label={f.permission} hint={f.permissionHint}>
          <SettingsSelect
            aria-label={f.permission}
            value={draft.permissionMode}
            onValueChange={(value) => {
              set({ permissionMode: value as SchedulePermission });
            }}
            options={(["full", "edit", "ask"] as const).map((m) => ({
              value: m,
              label: f.permissions[m],
            }))}
          />
        </Row>
        {mustAck && (
          <div className="px-4 py-3.5">
            <label className="flex cursor-pointer items-center gap-2 text-sm text-fg">
              <input
                type="checkbox"
                checked={ack}
                onChange={(e) => setAckFor(e.target.checked ? signature : null)}
              />
              {f.fullAck}
            </label>
          </div>
        )}
      </Section>
      <div className="flex justify-end gap-2">
        <button type="button" className={settingsButtonClass} onClick={onCancel}>
          {f.cancel}
        </button>
        <button
          type="button"
          className={settingsPrimaryButtonClass}
          disabled={!canSave}
          onClick={() => void save()}
        >
          {f.save}
        </button>
      </div>
    </div>
  );
}
