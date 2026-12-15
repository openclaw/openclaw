import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const spawnSubagentDirectMock = vi.fn();
const loggerRecords: Array<{ level: string; message: string }> = [];
// The first chain-cost write for a session can be held until the test opens the gate.
const sessionGates = vi.hoisted(() => ({
  holdNextCostWriteFor: undefined as string | undefined,
  opened: undefined as Promise<void> | undefined,
  reached: undefined as (() => void) | undefined,
  failNextFoldClaimFor: undefined as string | undefined,
  failNextListFoldCohorts: false,
  failNextAnnotateFoldFor: undefined as string | undefined,
  failNextReleaseFold: false,
  failNextReadFor: undefined as string | undefined,
  failNextCostWriteFor: undefined as string | undefined,
  onNextPersistFor: undefined as string | undefined,
  onNextPersist: undefined as (() => Promise<void>) | undefined,
}));

// mock-isolation: Spawn requests are recorded without starting real subagent runs.
vi.mock("../../agents/subagents/spawn/subagent-spawn.js", () => ({
  spawnSubagentDirect: (...args: unknown[]) => spawnSubagentDirectMock(...args),
}));

vi.mock("../../agents/subagents/registry/subagent-registry.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../agents/subagents/registry/subagent-registry.js")
  >()),
  prepareSubagentRunsByRunIds: async () => ({
    consume: <T>(consume: (runs: ReadonlyMap<string, unknown>) => T) => ({
      ready: true as const,
      value: consume(new Map()),
    }),
  }),
}));

// mock-isolation: System events are captured instead of entering the process-wide event queue.
vi.mock("../../infra/system-events.js", () => ({
  enqueueSystemEventRaw: vi.fn(),
}));

vi.mock("../../config/sessions/session-accessor.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../config/sessions/session-accessor.js")>();
  return {
    ...actual,
    loadSessionEntry: (...args: Parameters<typeof actual.loadSessionEntry>) => {
      if (args[0].sessionKey === sessionGates.failNextReadFor) {
        sessionGates.failNextReadFor = undefined;
        throw new Error("injected-entry-read-failure");
      }
      return actual.loadSessionEntry(...args);
    },
    updateSessionEntry: async (...args: Parameters<typeof actual.updateSessionEntry>) => {
      const [scope, update] = args;
      if (scope.sessionKey === sessionGates.onNextPersistFor && sessionGates.onNextPersist) {
        const hook = sessionGates.onNextPersist;
        sessionGates.onNextPersistFor = undefined;
        sessionGates.onNextPersist = undefined;
        await hook();
      }
      if (scope.sessionKey === sessionGates.failNextCostWriteFor) {
        sessionGates.failNextCostWriteFor = undefined;
        throw new Error("injected-lost-cost-write-answer");
      }
      const opened = sessionGates.opened;
      if (scope.sessionKey === sessionGates.holdNextCostWriteFor && opened) {
        const current =
          actual.loadSessionEntry({
            hydrateSkillPromptRefs: false,
            readConsistency: "latest",
            sessionKey: scope.sessionKey,
            storePath: scope.storePath,
          }) ?? ({} as Awaited<ReturnType<typeof actual.updateSessionEntry>> & {});
        const preview = await update(current);
        if (preview && "continuationChainFoldReceipts" in preview) {
          sessionGates.holdNextCostWriteFor = undefined;
          sessionGates.reached?.();
          await opened;
        }
      }
      return await actual.updateSessionEntry(...args);
    },
  };
});

vi.mock("./custody/custody-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./custody/custody-store.js")>();
  return {
    ...actual,
    annotateContinuationFoldCohort: async (
      ...args: Parameters<typeof actual.annotateContinuationFoldCohort>
    ) => {
      if (args[0].ownerSessionKey === sessionGates.failNextAnnotateFoldFor) {
        sessionGates.failNextAnnotateFoldFor = undefined;
        throw new Error("injected-fold-annotate-failure");
      }
      return await actual.annotateContinuationFoldCohort(...args);
    },
    listContinuationFoldCohorts: async (
      ...args: Parameters<typeof actual.listContinuationFoldCohorts>
    ) => {
      if (sessionGates.failNextListFoldCohorts) {
        sessionGates.failNextListFoldCohorts = false;
        throw new Error("injected-fold-list-failure");
      }
      return await actual.listContinuationFoldCohorts(...args);
    },
    claimContinuationFoldPayment: async (
      ...args: Parameters<typeof actual.claimContinuationFoldPayment>
    ) => {
      if (args[0].ownerSessionKey === sessionGates.failNextFoldClaimFor) {
        sessionGates.failNextFoldClaimFor = undefined;
        throw new Error("injected-fold-claim-failure");
      }
      return await actual.claimContinuationFoldPayment(...args);
    },
    releaseContinuationFoldPayment: async (
      ...args: Parameters<typeof actual.releaseContinuationFoldPayment>
    ) => {
      if (sessionGates.failNextReleaseFold) {
        sessionGates.failNextReleaseFold = false;
        throw new Error("injected-fold-release-failure");
      }
      return await actual.releaseContinuationFoldPayment(...args);
    },
  };
});

vi.mock("../../logging/subsystem.js", async (importOriginal) => {
  const record =
    (level: string) =>
    (message: string): void => {
      loggerRecords.push({ level, message });
    };
  const logger = {
    subsystem: "test",
    isEnabled: () => true,
    trace: record("trace"),
    debug: record("debug"),
    info: record("info"),
    warn: record("warn"),
    error: record("error"),
    fatal: record("fatal"),
    raw: record("raw"),
    child: () => logger,
  };
  return {
    ...(await importOriginal<typeof import("../../logging/subsystem.js")>()),
    createSubsystemLogger: () => logger,
  };
});

import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/config.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import {
  loadSessionEntry,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { resetContinuationTracer } from "../../infra/continuation-tracer.js";
import { resetGatewayWorkAdmission } from "../../process/gateway-work-admission.js";
import { closeOpenClawStateDatabaseAsync } from "../../state/openclaw-state-db.js";
import { maintainContinuationCustody } from "./custody-boot.js";
import { resetContinuationCustodyProjection } from "./custody/custody-projection.js";
import {
  claimContinuationFoldPayment,
  hydrateContinuationCustody,
  listContinuationFoldCohorts,
  resolveContinuationCustodyDatabasePath,
  settleContinuationFoldPayment,
} from "./custody/custody-store.js";
import {
  custodyStateForTest,
  readCustodyRecordForTest,
  useContinuationCustodyTestState,
} from "./custody/custody.test-support.js";
import { recoverPendingContinuationDelegates } from "./delegate-dispatch-recovery.js";
import { dispatchToolDelegates, resetDelegateDispatchHedgesForTests } from "./delegate-dispatch.js";
import { continuationConfig } from "./delegate-dispatch.test-support.js";
import {
  CONTINUATION_CHAIN_FOLD_RECEIPT_LIMIT,
  continuationFoldReceiptId,
  payContinuationFoldCohorts,
} from "./delegate-fold-payment.js";
import {
  annotateQueuedDelegatesChainTokensFold,
  enqueuePendingDelegate,
  resetDelegateStoreForTests,
} from "./delegate-store.js";
import { resetContinuationStateForTests } from "./state.js";

useContinuationCustodyTestState();

const BASE_TOKENS = 1_000;
const COHORT = "continuation-fold-paid-once";

function chargeScope(sessionKey: string) {
  return { sessionKey, storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }) };
}

async function seedEntryReceipts(
  sessionKey: string,
  cohorts: readonly { cohortId: string; amount: number }[],
): Promise<void> {
  const current = expectDefined(entry(sessionKey), `seedEntryReceipts(${sessionKey})`);
  const existing = current.continuationChainFoldReceipts ?? [];
  const added = cohorts.map((cohort) =>
    continuationFoldReceiptId({
      cohortId: cohort.cohortId,
      sessionId: current.sessionId,
      chainId: current.continuationChainId,
      ...(current.lifecycleRevision ? { lifecycleRevision: current.lifecycleRevision } : {}),
      amount: cohort.amount,
    }),
  );
  const delta = cohorts.reduce((sum, cohort) => sum + cohort.amount, 0);
  await upsertSessionEntryCore(
    { ...chargeScope(sessionKey), agentId: "main" },
    {
      continuationChainTokens: (current.continuationChainTokens ?? 0) + delta,
      continuationChainFoldReceipts: [...existing, ...added],
    },
  );
}

async function chargeContinuationChainFold(
  scope: { sessionKey: string; storePath: string; agentId?: string },
  cohorts: readonly { cohortId: string; amount: number }[],
): Promise<{ freshCohortIds: readonly string[] }> {
  const { annotateContinuationFoldCohort } = await import("./custody/custody-store.js");
  const current = entry(scope.sessionKey);
  const now = Date.now();
  for (const cohort of cohorts) {
    await annotateContinuationFoldCohort({
      ownerSessionKey: scope.sessionKey,
      cohortId: cohort.cohortId,
      amount: cohort.amount,
      records: [],
      ...(current?.sessionId ? { targetSessionId: current.sessionId } : {}),
      ...(current?.continuationChainId ? { targetChainId: current.continuationChainId } : {}),
      ...(current?.lifecycleRevision ? { targetLifecycleRevision: current.lifecycleRevision } : {}),
      now,
    });
  }
  const payment = await payContinuationFoldCohorts({
    scope,
    cohortIds: cohorts.map((c) => c.cohortId),
  });
  return {
    freshCohortIds: payment.addedTokens > 0 ? payment.charged.map((c) => c.cohortId) : [],
  };
}

async function seedChild(
  sessionKey: string,
  options?: { withLifecycleRevision?: boolean },
): Promise<void> {
  await upsertSessionEntryCore(
    { ...chargeScope(sessionKey), agentId: "main" },
    {
      ...(options?.withLifecycleRevision ? { lifecycleRevision: `rev-${sessionKey}` } : {}),
      continuationChainId: `chain-${sessionKey}`,
      continuationChainCount: 1,
      continuationChainStartedAt: 1_700_000_000_000,
      continuationChainTokens: BASE_TOKENS,
    },
  );
}

function entry(sessionKey: string) {
  return loadSessionEntry({
    hydrateSkillPromptRefs: false,
    readConsistency: "latest",
    ...chargeScope(sessionKey),
  });
}

function receipt(sessionKey: string, cohortId: string, amount: number) {
  const current = expectDefined(entry(sessionKey), "child entry for receipt");
  return continuationFoldReceiptId({
    cohortId,
    sessionId: current.sessionId,
    chainId: current.continuationChainId,
    amount,
  });
}

async function queuedWithCohort(sessionKey: string, task = "A", amount = 500) {
  const row = await enqueuePendingDelegate(sessionKey, { task, originRunId: `run-${task}` });
  await annotateQueuedDelegatesChainTokensFold(
    sessionKey,
    amount,
    { queuedCreatedAtOrBefore: 0, queuedOriginRunIds: [`run-${task}`] },
    COHORT,
  );
  return row;
}

/** A payer that recorded its intent and then died, from another process. */
async function deadPayerIntent(sessionKey: string, recordIds: string[]) {
  const current = expectDefined(entry(sessionKey), "child entry");
  const { claimed } = await claimContinuationFoldPayment({
    ownerSessionKey: sessionKey,
    recordIds,
    cohortIds: [],
    excludeCohortIds: [],
    payer: "payer-of-a-dead-process",
    targetSessionId: current.sessionId,
    ...(current.continuationChainId ? { targetChainId: current.continuationChainId } : {}),
    now: Date.now(),
  });
  return claimed;
}

async function restart(): Promise<void> {
  resetDelegateDispatchHedgesForTests();
  vi.setSystemTime(Date.now() + 1);
  const now = Date.now();
  await recoverPendingContinuationDelegates({
    queuedCreatedAtOrBefore: now,
    includeRunningUpdatedAtOrBefore: now,
  });
}

async function cohortStates() {
  return (await listContinuationFoldCohorts({ states: ["unpaid", "paying", "held", "paid"] })).map(
    (cohort) => [cohort.cohortId, cohort.state] as const,
  );
}

function warnings(tag: string) {
  return loggerRecords.filter(({ level, message }) => level === "warn" && message.includes(tag));
}

beforeEach(() => {
  loggerRecords.length = 0;
  sessionGates.holdNextCostWriteFor = undefined;
  sessionGates.opened = undefined;
  sessionGates.reached = undefined;
  sessionGates.failNextFoldClaimFor = undefined;
  sessionGates.failNextListFoldCohorts = false;
  sessionGates.failNextAnnotateFoldFor = undefined;
  sessionGates.failNextReleaseFold = false;
  sessionGates.failNextReadFor = undefined;
  sessionGates.failNextCostWriteFor = undefined;
  sessionGates.onNextPersistFor = undefined;
  sessionGates.onNextPersist = undefined;
  spawnSubagentDirectMock.mockReset().mockResolvedValue({ status: "accepted" });
  resetGatewayWorkAdmission();
  vi.useFakeTimers({ toFake: ["Date"] });
  setRuntimeConfigSnapshot({
    agents: {
      defaults: {
        continuation: { enabled: true, maxChainLength: 10, maxDelegatesPerTurn: 5 },
      },
    },
  });
});

afterEach(() => {
  resetDelegateDispatchHedgesForTests();
  resetDelegateStoreForTests();
  resetContinuationStateForTests();
  resetContinuationTracer();
  clearRuntimeConfigSnapshot();
  resetGatewayWorkAdmission();
  vi.useRealTimers();
});

describe("fold payment across the state and agent databases", () => {
  it.for(["intent", "agent commit", "cleanup"] as const)(
    "a payer that dies after its %s is decided once at restart",
    async (boundary) => {
      const sessionKey = "agent:main:subagent:fold-boundary";
      await seedChild(sessionKey);
      const row = await queuedWithCohort(sessionKey);
      const [cohort] = await deadPayerIntent(sessionKey, [row.recordId]);
      expect(cohort).toMatchObject({ cohortId: COHORT, state: "paying" });
      if (boundary !== "intent") {
        await seedEntryReceipts(sessionKey, [expectDefined(cohort, "cohort")]);
      }
      if (boundary === "cleanup") {
        await settleContinuationFoldPayment({ cohortIds: [COHORT], now: Date.now() });
      }

      await restart();

      expect(spawnSubagentDirectMock).toHaveBeenCalledTimes(1);
      expect(entry(sessionKey)).toMatchObject({
        continuationChainTokens: BASE_TOKENS + 500,
        continuationChainFoldReceipts: [receipt(sessionKey, COHORT, 500)],
      });
      // Settled event cohort stays as a durable `paid` witness until retention pruning.
      expect(await cohortStates()).toEqual([[COHORT, "paid"]]);
    },
  );

  it("does not take an unrelated cost reaching the target for this cohort's payment", async () => {
    const sessionKey = "agent:main:subagent:fold-unrelated-cost";
    await seedChild(sessionKey);
    const row = await queuedWithCohort(sessionKey);
    await deadPayerIntent(sessionKey, [row.recordId]);
    // Another completion's cost lands first and lifts the tokens past this payment's target.
    await seedEntryReceipts(sessionKey, [
      { cohortId: "continuation-fold-unrelated", amount: 10_000 },
    ]);

    await restart();

    expect(entry(sessionKey)).toMatchObject({
      continuationChainTokens: BASE_TOKENS + 10_000 + 500,
      continuationChainFoldReceipts: [
        receipt(sessionKey, "continuation-fold-unrelated", 10_000),
        receipt(sessionKey, COHORT, 500),
      ],
    });
  });

  it("charges a provably unapplied payment on top of a newer chain-state write", async () => {
    const sessionKey = "agent:main:subagent:fold-newer-write";
    await seedChild(sessionKey);
    const row = await queuedWithCohort(sessionKey);
    await deadPayerIntent(sessionKey, [row.recordId]);
    await upsertSessionEntryCore(
      { ...chargeScope(sessionKey), agentId: "main" },
      { continuationChainCount: 4, continuationChainTokens: 7_000 },
    );

    await restart();

    expect(entry(sessionKey)).toMatchObject({
      continuationChainTokens: 7_500,
      continuationChainFoldReceipts: [receipt(sessionKey, COHORT, 500)],
    });
  });

  it("charges a replayed payment once", async () => {
    const sessionKey = "agent:main:subagent:fold-replayed-charge";
    await seedChild(sessionKey);
    const cohort = { cohortId: COHORT, amount: 500 };

    const first = await chargeContinuationChainFold(chargeScope(sessionKey), [cohort]);
    const replay = await payContinuationFoldCohorts({
      scope: chargeScope(sessionKey),
      cohortIds: [COHORT],
    });

    expect(first.freshCohortIds).toEqual([COHORT]);
    expect(replay.addedTokens).toBe(0);
    expect(entry(sessionKey)).toMatchObject({
      continuationChainTokens: BASE_TOKENS + 500,
      continuationChainFoldReceipts: [receipt(sessionKey, COHORT, 500)],
    });
  });

  it("applies a cohort once when two dispatches claim different copies of it", async () => {
    const sessionKey = "agent:main:subagent:fold-competing";
    await seedChild(sessionKey);
    await enqueuePendingDelegate(sessionKey, { task: "A", originRunId: "run-a" });
    await enqueuePendingDelegate(sessionKey, { task: "B", originRunId: "run-b" });
    await annotateQueuedDelegatesChainTokensFold(sessionKey, 500, {}, COHORT);
    // The first payer stalls between its intent and its charge; the other claimant runs whole.
    let open!: () => void;
    sessionGates.opened = new Promise((resolve) => {
      open = resolve;
    });
    const reached = new Promise<void>((resolve) => {
      sessionGates.reached = resolve;
    });
    sessionGates.holdNextCostWriteFor = sessionKey;
    const dispatch = (runId: string) =>
      dispatchToolDelegates({
        sessionKey,
        chainState: {
          currentChainCount: 1,
          chainStartedAt: 1_700_000_000_000,
          accumulatedChainTokens: BASE_TOKENS,
        },
        ctx: { sessionKey },
        maxChainLength: 10,
        config: continuationConfig(),
        applyDelegateChainTokensFold: true,
        chainTokensFoldScope: chargeScope(sessionKey),
        queuedCreatedAtOrBefore: 0,
        queuedOriginRunIds: [runId],
      });

    const first = dispatch("run-a");
    await reached;
    const second = await dispatch("run-b");
    open();
    const firstResult = await first;

    expect(firstResult).toMatchObject({ dispatched: 1, appliedChainTokensFold: 500 });
    expect(second).toMatchObject({ dispatched: 1 });
    expect(second.appliedChainTokensFold).toBeUndefined();
    expect(entry(sessionKey)).toMatchObject({
      continuationChainTokens: BASE_TOKENS + 500,
      continuationChainFoldReceipts: [receipt(sessionKey, COHORT, 500)],
    });
  });

  it("holds a payment visibly when the session it targeted was replaced", async () => {
    const sessionKey = "agent:main:subagent:fold-replaced-session";
    await seedChild(sessionKey);
    const row = await queuedWithCohort(sessionKey);
    await deadPayerIntent(sessionKey, [row.recordId]);
    await upsertSessionEntryCore(
      { ...chargeScope(sessionKey), agentId: "main" },
      {
        sessionId: "a-replacement-session",
        continuationChainId: "chain-replacement",
        continuationChainCount: 1,
        continuationChainStartedAt: 1_700_000_000_000,
        continuationChainTokens: BASE_TOKENS,
      },
    );

    await restart();

    expect(entry(sessionKey)?.continuationChainTokens).toBe(BASE_TOKENS);
    expect(await cohortStates()).toEqual([[COHORT, "held"]]);
    expect(warnings("[continuation:fold-cohort-held]")).toHaveLength(1);
    expect(spawnSubagentDirectMock).toHaveBeenCalledTimes(1);
  });

  it("holds a payment when a full receipt list can no longer show it", async () => {
    const sessionKey = "agent:main:subagent:fold-full-receipts";
    await seedChild(sessionKey);
    const row = await queuedWithCohort(sessionKey);
    await deadPayerIntent(sessionKey, [row.recordId]);
    await seedEntryReceipts(
      sessionKey,
      Array.from({ length: CONTINUATION_CHAIN_FOLD_RECEIPT_LIMIT }, (_, index) => ({
        cohortId: `continuation-fold-filler-${index}`,
        amount: 1,
      })),
    );

    await restart();

    expect(entry(sessionKey)?.continuationChainTokens).toBe(
      BASE_TOKENS + CONTINUATION_CHAIN_FOLD_RECEIPT_LIMIT,
    );
    expect(entry(sessionKey)?.continuationChainFoldReceipts).toHaveLength(
      CONTINUATION_CHAIN_FOLD_RECEIPT_LIMIT,
    );
    expect(await cohortStates()).toEqual([[COHORT, "held"]]);
  });

  it.for([500, 0])(
    "treats a row an older build rewrote (fold now %i) as no longer carrying its cohort",
    async (oldBuildFold) => {
      const sessionKey = "agent:main:subagent:fold-rollback";
      await seedChild(sessionKey, { withLifecycleRevision: true });
      const row = await queuedWithCohort(sessionKey);
      const bound = expectDefined(await readCustodyRecordForTest(row.recordId), "bound row");
      // An older build rewrites the row as it always did: state and revision, never the
      // membership it cannot see. The same amount is a new deficit, not this cohort.
      const databasePath = resolveContinuationCustodyDatabasePath();
      resetContinuationCustodyProjection();
      await closeOpenClawStateDatabaseAsync();
      fs.rmSync(`${databasePath}.seal`, { force: true });
      const db = new DatabaseSync(databasePath);
      try {
        const { chainTokensFold: _fold, ...state } = custodyStateForTest(bound);
        db.prepare(
          "UPDATE continuation_records SET state_json = ?, revision = revision + 1 WHERE record_id = ?",
        ).run(
          JSON.stringify(oldBuildFold > 0 ? { ...state, chainTokensFold: oldBuildFold } : state),
          row.recordId,
        );
      } finally {
        db.close();
      }
      await hydrateContinuationCustody();

      await restart();
      await maintainContinuationCustody({ aliveSince: Date.now() + 1 });

      // A15/A17/A18 (994454c292/7552c17dad/e8b069c66b): an older build's bare scalar
      // (oldBuildFold > 0 without chainTokensFoldOrigin) is held instead of paid/dispatched.
      expect(spawnSubagentDirectMock).toHaveBeenCalledTimes(oldBuildFold > 0 ? 0 : 1);
      expect(entry(sessionKey)?.continuationChainTokens).toBe(BASE_TOKENS);
      // Stale unpaid event cohort is visibly HELD, never silently pruned unpaid.
      expect(await cohortStates()).toContainEqual([COHORT, "held"]);
      expect(warnings("[continuation:fold-cohort-dropped]")).toHaveLength(0);
      expect(warnings("[continuation:fold-cohort-held]").length).toBeGreaterThanOrEqual(1);
      if (oldBuildFold === 0) {
        expect(warnings("[continuation:fold-unidentified]")).toHaveLength(0);
      } else {
        const heldScalars = (await listContinuationFoldCohorts({ states: ["held"] })).filter(
          (cohort) =>
            cohort.ownerSessionKey === sessionKey &&
            cohort.amount === oldBuildFold &&
            cohort.payer === "requester-incarnation-unproven",
        );
        expect(heldScalars).toHaveLength(1);
      }
    },
  );

  it("prunes ended carriers past retention with their memberships and the paid cohort", async () => {
    const sessionKey = "agent:main:subagent:fold-retention";
    await seedChild(sessionKey, { withLifecycleRevision: true });
    const row = await queuedWithCohort(sessionKey);
    const later = await enqueuePendingDelegate(sessionKey, {
      task: "B",
      delayMs: 60_000,
      originRunId: "run-B",
    });
    await annotateQueuedDelegatesChainTokensFold(
      sessionKey,
      77,
      { queuedCreatedAtOrBefore: 0, queuedOriginRunIds: ["run-B"] },
      "continuation-fold-still-owed",
    );
    await restart();
    expect(await cohortStates()).toEqual([
      [COHORT, "paid"],
      ["continuation-fold-still-owed", "unpaid"],
    ]);

    vi.setSystemTime(Date.now() + 8 * 24 * 60 * 60 * 1000);
    await maintainContinuationCustody({ aliveSince: Date.now() });

    expect(await readCustodyRecordForTest(row.recordId)).toBeUndefined();
    expect(await readCustodyRecordForTest(later.recordId)).toMatchObject({ status: "queued" });
    expect(await cohortStates()).toEqual([["continuation-fold-still-owed", "unpaid"]]);
    expect(warnings("[continuation:fold-cohort-dropped]")).toHaveLength(0);
  });

  it("keeps a fold no annotation named when a new annotation lands on its row", async () => {
    const sessionKey = "agent:main:subagent:fold-adopt";
    await seedChild(sessionKey, { withLifecycleRevision: true });
    await enqueuePendingDelegate(sessionKey, {
      task: "A",
      originRunId: "run-A",
      chainTokensFold: 300,
    });
    await annotateQueuedDelegatesChainTokensFold(
      sessionKey,
      500,
      { queuedCreatedAtOrBefore: 0, queuedOriginRunIds: ["run-A"] },
      COHORT,
    );

    await restart();

    // A15/A17/A18 (994454c292/7552c17dad/e8b069c66b): the named cohort (500) is paid while
    // the unnamed bare scalar (300, lacking chainTokensFoldOrigin) is held instead of paid.
    expect(entry(sessionKey)?.continuationChainTokens).toBe(BASE_TOKENS + 500);
    const heldCohorts = (
      await listContinuationFoldCohorts({
        states: ["held"],
      })
    ).filter((cohort) => cohort.ownerSessionKey === sessionKey);
    expect(heldCohorts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          amount: 300,
          state: "held",
          payer: "requester-incarnation-unproven",
        }),
      ]),
    );
  });

  // --- r5b4 separate controls (replacement, eviction, restart, budget/exception) ---

  it("refuses to charge a replacement session or chain created between intent and patch, and holds the cohort", async () => {
    const sessionKey = "agent:main:subagent:fold-live-replacement";
    await upsertSessionEntryCore(
      { ...chargeScope(sessionKey), agentId: "main" },
      {
        sessionId: "session-old",
        continuationChainId: "chain-old",
        continuationChainCount: 1,
        continuationChainStartedAt: 1_700_000_000_000,
        continuationChainTokens: BASE_TOKENS,
      },
    );
    await queuedWithCohort(sessionKey);

    let open!: () => void;
    sessionGates.opened = new Promise((resolve) => {
      open = resolve;
    });
    const reached = new Promise<void>((resolve) => {
      sessionGates.reached = resolve;
    });
    sessionGates.holdNextCostWriteFor = sessionKey;

    const liveDispatch = dispatchToolDelegates({
      sessionKey,
      chainState: {
        currentChainCount: 1,
        chainStartedAt: 1_700_000_000_000,
        accumulatedChainTokens: BASE_TOKENS,
        chainId: "chain-old",
      },
      ctx: { sessionKey },
      maxChainLength: 10,
      config: continuationConfig(),
      applyDelegateChainTokensFold: true,
      chainTokensFoldScope: chargeScope(sessionKey),
    });

    await reached;
    // Replace the session and chain at the exact same key between intent and agent commit.
    await upsertSessionEntryCore(
      { ...chargeScope(sessionKey), agentId: "main" },
      {
        sessionId: "session-new",
        continuationChainId: "chain-new",
        continuationChainCount: 0,
        continuationChainStartedAt: 1_700_000_999_000,
        continuationChainTokens: 200,
      },
    );
    open();
    await liveDispatch;

    expect(entry(sessionKey)?.sessionId).toBe("session-new");
    expect(entry(sessionKey)?.continuationChainTokens).toBe(200);
    expect(entry(sessionKey)?.continuationChainFoldReceipts ?? []).toEqual([]);
    expect(await cohortStates()).toEqual([[COHORT, "held"]]);
    expect(warnings("[continuation:fold-cohort-held]")).toHaveLength(1);
  });

  it("refuses to charge a same-session replacement chain between intent and patch, and holds a missing entry", async () => {
    const sessionKey = "agent:main:subagent:fold-chain-replacement";
    await upsertSessionEntryCore(
      { ...chargeScope(sessionKey), agentId: "main" },
      {
        sessionId: "session-same",
        continuationChainId: "chain-1",
        continuationChainCount: 1,
        continuationChainStartedAt: 1_700_000_000_000,
        continuationChainTokens: BASE_TOKENS,
      },
    );
    await queuedWithCohort(sessionKey);

    let open!: () => void;
    sessionGates.opened = new Promise((resolve) => {
      open = resolve;
    });
    const reached = new Promise<void>((resolve) => {
      sessionGates.reached = resolve;
    });
    sessionGates.holdNextCostWriteFor = sessionKey;

    const liveDispatch = dispatchToolDelegates({
      sessionKey,
      chainState: {
        currentChainCount: 1,
        chainStartedAt: 1_700_000_000_000,
        accumulatedChainTokens: BASE_TOKENS,
        chainId: "chain-1",
      },
      ctx: { sessionKey },
      maxChainLength: 10,
      config: continuationConfig(),
      applyDelegateChainTokensFold: true,
      chainTokensFoldScope: chargeScope(sessionKey),
    });

    await reached;
    await upsertSessionEntryCore(
      { ...chargeScope(sessionKey), agentId: "main" },
      {
        sessionId: "session-same",
        continuationChainId: "chain-2",
        continuationChainCount: 0,
        continuationChainStartedAt: 1_700_000_999_000,
        continuationChainTokens: 150,
      },
    );
    open();
    await liveDispatch;

    expect(entry(sessionKey)?.continuationChainTokens).toBe(150);
    expect(entry(sessionKey)?.continuationChainFoldReceipts ?? []).toEqual([]);
    expect(await cohortStates()).toEqual([[COHORT, "held"]]);

    // Missing entry at reconciliation must also hold, never silently release as not-applied.
    const missingKey = "agent:main:subagent:fold-missing-entry";
    const missingRow = await enqueuePendingDelegate(missingKey, {
      task: "M",
      originRunId: "run-M",
    });
    const missingCohort = "continuation-fold-missing-target";
    await annotateQueuedDelegatesChainTokensFold(
      missingKey,
      300,
      { queuedCreatedAtOrBefore: 0, queuedOriginRunIds: ["run-M"] },
      missingCohort,
    );
    await claimContinuationFoldPayment({
      ownerSessionKey: missingKey,
      recordIds: [missingRow.recordId],
      cohortIds: [],
      excludeCohortIds: [],
      payer: "payer-of-a-dead-process",
      targetSessionId: "session-gone",
      now: Date.now(),
    });
    await restart();
    expect(await cohortStates()).toContainEqual([missingCohort, "held"]);
  });

  it("never charges a replayed event again after its shared row is pruned and 64+ later events run on the same entry", async () => {
    const sessionKey = "agent:main:subagent:fold-replay-after-eviction";
    await upsertSessionEntryCore(
      { ...chargeScope(sessionKey), agentId: "main" },
      {
        sessionId: "session-evict",
        lifecycleRevision: "rev-evict",
        continuationChainId: "chain-evict",
        continuationChainCount: 1,
        continuationChainStartedAt: 1_700_000_000_000,
        continuationChainTokens: BASE_TOKENS,
      },
    );
    await queuedWithCohort(sessionKey, "A", 500);
    await restart();
    expect(entry(sessionKey)?.continuationChainTokens).toBe(BASE_TOKENS + 500);

    // Prune the settled shared-state cohort row so only the agent DB can remember A.
    vi.setSystemTime(Date.now() + 8 * 24 * 60 * 60 * 1000);
    await maintainContinuationCustody({ aliveSince: Date.now() });
    expect(await cohortStates()).toEqual([]);

    // Pay 64+ later events on the same entry: 63 fit (with A = 64), the rest are refused.
    let acceptedLater = 0;
    let refusedLater = 0;
    for (let index = 0; index < CONTINUATION_CHAIN_FOLD_RECEIPT_LIMIT + 2; index += 1) {
      const res = await chargeContinuationChainFold(chargeScope(sessionKey), [
        { cohortId: `continuation-fold-later-${index}`, amount: 1 },
      ]);
      if (res.freshCohortIds.length === 1) {
        acceptedLater += 1;
      } else {
        refusedLater += 1;
      }
    }
    expect(acceptedLater).toBe(CONTINUATION_CHAIN_FOLD_RECEIPT_LIMIT - 1);
    expect(refusedLater).toBe(3);
    const tokensBeforeReplay = expectDefined(
      entry(sessionKey),
      "entry before replay",
    ).continuationChainTokens;

    // Replay A directly (as completion accounting does) and via fold annotation + recovery.
    const directReplay = await chargeContinuationChainFold(chargeScope(sessionKey), [
      { cohortId: COHORT, amount: 500 },
    ]);
    expect(directReplay.freshCohortIds).toEqual([]);
    expect(entry(sessionKey)?.continuationChainTokens).toBe(tokensBeforeReplay);

    await enqueuePendingDelegate(sessionKey, { task: "A-replay", originRunId: "run-A-replay" });
    await annotateQueuedDelegatesChainTokensFold(
      sessionKey,
      500,
      { queuedCreatedAtOrBefore: 0, queuedOriginRunIds: ["run-A-replay"] },
      COHORT,
    );
    await restart();
    expect(entry(sessionKey)?.continuationChainTokens).toBe(tokensBeforeReplay);

    // Even if 64 other receipts already fill the window (A absent from BOTH stores), replay never charges.
    const evictedKey = "agent:main:subagent:fold-replay-absent-both";
    await seedChild(evictedKey);
    await chargeContinuationChainFold(
      chargeScope(evictedKey),
      Array.from({ length: CONTINUATION_CHAIN_FOLD_RECEIPT_LIMIT }, (_, index) => ({
        cohortId: `continuation-fold-other-${index}`,
        amount: 1,
      })),
    );
    const fullTokens = expectDefined(
      entry(evictedKey),
      "full-window entry",
    ).continuationChainTokens;
    const refusedDirect = await chargeContinuationChainFold(chargeScope(evictedKey), [
      { cohortId: COHORT, amount: 500 },
    ]);
    expect(refusedDirect.freshCohortIds).toEqual([]);
    expect(entry(evictedKey)?.continuationChainTokens).toBe(fullTokens);
  });

  it("pays an unpaid event cohort exactly once across restart when annotation had no live member", async () => {
    const sessionKey = "agent:main:subagent:fold-unpaid-restart";
    await seedChild(sessionKey);
    // Process stops right after annotating with 0 queued delegates, before the drain claims it.
    await annotateQueuedDelegatesChainTokensFold(sessionKey, 500, {}, COHORT);
    expect(await cohortStates()).toEqual([[COHORT, "unpaid"]]);

    await restart();
    await maintainContinuationCustody({ aliveSince: Date.now() + 1 });

    expect(entry(sessionKey)?.continuationChainTokens).toBe(BASE_TOKENS + 500);
    expect(warnings("[continuation:fold-cohort-dropped]")).toHaveLength(0);

    // A second restart must not charge it again.
    await restart();
    expect(entry(sessionKey)?.continuationChainTokens).toBe(BASE_TOKENS + 500);
  });

  it("counts a skipped paying or held cohort in a second claimant's budget check", async () => {
    const sessionKey = "agent:main:subagent:fold-budget-skipped";
    await seedChild(sessionKey);
    await enqueuePendingDelegate(sessionKey, { task: "A", originRunId: "run-a" });
    await enqueuePendingDelegate(sessionKey, { task: "B", originRunId: "run-b" });
    await annotateQueuedDelegatesChainTokensFold(sessionKey, 500, {}, COHORT);

    let open!: () => void;
    sessionGates.opened = new Promise((resolve) => {
      open = resolve;
    });
    const reached = new Promise<void>((resolve) => {
      sessionGates.reached = resolve;
    });
    sessionGates.holdNextCostWriteFor = sessionKey;

    const tightConfig = continuationConfig({ costCapTokens: BASE_TOKENS + 200 });
    const runDispatch = (runId: string) =>
      dispatchToolDelegates({
        sessionKey,
        chainState: {
          currentChainCount: 1,
          chainStartedAt: 1_700_000_000_000,
          accumulatedChainTokens: BASE_TOKENS,
        },
        ctx: { sessionKey },
        maxChainLength: 10,
        config: tightConfig,
        applyDelegateChainTokensFold: true,
        chainTokensFoldScope: chargeScope(sessionKey),
        queuedCreatedAtOrBefore: 0,
        queuedOriginRunIds: [runId],
      });

    const first = runDispatch("run-a");
    await reached;
    const second = await runDispatch("run-b");
    open();
    const firstResult = await first;

    // Both dispatches see BASE_TOKENS + 500 > BASE_TOKENS + 200 and must reject on budget.
    expect(second).toMatchObject({ dispatched: 0, rejected: 1 });
    expect(firstResult).toMatchObject({ dispatched: 0, rejected: 1 });
    expect(spawnSubagentDirectMock).not.toHaveBeenCalled();

    // A held cohort skipped by a claimant must also count once in its budget check.
    const heldKey = "agent:main:subagent:fold-budget-held";
    await seedChild(heldKey);
    const heldRow = await enqueuePendingDelegate(heldKey, {
      task: "H",
      delayMs: 60_000,
      originRunId: "run-h",
    });
    await annotateQueuedDelegatesChainTokensFold(heldKey, 500, {}, "continuation-fold-held-budget");
    await deadPayerIntent(heldKey, [heldRow.recordId]);
    await upsertSessionEntryCore(
      { ...chargeScope(heldKey), agentId: "main" },
      {
        sessionId: "replacement-session-for-held",
        continuationChainId: "chain-replacement-held",
        continuationChainCount: 1,
        continuationChainStartedAt: 1_700_000_000_000,
        continuationChainTokens: BASE_TOKENS,
      },
    );
    await restart();
    expect(await cohortStates()).toContainEqual(["continuation-fold-held-budget", "held"]);
    const heldDispatch = await dispatchToolDelegates({
      sessionKey: heldKey,
      chainState: {
        currentChainCount: 1,
        chainStartedAt: 1_700_000_000_000,
        accumulatedChainTokens: BASE_TOKENS,
      },
      ctx: { sessionKey: heldKey },
      maxChainLength: 10,
      config: tightConfig,
      dispatchQueuedRegardlessOfDelay: true,
      applyDelegateChainTokensFold: true,
      chainTokensFoldScope: chargeScope(heldKey),
    });
    expect(heldDispatch).toMatchObject({ dispatched: 0, rejected: 1 });
    expect(spawnSubagentDirectMock).not.toHaveBeenCalled();
  });

  it("counts two members of one cohort once on the custody-exception dispatch fallback path", async () => {
    const sessionKey = "agent:main:subagent:fold-budget-exception";
    await seedChild(sessionKey);
    await enqueuePendingDelegate(sessionKey, { task: "A", originRunId: "run-a" });
    await enqueuePendingDelegate(sessionKey, { task: "B", originRunId: "run-a" });
    await annotateQueuedDelegatesChainTokensFold(sessionKey, 500, {}, COHORT);

    sessionGates.failNextFoldClaimFor = sessionKey;

    // Cap sits strictly between distinct (1000 + 500 = 1500) and double-counted (1000 + 1000 = 2000).
    const result = await dispatchToolDelegates({
      sessionKey,
      chainState: {
        currentChainCount: 1,
        chainStartedAt: 1_700_000_000_000,
        accumulatedChainTokens: BASE_TOKENS,
      },
      ctx: { sessionKey },
      maxChainLength: 10,
      config: continuationConfig({ costCapTokens: BASE_TOKENS + 750 }),
      applyDelegateChainTokensFold: true,
      chainTokensFoldScope: chargeScope(sessionKey),
    });

    expect(result).toMatchObject({ dispatched: 2, rejected: 0, appliedChainTokensFold: 500 });
    expect(warnings("[continuation:fold-payment-failed]")).toHaveLength(1);
  });

  // --- r5b4 Round 2 controls (Astra exact-head HOLD items) ---

  it("refuses replacement created after annotation and before first claim, including chain-state persist", async () => {
    const sessionKey = "agent:main:subagent:fold-replace-before-claim";
    await upsertSessionEntryCore(
      { ...chargeScope(sessionKey), agentId: "main" },
      {
        sessionId: "session-orig",
        continuationChainId: "chain-orig",
        continuationChainCount: 1,
        continuationChainStartedAt: 1_700_000_000_000,
        continuationChainTokens: BASE_TOKENS,
      },
    );
    await enqueuePendingDelegate(sessionKey, { task: "A", originRunId: "run-a" });
    await annotateQueuedDelegatesChainTokensFold(
      sessionKey,
      500,
      { queuedCreatedAtOrBefore: 0, queuedOriginRunIds: ["run-a"] },
      COHORT,
    );
    // Replace session & chain BEFORE any payer claims intent.
    await upsertSessionEntryCore(
      { ...chargeScope(sessionKey), agentId: "main" },
      {
        sessionId: "session-replacement",
        continuationChainId: "chain-replacement",
        continuationChainCount: 0,
        continuationChainStartedAt: 1_700_000_999_000,
        continuationChainTokens: 200,
      },
    );

    await restart();

    expect(entry(sessionKey)).toMatchObject({
      sessionId: "session-replacement",
      continuationChainId: "chain-replacement",
      continuationChainTokens: 200,
    });
    expect(entry(sessionKey)?.continuationChainFoldReceipts ?? []).toEqual([]);
    expect(await cohortStates()).toEqual([[COHORT, "held"]]);
  });

  it("preserves original target identity when releasing an unapplied intent back to unpaid", async () => {
    const sessionKey = "agent:main:subagent:fold-release-keeps-target";
    await upsertSessionEntryCore(
      { ...chargeScope(sessionKey), agentId: "main" },
      {
        sessionId: "session-orig",
        continuationChainId: "chain-orig",
        continuationChainCount: 1,
        continuationChainStartedAt: 1_700_000_000_000,
        continuationChainTokens: BASE_TOKENS,
      },
    );
    const row = await queuedWithCohort(sessionKey);
    await deadPayerIntent(sessionKey, [row.recordId]);
    const { releaseContinuationFoldPayment } = await import("./custody/custody-store.js");
    await releaseContinuationFoldPayment({
      cohortIds: [COHORT],
      payer: "payer-of-a-dead-process",
      to: "unpaid",
      now: Date.now(),
    });
    const [unpaid] = await listContinuationFoldCohorts({ states: ["unpaid"] });
    expect(unpaid).toMatchObject({
      cohortId: COHORT,
      targetSessionId: "session-orig",
      targetChainId: "chain-orig",
    });

    // Replace the session before re-drive; re-drive must hold, not charge the replacement.
    await upsertSessionEntryCore(
      { ...chargeScope(sessionKey), agentId: "main" },
      {
        sessionId: "session-replacement",
        continuationChainId: "chain-replacement",
        continuationChainCount: 0,
        continuationChainStartedAt: 1_700_000_999_000,
        continuationChainTokens: 200,
      },
    );
    await restart();
    expect(entry(sessionKey)?.continuationChainTokens).toBe(200);
    expect(await cohortStates()).toEqual([[COHORT, "held"]]);
  });

  it("refuses conflicting-binding receipts (changed amount or legacy B3 bare receipt) below capacity", async () => {
    const sessionKey = "agent:main:subagent:fold-conflicting-receipt";
    await seedChild(sessionKey);
    await seedEntryReceipts(sessionKey, [{ cohortId: COHORT, amount: 500 }]);
    expect(entry(sessionKey)?.continuationChainTokens).toBe(BASE_TOKENS + 500);

    // Replay same cohortId with a different amount (550 vs 500) below the 64-receipt cap.
    const conflictAmount = await chargeContinuationChainFold(chargeScope(sessionKey), [
      { cohortId: COHORT, amount: 550 },
    ]);
    expect(conflictAmount.freshCohortIds).toEqual([]);
    expect(entry(sessionKey)?.continuationChainTokens).toBe(BASE_TOKENS + 500);
    expect(await cohortStates()).toContainEqual([COHORT, "held"]);

    // Legacy B3 bare cohortId receipt below capacity must also never charge again.
    const legacyKey = "agent:main:subagent:fold-legacy-b3-receipt";
    await upsertSessionEntryCore(
      { ...chargeScope(legacyKey), agentId: "main" },
      {
        continuationChainId: "chain-legacy",
        continuationChainCount: 1,
        continuationChainStartedAt: 1_700_000_000_000,
        continuationChainTokens: BASE_TOKENS + 500,
        continuationChainFoldReceipts: [COHORT],
      },
    );
    const replayLegacy = await chargeContinuationChainFold(chargeScope(legacyKey), [
      { cohortId: COHORT, amount: 500 },
    ]);
    expect(replayLegacy.freshCohortIds).toEqual([]);
    expect(entry(legacyKey)?.continuationChainTokens).toBe(BASE_TOKENS + 500);
  });

  it("records durable held debt and child budget owed when direct accounting hits a full receipt window", async () => {
    const { prepareSubagentContinuationAccounting } =
      await import("../../agents/subagent-announce.continuation.accounting.js");
    const sessionKey = "agent:main:subagent:fold-direct-full";
    const requesterKey = "agent:main:main";
    await seedChild(requesterKey);
    await upsertSessionEntryCore(
      { ...chargeScope(sessionKey), agentId: "main" },
      {
        continuationChainId: "chain-direct-full",
        continuationChainCount: 1,
        continuationChainStartedAt: 1_700_000_000_000,
        continuationChainTokens: BASE_TOKENS,
        inputTokens: 300,
        outputTokens: 200,
      },
    );
    await chargeContinuationChainFold(
      chargeScope(sessionKey),
      Array.from({ length: CONTINUATION_CHAIN_FOLD_RECEIPT_LIMIT }, (_, index) => ({
        cohortId: `continuation-fold-fill-${index}`,
        amount: 1,
      })),
    );
    const fullEntry = expectDefined(entry(sessionKey), "full entry");
    const tokensBefore = fullEntry.continuationChainTokens;

    const accounting = await prepareSubagentContinuationAccounting({
      enabled: true,
      childSessionKey: sessionKey,
      childRunId: "run-direct-full",
      childSessionIdentity: {
        sessionId: fullEntry.sessionId,
        continuationChainId: fullEntry.continuationChainId,
      },
      childUsageTokens: 500,
      requesterSessionKey: requesterKey,
      task: "[continuation:chain-hop:2] keep going",
      queueCutoff: {},
      cfg: {},
      loadEntry: (key) => entry(key),
      invalidateSessionEntry: () => {},
    });

    expect(entry(sessionKey)?.continuationChainTokens).toBe(tokensBefore);
    expect(accounting.childChainTokensToFold).toBe(500);
    expect(accounting.childChainFold?.owed()).toBe(500);
    expect(await cohortStates()).toContainEqual([
      expectDefined(accounting.childChainFold, "childChainFold").cohortId,
      "held",
    ]);
  });

  it("pays an unpaid cohort on restart even after custody-exception fallback terminalized its carriers", async () => {
    const sessionKey = "agent:main:subagent:fold-fallback-restart";
    await seedChild(sessionKey);
    await enqueuePendingDelegate(sessionKey, { task: "A", originRunId: "run-a" });
    await enqueuePendingDelegate(sessionKey, { task: "B", originRunId: "run-a" });
    await annotateQueuedDelegatesChainTokensFold(sessionKey, 500, {}, COHORT);

    sessionGates.failNextFoldClaimFor = sessionKey;
    const fallback = await dispatchToolDelegates({
      sessionKey,
      chainState: {
        currentChainCount: 1,
        chainStartedAt: 1_700_000_000_000,
        accumulatedChainTokens: BASE_TOKENS,
      },
      ctx: { sessionKey },
      maxChainLength: 10,
      config: continuationConfig(),
      applyDelegateChainTokensFold: true,
      chainTokensFoldScope: chargeScope(sessionKey),
    });
    expect(fallback).toMatchObject({ dispatched: 2, rejected: 0 });
    expect(entry(sessionKey)?.continuationChainTokens).toBe(BASE_TOKENS);

    // Carriers are now terminal (succeeded), but COHORT is still unpaid: restart must pay it once.
    await restart();
    await maintainContinuationCustody({ aliveSince: Date.now() + 1 });

    expect(entry(sessionKey)).toMatchObject({
      continuationChainTokens: BASE_TOKENS + 500,
      continuationChainFoldReceipts: [receipt(sessionKey, COHORT, 500)],
    });
    expect(warnings("[continuation:fold-cohort-dropped]")).toHaveLength(0);
  });

  it("does not double-count a skipped paying cohort in budget when the agent entry already carries its receipt", async () => {
    const sessionKey = "agent:main:subagent:fold-budget-post-commit";
    await seedChild(sessionKey);
    const rowA = await enqueuePendingDelegate(sessionKey, { task: "A", originRunId: "run-a" });
    await enqueuePendingDelegate(sessionKey, { task: "B", originRunId: "run-b" });
    await annotateQueuedDelegatesChainTokensFold(sessionKey, 500, {}, COHORT);

    // Payer 1 recorded intent AND committed +500 + receipt to the agent entry, but has not settled yet.
    await deadPayerIntent(sessionKey, [rowA.recordId]);
    await seedEntryReceipts(sessionKey, [{ cohortId: COHORT, amount: 500 }]);
    expect(entry(sessionKey)?.continuationChainTokens).toBe(BASE_TOKENS + 500);

    // Dispatch 2 reads the updated basis (1500) with cap 1750: must NOT add 500 again to 2000.
    const second = await dispatchToolDelegates({
      sessionKey,
      chainState: {
        currentChainCount: 1,
        chainStartedAt: 1_700_000_000_000,
        accumulatedChainTokens: BASE_TOKENS + 500,
        chainId: `chain-${sessionKey}`,
      },
      ctx: { sessionKey },
      maxChainLength: 10,
      config: continuationConfig({ costCapTokens: BASE_TOKENS + 750 }),
      applyDelegateChainTokensFold: true,
      chainTokensFoldScope: chargeScope(sessionKey),
      queuedCreatedAtOrBefore: 0,
      queuedOriginRunIds: ["run-b"],
    });

    expect(second).toMatchObject({ dispatched: 1, rejected: 0 });
  });

  it("does not re-add a paid running row's scalar fold on a custody exception", async () => {
    const sessionKey = "agent:main:subagent:fold-paid-running-exception";
    await seedChild(sessionKey);
    const row = await enqueuePendingDelegate(sessionKey, { task: "R", originRunId: "run-r" });
    await annotateQueuedDelegatesChainTokensFold(sessionKey, 500, {}, COHORT);
    // Claim the row (status=running), then pay & settle COHORT: running row keeps scalar 500 + paid membership.
    const { claimContinuationSpawnAttempt } = await import("./custody/custody-store.js");
    const bound = expectDefined(await readCustodyRecordForTest(row.recordId), "queued row");
    const claimed = await claimContinuationSpawnAttempt({
      recordId: bound.recordId,
      ownerSessionKey: sessionKey,
      expectedRevision: bound.revision,
      now: Date.now(),
    });
    expect(claimed.outcome).toBe("claimed");
    await deadPayerIntent(sessionKey, [row.recordId]);
    await seedEntryReceipts(sessionKey, [{ cohortId: COHORT, amount: 500 }]);
    await settleContinuationFoldPayment({ cohortIds: [COHORT], now: Date.now() });
    expect(await cohortStates()).toEqual([[COHORT, "paid"]]);

    // Now inject a custody exception when resolving the unresolved running claim: must NOT add scalar 500 again.
    sessionGates.failNextFoldClaimFor = sessionKey;
    const result = await dispatchToolDelegates({
      sessionKey,
      chainState: {
        currentChainCount: 1,
        chainStartedAt: 1_700_000_000_000,
        accumulatedChainTokens: BASE_TOKENS + 500,
        chainId: `chain-${sessionKey}`,
      },
      ctx: { sessionKey },
      maxChainLength: 10,
      config: continuationConfig({ costCapTokens: BASE_TOKENS + 750 }),
      recoverRunningDelegates: true,
      includeRunningUpdatedAtOrBefore: Date.now() + 1,
      applyDelegateChainTokensFold: true,
      chainTokensFoldScope: chargeScope(sessionKey),
    });

    expect(result.appliedChainTokensFold).toBeUndefined();
  });

  // --- r5b4 Round 3 controls (Astra R2 exact-head HOLD items) ---

  it("fails closed (holds) when expected chain is unnamed or target columns are NULL on an event cohort", async () => {
    // Part A: event bound to (S, undefined chain) must NOT charge (S, successor).
    const sessionKey = "agent:main:subagent:fold-unnamed-chain-hold";
    await upsertSessionEntryCore(
      { ...chargeScope(sessionKey), agentId: "main" },
      {
        sessionId: "session-unnamed",
        continuationChainCount: 1,
        continuationChainStartedAt: 1_700_000_000_000,
        continuationChainTokens: BASE_TOKENS,
      },
    );
    await enqueuePendingDelegate(sessionKey, { task: "U", originRunId: "run-u" });
    await annotateQueuedDelegatesChainTokensFold(
      sessionKey,
      500,
      { queuedCreatedAtOrBefore: 0, queuedOriginRunIds: ["run-u"] },
      "continuation-fold-unnamed-chain",
    );
    await upsertSessionEntryCore(
      { ...chargeScope(sessionKey), agentId: "main" },
      {
        sessionId: "session-unnamed",
        continuationChainId: "chain-successor",
        continuationChainCount: 0,
        continuationChainStartedAt: 1_700_000_999_000,
        continuationChainTokens: 200,
      },
    );

    await restart();

    expect(entry(sessionKey)).toMatchObject({
      sessionId: "session-unnamed",
      continuationChainId: "chain-successor",
      continuationChainTokens: 200,
    });
    expect(entry(sessionKey)?.continuationChainFoldReceipts ?? []).toEqual([]);
    expect(await cohortStates()).toContainEqual(["continuation-fold-unnamed-chain", "held"]);

    // Part B: event cohort with NULL target columns (e.g. B4 R1 row) must NOT rebind to replacement.
    const nullKey = "agent:main:subagent:fold-null-target-hold";
    await enqueuePendingDelegate(nullKey, { task: "N", originRunId: "run-n" });
    await annotateQueuedDelegatesChainTokensFold(
      nullKey,
      500,
      { queuedCreatedAtOrBefore: 0, queuedOriginRunIds: ["run-n"] },
      "continuation-fold-null-target",
    );
    await upsertSessionEntryCore(
      { ...chargeScope(nullKey), agentId: "main" },
      {
        sessionId: "session-replacement-null",
        continuationChainId: "chain-replacement-null",
        continuationChainCount: 0,
        continuationChainStartedAt: 1_700_000_999_000,
        continuationChainTokens: 200,
      },
    );

    await restart();

    expect(entry(nullKey)?.continuationChainTokens).toBe(200);
    expect(entry(nullKey)?.continuationChainFoldReceipts ?? []).toEqual([]);
    expect(await cohortStates()).toContainEqual(["continuation-fold-null-target", "held"]);

    // Part C (Cael 02:50Z): absent == absent (both expected and current chainId missing) MUST NOT match.
    const absentBothKey = "agent:main:subagent:fold-absent-both-chains";
    await upsertSessionEntryCore(
      { ...chargeScope(absentBothKey), agentId: "main" },
      {
        sessionId: "session-absent-both",
        continuationChainCount: 1,
        continuationChainStartedAt: 1_700_000_000_000,
        continuationChainTokens: BASE_TOKENS,
      },
    );
    await enqueuePendingDelegate(absentBothKey, { task: "AB", originRunId: "run-ab" });
    await annotateQueuedDelegatesChainTokensFold(
      absentBothKey,
      500,
      { queuedCreatedAtOrBefore: 0, queuedOriginRunIds: ["run-ab"] },
      "continuation-fold-absent-both",
    );
    await restart();
    expect(entry(absentBothKey)?.continuationChainTokens).toBe(BASE_TOKENS);
    expect(entry(absentBothKey)?.continuationChainFoldReceipts ?? []).toEqual([]);
    expect(await cohortStates()).toContainEqual(["continuation-fold-absent-both", "held"]);
  });

  it("blocks direct completion replay across replacement and holds direct target-mismatch", async () => {
    const { prepareSubagentContinuationAccounting } =
      await import("../../agents/subagent-announce.continuation.accounting.js");
    const requesterKey = "agent:main:main";
    await seedChild(requesterKey);

    // Part A: replay of same (childSessionKey, childRunId) after entry replacement must NOT charge replacement.
    const sessionKey = "agent:main:subagent:fold-direct-replay-replace";
    await upsertSessionEntryCore(
      { ...chargeScope(sessionKey), agentId: "main" },
      {
        sessionId: "session-direct-1",
        continuationChainId: "chain-direct-1",
        continuationChainCount: 1,
        continuationChainStartedAt: 1_700_000_000_000,
        continuationChainTokens: BASE_TOKENS,
        inputTokens: 300,
        outputTokens: 200,
      },
    );
    await prepareSubagentContinuationAccounting({
      enabled: true,
      childSessionKey: sessionKey,
      childRunId: "run-direct-replay",
      childSessionIdentity: {
        sessionId: "session-direct-1",
        continuationChainId: "chain-direct-1",
      },
      childUsageTokens: 500,
      requesterSessionKey: requesterKey,
      task: "[continuation:chain-hop:2] work",
      queueCutoff: {},
      cfg: {},
      loadEntry: (key) => entry(key),
      invalidateSessionEntry: () => {},
    });
    expect(entry(sessionKey)?.continuationChainTokens).toBe(BASE_TOKENS + 500);

    // Replace entry at the exact same childSessionKey (fresh entry with empty receipts), then replay + restart.
    await upsertSessionEntryCore(
      { ...chargeScope(sessionKey), agentId: "main" },
      {
        sessionId: "session-direct-2",
        continuationChainId: "chain-direct-2",
        continuationChainCount: 0,
        continuationChainStartedAt: 1_700_000_999_000,
        continuationChainTokens: 200,
        continuationChainFoldReceipts: [],
        inputTokens: 300,
        outputTokens: 200,
      },
    );
    await prepareSubagentContinuationAccounting({
      enabled: true,
      childSessionKey: sessionKey,
      childRunId: "run-direct-replay",
      childSessionIdentity: {
        sessionId: "session-direct-1",
        continuationChainId: "chain-direct-1",
      },
      childUsageTokens: 500,
      requesterSessionKey: requesterKey,
      task: "[continuation:chain-hop:2] work",
      queueCutoff: {},
      cfg: {},
      loadEntry: (key) => entry(key),
      invalidateSessionEntry: () => {},
    });
    await restart();
    await maintainContinuationCustody({ aliveSince: Date.now() + 1 });
    expect(entry(sessionKey)?.continuationChainTokens).toBe(200);
    expect(entry(sessionKey)?.continuationChainFoldReceipts ?? []).toEqual([]);

    // Part B: target replaced between loadEntry and updateSessionEntry records a durable held debt.
    const raceKey = "agent:main:subagent:fold-direct-race-hold";
    await upsertSessionEntryCore(
      { ...chargeScope(raceKey), agentId: "main" },
      {
        sessionId: "session-race-1",
        continuationChainId: "chain-race-1",
        continuationChainCount: 1,
        continuationChainStartedAt: 1_700_000_000_000,
        continuationChainTokens: BASE_TOKENS,
        inputTokens: 300,
        outputTokens: 200,
      },
    );
    sessionGates.onNextPersistFor = raceKey;
    sessionGates.onNextPersist = async () => {
      await upsertSessionEntryCore(
        { ...chargeScope(raceKey), agentId: "main" },
        {
          sessionId: "session-race-2",
          continuationChainId: "chain-race-2",
          continuationChainCount: 0,
          continuationChainStartedAt: 1_700_000_999_000,
          continuationChainTokens: 200,
        },
      );
    };
    await prepareSubagentContinuationAccounting({
      enabled: true,
      childSessionKey: raceKey,
      childRunId: "run-direct-race",
      childSessionIdentity: {
        sessionId: "session-race-1",
        continuationChainId: "chain-race-1",
      },
      childUsageTokens: 500,
      requesterSessionKey: requesterKey,
      task: "[continuation:chain-hop:2] work",
      queueCutoff: {},
      cfg: {},
      loadEntry: (key) => entry(key),
      invalidateSessionEntry: () => {},
    });
    expect(entry(raceKey)?.continuationChainTokens).toBe(200);
    expect(await cohortStates()).toContainEqual([
      expect.stringMatching(/^continuation-fold-/),
      "held",
    ]);
  });

  it("holds an unpaid event cohort whose carrier went stale-terminal instead of pruning it unpaid", async () => {
    const sessionKey = "agent:main:subagent:fold-stale-terminal-hold";
    await seedChild(sessionKey);
    const row = await queuedWithCohort(sessionKey, "S", 500);
    const bound = expectDefined(await readCustodyRecordForTest(row.recordId), "bound row");

    // Older writer moves carrier to terminal at revision+1 without updating membership (stale).
    const databasePath = resolveContinuationCustodyDatabasePath();
    resetContinuationCustodyProjection();
    await closeOpenClawStateDatabaseAsync();
    fs.rmSync(`${databasePath}.seal`, { force: true });
    const db = new DatabaseSync(databasePath);
    try {
      db.prepare(
        "UPDATE continuation_records SET status = 'succeeded', ended_at = ?, revision = revision + 1 WHERE record_id = ?",
      ).run(Date.now(), bound.recordId);
    } finally {
      db.close();
    }
    await hydrateContinuationCustody();

    await restart();
    await maintainContinuationCustody({ aliveSince: Date.now() + 1 });

    expect(await cohortStates()).toContainEqual([COHORT, "held"]);
    expect(warnings("[continuation:fold-cohort-dropped]")).toHaveLength(0);
    expect(warnings("[continuation:fold-cohort-held]").length).toBeGreaterThanOrEqual(1);
  });

  it("keeps distinct budget accurate when readEntry throws and on already-receipted lost-answer retry", async () => {
    // Part A: readEntry throws without explicit target -> must fall back to distinct foldCohorts, not 0.
    const errKey = "agent:main:subagent:fold-budget-read-throws";
    await seedChild(errKey);
    await enqueuePendingDelegate(errKey, { task: "E", originRunId: "run-e" });
    await annotateQueuedDelegatesChainTokensFold(errKey, 500, {}, "continuation-fold-read-throws");
    sessionGates.failNextReadFor = errKey;

    const readErrDispatch = await dispatchToolDelegates({
      sessionKey: errKey,
      chainState: {
        currentChainCount: 1,
        chainStartedAt: 1_700_000_000_000,
        accumulatedChainTokens: BASE_TOKENS,
        chainId: `chain-${errKey}`,
      },
      ctx: { sessionKey: errKey },
      maxChainLength: 10,
      config: continuationConfig({ costCapTokens: BASE_TOKENS + 200 }),
      applyDelegateChainTokensFold: true,
      chainTokensFoldScope: chargeScope(errKey),
    });
    expect(readErrDispatch).toMatchObject({ dispatched: 0, rejected: 1 });

    // Part B: lost answer on an already-receipted retry must NOT double-count 500 (1500, not 2000).
    const lostKey = "agent:main:subagent:fold-budget-lost-receipted";
    await seedChild(lostKey);
    await enqueuePendingDelegate(lostKey, { task: "L", originRunId: "run-l" });
    await annotateQueuedDelegatesChainTokensFold(
      lostKey,
      500,
      {},
      "continuation-fold-lost-receipted",
    );
    // Entry already carries +500 and exact bound receipt; next charge throws (lost answer).
    await chargeContinuationChainFold(chargeScope(lostKey), [
      { cohortId: "continuation-fold-lost-receipted", amount: 500 },
    ]);
    sessionGates.failNextCostWriteFor = lostKey;

    const lostDispatch = await dispatchToolDelegates({
      sessionKey: lostKey,
      chainState: {
        currentChainCount: 1,
        chainStartedAt: 1_700_000_000_000,
        accumulatedChainTokens: BASE_TOKENS + 500,
        chainId: `chain-${lostKey}`,
      },
      ctx: { sessionKey: lostKey },
      maxChainLength: 10,
      config: continuationConfig({ costCapTokens: BASE_TOKENS + 750 }),
      applyDelegateChainTokensFold: true,
      chainTokensFoldScope: chargeScope(lostKey),
    });
    expect(lostDispatch).toMatchObject({ dispatched: 1, rejected: 0 });
  });

  it("fails closed on the secondary recovery chain-state writer when captured chainId was unnamed", async () => {
    const sessionKey = "agent:main:subagent:fold-secondary-writer-unnamed";
    await upsertSessionEntryCore(
      { ...chargeScope(sessionKey), agentId: "main" },
      {
        sessionId: "session-sec",
        continuationChainCount: 1,
        continuationChainStartedAt: 1_700_000_000_000,
        continuationChainTokens: BASE_TOKENS,
      },
    );
    await enqueuePendingDelegate(sessionKey, { task: "S", originRunId: "run-s" });
    // Before recovery's persistChainState runs, another writer installs a named successor chain.
    sessionGates.onNextPersistFor = sessionKey;
    sessionGates.onNextPersist = async () => {
      await upsertSessionEntryCore(
        { ...chargeScope(sessionKey), agentId: "main" },
        {
          sessionId: "session-sec",
          continuationChainId: "chain-successor",
          continuationChainCount: 0,
          continuationChainStartedAt: 1_700_000_999_000,
          continuationChainTokens: 200,
        },
      );
    };

    await restart();

    expect(entry(sessionKey)).toMatchObject({
      sessionId: "session-sec",
      continuationChainId: "chain-successor",
      continuationChainTokens: 200,
      continuationChainCount: 0,
    });
  });

  // --- r5b4 Round 4 controls (Astra R3 exact-head HOLD items) ---

  it("refuses direct charge on an unnamed chain and never charges when witness lookup or witness write fails", async () => {
    const { prepareSubagentContinuationAccounting } =
      await import("../../agents/subagent-announce.continuation.accounting.js");
    const requesterKey = "agent:main:main";
    await seedChild(requesterKey);

    // 1. Direct chargeContinuationChainFold with omitted expectedTarget on an unnamed chain must refuse.
    const unnamedKey = "agent:main:subagent:fold-r4-direct-unnamed";
    await upsertSessionEntryCore(
      { ...chargeScope(unnamedKey), agentId: "main" },
      {
        sessionId: "session-r4-unnamed",
        continuationChainCount: 1,
        continuationChainStartedAt: 1_700_000_000_000,
        continuationChainTokens: BASE_TOKENS,
      },
    );
    const unnamedCharge = await chargeContinuationChainFold(chargeScope(unnamedKey), [
      { cohortId: "continuation-fold-r4-unnamed", amount: 500 },
    ]);
    expect(unnamedCharge.freshCohortIds).toEqual([]);
    expect(entry(unnamedKey)?.continuationChainTokens).toBe(BASE_TOKENS);
    expect(await cohortStates()).toContainEqual(["continuation-fold-r4-unnamed", "held"]);

    // 2. Witness lookup error must NOT fall through to charging (unknown != no witness).
    const lookupKey = "agent:main:subagent:fold-r4-lookup-fail";
    await upsertSessionEntryCore(
      { ...chargeScope(lookupKey), agentId: "main" },
      {
        sessionId: "session-r4-lookup",
        continuationChainId: "chain-r4-lookup",
        continuationChainCount: 1,
        continuationChainStartedAt: 1_700_000_000_000,
        continuationChainTokens: BASE_TOKENS,
        inputTokens: 300,
        outputTokens: 200,
      },
    );
    sessionGates.failNextAnnotateFoldFor = lookupKey;
    await prepareSubagentContinuationAccounting({
      enabled: true,
      childSessionKey: lookupKey,
      childRunId: "run-r4-lookup",
      childSessionIdentity: {
        sessionId: "session-r4-lookup",
        continuationChainId: "chain-r4-lookup",
      },
      childUsageTokens: 500,
      requesterSessionKey: requesterKey,
      task: "[continuation:chain-hop:2] work",
      queueCutoff: {},
      cfg: {},
      loadEntry: (key) => entry(key),
      invalidateSessionEntry: () => {},
    });
    expect(entry(lookupKey)?.continuationChainTokens).toBe(BASE_TOKENS);
    expect(entry(lookupKey)?.continuationChainFoldReceipts ?? []).toEqual([]);
    const { continuationFoldEventCohortId } = await import("./delegate-fold-payment.js");
    expect(await cohortStates()).toContainEqual([
      continuationFoldEventCohortId(lookupKey, "run-r4-lookup"),
      "held",
    ]);

    // 3. Witness annotation MUST precede direct charge: if witness write fails, agent entry is NOT charged.
    const witnessKey = "agent:main:subagent:fold-r4-witness-first";
    await upsertSessionEntryCore(
      { ...chargeScope(witnessKey), agentId: "main" },
      {
        sessionId: "session-r4-witness",
        continuationChainId: "chain-r4-witness",
        continuationChainCount: 1,
        continuationChainStartedAt: 1_700_000_000_000,
        continuationChainTokens: BASE_TOKENS,
        inputTokens: 300,
        outputTokens: 200,
      },
    );
    sessionGates.failNextAnnotateFoldFor = witnessKey;
    await prepareSubagentContinuationAccounting({
      enabled: true,
      childSessionKey: witnessKey,
      childRunId: "run-r4-witness",
      childSessionIdentity: {
        sessionId: "session-r4-witness",
        continuationChainId: "chain-r4-witness",
      },
      childUsageTokens: 500,
      requesterSessionKey: requesterKey,
      task: "[continuation:chain-hop:2] work",
      queueCutoff: {},
      cfg: {},
      loadEntry: (key) => entry(key),
      invalidateSessionEntry: () => {},
    });
    expect(entry(witnessKey)?.continuationChainTokens).toBe(BASE_TOKENS);
    expect(entry(witnessKey)?.continuationChainFoldReceipts ?? []).toEqual([]);
  });

  it("holds an interrupted stale-carrier-hold paying row on restart instead of re-driving it as a payment", async () => {
    const sessionKey = "agent:main:subagent:fold-r4-stale-hold-interrupted";
    await seedChild(sessionKey);
    const row = await queuedWithCohort(sessionKey, "SH", 500);
    const current = expectDefined(entry(sessionKey), "child entry");
    await claimContinuationFoldPayment({
      ownerSessionKey: sessionKey,
      recordIds: [row.recordId],
      cohortIds: [],
      excludeCohortIds: [],
      payer: "stale-carrier-hold-interrupted-process",
      targetSessionId: current.sessionId,
      targetChainId: current.continuationChainId,
      now: Date.now(),
    });

    await restart();

    expect(entry(sessionKey)?.continuationChainTokens).toBe(BASE_TOKENS);
    expect(await cohortStates()).toContainEqual([COHORT, "held"]);
  });

  it("recomputes skippedOwed from the post-charge snapshot so a concurrent payment does not double-count in budget", async () => {
    const sessionKey = "agent:main:subagent:fold-r4-snapshot-budget";
    await seedChild(sessionKey);
    const rowA = await enqueuePendingDelegate(sessionKey, {
      task: "A",
      delayMs: 60_000,
      originRunId: "run-a",
    });
    await annotateQueuedDelegatesChainTokensFold(sessionKey, 500, {}, "continuation-fold-r4-other");
    // Another payer holds intent on C1 (500); its agent commit has NOT landed yet when dispatch reads entry.
    await deadPayerIntent(sessionKey, [rowA.recordId]);
    // This claimant's own delegate carries C1 (500, paying) AND C2 (50, unpaid).
    const rowB = await enqueuePendingDelegate(sessionKey, { task: "B", originRunId: "run-b" });
    await annotateQueuedDelegatesChainTokensFold(
      sessionKey,
      50,
      { queuedCreatedAtOrBefore: 0, queuedOriginRunIds: ["run-b"] },
      "continuation-fold-r4-own",
    );
    // Bind rowB to C1 as well so rowB sees C1 in `skipped` and C2 in `claimed`.
    const databasePath = resolveContinuationCustodyDatabasePath();
    await closeOpenClawStateDatabaseAsync();
    const boundB = expectDefined(await readCustodyRecordForTest(rowB.recordId), "rowB");
    await closeOpenClawStateDatabaseAsync();
    fs.rmSync(`${databasePath}.seal`, { force: true });
    const db = new DatabaseSync(databasePath);
    try {
      db.prepare(
        "INSERT OR IGNORE INTO continuation_fold_cohort_members (record_id, cohort_id, record_revision) VALUES (?, ?, ?)",
      ).run(boundB.recordId, "continuation-fold-r4-other", boundB.revision);
    } finally {
      db.close();
    }
    await hydrateContinuationCustody();

    // Right before this claimant's agent charge (+50), the other payer's +500 lands on the entry!
    sessionGates.onNextPersistFor = sessionKey;
    sessionGates.onNextPersist = async () => {
      await seedEntryReceipts(sessionKey, [
        { cohortId: "continuation-fold-r4-other", amount: 500 },
      ]);
    };

    const result = await dispatchToolDelegates({
      sessionKey,
      chainState: {
        currentChainCount: 1,
        chainStartedAt: 1_700_000_000_000,
        accumulatedChainTokens: BASE_TOKENS,
        chainId: `chain-${sessionKey}`,
      },
      ctx: { sessionKey },
      maxChainLength: 10,
      // True total is 1,550 <= 1,750; reusing stale skippedOwed would falsely budget 2,050 > 1,750.
      config: continuationConfig({ costCapTokens: BASE_TOKENS + 750 }),
      applyDelegateChainTokensFold: true,
      chainTokensFoldScope: chargeScope(sessionKey),
      queuedCreatedAtOrBefore: 0,
      queuedOriginRunIds: ["run-b"],
    });

    expect(entry(sessionKey)?.continuationChainTokens).toBe(BASE_TOKENS + 550);
    expect(result).toMatchObject({ dispatched: 1, rejected: 0 });
  });

  it("refuses a stale proposed chainId on the secondary recovery chain-state writer", async () => {
    const sessionKey = "agent:main:subagent:fold-r4-stale-proposed-chain";
    await upsertSessionEntryCore(
      { ...chargeScope(sessionKey), agentId: "main" },
      {
        sessionId: "session-c2",
        continuationChainId: "chain-c2",
        continuationChainCount: 0,
        continuationChainStartedAt: 1_700_000_999_000,
        continuationChainTokens: 200,
      },
    );
    const row = await enqueuePendingDelegate(sessionKey, { task: "StalePlan", originRunId: "r-s" });
    const bound = expectDefined(await readCustodyRecordForTest(row.recordId), "row");
    const { updateContinuationRecords } = await import("./custody/custody-store.js");
    const stateObj = custodyStateForTest(bound);
    await updateContinuationRecords(
      [
        {
          recordId: bound.recordId,
          ownerSessionKey: sessionKey,
          expectedRevision: bound.revision,
          patch: {
            stateJson: JSON.stringify({
              ...stateObj,
              persistedChainState: {
                currentChainCount: 4,
                chainStartedAt: 1_700_000_000_000,
                accumulatedChainTokens: 1_500,
                chainId: "chain-c1",
              },
              persistedChainStateKind: "advanced",
            }),
          },
        },
      ],
      { now: Date.now() },
    );

    await restart();

    // Recovery must refuse to stamp stale proposed `chain-c1` / 1500 onto `chain-c2` / 200.
    expect(entry(sessionKey)).toMatchObject({
      sessionId: "session-c2",
      continuationChainId: "chain-c2",
      continuationChainTokens: 200,
      continuationChainCount: 0,
    });
  });

  it("distinguishes durable intent from applied receipt on crash after witness and before charge", async () => {
    const { annotateContinuationFoldCohort } = await import("./custody/custody-store.js");
    // 1. Crash after recording durable `unpaid` intent, before charge: restart pays ONCE (never discards, never doubles).
    const okKey = "agent:main:subagent:fold-r4-crash-after-witness-ok";
    await seedChild(okKey);
    const okEntry = expectDefined(entry(okKey), "ok entry");
    const okCohort = "continuation-fold-r4-intent-only-ok";
    await annotateContinuationFoldCohort({
      ownerSessionKey: okKey,
      cohortId: okCohort,
      amount: 500,
      records: [],
      targetSessionId: okEntry.sessionId,
      targetChainId: okEntry.continuationChainId,
      now: Date.now(),
    });
    expect(await cohortStates()).toContainEqual([okCohort, "unpaid"]);

    await restart();
    expect(entry(okKey)).toMatchObject({
      continuationChainTokens: BASE_TOKENS + 500,
      continuationChainFoldReceipts: [receipt(okKey, okCohort, 500)],
    });
    expect(await cohortStates()).toContainEqual([okCohort, "paid"]);

    // Second restart must NOT charge a second time.
    await restart();
    expect(entry(okKey)?.continuationChainTokens).toBe(BASE_TOKENS + 500);

    // 2. Crash after durable intent, then entry becomes unreadable on restart: stays pending (never discarded, never charged).
    const unreadKey = "agent:main:subagent:fold-r4-crash-after-witness-unreadable";
    await seedChild(unreadKey);
    const unreadEntry = expectDefined(entry(unreadKey), "unread entry");
    const unreadCohort = "continuation-fold-r4-intent-unreadable";
    await annotateContinuationFoldCohort({
      ownerSessionKey: unreadKey,
      cohortId: unreadCohort,
      amount: 500,
      records: [],
      targetSessionId: unreadEntry.sessionId,
      targetChainId: unreadEntry.continuationChainId,
      now: Date.now(),
    });
    sessionGates.failNextReadFor = unreadKey;
    await restart();
    expect(await cohortStates()).toContainEqual([unreadCohort, "unpaid"]);
    expect(entry(unreadKey)?.continuationChainTokens).toBe(BASE_TOKENS);

    // 3. Crash after durable intent, then entry is replaced before restart: HELD (never charged to replacement).
    const repKey = "agent:main:subagent:fold-r4-crash-after-witness-replaced";
    await seedChild(repKey);
    const repEntry = expectDefined(entry(repKey), "rep entry");
    const repCohort = "continuation-fold-r4-intent-replaced";
    await annotateContinuationFoldCohort({
      ownerSessionKey: repKey,
      cohortId: repCohort,
      amount: 500,
      records: [],
      targetSessionId: repEntry.sessionId,
      targetChainId: repEntry.continuationChainId,
      now: Date.now(),
    });
    await upsertSessionEntryCore(
      { ...chargeScope(repKey), agentId: "main" },
      {
        sessionId: "session-r4-rep-new",
        continuationChainId: "chain-r4-rep-new",
        continuationChainCount: 0,
        continuationChainStartedAt: 1_700_000_999_000,
        continuationChainTokens: 200,
        continuationChainFoldReceipts: [],
      },
    );
    await restart();
    expect(entry(repKey)?.continuationChainTokens).toBe(200);
    expect(entry(repKey)?.continuationChainFoldReceipts ?? []).toEqual([]);
    expect(await cohortStates()).toContainEqual([repCohort, "held"]);
  });

  // --- r5b4 Round 5 controls (Astra R4 exact-head HOLD items) ---

  it("refuses direct completion replay against a replacement or changed amount when an unpaid intent already exists", async () => {
    const { prepareSubagentContinuationAccounting } =
      await import("../../agents/subagent-announce.continuation.accounting.js");
    const { annotateContinuationFoldCohort } = await import("./custody/custody-store.js");
    const { continuationFoldEventCohortId } = await import("./delegate-fold-payment.js");
    const requesterKey = "agent:main:main";
    await seedChild(requesterKey);

    // 1. Pre-charge crash image: unpaid intent bound to (S1, C1, 500), entry replaced with (S2, C2, 200).
    //    Direct replay must HOLD the original intent and NEVER charge the replacement.
    const repKey = "agent:main:subagent:fold-r5-direct-replay-unpaid-rep";
    const repCohortId = continuationFoldEventCohortId(repKey, "run-r5-rep");
    await annotateContinuationFoldCohort({
      ownerSessionKey: repKey,
      cohortId: repCohortId,
      amount: 500,
      records: [],
      targetSessionId: "session-r5-orig",
      targetChainId: "chain-r5-orig",
      now: Date.now(),
    });
    await upsertSessionEntryCore(
      { ...chargeScope(repKey), agentId: "main" },
      {
        sessionId: "session-r5-replacement",
        continuationChainId: "chain-r5-replacement",
        continuationChainCount: 0,
        continuationChainStartedAt: 1_700_000_999_000,
        continuationChainTokens: 200,
        continuationChainFoldReceipts: [],
        inputTokens: 500,
        outputTokens: 0,
      },
    );
    await prepareSubagentContinuationAccounting({
      enabled: true,
      childSessionKey: repKey,
      childRunId: "run-r5-rep",
      requesterSessionKey: requesterKey,
      task: "[continuation:chain-hop:2] work",
      queueCutoff: {},
      cfg: {},
      loadEntry: (key) => entry(key),
      invalidateSessionEntry: () => {},
    });
    expect(entry(repKey)?.continuationChainTokens).toBe(200);
    expect(entry(repKey)?.continuationChainFoldReceipts ?? []).toEqual([]);
    expect(await cohortStates()).toContainEqual([repCohortId, "held"]);

    // 2. Same target (S3, C3), durable unpaid intent for 500, direct replay reports changed usage 700 -> HOLD, 0 charge.
    const amtKey = "agent:main:subagent:fold-r5-direct-replay-changed-amt";
    const amtCohortId = continuationFoldEventCohortId(amtKey, "run-r5-amt");
    await upsertSessionEntryCore(
      { ...chargeScope(amtKey), agentId: "main" },
      {
        sessionId: "session-r5-amt",
        continuationChainId: "chain-r5-amt",
        continuationChainCount: 1,
        continuationChainStartedAt: 1_700_000_000_000,
        continuationChainTokens: BASE_TOKENS,
        inputTokens: 700,
        outputTokens: 0,
      },
    );
    await annotateContinuationFoldCohort({
      ownerSessionKey: amtKey,
      cohortId: amtCohortId,
      amount: 500,
      records: [],
      targetSessionId: "session-r5-amt",
      targetChainId: "chain-r5-amt",
      now: Date.now(),
    });
    await prepareSubagentContinuationAccounting({
      enabled: true,
      childSessionKey: amtKey,
      childRunId: "run-r5-amt",
      requesterSessionKey: requesterKey,
      task: "[continuation:chain-hop:2] work",
      queueCutoff: {},
      cfg: {},
      loadEntry: (key) => entry(key),
      invalidateSessionEntry: () => {},
    });
    expect(entry(amtKey)?.continuationChainTokens).toBe(BASE_TOKENS);
    expect(entry(amtKey)?.continuationChainFoldReceipts ?? []).toEqual([]);
    expect(await cohortStates()).toContainEqual([amtCohortId, "held"]);
  });

  it("does not double-count an already-receipted cohort when both charge and reread throw", async () => {
    const sessionKey = "agent:main:subagent:fold-r5-unknown-both-throw";
    await seedChild(sessionKey);
    await enqueuePendingDelegate(sessionKey, { task: "U2", originRunId: "run-u2" });
    await annotateQueuedDelegatesChainTokensFold(
      sessionKey,
      500,
      {},
      "continuation-fold-r5-both-throw",
    );
    // Entry already carries +500 and exact bound receipt.
    await chargeContinuationChainFold(chargeScope(sessionKey), [
      { cohortId: "continuation-fold-r5-both-throw", amount: 500 },
    ]);
    // Both the retry charge AND its post-error reread throw (unknown-outcome branch).
    sessionGates.onNextPersistFor = sessionKey;
    sessionGates.onNextPersist = async () => {
      sessionGates.failNextReadFor = sessionKey;
    };
    sessionGates.failNextCostWriteFor = sessionKey;

    const result = await dispatchToolDelegates({
      sessionKey,
      chainState: {
        currentChainCount: 1,
        chainStartedAt: 1_700_000_000_000,
        accumulatedChainTokens: BASE_TOKENS + 500,
        chainId: `chain-${sessionKey}`,
      },
      ctx: { sessionKey },
      maxChainLength: 10,
      // True total is 1,500 <= 1,750; counting already-receipted cohort as uncharged would budget 2,000.
      config: continuationConfig({ costCapTokens: BASE_TOKENS + 750 }),
      applyDelegateChainTokensFold: true,
      chainTokensFoldScope: chargeScope(sessionKey),
    });

    expect(result).toMatchObject({ dispatched: 1, rejected: 0 });
  });

  it("refuses a missing proposed chainId on the secondary recovery chain-state writer", async () => {
    const sessionKey = "agent:main:subagent:fold-r5-missing-proposed-chain";
    await upsertSessionEntryCore(
      { ...chargeScope(sessionKey), agentId: "main" },
      {
        sessionId: "session-r5-c2",
        continuationChainId: "chain-r5-c2",
        continuationChainCount: 0,
        continuationChainStartedAt: 1_700_000_999_000,
        continuationChainTokens: 200,
      },
    );
    const row = await enqueuePendingDelegate(sessionKey, { task: "UnnamedPlan", originRunId: "r" });
    const bound = expectDefined(await readCustodyRecordForTest(row.recordId), "row");
    const { updateContinuationRecords } = await import("./custody/custody-store.js");
    const stateObj = custodyStateForTest(bound);
    await updateContinuationRecords(
      [
        {
          recordId: bound.recordId,
          ownerSessionKey: sessionKey,
          expectedRevision: bound.revision,
          patch: {
            stateJson: JSON.stringify({
              ...stateObj,
              persistedChainState: {
                currentChainCount: 99,
                chainStartedAt: 1_700_000_000_000,
                accumulatedChainTokens: 200,
                // chainId deliberately omitted!
              },
              persistedChainStateKind: "terminal",
            }),
          },
        },
      ],
      { now: Date.now() },
    );

    await restart();

    // Recovery must refuse an unnamed proposed plan (must NOT mutate continuationChainCount to 99).
    expect(entry(sessionKey)).toMatchObject({
      sessionId: "session-r5-c2",
      continuationChainId: "chain-r5-c2",
      continuationChainCount: 0,
      continuationChainTokens: 200,
    });
  });

  it("reconciles an unknown-outcome paying intent to held without charging a replacement chain across restart and direct replay", async () => {
    const { prepareSubagentContinuationAccounting } =
      await import("../../agents/subagent-announce.continuation.accounting.js");
    const { continuationFoldEventCohortId } = await import("./delegate-fold-payment.js");
    const requesterKey = "agent:main:main";
    await seedChild(requesterKey);

    const sessionKey = "agent:main:subagent:fold-r5-unknown-outcome-replacement";
    const cohortId = continuationFoldEventCohortId(sessionKey, "run-r5-unknown");
    await upsertSessionEntryCore(
      { ...chargeScope(sessionKey), agentId: "main" },
      {
        sessionId: "session-r5-orig-u",
        continuationChainId: "chain-r5-orig-u",
        continuationChainCount: 1,
        continuationChainStartedAt: 1_700_000_000_000,
        continuationChainTokens: BASE_TOKENS,
      },
    );
    const row = await enqueuePendingDelegate(sessionKey, { task: "U", originRunId: "run-u" });
    await annotateQueuedDelegatesChainTokensFold(
      sessionKey,
      500,
      { queuedCreatedAtOrBefore: 0, queuedOriginRunIds: ["run-u"] },
      cohortId,
    );
    // Dead payer recorded `paying` intent; original charge outcome is UNKNOWN.
    await deadPayerIntent(sessionKey, [row.recordId]);

    // Replacement chain is now present at the same sessionKey.
    await upsertSessionEntryCore(
      { ...chargeScope(sessionKey), agentId: "main" },
      {
        sessionId: "session-r5-new-u",
        continuationChainId: "chain-r5-new-u",
        continuationChainCount: 0,
        continuationChainStartedAt: 1_700_000_999_000,
        continuationChainTokens: 200,
        continuationChainFoldReceipts: [],
        inputTokens: 500,
        outputTokens: 0,
      },
    );

    // 1. Restart reconciles the ORIGINAL operation to durable `held`, never charging the replacement.
    await restart();
    expect(entry(sessionKey)).toMatchObject({
      sessionId: "session-r5-new-u",
      continuationChainId: "chain-r5-new-u",
      continuationChainTokens: 200,
    });
    expect(entry(sessionKey)?.continuationChainFoldReceipts ?? []).toEqual([]);
    expect(await cohortStates()).toContainEqual([cohortId, "held"]);

    // 2. Direct completion replay after restart also sees durable `held` and never charges replacement.
    await prepareSubagentContinuationAccounting({
      enabled: true,
      childSessionKey: sessionKey,
      childRunId: "run-r5-unknown",
      requesterSessionKey: requesterKey,
      task: "[continuation:chain-hop:2] work",
      queueCutoff: {},
      cfg: {},
      loadEntry: (key) => entry(key),
      invalidateSessionEntry: () => {},
    });
    expect(entry(sessionKey)?.continuationChainTokens).toBe(200);
    expect(entry(sessionKey)?.continuationChainFoldReceipts ?? []).toEqual([]);
    expect(await cohortStates()).toContainEqual([cohortId, "held"]);
  });

  // --- r5b4 Round 6 controls (Astra R5 exact-head HOLD items) ---

  it("increments requester only after child witness/receipt is durable, never on replay, and settles an already-receipted unpaid crash image", async () => {
    const { prepareSubagentContinuationAccounting } =
      await import("../../agents/subagent-announce.continuation.accounting.js");
    const { annotateContinuationFoldCohort } = await import("./custody/custody-store.js");
    const { continuationFoldEventCohortId } = await import("./delegate-fold-payment.js");

    // 1. Witness lookup failure must NOT increment requester before lookup.
    const req1 = "agent:main:requester-r6-lookup";
    const child1 = "agent:main:subagent:r6-lookup-child";
    await seedChild(req1);
    await upsertSessionEntryCore(
      { ...chargeScope(child1), agentId: "main" },
      {
        sessionId: "s-r6-1",
        continuationChainId: "c-r6-1",
        continuationChainCount: 1,
        continuationChainStartedAt: 1_700_000_000_000,
        continuationChainTokens: BASE_TOKENS,
        inputTokens: 500,
        outputTokens: 0,
      },
    );
    sessionGates.failNextAnnotateFoldFor = child1;
    await prepareSubagentContinuationAccounting({
      enabled: true,
      childSessionKey: child1,
      childRunId: "run-r6-1",
      childSessionIdentity: { sessionId: "s-r6-1", continuationChainId: "c-r6-1" },
      childUsageTokens: 500,
      requesterSessionKey: req1,
      task: "[continuation:chain-hop:2] work",
      queueCutoff: {},
      cfg: {},
      loadEntry: (key) => entry(key),
      invalidateSessionEntry: () => {},
    });
    expect(entry(req1)?.continuationChainTokens).toBe(BASE_TOKENS);

    // 2. Original announce increments requester once (1000->1500); replays after replacement do NOT increment requester again.
    const req2 = "agent:main:requester-r6-replay";
    const child2 = "agent:main:subagent:r6-replay-child";
    await seedChild(req2);
    await upsertSessionEntryCore(
      { ...chargeScope(child2), agentId: "main" },
      {
        sessionId: "s-r6-2a",
        continuationChainId: "c-r6-2a",
        continuationChainCount: 1,
        continuationChainStartedAt: 1_700_000_000_000,
        continuationChainTokens: BASE_TOKENS,
        inputTokens: 500,
        outputTokens: 0,
      },
    );
    await prepareSubagentContinuationAccounting({
      enabled: true,
      childSessionKey: child2,
      childRunId: "run-r6-2",
      childSessionIdentity: { sessionId: "s-r6-2a", continuationChainId: "c-r6-2a" },
      childUsageTokens: 500,
      requesterSessionKey: req2,
      task: "[continuation:chain-hop:2] work",
      queueCutoff: {},
      cfg: {},
      loadEntry: (key) => entry(key),
      invalidateSessionEntry: () => {},
    });
    expect(entry(req2)?.continuationChainTokens).toBe(BASE_TOKENS + 500);
    expect(entry(child2)?.continuationChainTokens).toBe(BASE_TOKENS + 500);

    await upsertSessionEntryCore(
      { ...chargeScope(child2), agentId: "main" },
      {
        sessionId: "s-r6-2b",
        continuationChainId: "c-r6-2b",
        continuationChainCount: 0,
        continuationChainStartedAt: 1_700_000_999_000,
        continuationChainTokens: 200,
        continuationChainFoldReceipts: [],
        inputTokens: 500,
        outputTokens: 0,
      },
    );
    await prepareSubagentContinuationAccounting({
      enabled: true,
      childSessionKey: child2,
      childRunId: "run-r6-2",
      childSessionIdentity: { sessionId: "s-r6-2a", continuationChainId: "c-r6-2a" },
      childUsageTokens: 500,
      requesterSessionKey: req2,
      task: "[continuation:chain-hop:2] work",
      queueCutoff: {},
      cfg: {},
      loadEntry: (key) => entry(key),
      invalidateSessionEntry: () => {},
    });
    expect(entry(req2)?.continuationChainTokens).toBe(BASE_TOKENS + 500);
    expect(entry(child2)?.continuationChainTokens).toBe(200);

    // 3. R4 crash image: `unpaid` cohort for 500 + exact 500 receipt already on matching entry;
    //    replay reporting 700 must settle original to `paid` (not `held`) with tokens staying 1,500.
    const req3 = "agent:main:requester-r6-settled-image";
    const child3 = "agent:main:subagent:r6-settled-image";
    const cohort3 = continuationFoldEventCohortId(child3, "run-r6-3");
    await seedChild(req3);
    await upsertSessionEntryCore(
      { ...chargeScope(child3), agentId: "main" },
      {
        sessionId: "s-r6-3",
        continuationChainId: "c-r6-3",
        continuationChainCount: 1,
        continuationChainStartedAt: 1_700_000_000_000,
        continuationChainTokens: BASE_TOKENS,
        inputTokens: 700,
        outputTokens: 0,
      },
    );
    await annotateContinuationFoldCohort({
      ownerSessionKey: child3,
      cohortId: cohort3,
      amount: 500,
      records: [],
      targetSessionId: "s-r6-3",
      targetChainId: "c-r6-3",
      now: Date.now(),
    });
    await chargeContinuationChainFold(chargeScope(child3), [{ cohortId: cohort3, amount: 500 }]);
    await prepareSubagentContinuationAccounting({
      enabled: true,
      childSessionKey: child3,
      childRunId: "run-r6-3",
      childSessionIdentity: { sessionId: "s-r6-3", continuationChainId: "c-r6-3" },
      childUsageTokens: 700,
      requesterSessionKey: req3,
      task: "[continuation:chain-hop:2] work",
      queueCutoff: {},
      cfg: {},
      loadEntry: (key) => entry(key),
      invalidateSessionEntry: () => {},
    });
    expect(entry(child3)?.continuationChainTokens).toBe(BASE_TOKENS + 500);
    expect(await cohortStates()).toContainEqual([cohort3, "paid"]);
  });

  it("commits lookup-failure hold atomically in one transaction so a crash cannot leave an unpaid row", async () => {
    const { prepareSubagentContinuationAccounting } =
      await import("../../agents/subagent-announce.continuation.accounting.js");
    const { continuationFoldEventCohortId } = await import("./delegate-fold-payment.js");
    const req = "agent:main:requester-r6-atomic-hold";
    const child = "agent:main:subagent:r6-atomic-hold";
    const cohortId = continuationFoldEventCohortId(child, "run-r6-atomic");
    await seedChild(req);
    await upsertSessionEntryCore(
      { ...chargeScope(child), agentId: "main" },
      {
        sessionId: "s-r6-atomic",
        continuationChainId: "c-r6-atomic",
        continuationChainCount: 1,
        continuationChainStartedAt: 1_700_000_000_000,
        continuationChainTokens: BASE_TOKENS,
        inputTokens: 500,
        outputTokens: 0,
      },
    );
    // Lookup+annotate fails AND any separate second-step release write would fail/crash:
    sessionGates.failNextAnnotateFoldFor = child;
    sessionGates.failNextReleaseFold = true;

    await prepareSubagentContinuationAccounting({
      enabled: true,
      childSessionKey: child,
      childRunId: "run-r6-atomic",
      childSessionIdentity: { sessionId: "s-r6-atomic", continuationChainId: "c-r6-atomic" },
      childUsageTokens: 500,
      requesterSessionKey: req,
      task: "[continuation:chain-hop:2] work",
      queueCutoff: {},
      cfg: {},
      loadEntry: (key) => entry(key),
      invalidateSessionEntry: () => {},
    });

    // Cohort must ALREADY be `held` from the single atomic insert, never `unpaid`.
    expect(await cohortStates()).toContainEqual([cohortId, "held"]);
    await restart();
    expect(entry(child)?.continuationChainTokens).toBe(BASE_TOKENS);
  });

  it("does not double-count spawn budget when witness lookup fails on an already-paid child", async () => {
    const { prepareSubagentContinuationAccounting } =
      await import("../../agents/subagent-announce.continuation.accounting.js");
    const req = "agent:main:requester-r6-paid-lookup";
    const child = "agent:main:subagent:r6-paid-lookup";
    await seedChild(req);
    await upsertSessionEntryCore(
      { ...chargeScope(child), agentId: "main" },
      {
        sessionId: "s-r6-paid",
        continuationChainId: "c-r6-paid",
        continuationChainCount: 1,
        continuationChainStartedAt: 1_700_000_000_000,
        continuationChainTokens: BASE_TOKENS,
        inputTokens: 500,
        outputTokens: 0,
      },
    );
    // First announce pays and records durable `paid` witness (child tokens = 1,500).
    await prepareSubagentContinuationAccounting({
      enabled: true,
      childSessionKey: child,
      childRunId: "run-r6-paid",
      childSessionIdentity: { sessionId: "s-r6-paid", continuationChainId: "c-r6-paid" },
      childUsageTokens: 500,
      requesterSessionKey: req,
      task: "[continuation:chain-hop:2] work",
      queueCutoff: {},
      cfg: {},
      loadEntry: (key) => entry(key),
      invalidateSessionEntry: () => {},
    });
    expect(entry(child)?.continuationChainTokens).toBe(BASE_TOKENS + 500);

    // Replay hits a witness lookup/annotate failure on the already-paid child: spawn basis must stay 1,500 (not 2,000).
    sessionGates.failNextAnnotateFoldFor = child;
    const replay = await prepareSubagentContinuationAccounting({
      enabled: true,
      childSessionKey: child,
      childRunId: "run-r6-paid",
      childSessionIdentity: { sessionId: "s-r6-paid", continuationChainId: "c-r6-paid" },
      childUsageTokens: 500,
      requesterSessionKey: req,
      task: "[continuation:chain-hop:2] work",
      queueCutoff: {},
      cfg: {},
      loadEntry: (key) => entry(key),
      invalidateSessionEntry: () => {},
    });
    const spawnState = await replay.buildChildContinuationSpawnState(2);
    expect(replay.childChainTokensToFold).toBe(0);
    expect(spawnState.tokens).toBe(BASE_TOKENS + 500);
  });

  // --- r5b4 Round 7 controls (Astra R6 SIGKILL + reopen HOLD items) ---

  it("transitions an EXISTING unpaid cohort to held atomically on initialState:'held' so reopen never charges it", async () => {
    const { annotateContinuationFoldCohort } = await import("./custody/custody-store.js");
    const sessionKey = "agent:main:subagent:r7-existing-unpaid-hold";
    await seedChild(sessionKey);
    const current = expectDefined(entry(sessionKey), "child entry");
    const cohortId = "continuation-fold-r7-existing-unpaid";
    // Existing `unpaid` cohort committed earlier.
    await annotateContinuationFoldCohort({
      ownerSessionKey: sessionKey,
      cohortId,
      amount: 500,
      records: [],
      targetSessionId: current.sessionId,
      targetChainId: current.continuationChainId,
      now: Date.now(),
    });
    expect(await cohortStates()).toContainEqual([cohortId, "unpaid"]);

    // Lookup-failure hold on the EXISTING unpaid row must atomically transition it to `held`.
    const res = await annotateContinuationFoldCohort({
      ownerSessionKey: sessionKey,
      cohortId,
      amount: 500,
      records: [],
      initialState: "held",
      initialPayer: "witness-lookup-failed",
      targetSessionId: current.sessionId,
      targetChainId: current.continuationChainId,
      now: Date.now(),
    });
    expect(res).toMatchObject({ outcome: "exists", cohortId, existingState: "held" });

    // Reopen real SQLite state DB and run recovery: must stay `held` and NOT charge 1000->1500.
    resetContinuationCustodyProjection();
    await closeOpenClawStateDatabaseAsync();
    await hydrateContinuationCustody();
    await restart();

    expect(await cohortStates()).toContainEqual([cohortId, "held"]);
    expect(entry(sessionKey)?.continuationChainTokens).toBe(BASE_TOKENS);
  });

  it("recovers requester settlement after kill post-child-settle pre-requester-write, and uses exact child-paid amount on interleaved 500/700 announces", async () => {
    const { prepareSubagentContinuationAccounting } =
      await import("../../agents/subagent-announce.continuation.accounting.js");
    const reqKey = "agent:main:requester-r7-kill-requester";
    const childKey = "agent:main:subagent:r7-kill-child";
    await seedChild(reqKey);
    await upsertSessionEntryCore(
      { ...chargeScope(childKey), agentId: "main" },
      {
        sessionId: "s-r7-child",
        continuationChainId: "c-r7-child",
        continuationChainCount: 1,
        continuationChainStartedAt: 1_700_000_000_000,
        continuationChainTokens: BASE_TOKENS,
        inputTokens: 500,
        outputTokens: 0,
      },
    );

    // Simulate process death right after child settlement, before requester write lands.
    sessionGates.failNextCostWriteFor = reqKey;
    await prepareSubagentContinuationAccounting({
      enabled: true,
      childSessionKey: childKey,
      childRunId: "run-r7-kill",
      childSessionIdentity: { sessionId: "s-r7-child", continuationChainId: "c-r7-child" },
      childUsageTokens: 500,
      requesterSessionKey: reqKey,
      task: "[continuation:chain-hop:2] work",
      queueCutoff: {},
      cfg: {},
      loadEntry: (key) => entry(key),
      invalidateSessionEntry: () => {},
    });
    expect(entry(childKey)?.continuationChainTokens).toBe(BASE_TOKENS + 500);
    expect(entry(reqKey)?.continuationChainTokens).toBe(BASE_TOKENS);

    // Reopen real SQLite stores and recover: requester MUST receive the missing 500 exactly once.
    resetContinuationCustodyProjection();
    await closeOpenClawStateDatabaseAsync();
    await hydrateContinuationCustody();
    await restart();

    expect(entry(childKey)?.continuationChainTokens).toBe(BASE_TOKENS + 500);
    expect(entry(reqKey)?.continuationChainTokens).toBe(BASE_TOKENS + 500);

    // Second restart + direct replay must NOT double-charge either child or requester.
    await restart();
    await prepareSubagentContinuationAccounting({
      enabled: true,
      childSessionKey: childKey,
      childRunId: "run-r7-kill",
      childSessionIdentity: { sessionId: "s-r7-child", continuationChainId: "c-r7-child" },
      childUsageTokens: 500,
      requesterSessionKey: reqKey,
      task: "[continuation:chain-hop:2] work",
      queueCutoff: {},
      cfg: {},
      loadEntry: (key) => entry(key),
      invalidateSessionEntry: () => {},
    });
    expect(entry(childKey)?.continuationChainTokens).toBe(BASE_TOKENS + 500);
    expect(entry(reqKey)?.continuationChainTokens).toBe(BASE_TOKENS + 500);

    // Interleaved announces reporting 500 and 700: child gets 500, requester MUST get 500 (never 700).
    const req2 = "agent:main:requester-r7-interleave";
    const child2 = "agent:main:subagent:r7-interleave-child";
    await seedChild(req2);
    await upsertSessionEntryCore(
      { ...chargeScope(child2), agentId: "main" },
      {
        sessionId: "s-r7-int",
        continuationChainId: "c-r7-int",
        continuationChainCount: 1,
        continuationChainStartedAt: 1_700_000_000_000,
        continuationChainTokens: BASE_TOKENS,
        inputTokens: 500,
        outputTokens: 0,
      },
    );
    const { annotateContinuationFoldCohort } = await import("./custody/custody-store.js");
    const { continuationFoldEventCohortId } = await import("./delegate-fold-payment.js");
    const intCohort = continuationFoldEventCohortId(child2, "run-r7-int");
    await annotateContinuationFoldCohort({
      ownerSessionKey: child2,
      cohortId: intCohort,
      amount: 500,
      records: [],
      targetSessionId: "s-r7-int",
      targetChainId: "c-r7-int",
      now: Date.now(),
    });
    // Second announce reports 700 while durable child intent is 500:
    await upsertSessionEntryCore(
      { ...chargeScope(child2), agentId: "main" },
      { inputTokens: 700, outputTokens: 0 },
    );
    await prepareSubagentContinuationAccounting({
      enabled: true,
      childSessionKey: child2,
      childRunId: "run-r7-int",
      childSessionIdentity: { sessionId: "s-r7-int", continuationChainId: "c-r7-int" },
      childUsageTokens: 700,
      requesterSessionKey: req2,
      task: "[continuation:chain-hop:2] work",
      queueCutoff: {},
      cfg: {},
      loadEntry: (key) => entry(key),
      invalidateSessionEntry: () => {},
    });
    expect(entry(req2)?.continuationChainTokens).toBe(BASE_TOKENS);
  });

  it("recovers requester settlement and preserves existing-unpaid hold across real SIGKILL + SQLite reopen", async () => {
    const { spawn } = await import("node:child_process");
    const { closeOpenClawAgentDatabasesForTestAsync } =
      await import("../../state/openclaw-agent-db-lifecycle.js");
    const { continuationFoldEventCohortId, continuationFoldRequesterCohortId } =
      await import("./delegate-fold-payment.js");

    const stateDir = expectDefined(process.env.OPENCLAW_STATE_DIR, "OPENCLAW_STATE_DIR");
    const reqKey = "agent:main:requester-r7-sigkill";
    const childKey = "agent:main:subagent:r7-sigkill-child";
    const existingKey = "agent:main:subagent:r7-sigkill-existing-unpaid";
    const existingCohort = "continuation-fold-r7-sigkill-existing";

    await seedChild(reqKey);
    await seedChild(childKey);
    await seedChild(existingKey);
    const existingEntry = expectDefined(entry(existingKey), "existing entry");
    const { annotateContinuationFoldCohort } = await import("./custody/custody-store.js");
    await annotateContinuationFoldCohort({
      ownerSessionKey: existingKey,
      cohortId: existingCohort,
      amount: 500,
      records: [],
      targetSessionId: existingEntry.sessionId,
      targetChainId: existingEntry.continuationChainId,
      now: Date.now(),
    });
    // Close handles in parent so the child process owns the real SQLite stores exclusively.
    resetContinuationCustodyProjection();
    await closeOpenClawStateDatabaseAsync();
    await closeOpenClawAgentDatabasesForTestAsync();

    // Child process commits: (1) paired (child, requester) cohorts + settles child ONLY (no requester write yet),
    // and (2) atomic `initialState: "held"` on the existing `unpaid` cohort — then prints READY and waits for SIGKILL.
    const script = `
      import { resolveSessionStorePathCore } from "./src/config/sessions/paths.js";
      import { loadSessionEntry } from "./src/config/sessions/session-accessor.js";
      import { hydrateContinuationCustody, annotateContinuationFoldCohort } from "./src/auto-reply/continuation/custody/custody-store.js";
      import {
        continuationFoldEventCohortId,
        continuationFoldRequesterCohortId,
        payContinuationFoldCohorts,
      } from "./src/auto-reply/continuation/delegate-fold-payment.js";
      await hydrateContinuationCustody();
      const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });
      const read = (sessionKey) => loadSessionEntry({ hydrateSkillPromptRefs: false, readConsistency: "latest", sessionKey, storePath });
      const child = read(${JSON.stringify(childKey)});
      const req = read(${JSON.stringify(reqKey)});
      const existing = read(${JSON.stringify(existingKey)});
      const childCohort = continuationFoldEventCohortId(${JSON.stringify(childKey)}, "run-r7-sigkill");
      const reqCohort = continuationFoldRequesterCohortId(${JSON.stringify(childKey)}, "run-r7-sigkill");
      await annotateContinuationFoldCohort({
        ownerSessionKey: ${JSON.stringify(childKey)},
        cohortId: childCohort,
        amount: 500,
        records: [],
        targetSessionId: child.sessionId,
        targetChainId: child.continuationChainId,
        requesterCohort: {
          cohortId: reqCohort,
          ownerSessionKey: ${JSON.stringify(reqKey)},
          targetSessionId: req.sessionId,
          targetChainId: req.continuationChainId,
        },
        now: Date.now(),
      });
      await payContinuationFoldCohorts({
        scope: { sessionKey: ${JSON.stringify(childKey)}, storePath, agentId: "main" },
        cohortIds: [childCohort],
        expectedTarget: { sessionId: child.sessionId, chainId: child.continuationChainId },
      });
      await annotateContinuationFoldCohort({
        ownerSessionKey: ${JSON.stringify(existingKey)},
        cohortId: ${JSON.stringify(existingCohort)},
        amount: 500,
        records: [],
        initialState: "held",
        initialPayer: "witness-lookup-failed",
        targetSessionId: existing.sessionId,
        targetChainId: existing.continuationChainId,
        now: Date.now(),
      });
      process.stdout.write("READY_FOR_SIGKILL\\n");
      setInterval(() => {}, 60_000);
    `;

    const proc = spawn(
      "node",
      ["--import", "./scripts/tsx.mjs", "--input-type=module", "-e", script],
      {
        cwd: process.cwd(),
        env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const exitSignal = await new Promise<NodeJS.Signals | null>((resolve, reject) => {
      let stdout = "";
      let stderr = "";
      proc.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
        if (stdout.includes("READY_FOR_SIGKILL")) {
          proc.kill("SIGKILL");
        }
      });
      proc.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      proc.on("error", reject);
      proc.on("exit", (_code, signal) => {
        if (signal !== "SIGKILL") {
          reject(new Error(`child exited without SIGKILL (signal=${signal}): ${stderr}`));
          return;
        }
        resolve(signal);
      });
    });
    expect(exitSignal).toBe("SIGKILL");

    // Reopen the EXACT SAME real SQLite state and agent DBs in this fresh process and run recovery.
    await hydrateContinuationCustody();
    expect(entry(childKey)?.continuationChainTokens).toBe(BASE_TOKENS + 500);
    expect(entry(reqKey)?.continuationChainTokens).toBe(BASE_TOKENS);

    // Advance the test's fake Date past the real child process's commit timestamp (boot happens after crash).
    vi.setSystemTime(Math.max(Date.now(), Date.now()) + 120_000);
    await restart();

    // 1. Requester received its missing 500 exactly once via recovery; both child & requester are 1,500 and `paid`.
    expect(entry(childKey)?.continuationChainTokens).toBe(BASE_TOKENS + 500);
    expect(entry(reqKey)?.continuationChainTokens).toBe(BASE_TOKENS + 500);
    const states = await cohortStates();
    expect(states).toContainEqual([
      continuationFoldEventCohortId(childKey, "run-r7-sigkill"),
      "paid",
    ]);
    expect(states).toContainEqual([
      continuationFoldRequesterCohortId(childKey, "run-r7-sigkill"),
      "paid",
    ]);
    // 2. Existing unpaid row transitioned atomically to `held` survived SIGKILL + reopen without being charged.
    expect(states).toContainEqual([existingCohort, "held"]);
    expect(entry(existingKey)?.continuationChainTokens).toBe(BASE_TOKENS);
  });

  // --- r5b4 Round 8 controls (Astra R7 6-boundary SIGKILL table) ---

  it("never pays a paired requester cohort when the child cohort is held (existing-unpaid hold or unknown-outcome replacement)", async () => {
    const { annotateContinuationFoldCohort } = await import("./custody/custody-store.js");
    const { continuationFoldEventCohortId, continuationFoldRequesterCohortId } =
      await import("./delegate-fold-payment.js");

    // Row 2: existing `unpaid` child + paired `unpaid` requester -> atomic `initialState: "held"`
    // must hold BOTH child and requester so recovery pays NEITHER.
    const req2 = "agent:main:requester-r8-row2";
    const child2 = "agent:main:subagent:r8-row2-child";
    await seedChild(req2);
    await seedChild(child2);
    const req2Entry = expectDefined(entry(req2), "req2");
    const child2Entry = expectDefined(entry(child2), "child2");
    const c2 = continuationFoldEventCohortId(child2, "run-r8-row2");
    const r2 = continuationFoldRequesterCohortId(child2, "run-r8-row2");
    await annotateContinuationFoldCohort({
      ownerSessionKey: child2,
      cohortId: c2,
      amount: 500,
      records: [],
      targetSessionId: child2Entry.sessionId,
      targetChainId: child2Entry.continuationChainId,
      requesterCohort: {
        cohortId: r2,
        ownerSessionKey: req2,
        targetSessionId: req2Entry.sessionId,
        targetChainId: req2Entry.continuationChainId,
      },
      now: Date.now(),
    });
    await annotateContinuationFoldCohort({
      ownerSessionKey: child2,
      cohortId: c2,
      amount: 500,
      records: [],
      initialState: "held",
      initialPayer: "witness-lookup-failed",
      targetSessionId: child2Entry.sessionId,
      targetChainId: child2Entry.continuationChainId,
      now: Date.now(),
    });
    await restart();
    expect(entry(child2)?.continuationChainTokens).toBe(BASE_TOKENS);
    expect(entry(req2)?.continuationChainTokens).toBe(BASE_TOKENS);
    expect(await cohortStates()).toContainEqual([c2, "held"]);
    expect(await cohortStates()).toContainEqual([r2, "held"]);

    // Rows 4-5: child `paying` + paired `unpaid` requester + replacement child ->
    // recovery holds BOTH child AND requester (requester MUST NOT be paid without a paid child).
    const req4 = "agent:main:requester-r8-row4";
    const child4 = "agent:main:subagent:r8-row4-child";
    await seedChild(req4);
    await seedChild(child4);
    const req4Entry = expectDefined(entry(req4), "req4");
    const child4Entry = expectDefined(entry(child4), "child4");
    const c4 = continuationFoldEventCohortId(child4, "run-r8-row4");
    const r4 = continuationFoldRequesterCohortId(child4, "run-r8-row4");
    await annotateContinuationFoldCohort({
      ownerSessionKey: child4,
      cohortId: c4,
      amount: 500,
      records: [],
      targetSessionId: child4Entry.sessionId,
      targetChainId: child4Entry.continuationChainId,
      requesterCohort: {
        cohortId: r4,
        ownerSessionKey: req4,
        targetSessionId: req4Entry.sessionId,
        targetChainId: req4Entry.continuationChainId,
      },
      now: Date.now(),
    });
    await claimContinuationFoldPayment({
      ownerSessionKey: child4,
      recordIds: [],
      cohortIds: [c4],
      excludeCohortIds: [],
      payer: "dead-payer-row4",
      targetSessionId: child4Entry.sessionId,
      targetChainId: child4Entry.continuationChainId,
      now: Date.now(),
    });
    // Replace child before restart:
    await upsertSessionEntryCore(
      { ...chargeScope(child4), agentId: "main" },
      {
        sessionId: "s-r8-replacement",
        continuationChainId: "c-r8-replacement",
        continuationChainCount: 0,
        continuationChainStartedAt: 1_700_000_999_000,
        continuationChainTokens: 200,
        continuationChainFoldReceipts: [],
      },
    );
    await restart();
    expect(entry(child4)?.continuationChainTokens).toBe(200);
    expect(entry(req4)?.continuationChainTokens).toBe(BASE_TOKENS);
    expect(await cohortStates()).toContainEqual([c4, "held"]);
    expect(await cohortStates()).toContainEqual([r4, "held"]);
  });

  it("returns parentChainTokensToFold === 0 when replaying an already-paid child+requester pair", async () => {
    const { prepareSubagentContinuationAccounting } =
      await import("../../agents/subagent-announce.continuation.accounting.js");
    const req = "agent:main:requester-r8-paid-replay";
    const child = "agent:main:subagent:r8-paid-replay-child";
    await seedChild(req);
    await upsertSessionEntryCore(
      { ...chargeScope(child), agentId: "main" },
      {
        sessionId: "s-r8-pr",
        continuationChainId: "c-r8-pr",
        continuationChainCount: 1,
        continuationChainStartedAt: 1_700_000_000_000,
        continuationChainTokens: BASE_TOKENS,
        inputTokens: 500,
        outputTokens: 0,
      },
    );
    await prepareSubagentContinuationAccounting({
      enabled: true,
      childSessionKey: child,
      childRunId: "run-r8-pr",
      childSessionIdentity: { sessionId: "s-r8-pr", continuationChainId: "c-r8-pr" },
      childUsageTokens: 500,
      requesterSessionKey: req,
      task: "[continuation:chain-hop:2] work",
      queueCutoff: {},
      cfg: {},
      loadEntry: (key) => entry(key),
      invalidateSessionEntry: () => {},
    });
    expect(entry(req)?.continuationChainTokens).toBe(BASE_TOKENS + 500);
    expect(entry(child)?.continuationChainTokens).toBe(BASE_TOKENS + 500);

    const replay = await prepareSubagentContinuationAccounting({
      enabled: true,
      childSessionKey: child,
      childRunId: "run-r8-pr",
      childSessionIdentity: { sessionId: "s-r8-pr", continuationChainId: "c-r8-pr" },
      childUsageTokens: 500,
      requesterSessionKey: req,
      task: "[continuation:chain-hop:2] work",
      queueCutoff: {},
      cfg: {},
      loadEntry: (key) => entry(key),
      invalidateSessionEntry: () => {},
    });
    expect(replay.parentChainTokensToFold).toBe(0);
    expect(replay.childChainTokensToFold).toBe(0);
  });

  it("proves all six SIGKILL + real SQLite reopen boundaries (child identity + matching requester debit)", async () => {
    const { spawn } = await import("node:child_process");
    const { closeOpenClawAgentDatabasesForTestAsync } =
      await import("../../state/openclaw-agent-db-lifecycle.js");
    const { prepareSubagentContinuationAccounting } =
      await import("../../agents/subagent-announce.continuation.accounting.js");
    const { continuationFoldEventCohortId, continuationFoldRequesterCohortId } =
      await import("./delegate-fold-payment.js");
    const { annotateContinuationFoldCohort } = await import("./custody/custody-store.js");

    const stateDir = expectDefined(process.env.OPENCLAW_STATE_DIR, "OPENCLAW_STATE_DIR");
    const pair = (n: number) => ({
      req: `agent:main:requester-r8-b${n}`,
      child: `agent:main:subagent:r8-b${n}-child`,
      run: `run-r8-b${n}`,
      c: continuationFoldEventCohortId(`agent:main:subagent:r8-b${n}-child`, `run-r8-b${n}`),
      r: continuationFoldRequesterCohortId(`agent:main:subagent:r8-b${n}-child`, `run-r8-b${n}`),
    });
    const [b1, b2, b3, b4, b5, b6] = [1, 2, 3, 4, 5, 6].map(pair) as [
      ReturnType<typeof pair>,
      ReturnType<typeof pair>,
      ReturnType<typeof pair>,
      ReturnType<typeof pair>,
      ReturnType<typeof pair>,
      ReturnType<typeof pair>,
    ];
    for (const b of [b1, b2, b3, b4, b5, b6]) {
      await seedChild(b.req);
      await seedChild(b.child);
    }
    const b2Child = expectDefined(entry(b2.child), "b2 child");
    const b2Req = expectDefined(entry(b2.req), "b2 req");
    await annotateContinuationFoldCohort({
      ownerSessionKey: b2.child,
      cohortId: b2.c,
      amount: 500,
      records: [],
      targetSessionId: b2Child.sessionId,
      targetChainId: b2Child.continuationChainId,
      requesterCohort: {
        cohortId: b2.r,
        ownerSessionKey: b2.req,
        targetSessionId: b2Req.sessionId,
        targetChainId: b2Req.continuationChainId,
      },
      now: Date.now(),
    });

    resetContinuationCustodyProjection();
    await closeOpenClawStateDatabaseAsync();
    await closeOpenClawAgentDatabasesForTestAsync();

    const script = `
      import { resolveSessionStorePathCore } from "./src/config/sessions/paths.js";
      import { loadSessionEntry, upsertSessionEntryCore } from "./src/config/sessions/session-accessor.js";
      import {
        hydrateContinuationCustody,
        annotateContinuationFoldCohort,
        claimContinuationFoldPayment,
      } from "./src/auto-reply/continuation/custody/custody-store.js";
      import {
        continuationFoldReceiptId,
        payContinuationFoldCohorts,
      } from "./src/auto-reply/continuation/delegate-fold-payment.js";
      await hydrateContinuationCustody();
      const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });
      const read = (sessionKey) => loadSessionEntry({ hydrateSkillPromptRefs: false, readConsistency: "latest", sessionKey, storePath });
      const now = Date.now();
      const [b1, b2, b3, b4, b5, b6] = ${JSON.stringify([b1, b2, b3, b4, b5, b6])};

      const e1 = read(b1.child);
      await annotateContinuationFoldCohort({
        ownerSessionKey: b1.child, cohortId: b1.c, amount: 500, records: [],
        initialState: "held", initialPayer: "witness-lookup-failed",
        targetSessionId: e1.sessionId, targetChainId: e1.continuationChainId, now,
      });

      const e2 = read(b2.child);
      await annotateContinuationFoldCohort({
        ownerSessionKey: b2.child, cohortId: b2.c, amount: 500, records: [],
        initialState: "held", initialPayer: "witness-lookup-failed",
        targetSessionId: e2.sessionId, targetChainId: e2.continuationChainId, now,
      });

      const e3c = read(b3.child), e3r = read(b3.req);
      await annotateContinuationFoldCohort({
        ownerSessionKey: b3.child, cohortId: b3.c, amount: 500, records: [],
        targetSessionId: e3c.sessionId, targetChainId: e3c.continuationChainId,
        requesterCohort: { cohortId: b3.r, ownerSessionKey: b3.req, targetSessionId: e3r.sessionId, targetChainId: e3r.continuationChainId },
        now,
      });

      const e4c = read(b4.child), e4r = read(b4.req);
      await annotateContinuationFoldCohort({
        ownerSessionKey: b4.child, cohortId: b4.c, amount: 500, records: [],
        targetSessionId: e4c.sessionId, targetChainId: e4c.continuationChainId,
        requesterCohort: { cohortId: b4.r, ownerSessionKey: b4.req, targetSessionId: e4r.sessionId, targetChainId: e4r.continuationChainId },
        now,
      });
      await claimContinuationFoldPayment({
        ownerSessionKey: b4.child, recordIds: [], cohortIds: [b4.c], excludeCohortIds: [],
        payer: "sigkill-b4", targetSessionId: e4c.sessionId, targetChainId: e4c.continuationChainId, now,
      });

      const e5c = read(b5.child), e5r = read(b5.req);
      await annotateContinuationFoldCohort({
        ownerSessionKey: b5.child, cohortId: b5.c, amount: 500, records: [],
        targetSessionId: e5c.sessionId, targetChainId: e5c.continuationChainId,
        requesterCohort: { cohortId: b5.r, ownerSessionKey: b5.req, targetSessionId: e5r.sessionId, targetChainId: e5r.continuationChainId },
        now,
      });
      await claimContinuationFoldPayment({
        ownerSessionKey: b5.child, recordIds: [], cohortIds: [b5.c], excludeCohortIds: [],
        payer: "sigkill-b5", targetSessionId: e5c.sessionId, targetChainId: e5c.continuationChainId, now,
      });
      await upsertSessionEntryCore(
        { sessionKey: b5.child, storePath, agentId: "main" },
        {
          continuationChainTokens: (e5c.continuationChainTokens ?? 0) + 500,
          continuationChainFoldReceipts: [
            continuationFoldReceiptId({
              cohortId: b5.c,
              sessionId: e5c.sessionId,
              chainId: e5c.continuationChainId,
              amount: 500,
            }),
          ],
        },
      );

      const e6c = read(b6.child), e6r = read(b6.req);
      await annotateContinuationFoldCohort({
        ownerSessionKey: b6.child, cohortId: b6.c, amount: 500, records: [],
        targetSessionId: e6c.sessionId, targetChainId: e6c.continuationChainId,
        requesterCohort: { cohortId: b6.r, ownerSessionKey: b6.req, targetSessionId: e6r.sessionId, targetChainId: e6r.continuationChainId },
        now,
      });
      await payContinuationFoldCohorts({
        scope: { sessionKey: b6.child, storePath, agentId: "main" },
        cohortIds: [b6.c],
        expectedTarget: { sessionId: e6c.sessionId, chainId: e6c.continuationChainId },
      });

      process.stdout.write("READY_FOR_SIGKILL\\n");
      setInterval(() => {}, 60_000);
    `;

    const proc = spawn(
      "node",
      ["--import", "./scripts/tsx.mjs", "--input-type=module", "-e", script],
      {
        cwd: process.cwd(),
        env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const exitSignal = await new Promise<NodeJS.Signals | null>((resolve, reject) => {
      let stdout = "";
      let stderr = "";
      proc.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
        if (stdout.includes("READY_FOR_SIGKILL")) {
          proc.kill("SIGKILL");
        }
      });
      proc.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      proc.on("error", reject);
      proc.on("exit", (_code, signal) => {
        if (signal !== "SIGKILL") {
          reject(new Error(`child exited without SIGKILL (signal=${signal}): ${stderr}`));
          return;
        }
        resolve(signal);
      });
    });
    expect(exitSignal).toBe("SIGKILL");

    await hydrateContinuationCustody();
    for (const b of [b3, b4, b5]) {
      await upsertSessionEntryCore(
        { ...chargeScope(b.child), agentId: "main" },
        {
          sessionId: `s-rep-${b.run}`,
          continuationChainId: `c-rep-${b.run}`,
          continuationChainCount: 0,
          continuationChainStartedAt: 1_700_000_999_000,
          continuationChainTokens: 200,
          continuationChainFoldReceipts: [],
          inputTokens: 500,
          outputTokens: 0,
        },
      );
    }

    vi.setSystemTime(Date.now() + 120_000);
    await restart();
    for (const b of [b3, b4, b5, b6]) {
      await prepareSubagentContinuationAccounting({
        enabled: true,
        childSessionKey: b.child,
        childRunId: b.run,
        requesterSessionKey: b.req,
        task: "[continuation:chain-hop:2] work",
        queueCutoff: {},
        cfg: {},
        loadEntry: (key) => entry(key),
        invalidateSessionEntry: () => {},
      });
    }
    await restart();

    const states = await cohortStates();
    // B1: new row, failed lookup -> held, child 1000
    expect(states).toContainEqual([b1.c, "held"]);
    expect(entry(b1.child)?.continuationChainTokens).toBe(BASE_TOKENS);
    // B2: existing unpaid pair, failed lookup -> BOTH child & requester held, BOTH 1000
    expect(states).toContainEqual([b2.c, "held"]);
    expect(states).toContainEqual([b2.r, "held"]);
    expect(entry(b2.child)?.continuationChainTokens).toBe(BASE_TOKENS);
    expect(entry(b2.req)?.continuationChainTokens).toBe(BASE_TOKENS);
    // B3, B4, B5: replacements stayed 200/0 receipts; BOTH child & requester held; requester stayed 1000
    for (const b of [b3, b4, b5]) {
      expect(entry(b.child)?.continuationChainTokens).toBe(200);
      expect(entry(b.child)?.continuationChainFoldReceipts ?? []).toEqual([]);
      expect(entry(b.req)?.continuationChainTokens).toBe(BASE_TOKENS);
      expect(states).toContainEqual([b.c, "held"]);
      expect(states).toContainEqual([b.r, "held"]);
    }
    // B6: child settled before requester write -> BOTH child & requester settled to 1500 (`paid`) once
    expect(entry(b6.child)?.continuationChainTokens).toBe(BASE_TOKENS + 500);
    expect(entry(b6.req)?.continuationChainTokens).toBe(BASE_TOKENS + 500);
    expect(states).toContainEqual([b6.c, "paid"]);
    expect(states).toContainEqual([b6.r, "paid"]);
  });

  it("refuses to derive target from replacement occupant after pre-insert SIGKILL or missing durable binding (Row 3)", async () => {
    const { spawn } = await import("node:child_process");
    const { closeOpenClawAgentDatabasesForTestAsync } =
      await import("../../state/openclaw-agent-db-lifecycle.js");
    const { continuationFoldEventCohortId, continuationFoldRequesterCohortId } =
      await import("./delegate-fold-payment.js");
    const stateDir = expectDefined(process.env.OPENCLAW_STATE_DIR, "OPENCLAW_STATE_DIR");
    const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });

    const childKey = "agent:main:subagent:r9-row3-child";
    const reqKey = "agent:main:subagent:r9-row3-req";
    const runId = "run-r9-row3-precommit";
    const childCohortId = continuationFoldEventCohortId(childKey, runId);
    const reqCohortId = continuationFoldRequesterCohortId(childKey, runId);

    const noBindChild = "agent:main:subagent:r9-row3-nobind-child";
    const noBindReq = "agent:main:subagent:r9-row3-nobind-req";
    const noBindRun = "run-r9-row3-nobind";
    const noBindCohortId = continuationFoldEventCohortId(noBindChild, noBindRun);

    for (const [key, sessionId, chainId] of [
      [childKey, "sess-r9-row3-orig", "chain-r9-row3-orig"],
      [reqKey, "sess-r9-row3-req", "chain-r9-row3-req"],
      [noBindChild, "sess-r9-nobind-repl", "chain-r9-nobind-repl"],
      [noBindReq, "sess-r9-nobind-req", "chain-r9-nobind-req"],
    ] as const) {
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey: key, storePath },
        {
          sessionId,
          continuationChainId: chainId,
          updatedAt: Date.now(),
          continuationChainTokens: BASE_TOKENS,
          continuationChainCount: 1,
          continuationChainStartedAt: Date.now() - 10_000,
          inputTokens: 500,
          outputTokens: 0,
        },
      );
    }

    // Real SIGKILL inside a child process AFTER the first empty readCohort and BEFORE INSERT commits
    // (zero row exists in continuation_fold_cohorts on reopen).
    resetContinuationCustodyProjection();
    await closeOpenClawAgentDatabasesForTestAsync();
    const script = [
      'import { DatabaseSync } from "node:sqlite";',
      'import { resolveOpenClawStateSqlitePath } from "./src/state/openclaw-state-db.paths.js";',
      'import { ensureContinuationCustodySchema } from "./src/auto-reply/continuation/custody/custody-store.worker.js";',
      "const db = new DatabaseSync(resolveOpenClawStateSqlitePath());",
      "ensureContinuationCustodySchema(db);",
      `const row = db.prepare("SELECT cohort_id FROM continuation_fold_cohorts WHERE cohort_id = ?").get(${JSON.stringify(childCohortId)});`,
      'if (row !== undefined) { throw new Error("expected empty lookup"); }',
      'process.kill(process.pid, "SIGKILL");',
    ].join("\n");
    const runtime = process.execPath;
    const args = process.versions.bun ? ["-e", script] : ["--import", "tsx", "-e", script];
    const child = spawn(runtime, args, {
      cwd: process.cwd(),
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const exited = await new Promise<{ signal: NodeJS.Signals | null; err: string }>(
      (resolve, reject) => {
        let err = "";
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error(`pre-insert SIGKILL helper timed out: err=${err}`));
        }, 45_000);
        child.stderr.on("data", (chunk: Buffer) => {
          err += chunk.toString("utf8");
        });
        child.on("exit", (_code, signal) => {
          clearTimeout(timer);
          resolve({ signal, err });
        });
      },
    );
    expect(exited.signal, exited.err).toBe("SIGKILL");
    resetContinuationCustodyProjection();
    await closeOpenClawAgentDatabasesForTestAsync();
    // Confirm ZERO row exists in custody after the pre-insert SIGKILL.
    expect(await cohortStates()).not.toContainEqual([childCohortId, expect.anything()]);

    // Replacement takes over childKey BEFORE replay runs.
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey: childKey, storePath },
      {
        sessionId: "sess-r9-row3-replacement",
        continuationChainId: "chain-r9-row3-replacement",
        updatedAt: Date.now() + 1_000,
        continuationChainTokens: 200,
        continuationChainCount: 1,
        continuationChainStartedAt: Date.now(),
        continuationChainFoldReceipts: [],
        inputTokens: 500,
        outputTokens: 0,
      },
    );

    const { prepareSubagentContinuationAccounting } =
      await import("../../agents/subagent-announce.continuation.accounting.js");

    // 1. Replay carrying the run's durable original childSessionIdentity MUST bind to the
    //    original identity and refuse/HOLD the replacement (replacement stays 200, req 1000).
    await prepareSubagentContinuationAccounting({
      enabled: true,
      childSessionKey: childKey,
      childRunId: runId,
      childSessionIdentity: {
        sessionId: "sess-r9-row3-orig",
        continuationChainId: "chain-r9-row3-orig",
      },
      requesterSessionKey: reqKey,
      task: "[continuation:chain-hop:2] work",
      queueCutoff: {},
      cfg: {},
      loadEntry: (key) => entry(key),
      invalidateSessionEntry: () => {},
    });

    // 2. Replay with NO durable childSessionIdentity MUST HOLD without deriving from current occupant.
    await prepareSubagentContinuationAccounting({
      enabled: true,
      childSessionKey: noBindChild,
      childRunId: noBindRun,
      requesterSessionKey: noBindReq,
      task: "[continuation:chain-hop:2] work",
      queueCutoff: {},
      cfg: {},
      loadEntry: (key) => entry(key),
      invalidateSessionEntry: () => {},
    });

    vi.setSystemTime(Date.now() + 120_000);
    await restart();

    const states = await cohortStates();
    expect(entry(childKey)?.continuationChainTokens).toBe(200);
    expect(entry(childKey)?.continuationChainFoldReceipts ?? []).toEqual([]);
    expect(entry(reqKey)?.continuationChainTokens).toBe(BASE_TOKENS);
    expect(states).toContainEqual([childCohortId, "held"]);
    expect(states).toContainEqual([reqCohortId, "held"]);

    expect(entry(noBindChild)?.continuationChainTokens).toBe(BASE_TOKENS);
    expect(entry(noBindChild)?.continuationChainFoldReceipts ?? []).toEqual([]);
    expect(entry(noBindReq)?.continuationChainTokens).toBe(BASE_TOKENS);
    expect(states).toContainEqual([noBindCohortId, "held"]);
  });

  it("recovers an UNNAMED root requester after real SIGKILL post-child-settle pre-requester-write and refuses a replacement root (Row 6)", async () => {
    const { spawn } = await import("node:child_process");
    const { closeOpenClawAgentDatabasesForTestAsync } =
      await import("../../state/openclaw-agent-db-lifecycle.js");
    const { continuationFoldEventCohortId, continuationFoldRequesterCohortId } =
      await import("./delegate-fold-payment.js");
    const stateDir = expectDefined(process.env.OPENCLAW_STATE_DIR, "OPENCLAW_STATE_DIR");
    const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });

    const childKey = "agent:main:subagent:r9-row6-child";
    const rootKey = "agent:main:main";
    const runId = "run-r9-row6-unnamed-root";
    const childCohortId = continuationFoldEventCohortId(childKey, runId);
    const reqCohortId = continuationFoldRequesterCohortId(childKey, runId);

    const replChildKey = "agent:main:subagent:r9-row6-repl-child";
    const replRootKey = "agent:main:r9-row6-repl-root";
    const replRunId = "run-r9-row6-repl-unnamed-root";
    const replChildCohortId = continuationFoldEventCohortId(replChildKey, replRunId);
    const replReqCohortId = continuationFoldRequesterCohortId(replChildKey, replRunId);

    // Seed children (named chains) and UNNAMED root requesters (sessionId present, NO continuationChainId).
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey: childKey, storePath },
      {
        sessionId: "sess-r9-row6-child",
        continuationChainId: "chain-r9-row6-child",
        updatedAt: Date.now(),
        continuationChainTokens: BASE_TOKENS,
        continuationChainCount: 1,
        continuationChainStartedAt: Date.now() - 10_000,
        inputTokens: 500,
        outputTokens: 0,
      },
    );
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey: rootKey, storePath },
      {
        sessionId: "sess-r9-row6-root-orig",
        updatedAt: Date.now(),
        continuationChainTokens: BASE_TOKENS,
      },
    );
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey: replChildKey, storePath },
      {
        sessionId: "sess-r9-row6-repl-child",
        continuationChainId: "chain-r9-row6-repl-child",
        updatedAt: Date.now(),
        continuationChainTokens: BASE_TOKENS,
        continuationChainCount: 1,
        continuationChainStartedAt: Date.now() - 10_000,
        inputTokens: 500,
        outputTokens: 0,
      },
    );
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey: replRootKey, storePath },
      {
        sessionId: "sess-r9-row6-repl-root-orig",
        updatedAt: Date.now(),
        continuationChainTokens: BASE_TOKENS,
      },
    );

    // Real SIGKILL in child process AFTER child cohort settles (`paid`, child=1500) and BEFORE requester write.
    const killAfterChildSettle = async (
      cKey: string,
      rKey: string,
      rId: string,
      cSess: string,
      cChain: string,
    ) => {
      const script = [
        'import { annotateContinuationFoldCohort } from "./src/auto-reply/continuation/custody/custody-store.js";',
        'import { continuationFoldEventCohortId, continuationFoldRequesterCohortId, payContinuationFoldCohorts } from "./src/auto-reply/continuation/delegate-fold-payment.js";',
        'import { loadSessionEntry } from "./src/config/sessions/session-accessor.js";',
        `const storePath = ${JSON.stringify(storePath)};`,
        `const childKey = ${JSON.stringify(cKey)};`,
        `const rootKey = ${JSON.stringify(rKey)};`,
        `const runId = ${JSON.stringify(rId)};`,
        `const cId = continuationFoldEventCohortId(childKey, runId);`,
        `const rIdCohort = continuationFoldRequesterCohortId(childKey, runId);`,
        'const rootEntry = loadSessionEntry({ hydrateSkillPromptRefs: false, readConsistency: "latest", sessionKey: rootKey, storePath });',
        // Run production prepareSubagentContinuationAccounting up to child settle by using the real
        // unnamed-root requester cohort via production prepareSubagentContinuationAccounting with
        // a SIGKILL right after child settles — here we test via production accounting helper directly:
        'import { prepareSubagentContinuationAccounting } from "./src/agents/subagent-announce.continuation.accounting.js";',
        'import { updateSessionEntry } from "./src/config/sessions/session-accessor.js";',
        "void annotateContinuationFoldCohort; void payContinuationFoldCohorts; void cId; void rIdCohort; void updateSessionEntry;",
        "const accounting = await prepareSubagentContinuationAccounting({",
        "  enabled: true,",
        "  childSessionKey: childKey,",
        "  childRunId: runId,",
        `  childSessionIdentity: { sessionId: ${JSON.stringify(cSess)}, continuationChainId: ${JSON.stringify(cChain)} },`,
        "  childUsageTokens: 500,",
        "  requesterSessionKey: rootKey,",
        '  task: "[continuation:chain-hop:2] work",',
        "  queueCutoff: {},",
        "  cfg: {},",
        '  loadEntry: (key) => loadSessionEntry({ hydrateSkillPromptRefs: false, readConsistency: "latest", sessionKey: key, storePath }),',
        "  invalidateSessionEntry: (key) => {",
        "    if (key === childKey) {",
        '      process.stdout.write("CHILD_SETTLED_KILL_ME\\n");',
        "      process.kill(process.pid, 'SIGKILL');",
        "    }",
        "  },",
        "});",
        "void accounting; void rootEntry;",
      ].join("\n");
      const args = process.versions.bun ? ["-e", script] : ["--import", "tsx", "-e", script];
      const child = spawn(process.execPath, args, {
        cwd: process.cwd(),
        env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const exited = await new Promise<{ signal: NodeJS.Signals | null; err: string }>(
        (resolve, reject) => {
          let err = "";
          const timer = setTimeout(() => {
            child.kill("SIGKILL");
            reject(new Error(`Row 6 SIGKILL helper timed out: err=${err}`));
          }, 45_000);
          child.stderr.on("data", (chunk: Buffer) => {
            err += chunk.toString("utf8");
          });
          child.on("exit", (_code, signal) => {
            clearTimeout(timer);
            resolve({ signal, err });
          });
        },
      );
      expect(exited.signal, exited.err).toBe("SIGKILL");
    };

    await killAfterChildSettle(
      childKey,
      rootKey,
      runId,
      "sess-r9-row6-child",
      "chain-r9-row6-child",
    );
    await killAfterChildSettle(
      replChildKey,
      replRootKey,
      replRunId,
      "sess-r9-row6-repl-child",
      "chain-r9-row6-repl-child",
    );
    resetContinuationCustodyProjection();
    await closeOpenClawAgentDatabasesForTestAsync();

    // Replace replRootKey with a brand-new unnamed root session BEFORE recovery runs.
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey: replRootKey, storePath },
      {
        sessionId: "sess-r9-row6-repl-root-REPLACEMENT",
        updatedAt: Date.now() + 1_000,
        continuationChainTokens: 200,
        continuationChainFoldReceipts: [],
      },
    );

    // Reopen real stores: recovery MUST settle the original unnamed root (1000 -> 1500)
    // and MUST refuse/HOLD the replacement unnamed root (stays 200 / 0 receipts).
    vi.setSystemTime(Date.now() + 120_000);
    await restart();

    const { prepareSubagentContinuationAccounting } =
      await import("../../agents/subagent-announce.continuation.accounting.js");
    const replay = await prepareSubagentContinuationAccounting({
      enabled: true,
      childSessionKey: childKey,
      childRunId: runId,
      childSessionIdentity: {
        sessionId: "sess-r9-row6-child",
        continuationChainId: "chain-r9-row6-child",
      },
      childUsageTokens: 500,
      requesterSessionKey: rootKey,
      task: "[continuation:chain-hop:2] work",
      queueCutoff: {},
      cfg: {},
      loadEntry: (key) => entry(key),
      invalidateSessionEntry: () => {},
    });
    await restart();

    const states = await cohortStates();
    // Original unnamed root: child 1500 (`paid`), root 1500 (`paid`) with 1 exact receipt, replay 0.
    expect(entry(childKey)?.continuationChainTokens).toBe(BASE_TOKENS + 500);
    expect(entry(rootKey)?.continuationChainTokens).toBe(BASE_TOKENS + 500);
    expect((entry(rootKey)?.continuationChainFoldReceipts ?? []).length).toBe(1);
    expect(replay.parentChainTokensToFold).toBe(0);
    expect(states).toContainEqual([childCohortId, "paid"]);
    expect(states).toContainEqual([reqCohortId, "paid"]);

    // Replacement unnamed root: child 1500 (`paid`), replacement root stayed 200 / 0 receipts, req `held`.
    expect(entry(replChildKey)?.continuationChainTokens).toBe(BASE_TOKENS + 500);
    expect(entry(replRootKey)?.continuationChainTokens).toBe(200);
    expect(entry(replRootKey)?.continuationChainFoldReceipts ?? []).toEqual([]);
    expect(states).toContainEqual([replChildCohortId, "paid"]);
    expect(states).toContainEqual([replReqCohortId, "held"]);
  });

  it("holds rewound child incarnation (same sessionId+chainId, rotated lifecycleRevision) across real rewindSessionToMessage + SIGKILL on both sides of intent commit (Row 3)", async () => {
    const { spawn } = await import("node:child_process");
    const { closeOpenClawAgentDatabasesForTestAsync } =
      await import("../../state/openclaw-agent-db-lifecycle.js");
    const { appendTranscriptMessage } =
      await import("../../config/sessions/session-accessor.sqlite-transcript-write.js");
    const { rewindSessionToMessage } =
      await import("../../config/sessions/session-accessor.sqlite-message-cut.js");
    const { prepareSubagentContinuationAccounting } =
      await import("../../agents/subagent-announce.continuation.accounting.js");
    const { subagentTerminalTransition } =
      await import("../../agents/subagents/completion/subagent-terminal-transition.js");
    const { createSubagentRegistrationRecord } =
      await import("../../agents/subagents/registry/subagent-registry-run-launch-record.js");
    const { continuationFoldEventCohortId, continuationFoldRequesterCohortId } =
      await import("./delegate-fold-payment.js");

    const stateDir = expectDefined(process.env.OPENCLAW_STATE_DIR, "OPENCLAW_STATE_DIR");
    const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });

    const preChild = "agent:main:subagent:r10-rewind-pre-child";
    const preReq = "agent:main:subagent:r10-rewind-pre-req";
    const preRun = "run-r10-rewind-pre";
    const preChildCohort = continuationFoldEventCohortId(preChild, preRun);
    const preReqCohort = continuationFoldRequesterCohortId(preChild, preRun);

    const postChild = "agent:main:subagent:r10-rewind-post-child";
    const postReq = "agent:main:subagent:r10-rewind-post-req";
    const postRun = "run-r10-rewind-post";
    const postChildCohort = continuationFoldEventCohortId(postChild, postRun);
    const postReqCohort = continuationFoldRequesterCohortId(postChild, postRun);

    const seedWithTranscript = async (
      sessionKey: string,
      sessionId: string,
      chainId: string,
      lifecycleRevision: string,
    ) => {
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey, storePath },
        {
          sessionId,
          lifecycleRevision,
          continuationChainId: chainId,
          updatedAt: Date.now(),
          continuationChainTokens: BASE_TOKENS,
          continuationChainCount: 1,
          continuationChainStartedAt: Date.now() - 10_000,
          inputTokens: 500,
          outputTokens: 0,
        },
      );
      await appendTranscriptMessage(
        { agentId: "main", sessionKey, sessionId, storePath },
        {
          eventId: "user-1",
          parentId: null,
          message: { role: "user", content: "first" },
        },
      );
      await appendTranscriptMessage(
        { agentId: "main", sessionKey, sessionId, storePath },
        {
          eventId: "assistant-1",
          parentId: "user-1",
          message: { role: "assistant", content: "reply" },
        },
      );
      await appendTranscriptMessage(
        { agentId: "main", sessionKey, sessionId, storePath },
        {
          eventId: "user-2",
          parentId: "assistant-1",
          message: { role: "user", content: "second" },
        },
      );
    };

    const clearedChild = "agent:main:subagent:r11-rewind-cleared-child";
    const clearedReq = "agent:main:subagent:r11-rewind-cleared-req";
    const clearedRun = "run-r11-rewind-cleared";
    const clearedChildCohort = continuationFoldEventCohortId(clearedChild, clearedRun);
    const clearedReqCohort = continuationFoldRequesterCohortId(clearedChild, clearedRun);

    await seedWithTranscript(preChild, "sess-r10-pre", "chain-r10-pre", "rev-r10-pre-1");
    await seedChild(preReq);
    await seedWithTranscript(clearedChild, "sess-r11-clr", "chain-r11-clr", "rev-r11-clr-1");
    await seedChild(clearedReq);
    await seedWithTranscript(postChild, "sess-r10-post", "chain-r10-post", "rev-r10-post-1");
    await seedChild(postReq);

    const preOrigRev = expectDefined(entry(preChild)?.lifecycleRevision, "pre orig rev");
    const clearedOrigRev = expectDefined(
      entry(clearedChild)?.lifecycleRevision,
      "cleared orig rev",
    );
    const postOrigRev = expectDefined(entry(postChild)?.lifecycleRevision, "post orig rev");
    const postReqEntry = expectDefined(entry(postReq), "post req entry");

    // Drive the REAL ordinary (non-collector) terminal completion writer BEFORE any rewind so
    // `entry.completion.usage` durably freezes the original 500 (zero direct injection!).
    const preRunRecord = createSubagentRegistrationRecord(
      {
        runId: preRun,
        childSessionKey: preChild,
        childAgentId: "main",
        sessionEntry: {
          sessionId: "sess-r10-pre",
          lifecycleRevision: preOrigRev,
          continuationChainId: "chain-r10-pre",
        },
        requesterSessionKey: preReq,
        requesterDisplayKey: preReq,
        task: "[continuation:chain-hop:2] work",
        cleanup: "keep",
      },
      {
        now: Date.now() - 1_000,
        generation: 1,
        lifecycleGeneration: "gen-r12",
        childAgentId: "main",
      },
    );
    const terminalNow = Date.now();
    const terminalPlanned = subagentTerminalTransition.complete(
      {
        options: {
          getRuntimeConfig: () => ({}),
          suppressAnnounceForSteerRestart: () => false,
        },
        newerGenerationOwnsSession: () => false,
      } as never,
      {
        runId: preRun,
        endedAt: terminalNow,
        outcome: { status: "ok" },
        reason: "subagent-complete",
        triggerCleanup: true,
        completionSnapshot: { resultText: "done", capturedAt: terminalNow },
      },
      preRunRecord,
      {
        now: terminalNow,
        suppressSessionEffects: false,
        structuredOutput: undefined,
        capture: undefined,
      },
    );
    const preRecordedUsage = expectDefined(
      terminalPlanned?.entry.completion?.usage,
      "ordinary terminal completion must freeze original 500 usage",
    );
    expect(preRecordedUsage).toEqual({ inputTokens: 500, outputTokens: 0 });

    const runKilledScript = async (script: string) => {
      resetContinuationCustodyProjection();
      await closeOpenClawAgentDatabasesForTestAsync();
      const args = process.versions.bun ? ["-e", script] : ["--import", "tsx", "-e", script];
      const child = spawn(process.execPath, args, {
        cwd: process.cwd(),
        env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const exited = await new Promise<{ signal: NodeJS.Signals | null; err: string }>(
        (resolve, reject) => {
          let err = "";
          const timer = setTimeout(() => {
            child.kill("SIGKILL");
            reject(new Error(`r10 SIGKILL helper timed out: err=${err}`));
          }, 45_000);
          child.stderr.on("data", (chunk: Buffer) => {
            err += chunk.toString("utf8");
          });
          child.on("exit", (_code, signal) => {
            clearTimeout(timer);
            resolve({ signal, err });
          });
        },
      );
      expect(exited.signal, exited.err).toBe("SIGKILL");
      resetContinuationCustodyProjection();
      await closeOpenClawAgentDatabasesForTestAsync();
    };

    // Side A: SIGKILL after empty lookup on canonical state/openclaw.sqlite and BEFORE intent commit.
    await runKilledScript(
      [
        'import { DatabaseSync } from "node:sqlite";',
        'import { resolveOpenClawStateSqlitePath } from "./src/state/openclaw-state-db.paths.js";',
        'import { ensureContinuationCustodySchema } from "./src/auto-reply/continuation/custody/custody-store.worker.js";',
        "const db = new DatabaseSync(resolveOpenClawStateSqlitePath());",
        "ensureContinuationCustodySchema(db);",
        `const row = db.prepare("SELECT cohort_id FROM continuation_fold_cohorts WHERE cohort_id = ?").get(${JSON.stringify(preChildCohort)});`,
        'if (row !== undefined) { throw new Error("expected empty lookup"); }',
        'process.kill(process.pid, "SIGKILL");',
      ].join("\n"),
    );

    // Side B: SIGKILL immediately AFTER paired intent commit and BEFORE child charge.
    await runKilledScript(
      [
        'import { annotateContinuationFoldCohort } from "./src/auto-reply/continuation/custody/custody-store.js";',
        "await annotateContinuationFoldCohort({",
        `  ownerSessionKey: ${JSON.stringify(postChild)},`,
        `  cohortId: ${JSON.stringify(postChildCohort)},`,
        "  amount: 500,",
        "  records: [],",
        '  targetSessionId: "sess-r10-post",',
        '  targetChainId: "chain-r10-post",',
        `  targetLifecycleRevision: ${JSON.stringify(postOrigRev)},`,
        "  requesterCohort: {",
        `    cohortId: ${JSON.stringify(postReqCohort)},`,
        `    ownerSessionKey: ${JSON.stringify(postReq)},`,
        `    targetSessionId: ${JSON.stringify(postReqEntry.sessionId)},`,
        `    targetChainId: ${JSON.stringify(postReqEntry.continuationChainId)},`,
        ...(postReqEntry.lifecycleRevision
          ? [`    targetLifecycleRevision: ${JSON.stringify(postReqEntry.lifecycleRevision)},`]
          : []),
        "  },",
        "  now: Date.now(),",
        "});",
        'process.kill(process.pid, "SIGKILL");',
      ].join("\n"),
    );

    // Real rewindSessionToMessage on all 3 children: keeps sessionId + continuationChainId, rotates lifecycleRevision.
    const preRewind = await rewindSessionToMessage({
      agentId: "main",
      sessionKey: preChild,
      storePath,
      entryId: "user-2",
    });
    expect(preRewind.status).toBe("created");
    const clearedRewind = await rewindSessionToMessage({
      agentId: "main",
      sessionKey: clearedChild,
      storePath,
      entryId: "user-2",
    });
    expect(clearedRewind.status).toBe("created");
    const postRewind = await rewindSessionToMessage({
      agentId: "main",
      sessionKey: postChild,
      storePath,
      entryId: "user-2",
    });
    expect(postRewind.status).toBe("created");

    const preAfterRewind = expectDefined(entry(preChild), "pre after rewind");
    const clearedAfterRewind = expectDefined(entry(clearedChild), "cleared after rewind");
    const postAfterRewind = expectDefined(entry(postChild), "post after rewind");
    expect(preAfterRewind.sessionId).toBe("sess-r10-pre");
    expect(preAfterRewind.continuationChainId).toBe("chain-r10-pre");
    expect(preAfterRewind.lifecycleRevision).not.toBe(preOrigRev);
    expect(clearedAfterRewind.sessionId).toBe("sess-r11-clr");
    expect(clearedAfterRewind.continuationChainId).toBe("chain-r11-clr");
    expect(clearedAfterRewind.lifecycleRevision).not.toBe(clearedOrigRev);
    expect(postAfterRewind.sessionId).toBe("sess-r10-post");
    expect(postAfterRewind.continuationChainId).toBe("chain-r10-post");
    expect(postAfterRewind.lifecycleRevision).not.toBe(postOrigRev);

    // Successor incarnation on Side A accrues 700 tokens; clearedChild has usage cleared to 0.
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey: preChild, storePath },
      { inputTokens: 700, outputTokens: 0 },
    );
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey: clearedChild, storePath },
      { inputTokens: 0, outputTokens: 0 },
    );

    // Reopen + recovery alone (Side B must HOLD without charging 1000->1500), then replay all 3, then 2nd recovery.
    vi.setSystemTime(Date.now() + 120_000);
    await restart();

    expect(entry(postChild)?.continuationChainTokens).toBe(BASE_TOKENS);
    expect(entry(postReq)?.continuationChainTokens).toBe(BASE_TOKENS);

    // Side A1: original durable usage frozen by real ordinary terminal writer (500) vs successor = 700 -> MUST hold 500 (never 700).
    await prepareSubagentContinuationAccounting({
      enabled: true,
      childSessionKey: preChild,
      childRunId: preRun,
      childSessionIdentity: terminalPlanned?.entry.childSessionIdentity,
      childUsageTokens: preRecordedUsage.inputTokens + preRecordedUsage.outputTokens,
      requesterSessionKey: preReq,
      task: "[continuation:chain-hop:2] work",
      queueCutoff: {},
      cfg: {},
      loadEntry: (key) => entry(key),
      invalidateSessionEntry: () => {},
    });
    // Side A2: immediate rewind cleared usage to 0 with no durable usage -> MUST still persist durable `held` (`amountUnknown: true`), never lost.
    await prepareSubagentContinuationAccounting({
      enabled: true,
      childSessionKey: clearedChild,
      childRunId: clearedRun,
      childSessionIdentity: {
        sessionId: "sess-r11-clr",
        continuationChainId: "chain-r11-clr",
        lifecycleRevision: clearedOrigRev,
      },
      requesterSessionKey: clearedReq,
      task: "[continuation:chain-hop:2] work",
      queueCutoff: {},
      cfg: {},
      loadEntry: (key) => entry(key),
      invalidateSessionEntry: () => {},
    });
    await prepareSubagentContinuationAccounting({
      enabled: true,
      childSessionKey: postChild,
      childRunId: postRun,
      childSessionIdentity: {
        sessionId: "sess-r10-post",
        continuationChainId: "chain-r10-post",
        lifecycleRevision: postOrigRev,
      },
      requesterSessionKey: postReq,
      task: "[continuation:chain-hop:2] work",
      queueCutoff: {},
      cfg: {},
      loadEntry: (key) => entry(key),
      invalidateSessionEntry: () => {},
    });
    await restart();

    const allHeld = await listContinuationFoldCohorts({ states: ["held"] });
    const byId = new Map(allHeld.map((c) => [c.cohortId, c]));

    // Side A1 (original 500 vs successor 700): child & req stayed 1000, BOTH held with exact original 500 (never 700).
    expect(entry(preChild)?.continuationChainTokens).toBe(BASE_TOKENS);
    expect(entry(preChild)?.continuationChainFoldReceipts ?? []).toEqual([]);
    expect(entry(preReq)?.continuationChainTokens).toBe(BASE_TOKENS);
    expect(byId.get(preChildCohort)).toMatchObject({
      state: "held",
      amount: 500,
      targetLifecycleRevision: preOrigRev,
    });
    expect(byId.get(preChildCohort)?.amountUnknown).toBeUndefined();
    expect(byId.get(preReqCohort)).toMatchObject({ state: "held", amount: 500 });

    // Side A2 (cleared usage): child & req stayed 1000, BOTH durably held with `amountUnknown: true` (never absent/lost).
    expect(entry(clearedChild)?.continuationChainTokens).toBe(BASE_TOKENS);
    expect(entry(clearedChild)?.continuationChainFoldReceipts ?? []).toEqual([]);
    expect(entry(clearedReq)?.continuationChainTokens).toBe(BASE_TOKENS);
    expect(byId.get(clearedChildCohort)).toMatchObject({
      state: "held",
      amountUnknown: true,
      targetLifecycleRevision: clearedOrigRev,
    });
    expect(byId.get(clearedReqCohort)).toMatchObject({
      state: "held",
      amountUnknown: true,
    });

    // Side B (post-commit SIGKILL + rewind): recovery & replay held both at original 500, child & req stayed 1000.
    expect(entry(postChild)?.continuationChainTokens).toBe(BASE_TOKENS);
    expect(entry(postChild)?.continuationChainFoldReceipts ?? []).toEqual([]);
    expect(entry(postReq)?.continuationChainTokens).toBe(BASE_TOKENS);
    expect(byId.get(postChildCohort)).toMatchObject({
      state: "held",
      amount: 500,
      targetLifecycleRevision: postOrigRev,
    });
    expect(byId.get(postReqCohort)).toMatchObject({ state: "held", amount: 500 });
  });

  it("visibly holds an orphaned prior-format R7 requester cohort instead of leaving it stuck unpaid", async () => {
    const crypto = await import("node:crypto");
    const { annotateContinuationFoldCohort } = await import("./custody/custody-store.js");
    const { continuationFoldEventCohortId } = await import("./delegate-fold-payment.js");

    const childKey = "agent:main:subagent:r10-r7-compat-child";
    const reqKey = "agent:main:subagent:r10-r7-compat-req";
    const runId = "run-r10-r7-compat";
    const childCohortId = continuationFoldEventCohortId(childKey, runId);
    const r7ReqCohortId = `continuation-fold-req-${crypto
      .createHash("sha256")
      .update(`requester\0${childKey}\0${runId}`)
      .digest("hex")
      .slice(0, 32)}`;

    await seedChild(childKey);
    await seedChild(reqKey);
    const childEntry = expectDefined(entry(childKey), "child entry");
    const reqEntry = expectDefined(entry(reqKey), "req entry");

    // Seed a paid child alongside an R7-format unpaid requester cohort (digest prefix mismatch).
    await annotateContinuationFoldCohort({
      ownerSessionKey: childKey,
      cohortId: childCohortId,
      amount: 500,
      records: [],
      targetSessionId: childEntry.sessionId,
      targetChainId: childEntry.continuationChainId,
      requesterCohort: {
        cohortId: r7ReqCohortId,
        ownerSessionKey: reqKey,
        targetSessionId: reqEntry.sessionId,
        targetChainId: reqEntry.continuationChainId,
      },
      now: Date.now(),
    });
    await payContinuationFoldCohorts({
      scope: chargeScope(childKey),
      cohortIds: [childCohortId],
      expectedTarget: {
        sessionId: childEntry.sessionId,
        chainId: childEntry.continuationChainId,
      },
    });
    expect(entry(childKey)?.continuationChainTokens).toBe(BASE_TOKENS + 500);
    expect(entry(reqKey)?.continuationChainTokens).toBe(BASE_TOKENS);

    vi.setSystemTime(Date.now() + 120_000);
    await restart();
    await restart();

    const states = await cohortStates();
    expect(states).toContainEqual([childCohortId, "paid"]);
    expect(states).toContainEqual([r7ReqCohortId, "held"]);
    expect(entry(reqKey)?.continuationChainTokens).toBe(BASE_TOKENS);
    expect(
      loggerRecords.some(
        (rec) =>
          rec.level === "warn" &&
          rec.message.includes("[continuation:fold-cohort-held]") &&
          rec.message.includes(r7ReqCohortId),
      ),
    ).toBe(true);
  });

  it("upgrades an actual R7 (d46aedd9e3) schema store without continuation_fold_cohort_targets through reopen, recovery, and replay", async () => {
    const crypto = await import("node:crypto");
    const { spawn } = await import("node:child_process");
    const { resolveOpenClawStateSqlitePath } =
      await import("../../state/openclaw-state-db.paths.js");
    const { closeOpenClawAgentDatabasesForTestAsync } =
      await import("../../state/openclaw-agent-db-lifecycle.js");
    const { continuationFoldEventCohortId } = await import("./delegate-fold-payment.js");
    const { annotateContinuationFoldCohort } = await import("./custody/custody-store.js");

    const stateDir = expectDefined(process.env.OPENCLAW_STATE_DIR, "OPENCLAW_STATE_DIR");
    const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });
    const childKey = "agent:main:subagent:r11-r7-real-store-child";
    const reqKey = "agent:main:subagent:r11-r7-real-store-req";
    const runId = "run-r11-r7-real-store";
    const childCohortId = continuationFoldEventCohortId(childKey, runId);
    const r7ReqCohortId = `continuation-fold-req-${crypto
      .createHash("sha256")
      .update(`requester\0${childKey}\0${runId}`)
      .digest("hex")
      .slice(0, 32)}`;

    await seedChild(childKey);
    await seedChild(reqKey);
    const childEntry = expectDefined(entry(childKey), "child entry");
    const reqEntry = expectDefined(entry(reqKey), "req entry");

    await annotateContinuationFoldCohort({
      ownerSessionKey: childKey,
      cohortId: childCohortId,
      amount: 500,
      records: [],
      targetSessionId: childEntry.sessionId,
      targetChainId: childEntry.continuationChainId,
      requesterCohort: {
        cohortId: r7ReqCohortId,
        ownerSessionKey: reqKey,
        targetSessionId: reqEntry.sessionId,
        targetChainId: reqEntry.continuationChainId,
      },
      now: Date.now(),
    });
    await payContinuationFoldCohorts({
      scope: chargeScope(childKey),
      cohortIds: [childCohortId],
      expectedTarget: {
        sessionId: childEntry.sessionId,
        chainId: childEntry.continuationChainId,
      },
    });

    // Drop `continuation_fold_cohort_targets` to reproduce the exact physical R7 (d46aedd9e3) store
    // layout (user_version=42, R7 continuation_fold_cohorts + continuation_fold_cohort_members only).
    resetContinuationCustodyProjection();
    await closeOpenClawStateDatabaseAsync();
    await closeOpenClawAgentDatabasesForTestAsync();
    const rawDb = new DatabaseSync(resolveOpenClawStateSqlitePath());
    rawDb.exec("DROP TABLE IF EXISTS continuation_fold_cohort_targets");
    expect(
      rawDb
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'continuation_fold_cohort_targets'",
        )
        .all(),
    ).toEqual([]);
    rawDb.close();

    // Open in a BRAND-NEW cold process (zero cached worker schema facts) and run real startup
    // admission -> reconcileContinuationFoldPayments -> direct replay -> 2nd recovery.
    const script = [
      'import { reconcileContinuationFoldPayments } from "./src/auto-reply/continuation/delegate-fold-payment.js";',
      'import { listContinuationFoldCohorts } from "./src/auto-reply/continuation/custody/custody-store.js";',
      'import { prepareSubagentContinuationAccounting } from "./src/agents/subagent-announce.continuation.accounting.js";',
      'import { loadSessionEntry } from "./src/config/sessions/session-accessor.js";',
      'import { resolveOpenClawStateSqlitePath } from "./src/state/openclaw-state-db.paths.js";',
      'import { DatabaseSync } from "node:sqlite";',
      `const storePath = ${JSON.stringify(storePath)};`,
      `const childKey = ${JSON.stringify(childKey)};`,
      `const reqKey = ${JSON.stringify(reqKey)};`,
      `const runId = ${JSON.stringify(runId)};`,
      `const childSess = ${JSON.stringify(childEntry.sessionId)};`,
      `const childChain = ${JSON.stringify(childEntry.continuationChainId)};`,
      "const resolveScope = (ownerSessionKey) => ({ agentId: 'main', sessionKey: ownerSessionKey, storePath });",
      "const future = Date.now() + 120_000;",
      "await reconcileContinuationFoldPayments({ resolveScope, unpaidCreatedAtOrBefore: future });",
      "await prepareSubagentContinuationAccounting({",
      "  enabled: true,",
      "  childSessionKey: childKey,",
      "  childRunId: runId,",
      "  childSessionIdentity: { sessionId: childSess, continuationChainId: childChain },",
      "  requesterSessionKey: reqKey,",
      '  task: "[continuation:chain-hop:2] work",',
      "  queueCutoff: {},",
      "  cfg: {},",
      '  loadEntry: (key) => loadSessionEntry({ hydrateSkillPromptRefs: false, readConsistency: "latest", sessionKey: key, storePath }),',
      "  invalidateSessionEntry: () => {},",
      "});",
      "await reconcileContinuationFoldPayments({ resolveScope, unpaidCreatedAtOrBefore: future });",
      'const cohorts = await listContinuationFoldCohorts({ states: ["unpaid", "paying", "held", "paid"] });',
      'const childAfter = loadSessionEntry({ hydrateSkillPromptRefs: false, readConsistency: "latest", sessionKey: childKey, storePath });',
      'const reqAfter = loadSessionEntry({ hydrateSkillPromptRefs: false, readConsistency: "latest", sessionKey: reqKey, storePath });',
      "const checkDb = new DatabaseSync(resolveOpenClawStateSqlitePath());",
      `const hasTargets = checkDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'continuation_fold_cohort_targets'").all().length;`,
      "checkDb.close();",
      "process.stdout.write(JSON.stringify({ cohorts: cohorts.map((c) => [c.cohortId, c.state]), childTokens: childAfter?.continuationChainTokens, reqTokens: reqAfter?.continuationChainTokens, hasTargets }) + '\\n');",
      "process.exit(0);",
    ].join("\n");
    const args = process.versions.bun ? ["-e", script] : ["--import", "tsx", "-e", script];
    const child = spawn(process.execPath, args, {
      cwd: process.cwd(),
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const result = await new Promise<{ code: number | null; out: string; err: string }>(
      (resolve, reject) => {
        let out = "";
        let err = "";
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error(`R7 cold upgrade helper timed out: out=${out} err=${err}`));
        }, 45_000);
        child.stdout.on("data", (chunk: Buffer) => {
          out += chunk.toString("utf8");
        });
        child.stderr.on("data", (chunk: Buffer) => {
          err += chunk.toString("utf8");
        });
        child.on("exit", (code) => {
          clearTimeout(timer);
          resolve({ code, out, err });
        });
      },
    );
    expect(result.code, result.err).toBe(0);
    const parsed = JSON.parse(result.out.trim().split("\n").at(-1)!) as {
      cohorts: [string, string][];
      childTokens: number;
      reqTokens: number;
      hasTargets: number;
    };
    expect(parsed.hasTargets).toBe(1);
    expect(parsed.cohorts).toContainEqual([childCohortId, "paid"]);
    expect(parsed.cohorts).toContainEqual([r7ReqCohortId, "held"]);
    expect(parsed.childTokens).toBe(BASE_TOKENS + 500);
    expect(parsed.reqTokens).toBe(BASE_TOKENS);
  });

  it("reconciles and settles an unchanged requester from an actual R10 store carrying inline target_lifecycle_revision", async () => {
    const { spawn } = await import("node:child_process");
    const { resolveOpenClawStateSqlitePath } =
      await import("../../state/openclaw-state-db.paths.js");
    const { closeOpenClawAgentDatabasesForTestAsync } =
      await import("../../state/openclaw-agent-db-lifecycle.js");
    const { continuationFoldEventCohortId, continuationFoldRequesterCohortId } =
      await import("./delegate-fold-payment.js");
    const { annotateContinuationFoldCohort } = await import("./custody/custody-store.js");

    const stateDir = expectDefined(process.env.OPENCLAW_STATE_DIR, "OPENCLAW_STATE_DIR");
    const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });
    const childKey = "agent:main:subagent:r12-r10-inline-child";
    const reqKey = "agent:main:subagent:r12-r10-inline-req";
    const runId = "run-r12-r10-inline";
    const childCohortId = continuationFoldEventCohortId(childKey, runId);
    const reqCohortId = continuationFoldRequesterCohortId(childKey, runId);

    await upsertSessionEntryCore(
      { agentId: "main", sessionKey: childKey, storePath },
      {
        sessionId: "sess-r12-r10-child",
        continuationChainId: "chain-r12-r10-child",
        lifecycleRevision: "rev-r12-r10-child",
        updatedAt: Date.now(),
        continuationChainTokens: BASE_TOKENS,
        continuationChainCount: 1,
        continuationChainStartedAt: Date.now() - 10_000,
      },
    );
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey: reqKey, storePath },
      {
        sessionId: "sess-r12-r10-req",
        continuationChainId: "chain-r12-r10-req",
        lifecycleRevision: "rev-r12-r10-req",
        updatedAt: Date.now(),
        continuationChainTokens: BASE_TOKENS,
        continuationChainCount: 1,
        continuationChainStartedAt: Date.now() - 10_000,
      },
    );

    await annotateContinuationFoldCohort({
      ownerSessionKey: childKey,
      cohortId: childCohortId,
      amount: 500,
      records: [],
      targetSessionId: "sess-r12-r10-child",
      targetChainId: "chain-r12-r10-child",
      targetLifecycleRevision: "rev-r12-r10-child",
      requesterCohort: {
        cohortId: reqCohortId,
        ownerSessionKey: reqKey,
        targetSessionId: "sess-r12-r10-req",
        targetChainId: "chain-r12-r10-req",
        targetLifecycleRevision: "rev-r12-r10-req",
      },
      now: Date.now(),
    });
    await payContinuationFoldCohorts({
      scope: chargeScope(childKey),
      cohortIds: [childCohortId],
      expectedTarget: {
        sessionId: "sess-r12-r10-child",
        chainId: "chain-r12-r10-child",
        lifecycleRevision: "rev-r12-r10-child",
      },
    });

    // Transform the on-disk state DB into an ACTUAL R10 store: drop `continuation_fold_cohort_targets`
    // and place `target_lifecycle_revision` inline on `continuation_fold_cohorts` (matching 4749c3f5dd).
    resetContinuationCustodyProjection();
    await closeOpenClawStateDatabaseAsync();
    await closeOpenClawAgentDatabasesForTestAsync();
    const rawDb = new DatabaseSync(resolveOpenClawStateSqlitePath());
    rawDb.exec("DROP TABLE IF EXISTS continuation_fold_cohort_targets");
    rawDb.exec("ALTER TABLE continuation_fold_cohorts ADD COLUMN target_lifecycle_revision TEXT");
    rawDb
      .prepare(
        "UPDATE continuation_fold_cohorts SET target_lifecycle_revision = ? WHERE cohort_id = ?",
      )
      .run("rev-r12-r10-child", childCohortId);
    rawDb
      .prepare(
        "UPDATE continuation_fold_cohorts SET target_lifecycle_revision = ? WHERE cohort_id = ?",
      )
      .run("rev-r12-r10-req", reqCohortId);
    rawDb.close();

    // Cold process reopen + reconcile: unchanged requester MUST settle to 1,500 (`paid`) with 1 receipt.
    const script = [
      'import { reconcileContinuationFoldPayments } from "./src/auto-reply/continuation/delegate-fold-payment.js";',
      'import { listContinuationFoldCohorts } from "./src/auto-reply/continuation/custody/custody-store.js";',
      'import { loadSessionEntry } from "./src/config/sessions/session-accessor.js";',
      `const storePath = ${JSON.stringify(storePath)};`,
      `const reqKey = ${JSON.stringify(reqKey)};`,
      "const resolveScope = (ownerSessionKey) => ({ agentId: 'main', sessionKey: ownerSessionKey, storePath });",
      "const future = Date.now() + 120_000;",
      "await reconcileContinuationFoldPayments({ resolveScope, unpaidCreatedAtOrBefore: future });",
      'const cohorts = await listContinuationFoldCohorts({ states: ["unpaid", "paying", "held", "paid"] });',
      'const reqAfter = loadSessionEntry({ hydrateSkillPromptRefs: false, readConsistency: "latest", sessionKey: reqKey, storePath });',
      "process.stdout.write(JSON.stringify({ cohorts: cohorts.map((c) => [c.cohortId, c.state]), reqTokens: reqAfter?.continuationChainTokens, reqReceipts: reqAfter?.continuationChainFoldReceipts?.length ?? 0 }) + '\\n');",
      "process.exit(0);",
    ].join("\n");
    const args = process.versions.bun ? ["-e", script] : ["--import", "tsx", "-e", script];
    const child = spawn(process.execPath, args, {
      cwd: process.cwd(),
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const result = await new Promise<{ code: number | null; out: string; err: string }>(
      (resolve, reject) => {
        let out = "";
        let err = "";
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error(`R10 cold reconcile helper timed out: out=${out} err=${err}`));
        }, 45_000);
        child.stdout.on("data", (chunk: Buffer) => {
          out += chunk.toString("utf8");
        });
        child.stderr.on("data", (chunk: Buffer) => {
          err += chunk.toString("utf8");
        });
        child.on("exit", (code) => {
          clearTimeout(timer);
          resolve({ code, out, err });
        });
      },
    );
    expect(result.code, result.err).toBe(0);
    const parsed = JSON.parse(result.out.trim().split("\n").at(-1)!) as {
      cohorts: [string, string][];
      reqTokens: number;
      reqReceipts: number;
    };
    expect(parsed.cohorts).toContainEqual([childCohortId, "paid"]);
    expect(parsed.cohorts).toContainEqual([reqCohortId, "paid"]);
    expect(parsed.reqTokens).toBe(BASE_TOKENS + 500);
    expect(parsed.reqReceipts).toBe(1);
  });

  it("treats a recorded zero usage from the real terminal writer as authoritative (no hold on rewind, no charge on later 700 live usage)", async () => {
    const { spawn } = await import("node:child_process");
    const { closeOpenClawAgentDatabasesForTestAsync } =
      await import("../../state/openclaw-agent-db-lifecycle.js");
    const { appendTranscriptMessage } =
      await import("../../config/sessions/session-accessor.sqlite-transcript-write.js");
    const { rewindSessionToMessage } =
      await import("../../config/sessions/session-accessor.sqlite-message-cut.js");
    const { prepareSubagentContinuationAccounting } =
      await import("../../agents/subagent-announce.continuation.accounting.js");
    const { subagentTerminalTransition } =
      await import("../../agents/subagents/completion/subagent-terminal-transition.js");
    const { createSubagentRegistrationRecord } =
      await import("../../agents/subagents/registry/subagent-registry-run-launch-record.js");
    const { continuationFoldEventCohortId, continuationFoldRequesterCohortId } =
      await import("./delegate-fold-payment.js");

    const stateDir = expectDefined(process.env.OPENCLAW_STATE_DIR, "OPENCLAW_STATE_DIR");
    const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });

    // Witness A: recorded zero + real rewindSessionToMessage.
    const rewChild = "agent:main:subagent:r13-zero-rewind-child";
    const rewReq = "agent:main:subagent:r13-zero-rewind-req";
    const rewRun = "run-r13-zero-rewind";
    const rewChildCohort = continuationFoldEventCohortId(rewChild, rewRun);
    const rewReqCohort = continuationFoldRequesterCohortId(rewChild, rewRun);

    // Witness B: recorded zero + NO rewind + later live usage of 700 on the same incarnation.
    const sameChild = "agent:main:subagent:r13-zero-same-child";
    const sameReq = "agent:main:subagent:r13-zero-same-req";
    const sameRun = "run-r13-zero-same";
    const sameChildCohort = continuationFoldEventCohortId(sameChild, sameRun);
    const sameReqCohort = continuationFoldRequesterCohortId(sameChild, sameRun);

    await upsertSessionEntryCore(
      { agentId: "main", sessionKey: rewChild, storePath },
      {
        sessionId: "sess-r13-rew",
        lifecycleRevision: "rev-r13-rew-1",
        continuationChainId: "chain-r13-rew",
        updatedAt: Date.now(),
        continuationChainTokens: BASE_TOKENS,
        continuationChainCount: 1,
        continuationChainStartedAt: Date.now() - 10_000,
        inputTokens: 0,
        outputTokens: 0,
      },
    );
    await appendTranscriptMessage(
      { agentId: "main", sessionKey: rewChild, sessionId: "sess-r13-rew", storePath },
      { eventId: "u1", parentId: null, message: { role: "user", content: "hi" } },
    );
    await appendTranscriptMessage(
      { agentId: "main", sessionKey: rewChild, sessionId: "sess-r13-rew", storePath },
      { eventId: "a1", parentId: "u1", message: { role: "assistant", content: "ok" } },
    );
    await appendTranscriptMessage(
      { agentId: "main", sessionKey: rewChild, sessionId: "sess-r13-rew", storePath },
      { eventId: "u2", parentId: "a1", message: { role: "user", content: "next" } },
    );
    await seedChild(rewReq);

    await upsertSessionEntryCore(
      { agentId: "main", sessionKey: sameChild, storePath },
      {
        sessionId: "sess-r13-same",
        lifecycleRevision: "rev-r13-same-1",
        continuationChainId: "chain-r13-same",
        updatedAt: Date.now(),
        continuationChainTokens: BASE_TOKENS,
        continuationChainCount: 1,
        continuationChainStartedAt: Date.now() - 10_000,
        inputTokens: 0,
        outputTokens: 0,
      },
    );
    await seedChild(sameReq);

    const completeOrdinary = (
      runId: string,
      childSessionKey: string,
      requesterSessionKey: string,
      sessionId: string,
      chainId: string,
      lifecycleRevision: string,
    ) => {
      const rec = createSubagentRegistrationRecord(
        {
          runId,
          childSessionKey,
          childAgentId: "main",
          sessionEntry: { sessionId, lifecycleRevision, continuationChainId: chainId },
          requesterSessionKey,
          requesterDisplayKey: requesterSessionKey,
          task: "[continuation:chain-hop:2] work",
          cleanup: "keep",
        },
        {
          now: Date.now() - 1_000,
          generation: 1,
          lifecycleGeneration: "gen-r13",
          childAgentId: "main",
        },
      );
      const now = Date.now();
      return subagentTerminalTransition.complete(
        {
          options: {
            getRuntimeConfig: () => ({}),
            suppressAnnounceForSteerRestart: () => false,
          },
          newerGenerationOwnsSession: () => false,
        } as never,
        {
          runId,
          endedAt: now,
          outcome: { status: "ok" },
          reason: "subagent-complete",
          triggerCleanup: true,
          completionSnapshot: { resultText: "done", capturedAt: now },
        },
        rec,
        { now, suppressSessionEffects: false, structuredOutput: undefined, capture: undefined },
      );
    };

    const rewPlanned = completeOrdinary(
      rewRun,
      rewChild,
      rewReq,
      "sess-r13-rew",
      "chain-r13-rew",
      expectDefined(entry(rewChild)?.lifecycleRevision, "rew rev"),
    );
    const samePlanned = completeOrdinary(
      sameRun,
      sameChild,
      sameReq,
      "sess-r13-same",
      "chain-r13-same",
      expectDefined(entry(sameChild)?.lifecycleRevision, "same rev"),
    );
    expect(rewPlanned?.entry.completion?.usage).toEqual({ inputTokens: 0, outputTokens: 0 });
    expect(samePlanned?.entry.completion?.usage).toEqual({ inputTokens: 0, outputTokens: 0 });

    // Real pre-insert SIGKILL on canonical state/openclaw.sqlite.
    resetContinuationCustodyProjection();
    await closeOpenClawAgentDatabasesForTestAsync();
    const killScript = [
      'import { DatabaseSync } from "node:sqlite";',
      'import { resolveOpenClawStateSqlitePath } from "./src/state/openclaw-state-db.paths.js";',
      'import { ensureContinuationCustodySchema } from "./src/auto-reply/continuation/custody/custody-store.worker.js";',
      "const db = new DatabaseSync(resolveOpenClawStateSqlitePath());",
      "ensureContinuationCustodySchema(db);",
      `const r = db.prepare("SELECT cohort_id FROM continuation_fold_cohorts WHERE cohort_id IN (?, ?)").all(${JSON.stringify(rewChildCohort)}, ${JSON.stringify(sameChildCohort)});`,
      'if (r.length !== 0) { throw new Error("expected empty lookup"); }',
      'process.kill(process.pid, "SIGKILL");',
    ].join("\n");
    const args = process.versions.bun ? ["-e", killScript] : ["--import", "tsx", "-e", killScript];
    const killed = spawn(process.execPath, args, {
      cwd: process.cwd(),
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const exited = await new Promise<{ signal: NodeJS.Signals | null; err: string }>(
      (resolve, reject) => {
        let err = "";
        const timer = setTimeout(() => {
          killed.kill("SIGKILL");
          reject(new Error(`r13 SIGKILL helper timed out: err=${err}`));
        }, 45_000);
        killed.stderr.on("data", (chunk: Buffer) => {
          err += chunk.toString("utf8");
        });
        killed.on("exit", (_code, signal) => {
          clearTimeout(timer);
          resolve({ signal, err });
        });
      },
    );
    expect(exited.signal, exited.err).toBe("SIGKILL");
    resetContinuationCustodyProjection();
    await closeOpenClawAgentDatabasesForTestAsync();

    // Witness A: real rewindSessionToMessage (rotates lifecycleRevision).
    const rewResult = await rewindSessionToMessage({
      agentId: "main",
      sessionKey: rewChild,
      storePath,
      entryId: "u2",
    });
    expect(rewResult.status).toBe("created");

    // Witness B: NO rewind, later live usage of 700 on the exact same incarnation.
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey: sameChild, storePath },
      { inputTokens: 700, outputTokens: 0 },
    );

    vi.setSystemTime(Date.now() + 120_000);
    await restart();

    const rewUsage = expectDefined(rewPlanned?.entry.completion?.usage, "rew usage");
    const sameUsage = expectDefined(samePlanned?.entry.completion?.usage, "same usage");
    await prepareSubagentContinuationAccounting({
      enabled: true,
      childSessionKey: rewChild,
      childRunId: rewRun,
      childSessionIdentity: rewPlanned?.entry.childSessionIdentity,
      childUsageTokens: rewUsage.inputTokens + rewUsage.outputTokens,
      requesterSessionKey: rewReq,
      task: "[continuation:chain-hop:2] work",
      queueCutoff: {},
      cfg: {},
      loadEntry: (key) => entry(key),
      invalidateSessionEntry: () => {},
    });
    await prepareSubagentContinuationAccounting({
      enabled: true,
      childSessionKey: sameChild,
      childRunId: sameRun,
      childSessionIdentity: samePlanned?.entry.childSessionIdentity,
      childUsageTokens: sameUsage.inputTokens + sameUsage.outputTokens,
      requesterSessionKey: sameReq,
      task: "[continuation:chain-hop:2] work",
      queueCutoff: {},
      cfg: {},
      loadEntry: (key) => entry(key),
      invalidateSessionEntry: () => {},
    });
    await restart();

    const allCohorts = await listContinuationFoldCohorts({
      states: ["unpaid", "paying", "held", "paid"],
    });
    const ids = new Set(allCohorts.map((c) => c.cohortId));

    // Witness A (recorded zero + rewind): ZERO cohorts minted (no amount=1/amountUnknown hold), both stay 1,000.
    expect(ids.has(rewChildCohort)).toBe(false);
    expect(ids.has(rewReqCohort)).toBe(false);
    expect(entry(rewChild)?.continuationChainTokens).toBe(BASE_TOKENS);
    expect(entry(rewChild)?.continuationChainFoldReceipts ?? []).toEqual([]);
    expect(entry(rewReq)?.continuationChainTokens).toBe(BASE_TOKENS);

    // Witness B (recorded zero + later live 700 on same incarnation): ZERO cohorts minted, ZERO charge (stays 1,000, NEVER 1,700).
    expect(ids.has(sameChildCohort)).toBe(false);
    expect(ids.has(sameReqCohort)).toBe(false);
    expect(entry(sameChild)?.continuationChainTokens).toBe(BASE_TOKENS);
    expect(entry(sameChild)?.continuationChainFoldReceipts ?? []).toEqual([]);
    expect(entry(sameReq)?.continuationChainTokens).toBe(BASE_TOKENS);
    expect(entry(sameReq)?.continuationChainFoldReceipts ?? []).toEqual([]);
  });

  it("persists a durable amountUnknown hold when usage is genuinely absent on an unchanged incarnation", async () => {
    const { prepareSubagentContinuationAccounting } =
      await import("../../agents/subagent-announce.continuation.accounting.js");
    const { subagentTerminalTransition } =
      await import("../../agents/subagents/completion/subagent-terminal-transition.js");
    const { createSubagentRegistrationRecord } =
      await import("../../agents/subagents/registry/subagent-registry-run-launch-record.js");
    const { continuationFoldEventCohortId, continuationFoldRequesterCohortId } =
      await import("./delegate-fold-payment.js");

    const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });
    const childKey = "agent:main:subagent:r14-absent-usage-child";
    const reqKey = "agent:main:subagent:r14-absent-usage-req";
    const runId = "run-r14-absent-usage";
    const childCohortId = continuationFoldEventCohortId(childKey, runId);
    const reqCohortId = continuationFoldRequesterCohortId(childKey, runId);

    // Matching incarnation with genuinely ABSENT inputTokens / outputTokens (neither 0 nor positive).
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey: childKey, storePath },
      {
        sessionId: "sess-r14-absent",
        lifecycleRevision: "rev-r14-absent-1",
        continuationChainId: "chain-r14-absent",
        updatedAt: Date.now(),
        continuationChainTokens: BASE_TOKENS,
        continuationChainCount: 1,
        continuationChainStartedAt: Date.now() - 10_000,
      },
    );
    await seedChild(reqKey);

    const rec = createSubagentRegistrationRecord(
      {
        runId,
        childSessionKey: childKey,
        childAgentId: "main",
        sessionEntry: {
          sessionId: "sess-r14-absent",
          lifecycleRevision: "rev-r14-absent-1",
          continuationChainId: "chain-r14-absent",
        },
        requesterSessionKey: reqKey,
        requesterDisplayKey: reqKey,
        task: "[continuation:chain-hop:2] work",
        cleanup: "keep",
      },
      {
        now: Date.now() - 1_000,
        generation: 1,
        lifecycleGeneration: "gen-r14",
        childAgentId: "main",
      },
    );
    const now = Date.now();
    const planned = subagentTerminalTransition.complete(
      {
        options: {
          getRuntimeConfig: () => ({}),
          suppressAnnounceForSteerRestart: () => false,
        },
        newerGenerationOwnsSession: () => false,
      } as never,
      {
        runId,
        endedAt: now,
        outcome: { status: "ok" },
        reason: "subagent-complete",
        triggerCleanup: true,
        completionSnapshot: { resultText: "done", capturedAt: now },
      },
      rec,
      { now, suppressSessionEffects: false, structuredOutput: undefined, capture: undefined },
    );
    // Real ordinary writer leaves usage absent when counters are absent.
    expect(planned?.entry.completion?.usage).toBeUndefined();

    const recordedUsage = planned?.entry.completion?.usage;
    await prepareSubagentContinuationAccounting({
      enabled: true,
      childSessionKey: childKey,
      childRunId: runId,
      childSessionIdentity: planned?.entry.childSessionIdentity,
      ...(recordedUsage
        ? { childUsageTokens: recordedUsage.inputTokens + recordedUsage.outputTokens }
        : {}),
      requesterSessionKey: reqKey,
      task: "[continuation:chain-hop:2] work",
      queueCutoff: {},
      cfg: {},
      loadEntry: (key) => entry(key),
      invalidateSessionEntry: () => {},
    });

    // Reopen + recovery + replay + 2nd recovery: durable amountUnknown hold MUST survive without charging.
    vi.setSystemTime(Date.now() + 120_000);
    await restart();

    // Control (2): later live 700 on the EXACT SAME incarnation MUST NEVER fill the missing amount
    // or charge 700 on replay (closes replay misattribution).
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey: childKey, storePath },
      { inputTokens: 700, outputTokens: 0 },
    );
    await prepareSubagentContinuationAccounting({
      enabled: true,
      childSessionKey: childKey,
      childRunId: runId,
      childSessionIdentity: planned?.entry.childSessionIdentity,
      requesterSessionKey: reqKey,
      task: "[continuation:chain-hop:2] work",
      queueCutoff: {},
      cfg: {},
      loadEntry: (key) => entry(key),
      invalidateSessionEntry: () => {},
    });
    await restart();

    // Control (1): child that fails BEFORE its first LLM call (`outcome: error`, counters absent)
    // -> durable amountUnknown HOLD, no debit, no credit (never infer zero from failure status).
    const errChild = "agent:main:subagent:r14-prellm-err-child";
    const errReq = "agent:main:subagent:r14-prellm-err-req";
    const errRun = "run-r14-prellm-err";
    const errChildCohort = continuationFoldEventCohortId(errChild, errRun);
    const errReqCohort = continuationFoldRequesterCohortId(errChild, errRun);
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey: errChild, storePath },
      {
        sessionId: "sess-r14-err",
        lifecycleRevision: "rev-r14-err-1",
        continuationChainId: "chain-r14-err",
        updatedAt: Date.now(),
        continuationChainTokens: BASE_TOKENS,
        continuationChainCount: 1,
        continuationChainStartedAt: Date.now() - 10_000,
      },
    );
    await seedChild(errReq);
    const errRec = createSubagentRegistrationRecord(
      {
        runId: errRun,
        childSessionKey: errChild,
        childAgentId: "main",
        sessionEntry: {
          sessionId: "sess-r14-err",
          lifecycleRevision: "rev-r14-err-1",
          continuationChainId: "chain-r14-err",
        },
        requesterSessionKey: errReq,
        requesterDisplayKey: errReq,
        task: "[continuation:chain-hop:2] work",
        cleanup: "keep",
      },
      {
        now: Date.now() - 1_000,
        generation: 1,
        lifecycleGeneration: "gen-r14-err",
        childAgentId: "main",
      },
    );
    const errNow = Date.now();
    const errPlanned = subagentTerminalTransition.complete(
      {
        options: {
          getRuntimeConfig: () => ({}),
          suppressAnnounceForSteerRestart: () => false,
        },
        newerGenerationOwnsSession: () => false,
      } as never,
      {
        runId: errRun,
        endedAt: errNow,
        outcome: { status: "error", error: "pre-llm-boot-failure" },
        reason: "subagent-error",
        triggerCleanup: true,
      },
      errRec,
      {
        now: errNow,
        suppressSessionEffects: false,
        structuredOutput: undefined,
        capture: undefined,
      },
    );
    expect(errPlanned?.entry.completion?.usage).toBeUndefined();
    await prepareSubagentContinuationAccounting({
      enabled: true,
      childSessionKey: errChild,
      childRunId: errRun,
      childSessionIdentity: errPlanned?.entry.childSessionIdentity,
      requesterSessionKey: errReq,
      task: "[continuation:chain-hop:2] work",
      queueCutoff: {},
      cfg: {},
      loadEntry: (key) => entry(key),
      invalidateSessionEntry: () => {},
    });

    // Control (3): existing `unpaid` cohort + matching-incarnation replay with absent usage
    // -> MUST transition BOTH existing unpaid child & paired requester rows to `held` (preserving 500).
    const unpaidChild = "agent:main:subagent:r14-existing-unpaid-child";
    const unpaidReq = "agent:main:subagent:r14-existing-unpaid-req";
    const unpaidRun = "run-r14-existing-unpaid";
    const unpaidChildCohort = continuationFoldEventCohortId(unpaidChild, unpaidRun);
    const unpaidReqCohort = continuationFoldRequesterCohortId(unpaidChild, unpaidRun);
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey: unpaidChild, storePath },
      {
        sessionId: "sess-r14-unpaid",
        lifecycleRevision: "rev-r14-unpaid-1",
        continuationChainId: "chain-r14-unpaid",
        updatedAt: Date.now(),
        continuationChainTokens: BASE_TOKENS,
        continuationChainCount: 1,
        continuationChainStartedAt: Date.now() - 10_000,
      },
    );
    await seedChild(unpaidReq);
    const unpaidReqEntry = expectDefined(entry(unpaidReq), "unpaid req entry");
    const { annotateContinuationFoldCohort } = await import("./custody/custody-store.js");
    await annotateContinuationFoldCohort({
      ownerSessionKey: unpaidChild,
      cohortId: unpaidChildCohort,
      amount: 500,
      records: [],
      targetSessionId: "sess-r14-unpaid",
      targetChainId: "chain-r14-unpaid",
      targetLifecycleRevision: "rev-r14-unpaid-1",
      requesterCohort: {
        cohortId: unpaidReqCohort,
        ownerSessionKey: unpaidReq,
        targetSessionId: unpaidReqEntry.sessionId,
        targetChainId: unpaidReqEntry.continuationChainId,
      },
      now: Date.now(),
    });
    await prepareSubagentContinuationAccounting({
      enabled: true,
      childSessionKey: unpaidChild,
      childRunId: unpaidRun,
      childSessionIdentity: {
        sessionId: "sess-r14-unpaid",
        continuationChainId: "chain-r14-unpaid",
        lifecycleRevision: "rev-r14-unpaid-1",
      },
      requesterSessionKey: unpaidReq,
      task: "[continuation:chain-hop:2] work",
      queueCutoff: {},
      cfg: {},
      loadEntry: (key) => entry(key),
      invalidateSessionEntry: () => {},
    });

    vi.setSystemTime(Date.now() + 120_000);
    await restart();

    const held = await listContinuationFoldCohorts({ states: ["held"] });
    const byId = new Map(held.map((c) => [c.cohortId, c]));
    // Absent usage + later live 700 replay: held amountUnknown, zero 700 charge.
    expect(byId.get(childCohortId)).toMatchObject({
      state: "held",
      amountUnknown: true,
      targetSessionId: "sess-r14-absent",
      targetChainId: "chain-r14-absent",
      targetLifecycleRevision: "rev-r14-absent-1",
    });
    expect(byId.get(reqCohortId)).toMatchObject({
      state: "held",
      amountUnknown: true,
    });
    expect(entry(childKey)?.continuationChainTokens).toBe(BASE_TOKENS);
    expect(entry(childKey)?.continuationChainFoldReceipts ?? []).toEqual([]);
    expect(entry(reqKey)?.continuationChainTokens).toBe(BASE_TOKENS);
    expect(entry(reqKey)?.continuationChainFoldReceipts ?? []).toEqual([]);

    // Pre-LLM error with absent counters: held amountUnknown, no debit, no credit.
    expect(byId.get(errChildCohort)).toMatchObject({
      state: "held",
      amountUnknown: true,
      targetSessionId: "sess-r14-err",
      targetChainId: "chain-r14-err",
      targetLifecycleRevision: "rev-r14-err-1",
    });
    expect(byId.get(errReqCohort)).toMatchObject({ state: "held", amountUnknown: true });
    expect(entry(errChild)?.continuationChainTokens).toBe(BASE_TOKENS);
    expect(entry(errReq)?.continuationChainTokens).toBe(BASE_TOKENS);

    // Existing unpaid pair + matching-incarnation absent-usage replay: BOTH transitioned to held (preserving 500), zero charges.
    expect(byId.get(unpaidChildCohort)).toMatchObject({ state: "held", amount: 500 });
    expect(byId.get(unpaidReqCohort)).toMatchObject({ state: "held", amount: 500 });
    expect(entry(unpaidChild)?.continuationChainTokens).toBe(BASE_TOKENS);
    expect(entry(unpaidReq)?.continuationChainTokens).toBe(BASE_TOKENS);
  });

  it("holds amountUnknown and never charges later 700 when SIGKILL hits after empty lookup before unknown-hold insert (R15 cut)", async () => {
    const { spawn } = await import("node:child_process");
    const { closeOpenClawAgentDatabasesForTestAsync } =
      await import("../../state/openclaw-agent-db-lifecycle.js");
    const { prepareSubagentContinuationAccounting } =
      await import("../../agents/subagent-announce.continuation.accounting.js");
    const { subagentTerminalTransition } =
      await import("../../agents/subagents/completion/subagent-terminal-transition.js");
    const { createSubagentRegistrationRecord } =
      await import("../../agents/subagents/registry/subagent-registry-run-launch-record.js");
    const { continuationFoldEventCohortId, continuationFoldRequesterCohortId } =
      await import("./delegate-fold-payment.js");

    const stateDir = expectDefined(process.env.OPENCLAW_STATE_DIR, "OPENCLAW_STATE_DIR");
    const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });
    const childKey = "agent:main:subagent:r15-preinsert-absent-child";
    const reqKey = "agent:main:subagent:r15-preinsert-absent-req";
    const runId = "run-r15-preinsert-absent";
    const childCohortId = continuationFoldEventCohortId(childKey, runId);
    const reqCohortId = continuationFoldRequesterCohortId(childKey, runId);

    // Seed matching incarnation with genuinely absent counters at terminal time.
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey: childKey, storePath },
      {
        sessionId: "sess-r15-absent",
        lifecycleRevision: "rev-r15-absent-1",
        continuationChainId: "chain-r15-absent",
        updatedAt: Date.now(),
        continuationChainTokens: BASE_TOKENS,
        continuationChainCount: 1,
        continuationChainStartedAt: Date.now() - 10_000,
      },
    );
    await seedChild(reqKey);

    const rec = createSubagentRegistrationRecord(
      {
        runId,
        childSessionKey: childKey,
        childAgentId: "main",
        sessionEntry: {
          sessionId: "sess-r15-absent",
          lifecycleRevision: "rev-r15-absent-1",
          continuationChainId: "chain-r15-absent",
        },
        requesterSessionKey: reqKey,
        requesterDisplayKey: reqKey,
        task: "[continuation:chain-hop:2] work",
        cleanup: "keep",
      },
      {
        now: Date.now() - 1_000,
        generation: 1,
        lifecycleGeneration: "gen-r15",
        childAgentId: "main",
      },
    );
    const now = Date.now();
    const planned = subagentTerminalTransition.complete(
      {
        options: {
          getRuntimeConfig: () => ({}),
          suppressAnnounceForSteerRestart: () => false,
        },
        newerGenerationOwnsSession: () => false,
      } as never,
      {
        runId,
        endedAt: now,
        outcome: { status: "ok" },
        reason: "subagent-complete",
        triggerCleanup: true,
        completionSnapshot: { resultText: "done", capturedAt: now },
      },
      rec,
      { now, suppressSessionEffects: false, structuredOutput: undefined, capture: undefined },
    );
    expect(planned?.entry.completion?.usage).toBeUndefined();

    // Real SIGKILL AFTER empty custody lookup on canonical state/openclaw.sqlite and BEFORE unknown-hold insert.
    resetContinuationCustodyProjection();
    await closeOpenClawAgentDatabasesForTestAsync();
    const killScript = [
      'import { DatabaseSync } from "node:sqlite";',
      'import { resolveOpenClawStateSqlitePath } from "./src/state/openclaw-state-db.paths.js";',
      'import { ensureContinuationCustodySchema } from "./src/auto-reply/continuation/custody/custody-store.worker.js";',
      "const db = new DatabaseSync(resolveOpenClawStateSqlitePath());",
      "ensureContinuationCustodySchema(db);",
      `const r = db.prepare("SELECT cohort_id FROM continuation_fold_cohorts WHERE cohort_id = ?").get(${JSON.stringify(childCohortId)});`,
      'if (r !== undefined) { throw new Error("expected empty lookup"); }',
      'process.kill(process.pid, "SIGKILL");',
    ].join("\n");
    const args = process.versions.bun ? ["-e", killScript] : ["--import", "tsx", "-e", killScript];
    const killed = spawn(process.execPath, args, {
      cwd: process.cwd(),
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const exited = await new Promise<{ signal: NodeJS.Signals | null; err: string }>(
      (resolve, reject) => {
        let err = "";
        const timer = setTimeout(() => {
          killed.kill("SIGKILL");
          reject(new Error(`r15 SIGKILL helper timed out: err=${err}`));
        }, 45_000);
        killed.stderr.on("data", (chunk: Buffer) => {
          err += chunk.toString("utf8");
        });
        killed.on("exit", (_code, signal) => {
          clearTimeout(timer);
          resolve({ signal, err });
        });
      },
    );
    expect(exited.signal, exited.err).toBe("SIGKILL");
    resetContinuationCustodyProjection();
    await closeOpenClawAgentDatabasesForTestAsync();

    // Live input becomes 700 on the EXACT SAME incarnation AFTER the pre-insert SIGKILL.
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey: childKey, storePath },
      { inputTokens: 700, outputTokens: 0 },
    );

    vi.setSystemTime(Date.now() + 120_000);
    await restart();

    const completion = planned?.entry.completion;
    expect(completion?.usageAbsentAtTerminal).toBe(true);
    await prepareSubagentContinuationAccounting({
      enabled: true,
      childSessionKey: childKey,
      childRunId: runId,
      childSessionIdentity: planned?.entry.childSessionIdentity,
      ...(completion?.usage
        ? { childUsageTokens: completion.usage.inputTokens + completion.usage.outputTokens }
        : {}),
      ...(completion?.usageAbsentAtTerminal ? { childUsageAbsentAtTerminal: true } : {}),
      requesterSessionKey: reqKey,
      task: "[continuation:chain-hop:2] work",
      queueCutoff: {},
      cfg: {},
      loadEntry: (key) => entry(key),
      invalidateSessionEntry: () => {},
    });
    await restart();

    const held = await listContinuationFoldCohorts({ states: ["held"] });
    const byId = new Map(held.map((c) => [c.cohortId, c]));
    expect(byId.get(childCohortId)).toMatchObject({
      state: "held",
      amountUnknown: true,
      targetSessionId: "sess-r15-absent",
      targetChainId: "chain-r15-absent",
      targetLifecycleRevision: "rev-r15-absent-1",
    });
    expect(byId.get(reqCohortId)).toMatchObject({ state: "held", amountUnknown: true });
    expect(entry(childKey)?.continuationChainTokens).toBe(BASE_TOKENS);
    expect(entry(childKey)?.continuationChainFoldReceipts ?? []).toEqual([]);
    expect(entry(reqKey)?.continuationChainTokens).toBe(BASE_TOKENS);
    expect(entry(reqKey)?.continuationChainFoldReceipts ?? []).toEqual([]);
  });

  it("keeps first terminal absence immutable across duplicate terminal callbacks and holds R14 legacy records without live-counter fallback (R16)", async () => {
    const { spawn } = await import("node:child_process");
    const { closeOpenClawAgentDatabasesForTestAsync } =
      await import("../../state/openclaw-agent-db-lifecycle.js");
    const { prepareSubagentContinuationAccounting } =
      await import("../../agents/subagent-announce.continuation.accounting.js");
    const { subagentTerminalTransition } =
      await import("../../agents/subagents/completion/subagent-terminal-transition.js");
    const { createSubagentRegistrationRecord } =
      await import("../../agents/subagents/registry/subagent-registry-run-launch-record.js");
    const { continuationFoldEventCohortId, continuationFoldRequesterCohortId } =
      await import("./delegate-fold-payment.js");

    const stateDir = expectDefined(process.env.OPENCLAW_STATE_DIR, "OPENCLAW_STATE_DIR");
    const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });

    // Case 1: Duplicate terminal callback after first terminal observation found no usage.
    const dupChild = "agent:main:subagent:r16-dup-terminal-child";
    const dupReq = "agent:main:subagent:r16-dup-terminal-req";
    const dupRun = "run-r16-dup-terminal";
    const dupChildCohort = continuationFoldEventCohortId(dupChild, dupRun);
    const dupReqCohort = continuationFoldRequesterCohortId(dupChild, dupRun);

    // Case 2: R14-written record (neither `usage` nor `usageAbsentAtTerminal`) at pre-insert cut + live 700.
    const legChild = "agent:main:subagent:r16-r14-legacy-child";
    const legReq = "agent:main:subagent:r16-r14-legacy-req";
    const legRun = "run-r16-r14-legacy";
    const legChildCohort = continuationFoldEventCohortId(legChild, legRun);
    const legReqCohort = continuationFoldRequesterCohortId(legChild, legRun);

    await upsertSessionEntryCore(
      { agentId: "main", sessionKey: dupChild, storePath },
      {
        sessionId: "sess-r16-dup",
        lifecycleRevision: "rev-r16-dup-1",
        continuationChainId: "chain-r16-dup",
        updatedAt: Date.now(),
        continuationChainTokens: BASE_TOKENS,
        continuationChainCount: 1,
        continuationChainStartedAt: Date.now() - 10_000,
      },
    );
    await seedChild(dupReq);
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey: legChild, storePath },
      {
        sessionId: "sess-r16-leg",
        lifecycleRevision: "rev-r16-leg-1",
        continuationChainId: "chain-r16-leg",
        updatedAt: Date.now(),
        continuationChainTokens: BASE_TOKENS,
        continuationChainCount: 1,
        continuationChainStartedAt: Date.now() - 10_000,
      },
    );
    await seedChild(legReq);

    const dupRec = createSubagentRegistrationRecord(
      {
        runId: dupRun,
        childSessionKey: dupChild,
        childAgentId: "main",
        sessionEntry: {
          sessionId: "sess-r16-dup",
          lifecycleRevision: "rev-r16-dup-1",
          continuationChainId: "chain-r16-dup",
        },
        requesterSessionKey: dupReq,
        requesterDisplayKey: dupReq,
        task: "[continuation:chain-hop:2] work",
        cleanup: "keep",
      },
      {
        now: Date.now() - 1_000,
        generation: 1,
        lifecycleGeneration: "gen-r16",
        childAgentId: "main",
      },
    );
    const now = Date.now();
    const terminalCtx = {
      options: {
        getRuntimeConfig: () => ({}),
        suppressAnnounceForSteerRestart: () => false,
      },
      newerGenerationOwnsSession: () => false,
    } as never;
    const terminalReq = {
      runId: dupRun,
      endedAt: now,
      outcome: { status: "ok" as const },
      reason: "subagent-complete" as const,
      triggerCleanup: true,
      completionSnapshot: { resultText: "done", capturedAt: now },
    };
    const firstTerminal = subagentTerminalTransition.complete(terminalCtx, terminalReq, dupRec, {
      now,
      suppressSessionEffects: false,
      structuredOutput: undefined,
      capture: undefined,
    });
    expect(firstTerminal?.entry.completion?.usage).toBeUndefined();
    expect(firstTerminal?.entry.completion?.usageAbsentAtTerminal).toBe(true);

    // Real pre-insert SIGKILL on canonical state/openclaw.sqlite.
    resetContinuationCustodyProjection();
    await closeOpenClawAgentDatabasesForTestAsync();
    const killScript = [
      'import { DatabaseSync } from "node:sqlite";',
      'import { resolveOpenClawStateSqlitePath } from "./src/state/openclaw-state-db.paths.js";',
      'import { ensureContinuationCustodySchema } from "./src/auto-reply/continuation/custody/custody-store.worker.js";',
      "const db = new DatabaseSync(resolveOpenClawStateSqlitePath());",
      "ensureContinuationCustodySchema(db);",
      `const r = db.prepare("SELECT cohort_id FROM continuation_fold_cohorts WHERE cohort_id IN (?, ?)").all(${JSON.stringify(dupChildCohort)}, ${JSON.stringify(legChildCohort)});`,
      'if (r.length !== 0) { throw new Error("expected empty lookup"); }',
      'process.kill(process.pid, "SIGKILL");',
    ].join("\n");
    const args = process.versions.bun ? ["-e", killScript] : ["--import", "tsx", "-e", killScript];
    const killed = spawn(process.execPath, args, {
      cwd: process.cwd(),
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const exited = await new Promise<{ signal: NodeJS.Signals | null; err: string }>(
      (resolve, reject) => {
        let err = "";
        const timer = setTimeout(() => {
          killed.kill("SIGKILL");
          reject(new Error(`r16 SIGKILL helper timed out: err=${err}`));
        }, 45_000);
        killed.stderr.on("data", (chunk: Buffer) => {
          err += chunk.toString("utf8");
        });
        killed.on("exit", (_code, signal) => {
          clearTimeout(timer);
          resolve({ signal, err });
        });
      },
    );
    expect(exited.signal, exited.err).toBe("SIGKILL");
    resetContinuationCustodyProjection();
    await closeOpenClawAgentDatabasesForTestAsync();

    // Live 700 appears on BOTH unchanged incarnations after the pre-insert SIGKILL.
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey: dupChild, storePath },
      { inputTokens: 700, outputTokens: 0 },
    );
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey: legChild, storePath },
      { inputTokens: 700, outputTokens: 0 },
    );

    // Duplicate terminal callback (lifecycle + agent.wait) on the ALREADY-terminal record MUST NOT
    // re-sample live 700 or mutate `completion.usage`.
    const secondTerminal = subagentTerminalTransition.complete(
      terminalCtx,
      terminalReq,
      expectDefined(firstTerminal?.entry, "first terminal entry"),
      {
        now: now + 50,
        suppressSessionEffects: false,
        structuredOutput: undefined,
        capture: undefined,
      },
    );
    expect(secondTerminal?.entry.completion?.usage).toBeUndefined();
    expect(secondTerminal?.entry.completion?.usageAbsentAtTerminal).toBe(true);

    vi.setSystemTime(Date.now() + 120_000);
    await restart();

    // Replay Case 1 (post duplicate terminal callback) & Case 2 (R14 legacy record: neither flag nor usage).
    const dupComp = secondTerminal?.entry.completion;
    await prepareSubagentContinuationAccounting({
      enabled: true,
      childSessionKey: dupChild,
      childRunId: dupRun,
      childSessionIdentity: secondTerminal?.entry.childSessionIdentity,
      ...(dupComp?.usage
        ? { childUsageTokens: dupComp.usage.inputTokens + dupComp.usage.outputTokens }
        : {}),
      ...(dupComp?.usageAbsentAtTerminal ? { childUsageAbsentAtTerminal: true } : {}),
      requesterSessionKey: dupReq,
      task: "[continuation:chain-hop:2] work",
      queueCutoff: {},
      cfg: {},
      loadEntry: (key) => entry(key),
      invalidateSessionEntry: () => {},
    });
    await prepareSubagentContinuationAccounting({
      enabled: true,
      childSessionKey: legChild,
      childRunId: legRun,
      childSessionIdentity: {
        sessionId: "sess-r16-leg",
        continuationChainId: "chain-r16-leg",
        lifecycleRevision: "rev-r16-leg-1",
      },
      // R14 legacy record: neither childUsageTokens nor childUsageAbsentAtTerminal is present!
      requesterSessionKey: legReq,
      task: "[continuation:chain-hop:2] work",
      queueCutoff: {},
      cfg: {},
      loadEntry: (key) => entry(key),
      invalidateSessionEntry: () => {},
    });
    await restart();

    const held = await listContinuationFoldCohorts({ states: ["held"] });
    const byId = new Map(held.map((c) => [c.cohortId, c]));

    // Case 1 (duplicate terminal callback): held amountUnknown, zero 700 charge.
    expect(byId.get(dupChildCohort)).toMatchObject({ state: "held", amountUnknown: true });
    expect(byId.get(dupReqCohort)).toMatchObject({ state: "held", amountUnknown: true });
    expect(entry(dupChild)?.continuationChainTokens).toBe(BASE_TOKENS);
    expect(entry(dupReq)?.continuationChainTokens).toBe(BASE_TOKENS);

    // Case 2 (R14 legacy record without flag or usage): held amountUnknown, zero 700 charge.
    expect(byId.get(legChildCohort)).toMatchObject({ state: "held", amountUnknown: true });
    expect(byId.get(legReqCohort)).toMatchObject({ state: "held", amountUnknown: true });
    expect(entry(legChild)?.continuationChainTokens).toBe(BASE_TOKENS);
    expect(entry(legReq)?.continuationChainTokens).toBe(BASE_TOKENS);
  });

  it("never mutates usage on an already-terminal R14/fleet record across duplicate callbacks and holds R7/fleet records missing chainId and counters (R17)", async () => {
    const { spawn } = await import("node:child_process");
    const { closeOpenClawAgentDatabasesForTestAsync } =
      await import("../../state/openclaw-agent-db-lifecycle.js");
    const { prepareSubagentContinuationAccounting } =
      await import("../../agents/subagent-announce.continuation.accounting.js");
    const { subagentTerminalTransition } =
      await import("../../agents/subagents/completion/subagent-terminal-transition.js");
    const { createSubagentRegistrationRecord } =
      await import("../../agents/subagents/registry/subagent-registry-run-launch-record.js");
    const { continuationFoldEventCohortId, continuationFoldRequesterCohortId } =
      await import("./delegate-fold-payment.js");

    const stateDir = expectDefined(process.env.OPENCLAW_STATE_DIR, "OPENCLAW_STATE_DIR");
    const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });

    // Path 1: R14-format already-terminal record (has chainId, neither `usage` nor `usageAbsentAtTerminal`)
    // + duplicate terminal callback after live 700 appears.
    const r14Child = "agent:main:subagent:r17-r14-dupwait-child";
    const r14Req = "agent:main:subagent:r17-r14-dupwait-req";
    const r14Run = "run-r17-r14-dupwait";
    const r14ChildCohort = continuationFoldEventCohortId(r14Child, r14Run);
    const r14ReqCohort = continuationFoldRequesterCohortId(r14Child, r14Run);

    // Path 2: R7 / deployed fleet (f9fcd3a5 / 41dbb17d / ab5a30ea) format terminal record:
    // `childSessionIdentity` has `{ sessionId, lifecycleRevision }` ONLY (NO `continuationChainId`),
    // NO `completion.usage`, NO `completion.usageAbsentAtTerminal`, and EMPTY live counters.
    const fleetChild = "agent:main:subagent:r17-fleet-empty-child";
    const fleetReq = "agent:main:subagent:r17-fleet-empty-req";
    const fleetRun = "run-r17-fleet-empty";
    const fleetChildCohort = continuationFoldEventCohortId(fleetChild, fleetRun);
    const fleetReqCohort = continuationFoldRequesterCohortId(fleetChild, fleetRun);

    await upsertSessionEntryCore(
      { agentId: "main", sessionKey: r14Child, storePath },
      {
        sessionId: "sess-r17-r14",
        lifecycleRevision: "rev-r17-r14-1",
        continuationChainId: "chain-r17-r14",
        updatedAt: Date.now(),
        continuationChainTokens: BASE_TOKENS,
        continuationChainCount: 1,
        continuationChainStartedAt: Date.now() - 10_000,
      },
    );
    await seedChild(r14Req);

    await upsertSessionEntryCore(
      { agentId: "main", sessionKey: fleetChild, storePath },
      {
        sessionId: "sess-r17-fleet",
        lifecycleRevision: "rev-r17-fleet-1",
        continuationChainId: "chain-r17-fleet",
        updatedAt: Date.now(),
        continuationChainTokens: BASE_TOKENS,
        continuationChainCount: 1,
        continuationChainStartedAt: Date.now() - 10_000,
      },
    );
    await seedChild(fleetReq);

    const endedAt = Date.now() - 500;
    const makeAlreadyTerminalLegacy = (
      runId: string,
      childSessionKey: string,
      requesterSessionKey: string,
      sessionEntry: { sessionId: string; lifecycleRevision: string; continuationChainId?: string },
    ) => {
      const base = createSubagentRegistrationRecord(
        {
          runId,
          childSessionKey,
          childAgentId: "main",
          sessionEntry,
          requesterSessionKey,
          requesterDisplayKey: requesterSessionKey,
          task: "[continuation:chain-hop:2] work",
          cleanup: "keep",
        },
        {
          now: endedAt - 1_000,
          generation: 1,
          lifecycleGeneration: "gen-r17",
          childAgentId: "main",
        },
      );
      return {
        ...base,
        execution: {
          ...base.execution,
          status: "terminal" as const,
          endedAt,
          outcome: { status: "ok" as const, endedAt },
        },
        endedReason: "subagent-complete" as const,
        // Exact R14 / fleet terminal completion: exists, NO `usage`, NO `usageAbsentAtTerminal`.
        completion: {
          required: true,
          resultText: "done",
          capturedAt: endedAt,
        },
      };
    };

    const r14Terminal = makeAlreadyTerminalLegacy(r14Run, r14Child, r14Req, {
      sessionId: "sess-r17-r14",
      lifecycleRevision: "rev-r17-r14-1",
      continuationChainId: "chain-r17-r14",
    });
    const fleetTerminal = makeAlreadyTerminalLegacy(fleetRun, fleetChild, fleetReq, {
      sessionId: "sess-r17-fleet",
      lifecycleRevision: "rev-r17-fleet-1",
      // Fleet builds (f9fcd3a5 / 41dbb17d / ab5a30ea) & R7 omit continuationChainId here.
    });

    // Real pre-insert SIGKILL on canonical state/openclaw.sqlite.
    resetContinuationCustodyProjection();
    await closeOpenClawAgentDatabasesForTestAsync();
    const killScript = [
      'import { DatabaseSync } from "node:sqlite";',
      'import { resolveOpenClawStateSqlitePath } from "./src/state/openclaw-state-db.paths.js";',
      'import { ensureContinuationCustodySchema } from "./src/auto-reply/continuation/custody/custody-store.worker.js";',
      "const db = new DatabaseSync(resolveOpenClawStateSqlitePath());",
      "ensureContinuationCustodySchema(db);",
      `const r = db.prepare("SELECT cohort_id FROM continuation_fold_cohorts WHERE cohort_id IN (?, ?)").all(${JSON.stringify(r14ChildCohort)}, ${JSON.stringify(fleetChildCohort)});`,
      'if (r.length !== 0) { throw new Error("expected empty lookup"); }',
      'process.kill(process.pid, "SIGKILL");',
    ].join("\n");
    const args = process.versions.bun ? ["-e", killScript] : ["--import", "tsx", "-e", killScript];
    const killed = spawn(process.execPath, args, {
      cwd: process.cwd(),
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const exited = await new Promise<{ signal: NodeJS.Signals | null; err: string }>(
      (resolve, reject) => {
        let err = "";
        const timer = setTimeout(() => {
          killed.kill("SIGKILL");
          reject(new Error(`r17 SIGKILL helper timed out: err=${err}`));
        }, 45_000);
        killed.stderr.on("data", (chunk: Buffer) => {
          err += chunk.toString("utf8");
        });
        killed.on("exit", (_code, signal) => {
          clearTimeout(timer);
          resolve({ signal, err });
        });
      },
    );
    expect(exited.signal, exited.err).toBe("SIGKILL");
    resetContinuationCustodyProjection();
    await closeOpenClawAgentDatabasesForTestAsync();

    // Live 700 appears on r14Child; fleetChild keeps empty live counters.
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey: r14Child, storePath },
      { inputTokens: 700, outputTokens: 0 },
    );

    const terminalCtx = {
      options: {
        getRuntimeConfig: () => ({}),
        suppressAnnounceForSteerRestart: () => false,
      },
      newerGenerationOwnsSession: () => false,
    } as never;

    // Duplicate `waitForSubagentCompletion` / `agent.wait` callback for the ALREADY-terminal R14
    // record MUST NOT write live 700 into `completion.usage`.
    const dupR14 = subagentTerminalTransition.complete(
      terminalCtx,
      {
        runId: r14Run,
        endedAt,
        outcome: { status: "ok" },
        reason: "subagent-complete",
        triggerCleanup: true,
        completionSnapshot: { resultText: "done", capturedAt: endedAt },
      },
      r14Terminal,
      {
        now: Date.now(),
        suppressSessionEffects: false,
        structuredOutput: undefined,
        capture: undefined,
      },
    );
    expect(dupR14?.entry.completion?.usage).toBeUndefined();

    // Duplicate terminal callback on the fleet record also leaves usage absent.
    const dupFleet = subagentTerminalTransition.complete(
      terminalCtx,
      {
        runId: fleetRun,
        endedAt,
        outcome: { status: "ok" },
        reason: "subagent-complete",
        triggerCleanup: true,
        completionSnapshot: { resultText: "done", capturedAt: endedAt },
      },
      fleetTerminal,
      {
        now: Date.now(),
        suppressSessionEffects: false,
        structuredOutput: undefined,
        capture: undefined,
      },
    );
    expect(dupFleet?.entry.completion?.usage).toBeUndefined();

    vi.setSystemTime(Date.now() + 120_000);
    await restart();

    // Replay BOTH upgraded records through accounting + 2nd recovery.
    const r14Comp = dupR14?.entry.completion;
    await prepareSubagentContinuationAccounting({
      enabled: true,
      childSessionKey: r14Child,
      childRunId: r14Run,
      childSessionIdentity: dupR14?.entry.childSessionIdentity,
      ...(r14Comp?.usage
        ? { childUsageTokens: r14Comp.usage.inputTokens + r14Comp.usage.outputTokens }
        : {}),
      ...(r14Comp?.usageAbsentAtTerminal ? { childUsageAbsentAtTerminal: true } : {}),
      requesterSessionKey: r14Req,
      task: "[continuation:chain-hop:2] work",
      queueCutoff: {},
      cfg: {},
      loadEntry: (key) => entry(key),
      invalidateSessionEntry: () => {},
    });
    const fleetComp = dupFleet?.entry.completion;
    await prepareSubagentContinuationAccounting({
      enabled: true,
      childSessionKey: fleetChild,
      childRunId: fleetRun,
      childSessionIdentity: dupFleet?.entry.childSessionIdentity,
      ...(fleetComp?.usage
        ? { childUsageTokens: fleetComp.usage.inputTokens + fleetComp.usage.outputTokens }
        : {}),
      ...(fleetComp?.usageAbsentAtTerminal ? { childUsageAbsentAtTerminal: true } : {}),
      requesterSessionKey: fleetReq,
      task: "[continuation:chain-hop:2] work",
      queueCutoff: {},
      cfg: {},
      loadEntry: (key) => entry(key),
      invalidateSessionEntry: () => {},
    });
    await restart();

    const held = await listContinuationFoldCohorts({ states: ["held"] });
    const byId = new Map(held.map((c) => [c.cohortId, c]));

    // Path 1 (R14 already-terminal + duplicate wait + live 700): BOTH held amountUnknown, zero 700 charge.
    expect(byId.get(r14ChildCohort)).toMatchObject({ state: "held", amountUnknown: true });
    expect(byId.get(r14ReqCohort)).toMatchObject({ state: "held", amountUnknown: true });
    expect(entry(r14Child)?.continuationChainTokens).toBe(BASE_TOKENS);
    expect(entry(r14Req)?.continuationChainTokens).toBe(BASE_TOKENS);

    // Path 2 (R7 / fleet record missing continuationChainId, flag, usage, and live counters):
    // BOTH durably held amountUnknown (NEVER lost/absent!), zero charges.
    expect(byId.get(fleetChildCohort)).toMatchObject({ state: "held", amountUnknown: true });
    expect(byId.get(fleetReqCohort)).toMatchObject({ state: "held", amountUnknown: true });
    expect(entry(fleetChild)?.continuationChainTokens).toBe(BASE_TOKENS);
    expect(entry(fleetReq)?.continuationChainTokens).toBe(BASE_TOKENS);
  });

  it("fails closed when a hold write is rejected by SQLite, recovers after fault clears, and exposes hold acknowledgement on R7/fleet paths (R18)", async () => {
    const { resolveOpenClawStateSqlitePath } =
      await import("../../state/openclaw-state-db.paths.js");
    const { prepareSubagentContinuationAccounting } =
      await import("../../agents/subagent-announce.continuation.accounting.js");
    const { continuationFoldEventCohortId, continuationFoldRequesterCohortId } =
      await import("./delegate-fold-payment.js");
    const { defaultRuntime } = await import("../../runtime.js");

    const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });
    const childKey = "agent:main:subagent:r18-trigger-hold-child";
    const reqKey = "agent:main:subagent:r18-trigger-hold-req";
    const runId = "run-r18-trigger-hold";
    const childCohortId = continuationFoldEventCohortId(childKey, runId);
    const reqCohortId = continuationFoldRequesterCohortId(childKey, runId);

    await upsertSessionEntryCore(
      { agentId: "main", sessionKey: childKey, storePath },
      {
        sessionId: "sess-r18-trig",
        lifecycleRevision: "rev-r18-trig-1",
        continuationChainId: "chain-r18-trig",
        updatedAt: Date.now(),
        continuationChainTokens: BASE_TOKENS,
        continuationChainCount: 1,
        continuationChainStartedAt: Date.now() - 10_000,
      },
    );
    await seedChild(reqKey);

    // Ensure custody tables exist, then install Astra's test-only SQLite trigger rejecting held inserts.
    await hydrateContinuationCustody();
    await listContinuationFoldCohorts({ states: ["held"] });
    const { annotateContinuationFoldCohort } = await import("./custody/custody-store.js");
    await annotateContinuationFoldCohort({
      ownerSessionKey: "agent:main:subagent:r18-bootstrap",
      cohortId: "continuation-fold-r18-bootstrap",
      amount: 1,
      amountUnknown: true,
      records: [],
      initialState: "held",
      initialPayer: "bootstrap",
      now: Date.now(),
    });
    const stateDbPath = resolveOpenClawStateSqlitePath();
    await closeOpenClawStateDatabaseAsync();
    fs.chmodSync(stateDbPath, 0o444);

    const logs: string[] = [];
    const logSpy = vi.spyOn(defaultRuntime, "log").mockImplementation((msg: unknown) => {
      logs.push(String(msg));
    });
    try {
      await expect(
        prepareSubagentContinuationAccounting({
          enabled: true,
          childSessionKey: childKey,
          childRunId: runId,
          // R7-format identity: sessionId + lifecycleRevision, NO continuationChainId, NO usage.
          childSessionIdentity: {
            sessionId: "sess-r18-trig",
            lifecycleRevision: "rev-r18-trig-1",
          },
          requesterSessionKey: reqKey,
          task: "[continuation:chain-hop:2] work",
          queueCutoff: {},
          cfg: {},
          loadEntry: (key) => entry(key),
          invalidateSessionEntry: () => {},
        }),
      ).rejects.toThrow(/readonly/i);
      // Must NEVER log "Held child chain cost" when the durable hold write failed!
      expect(
        logs.some((m) => m.includes("Held child chain cost") && m.includes(childCohortId)),
      ).toBe(false);
    } finally {
      logSpy.mockRestore();
      await closeOpenClawStateDatabaseAsync();
      fs.chmodSync(stateDbPath, 0o644);
    }

    // Reopen after fault clears + replay + 2nd recovery: obligation MUST reach durable held state
    // AND immediate return value MUST acknowledge HELD (never [0, 0, false]).
    vi.setSystemTime(Date.now() + 120_000);
    await restart();
    const res = await prepareSubagentContinuationAccounting({
      enabled: true,
      childSessionKey: childKey,
      childRunId: runId,
      childSessionIdentity: {
        sessionId: "sess-r18-trig",
        lifecycleRevision: "rev-r18-trig-1",
      },
      requesterSessionKey: reqKey,
      task: "[continuation:chain-hop:2] work",
      queueCutoff: {},
      cfg: {},
      loadEntry: (key) => entry(key),
      invalidateSessionEntry: () => {},
    });
    expect(Boolean(res.childChainFold)).toBe(true);
    expect(res.childChainFoldHeld).toEqual({
      cohortId: childCohortId,
      reason: "missing-child-identity",
      amountUnknown: true,
    });
    await restart();

    const held = await listContinuationFoldCohorts({ states: ["held"] });
    const byId = new Map(held.map((c) => [c.cohortId, c]));
    expect(byId.get(childCohortId)).toMatchObject({ state: "held", amountUnknown: true });
    expect(byId.get(reqCohortId)).toMatchObject({ state: "held", amountUnknown: true });
    expect(entry(childKey)?.continuationChainTokens).toBe(BASE_TOKENS);
    expect(entry(reqKey)?.continuationChainTokens).toBe(BASE_TOKENS);
  });

  it("retains 12/12 durable unknown holds across real completeSubagentRunAttempt payloads from fleet commits f9fcd3a5, 41dbb17d, and ab5a30ea (R18)", async () => {
    const crypto = await import("node:crypto");
    const { rowToSubagentRunRecord } =
      await import("../../agents/subagents/registry/subagent-registry.store.codec.js");
    const { subagentTerminalTransition } =
      await import("../../agents/subagents/completion/subagent-terminal-transition.js");
    const { prepareSubagentContinuationAccounting } =
      await import("../../agents/subagent-announce.continuation.accounting.js");
    const { continuationFoldEventCohortId, continuationFoldRequesterCohortId } =
      await import("./delegate-fold-payment.js");

    // Verbatim SQLite subagent_runs rows generated by each fleet commit's real completeSubagentRunAttempt.
    const REAL_FLEET_FIXTURES = {
      f9fcd3a5: {
        empty: {
          row: {
            run_id: "run-fleet-f9fcd3a5-empty",
            child_session_key: "agent:main:subagent:fleet-f9fcd3a5-empty",
            controller_session_key: "agent:main:subagent:fleet-req-f9fcd3a5-empty",
            controller_store_path: null,
            requester_session_key: "agent:main:subagent:fleet-req-f9fcd3a5-empty",
            requester_store_path: null,
            created_at: 1769999999000,
            payload_json:
              '{"runId":"run-fleet-f9fcd3a5-empty","taskRunId":"run-fleet-f9fcd3a5-empty","childSessionKey":"agent:main:subagent:fleet-f9fcd3a5-empty","childAgentId":"main","childSessionIdentity":{"sessionId":"sess-fleet-f9fcd3a5-empty","lifecycleRevision":"rev-fleet-f9fcd3a5-empty"},"controllerSessionKey":"agent:main:subagent:fleet-req-f9fcd3a5-empty","requesterSessionKey":"agent:main:subagent:fleet-req-f9fcd3a5-empty","requesterDisplayKey":"agent:main:subagent:fleet-req-f9fcd3a5-empty","task":"[continuation:chain-hop:2] work","cleanup":"keep","spawnMode":"run","runTimeoutSeconds":0,"swarmLaunchPending":false,"generation":1,"createdAt":1769999999000,"execution":{"status":"terminal","startedAt":1769999999000,"lifecycleGeneration":"fleet-f9fcd3a5","endedAt":1770000000000,"outcome":{"status":"ok","startedAt":1769999999000,"endedAt":1770000000000,"elapsedMs":1000}},"completion":{"required":false,"resultText":"done","capturedAt":1770000000000},"delivery":{"status":"pending"},"sessionStartedAt":1769999999000,"accumulatedRuntimeMs":0,"cleanupHandled":false,"endedReason":"subagent-complete"}',
          },
          payloadSha256: "4fb332a5015fbabb57a276eb36dfaa86a4ec7d43559fdac4d81bda9c9aee014f",
        },
        live700: {
          row: {
            run_id: "run-fleet-f9fcd3a5-700",
            child_session_key: "agent:main:subagent:fleet-f9fcd3a5-700",
            controller_session_key: "agent:main:subagent:fleet-req-f9fcd3a5-700",
            controller_store_path: null,
            requester_session_key: "agent:main:subagent:fleet-req-f9fcd3a5-700",
            requester_store_path: null,
            created_at: 1769999999000,
            payload_json:
              '{"runId":"run-fleet-f9fcd3a5-700","taskRunId":"run-fleet-f9fcd3a5-700","childSessionKey":"agent:main:subagent:fleet-f9fcd3a5-700","childAgentId":"main","childSessionIdentity":{"sessionId":"sess-fleet-f9fcd3a5-700","lifecycleRevision":"rev-fleet-f9fcd3a5-700"},"controllerSessionKey":"agent:main:subagent:fleet-req-f9fcd3a5-700","requesterSessionKey":"agent:main:subagent:fleet-req-f9fcd3a5-700","requesterDisplayKey":"agent:main:subagent:fleet-req-f9fcd3a5-700","task":"[continuation:chain-hop:2] work","cleanup":"keep","spawnMode":"run","runTimeoutSeconds":0,"swarmLaunchPending":false,"generation":1,"createdAt":1769999999000,"execution":{"status":"terminal","startedAt":1769999999000,"lifecycleGeneration":"fleet-f9fcd3a5","endedAt":1770000000000,"outcome":{"status":"ok","startedAt":1769999999000,"endedAt":1770000000000,"elapsedMs":1000}},"completion":{"required":false,"resultText":"done","capturedAt":1770000000000},"delivery":{"status":"pending"},"sessionStartedAt":1769999999000,"accumulatedRuntimeMs":0,"cleanupHandled":false,"endedReason":"subagent-complete"}',
          },
          payloadSha256: "0113acbb13e43f285a0fda2ea7c854f6edff89b8dd468fe23be040e1edaf028c",
        },
      },
      "41dbb17d": {
        empty: {
          row: {
            run_id: "run-fleet-41dbb17d-empty",
            child_session_key: "agent:main:subagent:fleet-41dbb17d-empty",
            controller_session_key: "agent:main:subagent:fleet-req-41dbb17d-empty",
            controller_store_path: null,
            requester_session_key: "agent:main:subagent:fleet-req-41dbb17d-empty",
            requester_store_path: null,
            created_at: 1769999999000,
            payload_json:
              '{"runId":"run-fleet-41dbb17d-empty","taskRunId":"run-fleet-41dbb17d-empty","childSessionKey":"agent:main:subagent:fleet-41dbb17d-empty","childAgentId":"main","childSessionIdentity":{"sessionId":"sess-fleet-41dbb17d-empty","lifecycleRevision":"rev-fleet-41dbb17d-empty"},"controllerSessionKey":"agent:main:subagent:fleet-req-41dbb17d-empty","requesterSessionKey":"agent:main:subagent:fleet-req-41dbb17d-empty","requesterDisplayKey":"agent:main:subagent:fleet-req-41dbb17d-empty","task":"[continuation:chain-hop:2] work","cleanup":"keep","spawnMode":"run","runTimeoutSeconds":0,"swarmLaunchPending":false,"generation":1,"createdAt":1769999999000,"execution":{"status":"terminal","startedAt":1769999999000,"lifecycleGeneration":"fleet-41dbb17d","endedAt":1770000000000,"outcome":{"status":"ok","startedAt":1769999999000,"endedAt":1770000000000,"elapsedMs":1000}},"completion":{"required":false,"resultText":"done","capturedAt":1770000000000},"delivery":{"status":"pending"},"sessionStartedAt":1769999999000,"accumulatedRuntimeMs":0,"cleanupHandled":false,"endedReason":"subagent-complete"}',
          },
          payloadSha256: "b5203ff8df02edcb8416db7b25d89e57e1dcdebdf11524f8d806e5534299c45d",
        },
        live700: {
          row: {
            run_id: "run-fleet-41dbb17d-700",
            child_session_key: "agent:main:subagent:fleet-41dbb17d-700",
            controller_session_key: "agent:main:subagent:fleet-req-41dbb17d-700",
            controller_store_path: null,
            requester_session_key: "agent:main:subagent:fleet-req-41dbb17d-700",
            requester_store_path: null,
            created_at: 1769999999000,
            payload_json:
              '{"runId":"run-fleet-41dbb17d-700","taskRunId":"run-fleet-41dbb17d-700","childSessionKey":"agent:main:subagent:fleet-41dbb17d-700","childAgentId":"main","childSessionIdentity":{"sessionId":"sess-fleet-41dbb17d-700","lifecycleRevision":"rev-fleet-41dbb17d-700"},"controllerSessionKey":"agent:main:subagent:fleet-req-41dbb17d-700","requesterSessionKey":"agent:main:subagent:fleet-req-41dbb17d-700","requesterDisplayKey":"agent:main:subagent:fleet-req-41dbb17d-700","task":"[continuation:chain-hop:2] work","cleanup":"keep","spawnMode":"run","runTimeoutSeconds":0,"swarmLaunchPending":false,"generation":1,"createdAt":1769999999000,"execution":{"status":"terminal","startedAt":1769999999000,"lifecycleGeneration":"fleet-41dbb17d","endedAt":1770000000000,"outcome":{"status":"ok","startedAt":1769999999000,"endedAt":1770000000000,"elapsedMs":1000}},"completion":{"required":false,"resultText":"done","capturedAt":1770000000000},"delivery":{"status":"pending"},"sessionStartedAt":1769999999000,"accumulatedRuntimeMs":0,"cleanupHandled":false,"endedReason":"subagent-complete"}',
          },
          payloadSha256: "0d5d73d88d3552d02b83e53eae507beae050088e2ffa12cb4f781288113952aa",
        },
      },
      ab5a30ea: {
        empty: {
          row: {
            run_id: "run-fleet-ab5a30ea-empty",
            child_session_key: "agent:main:subagent:fleet-ab5a30ea-empty",
            controller_session_key: "agent:main:subagent:fleet-req-ab5a30ea-empty",
            controller_store_path: null,
            requester_session_key: "agent:main:subagent:fleet-req-ab5a30ea-empty",
            requester_store_path: null,
            created_at: 1769999999000,
            payload_json:
              '{"runId":"run-fleet-ab5a30ea-empty","taskRunId":"run-fleet-ab5a30ea-empty","childSessionKey":"agent:main:subagent:fleet-ab5a30ea-empty","childAgentId":"main","childSessionIdentity":{"sessionId":"sess-fleet-ab5a30ea-empty","lifecycleRevision":"rev-fleet-ab5a30ea-empty"},"controllerSessionKey":"agent:main:subagent:fleet-req-ab5a30ea-empty","requesterSessionKey":"agent:main:subagent:fleet-req-ab5a30ea-empty","requesterDisplayKey":"agent:main:subagent:fleet-req-ab5a30ea-empty","task":"[continuation:chain-hop:2] work","cleanup":"keep","spawnMode":"run","runTimeoutSeconds":0,"swarmLaunchPending":false,"generation":1,"createdAt":1769999999000,"execution":{"status":"terminal","startedAt":1769999999000,"lifecycleGeneration":"fleet-ab5a30ea","endedAt":1770000000000,"outcome":{"status":"ok","startedAt":1769999999000,"endedAt":1770000000000,"elapsedMs":1000}},"completion":{"required":false,"resultText":"done","capturedAt":1770000000000},"delivery":{"status":"pending"},"sessionStartedAt":1769999999000,"accumulatedRuntimeMs":0,"cleanupHandled":false,"endedReason":"subagent-complete"}',
          },
          payloadSha256: "4d8dd863dd424faf9ddec78fe498bd367b83b250cb991e476665d16eca4ecb8a",
        },
        live700: {
          row: {
            run_id: "run-fleet-ab5a30ea-700",
            child_session_key: "agent:main:subagent:fleet-ab5a30ea-700",
            controller_session_key: "agent:main:subagent:fleet-req-ab5a30ea-700",
            controller_store_path: null,
            requester_session_key: "agent:main:subagent:fleet-req-ab5a30ea-700",
            requester_store_path: null,
            created_at: 1769999999000,
            payload_json:
              '{"runId":"run-fleet-ab5a30ea-700","taskRunId":"run-fleet-ab5a30ea-700","childSessionKey":"agent:main:subagent:fleet-ab5a30ea-700","childAgentId":"main","childSessionIdentity":{"sessionId":"sess-fleet-ab5a30ea-700","lifecycleRevision":"rev-fleet-ab5a30ea-700"},"controllerSessionKey":"agent:main:subagent:fleet-req-ab5a30ea-700","requesterSessionKey":"agent:main:subagent:fleet-req-ab5a30ea-700","requesterDisplayKey":"agent:main:subagent:fleet-req-ab5a30ea-700","task":"[continuation:chain-hop:2] work","cleanup":"keep","spawnMode":"run","runTimeoutSeconds":0,"swarmLaunchPending":false,"generation":1,"createdAt":1769999999000,"execution":{"status":"terminal","startedAt":1769999999000,"lifecycleGeneration":"fleet-ab5a30ea","endedAt":1770000000000,"outcome":{"status":"ok","startedAt":1769999999000,"endedAt":1770000000000,"elapsedMs":1000}},"completion":{"required":false,"resultText":"done","capturedAt":1770000000000},"delivery":{"status":"pending"},"sessionStartedAt":1769999999000,"accumulatedRuntimeMs":0,"cleanupHandled":false,"endedReason":"subagent-complete"}',
          },
          payloadSha256: "f839645f52c0869a740a65bd55ad904d8f14c8e6e3efe0d0eaab74380f43e3ae",
        },
      },
    } as const;

    const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });
    const ctx = {
      options: {
        getRuntimeConfig: () => ({}),
        suppressAnnounceForSteerRestart: () => false,
      },
      newerGenerationOwnsSession: () => false,
    } as never;

    for (const [sha, pair] of Object.entries(REAL_FLEET_FIXTURES)) {
      for (const [kind, item] of [
        ["empty", pair.empty],
        ["live700", pair.live700],
      ] as const) {
        const digest = crypto.createHash("sha256").update(item.row.payload_json).digest("hex");
        expect(digest, `${sha}/${kind} sha256`).toBe(item.payloadSha256);

        const record = expectDefined(
          rowToSubagentRunRecord(item.row as never),
          `rehydrate ${sha}/${kind}`,
        );
        expect(record.completion?.usage).toBeUndefined();
        expect(record.childSessionIdentity?.continuationChainId).toBeUndefined();

        await upsertSessionEntryCore(
          { agentId: "main", sessionKey: record.childSessionKey, storePath },
          {
            sessionId: expectDefined(record.childSessionIdentity?.sessionId, "fleet sess"),
            lifecycleRevision: expectDefined(
              record.childSessionIdentity?.lifecycleRevision,
              "fleet rev",
            ),
            continuationChainId: `chain-live-${sha}-${kind}`,
            updatedAt: Date.now(),
            continuationChainTokens: BASE_TOKENS,
            continuationChainCount: 1,
            continuationChainStartedAt: Date.now() - 10_000,
            ...(kind === "live700" ? { inputTokens: 700, outputTokens: 0 } : {}),
          },
        );
        await seedChild(record.requesterSessionKey);

        // Duplicate terminal callback after live 700 appears MUST NOT write usage into the fleet record.
        const dup = subagentTerminalTransition.complete(
          ctx,
          {
            runId: record.runId,
            endedAt: expectDefined(record.execution.endedAt, "endedAt"),
            outcome: { status: "ok" },
            reason: "subagent-complete",
            triggerCleanup: true,
            completionSnapshot: {
              resultText: "done",
              capturedAt: expectDefined(record.execution.endedAt, "endedAt"),
            },
          },
          record,
          {
            now: Date.now(),
            suppressSessionEffects: false,
            structuredOutput: undefined,
            capture: undefined,
          },
        );
        expect(dup?.entry.completion?.usage).toBeUndefined();

        const acc = await prepareSubagentContinuationAccounting({
          enabled: true,
          childSessionKey: record.childSessionKey,
          childRunId: record.runId,
          childSessionIdentity: dup?.entry.childSessionIdentity,
          requesterSessionKey: record.requesterSessionKey,
          task: record.task,
          queueCutoff: {},
          cfg: {},
          loadEntry: (key) => entry(key),
          invalidateSessionEntry: () => {},
        });
        expect(Boolean(acc.childChainFold)).toBe(true);
        expect(acc.childChainFoldHeld).toEqual({
          cohortId: continuationFoldEventCohortId(record.childSessionKey, record.runId),
          reason: "missing-child-identity",
          amountUnknown: true,
        });
      }
    }

    vi.setSystemTime(Date.now() + 120_000);
    await restart();
    await restart();

    const held = await listContinuationFoldCohorts({ states: ["held"] });
    const byId = new Map(held.map((c) => [c.cohortId, c]));
    for (const pair of Object.values(REAL_FLEET_FIXTURES)) {
      for (const item of [pair.empty, pair.live700]) {
        const cId = continuationFoldEventCohortId(item.row.child_session_key, item.row.run_id);
        const rId = continuationFoldRequesterCohortId(item.row.child_session_key, item.row.run_id);
        expect(byId.get(cId)).toMatchObject({ state: "held", amountUnknown: true });
        expect(byId.get(cId)?.targetChainId).toBeUndefined();
        expect(byId.get(rId)).toMatchObject({ state: "held", amountUnknown: true });
        expect(entry(item.row.child_session_key)?.continuationChainTokens).toBe(BASE_TOKENS);
        expect(entry(item.row.requester_session_key)?.continuationChainTokens).toBe(BASE_TOKENS);
      }
    }
  });

  it("keeps native announce cleanup incomplete and retryable when a hold write fails so native restart reaches durable held state (R19)", async () => {
    const custodyStore = await import("./custody/custody-store.js");
    const { annotateContinuationFoldCohort } = custodyStore;
    const { continuationFoldEventCohortId, continuationFoldRequesterCohortId } =
      await import("./delegate-fold-payment.js");
    const { runSubagentAnnounceFlow } =
      await import("../../agents/subagents/announce/subagent-announce.js");
    const { coordinateSubagentContinuation } =
      await import("../../agents/subagent-announce.continuation.runtime.js");
    const { SubagentLifecycleController } =
      await import("../../agents/subagents/registry/subagent-registry-lifecycle.js");
    const { createSubagentRegistrationRecord } =
      await import("../../agents/subagents/registry/subagent-registry-run-launch-record.js");
    const { subagentRuns } =
      await import("../../agents/subagents/registry/subagent-registry-memory.js");

    const { saveSubagentRegistryToSqlite, loadSubagentRegistryFromSqlite } =
      await import("../../agents/subagents/registry/subagent-registry-state.fixture.test-support.js");
    const r19StorePath = resolveSessionStorePathCore(undefined, { agentId: "main" });

    const cases = [
      {
        label: "r7",
        runId: "run-r19-r7-native",
        childKey: "agent:main:subagent:r19-r7-child",
        reqKey: "agent:main:r19-r7-req",
        childIdentity: { sessionId: "sess-r19-r7", lifecycleRevision: "rev-r19-r7-1" },
        usageAbsentAtTerminal: false,
        expectedReason: "missing-child-identity",
      },
      {
        label: "flag-only",
        runId: "run-r19-flag-native",
        childKey: "agent:main:subagent:r19-flag-child",
        reqKey: "agent:main:r19-flag-req",
        childIdentity: {
          sessionId: "sess-r19-flag",
          continuationChainId: "chain-r19-flag",
          lifecycleRevision: "rev-r19-flag-1",
        },
        usageAbsentAtTerminal: true,
        expectedReason: "usage-unavailable",
      },
    ] as const;

    // Ensure state DB + custody tables are initialized before installing TEMP TRIGGER.
    await annotateContinuationFoldCohort({
      ownerSessionKey: "agent:main:subagent:r19-bootstrap",
      cohortId: "continuation-fold-r19-bootstrap",
      amount: 1,
      amountUnknown: true,
      records: [],
      initialState: "held",
      initialPayer: "bootstrap",
      now: Date.now(),
    });

    const records = new Map<string, ReturnType<typeof createSubagentRegistrationRecord>>();
    for (const c of cases) {
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey: c.childKey, storePath: r19StorePath },
        {
          sessionId: c.childIdentity.sessionId,
          ...("continuationChainId" in c.childIdentity
            ? { continuationChainId: c.childIdentity.continuationChainId }
            : {}),
          lifecycleRevision: c.childIdentity.lifecycleRevision,
          updatedAt: Date.now(),
          continuationChainTokens: BASE_TOKENS,
          continuationChainCount: 1,
          continuationChainStartedAt: Date.now() - 10_000,
        },
      );
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey: c.reqKey, storePath: r19StorePath },
        {
          sessionId: `sess-req-${c.label}`,
          continuationChainId: `chain-req-${c.label}`,
          lifecycleRevision: `rev-req-${c.label}-1`,
          updatedAt: Date.now(),
          continuationChainTokens: BASE_TOKENS,
          continuationChainCount: 1,
          continuationChainStartedAt: Date.now() - 10_000,
        },
      );
      const rec = createSubagentRegistrationRecord(
        {
          runId: c.runId,
          childSessionKey: c.childKey,
          childAgentId: "main",
          requesterSessionKey: c.reqKey,
          requesterDisplayKey: c.reqKey,
          task: "[continuation:chain-hop:2] native hold failure control",
          cleanup: "keep",
        },
        {
          now: Date.now() - 5_000,
          generation: 1,
          lifecycleGeneration: "gen-r19-1",
          childAgentId: "main",
        },
      );
      rec.childSessionIdentity = c.childIdentity;
      rec.execution.status = "terminal";
      rec.execution.endedAt = Date.now() - 1_000;
      rec.completion = {
        ...rec.completion,
        required: rec.completion?.required ?? true,
        resultText: "done",
        capturedAt: Date.now() - 1_000,
        ...(c.usageAbsentAtTerminal ? { usageAbsentAtTerminal: true } : {}),
      };
      rec.delivery = { ...rec.delivery, status: "pending" };
      records.set(c.runId, rec);
      subagentRuns.set(c.runId, rec);
    }
    saveSubagentRegistryToSqlite(records);

    const runNativeCleanupOnce = async (runId: string) => {
      const resumedRuns = new Set<object>();
      let scheduledRetry = false;
      const controller = new SubagentLifecycleController({
        runs: subagentRuns,
        resumedRuns,
        subagentAnnounceTimeoutMs: 10_000,
        getRuntimeConfig: () => ({ agents: { defaults: { continuation: { enabled: true } } } }),
        clearPendingLifecycleError: () => {},
        countPendingDescendantRuns: async () => 0,
        getLatestRunForChildSession: (childKey) =>
          [...subagentRuns.values()].find((r) => r.childSessionKey === childKey) ?? null,
        suppressAnnounceForSteerRestart: () => false,
        shouldEmitEndedHookForRun: () => false,
        emitSubagentEndedHookForRun: async () => {},
        emitSubagentProgressEndedForRun: async () => {},
        notifyContextEngineSubagentEnded: async () => {},
        retireSupersededRun: async () => {},
        adoptDescendantReview: async () => {},
        resumeSubagentRun: () => {
          scheduledRetry = true;
        },
        confirmProvisionalKill: () => {},
        callGateway: (async () => ({})) as unknown as ConstructorParameters<
          typeof SubagentLifecycleController
        >[0]["callGateway"],
        captureSubagentCompletionReply: async () => undefined,
        runSubagentAnnounceFlow: (announceParams) => runSubagentAnnounceFlow(announceParams),
        maybeWakeRequesterAfterAllChildrenSettled: async () => false,
        warn: () => {},
      });
      const bgWork: Promise<unknown>[] = [];
      const origRunBg = controller.runBackgroundWork;
      controller.runBackgroundWork = (runEntry, run) => {
        const p = origRunBg(runEntry, run);
        bgWork.push(p);
        return p;
      };
      controller.startSubagentAnnounceCleanupFlow(subagentRuns.get(runId)!);
      await Promise.allSettled(bgWork);
      return { record: subagentRuns.get(runId)!, scheduledRetry };
    };

    const holdWriteSpy = vi
      .spyOn(custodyStore, "annotateContinuationFoldCohort")
      .mockRejectedValue(new Error("r19-injected-hold-write-failure"));
    try {
      for (const c of cases) {
        const { record: afterFailure } = await runNativeCleanupOnce(c.runId);
        // Native restart discovery requires delivery.status in ('pending','in_progress') and cleanupHandled === false!
        expect(afterFailure.delivery?.status).not.toBe("delivered");
        expect(["pending", "in_progress"]).toContain(afterFailure.delivery?.status);
        expect(afterFailure.cleanupHandled).toBe(false);
        expect(afterFailure.cleanupCompletedAt).toBeUndefined();
        const persistedAfterFailure = loadSubagentRegistryFromSqlite().get(c.runId);
        expect(["pending", "in_progress"]).toContain(persistedAfterFailure?.delivery?.status);
        expect(persistedAfterFailure?.cleanupHandled).toBe(false);
        expect(persistedAfterFailure?.cleanupCompletedAt).toBeUndefined();
      }
    } finally {
      holdWriteSpy.mockRestore();
    }

    // Verify no cohorts leaked during the failed hold writes.
    const beforeRecovery = await listContinuationFoldCohorts({
      states: ["unpaid", "paying", "held", "paid"],
    });
    for (const c of cases) {
      const cId = continuationFoldEventCohortId(c.childKey, c.runId);
      expect(beforeRecovery.some((row) => row.cohortId === cId)).toBe(false);
    }

    // Simulate process death + fresh reopen after fault cleared: native resume path ONLY
    // (no manual accounting call) re-enters runSubagentAnnounceFlow -> coordinateSubagentContinuation
    // -> prepareSubagentContinuationAccounting and reaches durable held state on both child & requester.
    vi.setSystemTime(Date.now() + 120_000);
    await closeOpenClawStateDatabaseAsync();
    for (const c of cases) {
      await runNativeCleanupOnce(c.runId);
    }
    await restart();

    // Also verify coordinateSubagentContinuation explicitly exposes childChainFoldHeld on replay.
    for (const c of cases) {
      const rec = subagentRuns.get(c.runId)!;
      const coord = await coordinateSubagentContinuation({
        cfg: { agents: { defaults: { continuation: { enabled: true } } } },
        childSessionKey: c.childKey,
        childRunId: c.runId,
        childSessionIdentity: c.childIdentity,
        ...(c.usageAbsentAtTerminal ? { childUsageAbsentAtTerminal: true } : {}),
        targetRequesterSessionKey: c.reqKey,
        task: rec.task,
        findings: "done",
        skipAnnounceDelivery: true,
        followUpActive: false,
        loadEntry: (key) => entry(key),
        invalidateSessionEntry: () => {},
      });
      expect(coord.childChainFoldHeld).toEqual({
        cohortId: continuationFoldEventCohortId(c.childKey, c.runId),
        reason: c.expectedReason,
        amountUnknown: true,
      });
    }

    const held = await listContinuationFoldCohorts({ states: ["held"] });
    const byId = new Map(held.map((c) => [c.cohortId, c]));
    for (const c of cases) {
      const cId = continuationFoldEventCohortId(c.childKey, c.runId);
      const rId = continuationFoldRequesterCohortId(c.childKey, c.runId);
      expect(byId.get(cId)).toMatchObject({ state: "held", amountUnknown: true });
      expect(byId.get(rId)).toMatchObject({ state: "held", amountUnknown: true });
      expect(entry(c.childKey)?.continuationChainTokens).toBe(BASE_TOKENS);
      expect(entry(c.reqKey)?.continuationChainTokens).toBe(BASE_TOKENS);
      subagentRuns.delete(c.runId);
    }
  });

  it("preserves durable continuation fold holds across cold restart even when requesterOperatorSource is absent and delivery is refused (R20)", async () => {
    const custodyStore = await import("./custody/custody-store.js");
    const { continuationFoldEventCohortId, continuationFoldRequesterCohortId } =
      await import("./delegate-fold-payment.js");
    const { createSubagentRegistrationRecord } =
      await import("../../agents/subagents/registry/subagent-registry-run-launch-record.js");
    const { subagentRuns } =
      await import("../../agents/subagents/registry/subagent-registry-memory.js");
    const { saveSubagentRegistryToSqlite, loadSubagentRegistryFromSqlite } =
      await import("../../agents/subagents/registry/subagent-registry-state.fixture.test-support.js");
    const { prepareRestartCompletionCustody } =
      await import("../../gateway/session-restart-resume-custody.js");
    const r20StorePath = resolveSessionStorePathCore(undefined, { agentId: "main" });

    const cases = [
      {
        label: "r7-no-source",
        runId: "run-r20-r7-no-source",
        childKey: "agent:main:subagent:r20-r7-child",
        reqKey: "agent:main:r20-r7-req",
        childIdentity: { sessionId: "sess-r20-r7", lifecycleRevision: "rev-r20-r7-1" },
        usageAbsentAtTerminal: false,
      },
      {
        label: "flag-no-source",
        runId: "run-r20-flag-no-source",
        childKey: "agent:main:subagent:r20-flag-child",
        reqKey: "agent:main:r20-flag-req",
        childIdentity: {
          sessionId: "sess-r20-flag",
          continuationChainId: "chain-r20-flag",
          lifecycleRevision: "rev-r20-flag-1",
        },
        usageAbsentAtTerminal: true,
      },
    ] as const;

    const records = new Map<string, ReturnType<typeof createSubagentRegistrationRecord>>();
    const restartEntries: Array<{
      sessionKey: string;
      entry: { sessionId: string; lifecycleRevision: string };
    }> = [];
    for (const c of cases) {
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey: c.childKey, storePath: r20StorePath },
        {
          sessionId: c.childIdentity.sessionId,
          ...("continuationChainId" in c.childIdentity
            ? { continuationChainId: c.childIdentity.continuationChainId }
            : {}),
          lifecycleRevision: c.childIdentity.lifecycleRevision,
          updatedAt: Date.now(),
          continuationChainTokens: BASE_TOKENS,
          continuationChainCount: 1,
          continuationChainStartedAt: Date.now() - 10_000,
        },
      );
      const reqSessionId = `sess-req-${c.label}`;
      const reqLifecycleRevision = `rev-req-${c.label}-1`;
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey: c.reqKey, storePath: r20StorePath },
        {
          sessionId: reqSessionId,
          continuationChainId: `chain-req-${c.label}`,
          lifecycleRevision: reqLifecycleRevision,
          updatedAt: Date.now(),
          continuationChainTokens: BASE_TOKENS,
          continuationChainCount: 1,
          continuationChainStartedAt: Date.now() - 10_000,
        },
      );
      restartEntries.push({
        sessionKey: c.reqKey,
        entry: { sessionId: reqSessionId, lifecycleRevision: reqLifecycleRevision },
      });

      const rec = createSubagentRegistrationRecord(
        {
          runId: c.runId,
          childSessionKey: c.childKey,
          childAgentId: "main",
          requesterSessionKey: c.reqKey,
          requesterDisplayKey: c.reqKey,
          task: "[continuation:chain-hop:2] cold restart without requester source",
          cleanup: "keep",
        },
        {
          now: Date.now() - 5_000,
          generation: 1,
          lifecycleGeneration: "gen-r20-1",
          childAgentId: "main",
          requesterAgentId: "main",
        },
      );
      // Explicitly NO saved requesterOperatorSource (matches Astra's R18/R19 witnesses).
      rec.requesterOperatorSource = undefined;
      rec.childSessionIdentity = c.childIdentity;
      rec.execution.status = "terminal";
      rec.execution.endedAt = Date.now() - 1_000;
      rec.completion = {
        ...rec.completion,
        required: rec.completion?.required ?? true,
        resultText: "done",
        capturedAt: Date.now() - 1_000,
        ...(c.usageAbsentAtTerminal ? { usageAbsentAtTerminal: true } : {}),
      };
      rec.delivery = { ...rec.delivery, status: "pending" };
      rec.cleanupHandled = false;
      records.set(c.runId, rec);
      subagentRuns.set(c.runId, rec);
      subagentRuns.retireCompletionAuthority(rec);
    }
    saveSubagentRegistryToSqlite(records);

    const runColdRestartCustody = () =>
      prepareRestartCompletionCustody(
        {
          context: {} as Parameters<typeof prepareRestartCompletionCustody>[0]["context"],
          signal: new AbortController().signal,
          log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
        } as Parameters<typeof prepareRestartCompletionCustody>[0],
        {
          target: { agentId: "main", physicalAgentId: "main", storePath: r20StorePath },
          entries: restartEntries as Parameters<
            typeof prepareRestartCompletionCustody
          >[1]["entries"],
        },
      );

    // 1. Persistent-fault control: if hold persistence STILL fails during cold restart,
    //    refusal settlement must NOT discard the row (it must stay pending for the next restart).
    const holdFailSpy = vi
      .spyOn(custodyStore, "annotateContinuationFoldCohort")
      .mockRejectedValue(new Error("r20-persistent-hold-failure"));
    try {
      await runColdRestartCustody();
    } finally {
      holdFailSpy.mockRestore();
    }
    for (const c of cases) {
      expect(loadSubagentRegistryFromSqlite().get(c.runId)?.delivery?.status).toBe("pending");
    }

    // 2. Fault cleared: cold restart refuses unauthorized delivery (status="discarded")
    //    AND durably preserves all 4/4 paired child+requester held/amountUnknown obligations.
    await runColdRestartCustody();
    const held = await listContinuationFoldCohorts({ states: ["held"] });
    const byId = new Map(held.map((row) => [row.cohortId, row]));
    for (const c of cases) {
      const stored = loadSubagentRegistryFromSqlite().get(c.runId);
      expect(stored?.delivery?.status).toBe("discarded");
      expect(stored?.suppressCompletionDelivery).toBe(true);
      const cId = continuationFoldEventCohortId(c.childKey, c.runId);
      const rId = continuationFoldRequesterCohortId(c.childKey, c.runId);
      expect(byId.get(cId)).toMatchObject({ state: "held", amountUnknown: true });
      if (c.label === "r7-no-source") {
        expect(byId.get(cId)?.targetChainId).toBeUndefined();
      }
      expect(byId.get(rId)).toMatchObject({ state: "held", amountUnknown: true });
      expect(entry(c.childKey)?.continuationChainTokens).toBe(BASE_TOKENS);
      expect(entry(c.reqKey)?.continuationChainTokens).toBe(BASE_TOKENS);
      subagentRuns.delete(c.runId);
    }
  });

  it("isolates per-member accounting failure in cold-restart refusal settlement so debt-free ordinary siblings are still discarded (R21)", async () => {
    const custodyStore = await import("./custody/custody-store.js");
    const { continuationFoldEventCohortId, continuationFoldRequesterCohortId } =
      await import("./delegate-fold-payment.js");
    const { createSubagentRegistrationRecord } =
      await import("../../agents/subagents/registry/subagent-registry-run-launch-record.js");
    const { subagentRuns } =
      await import("../../agents/subagents/registry/subagent-registry-memory.js");
    const { saveSubagentRegistryToSqlite, loadSubagentRegistryFromSqlite } =
      await import("../../agents/subagents/registry/subagent-registry-state.fixture.test-support.js");
    const { prepareRestartCompletionCustody } =
      await import("../../gateway/session-restart-resume-custody.js");
    const r21StorePath = resolveSessionStorePathCore(undefined, { agentId: "main" });

    const sharedReqKey = "agent:main:r21-shared-req";
    const otherReqKey = "agent:main:r21-other-req";
    const foldChildKey = "agent:main:subagent:r21-fold-child";
    const siblingOrdinaryKey = "agent:main:subagent:r21-sibling-ordinary";
    const otherOrdinaryKey = "agent:main:subagent:r21-other-ordinary";

    const seedReq = async (key: string, id: string) => {
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey: key, storePath: r21StorePath },
        {
          sessionId: id,
          continuationChainId: `chain-${id}`,
          lifecycleRevision: `rev-${id}-1`,
          updatedAt: Date.now(),
          continuationChainTokens: BASE_TOKENS,
          continuationChainCount: 1,
          continuationChainStartedAt: Date.now() - 10_000,
        },
      );
      return { sessionKey: key, entry: { sessionId: id, lifecycleRevision: `rev-${id}-1` } };
    };

    const restartEntries = [
      await seedReq(sharedReqKey, "sess-r21-shared-req"),
      await seedReq(otherReqKey, "sess-r21-other-req"),
    ];
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey: foldChildKey, storePath: r21StorePath },
      {
        sessionId: "sess-r21-fold-child",
        continuationChainId: "chain-r21-fold-child",
        lifecycleRevision: "rev-r21-fold-child-1",
        updatedAt: Date.now(),
        continuationChainTokens: BASE_TOKENS,
        continuationChainCount: 1,
        continuationChainStartedAt: Date.now() - 10_000,
      },
    );

    const makeRun = (opts: {
      runId: string;
      childKey: string;
      reqKey: string;
      task: string;
      usageAbsentAtTerminal?: boolean;
    }) => {
      const rec = createSubagentRegistrationRecord(
        {
          runId: opts.runId,
          childSessionKey: opts.childKey,
          childAgentId: "main",
          requesterSessionKey: opts.reqKey,
          requesterDisplayKey: opts.reqKey,
          task: opts.task,
          cleanup: "keep",
        },
        {
          now: Date.now() - 5_000,
          generation: 1,
          lifecycleGeneration: "gen-r21-1",
          childAgentId: "main",
          requesterAgentId: "main",
        },
      );
      rec.requesterOperatorSource = undefined;
      rec.childSessionIdentity = {
        sessionId: `sess-${opts.runId}`,
        continuationChainId: `chain-${opts.runId}`,
        lifecycleRevision: `rev-${opts.runId}-1`,
      };
      if (opts.childKey === foldChildKey) {
        rec.childSessionIdentity = {
          sessionId: "sess-r21-fold-child",
          continuationChainId: "chain-r21-fold-child",
          lifecycleRevision: "rev-r21-fold-child-1",
        };
      }
      rec.execution.status = "terminal";
      rec.execution.endedAt = Date.now() - 1_000;
      rec.completion = {
        ...rec.completion,
        required: rec.completion?.required ?? true,
        resultText: "done",
        capturedAt: Date.now() - 1_000,
        ...(opts.usageAbsentAtTerminal ? { usageAbsentAtTerminal: true } : {}),
      };
      rec.delivery = { ...rec.delivery, status: "pending" };
      rec.cleanupHandled = false;
      return rec;
    };

    const foldRunId = "run-r21-failing-fold";
    const siblingRunId = "run-r21-ordinary-sibling";
    const otherRunId = "run-r21-ordinary-other";
    const allRuns = [
      makeRun({
        runId: foldRunId,
        childKey: foldChildKey,
        reqKey: sharedReqKey,
        task: "[continuation:chain-hop:2] failing fold with ordinary sibling",
        usageAbsentAtTerminal: true,
      }),
      makeRun({
        runId: siblingRunId,
        childKey: siblingOrdinaryKey,
        reqKey: sharedReqKey,
        task: "ordinary debt-free sibling on same requester",
      }),
      makeRun({
        runId: otherRunId,
        childKey: otherOrdinaryKey,
        reqKey: otherReqKey,
        task: "ordinary debt-free run on separate requester",
      }),
    ];
    const records = new Map(allRuns.map((r) => [r.runId, r]));
    for (const r of allRuns) {
      subagentRuns.set(r.runId, r);
      subagentRuns.retireCompletionAuthority(r);
    }
    saveSubagentRegistryToSqlite(records);

    const runColdRestart = () =>
      prepareRestartCompletionCustody(
        {
          context: {} as Parameters<typeof prepareRestartCompletionCustody>[0]["context"],
          signal: new AbortController().signal,
          log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
        } as Parameters<typeof prepareRestartCompletionCustody>[0],
        {
          target: { agentId: "main", physicalAgentId: "main", storePath: r21StorePath },
          entries: restartEntries as Parameters<
            typeof prepareRestartCompletionCustody
          >[1]["entries"],
        },
      );

    // 1. Hold write fails: BOTH debt-free ordinary runs (same-requester sibling AND separate requester)
    //    must be discarded immediately; ONLY the failing fold stays pending.
    const holdFailSpy = vi
      .spyOn(custodyStore, "annotateContinuationFoldCohort")
      .mockRejectedValue(new Error("r21-injected-hold-failure"));
    try {
      await runColdRestart();
    } finally {
      holdFailSpy.mockRestore();
    }
    const afterFault = loadSubagentRegistryFromSqlite();
    expect(afterFault.get(siblingRunId)?.delivery?.status).toBe("discarded");
    expect(afterFault.get(otherRunId)?.delivery?.status).toBe("discarded");
    expect(afterFault.get(foldRunId)?.delivery?.status).toBe("pending");

    // 2. Fault clears: next cold restart settles the failing fold alone and commits only its 2/2 holds.
    await runColdRestart();
    const afterClear = loadSubagentRegistryFromSqlite();
    expect(afterClear.get(foldRunId)?.delivery?.status).toBe("discarded");
    const held = await listContinuationFoldCohorts({ states: ["held"] });
    const byId = new Map(held.map((row) => [row.cohortId, row]));
    expect(byId.get(continuationFoldEventCohortId(foldChildKey, foldRunId))).toMatchObject({
      state: "held",
      amountUnknown: true,
    });
    expect(byId.get(continuationFoldRequesterCohortId(foldChildKey, foldRunId))).toMatchObject({
      state: "held",
      amountUnknown: true,
    });
    expect(byId.has(continuationFoldEventCohortId(siblingOrdinaryKey, siblingRunId))).toBe(false);
    expect(byId.has(continuationFoldEventCohortId(otherOrdinaryKey, otherRunId))).toBe(false);
    expect(entry(foldChildKey)?.continuationChainTokens).toBe(BASE_TOKENS);
    expect(entry(sharedReqKey)?.continuationChainTokens).toBe(BASE_TOKENS);
    for (const r of allRuns) {
      subagentRuns.delete(r.runId);
    }
  });
});
