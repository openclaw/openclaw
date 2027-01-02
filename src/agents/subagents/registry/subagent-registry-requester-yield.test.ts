import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { captureOperatorToolGatewayContinuationContext } from "../../../gateway/server-plugin-in-process-dispatch.js";
import { withPluginRuntimeGatewayRequestScope } from "../../../plugins/runtime/gateway-request-scope.js";
import * as stateWorker from "../../../state/openclaw-state-worker-store.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../../test-utils/openclaw-test-state.js";
import { mergeAcceptedSessionSpawnsForRun } from "../../accepted-session-spawn.js";
import { createOperationalRunInstanceRef } from "../../operational-run-instance.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import { mutateSubagentRuns } from "./subagent-registry-persistence.js";
import {
  claimSteeredHelper,
  listAwaitedSubagentSpawningRunIds,
  listUnsettledRequesterChildrenInRuns,
  markRequesterTurnYieldedInRuns,
  settleRequesterTurnAfterSessionSpawns,
} from "./subagent-registry-requester-yield.js";
import { createRequesterInitialTransferFixture } from "./subagent-registry-requester-yield.test-support.js";
import {
  loadSubagentRegistryFromSqlite,
  saveSubagentRegistryChangesToSqlite,
} from "./subagent-registry-state.fixture.test-support.js";
import { retainedOperatorFixture } from "./subagent-registry.completed-followup-authority.test-support.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { copySubagentRunRuntimeOwner } from "./subagent-run-generation.js";

const REQUESTER = "agent:main:main";
const REQUESTER_TURN = "run-requester";

function makeRun(runId: string, requesterTurnYielded = true): SubagentRunRecord {
  return {
    runId,
    requesterTurnRunId: REQUESTER_TURN,
    ...(requesterTurnYielded ? { requesterTurnYielded: true } : {}),
    childSessionKey: `agent:main:subagent:${runId}`,
    requesterSessionKey: REQUESTER,
    requesterDisplayKey: "main",
    task: "finish",
    cleanup: "keep",
    createdAt: 1_000,
    execution: { status: "terminal", endedAt: 2_000 },
    expectsCompletionMessage: true,
    completion: { required: true },
    delivery: { status: "delivered" },
  };
}

function accepted(entry: SubagentRunRecord) {
  return {
    runId: entry.runId,
    childSessionKey: entry.childSessionKey,
    expectsCompletionMessage: entry.expectsCompletionMessage,
  };
}

function runMap(...entries: SubagentRunRecord[]) {
  return new Map(entries.map((entry) => [entry.runId, entry]));
}

function runningRun(runId: string, overrides: Partial<SubagentRunRecord> = {}): SubagentRunRecord {
  return {
    ...makeRun(runId, false),
    requesterTurnRunId: undefined,
    requesterAgentId: "main",
    execution: { status: "running", startedAt: 1_000 },
    delivery: { status: "pending" },
    ...overrides,
  };
}

function settleRuns(
  entries: SubagentRunRecord[],
  overrides: Partial<Parameters<typeof settleRequesterTurnAfterSessionSpawns>[0]> & {
    beforeWrite?: (...runIds: string[]) => void;
  } = {},
) {
  const { beforeWrite = vi.fn(), ...options } = overrides;
  const runs = options.runs ?? runMap(...entries);
  return settleRequesterTurnAfterSessionSpawns({
    requesterSessionKey: REQUESTER,
    requesterTurnRunId: REQUESTER_TURN,
    requesterYielded: true,
    acceptedSessionSpawns: entries.map(accepted),
    runs,
    transfer: createRequesterInitialTransferFixture(runs, beforeWrite),
    ...options,
  });
}

function markYielded(
  runs: Map<string, SubagentRunRecord>,
  beforeWrite?: (...runIds: string[]) => void,
) {
  return markRequesterTurnYieldedInRuns({
    requesterSessionKey: REQUESTER,
    requesterTurnRunId: REQUESTER_TURN,
    runs,
    transfer: createRequesterInitialTransferFixture(runs, beforeWrite),
  });
}

let state: OpenClawTestState;
beforeAll(async () => {
  state = await createOpenClawTestState({ scenario: "minimal" });
});
afterAll(() => state.cleanup());

afterEach(() => vi.restoreAllMocks());

describe("markRequesterTurnYieldedInRuns", () => {
  it("tracks current requester cohorts without scanning unrelated retained runs", async () => {
    subagentRuns.clear();
    try {
      for (let index = 0; index < 256; index++) {
        const entry = makeRun(`retained-${index}`);
        entry.requesterTurnRunId = `retained-turn-${index}`;
        subagentRuns.set(entry.runId, entry);
      }
      const previous = {
        ...makeRun("previous", false),
        childAgentId: "main",
        requesterAgentId: "main",
        generation: 1,
      };
      const current = {
        ...previous,
        runId: "current",
        taskRunId: previous.runId,
        generation: 2,
      };
      const independent = {
        ...current,
        runId: "independent",
        taskRunId: "independent",
        requesterTurnRunId: "independent-turn",
        generation: 3,
      };
      for (const entry of [
        previous,
        current,
        independent,
        { ...makeRun("other-agent"), requesterAgentId: "other" },
        { ...makeRun("other-session"), requesterSessionKey: "agent:main:other" },
        { ...makeRun("no-completion"), expectsCompletionMessage: false },
      ]) {
        subagentRuns.set(entry.runId, entry);
      }
      const enumeration = vi.spyOn(subagentRuns, "values").mockImplementation(() => {
        throw new Error("Requester selection must not enumerate retained registry rows");
      });
      const mark = async (expectedRunIds: string[]) => {
        const beforeWrite = vi.fn();
        expect(
          await markRequesterTurnYieldedInRuns({
            requesterSessionKey: REQUESTER,
            requesterAgentId: "main",
            requesterTurnRunId: REQUESTER_TURN,
            runs: subagentRuns,
            transfer: createRequesterInitialTransferFixture(subagentRuns, beforeWrite),
          }),
        ).toBe(expectedRunIds.length);
        expect(beforeWrite.mock.calls).toEqual(expectedRunIds.length ? [expectedRunIds] : []);
        const stored = loadSubagentRegistryFromSqlite();
        for (const runId of expectedRunIds) {
          expect(subagentRuns.get(runId)?.requesterTurnYielded).toBe(true);
          expect(stored.get(runId)?.requesterTurnYielded).toBe(true);
        }
      };

      await mark([current.runId]);
      expect(subagentRuns.get(previous.runId)?.requesterTurnYielded).toBeUndefined();
      expect(subagentRuns.get(independent.runId)?.requesterTurnYielded).toBeUndefined();
      subagentRuns.set(current.runId, { ...current, requesterTurnRunId: "rebound-turn" });
      await mark([]);
      subagentRuns.set(current.runId, current);
      await mark([current.runId]);
      subagentRuns.delete(current.runId);
      await mark([previous.runId]);
      subagentRuns.clear();
      await mark([]);
      subagentRuns.set(current.runId, current);
      await mark([current.runId]);
      expect(enumeration).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      subagentRuns.clear();
    }
  });
});

describe("claimSteeredHelper", () => {
  function claim(entry: SubagentRunRecord) {
    subagentRuns.set(entry.runId, entry);
    saveSubagentRegistryChangesToSqlite(subagentRuns, [entry.runId]);
    return {
      expected: subagentRuns.get(entry.runId)!,
      requesterSessionKey: REQUESTER,
      requesterAgentId: "main",
      requesterTurnRunId: REQUESTER_TURN,
      assertCurrent: () => {},
    };
  }

  beforeEach(() => subagentRuns.clear());
  afterEach(() => subagentRuns.clear());

  it.each(["before", "after"] as const)(
    "moves a paused turn's helper to the sending turn with sibling timing %s",
    async (order) => {
      const child = runningRun(`steered-${order}`, {
        taskRunId: `original-task-${order}`,
        requesterTurnRunId: "earlier-turn",
        requesterTurnYielded: true,
      });
      const sibling = runningRun(`sibling-${order}`, { requesterTurnRunId: REQUESTER_TURN });
      const params = claim(child);
      if (order === "before") {
        subagentRuns.set(sibling.runId, sibling);
      }
      const receipt = await claimSteeredHelper(params);
      expect(receipt).toEqual({
        runId: child.taskRunId,
        childSessionKey: child.childSessionKey,
        expectsCompletionMessage: true,
      });
      expect(subagentRuns.get(child.runId)).toEqual({
        ...child,
        requesterTurnRunId: REQUESTER_TURN,
        requesterTurnYielded: undefined,
      });
      if (!receipt) {
        throw new Error("Expected a receipt for the steered helper");
      }
      subagentRuns.set(sibling.runId, sibling);
      expect(await markYielded(subagentRuns)).toBe(2);
      expect(
        await settleRuns([child, sibling], {
          runs: subagentRuns,
          acceptedSessionSpawns: [receipt, accepted(sibling)],
        }),
      ).toBe(true);
      const stored = loadSubagentRegistryFromSqlite();
      for (const { runId } of [child, sibling]) {
        expect(stored.get(runId)).toMatchObject({
          requesterTurnRunId: REQUESTER_TURN,
          requesterTurnYielded: true,
        });
      }
    },
  );

  it.each<{ reason: string; changes: Partial<SubagentRunRecord>; replaced?: boolean }>([
    { reason: "replaced execution", changes: { generation: 2 }, replaced: true },
    {
      reason: "cancelled",
      changes: { killIntent: { requestedAt: 2_000, reason: "operator stop" } },
    },
    { reason: "different turn's", changes: { requesterTurnRunId: "another-live-requester-turn" } },
    { reason: "different chat's", changes: { requesterSessionKey: "agent:main:other" } },
    { reason: "different agent's", changes: { requesterAgentId: "other" } },
    { reason: "collected", changes: { collect: true } },
    { reason: "quiet", changes: { expectsCompletionMessage: false } },
  ])("does not take a $reason child completion", async ({ changes, replaced }) => {
    const child = runningRun("steered-child", replaced ? {} : changes);
    const params = claim(child);
    if (replaced) {
      subagentRuns.set(child.runId, { ...child, ...changes });
    }
    const before = structuredClone(subagentRuns.get(child.runId));
    expect(await claimSteeredHelper(params)).toBeUndefined();
    expect(subagentRuns.get(child.runId)).toEqual(before);
  });

  it("does not wait for a helper that has already finished", async () => {
    const child = makeRun("finished-child", false);
    child.requesterTurnRunId = undefined;
    child.requesterAgentId = "main";
    child.delivery = { status: "pending" };
    expect(await claimSteeredHelper(claim(child))).toMatchObject({
      expectsCompletionMessage: false,
    });
    expect(subagentRuns.get(child.runId)?.requesterTurnRunId).toBeUndefined();
  });

  it.each(["persistence failure", "revoked caller"] as const)(
    "retains the previous requester claim after an asynchronous %s",
    async (failure) => {
      const child = runningRun("steered-child", {
        requesterTurnRunId: "earlier-turn",
        requesterTurnYielded: true,
      });
      const params = claim(child);
      const before = structuredClone(subagentRuns.get(child.runId));
      let current = true;
      const execute = stateWorker.runOpenClawStateWorkerOperation;
      vi.spyOn(stateWorker, "runOpenClawStateWorkerOperation").mockImplementationOnce(
        async (...args) => {
          await Promise.resolve();
          if (failure === "revoked caller") {
            current = false;
            return execute(...args);
          }
          throw new Error("storage unavailable");
        },
      );
      await expect(
        claimSteeredHelper({
          ...params,
          assertCurrent: () => {
            if (!current) {
              throw new Error("caller retired");
            }
          },
        }),
      ).rejects.toThrow(failure === "revoked caller" ? "caller retired" : "storage unavailable");
      expect(subagentRuns.get(child.runId)).toEqual(before);
    },
  );
});

describe("settleRequesterTurnAfterSessionSpawns", () => {
  it.each(["running", "complete"] as const)(
    "waits for a %s child that registered after the yield mark",
    async (lateState) => {
      const earlier = runningRun("earlier-child", { requesterTurnRunId: "earlier-turn" });
      const late = {
        ...makeRun("late-child", false),
        ...(lateState === "running"
          ? { execution: { status: "running" as const, startedAt: 1_000 } }
          : {}),
        delivery: { status: "pending" as const },
      };
      const runs = runMap(earlier);
      expect(await markYielded(runs)).toBe(0);
      runs.set(late.runId, late);

      expect(await settleRuns([late], { runs })).toBe(true);
      expect(runs.get(late.runId)).toMatchObject({
        requesterTurnRunId: REQUESTER_TURN,
        requesterTurnYielded: true,
      });
      expect(runs.get(earlier.runId)).toEqual(earlier);
    },
  );

  it.each(["not_required", "delivered"] as const)(
    "settles a reused-session cohort after committed %s children are cleaned",
    async (status) => {
      const delivered = makeRun("already-delivered");
      const running = {
        ...makeRun("still-running"),
        childSessionKey: delivered.childSessionKey,
        execution: { status: "running" as const, startedAt: 3_000 },
        delivery: { status: "pending" as const },
      };
      const removed = ["cleaned-a", "cleaned-b"].map((runId) => {
        const entry = makeRun(runId);
        entry.delivery = { status };
        entry.cleanupCompletedAt = 2_500;
        return entry;
      });
      const entries = [delivered, ...removed, running];
      const instance = createOperationalRunInstanceRef(REQUESTER_TURN);
      const source = await retainedOperatorFixture("yield-cleanup-receipts");
      mergeAcceptedSessionSpawnsForRun(instance, entries.map(accepted));
      try {
        for (const entry of entries) {
          subagentRuns.set(entry.runId, entry);
          const custody = await withPluginRuntimeGatewayRequestScope(
            { ...source, isWebchatConnect: () => false },
            () => captureOperatorToolGatewayContinuationContext(),
          );
          if (!custody) {
            throw new Error("Missing completion custody");
          }
          subagentRuns.bindCompletionAuthority(entry, custody, instance);
        }
        saveSubagentRegistryChangesToSqlite(
          subagentRuns,
          entries.map((entry) => entry.runId),
        );
        await mutateSubagentRuns(
          removed.map((entry) => entry.runId),
          () => ({
            value: undefined,
            postimages: new Map(removed.map((entry) => [entry.runId, null])),
            removalReason: "retention",
          }),
          { runs: subagentRuns },
        );
        expect(
          await settleRuns(entries, {
            runs: subagentRuns,
            acceptedSessionSpawns: mergeAcceptedSessionSpawnsForRun(
              instance,
              entries.map(accepted),
            ),
          }),
        ).toBe(true);
        for (const entry of [delivered, running]) {
          expect(loadSubagentRegistryFromSqlite().get(entry.runId)).toMatchObject({
            requesterTurnRunId: REQUESTER_TURN,
            requesterTurnYielded: true,
          });
        }
      } finally {
        subagentRuns.clear();
        source.source.release();
      }
    },
  );

  it("accounts for a superseded retired receipt without transferring its obligation", async () => {
    const retired = {
      ...makeRun("run-retired"),
      killReconciliation: { killedAt: 2_000, supersededAt: 2_100 },
    };
    const current = makeRun("run-current");
    const runs = runMap(retired, current);
    const beforeWrite = vi.fn();

    expect(await settleRuns([retired, current], { runs, beforeWrite })).toBe(true);
    expect(beforeWrite).toHaveBeenCalledExactlyOnceWith(current.runId);
    expect(runs.get(retired.runId)).toEqual(retired);
    expect(loadSubagentRegistryFromSqlite().get(current.runId)).toMatchObject({
      requesterTurnRunId: REQUESTER_TURN,
      requesterTurnYielded: true,
    });
  });

  it.each(["yield intent", "cohort release"] as const)(
    "keeps a selected child's current requester turn at %s",
    async (kind) => {
      const child = makeRun("run-child");
      const runs = runMap(child);
      const commit = createRequesterInitialTransferFixture(runs);
      const transfer: Parameters<
        typeof settleRequesterTurnAfterSessionSpawns
      >[0]["transfer"] = async (params) => {
        runs.set(
          child.runId,
          copySubagentRunRuntimeOwner(child, { ...child, requesterTurnRunId: "run-other" }),
        );
        await commit(params);
      };
      const operation =
        kind === "yield intent"
          ? markRequesterTurnYieldedInRuns({
              requesterSessionKey: REQUESTER,
              requesterTurnRunId: REQUESTER_TURN,
              runs,
              transfer,
            })
          : settleRuns([child], { runs, transfer });

      await expect(operation).rejects.toThrow(/Requester (child changed its turn|spawn receipt)/);
      expect(runs.get(child.runId)?.requesterTurnRunId).toBe("run-other");
    },
  );

  function nestedRequester(delivery: "pending" | "delivered" = "delivered"): SubagentRunRecord {
    return {
      ...makeRun(REQUESTER_TURN),
      childSessionKey: REQUESTER,
      requesterSessionKey: "agent:main:parent",
      execution: { status: "running", startedAt: 1_000 },
      delivery: { status: delivery },
    };
  }

  it.each([false, true])(
    "publishes a nested requester's pause with its children (plan rejection: %s)",
    async (rejectPlan) => {
      const requester = nestedRequester("pending");
      const child = makeRun("run-child");
      const originalRequester = structuredClone(requester);
      const originalChild = structuredClone(child);
      const runs = runMap(requester, child);
      const beforeWrite = vi.fn((...runIds: string[]) => {
        expect(runIds).toContain(requester.runId);
        expect(runIds).toContain(child.runId);
        if (beforeWrite.mock.calls.length === 1) {
          expect(runs.get(requester.runId)!.pauseReason).toBeUndefined();
        }
        if (rejectPlan) {
          throw new Error("storage unavailable");
        }
      });
      const settle = () => settleRuns([child], { runs, beforeWrite });

      if (rejectPlan) {
        await expect(settle()).rejects.toThrow("storage unavailable");
        expect(runs.get(requester.runId)).toEqual(originalRequester);
        expect(runs.get(child.runId)).toEqual(originalChild);
      } else {
        expect(await settle()).toBe(true);
        expect(runs.get(requester.runId)!.pauseReason).toBe("sessions_yield");
        expect(runs.get(requester.runId)!.execution.status).toBe("terminal");
      }
    },
  );

  it.each(["cancelled", "superseded", "terminal", "different-session"] as const)(
    "does not pause a %s requester while settling its children",
    async (kind) => {
      const requester: SubagentRunRecord = {
        ...nestedRequester(),
        childSessionKey: kind === "different-session" ? "agent:main:other" : REQUESTER,
        generation: 1,
        ...(kind === "cancelled"
          ? { killIntent: { requestedAt: 2_000, reason: "killed" as const } }
          : {}),
      };
      if (kind === "terminal") {
        requester.execution = { status: "terminal", endedAt: 2_000, outcome: { status: "ok" } };
      }
      const child = makeRun("run-child");
      const runs = runMap(requester, child);
      if (kind === "superseded") {
        const newer = { ...requester, runId: "new-requester", generation: 2 };
        runs.set(newer.runId, newer);
        subagentRuns.set(newer.runId, newer);
      }
      const before = structuredClone(requester);
      try {
        await settleRuns([child], { runs });
      } finally {
        subagentRuns.delete("new-requester");
      }
      expect(runs.get(requester.runId)).toEqual(before);
    },
  );

  it.each([true, false])(
    "does not transfer a partial accepted completion batch (yielded: %s)",
    async (requesterYielded) => {
      const first = makeRun("run-a");
      const missing = makeRun("run-b");
      const runs = runMap(first);
      const before = structuredClone(runs);
      const beforeWrite = vi.fn();

      expect(await settleRuns([first, missing], { requesterYielded, runs, beforeWrite })).toBe(
        false,
      );
      expect(runs).toEqual(before);
      expect(beforeWrite).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["finished", "keep"],
    ["finished", "delete"],
    ["unfinished", "keep"],
    ["killed but unconfirmed", "keep"],
  ] as const)(
    "a yielded turn goes on waiting only for open helpers (%s, cleanup: %s)",
    async (kind, cleanup) => {
      const entry = makeRun("run-child");
      entry.cleanup = cleanup;
      entry.cleanupCompletedAt = kind === "unfinished" ? undefined : 2_100;
      entry.retireAfterSettle = cleanup === "delete" ? true : undefined;
      if (kind === "killed but unconfirmed") {
        entry.killReconciliation = { killedAt: 2_000 };
      }
      const runs = runMap(entry);

      expect(await settleRuns([entry], { runs })).toBe(true);
      if (cleanup === "delete") {
        expect(runs.has(entry.runId)).toBe(false);
        expect(loadSubagentRegistryFromSqlite().has(entry.runId)).toBe(false);
        return;
      }
      const waiting = kind !== "finished";
      expect(runs.get(entry.runId)!.requesterTurnRunId).toBe(waiting ? REQUESTER_TURN : undefined);
      expect(runs.get(entry.runId)!.requesterTurnYielded).toBe(waiting ? true : undefined);
    },
  );

  it("gives every result its own turn when the parent did not yield", async () => {
    const first = makeRun("run-first", false);
    const second = makeRun("run-second", false);
    second.execution = { status: "running", startedAt: 1_000 };
    const runs = runMap(first, second);
    expect(await settleRuns([first, second], { requesterYielded: false, runs })).toBe(true);
    const stored = loadSubagentRegistryFromSqlite();
    for (const { runId } of [first, second]) {
      expect(stored.get(runId)?.requesterTurnRunId).toBeUndefined();
      expect(stored.get(runId)?.requesterTurnYielded).toBeUndefined();
    }
  });

  it.each([
    ["matches", "agent:main:subagent:worker", true],
    ["rejects", "agent:main:subagent:other", false],
  ] as const)(
    "%s the exact child session after same-turn steer",
    async (_, sessionKey, expected) => {
      const originalRunId = "run-original";
      const entry = makeRun("run-steered", false);
      entry.taskRunId = originalRunId;
      entry.childSessionKey = "agent:main:subagent:worker";
      const inline = {
        ...makeRun("inline", false),
        expectsCompletionMessage: false,
        delivery: { status: "not_required" as const },
      };
      const originalInline = structuredClone(inline);
      const runs = runMap(entry, inline);

      expect(await markYielded(runs)).toBe(1);
      expect(runs.get(entry.runId)!.requesterTurnYielded).toBe(true);
      const beforeWrite = vi.fn();
      expect(
        await settleRuns([entry], {
          runs,
          beforeWrite,
          acceptedSessionSpawns: [
            accepted(inline),
            { runId: originalRunId, childSessionKey: sessionKey, expectsCompletionMessage: true },
          ],
        }),
      ).toBe(expected);
      expect(runs.get(inline.runId)).toEqual(originalInline);
      expect(beforeWrite).toHaveBeenCalledTimes(expected ? 1 : 0);
      expect(runs.get(entry.runId)!.requesterTurnRunId).toBe(REQUESTER_TURN);
    },
  );

  it("keeps the spawning run of a yielded batch's awaited children after settling", async () => {
    subagentRuns.clear();
    try {
      const reported = makeRun("run-reported");
      const running = makeRun("run-running");
      running.execution = { status: "running", startedAt: 1_000 };
      running.delivery = { status: "pending" };
      for (const entry of [reported, running]) {
        subagentRuns.set(entry.runId, entry);
      }
      expect(
        listAwaitedSubagentSpawningRunIds({
          requesterSessionKey: REQUESTER,
          requesterAgentId: "main",
        }),
      ).toEqual(new Set([REQUESTER_TURN]));
      expect(await settleRuns([reported, running], { runs: subagentRuns })).toBe(true);
      expect(
        listAwaitedSubagentSpawningRunIds({
          requesterSessionKey: REQUESTER,
          requesterAgentId: "main",
        }),
      ).toEqual(new Set([REQUESTER_TURN]));
      subagentRuns.set(running.runId, {
        ...subagentRuns.get(running.runId)!,
        requesterTurnRunId: undefined,
        requesterTurnYielded: undefined,
      });
      expect(
        listAwaitedSubagentSpawningRunIds({
          requesterSessionKey: REQUESTER,
          requesterAgentId: "main",
        }),
      ).toBeUndefined();
    } finally {
      subagentRuns.clear();
    }
  });

  it("awaits no spawning run for a child paused for a message once its running peer is cancelled", () => {
    subagentRuns.clear();
    try {
      const running = makeRun("run-running");
      running.execution = { status: "running", startedAt: 1_000 };
      const paused = makeRun("run-paused");
      paused.execution = { status: "terminal", startedAt: 1_000, endedAt: 2_000 };
      paused.pauseReason = "sessions_yield";
      paused.waitForMessage = true;
      paused.delivery = { status: "pending" };
      for (const entry of [running, paused]) {
        subagentRuns.set(entry.runId, entry);
      }
      const awaited = () =>
        listAwaitedSubagentSpawningRunIds({
          requesterSessionKey: REQUESTER,
          requesterAgentId: "main",
        });
      expect(awaited()).toEqual(new Set([REQUESTER_TURN]));
      subagentRuns.set(running.runId, {
        ...running,
        killIntent: { requestedAt: 3_000, reason: "stop" },
      });
      expect(awaited()).toEqual(new Set());
    } finally {
      subagentRuns.clear();
    }
  });

  it.each([false, true])(
    "retires normal-answer children only after a committed plan (reject: %s)",
    async (reject) => {
      const entry = makeRun("run-delete", false);
      entry.retireAfterSettle = true;
      const runs = runMap(entry);
      const original = structuredClone(entry);
      const failure = new Error("sqlite unavailable");
      if (reject) {
        vi.spyOn(stateWorker, "runOpenClawStateWorkerOperation").mockRejectedValueOnce(failure);
      }
      const settling = settleRuns([entry], {
        requesterYielded: false,
        runs,
      });
      if (reject) {
        await expect(settling).rejects.toMatchObject({ outcome: "not-committed", cause: failure });
        expect(runs.get(entry.runId)).toEqual(original);
      } else {
        expect(await settling).toBe(true);
        expect(runs.has(entry.runId)).toBe(false);
      }
    },
  );
});

describe("listUnsettledRequesterChildrenInRuns", () => {
  const NOW = 10_000;

  const rosterRun = (runId: string, overrides: Partial<SubagentRunRecord> = {}) =>
    runningRun(runId, { execution: { status: "running", startedAt: NOW - 1_000 }, ...overrides });

  function expectedChild(
    runId: string,
    startedAt: number,
    childState: "running" | "completing" | "paused" = "running",
    wakeArmed = false,
    extra: { label?: string; childSessionKey?: string } = {},
  ) {
    return {
      runId,
      childSessionKey: `agent:main:subagent:${runId}`,
      startedAt,
      state: childState,
      wakeArmed,
      ...extra,
    };
  }

  it("lists the ordered current roster while excluding unowned, settled, and superseded children", () => {
    const yielded = rosterRun("run-yielded", {
      label: "Work session",
      execution: { status: "terminal", startedAt: NOW - 1_000, endedAt: NOW - 100 },
      pauseReason: "sessions_yield",
      requesterTurnRunId: "run-turn-0",
      requesterTurnYielded: true,
    });
    const earlierTurn = rosterRun("run-earlier", { requesterTurnRunId: "run-turn-0" });
    const closed = { status: "not_required" } as const;
    const completing = rosterRun("run-completing", {
      execution: { status: "terminal", startedAt: NOW - 3_000, endedAt: NOW - 100 },
      delivery: { status: "pending" },
    });
    const paused = rosterRun("run-paused", {
      execution: { status: "terminal", startedAt: NOW - 2_000, endedAt: NOW - 500 },
      pauseReason: "sessions_yield",
      waitForMessage: true,
      delivery: { status: "pending" },
      requesterTurnRunId: "run-turn-0",
      requesterTurnYielded: true,
    });
    const excluded: Partial<SubagentRunRecord>[] = [
      { requesterTurnRunId: "run-turn-2" },
      { execution: { status: "terminal", endedAt: NOW - 1 }, delivery: { status: "delivered" } },
      { execution: yielded.execution, delivery: closed },
      { collect: true },
      { expectsCompletionMessage: false },
      { killIntent: { requestedAt: NOW, reason: "stop" } },
      { requesterSessionKey: "agent:main:other" },
      { requesterAgentId: "other" },
    ];
    const old = rosterRun("old", {
      generation: 1,
      execution: { status: "terminal", startedAt: NOW - 2_000, endedAt: NOW - 1_500 },
    });
    const current = rosterRun("current", { generation: 2, childSessionKey: old.childSessionKey });
    const superseded = rosterRun("superseded", { generation: 1 });
    const killed = rosterRun("killed", {
      generation: 2,
      childSessionKey: superseded.childSessionKey,
      killIntent: { requestedAt: NOW, reason: "stop" },
    });
    const runs = runMap(
      yielded,
      earlierTurn,
      completing,
      paused,
      old,
      current,
      superseded,
      killed,
      ...excluded.map((overrides, index) => rosterRun(`excluded-${index}`, overrides)),
    );

    expect(
      listUnsettledRequesterChildrenInRuns({
        requesterSessionKey: REQUESTER,
        requesterAgentId: "main",
        excludeRequesterTurnRunId: "run-turn-2",
        runs,
        now: NOW,
      }),
    ).toEqual([
      expectedChild("run-completing", NOW - 3_000, "completing"),
      expectedChild("run-paused", NOW - 2_000, "paused", true),
      expectedChild("run-yielded", NOW - 1_000, "running", true, { label: "Work session" }),
      expectedChild("run-earlier", NOW - 1_000),
      expectedChild("current", NOW - 1_000, "running", false, {
        childSessionKey: "agent:main:subagent:old",
      }),
    ]);
  });
});
