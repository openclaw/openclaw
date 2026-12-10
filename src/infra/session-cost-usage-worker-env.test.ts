import fs from "node:fs";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { assert, expect, it as test, onTestFinished, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../test/helpers/promise.js";
import * as configEnv from "../config/config-env-vars.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { writeSessionEntry } from "../config/sessions/session-accessor.sqlite-entry-store.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.sqlite-entry.js";
import { readTranscriptEventRows } from "../config/sessions/session-accessor.sqlite-read.js";
import { resolveSqliteTranscriptScope } from "../config/sessions/session-accessor.sqlite-scope.js";
import { appendTranscriptEventsInTransaction as append } from "../config/sessions/session-accessor.sqlite-transcript-store.js";
import { replaceTranscriptSuffixEventsSync } from "../config/sessions/session-accessor.sqlite-transcript-suffix-write.js";
import type { SessionExactEntriesWorkerResult } from "../config/sessions/session-entry-read.types.js";
import {
  costRefreshLane,
  historyLane,
} from "../config/sessions/session-transcript-worker-resources.js";
import { withSessionHistoryWorkerDatabase } from "../config/sessions/session-transcript-worker-runtime.js";
import { runWithAgentCreationClaim } from "../state/agent-creation-claim.js";
import { unregisterOpenClawAgentDatabase } from "../state/openclaw-agent-db-registry.js";
import {
  closeOpenClawAgentDatabaseByPathAsync,
  openOpenClawAgentDatabase,
  resolveOpenClawAgentSqlitePath,
  runOpenClawAgentWriteTransaction as write,
} from "../state/openclaw-agent-db.js";
import { createAgentCreationWitnessSource } from "../state/openclaw-agent-execution.creation-fixture.test-support.js";
import { captureOpenClawAgentDatabaseExecution } from "../state/openclaw-agent-execution.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import {
  type OpenClawTestState,
  withOpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { withMockedPlatform } from "../test-utils/vitest-spies.js";
import { refreshCostUsageCacheForAgent as refresh } from "./session-cost-usage-aggregation.js";
import { partitionUsageCostRollup } from "./session-cost-usage-partitions.js";
import { resolveUsageCostPricingFingerprint as fingerprint } from "./session-cost-usage-pricing-context.js";
import { scanMemoryUsageCostRollup } from "./session-cost-usage-rollup-scan.js";
import {
  prepareUsageCostWorker as prepare,
  runUsageCostWorker as run,
} from "./session-cost-usage-worker-runtime.js";
import { loadSessionCostSummariesFromCache as read } from "./session-cost-usage.js";
import * as operationAdmission from "./sqlite-worker-operation-admission.js";
import { sqliteWorkerOwnerProbe as probe } from "./sqlite-worker-owner-probe.test-support.js";

const usageEvent = {
  type: "message",
  id: "usage",
  parentId: null,
  timestamp: "2026-09-18T00:00:00Z",
  message: {
    role: "assistant",
    usage: { input: 7, output: 3, totalTokens: 10, cost: { total: 1 } },
  },
};
const totals = { totalTokens: 10, totalCost: 1 };
type Scope = { agentId: string; env: NodeJS.ProcessEnv };
type UsageFixture = { state: OpenClawTestState; scope: Scope };
const it = test.extend<{ layout: "home" | "split"; usage: UsageFixture }>({
  layout: "home",
  usage: async ({ layout }, use) =>
    withOpenClawTestState({ scenario: "minimal", layout }, (state) =>
      use({ state, scope: { agentId: "main", env: state.env } }),
    ),
});
function store(state: OpenClawTestState, name: string) {
  const dir = state.path(name);
  fs.mkdirSync(dir, { recursive: true });
  return {
    storePath: path.join(dir, "sessions.json"),
    databasePath: path.join(dir, "openclaw-agent.sqlite"),
    sessionFile: path.join(dir, "recorded.jsonl"),
  };
}
function open(scope: Scope, file: string, agentId = scope.agentId) {
  return openOpenClawAgentDatabase({ ...scope, agentId, path: file });
}
async function refreshed(params: Parameters<typeof refresh>[0]) {
  await expect(refresh(params)).resolves.toBe("refreshed");
}
async function expectSummary(sessionFile: string, config = {}, agentId = "main") {
  const params = { agentId, config, sessions: [{ sessionFile }], requestRefresh: false };
  await expect(read(params)).resolves.toMatchObject({ summaries: [totals] });
}
function writeUsage(sessionFile: string, entry: unknown = usageEvent) {
  return fs.promises.writeFile(sessionFile, JSON.stringify(entry) + "\n");
}
function preparing(request: operationAdmission.SqliteWorkerAdmissionRequest, kind: string) {
  return request.stage === "prepare" && isRecord(request.facts) && request.facts.kind === kind;
}
function inventory(...entries: [sessionId: string, mtimeMs: number][]) {
  return {
    kind: "inventory",
    files: entries.map(([sessionId, mtimeMs]) => ({ sessionId, mtimeMs })),
  };
}

test("refuses a foreign cache file appearing after its creating grant", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const config = {};
    const agentId = "usage-foreign-creation";
    const sessionFile = state.path("usage.jsonl");
    await writeUsage(sessionFile);
    const prepared = prepare({ config, agentId, sessionFiles: [sessionFile] });
    const target = prepared.location.databasePath;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    let injected = false;
    const observer = probe.admission(operationAdmission, (request, grant, authorize) => {
      authorize(request, () => {
        if (!injected && preparing(request, "shared-owner")) {
          fs.writeFileSync(target, "foreign file");
          injected = true;
        }
        return grant();
      });
    });
    try {
      await expect(refresh({ config, agentId, sessionFiles: [sessionFile] })).rejects.toThrow(
        "Agent database target changed before creating open",
      );
      expect(injected).toBe(true);
      expect(await fs.promises.readFile(target, "utf8")).toBe("foreign file");
    } finally {
      observer.mockRestore();
    }
  });
});

it("refreshes retained colon session IDs", async ({ usage: { scope } }) => {
  const database = openOpenClawAgentDatabase(scope);
  const transcript = resolveSqliteTranscriptScope({
    ...scope,
    sessionKey: "agent:main:retained-usage",
    sessionId: "legacy:session",
    storePath: database.path,
  });
  const events = [{ type: "session", version: 1, id: transcript.sessionId }, usageEvent];
  const options = { scheduleProjectionReconcile: false };
  write((owner) => append(owner, transcript, events, options), { ...scope, path: database.path });
  await refreshed({ ...scope, config: {} });
  await expectSummary(`sqlite:main:legacy:session:${database.path}`);
});

it("inventories retained usage by transcript recency and logical agent after writes", async ({
  usage: { state, scope },
}) => {
  const storePath = state.path("shared.sqlite");
  const database = open(scope, storePath);
  const appendUsage = (sessionId: string, updatedAt: number, agentId = "main", key = sessionId) => {
    const transcript = resolveSqliteTranscriptScope({
      ...scope,
      agentId,
      sessionId,
      sessionKey: `agent:${agentId}:${key}`,
      storePath,
    });
    const clock = vi.spyOn(Date, "now").mockReturnValue(updatedAt);
    try {
      write(
        (owner) =>
          append(
            owner,
            transcript,
            [{ type: "message", id: `${sessionId}-${updatedAt}`, message: { role: "user" } }],
            { scheduleProjectionReconcile: false },
          ),
        { ...scope, path: database.path },
      );
    } finally {
      clock.mockRestore();
    }
  };
  appendUsage("old", 1000);
  appendUsage("second", 2000);
  appendUsage("first", 2000);
  appendUsage("hidden", 3000, "main", "internal-session-effects:hidden");
  appendUsage("other", 3000, "other");
  write(
    (owner) => {
      writeSessionEntry(owner, "agent:main:metadata-only", {
        sessionId: "metadata-only",
        updatedAt: 9000,
      });
    },
    { ...scope, path: database.path },
  );
  const prepared = prepare({ ...scope, storePath });
  await expect(run(prepared, { kind: "inventory" })).resolves.toMatchObject(
    inventory(["first", 2000], ["second", 2000], ["old", 1000]),
  );
  await expect(run(prepared, { kind: "inventory", minMtimeMs: 2000 })).resolves.toMatchObject(
    inventory(["first", 2000], ["second", 2000]),
  );
  // Admit the metadata-ordered batch before reading sizes; deferred transcripts stay queued.
  let batch = await run(prepared, { kind: "refresh", maxFiles: 1 });
  expect(batch).toMatchObject({
    kind: "refresh",
    changed: true,
    remainingFiles: [
      { sessionFile: expect.stringContaining(":second:") },
      { sessionFile: expect.stringContaining(":old:") },
    ],
  });
  for (const remaining of [1, 0]) {
    assert(batch.kind === "refresh" && batch.remainingFiles);
    batch = await run(prepared, {
      kind: "refresh",
      maxFiles: 1,
      sessionFiles: batch.remainingFiles.map((file) => file.sessionFile),
    });
    expect(batch).toMatchObject({ kind: "refresh", changed: true });
    assert(batch.kind === "refresh");
    expect(batch.remainingFiles?.length ?? 0).toBe(remaining);
  }
  await expect(
    run(prepared, {
      kind: "summary",
      pricingFingerprint: await fingerprint(prepared.config, prepared.agentDir),
      startMs: 0,
      endMs: Date.UTC(2026, 9, 1) - 1,
      dayBucket: { mode: "utc-offset", utcOffsetMinutes: 0 },
    }),
  ).resolves.toMatchObject({
    kind: "summary",
    summary: { cacheStatus: { status: "fresh", cachedFiles: 3 } },
  });
  // Restart discovery must not enqueue continuations for windows it can certify as fresh.
  await expect(run(prepared, { kind: "refresh", maxFiles: 1 })).resolves.toEqual({
    kind: "refresh",
    changed: false,
  });
  appendUsage("old", 4000);
  await expect(run(prepared, { kind: "refresh", maxFiles: 1 })).resolves.toEqual({
    kind: "refresh",
    changed: true,
  });
  await expect(run(prepared, { kind: "inventory", minMtimeMs: 2000 })).resolves.toMatchObject(
    inventory(["old", 4000], ["first", 2000], ["second", 2000]),
  );
});

it("commits full-refresh repairs before expanding the next batch of transcripts", async ({
  usage: { scope },
}) => {
  const database = openOpenClawAgentDatabase(scope);
  const targets = Array.from({ length: 53 }, (_, index) =>
    resolveSqliteTranscriptScope({
      ...scope,
      sessionKey: `agent:main:bounded-${index}`,
      sessionId: `bounded-${index}`,
      storePath: database.path,
    }),
  );
  for (const target of targets) {
    replaceSessionEntrySync(target, { sessionId: target.sessionId, updatedAt: Date.now() });
    write(
      (owner) =>
        append(owner, target, [{ type: "session", version: 1, id: target.sessionId }, usageEvent], {
          scheduleProjectionReconcile: false,
        }),
      { ...scope, path: database.path },
    );
  }
  await refreshed({ ...scope, config: {} });
  const rewritten = targets[51]!;
  const previous = readTranscriptEventRows(database, rewritten.sessionId).map(
    ({ eventJson }): unknown => JSON.parse(eventJson),
  );
  expect(replaceTranscriptSuffixEventsSync(rewritten, previous, previous.slice(0, -1))).toBe(true);
  for (const [index, target] of targets.slice(51).entries()) {
    if (index === 1) {
      database.db.exec(`CREATE TRIGGER usage_write_failure BEFORE INSERT ON session_usage_quarters
        BEGIN SELECT RAISE(ABORT, 'bounded refresh tail failure'); END`);
    }
    try {
      write(
        (owner) =>
          append(
            owner,
            target,
            [
              {
                ...usageEvent,
                id: "later",
                // The rewrite left no turn to continue; the failed write continues the first turn.
                parentId: index === 0 ? null : "usage",
                message: {
                  ...usageEvent.message,
                  usage: { input: 17, output: 3, totalTokens: 20, cost: { total: 2 } },
                },
              },
            ],
            { scheduleProjectionReconcile: false },
          ),
        { ...scope, path: database.path },
      );
    } finally {
      if (index === 1) {
        database.db.exec("DROP TRIGGER usage_write_failure");
      }
    }
  }
  for (const target of targets.slice(0, 51)) {
    database.db
      .prepare("DELETE FROM session_usage_sources WHERE session_id = ?")
      .run(target.sessionId);
  }
  const entered = createDeferred();
  const release = createDeferred();
  const runPool = costRefreshLane.pool.run.bind(costRefreshLane.pool);
  let runs = 0;
  const observer = vi
    .spyOn(costRefreshLane.pool, "run")
    .mockImplementation(async (input, options) => {
      if (++runs === 2) {
        entered.resolve();
        await release.promise;
      }
      return runPool(input, options);
    });
  const current = database.db.prepare(`SELECT count(*) AS count FROM session_usage_sources s
    JOIN transcript_rewrite_watermarks r USING (session_id)
    WHERE s.checkpoint_generation = r.generation AND s.applied_seq =
      (SELECT max(seq) FROM transcript_events e WHERE e.session_id = s.session_id)`);
  const refreshing = refresh({ ...scope, config: {} });
  const settled = Promise.allSettled([refreshing]);
  try {
    await awaitGateBeforeSettlement(
      entered.promise,
      refreshing,
      "Full refresh did not yield a batch",
    );
    // The first batch's 50 re-parses, plus the failed write's tail, caught up before it.
    expect(current.get()).toEqual({ count: 51 });
    release.resolve();
    await expect(refreshing).resolves.toBe("refreshed");
    expect(current.get()).toEqual({ count: targets.length });
    for (const target of targets) {
      await expectRowsReplayTranscript(database, target.sessionId);
    }
  } finally {
    release.resolve();
    await settled;
    observer.mockRestore();
  }
});

async function expectRowsReplayTranscript(
  database: ReturnType<typeof openOpenClawAgentDatabase>,
  sessionId: string,
) {
  const events = readTranscriptEventRows(database, sessionId);
  const sessionFile = `sqlite:main:${sessionId}:${database.path}`;
  const replay = await scanMemoryUsageCostRollup({
    file: {
      kind: "sqlite",
      filePath: sessionFile,
      sourcePath: sessionFile,
      size: 0,
      mtimeMs: 0,
      eventCount: events.length,
      maxSeq: events.at(-1)!.seq,
    },
    events,
    pricingFingerprint: "unpriced",
    resolveCosts: async (pairs) => pairs.map(() => undefined),
  });
  const expected = partitionUsageCostRollup(replay);
  for (const table of ["quarters", "models", "tools"] as const) {
    const actual = database.db
      .prepare(`SELECT row.* FROM session_usage_${table} row
        JOIN session_usage_sources s USING (source_id) WHERE s.session_id = ?`)
      .all(sessionId)
      .map(({ source_id: _sourceId, ...row }) => row);
    expect(actual, `${sessionId} ${table}`).toEqual([
      ...expected.untimestampedRows[table],
      ...expected.partitions.flatMap((partition): unknown[] => partition.rows[table]),
    ]);
  }
}

it("repairs usage rows behind their transcript even when the rollup row is current", async ({
  usage: { scope },
}) => {
  const database = openOpenClawAgentDatabase(scope);
  const targets = ["lagging", "current"].map((sessionId) =>
    resolveSqliteTranscriptScope({
      ...scope,
      sessionKey: `agent:main:${sessionId}`,
      sessionId,
      storePath: database.path,
    }),
  );
  const appendUsage = (target: (typeof targets)[number], events: unknown[]) =>
    write((owner) => append(owner, target, events, { scheduleProjectionReconcile: false }), {
      ...scope,
      path: database.path,
    });
  for (const target of targets) {
    replaceSessionEntrySync(target, { sessionId: target.sessionId, updatedAt: Date.now() });
    appendUsage(target, [{ type: "session", version: 1, id: target.sessionId }, usageEvent]);
  }
  await refreshed({ ...scope, config: {} });
  // The next turn commits while its usage write fails, so the rows stop at `applied_seq`.
  database.db.exec(`CREATE TRIGGER fail_usage_write BEFORE UPDATE ON session_usage_quarters
    WHEN NEW.source_id IN (SELECT source_id FROM session_usage_sources WHERE session_id = 'lagging')
    BEGIN SELECT RAISE(ABORT, 'usage write failed'); END`);
  appendUsage(targets[0]!, [{ ...usageEvent, id: "lagging-turn-2", parentId: "usage" }]);
  database.db.exec("DROP TRIGGER fail_usage_write");
  expect(
    database.db
      .prepare(
        `SELECT s.applied_seq < (SELECT max(seq) FROM transcript_events e WHERE e.session_id = s.session_id) AS behind
          FROM session_usage_sources s WHERE s.session_id = 'lagging'`,
      )
      .get(),
  ).toEqual({ behind: 1 });
  await refreshed({ ...scope, config: {} });
  for (const target of targets) {
    await expectRowsReplayTranscript(database, target.sessionId);
  }
});

it("keeps SQLite selectors distinct", async ({ usage: { state, scope } }) => {
  const { storePath, databasePath } = store(state, "custom");
  open(scope, databasePath);
  const sessionFiles = ["first", "second"].map((id) => `sqlite:main:${id}:${storePath}`);
  const prepared = prepare({ ...scope, storePath, sessionFiles });
  await expect(
    run(prepared, {
      kind: "sessions",
      sessions: sessionFiles.map((sessionFile) => ({ sessionFile })),
      pricingFingerprint: "synthetic",
      dayBucket: { mode: "utc-offset", utcOffsetMinutes: 0 },
    }),
  ).resolves.toMatchObject({
    kind: "sessions",
    summaries: [null, null],
    staleSessionFiles: sessionFiles,
  });
});

it("refreshes replaced store owners", async ({ usage: { state, scope } }) => {
  const { storePath, databasePath, sessionFile } = store(state, "custom");
  open(scope, databasePath);
  open(scope, state.path("custom", "openclaw-agent.main.sqlite"));
  await refresh({ ...scope, storePath: store(state, "warm").storePath });
  await closeOpenClawAgentDatabaseByPathAsync(databasePath);
  unregisterOpenClawAgentDatabase({ ...scope, path: databasePath });
  fs.unlinkSync(databasePath);
  open(scope, databasePath, "other");
  await writeUsage(sessionFile);
  await refreshed({ ...scope, storePath, maxFiles: 1 });
  await expectSummary(sessionFile, { session: { store: storePath } });
});

it("captures inventory sibling custody", async ({ usage: { state, scope } }) => {
  const { storePath, sessionFile } = store(state, "usage-store");
  fs.writeFileSync(sessionFile, "{}\n");
  const prepared = prepare({ ...scope, storePath });
  open(scope, state.path("usage-store", "openclaw-agent.other.sqlite"), "other");
  await expect(run(prepared, { kind: "inventory" })).resolves.toMatchObject({
    kind: "inventory",
    files: [{ kind: "jsonl", sourcePath: sessionFile }],
  });
});

it.extend({ layout: "split" })("captures Windows state", async ({ usage }) => {
  const { state } = usage;
  const scope = { agentId: "usage-env", env: state.env };
  const sessionFile = state.path("usage.jsonl");
  await writeUsage(sessionFile);
  const databasePath = resolveOpenClawAgentSqlitePath(scope);
  const laterRoot = state.path("later-state");
  const original = { env: process.env, platform: process.platform };
  const cloneEnv = configEnv.cloneEnvWithPlatformSemantics;
  const clone = vi
    .spyOn(configEnv, "cloneEnvWithPlatformSemantics")
    .mockImplementation((input) => withMockedPlatform("win32", () => cloneEnv(input)));
  try {
    const params = { agentId: scope.agentId, config: {}, sessionFiles: [sessionFile] };
    await refreshed(params);
    const env = Object.fromEntries(
      Object.entries(state.env).filter(([key]) => key.toUpperCase() !== "OPENCLAW_STATE_DIR"),
    );
    env.OpenClaw_State_Dir = state.stateDir;
    const prepared = prepare({ ...params, env });
    expect(prepared.location.databasePath).toBe(databasePath);
    const pricingFingerprint = await fingerprint(prepared.config, prepared.agentDir);
    env.OpenClaw_State_Dir = laterRoot;
    process.env = { ...original.env, OPENCLAW_STATE_DIR: laterRoot };
    expect(process.platform).toBe(original.platform);
    const result = await run(prepared, {
      kind: "sessions",
      pricingFingerprint,
      sessions: [{ sessionFile }],
      dayBucket: { mode: "utc-offset", utcOffsetMinutes: 0 },
    });
    expect(result).toMatchObject({
      kind: "sessions",
      summaries: [totals],
      cacheStatus: { status: "fresh", cachedFiles: 1 },
    });
    process.env = original.env;
    await expectSummary(sessionFile, {}, scope.agentId);
    const roots = [databasePath, path.join(state.home, ".openclaw"), laterRoot];
    expect(roots.map(fs.existsSync)).toEqual([true, false, false]);
  } finally {
    process.env = original.env;
    clone.mockRestore();
  }
});

const changedTarget = "Agent database target changed before creating open";
test("refreshes usage while the lifecycle owner is creating the agent database", async () => {
  onTestFinished(clearRuntimeConfigSnapshot);
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    setRuntimeConfigSnapshot({});
    openOpenClawStateDatabase({ env: state.env });
    const agentId = "main";
    const sessionFile = state.path("pending-creation.jsonl");
    await writeUsage(sessionFile, {
      type: "message",
      message: { role: "assistant", usage: { input: 3, output: 2, totalTokens: 5 } },
    });
    const creator = captureOpenClawAgentDatabaseExecution({ agentId, env: state.env });
    let refreshing: Promise<"refreshed" | "busy"> | undefined;
    try {
      await creator.prepare(
        createAgentCreationWitnessSource((request) => {
          if (!refreshing && preparing(request, "shared-owner")) {
            expect(creator.fileIdentity).toBeUndefined();
            refreshing = refresh({ agentId, env: state.env, sessionFiles: [sessionFile] });
            void refreshing.catch(() => {});
          }
        }),
      );
      expect(refreshing).toBeDefined();
      await expect(refreshing).resolves.toBe("refreshed");
      expect(
        await read({ agentId, sessions: [{ sessionFile }], requestRefresh: false }),
      ).toMatchObject({ summaries: [{ totalTokens: 5 }], cacheStatus: { status: "fresh" } });
    } finally {
      await refreshing?.catch(() => {});
      await creator.release();
    }
  });
});

test.each(["none", "cleanup", "after-open", "during-open"] as const)(
  "fences a cache creator's reader proof (failure=%s)",
  async (failure) => {
    onTestFinished(clearRuntimeConfigSnapshot);
    const failCleanup = failure === "cleanup";
    const duringOpen = failure === "during-open";
    const failAfterOpen = failure === "after-open" || duringOpen;
    const captureStage = duringOpen
      ? "agent-registration-start"
      : failAfterOpen
        ? "agent-registration-committed"
        : "shared-owner";
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      setRuntimeConfigSnapshot({});
      // Prepare shared schema while leaving the competing agent creation cold.
      openOpenClawStateDatabase({ env: state.env });
      const sessionFile = state.path("cache-creation.jsonl");
      await writeUsage(sessionFile, {
        type: "message",
        id: "usage",
        parentId: null,
        message: { role: "assistant", usage: { input: 1, output: 1, totalTokens: 2 } },
      });
      const exercise = async () => {
        const agentId = "main";
        const sessionKey = "agent:main:competing-creation";
        const entry = { sessionId: "competing-creation", label: "Preserved reader", updatedAt: 1 };
        const releaseReader = createDeferred();
        const readerHeld = createDeferred();
        const cleanupFailure = new Error("Cache creator admission cleanup failed");
        const refreshRefusal = new Error("Cache creator admission refused after native open");
        let refusedRequests = 0;
        let reading: Promise<SessionExactEntriesWorkerResult> | undefined;
        const runReader = historyLane.pool.run.bind(historyLane.pool);
        const reader = vi
          .spyOn(historyLane.pool, "run")
          .mockImplementation(async (input, options) => {
            readerHeld.resolve();
            await releaseReader.promise;
            return runReader(input, options);
          });
        const admission = probe.admission(operationAdmission, (request, grant, authorize) => {
          authorize(request, () => {
            if (failAfterOpen && reading && request.stage === (duringOpen ? "open" : "prepare")) {
              refusedRequests += 1;
              throw refreshRefusal;
            }
            if (!reading && preparing(request, captureStage)) {
              const database = openOpenClawAgentDatabase({ agentId, env: state.env });
              replaceSessionEntrySync({ agentId, env: state.env, sessionKey }, entry);
              // Hold a real peer receipt across the creator's refusal and complete cleanup.
              reading = withSessionHistoryWorkerDatabase(database, (owner) =>
                owner.readExactEntries({ env: state.env, sessionKeys: [sessionKey] }),
              );
              const granted = grant();
              if (failCleanup) {
                throw cleanupFailure;
              }
              return granted;
            }
            return grant();
          });
        });
        try {
          const refreshing = refresh({ agentId, env: state.env, sessionFiles: [sessionFile] });
          if (failCleanup) {
            await expect(refreshing).rejects.toMatchObject({
              cause: expect.objectContaining({ message: changedTarget }),
              errors: [expect.any(Error), expect.objectContaining({ errors: [cleanupFailure] })],
            });
          } else {
            await expect(refreshing).rejects.toThrow(
              failAfterOpen ? refreshRefusal.message : changedTarget,
            );
          }
          expect(refusedRequests).toBe(failAfterOpen ? 1 : 0);
          assert(reading, "Cache creator did not reach the reader capture boundary");
          await awaitGateBeforeSettlement(
            readerHeld.promise,
            reading,
            "Reader completed without reaching its worker barrier",
          );
          releaseReader.resolve();
          if (failCleanup || failAfterOpen) {
            await expect(reading).rejects.toThrow(
              "Session reader validation does not match its current physical owner",
            );
          } else {
            await expect(reading).resolves.toMatchObject({ entries: [{ sessionKey, entry }] });
          }
        } finally {
          releaseReader.resolve();
          await reading?.catch(() => {});
          reader.mockRestore();
          admission.mockRestore();
        }
      };
      if (duringOpen) {
        await runWithAgentCreationClaim({ agentId: "main", env: state.env }, exercise);
      } else {
        await exercise();
      }
    });
  },
);
