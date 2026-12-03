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
});
