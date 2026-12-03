"use client";

// 页头「设置」打开的知识库账号弹窗：登录 / 切换账号 / 退出登录 / 自定义服务地址。
// 表单状态只在弹窗由关到开时初始化一次，后台状态刷新不会清空用户正在输入的内容。
import { useEffect, useId, useRef, useState } from "react";
import { Icon } from "@/components/icons";
import {
  GlassDialog,
  GlassDialogContent,
  GlassDialogDescription,
  GlassDialogTitle,
} from "@/components/ui/glass-dialog";
import {
  SettingsAlert,
  StatusPill,
  settingsButtonClass,
  settingsDangerButtonClass,
  settingsInputClass,
  settingsPrimaryButtonClass,
} from "@/features/settings/settings-section";
import type { KnowledgeAuthStatus, KnowledgeLoginInput } from "@/lib/platform";
import { strings } from "@/lib/strings";
import { cn } from "@/lib/utils";
import { errorMessage, fillTemplate } from "./knowledge-utils";

const t = strings.knowledge;
const td = t.authDialog;

const customBaseUrlOf = (status: KnowledgeAuthStatus | null): string =>
  status && status.baseUrl !== status.defaultBaseUrl ? status.baseUrl : "";

/**
 * 组装登录参数。服务地址留空（含点了「恢复默认」）时显式传默认地址，
 * 后端据此把已保存的自定义地址重置为默认；不传会沿用旧的自定义地址。
 */
export function buildLoginInput(
  email: string,
  password: string,
  baseUrl: string,
  authStatus: KnowledgeAuthStatus | null,
): KnowledgeLoginInput {
  const trimmedUrl = baseUrl.trim();
  const effectiveUrl = trimmedUrl || authStatus?.defaultBaseUrl?.trim() || "";
  return {
    email: email.trim(),
    password,
    ...(effectiveUrl ? { baseUrl: effectiveUrl } : {}),
  };
}

export interface AuthDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  authStatus: KnowledgeAuthStatus | null;
  submittingLogin: boolean;
  loggingOut: boolean;
  /** 登录成功后由调用方关闭弹窗；失败时抛出 */
  onLogin: (input: KnowledgeLoginInput) => Promise<void>;
  /** 退出成功后由调用方关闭弹窗；失败时抛出 */
  onLogout: () => Promise<void>;
}

export function AuthDialog({
  open,
  onOpenChange,
  authStatus,
  submittingLogin,
  loggingOut,
  onLogin,
  onLogout,
}: AuthDialogProps) {
  const formId = useId();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [showAdvancedUrl, setShowAdvancedUrl] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const prevOpenRef = useRef(false);
  const touchedRef = useRef(false);
  const authStatusRef = useRef(authStatus);
  authStatusRef.current = authStatus;
  const busyAuth = submittingLogin || loggingOut;

  // 仅在弹窗由关到开时初始化表单
  useEffect(() => {
    const justOpened = open && !prevOpenRef.current;
    prevOpenRef.current = open;
    if (!justOpened) return;
    const status = authStatusRef.current;
    touchedRef.current = false;
    setAuthError(null);
    setPassword("");
    setEmail(status?.email ?? "");
    const custom = customBaseUrlOf(status);
    setBaseUrl(custom);
    setShowAdvancedUrl(Boolean(custom));
  }, [open]);

  // 弹窗打开时账号状态才返回（检查中打开）：用户还没动过表单才补填，不覆盖已输入内容
  useEffect(() => {
    if (!open || !authStatus || touchedRef.current) return;
    setEmail((prev) => prev || (authStatus.email ?? ""));
    const custom = customBaseUrlOf(authStatus);
    if (custom) {
      setBaseUrl((prev) => prev || custom);
      setShowAdvancedUrl(true);
    }
  }, [open, authStatus]);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busyAuth) return;
    setAuthError(null);
    try {
      await onLogin(buildLoginInput(email, password, baseUrl, authStatus));
      setPassword("");
    } catch (e) {
      setAuthError(errorMessage(e, td.loginFailed));
    }
  };

  const handleLogout = async () => {
    if (busyAuth) return;
    setAuthError(null);
    try {
      await onLogout();
      setPassword("");
    } catch (e) {
      setAuthError(errorMessage(e, td.logoutFailed));
    }
  };

  const defaultBaseUrl = authStatus?.defaultBaseUrl?.trim() ?? "";

  return (
    <GlassDialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !busyAuth) onOpenChange(false);
      }}
    >
      <GlassDialogContent>
        <GlassDialogTitle>{td.title}</GlassDialogTitle>
        <GlassDialogDescription>{td.description}</GlassDialogDescription>

        {authStatus?.loggedIn && (
          <div className="mt-4 flex items-center justify-between gap-3 rounded-xl bg-black/[0.03] px-3.5 py-3 ring-1 ring-inset ring-black/[0.06] dark:bg-white/[0.05] dark:ring-white/[0.08]">
            <div className="flex min-w-0 items-center gap-2.5">
              <span
                aria-hidden="true"
                className="grid size-8 shrink-0 place-items-center rounded-lg bg-surface text-fg ring-1 ring-inset ring-black/[0.06] dark:bg-white/[0.08] dark:ring-white/[0.1]"
              >
                <Icon name="user" size="sm" />
              </span>
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className="truncate text-sm font-medium text-fg">
                    {authStatus.username ?? authStatus.email ?? td.currentAccount}
                  </span>
                  {authStatus.needsRelogin ? (
                    <StatusPill tone="warning">{t.needsRelogin}</StatusPill>
                  ) : (
                    <StatusPill tone="success">{t.connected}</StatusPill>
                  )}
                </div>
                {(authStatus.email || authStatus.tenantName) && (
                  <p className="mt-0.5 truncate text-xs text-muted">
                    {[authStatus.email, authStatus.tenantName].filter(Boolean).join(" · ")}
                  </p>
                )}
              </div>
            </div>
            <button
              type="button"
              disabled={busyAuth}
              onClick={() => void handleLogout()}
              className={cn(settingsDangerButtonClass, "h-7 px-2.5 text-xs")}
            >
              <Icon
                name={loggingOut ? "loader" : "log-out"}
                size="xs"
                className={cn(loggingOut && "session-spinner")}
              />
              <span>{loggingOut ? td.loggingOut : td.logout}</span>
            </button>
          </div>
        )}

        {authStatus?.loggedIn && authStatus.needsRelogin && (
          <SettingsAlert message={t.needsRelogin} className="mt-4" />
        )}
        {authStatus?.insecure && (
          <SettingsAlert tone="neutral" role="status" message={t.insecureNotice} className="mt-4" />
        )}

        {authError && <SettingsAlert message={authError} className="mt-4" />}

        <form className="mt-4 space-y-3.5" onSubmit={(e) => void handleSubmit(e)}>
          <div>
            <label
              htmlFor={`${formId}-email`}
              className="mb-1.5 block text-xs font-medium text-muted"
            >
              {td.emailLabel}
            </label>
            <input
              id={`${formId}-email`}
              type="email"
              required
              autoComplete="username"
              disabled={busyAuth}
              value={email}
              onChange={(e) => {
                touchedRef.current = true;
                setAuthError(null);
                setEmail(e.target.value);
              }}
              placeholder={td.emailPlaceholder}
              className={settingsInputClass}
            />
          </div>

          <div>
            <label
              htmlFor={`${formId}-password`}
              className="mb-1.5 block text-xs font-medium text-muted"
            >
              {td.passwordLabel}
            </label>
            <input
              id={`${formId}-password`}
              type="password"
              required
              autoComplete="current-password"
              disabled={busyAuth}
              value={password}
              onChange={(e) => {
                setAuthError(null);
                setPassword(e.target.value);
              }}
              placeholder={
                authStatus?.loggedIn ? td.reloginPasswordPlaceholder : td.passwordPlaceholder
              }
              className={settingsInputClass}
            />
          </div>

          <div className="pt-0.5">
            <button
              type="button"
              disabled={busyAuth}
              aria-expanded={showAdvancedUrl}
              aria-controls={`${formId}-base-url-section`}
              onClick={() => setShowAdvancedUrl((v) => !v)}
              className="inline-flex cursor-pointer items-center gap-1 text-xs font-medium text-muted transition-colors hover:text-fg"
            >
              <Icon name={showAdvancedUrl ? "chevron-down" : "chevron-right"} size="xs" />
              <span>{td.advancedToggle}</span>
            </button>

            {showAdvancedUrl && (
              <div id={`${formId}-base-url-section`} className="mt-2.5">
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <label htmlFor={`${formId}-base-url`} className="text-xs font-medium text-muted">
                    {td.baseUrlLabel}
                  </label>
                  {baseUrl.trim() && (
                    <button
                      type="button"
                      disabled={busyAuth}
                      onClick={() => {
                        touchedRef.current = true;
                        setBaseUrl("");
                      }}
                      className="cursor-pointer text-xs text-muted hover:text-fg"
                    >
                      {td.resetDefaultUrl}
                    </button>
                  )}
                </div>
                <input
                  id={`${formId}-base-url`}
                  type="url"
                  autoComplete="off"
                  disabled={busyAuth}
                  value={baseUrl}
                  onChange={(e) => {
                    touchedRef.current = true;
                    setAuthError(null);
                    setBaseUrl(e.target.value);
                  }}
                  placeholder={defaultBaseUrl || td.baseUrlPlaceholder}
                  className={cn(settingsInputClass, "font-mono text-xs")}
                />
                <p className="mt-1 text-2xs text-muted">
                  {defaultBaseUrl
                    ? fillTemplate(td.baseUrlHintWithDefault, { url: defaultBaseUrl })
                    : td.baseUrlHint}
                </p>
              </div>
            )}
          </div>

          <div className="flex items-center justify-end gap-2 pt-2">
            <button
              type="button"
              disabled={busyAuth}
              onClick={() => onOpenChange(false)}
              className={settingsButtonClass}
            >
              {td.cancel}
            </button>
            <button
              type="submit"
              disabled={busyAuth || !email.trim() || !password}
              className={settingsPrimaryButtonClass}
            >
              <Icon
                name={submittingLogin ? "loader" : "log-in"}
                size="sm"
                className={cn(submittingLogin && "session-spinner")}
              />
              <span>
                {submittingLogin
                  ? td.submitting
                  : authStatus?.loggedIn
                    ? td.submitRelogin
                    : td.submitLogin}
              </span>
            </button>
          </div>
        </form>
      </GlassDialogContent>
    </GlassDialog>
  );
}
