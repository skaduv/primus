"use client";

// 设置·能力中心·子 Agent（ADR 0025）：模型、思考强度、每个会话的并发、单个子 Agent 的时长与工具回合上限。
// 薄壳写 users/<SID>/app/subagent.json（保存时夹取到有效范围），Core 的 primus-subagent 每次调用时读取，不需要重启内核。
import { type SubagentSettings as Settings, SUBAGENT_MAX_CONCURRENCY } from "@primus/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import { Row, Section, SettingsSelect } from "@/features/settings/settings-section";
import { getPlatform } from "@/lib/platform";
import type { ModelSummary } from "@/lib/platform/types";
import { strings } from "@/lib/strings";
import { buttonClass, fill } from "./ui";

const t = strings.settings.capabilities.subagent;

/** “与当前会话相同”（非空哨兵值，Radix Select.Item 不允许空字符串，且不会与 <provider>/<model> 冲突） */
const SAME = "__same_as_session__";
const THINKING = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const TIMEOUTS = [5, 10, 30, 60, 120];
const TURNS = [10, 20, 50, 100, 200];

function errorText(e: unknown, fallback: string): string {
  return e instanceof Error && e.message ? e.message : typeof e === "string" && e ? e : fallback;
}

/** 固定档位加上当前值（文件里可能是别的合法值），升序 */
const withCurrent = (values: number[], current: number) =>
  [...new Set([...values, current])].sort((a, b) => a - b);

export function SubagentSettings() {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [models, setModels] = useState<ModelSummary[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seqRef = useRef(0);

  const load = useCallback(async () => {
    const seq = ++seqRef.current;
    setError(null);
    try {
      const p = await getPlatform();
      const [s, info] = await Promise.all([p.subagentSettingsGet(), p.modelsGet()]);
      if (seq !== seqRef.current) return;
      setSettings(s);
      setModels(info.models);
    } catch (e) {
      if (seq !== seqRef.current) return;
      setError(errorText(e, t.loadFailed));
    }
  }, []);

  useEffect(() => {
    void load();
    return () => {
      seqRef.current += 1;
    };
  }, [load]);

  const save = async (patch: Partial<Settings>) => {
    if (!settings) return;
    const prev = settings;
    const next: Settings = { ...settings, ...patch };
    if ("model" in patch && !patch.model) delete next.model;
    setSettings(next);
    setSaving(true);
    setError(null);
    try {
      setSettings(await (await getPlatform()).subagentSettingsSet(next));
    } catch (e) {
      setSettings(prev);
      setError(errorText(e, t.saveFailed));
    } finally {
      setSaving(false);
    }
  };

  if (!settings)
    return (
      <Section title={t.title}>
        <Row label={t.title} hint={error ?? t.hint}>
          {error && (
            <button type="button" onClick={() => void load()} className={buttonClass}>
              {t.retry}
            </button>
          )}
        </Row>
      </Section>
    );

  const modelOptions = [
    { value: SAME, label: t.sameAsSession },
    ...models.map((m) => ({ value: m.key, label: m.name || m.key })),
    // 设置里的模型已不在列表里（渠道删了）：仍显示，扩展会退回主会话模型
    ...(settings.model && !models.some((m) => m.key === settings.model)
      ? [{ value: settings.model, label: settings.model }]
      : []),
  ];
  const disabled = saving;

  return (
    <Section title={t.title}>
      <p className="-mt-2 mb-1 text-xs text-muted">{error ?? t.hint}</p>
      <Row label={t.model} hint={t.modelHint}>
        <SettingsSelect
          aria-label={t.model}
          value={settings.model ?? SAME}
          onValueChange={(v) => void save({ model: v === SAME ? undefined : v })}
          options={modelOptions}
          disabled={disabled}
        />
      </Row>
      <Row label={t.thinking} hint={t.thinkingHint}>
        <SettingsSelect
          aria-label={t.thinking}
          value={settings.thinking}
          onValueChange={(v) => void save({ thinking: v })}
          options={THINKING.map((k) => ({ value: k, label: t.thinkingLevels[k] }))}
          disabled={disabled || !settings.model}
        />
      </Row>
      <Row label={t.concurrency} hint={t.concurrencyHint}>
        <SettingsSelect
          aria-label={t.concurrency}
          value={String(settings.maxConcurrency)}
          onValueChange={(v) => void save({ maxConcurrency: Number(v) })}
          options={Array.from({ length: SUBAGENT_MAX_CONCURRENCY }, (_, i) => ({
            value: String(i + 1),
            label: fill(t.concurrencyValue, { n: i + 1 }),
          }))}
          disabled={disabled}
        />
      </Row>
      <Row label={t.timeout} hint={t.limitHint}>
        <SettingsSelect
          aria-label={t.timeout}
          value={String(settings.timeoutMinutes)}
          onValueChange={(v) => void save({ timeoutMinutes: Number(v) })}
          options={withCurrent(TIMEOUTS, settings.timeoutMinutes).map((n) => ({
            value: String(n),
            label: fill(t.timeoutValue, { n }),
          }))}
          disabled={disabled}
        />
      </Row>
      <Row label={t.maxTurns} hint={t.limitHint}>
        <SettingsSelect
          aria-label={t.maxTurns}
          value={String(settings.maxTurns)}
          onValueChange={(v) => void save({ maxTurns: Number(v) })}
          options={withCurrent(TURNS, settings.maxTurns).map((n) => ({
            value: String(n),
            label: fill(t.maxTurnsValue, { n }),
          }))}
          disabled={disabled}
        />
      </Row>
    </Section>
  );
}
