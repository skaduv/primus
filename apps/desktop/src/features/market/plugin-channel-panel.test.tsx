import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ChannelStatus, type MarketInstalled, setPlatformForTesting } from "@/lib/platform";
import { createMockPlatform } from "@/lib/platform/mock";
import { createMockMarket } from "@/lib/platform/mock/market";
import { strings } from "@/lib/strings";
import { PluginChannelPanel } from "./plugin-channel-panel";

const tp = strings.settings.market.plugin;

const WEIXIN_INSTALLED: MarketInstalled = {
  kind: "plugin",
  name: "weixin",
  version: "1.0.0",
  sha256: "a".repeat(64),
  installedAt: 1796000000,
  source: "official",
  dir: "C:\\Primus\\data\\users\\S-1\\plugins\\weixin",
  broken: false,
  enabled: true,
  installId: "inst-wx-1",
  channel: { runtime: "node", entry: "channel/index.js", auth: "qr" },
};

afterEach(() => {
  cleanup();
  setPlatformForTesting(undefined);
});

describe("PluginChannelPanel", () => {
  it("connects via QR code, handles status updates, and disconnects", async () => {
    const watchers: ((s: ChannelStatus) => void)[] = [];
    const base = {
      ...createMockPlatform(),
      ...createMockMarket({ installed: [WEIXIN_INSTALLED] }),
    };
    const platform = {
      ...base,
      channelWatch: vi.fn(async (cb: (s: ChannelStatus) => void) => {
        watchers.push(cb);
        return () => {};
      }),
    };
    setPlatformForTesting(platform);

    render(
      <PluginChannelPanel
        inst={WEIXIN_INSTALLED}
        disabled={false}
        run={async (_name, fn) => {
          await fn();
        }}
      />,
    );

    expect(screen.getByText(tp.channelPlaintext)).toBeTruthy();
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toContain(tp.channelDisconnected),
    );

    fireEvent.click(screen.getByRole("button", { name: tp.channelConnect }));
    await waitFor(() => expect(screen.getByRole("img", { name: tp.channelQrPrompt })).toBeTruthy());

    for (const cb of watchers) cb({ plugin: "weixin", state: "connected", account: "44b9…ec" });
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("44b9…ec"));

    fireEvent.click(screen.getByRole("button", { name: tp.channelDisconnect }));
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toContain(tp.channelDisconnected),
    );
  });

  it("shows disabled hint and hides connect button when plugin is disabled", async () => {
    const disabledInst = { ...WEIXIN_INSTALLED, enabled: false };
    setPlatformForTesting({
      ...createMockPlatform(),
      ...createMockMarket({ installed: [disabledInst] }),
    });
    render(
      <PluginChannelPanel
        inst={disabledInst}
        disabled={false}
        run={async (_name, fn) => {
          await fn();
        }}
      />,
    );

    expect(screen.getByText(tp.channelDisabledHint)).toBeTruthy();
    expect(screen.queryByRole("button", { name: tp.channelConnect })).toBeNull();
  });

  it("shows failure alert and retry button when QR rendering fails instead of scan prompt", async () => {
    const connectSpy = vi.fn(
      async (): Promise<ChannelStatus> => ({
        plugin: "weixin",
        state: "qr",
        qrUrl: `https://weixin.qq.com/x/${"z".repeat(320)}`,
      }),
    );
    const base = {
      ...createMockPlatform(),
      ...createMockMarket({ installed: [WEIXIN_INSTALLED] }),
    };
    setPlatformForTesting({ ...base, channelConnect: connectSpy });

    render(
      <PluginChannelPanel
        inst={WEIXIN_INSTALLED}
        disabled={false}
        run={async (_name, fn) => {
          await fn();
        }}
      />,
    );

    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toContain(tp.channelDisconnected),
    );
    fireEvent.click(screen.getByRole("button", { name: tp.channelConnect }));

    await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
    expect(screen.queryByRole("img", { name: tp.channelQrPrompt })).toBeNull();
    expect(screen.getByRole("status").textContent).not.toContain(tp.channelQrPrompt);

    fireEvent.click(screen.getByRole("button", { name: tp.channelRefreshQr }));
    await waitFor(() => expect(connectSpy).toHaveBeenCalledTimes(2));
  });

  it("fetches status even if channelWatch fails, and shows error + retry when channelStatus fails", async () => {
    const base = {
      ...createMockPlatform(),
      ...createMockMarket({ installed: [WEIXIN_INSTALLED] }),
    };
    setPlatformForTesting({
      ...base,
      channelWatch: vi.fn(async () => {
        throw new Error("watch failed");
      }),
      channelStatus: vi.fn(
        async (): Promise<ChannelStatus> => ({
          plugin: "weixin",
          state: "connected",
          account: "wx…99",
        }),
      ),
    });

    const { unmount } = render(
      <PluginChannelPanel
        inst={WEIXIN_INSTALLED}
        disabled={false}
        run={async (_name, fn) => {
          await fn();
        }}
      />,
    );

    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("wx…99"));
    expect(screen.getByRole("alert").textContent).toContain("watch failed");
    unmount();

    // channelStatus 失败时展示错误与重试按钮，不伪装成未连接
    let calls = 0;
    setPlatformForTesting({
      ...base,
      channelStatus: vi.fn(async (): Promise<ChannelStatus> => {
        calls++;
        if (calls === 1) throw new Error("status failed");
        return { plugin: "weixin", state: "connected", account: "ok…12" };
      }),
    });

    render(
      <PluginChannelPanel
        inst={WEIXIN_INSTALLED}
        disabled={false}
        run={async (_name, fn) => {
          await fn();
        }}
      />,
    );

    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("status failed"));
    expect(screen.getByRole("status").textContent).not.toContain(tp.channelDisconnected);
    fireEvent.click(screen.getByRole("button", { name: strings.settings.market.retry }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("ok…12"));
  });

  it("does not overwrite a newer watch event with a late channelStatus snapshot", async () => {
    const watchers: ((s: ChannelStatus) => void)[] = [];
    let resolveStatus!: (s: ChannelStatus) => void;
    const base = {
      ...createMockPlatform(),
      ...createMockMarket({ installed: [WEIXIN_INSTALLED] }),
    };
    setPlatformForTesting({
      ...base,
      channelWatch: vi.fn(async (cb: (s: ChannelStatus) => void) => {
        watchers.push(cb);
        return () => {};
      }),
      channelStatus: vi.fn(
        () =>
          new Promise<ChannelStatus>((resolve) => {
            resolveStatus = resolve;
          }),
      ),
    });

    render(
      <PluginChannelPanel
        inst={WEIXIN_INSTALLED}
        disabled={false}
        run={async (_name, fn) => {
          await fn();
        }}
      />,
    );

    await waitFor(() => expect(watchers).toHaveLength(1));
    watchers[0]?.({ plugin: "weixin", state: "connected", account: "live…01" });
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("live…01"));

    // 迟到的旧快照不应覆盖已收到的实时事件
    resolveStatus({ plugin: "weixin", state: "disconnected" });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByRole("status").textContent).toContain("live…01");
  });

  it("unsubscribes from channel status on unmount, including a watch that resolves late", async () => {
    const base = {
      ...createMockPlatform(),
      ...createMockMarket({ installed: [WEIXIN_INSTALLED] }),
    };
    const off = vi.fn();
    setPlatformForTesting({ ...base, channelWatch: vi.fn(async () => off) });
    const { unmount } = render(
      <PluginChannelPanel inst={WEIXIN_INSTALLED} disabled={false} run={async (_n, fn) => fn()} />,
    );
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toContain(tp.channelDisconnected),
    );
    expect(off).not.toHaveBeenCalled();
    unmount();
    expect(off).toHaveBeenCalledTimes(1);

    // 订阅尚未返回就卸载：返回后立即退订
    let resolveWatch!: (off: () => void) => void;
    const lateOff = vi.fn();
    setPlatformForTesting({
      ...base,
      channelWatch: vi.fn(
        () =>
          new Promise<() => void>((resolve) => {
            resolveWatch = resolve;
          }),
      ),
    });
    const late = render(
      <PluginChannelPanel inst={WEIXIN_INSTALLED} disabled={false} run={async (_n, fn) => fn()} />,
    );
    await waitFor(() => expect(resolveWatch).toBeTypeOf("function"));
    late.unmount();
    resolveWatch(lateOff);
    await waitFor(() => expect(lateOff).toHaveBeenCalledTimes(1));
  });

  it("keeps a QR pushed by watch while connect() is pending instead of the returned connecting", async () => {
    const watchers: ((s: ChannelStatus) => void)[] = [];
    const base = {
      ...createMockPlatform(),
      ...createMockMarket({ installed: [WEIXIN_INSTALLED] }),
    };
    setPlatformForTesting({
      ...base,
      channelWatch: vi.fn(async (cb: (s: ChannelStatus) => void) => {
        watchers.push(cb);
        return () => {};
      }),
      channelConnect: vi.fn(async (): Promise<ChannelStatus> => {
        for (const cb of watchers)
          cb({ plugin: "weixin", state: "qr", qrUrl: "https://weixin.qq.com/x/race" });
        return { plugin: "weixin", state: "connecting" };
      }),
    });
    render(
      <PluginChannelPanel inst={WEIXIN_INSTALLED} disabled={false} run={async (_n, fn) => fn()} />,
    );
    await waitFor(() => expect(watchers).toHaveLength(1));
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toContain(tp.channelDisconnected),
    );
    fireEvent.click(screen.getByRole("button", { name: tp.channelConnect }));
    await waitFor(() => expect(screen.getByRole("img", { name: tp.channelQrPrompt })).toBeTruthy());
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByRole("status").textContent).toContain(tp.channelQrPrompt);
    expect(screen.getByRole("status").textContent).not.toContain(tp.channelConnecting);
  });

  it("mock market supports several channel subscribers with independent unsubscribe", async () => {
    const market = createMockMarket({ installed: [WEIXIN_INSTALLED] });
    const a: string[] = [];
    const b: string[] = [];
    const offA = await market.channelWatch((s) => a.push(s.state));
    const offB = await market.channelWatch((s) => b.push(s.state));
    await market.channelConnect("weixin");
    offA();
    await market.channelDisconnect("weixin");
    offB();
    await market.channelConnect("weixin");
    expect(a).toEqual(["qr"]);
    expect(b).toEqual(["qr", "disconnected"]);
  });

  it("maps reconnecting, expired reasons, wrong PIN and errors to dedicated copy", async () => {
    const watchers: ((s: ChannelStatus) => void)[] = [];
    setPlatformForTesting({
      ...createMockPlatform(),
      ...createMockMarket({ installed: [WEIXIN_INSTALLED] }),
      channelWatch: vi.fn(async (cb: (s: ChannelStatus) => void) => {
        watchers.push(cb);
        return () => {};
      }),
    });
    render(
      <PluginChannelPanel inst={WEIXIN_INSTALLED} disabled={false} run={async (_n, fn) => fn()} />,
    );
    await waitFor(() => expect(watchers).toHaveLength(1));
    const push = (s: Omit<ChannelStatus, "plugin">) => {
      for (const cb of watchers) cb({ plugin: "weixin", ...s });
    };
    const statusText = () => screen.getByRole("status").textContent ?? "";

    push({ state: "connecting", account: "44b9…ec", message: "正在连接微信…" });
    await waitFor(() => expect(statusText()).toContain(tp.channelReconnecting));
    expect(statusText()).not.toContain(tp.channelConnecting);

    push({ state: "connecting" });
    await waitFor(() => expect(statusText()).toContain(tp.channelConnecting));

    push({ state: "expired", reason: "qr" });
    await waitFor(() => expect(statusText()).toContain(tp.channelQrExpired));
    expect(screen.getByRole("button", { name: tp.channelRefreshQr })).toBeTruthy();

    push({ state: "expired", reason: "session", message: "x" });
    await waitFor(() => expect(statusText()).toContain(tp.channelSessionExpired));
    expect(screen.getByRole("button", { name: tp.channelReconnect })).toBeTruthy();

    push({ state: "need_pin", attempt: 1 });
    await waitFor(() => expect(statusText()).toContain(tp.channelNeedPin));
    push({ state: "need_pin", attempt: 2, message: "验证码错误，请重新输入（第 1 次）" });
    await waitFor(() => expect(statusText()).toContain("第 1 次"));
    push({ state: "need_pin", attempt: 3, message: " " });
    await waitFor(() => expect(statusText()).toContain(tp.channelPinWrong));

    push({ state: "error", account: "44b9…ec" });
    await waitFor(() => expect(statusText()).toContain(tp.channelUnstable));
    push({ state: "error", message: "微信连接异常，正在自动重试（超时）" });
    await waitFor(() => expect(statusText()).toContain("超时"));
  });
});
