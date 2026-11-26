// biome-ignore-all lint/a11y/noRedundantRoles: 窄窗改用网格布局，显式角色让屏幕阅读器保留表格语义。
import { USAGE_CALLS_PAGE_SIZE, type UsageCall, type UsageCallsPage } from "@primus/protocol";
import type { ReactNode } from "react";
import { useRef } from "react";
import { Icon } from "@/components/icons";
import {
  Section,
  SettingsAlert,
  StatusPill,
  settingsButtonClass,
} from "@/features/settings/settings-section";
import { strings } from "@/lib/strings";
import { cn } from "@/lib/utils";
import { formatCost, formatCount, formatPercent, formatSpeed, integerFmt } from "./usage-format";

const t = strings.settings.usage;
const dateTimeFmt = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short" });
const statuses = { success: t.success, failed: t.failed, cancelled: t.cancelled };
const tones = { success: "success", failed: "danger", cancelled: "neutral" } as const;
const columns = [
  { label: t.model, width: 20 },
  { label: t.input, width: 10, numeric: true },
  { label: t.output, width: 10, numeric: true },
  { label: t.total, width: 10, numeric: true },
  { label: t.speed, width: 13, numeric: true },
  { label: t.rowCacheRate, width: 10, numeric: true },
  { label: t.rowCost, width: 15 },
  { label: t.status, width: 12 },
] as const;

function CallCell({
  label,
  numeric,
  className,
  children,
}: {
  label: string;
  numeric?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <td
      role="cell"
      className={cn(
        "min-w-0 wrap-anywhere text-muted @xl:px-2.5 @xl:py-2.5",
        numeric && "@xl:text-right",
        className,
      )}
    >
      <span aria-hidden="true" className="mb-0.5 block text-2xs text-muted @xl:hidden">
        {label}
      </span>
      {children}
    </td>
  );
}

export function UsageCallTable({
  result,
  loading,
  error,
  filtered,
  sessionError,
  onPageChange,
  onOpenSession,
}: {
  result: UsageCallsPage | null;
  loading: boolean;
  error: boolean;
  filtered: boolean;
  sessionError: boolean;
  onPageChange: (page: number) => Promise<void>;
  onOpenSession: (session: NonNullable<UsageCall["session"]>) => void;
}) {
  const tableRef = useRef<HTMLTableElement>(null);
  const page = result?.page ?? 0;
  const total = result?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / USAGE_CALLS_PAGE_SIZE));

  async function changePage(nextPage: number) {
    await onPageChange(nextPage);
    tableRef.current?.scrollIntoView?.({ block: "start" });
  }

  return (
    <Section title={t.calls} contentClassName="@container">
      <table
        ref={tableRef}
        role="table"
        aria-label={t.calls}
        aria-busy={loading}
        className="block w-full scroll-mt-28 text-left text-xs @xl:table @xl:table-fixed"
      >
        <colgroup className="hidden @xl:table-column-group">
          {columns.map(({ label, width }) => (
            <col key={label} style={{ width: `${width}%` }} />
          ))}
        </colgroup>
        <thead role="rowgroup" className="sr-only bg-hover text-muted @xl:not-sr-only">
          <tr role="row">
            {columns.map((column) => (
              <th
                key={column.label}
                role="columnheader"
                scope="col"
                className={cn("px-2.5 py-2 font-medium", "numeric" in column && "text-right")}
              >
                {column.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody
          role="rowgroup"
          className="block divide-y divide-border tabular-nums @xl:table-row-group"
        >
          {!result?.calls.length && (
            <tr role="row" className="block @xl:table-row">
              <td
                role="cell"
                colSpan={columns.length}
                className="block px-4 py-8 text-center text-sm text-muted @xl:table-cell"
              >
                {loading
                  ? t.loading
                  : error
                    ? t.unavailable
                    : filtered
                      ? t.noMatchingCalls
                      : t.noData}
              </td>
            </tr>
          )}
          {result?.calls.map((call) => {
            const session = call.session;
            return (
              <tr
                key={call.id}
                role="row"
                className="grid grid-cols-2 gap-x-4 gap-y-2.5 p-3 @xs:grid-cols-3 @xl:table-row @xl:p-0 @xl:hover:bg-hover/50"
              >
                <td role="cell" className="min-w-0 @xs:col-span-2 @xl:px-2.5 @xl:py-2.5">
                  {session ? (
                    <button
                      type="button"
                      className="block max-w-full cursor-pointer truncate rounded-sm text-left font-medium text-fg hover:underline focus-visible:outline-2 focus-visible:outline-accent"
                      data-tooltip={call.model}
                      onClick={() => onOpenSession(session)}
                    >
                      {call.model}
                    </button>
                  ) : (
                    <span className="block truncate font-medium text-fg" data-tooltip={call.model}>
                      {call.model}
                    </span>
                  )}
                  <time
                    dateTime={new Date(call.timestamp).toISOString()}
                    className="mt-0.5 block text-2xs text-muted"
                  >
                    {dateTimeFmt.format(call.timestamp)}
                    {call.subagent && <span className="ml-1.5">{t.subagentCall}</span>}
                  </time>
                </td>
                <CallCell label={t.input} numeric>
                  {formatCount(call.input)}
                </CallCell>
                <CallCell label={t.output} numeric>
                  {formatCount(call.output)}
                </CallCell>
                <CallCell label={t.total} numeric className="font-medium text-fg">
                  {formatCount(call.total)}
                </CallCell>
                <CallCell label={t.speed} numeric>
                  {formatSpeed(call.tokensPerSecond)}
                </CallCell>
                <CallCell label={t.rowCacheRate} numeric>
                  {formatPercent(call.cacheRate)}
                </CallCell>
                <CallCell label={t.rowCost}>
                  {call.cost ? (
                    <>
                      <span>{formatCost(call.cost)}</span>
                      {call.cost.estimated && <span className="block text-2xs">{t.estimate}</span>}
                    </>
                  ) : (
                    t.unavailable
                  )}
                </CallCell>
                <td
                  role="cell"
                  className="col-start-2 row-start-1 justify-self-end @xs:col-start-3 @xl:px-2.5 @xl:py-2.5"
                >
                  <StatusPill
                    tone={tones[call.status]}
                    className="whitespace-nowrap px-2 py-0.5 text-2xs"
                  >
                    {statuses[call.status]}
                  </StatusPill>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {total > 0 && (
        <nav
          aria-label={t.pagination}
          className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5"
        >
          <span aria-live="polite" className="text-xs text-muted tabular-nums">
            {t.callPage
              .replace("{page}", String(page + 1))
              .replace("{pages}", String(pages))
              .replace("{total}", integerFmt.format(total))}
          </span>
          {pages > 1 && (
            <div className="flex gap-2">
              <button
                type="button"
                disabled={loading || page === 0}
                onClick={() => void changePage(page - 1)}
                className={settingsButtonClass}
              >
                <Icon name="chevron-left" size="xs" />
                {t.previousPage}
              </button>
              <button
                type="button"
                disabled={loading || page + 1 >= pages}
                onClick={() => void changePage(page + 1)}
                className={settingsButtonClass}
              >
                {t.nextPage}
                <Icon name="chevron-right" size="xs" />
              </button>
            </div>
          )}
        </nav>
      )}
      {(error || sessionError) && (
        <div className="p-3">
          <SettingsAlert message={error ? t.loadFailed : t.sessionUnavailable} />
        </div>
      )}
    </Section>
  );
}
