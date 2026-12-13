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
    updateSessionEntry: async (...args: Parameters<typeof actual.updateSessionEntry>) => {
      const [scope, update] = args;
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
    claimContinuationFoldPayment: async (
      ...args: Parameters<typeof actual.claimContinuationFoldPayment>
    ) => {
      if (args[0].ownerSessionKey === sessionGates.failNextFoldClaimFor) {
        sessionGates.failNextFoldClaimFor = undefined;
        throw new Error("injected-fold-claim-failure");
      }
      return await actual.claimContinuationFoldPayment(...args);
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
  chargeContinuationChainFold,
  continuationFoldReceiptId,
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

async function seedChild(sessionKey: string): Promise<void> {
  await upsertSessionEntryCore(
    { ...chargeScope(sessionKey), agentId: "main" },
    {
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
        await chargeContinuationChainFold(chargeScope(sessionKey), [
          expectDefined(cohort, "cohort"),
        ]);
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
      expect(await cohortStates()).toEqual([]);
    },
  );

  it("does not take an unrelated cost reaching the target for this cohort's payment", async () => {
    const sessionKey = "agent:main:subagent:fold-unrelated-cost";
    await seedChild(sessionKey);
    const row = await queuedWithCohort(sessionKey);
    await deadPayerIntent(sessionKey, [row.recordId]);
    // Another completion's cost lands first and lifts the tokens past this payment's target.
    await chargeContinuationChainFold(chargeScope(sessionKey), [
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
    const replay = await chargeContinuationChainFold(chargeScope(sessionKey), [cohort]);

    expect(first.freshCohortIds).toEqual([COHORT]);
    expect(replay.freshCohortIds).toEqual([]);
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
    await claimContinuationFoldPayment({
      ownerSessionKey: sessionKey,
      recordIds: [row.recordId],
      cohortIds: [],
      excludeCohortIds: [],
      payer: "payer-of-a-dead-process",
      targetSessionId: "a-session-since-replaced",
      now: Date.now(),
    });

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
    await chargeContinuationChainFold(
      chargeScope(sessionKey),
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
      await seedChild(sessionKey);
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

      expect(spawnSubagentDirectMock).toHaveBeenCalledTimes(1);
      expect(entry(sessionKey)?.continuationChainTokens).toBe(BASE_TOKENS + oldBuildFold);
      expect(await cohortStates()).toEqual([]);
      expect(warnings("[continuation:fold-cohort-dropped]")).toHaveLength(1);
      expect(warnings("[continuation:fold-unidentified]")).toHaveLength(oldBuildFold > 0 ? 1 : 0);
    },
  );

  it("prunes ended carriers past retention with their memberships and the paid cohort", async () => {
    const sessionKey = "agent:main:subagent:fold-retention";
    await seedChild(sessionKey);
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
    await seedChild(sessionKey);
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

    expect(entry(sessionKey)?.continuationChainTokens).toBe(BASE_TOKENS + 800);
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

    // Pay 64+ later events on the same entry.
    for (let index = 0; index < CONTINUATION_CHAIN_FOLD_RECEIPT_LIMIT + 2; index += 1) {
      await chargeContinuationChainFold(chargeScope(sessionKey), [
        { cohortId: `continuation-fold-later-${index}`, amount: 1 },
      ]);
    }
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
    expect(refusedDirect.refusalReason).toBe("receipt-window-full");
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
    await claimContinuationFoldPayment({
      ownerSessionKey: heldKey,
      recordIds: [heldRow.recordId],
      cohortIds: [],
      excludeCohortIds: [],
      payer: "payer-of-a-dead-process",
      targetSessionId: "replaced-session-id",
      now: Date.now(),
    });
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
});
