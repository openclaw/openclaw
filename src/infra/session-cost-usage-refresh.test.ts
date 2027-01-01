import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { describePendingFakeTimers } from "../../test/helpers/fake-timer-diagnostics.js";
import { awaitGateBeforeSettlement, withinTest } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { formatSqliteSessionFileMarker } from "../config/sessions/legacy-sqlite-marker.js";
import {
  persistSessionTranscriptTurn,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import {
  resolvePhysicalSessionStorePath,
  resolveSessionStorePathForScope,
} from "../config/sessions/session-store-path.js";
import { setLoggerOverride } from "../logging/logger.js";
import { loggingState } from "../logging/state.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { createDeferredCore } from "../shared/deferred.js";
import { monotonicDeadlineAfter } from "../shared/monotonic-time.js";
import { readAgentDeletionJournalStatusInWorker } from "../state/agent-deletion-journal.read.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { closeStateDatabaseForTest } from "../test-utils/database-cleanup.js";
import { withEnvAsync } from "../test-utils/env.js";
import { claimAgentRunContext, releaseAgentRunContext } from "./agent-run-registry.js";
import {
  MissingUsageTranscriptsError,
  refreshCostUsageCacheForAgent as refreshAgent,
  USAGE_COST_REFRESH_BATCH_SIZE,
} from "./session-cost-usage-aggregation.js";
import {
  createUsageCostPublicationDeadline,
  loadUsageOverviewSqlFromCache,
  requestCostUsageCacheRefresh as requestRefresh,
} from "./session-cost-usage-cache-runtime.js";
import { acquireUsageLock } from "./session-cost-usage-cache.fixtures.test-support.js";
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

it.for(["restored", "unreadable"] as const)(
  "repairs only a rediscovered aggregate transcript under the shared deadline (%s)",
  async (change) => {
    await withRefreshFixture(
      async ({ agentId, files: [file], refresh, scope, event, dirty }) => {
        const actual = await useRealRefresh();
        await actual({ config, agentId, sessionFiles: [file] });
        const initial = usageLine("first");
        const later = usageLine("replacement");
        const inventoried = event();
        const worker = await import("./session-cost-usage-worker-runtime.js");
        const run = worker.runUsageCostWorker;
        using _ = vi.spyOn(worker, "runUsageCostWorker").mockImplementation(async (...args) => {
          const result = await run(...args);
          if (result.kind === "summary") {
            inventoried.resolve();
          }
          return result;
        });
        refresh
          .mockImplementation(async (batch) => {
            if (!batch.sessionFiles) {
              await inventoried.promise;
            }
            return actual(batch);
          })
          .mockImplementationOnce(async (batch) => {
            if (change === "unreadable") {
              await fs.appendFile(file, later);
              batch.onUnreadableTranscripts?.([file]);
              return "refreshed";
            }
            await fs.rm(file);
            try {
              return await actual(batch);
            } finally {
              await fs.writeFile(file, initial + later);
            }
          });
        dirty(file);
        const onInterim = vi.fn();
        const report = await scope.track(() =>
          loadSummary({
            config,
            agentId,
            startMs: 0,
            endMs: Date.now(),
            onInterim,
            publicationDeadline: createUsageCostPublicationDeadline(),
          }),
        );
        expect(report.totals.totalTokens).toBe(change === "restored" ? 20 : 10);
        expect(report.cacheStatus?.status === "partial").toBe(change === "unreadable");
        expect(onInterim).toHaveBeenCalledTimes(change === "restored" ? 1 : 0);
        expect(refresh.mock.calls.filter(([p]) => p.sessionFiles?.includes(file))).toHaveLength(
          change === "restored" ? 2 : 1,
        );
      },
      { fileCount: 1, fakeTimers: false, firstRecord: usageLine("first") },
    );
  },
);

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

test("bounds cross-agent refreshes and yields partial batches to queued agents", async ({
  usage: { files, event, newScope, refresh, request },
}) => {
  const root = path.resolve(path.dirname(files[0]!), "../../..");
  const agentIds = ["refresh-fair-a", "refresh-fair-b", "refresh-fair-c"];
  const owners = agentIds.map(() => newScope());
  const started: Array<{ label: string; release: ReturnType<typeof event> }> = [];
  let active = 0;
  let maxActive = 0;
  refresh.mockImplementation((params) => {
    const release = event();
    const label = `${params.agentId}:${params.sessionFiles ? "partial" : "full"}`;
    started.push({ label, release });
    active++;
    maxActive = Math.max(maxActive, active);
    return release.promise.then(() => {
      active--;
      if (params.agentId === agentIds[0] && !params.sessionFiles) {
        params.onRemaining?.([{ sessionFile: files[0]!, rollupId: files[0]! }]);
      }
      return "refreshed" as const;
    });
  });

  agentIds.forEach((agentId, index) => {
    request(
      {
        agentId,
        databasePath: path.join(root, "agents", agentId, "openclaw-agent.sqlite"),
        storePath: path.join(root, "agents", agentId, "sessions", "sessions.json"),
      },
      owners[index]!,
    );
  });

  await vi.waitFor(() => expect(started).toHaveLength(2), { timeout: 1_000, interval: 1 });
  const initial = new Map(started.map(({ label, release }) => [label, release]));
  expect([...initial.keys()].toSorted()).toEqual(["refresh-fair-a:full", "refresh-fair-b:full"]);
  expect(maxActive).toBe(2);

  initial.get("refresh-fair-a:full")?.resolve();
  await vi.waitFor(() => expect(started).toHaveLength(3), { timeout: 1_000, interval: 1 });
  expect(started[2]?.label).toBe("refresh-fair-c:full");

  initial.get("refresh-fair-b:full")?.resolve();
  await vi.waitFor(() => expect(started).toHaveLength(4), { timeout: 1_000, interval: 1 });
  expect(started[3]?.label).toBe("refresh-fair-a:partial");

  started[2]!.release.resolve();
  started[3]!.release.resolve();
  await AsyncWorkScope.runWhenAllIdle(
    () => owners,
    () => undefined,
  );
  owners.forEach((owner) => owner.beginClose());
  await Promise.all(owners.map((owner) => owner.drain()));
  expect(maxActive).toBe(2);
  expect(started).toHaveLength(4);
});

test("lets a report waiting on refresh bypass the fleet permit queue", async ({
  usage: { files, event, newScope, refresh, request },
}) => {
  const root = path.resolve(path.dirname(files[0]!), "../../..");
  const agentIds = ["refresh-read-a", "refresh-read-b", "refresh-read-c"];
  const owners = agentIds.map(() => newScope());
  const started: Array<{ label: string; release: ReturnType<typeof event> }> = [];
  let active = 0;
  let maxActive = 0;
  refresh.mockImplementation((params) => {
    const release = event();
    const label = `${params.agentId}:${params.sessionFiles ? "partial" : "full"}`;
    started.push({ label, release });
    active++;
    maxActive = Math.max(maxActive, active);
    return release.promise.then(() => {
      active--;
      return "refreshed" as const;
    });
  });

  const sessionsDir = path.join(root, "agents", agentIds[2]!, "sessions");
  const priorityFile = path.join(sessionsDir, "priority.jsonl");
  await fs.mkdir(sessionsDir, { recursive: true });
  await fs.writeFile(priorityFile, usageLine("priority"));
  agentIds.slice(0, 2).forEach((agentId, index) => {
    request(
      { storePath: path.join(root, "agents", agentId, "sessions", "sessions.json"), agentId },
      owners[index]!,
    );
  });
  await vi.waitFor(() => expect(started).toHaveLength(2), { timeout: 1_000, interval: 1 });

  request(
    {
      storePath: path.join(root, "agents", agentIds[2]!, "sessions", "sessions.json"),
      agentId: agentIds[2]!,
    },
    owners[2]!,
  );
  const reading = loadSessions({
    config,
    agentId: agentIds[2]!,
    sessions: [{ sessionFile: priorityFile }],
    startMs: 0,
    endMs: Date.now(),
    requestRefresh: false,
  });
  await vi.waitFor(() => expect(started).toHaveLength(3), { timeout: 1_000, interval: 1 });
  expect(started[2]?.label).toBe("refresh-read-c:partial");
  expect(maxActive).toBe(3);
  started[2]!.release.resolve();
  await reading;

  started[0]!.release.resolve();
  await vi.waitFor(() => expect(started).toHaveLength(4), { timeout: 1_000, interval: 1 });
  expect(started[3]?.label).toBe("refresh-read-c:full");
  started[1]!.release.resolve();
  started[3]!.release.resolve();
  await AsyncWorkScope.runWhenAllIdle(
    () => owners,
    () => undefined,
  );
  owners.forEach((owner) => owner.beginClose());
  await Promise.all(owners.map((owner) => owner.drain()));
});

test.for(["timeout", "cancel", "overlap"] as const)(
  "returns publication to fleet admission when a report leaves (%s)",
  async (
    phase,
    { signal, usage: { agentId, storePath, newScope, refresh, request, event, read } },
  ) => {
    const root = path.resolve(storePath, "../../..");
    const sessions = Array.from({ length: 51 }, (_, i) => ({
      sessionFile: path.join(storePath, `batch-${i}.jsonl`),
    }));
    const last = sessions.at(-1)!.sessionFile;
    await Promise.all(
      sessions.map(({ sessionFile }) => fs.writeFile(sessionFile, usageLine("usage"))),
    );
    const actual = await vi.importActual<typeof import("./session-cost-usage-aggregation.js")>(
      "./session-cost-usage-aggregation.js",
    );
    const first = event();
    const firstPublished = event();
    const blocker = event();
    const batches: string[][] = [];
    refresh.mockImplementation(async (params) => {
      if (params.agentId !== agentId) {
        await blocker.promise;
        return "refreshed";
      }
      const selected = params.sessionFiles ?? [];
      batches.push(selected);
      const firstSchedulerBatch = batches.length === 1;
      if (firstSchedulerBatch) {
        await first.promise;
      }
      const result = await actual.refreshCostUsageCacheForAgent(
        firstSchedulerBatch ? { ...params, maxFiles: undefined } : params,
      );
      if (firstSchedulerBatch) {
        firstPublished.resolve();
      }
      return result;
    });
    for (const peer of ["usage-held-a", "usage-held-b"]) {
      request(
        { agentId: peer, storePath: path.join(root, "agents", peer, "sessions", "sessions.json") },
        newScope(),
      );
    }
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));

    request({ sessionFiles: sessions.map(({ sessionFile }) => sessionFile) }, newScope());
    const reader = newScope();
    const report = reader.track(() =>
      loadSessions({
        config,
        agentId,
        sessions,
        requestRefresh: false,
        maxPublicationWaitMs: phase === "timeout" ? 100 : Infinity,
      }),
    );
    const outcome = Promise.allSettled([report]);
    const firstFiles = sessions.slice(0, 50).map(({ sessionFile }) => sessionFile);
    await vi.waitFor(() => expect(batches[0]).toEqual(firstFiles), { interval: 1 });
    const sibling = phase === "overlap" ? read(last) : undefined;
    if (phase === "timeout") {
      await vi.advanceTimersByTimeAsync(100);
      expect((await outcome)[0]?.status).toBe("fulfilled");
    } else {
      const reason = new Error("report closed");
      reader.beginClose(reason);
      expect((await outcome)[0]).toMatchObject({ status: "rejected", reason });
    }
    first.resolve();
    await withinTest(firstPublished.promise, signal);
    const journal = await import("../state/agent-deletion-journal.read.js");
    using lookup = vi.spyOn(journal, "readAgentDeletionJournalStatusInWorker");
    await vi.advanceTimersByTimeAsync(1);
    expect(lookup.mock.calls.filter(([id]) => id === agentId)).toHaveLength(sibling ? 1 : 0);
    expect(batches.length).toBe(sibling ? 2 : 1);
    blocker.resolve();
    if (sibling) {
      expect((await sibling).summaries[0]).toMatchObject({ totalTokens: 10, totalCost: 1 });
    }
    await vi.waitFor(() => expect(batches[1]).toEqual([last]), { interval: 1 });
    expect((await read(last)).summaries[0]).toMatchObject({ totalTokens: 10, totalCost: 1 });
  },
);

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

test("retains appends arriving during refresh for the next quiet gap", async ({
  usage: { refresh, hold, dirty },
}) => {
  const held = hold("refreshed");
  refresh.mockResolvedValue("refreshed").mockReturnValueOnce(held.promise);
  dirty();
  await tick(30_000, 1);
  dirty();
  held.resolve("refreshed");
  await tick(29_999, 1);
  await tick(1, 2);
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

test("reads a fresh session despite a failed explicit refresh of its batch", async ({
  usage: { agentId, files, read, request, newScope, refresh, hold, event },
}) => {
  const warm = await useRealRefresh();
  await fs.writeFile(files[0], usageLine("cached"));
  await warm({ config, agentId, sessionFiles: [files[0]] });
  const retry = hold("refreshed");
  const error = new Error("other file failed");
  refresh.mockRejectedValueOnce(error).mockReturnValueOnce(retry.promise);
  request({ sessionFiles: files });
  const batch = read(files[0], { sessions: files.map((sessionFile) => ({ sessionFile })) });
  const rejected = expect(batch).rejects.toBe(error);
  await tick(1, 2);
  const captured = event();
  const single = newScope().track(() =>
    loadSessionCostSummary({
      config,
      agentId,
      sessionFile: files[0],
      onSourceCaptured: () => captured.resolve(),
    }),
  );
  await awaitGateBeforeSettlement(
    captured.promise,
    single,
    "Expected the fresh session to be captured",
  );
  const fresh = expect(single).resolves.toMatchObject({ totalTokens: 10, totalCost: 1 });
  retry.reject(error);
  await Promise.all([rejected, fresh]);
  expect(refresh.mock.calls.map(([p]) => p.sessionFiles)).toStrictEqual([files, files]);
});

test("reads fresh costs while a failed append waits for full recovery", async ({
  usage: { agentId, files, scope, refresh, dirty, hold, event },
}) => {
  const warm = await useRealRefresh();
  await Promise.all(files.map((file) => fs.writeFile(file, usageLine("cached"))));
  await warm({ config, agentId, sessionFiles: files });
  const recovery = hold("refreshed");
  refresh
    .mockRejectedValueOnce(new Error("partial batch failed"))
    .mockReturnValueOnce(recovery.promise)
    .mockResolvedValue("refreshed");
  dirty(files[0]);
  await tick(30_000, 1);
  await tick(1, 2);
  expect(refresh.mock.calls[1]?.[0].sessionFiles).toBeUndefined();
  const captured = event();
  const pending = scope.track(() =>
    loadSessionCostSummary({
      config,
      agentId,
      sessionFile: files[0],
      onSourceCaptured: () => captured.resolve(),
    }),
  );
  const pendingDone = vi.fn();
  void pending.then(pendingDone, pendingDone);
  await awaitGateBeforeSettlement(
    captured.promise,
    pending,
    "Expected the dirty session to be captured",
  );
  const fresh = scope.track(() =>
    loadSessionCostSummary({ config, agentId, sessionFile: files[1] }),
  );
  const settled = vi.fn();
  void fresh.then(settled, settled);
  await vi.waitFor(() => expect(settled).toHaveBeenCalled());
  expect(await fresh).toMatchObject({ totalTokens: 10, totalCost: 1 });
  expect(pendingDone).not.toHaveBeenCalled();
  recovery.resolve("refreshed");
  await tick(1, 3);
  expect(refresh.mock.calls[2]?.[0].sessionFiles).toEqual([files[0]]);
  expect(await pending).toMatchObject({ totalTokens: 10, totalCost: 1 });
});

test("keeps an aggregate reader on a queued winner after both archive paths disappear", async ({
  usage: {
    agentId,
    files: [dirtyFile, selector],
    request,
    refresh,
    event,
    scope,
    newScope,
    dirty,
    read,
  },
}) => {
  const params = { config, agentId, startMs: 0, endMs: Date.now() };
  await expectStale(params);
  const actual = await useRealRefresh();
  const winner = path.join(path.dirname(selector), "winner.jsonl");
  await fs.writeFile(dirtyFile, usageLine("original"));
  await fs.writeFile(winner, usageLine("expired"));
  const yieldArchive = event();
  const retried = event();
  const replacement = event();
  refresh
    .mockImplementationOnce(async (batch) => {
      await yieldArchive.promise;
      batch.deferredArchives?.set(selector, winner);
      batch.onRemaining?.([{ sessionFile: selector, rollupId: winner, sourcePath: winner }]);
      return "refreshed";
    })
    .mockImplementationOnce(async (batch) => {
      try {
        const result = await actual(batch);
        request({ sessionFiles: [winner] });
        return result;
      } finally {
        retried.resolve();
      }
    })
    .mockImplementationOnce(async (batch) => {
      await replacement.promise;
      await fs.writeFile(winner, usageLine("restored"));
      return actual(batch);
    })
    .mockResolvedValue("refreshed");

  request({ sessionFiles: [selector] });
  await tick(0, 1);
  const exact = read(selector);
  dirty(dirtyFile);
  const report = scope.track(() => loadSummary({ ...params, requestRefresh: false }));
  const bounded = newScope().track(() =>
    loadSummary({ ...params, publicationDeadline: monotonicDeadlineAfter(100) }),
  );
  const settled = vi.fn();
  void report.then(settled, settled);
  await tick(0, 1);
  await Promise.all([fs.rm(selector), fs.rm(winner)]);
  yieldArchive.resolve();
  await tick(1, 2);
  await awaitGateBeforeSettlement(retried.promise, report, "Report skipped the deferred batch");
  await tick(1, 3);
  expect(refresh.mock.calls[1]?.[0].sessionFiles?.toSorted()).toEqual(
    [dirtyFile, selector].toSorted(),
  );
  expect(refresh.mock.calls[2]?.[0].sessionFiles).toEqual([winner]);
  await tick(98, 3);
  expect(await bounded).toMatchObject({
    totals: { totalTokens: 10 },
    cacheStatus: { status: "refreshing" },
  });
  expect(settled).not.toHaveBeenCalled();
  replacement.resolve();
  const result = await report;
  await exact;
  expect(result.totals.totalTokens).toBe(20);
  expect(result.cacheStatus?.status).not.toBe("partial");
});

test.for(["published", "missing"] as const)(
  "keeps aggregate readers with a queued replacement on the same publisher (%s)",
  async (
    outcome,
    {
      signal,
      usage: {
        agentId,
        files: [first, other],
        scope,
        event,
        refresh,
        request,
        dirty,
      },
    },
  ) => {
    const params = { config, agentId, startMs: 0, endMs: Date.now() };
    await expectStale(params);
    const warm = await useRealRefresh();
    await fs.writeFile(first, usageLine("selected"));
    await warm({ config, agentId, sessionFiles: [first] });
    const selected = event();
    const replacement = event();
    refresh
      .mockImplementationOnce(async (batch) => {
        await selected.promise;
        batch.onMissingTranscripts?.([other]);
        return "refreshed";
      })
      .mockImplementationOnce(async (batch) => {
        if (batch.sessionFiles?.includes(other)) {
          batch.onRemaining?.([{ sessionFile: other, rollupId: other }]);
        }
        return "refreshed";
      })
      .mockImplementationOnce(async (batch) => {
        await replacement.promise;
        if (outcome === "published") {
          await fs.writeFile(other, usageLine("restored"));
        }
        return warm(batch);
      })
      .mockResolvedValue("refreshed");

    request({ sessionFiles: [other] });
    await tick(0, 1);
    dirty(first);
    const captured = event();
    const exact = scope.track(() =>
      loadSessionCostSummary({
        config,
        agentId,
        sessionFile: first,
        onSourceCaptured: () => captured.resolve(),
      }),
    );
    const exactSettled = vi.fn();
    void exact.then(exactSettled, exactSettled);
    await awaitGateBeforeSettlement(
      captured.promise,
      exact,
      "Expected the first session to be captured",
    );
    const report = scope.track(() => loadSummary({ ...params, requestRefresh: false }));
    const settled = vi.fn();
    void report.then(settled, settled);
    await tick(0, 1);
    request({ sessionFiles: [other] });
    await fs.rm(other);
    selected.resolve();
    await tick(1, 3);
    expect(refresh.mock.calls[1]?.[0].sessionFiles).toEqual([first, other]);
    await vi.waitFor(() => expect(exactSettled).toHaveBeenCalled());
    expect(await exact).toMatchObject({ totalTokens: 10, totalCost: 1 });
    expect(settled).not.toHaveBeenCalled();
    vi.useRealTimers();
    replacement.resolve();
    const result = await withinTest(report, signal);
    expect(result.totals.totalTokens).toBe(outcome === "missing" ? 10 : 20);
    expect(result.cacheStatus?.staleFiles).toBe(0);
    expect(result.cacheStatus?.status === "partial").toBe(outcome === "missing");
    expect(refresh.mock.calls[2]?.[0].sessionFiles).toEqual([other]);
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

function usageMarkers(agentId: string) {
  const marker = (storePath: string) =>
    formatSqliteSessionFileMarker({ agentId, sessionId: "shared-id", storePath });
  const logical = resolveSessionStorePathForScope({ agentId }, config);
  const physical = resolvePhysicalSessionStorePath({ agentId }, config);
  expect(physical).not.toBe(logical);
  return {
    storePath: logical,
    logical: marker(logical),
    physical: marker(physical),
    other: marker(path.join(path.dirname(physical), "other.sqlite")),
  };
}

test.for(["pending", "running"] as const)(
  "matches SQLite publications by store at zero wait (%s)",
  async (phase, { usage: { agentId, refresh, newScope, request, hold } }) => {
    const { logical, physical, storePath, other } = usageMarkers(agentId);
    const block = hold("refreshed");
    refresh.mockResolvedValue("refreshed");
    request({ storePath, sessionFiles: [logical], coalesce: true }, newScope());
    if (phase === "running") {
      refresh.mockReturnValueOnce(block.promise);
      await tick(30_000, 1);
    }
    const report = await newScope().track(() =>
      loadSessions({
        config,
        agentId,
        sessions: [physical, other].map((sessionFile) => ({ sessionFile })),
        maxPublicationWaitMs: 0,
      }),
    );
    expect(report.cacheStatus).toMatchObject({ status: "refreshing", staleFiles: 2 });
    await tick(0, phase === "running" ? 2 : 1);
    expect(refresh.mock.lastCall?.[0].sessionFiles).toEqual([other]);
    block.resolve("refreshed");
    if (phase === "pending") {
      await tick(29_999, 1);
      await tick(1, 2);
    } else {
      await tick(1, 3);
    }
    expect(refresh.mock.calls.map(([p]) => p.sessionFiles)).toEqual(
      phase === "running" ? [[logical], [other], [logical]] : [[other], [logical]],
    );
  },
);

test.for([
  { writer: "logical", next: "logical", scope: "same" },
  { writer: "physical", next: "physical", scope: "same" },
  { writer: "logical", next: "physical", scope: "same" },
  { writer: "physical", next: "logical", scope: "same" },
  { writer: "logical", next: "physical", scope: "separate" },
  { writer: "physical", next: "physical", scope: "separate" },
] as const)(
  "matches SQLite publications across a $writer append then a $next append ($scope scope)",
  async (
    { writer, next, scope },
    { usage: { agentId, refresh, request, hold, read, newScope } },
  ) => {
    const markers = usageMarkers(agentId);
    const append = (source: "physical" | "logical", owner?: AsyncWorkScope) =>
      request(
        { storePath: markers.storePath, sessionFiles: [markers[source]], coalesce: true },
        owner,
      );
    const first = hold("refreshed");
    const second = hold("refreshed");
    refresh.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    append(writer);
    const reading = read(writer === "logical" ? markers.physical : markers.logical);
    const settled = vi.fn();
    void reading.then(settled, settled);
    await tick(0, 1);
    append(next, scope === "separate" ? newScope() : undefined);
    first.resolve("refreshed");
    await tick(1, 2);
    expect(refresh.mock.calls.map(([p]) => p.sessionFiles)).toEqual([
      [markers[writer]],
      [markers[scope === "separate" ? next : writer]],
    ]);
    expect(settled).not.toHaveBeenCalled();
    second.resolve("refreshed");
    await tick(1, 2);
    await reading;
    expectNoTimers();
  },
);

async function writeUsageSession(agentId: string) {
  const { logical, physical, storePath } = usageMarkers(agentId);
  const now = Date.now() - 1_000;
  const target = {
    agentId,
    storePath,
    sessionId: "shared-id",
    sessionKey: `agent:${agentId}:dashboard:shared-id`,
  };
  await upsertSessionEntryCore(target, { sessionId: target.sessionId, updatedAt: now });
  const append = (timestamp: number) =>
    persistSessionTranscriptTurn(target, {
      config,
      updateMode: "none",
      messages: [
        {
          now: timestamp,
          message: {
            role: "assistant",
            timestamp,
            provider: "fixture",
            model: "test",
            content: [{ type: "text", text: "Sample" }],
            usage: { input: 10, output: 0, totalTokens: 10 },
          },
        },
      ],
    });

  await append(now);
  return { logical, physical, storePath, target, now, append };
}

it.for(["missed", "notified", "recovery"] as const)(
  "repairs a SQLite append after the worker commits its rollup (%s)",
  async (mode, { signal }) => {
    await withRefreshFixture(
      async ({ agentId, request, event, read, refresh, scope, newScope }) => {
        const { logical, physical, storePath, append } = await writeUsageSession(agentId);
        const actual = await useRealRefresh();
        const committed = event();
        const settle = event();
        refresh.mockImplementationOnce(async (batch) => {
          const result = await actual(batch);
          committed.resolve();
          await settle.promise;
          return result;
        });
        vi.useFakeTimers();
        request({ storePath, sessionFiles: [logical], coalesce: true });
        await tick(30_000, 1);
        await withinTest(committed.promise, signal);

        const db = openOpenClawAgentDatabase({ agentId }).db;
        db.exec(`CREATE TRIGGER usage_write_failure BEFORE INSERT ON session_usage_quarters
        BEGIN SELECT RAISE(ABORT, 'usage test failure'); END`);
        try {
          await append(Date.now());
        } finally {
          db.exec("DROP TRIGGER usage_write_failure");
        }

        const reading = mode === "missed" ? read(physical) : undefined;
        for (const file of [physical, logical]) {
          const report = await newScope().track(() =>
            readSession(agentId, file, { maxPublicationWaitMs: 0 }),
          );
          expect(report).toMatchObject({
            cacheStatus: { status: "refreshing", staleFiles: 1 },
            summaries: [{ totalTokens: 10 }],
          });
        }
        await tick(0, 1);
        if (mode !== "missed") {
          request({ storePath, sessionFiles: [physical], coalesce: true });
        }
        if (mode === "recovery") {
          refresh
            .mockRejectedValueOnce(new Error("alias failed"))
            .mockRejectedValueOnce(new Error("discovery failed"));
        }
        settle.resolve();
        if (mode !== "missed") {
          await tick(29_999, 1);
        }
        await tick(1, 2);
        if (mode === "recovery") {
          await tick(1, 3);
          await tick(1, 4);
        }
        await withinTest(
          scope.runWhenIdle(() => {}),
          signal,
        );
        expect(refresh.mock.calls.map(([p]) => p.sessionFiles)).toStrictEqual([
          [logical],
          [mode === "missed" ? logical : physical],
          ...(mode === "recovery" ? [undefined, [physical]] : []),
        ]);
        expect(await withinTest(reading ?? read(logical), signal)).toMatchObject({
          cacheStatus: { status: "fresh" },
          summaries: [{ totalTokens: 20 }],
        });
      },
      { fileCount: 0, fakeTimers: false },
    );
  },
);

it.for([
  "coalesced",
  "explicit",
  "late explicit",
  "late append",
  "late close",
  "late error",
  "cross scope",
  "unreadable",
  "carried",
  "both missing",
  "last missing",
  "mixed batch",
] as const)("tracks the latest SQLite publication by alias (%s)", async (phase, { signal }) => {
  await withRefreshFixture(
    async ({ agentId, refresh, read, request, event, scope, newScope }) => {
      const { logical, physical, storePath } = await writeUsageSession(agentId);
      const rebuild = await useRealRefresh();
      const first = event();
      const replacement = event();
      const initialWrite = event();
      const late = phase === "late append" || phase === "late error" || phase === "late close";
      const mixed = phase === "mixed batch";
      const unreadable = phase === "unreadable" || phase === "carried";
      const archive = path.join(path.dirname(storePath), "archived.jsonl");
      const split =
        late ||
        mixed ||
        unreadable ||
        phase === "cross scope" ||
        phase === "both missing" ||
        phase === "last missing";
      const lastMissing = phase === "both missing" || phase === "last missing";
      const original = split ? physical : logical;
      const next = split ? logical : physical;
      refresh
        .mockImplementationOnce(async (params) => {
          await first.promise;
          if (phase === "late close") {
            return "refreshed";
          }
          if (phase === "last missing") {
            return rebuild(params).finally(() => initialWrite.resolve());
          }
          if (phase === "late error") {
            throw new MissingUsageTranscriptsError([original]);
          }
          if (phase === "carried") {
            params.onUnreadableTranscripts?.([], [original]);
          } else if (unreadable) {
            params.onUnreadableTranscripts?.([original]);
          } else {
            params.onMissingTranscripts?.([original]);
          }
          return "refreshed";
        })
        .mockImplementationOnce(async (params) => {
          await replacement.promise;
          if (lastMissing) {
            params.onMissingTranscripts?.([next]);
            return "refreshed";
          }
          if (mixed) {
            await rebuild({ ...params, sessionFiles: [next] });
            throw new MissingUsageTranscriptsError([archive]);
          }
          return rebuild(params);
        })
        .mockResolvedValue("refreshed");
      vi.useFakeTimers();
      request({ storePath, sessionFiles: [original], coalesce: !split });
      await tick(split ? 0 : 30_000, 1);
      const selected = mixed ? [next, archive] : [next];
      const replace = () =>
        request(
          { storePath, sessionFiles: selected, coalesce: split || phase === "coalesced" },
          split ? newScope() : undefined,
        );
      const deferred = late || phase === "late explicit";
      if (!deferred) {
        replace();
      }
      const reading = read(physical);
      const bounded =
        late ||
        unreadable ||
        phase === "cross scope" ||
        phase === "both missing" ||
        phase === "coalesced"
          ? read(physical, { maxPublicationWaitMs: 100, requestRefresh: true })
          : undefined;
      const other = mixed ? read(archive) : undefined;
      const settled = vi.fn();
      void reading.then(settled, settled);
      if (late) {
        await tick(80, 1);
      }
      if (deferred) {
        replace();
      }
      if (split && !late) {
        await tick(1, 2);
      }
      if (phase === "late close") {
        scope.beginClose();
      }
      first.resolve();
      if (phase === "last missing") {
        await awaitGateBeforeSettlement(
          initialWrite.promise,
          reading,
          "Report skipped the first publication",
        );
      }
      await vi.advanceTimersByTimeAsync(1);
      expect(refresh.mock.calls.slice(0, 2).map(([p]) => p.sessionFiles)).toEqual([
        [original],
        phase === "late explicit" ? [original] : selected,
      ]);
      if (bounded) {
        await vi.advanceTimersByTimeAsync(late ? 19 : 100);
        expect((await withinTest(bounded, signal)).cacheStatus.status).toBe(
          unreadable ? "partial" : "refreshing",
        );
        await vi.advanceTimersByTimeAsync(0);
        expect(refresh.mock.calls.filter(([p]) => p.sessionFiles)).toHaveLength(2);
      }
      expect(settled).not.toHaveBeenCalled();
      vi.useRealTimers();
      replacement.resolve();
      const result = await withinTest(reading, signal);
      if (phase === "coalesced" || phase === "late append" || phase === "cross scope") {
        const targeted = refresh.mock.calls.filter(([p]) => p.sessionFiles);
        expect(targeted[2]?.[0].sessionFiles).toEqual([next]);
      }
      if (other) {
        expect((await other).cacheStatus.status).toBe("partial");
      }
      expect(result.cacheStatus.status).toBe(lastMissing ? "partial" : "fresh");
      if (phase !== "both missing") {
        expect(result.summaries).toMatchObject([{ totalTokens: 10 }]);
      }
    },
    { fileCount: 0, fakeTimers: false },
  );
});

it("matches SQLite publications for SQL and packed overviews across scopes", async () => {
  await withRefreshFixture(
    async ({ agentId, refresh, newScope, request }) => {
      const { logical, physical, storePath, target, now } = await writeUsageSession(agentId);
      const startMs = Math.floor(now / 86_400_000) * 86_400_000;
      const rebuild = await useRealRefresh();
      expect(await rebuild({ config, agentId, storePath, waitForRefresh: true })).toBe("refreshed");
      openOpenClawAgentDatabase({ agentId }).db.exec(`
        UPDATE session_usage_sources SET applied_seq = applied_seq - 1, checkpoint_mtime_ms = 0, scanned_at = 0
        WHERE applied_seq > 0 AND session_id = 'shared-id'`);
      const range = {
        config,
        agentId,
        startMs,
        endMs: startMs + 86_400_000 - 1,
        dayBucket: { mode: "utc-offset" as const, utcOffsetMinutes: 0 },
      };
      vi.useFakeTimers();
      refresh.mockResolvedValue("refreshed");
      request({ storePath, sessionFiles: [logical], coalesce: true }, newScope());
      const sql = await newScope().track(() =>
        loadUsageOverviewSqlFromCache({
          ...range,
          grouping: "instance",
          page: { size: 10, sort: "recent", ascending: false, selected: [] },
        }),
      );
      expect(sql).toMatchObject({ queued: 1, staleSessionFiles: [physical] });
      await tick(0, 0);
      const packed = await newScope().track(() =>
        loadOverview({
          ...range,
          families: [[{ sessionFile: physical, sessionId: target.sessionId }]],
        }),
      );
      expect(packed).toMatchObject({
        cacheStatus: { status: "refreshing" },
        usage: { kind: "packed", refreshing: true },
      });
      await tick(29_999, 0);
      await tick(1, 1);
      expect(refresh.mock.lastCall?.[0].sessionFiles).toEqual([logical]);
    },
    { fileCount: 0, fakeTimers: false },
  );
});

test.for(["published", "lost again", "unreadable", "recovered"] as const)(
  "follows the selected archive through a queued replacement (%s)",
  async (
    outcome,
    {
      usage: {
        agentId,
        files: [selected, physical],
        refresh,
        event,
        request,
        read,
        dirty,
        newScope,
      },
    },
  ) => {
    const warm = await useRealRefresh();
    await fs.writeFile(selected, usageLine("selected"));
    await warm({ config, agentId, sessionFiles: [selected] });
    const prior = outcome === "recovered";
    const unreadable = outcome === "unreadable" || prior;
    const publish = event();
    if (prior) {
      refresh.mockImplementationOnce(async (batch) => {
        await publish.promise;
        batch.onArchiveSources?.(new Map([[selected, physical]]));
        return "refreshed";
      });
      request({ sessionFiles: [selected] }, newScope());
      await tick(0, 1);
    }
    const first = event();
    const replacement = event();
    refresh
      .mockImplementationOnce(async (batch) => {
        await first.promise;
        batch.onArchiveSources?.(new Map([[selected, physical]]));
        if (unreadable) {
          batch.onUnreadableTranscripts?.([physical], [selected]);
          return "refreshed";
        }
        batch.onMissingTranscripts?.([selected]);
        throw new MissingUsageTranscriptsError([physical]);
      })
      .mockImplementationOnce(async (batch) => {
        await replacement.promise;
        if (outcome === "lost again") {
          batch.onMissingTranscripts?.([physical]);
        }
        return "refreshed";
      })
      .mockResolvedValue("refreshed");
    request({ sessionFiles: [selected] });
    const attempts = prior ? 2 : 1;
    await tick(0, attempts);
    dirty(physical);
    const bounded = read(physical, { maxPublicationWaitMs: 100 });
    const logical = read(selected);
    const settled = vi.fn();
    void logical.then(settled, settled);
    if (prior) {
      publish.resolve();
      await tick(1, attempts);
    }
    first.resolve();
    await tick(1, attempts + 1);
    expect(refresh.mock.calls[attempts]?.[0].sessionFiles).toEqual([physical]);
    await tick(prior ? 98 : 99, attempts + 1);
    expect((await bounded).cacheStatus.status === "partial").toBe(unreadable);
    expect(settled).not.toHaveBeenCalled();
    if (outcome === "lost again") {
      await fs.appendFile(selected, usageLine("after"));
    }
    replacement.resolve();
    await vi.advanceTimersByTimeAsync(1);
    expect(await logical).toMatchObject({
      summaries: [{ totalTokens: 10, totalCost: 1 }],
      cacheStatus: { status: outcome === "lost again" ? "partial" : "fresh" },
    });
  },
);

test("matches SQLite publication loss to the marker requested by the reader", async ({
  usage: { agentId, request, read, refresh, event },
}) => {
  const { storePath, logical, physical } = usageMarkers(agentId);
  const missing = event();
  refresh
    .mockImplementationOnce(async (params) => {
      await missing.promise;
      params.onMissingTranscripts?.([logical]);
      return "refreshed";
    })
    .mockResolvedValue("refreshed");
  request({ storePath, sessionFiles: [logical], coalesce: true });
  const reading = read(physical, { requestRefresh: true });
  await tick(0, 1);
  expect(refresh.mock.lastCall?.[0].sessionFiles).toEqual([logical]);
  missing.resolve();
  await tick(1, 2);
  expect(await reading).toMatchObject({ cacheStatus: { status: "partial" } });
  expect(refresh.mock.lastCall?.[0].sessionFiles).toBeUndefined();
});

test("repairs a changed archive after another publisher loses only its selector", async ({
  signal,
  usage: {
    agentId,
    files: [selector, physical],
    request,
    refresh,
    hold,
    event,
    read,
    newScope,
  },
}) => {
  const actual = await useRealRefresh();
  await fs.writeFile(physical, usageLine("before"));
  await actual({ config, agentId, sessionFiles: [physical] });
  const retry = event();
  const missed = event();
  const discovery = hold("refreshed");
  refresh
    .mockImplementationOnce(async (batch) => {
      batch.deferredArchives?.set(selector, physical);
      batch.onRemaining?.([{ sessionFile: selector, sourcePath: physical, rollupId: physical }]);
      return "refreshed";
    })
    .mockImplementationOnce(async (batch) => {
      await retry.promise;
      batch.deferredArchives?.delete(selector);
      batch.onArchiveSources?.(new Map([[selector, physical]]));
      return "refreshed";
    })
    .mockImplementationOnce(async (batch) => {
      await missed.promise;
      batch.onMissingTranscripts?.([selector]);
      return "refreshed";
    })
    .mockImplementation((batch) => (batch.sessionFiles ? actual(batch) : discovery.promise));
  request({ sessionFiles: [selector] });
  await tick(0, 1);
  await tick(1, 2);
  const report = newScope();
  const reading = report.track(() => read(physical, { requestRefresh: true }));
  request({ sessionFiles: [selector] }, newScope());
  await tick(0, 3);
  retry.resolve();
  await tick(1, 3);
  await fs.rm(selector);
  await fs.appendFile(physical, usageLine("after"));
  missed.resolve();
  await vi.advanceTimersByTimeAsync(1);
  expect((await reading).cacheStatus.status).toBe("refreshing");
  await tick(1, 5);
  await withinTest(
    report.runWhenIdle(() => {}),
    signal,
  );
  expect(refresh.mock.calls.flatMap(([p]) => p.sessionFiles ?? [])).toEqual([
    selector,
    selector,
    selector,
    physical,
  ]);
  expect(await read(physical, { maxPublicationWaitMs: 0 })).toMatchObject({
    cacheStatus: { status: "fresh" },
    summaries: [{ totalTokens: 20 }],
  });
});

test("waits for a later physical publication queued during successful archive replay", async ({
  usage: {
    agentId,
    files: [selector, physical],
    request,
    refresh,
    event,
    read,
  },
}) => {
  const warm = await useRealRefresh();
  await fs.writeFile(physical, usageLine("before"));
  await warm({ config, agentId, sessionFiles: [physical] });
  const retry = event();
  const publish = event();
  refresh
    .mockImplementationOnce(async (batch) => {
      batch.deferredArchives?.set(selector, physical);
      batch.onRemaining?.([{ sessionFile: selector, sourcePath: physical, rollupId: physical }]);
      return "refreshed";
    })
    .mockImplementationOnce(async (batch) => {
      await retry.promise;
      batch.deferredArchives?.delete(selector);
      return "refreshed";
    })
    .mockImplementationOnce(async (batch) => {
      await publish.promise;
      return warm(batch);
    });
  request({ sessionFiles: [selector] });
  const early = read(selector);
  const earlySettled = vi.fn();
  void early.then(earlySettled, earlySettled);
  await tick(1, 2);
  const bounded = read(physical, { maxPublicationWaitMs: 100 });
  const reading = read(physical);
  const settled = vi.fn();
  void reading.then(settled, settled);
  await tick(1, 2);
  expect(settled).not.toHaveBeenCalled();
  await fs.appendFile(physical, usageLine("after"));
  request({ sessionFiles: [physical] });
  retry.resolve();
  await tick(1, 3);
  expect(refresh.mock.lastCall?.[0].sessionFiles).toEqual([physical]);
  expect(settled).not.toHaveBeenCalled();
  await tick(98, 3);
  expect(await bounded).toMatchObject({ summaries: [{ totalTokens: 10 }] });
  expect(settled).not.toHaveBeenCalled();
  expect(earlySettled).not.toHaveBeenCalled();
  publish.resolve();
  await tick(1, 3);
  await early;
  expect(await reading).toMatchObject({ summaries: [{ totalTokens: 20 }] });
});

test("keeps a late physical reader attached to the deferred archive selector", async ({
  usage: {
    agentId,
    files: [selector, physical],
    request,
    refresh,
    event,
    read,
  },
}) => {
  const warm = await useRealRefresh();
  await fs.writeFile(physical, usageLine("physical"));
  await warm({ config, agentId, sessionFiles: [physical] });
  const retry = event();
  refresh
    .mockImplementationOnce(async (batch) => {
      batch.deferredArchives?.set(selector, physical);
      batch.onRemaining?.([{ sessionFile: selector, sourcePath: physical, rollupId: physical }]);
      return "refreshed";
    })
    .mockImplementationOnce(async (batch) => {
      await retry.promise;
      batch.deferredArchives?.delete(selector);
      batch.onMissingTranscripts?.([selector]);
      return "refreshed";
    })
    .mockResolvedValue("refreshed");
  request({ sessionFiles: [selector] });
  await tick(0, 1);
  await tick(1, 2);
  const reading = read(physical);
  const settled = vi.fn();
  void reading.then(settled, settled);
  await tick(1, 2);
  expect(settled).not.toHaveBeenCalled();
  await fs.appendFile(physical, usageLine("after"));
  retry.resolve();
  await tick(1, 3);
  expect(await reading).toMatchObject({
    summaries: [{ totalTokens: 10, totalCost: 1 }],
    cacheStatus: { status: "partial" },
  });
  expect(refresh.mock.calls.map(([batch]) => batch.sessionFiles)).toEqual([
    [selector],
    [selector],
    undefined,
  ]);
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

test.for(["targeted", "full", "selection", "cancelled replacement"] as const)(
  "waits for a replacement published while its predecessor disappears (%s)",
  async (
    scan,
    {
      signal,
      usage: {
        files: [file],
        request,
        read,
        refresh,
        hold,
        dirty,
        scope,
      },
    },
  ) => {
    const actual = await useRealRefresh();
    const cancelled = scan === "cancelled replacement";
    const selection = scan === "selection" || cancelled;
    const first = hold("refreshed");
    const next = hold("refreshed");
    refresh
      .mockImplementationOnce(async (params) => {
        await first.promise;
        if (selection) {
          params.onMissingTranscripts?.([file]);
          return "refreshed";
        }
        throw new MissingUsageTranscriptsError([file]);
      })
      .mockImplementationOnce(async (params) => {
        await next.promise;
        return cancelled ? "refreshed" : actual(params);
      })
      .mockResolvedValue("refreshed");
    request(scan === "full" ? {} : { sessionFiles: [file] });
    await tick(0, 1);
    const reading = read(file);
    const bounded = selection
      ? read(file, { maxPublicationWaitMs: 100, requestRefresh: true })
      : undefined;
    const settled = vi.fn();
    void reading.then(settled, settled);
    await fs.writeFile(file, usageLine("replacement"));
    dirty(file);
    first.resolve("refreshed");
    await tick(1, 2);
    expect(refresh.mock.lastCall?.[0].sessionFiles).toEqual([file]);
    if (cancelled) {
      scope.beginClose();
    }
    if (bounded) {
      await tick(99, 2);
      expect((await bounded).cacheStatus.status).toBe(cancelled ? "partial" : "refreshing");
      await tick(0, 2);
    }
    expect(settled).not.toHaveBeenCalled();
    vi.useRealTimers();
    next.resolve("refreshed");
    const result = await withinTest(reading, signal);
    if (cancelled) {
      expect(result.cacheStatus.status).toBe("partial");
      return;
    }
    if (selection) {
      const targeted = refresh.mock.calls.filter(([p]) => p.sessionFiles);
      expect(targeted[2]?.[0].sessionFiles).toEqual([file]);
    }
    expect(result).toMatchObject({
      summaries: [{ totalCost: 1, totalTokens: 10 }],
      cacheStatus: { status: "fresh" },
    });
  },
);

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

test("does not start a refresh when its publisher closes during a cached deletion check", async ({
  usage: { refresh, request, scope },
}) => {
  const journal = await import("../state/agent-deletion-journal.read.js");
  const read = journal.readAgentDeletionJournalStatusInWorker;
  using lookup = vi
    .spyOn(journal, "readAgentDeletionJournalStatusInWorker")
    .mockImplementationOnce((...args) => {
      const status = read(...args);
      scope.beginClose();
      return status;
    });
  request();
  await vi.advanceTimersByTimeAsync(0);
  await scope.drain();
  expect(lookup).toHaveBeenCalledOnce();
  expect(refresh).not.toHaveBeenCalled();
  expectNoTimers();
});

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

it("reports refreshing when the second read still selects work for handoff", async () => {
  await withRefreshFixture(
    async ({ agentId, refresh, scope, files }) => {
      refresh.mockResolvedValue("refreshed");
      const onPendingRefresh = vi.fn();
      const result = await scope.track(() =>
        loadSummary({ config, agentId, startMs: 0, endMs: Date.now(), onPendingRefresh }),
      );
      expect(onPendingRefresh).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ agentId, sessionFiles: expect.arrayContaining(files) }),
      );
      expect(result.cacheStatus).toMatchObject({ status: "refreshing", staleFiles: files.length });
    },
    { fakeTimers: false },
  );
});

test.for(["same", "separate"] as const)(
  "repairs only stale files without an active publication at zero wait (%s scope)",
  async (phase, { usage: { agentId, files, refresh, newScope, dirty } }) => {
    const publisher = newScope();
    const report = phase === "same" ? publisher : newScope();
    refresh.mockResolvedValue("refreshed");
    dirty(files[0], publisher);
    const result = await report.track(() =>
      loadSessions({
        config,
        agentId,
        sessions: files.map((sessionFile) => ({ sessionFile })),
        maxPublicationWaitMs: 0,
      }),
    );
    expect(result.cacheStatus).toMatchObject({ status: "refreshing", staleFiles: 2 });
    await tick(0, 1);
    expect(refresh.mock.calls[0]?.[0].sessionFiles).toEqual([files[1]]);
    await tick(29_999, 1);
    await tick(1, 2);
    expect(refresh.mock.calls[1]?.[0].sessionFiles).toEqual([files[0]]);
  },
);

test.for(["selected", "overview", "notified"] as const)(
  "repairs a post-commit append observed before publication settles (%s)",
  async (mode, { signal, usage }) => {
    const { agentId, files, dirty, refresh, event, read, newScope, scope } = usage;
    const [file] = files;
    const actual = await useRealRefresh();
    await fs.writeFile(file, usageLine("first"));
    const committed = event();
    const settle = event();
    refresh.mockImplementationOnce(async (batch) => {
      const result = await actual(batch);
      committed.resolve();
      await settle.promise;
      return result;
    });
    dirty(file);
    await tick(30_000, 1);
    await withinTest(committed.promise, signal);
    await fs.appendFile(file, usageLine("later"));
    const report = await newScope().track(async () =>
      mode === "overview"
        ? loadOverview({
            config,
            agentId,
            families: [[{ sessionFile: file }]],
            startMs: Date.UTC(2026, 8, 18),
            endMs: Date.UTC(2026, 8, 19) - 1,
          })
        : readSession(agentId, file, { maxPublicationWaitMs: 0 }),
    );
    expect(report.cacheStatus).toMatchObject({ status: "refreshing", staleFiles: 1 });
    await tick(0, 1);
    if (mode === "notified") {
      dirty(file);
    }
    settle.resolve();
    if (mode === "notified") {
      await tick(29_999, 1);
    }
    await tick(1, 2);
    expect(refresh.mock.lastCall?.[0].sessionFiles).toEqual([file]);
    await withinTest(
      scope.runWhenIdle(() => {}),
      signal,
    );
    expect(await read(file, { maxPublicationWaitMs: 0 })).toMatchObject({
      cacheStatus: { status: "fresh" },
      summaries: [{ totalTokens: 20 }],
    });
  },
);

test("an aborted publisher cannot cover a report while its worker settles", async ({
  usage: { agentId, files, refresh, newScope, dirty, hold },
}) => {
  const block = hold("refreshed");
  refresh.mockResolvedValue("refreshed").mockReturnValueOnce(block.promise);
  const publisher = newScope();
  dirty(files[0], publisher);
  await tick(30_000, 1);
  publisher.beginClose();
  await newScope().track(() => readSession(agentId, files[0], { maxPublicationWaitMs: 0 }));
  block.resolve("refreshed");
  await tick(0, 2);
  expect(refresh.mock.calls[1]?.[0].sessionFiles).toEqual([files[0]]);
});

test("a failed partial publication cannot suppress repair behind unrelated pending work", async ({
  usage: { agentId, files, refresh, newScope, dirty },
}) => {
  refresh.mockRejectedValueOnce(new Error("partial batch failed")).mockResolvedValue("refreshed");
  dirty(files[0]);
  await tick(1_000, 0);
  dirty(files[1]);
  await tick(29_000, 1);
  await tick(1, 2);
  expect(refresh.mock.calls[0]?.[0].sessionFiles).toEqual([files[0]]);
  expect(refresh.mock.calls[1]?.[0].sessionFiles).toBeUndefined();
  await newScope().track(() => readSession(agentId, files[0], { maxPublicationWaitMs: 0 }));
  await tick(0, 3);
  expect(refresh.mock.calls[2]?.[0].sessionFiles).toEqual([files[0]]);
});

test.for([
  { reader: "none", append: false },
  { reader: "none", append: true },
  { reader: "expires", append: false },
  { reader: "expires", append: true },
  { reader: "waiting", append: false },
] as const)(
  "repairs only uncovered files while full recovery waits (reader=$reader, append=$append)",
  async ({ reader, append }, { usage }) => {
    const { agentId, refresh, newScope, dirty, hold, read } = usage;
    const [file] = usage.files;
    const journal = await import("../state/agent-deletion-journal.read.js");
    const batch = hold("refreshed");
    const recovery = hold("absent");
    refresh.mockResolvedValue("refreshed").mockReturnValueOnce(batch.promise);
    dirty(file);
    await tick(30_000, 1);
    const deadline = Date.now() + 30_000;
    if (append) {
      dirty(file);
    }
    const reading =
      reader === "none"
        ? undefined
        : read(file, { maxPublicationWaitMs: reader === "waiting" ? Infinity : 10 });
    using lookup = vi
      .spyOn(journal, "readAgentDeletionJournalStatusInWorker")
      .mockReturnValueOnce(recovery.promise);
    batch.reject(new Error("partial batch failed"));
    await tick(1, 1);
    expect(lookup).toHaveBeenCalledOnce();

    if (reader === "waiting") {
      const discovery = hold("refreshed");
      refresh.mockResolvedValueOnce("refreshed").mockReturnValueOnce(discovery.promise);
      recovery.resolve("absent");
      await tick(1, 3);
      expect(refresh.mock.calls[1]?.[0].sessionFiles).toEqual([file]);
      expect(refresh.mock.calls[2]?.[0].sessionFiles).toBeUndefined();
      await expect(reading).resolves.toMatchObject({ summaries: [null] });
      discovery.resolve("refreshed");
      return;
    }
    if (reading) {
      await tick(9, 1);
      await expect(reading).resolves.toMatchObject({ cacheStatus: { status: "stale" } });
    }
    const report = await newScope().track(() =>
      readSession(agentId, file, { maxPublicationWaitMs: 0 }),
    );
    expect(report.cacheStatus).toMatchObject({ status: "refreshing", staleFiles: 1 });
    const beforeRecovery = append ? 1 : 2;
    await tick(0, beforeRecovery);
    if (!append) {
      expect(refresh.mock.calls[1]?.[0].sessionFiles).toEqual([file]);
      refresh.mockRejectedValueOnce(new Error("full recovery failed"));
    }
    recovery.resolve("absent");
    await tick(1, beforeRecovery + 1);
    expect(refresh.mock.lastCall?.[0].sessionFiles).toBeUndefined();
    if (append) {
      await tick(deadline - Date.now() - 1, 2);
      await tick(1, 3);
      expect(refresh.mock.lastCall?.[0].sessionFiles).toEqual([file]);
    }
  },
);

test.for(["coalesced", "explicit", "notified", "queued", "running"] as const)(
  "retains an external report repair across failed publication (%s)",
  async (mode, { signal, usage }) => {
    const { agentId, storePath, dirty, scope, refresh, hold, read, event } = usage;
    const file = path.resolve(storePath, "..", "..", "external.jsonl");
    await fs.writeFile(file, usageLine("external"));
    const actual = await useRealRefresh();
    const batch = hold("refreshed");
    const recovery = event();
    const discovery = hold("refreshed");
    const delegated = mode === "queued" || mode === "running";
    refresh.mockReturnValueOnce(batch.promise).mockImplementationOnce(async (params) => {
      if (delegated) {
        recovery.resolve();
        return discovery.promise;
      }
      const result = await actual(params);
      recovery.resolve();
      return result;
    });
    if (mode !== "explicit") {
      dirty(file);
      if (mode !== "queued") {
        await tick(30_000, 1);
      }
    }
    const reader = delegated ? usage.newScope() : scope;
    const report = await reader.track(() =>
      readSession(agentId, file, { maxPublicationWaitMs: 0 }),
    );
    expect(report.cacheStatus).toMatchObject({ status: "refreshing", staleFiles: 1 });
    if (mode === "queued") {
      await tick(29_999, 0);
      await tick(1, 1);
    }
    if (mode === "explicit") {
      await tick(0, 1);
    }
    if (mode === "notified") {
      dirty(file);
    }
    batch.reject(new Error("partial batch failed"));
    await tick(1, 2);
    await withinTest(recovery.promise, signal);
    if (delegated) {
      discovery.reject(new Error("unrelated discovery failed"));
    }
    if (mode === "notified") {
      await tick(29_998, 2);
    }
    await vi.advanceTimersByTimeAsync(1);
    await withinTest(
      scope.runWhenIdle(() => {}),
      signal,
    );
    expect(refresh.mock.calls.map(([p]) => p.sessionFiles)).toStrictEqual([
      [file],
      undefined,
      [file],
    ]);
    expect(await read(file, { maxPublicationWaitMs: 0 })).toMatchObject({
      cacheStatus: { status: "fresh" },
      summaries: [{ totalTokens: 10 }],
    });
  },
);

test("keeps a stale report observed during the last targeted retry", async ({
  signal,
  usage: {
    agentId,
    files: [file],
    dirty,
    read,
    scope,
    newScope,
    refresh,
    hold,
  },
}) => {
  await useRealRefresh();
  await fs.writeFile(file, usageLine("late"));
  const last = hold("refreshed");
  const error = new Error("retry failed");
  refresh
    .mockRejectedValueOnce(new Error("first attempt failed"))
    .mockReturnValueOnce(last.promise);
  dirty(file);
  const reader = newScope();
  const report = () => reader.track(() => readSession(agentId, file, { maxPublicationWaitMs: 0 }));
  expect((await report()).cacheStatus.status).toBe("refreshing");
  const rejected = expect(read(file)).rejects.toBe(error);
  await tick(1, 2);
  expect((await report()).cacheStatus.status).toBe("refreshing");
  last.reject(error);
  await rejected;
  await tick(29_998, 2);
  await tick(1, 3);
  await withinTest(
    scope.runWhenIdle(() => {}),
    signal,
  );
  expect(refresh.mock.calls.map(([p]) => p.sessionFiles)).toStrictEqual([[file], [file], [file]]);
  expect(await read(file, { maxPublicationWaitMs: 0 })).toMatchObject({
    cacheStatus: { status: "fresh" },
    summaries: [{ totalTokens: 10 }],
  });
});

test.for(["full", "retry", "reader"] as const)(
  "retains another report's repair after a targeted failure (%s)",
  async (failure, { signal, usage }) => {
    const {
      agentId,
      files: [first, other],
      dirty,
      request,
      refresh,
      read,
      newScope,
      scope,
      hold,
    } = usage;
    await useRealRefresh();
    await fs.writeFile(other, usageLine("healthy"));
    const last = hold("refreshed");
    const error = new Error("target failed");
    refresh.mockRejectedValueOnce(new Error("first attempt failed"));
    if (failure === "full") {
      refresh.mockRejectedValueOnce(new Error("unrelated discovery failed"));
    } else if (failure === "retry") {
      refresh.mockResolvedValueOnce("refreshed");
    }
    refresh.mockReturnValueOnce(last.promise);
    request({ sessionFiles: [first] });
    const waiting = failure === "reader" ? read(first) : undefined;
    await tick(1, 2);
    const attempts = waiting ? 2 : 3;
    if (!waiting) {
      await tick(1, attempts);
    }
    dirty(other);
    const deadline = Date.now() + 30_000;
    const delegated = await newScope().track(() =>
      readSession(agentId, other, { maxPublicationWaitMs: 0 }),
    );
    expect(delegated.cacheStatus.status).toBe("refreshing");
    const immediately = failure === "retry";
    const reports = Promise.allSettled([
      waiting ?? read(first),
      ...(immediately ? [read(other)] : []),
    ]);
    last.reject(error);
    if (!immediately) {
      await tick(deadline - Date.now() - 1, attempts);
    }
    await tick(1, attempts + 1);
    await withinTest(
      scope.runWhenIdle(() => {}),
      signal,
    );
    const [failed, healthy] = await reports;
    expect(failed).toEqual({ status: "rejected", reason: error });
    if (immediately) {
      expect(healthy).toMatchObject({
        status: "fulfilled",
        value: { summaries: [{ totalTokens: 10 }] },
      });
    }
    expect(refresh.mock.calls.map(([p]) => p.sessionFiles)).toStrictEqual([
      [first],
      ...(waiting ? [] : [undefined]),
      [first],
      [other],
    ]);
    expect(await read(other, { maxPublicationWaitMs: 0 })).toMatchObject({
      cacheStatus: { status: "fresh" },
      summaries: [{ totalTokens: 10 }],
    });
  },
);

test("hands off only the uncovered file when an aggregate report runs out of time", async ({
  usage: { agentId, dirty, files, newScope, refresh, request },
}) => {
  refresh.mockResolvedValue("refreshed");
  dirty(files[0]);
  const report = newScope();
  const pending: Parameters<typeof requestRefresh>[0][] = [];
  const summary = await report.track(() =>
    loadSummary({
      config,
      agentId,
      startMs: 0,
      endMs: Date.now(),
      publicationDeadline: 0,
      onPendingRefresh: (target) => pending.push(target),
    }),
  );
  expect(summary.cacheStatus).toMatchObject({ status: "refreshing", staleFiles: 2 });
  expect(pending).toEqual([expect.objectContaining({ agentId, sessionFiles: [files[1]] })]);
  report.beginClose();
  await vi.advanceTimersByTimeAsync(0);
  await report.drain();
  const beforeHandoff = refresh.mock.calls.length;
  request(pending[0]);
  await tick(0, beforeHandoff + 1);
  for (const [params] of refresh.mock.calls) {
    expect(params.sessionFiles).toEqual([files[1]]);
  }
  await tick(29_999, beforeHandoff + 1);
  await tick(1, beforeHandoff + 2);
  expect(refresh.mock.lastCall?.[0].sessionFiles).toEqual([files[0]]);
});

it("reports an existing publication in another scope after the aggregate deadline", async () => {
  await withRefreshFixture(
    async ({ agentId, dirty, newScope, refresh }) => {
      refresh.mockResolvedValue("refreshed");
      dirty();
      const onPendingRefresh = vi.fn();
      const summary = await newScope().track(() =>
        loadSummary({
          config,
          agentId,
          startMs: 0,
          endMs: Date.now(),
          publicationDeadline: 0,
          onPendingRefresh,
        }),
      );
      expect(onPendingRefresh).not.toHaveBeenCalled();
      expect(summary.cacheStatus).toMatchObject({ status: "refreshing", staleFiles: 1 });
      await tick(29_999, 0);
      await tick(1, 1);
    },
    { fileCount: 1 },
  );
});

it.for([
  { response: "busy", append: "coalesced", due: 30_010 },
  { response: "busy", append: "immediate", due: 0 },
  { response: "yield", append: "unchanged", due: 30_000 },
  { response: "yield", append: "coalesced", due: 30_010 },
  { response: "yield", append: "immediate", due: 0 },
  { response: "yield", append: "shared", due: 0 },
  { response: "yield", append: "late", due: 300_000 },
] as const)(
  "retains publication timing across a $response with $append work after a reader leaves",
  async ({ response, append, due }) => {
    const worker = await import("./session-cost-usage-worker-runtime.js");
    const journal = await import("../state/agent-deletion-journal.read.js");
    const agentId = "publication-window";
    const { location } = worker.prepareUsageCostWorker({ config, agentId });
    const deferredFile = path.join(location.storePath, "deferred.jsonl");
    const liveFile = path.join(location.storePath, "live.jsonl");
    const fixture = makeRefreshFixture(agentId, [deferredFile, liveFile]);
    const release = fixture.event();
    const published = new Set<string>();
    using journalSpy = vi.spyOn(journal, "readAgentDeletionJournalStatusInWorker");
    journalSpy.mockResolvedValue("absent");
    using reportSpy = vi.spyOn(worker, "runUsageCostWorker");
    reportSpy.mockImplementation(async (_prepared, task) => {
      if (task.kind !== "sessions") {
        throw new Error("Expected a selected-session report");
      }
      const fresh = task.sessions.every(({ sessionFile }) => published.has(sessionFile));
      return {
        kind: "sessions",
        summaries: task.sessions.map(() => null),
        cacheStatus: {
          status: fresh ? "fresh" : "stale",
          cachedFiles: fresh ? task.sessions.length : 0,
          staleFiles: fresh ? 0 : task.sessions.length,
          pendingFiles: 0,
        },
        staleSessionFiles: fresh ? [] : task.sessions.map(({ sessionFile }) => sessionFile),
        invalidRows: [],
      };
    });
    fixture.refresh
      .mockImplementationOnce(async ({ onRemaining }) => {
        await release.promise;
        if (response === "busy") {
          return "busy";
        }
        published.add(liveFile);
        onRemaining?.([{ sessionFile: deferredFile, rollupId: deferredFile }]);
        return "refreshed";
      })
      .mockImplementation(async ({ sessionFiles = [] }) => {
        for (const file of sessionFiles) {
          published.add(file);
        }
        return "refreshed";
      });
    vi.useFakeTimers();
    try {
      const queuedAt = Date.now();
      const markDirty = () =>
        fixture.request({ ...location, sessionFiles: [liveFile, deferredFile], coalesce: true });
      markDirty();
      if (append === "late") {
        for (let i = 0; i < 10; i++) {
          await tick(28_500, 0);
          markDirty();
        }
      }
      const live = fixture.read(liveFile, { maxPublicationWaitMs: Infinity });
      const expires = fixture.newScope().track(() =>
        loadSessions({
          config,
          agentId,
          sessions: [{ sessionFile: deferredFile }],
          maxPublicationWaitMs: 10,
        }),
      );
      const sibling = append === "shared" ? fixture.read(deferredFile) : undefined;
      await tick(0, 1);
      expect(fixture.refresh.mock.lastCall?.[0].sessionFiles).toEqual([liveFile, deferredFile]);
      if (response === "busy") {
        release.resolve();
      }
      await tick(10, 1);
      expect((await expires).cacheStatus).toMatchObject({ status: "refreshing", staleFiles: 1 });
      if (append !== "unchanged" && append !== "shared") {
        fixture.request({
          ...location,
          sessionFiles: [deferredFile],
          coalesce: append !== "immediate",
        });
      }
      if (response === "yield") {
        release.resolve();
      }
      await vi.advanceTimersByTimeAsync(42);
      expect((await live).cacheStatus.status).toBe("fresh");
      if (sibling) {
        expect((await sibling).cacheStatus.status).toBe("fresh");
      }
      const batches =
        response === "busy" ? [[liveFile, deferredFile], [liveFile]] : [[liveFile, deferredFile]];
      if (due) {
        await tick(queuedAt + due - Date.now() - 1, batches.length);
        await tick(1, batches.length + 1);
      }
      expect(fixture.refresh.mock.calls.map(([params]) => params.sessionFiles)).toEqual([
        ...batches,
        [deferredFile],
      ]);
    } finally {
      await fixture.close();
      fixture.refresh.mockReset();
      vi.useRealTimers();
    }
  },
);

test.for(["restored", "absent", "replaced"] as const)(
  "settles a repair requested during a dirty transcript scan (%s)",
  async (mode, { signal, usage }) => {
    const { agentId, storePath, dirty, event, newScope, read, refresh, scope } = usage;
    const file = path.resolve(storePath, "..", "..", "external.jsonl");
    const actual = await useRealRefresh();
    const selected = event();
    const settle = event();
    refresh.mockImplementationOnce(async (params) => {
      const result = await actual(params);
      selected.resolve();
      await settle.promise;
      return result;
    });
    if (mode === "replaced") {
      await fs.writeFile(file, usageLine("original"));
    }
    dirty(file);
    try {
      await tick(30_000, 1);
      await withinTest(selected.promise, signal);
      if (mode === "restored") {
        await fs.writeFile(file, usageLine("restored"));
      } else if (mode === "replaced") {
        await fs.unlink(file);
      }
      const report = await newScope().track(() =>
        readSession(agentId, file, { maxPublicationWaitMs: 0 }),
      );
      expect(report.cacheStatus).toMatchObject({ status: "refreshing", staleFiles: 1 });
      if (mode === "replaced") {
        expect(report.summaries).toStrictEqual([null]);
        await fs.writeFile(file, usageLine("first") + usageLine("second"));
      }
    } finally {
      vi.useRealTimers();
      settle.resolve();
    }
    await withinTest(
      scope.runWhenIdle(() => {}),
      signal,
    );
    const scans = refresh.mock.calls.map(([p]) => p.sessionFiles);
    const result = await read(file, { maxPublicationWaitMs: 0 });
    if (mode === "absent") {
      expect(scans).toStrictEqual([[file], undefined]);
      expect(result.summaries).toStrictEqual([null]);
    } else {
      expect(scans).toStrictEqual(
        mode === "restored" ? [[file], undefined, [file]] : [[file], [file]],
      );
      expect(result).toMatchObject({
        cacheStatus: { status: "fresh" },
        summaries: [{ totalTokens: mode === "restored" ? 10 : 20 }],
      });
    }
  },
);
