"use client";

// 知识库页：卡片网格 + 四个弹窗（所有文件、新建知识库、删除确认、账号设置）。
// 账号、列表、各弹窗的状态分别在 useKnowledgeAuth / useKnowledgeBases / 各弹窗组件内部，
// 输入框按键只会重渲染所在弹窗，不会牵动整张卡片网格。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "@/components/icons";
import {
  GlassDialog,
  GlassDialogContent,
  GlassDialogDescription,
  GlassDialogTitle,
} from "@/components/ui/glass-dialog";
import {
  GlassPopover,
  GlassPopoverContent,
  GlassPopoverItem,
  GlassPopoverSeparator,
  GlassPopoverTrigger,
} from "@/components/ui/glass-popover";
import { Tooltip } from "@/components/ui/tooltip";
import {
  SettingsAlert,
  settingsButtonClass,
  settingsDangerButtonClass,
} from "@/features/settings/settings-section";
import type { KnowledgeAuthStatus, KnowledgeLoginInput } from "@/lib/platform";
import { strings } from "@/lib/strings";
import { cn } from "@/lib/utils";
import { AuthDialog } from "./auth-dialog";
import { CreateKbDialog } from "./create-kb-dialog";
import { KnowledgeDocsDialog } from "./knowledge-docs-dialog";
import { fillTemplate, type KnowledgeBaseItem } from "./knowledge-utils";
import { useKnowledgeAuth } from "./use-knowledge-auth";
import { useKnowledgeBases } from "./use-knowledge-bases";

const t = strings.knowledge;
const tc = t.cardMenu;
const tCreate = t.createDialog;

export interface KnowledgeViewProps {
  settingsOpen?: boolean;
  onSettingsOpenChange?: (open: boolean) => void;
  createOpen?: boolean;
  onCreateOpenChange?: (open: boolean) => void;
  refreshTrigger?: number;
}

export function KnowledgeView({
  settingsOpen,
  onSettingsOpenChange,
  createOpen,
  onCreateOpenChange,
  refreshTrigger = 0,
}: KnowledgeViewProps = {}) {
  const [internalSettingsOpen, setInternalSettingsOpen] = useState(false);
  const dialogOpen = settingsOpen ?? internalSettingsOpen;
  const setDialogOpen = useCallback(
    (next: boolean) => {
      if (onSettingsOpenChange) onSettingsOpenChange(next);
      else setInternalSettingsOpen(next);
    },
    [onSettingsOpenChange],
  );

  const [internalCreateOpen, setInternalCreateOpen] = useState(false);
  const createDialogOpen = createOpen ?? internalCreateOpen;
  const setCreateDialogOpen = useCallback(
    (next: boolean) => {
      if (onCreateOpenChange) onCreateOpenChange(next);
      else setInternalCreateOpen(next);
    },
    [onCreateOpenChange],
  );

  const {
    bases,
    loadingBases,
    basesError,
    pinningId,
    deletingId,
    loadBases,
    resetBases,
    togglePin,
    deleteBase,
  } = useKnowledgeBases();

  const [activeKbId, setActiveKbId] = useState<string | null>(null);
  const [deletingTarget, setDeletingTarget] = useState<KnowledgeBaseItem | null>(null);
  // 账号变化时递增：新建弹窗随之重新挂载，旧账号拉到的模型列表不会带到新账号
  const [accountEpoch, setAccountEpoch] = useState(0);
  // 登录状态检查中点了页头刷新：等检查结束再决定是拉列表还是弹出登录
  const pendingRefreshRef = useRef(false);

  const handleAuthResolved = useCallback(
    (status: KnowledgeAuthStatus | null) => {
      const pending = pendingRefreshRef.current;
      pendingRefreshRef.current = false;
      // 未登录或登录已过期：不拉列表（必然 401），顶部提示引导打开账号弹窗
      if (status && (!status.loggedIn || status.needsRelogin)) {
        if (pending) setDialogOpen(true);
        return;
      }
      void loadBases();
    },
    [loadBases, setDialogOpen],
  );

  const { authStatus, checkingAuth, submittingLogin, loggingOut, login, logout } = useKnowledgeAuth(
    { onResolved: handleAuthResolved },
  );

  // 响应页头右上角刷新按钮触发
  const lastRefreshTrigger = useRef(refreshTrigger);
  useEffect(() => {
    if (refreshTrigger === lastRefreshTrigger.current) return;
    lastRefreshTrigger.current = refreshTrigger;
    if (checkingAuth) {
      pendingRefreshRef.current = true;
      return;
    }
    if (authStatus && (!authStatus.loggedIn || authStatus.needsRelogin)) {
      setDialogOpen(true);
      return;
    }
    void loadBases();
  }, [refreshTrigger, checkingAuth, authStatus, loadBases, setDialogOpen]);

  /** 退出登录 / 切换账号：清掉旧账号的列表、打开的弹窗与在途请求 */
  const resetAccountState = useCallback(() => {
    resetBases();
    setActiveKbId(null);
    setDeletingTarget(null);
    setAccountEpoch((n) => n + 1);
  }, [resetBases]);

  const handleLogin = useCallback(
    async (input: KnowledgeLoginInput) => {
      await login(input);
      resetAccountState();
      setDialogOpen(false);
      void loadBases();
    },
    [login, resetAccountState, setDialogOpen, loadBases],
  );

  const handleLogout = useCallback(async () => {
    await logout();
    resetAccountState();
    setDialogOpen(false);
  }, [logout, resetAccountState, setDialogOpen]);

  const handleConfirmDelete = async () => {
    if (!deletingTarget || deletingId) return;
    const target = deletingTarget;
    const ok = await deleteBase(target);
    if (ok && activeKbId === target.id) setActiveKbId(null);
    setDeletingTarget(null);
  };

  const activeKb = useMemo(
    () => bases.find((kb) => kb.id === activeKbId) ?? null,
    [bases, activeKbId],
  );

  const needsLoginForCreate = authStatus !== null && !authStatus.loggedIn;
  const needsRelogin = authStatus?.loggedIn === true && authStatus.needsRelogin === true;
  const deletingKb = deletingId !== null;

  return (
    <div className="flex flex-col gap-5">
      {needsRelogin && (
        <SettingsAlert
          message={
            <span className="flex flex-wrap items-center justify-between gap-3">
              <span>{t.needsRelogin}</span>
              <button
                type="button"
                onClick={() => setDialogOpen(true)}
                className={cn(settingsButtonClass, "h-7 shrink-0 px-2.5 text-xs")}
              >
                <Icon name="log-in" size="xs" />
                <span>{t.reloginAction}</span>
              </button>
            </span>
          }
        />
      )}
      {authStatus?.insecure && (
        <SettingsAlert tone="neutral" role="status" message={t.insecureNotice} />
      )}
      {basesError && (
        <SettingsAlert
          message={
            <span className="flex flex-wrap items-center justify-between gap-3">
              <span>{basesError}</span>
              <span className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  onClick={() => void loadBases()}
                  className={cn(settingsButtonClass, "h-7 px-2.5 text-xs")}
                >
                  <Icon name="refresh" size="xs" />
                  <span>{t.retry}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setDialogOpen(true)}
                  className={cn(settingsButtonClass, "h-7 px-2.5 text-xs")}
                >
                  <Icon name="settings" size="xs" />
                  <span>{t.settingsAction}</span>
                </button>
              </span>
            </span>
          }
        />
      )}

      {(checkingAuth || loadingBases) && bases.length === 0 ? (
        <div
          role="status"
          aria-busy="true"
          className="settings-card flex min-h-[260px] flex-col items-center justify-center gap-2.5 rounded-2xl px-6 py-12 text-sm text-muted"
        >
          <Icon name="loader" size="md" className="session-spinner text-muted" />
          <span>{t.loadingBases}</span>
        </div>
      ) : bases.length === 0 ? (
        <div className="settings-card flex min-h-[260px] flex-col items-center justify-center gap-1.5 rounded-2xl px-6 py-12 text-center">
          <span
            aria-hidden="true"
            className="grid size-11 place-items-center rounded-xl bg-black/[0.04] text-muted ring-1 ring-inset ring-black/[0.05] dark:bg-white/[0.06] dark:ring-white/[0.08]"
          >
            <Icon name="folder" size="md" />
          </span>
          <p className="mt-2 text-sm font-medium text-fg">{t.emptyBases}</p>
          <p className="text-xs leading-relaxed text-muted">{t.emptyBasesHint}</p>
        </div>
      ) : (
        <div
          aria-busy={loadingBases}
          className="grid min-w-0 grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-3"
        >
          {bases.map((kb) => (
            <KnowledgeCard
              key={kb.id}
              kb={kb}
              pinning={pinningId === kb.id}
              onOpen={() => setActiveKbId(kb.id)}
              onTogglePin={() => void togglePin(kb)}
              onDelete={() => setDeletingTarget(kb)}
            />
          ))}
        </div>
      )}

      <KnowledgeDocsDialog kb={activeKb} onClose={() => setActiveKbId(null)} />

      <CreateKbDialog
        key={accountEpoch}
        open={createDialogOpen}
        onOpenChange={setCreateDialogOpen}
        needsLogin={needsLoginForCreate}
        bases={bases}
        onOpenSettings={() => setDialogOpen(true)}
        onCreated={loadBases}
      />

      {/* 删除知识库二次确认弹窗 */}
      <GlassDialog
        open={deletingTarget !== null}
        onOpenChange={(next) => {
          if (!next && !deletingKb) setDeletingTarget(null);
        }}
      >
        <GlassDialogContent>
          <GlassDialogTitle>{tc.delete}</GlassDialogTitle>
          <GlassDialogDescription>
            {deletingTarget
              ? fillTemplate(tc.deleteConfirmBody, { name: deletingTarget.name })
              : ""}
          </GlassDialogDescription>
          <div className="mt-5 flex items-center justify-end gap-2">
            <button
              type="button"
              disabled={deletingKb}
              onClick={() => setDeletingTarget(null)}
              className={settingsButtonClass}
            >
              {tCreate.cancel}
            </button>
            <button
              type="button"
              disabled={deletingKb}
              onClick={() => void handleConfirmDelete()}
              className={settingsDangerButtonClass}
            >
              <Icon
                name={deletingKb ? "loader" : "trash"}
                size="sm"
                className={cn(deletingKb && "session-spinner")}
              />
              <span>{tc.confirmDelete}</span>
            </button>
          </div>
        </GlassDialogContent>
      </GlassDialog>

      {/* 右上角「设置」按钮打开的知识库账号配置弹窗 */}
      <AuthDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        authStatus={authStatus}
        submittingLogin={submittingLogin}
        loggingOut={loggingOut}
        onLogin={handleLogin}
        onLogout={handleLogout}
      />
    </div>
  );
}

function KnowledgeCard({
  kb,
  pinning,
  onOpen,
  onTogglePin,
  onDelete,
}: {
  kb: KnowledgeBaseItem;
  pinning: boolean;
  onOpen: () => void;
  onTogglePin: () => void;
  onDelete: () => void;
}) {
  // 标题括号里固定显示分块数（后端未返回时不显示），底部徽标是文档数；两者都带读屏标签与悬停提示
  const chunkLabel =
    kb.chunkCount !== undefined ? fillTemplate(t.chunkCountLabel, { count: kb.chunkCount }) : null;
  const docLabel = fillTemplate(t.docCountLabel, { count: kb.docCount });
  return (
    <article className="settings-card group relative flex flex-col rounded-2xl transition-[box-shadow,transform] duration-150 hover:shadow-[0_6px_18px_-6px_rgb(0_0_0/0.1)] motion-reduce:transition-none">
      <button
        type="button"
        onClick={onOpen}
        className="flex flex-1 cursor-pointer flex-col rounded-2xl px-3.5 py-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/45"
      >
        <div className="flex items-center gap-2.5 pr-14">
          <span
            aria-hidden="true"
            className="grid size-8 shrink-0 place-items-center rounded-lg bg-accent/10 text-accent dark:bg-accent/15"
          >
            <Icon name="folder" size="sm" />
          </span>
          <div className="flex min-w-0 flex-1 items-baseline gap-1">
            <span className="truncate text-sm font-semibold tracking-tight text-fg">{kb.name}</span>
            {chunkLabel && (
              <>
                <Tooltip content={chunkLabel}>
                  <span
                    aria-hidden="true"
                    className="shrink-0 text-sm font-medium text-fg tabular-nums"
                  >
                    ({kb.chunkCount})
                  </span>
                </Tooltip>
                <span className="sr-only">{chunkLabel}</span>
              </>
            )}
          </div>
        </div>

        <p className="mt-2 line-clamp-1 text-xs text-muted">
          {kb.description || t.emptyDescription}
        </p>

        <div className="mt-2.5 flex items-center gap-1.5 border-t border-black/[0.055] pt-2.5 dark:border-white/[0.06]">
          <Tooltip content={docLabel}>
            <span className="inline-flex items-center gap-1 rounded-md bg-black/[0.04] px-1.5 py-0.5 text-2xs font-medium text-muted tabular-nums dark:bg-white/[0.07]">
              <Icon name="file-text" size="xs" />
              <span aria-hidden="true">{kb.docCount}</span>
              <span className="sr-only">{docLabel}</span>
            </span>
          </Tooltip>
          {kb.vlmEnabled && (
            <span className="inline-flex items-center justify-center rounded-md bg-warning/10 px-1.5 py-0.5 text-warning dark:bg-warning/15">
              <Icon name="image" size="xs" label={tc.multimodalEnabled} />
            </span>
          )}
          {kb.graphEnabled && (
            <span className="inline-flex items-center justify-center rounded-md bg-accent/10 px-1.5 py-0.5 text-accent dark:bg-accent/15">
              <Icon name="git-branch" size="xs" label={tc.graphEnabled} />
            </span>
          )}
        </div>
      </button>

      {/* 卡片右上角：置顶与更多操作 */}
      <div className="absolute top-2.5 right-2.5 z-10 flex items-center gap-0.5">
        <Tooltip content={kb.pinned ? tc.unpin : tc.pin}>
          <button
            type="button"
            aria-label={kb.pinned ? tc.unpin : tc.pin}
            aria-pressed={kb.pinned}
            aria-busy={pinning}
            disabled={pinning}
            onClick={(e) => {
              e.stopPropagation();
              onTogglePin();
            }}
            className={cn(
              "inline-flex size-7 cursor-pointer items-center justify-center rounded-lg transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/45",
              kb.pinned
                ? "bg-warning/15 text-warning hover:bg-warning/20 dark:bg-warning/20"
                : "text-muted hover:bg-hover hover:text-fg",
            )}
          >
            <Icon
              name={pinning ? "loader" : "pin"}
              size="sm"
              className={cn(pinning && "session-spinner")}
            />
          </button>
        </Tooltip>

        <GlassPopover>
          <GlassPopoverTrigger asChild>
            <button
              type="button"
              aria-label={tc.moreAriaLabel}
              className="inline-flex size-7 cursor-pointer items-center justify-center rounded-lg text-muted transition-colors hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/45"
            >
              <Icon name="more" size="sm" />
            </button>
          </GlassPopoverTrigger>
          <GlassPopoverContent align="end" minWidth={168}>
            <GlassPopoverItem
              icon={<Icon name="folder-open" size="sm" />}
              label={tc.openFiles}
              onSelect={onOpen}
            />
            <GlassPopoverItem
              icon={<Icon name="pin" size="sm" />}
              label={kb.pinned ? tc.unpin : tc.pin}
              onSelect={onTogglePin}
            />
            <GlassPopoverSeparator />
            <GlassPopoverItem
              destructive
              icon={<Icon name="trash" size="sm" />}
              label={tc.delete}
              onSelect={onDelete}
            />
          </GlassPopoverContent>
        </GlassPopover>
      </div>
    </article>
  );
}
