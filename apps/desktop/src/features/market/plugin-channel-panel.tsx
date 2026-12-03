"use client";

import { useEffect, useMemo, useRef, useState } from "react";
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

const tm = strings.settings.market;
const tp = strings.settings.market.plugin;

function statusText(status: ChannelStatus): string {
  switch (status.state) {
    case "connecting":
      // 已有账号（从保存的凭据重连）或插件附带说明时是重连中，不是在取二维码
      return status.account || status.message ? tp.channelReconnecting : tp.channelConnecting;
    case "qr":
      return tp.channelQrPrompt;
    case "scanned":
      return tp.channelScanned;
    case "need_pin":
      // 上次验证码输错时插件附带 message（含次数），优先显示
      return status.message ? status.message.trim() || tp.channelPinWrong : tp.channelNeedPin;
    case "connected":
      return status.account ? `${tp.channelConnected} · ${status.account}` : tp.channelConnected;
    case "expired":
      if (status.reason === "session") return tp.channelSessionExpired;
      if (status.reason === "qr") return status.message || tp.channelQrExpired;
      return status.message || tp.channelExpired;
    case "error":
      return status.message || tp.channelUnstable;
    default:
      return tp.channelDisconnected;
  }
}

function QrBox({ rendered }: { rendered: { viewBoxSize: number; path: string } }) {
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
  const [statusLoadFailed, setStatusLoadFailed] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [pin, setPin] = useState("");
  const [error, setError] = useState("");
  const [working, setWorking] = useState(false);
  const actionSeqRef = useRef(0);
  // 收到的 watch 事件计数：connect() 返回期间已有推送时，以推送为准（推送更新、不被旧的 connecting 覆盖）
  const watchEventsRef = useRef(0);

  useEffect(() => {
    void reloadKey;
    let active = true;
    let sawWatchEvent = false;
    let unsubscribe: (() => void) | null = null;
    const startSeq = actionSeqRef.current;
    setError("");
    setStatusLoadFailed(false);
    void (async () => {
      let p: Awaited<ReturnType<typeof getPlatform>>;
      try {
        p = await getPlatform();
      } catch (e) {
        if (!active) return;
        setStatusLoadFailed(true);
        setError(e instanceof Error ? e.message : tp.channelActionFailed);
        return;
      }
      if (!active) return;

      let watchError = "";
      try {
        const off = await p.channelWatch((next) => {
          if (active && next.plugin === inst.name) {
            sawWatchEvent = true;
            watchEventsRef.current += 1;
            setStatusLoadFailed(false);
            setStatus(next);
            if (next.state !== "error") setError("");
          }
        });
        // 订阅返回前组件已卸载或重新加载：立即退订，避免泄漏订阅
        if (!active) {
          off();
          return;
        }
        unsubscribe = off;
      } catch (e) {
        if (!active) return;
        watchError = e instanceof Error ? e.message : tp.channelActionFailed;
      }
      if (!active) return;

      try {
        const current = await p.channelStatus(inst.name);
        if (!active) return;
        if (!sawWatchEvent && actionSeqRef.current === startSeq) {
          setStatus(current);
          setStatusLoadFailed(false);
        }
        if (watchError && !sawWatchEvent) setError(watchError);
      } catch (e) {
        if (!active) return;
        if (!sawWatchEvent && actionSeqRef.current === startSeq) {
          setStatusLoadFailed(true);
        }
        setError(e instanceof Error ? e.message : tp.channelActionFailed);
      }
    })();
    return () => {
      active = false;
      unsubscribe?.();
      unsubscribe = null;
    };
  }, [inst.name, reloadKey]);

  const qrRendered = useMemo(() => {
    if (status.state !== "qr" || !status.qrUrl) return null;
    try {
      return qrToPath(encodeQr(status.qrUrl));
    } catch {
      return null;
    }
  }, [status.state, status.qrUrl]);

  if (!inst.channel) return null;

  const canConnect = !!inst.enabled && !inst.broken;
  const busy = disabled || working;
  const qrFailed = !statusLoadFailed && status.state === "qr" && !qrRendered;

  const connect = () =>
    void run(inst.name, async () => {
      actionSeqRef.current += 1;
      setWorking(true);
      setError("");
      setStatusLoadFailed(false);
      setPin("");
      try {
        const p = await getPlatform();
        const eventsBefore = watchEventsRef.current;
        const next = await p.channelConnect(inst.name);
        // 等待期间已推送过更新的状态（如二维码）时不再用返回的 connecting 覆盖
        if (watchEventsRef.current === eventsBefore) setStatus(next);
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
      actionSeqRef.current += 1;
      setWorking(true);
      setError("");
      setStatusLoadFailed(false);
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

  const showDisconnect = !statusLoadFailed && status.state !== "disconnected";
  const showConnect =
    !statusLoadFailed &&
    canConnect &&
    (status.state === "disconnected" ||
      status.state === "expired" ||
      status.state === "error" ||
      status.state === "qr");
  const alertMessage = error || (qrFailed ? tp.channelActionFailed : "");

  return (
    <section aria-label={tp.channelTitle} className="flex flex-col items-start gap-2.5">
      <h4 className="text-sm font-medium text-fg">{tp.channelTitle}</h4>
      <p className="text-xs text-muted">{tp.channelHint}</p>
      <p className="text-2xs text-muted">{tp.channelPlaintext}</p>
      <p role="status" className="flex items-center gap-1.5 text-xs text-fg">
        {!statusLoadFailed && status.state === "connecting" && (
          <Icon name="loader" size="xs" className="session-spinner text-muted" />
        )}
        <span>{statusLoadFailed || qrFailed ? tp.channelActionFailed : statusText(status)}</span>
      </p>
      {alertMessage && <SettingsAlert message={alertMessage} />}
      {!inst.enabled && !inst.broken && (
        <p className="text-xs text-muted">{tp.channelDisabledHint}</p>
      )}
      {!statusLoadFailed && qrRendered && <QrBox rendered={qrRendered} />}
      {!statusLoadFailed && status.state === "need_pin" && (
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
        {statusLoadFailed && (
          <button
            type="button"
            disabled={busy}
            onClick={() => setReloadKey((k) => k + 1)}
            className={settingsPrimaryButtonClass}
          >
            {tm.retry}
          </button>
        )}
        {showConnect && (
          <button
            type="button"
            disabled={busy}
            onClick={connect}
            className={
              status.state === "qr" && !qrFailed ? settingsButtonClass : settingsPrimaryButtonClass
            }
          >
            {status.state === "qr" || (status.state === "expired" && status.reason === "qr")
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
