import fsPromises from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { observeHostDataSql } from "../../test/helpers/sqlite-statement-execution-counter.js";
import { withAgentDeletion } from "../agents/agent-lifecycle-registry.js";
import * as mediaGeneration from "../agents/media-generation-activity.js";
import { resetGeneratedMediaTaskActivityForTests } from "../agents/media-generation-activity.test-support.js";
import { createSubagentRunRecord } from "../agents/subagent-test-fixtures.test-helpers.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import { clearSubagentRunsReadCacheForTest } from "../agents/subagents/registry/subagent-registry-state.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/config.js";
import * as sessionAccessor from "../config/sessions/session-accessor.js";
import * as maintenanceReads from "../config/sessions/session-entry-read-maintenance.js";
import * as sessionEntryReader from "../config/sessions/session-entry-read-runtime.js";
import { sessionStoreLane } from "../config/sessions/session-transcript-worker-resources.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { initializeSqliteRuntimeCapabilities } from "../infra/bun-sqlite-library.js";
import { beginSessionEffect } from "../sessions/session-controller.lifecycle.js";
import {
  listOpenClawRegisteredAgentDatabases,
  unregisterOpenClawAgentDatabase,
} from "../state/openclaw-agent-db-registry.js";
import {
  closeOpenClawAgentDatabaseByPathAsync,
  closeOpenClawAgentDatabasesForTest,
} from "../state/openclaw-agent-db.js";
import { isSameOpenClawAgentDatabasePath } from "../state/openclaw-agent-db.paths.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { drainSessionStateForTest } from "../test-utils/session-state-cleanup.js";
import type { Logger } from "./service/state.js";
import { sweepCronRunSessions as sweepCronRunSessionsImpl } from "./session-reaper.js";
import { resetReaperThrottle, seedSessionEntries } from "./session-reaper.test-support.js";

const { listSessionEntriesCore, patchSessionEntryCore, replaceSessionEntry } = sessionAccessor;
const { explicitSqliteCloseReleasesNativeResources: keepsMaintenanceWorker } =
  await initializeSqliteRuntimeCapabilities();

function readSessionEntries(storePath: string): Record<string, SessionEntry> {
  return Object.fromEntries(
    listSessionEntriesCore({ agentId: "main", storePath }).map(({ sessionKey, entry }) => [
      sessionKey,
      entry,
    ]),
  );
}

describe("sweepCronRunSessions", () => {
  let state: Awaited<ReturnType<typeof createOpenClawTestState>> | undefined;
  let tmpDir: string;
  let storePath: string;
  let now: number;
  let buildPendingSet: MockInstance<typeof mediaGeneration.buildPendingGeneratedMediaSessionKeySet>;
  const log = {
    debug: vi.fn<Logger["debug"]>(),
    info: vi.fn<Logger["info"]>(),
    warn: vi.fn<Logger["warn"]>(),
    error: vi.fn<Logger["error"]>(),
  } satisfies Logger;
  const sweep = (
    nowMs: number,
    overrides: Partial<Parameters<typeof sweepCronRunSessionsImpl>[0]> = {},
  ) =>
    sweepCronRunSessionsImpl({
      agentId: "main",
      sessionStorePath: storePath,
      nowMs,
      log,
      ...overrides,
    });
  const expectSweep = async (
    nowMs: number,
    pruned = 0,
    swept = true,
    overrides: Partial<Parameters<typeof sweepCronRunSessionsImpl>[0]> = {},
  ) => expect(await sweep(nowMs, overrides)).toEqual({ swept, pruned });
  const writeEntry = (sessionKey: string, entry: SessionEntry) =>
    replaceSessionEntry({ agentId: "main", storePath, sessionKey }, entry);
  const expiredRun = (sessionId: string, overrides: Partial<SessionEntry> = {}): SessionEntry => ({
    sessionId,
    updatedAt: now - 25 * 3_600_000,
    ...overrides,
  });
  const continuation = (sessionId: string) =>
    expiredRun(sessionId, {
      delivery: { kind: "none" },
      cronRunContinuation: {
        lifecycleRevision: "revision-parent",
        phase: "ready",
        basePersisted: true,
      },
    });
  const activeGoalWait = (
    overrides: Partial<NonNullable<SessionEntry["goal"]>> = {},
  ): NonNullable<SessionEntry["goal"]> => ({
    schemaVersion: 1,
    id: "goal-1",
    objective: "finish the exact run",
    status: "active",
    createdAt: 1,
    updatedAt: 1,
    tokenStart: 0,
    tokenStartFresh: true,
    tokensUsed: 0,
    continuationTurns: 0,
    waitCount: 1,
    totalWaitMs: 60_000,
    wait: {
      untilMs: now + 60_000,
      reason: "wait for the deploy",
      kind: "duration",
      setAtMs: 1,
      waitCount: 1,
      totalWaitMs: 60_000,
    },
    ...overrides,
  });
  async function holdWriter(sessionKey: string) {
    const entered = createDeferred();
    const released = createDeferred();
    const writer = patchSessionEntryCore({ storePath, sessionKey }, async () => {
      entered.resolve();
      await released.promise;
      return {};
    });
    await entered.promise;
    return { writer, release: () => released.resolve() };
  }
  const sharedScope = (target: string, agentId: string, sessionKey: string) => ({
    agentId,
    defaultAgentId: "main",
    storePath: target,
    sessionKey,
  });

  beforeEach(async () => {
    state = await createOpenClawTestState({
      scenario: "minimal",
      env: { OPENCLAW_TEST_READ_SUBAGENT_RUNS_FROM_SQLITE: "1" },
    });
    tmpDir = state.root;
    storePath = path.join(tmpDir, "sessions.json");
    now = Date.now();
    resetReaperThrottle();
    subagentRuns.clear();
    clearSubagentRunsReadCacheForTest();
    resetGeneratedMediaTaskActivityForTests();
    log.warn.mockClear();
    buildPendingSet = vi.spyOn(mediaGeneration, "buildPendingGeneratedMediaSessionKeySet");
  });

  afterEach(async () => {
    buildPendingSet?.mockRestore();
    if (!state) {
      return;
    }
    await drainSessionStateForTest({ stateDir: state.stateDir, rootPath: state.root });
    subagentRuns.clear();
    clearSubagentRunsReadCacheForTest();
    resetGeneratedMediaTaskActivityForTests();
    await state.cleanup();
    state = undefined;
  });

  it("observes a committed deletion after an earlier sweep without host SQL", async () => {
    const sessionKey = "agent:main:cron:job:run:deleting";
    await writeEntry(sessionKey, { sessionId: "deleting", updatedAt: now });
    await expectSweep(now);
    await withAgentDeletion("main", async (begin) => {
      const deletion = await begin({
        agentId: "main",
        agentDir: state!.agentDir("main"),
        workspaceDir: state!.workspaceDir,
        sessionsDir: state!.sessionsDir("main"),
        phase: "draining",
      });
      const hostSql = observeHostDataSql();
      try {
        await expectSweep(now + 26 * 3_600_000, 0, false);
        expect(hostSql.queries).toEqual([]);
      } finally {
        hostSql.restore();
        await deletion.rollback();
      }
    });
    expect(readSessionEntries(storePath)[sessionKey]?.sessionId).toBe("deleting");
  });

  it("leaves a store without cron runs idle until a committed run needs retention", async () => {
    await writeEntry("agent:main:main", { sessionId: "interactive", updatedAt: now });
    await expectSweep(now);
    await expectSweep(now + 5 * 60_000, 0, false);

    await writeEntry("agent:main:main", { sessionId: "interactive", updatedAt: now + 5 * 60_000 });
    await expectSweep(now + 10 * 60_000, 0, false);

    const sessionKey = "agent:main:cron:job:run:late-insert";
    await writeEntry(sessionKey, { sessionId: "late-insert", updatedAt: now - 25 * 3_600_000 });
    await expectSweep(now + 10 * 60_000, 1);
    expect(readSessionEntries(storePath)[sessionKey]).toBeUndefined();
  });

  it("waits for the next cron run expiry and observes an earlier committed timestamp", async () => {
    const sessionKey = "agent:main:cron:job:run:rescheduled";
    await writeEntry(sessionKey, { sessionId: "rescheduled", updatedAt: now });
    await expectSweep(now);
    await expectSweep(now + 5 * 60_000, 0, false);

    await writeEntry(sessionKey, { sessionId: "rescheduled", updatedAt: now - 23 * 3_600_000 });
    await expectSweep(now + 10 * 60_000);
    await expectSweep(now + 3_600_000, 0, false);
    await expectSweep(now + 3_600_000 + 1, 1);
    expect(readSessionEntries(storePath)[sessionKey]).toBeUndefined();
  });

  it("keeps a candidate whose retained prompt changes after worker discovery", async () => {
    const sessionKey = "agent:main:cron:job:run:changed";
    const entry = expiredRun("changed", {
      skillsSnapshot: { prompt: "before", skills: [] },
    });
    await writeEntry(sessionKey, entry);
    const read = maintenanceReads.readExpiredCronRunEntriesInWorker;
    const intercept = vi
      .spyOn(maintenanceReads, "readExpiredCronRunEntriesInWorker")
      .mockImplementationOnce(async (input) => {
        const candidates = await read(input);
        expect(candidates.entries[0]?.entry.skillsSnapshot?.prompt).toBe("before");
        await writeEntry(sessionKey, { ...entry, skillsSnapshot: { prompt: "after", skills: [] } });
        return candidates;
      });
    try {
      expect((await sweep(now)).pruned).toBe(0);
      expect(readSessionEntries(storePath)[sessionKey]?.skillsSnapshot?.prompt).toBe("after");
    } finally {
      intercept.mockRestore();
    }
  });

  it("leaves archive expiry to transcript maintenance after pruning cron sessions", async () => {
    const sessionKey = "agent:main:cron:job1:run:cleanup-failure";
    const sessionId = "cleanup-failure";
    const staleArchive = path.join(tmpDir, "older.jsonl.deleted.2026-01-01T00-00-00.000Z");

    await writeEntry(sessionKey, expiredRun(sessionId));
    await sessionAccessor.appendTranscriptMessage(
      { agentId: "main", sessionId, sessionKey, storePath },
      { cwd: tmpDir, message: { role: "user", content: "archive me" } },
    );
    await fsPromises.writeFile(staleArchive, "stale archive", "utf8");
    setRuntimeConfigSnapshot({
      session: {
        maintenance: {
          maxDiskBytes: false,
          resetArchiveRetention: "1ms",
        },
      },
    });
    buildPendingSet.mockClear();
    await expectSweep(now, 1);
    expect(buildPendingSet).not.toHaveBeenCalled();
    expect(readSessionEntries(storePath)[sessionKey]).toBeUndefined();
    await fsPromises.access(staleArchive);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("invalidates and reaps only the logical owner in a shared store without disrupting foreground reads", async () => {
    const exactStorePath = path.join(tmpDir, "shared.sqlite");
    const mainKey = "agent:main:cron:main-job:run:keep";
    const opsKey = "agent:ops:cron:ops-job:run:expired";
    const mainScope = sharedScope(exactStorePath, "main", mainKey);
    const opsScope = sharedScope(exactStorePath, "ops", opsKey);
    const foregroundEntry = {
      sessionId: "main-run",
      skillsSnapshot: { prompt: "foreground prompt", skills: [] },
    };
    await replaceSessionEntry(mainScope, {
      ...foregroundEntry,
      updatedAt: now - 1 * 3_600_000,
    });
    await replaceSessionEntry(opsScope, { sessionId: "ops-run", updatedAt: now });
    await closeOpenClawAgentDatabaseByPathAsync(exactStorePath);
    closeOpenClawAgentDatabasesForTest(exactStorePath);
    unregisterOpenClawAgentDatabase({ agentId: "main", path: exactStorePath });
    expect(
      listOpenClawRegisteredAgentDatabases().filter((entry) =>
        isSameOpenClawAgentDatabasePath(entry.path, exactStorePath),
      ),
    ).toEqual([]);

    expect(sessionAccessor.loadSessionEntry(opsScope)).toMatchObject({ sessionId: "ops-run" });

    const hostSql = observeHostDataSql();
    const sweepShared = (agentId: string, nowMs = now) =>
      sweep(nowMs, { agentId, sessionStorePath: exactStorePath });
    try {
      expect(await sweepShared("main")).toEqual({ swept: true, pruned: 0 });
      expect(buildPendingSet).not.toHaveBeenCalled();
      for (const call of hostSql.calls) {
        expect(call).not.toHaveBeenCalled();
      }
    } finally {
      hostSql.restore();
    }
    expect(await sweepShared("ops")).toEqual({ swept: true, pruned: 0 });
    await replaceSessionEntry(opsScope, expiredRun("ops-run"));
    expect(await sweepShared("main", now + 5 * 60_000)).toEqual({ swept: false, pruned: 0 });
    const workersCreated = sessionStoreLane.pool.getSnapshot().workersCreated;
    let foregroundRead:
      | ReturnType<typeof sessionEntryReader.readSessionEntriesFromStoreInWorker>
      | undefined;
    const read = maintenanceReads.readExpiredCronRunEntriesInWorker;
    const readObservation = vi
      .spyOn(maintenanceReads, "readExpiredCronRunEntriesInWorker")
      .mockImplementationOnce(async (input) => {
        const candidates = await read(input);
        foregroundRead = sessionEntryReader.readSessionEntriesFromStoreInWorker({
          agentId: "main",
          storePath: exactStorePath,
          sessionKeys: [mainKey],
        });
        void foregroundRead.catch(() => {});
        return candidates;
      });
    try {
      expect(await sweepShared("ops", now + 5 * 60_000)).toEqual({ swept: true, pruned: 1 });
      expect(foregroundRead).toBeDefined();
      expect(await foregroundRead).toMatchObject({
        entries: [{ sessionKey: mainKey, entry: foregroundEntry }],
      });
      if (keepsMaintenanceWorker) {
        expect(sessionStoreLane.pool.getSnapshot().workersCreated).toBe(workersCreated);
      }
    } finally {
      readObservation.mockRestore();
      await Promise.allSettled([foregroundRead]);
    }
    expect(sessionAccessor.loadSessionEntry(mainScope)).toMatchObject({ sessionId: "main-run" });
    expect(sessionAccessor.loadSessionEntry(opsScope)).toBeUndefined();
  });

  it("retains an expired continuation until its native child and completion settle", async () => {
    const parentKey = "agent:main:cron:job1:run:pending-parent";
    const idleKey = "agent:main:cron:job1:run:idle-sibling";
    const parent = continuation("pending-parent");
    await seedSessionEntries(storePath, {
      [parentKey]: parent,
      [idleKey]: { ...parent, sessionId: "idle-sibling" },
    });
    const child = createSubagentRunRecord({
      runId: "pending-child",
      requesterSessionKey: parentKey,
      expectsCompletionMessage: true,
      delivery: { status: "pending" },
    });
    subagentRuns.set(child.runId, child);

    await expectSweep(now, 1);
    expect(readSessionEntries(storePath)).toEqual({ [parentKey]: parent });

    child.execution = { status: "terminal", endedAt: now, outcome: { status: "ok" } };
    child.delivery = { status: "in_progress", disposition: "session_queued" };
    await expectSweep(now + 5 * 60_000);
    expect(readSessionEntries(storePath)).toEqual({ [parentKey]: parent });

    child.delivery = { status: "delivered", disposition: "delivered" };
    await expectSweep(now + 10 * 60_000, 1);
    expect(log.warn).not.toHaveBeenCalled();
    expect(readSessionEntries(storePath)).toEqual({});
  });

  it("retains a continuation when a child is admitted after retention selection", async () => {
    const sessionKey = "agent:main:cron:job1:run:late-child-parent";
    const writerKey = "agent:main:main";
    const parent = continuation("late-child-parent");
    await seedSessionEntries(storePath, {
      [sessionKey]: parent,
      [writerKey]: { sessionId: "unrelated-writer", updatedAt: now },
    });
    const { writer, release } = await holdWriter(writerKey);

    const sweeping = sweep(now);
    const child = createSubagentRunRecord({
      runId: "child-admitted-during-retention",
      requesterSessionKey: sessionKey,
      expectsCompletionMessage: true,
      delivery: { status: "pending" },
    });
    subagentRuns.set(child.runId, child);
    try {
      release();
      expect(await sweeping).toEqual({ swept: true, pruned: 0 });
      expect(readSessionEntries(storePath)[sessionKey]).toEqual(parent);
    } finally {
      release();
      await Promise.allSettled([writer, sweeping]);
    }
  });

  it("preserves an expired run when work is admitted before writer-owned removal", async () => {
    const sessionKey = "agent:main:cron:job1:run:active-run";
    await writeEntry(sessionKey, expiredRun("active-run"));
    const firstValidation = createDeferred();
    const { writer, release } = await holdWriter(sessionKey);

    const sweeping = sweep(now);
    const admissionPromise = beginSessionEffect({
      scope: storePath,
      identities: ["active-run"],
      assertAllowed: () => {
        firstValidation.resolve();
      },
    });
    await firstValidation.promise;

    let admission: Awaited<ReturnType<typeof beginSessionEffect>> | undefined;
    try {
      release();
      const result = await sweeping;
      admission = await admissionPromise;

      expect(result.pruned).toBe(0);
      expect(readSessionEntries(storePath)[sessionKey]).toMatchObject({
        sessionId: "active-run",
        updatedAt: expect.any(Number),
      });
    } finally {
      admission?.release();
      release();
      await Promise.allSettled([writer, sweeping, admissionPromise]);
    }
  });

  it("prunes idle siblings while skipping rows claimed by an in-flight run", async () => {
    const busyKey = "agent:main:cron:job1:run:busy-run";
    const idleKey = "agent:main:cron:job2:run:idle-run";
    await seedSessionEntries(storePath, {
      [busyKey]: expiredRun("busy-run"),
      [idleKey]: expiredRun("idle-run"),
    });

    const admission = await beginSessionEffect({
      scope: storePath,
      identities: ["busy-run"],
      assertAllowed: () => {},
    });
    try {
      await expectSweep(now, 1);
      const remaining = readSessionEntries(storePath);
      expect(remaining[busyKey]).toMatchObject({ sessionId: "busy-run" });
      expect(remaining[idleKey]).toBeUndefined();
    } finally {
      admission.release();
    }

    await expectSweep(now + 5 * 60_000, 1);
    expect(readSessionEntries(storePath)[busyKey]).toBeUndefined();
  });

  it.each([
    { sessionRetention: "not-a-duration", ageHours: 25, swept: true, pruned: 1 },
    { sessionRetention: "1h", ageHours: 2, swept: true, pruned: 1 },
  ])(
    "applies retention $sessionRetention",
    async ({ sessionRetention, ageHours, swept, pruned }) => {
      const sessionKey = "agent:main:cron:job1:run:run1";
      await writeEntry(sessionKey, { sessionId: "run1", updatedAt: now - ageHours * 3_600_000 });
      await expectSweep(now, pruned, swept, { cronConfig: { sessionRetention } });
      expect(Object.hasOwn(readSessionEntries(storePath), sessionKey)).toBe(!pruned);
    },
  );

  it.each<string | false>([
    false,
    "0h0m0s",
    ...["0", "0.0"].flatMap((value) => ["", "ms", "s", "m", "h", "d"].map((unit) => value + unit)),
  ])(
    "retains every session with disabled retention %s, then resumes pruning",
    async (sessionRetention) => {
      const oldKey = "agent:main:cron:job:run:old";
      const recentKey = "agent:main:cron:job:run:recent";
      const baseKey = "agent:main:cron:job";
      const interactiveKey = "agent:main:main";
      const survivors = {
        [recentKey]: expiredRun("recent", {
          updatedAt: now - 3_600_000,
          delivery: { kind: "none" },
        }),
        [baseKey]: expiredRun("base", { delivery: { kind: "none" } }),
        [interactiveKey]: expiredRun("interactive", { delivery: { kind: "none" } }),
      };
      const entries = { [oldKey]: expiredRun("old", { delivery: { kind: "none" } }), ...survivors };
      await seedSessionEntries(storePath, entries);

      await expectSweep(now, 0, false, { cronConfig: { sessionRetention } });
      expect(readSessionEntries(storePath)).toEqual(entries);

      await expectSweep(now, 1, true, { cronConfig: { sessionRetention: "24h" } });
      expect(readSessionEntries(storePath)).toEqual(survivors);
    },
  );

  it.each([
    { name: "shortened", ageHours: 2, initial: undefined, next: "1h" },
    { name: "enabled again", ageHours: 25, initial: false, next: undefined },
  ] as const)(
    "recomputes the next expiry when retention is $name",
    async ({ ageHours, initial, next }) => {
      const sessionKey = "agent:main:cron:job1:run:expired-run";
      await writeEntry(
        sessionKey,
        expiredRun("expired-run", { updatedAt: now - ageHours * 3_600_000 }),
      );
      await expectSweep(now, 0, initial !== false, { cronConfig: { sessionRetention: initial } });
      await expectSweep(now + 1_000, 1, true, { cronConfig: { sessionRetention: next } });
      expect(readSessionEntries(storePath)[sessionKey]).toBeUndefined();
    },
  );

  it("resumes retention cleanup after the wall clock moves backward", async () => {
    const rolledBackNow = now - 3_600_000;
    const sessionKey = "agent:main:cron:job1:run:clock-rollback";

    await expectSweep(now);

    await writeEntry(
      sessionKey,
      expiredRun("clock-rollback", {
        updatedAt: rolledBackNow - 25 * 3_600_000,
      }),
    );

    await expectSweep(rolledBackNow, 1);
    expect(readSessionEntries(storePath)[sessionKey]).toBeUndefined();
    await expectSweep(rolledBackNow + 1_000, 0, false);
  });

  it("updates throttle after persistence errors so the next tick does not thrash (#105188)", async () => {
    const eacces = Object.assign(new Error("EACCES: permission denied, open 'sessions.json'"), {
      code: "EACCES",
    });
    const listSpy = vi
      .spyOn(maintenanceReads, "readExpiredCronRunEntriesInWorker")
      .mockRejectedValue(eacces);

    try {
      await expectSweep(now, 0, false);
      expect(log.warn).toHaveBeenCalledWith({ err: String(eacces) }, expect.any(String));
      expect(listSpy).toHaveBeenCalledTimes(1);

      log.warn.mockClear();
      const immediateRetry = await sweepCronRunSessionsImpl({
        agentId: "MAIN",
        sessionStorePath: `${tmpDir}${path.sep}.${path.sep}sessions.json`,
        nowMs: now + 1_000,
        log,
      });
      expect(immediateRetry).toEqual({ swept: false, pruned: 0 });
      expect(log.warn).not.toHaveBeenCalled();
      expect(listSpy).toHaveBeenCalledTimes(1);

      await expectSweep(now + 5 * 60_000, 0, false);
      expect(log.warn).toHaveBeenCalledTimes(1);
      expect(listSpy).toHaveBeenCalledTimes(2);
    } finally {
      listSpy.mockRestore();
    }
  });

  it("preserves pending media with one snapshot for orphaned continuations", async () => {
    const keptKey = "agent:main:cron:job1:run:kept";
    const prunedKey = "agent:main:cron:job1:run:pruned";
    const kept = expiredRun("kept", {
      delivery: { kind: "none" },
      cronRunContinuation: {
        lifecycleRevision: "revision-1",
        phase: "continuing",
        ownerRunId: "dead-gateway-run",
        basePersisted: false,
      },
    });
    await seedSessionEntries(storePath, {
      [keptKey]: kept,
      [prunedKey]: { ...kept, sessionId: "pruned" },
    });
    mediaGeneration.registerGeneratedMediaTaskActivity("kept-media", keptKey, "main");
    await expectSweep(now, 1);
    expect(buildPendingSet).toHaveBeenCalledOnce();
    expect(log.warn).not.toHaveBeenCalled();
    expect(readSessionEntries(storePath)).toEqual({ [keptKey]: kept });
  });

  it("retains an expired continuation while its active goal waits, then prunes after the wait clears", async () => {
    const sessionKey = "agent:main:cron:job1:run:goal-wait";
    const goal = activeGoalWait();
    const waiting = { ...continuation("goal-wait"), goal };
    setRuntimeConfigSnapshot({ agents: { defaults: { experimental: { goalWait: true } } } });
    try {
      await writeEntry(sessionKey, waiting);
      await expectSweep(now);
      expect(readSessionEntries(storePath)[sessionKey]).toEqual(waiting);

      const { wait: _cleared, ...clearedGoal } = goal;
      await writeEntry(sessionKey, {
        ...waiting,
        goal: clearedGoal,
        updatedAt: now - 25 * 3_600_000,
      });
      await expectSweep(now + 5 * 60_000, 1);
      expect(readSessionEntries(storePath)[sessionKey]).toBeUndefined();
    } finally {
      clearRuntimeConfigSnapshot();
    }
  });

  it("prunes an expired continuation after the goal-wait retention grace", async () => {
    const sessionKey = "agent:main:cron:job1:run:goal-wait-stale";
    const template = activeGoalWait();
    const waiting = {
      ...continuation("goal-wait-stale"),
      goal: activeGoalWait({
        wait: { ...template.wait!, untilMs: now - 25 * 3_600_000 },
      }),
    };
    setRuntimeConfigSnapshot({ agents: { defaults: { experimental: { goalWait: true } } } });
    try {
      await writeEntry(sessionKey, waiting);
      await expectSweep(now, 1);
      expect(readSessionEntries(storePath)[sessionKey]).toBeUndefined();
    } finally {
      clearRuntimeConfigSnapshot();
    }
  });

  it.each(["paused", "complete"] as const)(
    "prunes an expired continuation with a %s goal wait",
    async (status) => {
      const sessionKey = `agent:main:cron:job1:run:${status}-goal-wait`;
      const waiting = {
        ...continuation(`${status}-goal-wait`),
        goal: activeGoalWait({ status }),
      };
      setRuntimeConfigSnapshot({ agents: { defaults: { experimental: { goalWait: true } } } });
      try {
        await writeEntry(sessionKey, waiting);
        await expectSweep(now, 1);
        expect(readSessionEntries(storePath)[sessionKey]).toBeUndefined();
      } finally {
        clearRuntimeConfigSnapshot();
      }
    },
  );

  it("keeps feature-off retention for an expired goal-wait continuation", async () => {
    const sessionKey = "agent:main:cron:job1:run:goal-wait-off";
    await writeEntry(sessionKey, { ...continuation("goal-wait-off"), goal: activeGoalWait() });
    await expectSweep(now, 1);
    expect(readSessionEntries(storePath)[sessionKey]).toBeUndefined();
  });
});
