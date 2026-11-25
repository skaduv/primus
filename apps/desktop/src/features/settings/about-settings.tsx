"use client";

import { useEffect, useState } from "react";
import { LogoAssemble } from "@/components/brand/logo";
import { Icon } from "@/components/icons";
import { type AppInfo, getPlatform } from "@/lib/platform";
import { strings } from "@/lib/strings";
import { UpdateSettings } from "./update-settings";

const t = strings.settings.about;

function formatPlatform(platform: string): string {
  switch (platform.toLowerCase()) {
    case "windows":
    case "win32":
      return "Windows";
    case "macos":
    case "darwin":
      return "macOS";
    case "linux":
      return "Linux";
    default:
      return platform;
  }
}

export function AboutSettings() {
  const [info, setInfo] = useState<AppInfo | null>(null);

  useEffect(() => {
    let active = true;
    getPlatform()
      .then((p) => p.appInfo?.())
      .then((res) => {
        if (active && res) setInfo(res);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  return (
    <div className="flex min-w-0 flex-col gap-7">
      <section className="settings-card overflow-hidden rounded-2xl">
        <div className="flex flex-col items-start gap-5 px-6 py-6 sm:flex-row sm:items-center sm:px-7 sm:py-7">
          <div className="settings-brand-emblem grid size-18 shrink-0 place-items-center rounded-[20px]">
            <LogoAssemble size={46} floatOnly className="text-fg" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-xl font-semibold tracking-tight text-fg">{t.productName}</h3>
              {info?.appVersion && (
                <span className="inline-flex items-center rounded-full bg-black/[0.045] px-2.5 py-0.5 font-mono text-2xs font-medium text-fg tabular-nums ring-1 ring-inset ring-black/[0.05] dark:bg-white/[0.07] dark:ring-white/[0.08]">
                  v{info.appVersion}
                </span>
              )}
              {info?.platform && (
                <span className="inline-flex items-center gap-1 rounded-full bg-black/[0.035] px-2.5 py-0.5 text-2xs font-medium text-muted ring-1 ring-inset ring-black/[0.045] dark:bg-white/[0.05] dark:ring-white/[0.07]">
                  <Icon name="monitor" size="2xs" className="shrink-0 text-muted" />
                  <span>{formatPlatform(info.platform)}</span>
                </span>
              )}
            </div>
            <p className="mt-2 text-sm leading-relaxed text-muted">
              <strong className="font-semibold text-fg">{t.introduction}</strong>
              {t.description}
            </p>
          </div>
        </div>
      </section>
      <UpdateSettings compact />
    </div>
  );
}
