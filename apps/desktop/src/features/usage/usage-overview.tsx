import type { UsageOverview } from "@primus/protocol";
import type { ReactNode } from "react";
import { Icon, type IconName } from "@/components/icons";
import { strings } from "@/lib/strings";
import { formatCost, formatCount, formatPercent } from "./usage-format";

const t = strings.settings.usage;

function OverviewCard({
  label,
  icon,
  value,
  exactValue,
  meter,
  children,
}: {
  label: string;
  icon: IconName;
  value: string;
  exactValue?: string;
  meter?: number | null;
  children?: ReactNode;
}) {
  return (
    <div className="settings-card flex min-h-28 min-w-0 flex-col rounded-2xl px-3.5 py-3 sm:px-4">
      <dt className="flex items-center justify-between gap-2 text-xs font-medium text-muted">
        <span>{label}</span>
        <Icon name={icon} size="sm" className="shrink-0" />
      </dt>
      <dd className="mt-1.5 flex flex-1 flex-col gap-2">
        <span
          data-tooltip={exactValue === value ? undefined : exactValue}
          className="break-words text-2xl font-semibold leading-tight tracking-tight text-fg tabular-nums"
        >
          {value}
        </span>
        {meter != null && (
          <div aria-hidden="true" className="h-1 w-full overflow-hidden rounded-full bg-track">
            <div
              className="h-full rounded-full bg-fg"
              style={{ width: `${Math.max(0, Math.min(1, meter)) * 100}%` }}
            />
          </div>
        )}
        {children && <div className="mt-auto text-2xs text-muted tabular-nums">{children}</div>}
      </dd>
    </div>
  );
}

export function UsageOverviewCards({ overview }: { overview?: UsageOverview }) {
  const calls = overview?.calls ?? null;
  const success = overview?.successfulCalls ?? null;
  const input = overview?.inputTokens ?? null;
  const output = overview?.outputTokens ?? null;
  const total = overview?.totalTokens ?? null;
  const cacheRate = overview?.cacheRate ?? null;
  const costs = overview?.costs ?? [];
  const cost = costs[0];
  const inputShare =
    input !== null && output !== null && input + output > 0 ? input / (input + output) : null;

  return (
    <dl aria-label={t.overview} className="grid grid-cols-2 gap-2.5 @min-[620px]:grid-cols-4">
      <OverviewCard
        label={t.callCount}
        icon="activity"
        value={formatCount(calls, true)}
        exactValue={formatCount(calls)}
        meter={success !== null && calls ? success / calls : null}
      >
        {success !== null && t.successfulOf.replace("{count}", formatCount(success, true))}
      </OverviewCard>
      <OverviewCard
        label={t.tokenUsage}
        icon="layers"
        value={formatCount(total, true)}
        exactValue={formatCount(total)}
        meter={inputShare}
      >
        {total !== null &&
          t.tokenBreakdown
            .replace("{input}", formatCount(input, true))
            .replace("{output}", formatCount(output, true))}
      </OverviewCard>
      <OverviewCard
        label={t.cacheRate}
        icon="bolt"
        value={formatPercent(cacheRate)}
        meter={cacheRate}
      />
      <OverviewCard
        label={t.cost}
        icon="coins"
        value={
          costs.length > 1 ? t.multipleCurrencies : cost ? formatCost(cost, true) : t.unavailable
        }
        exactValue={costs.length === 1 && cost ? formatCost(cost) : undefined}
      >
        {costs.length > 1 ? (
          <ul>
            {costs.map((item) => (
              <li key={item.currency}>
                {formatCost(item)}
                {item.estimated ? ` · ${t.estimate}` : ""}
              </li>
            ))}
          </ul>
        ) : cost?.estimated ? (
          t.includesEstimates
        ) : null}
      </OverviewCard>
    </dl>
  );
}
