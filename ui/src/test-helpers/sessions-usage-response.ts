import { createEmptyCostUsageTotals } from "../../../src/infra/session-cost-usage-totals.js";

export function sessionsUsageResponse(byProvider: unknown[] = []) {
  return {
    sessions: [],
    totals: createEmptyCostUsageTotals(),
    aggregates: { byProvider, byModel: [], modelDaily: [], daily: [] },
  };
}
