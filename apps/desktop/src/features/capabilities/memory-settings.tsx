"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Switch } from "@/components/ui/switch";
import { Row, Section } from "@/features/settings/settings-section";
import { getPlatform } from "@/lib/platform";
import { strings } from "@/lib/strings";
import { buttonClass } from "./ui";

// 设置·能力中心·记忆（ADR 0029）：是否允许 AI 读写跨会话记忆（memory 工具与系统提示词里的 <memory>），默认开。
// 薄壳写 users/<SID>/app/memory.json，Core 的 primus-memory 在每轮对话开始前读取，不需要重启内核；关闭不删除已有记忆。

const t = strings.settings.capabilities.memory;

function errorText(e: unknown, fallback: string): string {
  return e instanceof Error && e.message ? e.message : typeof e === "string" && e ? e : fallback;
}

export function MemorySettings() {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seqRef = useRef(0);

  const load = useCallback(async () => {
    const seq = ++seqRef.current;
    setLoading(true);
    setError(null);
    try {
      const s = await (await getPlatform()).memorySettingsGet();
      if (seq !== seqRef.current) return;
      setEnabled(s.enabled);
    } catch (e) {
      if (seq !== seqRef.current) return;
      // 读取失败时状态未知（Core 可能仍沿用上次缓存的开启状态），不要显示成“已关闭”
      setEnabled(null);
      setError(errorText(e, t.loadFailed));
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    return () => {
      seqRef.current += 1;
    };
  }, [load]);

  const change = async (next: boolean) => {
    const prev = enabled;
    setEnabled(next);
    setSaving(true);
    setError(null);
    try {
      const s = await (await getPlatform()).memorySettingsSet(next);
      setEnabled(s.enabled);
    } catch (e) {
      setEnabled(prev);
      setError(errorText(e, t.saveFailed));
    } finally {
      setSaving(false);
    }
  };

  const unknown = enabled === null && !loading && error !== null;

  return (
    <Section title={t.title}>
      <Row label={t.enabled} hint={error ?? t.hint}>
        {unknown ? (
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              disabled={saving}
              onClick={() => void load()}
              className={buttonClass}
            >
              {t.retry}
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => void change(false)}
              className={buttonClass}
            >
              {t.disable}
            </button>
          </div>
        ) : (
          <Switch
            ariaLabel={t.enabled}
            checked={enabled ?? true}
            disabled={enabled === null || loading || saving}
            onCheckedChange={(v) => void change(v)}
          />
        )}
      </Row>
    </Section>
  );
}
