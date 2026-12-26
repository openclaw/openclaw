import type { UsageProps } from "./types.ts";

type UsageOverviewFacts = Pick<UsageProps["data"], "totals" | "sessions" | "costDaily">;

/**
 * A report without totals, computed sessions or daily cost has not produced a
 * usable overview yet, even when the gateway already committed new usage data.
 */
export function isUsageAwaitingFirstReport(data: UsageOverviewFacts): boolean {
  return (
    !data.totals?.totalTokens &&
    !data.totals?.totalCost &&
    !data.sessions.some(
      (session) =>
        session.usage?.computedAt !== undefined ||
        session.usage?.totalTokens ||
        session.usage?.totalCost,
    ) &&
    !data.costDaily.some((day) => day.totalTokens || day.totalCost)
  );
}
