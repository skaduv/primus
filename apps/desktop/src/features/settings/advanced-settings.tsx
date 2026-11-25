"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Icon } from "@/components/icons";
import {
  GlassDialog,
  GlassDialogClose,
  GlassDialogContent,
  GlassDialogDescription,
  GlassDialogTitle,
} from "@/components/ui/glass-dialog";
import { strings } from "@/lib/strings";
import { cn } from "@/lib/utils";
import { type SshServerConfig, useSettingsStore } from "@/stores/settings-store";
import {
  Section,
  SettingsAlert,
  StatusPill,
  settingsButtonClass,
  settingsDangerButtonClass,
  settingsInputClass,
  settingsPrimaryButtonClass,
} from "./settings-section";

const t = strings.settings.ssh;
const buttonClass = settingsButtonClass;
const fieldClass = settingsInputClass;
const empty = { name: "", address: "", port: "22", username: "" };

type ServerDraft = Omit<SshServerConfig, "id">;

const SAFE_HOST_PATTERN = /^[A-Za-z0-9._:[\]-]+$/;
const SAFE_USER_PATTERN = /^[A-Za-z0-9._@+-]+$/;

function validateEndpoint(
  draft: Pick<ServerDraft, "address" | "port" | "username">,
): { ok: true; address: string; port: string; username: string } | { ok: false; error: string } {
  const address = draft.address.trim();
  if (!address || address.startsWith("-") || !SAFE_HOST_PATTERN.test(address)) {
    return { ok: false, error: t.invalidAddress };
  }
  const portText = draft.port.trim();
  if (!/^\d+$/.test(portText)) {
    return { ok: false, error: t.invalidPort };
  }
  const portNum = Number(portText);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    return { ok: false, error: t.invalidPort };
  }
  const username = draft.username.trim();
  if (!username || username.startsWith("-") || !SAFE_USER_PATTERN.test(username)) {
    return { ok: false, error: t.invalidUsername };
  }
  return { ok: true, address, port: String(portNum), username };
}

function validateDraft(
  draft: ServerDraft,
): { ok: true; value: ServerDraft } | { ok: false; error: string } {
  const name = draft.name.trim();
  if (!name) {
    return { ok: false, error: t.invalidName };
  }
  const endpoint = validateEndpoint(draft);
  if (!endpoint.ok) return endpoint;
  return {
    ok: true,
    value: {
      name,
      address: endpoint.address,
      port: endpoint.port,
      username: endpoint.username,
    },
  };
}

function formatEndpoint(address: string, port: string): string {
  const host = address.includes(":") && !address.startsWith("[") ? `[${address}]` : address;
  return `${host}:${port}`;
}

function buildSshCommand(username: string, address: string, port: string): string {
  return port === "22" ? `ssh ${username}@${address}` : `ssh -p ${port} ${username}@${address}`;
}

export function AdvancedSettings({ enabled }: { enabled: boolean }) {
  const prefix = useId();
  const servers = useSettingsStore((s) => s.sshServers);
  const settingsError = useSettingsStore((s) => s.error);
  const patchSettings = useSettingsStore((s) => s.patch);
  const [selected, setSelected] = useState<SshServerConfig | "new" | null>(null);
  const [draft, setDraft] = useState<ServerDraft>(empty);
  const [password, setPassword] = useState("");
  const [notice, setNotice] = useState("");
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const dialogSessionRef = useRef(0);
  const creating = selected === "new";
  const editingServer = selected && selected !== "new" ? selected : null;

  useEffect(() => {
    if (!enabled) {
      dialogSessionRef.current += 1;
      setSelected(null);
      setPassword("");
      setNotice("");
      setConfirmingDelete(false);
    }
  }, [enabled]);

  function close() {
    dialogSessionRef.current += 1;
    setSelected(null);
    setPassword("");
    setNotice("");
    setConfirmingDelete(false);
  }

  function open(server: SshServerConfig | "new") {
    dialogSessionRef.current += 1;
    setDraft(
      server === "new"
        ? empty
        : {
            name: server.name,
            address: server.address,
            port: server.port,
            username: server.username,
          },
    );
    setPassword("");
    setNotice("");
    setConfirmingDelete(false);
    setSelected(server);
  }

  async function saveServers(next: SshServerConfig[]): Promise<boolean> {
    setSubmitting(true);
    try {
      return await patchSettings({ sshServers: next });
    } finally {
      setSubmitting(false);
    }
  }

  const isDirty = editingServer
    ? draft.name.trim() !== editingServer.name ||
      draft.address.trim() !== editingServer.address ||
      draft.port.trim() !== editingServer.port ||
      draft.username.trim() !== editingServer.username
    : false;

  async function handleSaveEdits(): Promise<boolean> {
    if (!enabled || !editingServer || submitting) return false;
    const validated = validateDraft(draft);
    if (!validated.ok) {
      setNotice(validated.error);
      return false;
    }
    const session = dialogSessionRef.current;
    const updated: SshServerConfig = { id: editingServer.id, ...validated.value };
    const ok = await saveServers(servers.map((s) => (s.id === editingServer.id ? updated : s)));
    if (ok && session === dialogSessionRef.current) {
      setSelected(updated);
      setDraft(validated.value);
      setNotice(t.saved);
    }
    return ok;
  }

  async function handleLoginOrCreate() {
    if (!enabled || submitting) return;
    const validated = validateDraft(draft);
    if (!validated.ok) {
      setNotice(validated.error);
      return;
    }
    const session = dialogSessionRef.current;
    if (creating) {
      const ok = await saveServers([...servers, { ...validated.value, id: crypto.randomUUID() }]);
      if (ok && session === dialogSessionRef.current) close();
      return;
    }
    if (editingServer && isDirty) {
      const updated: SshServerConfig = { id: editingServer.id, ...validated.value };
      const ok = await saveServers(servers.map((s) => (s.id === editingServer.id ? updated : s)));
      if (!ok) {
        if (session === dialogSessionRef.current) setPassword("");
        return;
      }
      if (session !== dialogSessionRef.current) return;
      setSelected(updated);
      setDraft(validated.value);
    }
    setPassword("");
    setNotice(t.unavailable);
  }

  function copySshCommand() {
    const endpoint = validateEndpoint(draft);
    if (!endpoint.ok) {
      setNotice(endpoint.error);
      return;
    }
    const cmd = buildSshCommand(endpoint.username, endpoint.address, endpoint.port);
    const clipboard = navigator.clipboard;
    if (!clipboard?.writeText) {
      setNotice(t.copyFailed);
      return;
    }
    clipboard.writeText(cmd).then(
      () => setNotice(t.copiedCommand.replace("{cmd}", cmd)),
      () => setNotice(t.copyFailed),
    );
  }

  const dialogOpen = enabled && selected !== null;

  return (
    <div className="flex flex-col gap-7">
      {!dialogOpen && settingsError && <SettingsAlert message={settingsError} />}

      <fieldset
        disabled={!enabled}
        aria-label={t.title}
        className={cn(
          "min-w-0 transition-[opacity,filter] duration-200 motion-reduce:transition-none",
          !enabled && "opacity-50 grayscale",
        )}
      >
        <Section
          title={t.title}
          description={enabled ? t.hint : t.disabledHint}
          action={
            <button type="button" className={buttonClass} onClick={() => open("new")}>
              <Icon name="plus" size="sm" />
              {t.create}
            </button>
          }
        >
          {servers.length === 0 ? (
            <div className="flex flex-col items-center gap-1.5 px-4 py-8 text-center">
              <span
                aria-hidden="true"
                className="grid size-10 place-items-center rounded-xl bg-black/[0.04] text-muted ring-1 ring-inset ring-black/[0.05] dark:bg-white/[0.06] dark:ring-white/[0.07]"
              >
                <Icon name="server" size="md" />
              </span>
              <p className="mt-1 text-sm font-medium text-fg">{t.emptyTitle}</p>
              <p className="text-xs text-muted">{enabled ? t.emptyHint : t.disabledHint}</p>
            </div>
          ) : (
            servers.map((server) => (
              <button
                key={server.id}
                type="button"
                className="group flex w-full cursor-pointer items-center gap-3.5 px-4 py-3.5 text-left transition-colors duration-150 enabled:hover:bg-black/[0.025] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/45 disabled:cursor-not-allowed dark:enabled:hover:bg-white/[0.03]"
                onClick={() => open(server)}
              >
                <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-black/[0.045] text-muted ring-1 ring-inset ring-black/[0.05] dark:bg-white/[0.06] dark:ring-white/[0.07]">
                  <Icon name="server" size="sm" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium text-fg">{server.name}</span>
                  <span className="mt-0.5 block font-mono text-xs break-all text-muted">
                    {server.username}@{formatEndpoint(server.address, server.port)}
                  </span>
                </span>
                <StatusPill tone="neutral">{t.disconnected}</StatusPill>
                <Icon
                  name="chevron-right"
                  size="sm"
                  className="shrink-0 text-muted transition-transform duration-150 group-enabled:group-hover:translate-x-0.5 motion-reduce:transition-none"
                />
              </button>
            ))
          )}
        </Section>
      </fieldset>

      <GlassDialog
        open={dialogOpen}
        onOpenChange={(openState) => {
          if (!openState && !submitting) close();
        }}
      >
        <GlassDialogContent>
          <GlassDialogTitle>
            {creating ? t.create : editingServer?.name || t.editTitle}
          </GlassDialogTitle>
          <GlassDialogDescription>{t.dialogHint}</GlassDialogDescription>
          <form
            className="mt-4 space-y-3"
            onSubmit={(event) => {
              event.preventDefault();
              void handleLoginOrCreate();
            }}
          >
            {(["name", "address", "port", "username"] as const).map((field) => (
              <div key={field}>
                <label
                  htmlFor={prefix + field}
                  className="mb-1 block text-xs font-medium text-muted"
                >
                  {t[field]}
                </label>
                <input
                  id={prefix + field}
                  className={fieldClass}
                  value={draft[field]}
                  disabled={submitting}
                  required
                  type={field === "port" ? "number" : "text"}
                  min={field === "port" ? 1 : undefined}
                  max={field === "port" ? 65535 : undefined}
                  autoComplete="off"
                  onChange={(event) => {
                    setConfirmingDelete(false);
                    setNotice("");
                    setDraft({ ...draft, [field]: event.target.value });
                  }}
                />
              </div>
            ))}
            {!creating && (
              <div>
                <label
                  htmlFor={`${prefix}password`}
                  className="mb-1 block text-xs font-medium text-muted"
                >
                  {t.password}
                </label>
                <input
                  id={`${prefix}password`}
                  type="password"
                  value={password}
                  disabled={submitting}
                  autoComplete="off"
                  className={fieldClass}
                  onChange={(event) => setPassword(event.target.value)}
                />
              </div>
            )}
            {settingsError && <SettingsAlert message={settingsError} />}
            {notice && (
              <p role="status" className="text-sm text-muted">
                {notice}
              </p>
            )}
            <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
              {!creating && editingServer && (
                <>
                  <div className="mr-auto flex items-center gap-1.5">
                    {confirmingDelete ? (
                      <>
                        <button
                          type="button"
                          disabled={submitting}
                          className={settingsDangerButtonClass}
                          onClick={() => {
                            void saveServers(servers.filter((s) => s.id !== editingServer.id)).then(
                              (ok) => {
                                if (ok) close();
                              },
                            );
                          }}
                        >
                          <Icon name="trash" size="xs" />
                          {t.confirmDelete}
                        </button>
                        <button
                          type="button"
                          aria-label="取消删除"
                          disabled={submitting}
                          className={buttonClass}
                          onClick={() => setConfirmingDelete(false)}
                        >
                          <Icon name="x" size="xs" />
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        disabled={submitting}
                        className={settingsDangerButtonClass}
                        onClick={() => setConfirmingDelete(true)}
                      >
                        <Icon name="trash" size="xs" />
                        {t.delete}
                      </button>
                    )}
                  </div>
                  <button
                    type="button"
                    disabled={submitting}
                    className={buttonClass}
                    onClick={copySshCommand}
                  >
                    <Icon name="copy" size="xs" />
                    {t.copyCommand}
                  </button>
                  {isDirty && (
                    <button
                      type="button"
                      disabled={submitting}
                      className={buttonClass}
                      onClick={() => {
                        void handleSaveEdits();
                      }}
                    >
                      {t.save}
                    </button>
                  )}
                </>
              )}
              <GlassDialogClose asChild>
                <button type="button" className={buttonClass}>
                  {t.cancel}
                </button>
              </GlassDialogClose>
              <button type="submit" disabled={submitting} className={settingsPrimaryButtonClass}>
                {creating ? t.add : t.login}
              </button>
            </div>
          </form>
        </GlassDialogContent>
      </GlassDialog>
    </div>
  );
}
