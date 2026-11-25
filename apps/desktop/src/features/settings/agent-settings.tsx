"use client";

import { useEffect, useState } from "react";
import { Switch } from "@/components/ui/switch";
import { getPlatform } from "@/lib/platform";
import { strings } from "@/lib/strings";
import { useAppStore } from "@/stores/app-store";
import {
  type AgentPlanMode,
  type AgentReplyLanguage,
  type AgentReplyStyle,
  useSettingsStore,
} from "@/stores/settings-store";
import { ModelSettings } from "./account-models";
import { ProviderSettings } from "./providers-settings";
import { Row, Section, SettingsSelect, StatusPill } from "./settings-section";

const t = strings.settings.agent;
const permissions = strings.chat.permissions;

export function AgentSettings() {
  const permissionMode = useAppStore((state) => state.permissionMode);
  const autoCompaction = useAppStore((state) => state.autoCompaction);
  const replyStyle = useSettingsStore((state) => state.agentReplyStyle);
  const replyLanguage = useSettingsStore((state) => state.agentReplyLanguage);
  const planMode = useSettingsStore((state) => state.agentPlanMode);
  const patchSettings = useSettingsStore((state) => state.patch);
  const [voiceAvailable, setVoiceAvailable] = useState<boolean | null>(null);

  useEffect(() => {
    let active = true;
    getPlatform()
      .then((platform) => platform.speechAvailable())
      .then((available) => {
        if (active) setVoiceAvailable(available);
      })
      .catch(() => {
        if (active) setVoiceAvailable(false);
      });
    return () => {
      active = false;
    };
  }, []);

  return (
    <div className="flex flex-col gap-7">
      <ProviderSettings />
      <ModelSettings />
      <Section title={t.preferenceTitle}>
        <Row icon="ask" label={t.replyStyle} hint={t.replyStyleHint}>
          <SettingsSelect
            aria-label={t.replyStyle}
            value={replyStyle}
            onValueChange={(value) =>
              void patchSettings({
                agentReplyStyle: value as AgentReplyStyle,
              })
            }
            options={t.replyStyles.map((option) => ({ value: option, label: option }))}
          />
        </Row>
        <Row icon="globe" label={t.replyLanguage} hint={t.replyLanguageHint}>
          <SettingsSelect
            aria-label={t.replyLanguage}
            value={replyLanguage}
            onValueChange={(value) =>
              void patchSettings({
                agentReplyLanguage: value as AgentReplyLanguage,
              })
            }
            options={t.replyLanguages.map((option) => ({ value: option, label: option }))}
          />
        </Row>
      </Section>
      <Section title={t.executionTitle}>
        <Row icon="shield-check" label={t.execution} hint={permissions[permissionMode].hint}>
          <SettingsSelect
            aria-label={t.execution}
            value={permissionMode}
            onValueChange={(mode) => {
              if (mode === "ask" || mode === "edit") {
                void patchSettings({ permissionMode: mode });
              }
            }}
            options={[
              { value: "ask", label: t.confirmFirst },
              { value: "edit", label: t.automaticExecution },
              ...(permissionMode === "full"
                ? [{ value: "full", label: permissions.full.label, disabled: true }]
                : []),
            ]}
          />
        </Row>
        <Row icon="list-check" label={t.plan} hint={t.planHint}>
          <SettingsSelect
            aria-label={t.plan}
            value={planMode}
            onValueChange={(value) =>
              void patchSettings({
                agentPlanMode: value as AgentPlanMode,
              })
            }
            options={t.planOptions.map((option) => ({ value: option, label: option }))}
          />
        </Row>
        <Row icon="layers" label={t.context} hint={t.contextHint}>
          <Switch
            ariaLabel={t.autoCompaction}
            checked={autoCompaction ?? true}
            onCheckedChange={(checked) => void patchSettings({ autoCompaction: checked })}
          />
        </Row>
        <Row icon="mic" label={t.voice} hint={t.voiceHint}>
          <StatusPill
            role="status"
            tone={voiceAvailable === null ? "neutral" : voiceAvailable ? "success" : "neutral"}
          >
            {voiceAvailable === null ? t.checking : voiceAvailable ? t.available : t.unavailable}
          </StatusPill>
        </Row>
      </Section>
    </div>
  );
}
