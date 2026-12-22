import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import "./subagent-registry.mocks.shared.js";
import "./subagent-registry.persistence.mocks.test-support.js";

// oxfmt-ignore
import { announceSpy, createSubagentPersistenceRuntime, useSubagentPersistenceFixture } from "./subagent-registry.persistence-fixture.test-support.js";
import { getRuntimeConfig, setRuntimeConfigSnapshot } from "../../../config/config.js";
import { patchSessionEntryCore } from "../../../config/sessions/session-accessor.js";
import { captureSessionEntryCurrentCheckAsyncInternal } from "../../../config/sessions/session-entry-current-check.js";
import { callGateway } from "../../../gateway/call.js";
import { createContext as createGatewayContext } from "../../../gateway/server-plugin-in-process-dispatch.test-support.js";
import { runSessionMutation } from "../../../sessions/session-controller.lifecycle.js";
import { closeOpenClawStateDatabaseAsync } from "../../../state/openclaw-state-db.js";
import { createAgentsWaitTool } from "../../tools/agents-wait-tool.js";
import { persistSubagentSessionTiming } from "./subagent-registry-helpers.js";
import {
  loadSubagentRegistryFromSqlite,
  saveSubagentRegistryToSqlite,
} from "./subagent-registry-state.fixture.test-support.js";
import type { SubagentRunFixture } from "./subagent-registry.persistence.test-support.js";
import {
  createCanonicalSubagentRunFixture,
  readSubagentSessionStore,
  removeSubagentSessionEntry,
  writeSubagentSessionEntry,
} from "./subagent-registry.persistence.test-support.js";
import {
  activateSubagentRegistry,
  addSubagentRunForTests,
  initSubagentRegistry,
  listSubagentRunsForRequester,
  resetSubagentRegistryForTests,
  resumeSubagentRun,
} from "./subagent-registry.test-helpers.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

function makeRun(runId: string, overrides: Partial<SubagentRunFixture>): SubagentRunRecord {
  return createCanonicalSubagentRunFixture({
    runId,
    childSessionKey: `agent:main:subagent:${runId}`,
    requesterSessionKey: "agent:main:main",
    requesterDisplayKey: "main",
    task: runId,
    cleanup: "keep",
    createdAt: 1,
    ...overrides,
  });
}

describe("subagent registry persistence", () => {
  const fixture = useSubagentPersistenceFixture();
  beforeEach(() => fixture.allocateStateDir());

  const agentIdFor = (key: string) =>
    (key.match(/^agent:([^:]+):/i)?.[1] ?? "main").trim().toLowerCase() || "main";
  const writeChildSessionEntry = async (params: {
    sessionKey: string;
    sessionId?: string;
    updatedAt?: number;
    abortedLastRun?: boolean;
  }) => {
    const agentId = agentIdFor(params.sessionKey);
    return writeSubagentSessionEntry({
      stateDir: fixture.stateDir,
      agentId,
      ...params,
      defaultSessionId: `sess-${agentId}-${Date.now()}`,
    });
  };

  const removeChildSessionEntry = (sessionKey: string) =>
    removeSubagentSessionEntry({
      stateDir: fixture.stateDir,
      agentId: agentIdFor(sessionKey),
      sessionKey,
    });

  const readPersistedRun = (runId: string) => loadSubagentRegistryFromSqlite().get(runId);

  const flushQueuedRegistryWork = async () => {
    await Promise.resolve();
    await Promise.resolve();
  };

  const timingFixture = async (
    name: string,
    updatedAt: number,
    overrides: Partial<SubagentRunFixture>,
  ) => {
    const childSessionKey = `agent:main:subagent:${name}`;
    const session = { sessionId: `sess-${name}`, updatedAt };
    const storePath = await writeChildSessionEntry({ sessionKey: childSessionKey, ...session });
    return {
      key: childSessionKey,
      session,
      storePath,
      run: makeRun(`run-${name}`, { childSessionKey, ...overrides }),
    };
  };
  it.each([false, true])(
    "preserves session state when timing commit is denied (current=%s)",
    async (isCurrent) => {
      const startedAt = Date.now();
      const { run, storePath, key } = await timingFixture("stale-timing", startedAt - 1, {
        createdAt: startedAt,
        startedAt,
        endedAt: startedAt + 500,
        outcome: { status: "ok" },
      });
      const write = persistSubagentSessionTiming(run, {
        isCurrentGeneration: () => isCurrent,
        assertCommitAllowed: () => {
          throw new Error("timing commit denied");
        },
      });
      if (isCurrent) {
        await expect(write).rejects.toThrow("timing commit denied");
      } else {
        await expect(write).resolves.toBeUndefined();
      }

      const persisted = (await readSubagentSessionStore(storePath))[key];
      expect(persisted).toMatchObject({
        sessionId: "sess-stale-timing",
        updatedAt: startedAt - 1,
      });
      expect(persisted?.startedAt).toBeUndefined();
      expect(persisted?.endedAt).toBeUndefined();
      expect(persisted?.status).toBeUndefined();
    },
  );

  it("retires stale timing and commits the successor timing exactly once", async () => {
    const { key, storePath } = await timingFixture("timing-handoff", 999, {});
    const oldRun = makeRun("run-timing-handoff-old", {
      childSessionKey: key,
      startedAt: 1_000,
      endedAt: 1_500,
      outcome: { status: "error", error: "old owner" },
    });
    const successorRun = makeRun("run-timing-handoff-new", {
      childSessionKey: key,
      startedAt: 2_000,
      endedAt: 2_500,
      outcome: { status: "ok" },
    });
    const entered = createDeferred();
    const released = createDeferred();
    const blocker = patchSessionEntryCore(
      { storePath, sessionKey: key },
      async () => {
        entered.resolve();
        await released.promise;
        return null;
      },
      { skipMaintenance: true },
    );
    let owner: "old" | "new" = "old";
    let oldWrite: Promise<void> | undefined;
    let successorWrite: Promise<void> | undefined;
    try {
      await entered.promise;
      oldWrite = persistSubagentSessionTiming(oldRun, {
        isCurrentGeneration: () => owner === "old",
      });
      owner = "new";
      successorWrite = persistSubagentSessionTiming(successorRun, {
        isCurrentGeneration: () => owner === "new",
      });
    } finally {
      released.resolve();
      await blocker;
      await oldWrite;
      await successorWrite;
    }

    expect((await readSubagentSessionStore(storePath))[key]).toMatchObject({
      sessionId: "sess-timing-handoff",
      updatedAt: 999,
      startedAt: 2_000,
      endedAt: 2_500,
      runtimeMs: 500,
      status: "done",
    });
  });

  it.each(["reset", "delete"] as const)(
    "preserves the retained session row when late timing settles during %s",
    async (kind) => {
      const { key, session, storePath, run } = await timingFixture("mutation-timing", 999, {
        startedAt: 1_000,
        endedAt: 1_500,
        outcome: { status: "ok" },
      });
      const retained = (await readSubagentSessionStore(storePath))[key];
      const current = await captureSessionEntryCurrentCheckAsyncInternal({
        agentId: "main",
        storePath,
        sessionKey: key,
      });
      if (!current.entryCurrent || current.entryCurrent.source.path === storePath) {
        current.release();
        throw new Error("Expected native currency distinct from the logical controller scope");
      }
      const entered = createDeferred();
      const released = createDeferred();
      const blocker = patchSessionEntryCore(
        { storePath, sessionKey: key },
        async () => {
          entered.resolve();
          await released.promise;
          return null;
        },
        { skipMaintenance: true },
      );
      let timing: Promise<void> | undefined;
      try {
        await entered.promise;
        timing = persistSubagentSessionTiming(run, { sessionEntryCurrent: current.entryCurrent });
        await runSessionMutation({
          scope: storePath,
          identities: [key, session.sessionId],
          kind,
          run: async () => {
            released.resolve();
            await blocker;
            await timing;
            expect((await readSubagentSessionStore(storePath))[key]).toEqual(retained);
          },
        });
      } finally {
        released.resolve();
        try {
          await blocker;
          await timing;
        } finally {
          current.release();
        }
      }
    },
  );

  it.each([false, true])(
    "persists terminal timing inside ordinary kill ownership (queued=%s)",
    async (queued) => {
      const { key, session, storePath, run } = await timingFixture("kill-timing", 999, {
        collect: queued,
        startedAt: queued ? undefined : 1_000,
        endedAt: 1_500,
        endedReason: "subagent-killed",
        killReconciliation: { killedAt: 1_500 },
      });

      await runSessionMutation({
        scope: storePath,
        identities: [key, session.sessionId],
        diagnosticLabel: "subagent-kill",
        run: () =>
          persistSubagentSessionTiming(run, {
            session: { storePath, entry: session, assertCurrent() {} },
            ...(queued
              ? { settledQueuedCancellation: { storePath, sessionId: session.sessionId } }
              : {}),
          }),
      });

      const persisted = (await readSubagentSessionStore(storePath))[key];
      expect(persisted).toMatchObject({
        sessionId: session.sessionId,
        updatedAt: 999,
        status: "killed",
        endedAt: 1_500,
      });
      expect(persisted?.startedAt).toBe(queued ? undefined : 1_000);
      expect(persisted?.runtimeMs).toBe(queued ? undefined : 500);
      if (queued) {
        expect(persisted?.lastRunId).toBe("run-kill-timing");
      }
    },
  );

  it("restores waitable collector results and sweeps overdue sessions on startup", async () => {
    setRuntimeConfigSnapshot({
      agents: {
        defaults: { subagents: { archiveAfterMinutes: 1 } },
        entries: { main: {}, worker: {} },
      },
    });
    const completedAt = Date.now();
    const run = makeRun("run-swarm-restart", {
      childSessionKey: "agent:worker:subagent:swarm-restart",
      childAgentId: "worker",
      childSessionIdentity: {
        sessionId: "session-swarm-restart",
        lifecycleRevision: "revision-swarm-restart",
      },
      requesterAgentId: "main",
      requesterTurnRunId: "parent-swarm-restart",
      expectsCompletionMessage: false,
      execution: { status: "terminal", endedAt: completedAt },
      cleanupCompletedAt: completedAt,
      archiveAtMs: completedAt + 60_000,
      collect: true,
      swarmRequesterSessionKey: "agent:worker:subagent:owner",
      swarmWaitOwnerSessionKeys: ["agent:worker:subagent:owner", "agent:main:main"],
      groupId: "swarm:agent:main:main:parent-run",
      outputSchema: { type: "object", required: ["answer"] },
      completion: {
        required: false,
        terminalReply: { disposition: "visible", text: "raw answer" },
        resultText: "raw answer",
        capturedAt: completedAt,
      },
      collectorCompletion: {
        status: "done",
        structured: { answer: 42 },
        usage: { inputTokens: 10, outputTokens: 3 },
      },
    });
    saveSubagentRegistryToSqlite(new Map([[run.runId, run]]));
    await writeSubagentSessionEntry({
      stateDir: fixture.stateDir,
      agentId: "worker",
      sessionKey: run.childSessionKey,
      sessionId: "session-swarm-restart",
      lifecycleRevision: "revision-swarm-restart",
      defaultSessionId: "session-swarm-restart",
      updatedAt: run.execution.endedAt,
    });

    await closeOpenClawStateDatabaseAsync();
    const restored = loadSubagentRegistryFromSqlite().get(run.runId);

    expect(restored).toMatchObject({
      collect: true,
      swarmRequesterSessionKey: run.swarmRequesterSessionKey,
      swarmWaitOwnerSessionKeys: run.swarmWaitOwnerSessionKeys,
      groupId: run.groupId,
      outputSchema: run.outputSchema,
      collectorCompletion: {
        usage: { inputTokens: 10, outputTokens: 3 },
      },
    });

    await resetSubagentRegistryForTests({ persist: false });
    await initSubagentRegistry();
    const gateway = {
      localEmbedded: true,
      lifecycleRuntime: createSubagentPersistenceRuntime(callGateway),
      resolveGatewayContext: () => gateway as never,
    };
    await activateSubagentRegistry(gateway.resolveGatewayContext);
    const wait = createAgentsWaitTool({
      agentSessionKey: "agent:main:main",
      agentId: "main",
      config: { tools: { swarm: true } },
    });
    const waited = await wait.execute("wait-after-restart", {
      ids: [run.runId],
      timeoutSeconds: 0,
    });
    expect(waited.details).toMatchObject({
      completed: [
        {
          runId: run.runId,
          status: "done",
          result: "raw answer",
          structured: { answer: 42 },
        },
      ],
      pending: [],
    });

    await resetSubagentRegistryForTests({ persist: false });
    vi.mocked(callGateway).mockClear();
    const clock = vi.spyOn(Date, "now").mockReturnValue(completedAt + 60_001);
    try {
      await activateSubagentRegistry(gateway.resolveGatewayContext);
      await vi.waitFor(
        () => {
          expect(listSubagentRunsForRequester("agent:main:main")).toEqual([]);
        },
        { timeout: 5_000 },
      );
    } finally {
      clock.mockRestore();
    }
    expect(callGateway).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        method: "sessions.delete",
        params: {
          key: run.childSessionKey,
          agentId: "worker",
          deleteTranscript: true,
          emitLifecycleHooks: false,
          expectedSessionId: "session-swarm-restart",
          expectedLifecycleRevision: "revision-swarm-restart",
        },
        timeoutMs: expect.any(Number),
        assertDispatchCurrent: expect.any(Function),
      }),
    );
    const budget = vi.mocked(callGateway).mock.calls[0]?.[0].timeoutMs;
    expect(budget).toBeGreaterThan(0);
    expect(budget).toBeLessThanOrEqual(10_000);
    expect(readPersistedRun(run.runId)).toBeUndefined();
  });

  it.each([
    { deliveryStatus: "delivered" as const, archiveAfterMinutes: 1, archiveDelayMs: -1 },
    { deliveryStatus: "not_required" as const, archiveAfterMinutes: 0, archiveDelayMs: undefined },
    { deliveryStatus: "not_required" as const, archiveAfterMinutes: 1, archiveDelayMs: 60_000 },
  ])(
    "recovers interrupted $deliveryStatus delete cleanup with archiveAfterMinutes=$archiveAfterMinutes",
    async ({ deliveryStatus, archiveAfterMinutes, archiveDelayMs }) => {
      setRuntimeConfigSnapshot({
        agents: { defaults: { subagents: { archiveAfterMinutes } } },
      });
      const endedAt = Date.now() - 60_001;
      const run = makeRun("interrupted-archive", {
        childSessionKey: "agent:main:subagent:interrupted-archive",
        childAgentId: "main",
        childSessionIdentity: {
          sessionId: "interrupted-archive-session",
          lifecycleRevision: "interrupted-archive-revision",
        },
        cleanup: "delete",
        expectsCompletionMessage: true,
        execution: { status: "terminal", endedAt, outcome: { status: "ok" } },
        completion: { required: true, resultText: "already delivered", capturedAt: endedAt },
        delivery:
          deliveryStatus === "delivered"
            ? { status: "delivered", deliveredAt: endedAt }
            : { status: "not_required" },
        suppressCompletionDelivery: deliveryStatus === "not_required",
        cleanupHandled: true,
        archiveAtMs: archiveDelayMs === undefined ? undefined : Date.now() + archiveDelayMs,
      });
      saveSubagentRegistryToSqlite(new Map([[run.runId, run]]));
      await writeSubagentSessionEntry({
        stateDir: fixture.stateDir,
        agentId: "main",
        sessionKey: run.childSessionKey,
        sessionId: "interrupted-archive-session",
        lifecycleRevision: "interrupted-archive-revision",
        defaultSessionId: "interrupted-archive-session",
        updatedAt: endedAt,
      });
      await closeOpenClawStateDatabaseAsync();
      expect(readPersistedRun(run.runId)?.cleanupCompletedAt).toBeUndefined();
      await resetSubagentRegistryForTests({ persist: false });
      await initSubagentRegistry();
      const gateway = createGatewayContext([], getRuntimeConfig);
      gateway.localEmbedded = true;
      gateway.lifecycleRuntime = createSubagentPersistenceRuntime(callGateway);
      gateway.resolveGatewayContext = () => gateway;
      await activateSubagentRegistry(gateway.resolveGatewayContext);
      await vi.waitFor(() => expect(readPersistedRun(run.runId)).toBeUndefined(), {
        timeout: 5_000,
      });
      expect(callGateway).toHaveBeenCalledWith(
        expect.objectContaining({
          method: "sessions.delete",
          params: {
            key: run.childSessionKey,
            agentId: "main",
            deleteTranscript: true,
            emitLifecycleHooks: false,
            expectedSessionId: "interrupted-archive-session",
            expectedLifecycleRevision: "interrupted-archive-revision",
          },
          timeoutMs: expect.any(Number),
          assertDispatchCurrent: expect.any(Function),
        }),
      );
      const budget = vi.mocked(callGateway).mock.calls[0]?.[0].timeoutMs;
      expect(budget).toBeGreaterThan(0);
      expect(budget).toBeLessThanOrEqual(10_000);
      expect(announceSpy).not.toHaveBeenCalled();
    },
  );

  it("resume preserves steer-restart ownership when the child session is missing", async () => {
    const runId = "run-orphan-resume-guard";
    const childSessionKey = "agent:main:subagent:ghost-resume";
    const now = Date.now();

    await writeChildSessionEntry({
      sessionKey: childSessionKey,
      sessionId: "sess-resume-guard",
      updatedAt: now,
    });
    await addSubagentRunForTests(
      makeRun(runId, {
        childSessionKey,
        createdAt: now - 50,
        startedAt: now - 25,
        endedAt: now,
        completion: { required: false },
        delivery: { status: "pending" },
        suppressAnnounceReason: "steer-restart",
        cleanupHandled: false,
      }),
    );
    await removeChildSessionEntry(childSessionKey);

    resumeSubagentRun(runId);
    await flushQueuedRegistryWork();

    expect(announceSpy).not.toHaveBeenCalled();
    expect(listSubagentRunsForRequester("agent:main:main")).toEqual([
      expect.objectContaining({ runId, suppressAnnounceReason: "steer-restart" }),
    ]);
  });
});
