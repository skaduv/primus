"use client";

import { localized, type MarketMcpTemplate } from "@primus/protocol";
import { useId } from "react";
import { useExternalLinkConfirm } from "@/components/external-link-confirm";
import { Icon } from "@/components/icons";
import { strings } from "@/lib/strings";
import { fill } from "../capabilities/ui";
import { settingsInputClass } from "../settings/settings-section";

// 市场 MCP 的环境变量表单（ADR 0024 第 7.2、9 节）：按模板的声明逐个填写；`secret` 的用密码输入框；
// 必填的标出来；获取指引经外部链接确认后用系统浏览器打开。值以明文保存在本机，表单上方始终提示这一点。

const t = strings.settings.market.mcp;

export function McpEnvForm({
  template,
  values,
  onChange,
  disabled,
}: {
  template: MarketMcpTemplate;
  values: Record<string, string>;
  onChange: (values: Record<string, string>) => void;
  disabled?: boolean;
}) {
  const id = useId();
  const link = useExternalLinkConfirm();
  const isHeaders = template.transport === "http";
  const fields = Object.entries((isHeaders ? template.headers : template.env) ?? {});
  if (!fields.length) return null;
  return (
    <section aria-labelledby={`${id}-title`} className="flex flex-col gap-3">
      <div>
        <h4 id={`${id}-title`} className="text-xs font-medium text-muted">
          {isHeaders ? strings.settings.market.plugin.headerTitle : t.envTitle}
        </h4>
        <p className="mt-0.5 text-2xs text-muted">
          {isHeaders ? strings.settings.market.plugin.headerHint : t.envHint}
        </p>
      </div>
      <p
        role="note"
        className="flex items-start gap-2 rounded-lg bg-warning/10 px-3 py-2 text-xs text-warning"
      >
        <Icon name="shield-alert" size="xs" className="mt-0.5 shrink-0" />
        {t.plaintext}
      </p>
      {fields.map(([name, field], i) => {
        const inputId = `${id}-${i}`;
        const label = localized(field.label) || name;
        return (
          <div key={name} className="flex flex-col gap-1">
            <label htmlFor={inputId} className="flex flex-wrap items-center gap-2 text-xs">
              <span className="font-medium text-fg">{label}</span>
              <code className="text-2xs text-muted">{name}</code>
              <span className={field.required ? "text-2xs text-danger" : "text-2xs text-muted"}>
                {field.required ? t.required : t.optional}
              </span>
            </label>
            <input
              id={inputId}
              type={isHeaders || field.secret ? "password" : "text"}
              autoComplete="off"
              spellCheck={false}
              required={field.required}
              disabled={disabled}
              value={Object.hasOwn(values, name) ? values[name] : ""}
              onChange={(e) => onChange({ ...values, [name]: e.currentTarget.value })}
              className={settingsInputClass}
            />
            {(field.description || field.helpUrl) && (
              <p className="flex flex-wrap items-center gap-x-2 text-2xs text-muted">
                {field.description && <span>{localized(field.description)}</span>}
                {field.helpUrl && (
                  <button
                    type="button"
                    aria-label={fill(t.helpLabel, { name: label })}
                    onClick={() => field.helpUrl && link.confirm(field.helpUrl)}
                    className="inline-flex cursor-pointer items-center gap-1 text-accent hover:underline"
                  >
                    <Icon name="external-link" size="xs" />
                    {t.help}
                  </button>
                )}
              </p>
            )}
          </div>
        );
      })}
      {link.ui}
    </section>
  );
}
