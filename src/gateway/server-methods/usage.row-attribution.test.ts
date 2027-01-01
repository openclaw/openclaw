import { beforeEach, expect, it, vi } from "vitest";
import { buildSessionsCsv } from "../../../ui/src/pages/usage/query.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import * as overviewBatch from "../../infra/session-cost-usage-overview-batch.js";
import {
  createUsageOverviewBatchBuilder,
  ROW,
} from "../../infra/session-cost-usage-overview-batch.js";
import { TOTAL_FIELDS } from "../../infra/session-cost-usage-quarters.js";
import type { SessionCostSummary } from "../../infra/session-cost-usage.types.js";
import type { SessionUsageEntry, SessionsUsageResult } from "../../shared/usage-types.js";

// mock-isolation: The response-row fixture must not load operator configuration.
vi.mock("../../config/config.js", () => ({ getRuntimeConfig: () => config }));
vi.mock("../../infra/session-cost-usage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/session-cost-usage.js")>()),
  discoverAllSessions: vi.fn(),
  loadSessionCostSummariesFromCache: vi.fn(),
  loadSessionUsageOverviewFromCache: vi.fn(),
}));
import {
  discoverAllSessions,
  loadSessionCostSummariesFromCache,
  loadSessionUsageOverviewFromCache,
} from "../../infra/session-cost-usage.js";
import {
  createUsageSessionStoreFixture,
  freshUsageBatch,
  invokeUsage,
  usageReply,
  usageTotals,
  type UsageSessionStoreFixture,
} from "./usage.test-support.js";

const discovery = vi.mocked(discoverAllSessions);
const summaryLoader = vi.mocked(loadSessionCostSummariesFromCache);
let config: OpenClawConfig = {
  session: {},
  agents: {
    ownership: "explicit",
    defaults: { systemAgent: { agentId: "main" } },
    entries: { main: {}, opus: {} },
  },
};
let projectionFixture: UsageSessionStoreFixture;
beforeEach(() => {
  config = { ...config };
  vi.clearAllMocks();
});
async function readSessionsUsage(params: Record<string, unknown>) {
  const reply = await invokeUsage(
    "sessions.usage",
    { startDate: "2026-02-01", endDate: "2026-02-02", limit: 10, ...params },
    config,
    { rows: projectionFixture },
  );
  const [ok, result] = usageReply(reply);
  expect(ok).toBe(true);
  return result as SessionsUsageResult;
}

function mockPackedOverview(
  usageFor: (id?: string) => SessionUsageEntry["usage"] | undefined,
  summarizing = 0,
) {
  vi.mocked(loadSessionUsageOverviewFromCache).mockImplementationOnce(async ({ families }) => {
    const batch = createUsageOverviewBatchBuilder();
    const computing = families.map(([session]) => {
      const usage = usageFor(session?.sessionId);
      if (!usage) {
        batch.addEmpty();
        return true;
      }
      const models = usage.modelUsage ?? [];
      const { values, base } = batch.reserveRow({
        days: 0,
        models: models.length,
        tools: 0,
        dayModels: 0,
        hours: false,
      });
      values.set(
        TOTAL_FIELDS.map((field) => usage[field]),
        base + ROW.TOTALS,
      );
      values[base + ROW.FIRST] = usage.firstActivity ?? Number.NaN;
      values[base + ROW.STALE_SINCE] = usage.staleSince ?? Number.NaN;
      models.forEach((entry, index) => {
        const offset = base + ROW.HEADER + index * ROW.MODEL_WIDTH;
        values.set(
          [
            batch.intern(entry.provider),
            batch.intern(entry.model),
            entry.count,
            ...TOTAL_FIELDS.map((field) => entry.totals[field]),
          ],
          offset,
        );
        if (usage.uncertainModels?.has(entry)) {
          values[offset + ROW.MODEL_WIDTH - 1] = 1;
        }
      });
      return false;
    });
    return {
      kind: "overview",
      usage: { kind: "packed", batch: batch.finish(), refreshing: false },
      computing,
      summarizing,
      staleSessionFiles: [],
      invalidRows: [],
      cacheStatus: {
        status: summarizing ? "partial" : "fresh",
        cachedFiles: families.length - summarizing,
        pendingFiles: summarizing,
        staleFiles: 0,
      },
    };
  });
}

it("resolves measured attribution before grouping the Usage row and export", async () => {
  const key = "agent:main:attribution";
  projectionFixture = createUsageSessionStoreFixture(
    { [key]: { sessionId: "attribution", updatedAt: 100, model: "unknown" } },
    [[key, "main"]],
  );
  discovery.mockResolvedValue([
    { sessionId: "attribution", sessionFile: "/fixture/attribution.jsonl", mtime: 100 },
  ]);
  const usage = {
    ...usageTotals(100),
    modelUsage: [
      { provider: "cloud", count: 1, totals: usageTotals(20) },
      { provider: "cloud", model: "unknown", count: 1, totals: usageTotals(80) },
    ],
  };
  mockPackedOverview(() => usage);
  summaryLoader.mockResolvedValueOnce(freshUsageBatch([usage]));

  const overview = await readSessionsUsage({ agentId: "main", projection: "overview" });
  const exported = await readSessionsUsage({ agentId: "main", includeContextWeight: true });
  expect.soft(overview.sessions[0]).toMatchObject({ modelProvider: "cloud", model: "unknown" });
  expect.soft(exported.sessions[0]).toMatchObject({ modelProvider: "cloud", model: "unknown" });
  expect.soft(JSON.stringify({ sessions: exported.sessions })).toContain('"modelProvider":"cloud"');
  const [header, values] = buildSessionsCsv(exported.sessions).split("\n");
  expect.soft(values?.split(",")[header!.split(",").indexOf("provider")]).toBe("cloud");
  expect(exported.sessions[0]?.usage?.modelUsage).toMatchObject([
    { provider: "cloud", count: 2, totals: { totalTokens: 100 } },
  ]);
  expect(exported.sessions[0]?.usage?.modelUsage?.[0]?.model).toBeUndefined();
});

it("searches partial packed usage in the report worker without decoding it on the Gateway", async () => {
  const store = Object.fromEntries(
    ["counted", "pending"].map((id) => [`agent:main:${id}`, { sessionId: id, updatedAt: 100 }]),
  );
  projectionFixture = createUsageSessionStoreFixture(
    store,
    Object.keys(store).map((key) => [key, "main"]),
  );
  discovery.mockResolvedValueOnce(
    Object.values(store).map(({ sessionId, updatedAt }) => ({
      sessionId,
      sessionFile: `/fixture/${sessionId}.jsonl`,
      mtime: updatedAt,
    })),
  );
  const totals = usageTotals(37);
  mockPackedOverview(
    (id) =>
      id === "pending"
        ? null
        : {
            ...totals,
            modelUsage: [{ provider: "cloud", model: "Atlas", count: 1, totals }],
          },
    1,
  );
  using decode = vi.spyOn(overviewBatch, "readUsageOverviewBatch");
  const result = await readSessionsUsage({
    agentId: "main",
    projection: "overview",
    query: "has:model",
  });
  expect(result.sessions.map((row) => row.sessionId)).toEqual(["counted"]);
  expect(result.totals.totalTokens).toBe(37);
  expect(result.partial?.reason).toBe("summarizing");
  expect(decode).not.toHaveBeenCalled();
  expect(summaryLoader).not.toHaveBeenCalled();
});

it.each([false, true])(
  "isolates optional filter failures but propagates cancellation (aborted: %s)",
  async (aborted) => {
    const key = "agent:main:failed-option";
    projectionFixture = createUsageSessionStoreFixture(
      { [key]: { sessionId: "failed-option", updatedAt: 100 } },
      [[key, "main"]],
    );
    discovery.mockResolvedValueOnce([
      { sessionId: "failed-option", sessionFile: "/fixture/failed-option.jsonl", mtime: 100 },
    ]);
    const legacy = { provider: "cloud", model: "unknown", count: 2, totals: usageTotals(100) };
    mockPackedOverview(() => ({
      ...usageTotals(107),
      modelUsage: [legacy, { provider: "cloud", model: "Atlas", count: 1, totals: usageTotals(7) }],
      uncertainModels: new Set([legacy]),
    }));
    const failure = aborted
      ? new DOMException("Cancelled", "AbortError")
      : new Error("optional worker unavailable");
    summaryLoader.mockRejectedValueOnce(failure);
    const request = readSessionsUsage({
      agentId: "main",
      projection: "overview",
      query: "has:model",
    });
    if (aborted) {
      await expect(request).rejects.toBe(failure);
      return;
    }
    const report = await request;
    expect(summaryLoader).toHaveBeenCalledOnce();
    expect(report.totals.totalTokens).toBe(107);
    expect(report.partial).toBeUndefined();
    expect(report.cacheStatus?.status).toBe("fresh");
    expect(report.overview?.queryWarnings.join(" ")).toContain("filter");
    expect(report.overview?.filterOptions.model).toEqual(["Atlas"]);
  },
);

it.each([
  ["model", true, "model:unknown"],
  ["model", false, "model:unknown"],
  ["provider", true, "provider:unknown"],
  ["provider", false, "provider:unknown"],
  ["model", false, "has:model"],
  ["provider", false, "has:provider"],
  ["model", false, "model:Atlas model:unknown"],
  ["provider", false, "provider:cloud provider:unknown"],
] as const)(
  "settles a reused %s label against the later quarter (literal first: %s, query: %s)",
  async (axis, literalFirst, query) => {
    const key = "agent:main:packed";
    const id = "packed";
    projectionFixture = createUsageSessionStoreFixture(
      { [key]: { sessionId: id, updatedAt: 100 } },
      [[key, "main"]],
    );
    discovery.mockResolvedValueOnce([
      { sessionId: id, sessionFile: "/fixture/packed.jsonl", mtime: 100 },
    ]);
    const pair = axis === "model" ? { provider: "cloud" } : { model: "Atlas" };
    const mixed = query !== axis + ":unknown";
    const known = mixed
      ? [{ model: "Atlas", provider: "cloud", count: 1, totals: usageTotals(7) }]
      : [];
    const totals = usageTotals(literalFirst ? 20 : 80);
    const session = mixed ? usageTotals(87) : totals;
    const label = { ...pair, ...(literalFirst ? { [axis]: "unknown" } : {}), count: 1, totals };
    mockPackedOverview(() => ({
      ...session,
      modelUsage: [...known, label],
      uncertainModels: new Set([label]),
    }));
    const recorded = { ...pair, ...(literalFirst ? {} : { [axis]: "unknown" }), count: 1, totals };
    summaryLoader.mockResolvedValueOnce(
      freshUsageBatch([{ ...session, modelUsage: [...known, recorded] }]),
    );
    const result = await readSessionsUsage({
      agentId: "main",
      projection: "overview",
      query,
      creatorModel: pair,
    });
    expect(summaryLoader).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ verifyCreatorModel: { [axis]: "unknown" }, requestRefresh: false }),
    );
    expect(result.sessions.map((row) => row.key)).toEqual(literalFirst ? [] : [key]);
    const tokens = mixed ? 87 : 80;
    expect(result.totals.totalTokens).toBe(literalFirst ? 0 : tokens);
    const names = literalFirst ? [] : [...known.map((item) => item[axis]), "unknown"];
    expect(result.overview?.filterOptions[axis]).toEqual(names);
    expect(result.overview?.filterOptionCounts?.[axis]).toEqual(
      Object.fromEntries(names.map((name) => [name, 1])),
    );
    expect(result.overview?.creatorModelUsage?.rows).toEqual(
      literalFirst ? [] : [{ key: '["unknown"]', tokens }],
    );
    expect(result.partial).toBeUndefined();
  },
);

it.each([
  ["model", true],
  ["model", false],
  ["provider", true],
  ["provider", false],
] as const)(
  "keeps the first SQL %s label in exports (missing first: %s)",
  async (axis, missingFirst) => {
    const key = "agent:main:quarters";
    projectionFixture = createUsageSessionStoreFixture(
      { [key]: { sessionId: "quarters", updatedAt: 100 } },
      [[key, "main"]],
    );
    discovery.mockResolvedValue([
      { sessionId: "quarters", sessionFile: "/fixture/quarters.jsonl", mtime: 100 },
    ]);
    const pair = axis === "model" ? { provider: "cloud" } : { model: "Atlas" };
    const missing = { ...pair, count: 1, totals: usageTotals(20) };
    const literal = { ...pair, [axis]: "unknown", count: 1, totals: usageTotals(80) };
    const modelUsage = missingFirst ? [missing, literal] : [literal, missing];
    const usage = { ...usageTotals(100), modelUsage };
    mockPackedOverview(() => usage);
    summaryLoader.mockResolvedValueOnce(freshUsageBatch([usage]));
    const params = { agentId: "main", query: axis + ":unknown" };
    const scoped = await readSessionsUsage({
      ...params,
      projection: "overview",
      creatorModel: { ...pair, [axis]: "unknown" },
    });
    const details = await readSessionsUsage({ ...params, includeContextWeight: true });
    expect(scoped.overview?.creatorModelUsage?.rows).toEqual([{ key: '["unknown"]', tokens: 80 }]);
    for (const result of [scoped, details]) {
      expect(result.totals.totalTokens).toBe(100);
      const models = result.sessions[0]?.usage?.modelUsage;
      expect(models).toMatchObject([{ ...pair, count: 2, totals: { totalTokens: 100 } }]);
      expect(models?.[0]?.[axis]).toBe(missingFirst ? undefined : "unknown");
    }
  },
);

it.each(["detail", "overview"] as const)(
  "fills final %s row attribution from dominant measured usage without changing accounting",
  async (projection) => {
    const modelUsage = [
      { provider: "small", model: "small-model", count: 1, totals: usageTotals(10, 0.01) },
      { provider: "large", model: "large-model", count: 1, totals: usageTotals(30, 0.03) },
    ];
    const measured = { ...usageTotals(40, 0.04), firstActivity: 1, modelUsage };
    const cases: Array<{
      id: string;
      stored: Partial<SessionEntry>;
      usage: SessionCostSummary | null;
      provider?: string;
      model?: string;
    }> = [
      { id: "missing", stored: {}, usage: measured, provider: "large", model: "large-model" },
      {
        id: "stored",
        stored: { modelProvider: "saved", model: "saved-model" },
        usage: measured,
        provider: "saved",
        model: "saved-model",
      },
      {
        id: "provider-only",
        stored: { modelProvider: "small" },
        usage: {
          ...measured,
          ...usageTotals(45, 0.045),
          modelUsage: [
            {
              provider: "small",
              model: "other-small-model",
              count: 1,
              totals: usageTotals(5, 0.005),
            },
            ...modelUsage,
          ],
        },
        provider: "small",
        model: "small-model",
      },
      {
        id: "model-only",
        stored: { model: "small-model" },
        usage: {
          ...measured,
          ...usageTotals(45, 0.045),
          modelUsage: [
            { provider: "other", model: "small-model", count: 1, totals: usageTotals(5, 0.005) },
            ...modelUsage,
          ],
        },
        provider: "small",
        model: "small-model",
      },
      {
        id: "provider-unmatched",
        stored: { modelProvider: "saved" },
        usage: measured,
        provider: "saved",
      },
      {
        id: "model-unmatched",
        stored: { model: "saved-model" },
        usage: measured,
        model: "saved-model",
      },
      {
        id: "tie",
        stored: {},
        usage: {
          ...usageTotals(20, 0.02),
          firstActivity: 1,
          modelUsage: [modelUsage[0]!, { ...modelUsage[1]!, totals: usageTotals(10, 0.01) }],
        },
        provider: "small",
        model: "small-model",
      },
      { id: "empty", stored: {}, usage: null },
      { id: "zero", stored: {}, usage: { ...usageTotals(0), modelUsage: [] } },
      {
        id: "null-model-usage",
        stored: {},
        usage: {
          ...usageTotals(0),
          // @ts-expect-error Reporter #198488 observed null; current summaries type only undefined.
          modelUsage: null,
        },
      },
    ];
    const store = Object.fromEntries(
      cases.map(({ id, stored }, index) => [
        `agent:main:${id}`,
        { sessionId: id, updatedAt: 100 - index, ...stored },
      ]),
    );
    projectionFixture = createUsageSessionStoreFixture(
      store,
      Object.keys(store).map((key) => [key, "main"]),
    );
    discovery
      .mockResolvedValueOnce(
        cases.map(({ id }, index) => ({
          sessionId: id,
          sessionFile: `/tmp/${id}.jsonl`,
          mtime: 100 - index,
        })),
      )
      .mockResolvedValueOnce([]);
    if (projection === "detail") {
      summaryLoader.mockImplementationOnce(async ({ sessions }) =>
        freshUsageBatch(
          sessions.map(({ sessionId }) => cases.find(({ id }) => id === sessionId)!.usage),
        ),
      );
    }
    if (projection === "overview") {
      mockPackedOverview((sessionId) => cases.find(({ id }) => id === sessionId)!.usage);
    }
    const result = await readSessionsUsage({
      agentScope: "all",
      ...(projection === "overview" ? { projection } : {}),
    });
    expect(result.sessions).toHaveLength(cases.length);
    for (const { id, provider, model } of cases) {
      const row = result.sessions.find((session) => session.sessionId === id)!;
      expect
        .soft({ provider: row.modelProvider, model: row.model }, id)
        .toEqual({ provider, model });
      if (id === "null-model-usage") {
        expect(row.usage?.totalTokens).toBe(0);
        if (projection === "detail") {
          expect(row.usage?.modelUsage).toBeNull();
        }
      }
    }
    expect(result.aggregates.byProvider).toMatchObject([
      { provider: "large", totals: { totalTokens: 190, totalCost: expect.closeTo(0.19) } },
      { provider: "small", totals: { totalTokens: 75, totalCost: expect.closeTo(0.075) } },
      { provider: "other", totals: { totalTokens: 5, totalCost: expect.closeTo(0.005) } },
    ]);
    expect(result.totals).toMatchObject({ totalTokens: 270, totalCost: expect.closeTo(0.27) });
  },
);
