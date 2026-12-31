/* @vitest-environment jsdom */

import { afterEach, expect, it, vi } from "vitest";
import {
  buildUsageModelCohortReport,
  prepareUsageModelCohorts,
  selectUsageModelCohorts,
} from "../../../../src/shared/usage-model-cohorts.js";
import {
  buildUsageOverview,
  compactUsageOverviewSession,
} from "../../../../src/shared/usage-overview.js";
import * as downloads from "../../lib/download.ts";
import * as toasts from "../../lib/toast.ts";
import { selectUsageExport } from "./export-menu.test-support.ts";
import type { UsageJsonExport, UsageSessionEntry, UsageTotals } from "./types.ts";
import {
  cacheSnapshot,
  cleanupUsagePageTest,
  contextWeight,
  loadUsagePage,
  showRecentSessions,
  queryUsagePage,
  selectUsageSession,
  settleUsagePage,
  usageCalls,
} from "./usage-page.test-support.ts";
import { openUsageFilter, texts } from "./view-render.test-support.ts";
import { buildAggregatesFromSessions, usageMessages, usageTotals } from "./view.test-support.ts";

afterEach(cleanupUsagePageTest);
const changedExportMessage =
  "Export: OpenClaw couldn’t confirm that the export matches the Usage report. Select Refresh, then export again.";
const sortedKeys = (labels: string[]) =>
  labels.map((label) => `agent:main:${label}`).toSorted((a, b) => a.localeCompare(b));

it.each([false, true])(
  "downloads unchanged JSON for grouped unknown names (complementary: %s)",
  async (complementary) => {
    const download = vi.spyOn(downloads, "downloadTextFile").mockImplementation(() => {});
    const provider = complementary ? undefined : "cloud";
    const combined = { provider, model: "unknown", count: 2, totals: usageTotals(100, 2) };
    const measured = {
      key: "agent:main:measured",
      usage: { ...combined.totals, modelUsage: [combined] },
    };
    const { page } = await loadUsagePage(
      async (method: string, params?: { projection?: string }) => {
        if (method !== "sessions.usage") {
          return { providers: [] };
        }
        const modelUsage =
          params?.projection === "overview"
            ? [
                {
                  provider,
                  model: complementary ? "unknown" : undefined,
                  count: 1,
                  totals: usageTotals(80, 1),
                },
                {
                  provider: complementary ? "unknown" : "cloud",
                  model: complementary ? undefined : "unknown",
                  count: 1,
                  totals: usageTotals(20, 1),
                },
              ]
            : [combined];
        const report = buildUsageOverview({
          rows: [{ ...measured, usage: { ...measured.usage, modelUsage } }],
          options: {},
          dayBucket: { mode: "utc-offset", utcOffsetMinutes: 0 },
        });
        return {
          ...report,
          sessions: [measured],
          updatedAt: 1,
          startDate: "2026-12-01",
          endDate: "2026-12-01",
        };
      },
    );
    await selectUsageExport(page.querySelector(".usage-export-menu")!, "json");
    await vi.waitFor(() => expect(download).toHaveBeenCalledOnce());
    const json = JSON.parse(download.mock.calls[0]![1]) as UsageJsonExport;
    expect(json).toMatchObject({
      aggregates: { byModel: [{ model: "unknown", count: 2, totals: combined.totals }] },
      totals: { totalTokens: 100 },
    });
    expect(json.aggregates.byProvider[0]?.provider).toBe(provider);
    expect(json.aggregates.byModel[0]?.provider).toBe(provider);
  },
);

it.each<
  [string, string[], string, string[], number, "sessions-csv" | "json" | "daily-csv", boolean?]
>([
  ["multiple selections", ["first", "second"], "", ["first", "second"], 400, "sessions-csv"],
  [
    "selection intersected with a query",
    ["first", "second"],
    "provider:openai",
    ["first"],
    100,
    "json",
  ],
  ["query without a selection", [], "provider:openai", ["first", "third"], 300, "daily-csv"],
  ["selection excluded by a query", ["second"], "provider:openai", [], 0, "sessions-csv"],
  [
    "quoted label retained while selecting a provider",
    [],
    '"label:Team Planning"',
    ["first"],
    100,
    "json",
    true,
  ],
])(
  "exports the displayed session scope: %s",
  async (_name, selected, query, expected, tokens, format, menuProvider) => {
    const snapshot = cacheSnapshot("fresh");
    const sessions = ["first", "second", "third"].map((label, index) => {
      const totalTokens = [100, 300, 200][index]!;
      const totals = usageTotals(totalTokens, totalTokens / 100);
      return {
        key: `agent:main:${label}`,
        label: menuProvider
          ? ["Team Planning", "Research Review", "Team Quarterly Planning"][index]!
          : label,
        agentId: "main",
        sessionId: `${label}-instance`,
        modelProvider: index === 1 ? "anthropic" : "openai",
        updatedAt: Date.parse("2026-08-07T12:00:00Z") + 3 - index,
        hasContextWeight: true,
        usage: {
          ...totals,
          firstActivity: Date.parse("2026-08-07T12:00:00Z"),
          dailyBreakdown: [
            { ...totals, date: "2026-08-07", tokens: totalTokens, cost: totalTokens / 100 },
          ],
        },
      };
    });
    const result = {
      ...snapshot.result,
      sessions,
      aggregates: buildAggregatesFromSessions(sessions),
    };
    const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "sessions.usage") {
        return params?.includeContextWeight
          ? {
              ...result,
              sessions: sessions.map((session) =>
                Object.assign({}, session, {
                  contextWeight: contextWeight(session.label),
                }),
              ),
            }
          : result;
      }
      return { providers: [], points: [], logs: [] };
    });
    const download = vi.spyOn(downloads, "downloadTextFile").mockImplementation(() => {});
    const { page } = await loadUsagePage(request);
    await showRecentSessions(page);
    page.read().callbacks.filters.onDatesChange({
      startDate: snapshot.result.startDate,
      endDate: snapshot.result.endDate,
    });
    await page.refresh();
    await page.updateComplete;
    for (const [index, label] of selected.entries()) {
      page
        .querySelector<HTMLButtonElement>(`.session-bar-selection[aria-label="${label}"]`)!
        .dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: index > 0 }));
      await settleUsagePage(page);
    }
    if (query) {
      await queryUsagePage(page, query);
    }
    if (menuProvider) {
      expect(texts(page.element, ".session-bar-title")).toEqual(["Team Planning"]);
      const { surface } = openUsageFilter(page, "Provider");
      await vi.waitFor(() =>
        expect(
          surface.querySelector('[role="menuitemcheckbox"][aria-label="openai"]'),
        ).not.toBeNull(),
      );
      surface
        .querySelector<HTMLButtonElement>('[role="menuitemcheckbox"][aria-label="openai"]')!
        .click();
      await vi.waitFor(() =>
        expect(usageCalls(request).at(-1)?.[1]).toMatchObject({
          query: page
            .querySelector<HTMLInputElement>(".usage-filter-menu__query input")!
            .value.trim(),
        }),
      );
      await settleUsagePage(page);
      page.querySelector<HTMLButtonElement>(".usage-filter-menu__trigger")!.click();
      expect
        .soft(page.querySelector<HTMLInputElement>(".usage-filter-menu__query input")!.value)
        .toBe(`${query} provider:openai `);
      expect.soft(texts(page.element, ".usage-metric-badge strong")).toEqual(["100", "$1.00", "1"]);
    }
    expect(new Set(texts(page.element, ".session-bar-title"))).toEqual(
      new Set(
        (menuProvider ? expected : query ? ["first", "third"] : ["first", "second", "third"]).map(
          (id) => sessions.find((session) => session.key === `agent:main:${id}`)?.label,
        ),
      ),
    );
    const menu = page.querySelector(".usage-export-menu")!;
    for (const value of ["sessions-csv", "json"]) {
      expect(menu.querySelector(`[data-value="${value}"]`)!.hasAttribute("disabled")).toBe(
        expected.length === 0,
      );
    }
    if (expected.length === 0) {
      expect(download).not.toHaveBeenCalled();
      return;
    }
    const before = usageCalls(request).length;
    await selectUsageExport(menu, format);
    await vi.waitFor(() => expect(download).toHaveBeenCalledOnce());
    const sent = usageCalls(request)
      .slice(before)
      .find(([, params]) =>
        format === "daily-csv"
          ? params?.projection === "overview"
          : params?.limit === Number.MAX_SAFE_INTEGER,
      )?.[1];
    expect(sent).toMatchObject(
      format === "daily-csv"
        ? { projection: "overview", limit: 50 }
        : { limit: Number.MAX_SAFE_INTEGER, includeContextWeight: format === "json" },
    );
    if (format !== "daily-csv") {
      expect(sent).not.toHaveProperty("projection");
    }
    const keys = sortedKeys(expected);
    if (format !== "json") {
      const csv = download.mock.calls.find(([filename]) => filename.endsWith(".csv"))![1];
      const [header, ...rows] = csv.split("\n").map((row) => row.split(","));
      expect
        .soft(rows.map(([key]) => key).toSorted((a, b) => a!.localeCompare(b!)))
        .toEqual(format === "sessions-csv" ? keys : ["2026-08-07"]);
      expect
        .soft(rows.reduce((sum, row) => sum + Number(row[header!.indexOf("totalTokens")]), 0))
        .toBe(tokens);
      return;
    }
    const payload = JSON.parse(
      download.mock.calls.find(([filename]) => filename.endsWith(".json"))![1],
    ) as UsageJsonExport;
    expect
      .soft(payload.sessions.map((session) => session.key).toSorted((a, b) => a.localeCompare(b)))
      .toEqual(keys);
    expect([
      payload.totals?.totalTokens,
      payload.daily.reduce((sum, day) => sum + day.totalTokens, 0),
      payload.sessions.reduce((sum, session) => sum + (session.usage?.totalTokens ?? 0), 0),
    ]).toEqual([tokens, tokens, tokens]);
    for (const session of payload.sessions) {
      expect(session.contextWeight).toEqual(contextWeight(session.label!));
    }
  },
);

async function loadSessionExport(
  totals: UsageTotals,
  readSession: (overview: boolean, date: string) => UsageSessionEntry,
) {
  const { result } = cacheSnapshot("fresh");
  const download = vi.spyOn(downloads, "downloadTextFile").mockImplementation(() => {});
  const toast = vi.spyOn(toasts, "showToast").mockReturnValue(true);
  const { page } = await loadUsagePage(async (method: string, params?: { projection?: string }) => {
    if (method !== "sessions.usage") {
      return { providers: [], points: [], logs: [] };
    }
    const sessions = [readSession(params?.projection === "overview", result.startDate)];
    return { ...result, sessions, totals, aggregates: buildAggregatesFromSessions(sessions) };
  });
  const exportJson = () => selectUsageExport(page.querySelector(".usage-export-menu")!, "json");
  return {
    page,
    download,
    expectChanged: async (previousDownloads: number) => {
      await exportJson();
      await settleUsagePage(page);
      await vi.waitFor(() =>
        expect(toast).toHaveBeenCalledWith(
          expect.objectContaining({ message: changedExportMessage }),
        ),
      );
      expect(download).toHaveBeenCalledTimes(previousDownloads);
    },
    downloadJson: async () => {
      await exportJson();
      await vi.waitFor(() => expect(download).toHaveBeenCalledOnce());
      return JSON.parse(download.mock.calls[0]![1]) as UsageJsonExport;
    },
  };
}

it("projects selected days only in Sessions CSV and preserves detailed exports", async () => {
  const dailyBreakdown = [
    { ...usageTotals(100, 1), cacheUnmeasuredInput: 40, date: "2026-08-06", tokens: 100, cost: 1 },
    { ...usageTotals(300, 3), cacheUnmeasuredInput: 80, date: "2026-08-07", tokens: 300, cost: 3 },
  ];
  const dates = dailyBreakdown.map((day) => day.date);
  const totals = { ...usageTotals(400, 4), cacheUnmeasuredInput: 120 };
  const { page, download, downloadJson } = await loadSessionExport(totals, () => ({
    key: "agent:main:planning",
    usage: { ...totals, activityDates: dates, dailyBreakdown },
  }));
  page.read().callbacks.filters.onSelectDay(dates[0]!, false, dates);
  await settleUsagePage(page);
  expect(page.read().data.sessions[0]?.usage).toMatchObject({
    ...usageTotals(100, 1),
    cacheUnmeasuredInput: 40,
  });
  const json = await downloadJson();
  expect(json.sessions[0]?.usage).toMatchObject({ ...totals, dailyBreakdown });
  const menu = page.querySelector(".usage-export-menu")!;
  await selectUsageExport(menu, "daily-csv");
  await vi.waitFor(() => expect(download).toHaveBeenCalledTimes(2));
  expect(download.mock.calls[1]![1].split("\n").slice(1)).toEqual([
    "2026-08-06,100,0,0,0,100,1,0,0,0,1,40",
    "2026-08-07,300,0,0,0,300,3,0,0,0,3,80",
  ]);
  await selectUsageExport(menu, "sessions-csv");
  await vi.waitFor(() => expect(download).toHaveBeenCalledTimes(3));
  expect(download.mock.calls[2]![1]).toMatch(/,100,0,0,0,100,1,40$/);
});

it.each([false, true])(
  "requires a refresh before exporting a replaced physical session (selected: %s)",
  async (selected) => {
    const key = "agent:main:reused";
    let sessionId = "first-instance";
    const totals = usageTotals(100, 1);
    const { page, expectChanged, downloadJson } = await loadSessionExport(totals, () => ({
      key,
      agentId: "main",
      sessionId,
      label: "Notebook",
      usage: totals,
      contextWeight: contextWeight(sessionId),
    }));
    await showRecentSessions(page);
    if (selected) {
      selectUsageSession(page);
      await settleUsagePage(page);
    }
    expect(page.read().data.sessions[0]?.sessionId).toBe("first-instance");
    sessionId = "replacement-instance";
    await expectChanged(0);

    await page.refresh();
    await settleUsagePage(page);
    expect(page.read().data.sessions[0]?.sessionId).toBe(sessionId);
    const payload = await downloadJson();
    expect(payload.sessions).toMatchObject([
      { key, sessionId, contextWeight: contextWeight(sessionId) },
    ]);
  },
);

it.each([false, true])("exports unchanged cohorts (tied agents: %s)", async (tiedAgents) => {
  const { result } = cacheSnapshot("fresh");
  const rows = [
    ...(tiedAgents ? [{ agentId: "B", model: "gamma", cost: 0.06 }] : []),
    { agentId: "A", model: "alpha", cost: 0.02 },
    { agentId: "A", model: "beta", cost: 0.01 },
    { agentId: "A", model: "alpha", cost: 0.03 },
  ].map(({ agentId, model, cost }, i) => ({
    key: `agent:${agentId}:session-${i}`,
    sessionId: `instance-${i}`,
    agentId,
    model,
    usage: usageTotals(1, cost),
  }));
  const dayBucket = { mode: "utc-offset", utcOffsetMinutes: 0 } as const;
  const cohorts = prepareUsageModelCohorts(rows, dayBucket);
  const selection = selectUsageModelCohorts(cohorts, {})!;
  const overview = buildUsageModelCohortReport(
    selection,
    {},
    dayBucket,
    rows.map((row) => compactUsageOverviewSession(row, new Set())),
  );
  const details = buildUsageOverview({ rows, options: {}, dayBucket, compact: false });
  expect(selection.cohorts).toHaveLength(tiedAgents ? 3 : 2);
  expect(overview.aggregates.byAgent.map((row) => row.agentId)).toEqual(
    tiedAgents ? ["A", "B"] : ["A"],
  );
  expect(details.aggregates.byAgent.map((row) => row.agentId)).toEqual(
    tiedAgents ? ["B", "A"] : ["A"],
  );

  const download = vi.spyOn(downloads, "downloadTextFile").mockImplementation(() => {});
  const { page } = await loadUsagePage(async (method: string, params?: { projection?: string }) =>
    method === "sessions.usage"
      ? { ...result, ...(params?.projection === "overview" ? overview : details) }
      : { providers: [] },
  );
  expect(page.read().filters.selectedSessions).toHaveLength(0);
  expect(page.read().data.totals?.totalCost).toBe(overview.totals.totalCost);
  await selectUsageExport(page.querySelector(".usage-export-menu")!, "json");
  await vi.waitFor(() => expect(download).toHaveBeenCalledOnce());
  const payload = JSON.parse(download.mock.calls[0]![1]) as UsageJsonExport;
  expect(payload.aggregates.byAgent).toEqual(details.aggregates.byAgent);
  expect(payload.sessions).toHaveLength(rows.length);
  expect(new Set(payload.sessions.map((row) => row.sessionId))).toEqual(
    new Set(rows.map((row) => row.sessionId)),
  );
  expect(payload.totals).toMatchObject({
    totalTokens: rows.length,
    totalCost: tiedAgents ? 0.12 : 0.06,
  });
});

it("exports the first equally complete identity across interleaved model cohorts", async () => {
  const { result } = cacheSnapshot("fresh");
  const rows = ["atlas", "nova", "atlas"].map((model, i) => {
    const entry =
      i === 0
        ? { provider: "cloud", model }
        : i === 1
          ? { provider: undefined, model: "unknown" }
          : { provider: "unknown", model: undefined };
    const totals = usageTotals(10, 1);
    return {
      key: "agent:main:interleaved-" + i,
      model,
      usage: {
        ...totals,
        modelUsage: [{ ...entry, totals, count: 1 }],
        dailyModelUsage: [{ ...entry, date: result.startDate, tokens: 10, cost: 1, count: 1 }],
      },
    };
  });
  const options = { query: "model:atlas model:nova" };
  const dayBucket = { mode: "utc-offset", utcOffsetMinutes: 0 } as const;
  const selection = selectUsageModelCohorts(prepareUsageModelCohorts(rows, dayBucket), options)!;
  expect(selection.cohorts.map((c) => c.indices)).toEqual([[0, 2], [1]]);
  const overview = buildUsageModelCohortReport(
    selection,
    options,
    dayBucket,
    rows.map((row) => compactUsageOverviewSession(row, new Set())),
  );
  const details = buildUsageOverview({ rows, options, dayBucket, compact: false });
  const download = vi.spyOn(downloads, "downloadTextFile").mockImplementation(() => {});
  const { page } = await loadUsagePage(async (method: string, params?: { projection?: string }) =>
    method === "sessions.usage"
      ? { ...result, ...(params?.projection === "overview" ? overview : details) }
      : { providers: [] },
  );
  await queryUsagePage(page, options.query);
  await selectUsageExport(page.querySelector(".usage-export-menu")!, "json");
  await vi.waitFor(() => expect(download).toHaveBeenCalledOnce());
  expect(overview.aggregates.byModel).toEqual(details.aggregates.byModel);
  expect(overview.aggregates.modelDaily).toEqual(details.aggregates.modelDaily);
  expect(JSON.parse(download.mock.calls[0]![1])).toMatchObject({ totals: { totalTokens: 30 } });
});

it("exports the detailed latency percentile after refreshing the overview", async () => {
  const totals = usageTotals(101, 12.625);
  let count = 101;
  const { page, expectChanged, downloadJson } = await loadSessionExport(
    totals,
    (overview, date) => {
      const latency = {
        count,
        minMs: 100,
        maxMs: 10_000,
        avgMs: 20_000 / 101,
        p95Ms: overview ? 10_000 : 100,
      };
      return {
        key: "agent:main:notebook",
        sessionId: "notebook",
        usage: { ...totals, latency, dailyLatency: [{ date, ...latency }] },
      };
    },
  );
  await page.refresh();
  await settleUsagePage(page);
  expect(page.read().data.aggregates?.latency?.p95Ms).toBe(10_000);
  const payload = await downloadJson();
  expect(payload.aggregates.latency?.p95Ms).toBe(100);
  expect(payload.sessions[0]?.usage?.latency?.p95Ms).toBe(100);

  count++;
  await expectChanged(1);
});

it("requires a refresh when an unbilled message changes the displayed usage", async () => {
  const totals = usageTotals(7, 0.75);
  let userMessages = 0;
  const { page, expectChanged, downloadJson } = await loadSessionExport(totals, () => ({
    key: "agent:main:notebook",
    sessionId: "notebook",
    usage: {
      ...totals,
      messageCounts: { ...usageMessages(), total: 1 + userMessages, user: userMessages },
    },
  }));
  expect(page.read().data.aggregates?.messages.total).toBe(1);
  userMessages++;
  await expectChanged(0);

  await page.refresh();
  await settleUsagePage(page);
  expect(page.read().data.aggregates?.messages.total).toBe(2);
  const payload = await downloadJson();
  expect(payload.totals).toMatchObject({ totalTokens: 7, totalCost: 0.75 });
  expect(payload.sessions[0]).toMatchObject({
    sessionId: "notebook",
    usage: { messageCounts: { user: 1 } },
  });
  expect(payload.aggregates.messages.total).toBe(2);
});
