"use client";

import { useEffect, useState } from "react";
import { getPlatform, type MarketInstalled } from "@/lib/platform";
import { strings } from "@/lib/strings";
import {
  SettingsAlert,
  settingsButtonClass,
  settingsPrimaryButtonClass,
} from "../settings/settings-section";
import { McpEnvForm } from "./mcp-env-form";
import {
  connectPlugin,
  disconnectPlugin,
  type PluginConfigState,
  readPluginConnection,
} from "./plugin-connection";

const t = strings.settings.market.plugin;
const knownErrors = new Set<string>([
  t.changed,
  t.connectFailed,
  t.logoutFailed,
  t.configFailed,
  t.valuesFailed,
  t.invalidHeaders,
  t.foreign,
]);
export type PluginAction = (name: string, fn: () => Promise<void>) => Promise<void>;

export function PluginConnectionPanel({
  inst,
  disabled,
  run,
}: {
  inst: MarketInstalled;
  disabled: boolean;
  run: PluginAction;
}) {
  const [state, setState] = useState<PluginConfigState | null>(null);
  const [readFailed, setReadFailed] = useState(false);
  const [error, setError] = useState("");
  const [verified, setVerified] = useState(false);
  const [working, setWorking] = useState<"connect" | "disconnect" | null>(null);
  const [revision, setRevision] = useState(0);
  const connector = inst.connector;
  // biome-ignore lint/correctness/useExhaustiveDependencies: revision 在操作结束后重新读取真正生效的配置
  useEffect(() => {
    let active = true;
    setState(null);
    setReadFailed(false);
    getPlatform()
      .then((p) => readPluginConnection(p, inst))
      .then(
        (next) => {
          if (active) setState(next);
        },
        () => {
          if (active) setReadFailed(true);
        },
      );
    return () => {
      active = false;
    };
  }, [inst, revision]);

  if (!connector) return null;
  const act = (action: "connect" | "disconnect") =>
    void run(inst.name, async () => {
      setWorking(action);
      setVerified(false);
      setError("");
      try {
        const platform = await getPlatform();
        if (action === "disconnect") await disconnectPlugin(platform, inst);
        else {
          await connectPlugin(platform, inst, state?.values ?? {});
          setVerified(true);
        }
      } catch (e) {
        setError(e instanceof Error && knownErrors.has(e.message) ? e.message : t.saveFailed);
      } finally {
        setWorking(null);
        setRevision((r) => r + 1);
      }
    });
  const canConnect = !!inst.enabled && !inst.broken && !!state && !state.conflict;
  const missing = Object.entries(connector.headers ?? {}).some(
    ([key, f]) =>
      f.required && !(state && Object.hasOwn(state.values, key) && state.values[key]?.trim()),
  );
  return (
    <section aria-label={t.connection} className="flex flex-col items-start gap-2">
      <h4 className="text-sm font-medium text-fg">{t.connection}</h4>
      <p className="break-all text-xs text-muted">{connector.url}</p>
      {connector.auth === "oauth" && <p className="text-xs text-muted">{t.oauthHint}</p>}
      <p role="status" className="text-xs text-muted">
        {working === "connect" && connector.auth === "oauth"
          ? t.busyOAuth
          : working
            ? t.busy
            : state
              ? state.configured
                ? verified
                  ? t.connected
                  : t.configured
                : t.disconnected
              : readFailed
                ? t.configFailed
                : t.checking}
      </p>
      {error && <SettingsAlert message={error} />}
      {state?.conflict && <SettingsAlert message={t.foreign} />}
      {readFailed && (
        <button
          type="button"
          disabled={disabled}
          onClick={() => setRevision((r) => r + 1)}
          className={settingsButtonClass}
        >
          {strings.settings.market.retry}
        </button>
      )}
      {canConnect && state && connector.auth === "apiKey" && (
        <McpEnvForm
          template={{ ...connector, transport: "http" }}
          values={state.values}
          onChange={(values) => setState({ ...state, values })}
          disabled={disabled}
        />
      )}
      {!inst.enabled && !inst.broken && <p className="text-xs text-muted">{t.disabledHint}</p>}
      <div className="flex flex-wrap gap-2">
        {canConnect && (
          <button
            type="button"
            disabled={disabled || missing}
            onClick={() => act("connect")}
            className={settingsPrimaryButtonClass}
          >
            {state?.configured ? t.reconnect : t.connect}
          </button>
        )}
        {state?.configured && (
          <button
            type="button"
            disabled={disabled}
            onClick={() => act("disconnect")}
            className={settingsButtonClass}
          >
            {t.disconnect}
          </button>
        )}
      </div>
    </section>
  );
}
