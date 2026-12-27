// oxfmt-ignore
import { useChatAbortRegistryFixture } from "./chat.abort-registry.test-support.js";
import { afterEach, expect, it, vi } from "vitest";
import { createEnteredGate } from "../../agents/entered-gate.test-support.js";
import { SubagentLifecycleController } from "../../agents/subagents/registry/subagent-registry-lifecycle.js";
import { subagentRuns } from "../../agents/subagents/registry/subagent-registry-memory.js";
import { subscribeSubagentRunChanges } from "../../agents/subagents/registry/subagent-registry-publication.js";
import { loadSubagentRegistryFromSqlite } from "../../agents/subagents/registry/subagent-registry-state.fixture.test-support.js";
import { writeSubagentSessionEntry } from "../../agents/subagents/registry/subagent-registry.persistence.test-support.js";
import { isSameSubagentRunOwner } from "../../agents/subagents/registry/subagent-run-generation.js";
import { releaseSwarmRun } from "../../agents/subagents/swarm/swarm-scheduler.js";
import { getRuntimeConfig } from "../../config/config.js";
import { loadExactSessionEntryReadOnly } from "../../config/sessions/session-accessor.js";
import { emitAgentEvent } from "../../infra/agent-events.js";
import { clearAgentRunContext, registerAgentRunContext } from "../../infra/agent-run-registry.js";
import { isPathInside } from "../../infra/path-guards.js";
import * as sessionLifecycle from "../../sessions/session-controller.lifecycle.js";
import { rpcSourceTesting } from "../../sessions/session-lifecycle-admission.test-support.js";
import { closeOpenClawAgentDatabaseByPath } from "../../state/openclaw-agent-db.js";
import { listOpenClawAgentDatabasesForTest } from "../../state/openclaw-agent-db.test-support.js";
import { handleChatAbortRequestWithLifecycle } from "./chat-abort-handler.js";
import {
  createActiveRun,
  createChatAbortContext,
  invokeChatAbortHandler,
} from "./chat.abort.test-helpers.js";
import { sessionMutationHandlers } from "./sessions-mutations.js";

const fixture = useChatAbortRegistryFixture();
const parentKey = "agent:main:main";

afterEach(() => {
  clearAgentRunContext("active");
  clearAgentRunContext("ended");
});

function abortParent() {
  const context = createChatAbortContext({
    getRuntimeConfig,
    getSessionEventSubscriberConnIds: () => new Set(),
  });
  const parent = createActiveRun(parentKey, { agentId: "main", owner: { connId: "owner" } });
  rpcSourceTesting.set("parent", parent);
  return {
    context,
    parent,
    pending: invokeChatAbortHandler({
      handler: handleChatAbortRequestWithLifecycle,
      context,
      request: { sessionKey: parentKey, runId: "parent" },
      client: { connId: "owner", connect: { scopes: ["operator.read", "operator.write"] } },
    }),
  };
}

it.each([false, true].flatMap((reset) => [true, false].map((completed) => ({ reset, completed }))))(
  "exact parent cancellation fences late descendants across an idle ancestor reset=$reset completed=$completed",
  async ({ reset, completed }) => {
    const activeKey = "agent:main:subagent:active";
    const endedKey = "agent:main:subagent:ended";
    const grandchildKey = "agent:main:subagent:grandchild";
    let storePath = "";
    for (const [runId, childSessionKey] of [
      ["active", activeKey],
      ["ended", endedKey],
    ] as const) {
      storePath = await fixture.seedRun({
        runId,
        childSessionKey,
        lifecycleRevision: "original",
      });
      registerAgentRunContext(runId, {
        sessionKey: childSessionKey,
        sessionId: `${runId}-session`,
      });
    }
    const ended = subagentRuns.get("ended")!;
    if (completed) {
      emitAgentEvent({
        runId: "ended",
        sessionKey: endedKey,
        stream: "lifecycle",
        data: { phase: "end", endedAt: Date.now() },
      });
      await fixture.settle();
      expect(subagentRuns.get("ended")?.execution.status).toBe("terminal");
      clearAgentRunContext("ended");
      await fixture.settle();
      expect(subagentRuns.get("ended")?.endedReason).toBe("subagent-complete");
    }
    expect(isSameSubagentRunOwner(subagentRuns.get("ended"), ended)).toBe(true);
    const gate = createEnteredGate();
    const endedMutationGate = createEnteredGate();
    const admission = await sessionLifecycle.beginSessionEffect({
      scope: storePath,
      identities: [activeKey, "active-session"],
      run: {
        runId: "active",
        sessionKey: activeKey,
        sessionId: "active-session",
        agentId: "main",
      },
      assertAllowed: () => {},
      onInterrupt: () => admission.release(),
    });
    const mutateSession = sessionLifecycle.runSessionMutation;
    let holdEndedMutation = !completed;
    const mutation = vi
      .spyOn(sessionLifecycle, "runSessionMutation")
      .mockImplementation(async (params) => {
        if (
          holdEndedMutation &&
          "scope" in params &&
          params.scope === storePath &&
          Array.from(params.identities).includes(endedKey)
        ) {
          holdEndedMutation = false;
          await endedMutationGate.hold();
        }
        return await mutateSession(params);
      });
    // oxlint-disable-next-line typescript/unbound-method -- Every call supplies the intercepted controller via .call.
    const acquireTerminal = SubagentLifecycleController.prototype.acquireTerminalCompletionLock;
    const terminal = vi
      .spyOn(SubagentLifecycleController.prototype, "acquireTerminalCompletionLock")
      .mockImplementation(async function (this: SubagentLifecycleController, runId) {
        const release = await acquireTerminal.call(this, runId);
        if (runId === "active") {
          await gate.hold();
        }
        return release;
      });
    const abort = abortParent();
    const dispatch = vi.fn(async () => {});
    const interrupted = vi.fn();
    let newAdmission: Awaited<ReturnType<typeof sessionLifecycle.beginSessionEffect>> | undefined;
    try {
      await Promise.race([
        gate.entered,
        abort.pending.then(() => {
          throw new Error("abort missed admission drain");
        }),
      ]);
      expect(abort.parent.input.abortSignal.aborted).toBe(true);
      expect(sessionLifecycle.isSessionControllerWorkActive(storePath, [activeKey])).toBe(false);
      if (!completed) {
        await endedMutationGate.entered;
      }
      if (reset) {
        const respond = vi.fn();
        await sessionMutationHandlers["sessions.reset"]!({
          params: { key: endedKey },
          context: abort.context as never,
          respond,
          client: { connect: { scopes: ["operator.admin"] } } as never,
          req: { type: "req", id: "reset", method: "sessions.reset" } as never,
          isWebchatConnect: () => false,
        });
        expect(respond).toHaveBeenCalledWith(
          true,
          expect.objectContaining({ ok: true }),
          undefined,
        );
      }
      const session = loadExactSessionEntryReadOnly({ storePath, sessionKey: endedKey })?.entry;
      expect(session?.sessionId).toBe("ended-session");
      expect(session?.lifecycleRevision === "original").toBe(!reset);
      expect(isSameSubagentRunOwner(subagentRuns.get("ended"), ended)).toBe(true);
      if (!completed) {
        newAdmission = await sessionLifecycle.beginSessionEffect({
          scope: storePath,
          identities: [endedKey, "ended-session"],
          assertAllowed: () => {},
          onInterrupt: () => {
            interrupted();
            newAdmission?.release();
          },
        });
      }
      const registering = fixture.seedRun({
        runId: "grandchild",
        childSessionKey: grandchildKey,
        requesterSessionKey: endedKey,
        requesterTurnRunId: "new-turn",
        completionRequesterSessionId: session?.sessionId,
        completionRequesterLifecycleRevision: session?.lifecycleRevision,
        task: "grandchild",
        queued: true,
      });
      if (reset) {
        await registering;
        fixture.queueRun({
          groupId: "late",
          runId: "grandchild",
          activeRunIds: ["capacity"],
          start: dispatch,
        });
      } else {
        await expect(registering).rejects.toThrow("its chat is being stopped");
      }
      gate.release();
      endedMutationGate.release();
      const respond = await abort.pending;
      expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ aborted: true }));
      expect(subagentRuns.get("active")?.endedReason).toBe("subagent-killed");
      expect(subagentRuns.get("grandchild")?.execution.status).toBe(reset ? "queued" : undefined);
      if (!completed) {
        expect(interrupted).toHaveBeenCalledTimes(reset ? 0 : 1);
        expect(subagentRuns.get("ended")?.execution.status).toBe(reset ? "running" : "terminal");
      }
      releaseSwarmRun("capacity");
      if (reset) {
        await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce());
      }
    } finally {
      newAdmission?.release();
      gate.release();
      endedMutationGate.release();
      admission.release();
      try {
        await abort.pending;
      } finally {
        terminal.mockRestore();
        mutation.mockRestore();
        releaseSwarmRun("capacity");
        releaseSwarmRun("grandchild");
      }
    }
  },
);

it.each(["child", "ancestor"])(
  "durable cancellation prevents queued dispatch when the %s identity owner closes",
  async (faultOwner) => {
    const childAgent = faultOwner === "ancestor" ? "worker" : "broken";
    const badKey = `agent:${childAgent}:subagent:bad`;
    const healthyKey = "agent:main:subagent:healthy";
    const ancestorKey = "agent:broken:subagent:ancestor";
    if (faultOwner === "ancestor") {
      await fixture.seedRun({
        runId: "ancestor",
        childSessionKey: ancestorKey,
        childAgentId: "broken",
        task: "ancestor",
        queued: true,
        lifecycleRevision: "original-ancestor",
      });
    }
    const storePath = await writeSubagentSessionEntry({
      stateDir: fixture.stateDir,
      agentId: childAgent,
      sessionKey: badKey,
      defaultSessionId: "bad-session",
      lifecycleRevision: "original-child",
    });
    for (const [runId, childSessionKey] of [
      ["bad", badKey],
      ["healthy", healthyKey],
    ] as const) {
      const childAgentId = runId === "bad" ? childAgent : "main";
      await fixture.seedRun({
        runId,
        childSessionKey,
        childAgentId,
        requesterSessionKey: faultOwner === "ancestor" && runId === "bad" ? ancestorKey : parentKey,
        requesterDisplayKey: parentKey,
        requesterAgentId: faultOwner === "ancestor" && runId === "bad" ? "broken" : "main",
        queued: true,
        lifecycleRevision: "original-child",
      });
    }
    const database = listOpenClawAgentDatabasesForTest().find(
      (item) => item.agentId === "broken" && isPathInside(fixture.stateDir, item.path),
    )!;
    expect(database).toBeDefined();
    let closed = false;
    let fault: unknown;
    const unsubscribe = subscribeSubagentRunChanges("persistence", () => {
      if (closed || !subagentRuns.get("bad")?.killIntent) {
        return;
      }
      try {
        expect(loadSubagentRegistryFromSqlite().get("bad")?.killIntent).toBeDefined();
        expect(closeOpenClawAgentDatabaseByPath(database.path)).toBe(true);
        closed = true;
      } catch (error) {
        fault = error;
      }
    });
    const badDispatch = vi.fn(async () => {});
    const healthyDispatch = vi.fn(async () => {});
    const survivorDispatch = vi.fn(async () => {});
    const capacityOwner = "read-failure-capacity";
    for (const [runId, start] of [
      ["bad", badDispatch],
      ["healthy", healthyDispatch],
      ["survivor", survivorDispatch],
    ] as const) {
      fixture.queueRun({
        groupId: "read-failure",
        runId,
        activeRunIds: [capacityOwner],
        start,
      });
    }
    try {
      const { parent, pending } = abortParent();
      const respond = await pending;
      expect(fault).toBeUndefined();
      expect(closed).toBe(true);
      expect(parent.input.abortSignal.aborted).toBe(true);
      expect(respond).toHaveBeenCalledWith(
        false,
        undefined,
        expect.objectContaining({
          code: "UNAVAILABLE",
          message: expect.stringContaining("descendant cancellation was incomplete"),
        }),
      );
      if (faultOwner === "ancestor") {
        expect(
          loadExactSessionEntryReadOnly({ storePath, sessionKey: badKey })?.entry.sessionId,
        ).toBe("bad-session");
      }
      const persisted = loadSubagentRegistryFromSqlite().get("bad");
      if (faultOwner === "ancestor") {
        expect(persisted).toMatchObject({
          execution: { status: "terminal" },
          endedReason: "subagent-killed",
          killReconciliation: { taskCancellationAccepted: true },
        });
      } else {
        expect(persisted?.killIntent).toMatchObject({ reason: "killed" });
      }
      expect(subagentRuns.get("healthy")?.endedReason).toBe("subagent-killed");
      expect(releaseSwarmRun(capacityOwner)).toBe(true);
      await vi.waitFor(() => expect(survivorDispatch).toHaveBeenCalledOnce());
      expect(healthyDispatch).not.toHaveBeenCalled();
      expect(
        badDispatch,
        "retained durable intent must withdraw its exact never-started reservation",
      ).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
      releaseSwarmRun(capacityOwner);
      releaseSwarmRun("bad");
      releaseSwarmRun("survivor");
    }
  },
);
