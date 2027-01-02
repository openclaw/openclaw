// oxfmt-ignore
import { useChatAbortRegistryFixture } from "./chat.abort-registry.test-support.js";
import { writeFile } from "node:fs/promises";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import { resolveActiveEmbeddedRunOwner } from "../../agents/embedded-agent-runner/runs.js";
import {
  clearTestEmbeddedRun as clearActiveEmbeddedRun,
  registerTestEmbeddedRun as setActiveEmbeddedRun,
  createEmbeddedRunHandle,
} from "../../agents/embedded-agent-runner/runs.test-support.js";
import { resolveAgentRunAbortLifecycleFields } from "../../agents/run-termination.js";
import { captureSubagentRetainedWork } from "../../agents/subagents/registry/subagent-registry-execution-cleanup.js";
import { subagentRuns } from "../../agents/subagents/registry/subagent-registry-memory.js";
import { mutateSubagentRuns } from "../../agents/subagents/registry/subagent-registry-persistence.js";
import { subscribeSubagentRunChanges } from "../../agents/subagents/registry/subagent-registry-publication.js";
import * as subagentRegistry from "../../agents/subagents/registry/subagent-registry.js";
import {
  retireSubagentObligations,
  markSubagentRunTerminated,
  registerSubagentRun,
} from "../../agents/subagents/registry/subagent-registry.js";
import { writeSubagentSessionEntry } from "../../agents/subagents/registry/subagent-registry.persistence.test-support.js";
import { getSubagentRunByChildSessionKey } from "../../agents/subagents/registry/subagent-registry.test-helpers.js";
import { enqueueFollowupRun, getFollowupQueueDepth } from "../../auto-reply/reply/queue.js";
import { createQueueTestRun } from "../../auto-reply/reply/queue.test-helpers.js";
import { clearSessionQueues } from "../../auto-reply/reply/queue/cleanup.js";
import {
  loadExactSessionEntryReadOnly,
  loadSessionEntry,
  replaceSessionEntrySync,
} from "../../config/sessions/session-accessor.js";
import { resolvePhysicalSessionStorePath } from "../../config/sessions/session-store-path.js";
import { emitAgentEvent, getAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import { clearAgentRunContext, registerAgentRunContext } from "../../infra/agent-run-registry.js";
import { createExecRequestOwner, withExecRequestOwners } from "../../infra/exec-request-context.js";
import { isPathInside } from "../../infra/path-guards.js";
import * as systemEvents from "../../infra/system-events.js";
import { beginSessionEffect } from "../../sessions/session-controller.lifecycle.js";
import {
  listRpcSourceEntries,
  registerRpcSource,
} from "../../sessions/session-controller.rpc-sources.js";
import {
  registerWaitingRestartTurn,
  type WaitingRestartTurn,
} from "../../sessions/session-restart-waiting-turns.js";
import { closeOpenClawAgentDatabaseByPathAsync } from "../../state/openclaw-agent-db.js";
import { listOpenClawAgentDatabasesForTest } from "../../state/openclaw-agent-db.test-support.js";
import { createChatAbortOps } from "../chat-abort-ops.js";
import { createGatewayRequestContext } from "../server-request-context.js";
import { makeContextParams } from "../server-request-context.test-support.js";
import { persistGatewaySessionLifecycleEvent } from "../session-lifecycle-state.js";
import { handleChatAbortRequest } from "./chat-abort-handler.js";
import { abortChatRunsForSessionKeyWithPartials } from "./chat-abort-runtime.js";
import { createActiveRun } from "./chat.abort.test-helpers.js";
import {
  abortContext,
  expectAbortFailure,
  expectCancelledSession,
  expectStopResult,
  registerYieldedChild,
  seedYieldedSession,
  stopSession,
} from "./sessions.abort-lifecycle.test-support.js";
import type { RespondFn } from "./types.js";

const fixture = useChatAbortRegistryFixture();
const parentKey = "agent:main:dashboard:yielded-parent";
const parentId = "yielded-parent-session";
const parentRunId = "yielded-parent-run";
const childKey = "agent:main:subagent:yielded-child";
const childId = "yielded-child-session";
const childRunId = "yielded-child-run";
const target = { agentId: "main", sessionKey: parentKey };

function observeChildPublications() {
  const entries = [subagentRuns.get(childRunId)];
  const stop = subscribeSubagentRunChanges("persistence", ({ runIds }) => {
    if (!runIds || runIds.includes(childRunId)) {
      entries.push(subagentRuns.get(childRunId));
    }
  });
  return { entries, stop };
}

async function seedYieldedParent() {
  await writeSubagentSessionEntry({
    stateDir: fixture.stateDir,
    agentId: "main",
    sessionKey: childKey,
    defaultSessionId: childId,
    lifecycleRevision: "original-incarnation",
  });
  const startedAt = await seedYieldedSession(fixture.stateDir, parentKey, parentId, parentRunId);
  await registerYieldedChild({
    parentKey,
    parentRunId,
    childKey,
    childRunId,
    startedAt,
    sessionEntry: loadSessionEntry({ agentId: "main", sessionKey: childKey }),
  });
}

it.each([
  "unchanged",
  "new turn",
  "reset incarnation",
  "partial cancellation",
  "metadata publication",
] as const)("session Stop preserves the %s parent at its acknowledgment boundary", async (race) => {
  await seedYieldedParent();
  if (race === "partial cancellation") {
    const brokenKey = "agent:broken:subagent:uncancellable";
    const brokenStore = await writeSubagentSessionEntry({
      stateDir: fixture.stateDir,
      agentId: "broken",
      sessionKey: brokenKey,
      defaultSessionId: "broken-child-session",
      lifecycleRevision: "broken-child-revision",
    });
    await registerSubagentRun({
      runId: "broken-child-run",
      childSessionKey: brokenKey,
      childAgentId: "broken",
      sessionEntry: loadSessionEntry({ agentId: "broken", sessionKey: brokenKey }),
      requesterSessionKey: parentKey,
      requesterAgentId: "main",
      requesterDisplayKey: parentKey,
      task: "Unreachable sibling",
      cleanup: "keep",
      expectsCompletionMessage: false,
    });
    const database = expectDefined(
      listOpenClawAgentDatabasesForTest().find(
        (item) => item.agentId === "broken" && isPathInside(fixture.stateDir, item.path),
      ),
      "sibling database",
    );
    expect(await closeOpenClawAgentDatabaseByPathAsync(database.path, "broken")).toBe(true);
    await writeFile(database.path, "not a SQLite database");
    expect(() =>
      loadExactSessionEntryReadOnly({ storePath: brokenStore, sessionKey: brokenKey }),
    ).toThrow();
  }
  const context = abortContext();
  expect(listRpcSourceEntries()).toHaveLength(0);
  expect(resolveActiveEmbeddedRunOwner(parentId)).toBeUndefined();
  const captured = expectDefined(loadSessionEntry(target), "seeded parent");
  const replacement = { ...captured, lifecycleRevision: "new-incarnation" };
  let replacementPersistence: Promise<void> | undefined;
  const childAbort = vi.fn(() => {
    if (race === "new turn") {
      replacementPersistence = persistGatewaySessionLifecycleEvent({
        ...target,
        event: {
          runId: "new-parent-run",
          sessionId: parentId,
          lifecycleGeneration: getAgentEventLifecycleGeneration(),
          ts: Date.now(),
          data: { phase: "start", startedAt: Date.now() },
        },
      });
    } else if (race === "reset incarnation") {
      replaceSessionEntrySync(target, replacement);
    }
    emitAgentEvent({
      runId: childRunId,
      sessionKey: childKey,
      sessionId: childId,
      stream: "lifecycle",
      data: { phase: "end", ...resolveAgentRunAbortLifecycleFields(AbortSignal.abort()) },
    });
    clearActiveEmbeddedRun(childId, child, childKey);
  });
  const child = createEmbeddedRunHandle({ runId: childRunId, abort: childAbort });
  setActiveEmbeddedRun(childId, child, childKey);
  const acknowledgment: { entry: ReturnType<typeof loadSessionEntry> } = { entry: undefined };
  const respond = vi.fn<RespondFn>(() => {
    acknowledgment.entry = loadSessionEntry(target);
  });
  const publications = observeChildPublications();
  const retireObligations = subagentRegistry.retireSubagentObligations;
  let metadataPublished = false;
  const retirement =
    race === "metadata publication"
      ? vi
          .spyOn(subagentRegistry, "retireSubagentObligations")
          .mockImplementation(async (...args) => {
            if (args[0].runId === childRunId && !metadataPublished) {
              metadataPublished = true;
              await mutateSubagentRuns([childRunId], (rows) => {
                const current = expectDefined(rows.get(childRunId), "retiring child");
                return {
                  value: undefined,
                  postimages: new Map([
                    [childRunId, { ...current, label: "Updated during cancellation" }],
                  ]),
                };
              });
            }
            return await retireObligations(...args);
          })
      : undefined;
  try {
    await stopSession(parentKey, respond, context, { clearQueued: true });
    if (race === "metadata publication") {
      expect(metadataPublished).toBe(true);
    }
    if (race === "partial cancellation") {
      expectAbortFailure(
        respond,
        expect.stringContaining("descendant cancellation was incomplete"),
      );
    } else {
      expectStopResult(respond);
    }
    expect(childAbort).toHaveBeenCalledOnce();
    if (race === "new turn") {
      await replacementPersistence;
      expect(acknowledgment.entry).toMatchObject({
        lifecycleRunId: "new-parent-run",
        abortedLastRun: false,
      });
      expect(acknowledgment.entry?.status).toBeUndefined();
      expect(acknowledgment.entry?.lastRunId).toBeUndefined();
      return;
    }
    if (race === "reset incarnation") {
      expect(acknowledgment.entry).toEqual(replacement);
      return;
    }
    expectCancelledSession(acknowledgment.entry, parentRunId);
    await fixture.settle();
    expect(
      publications.entries.some(
        (entry) => entry?.killReconciliation?.suppressTaskDelivery === true,
      ),
    ).toBe(true);
    expect(await getSubagentRunByChildSessionKey(childKey)).toBeNull();
    expect(loadSessionEntry(target)).toMatchObject({
      status: "killed",
      abortedLastRun: true,
    });
  } finally {
    retirement?.mockRestore();
    publications.stop();
    await replacementPersistence;
    clearActiveEmbeddedRun(childId, child, childKey);
  }
});

it("leaves an ownerless session without yielded work unchanged", async () => {
  await writeSubagentSessionEntry({
    stateDir: fixture.stateDir,
    ...target,
    defaultSessionId: parentId,
  });
  const before = loadSessionEntry(target);
  const respond = vi.fn();
  await stopSession(parentKey, respond, abortContext(), { clearQueued: true });
  expectStopResult(respond, "no-active-run");
  expect(loadSessionEntry(target)).toEqual(before);
});

async function seedDormantChild() {
  await seedYieldedParent();
  emitAgentEvent({
    runId: childRunId,
    stream: "lifecycle",
    data: { phase: "end", yielded: true, endedAt: Date.now() },
  });
  await vi.waitFor(() =>
    expect(subagentRuns.get(childRunId)).toMatchObject({
      pauseReason: "sessions_yield",
      execution: { status: "terminal" },
    }),
  );
}

const stopAdmin = {
  connId: "operator",
  connect: { scopes: ["operator.admin", "operator.read", "operator.write"] },
};

function registerDormantRestart(runId: string) {
  const stop = vi.fn<WaitingRestartTurn["stop"]>().mockResolvedValue(undefined);
  const unregister = registerWaitingRestartTurn(
    {
      agentId: "main",
      storePath: resolvePhysicalSessionStorePath({ agentId: "main", sessionKey: childKey }),
      sessionKey: childKey,
      sessionId: childId,
      runId,
      stop,
    },
    undefined,
  );
  return { stop, unregister };
}

it.each([false, true])(
  "preserves the queue on a run-specific dormant Stop (pause requested: %s)",
  async (pause) => {
    await seedDormantChild();
    const { stop, unregister } = registerDormantRestart(childRunId);
    const respond = vi.fn();
    try {
      await stopSession(
        childKey,
        respond,
        abortContext(),
        pause ? { runId: childRunId, pauseQueued: true } : { runId: childRunId },
        stopAdmin,
      );
      await fixture.settle();
      expect(respond.mock.calls[0]?.[1]).toMatchObject({ ok: true, status: "aborted" });
      expect(stop).toHaveBeenCalledExactlyOnceWith({ runId: childRunId });
      if (pause) {
        expect(respond.mock.calls[0]?.[1]).toMatchObject({ queuePaused: false });
      }
      const session = loadSessionEntry({ agentId: "main", sessionKey: childKey });
      expect(session).toBeDefined();
      expect(session?.queuePausedAt).toBeUndefined();
      expect(Object.keys(session?.queuePausedFor ?? {})).toEqual([]);
    } finally {
      unregister();
    }
  },
);

it("refuses a run-specific dormant Stop while a different run is waiting for restart", async () => {
  await seedDormantChild();
  const context = abortContext();
  const { stop, unregister } = registerDormantRestart("other-waiting-run");
  const respond = vi.fn();
  try {
    await stopSession(childKey, respond, context, { runId: childRunId }, stopAdmin);
    await fixture.settle();
    expectAbortFailure(respond, expect.stringContaining("Other work is active"));
    expect(stop).not.toHaveBeenCalled();
    expect(subagentRuns.get(childRunId)?.pauseReason).toBe("sessions_yield");
  } finally {
    unregister();
  }
});

it("drains the dormant restart turn on archive without clearing a different run", async () => {
  await seedDormantChild();
  const context = createGatewayRequestContext(makeContextParams());
  const matching = registerDormantRestart(childRunId);
  const other = registerDormantRestart("other-waiting-run");
  try {
    const result = await abortChatRunsForSessionKeyWithPartials({
      context,
      ops: createChatAbortOps(context),
      sessionKey: childKey,
      sessionId: childId,
      agentId: "main",
      diagnosticReason: "archive",
      stopSource: "mutation",
      stopReason: "archive",
      requester: { isAdmin: true },
      cascadeDescendants: true,
      includeProtectedRuns: true,
    });
    await fixture.settle();
    expect(result.aborted).toBe(true);
    expect(matching.stop).toHaveBeenCalledExactlyOnceWith({ runId: undefined });
    expect(other.stop).not.toHaveBeenCalled();
  } finally {
    other.unregister();
    matching.unregister();
  }
});

it.each([
  ["preserve", {}, false],
  ["pause", { pauseQueued: true }, false],
  ["clear", { clearQueued: true }, true],
] as const)("Stop on a dormant child should %s its queued inputs", async (mode, params, clear) => {
  await seedDormantChild();
  const context = abortContext();
  const queued = createActiveRun(childKey, {
    runId: "queued-after-yield",
    queued: true,
    agentId: "main",
    sessionId: childId,
    owner: { connId: "operator" },
  });
  registerRpcSource("queued-after-yield", queued);
  const { stop, unregister } = registerDormantRestart(childRunId);
  const respond = vi.fn();
  try {
    await stopSession(childKey, respond, context, params, stopAdmin);
    await fixture.settle();
    expect(respond.mock.calls[0]?.[0]).toBe(true);
    expect(respond.mock.calls[0]?.[1]).toMatchObject({ ok: true, status: "aborted" });
    expect(stop).toHaveBeenCalledExactlyOnceWith(
      clear ? { clearQueued: true, assertCurrent: expect.any(Function) } : { runId: undefined },
    );
    expect(queued.input.abortSignal.aborted).toBe(clear);
    expect(Boolean(queued.input.paused)).toBe(mode === "pause");
    if (mode === "pause") {
      expect(respond.mock.calls[0]?.[1]).toMatchObject({ queuePaused: true });
      expect(loadSessionEntry({ agentId: "main", sessionKey: childKey })?.queuePausedAt).toEqual(
        expect.any(Number),
      );
    }
  } finally {
    unregister();
  }
});

it("Stop on an idle parent stops a child paused on sessions_yield", async () => {
  await seedDormantChild();
  const publications = observeChildPublications();
  const respond = vi.fn();
  try {
    await stopSession(parentKey, respond, abortContext());
    await fixture.settle();
  } finally {
    publications.stop();
  }
  expectStopResult(respond);
  const stopped = publications.entries.findLast((entry) => entry !== undefined);
  expect(stopped).toMatchObject({
    endedReason: "subagent-killed",
    execution: { outcome: { status: "error", error: "killed" } },
  });
  expect(stopped?.pauseReason).toBeUndefined();
});

it.each([
  ["yielded parent", parentKey],
  ["dormant child", childKey],
] as const)(
  "a run-less chat.abort on the %s stops no turn and leaves the paused child whole",
  async (_target, sessionKey) => {
    await seedDormantChild();
    const before = structuredClone(subagentRuns.get(childRunId));
    const respond = vi.fn();
    await handleChatAbortRequest({
      req: { type: "req", id: "esc", method: "chat.abort" },
      params: { sessionKey },
      respond,
      context: abortContext() as never,
      client: {
        connId: "operator",
        connect: { scopes: ["operator.read", "operator.write"] },
      } as never,
      isWebchatConnect: () => false,
    });
    expect(respond.mock.calls[0]?.slice(0, 2)).toEqual([
      true,
      { ok: true, aborted: false, runIds: [] },
    ]);
    expect(subagentRuns.get(childRunId)).toEqual(before);
  },
);

it.each([false, true])(
  "cancels a yielded parent only when queue clearing retires a child wake (pending=%s)",
  async (pendingWake) => {
    await seedYieldedParent();
    expect(await markSubagentRunTerminated({ runId: childRunId, reason: "killed" })).toBe(1);
    const completedChild = expectDefined(
      await getSubagentRunByChildSessionKey(childKey),
      "completed child",
    );
    expect(completedChild.requesterSettleWake).toBeDefined();
    const childOutcome = structuredClone(completedChild.execution.outcome);
    const publications = observeChildPublications();
    const firstPublication = publications.entries.length;
    let followup: ReturnType<typeof createQueueTestRun> | undefined;
    try {
      if (!pendingWake) {
        await retireSubagentObligations(completedChild, () => {}, { requesterNotified: true });
        expect(
          (await getSubagentRunByChildSessionKey(childKey))?.requesterSettleWake,
        ).toBeUndefined();
      }
      const before = loadSessionEntry(target);
      followup = createQueueTestRun({ prompt: "Queued follow-up" });
      followup.run = {
        ...followup.run,
        agentId: "main",
        sessionId: parentId,
        sessionKey: parentKey,
      };
      expect(
        enqueueFollowupRun(parentKey, followup, { mode: "followup" }, "none", undefined, false),
      ).toBe(true);
      expect(getFollowupQueueDepth(parentKey)).toBe(1);
      const respond = vi.fn();
      await stopSession(parentKey, respond, abortContext(), { clearQueued: true });
      expectStopResult(respond);
      expect(getFollowupQueueDepth(parentKey)).toBe(0);
      await fixture.settle();
      if (pendingWake) {
        expectCancelledSession(loadSessionEntry(target), parentRunId);
      } else {
        expect(loadSessionEntry(target)).toEqual(before);
      }
      const terminalPublications = publications.entries
        .slice(firstPublication)
        .filter((entry) => entry !== undefined);
      expect(terminalPublications.length).toBeGreaterThan(0);
      for (const entry of terminalPublications) {
        expect(entry.execution.status).toBe("terminal");
        expect(entry.execution.outcome).toEqual(childOutcome);
      }
      const retiredChild = await getSubagentRunByChildSessionKey(childKey);
      expect(retiredChild?.requesterSettleWake).toBeUndefined();
      expect(retiredChild).toBeNull();
    } finally {
      publications.stop();
      clearSessionQueues([parentKey, parentId], "reset", followup?.controllerInput?.target);
      if (followup?.controllerInput) {
        await followup.controllerInput.settlement.promise;
      }
      expect(getFollowupQueueDepth(parentKey)).toBe(0);
      expect(getFollowupQueueDepth(parentId)).toBe(0);
    }
  },
);

async function seedFinishedChild(runId: string, childSessionKey: string, childAgentId = "main") {
  const storePath = await fixture.seedRun({
    runId,
    childSessionKey,
    childAgentId,
    requesterSessionKey: parentKey,
    lifecycleRevision: "original",
  });
  emitAgentEvent({
    runId,
    sessionKey: childSessionKey,
    stream: "lifecycle",
    data: { phase: "end", endedAt: Date.now() },
  });
  await fixture.settle();
  const finished = expectDefined(subagentRuns.get(runId), "finished child");
  expect(finished.endedReason).toBe("subagent-complete");
  return { storePath, finished };
}

it.each(["replaced", "unreadable"] as const)(
  "session Stop leaves finished history alone when its child session is %s",
  async (storage) => {
    const agentId = storage === "unreadable" ? "deleted" : "main";
    const historyKey = `agent:${agentId}:subagent:finished-history`;
    await fixture.writeSession(parentKey, parentId);
    const { finished } = await seedFinishedChild("finished-history", historyKey, agentId);
    await fixture.seedRun({
      runId: "live-sibling",
      childSessionKey: "agent:main:subagent:live-sibling",
      requesterSessionKey: parentKey,
      queued: true,
    });
    if (storage === "replaced") {
      await writeSubagentSessionEntry({
        stateDir: fixture.stateDir,
        agentId,
        sessionKey: historyKey,
        defaultSessionId: "replacement-session",
        lifecycleRevision: "replacement",
      });
    } else {
      const database = expectDefined(
        listOpenClawAgentDatabasesForTest().find(
          (item) => item.agentId === agentId && isPathInside(fixture.stateDir, item.path),
        ),
        "deleted agent database",
      );
      expect(await closeOpenClawAgentDatabaseByPathAsync(database.path, agentId)).toBe(true);
      await writeFile(database.path, "not a SQLite database");
    }
    const respond = vi.fn();
    await stopSession(parentKey, respond);
    expectStopResult(respond);
    expect(subagentRuns.get("live-sibling")?.endedReason).toBe("subagent-killed");
    expect(subagentRuns.get("finished-history")).toEqual(finished);
  },
);

it("session Stop finds routed commands without scanning all queues for each finished child", async () => {
  await fixture.writeSession(parentKey, parentId);
  const { finished } = await seedFinishedChild(childRunId, childKey);
  const historySize = 24;
  for (let i = 0; i < historySize; i++) {
    const runId = `history-${i}`;
    subagentRuns.set(runId, {
      ...finished,
      runId,
      childSessionKey: `agent:main:subagent:${runId}`,
      childSessionIdentity: { sessionId: `${runId}-session`, lifecycleRevision: "original" },
    });
  }
  const sessionKey = "agent:main:other";
  const command = createExecRequestOwner({
    runId: childRunId,
    sessionKey: childKey,
    sessionId: finished.childSessionIdentity?.sessionId,
    agentId: "main",
  });
  const other = createExecRequestOwner({ runId: "other", sessionKey, agentId: "main" });
  const scans = vi.spyOn(systemEvents, "peekExecRequestSystemEventEntries");
  try {
    systemEvents.enqueueSystemEvent("routed", withExecRequestOwners({ sessionKey }, [command]));
    systemEvents.enqueueSystemEvent("unrelated", withExecRequestOwners({ sessionKey }, [other]));
    const hasWork = captureSubagentRetainedWork();
    expect(hasWork(finished)).toBe(true);
    expect(scans).toHaveBeenCalledTimes(1);
    expect(hasWork({ ...finished, childSessionKey: sessionKey })).toBe(false);
    scans.mockClear();
    const respond = vi.fn();
    await stopSession(parentKey, respond, abortContext(), { clearQueued: true });
    expect(command.signal.aborted).toBe(true);
    expect(systemEvents.peekSystemEvents(sessionKey)).toEqual(["unrelated"]);
    expectStopResult(respond, "no-active-run");
    expect(scans.mock.calls.length).toBeLessThan(historySize);
  } finally {
    scans.mockRestore();
    systemEvents.drainSystemEvents(sessionKey);
  }
});

it("session Stop refuses work spawned beneath finished history during a sibling drain", async () => {
  const finishedKey = "agent:main:subagent:finished";
  const drainingKey = "agent:main:subagent:draining";
  await fixture.writeSession(parentKey, parentId);
  await fixture.seedRun({
    runId: "draining",
    childSessionKey: drainingKey,
    requesterSessionKey: parentKey,
    lifecycleRevision: "original",
  });
  registerAgentRunContext("draining", { sessionKey: drainingKey, sessionId: "draining-session" });
  const { storePath } = await seedFinishedChild("finished", finishedKey);
  const entered = createDeferred();
  const draining = await beginSessionEffect({
    scope: storePath,
    identities: [drainingKey, "draining-session"],
    assertAllowed: () => {},
    onInterrupt: () => entered.resolve(),
  });
  const respond = vi.fn();
  try {
    const stopping = Promise.resolve(stopSession(parentKey, respond));
    await awaitGateBeforeSettlement(entered.promise, stopping, "Stop skipped the sibling drain");
    await expect(
      fixture.seedRun({
        runId: "late",
        childSessionKey: "agent:main:subagent:late",
        requesterSessionKey: finishedKey,
        requesterTurnRunId: "fresh-turn",
        completionRequesterSessionId: "finished-session",
        completionRequesterLifecycleRevision: "original",
        queued: true,
      }),
    ).rejects.toThrow("its chat is being stopped");
    draining.release();
    await stopping;
    expectStopResult(respond);
    expect(subagentRuns.has("late")).toBe(false);
    expect(subagentRuns.get("finished")?.endedReason).toBe("subagent-complete");
  } finally {
    draining.release();
    clearAgentRunContext("draining");
  }
});
