import fsSync from "node:fs";
import fs from "node:fs/promises";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import type { OpenClawConfig } from "../../config/config.js";
import {
  AsyncWorkScope,
  getAsyncWorkSignal,
  trackAsyncWork,
} from "../../shared/async-work-scope.js";
import { withTestDir } from "../../test-helpers/temp-dir.js";
import { withEnv } from "../../test-utils/env.js";

vi.mock("../../infra/session-cost-usage.js", async () => ({
  ...(await vi.importActual<typeof import("../../infra/session-cost-usage.js")>(
    "../../infra/session-cost-usage.js",
  )),
  loadCostUsageSummaryFromCache: vi.fn(async () => costSummary(1, 0)),
  discoverAllSessions: vi.fn(async () => []),
}));

import { publishSessionCostUsageUpdated } from "../../infra/session-cost-usage-events.js";
import {
  discoverAllSessions,
  loadCostUsageSummaryFromCache,
} from "../../infra/session-cost-usage.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import { includesUsageDay } from "../../shared/usage-calendar.js";
import type { RespondFn } from "./types.js";
import { resolveDateRange } from "./usage-date-range.js";
import { invokeUsage, usageReply, usageTotals } from "./usage.test-support.js";

const loadCost = vi.mocked(loadCostUsageSummaryFromCache);
function costSummary(totalTokens: number, totalCost: number) {
  const totals = usageTotals(totalTokens, totalCost);
  return { updatedAt: Date.now(), days: 1, daily: [{ date: "2026-02-01", ...totals }], totals };
}
const dates = { startDate: "2026-02-01", endDate: "2026-02-02" };
const allAgents = { ...dates, agentScope: "all" };
async function request(
  params: Record<string, unknown>,
  config: OpenClawConfig = {},
  method: "usage.cost" | "sessions.usage" = "usage.cost",
  respond = vi.fn(),
) {
  return usageReply(await invokeUsage(method, params, config, { respond }));
}
type RangeParams = Parameters<typeof resolveDateRange>[0];
function expectRange(params: RangeParams, [startMs, endMs]: [number, number]) {
  expect(resolveDateRange(params)).toEqual({ ok: true, value: { startMs, endMs } });
}
function agents(...ids: string[]): OpenClawConfig {
  return { agents: { entries: Object.fromEntries(ids.map((id) => [id, {}])) } };
}
function expectUsage(reply: ReturnType<typeof usageReply>, shape: object) {
  expect(reply).toMatchObject([true, shape, undefined]);
}

beforeEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

it.each([
  ["usage.cost", { range: "14d" }, "invalid range"],
  ["usage.cost", { range: 14 }, "invalid range"],
  ["usage.cost", { range: "" }, "invalid range"],
  ["usage.cost", { range: null }, "invalid range"],
  ["usage.cost", { range: "14d", days: 14 }, "invalid range"],
  ["usage.cost", { range: "14d", ...dates }, "invalid range"],
  ["usage.cost", { startDate: "2026-02-30" }, "invalid startDate"],
  ["usage.cost", { endDate: "2026-2-5" }, "invalid endDate"],
  ["usage.cost", { startDate: 0 }, "startDate"],
  ["sessions.usage", { mode: "specific", timeZone: "Invalid/Timezone" }, "invalid timeZone"],
  ["sessions.usage", { creatorModel: { provider: null, model: null } }, "creatorModel requires"],
  [
    "sessions.usage",
    {
      projection: "activity",
      creatorKey: "creator",
      creatorModel: { provider: null, model: null },
    },
    "creatorModel requires",
  ],
  [
    "sessions.usage",
    { startDate: "2026-02-03", endDate: "2026-02-02" },
    "startDate must not be after endDate",
  ],
  ["usage.cost", { startDate: "2026-02-01" }, "startDate and endDate must be provided together"],
  ["sessions.usage", { endDate: "2026-02-01" }, "startDate and endDate must be provided together"],
] as const)("%s rejects %j before loading usage", async (method, params, message) => {
  expect(await request(params, {}, method)).toEqual([
    false,
    undefined,
    { code: "INVALID_REQUEST", message: expect.stringContaining(message) },
  ]);
  expect(loadCost).not.toHaveBeenCalled();
  expect(discoverAllSessions).not.toHaveBeenCalled();
});

it.each([undefined, "7d", "30d", "90d", "1y", "all"])(
  "usage.cost accepts range %j",
  async (range) => {
    expectUsage(await request(range === undefined ? {} : { range }), { totals: usageTotals(1, 0) });
  },
);

it("falls back to the offset when Gateway ICU does not recognize the browser timezone", async () => {
  const params = { mode: "specific", timeZone: "Newer/BrowserZone", utcOffset: "UTC+1" };
  expect(await request(params)).toEqual([true, expect.any(Object), undefined]);
  expect(loadCost).toHaveBeenCalledWith(
    expect.objectContaining({ dayBucket: { mode: "utc-offset", utcOffsetMinutes: 60 } }),
  );
});

it("shares the UTC report for a named UTC zone even with a conflicting offset", async () => {
  const config = {};
  const startMs = Date.UTC(2026, 1, 1);
  const endMs = Date.UTC(2026, 1, 3) - 1;
  const summary = costSummary(7, 0.25);
  loadCost.mockResolvedValueOnce(summary);

  expectUsage(await request(dates, config), summary);
  expectUsage(
    await request({ ...dates, mode: "specific", timeZone: "UTC", utcOffset: "UTC+5:30" }, config),
    summary,
  );
  expect(loadCost).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      startMs,
      endMs,
      dayBucket: { mode: "utc-offset", utcOffsetMinutes: 0 },
    }),
  );
});

it("includes later years when a split-day report starts before year 1000", () => {
  const range = resolveDateRange({
    startDate: "0999-01-01",
    endDate: "2007-11-04",
    mode: "specific",
    timeZone: "America/St_Johns",
  });
  const days = range.ok && range.value.civilDays;
  expect(days && includesUsageDay("2007-11-03", days)).toBe(true);
});

it("resolves the 23-hour day in Vienna", () => {
  expectRange(
    { startDate: "2026-03-29", endDate: "2026-03-29", mode: "specific", timeZone: "Europe/Vienna" },
    [Date.parse("2026-03-28T23:00:00Z"), Date.parse("2026-03-29T22:00:00Z") - 1],
  );
});

it.each(["specific", "gateway"])("handles skipped civil dates in %s mode", (mode) => {
  withEnv({ TZ: "Pacific/Apia" }, () => {
    const params = { mode, ...(mode === "specific" ? { timeZone: "Pacific/Apia" } : {}) };
    expect(resolveDateRange({ ...params, startDate: "2011-12-30", endDate: "2011-12-30" })).toEqual(
      {
        ok: false,
        error: "calendar day does not exist in requested time zone",
      },
    );
    expectRange({ ...params, startDate: "2011-12-29", endDate: "2011-12-29" }, [
      Date.UTC(2011, 11, 29, 10),
      Date.UTC(2011, 11, 30, 10) - 1,
    ]);
    vi.useFakeTimers({ toFake: ["Date"] }).setSystemTime(new Date("2011-12-30T22:00:00Z"));
    expectRange({ ...params, days: 2 }, [
      Date.UTC(2011, 11, 30, 10),
      Date.UTC(2011, 11, 31, 10) - 1,
    ]);
  });
});

it.each([null, ""])("retains UTC for omitted or blank offset %j", (utcOffset) => {
  expectRange({ ...dates, mode: "specific", utcOffset }, [
    Date.UTC(2026, 1, 1),
    Date.UTC(2026, 1, 3) - 1,
  ]);
});

it.each(["UTC+5:60", 330])("rejects malformed offset %j", (utcOffset) => {
  expect(resolveDateRange({ ...dates, mode: "specific", utcOffset })).toEqual({
    ok: false,
    error: "invalid utcOffset: expected UTC-12:00 through UTC+14:00",
  });
});

it("uses the specific offset for today/day math after UTC midnight", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-02-17T03:57:00.000Z"));
  expectRange({ days: 1, mode: "specific", utcOffset: "UTC-5" }, [
    Date.UTC(2026, 1, 16, 5),
    Date.UTC(2026, 1, 17, 5) - 1,
  ]);
});

it("keeps trailing gateway ranges on calendar days across DST", () => {
  withEnv({ TZ: "America/New_York" }, () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-09T12:00:00.000Z"));
    expectRange({ days: 2, mode: "gateway" }, [
      Date.UTC(2026, 2, 8, 5),
      Date.UTC(2026, 2, 10, 4) - 1,
    ]);
  });
});

it("does not project local avatar bytes for usage-only agent enumeration", async () => {
  await withTestDir({ prefix: "openclaw-usage-avatar-" }, async (workspace) => {
    await fs.writeFile(`${workspace}/avatar.png`, "avatar");
    const config: OpenClawConfig = {
      agents: { entries: { main: { workspace, identity: { avatar: "avatar.png" } } } },
    };
    const readSync = vi.spyOn(fsSync, "readSync");
    onTestFinished(() => readSync.mockRestore());
    await request(allAgents, config);
    await request(allAgents, config, "sessions.usage");
    expect(readSync).not.toHaveBeenCalled();
  });
});

it("isolates per-agent cost caches and aggregates only for explicit all-agent scope", async () => {
  loadCost.mockImplementation(async (params) =>
    params?.agentId === "opus" ? costSummary(20, 2) : costSummary(10, 1),
  );
  const config: OpenClawConfig = {
    agents: {
      ownership: "explicit",
      defaults: { systemAgent: { agentId: "main" } },
      entries: { main: {}, opus: {} },
    },
  };
  const params = { ...dates, endDate: dates.startDate, mode: "utc" };
  const [, defaultResult] = await request(params, config);
  expect(loadCost).toHaveBeenCalledTimes(1);
  expect(defaultResult).toMatchObject({ totals: { totalTokens: 10, totalCost: 1 } });
  for (const [agentId, totalTokens, totalCost] of [
    ["opus", 20, 2],
    ["main", 10, 1],
    ["opus", 20, 2],
  ] as const) {
    expectUsage(await request({ ...params, agentId }, config), {
      totals: { totalTokens, totalCost },
    });
    expect(loadCost).toHaveBeenCalledTimes(2);
  }
  const aggregate = await request({ ...params, agentScope: "all" }, config);
  expect(loadCost).toHaveBeenCalledTimes(4);
  expectUsage(aggregate, {
    totals: { totalTokens: 30, totalCost: 3 },
    daily: [{ date: "2026-02-01", totalTokens: 30, totalCost: 3 }],
  });
});

it.each(["main", "all"])(
  "hands unfinished usage.cost work to the Gateway for %s",
  async (scope) => {
    const config = agents("main", "opus");
    const params = { ...dates, ...(scope === "all" ? { agentScope: "all" } : { agentId: "main" }) };
    const context = { getRuntimeConfig: () => config, requestUsageBackfill: vi.fn() };
    const read = async () =>
      usageReply(await invokeUsage("usage.cost", params, config, { context }));
    const target = {
      agentId: "main",
      storePath: "/main",
      sessionFiles: ["stale"],
      rebuildRows: [],
    };
    const status = { cachedFiles: 1, pendingFiles: 0, staleFiles: 0 };
    let pending = true;
    loadCost.mockImplementation(async ({ agentId, onPendingRefresh }) => {
      if (agentId === "main" && pending) {
        pending = false;
        onPendingRefresh?.(target);
        return {
          ...costSummary(4, 0.4),
          cacheStatus: { ...status, status: "refreshing", pendingFiles: 1 },
        };
      }
      return {
        ...(agentId === "main" ? costSummary(10, 1) : costSummary(0, 0)),
        cacheStatus: { ...status, status: "fresh" },
      };
    });

    const reply = await read();
    expect(reply.slice(0, 3)).toMatchObject([
      true,
      { cacheStatus: { status: "refreshing" } },
      undefined,
    ]);
    expect(context.requestUsageBackfill).not.toHaveBeenCalled();
    const observe: Parameters<RespondFn>[4] = reply[4];
    expect(observe).toBeDefined();
    observe?.(128)();
    expect(context.requestUsageBackfill).toHaveBeenCalledExactlyOnceWith(target);
    expectUsage(await read(), {
      cacheStatus: { status: "fresh" },
      totals: { totalTokens: 10, totalCost: 1 },
    });
    expectUsage(await read(), { cacheStatus: { status: "fresh" } });
    expect(loadCost).toHaveBeenCalledTimes(scope === "all" ? 4 : 2);
    expect(context.requestUsageBackfill).toHaveBeenCalledTimes(1);
  },
);

it.each(["reply", "disconnect", "deadline"] as const)(
  "stops request-owned cost work at %s",
  async (cause) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const scope = new AsyncWorkScope();
    const controller = new AbortController();
    const started = createDeferred<AbortSignal | undefined>();
    const release = createDeferred();
    const respond = vi.fn();
    loadCost.mockImplementationOnce(async () => {
      const signal = getAsyncWorkSignal();
      started.resolve(signal);
      if (cause === "reply") {
        void trackAsyncWork(() => release.promise);
      } else {
        await release.promise;
      }
      return costSummary(7, 1);
    });
    const pending = scope
      .track(() => invokeUsage("usage.cost", dates, {}, { signal: controller.signal, respond }))
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    try {
      const signal = await started.promise;
      expect(signal).toBeDefined();
      if (cause === "reply") {
        await pending;
        expectUsage(usageReply(respond), { totals: { totalTokens: 7 } });
      } else if (cause === "disconnect") {
        controller.abort(new Error("cost client disconnected"));
      } else {
        await vi.advanceTimersByTimeAsync(15_000);
      }
      expect(signal!.aborted).toBe(true);
      if (cause === "deadline") {
        await pending;
        expect(usageReply(respond)).toEqual([
          false,
          undefined,
          { code: "UNAVAILABLE", message: expect.stringContaining("15-second budget") },
        ]);
      } else if (cause === "disconnect") {
        expect(await pending).toBe(controller.signal.reason);
        expect(respond).not.toHaveBeenCalled();
      }
    } finally {
      release.resolve();
      await pending;
      await scope.drain();
      vi.useRealTimers();
    }
  },
);

it.each(["main", "all"])(
  "returns the retained incomplete cost summary at the deadline for %s",
  async (scope) => {
    const config = agents("main");
    const params = { ...dates, ...(scope === "all" ? { agentScope: "all" } : { agentId: "main" }) };
    const cacheStatus = {
      status: "refreshing" as const,
      cachedFiles: 1,
      pendingFiles: 1,
      staleFiles: 0,
    };
    loadCost.mockResolvedValueOnce({ ...costSummary(10, 1), cacheStatus });
    const first = await request(params, config);
    expectUsage(first, { cacheStatus });
    expect(first[1]).not.toHaveProperty("partial");

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const started = createDeferred();
    const release = createDeferred();
    loadCost.mockImplementationOnce(async () => {
      started.resolve();
      await release.promise;
      return costSummary(20, 2);
    });
    const respond = vi.fn();
    const pending = request(params, config, "usage.cost", respond);
    try {
      await started.promise;
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await pending).toEqual([
        false,
        undefined,
        {
          code: "UNAVAILABLE",
          message:
            "Usage cost request exceeded its 15-second budget; retry later or request a shorter date range.",
          details: {
            partialSummary: expect.objectContaining({
              totals: expect.objectContaining({ totalTokens: 10, totalCost: 1 }),
              cacheStatus,
              partial: {
                reason: "time-budget",
                message:
                  "Usage cost request exceeded its 15-second budget; these totals may be incomplete. Retry later.",
              },
            }),
          },
        },
      ]);
    } finally {
      release.resolve();
      await pending;
      vi.useRealTimers();
    }
  },
);

it.each([
  { scope: "one agent", ids: ["main"], ready: ["main"], totalTokens: 10 },
  { scope: "all agents", ids: ["main", "ops"], ready: ["main", "ops"], totalTokens: 20 },
  { scope: "all agents but one", ids: ["main", "ops"], ready: ["main"], totalTokens: undefined },
  {
    scope: "all agents after the agent list changed",
    ids: ["main", "ops"],
    ready: ["main", "ops"],
    topologyChange: true,
    totalTokens: undefined,
  },
  {
    scope: "all agents on the retry after the agent list changed",
    ids: ["main", "ops"],
    ready: ["main", "ops"],
    topologyChange: true,
    retried: true,
    totalTokens: undefined,
  },
])(
  "returns totals read before the deadline without a retained summary for $scope",
  async ({ ids, ready, topologyChange, retried, totalTokens }) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const cacheStatus = {
      status: "refreshing" as const,
      cachedFiles: 1,
      pendingFiles: 0,
      staleFiles: 1,
    };
    const release = createDeferred();
    const firstAttempt = createDeferred();
    const retry = createDeferred();
    let calls = 0;
    const started = new Map(ids.map((id) => [id, createDeferred()]));
    loadCost.mockImplementation(async ({ agentId, onInterim }) => {
      const call = ++calls;
      if (ready.includes(agentId)) {
        onInterim?.({ ...costSummary(10, 1), cacheStatus });
      }
      started.get(agentId)?.resolve();
      if (call === ids.length * 2) {
        retry.resolve();
      }
      await (retried && call <= ids.length ? firstAttempt.promise : release.promise);
      return costSummary(30, 3);
    });
    onTestFinished(() => void loadCost.mockImplementation(async () => costSummary(1, 0)));
    const params = { ...dates, ...(ids.length > 1 ? { agentScope: "all" } : { agentId: "main" }) };
    const pending = request(params, agents(...ids));
    try {
      await Promise.all([...started.values()].map(({ promise }) => promise));
      publishSessionCostUsageUpdated("main");
      if (topologyChange) {
        sessionChanges.emit({ all: true, scope: { agentId: "ops", topology: true } });
      }
      if (retried) {
        firstAttempt.resolve();
        await retry.promise;
      }
      await vi.advanceTimersByTimeAsync(15_000);
      const [ok, result, error] = await pending;
      expect(ok).toBe(false);
      expect(result).toBeUndefined();
      expect(error).toMatchObject({ code: "UNAVAILABLE" });
      if (totalTokens === undefined) {
        expect(error).not.toHaveProperty("details");
      } else {
        expect(error).toMatchObject({
          details: {
            partialSummary: {
              totals: { totalTokens },
              cacheStatus: { status: "refreshing" },
              partial: { reason: "time-budget" },
            },
          },
        });
      }
    } finally {
      firstAttempt.resolve();
      release.resolve();
      await pending;
      vi.useRealTimers();
    }
  },
);

it.each(["main", "all"])(
  "returns complete totals retained by another request at the deadline for %s",
  async (scope) => {
    const config = agents("main");
    const params = { ...dates, ...(scope === "all" ? { agentScope: "all" } : { agentId: "main" }) };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const started = createDeferred();
    const release = createDeferred();
    loadCost.mockImplementationOnce(async () => {
      started.resolve();
      await release.promise;
      return costSummary(10, 1);
    });
    const pending = request(params, config);
    try {
      await started.promise;
      const cacheStatus = {
        status: "fresh" as const,
        cachedFiles: 1,
        pendingFiles: 0,
        staleFiles: 0,
      };
      loadCost.mockResolvedValueOnce({ ...costSummary(20, 2), cacheStatus });
      expectUsage(await request(params, config), { totals: { totalTokens: 20 } });
      await vi.advanceTimersByTimeAsync(15_000);
      const reply = await pending;
      expectUsage(reply, { totals: { totalTokens: 20, totalCost: 2 }, cacheStatus });
      expect(reply[1]).not.toHaveProperty("partial");
    } finally {
      release.resolve();
      await pending;
      vi.useRealTimers();
    }
  },
);

it.each(["unavailable", "newer"] as const)(
  "drops a cost summary invalidated during the deadline wait: %s",
  async (outcome) => {
    const config = agents("main");
    const params = { ...dates, agentId: "main" };
    const cacheStatus = {
      status: "refreshing" as const,
      cachedFiles: 1,
      pendingFiles: 1,
      staleFiles: 0,
    };
    loadCost.mockResolvedValueOnce({ ...costSummary(10, 1), cacheStatus });
    expectUsage(await request(params, config), { cacheStatus });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const started = createDeferred();
    const release = createDeferred();
    loadCost.mockImplementationOnce(async () => {
      started.resolve();
      await release.promise;
      return costSummary(30, 3);
    });
    const pending = request(params, config);
    try {
      await started.promise;
      publishSessionCostUsageUpdated("main");
      if (outcome === "newer") {
        loadCost.mockResolvedValueOnce({ ...costSummary(20, 2), cacheStatus });
        expectUsage(await request(params, config), { totals: { totalTokens: 20 } });
      }
      await vi.advanceTimersByTimeAsync(15_000);
      if (outcome === "newer") {
        expect(await pending).toMatchObject([
          false,
          undefined,
          {
            code: "UNAVAILABLE",
            details: {
              partialSummary: {
                totals: { totalTokens: 20, totalCost: 2 },
                partial: { reason: "time-budget" },
              },
            },
          },
        ]);
      } else {
        expect(await pending).toEqual([
          false,
          undefined,
          { code: "UNAVAILABLE", message: expect.stringContaining("15-second budget") },
        ]);
      }
    } finally {
      release.resolve();
      await pending;
      vi.useRealTimers();
    }
  },
);

it("reuses current cost facts after the former freshness timeout", async () => {
  const config = {};
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  try {
    await request(dates, config);
    clock.mockReturnValue(60_000);
    await request(dates, config);
    expect(loadCost).toHaveBeenCalledTimes(1);
  } finally {
    clock.mockRestore();
  }
});

it("bounds all-agent cache loads", async () => {
  const { promise: released, resolve: release } = createDeferred();
  const { promise: firstBatch, resolve: startedBatch } = createDeferred();
  loadCost.mockImplementation(async () => {
    if (loadCost.mock.calls.length === 12) {
      startedBatch();
    }
    await released;
    return costSummary(1, 0);
  });
  const config = agents(...Array.from({ length: 13 }, (_, i) => `agent-${i}`));
  const response = request(allAgents, config);
  try {
    await firstBatch;
    expect(loadCost).toHaveBeenCalledTimes(12);
    release();
    expect(await response).toMatchObject([true, { totals: { totalTokens: 13 } }, undefined]);
  } finally {
    release();
    await response;
  }
});

it("rejects the aggregate when one agent task fails", async () => {
  const failure = new Error("agent usage load failed");
  loadCost.mockResolvedValueOnce(costSummary(1, 0)).mockRejectedValueOnce(failure);
  const respond = vi.fn();
  await expect(request(allAgents, agents("main", "broken"), "usage.cost", respond)).rejects.toBe(
    failure,
  );
  expect(respond).not.toHaveBeenCalled();
});

it.each(["topology retry", "cached fallback"])(
  "discards unfinished usage from a rejected aggregate on %s",
  async (scenario) => {
    const config = agents("main", "opus");
    const context = { getRuntimeConfig: () => config, requestUsageBackfill: vi.fn() };
    const read = async () =>
      usageReply(await invokeUsage("usage.cost", allAgents, config, { context }));
    const partial = {
      ...costSummary(2, 1),
      cacheStatus: {
        status: "refreshing" as const,
        cachedFiles: 1,
        pendingFiles: 1,
        staleFiles: 1,
      },
    };
    if (scenario === "cached fallback") {
      loadCost.mockResolvedValue(partial);
      expectUsage(await read(), { totals: { totalTokens: 4 } });
    }
    let discarded = false;
    loadCost.mockImplementation(async ({ agentId, onPendingRefresh }) => {
      if (agentId === "main" && !discarded) {
        discarded = true;
        onPendingRefresh?.({ agentId, storePath: "/discarded", sessionFiles: ["discarded"] });
        if (scenario === "topology retry") {
          sessionChanges.emit({ all: true, scope: "stores" });
        }
        return partial;
      }
      if (scenario === "cached fallback") {
        throw new Error("second agent failed");
      }
      return costSummary(5, 1);
    });
    expectUsage(await read(), { totals: { totalTokens: scenario === "cached fallback" ? 4 : 10 } });
    expect(discarded).toBe(true);
    expect(context.requestUsageBackfill).not.toHaveBeenCalled();
  },
);

it.each(["closed", "failed"])(
  "does not retain usage work when the reply is %s",
  async (outcome) => {
    const config = agents("main");
    const context = { getRuntimeConfig: () => config, requestUsageBackfill: vi.fn() };
    loadCost.mockImplementationOnce(async ({ onPendingRefresh }) => {
      onPendingRefresh?.({ agentId: "main", storePath: "/main", sessionFiles: ["stale"] });
      return {
        ...costSummary(0, 0),
        cacheStatus: { status: "refreshing", pendingFiles: 1, staleFiles: 1, cachedFiles: 0 },
      };
    });
    const reply = usageReply(await invokeUsage("usage.cost", dates, config, { context }));
    const observe: Parameters<RespondFn>[4] = reply[4];
    if (outcome === "failed") {
      observe?.(128)(new Error("write failed"));
    }
    expect(context.requestUsageBackfill).not.toHaveBeenCalled();
  },
);
