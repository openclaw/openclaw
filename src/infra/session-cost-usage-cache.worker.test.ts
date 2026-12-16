import fs from "node:fs/promises";
import path from "node:path";
import type { Worker } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withTestTimeout,
} from "../../test/helpers/promise.js";
import { observeHostDataSql } from "../../test/helpers/sqlite-statement-execution-counter.js";
import { maybeRepairLegacyRuntimeFiles } from "../commands/doctor-usage-cost-cache.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { resolveSessionArchiveReadPath } from "../config/sessions/archive-compression.js";
import { costRefreshLane } from "../config/sessions/session-transcript-worker-resources.js";
import { createWorkerPlacementSessionEvidenceResolver } from "../gateway/server-worker-placement-session-evidence.js";
import { createWorkerSessionPlacementStore } from "../gateway/worker-environments/placement-store.js";
import { prepareCorePluginStateReplacement } from "../plugin-state/plugin-state-store.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import {
  closeOpenClawAgentDatabasesAsync,
  openOpenClawAgentDatabase,
} from "../state/openclaw-agent-db.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { closeStateDatabaseForTest } from "../test-utils/database-cleanup.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { collectNestedErrorCandidates } from "./error-graph-internal.js";
import {
  refreshCostUsageCacheForAgent,
  USAGE_COST_REFRESH_BATCH_SIZE,
} from "./session-cost-usage-aggregation.js";
import { requestCostUsageCacheRefresh } from "./session-cost-usage-cache-runtime.js";
import {
  acquireUsageLock,
  createUsageCacheWrite,
} from "./session-cost-usage-cache.fixtures.test-support.js";
import * as usageCacheSqlite from "./session-cost-usage-cache.sqlite.js";
import { readSessionCostUsageRollupRows } from "./session-cost-usage-cache.test-support.js";
import { sessionCostUsageNotifications } from "./session-cost-usage-events.js";
import {
  createUsageCheckpoint,
  createUsageRollupEntry,
} from "./session-cost-usage-fixtures.test-support.js";
import { partitionUsageCostRollup } from "./session-cost-usage-partitions.js";
import { resolveUsageCostPricingFingerprint } from "./session-cost-usage-pricing-context.js";
import * as refreshHealth from "./session-cost-usage-refresh-health.js";
import {
  decodeUsageCostRollupEnvelope,
  USAGE_COST_UNPRICED_FINGERPRINT,
} from "./session-cost-usage-rollup-codec.js";
import { createSessionUsageRollupData } from "./session-cost-usage-rollup.js";
import { prepareUsageCostWorker, runUsageCostWorker } from "./session-cost-usage-worker-runtime.js";
import {
  loadCostUsageSummary,
  loadCostUsageSummaryFromCache,
  loadSessionCostSummariesFromCache,
} from "./session-cost-usage.js";
import { SqliteWorkerError } from "./sqlite-worker-contract.js";

const config = {};

const note = vi.hoisted(() => vi.fn());
vi.mock("../../packages/terminal-core/src/note.js", () => ({ note }));

const observed = vi.hoisted(() => ({
  workers: new Set<Worker>(),
  refreshWorkers: new Set<Worker>(),
}));

vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  availableParallelism: () => 2,
}));

vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:worker_threads")>();
  return {
    ...actual,
    Worker: class extends actual.Worker {
      override postMessage(...args: Parameters<Worker["postMessage"]>): void {
        const message = args[0];
        if (isRecord(message) && isRecord(message.input) && message.input.kind === "usage-cost") {
          observed.workers.add(this);
          if (isRecord(message.input.operation) && message.input.operation.kind === "refresh") {
            observed.refreshWorkers.add(this);
          }
        }
        super.postMessage(...args);
      }
    },
  };
});

afterEach(() => {
  clearRuntimeConfigSnapshot();
  sessionCostUsageNotifications.onUpdated = () => {};
  const workers = [...observed.workers];
  observed.workers.clear();
  observed.refreshWorkers.clear();
  for (const worker of workers) {
    expect(worker.threadId).toBe(-1);
  }
});

function usageLine(id?: string, priced = true): string {
  return `${JSON.stringify({
    type: "message",
    ...(id ? { id, parentId: null } : {}),
    timestamp: "2026-09-18T00:00:00Z",
    message: {
      role: "assistant",
      provider: "test",
      model: "test",
      usage: { input: 7, output: 3, totalTokens: 10, ...(priced ? { cost: { total: 1 } } : {}) },
    },
  })}\n`;
}

function readSession(
  agentId: string,
  sessionFile: string,
  extra: Partial<Parameters<typeof loadSessionCostSummariesFromCache>[0]> = {},
) {
  return loadSessionCostSummariesFromCache({
    config,
    agentId,
    sessions: [{ sessionFile }],
    requestRefresh: false,
    ...extra,
  });
}

function refresh(agentId: string, sessionFiles?: string[]) {
  return refreshCostUsageCacheForAgent({ config, agentId, sessionFiles });
}

function expectFresh(result: unknown, totalTokens: number) {
  expect(result).toMatchObject({
    summaries: [{ totalTokens }],
    cacheStatus: { status: "fresh" },
  });
}

async function sessionReport(
  agentId: string,
  sessionFile: string,
  pricingConfig?: Parameters<typeof resolveUsageCostPricingFingerprint>[0],
) {
  const prepared = prepareUsageCostWorker({ config, agentId, sessionFiles: [sessionFile] });
  const pricingFingerprint = await resolveUsageCostPricingFingerprint(
    pricingConfig,
    prepared.agentDir,
  );
  const request = {
    kind: "sessions" as const,
    pricingFingerprint,
    sessions: [{ sessionFile }],
    dayBucket: { mode: "utc-offset" as const, utcOffsetMinutes: 0 },
  };
  return { prepared, request, read: () => runUsageCostWorker(prepared, request) };
}

function holdRefreshWrites(
  agentIds: string[],
  options: { commitBeforeWait?: boolean; failure?: Error } = {},
) {
  const gates = new Map(
    agentIds.map((agentId) => [
      agentId,
      {
        entered: createDeferred(),
        release: createDeferred(),
        events: [] as string[],
        writes: 0,
        cleaned: false,
      },
    ]),
  );
  const prepareLock = usageCacheSqlite.prepareSessionCostUsageRefreshLock;
  const observer = vi
    .spyOn(usageCacheSqlite, "prepareSessionCostUsageRefreshLock")
    .mockImplementation(async (...args) => {
      const lock = await prepareLock(...args);
      const gate = args[0] === undefined ? undefined : gates.get(args[0]);
      if (!gate) {
        return lock;
      }
      return {
        ...lock,
        writeRollup: async (rows) => {
          gate.writes++;
          if (options.commitBeforeWait) {
            expect(await lock.writeRollup(rows)).toBe(true);
            gate.events.push("write-committed");
          }
          gate.entered.resolve();
          await gate.release.promise;
          gate.events.push("write-settled");
          if (options.failure) {
            throw options.failure;
          }
          return options.commitBeforeWait ? true : lock.writeRollup(rows);
        },
        release: async () => {
          gate.events.push("lock-cleanup");
          await lock.release();
          gate.cleaned = true;
        },
      };
    });
  return { observer, gate: (agentId: string) => gates.get(agentId)! };
}

function waitForHost(gate: Promise<void>, operation: Promise<unknown>, message: string) {
  return withTestTimeout(awaitGateBeforeSettlement(gate, operation, message), 10_000, message);
}

it("bounds prune writer batches and recovers partial cleanup after restart without changing live totals", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const agentId = "usage-prune-refresh";
    const sessionsDir = state.sessionsDir(agentId);
    const sessionFile = path.join(sessionsDir, "live.jsonl");
    await fs.mkdir(sessionsDir, { recursive: true });
    await fs.writeFile(sessionFile, usageLine("first"));
    await refresh(agentId, [sessionFile]);
    const staleKeys = Array.from({ length: 1_089 }, (_, index) =>
      path.join(sessionsDir, `removed-${String(index).padStart(4, "0")}.jsonl`),
    );
    {
      await using owner = await acquireUsageLock(agentId);
      await owner.writeRollup(
        staleKeys.map((rollupId, index) => ({
          ...createUsageCacheWrite(rollupId, {
            padding: "x".repeat(([0, 600, 600, 1024][index] ?? 0) * 1024),
          }),
          partitions: [{ date: "2026-09-01", valueJson: "{}", blob: new Uint8Array([1]) }],
        })),
      );
    }
    await fs.appendFile(sessionFile, usageLine("second"));
    await refresh(agentId, [sessionFile]);
    expect(readSessionCostUsageRollupRows(agentId)).toHaveLength(staleKeys.length + 1);

    let batches = 0;
    let oversized = false;
    const committedKeys: string[] = [];
    const failure = new Error("Prune batch interrupted");
    const prepareLock = usageCacheSqlite.prepareSessionCostUsageRefreshLock;
    using _ = vi
      .spyOn(usageCacheSqlite, "prepareSessionCostUsageRefreshLock")
      .mockImplementation(async (...args) => {
        const lock = await prepareLock(...args);
        return {
          ...lock,
          pruneRows: async (rows, signal) => {
            const bytes = rows.reduce(
              (sum, row) => sum + Buffer.byteLength(row.valueJson) + 2 * row.key.length,
              0,
            );
            expect(rows.length).toBeLessThanOrEqual(1_024);
            expect(bytes <= 1024 * 1024 || rows.length === 1).toBe(true);
            oversized ||= bytes > 1024 * 1024;
            if (++batches === 2) {
              throw failure;
            }
            await lock.pruneRows(rows, signal);
            committedKeys.push(...rows.map((row) => row.key));
          },
        };
      });
    await expect(refresh(agentId)).rejects.toBe(failure);
    expect(committedKeys.length).toBeGreaterThan(0);
    expect(readSessionCostUsageRollupRows(agentId)).toHaveLength(
      staleKeys.length + 1 - committedKeys.length,
    );
    await closeOpenClawAgentDatabasesAsync();
    await closeStateDatabaseForTest();
    await refresh(agentId);
    expect(committedKeys.toSorted()).toEqual(staleKeys.toSorted());
    expect(oversized).toBe(true);
    expect(readSessionCostUsageRollupRows(agentId).map((row) => row.key)).toEqual([sessionFile]);

    await fs.appendFile(sessionFile, usageLine("third"));
    await refresh(agentId, [sessionFile]);
    expectFresh(await readSession(agentId, sessionFile), 30);
  });
});

it("rebuilds corrupt report bodies only for the exact rejected metadata snapshot", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const agentId = "usage-corrupt-body";
    const sessionFile = state.path("usage-corrupt-body.jsonl");
    await fs.writeFile(sessionFile, usageLine("stored"));
    await refresh(agentId, [sessionFile]);
    const report = await sessionReport(agentId, sessionFile);
    const { db } = openOpenClawAgentDatabase({ agentId });
    const stored = db
      .prepare(
        "SELECT value_json, blob, updated_at FROM cache_entries WHERE scope = 'session-cost-usage-rollup-v3' AND key = ?",
      )
      .get(sessionFile)!;
    if (!(stored.blob instanceof Uint8Array)) {
      throw new Error("Expected stored usage body");
    }
    const corrupt = () =>
      db
        .prepare(
          "UPDATE cache_entries SET blob = zeroblob(length(blob)) WHERE scope = 'session-cost-usage-rollup-v3' AND key = ?",
        )
        .run(sessionFile);
    corrupt();
    const rejected = await report.read();
    expect(rejected).toMatchObject({
      kind: "sessions",
      summaries: [null],
      cacheStatus: { status: "stale" },
    });
    if (rejected.kind !== "sessions") {
      throw new Error("Expected rejected session report");
    }
    expect(rejected.invalidRows).toHaveLength(1);

    const newer = JSON.stringify({ ...JSON.parse(String(stored.value_json)), scannedAt: 999_999 });
    db.prepare(
      "UPDATE cache_entries SET value_json = ?, blob = ?, updated_at = updated_at + 1 WHERE scope = 'session-cost-usage-rollup-v3' AND key = ?",
    ).run(newer, stored.blob, sessionFile);
    const before = readSessionCostUsageRollupRows(agentId);
    await refreshCostUsageCacheForAgent({
      config,
      agentId,
      sessionFiles: [sessionFile],
      rebuildRows: rejected.invalidRows,
    });
    expect(readSessionCostUsageRollupRows(agentId)).toEqual(before);
    expect(await report.read()).toMatchObject({
      summaries: [{ totalTokens: 10 }],
      invalidRows: [],
    });

    corrupt();
    const current = await report.read();
    if (current.kind !== "sessions") {
      throw new Error("Expected current session report");
    }
    await refreshCostUsageCacheForAgent({
      config,
      agentId,
      sessionFiles: [sessionFile],
      rebuildRows: current.invalidRows,
    });
    expect(await report.read()).toMatchObject({
      summaries: [{ totalTokens: 10 }],
      cacheStatus: { status: "fresh" },
      invalidRows: [],
    });
  });
});

it("refreshes and loads usage without executing cache SQL on the caller", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const agentId = "usage-worker";
    const sessionFile = state.path("usage.jsonl");
    const otherFile = state.path("other-usage.jsonl");
    await fs.writeFile(sessionFile, usageLine(undefined, false));
    await fs.writeFile(otherFile, usageLine("other-1") + usageLine("other-2"));
    const database = openOpenClawAgentDatabase({ agentId });
    const hostSql = observeHostDataSql();
    try {
      expect(await refresh(agentId, [sessionFile, otherFile])).toBe("refreshed");
      expect(hostSql.queries.filter((sql) => /\bcache_entries\b/i.test(sql))).toEqual([]);
    } finally {
      hostSql.restore();
    }
    expect(await usageCacheSqlite.isSessionCostUsageRefreshRunning(agentId)).toBe(false);
    const { prepared, request } = await sessionReport(agentId, sessionFile);
    const statement = database.db.prepare("SELECT value_json FROM cache_entries");
    const reads = observeHostDataSql();
    const cacheReads = () =>
      reads.queries.filter((sql) => /^select\b.*\bfrom\s+["`]?cache_entries["`]?/is.test(sql));
    try {
      statement.all();
      expect(cacheReads()).toHaveLength(1);
      reads.queries.length = 0;
      {
        using _ = vi
          .spyOn(usageCacheSqlite, "isSessionCostUsageRefreshRunning")
          .mockRejectedValue(new Error("Refresh status is unavailable"));
        for (let round = 0; round < 2; round++) {
          expectFresh(await readSession(agentId, sessionFile), 10);
        }
      }
      const selection = [{ sessionId: "selected", sessionFile }];
      const reading = runUsageCostWorker(prepared, { ...request, sessions: selection });
      selection[0]!.sessionFile = otherFile;
      selection.push({ sessionId: "other", sessionFile: otherFile });
      expect(await reading).toMatchObject({
        kind: "sessions",
        summaries: [{ sessionId: "selected", sessionFile, totalTokens: 10 }],
        cacheStatus: { status: "fresh", cachedFiles: 1 },
      });
      expect(await runUsageCostWorker(prepared, { ...request, sessions: [] })).toMatchObject({
        kind: "sessions",
        summaries: [],
        cacheStatus: { status: "fresh", cachedFiles: 0 },
      });
      expect(cacheReads()).toEqual([]);
    } finally {
      reads.restore();
    }
  });
});

it("leaves an empty usage store absent until a transcript needs a rollup", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const agentId = "usage-empty-refresh";
    const { databasePath } = prepareUsageCostWorker({ config, agentId }).location;
    await expect(fs.stat(databasePath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await refresh(agentId)).toBe("refreshed");
    await expect(fs.stat(databasePath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(observed.refreshWorkers.size).toBe(0);

    openOpenClawAgentDatabase({ agentId });
    expect(await refresh(agentId)).toBe("refreshed");

    const sessionsDir = state.sessionsDir(agentId);
    const sessionFile = path.join(sessionsDir, "recorded.jsonl");
    await fs.mkdir(sessionsDir, { recursive: true });
    await fs.writeFile(sessionFile, usageLine("recorded"));
    expect(await refresh(agentId)).toBe("refreshed");
    expectFresh(await readSession(agentId, sessionFile), 10);
  });
  await closeStateDatabaseForTest();
});

it("refreshes file-backed usage before its database exists", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const agentId = "usage-file-only";
    const { databasePath } = prepareUsageCostWorker({ config, agentId }).location;
    const sessionsDir = state.sessionsDir(agentId);
    const sessionFile = path.join(sessionsDir, "recorded.jsonl");
    await fs.mkdir(sessionsDir, { recursive: true });
    await fs.writeFile(sessionFile, usageLine("recorded"));
    await expect(fs.stat(databasePath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await refresh(agentId)).toBe("refreshed");
    expectFresh(await readSession(agentId, sessionFile), 10);
  });
  await closeStateDatabaseForTest();
});

it("waits for another session's refresh before filling its own detail cache", async () => {
  try {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const agentId = "usage-waiting-detail";
      const firstFile = state.path("first-detail.jsonl");
      const secondFile = state.path("second-detail.jsonl");
      await fs.writeFile(firstFile, usageLine("first"));
      await fs.writeFile(secondFile, usageLine("second-before"));
      const held = holdRefreshWrites([agentId]);
      const first = held.gate(agentId);
      const refreshing = refresh(agentId, [firstFile]);
      let waiting: ReturnType<typeof refreshCostUsageCacheForAgent> | undefined;
      try {
        await waitForHost(
          first.entered.promise,
          refreshing,
          "Refresh did not reach its host write",
        );
        await fs.appendFile(secondFile, usageLine("second-after"));
        waiting = refreshCostUsageCacheForAgent({
          config,
          agentId,
          sessionFiles: [secondFile],
          waitForRefresh: true,
        });
        first.release.resolve();
        expect(await refreshing).toBe("refreshed");
        expect(await waiting).toBe("refreshed");
        expectFresh(await readSession(agentId, secondFile), 20);
      } finally {
        first.release.resolve();
        await Promise.allSettled([refreshing, waiting]);
        held.observer.mockRestore();
      }
    });
  } finally {
    await closeStateDatabaseForTest();
  }
});

it("serves fresh and partial usage while refresh waits for its host writer", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    setRuntimeConfigSnapshot(config);
    const agentId = "usage-read-during-refresh";
    const sessionsDir = state.sessionsDir(agentId);
    const growingFile = path.join(sessionsDir, "growing.jsonl");
    const steadyFile = path.join(sessionsDir, "steady.jsonl");
    await fs.mkdir(sessionsDir, { recursive: true });
    await fs.writeFile(growingFile, usageLine("before-refresh"));
    await fs.writeFile(steadyFile, usageLine("unchanged"));
    expect(await refresh(agentId)).toBe("refreshed");
    await fs.appendFile(growingFile, usageLine("awaiting-write"));
    const placement = await createWorkerSessionPlacementStore({
      database: openOpenClawStateDatabase(),
    }).startDispatch({
      agentId,
      sessionId: "missing-placement-session",
      sessionKey: `agent:${agentId}:missing-placement-session`,
    });

    const held = holdRefreshWrites([agentId]);
    const write = held.gate(agentId);
    using _ = held.observer;
    let refreshFinished = false;
    const published = vi.fn();
    sessionCostUsageNotifications.onUpdated = published;
    const refreshing = refresh(agentId).then((result) => {
      refreshFinished = true;
      return result;
    });
    const reads: Promise<unknown>[] = [];
    const summaryParams = {
      config,
      agentId,
      startMs: Date.parse("2026-09-18T00:00:00Z"),
      endMs: Date.parse("2026-09-18T23:59:59Z"),
      requestRefresh: false,
    };
    try {
      await waitForHost(write.entered.promise, refreshing, "Refresh did not reach its host write");
      const fresh = readSession(agentId, steadyFile);
      const partial = loadCostUsageSummaryFromCache(summaryParams);
      const stale = readSession(agentId, growingFile);
      const evidence = createWorkerPlacementSessionEvidenceResolver([placement]).then((resolve) =>
        resolve(placement),
      );
      reads.push(fresh, partial, evidence, stale);
      const [freshResult, partialResult, placementEvidence, staleResult] = await withTestTimeout(
        Promise.all([fresh, partial, evidence, stale]),
        10_000,
        "Usage reads waited for the blocked refresh writer",
      );
      expect(refreshFinished).toBe(false);
      expect(published).not.toHaveBeenCalled();
      expect(placementEvidence).toBe("absent");
      expect(freshResult).toMatchObject({
        cacheStatus: { status: "fresh", cachedFiles: 1 },
        summaries: [{ totalTokens: 10 }],
      });
      expect(partialResult).toMatchObject({
        totals: { totalTokens: 20 },
        cacheStatus: { status: "refreshing", cachedFiles: 2, staleFiles: 1 },
      });
      expect(staleResult).toMatchObject({
        summaries: [
          {
            totalTokens: 10,
            refreshing: true,
            computedAt: expect.any(Number),
            staleSince: expect.any(Number),
          },
        ],
        cacheStatus: { status: "refreshing", cachedFiles: 1, staleFiles: 1 },
      });
    } finally {
      write.release.resolve();
      await Promise.allSettled([refreshing, ...reads]);
    }
    expect(await refreshing).toBe("refreshed");
    expect(published).toHaveBeenCalledExactlyOnceWith({
      agentId,
      usageUpdatedAt: expect.any(Number),
    });
    expect((await loadCostUsageSummaryFromCache(summaryParams)).totals.totalTokens).toBe(30);
  });
}, 30_000);

it.each(["queued", "direct", "long", "details", "mixed", "busy", "timeout", "doctor"] as const)(
  "reports the survivor as incomplete when another transcript disappears (%s)",
  async (mode) => {
    const prefix = mode === "long" ? "界".repeat(73) : undefined;
    await withOpenClawTestState({ scenario: "minimal", prefix }, async (state) => {
      setRuntimeConfigSnapshot(config);
      const agentId = "main";
      const dir = state.sessionsDir(agentId);
      const request = { agentId, config, storePath: path.join(dir, "sessions.json") };
      const a = path.join(dir, "a.jsonl");
      const b = path.join(dir, "b.jsonl");
      await fs.mkdir(dir, { recursive: true });
      await Promise.all([a, b].map((file) => fs.writeFile(file, usageLine("priced"))));
      const published = vi.fn();
      sessionCostUsageNotifications.onUpdated = published;
      const slow = path.join(dir, "slow.jsonl");
      const releaseSlow = createDeferred();
      const slowStarted = createDeferred();
      const details = mode === "details" || mode === "mixed" || mode === "timeout";
      const selected = mode === "mixed" ? [path.join(dir, "absent.jsonl"), a, b] : [a, b];
      if (mode === "timeout") {
        await refresh(agentId, [b]);
        selected.push(slow);
      }
      const queued = mode === "queued" || details;
      using failureStore =
        mode === "doctor" ? vi.spyOn(refreshHealth, "openUsageCostRefreshFailures") : undefined;
      if (failureStore) {
        const store = refreshHealth.openUsageCostRefreshFailures(state.env);
        failureStore.mockReturnValue({
          ...store,
          register: async () => {
            throw new Error("Doctor store unavailable");
          },
        });
      }
      const extra = queued || mode === "doctor" ? 0 : USAGE_COST_REFRESH_BATCH_SIZE - 1;
      await Promise.all(
        Array.from({ length: extra }, (_, i) =>
          fs.writeFile(path.join(dir, `extra-${i}.jsonl`), usageLine("priced")),
        ),
      );
      const options = { config, agentId, startMs: 0, endMs: Date.now() };
      const scope = new AsyncWorkScope();
      const entered = createDeferred();
      const release = createDeferred();
      let lost = a;
      let chooseFromBatch = extra > 0;
      const run = costRefreshLane.pool.run;
      using scan = vi
        .spyOn(costRefreshLane.pool, "run")
        .mockImplementation((input, taskOptions) => {
          const onRequest = taskOptions.onRequest;
          if (!onRequest) {
            return run(input, taskOptions);
          }
          return run(input, {
            ...taskOptions,
            onRequest: async (value, context) => {
              if (isRecord(value) && value.kind === "refresh-session" && isRecord(value.input)) {
                const file = value.input.sessionFile;
                if (chooseFromBatch && typeof file === "string" && file !== b) {
                  lost = file;
                  chooseFromBatch = false;
                }
                if (file === lost) {
                  entered.resolve();
                  await release.promise;
                  await fs.rm(lost);
                } else if (value.input.sessionFile === slow) {
                  slowStarted.resolve();
                  await releaseSlow.promise;
                }
              }
              return onRequest(value, context);
            },
          });
        });
      let held: Awaited<ReturnType<typeof acquireUsageLock>> | undefined;
      const prepare = usageCacheSqlite.prepareSessionCostUsageRefreshLock;
      using lockSpy =
        mode === "busy"
          ? vi.spyOn(usageCacheSqlite, "prepareSessionCostUsageRefreshLock")
          : undefined;
      if (lockSpy) {
        lockSpy.mockImplementationOnce(prepare).mockImplementationOnce(async (...args) => {
          held = await acquireUsageLock(agentId);
          return prepare(...args);
        });
      }
      try {
        if (queued) {
          scope.run(() =>
            requestCostUsageCacheRefresh(
              mode === "mixed" ? { ...request, sessionFiles: selected } : request,
            ),
          );
          await entered.promise;
          if (mode === "timeout") {
            await fs.writeFile(slow, usageLine("pending"));
            scope.run(() =>
              requestCostUsageCacheRefresh({ ...request, sessionFiles: [slow], coalesce: true }),
            );
          } else if (mode !== "mixed") {
            scope.run(() =>
              requestCostUsageCacheRefresh({ ...request, sessionFiles: [b], coalesce: true }),
            );
          }
        }
        using timer = vi.spyOn(globalThis, "setTimeout");
        const readSelected = () =>
          loadSessionCostSummariesFromCache({
            ...options,
            sessions: selected.map((sessionFile) => ({ sessionFile })),
            maxPublicationWaitMs: 10_000,
          });
        const aggregate =
          mode === "timeout" ? scope.run(() => loadCostUsageSummaryFromCache(options)) : undefined;
        const reading = details
          ? mode === "timeout"
            ? scope.run(readSelected)
            : readSelected()
          : queued
            ? loadCostUsageSummaryFromCache(options)
            : scope.run(() => loadCostUsageSummary(options));
        try {
          if (queued) {
            await vi.waitFor(() =>
              expect(
                timer.mock.calls.filter(([, ms]) => ms !== undefined && ms > 5000 && ms <= 10000)
                  .length,
              ).toBeGreaterThanOrEqual(aggregate ? 2 : 1),
            );
          } else {
            await awaitGateBeforeSettlement(entered.promise, reading, "Refresh skipped the file");
          }
        } finally {
          release.resolve();
        }
        if (mode === "timeout") {
          await awaitGateBeforeSettlement(
            slowStarted.promise,
            reading,
            "Read skipped the pending session",
          );
        }
        await expect(reading).resolves.toMatchObject({
          ...(details
            ? { summaries: selected.map((file) => (file === b ? { totalCost: 1 } : null)) }
            : { totals: { totalCost: mode === "busy" ? extra : 1 + extra } }),
          cacheStatus: { status: "partial" },
        });
        if (mode === "doctor") {
          expect(published).toHaveBeenNthCalledWith(1, {
            agentId,
            usageUpdatedAt: expect.any(Number),
          });
          expect(published).toHaveBeenLastCalledWith(
            expect.objectContaining({ usageRefreshFailed: true }),
          );
        }
        if (mode === "busy") {
          expect(held).toBeDefined();
          expect(published).toHaveBeenLastCalledWith(
            expect.objectContaining({ usageRefreshFailed: true }),
          );
          await held!.release();
          held = undefined;
        }
        if (aggregate) {
          await expect(aggregate).resolves.toMatchObject({
            totals: { totalCost: 1 },
            cacheStatus: { status: "partial" },
          });
        }
        releaseSlow.resolve();
        await scope.runWhenIdle(() => undefined);
        if (mode === "busy") {
          expect(readSessionCostUsageRollupRows(agentId)).toHaveLength(1 + extra);
        }
        await expect(loadCostUsageSummaryFromCache(options)).resolves.toMatchObject({
          totals: { totalCost: mode === "timeout" ? 2 : 1 + extra },
          cacheStatus: { status: "fresh" },
        });
        if (aggregate) {
          const reread = await scope.run(readSelected);
          expect(reread.summaries.map((summary) => summary?.totalCost ?? null)).toEqual([
            null,
            1,
            1,
          ]);
          await scope.runWhenIdle(() => undefined);
        }
        if (mode === "mixed") {
          const failures = await refreshHealth.openUsageCostRefreshFailures(state.env).entries();
          expect(failures.map(({ value }) => value.sessionFile)).toEqual([a]);
        }
        if (mode === "direct" || mode === "long") {
          expect(published).toHaveBeenLastCalledWith(
            expect.objectContaining({ usageRefreshFailed: true }),
          );
          const failures = refreshHealth.openUsageCostRefreshFailures(state.env);
          expect((await failures.entries()).map(({ value }) => value.sessionFile)).toEqual([lost]);
          note.mockClear();
          await maybeRepairLegacyRuntimeFiles(false, state.env);
          expect(note).toHaveBeenCalledWith(expect.stringContaining(lost), "Usage cost cache");
          await fs.appendFile(b, usageLine("later"));
          await refresh(agentId, [b]);
          expect(await failures.entries()).toHaveLength(1);
          scan.mockRestore();
          await fs.writeFile(lost, usageLine("restored"));
          await refresh(agentId, [lost]);
          expect(await failures.entries()).toEqual([]);
          await expect(loadCostUsageSummaryFromCache(options)).resolves.toMatchObject({
            totals: { totalCost: 3 + extra },
            cacheStatus: { status: "fresh" },
          });
          expect(published).toHaveBeenLastCalledWith({
            agentId,
            usageUpdatedAt: expect.any(Number),
          });
        }
      } finally {
        release.resolve();
        releaseSlow.resolve();
        await held?.release();
        await scope.drain();
        await closeStateDatabaseForTest();
      }
    });
  },
);

it.each([false, true])(
  "refreshes surviving queued transcripts and prunes a disappeared transcript (survivor: %s)",
  async (survives) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const agentId = "usage-missing-transcript";
      const sessionFile = state.path("disappearing.jsonl");
      const sessionsDir = state.sessionsDir(agentId);
      const survivingFile = path.join(sessionsDir, "surviving.jsonl");
      const sessions = [{ sessionFile }, ...(survives ? [{ sessionFile: survivingFile }] : [])];
      await fs.mkdir(sessionsDir, { recursive: true });
      await fs.writeFile(sessionFile, usageLine("selected"));
      await refresh(agentId, [sessionFile]);
      expectFresh(await readSession(agentId, sessionFile), 10);
      await fs.rm(sessionFile);
      if (survives) {
        await fs.writeFile(survivingFile, usageLine("surviving"));
      }
      const work = new AsyncWorkScope();
      const published = vi.fn();
      sessionCostUsageNotifications.onUpdated = published;
      try {
        expect(
          await work.track(() => loadSessionCostSummariesFromCache({ config, agentId, sessions })),
        ).toMatchObject({
          summaries: sessions.map(() => null),
          cacheStatus: { status: "refreshing" },
        });
        await work.runWhenIdle(() => undefined);
        expect(published).toHaveBeenNthCalledWith(1, {
          agentId,
          usageUpdatedAt: expect.any(Number),
        });
        const publications = survives ? 2 : 1;
        expect(published).toHaveBeenCalledTimes(publications);
        expect(published.mock.calls.every(([event]) => !event.usageRefreshFailed)).toBe(true);
        if (survives) {
          expectFresh(await readSession(agentId, survivingFile), 10);
        }
        expect(readSessionCostUsageRollupRows(agentId).some((row) => row.key === sessionFile)).toBe(
          false,
        );
        const summary = () =>
          loadCostUsageSummaryFromCache({
            config,
            agentId,
            startMs: Date.UTC(2026, 8, 18),
            endMs: Date.UTC(2026, 8, 19),
            requestRefresh: false,
          });
        expect((await summary()).totals.totalTokens).toBe(survives ? 10 : 0);
        await refresh(agentId);
        expect((await summary()).totals.totalTokens).toBe(survives ? 10 : 0);
        expect(published).toHaveBeenCalledTimes(publications);
        await fs.writeFile(sessionFile, usageLine("restored"));
        await refresh(agentId, [sessionFile]);
        expect(published).toHaveBeenCalledTimes(publications + 1);
        expect(published).toHaveBeenLastCalledWith({ agentId, usageUpdatedAt: expect.any(Number) });
        await refresh(agentId, [sessionFile]);
        expect(published).toHaveBeenCalledTimes(publications + 1);
      } finally {
        await work.drain();
      }
    });
  },
);

it("propagates an original host pricing error through exact report replay", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const agentId = "usage-host-pricing-failure";
    const sessionFile = state.path("unpriced.jsonl");
    const timestamp = Date.UTC(2026, 8, 18);
    await fs.writeFile(sessionFile, usageLine(undefined, false));
    await refresh(agentId, [sessionFile]);
    const { prepared, request } = await sessionReport(agentId, sessionFile, config);
    const exactRequest = { ...request, startMs: timestamp, endMs: timestamp + 1 };
    const original = new Error("Host pricing is unavailable");
    const pricing = await import("./session-cost-usage-pricing-context.js");
    {
      using _ = vi.spyOn(pricing, "createUsageCostResolver").mockResolvedValue(() => {
        throw original;
      });
      await expect(runUsageCostWorker(prepared, exactRequest)).rejects.toBe(original);
    }
    await expect(runUsageCostWorker(prepared, exactRequest)).resolves.toMatchObject({
      kind: "sessions",
      summaries: [{ totalTokens: 10 }],
    });
  });
  await closeStateDatabaseForTest();
});

it.each([false, true])(
  "keeps the Doctor record until a lost compressed archive is readable again (sibling failure: %s)",
  async (failWrite) => {
    const { zstdCompressSync } = await import("node:zlib");
    try {
      await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
        const agentId = "archive-replacement";
        const file = state.path("a.jsonl.reset.2026-09-18T01-00-00Z.zst");
        const sibling = state.path("b.jsonl");
        const publish = () => refresh(agentId, [file]);
        const failures = refreshHealth.openUsageCostRefreshFailures(state.env);
        await fs.writeFile(file, zstdCompressSync(usageLine("original")));
        await publish();
        await fs.writeFile(file, zstdCompressSync(usageLine("changed") + usageLine("second")));
        {
          const run = costRefreshLane.pool.run;
          using _ = vi.spyOn(costRefreshLane.pool, "run").mockImplementation((input, options) =>
            run(input, {
              ...options,
              onRequest: async (value, context) => {
                if (
                  isRecord(value) &&
                  value.kind === "refresh-session" &&
                  isRecord(value.input) &&
                  value.input.sessionFile !== sibling
                ) {
                  await fs.rm(file);
                }
                return options.onRequest!(value, context);
              },
            }),
          );
          if (failWrite) {
            await fs.writeFile(sibling, usageLine("sibling").repeat(4));
            const failure = new Error("sibling write failed");
            const held = holdRefreshWrites([agentId], { failure });
            try {
              held.gate(agentId).release.resolve();
              await expect(refresh(agentId, [file, sibling])).rejects.toBe(failure);
            } finally {
              held.observer.mockRestore();
            }
            expect(await failures.entries()).toHaveLength(2);
          } else {
            await expect(publish()).rejects.toMatchObject({ sessionFiles: [file] });
          }
        }
        if (failWrite) {
          await refresh(agentId, [sibling]);
        }
        expect(await failures.entries()).toHaveLength(1);
        for (const replacement of ["", "invalid frame"]) {
          await fs.writeFile(file, replacement);
          await publish();
          expect(await failures.entries()).toHaveLength(1);
          await expect(readSession(agentId, file)).resolves.toMatchObject({
            summaries: [{ totalCost: 1 }],
          });
        }
        await fs.writeFile(file, zstdCompressSync(usageLine("recovered") + usageLine("second")));
        await publish();
        expect(await failures.entries()).toEqual([]);
        await expect(readSession(agentId, file)).resolves.toMatchObject({
          summaries: [{ totalCost: 2 }],
        });
      });
    } finally {
      await closeStateDatabaseForTest();
    }
  },
);

it("rechecks a projected zero for an empty compressed archive", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const agentId = "main";
    const dir = state.sessionsDir(agentId);
    const file = path.join(dir, "a.jsonl.reset.2026-09-18T01-00-00.000Z.zst");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(file, "");
    const stat = await fs.stat(file);
    const key = resolveSessionArchiveReadPath(file, stat);
    const entry = createUsageRollupEntry(createSessionUsageRollupData(), {
      pricingFingerprint: USAGE_COST_UNPRICED_FINGERPRINT,
      checkpoint: { ...createUsageCheckpoint(0, stat.mtimeMs, stat.ino), device: stat.dev },
      parsedRecords: 0,
      countedRecords: 0,
    });
    const { valueJson, blob } = partitionUsageCostRollup(entry);
    {
      await using lock = await acquireUsageLock(agentId);
      expect(
        await lock.writeRollup([createUsageCacheWrite(key, valueJson, entry.scannedAt, blob)]),
      ).toBe(true);
    }
    await refresh(agentId);
    const [row] = readSessionCostUsageRollupRows(agentId);
    expect(decodeUsageCostRollupEnvelope(row!.valueJson)?.checkpoint).toMatchObject({
      undecodable: 1,
    });
  });
  await closeStateDatabaseForTest();
});

it("retires prior archive rollup warnings on retry and readable replacement", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const { zstdCompressSync } = await import("node:zlib");
    const agentId = "archive-retry";
    const file = state.path("a.jsonl.reset.2026-09-18T01-00-00Z.zst");
    const publish = () => refresh(agentId, [file]);
    const failures = refreshHealth.openUsageCostRefreshFailures(state.env);
    const { databasePath } = prepareUsageCostWorker({ config, agentId }).location;
    await fs.writeFile(file, zstdCompressSync(usageLine("original")));
    const sessionFile = resolveSessionArchiveReadPath(
      file,
      await fs.stat(file),
      state.path("prior", "session-archive-read-cache"),
    );
    const prior = { agentId, sessionFile, failedAt: 1, reason: "write failed" };
    const otherKey = JSON.stringify([state.path("other.sqlite"), sessionFile]);
    const seed = new Map([[otherKey, prior]]);
    for (let i = 0; i < 254; i++) {
      const unrelated =
        i === 0 ? sessionFile + "-unrelated.jsonl" : state.path(`unrelated-${i}.jsonl`);
      seed.set(JSON.stringify([databasePath, unrelated]), {
        ...prior,
        sessionFile: unrelated,
      });
    }
    await prepareCorePluginStateReplacement<refreshHealth.UsageCostRefreshFailure>({
      ownerId: "core:usage-cost-cache",
      namespace: "refresh-failures",
      maxEntries: 256,
      env: state.env,
    }).replace(seed);
    const original = await failures.entries();
    const priorKey = JSON.stringify([databasePath, sessionFile]);
    await failures.register(priorKey, prior);
    {
      const failure = new Error("retry failed");
      const held = holdRefreshWrites([agentId], { failure });
      using _ = held.observer;
      held.gate(agentId).release.resolve();
      await expect(publish()).rejects.toBe(failure);
    }
    expect(await failures.lookup(priorKey)).toMatchObject({ agentId, sessionFile: file });
    expect(await failures.entries()).toHaveLength(256);
    await fs.writeFile(file, zstdCompressSync(usageLine("new") + usageLine("second")));
    await publish();
    expect(await failures.entries()).toEqual(original);
  });
  await closeStateDatabaseForTest();
});

it("records failed rollups and clears health after retry", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const agentId = "usage-failure-health";
    const sessionFiles = ["a", "b"].map((id) => state.path(`${id}.jsonl`));
    const refreshFailed = () => refresh(agentId, sessionFiles);
    await Promise.all(sessionFiles.map((file) => fs.writeFile(file, usageLine("failed-refresh"))));
    let failedFiles: string[] = [];
    const published = vi.fn();
    sessionCostUsageNotifications.onUpdated = published;
    const prepareLock = usageCacheSqlite.prepareSessionCostUsageRefreshLock;
    {
      using _ = vi
        .spyOn(usageCacheSqlite, "prepareSessionCostUsageRefreshLock")
        .mockImplementation(async (...args) => ({
          ...(await prepareLock(...args)),
          writeRollup: async (rows) => {
            failedFiles = rows.map((row) => row.rollupId);
            throw new Error("private transcript content");
          },
        }));
      await expect(refreshFailed()).rejects.toThrow("private transcript content");
      expect(published).toHaveBeenCalledExactlyOnceWith({
        agentId,
        usageUpdatedAt: expect.any(Number),
        usageRefreshFailed: true,
      });
    }
    const failures = await refreshHealth.openUsageCostRefreshFailures(state.env).entries();
    expect(failures.map(({ value }) => value)).toMatchObject(
      failedFiles.map((sessionFile) => ({ agentId, sessionFile, failedAt: expect.any(Number) })),
    );
    expect(JSON.stringify(failures)).not.toContain("private transcript content");
    note.mockClear();
    await maybeRepairLegacyRuntimeFiles(false, state.env);
    for (const file of failedFiles) {
      expect(note).toHaveBeenCalledWith(expect.stringContaining(file), "Usage cost cache");
    }
    expect(note).toHaveBeenCalledWith(
      expect.stringContaining("cached totals may be incomplete"),
      "Usage cost cache",
    );
    await refreshFailed();
    expect(published).toHaveBeenCalledTimes(2);
    expect(published).toHaveBeenLastCalledWith({ agentId, usageUpdatedAt: expect.any(Number) });
    expect(await refreshHealth.openUsageCostRefreshFailures(state.env).entries()).toEqual([]);
    note.mockClear();
    await maybeRepairLegacyRuntimeFiles(false, state.env);
    expect(note.mock.calls.filter(([, title]) => title === "Usage cost cache")).toEqual([]);
  });
  await closeStateDatabaseForTest();
});

it("retains a late host write failure after cancellation and releases the lock only after settlement", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const agentId = "usage-canceled-write";
    const sessionFile = state.path("canceled-write.jsonl");
    await fs.writeFile(sessionFile, usageLine("before-cancellation"));
    expect(await refresh(agentId, [sessionFile])).toBe("refreshed");
    await fs.appendFile(sessionFile, usageLine("committed-before-cancellation"));

    const work = new AsyncWorkScope();
    const cancellation = new Error("Usage refresh canceled while its host write was pending");
    const original = Object.assign(
      new SqliteWorkerError("Rollup commit acknowledgement was lost", "outcome-unknown"),
      { operation: "session-cost-usage.rollup.write", sqliteCode: "SQLITE_IOERR" },
    );
    const held = holdRefreshWrites([agentId], { commitBeforeWait: true, failure: original });
    const write = held.gate(agentId);
    const { entered: writeAccepted, release: releaseWrite, events } = write;
    let refreshSettled = false;
    const refreshing = work.track(() => refresh(agentId, [sessionFile]));
    const outcome = refreshing.then(
      () => {
        refreshSettled = true;
        throw new Error("Canceled refresh concealed its late host write failure");
      },
      (error: unknown) => {
        refreshSettled = true;
        return error;
      },
    );
    try {
      await waitForHost(writeAccepted.promise, outcome, "Refresh did not reach its host write");
      events.push("canceled");
      work.beginClose(cancellation);
      await expect
        .poll(
          () =>
            observed.refreshWorkers.size > 0 &&
            [...observed.refreshWorkers].every((worker) => worker.threadId === -1),
          { timeout: 10_000 },
        )
        .toBe(true);
      expect(refreshSettled).toBe(false);
      expect(work.hasPendingWork).toBe(true);
      expect(events).toEqual(["write-committed", "canceled"]);

      releaseWrite.resolve();
      const failure = await withTestTimeout(
        outcome,
        10_000,
        "Canceled refresh did not join its host write",
      );
      expect(collectNestedErrorCandidates(failure)).toContain(original);
      expect(failure).toMatchObject({ code: "outcome-unknown" });
      expect(events).toEqual(["write-committed", "canceled", "write-settled", "lock-cleanup"]);
      expect(write.writes).toBe(1);
    } finally {
      work.beginClose(cancellation);
      releaseWrite.resolve();
      await Promise.allSettled([outcome]);
      await work.drain();
      held.observer.mockRestore();
    }
    expect(await usageCacheSqlite.isSessionCostUsageRefreshRunning(agentId)).toBe(false);
    expectFresh(await readSession(agentId, sessionFile), 20);
  });
}, 40_000);

it("settles canceled refresh cleanup without waiting for its admitted successor", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const agentA = "usage-canceled-owner";
    const agentB = "usage-held-successor";
    const fileA = state.path("canceled-owner.jsonl");
    const fileB = state.path("held-successor.jsonl");
    for (const { agentId, sessionFile } of [
      { agentId: agentA, sessionFile: fileA },
      { agentId: agentB, sessionFile: fileB },
    ]) {
      openOpenClawAgentDatabase({ agentId, env: state.env });
      await fs.writeFile(sessionFile, usageLine("first") + usageLine("second"));
    }
    const workA = new AsyncWorkScope();
    const held = holdRefreshWrites([agentA, agentB]);
    const first = held.gate(agentA);
    const successor = held.gate(agentB);
    const queuedB = createDeferred();
    const canceled = new Error("First refresh canceled");
    let watchSuccessor = false;
    let successorSettled = false;
    const run = costRefreshLane.pool.run;
    using _ = vi.spyOn(costRefreshLane.pool, "run").mockImplementation((input, options) => {
      const result = run(input, options);
      if (watchSuccessor && options.onRequest) {
        watchSuccessor = false;
        queuedB.resolve();
      }
      return result;
    });
    const refreshA = workA.track(() => refresh(agentA, [fileA]));
    const outcomeA = refreshA.then(
      (value) => ({ ok: true, value }),
      (error: unknown) => ({ ok: false, error }),
    );
    let refreshB: Promise<"refreshed" | "busy"> | undefined;
    try {
      await waitForHost(
        first.entered.promise,
        outcomeA,
        "First refresh did not reach its host write",
      );
      watchSuccessor = true;
      refreshB = refresh(agentB, [fileB]);
      const outcomeB = refreshB.finally(() => {
        successorSettled = true;
      });
      await waitForHost(
        queuedB.promise,
        outcomeB,
        "Successor was not queued behind the first refresh",
      );
      workA.beginClose(canceled);
      await withTestTimeout(
        successor.entered.promise,
        10_000,
        "Successor did not reach its held host write",
      );
      const successorWorker = [...observed.refreshWorkers].find((worker) => worker.threadId !== -1);
      const successorThreadId = successorWorker?.threadId;
      expect(successorThreadId).toBeGreaterThan(0);
      first.release.resolve();
      expect(
        await withTestTimeout(outcomeA, 10_000, "Canceled refresh waited for its held successor"),
      ).toMatchObject({ ok: false });
      await workA.drain();
      expect(first.cleaned).toBe(true);
      expect(successor.cleaned).toBe(false);
      expect(successorSettled).toBe(false);
      expect(successorWorker?.threadId).toBe(successorThreadId);
      expect([...observed.refreshWorkers].filter((worker) => worker.threadId !== -1)).toHaveLength(
        1,
      );
      expect(await usageCacheSqlite.isSessionCostUsageRefreshRunning(agentA)).toBe(false);
      expect(await usageCacheSqlite.isSessionCostUsageRefreshRunning(agentB)).toBe(true);
    } finally {
      workA.beginClose(canceled);
      first.release.resolve();
      successor.release.resolve();
      await Promise.allSettled([refreshA, refreshB]);
      await workA.drain();
      held.observer.mockRestore();
    }
    expect(await refreshB).toBe("refreshed");
    expect(successor.writes).toBe(1);
    expectFresh(await readSession(agentB, fileB), 20);
  });
}, 40_000);
