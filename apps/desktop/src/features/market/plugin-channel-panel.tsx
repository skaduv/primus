"use client";

import { useEffect, useMemo, useState } from "react";
import { Icon } from "@/components/icons";
import { type ChannelStatus, getPlatform, type MarketInstalled } from "@/lib/platform";
import { strings } from "@/lib/strings";
import {
  SettingsAlert,
  settingsButtonClass,
  settingsPrimaryButtonClass,
} from "../settings/settings-section";
import type { PluginAction } from "./plugin-connection-panel";
import { encodeQr, qrToPath } from "./qr-code";

const tp = strings.settings.market.plugin;

function statusText(status: ChannelStatus): string {
  switch (status.state) {
    case "connecting":
      return tp.channelConnecting;
    case "qr":
      return tp.channelQrPrompt;
    case "scanned":
      return tp.channelScanned;
    case "need_pin":
      return tp.channelNeedPin;
    case "connected":
      return status.account ? `${tp.channelConnected} · ${status.account}` : tp.channelConnected;
    case "expired":
      return tp.channelExpired;
    case "error":
      return status.message || tp.channelActionFailed;
    default:
      return tp.channelDisconnected;
  }
}

function QrBox({ url }: { url: string }) {
  const rendered = useMemo(() => {
    try {
      return qrToPath(encodeQr(url));
    } catch {
      return null;
    }
  }, [url]);
  if (!rendered) return null;
  return (
    <div className="rounded-xl border border-border bg-white p-3">
      <svg
        role="img"
        aria-label={tp.channelQrPrompt}
        viewBox={`0 0 ${rendered.viewBoxSize} ${rendered.viewBoxSize}`}
        className="size-44"
        shapeRendering="crispEdges"
      >
        <rect width={rendered.viewBoxSize} height={rendered.viewBoxSize} fill="#ffffff" />
        <path d={rendered.path} fill="#000000" />
      </svg>
    </div>
  );
}

export function PluginChannelPanel({
  inst,
  disabled,
  run,
}: {
  inst: MarketInstalled;
  disabled: boolean;
  run: PluginAction;
}) {
  const [status, setStatus] = useState<ChannelStatus>({
    plugin: inst.name,
    state: "disconnected",
  });
  const [pin, setPin] = useState("");
  const [error, setError] = useState("");
  const [working, setWorking] = useState(false);

  useEffect(() => {
    let active = true;
    setError("");
    getPlatform()
      .then(async (p) => {
        await p.channelWatch((next) => {
          if (active && next.plugin === inst.name) {
            setStatus(next);
            if (next.state !== "error") setError("");
          }
        });
        const current = await p.channelStatus(inst.name);
        if (active) setStatus(current);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [inst.name]);

  if (!inst.channel) return null;

  const canConnect = !!inst.enabled && !inst.broken;
  const busy = disabled || working;

  const connect = () =>
    void run(inst.name, async () => {
      setWorking(true);
      setError("");
      setPin("");
      try {
        const p = await getPlatform();
        const next = await p.channelConnect(inst.name);
        setStatus(next);
      } catch (e) {
        setError(e instanceof Error ? e.message : tp.channelActionFailed);
      } finally {
        setWorking(false);
      }
    });

  const submitPin = () =>
    void run(inst.name, async () => {
      if (!pin.trim()) return;
      setWorking(true);
      setError("");
      try {
        const p = await getPlatform();
        await p.channelAuthInput(inst.name, pin.trim());
        setPin("");
      } catch (e) {
        setError(e instanceof Error ? e.message : tp.channelActionFailed);
      } finally {
        setWorking(false);
      }
    });

  const disconnect = () =>
    void run(inst.name, async () => {
      setWorking(true);
      setError("");
      setPin("");
      try {
        const p = await getPlatform();
        await p.channelDisconnect(inst.name);
        setStatus({ plugin: inst.name, state: "disconnected" });
      } catch (e) {
        setError(e instanceof Error ? e.message : tp.channelActionFailed);
      } finally {
        setWorking(false);
      }
    });

  const showDisconnect = status.state !== "disconnected";
  const showConnect =
    canConnect &&
    (status.state === "disconnected" ||
      status.state === "expired" ||
      status.state === "error" ||
      status.state === "qr");

  return (
    <section aria-label={tp.channelTitle} className="flex flex-col items-start gap-2.5">
      <h4 className="text-sm font-medium text-fg">{tp.channelTitle}</h4>
      <p className="text-xs text-muted">{tp.channelHint}</p>
      <p className="text-2xs text-muted">{tp.channelPlaintext}</p>
      <p role="status" className="flex items-center gap-1.5 text-xs text-fg">
        {status.state === "connecting" && (
          <Icon name="loader" size="xs" className="session-spinner text-muted" />
        )}
        <span>{statusText(status)}</span>
      </p>
      {error && <SettingsAlert message={error} />}
      {!inst.enabled && !inst.broken && (
        <p className="text-xs text-muted">{tp.channelDisabledHint}</p>
      )}
      {status.state === "qr" && status.qrUrl && <QrBox url={status.qrUrl} />}
      {status.state === "need_pin" && (
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="text"
            value={pin}
            disabled={busy}
            onChange={(e) => setPin(e.target.value)}
            placeholder={tp.channelPinPlaceholder}
            aria-label={tp.channelPinPlaceholder}
            className="h-8 rounded-lg border border-border bg-surface px-2.5 text-sm text-fg outline-none focus:border-accent"
          />
          <button
            type="button"
            disabled={busy || !pin.trim()}
            onClick={submitPin}
            className={settingsPrimaryButtonClass}
          >
            {tp.channelPinSubmit}
          </button>
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        {showConnect && (
          <button
            type="button"
            disabled={busy}
            onClick={connect}
            className={status.state === "qr" ? settingsButtonClass : settingsPrimaryButtonClass}
          >
            {status.state === "qr"
              ? tp.channelRefreshQr
              : status.state === "expired" || status.state === "error"
                ? tp.channelReconnect
                : tp.channelConnect}
          </button>
        )}
        {showDisconnect && (
          <button
            type="button"
            disabled={busy}
            onClick={disconnect}
            className={settingsButtonClass}
          >
            {tp.channelDisconnect}
          </button>
        )}
      </div>
    </section>
  );
}
