import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { describePendingFakeTimers } from "../../test/helpers/fake-timer-diagnostics.js";
import { awaitGateBeforeSettlement, withinTest } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.sqlite-entry.js";
import {
  invokeUsage,
  usageReply,
  writeUsage,
} from "../gateway/server-methods/usage.test-support.js";
import { setLoggerOverride } from "../logging/logger.js";
import { loggingState } from "../logging/state.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { createDeferredCore } from "../shared/deferred.js";
import { readAgentDeletionJournalStatusInWorker } from "../state/agent-deletion-journal.read.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { ensureSessionUsageTables } from "../state/openclaw-agent-session-usage-schema.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { closeStateDatabaseForTest } from "../test-utils/database-cleanup.js";
import { withEnvAsync } from "../test-utils/env.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { claimAgentRunContext, releaseAgentRunContext } from "./agent-run-registry.js";
import {
  MissingUsageTranscriptsError,
  refreshCostUsageCacheForAgent as refreshAgent,
  USAGE_COST_REFRESH_BATCH_SIZE,
} from "./session-cost-usage-aggregation.js";
import {
  loadUsageOverviewSqlFromCache,
  requestCostUsageCacheRefresh as requestRefresh,
} from "./session-cost-usage-cache-runtime.js";
import { acquireUsageLock } from "./session-cost-usage-cache.fixtures.test-support.js";
import { createUsageOverviewBatchBuilder } from "./session-cost-usage-overview-batch.js";
import { createEmptyCostUsageTotals } from "./session-cost-usage-totals.js";
import * as workerRuntime from "./session-cost-usage-worker-runtime.js";
import {
  loadCostUsageSummary,
  loadCostUsageSummaryFromCache as loadSummary,
  loadSessionCostSummary,
  loadSessionCostSummariesFromCache as loadSessions,
  loadSessionUsageOverviewFromCache as loadOverview,
} from "./session-cost-usage.js";

const config = {};
const userLine = JSON.stringify({ message: { role: "user", content: "hello" } });
const usageLine = (id: string) =>
  JSON.stringify({
    type: "message",
    id,
    timestamp: "2026-09-18T00:00:00Z",
    message: {
      role: "assistant",
      provider: "test",
      model: "test",
      usage: { input: 7, output: 3, totalTokens: 10, cost: { total: 1 } },
    },
  }) + "\n";
async function tick(ms: number, calls: number) {
  await vi.advanceTimersByTimeAsync(ms);
  expect(refreshAgent).toHaveBeenCalledTimes(calls);
}
async function expectStale(params: Parameters<typeof loadSummary>[0]) {
  expect(await loadSummary({ ...params, requestRefresh: false })).toMatchObject({
    cacheStatus: { status: "stale" },
  });
}
function expectNoTimers() {
  expect(vi.getTimerCount(), describePendingFakeTimers()).toBe(0);
}
function readSession(
  agentId: string,
  sessionFile: string,
  extra: Partial<Parameters<typeof loadSessions>[0]> = {},
) {
  return loadSessions({ config, agentId, sessions: [{ sessionFile }], ...extra });
}

// mock-isolation: This suite owns refresh timers; filesystem observation has separate coverage.
vi.mock("./owned-directory-observation.js", () => ({
  observeOwnedDirectory: () => ({ close() {} }),
}));

vi.mock("./session-cost-usage-aggregation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-cost-usage-aggregation.js")>()),
  refreshCostUsageCacheForAgent: vi.fn(),
}));

const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(() => onTestFinished(cleanup)),
);

it("doubles consecutive busy delays, caps them, and resets after success", async () => {
  await withRefreshFixture(
    async ({ agentId, files: [sessionFile], refresh, hold, request }) => {
      const params = { config, agentId, startMs: 0, endMs: Date.now() };
      const fullRefresh = hold("refreshed");
      let queuedSubset: ReturnType<typeof loadSessions> | undefined;
      refresh.mockResolvedValue("refreshed");
      for (let attempt = 0; attempt < 10; attempt++) {
        refresh.mockResolvedValueOnce("busy");
      }
      refresh.mockImplementationOnce(() => {
        queuedSubset = readSession(params.agentId, sessionFile, { requestRefresh: false });
        return fullRefresh.promise;
      });
      refresh.mockResolvedValueOnce("busy");
      try {
        request();
        await tick(0, 1);
        for (const [index, delayMs] of [
          50, 100, 200, 400, 800, 1_600, 3_200, 5_000, 5_000,
        ].entries()) {
          await tick(delayMs - 1, index + 1);
          await tick(1, index + 2);
        }
        await tick(4_999, 10);
        await vi.advanceTimersByTimeAsync(1);
        fullRefresh.resolve("refreshed");
        await fullRefresh.promise;
        await tick(0, 12);
        expect(refresh.mock.calls[10]?.[0].sessionFiles).toBeUndefined();
        expect(refresh.mock.calls[11]?.[0].sessionFiles).toEqual([sessionFile]);
        await tick(49, 12);
        await tick(1, 13);
        await queuedSubset;
        expectNoTimers();
        await expectStale(params);
      } finally {
        refresh.mockResolvedValue("refreshed");
        fullRefresh.resolve("refreshed");
        await fullRefresh.promise;
        await vi.runOnlyPendingTimersAsync();
        await queuedSubset;
      }
    },
    { fileCount: 1 },
  );
});

function makeRefreshFixture(agentId: string, files: [string, string]) {
  const scopes: AsyncWorkScope[] = [];
  const newScope = () => {
    const owner = new AsyncWorkScope();
    scopes.push(owner);
    return owner;
  };
  const scope = newScope();
  const refresh = vi.mocked(refreshAgent);
  const releases: Array<() => void> = [];
  const reads: Promise<unknown>[] = [];
  const hold = <const T>(value: T) => {
    const deferred = createDeferredCore<T>();
    releases.push(() => deferred.resolve(value));
    return deferred;
  };
  const request = (extra: Partial<Parameters<typeof requestRefresh>[0]> = {}, owner = scope) =>
    owner.run(() =>
      requestRefresh({
        config,
        agentId,
        storePath: path.dirname(files[0]),
        ...extra,
      }),
    );
  const read = (file = files[0], extra: Partial<Parameters<typeof loadSessions>[0]> = {}) => {
    const reading = readSession(agentId, file, { requestRefresh: false, ...extra });
    reads.push(reading);
    return reading;
  };
  return {
    agentId,
    files,
    storePath: path.dirname(files[0]),
    request,
    read,
    dirty: (file = files[0], owner = scope) =>
      request({ sessionFiles: [file], coalesce: true }, owner),
    scope,
    newScope,
    refresh,
    hold,
    event: () => hold<void>(undefined),
    async close() {
      for (const owner of scopes) {
        owner.beginClose();
      }
      for (const release of releases) {
        release();
      }
      if (vi.isFakeTimers()) {
        await vi.advanceTimersByTimeAsync(50);
      }
      await Promise.all(scopes.map((owner) => owner.drain()));
      await Promise.allSettled(reads);
    },
  };
}

it("preserves a persistent archive error after publication recovery fails", async () => {
  await withRefreshFixture(
    async ({ agentId, refresh }) => {
      const error = Object.assign(new Error("archive read failed"), { code: "EIO" });
      refresh.mockRejectedValue(error);
      const report = loadSummary({ config, agentId, startMs: 0, endMs: Date.now() });
      await expect(report).rejects.toBe(error);
      expect(refresh).toHaveBeenCalledTimes(2);
    },
    { fakeTimers: false },
  );
});

async function useRealRefresh() {
  const actual = await vi.importActual<typeof import("./session-cost-usage-aggregation.js")>(
    "./session-cost-usage-aggregation.js",
  );
  vi.mocked(refreshAgent).mockImplementation(actual.refreshCostUsageCacheForAgent);
  return actual.refreshCostUsageCacheForAgent;
}

it("does not republish a selected transcript that disappeared during refresh", async () => {
  await withRefreshFixture(
    async ({ agentId, files: [sessionFile], refresh, scope }) => {
      const actual = await useRealRefresh();
      refresh.mockImplementationOnce(async (params) => {
        await fs.rm(sessionFile);
        return actual(params);
      });
      const report = scope.track(() => loadSessionCostSummary({ config, agentId, sessionFile }));
      await expect(report).resolves.toBeNull();
      await scope.runWhenIdle(() => {});
      const attempts = refresh.mock.calls.filter(([p]) => p.sessionFiles?.includes(sessionFile));
      expect(attempts).toHaveLength(1);
    },
    { fileCount: 1, fakeTimers: false },
  );
});

it("keeps a direct total partial when a deferred file disappears before selection", async () => {
  await withRefreshFixture(
    async ({ agentId, files: [first] }) => {
      const size = USAGE_COST_REFRESH_BATCH_SIZE;
      await Promise.all(
        Array.from({ length: size }, (_, i) =>
          fs.writeFile(path.join(path.dirname(first), `f${i}.jsonl`), usageLine(String(i))),
        ),
      );
      await useRealRefresh();
      const worker = await import("./session-cost-usage-worker-runtime.js");
      const run = worker.runUsageCostWorker;
      using _ = vi.spyOn(worker, "runUsageCostWorker").mockImplementationOnce(async (...args) => {
        const result = await run(...args);
        if (result.kind !== "refresh" || !result.remainingFiles?.length) {
          throw new Error("Expected a deferred transcript");
        }
        await fs.rm(result.remainingFiles[0]!.sessionFile);
        return result;
      });
      const options = { config, agentId, startMs: 0, endMs: Date.now() };
      await expect(loadCostUsageSummary(options)).resolves.toMatchObject({
        totals: { totalCost: size },
        cacheStatus: { status: "partial" },
      });
      await expect(loadCostUsageSummary(options)).resolves.toMatchObject({
        totals: { totalCost: size },
        cacheStatus: { status: "fresh" },
      });
    },
    { fileCount: 1, fakeTimers: false, firstRecord: usageLine("first") },
  );
});

it("counts surviving archives when selected files disappear across batches", async () => {
  await withRefreshFixture(
    async ({ agentId, files: [first], refresh, scope, hold }) => {
      const size = USAGE_COST_REFRESH_BATCH_SIZE;
      const files = Array.from({ length: size + 1 }, (_, i) =>
        path.join(path.dirname(first), `a${i}.jsonl`),
      );
      await Promise.all(files.map((file) => fs.writeFile(file, usageLine(file))));
      const actual = await useRealRefresh();
      const inventory = hold("refreshed");
      refresh.mockImplementation((params) =>
        params.sessionFiles ? actual(params) : inventory.promise,
      );
      const firstBatch = createDeferredCore();
      refresh.mockImplementationOnce(async (params) => {
        const selected = new Set(params.sessionFiles);
        await fs.rm(files.find((file) => selected.has(file))!);
        await fs.rm(files.find((file) => !selected.has(file))!);
        return actual(params).finally(() => firstBatch.resolve());
      });
      const reading = scope.track(() =>
        loadSummary({ config, agentId, startMs: 0, endMs: Date.now() }),
      );
      await awaitGateBeforeSettlement(firstBatch.promise, reading, "Report skipped publication");
      await vi.advanceTimersByTimeAsync(1);
      const report = await reading;
      expect(report.totals.totalCost).toBe(size);
      expect(scope.hasPendingWork).toBe(true);
      expect(report.cacheStatus?.status).toBe("partial");
    },
    { fileCount: 1, firstRecord: usageLine("first") },
  );
});

it("backs off a refresh that exhausted its worker without delaying a different session", async () => {
  await withRefreshFixture(async ({ files: [first, second], refresh, request }) => {
    refresh.mockRejectedValueOnce(
      Object.assign(new Error("Worker terminated due to reaching memory limit"), {
        code: "ERR_WORKER_OUT_OF_MEMORY",
      }),
    );
    refresh.mockResolvedValue("refreshed");
    request({ sessionFiles: [first] });
    await tick(0, 1);

    request({ sessionFiles: [first] });
    request();
    await tick(60_000, 1);
    request({ sessionFiles: [second] });
    await tick(0, 2);
    expect(refresh.mock.lastCall?.[0].sessionFiles).toEqual([second]);

    await tick(4 * 60_000, 2);
    request({ sessionFiles: [first] });
    await tick(0, 3);
    expect(refresh.mock.lastCall?.[0].sessionFiles).toEqual([first]);
  });
});

it("keeps targeted refreshes paused after a full refresh exhausts its worker", async () => {
  await withRefreshFixture(async ({ files: [first], refresh, request }) => {
    refresh.mockRejectedValueOnce(
      Object.assign(new Error("Worker terminated due to reaching memory limit"), {
        code: "ERR_WORKER_OUT_OF_MEMORY",
      }),
    );
    refresh.mockResolvedValue("refreshed");
    request();
    await tick(0, 1);
    request({ sessionFiles: [first] });
    await tick(60_000, 1);

    await tick(4 * 60_000, 1);
    request({ sessionFiles: [first] });
    await tick(0, 2);
    expect(refresh.mock.lastCall?.[0].sessionFiles).toEqual([first]);
  });
});

async function withRefreshFixture(
  run: (fixture: ReturnType<typeof makeRefreshFixture>) => Promise<void>,
  { fileCount = 2, fakeTimers = true, firstRecord = userLine } = {},
): Promise<void> {
  const root = tempDirs.make("openclaw-session-cost-lifetime-");
  const agentId = "refresh-test";
  const sessionsDir = path.join(root, "agents", agentId, "sessions");
  const sessionFiles: [string, string] = [
    path.join(sessionsDir, "first.jsonl"),
    path.join(sessionsDir, "second.jsonl"),
  ];
  await fs.mkdir(sessionsDir, { recursive: true });
  await Promise.all(
    sessionFiles
      .slice(0, fileCount)
      .map((file, index) => fs.writeFile(file, index === 0 ? firstRecord : userLine)),
  );
  await withEnvAsync({ OPENCLAW_STATE_DIR: root }, async () => {
    const fixture = makeRefreshFixture(agentId, sessionFiles);
    try {
      openOpenClawStateDatabase();
      await readAgentDeletionJournalStatusInWorker(agentId);
      if (fakeTimers) {
        vi.useFakeTimers();
      }
      await run(fixture);
    } finally {
      try {
        await fixture.close();
      } finally {
        fixture.refresh.mockReset();
        vi.useRealTimers();
        await closeStateDatabaseForTest();
      }
    }
  });
}

const test = it.extend<{ usage: ReturnType<typeof makeRefreshFixture> }>({
  usage: async ({ task: _task }, use) => withRefreshFixture(use),
});

test.for(["missing", "error", "timeout"] as const)(
  "keeps the loaded SQLite projection on catch-up %s",
  async (outcome, { usage: { agentId, storePath, scope, refresh, hold } }) => {
    const sessionFile = `sqlite:${agentId}:selected:${path.join(storePath, "sessions.json")}`;
    const row = { key: sessionFile, valueJson: "{}", updatedAt: 1 };
    const snapshot = {
      staleSessionFiles: [sessionFile],
      invalidRows: [row],
      cacheStatus: { status: "partial" as const, cachedFiles: 0, pendingFiles: 1, staleFiles: 1 },
    };
    const worker = vi
      .spyOn(workerRuntime, "runUsageCostWorker")
      .mockImplementation(async (_, operation) =>
        operation.kind === "overview"
          ? {
              kind: "overview",
              ...snapshot,
              computing: [true],
              summarizing: 1,
              batch: createUsageOverviewBatchBuilder().finish(),
            }
          : {
              kind: "sessions",
              ...snapshot,
              summaries: [{ ...createEmptyCostUsageTotals(), staleSince: 1, refreshing: false }],
            },
      );
    const held = hold("refreshed");
    if (outcome === "missing") {
      refresh.mockImplementation(async ({ sessionFiles }) => {
        if (sessionFiles) {
          throw new MissingUsageTranscriptsError([sessionFile]);
        }
        return "refreshed";
      });
    } else if (outcome === "error") {
      refresh.mockRejectedValue(
        Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" }),
      );
    } else {
      refresh.mockReturnValue(held.promise);
    }
    try {
      const reading = scope.track(async () =>
        outcome === "error"
          ? loadOverview({
              agentId,
              config,
              families: [[{ sessionFile }]],
              startMs: 0,
              endMs: Date.now(),
              publicationDeadline: performance.now() + 1000,
            })
          : readSession(agentId, sessionFile, { maxPublicationWaitMs: 100.5 }),
      );
      const settled = Promise.allSettled([reading]);
      await vi.waitFor(() => expect(worker).toHaveBeenCalledTimes(1), { interval: 1 });
      await vi.advanceTimersByTimeAsync(105);
      const [result] = await settled;
      expect(result).toMatchObject({
        status: "fulfilled",
        value: { cacheStatus: { status: outcome === "timeout" ? "refreshing" : "partial" } },
      });
      expect(worker).toHaveBeenCalledTimes(1);
      expect(refresh.mock.calls[0]?.[0].rebuildRows).toEqual([row]);
      if (outcome === "timeout") {
        expect(result).toMatchObject({
          value: { summaries: [{ staleSince: 1, refreshing: true }] },
        });
      }
      if (outcome === "missing") {
        expect(
          refresh.mock.calls.filter(([p]) => p.sessionFiles?.includes(sessionFile)),
        ).toHaveLength(1);
      }
    } finally {
      held.resolve("refreshed");
      worker.mockRestore();
    }
  },
);

test.for(["new", "joined"] as const)(
  "counts only unfinished %s detail work after a batch loses a transcript",
  async (mode, { usage: { agentId, storePath, refresh, scope, hold, request } }) => {
    const files = Array.from({ length: USAGE_COST_REFRESH_BATCH_SIZE + 1 }, (_, index) =>
      ["sqlite", agentId, String(index), path.join(storePath, "sessions.json")].join(":"),
    );
    const last = hold("refreshed");
    let committed = false;
    refresh
      .mockImplementationOnce(async ({ onUnreadableTranscripts }) => {
        onUnreadableTranscripts?.([files[0]!]);
        committed = true;
        return "refreshed";
      })
      .mockReturnValueOnce(last.promise);
    using worker = vi.spyOn(workerRuntime, "runUsageCostWorker").mockImplementation(async () => ({
      kind: "sessions",
      summaries: files.map((_, index) => ({
        ...createEmptyCostUsageTotals(),
        totalCost: committed && index > 0 && index < files.length - 1 ? 2 : 1,
        ...(!committed || index === 0 || index === files.length - 1
          ? { staleSince: 1, refreshing: false }
          : {}),
      })),
      cacheStatus: {
        status: "stale",
        cachedFiles: 0,
        pendingFiles: files.length,
        staleFiles: files.length,
      },
      staleSessionFiles: committed ? [files[0]!, files.at(-1)!] : files,
      invalidRows: [],
    }));
    if (mode === "joined") {
      request({ sessionFiles: files });
    }
    const reading = scope.track(() =>
      loadSessions({
        agentId,
        config,
        sessions: files.map((sessionFile) => ({ sessionFile })),
        requestRefresh: mode !== "joined",
        maxPublicationWaitMs: 1000,
      }),
    );
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(2), { interval: 1 });
    expect(refresh.mock.lastCall?.[0].sessionFiles).toEqual(files.slice(-1));
    await vi.advanceTimersByTimeAsync(1000);
    const result = await reading;
    expect(result.cacheStatus).toMatchObject({ status: "refreshing", pendingFiles: 1 });
    expect(result.summaries.filter((summary) => summary?.refreshing)).toEqual([
      result.summaries.at(-1),
    ]);
    expect(result.summaries[1]).toMatchObject({ totalCost: 2 });
    expect(worker).toHaveBeenCalledTimes(mode === "joined" ? 1 : 2);
  },
);

test("reads settled SQL Overview batches without requeueing the running batch", async ({
  usage: { agentId, storePath, refresh, scope, hold },
}) => {
  const files = Array.from({ length: USAGE_COST_REFRESH_BATCH_SIZE + 1 }, (_, index) =>
    ["sqlite", agentId, String(index), path.join(storePath, "sessions.json")].join(":"),
  );
  const last = hold("refreshed");
  let pending = files;
  refresh
    .mockResolvedValue("refreshed")
    .mockImplementationOnce(async () => {
      pending = files.slice(-1);
      return "refreshed";
    })
    .mockReturnValueOnce(last.promise);
  using worker = vi.spyOn(workerRuntime, "runUsageCostWorker").mockImplementation(async () => ({
    kind: "overview-sql",
    dates: [],
    staleSessionFiles: pending,
    report: {
      population: files.length,
      instances: files.length,
      pending: pending.length,
      refreshedAt: 1,
      counted: files.length,
      longestDurationMs: 0,
      durationMs: 0,
      durationCount: 0,
      tableTotals: { tokens: files.length, cost: files.length - pending.length, errors: 0 },
      channels: [],
      creators: [],
      creatorOptions: [],
      creatorDays: [],
      creatorActivity: [],
      filters: { provider: [], model: [], tool: [] },
      page: [],
      entries: {},
      rangeKeys: [],
      refresh: [],
      pricingFiles: pending,
      refreshFiles: pending,
    },
  }));
  const reading = scope.track(() =>
    loadUsageOverviewSqlFromCache({
      agentId,
      config,
      startMs: 0,
      endMs: Date.now(),
      grouping: "instance",
      page: { size: 50, sort: "recent", ascending: false, selected: [] },
      publicationDeadline: performance.now() + 1000,
    }),
  );
  await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(2), { interval: 1 });
  await vi.advanceTimersByTimeAsync(1000);
  expect(await reading).toMatchObject({
    queued: 1,
    report: { pricingFiles: files.slice(-1), tableTotals: { cost: USAGE_COST_REFRESH_BATCH_SIZE } },
  });
  expect(worker).toHaveBeenCalledTimes(2);
  last.resolve("refreshed");
  await tick(1, 2);
});

test.for(["new", "joined", "coalesced then requested"] as const)(
  "reports admitted JSONL work after a %s detail read loses SQLite",
  async (
    mode,
    {
      usage: {
        agentId,
        storePath,
        files: [archive],
        refresh,
        scope,
        hold,
        request,
      },
    },
  ) => {
    const lost = `sqlite:${agentId}:lost:${path.join(storePath, "sessions.json")}`;
    const loss = hold("refreshed");
    const pending = hold("refreshed");
    refresh.mockImplementation(async (params) => {
      if (params.sessionFiles?.includes(lost)) {
        await loss.promise;
        params.onUnreadableTranscripts?.([lost]);
        return "refreshed";
      }
      return pending.promise;
    });
    using worker = vi.spyOn(workerRuntime, "runUsageCostWorker").mockResolvedValue({
      kind: "sessions",
      summaries: [null, { ...createEmptyCostUsageTotals(), staleSince: 1, refreshing: false }],
      cacheStatus: { status: "partial", cachedFiles: 1, pendingFiles: 2, staleFiles: 2 },
      staleSessionFiles: [lost, archive],
      invalidRows: [],
    });
    if (mode !== "new") {
      request({ sessionFiles: [lost] });
      await tick(0, 1);
      if (mode === "coalesced then requested") {
        request({ sessionFiles: [archive], coalesce: true });
      }
      request({ sessionFiles: [archive] });
    }
    const reading = scope.track(() =>
      loadSessions({
        agentId,
        config,
        sessions: [{ sessionFile: lost }, { sessionFile: archive }],
        maxPublicationWaitMs: 1000,
      }),
    );
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1), { interval: 1 });
    await vi.advanceTimersByTimeAsync(0);
    loss.resolve("refreshed");
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(2), { interval: 1 });
    await vi.advanceTimersByTimeAsync(1000);
    const result = await reading;
    expect(result.cacheStatus).toMatchObject({ status: "refreshing", pendingFiles: 1 });
    expect(result.summaries[1]).toMatchObject({ staleSince: 1, refreshing: true });
    expect(worker).toHaveBeenCalledOnce();
  },
);

test.for(["completes", "times out"] as const)(
  "reports a surviving SQLite session that %s after an earlier loss",
  async (outcome, { usage: { agentId, storePath, request, refresh, scope, hold } }) => {
    const gone = `sqlite:${agentId}:gone:${path.join(storePath, "sessions.json")}`;
    const live = `sqlite:${agentId}:live:${path.join(storePath, "sessions.json")}`;
    const sessions = [{ sessionFile: gone }, { sessionFile: live }];
    const held = hold("refreshed");
    refresh.mockImplementation(async ({ sessionFiles }) => {
      if (sessionFiles?.includes(gone)) {
        throw new MissingUsageTranscriptsError([gone]);
      }
      return sessionFiles?.includes(live) && outcome === "times out" ? held.promise : "refreshed";
    });
    let reads = 0;
    using _ = vi.spyOn(workerRuntime, "runUsageCostWorker").mockImplementation(async () => {
      const ready = ++reads > 1;
      return {
        kind: "sessions",
        summaries: [
          null,
          {
            ...createEmptyCostUsageTotals(),
            totalTokens: ready ? 42 : 21,
            ...(!ready && { staleSince: 1, refreshing: false }),
          },
        ],
        cacheStatus: {
          status: "partial",
          cachedFiles: 1,
          pendingFiles: ready ? 1 : 2,
          staleFiles: ready ? 1 : 2,
        },
        staleSessionFiles: ready ? [gone] : [gone, live],
        invalidRows: [],
      };
    });
    request({ sessionFiles: [gone] });
    const reading = scope.track(() =>
      loadSessions({ agentId, config, sessions, maxPublicationWaitMs: 1000 }),
    );
    await vi.waitFor(
      () =>
        expect(refresh.mock.calls.some(([params]) => params.sessionFiles?.includes(live))).toBe(
          true,
        ),
      { interval: 1 },
    );
    await vi.advanceTimersByTimeAsync(1000);
    expect(await reading).toMatchObject(
      outcome === "times out"
        ? {
            cacheStatus: { status: "refreshing" },
            summaries: [null, { totalTokens: 21, staleSince: 1, refreshing: true }],
          }
        : {
            cacheStatus: { status: "partial" },
            summaries: [null, { totalTokens: 42 }],
          },
    );
    expect(refresh.mock.calls.flatMap(([params]) => params.sessionFiles ?? [])).toEqual([
      gone,
      live,
    ]);
  },
);

it.each(["missing", "busy"] as const)(
  "returns a partial SQL overview after %s pricing catch-up",
  async (outcome) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const cfg = { agents: { entries: { main: {} } } };
      setRuntimeConfigSnapshot(cfg);
      const target = {
        agentId: "main",
        sessionId: "pending-price",
        sessionKey: "agent:main:pending-price",
      };
      const now = Date.now() - 1_000;
      replaceSessionEntrySync(target, { sessionId: target.sessionId, updatedAt: now });
      const { db, path: storePath } = openOpenClawAgentDatabase(target);
      ensureSessionUsageTables(db);
      await writeUsage(target, state.workspaceDir, 100, now, 0);
      const refresh = vi.mocked(refreshAgent);
      refresh.mockImplementation(async ({ sessionFiles }) => {
        if (outcome === "missing") {
          if (sessionFiles) {
            throw new MissingUsageTranscriptsError(sessionFiles);
          }
          return "refreshed";
        }
        throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
      });
      const work = new AsyncWorkScope();
      try {
        const [ok, payload, error] = usageReply(
          await work.track(() =>
            invokeUsage(
              "sessions.usage",
              { projection: "overview", range: "7d", mode: "specific" },
              cfg,
              {
                rows: {
                  storePath,
                  store: { [target.sessionKey]: { sessionId: target.sessionId, updatedAt: now } },
                },
              },
            ),
          ),
        );
        expect(ok, JSON.stringify(error)).toBe(true);
        expect(refresh).toHaveBeenCalled();
        expect(payload).toMatchObject({
          cacheStatus: { status: "partial" },
          totals: { totalTokens: 100, missingCostEntries: 1 },
        });
      } finally {
        await work.drain();
        refresh.mockReset();
      }
    });
  },
);

test("counts a coalesced SQLite write-through repair still running at the detail deadline", async ({
  usage: { agentId, storePath, dirty, request, refresh, hold },
}) => {
  const store = path.join(storePath, "sessions.json");
  const file = `sqlite:${agentId}:repair:${store}`;
  const applied = `sqlite:${agentId}:applied:${store}`;
  const repair = hold("refreshed");
  refresh.mockReturnValue(repair.promise);
  using worker = vi.spyOn(workerRuntime, "runUsageCostWorker").mockResolvedValue({
    kind: "sessions",
    summaries: [
      { ...createEmptyCostUsageTotals(), totalTokens: 10, staleSince: 1, refreshing: false },
      { ...createEmptyCostUsageTotals(), totalTokens: 20 },
    ],
    cacheStatus: { status: "partial", cachedFiles: 2, pendingFiles: 1, staleFiles: 1 },
    staleSessionFiles: [file],
    invalidRows: [],
  });
  dirty(file);
  request({ sessionFiles: [applied], coalesce: "applied" });
  const reading = loadSessions({
    config,
    agentId,
    sessions: [{ sessionFile: file }, { sessionFile: applied }],
    maxPublicationWaitMs: 100,
  });
  await tick(0, 1);
  expect(refresh.mock.calls[0]?.[0].sessionFiles).toContain(file);
  await vi.advanceTimersByTimeAsync(100);
  expect(await reading).toMatchObject({
    cacheStatus: { status: "refreshing", pendingFiles: 1 },
    summaries: [{ totalTokens: 10, staleSince: 1, refreshing: true }, { totalTokens: 20 }],
  });
  expect(worker).toHaveBeenCalledOnce();
});

test("keeps a SQLite repair queued when a clean append overlaps a busy retry", async ({
  usage: { agentId, storePath, request, dirty, refresh, hold },
}) => {
  const file = `sqlite:${agentId}:repair:${path.join(storePath, "sessions.json")}`;
  const retry = hold("refreshed");
  refresh
    .mockResolvedValue("refreshed")
    .mockResolvedValueOnce("busy")
    .mockReturnValueOnce(retry.promise);
  dirty(file);
  request({ sessionFiles: [file] });
  await tick(0, 1);
  const append = () => request({ sessionFiles: [file], coalesce: "applied" });
  append();
  await tick(49, 1);
  await tick(1, 2);
  append();
  retry.resolve("refreshed");
  await tick(29_999, 2);
  await tick(1, 3);
  expect(refresh.mock.calls[2]?.[0].sessionFiles).toEqual([file]);
});

it("stops a cancelled cost lookup before capturing its session", async () => {
  await withRefreshFixture(
    async ({ agentId, storePath }) => {
      const controller = new AbortController();
      const onSourceCaptured = vi.fn();
      const reading = loadSessionCostSummary({
        config,
        agentId,
        sessionTarget: {
          agentId,
          sessionId: "first",
          sessionKey: `agent:${agentId}:main`,
          storePath: path.join(storePath, "sessions.json"),
        },
        reportSignal: controller.signal,
        onSourceCaptured,
      });
      controller.abort(new Error("report cancelled"));
      await expect(reading).rejects.toBe(controller.signal.reason);
      expect(onSourceCaptured).not.toHaveBeenCalled();
    },
    { fakeTimers: false },
  );
});

it("returns marked stale session costs when another direct refresh stays busy", async () => {
  await withRefreshFixture(
    async ({ agentId, files: [sessionFile], refresh, scope }) => {
      const actual = await useRealRefresh();
      await actual({ config, agentId, sessionFiles: [sessionFile] });
      await fs.appendFile(sessionFile, usageLine("later"));
      await using lock = await acquireUsageLock(agentId);
      vi.useFakeTimers();
      const reading = scope.track(() => loadSessionCostSummary({ config, agentId, sessionFile }));
      const settled = vi.fn();
      void reading.then(settled, settled);
      try {
        await vi.waitFor(() => expect(refresh).toHaveBeenCalled(), {
          timeout: 10_000,
          interval: 1,
        });
        await vi.advanceTimersByTimeAsync(10_000);
        await vi.waitFor(
          () => expect(settled, "session-cost report wait budget").toHaveBeenCalled(),
          {
            timeout: 1_000,
          },
        );
        expect(await reading).toMatchObject({
          totalTokens: 10,
          totalCost: 1,
          staleSince: expect.any(Number),
          refreshing: true,
        });
        expect(scope.hasPendingWork).toBe(true);
      } finally {
        await lock.release();
        vi.useRealTimers();
        await reading;
      }
    },
    { fileCount: 1, fakeTimers: false, firstRecord: usageLine("first") },
  );
});

test("bounds fleet refreshes while a selected session can pass the backlog", async ({
  signal,
  usage: { request, refresh, hold, read, newScope, agentId, files, dirty },
}) => {
  for (const id of ["first", "second", "cancelled"]) {
    await readAgentDeletionJournalStatusInWorker(id);
  }
  const blocked = hold("refreshed");
  const cancelled = newScope();
  refresh.mockImplementation(async ({ sessionFiles }) => {
    return sessionFiles ? "refreshed" : blocked.promise;
  });
  request({ agentId: "first" });
  request({ agentId: "second" }, newScope());
  request({ agentId: "cancelled" }, cancelled);
  request();
  await tick(0, 2);
  await withinTest(cancelled.drain(), signal);
  const reading = read();
  await tick(0, 3);
  expect(refresh.mock.calls[2]?.[0].agentId).toBe(agentId);
  await withinTest(reading, signal);
  const appending = newScope();
  dirty(files[1], appending);
  await tick(30_000, 3);
  dirty(files[1], appending);
  blocked.resolve("refreshed");
  await tick(29_999, 4);
  expect(refresh.mock.calls[3]?.[0]).toMatchObject({ agentId, sessionFiles: undefined });
  await tick(1, 5);
  expect(refresh.mock.calls[4]?.[0].sessionFiles).toEqual([files[1]]);
});

test("keeps per-session quiet gaps across wall-clock rollback and unrelated reads", async ({
  signal,
  usage: { files, refresh, dirty, read },
}) => {
  refresh.mockResolvedValue("refreshed");
  dirty(files[0]);
  await withinTest(read(files[1]), signal);
  vi.spyOn(Date, "now").mockReturnValue(Date.now() - 120_000);
  await vi.advanceTimersByTimeAsync(20_000);
  dirty(files[0]);
  dirty(files[1]);
  await vi.advanceTimersByTimeAsync(20_000);
  dirty(files[1]);
  await tick(9_999, 0);
  await vi.advanceTimersByTimeAsync(1);
  expect(refresh.mock.calls.map(([params]) => params.sessionFiles)).toEqual([[files[0]]]);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(refresh.mock.calls.map(([params]) => params.sessionFiles)).toEqual(
    files.map((file) => [file]),
  );
  await tick(300_000, 2);
  expectNoTimers();
});

test("preserves oldest dirty age across turns and refreshes at its deadline while busy", async ({
  usage: { agentId, refresh, dirty },
}) => {
  refresh.mockResolvedValue("refreshed");
  let claim: ReturnType<typeof claimAgentRunContext>;
  try {
    dirty();
    for (let turn = 0; turn < 15; turn++) {
      claim = claimAgentRunContext("usage-batch-turn", { agentId }, { trackOwner: true });
      dirty();
      await vi.advanceTimersByTimeAsync(10_000);
      releaseAgentRunContext("usage-batch-turn", claim);
      await vi.advanceTimersByTimeAsync(10_000);
    }
    expect(refresh).toHaveBeenCalledTimes(1);
    dirty();
    claim = claimAgentRunContext("usage-batch-turn", { agentId }, { trackOwner: true });
    await tick(299_999, 1);
    dirty();
    await tick(1, 2);
    dirty();
    await tick(299_999, 2);
    await tick(1, 3);
    releaseAgentRunContext("usage-batch-turn", claim);
    await tick(0, 3);
  } finally {
    releaseAgentRunContext("usage-batch-turn", claim);
  }
});

test("keeps eligible retries bounded across overlapping turns and publications", async ({
  usage: { agentId, refresh, hold, dirty },
}) => {
  const held = hold("busy");
  refresh.mockResolvedValue("refreshed").mockReturnValueOnce(held.promise);
  let claim: ReturnType<typeof claimAgentRunContext>;
  try {
    dirty();
    await tick(30_000, 1);
    claim = claimAgentRunContext("usage-busy-turn", { agentId }, { trackOwner: true });
    dirty();
    held.resolve("busy");
    await tick(49, 1);
    await tick(1, 2);
    releaseAgentRunContext("usage-busy-turn", claim);
    await tick(0, 2);
  } finally {
    releaseAgentRunContext("usage-busy-turn", claim);
    held.resolve("busy");
  }
});

test.for(["file", "sqlite"] as const)(
  "retains appends arriving during refresh for the next quiet gap (%s)",
  async (kind, { usage: { agentId, storePath, files, refresh, hold, dirty, request } }) => {
    const file =
      kind === "sqlite"
        ? `sqlite:${agentId}:quiet:${path.join(storePath, "sessions.json")}`
        : files[0];
    const held = hold("refreshed");
    refresh.mockResolvedValue("refreshed").mockReturnValueOnce(held.promise);
    dirty(file);
    await tick(30_000, 1);
    request({ sessionFiles: [file], coalesce: kind === "sqlite" ? "applied" : true });
    held.resolve("refreshed");
    await tick(29_999, 1);
    await tick(1, 2);
    expect(refresh.mock.calls[1]?.[0].sessionFiles).toEqual([file]);
  },
);

test("coalesces repeated applied SQLite appends without a repair", async ({
  usage: { agentId, storePath, request },
}) => {
  const file = `sqlite:${agentId}:clean:${path.join(storePath, "sessions.json")}`;
  const append = () => request({ sessionFiles: [file], coalesce: "applied" });
  append();
  await tick(10_000, 0);
  append();
  await tick(30_000, 0);
  expectNoTimers();
});

it.for([false, true])(
  "returns exact session usage before bulk backfill finishes (dirty publication: %s)",
  async (coalesce, { signal }) => {
    const actual = await vi.importActual<typeof import("./session-cost-usage-aggregation.js")>(
      "./session-cost-usage-aggregation.js",
    );
    await withRefreshFixture(
      async ({
        agentId,
        files: [sessionFile],
        storePath,
        refresh,
        hold,
        event,
        dirty,
        request,
        read,
      }) => {
        await actual.refreshCostUsageCacheForAgent({
          config,
          agentId,
          sessionFiles: [sessionFile],
        });
        await fs.appendFile(sessionFile, usageLine("second"));
        const firstBatchEntered = event();
        const releaseFirstBatch = hold("refreshed");
        const releaseBulk = hold("refreshed");
        let appended = false;
        let bulkFinished = false;
        refresh.mockImplementation(async (params) => {
          if (!params.sessionFiles) {
            params.onRemaining?.(
              Array.from({ length: 121 }, (_, index) => {
                const file = path.join(storePath, `bulk-${index}.jsonl`);
                return { sessionFile: file, rollupId: file };
              }),
            );
            firstBatchEntered.resolve();
            return releaseFirstBatch.promise;
          }
          if (params.sessionFiles.includes(sessionFile)) {
            const result = await actual.refreshCostUsageCacheForAgent(params);
            if (!appended) {
              appended = true;
              await fs.appendFile(sessionFile, usageLine("during-refresh"));
              dirty();
            }
            return result;
          }
          await releaseBulk.promise;
          bulkFinished = true;
          return "refreshed";
        });
        request();
        await withinTest(firstBatchEntered.promise, signal);
        if (coalesce) {
          dirty();
        }
        const reading = read();
        const settled = vi.fn();
        void reading.then(settled, settled);
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 150);
        });
        expect(settled).not.toHaveBeenCalled();
        releaseFirstBatch.resolve("refreshed");
        const result = await withinTest(reading, signal);
        expect(result.summaries[0]).toMatchObject({
          input: 21,
          output: 9,
          totalTokens: 30,
          totalCost: 3,
        });
        expect(bulkFinished).toBe(false);
      },
      { fileCount: 1, fakeTimers: false, firstRecord: usageLine("first") },
    );
  },
);

test.for(["completes", "slow", "cancelled", "rollback", "publisher closes"] as const)(
  "keeps reader and publisher lifetimes separate during a bounded wait (%s)",
  async (phase, { usage: { agentId, files, refresh, hold, dirty, read, newScope } }) => {
    const refreshOwner = newScope();
    const requestOwner = newScope();
    const release = hold("refreshed");
    refresh.mockReturnValue(release.promise);
    const reason = new Error("usage client disconnected");
    await expectStale({ config, agentId, startMs: 0, endMs: Date.now() });
    dirty(files[0], refreshOwner);
    const reading = requestOwner.track(async () =>
      phase === "rollback"
        ? loadSummary({ config, agentId, startMs: 0, endMs: Date.now() })
        : read(files[0], { maxPublicationWaitMs: 100 }),
    );
    const result = Promise.allSettled([reading]);
    await tick(0, 1);
    if (phase === "rollback") {
      const settled = vi.fn();
      void reading.then(settled, settled);
      vi.spyOn(Date, "now").mockReturnValue(Date.now() - 90_000);
      await vi.advanceTimersByTimeAsync(10_000);
      await vi.waitFor(() => expect(settled).toHaveBeenCalled(), { timeout: 1_000 });
    }
    if (phase === "publisher closes") {
      refreshOwner.beginClose();
      release.resolve("refreshed");
    } else if (phase === "completes") {
      release.resolve("refreshed");
    } else if (phase === "cancelled") {
      requestOwner.beginClose(reason);
    } else if (phase === "slow") {
      await vi.advanceTimersByTimeAsync(100);
    }
    const [outcome] = await result;
    if (phase === "cancelled") {
      expect(outcome).toMatchObject({ status: "rejected", reason });
    } else {
      expect(outcome).toMatchObject({
        status: "fulfilled",
        value:
          phase === "rollback"
            ? { totals: { totalTokens: 0 }, cacheStatus: { status: "refreshing", staleFiles: 2 } }
            : { summaries: [null], cacheStatus: { status: "stale" } },
      });
    }
    if (phase !== "completes" && phase !== "publisher closes") {
      expect(refreshOwner.hasPendingWork).toBe(true);
      expect(refreshOwner.signal.aborted).toBe(false);
    }
    expectNoTimers();
  },
);

test("returns the committed overview while its refresh is still pending", async ({
  signal,
  usage: { agentId, files, refresh, hold, request, newScope },
}) => {
  const refreshOwner = newScope();
  const release = hold("refreshed");
  refresh.mockReturnValue(release.promise);
  request({ sessionFiles: [files[0]] }, refreshOwner);
  await tick(0, 1);
  const reading = newScope().track(() =>
    loadOverview({
      config,
      agentId,
      families: [[{ sessionFile: files[0] }]],
      startMs: Date.UTC(2026, 8, 18),
      endMs: Date.UTC(2026, 8, 19) - 1,
    }),
  );
  expect(await withinTest(reading, signal)).toMatchObject({
    computing: [true],
    summarizing: 1,
    cacheStatus: { status: "refreshing", pendingFiles: 1 },
  });
  expect(refreshOwner.signal.aborted).toBe(false);
});

test("keeps an exact logical-selector read pending across a deferred rebuild", async ({
  usage: { agentId, storePath, refresh, hold, read, request },
}) => {
  const logical = `sqlite:${agentId}:selected:${path.join(storePath, "sessions.json")}`;
  const canonical = `sqlite:${agentId}:selected:${path.join(storePath, "openclaw-agent.sqlite")}`;
  const row = { key: canonical, valueJson: "{}", updatedAt: 1 };
  const releaseFirst = hold("refreshed");
  const releaseSecond = hold("refreshed");
  refresh.mockImplementationOnce(async (params) => {
    await releaseFirst.promise;
    params.onRemaining?.([{ sessionFile: logical, rollupId: canonical }]);
    return "refreshed";
  });
  refresh.mockReturnValueOnce(releaseSecond.promise);
  refresh.mockResolvedValue("refreshed");
  request({ sessionFiles: [logical], rebuildRows: [row] });
  await vi.advanceTimersByTimeAsync(0);
  const reading = read(logical);
  const settled = vi.fn();
  void reading.then(settled, settled);
  releaseFirst.resolve("refreshed");
  await vi.advanceTimersByTimeAsync(1);
  expect(refresh.mock.calls[1]?.[0]).toMatchObject({
    sessionFiles: [logical],
    rebuildRows: [row],
  });
  expect(settled).not.toHaveBeenCalled();
  releaseSecond.resolve("refreshed");
  await vi.advanceTimersByTimeAsync(1);
  await reading;
});

test.for(["targeted", "full", "selection"] as const)(
  "waits for a replacement published while its predecessor disappears (%s)",
  async (
    scan,
    {
      usage: {
        files: [file],
        request,
        read,
        refresh,
        hold,
        dirty,
      },
    },
  ) => {
    const actual = await useRealRefresh();
    const first = hold("refreshed");
    const next = hold("refreshed");
    refresh
      .mockImplementationOnce(async (params) => {
        await first.promise;
        if (scan === "selection") {
          params.onMissingTranscripts?.([file]);
          return "refreshed";
        }
        throw new MissingUsageTranscriptsError([file]);
      })
      .mockImplementationOnce(async (params) => {
        await next.promise;
        return actual(params);
      })
      .mockResolvedValue("refreshed");
    request(scan === "full" ? {} : { sessionFiles: [file] });
    await tick(0, 1);
    const reading = read(file);
    const settled = vi.fn();
    void reading.then(settled, settled);
    await fs.writeFile(file, usageLine("replacement"));
    dirty(file);
    first.resolve("refreshed");
    await tick(1, 2);
    expect(refresh.mock.lastCall?.[0].sessionFiles).toEqual([file]);
    expect(settled).not.toHaveBeenCalled();
    next.resolve("refreshed");
    await vi.advanceTimersByTimeAsync(1);
    expect(await reading).toMatchObject({
      summaries: [{ totalCost: 1, totalTokens: 10 }],
      cacheStatus: { status: "fresh" },
    });
  },
);

test("does not retry a joined reader's held transcript after full refresh", async ({
  usage: {
    files: [held, next],
    request,
    read,
    refresh,
    hold,
  },
}) => {
  const first = hold("refreshed");
  refresh.mockResolvedValue("refreshed").mockImplementationOnce(async (params) => {
    await first.promise;
    params.onUnreadableTranscripts?.([held]);
    params.onRemaining?.([{ sessionFile: next, rollupId: next }]);
    return "refreshed";
  });
  request();
  await tick(0, 1);
  const reading = read(held);
  first.resolve("refreshed");
  await tick(1, 2);
  expect(refresh.mock.lastCall?.[0].sessionFiles).toEqual([next]);
  expect((await reading).cacheStatus.status).toBe("partial");
});

test("keeps deferred files when a full refresh loses a transcript", async ({
  usage: {
    files: [gone, next],
    request,
    refresh,
  },
}) => {
  refresh.mockResolvedValue("refreshed").mockImplementationOnce(async ({ onRemaining }) => {
    onRemaining?.([{ sessionFile: next, rollupId: next }]);
    throw new MissingUsageTranscriptsError([gone]);
  });
  request();
  await tick(0, 1);
  await tick(1, 2);
  expect(refresh.mock.lastCall?.[0].sessionFiles).toEqual([next]);
});

test("bounds pending backfill batches and preserves queued rebuilds across a busy retry", async ({
  usage: { storePath, scope, refresh, request },
}) => {
  const pending = Array.from({ length: 121 }, (_, index) => path.join(storePath, `${index}.jsonl`));
  const late = path.join(storePath, "late.jsonl");
  const rollupIds = pending.map((file, index) => (index === 80 ? `${file}.materialized` : file));
  const rebuild = { key: rollupIds[80]!, valueJson: "{}", updatedAt: 1 };
  let partialCalls = 0;
  refresh.mockImplementation(async (params) => {
    if (!params.sessionFiles) {
      params.onRemaining?.(
        pending.map((sessionFile, index) => ({ sessionFile, rollupId: rollupIds[index]! })),
      );
    } else if (++partialCalls === 1) {
      request({ sessionFiles: [late] });
      return "busy";
    }
    return "refreshed";
  });
  await scope.track(async () => request({ rebuildRows: [rebuild] }));
  await tick(0, 1);
  await tick(1, 2);
  expect(refresh.mock.calls[0]?.[0].rebuildRows).toEqual([rebuild]);
  expect(refresh.mock.calls[1]?.[0].sessionFiles).toEqual(pending.slice(0, 50));
  await vi.advanceTimersByTimeAsync(52);
  const accepted = refresh.mock.calls.slice(2).map(([params]) => params);
  expect(accepted.map((params) => params.sessionFiles?.length)).toEqual([50, 50, 23]);
  expect(accepted.flatMap((params) => params.sessionFiles ?? [])).toEqual([
    ...pending.slice(0, 81),
    rollupIds[80]!,
    ...pending.slice(81),
    late,
  ]);
  expect(accepted.map((params) => params.rebuildRows)).toEqual([[rebuild], [rebuild], []]);
  expectNoTimers();
});

test.for(["refreshed", "busy"] as const)(
  "keeps scope drain pending until its running refresh returns %s without leaving a retry",
  async (result, { usage: { files, scope, refresh, event, read } }) => {
    const release = event();
    const events: string[] = [];
    const work = release.promise.then(() => {
      events.push("refresh settled");
      return result;
    });
    refresh.mockReturnValueOnce(work);
    refresh.mockResolvedValue("refreshed");
    await scope.track(() => read(files[0], { requestRefresh: true }));
    expect(refresh).not.toHaveBeenCalled();
    await tick(0, 1);
    const draining = scope.drain().then(() => events.push("scope drained"));
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toEqual([]);
    release.resolve();
    await draining;
    await vi.advanceTimersByTimeAsync(50);
    expect(events).toEqual(["refresh settled", "scope drained"]);
    expect(refresh).toHaveBeenCalledOnce();
    expectNoTimers();
  },
);

test.for([
  { failure: "abort", closing: true, level: "silent" },
  { failure: "abort", closing: false, level: "warn" },
  { failure: "memory", closing: true, level: "warn" },
  { failure: "write", closing: true, level: "warn" },
  { failure: "cleanup", closing: true, level: "warn" },
] as const)(
  "settles $failure with $level logging when closing=$closing",
  async ({ failure, closing, level }, { usage: { scope, refresh, hold, request, read } }) => {
    const release = hold("refreshed");
    refresh.mockReturnValue(release.promise);
    const previousLogging = {
      overrideSettings: loggingState.overrideSettings,
      cachedLogger: loggingState.cachedLogger,
      cachedSettings: loggingState.cachedSettings,
      cachedConsoleSettings: loggingState.cachedConsoleSettings,
      rawConsole: loggingState.rawConsole,
      consoleSubsystemFilter: loggingState.consoleSubsystemFilter,
    };
    const write = vi.fn();
    setLoggerOverride({ level: "silent", consoleLevel: "debug", consoleStyle: "json" });
    loggingState.rawConsole = { log: write, info: write, warn: write, error: write };
    loggingState.consoleSubsystemFilter = null;
    try {
      request();
      await tick(0, 1);
      const reader = closing ? read().catch((cause: unknown) => cause) : undefined;
      if (closing) {
        scope.beginClose();
      }
      const aborted = new DOMException("This operation was aborted", "AbortError");
      const writeFailure = new Error("usage checkpoint write failed");
      const error = {
        abort: aborted,
        memory: Object.assign(new Error("worker exhausted"), { code: "ERR_WORKER_OUT_OF_MEMORY" }),
        write: writeFailure,
        cleanup: new AggregateError([aborted, writeFailure], aborted.message),
      }[failure];
      release.reject(error);
      await scope.runWhenIdle(() => {});
      if (reader && (failure === "abort" || failure === "memory")) {
        expect(await reader).toMatchObject({ summaries: [null] });
      } else if (reader) {
        expect(await reader).toBe(error);
      }
      if (level === "silent") {
        expect(write).not.toHaveBeenCalled();
      } else {
        expect(write).toHaveBeenCalledExactlyOnceWith(
          expect.stringContaining(`"level":"${level}"`),
        );
        expect(write).toHaveBeenCalledWith(expect.stringContaining("background refresh"));
      }
      expect(refresh).toHaveBeenCalledOnce();
      expectNoTimers();
    } finally {
      try {
        release.resolve("refreshed");
        await scope.drain();
      } finally {
        Object.assign(loggingState, previousLogging);
      }
    }
  },
);

test.for(["initial timer", "busy retry"] as const)(
  "cancels a queued %s when its scope closes",
  async (phase, { usage: { files, scope, refresh, read } }) => {
    refresh.mockResolvedValue("refreshed");
    if (phase === "busy retry") {
      refresh.mockResolvedValueOnce("busy");
    }
    await scope.track(() => read(files[0], { requestRefresh: true }));
    if (phase === "busy retry") {
      await tick(0, 1);
    }
    const callsBeforeClose = refresh.mock.calls.length;
    await scope.drain();
    await tick(50, callsBeforeClose);
    expectNoTimers();
  },
);

test("keeps same-agent refreshes owned by independent scopes", async ({
  usage: { files, refresh, event, read, newScope },
}) => {
  const first = newScope();
  const second = newScope();
  const releaseFirst = event();
  const releaseSecond = event();
  const completed: string[] = [];
  const firstWork = releaseFirst.promise.then(() => {
    completed.push("first");
    return "refreshed" as const;
  });
  const secondWork = releaseSecond.promise.then(() => {
    completed.push("second");
    return "refreshed" as const;
  });
  refresh.mockImplementation((params) =>
    params.sessionFiles?.includes(files[0]) ? firstWork : secondWork,
  );
  for (const { scope, sessionFile } of [
    { scope: first, sessionFile: files[0] },
    { scope: second, sessionFile: files[1] },
  ]) {
    await scope.track(() => read(sessionFile, { requestRefresh: true }));
  }
  await vi.advanceTimersByTimeAsync(0);
  expect(refresh.mock.calls.map(([params]) => params.sessionFiles)).toEqual(
    files.map((sessionFile) => [sessionFile]),
  );
  const drainingFirst = first.drain();
  releaseFirst.resolve();
  await vi.advanceTimersByTimeAsync(0);
  await drainingFirst;
  expect(completed).toEqual(["first"]);
  expect(second.signal.aborted).toBe(false);
  second.beginClose();
  releaseSecond.resolve();
  await second.drain();
  expect(completed).toEqual(["first", "second"]);
});
