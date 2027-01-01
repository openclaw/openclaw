import { expect, it } from "vitest";
import { createEmptyCostUsageTotals } from "../../infra/session-cost-usage-totals.js";
import { buildUsageOverview } from "../../shared/usage-overview.js";
import type { SessionUsageEntry, UsageOverviewOptions } from "../../shared/usage-types.js";
import {
  createUsageOverviewReporter,
  withVisibleUsageOverviewRows,
} from "./usage-overview-report.js";

it.each([false, true])(
  "keeps confirmed search matches when history uses the remaining budget (exhausted: %s)",
  async (exhausted) => {
    const options: UsageOverviewOptions = { query: "model:unknown" };
    const rows = ["confirmed", "ambiguous"].map((key, index) => {
      const totals = { ...createEmptyCostUsageTotals(), totalTokens: index ? 100 : 7 };
      return {
        key,
        agentId: "main",
        usage: {
          ...totals,
          modelUsage: [
            {
              provider: "cloud",
              model: index ? undefined : "unknown",
              count: index ? 2 : 1,
              totals,
            },
          ],
        },
      };
    });
    let verified = false;
    const reporter = createUsageOverviewReporter({
      options,
      usage: { packed: [], refs: new Map() },
      dayBucket: { mode: "utc-offset", utcOffsetMinutes: 0 },
      async verifySearch(_rows, checks) {
        expect(checks).toHaveLength(1);
        options.verifiedNames = { model: new Set(checks.map((check) => check.key)) };
        verified = true;
      },
      read: async (load, partial) => (verified && exhausted ? partial() : load()),
    });
    const result = await reporter!.run(rows);
    expect(verified).toBe(true);
    expect(result.totals.totalTokens).toBe(exhausted ? 7 : 107);
    expect(result.sessions.map((row) => row.key).toSorted()).toEqual(
      exhausted ? ["confirmed"] : ["ambiguous", "confirmed"],
    );
  },
);

it("restores page and selected metadata by agent, keeping the last duplicate and report usage", () => {
  const totals = { ...createEmptyCostUsageTotals(), totalTokens: 30 };
  const usage = {
    ...totals,
    modelUsage: [{ provider: "measured", model: "measured-model", count: 1, totals }],
  };
  const attribution = { modelProvider: "measured", model: "measured-model" };
  const rows: SessionUsageEntry[] = [
    { key: "shared", agentId: "a", label: "Report A", updatedAt: 50, usage },
    { key: "shared", agentId: "b", label: "Report B", updatedAt: 40, usage },
    { key: "shared", agentId: "c", label: "Report C", updatedAt: 30, usage },
    { key: "absent", agentId: "a", label: "Absent", updatedAt: 20, usage },
    { key: "selected", agentId: "a", label: "Selected", updatedAt: 10, usage },
  ];
  const slice = buildUsageOverview({
    rows,
    options: { limit: 4, selectedSessions: ["selected"] },
    dayBucket: { mode: "utc-offset", utcOffsetMinutes: 0 },
    compact: false,
  });
  const visible: SessionUsageEntry[] = [
    { key: "unrequested", agentId: "a", label: "Unrequested", usage: null },
    { key: "shared", agentId: "a", label: "First A", usage: null },
    {
      key: "shared",
      agentId: "b",
      label: "Visible B",
      modelProvider: "stored",
      model: "stored-model",
      usage: null,
    },
    { key: "selected", agentId: "a", label: "Visible selected", usage: null },
    { key: "shared", agentId: "a", label: "Last A", usage: null },
  ];

  const restored = withVisibleUsageOverviewRows(slice, visible);

  expect(restored.sessions).toEqual([
    { key: "shared", agentId: "a", label: "Last A", ...attribution, usage },
    {
      key: "shared",
      agentId: "b",
      label: "Visible B",
      modelProvider: "stored",
      model: "stored-model",
      usage,
    },
    { ...rows[2], ...attribution },
    { ...rows[3], ...attribution },
  ]);
  expect(restored.overview.selectedRows).toEqual([
    { key: "selected", agentId: "a", label: "Visible selected", ...attribution, usage },
  ]);
});
