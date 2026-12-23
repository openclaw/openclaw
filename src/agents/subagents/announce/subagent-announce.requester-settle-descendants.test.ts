import { afterEach, expect, it, vi } from "vitest";
import * as stateReads from "../../../state/openclaw-state-db-readonly.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { expectCollected } from "../../../test-utils/retention.js";
import { compactSubagentRunForMemory, subagentRuns } from "../registry/subagent-registry-memory.js";
import * as registryQueries from "../registry/subagent-registry-queries.js";
import { persistRegistryFixture } from "../registry/subagent-registry-state.fixture.test-support.js";
import * as registryState from "../registry/subagent-registry-state.js";
import type { SubagentRunRecord } from "../registry/subagent-registry.types.js";
import { copySubagentRunRuntimeOwner } from "../registry/subagent-run-generation.js";
import { createRequesterDescendantReader } from "./subagent-announce.requester-settle-descendants.js";
import { makeSettledChild } from "./subagent-announce.requester-settle-wake.test-support.js";

afterEach(() => {
  vi.restoreAllMocks();
  subagentRuns.clear();
  registryState.clearSubagentRunsReadCacheForTest();
});

function fixture() {
  const child = (runId: string, overrides: Partial<SubagentRunRecord> = {}) =>
    makeSettledChild({
      requesterAgentId: "main",
      createdAt: 1,
      expectsCompletionMessage: undefined,
      execution: { status: "terminal", startedAt: 2, endedAt: 3 },
      completion: { required: false },
      delivery: { status: "delivered" },
      requesterSettleWake: { status: "pending", attemptCount: 0, rearmGeneration: 1 },
      ...overrides,
      runId,
      childSessionKey: `agent:main:subagent:${runId}`,
    });
  const entry = child("settled");
  subagentRuns.set(entry.runId, entry);
  const params = {
    requesterSessionKey: entry.requesterSessionKey,
    requesterAgentId: entry.requesterAgentId,
    requesterStorePath: null,
    settledEntry: entry,
    settledBefore: 4,
    isSourceCurrent: () => true,
  };
  return { entry, params, child, read: createRequesterDescendantReader(params) };
}

it("counts resident and durable descendants without restoring settled text", async () => {
  await withOpenClawTestState(
    { scenario: "minimal", env: { OPENCLAW_TEST_READ_SUBAGENT_RUNS_FROM_SQLITE: "1" } },
    async () => {
      const { entry, read, child } = fixture();
      subagentRuns.set(
        "unrelated",
        child("unrelated", { requesterSessionKey: "agent:main:other" }),
      );
      const completed = child("completed", {
        requesterSettleWake: undefined,
        cleanupCompletedAt: 5,
        task: "retained task ".repeat(100),
        completion: { required: false, resultText: "retained result" },
      });
      const pending = child("pending", {
        ...completed,
        cleanupCompletedAt: undefined,
        execution: { status: "terminal", endedAt: 5 },
        delivery: { status: "failed" },
      });
      persistRegistryFixture(new Map([entry, completed, pending].map((row) => [row.runId, row])));
      subagentRuns.set(completed.runId, compactSubagentRunForMemory(completed));
      registryState.clearSubagentRunsReadCacheForTest();
      const values = vi.spyOn(subagentRuns, "values");
      const execute = vi.spyOn(stateReads, "executeExistingOpenClawStateRead");
      await expect(read()).resolves.toEqual({
        unsettled: true,
        active: 0,
        deliveryWaitUntil: 300_005,
      });
      for (const delivery of [
        { status: "delivered" },
        { status: "not_required" },
        { status: "discarded" },
      ] as const) {
        persistRegistryFixture(new Map([[pending.runId, { ...pending, delivery }]]), [
          pending.runId,
        ]);
        await expect(read()).resolves.toEqual({ unsettled: false, active: 0 });
      }
      expect(execute.mock.calls.filter(([, command]) => command.type === "subagents.runs")).toEqual(
        [],
      );
      expect(subagentRuns.get(completed.runId)?.completion?.resultText).toBeUndefined();
      expect(values).not.toHaveBeenCalled();
    },
  );
});

it("releases a replaced registry while a requester stays live", async () => {
  await withOpenClawTestState(
    { scenario: "minimal", env: { OPENCLAW_TEST_READ_SUBAGENT_RUNS_FROM_SQLITE: "1" } },
    async () => {
      const { entry, read, child } = fixture();
      persistRegistryFixture(new Map([[entry.runId, entry]]));
      await expect(read()).resolves.toEqual({ unsettled: false, active: 0 });
      const previous = new WeakRef(registryState.getSubagentSessionListReadSnapshotIdentity()!);

      const running = child("running", {
        execution: { status: "running", startedAt: 4 },
        requesterSettleWake: undefined,
      });
      persistRegistryFixture(new Map([entry, running].map((row) => [row.runId, row])));

      await expectCollected(previous);
      await expect(read()).resolves.toEqual({ unsettled: true, active: 1 });
    },
  );
});

it("shares a requester snapshot across frozen wakes and observes descendant changes", async () => {
  const { entry, params, child } = fixture();
  const sibling = child("sibling");
  const other = child("other", { requesterSessionKey: "agent:main:other" });
  const running = child("running", {
    requesterSessionKey: entry.childSessionKey,
    execution: { status: "running", startedAt: 4 },
    requesterSettleWake: undefined,
  });
  for (const run of [sibling, other, running]) {
    subagentRuns.set(run.runId, run);
  }
  const snapshot = vi.spyOn(registryState, "getSubagentSessionListRunsSnapshotForSessions");
  const check = vi.spyOn(registryQueries, "buildScopedSubagentRunReadIndexFromRuns");
  const readFrozen = (settledEntry: SubagentRunRecord) =>
    createRequesterDescendantReader({
      ...params,
      settledEntry,
      requesterSessionKey: settledEntry.requesterSessionKey,
      rootRunIds: new Set([settledEntry.runId]),
    });
  const read = readFrozen(entry);
  const otherRead = readFrozen(other);
  const siblingRead = readFrozen(sibling);
  await expect(Promise.all([read(), otherRead(), siblingRead(), read()])).resolves.toEqual([
    { unsettled: true, active: 1 },
    { unsettled: false, active: 0 },
    { unsettled: false, active: 0 },
    { unsettled: true, active: 1 },
  ]);
  expect(snapshot).toHaveBeenCalledTimes(2);
  expect(check).toHaveBeenCalledTimes(3);

  subagentRuns.set(other.runId, { ...other, cleanupCompletedAt: 6 });
  await expect(read()).resolves.toEqual({ unsettled: true, active: 1 });
  expect(check).toHaveBeenCalledTimes(3);
  subagentRuns.set(running.runId, {
    ...running,
    execution: { status: "terminal", endedAt: 5 },
    cleanupCompletedAt: 6,
  });
  await expect(read()).resolves.toEqual({ unsettled: false, active: 0 });
});

it.each(["removed", "replaced", "rearmed"] as const)(
  "discards descendant facts when the owner is %s during preparation",
  async (change) => {
    const { entry, read } = fixture();
    queueMicrotask(() => {
      if (change === "removed") {
        subagentRuns.delete(entry.runId);
      } else if (change === "replaced") {
        subagentRuns.set(entry.runId, { ...entry, generation: 2 });
      } else {
        subagentRuns.set(
          entry.runId,
          copySubagentRunRuntimeOwner(entry, {
            ...entry,
            requesterSettleWake: { status: "pending", attemptCount: 0, rearmGeneration: 2 },
          }),
        );
      }
    });
    await expect(read()).resolves.toBeUndefined();
  },
);

it.each([
  { requesterSessionKey: "agent:main:other" },
  { requesterAgentId: "other" },
  { requesterStorePath: "other-store" },
])("keeps requester scope restrictions: %j", async (scope) => {
  const { params } = fixture();
  await expect(createRequesterDescendantReader({ ...params, ...scope })()).resolves.toBeUndefined();
});

it("follows an accepted collector address without adopting a different owner", async () => {
  const { entry, params } = fixture();
  const queued = { ...entry, collect: true, swarmRunId: entry.runId };
  subagentRuns.set(queued.runId, queued);
  const read = createRequesterDescendantReader({ ...params, settledEntry: queued });
  queueMicrotask(() => {
    subagentRuns.delete(queued.runId);
    subagentRuns.set(
      "accepted",
      copySubagentRunRuntimeOwner(queued, { ...queued, runId: "accepted" }),
    );
  });
  await expect(read()).resolves.toEqual({ unsettled: false, active: 0 });
});
