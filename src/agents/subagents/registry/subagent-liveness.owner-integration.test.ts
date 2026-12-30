// oxfmt-ignore
import { useSubagentControlFixture } from "./subagent-control.test-support.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { buildSubagentsStatusLine } from "../../../auto-reply/reply/commands-status-subagents.js";
import { resolveSubagentEntryForToken } from "../../../auto-reply/reply/commands-subagents/shared.js";
import { getRuntimeConfig } from "../../../config/config.js";
import { setRuntimeConfigSnapshot } from "../../../config/runtime-snapshot.js";
import type { GatewayBroadcastToConnIdsFn } from "../../../gateway/server-broadcast-types.js";
import { createLifecycleEventBroadcastHandler } from "../../../gateway/server-session-lifecycle-events.js";
import { createSessionRowProjection } from "../../../gateway/session-row-projection.js";
import { projectGatewaySessionRunState } from "../../../gateway/session-utils-display.js";
import {
  claimAgentRunContext,
  clearAgentRunContext,
  getAgentRunContext,
  getAgentRunContextOwnerStatus,
  hasLiveAgentRunContext,
  recordAgentRunModel,
  registerAgentRunContext,
  releaseAgentRunContext,
  rotateAgentRunRegistryLifecycleGeneration,
  sweepStaleRunContexts,
} from "../../../infra/agent-run-registry.js";
import { enqueueCommandInLane, getCommandLaneSnapshot } from "../../../process/command-queue.js";
import { resetCommandQueueStateForTest } from "../../../process/command-queue.test-support.js";
import { onSessionLifecycleEvent } from "../../../sessions/session-lifecycle-events.js";
import {
  getAdmittedRunDelegatedAuthority,
  prepareSystemAgentRunAdmission,
} from "../../admitted-run-context.js";
import { resolveSpawnAdmission } from "../../spawn-plan.js";
import { maybeWakeRequesterAfterAllChildrenSettled } from "../announce/subagent-announce.requester-settle-wake.js";
import { settleSubagentCompletionInHistory } from "../completion/subagent-completion-admission.store.js";
import { withPreparedSessionCapabilityRead } from "../spawn/subagent-session-store.js";
import {
  activateSwarmRun,
  isSwarmRunWaitingForCapacity,
  holdQueuedSwarmRun,
  reserveSwarmRun,
} from "../swarm/swarm-scheduler.js";
import { buildControlledSubagentRunsReadContext } from "./subagent-control-scope.js";
import { buildSubagentListForTests as buildSubagentList } from "./subagent-list.test-support.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import { mutateSubagentRuns } from "./subagent-registry-persistence.js";
import { buildSubagentRunReadIndexFromRuns } from "./subagent-registry-queries.js";
import {
  buildSubagentSessionListReadIndex,
  countPendingDescendantRuns,
  isSubagentRunLive,
  isSubagentRunQueued,
  isSubagentSessionRunActive,
  listActiveSubagentSessionKeys,
} from "./subagent-registry-read.js";
import { loadSubagentRegistryFromSqlite } from "./subagent-registry-state.fixture.test-support.js";
import {
  countActiveRunsForSession,
  markSubagentRunTerminated,
  registerSubagentRun,
  startQueuedSubagentRun,
} from "./subagent-registry.js";
import { writeSubagentSessionEntry } from "./subagent-registry.persistence.test-support.js";
import { addSubagentRunForTests, testing } from "./subagent-registry.test-helpers.js";
import { getSubagentRunRuntimeKey } from "./subagent-run-generation.js";
import { resolveSubagentSessionStatus } from "./subagent-session-metrics.js";

const fixture = useSubagentControlFixture();
beforeEach(() => {
  setRuntimeConfigSnapshot({ agents: { defaults: { workspace: fixture.stateDir } } });
});
const parent = "agent:main:liveness-parent";
const start = Date.parse("2026-09-13T12:00:00Z");
const olderThanCutoff = start + 2 * 60 * 60 * 1000 + 1;
afterEach(async () => {
  await fixture.settle();
  resetCommandQueueStateForTest();
});

async function register(id: string, collect = false, expectsCompletionMessage = false) {
  const childSessionKey = `agent:main:subagent:${id}`;
  await writeSubagentSessionEntry({
    stateDir: fixture.stateDir,
    agentId: "main",
    sessionKey: childSessionKey,
    defaultSessionId: `${id}-session`,
    lifecycleRevision: `${id}-revision`,
  });
  await registerSubagentRun({
    runId: id,
    childSessionKey,
    childAgentId: "main",
    sessionEntry: { sessionId: `${id}-session`, lifecycleRevision: `${id}-revision` },
    requesterSessionKey: parent,
    requesterAgentId: "main",
    requesterDisplayKey: parent,
    task: "quiet owner proof",
    cleanup: "keep",
    runTimeoutSeconds: 0,
    expectsCompletionMessage,
    ...(collect
      ? { collect: true, queued: true, swarmRequesterSessionKey: parent, groupId: "liveness-group" }
      : {}),
  });
  return subagentRuns.get(id)!;
}

it("admits new work at the child cap when finished descendants have delivered results", async () => {
  const now = Date.now();
  const completed = Array.from({ length: 5 }, (_, index) => ({
    runId: `completed-orchestrator-${index}`,
    childSessionKey: `agent:main:subagent:completed-orchestrator-${index}`,
    requesterSessionKey: parent,
    requesterAgentId: "main",
    requesterDisplayKey: parent,
    task: "completed orchestration",
    cleanup: "keep" as const,
    createdAt: now - 120_000,
    execution: { status: "terminal" as const, endedAt: now - 60_000 },
  }));
  for (const entry of completed) {
    await addSubagentRunForTests(entry);
    await addSubagentRunForTests({
      ...entry,
      runId: `${entry.runId}-child`,
      childSessionKey: `${entry.childSessionKey}:subagent:child`,
      requesterSessionKey: entry.childSessionKey,
      delivery: { status: "delivered" },
    });
  }
  const admission = () =>
    withPreparedSessionCapabilityRead(() =>
      resolveSpawnAdmission({
        cfg: { agents: { defaults: { subagents: { maxChildrenPerAgent: 5 } } } },
        requesterSessionKey: parent,
        requesterAgentId: "main",
        targetAgentId: "main",
        configuredAgentIds: ["main"],
      }),
    );

  expect((await admission()).ok).toBe(true);
  expect(countActiveRunsForSession(parent)).toBe(0);
  expect(subagentRuns.size).toBe(10);

  for (const entry of completed) {
    await addSubagentRunForTests({
      ...entry,
      runId: `${entry.runId}-grandchild`,
      childSessionKey: `${entry.childSessionKey}:subagent:grandchild`,
      requesterSessionKey: `${entry.childSessionKey}:subagent:child`,
      createdAt: now,
      execution: { status: "running", startedAt: now },
    });
  }
  expect(await admission()).toMatchObject({
    ok: false,
    governingCap: "subagents.maxChildrenPerAgent",
  });
  expect(countActiveRunsForSession(parent)).toBe(5);
});

it("retains quiet admitted execution in listing, admission count, and requester settlement after two hours", async () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(start);
  const entry = await register("quiet-owned");
  const entered = createDeferred();
  const finish = createDeferred();
  const admission = prepareSystemAgentRunAdmission(
    getRuntimeConfig(),
    entry.runId,
    "main",
    "liveness-owner-proof",
  );
  const task = enqueueCommandInLane("test:liveness-quiet", async () => {
    const context = await admission.admit("embedded");
    const authority = getAdmittedRunDelegatedAuthority(context)!;
    expect(
      getAgentRunContextOwnerStatus(entry.runId, authority.claimId, authority.lifecycleGeneration),
    ).toBe("active");
    entered.resolve();
    try {
      await finish.promise;
    } finally {
      admission.close();
    }
  });
  try {
    await entered.promise;
    now.mockReturnValue(olderThanCutoff);
    expect(getCommandLaneSnapshot("test:liveness-quiet").activeCount).toBe(1);
    await mutateSubagentRuns([entry.runId], (rows) => ({
      value: undefined,
      postimages: new Map([[entry.runId, { ...rows.get(entry.runId)!, label: "still working" }]]),
    }));
    const updated = subagentRuns.get(entry.runId)!;
    expect(updated).not.toBe(entry);
    expect(isSubagentRunLive(entry)).toBe(true);
    expect(isSubagentRunLive(updated)).toBe(true);
    expect(isSubagentRunLive({ ...updated })).toBe(false);
    const index = buildSubagentSessionListReadIndex();
    const displayed = index.getSessionDisplayFacts(entry.childSessionKey);
    expect(displayed?.identity).not.toBe(updated);
    const serialize = vi.spyOn(JSON, "stringify");
    const live = Array.from(
      { length: 100 },
      () => index.getSessionDisplayFacts(entry.childSessionKey)?.active,
    );
    const serializations = serialize.mock.calls.length;
    serialize.mockRestore();
    expect(live.every(Boolean)).toBe(true);
    expect(serializations).toBe(0);
    expect(sweepStaleRunContexts()).toBe(0);
    await testing.sweepOnceForTests();
    expect(entry.execution.endedAt).toBeUndefined();
    expect(getAgentRunContext(entry.runId)).toBeDefined();
    expect
      .soft(
        (
          await withPreparedSessionCapabilityRead(() =>
            resolveSpawnAdmission({
              cfg: { agents: { defaults: { subagents: { maxChildrenPerAgent: 1 } } } },
              requesterSessionKey: parent,
              requesterAgentId: "main",
              targetAgentId: "main",
              configuredAgentIds: ["main"],
            }),
          )
        ).ok,
      )
      .toBe(false);
    expect.soft(countActiveRunsForSession(parent)).toBe(1);
    expect.soft(buildSubagentSessionListReadIndex().countActiveDescendantRuns(parent)).toBe(1);
    expect.soft(await countPendingDescendantRuns(parent, () => {})).toBe(1);
    expect
      .soft(buildSubagentSessionListReadIndex().hasDescendantRunAwaitingSettle(parent))
      .toBe(true);
    expect.soft(isSubagentSessionRunActive(entry.childSessionKey)).toBe(true);
    expect
      .soft(
        (
          await buildSubagentList({ cfg: getRuntimeConfig(), runs: [entry], recentMinutes: 30 })
        ).active.map((row) => ({ runId: row.runId, execution: row.execution.state })),
      )
      .toEqual([{ runId: entry.runId, execution: "running" }]);
    await addSubagentRunForTests({
      runId: "settled-sibling",
      childSessionKey: "agent:main:subagent:settled-sibling",
      requesterSessionKey: parent,
      requesterAgentId: "main",
      requesterDisplayKey: parent,
      task: "completed sibling",
      cleanup: "keep",
      createdAt: start,
      startedAt: start,
      endedAt: start + 1,
      outcome: { status: "ok" },
      cleanupCompletedAt: start + 2,
      expectsCompletionMessage: true,
      completion: { required: true },
      delivery: { status: "pending" },
      requesterSettleWake: { status: "pending", attemptCount: 0 },
    });
    const sibling = subagentRuns.get("settled-sibling")!;
    const completeBatch = vi.fn();
    await maybeWakeRequesterAfterAllChildrenSettled({
      isSourceCurrent: () => true,
      requesterSessionKey: parent,
      settledEntry: sibling,
      transitionBatch: () => {
        throw new Error("A live sibling cannot transition requester delivery");
      },
      completeBatch,
    });
    expect.soft(completeBatch).not.toHaveBeenCalled();
  } finally {
    finish.resolve();
    await task;
    expect(isSubagentRunLive(entry)).toBe(false);
    expect(isSubagentSessionRunActive(entry.childSessionKey)).toBe(false);
    expect(countActiveRunsForSession(parent)).toBe(0);
    now.mockRestore();
  }
});

it("retains an exact queued collector reservation without calling it executor-live", async () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(start);
  expect(
    reserveSwarmRun({
      groupId: "liveness-group",
      runId: "queued-owned",
      maxConcurrent: 1,
      activeRunIds: ["occupied-slot"],
    }),
  ).toBe(true);
  const entry = await register("queued-owned", true);
  expect(getAgentRunContext(entry.runId)).toBeUndefined();
  expect(listActiveSubagentSessionKeys()).toEqual([entry.childSessionKey]);
  const launch = vi.fn(async () => {});
  activateSwarmRun({
    groupId: "liveness-group",
    runId: entry.runId,
    start: launch,
    onStartFailure: () => true,
  });
  await Promise.resolve();
  const prepared = await buildControlledSubagentRunsReadContext(parent, "main", getRuntimeConfig());
  expect(
    (
      await buildSubagentList({
        cfg: getRuntimeConfig(),
        runs: prepared.runs,
        recentMinutes: 30,
      })
    ).active.map((row) => ({ status: row.status, execution: row.execution.state })),
  ).toEqual([{ status: "queued", execution: "queued" }]);
  now.mockReturnValue(olderThanCutoff);
  const agedContext = await buildControlledSubagentRunsReadContext(
    parent,
    "main",
    getRuntimeConfig(),
  );
  expect(resolveSubagentEntryForToken(agedContext.list.view, "1")).toMatchObject({
    entry: { runId: entry.runId },
  });
  expect(buildSubagentsStatusLine({ context: agedContext, verboseEnabled: false })).toContain(
    "Subagents: 1 active",
  );
  expect(isSwarmRunWaitingForCapacity(entry.runId, getSubagentRunRuntimeKey(entry))).toBe(true);
  expect(prepared.getExecutionObservation(prepared.runs[0]!)).toMatchObject({ state: "queued" });
  await mutateSubagentRuns([entry.runId], (rows) => ({
    value: undefined,
    postimages: new Map([[entry.runId, { ...rows.get(entry.runId)!, label: "still queued" }]]),
  }));
  const updated = subagentRuns.get(entry.runId)!;
  expect(updated).not.toBe(entry);
  expect(isSubagentRunQueued(entry)).toBe(true);
  expect(isSubagentRunQueued(updated)).toBe(true);
  expect(listActiveSubagentSessionKeys()).toEqual([entry.childSessionKey]);
  expect(prepared.getExecutionObservation(prepared.runs[0]!)).toMatchObject({ state: "queued" });
  const copied = { ...updated };
  expect(isSubagentRunQueued(copied)).toBe(false);
  expect(prepared.getExecutionObservation(copied)).toMatchObject({ state: "queued" });
  expect(isSubagentRunLive(entry)).toBe(false);
  expect(resolveSubagentSessionStatus(subagentRuns.get(entry.runId))).toBe("queued");
  expect(launch).not.toHaveBeenCalled();
  const index = buildSubagentSessionListReadIndex();
  const projected = index.listDescendantRunsForRequester(parent)[0]!;
  expect(projected).not.toBe(entry);
  expect(projected.runId).toBe(entry.runId);
  expect(isSubagentRunQueued(projected)).toBe(false);
  expect.soft(index.countActiveDescendantRuns(parent)).toBe(1);
  expect.soft(index.countPendingDescendantRuns(parent)).toBe(1);
  expect.soft(index.hasDescendantRunAwaitingSettle(parent)).toBe(true);
  expect
    .soft(projectGatewaySessionRunState({ key: parent, now: olderThanCutoff }).fields)
    .toMatchObject({ hasActiveSubagentRun: true });
  expect.soft(countActiveRunsForSession(parent, { collect: true })).toBe(1);
  expect.soft(countActiveRunsForSession(parent, { collect: false })).toBe(0);
  expect.soft(await countPendingDescendantRuns(parent, () => {})).toBe(1);
  expect
    .soft(
      (
        await buildSubagentList({ cfg: getRuntimeConfig(), runs: [entry], recentMinutes: 30 })
      ).active.map((row) => ({ status: row.status, execution: row.execution.state })),
    )
    .toEqual([{ status: "queued", execution: "queued" }]);
  const captured = buildSubagentRunReadIndexFromRuns({
    runs: new Map([[projected.runId, projected]]),
    inMemoryRuns: [entry],
    now: olderThanCutoff,
  });
  const hold = holdQueuedSwarmRun(entry.runId);
  try {
    await testing.sweepOnceForTests();
    expect(subagentRuns.get(entry.runId)).toMatchObject({ execution: { status: "queued" } });
    expect(subagentRuns.get(entry.runId)?.collectorCompletion).toBeUndefined();
    expect(hold?.withdraw()).toBe(true);
    expect(captured.countActiveDescendantRuns(parent)).toBe(0);
    expect(captured.countPendingDescendantRuns(parent)).toBe(0);
    expect(captured.hasDescendantRunAwaitingSettle(parent)).toBe(false);
    expect(isSubagentRunQueued(entry)).toBe(false);
    expect(listActiveSubagentSessionKeys()).toEqual([]);
    expect(prepared.getExecutionObservation(prepared.runs[0]!)).toMatchObject({ state: "unknown" });
    expect(countActiveRunsForSession(parent, { collect: true })).toBe(0);
    const released = buildSubagentSessionListReadIndex();
    expect(released.countActiveDescendantRuns(parent)).toBe(0);
    expect(released.countPendingDescendantRuns(parent)).toBe(0);
    expect(released.hasDescendantRunAwaitingSettle(parent)).toBe(false);
    expect(
      projectGatewaySessionRunState({ key: parent, now: olderThanCutoff }).fields,
    ).not.toMatchObject({ hasActiveSubagentRun: true });
  } finally {
    await hold?.release();
  }
});

it("does not retain an old run after its last claim releases preserved routing metadata", async () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(start);
  const entry = await register("preserved-unowned");
  registerAgentRunContext(entry.runId, { sessionKey: entry.childSessionKey });
  const routingContext = getAgentRunContext(entry.runId)!;
  const claim = claimAgentRunContext(
    entry.runId,
    { sessionKey: entry.childSessionKey },
    { trackOwner: true, ownsContext: false },
  );
  expect(claim).toBeDefined();
  try {
    now.mockReturnValue(olderThanCutoff);
    expect(hasLiveAgentRunContext(entry.runId)).toBe(true);
    expect(isSubagentRunLive(entry)).toBe(true);
    expect(countActiveRunsForSession(parent)).toBe(1);
    releaseAgentRunContext(entry.runId, claim);
    expect(getAgentRunContext(entry.runId)).toBe(routingContext);
    expect(hasLiveAgentRunContext(entry.runId)).toBe(false);
    expect.soft(isSubagentRunLive(entry)).toBe(false);
    expect.soft(isSubagentSessionRunActive(entry.childSessionKey)).toBe(false);
    expect.soft(countActiveRunsForSession(parent)).toBe(0);
    expect.soft(await countPendingDescendantRuns(parent, () => {})).toBe(0);
    expect
      .soft(buildSubagentSessionListReadIndex().hasDescendantRunAwaitingSettle(parent))
      .toBe(false);
    expect.soft(buildSubagentSessionListReadIndex().countActiveDescendantRuns(parent)).toBe(0);
  } finally {
    releaseAgentRunContext(entry.runId, claim);
    clearAgentRunContext(entry.runId);
  }
});

it("does not borrow a same-run-ID successor's live claim through a prepared observation", async () => {
  vi.spyOn(Date, "now").mockReturnValue(start);
  const original = await register("live-generation");
  const prepared = await buildControlledSubagentRunsReadContext(parent, "main", getRuntimeConfig());
  const successor = await register(original.runId);
  const claim = claimAgentRunContext(
    successor.runId,
    { sessionKey: successor.childSessionKey },
    { trackOwner: true, ownsContext: true },
  );
  try {
    expect(successor.generation).toBeGreaterThan(original.generation!);
    expect(hasLiveAgentRunContext(successor.runId)).toBe(true);
    expect(isSubagentRunLive(successor)).toBe(true);
    const current = await buildControlledSubagentRunsReadContext(
      parent,
      "main",
      getRuntimeConfig(),
    );

    expect(prepared.getExecutionObservation(prepared.runs[0]!)).toMatchObject({ state: "unknown" });
    expect(current.getExecutionObservation(current.runs[0]!)).toMatchObject({ state: "running" });
    for (const [context, state] of [
      [prepared, "unknown"],
      [current, "running"],
    ] as const) {
      expect(
        (
          await buildSubagentList({
            cfg: getRuntimeConfig(),
            runs: context.runs,
            recentMinutes: 30,
          })
        ).active.map((row) => ({ runId: row.runId, execution: row.execution.state })),
      ).toEqual([{ runId: successor.runId, execution: state }]);
      const status = buildSubagentsStatusLine({ context, verboseEnabled: false });
      expect(status).toContain("Subagents: 1 active");
      if (state === "unknown") {
        expect(status).toMatch(/unknown|unavailable/i);
        expect(status).not.toMatch(/\brunning\b/i);
      } else {
        expect(status).toMatch(/\brunning\b/i);
      }
    }
    expect(resolveSubagentSessionStatus(subagentRuns.get(successor.runId))).toBe("running");
    expect(countActiveRunsForSession(parent)).toBe(1);
    expect(await countPendingDescendantRuns(parent, () => {})).toBe(1);
  } finally {
    releaseAgentRunContext(successor.runId, claim);
  }
});

it("preserves queued retention across row values while rejecting replaced reservation owners", async () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(start);
  const id = "queue-generation";
  const reserve = () =>
    reserveSwarmRun({
      groupId: "liveness-group",
      runId: id,
      maxConcurrent: 1,
      activeRunIds: ["occupied-slot"],
    });
  expect(reserve()).toBe(true);
  const original = await register(id, true);
  const prepared = await buildControlledSubagentRunsReadContext(parent, "main", getRuntimeConfig());
  now.mockReturnValue(olderThanCutoff);
  const snapshot = buildSubagentSessionListReadIndex();
  const compact = snapshot.listDescendantRunsForRequester(parent)[0]!;
  expect(isSubagentRunQueued(original)).toBe(true);
  expect(isSubagentRunQueued(compact)).toBe(false);
  expect(
    buildSubagentRunReadIndexFromRuns({
      runs: new Map([[id, compact]]),
      inMemoryRuns: [{ ...original }],
    }).countActiveDescendantRuns(parent),
  ).toBe(0);

  now.mockReturnValue(start);
  const replacement = await register(id, true);
  now.mockReturnValue(olderThanCutoff);
  expect(replacement).not.toBe(original);
  expect(replacement.generation).toBeGreaterThan(original.generation!);
  expect(isSubagentRunQueued(original)).toBe(false);
  expect(isSubagentRunQueued(replacement)).toBe(false);
  const replaced = await buildControlledSubagentRunsReadContext(parent, "main", getRuntimeConfig());
  expect(replaced.getExecutionObservation(replaced.runs[0]!)).toMatchObject({ state: "unknown" });
  expect(snapshot.countActiveDescendantRuns(parent)).toBe(0);
  expect(snapshot.hasDescendantRunAwaitingSettle(parent)).toBe(false);
  expect(buildSubagentSessionListReadIndex().countPendingDescendantRuns(parent)).toBe(0);

  const originalHold = holdQueuedSwarmRun(id);
  let successorHold: ReturnType<typeof holdQueuedSwarmRun>;
  try {
    expect(originalHold?.withdraw()).toBe(true);
    expect(reserve()).toBe(true);
    now.mockReturnValue(start);
    const successor = await register(id, true);
    now.mockReturnValue(olderThanCutoff);
    expect(isSubagentRunQueued(successor)).toBe(true);
    expect(prepared.getExecutionObservation(prepared.runs[0]!)).toMatchObject({ state: "unknown" });
    expect(buildSubagentSessionListReadIndex().countActiveDescendantRuns(parent)).toBe(1);
    expect(
      buildSubagentRunReadIndexFromRuns({
        runs: new Map([[id, compact]]),
        inMemoryRuns: subagentRuns.values(),
      }).countActiveDescendantRuns(parent),
    ).toBe(0);
    const current = buildSubagentSessionListReadIndex().listDescendantRunsForRequester(parent)[0]!;
    const otherParent = "agent:main:other-parent";
    expect(
      buildSubagentRunReadIndexFromRuns({
        runs: new Map([[id, { ...current, requesterSessionKey: otherParent }]]),
        inMemoryRuns: subagentRuns.values(),
      }).countActiveDescendantRuns(otherParent),
    ).toBe(0);
    expect(isSubagentRunQueued(current)).toBe(false);
    expect(isSubagentRunQueued(structuredClone(successor))).toBe(false);
    successorHold = holdQueuedSwarmRun(id);
    expect(successorHold?.withdraw()).toBe(true);
    expect(buildSubagentSessionListReadIndex().countActiveDescendantRuns(parent)).toBe(0);
  } finally {
    await Promise.all([originalHold?.release(), successorHold?.release()]);
  }
});

it("rejects an owned context once its Gateway lifecycle retires", async () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(start);
  const entry = await register("retired-context");
  const claim = claimAgentRunContext(
    entry.runId,
    {
      sessionKey: entry.childSessionKey,
    },
    { trackOwner: true, ownsContext: true },
  );
  try {
    now.mockReturnValue(olderThanCutoff);
    expect(isSubagentRunLive(entry)).toBe(true);
    expect(countActiveRunsForSession(parent)).toBe(1);
    rotateAgentRunRegistryLifecycleGeneration();
    expect(hasLiveAgentRunContext(entry.runId)).toBe(false);
    expect(isSubagentRunLive(entry)).toBe(false);
    expect(countActiveRunsForSession(parent)).toBe(0);
  } finally {
    releaseAgentRunContext(entry.runId, claim);
  }
});

it("does not keep a recent orphan executor-live after its admitted owner closes", async () => {
  vi.spyOn(Date, "now").mockReturnValue(start);
  const entry = await register("recent-unowned");
  const admission = prepareSystemAgentRunAdmission(
    getRuntimeConfig(),
    entry.runId,
    "main",
    "recent-owner-loss-proof",
  );
  await enqueueCommandInLane("test:liveness-owner-loss", async () => {
    await admission.admit("embedded");
    try {
      expect(isSubagentRunLive(entry)).toBe(true);
    } finally {
      admission.close();
    }
  });
  expect(entry.execution.endedAt).toBeUndefined();
  expect(getAgentRunContext(entry.runId)).toBeUndefined();
  expect(isSubagentRunLive(entry)).toBe(false);
  expect(isSubagentRunQueued(entry)).toBe(false);
  expect(resolveSubagentSessionStatus(subagentRuns.get(entry.runId))).toBe("running");
  expect.soft(isSubagentSessionRunActive(entry.childSessionKey)).toBe(false);
  expect(countActiveRunsForSession(parent)).toBe(1);
  expect(
    (
      await buildSubagentList({ cfg: getRuntimeConfig(), runs: [entry], recentMinutes: 30 })
    ).active.map((row) => ({ runId: row.runId, execution: row.execution.state })),
  ).toEqual([{ runId: entry.runId, execution: "unknown" }]);
});

it("settles durable completion debt without reporting a live executor", async () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(start);
  let entry = await register("history-settlement", false, true);
  await mutateSubagentRuns([entry.runId], (rows) => {
    const draft = structuredClone(rows.get(entry.runId)!);
    draft.execution = {
      ...draft.execution,
      status: "terminal",
      endedAt: start + 1,
      outcome: { status: "ok" },
    };
    draft.completion = { required: true, resultText: "completed result", capturedAt: start + 1 };
    return { value: undefined, postimages: new Map([[draft.runId, draft]]) };
  });
  entry = subagentRuns.get(entry.runId)!;
  now.mockReturnValue(olderThanCutoff);
  expect(await countPendingDescendantRuns(parent, () => {})).toBe(1);
  expect(buildSubagentSessionListReadIndex().hasDescendantRunAwaitingSettle(parent)).toBe(true);
  expect(await settleSubagentCompletionInHistory({ subagent: entry })).toBe(true);
  const settled = subagentRuns.get(entry.runId)!;
  expect(settled.delivery?.status).toBe("delivered");
  expect(await countPendingDescendantRuns(parent, () => {})).toBe(1);
  expect(buildSubagentSessionListReadIndex().hasDescendantRunAwaitingSettle(parent)).toBe(false);
  expect(isSubagentRunLive(settled)).toBe(false);
  expect(isSubagentSessionRunActive(entry.childSessionKey)).toBe(false);
  expect(countActiveRunsForSession(parent)).toBe(0);
  subagentRuns.clear();
  expect(loadSubagentRegistryFromSqlite().get(entry.runId)).toMatchObject({
    childSessionKey: entry.childSessionKey,
    requesterSessionKey: parent,
    execution: entry.execution,
  });
});

it("makes an admitted child inactive when termination is recorded", async () => {
  const entry = await register("terminated-owner");
  const admission = prepareSystemAgentRunAdmission(
    getRuntimeConfig(),
    entry.runId,
    "main",
    "termination-owner-control",
  );
  await enqueueCommandInLane("test:liveness-termination", async () => {
    await admission.admit("embedded");
    try {
      expect(isSubagentSessionRunActive(entry.childSessionKey)).toBe(true);
      expect(
        await markSubagentRunTerminated({
          childSessionKey: entry.childSessionKey,
          reason: "manual kill",
        }),
      ).toBe(1);
      expect(isSubagentSessionRunActive(entry.childSessionKey)).toBe(false);
    } finally {
      admission.close();
    }
  });
});

it.each(["none", "running", "queued"] as const)(
  "publishes collector parent activity after runtime teardown with %s sibling work",
  async (siblingState) => {
    await writeSubagentSessionEntry({
      stateDir: fixture.stateDir,
      agentId: "main",
      sessionKey: parent,
      defaultSessionId: "parent-session",
      lifecycleRevision: "parent-revision",
    });
    let child = await register("terminal-owner", true);
    const runtimeRunId = "accepted-terminal-owner";
    const hold = (runId: string, sessionKey: string) =>
      claimAgentRunContext(
        runId,
        { sessionKey, agentId: "main", projectSessionActive: true },
        { trackOwner: true, ownsContext: true },
      );
    const claim = hold(runtimeRunId, child.childSessionKey);
    expect(claim).toBeDefined();
    let sibling: Awaited<ReturnType<typeof register>> | undefined;
    let siblingClaim: string | undefined;
    if (siblingState !== "none") {
      if (siblingState === "queued") {
        expect(
          reserveSwarmRun({
            groupId: "liveness-group",
            runId: "active-sibling",
            maxConcurrent: 1,
            activeRunIds: [child.runId],
          }),
        ).toBe(true);
      }
      sibling = await register("active-sibling", true);
      if (siblingState === "running") {
        siblingClaim = hold(sibling.runId, sibling.childSessionKey);
      }
    }
    const projection = await createSessionRowProjection({
      cfg: getRuntimeConfig(),
      modelCatalog: [],
    });
    const broadcastToConnIds = vi.fn<GatewayBroadcastToConnIdsFn>();
    const handler = createLifecycleEventBroadcastHandler({
      broadcastToConnIds,
      sessionEventSubscribers: { getAll: () => new Set(["observer"]) },
      getSessionRowProjection: () => projection,
    });
    const publications: Promise<void>[] = [];
    const stop = onSessionLifecycleEvent((event) => {
      if (event.sessionKey === parent) {
        publications.push(handler(event));
      }
    });
    const publishedActivity = async (expectedCount = 1) => {
      await Promise.all(publications.splice(0));
      const events = broadcastToConnIds.mock.calls.splice(0);
      expect(events).toHaveLength(expectedCount);
      if (expectedCount === 0) {
        return undefined;
      }
      const payload = events.at(-1)?.[1];
      expect(payload).toMatchObject({ sessionKey: parent, session: { key: parent } });
      return payload;
    };
    try {
      await projection.ensureMaterialized();
      for (let index = 0; index < 3; index += 1) {
        recordAgentRunModel(runtimeRunId, { provider: "example", model: `model-${index}` });
        registerAgentRunContext(runtimeRunId, {
          sessionId: `runtime-session-${index}`,
          projectSessionLifecycle: true,
        });
        const additionalClaim = hold(runtimeRunId, child.childSessionKey);
        releaseAgentRunContext(runtimeRunId, additionalClaim);
      }
      await publishedActivity(0);
      const runtimeKey = getSubagentRunRuntimeKey(child);
      expect(await startQueuedSubagentRun(child.runId, runtimeRunId)).toBe(true);
      expect(subagentRuns.has(child.runId)).toBe(false);
      child = subagentRuns.get(runtimeRunId)!;
      expect(getSubagentRunRuntimeKey(child)).toBe(runtimeKey);
      expect(await publishedActivity()).toMatchObject({
        reason: "swarm",
        hasActiveSubagentRun: true,
        session: { hasActiveSubagentRun: true },
      });
      await mutateSubagentRuns([child.runId], (rows) => ({
        value: undefined,
        postimages: new Map([
          [
            child.runId,
            {
              ...rows.get(child.runId)!,
              execution: { status: "terminal", endedAt: Date.now(), outcome: { status: "ok" } },
              collectorCompletion: { status: "done" },
            },
          ],
        ]),
      }));
      expect(await publishedActivity()).toMatchObject({
        hasActiveSubagentRun: true,
        session: { hasActiveSubagentRun: true },
      });
      clearAgentRunContext(child.runId);
      await publishedActivity(0);
      expect(getAgentRunContext(child.runId)).toBeDefined();
      expect(projection.snapshot({ key: parent, agentId: "main" }).row?.hasActiveSubagentRun).toBe(
        true,
      );
      releaseAgentRunContext(child.runId, claim);
      const released = await publishedActivity();
      for (const expected of [
        { hasActiveSubagentRun: true },
        { session: { hasActiveSubagentRun: true } },
      ]) {
        if (siblingState === "none") {
          expect(released).not.toMatchObject(expected);
        } else {
          expect(released).toMatchObject(expected);
        }
      }
      if (sibling) {
        if (siblingState === "queued") {
          const reservation = holdQueuedSwarmRun(sibling.runId);
          expect(reservation?.withdraw()).toBe(true);
          await reservation?.release();
        } else {
          releaseAgentRunContext(sibling.runId, siblingClaim);
        }
        await mutateSubagentRuns([sibling.runId], (rows) => ({
          value: undefined,
          postimages: new Map([
            [
              sibling.runId,
              {
                ...rows.get(sibling.runId)!,
                execution: { status: "terminal", endedAt: Date.now(), outcome: { status: "ok" } },
                collectorCompletion: { status: "done" },
              },
            ],
          ]),
        }));
        expect(await publishedActivity(siblingState === "running" ? 2 : 1)).not.toMatchObject({
          hasActiveSubagentRun: true,
        });
      }
      const followup = hold("manual-followup", child.childSessionKey);
      try {
        expect(await publishedActivity()).toMatchObject({ hasActiveSubagentRun: true });
      } finally {
        releaseAgentRunContext("manual-followup", followup);
      }
      expect(await publishedActivity()).not.toMatchObject({ hasActiveSubagentRun: true });
    } finally {
      stop();
      releaseAgentRunContext(runtimeRunId, claim);
      if (sibling) {
        releaseAgentRunContext(sibling.runId, siblingClaim);
      }
      await Promise.all(publications);
      projection.dispose();
    }
  },
);
