import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const spawnSubagentDirectMock = vi.fn();
const loggerRecords: Array<{ level: string; message: string }> = [];
// The next write that carries a child's chain cost commits, then its answer is lost; the
// read right after it fails too, as when the agent database stops answering.
const sessionFaults = vi.hoisted(() => ({
  loseNextCostWriteAnswerFor: undefined as string | undefined,
  failNextReadFor: undefined as string | undefined,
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

const detachedGatewayWork: Promise<unknown>[] = [];
vi.mock("../../process/gateway-work-admission.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../process/gateway-work-admission.js")>();
  return {
    ...actual,
    runWithGatewayDetachedWorkAdmission: <T>(
      run: () => Promise<T>,
      origin?: string,
      signal?: AbortSignal,
    ): Promise<T> => {
      const work = actual.runWithGatewayDetachedWorkAdmission(run, origin, signal);
      detachedGatewayWork.push(work);
      return work;
    },
  };
});

// mock-isolation: System events are captured instead of entering the process-wide event queue.
vi.mock("../../infra/system-events.js", () => ({
  enqueueSystemEventRaw: vi.fn(),
}));

vi.mock("../../config/sessions/session-accessor.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../config/sessions/session-accessor.js")>();
  return {
    ...actual,
    loadSessionEntry: (...args: Parameters<typeof actual.loadSessionEntry>) => {
      if (args[0].sessionKey === sessionFaults.failNextReadFor) {
        sessionFaults.failNextReadFor = undefined;
        throw new Error("agent database stopped answering");
      }
      return actual.loadSessionEntry(...args);
    },
    updateSessionEntry: async (...args: Parameters<typeof actual.updateSessionEntry>) => {
      const [scope, update] = args;
      if (scope.sessionKey === sessionFaults.loseNextCostWriteAnswerFor) {
        const current =
          actual.loadSessionEntry({
            hydrateSkillPromptRefs: false,
            readConsistency: "latest",
            sessionKey: scope.sessionKey,
            storePath: scope.storePath,
          }) ?? ({} as Awaited<ReturnType<typeof actual.updateSessionEntry>> & {});
        const preview = await update(current);
        if (preview && "continuationChainTokens" in preview) {
          sessionFaults.loseNextCostWriteAnswerFor = undefined;
          await actual.updateSessionEntry(...args);
          sessionFaults.failNextReadFor = scope.sessionKey;
          throw new Error("agent database answer lost after commit");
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
import { maintainContinuationCustody } from "./custody-boot.js";
import {
  custodyStateForTest,
  readCustodyRecordForTest,
  useContinuationCustodyTestState,
} from "./custody/custody.test-support.js";
import { recoverPendingContinuationDelegates } from "./delegate-dispatch-recovery.js";
import { resetDelegateDispatchHedgesForTests } from "./delegate-dispatch.js";
import {
  annotateQueuedDelegatesChainTokensFold,
  enqueuePendingDelegate,
  resetDelegateStoreForTests,
} from "./delegate-store.js";
import { resetContinuationStateForTests } from "./state.js";

useContinuationCustodyTestState();

const BASE_TOKENS = 1_000;

function storePath(): string {
  return resolveSessionStorePathCore(undefined, { agentId: "main" });
}

async function seedChild(sessionKey: string): Promise<void> {
  await upsertSessionEntryCore(
    { sessionKey, agentId: "main", storePath: storePath() },
    {
      lifecycleRevision: `rev-${sessionKey}`,
      continuationChainId: `chain-${sessionKey}`,
      continuationChainCount: 1,
      continuationChainStartedAt: 1_700_000_000_000,
      continuationChainTokens: BASE_TOKENS,
    },
  );
}

function chainTokens(sessionKey: string): number | undefined {
  return loadSessionEntry({
    hydrateSkillPromptRefs: false,
    readConsistency: "latest",
    sessionKey,
    storePath: storePath(),
  })?.continuationChainTokens;
}

/** One completion's unwritten chain cost, folded into the queued rows of one origin run. */
async function foldInto(sessionKey: string, runId: string, amount: number, cohortId: string) {
  return await annotateQueuedDelegatesChainTokensFold(
    sessionKey,
    amount,
    { queuedCreatedAtOrBefore: 0, queuedOriginRunIds: [runId] },
    cohortId,
  );
}

async function readRow(recordId: string) {
  return expectDefined(await readCustodyRecordForTest(recordId), `custody record ${recordId}`);
}

async function foldOf(recordId: string): Promise<unknown> {
  return custodyStateForTest(await readRow(recordId)).chainTokensFold;
}

async function recoverNow(): Promise<void> {
  const now = Date.now();
  await recoverPendingContinuationDelegates({
    queuedCreatedAtOrBefore: now,
    includeRunningUpdatedAtOrBefore: now,
  });
}

/** A restart: hedges die with the process, and startup recovery runs again. */
async function restart(): Promise<void> {
  resetDelegateDispatchHedgesForTests();
  vi.setSystemTime(Date.now() + 1);
  await recoverNow();
}

async function fireHedgesAfter(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  while (detachedGatewayWork.length > 0) {
    await Promise.allSettled(detachedGatewayWork.splice(0));
    await vi.advanceTimersByTimeAsync(0);
  }
}

function spawnedTasks(): string[] {
  return spawnSubagentDirectMock.mock.calls.map(([request]) =>
    (request as { task: string }).task.replace(/^.*: /u, ""),
  );
}

beforeEach(() => {
  loggerRecords.length = 0;
  detachedGatewayWork.length = 0;
  sessionFaults.loseNextCostWriteAnswerFor = undefined;
  sessionFaults.failNextReadFor = undefined;
  spawnSubagentDirectMock.mockReset().mockResolvedValue({ status: "accepted" });
  resetGatewayWorkAdmission();
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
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

describe("chain-cost folds charged by cohort", () => {
  it.for([77, 500])(
    "keeps a not-yet-due row's own %i when a due row in the same cutoff is charged",
    async (laterCost) => {
      const sessionKey = "agent:main:subagent:fold-ab";
      await seedChild(sessionKey);
      const due = await enqueuePendingDelegate(sessionKey, { task: "A", originRunId: "run-a" });
      const later = await enqueuePendingDelegate(sessionKey, {
        task: "B",
        delayMs: 60_000,
        originRunId: "run-b",
      });
      await foldInto(sessionKey, "run-a", 500, "continuation-fold-a");
      await foldInto(sessionKey, "run-b", laterCost, "continuation-fold-b");
      const laterRevision = (await readRow(later.recordId)).revision;

      await recoverNow();

      expect(spawnedTasks()).toEqual(["A"]);
      expect(await readRow(due.recordId)).toMatchObject({ status: "succeeded" });
      expect(chainTokens(sessionKey)).toBe(BASE_TOKENS + 500);
      expect(await foldOf(later.recordId)).toBe(laterCost);
      expect((await readRow(later.recordId)).revision).toBe(laterRevision);

      await fireHedgesAfter(60_000);

      expect(spawnedTasks()).toEqual(["A", "B"]);
      expect(chainTokens(sessionKey)).toBe(BASE_TOKENS + 500 + laterCost);
    },
  );

  it("charges each distinct cohort once when one dispatch claims equal-valued cohorts", async () => {
    const sessionKey = "agent:main:subagent:fold-equal";
    await seedChild(sessionKey);
    await enqueuePendingDelegate(sessionKey, { task: "A", originRunId: "run-a" });
    await enqueuePendingDelegate(sessionKey, { task: "B", originRunId: "run-b" });
    await foldInto(sessionKey, "run-a", 500, "continuation-fold-a");
    await foldInto(sessionKey, "run-b", 500, "continuation-fold-b");

    await recoverNow();

    expect(spawnedTasks()).toEqual(["A", "B"]);
    expect(chainTokens(sessionKey)).toBe(BASE_TOKENS + 1_000);
  });

  it("charges one annotation copied to several rows once and clears every copy", async () => {
    const sessionKey = "agent:main:subagent:fold-shared";
    await seedChild(sessionKey);
    await enqueuePendingDelegate(sessionKey, { task: "A", originRunId: "run-a" });
    const delayed = [
      await enqueuePendingDelegate(sessionKey, {
        task: "B",
        delayMs: 30_000,
        originRunId: "run-a",
      }),
      await enqueuePendingDelegate(sessionKey, {
        task: "C",
        delayMs: 60_000,
        originRunId: "run-a",
      }),
    ];
    await foldInto(sessionKey, "run-a", 500, "continuation-fold-shared");

    await recoverNow();

    expect(chainTokens(sessionKey)).toBe(BASE_TOKENS + 500);
    for (const row of delayed) {
      expect(await foldOf(row.recordId)).toBeUndefined();
    }

    await fireHedgesAfter(60_000);

    expect(spawnedTasks()).toEqual(["A", "B", "C"]);
    expect(chainTokens(sessionKey)).toBe(BASE_TOKENS + 500);
  });

  it("charges one annotation once when a dispatch claims two of its copies", async () => {
    const sessionKey = "agent:main:subagent:fold-two-copies";
    await seedChild(sessionKey);
    await enqueuePendingDelegate(sessionKey, { task: "A", originRunId: "run-a" });
    await enqueuePendingDelegate(sessionKey, { task: "B", originRunId: "run-a" });
    await foldInto(sessionKey, "run-a", 500, "continuation-fold-shared");

    await recoverNow();

    expect(spawnedTasks()).toEqual(["A", "B"]);
    expect(chainTokens(sessionKey)).toBe(BASE_TOKENS + 500);
  });

  it("keeps an unpaid cost when a later completion folds its own into the same row", async () => {
    const sessionKey = "agent:main:subagent:fold-no-overwrite";
    await seedChild(sessionKey);
    await enqueuePendingDelegate(sessionKey, { task: "A", originRunId: "run-a" });
    await foldInto(sessionKey, "run-a", 500, "continuation-fold-first");
    await foldInto(sessionKey, "run-a", 77, "continuation-fold-second");

    await recoverNow();

    expect(chainTokens(sessionKey)).toBe(BASE_TOKENS + 577);
  });

  it.for([false, true])(
    "charges nothing for a replayed annotation (cohort pruned before the replay: %s)",
    async (prunedBeforeReplay) => {
      const sessionKey = "agent:main:subagent:fold-replay";
      await seedChild(sessionKey);
      await enqueuePendingDelegate(sessionKey, { task: "A", originRunId: "run-a" });
      await foldInto(sessionKey, "run-a", 500, "continuation-fold-replayed");
      await recoverNow();
      expect(chainTokens(sessionKey)).toBe(BASE_TOKENS + 500);
      if (prunedBeforeReplay) {
        vi.setSystemTime(Date.now() + 8 * 24 * 60 * 60 * 1000);
        await maintainContinuationCustody({ aliveSince: Date.now() + 1 });
      }

      const fresh = await enqueuePendingDelegate(sessionKey, {
        task: "D",
        originRunId: "run-a",
      });
      await foldInto(sessionKey, "run-a", 500, "continuation-fold-replayed");
      // A cohort still on record mints nothing; a pruned one comes back, and its receipt stops it.
      expect(await foldOf(fresh.recordId)).toBe(prunedBeforeReplay ? 500 : undefined);
      await restart();

      expect(spawnedTasks()).toEqual(["A", "D"]);
      expect(await readRow(fresh.recordId)).toMatchObject({ status: "succeeded" });
      expect(chainTokens(sessionKey)).toBe(BASE_TOKENS + 500);
    },
  );

  it("charges nothing again after the cost commit lost its answer, across a restart", async () => {
    const sessionKey = "agent:main:subagent:fold-lost-answer";
    await seedChild(sessionKey);
    await enqueuePendingDelegate(sessionKey, { task: "A", originRunId: "run-a" });
    const later = await enqueuePendingDelegate(sessionKey, {
      task: "B",
      delayMs: 60_000,
      originRunId: "run-b",
    });
    await foldInto(sessionKey, "run-a", 500, "continuation-fold-a");
    await foldInto(sessionKey, "run-b", 77, "continuation-fold-b");
    sessionFaults.loseNextCostWriteAnswerFor = sessionKey;

    await recoverNow();
    expect(sessionFaults.loseNextCostWriteAnswerFor).toBeUndefined();
    // The failed read belongs to whoever looked right after the lost answer, not to this check.
    sessionFaults.failNextReadFor = undefined;
    expect(chainTokens(sessionKey)).toBe(BASE_TOKENS + 500);

    await restart();
    await fireHedgesAfter(60_000);

    expect(spawnedTasks()).toEqual(["A", "B"]);
    expect(await readRow(later.recordId)).toMatchObject({ status: "succeeded" });
    expect(chainTokens(sessionKey)).toBe(BASE_TOKENS + 500 + 77);
  });

  it("counts a fold no annotation names once per row and never clears it by cutoff", async () => {
    const sessionKey = "agent:main:subagent:fold-unidentified";
    await seedChild(sessionKey);
    // Written by a build that recorded no annotation identity: two copies of one cost.
    await enqueuePendingDelegate(sessionKey, { task: "A", chainTokensFold: 500 });
    const later = await enqueuePendingDelegate(sessionKey, {
      task: "B",
      delayMs: 60_000,
      chainTokensFold: 500,
    });

    await recoverNow();

    // A15/A17/A18 (994454c292/7552c17dad/e8b069c66b): unproven scalar chainTokensFold
    // lacking chainTokensFoldOrigin is held without mutating the live session entry.
    expect(chainTokens(sessionKey)).toBe(BASE_TOKENS);
    expect(await foldOf(later.recordId)).toBe(500);

    await fireHedgesAfter(60_000);

    expect(spawnedTasks()).toEqual([]);
    expect(chainTokens(sessionKey)).toBe(BASE_TOKENS);
    const { listContinuationFoldCohorts } = await import("./custody/custody-store.js");
    const heldCohorts = (await listContinuationFoldCohorts({ states: ["held"] })).filter(
      (cohort) => cohort.ownerSessionKey === sessionKey,
    );
    expect(heldCohorts).toHaveLength(2);
    expect(heldCohorts.map((cohort) => cohort.amount)).toEqual([500, 500]);
  });
});
