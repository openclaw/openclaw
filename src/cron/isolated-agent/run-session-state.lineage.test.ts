import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { loadSessionEntry, replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import type { InternalSessionEntry, SessionEntry } from "../../config/sessions/types.js";
import { applySessionEntryPatch } from "../../plugin-sdk/session-store-runtime.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import {
  adoptCronRunSessionMetadata,
  createCronRunContinuationSession,
  type MutableCronSession,
} from "./run-session-state.js";

it("keeps successive exact-run rows limited to their own provider rollover lineage", async () => {
  const baseSessionKey = "agent:main:cron:job";
  const entry: SessionEntry = { sessionId: "previous-run", updatedAt: 1000 };
  const cronSession: MutableCronSession = {
    storePath: path.join(sessionDirs.make(), "sessions.json"),
    store: {},
    sessionEntry: entry,
    lifecycleRevision: "previous-revision",
    systemSent: true,
    isNewSession: true,
    previousSessionId: undefined,
    resetBoundaryPending: undefined,
    initialSessionEntry: entry,
  };
  const familySizes: Array<number | undefined> = [];
  for (let run = 0; run < 4; run += 1) {
    const sessionId = `run-${run}`;
    adoptCronRunSessionMetadata({
      entry: cronSession.sessionEntry,
      sessionKey: baseSessionKey,
      runMeta: { sessionId },
    });
    cronSession.lifecycleRevision = `revision-${run}`;
    const runSessionKey = `${baseSessionKey}:run:${sessionId}`;
    const continuation = createCronRunContinuationSession({
      cronSession,
      runSessionKey,
    });

    await continuation.initialize();
    let persisted = loadSessionEntry({
      storePath: cronSession.storePath,
      sessionKey: runSessionKey,
    });
    expect(persisted?.usageFamilySessionIds).toBeUndefined();
    expect(persisted?.usageFamilyKey).toBe(baseSessionKey);

    for (const phase of ["sync", "seal"] as const) {
      adoptCronRunSessionMetadata({
        entry: cronSession.sessionEntry,
        sessionKey: baseSessionKey,
        runMeta: { sessionId: `${sessionId}-${phase}` },
      });
      await continuation[phase]();
      persisted = loadSessionEntry({ storePath: cronSession.storePath, sessionKey: runSessionKey });
      expect(persisted?.usageFamilySessionIds).toEqual(
        phase === "sync"
          ? [sessionId, `${sessionId}-sync`]
          : [sessionId, `${sessionId}-sync`, `${sessionId}-seal`],
      );
      expect(persisted?.usageFamilyKey).toBe(baseSessionKey);
    }
    familySizes.push(persisted?.usageFamilySessionIds?.length);
    expect(cronSession.sessionEntry.usageFamilySessionIds).toHaveLength(1 + (run + 1) * 3);
    expect(cronSession.sessionEntry.usageFamilyKey).toBe(baseSessionKey);
  }
  expect(familySizes).toEqual([3, 3, 3, 3]);
});

it("stamps the occurrence's parent only through cron run preparation", async () => {
  const entry: SessionEntry = { sessionId: "base-session", updatedAt: 1000, chatType: "direct" };
  const cronSession: MutableCronSession = {
    storePath: path.join(sessionDirs.make(), "sessions.json"),
    store: {},
    sessionEntry: entry,
    lifecycleRevision: "run-revision",
    systemSent: true,
    isNewSession: true,
    previousSessionId: undefined,
    resetBoundaryPending: undefined,
    initialSessionEntry: entry,
  };
  const runSessionKey = "agent:main:cron:job:run:base-session";
  const parent = {
    sessionKey: "agent:main:dashboard:parent",
    sessionId: "2f1d2a4e-5c6b-4d7e-8f90-1a2b3c4d5e6f",
    lifecycleRevision: "parent-revision",
    senderIsOwner: true,
  };
  const load = (sessionKey = runSessionKey): InternalSessionEntry | undefined =>
    loadSessionEntry({ storePath: cronSession.storePath, sessionKey });
  const continuation = createCronRunContinuationSession({ cronSession, runSessionKey });
  await continuation.initialize();
  expect(load()?.scheduledMemoryParent).toBeUndefined();
  await continuation.recordScheduledMemoryParent(parent);
  expect(load()?.scheduledMemoryParent).toEqual(parent);

  // Plugin session writes can neither forge nor replace the receipt.
  const forged: Partial<SessionEntry> = Object.assign(
    { label: "forged" },
    { scheduledMemoryParent: { ...parent, sessionId: "x" } },
  );
  for (const sessionKey of [runSessionKey, "agent:main:dashboard:forged"]) {
    await applySessionEntryPatch({
      storePath: cronSession.storePath,
      sessionKey,
      patch: forged,
      fallbackEntry: { sessionId: "forged-session", updatedAt: 1 },
    });
  }
  expect(load()).toMatchObject({ label: "forged", scheduledMemoryParent: parent });
  expect(load("agent:main:dashboard:forged")).toMatchObject({ label: "forged" });
  expect(load("agent:main:dashboard:forged")?.scheduledMemoryParent).toBeUndefined();

  // A retried attempt whose occurrence has no parent clears the earlier receipt.
  await continuation.recordScheduledMemoryParent(undefined);
  expect(load()?.scheduledMemoryParent).toBeUndefined();
  await continuation.recordScheduledMemoryParent(parent);
  await continuation.seal();
  expect(load()?.scheduledMemoryParent).toEqual(parent);
});

function staleGoalBaseFixture() {
  const staleBaseGoal: SessionEntry["goal"] = {
    schemaVersion: 1,
    id: "base-goal",
    objective: "stale base objective",
    status: "complete",
    createdAt: 1,
    updatedAt: 1,
    tokenStart: 0,
    tokenStartFresh: true,
    tokensUsed: 0,
    continuationTurns: 0,
  };
  const entry: SessionEntry = {
    sessionId: "base-session",
    updatedAt: 1000,
    goal: staleBaseGoal,
  };
  const cronSession: MutableCronSession = {
    storePath: path.join(sessionDirs.make(), "sessions.json"),
    store: {},
    sessionEntry: entry,
    lifecycleRevision: "run-revision",
    systemSent: true,
    isNewSession: true,
    previousSessionId: undefined,
    resetBoundaryPending: undefined,
    initialSessionEntry: entry,
  };
  return { cronSession, runSessionKey: "agent:main:cron:job:run:base-session" };
}

const exactRunGoal: NonNullable<SessionEntry["goal"]> = {
  schemaVersion: 1,
  id: "exact-goal",
  objective: "advance the exact run",
  status: "active",
  createdAt: 2,
  updatedAt: 2,
  tokenStart: 0,
  tokenStartFresh: true,
  tokensUsed: 0,
  continuationTurns: 0,
  waitCount: 1,
  totalWaitMs: 60_000,
  wait: {
    untilMs: 120_000,
    reason: "wait for the deploy",
    kind: "duration",
    setAtMs: 2,
    waitCount: 1,
    totalWaitMs: 60_000,
  },
};

it("does not copy the stable cron row's goal into a new exact run continuation", async () => {
  const { cronSession, runSessionKey } = staleGoalBaseFixture();
  const continuation = createCronRunContinuationSession({ cronSession, runSessionKey });
  await continuation.initialize();
  expect(
    loadSessionEntry({ storePath: cronSession.storePath, sessionKey: runSessionKey })?.goal,
  ).toBeUndefined();
});

it("keeps the exact run's own goal across sync and seal despite a stale base goal", async () => {
  const { cronSession, runSessionKey } = staleGoalBaseFixture();
  const continuation = createCronRunContinuationSession({ cronSession, runSessionKey });
  await continuation.initialize();
  const exact = loadSessionEntry({ storePath: cronSession.storePath, sessionKey: runSessionKey })!;
  await replaceSessionEntry(
    { storePath: cronSession.storePath, sessionKey: runSessionKey },
    { ...exact, goal: exactRunGoal },
  );

  await continuation.sync();
  expect(
    loadSessionEntry({ storePath: cronSession.storePath, sessionKey: runSessionKey })?.goal,
  ).toEqual(exactRunGoal);
  await continuation.seal({ basePersisted: true });
  expect(
    loadSessionEntry({ storePath: cronSession.storePath, sessionKey: runSessionKey })?.goal,
  ).toEqual(exactRunGoal);
});

const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-cron-lineage-");
