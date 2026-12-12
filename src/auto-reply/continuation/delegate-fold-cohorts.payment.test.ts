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
        const preview = await update(
          {} as Awaited<ReturnType<typeof actual.updateSessionEntry>> & {},
        );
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
  const { claimed } = await claimContinuationFoldPayment({
    ownerSessionKey: sessionKey,
    recordIds,
    cohortIds: [],
    excludeCohortIds: [],
    payer: "payer-of-a-dead-process",
    targetSessionId: expectDefined(entry(sessionKey), "child entry").sessionId,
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
        continuationChainFoldReceipts: [COHORT],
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
      continuationChainFoldReceipts: ["continuation-fold-unrelated", COHORT],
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
      continuationChainFoldReceipts: [COHORT],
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
      continuationChainFoldReceipts: [COHORT],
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
      continuationChainFoldReceipts: [COHORT],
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
});
