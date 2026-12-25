import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { getRuntimeConfig } from "../../../config/config.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../../config/io.js";
import {
  deleteSessionEntryLifecycle,
  replaceSessionEntry,
} from "../../../config/sessions/session-accessor.js";
import {
  resolvePhysicalSessionStorePath,
  resolveSessionStorePathForScope,
} from "../../../config/sessions/session-store-path.js";
import { ensureContextEnginesInitialized } from "../../../context-engine/init.js";
import { resolveContextEngine } from "../../../context-engine/registry.js";
import { callGateway } from "../../../gateway/call.js";
import { onAgentEvent } from "../../../infra/agent-events.js";
import { getAgentRunContext, hasLiveAgentRunContext } from "../../../infra/agent-run-registry.js";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import { createEnteredGate } from "../../entered-gate.test-support.js";
import { loadAgentRuntimePluginRegistryHandle } from "../../runtime-plugins.js";
import {
  captureSubagentCompletionReply,
  runSubagentAnnounceFlow,
} from "../announce/subagent-announce.js";
import {
  releaseKeptSubagentResults,
  releaseOrphanedSubagentResults,
} from "./subagent-kept-results.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import { mutateSubagentRuns } from "./subagent-registry-persistence.js";
import { subscribeSubagentRunChanges } from "./subagent-registry-publication.js";
import { restoreSubagentRunMetadata } from "./subagent-registry-restore-metadata.js";
import { registerArchiveCancellationTests } from "./subagent-registry.archive-cancellation.test-support.js";
import { observeRootWork } from "./subagent-registry.browser-cleanup.test-support.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

const deleteSession = vi.hoisted(() => vi.fn(async () => ({})));

const noop = () => {};
let currentConfig = {
  agents: { defaults: { subagents: { archiveAfterMinutes: 60 } } },
};
const loadConfigMock = vi.mocked(getRuntimeConfig);

// mock-isolation: Archive sweeps must not wait on or delete sessions through a live gateway.
vi.mock("../../../gateway/call.js", () => ({
  callGateway: vi.fn(async (params: Parameters<typeof callGateway>[0]) => {
    if (params.method === "sessions.delete") {
      await params.prepareDispatchCurrent?.();
      params.assertDispatchCurrent?.();
      params.onDispatch?.();
      return deleteSession();
    }
    return params.method === "agent.wait" ? { status: "pending" } : {};
  }),
}));

vi.mock("../../../infra/agent-events.js", () => ({
  getAgentEventLifecycleGeneration: () => "test-generation",
  isAgentEventLifecycleGenerationCurrent: (generation: string) => generation === "test-generation",
  onAgentEvent: vi.fn((_handler: unknown) => noop),
  registerAgentEventLifecycleRotationHandler: vi.fn(),
}));
// mock-isolation: archive flows must not see live run contexts from other tests.
vi.mock("../../../infra/agent-run-registry.js", () => ({
  getAgentRunContext: vi.fn(() => undefined),
  hasLiveAgentRunContext: vi.fn(() => false),
  getAgentRunLifecycleGeneration: vi.fn(() => "test-lifecycle"),
}));

vi.mock("../../../config/config.js", { spy: true });
vi.mock("../../../context-engine/init.js", { spy: true });
vi.mock("../../../context-engine/registry.js", { spy: true });

vi.mock("../../../browser-lifecycle-cleanup.js", () => ({
  cleanupBrowserSessionsForLifecycleEnd: vi.fn<
    typeof import("../../../browser-lifecycle-cleanup.js").cleanupBrowserSessionsForLifecycleEnd
  >(async () => {}),
}));

// mock-isolation: Archive tests supply registry handles without discovering installed plugins.
vi.mock("../../runtime-plugins.js", async () => {
  const { createEmptyPluginRegistry } = await import("../../../plugins/registry-empty.js");
  const loadRegistry = vi.fn<
    typeof import("../../runtime-plugins.js").loadAgentRuntimePluginRegistryHandle
  >(() => createEmptyPluginRegistry());
  return {
    loadAgentRuntimePluginRegistryHandle: loadRegistry,
    loadAgentRuntimePluginRegistryHandleAsync: async (...args: Parameters<typeof loadRegistry>) =>
      loadRegistry(...args),
  };
});

vi.mock("../announce/subagent-announce.js", () => ({
  captureSubagentCompletionReply: vi.fn<
    typeof import("../announce/subagent-announce.js").captureSubagentCompletionReply
  >(async () => undefined),
  runSubagentAnnounceFlow: vi.fn<
    typeof import("../announce/subagent-announce.js").runSubagentAnnounceFlow
  >(async () => "delivered"),
}));

vi.mock("../announce/subagent-announce.requester-settle-wake.js", () => ({
  maybeWakeRequesterAfterAllChildrenSettled: vi.fn<
    typeof import("../announce/subagent-announce.requester-settle-wake.js").maybeWakeRequesterAfterAllChildrenSettled
  >(async (params) => {
    await params.completeBatch([params.settledEntry]);
    return false;
  }),
}));

vi.mock("../../../plugins/hook-runner-global.js", () => ({
  getGlobalHookRunner: vi.fn(() => null),
}));

describe("subagent registry archive behavior", () => {
  let settleRootWork: ReturnType<typeof observeRootWork>;
  let mod: typeof import("./subagent-registry.test-helpers.js");
  let createCanonicalSubagentRunFixture: typeof import("./subagent-registry.persistence.test-support.js").createCanonicalSubagentRunFixture;
  let createSubagentRunRecord: typeof import("../../subagent-test-fixtures.test-helpers.js").createSubagentRunRecord;

  beforeAll(async () => {
    ({ createCanonicalSubagentRunFixture } =
      await import("./subagent-registry.persistence.test-support.js"));
    ({ createSubagentRunRecord } = await import("../../subagent-test-fixtures.test-helpers.js"));
    mod = await import("./subagent-registry.test-helpers.js");
  });

  const addCanonicalSubagentRunForTests = (
    entry: Parameters<typeof mod.addSubagentRunForTests>[0],
  ) =>
    mod.addSubagentRunForTests(createCanonicalSubagentRunFixture(createSubagentRunRecord(entry)));

  const sweepAndSettleCleanup = async () => {
    try {
      await mod.testing.sweepOnceForTests();
    } finally {
      await settleRootWork(true);
    }
  };

  const waitForNoRequesterRuns = async () => {
    await vi.waitFor(() => {
      expect(mod.listSubagentRunsForRequester("agent:main:main")).toHaveLength(0);
    });
  };

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    currentConfig = {
      agents: { defaults: { subagents: { archiveAfterMinutes: 60 } } },
    };
    setRuntimeConfigSnapshot(currentConfig);
    vi.mocked(callGateway).mockReset();
    deleteSession.mockReset();
    loadConfigMock.mockReset().mockImplementation(() => currentConfig);
    vi.mocked(ensureContextEnginesInitialized).mockReset();
    vi.mocked(resolveContextEngine).mockReset();
    vi.mocked(loadAgentRuntimePluginRegistryHandle).mockReset();
    vi.mocked(captureSubagentCompletionReply).mockReset();
    vi.mocked(runSubagentAnnounceFlow).mockReset();
    vi.mocked(getAgentRunContext).mockReset().mockReturnValue(undefined);
    vi.mocked(hasLiveAgentRunContext).mockReset().mockReturnValue(false);
    await mod.resetSubagentRegistryForTests({ persist: false });
    settleRootWork = observeRootWork();
  });

  afterEach(async () => {
    try {
      await settleRootWork();
    } finally {
      await mod.resetSubagentRegistryForTests({ persist: false });
      vi.useRealTimers();
      clearRuntimeConfigSnapshot();
    }
  });

  it("starts delete-mode retention when its terminal lifecycle event completes", async () => {
    currentConfig = {
      agents: { defaults: { subagents: { archiveAfterMinutes: 1 } } },
    };
    setRuntimeConfigSnapshot(currentConfig);
    vi.mocked(getAgentRunContext).mockReturnValue({} as never);
    vi.mocked(hasLiveAgentRunContext).mockReturnValue(true);
    vi.mocked(captureSubagentCompletionReply).mockResolvedValue("completed result");
    vi.mocked(runSubagentAnnounceFlow).mockResolvedValue("undelivered");

    await mod.registerSubagentRun({
      runId: "run-delete-completed",
      childSessionKey: "agent:main:subagent:delete-completed",
      childAgentId: "main",
      sessionEntry: {
        sessionId: "session-delete-completed",
        lifecycleRevision: "lifecycle-delete-completed",
      },
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "finish after a long run",
      cleanup: "delete",
      expectsCompletionMessage: true,
    });
    await vi.advanceTimersByTimeAsync(90_000);

    const endedAt = Date.now();
    const lifecycleHandler = vi.mocked(onAgentEvent).mock.calls.at(-1)?.[0];
    expect(lifecycleHandler).toBeTypeOf("function");
    const terminalPublished =
      createDeferred<Pick<SubagentRunRecord, "execution" | "archiveAtMs">>();
    const stop = subscribeSubagentRunChanges("projection", () => {
      const run = subagentRuns.get("run-delete-completed");
      if (run?.execution.status === "terminal" && run.execution.endedAt === endedAt) {
        terminalPublished.resolve({
          execution: { ...run.execution },
          archiveAtMs: run.archiveAtMs,
        });
      }
    });
    try {
      lifecycleHandler?.({
        runId: "run-delete-completed",
        stream: "lifecycle",
        seq: 1,
        ts: endedAt,
        data: { phase: "end", endedAt, terminalReply: { disposition: "visible", text: "done" } },
      });
      expect(await terminalPublished.promise).toMatchObject({
        execution: { status: "terminal", endedAt },
        archiveAtMs: endedAt + 60_000,
      });
    } finally {
      stop();
    }

    await settleRootWork(true);
  });

  it("does not archive an active run carrying an obsolete persisted deadline", async () => {
    vi.mocked(getAgentRunContext).mockReturnValue({} as never);
    vi.mocked(hasLiveAgentRunContext).mockReturnValue(true);
    const now = Date.now();
    await addCanonicalSubagentRunForTests({
      runId: "run-delete-stale-deadline",
      childSessionKey: "agent:main:subagent:delete-stale-deadline",
      childSessionIdentity: {
        sessionId: "session-delete-stale-deadline",
        lifecycleRevision: "lifecycle-delete-stale-deadline",
      },
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "continue running after retention migration",
      cleanup: "delete",
      createdAt: now - 120_000,
      startedAt: now - 120_000,
      archiveAtMs: now - 60_000,
    });

    await mod.testing.sweepOnceForTests();

    expect(mod.listSubagentRunsForRequester("agent:main:main")[0]).toMatchObject({
      runId: "run-delete-stale-deadline",
      execution: { status: "running" },
    });
    expect(deleteSession).not.toHaveBeenCalled();
  });

  it.each(["pending"] as const)(
    "does not archive a completed delete-mode run while delivery is %s",
    async (deliveryStatus) => {
      const now = Date.now();
      await addCanonicalSubagentRunForTests({
        runId: `run-delete-delivery-${deliveryStatus}`,
        childSessionKey: `agent:main:subagent:delete-delivery-${deliveryStatus}`,
        childSessionIdentity: {
          sessionId: `session-delete-delivery-${deliveryStatus}`,
          lifecycleRevision: `lifecycle-delete-delivery-${deliveryStatus}`,
        },
        requesterSessionKey: "agent:main:main",
        requesterDisplayKey: "main",
        task: "deliver completion before archival",
        cleanup: "delete",
        expectsCompletionMessage: true,
        createdAt: now - 120_000,
        endedAt: now - 60_000,
        archiveAtMs: now - 1,
        delivery: { status: deliveryStatus },
      });

      await mod.testing.sweepOnceForTests();

      const entry = mod.listSubagentRunsForRequester("agent:main:main")[0];
      expect(entry?.delivery?.status).toBe(deliveryStatus);
      expect(deleteSession).not.toHaveBeenCalled();

      await mutateSubagentRuns([entry!.runId], (rows) => {
        const current = rows.get(entry!.runId)!;
        return {
          value: undefined,
          postimages: new Map([
            [
              current.runId,
              {
                ...current,
                delivery: { ...current.delivery, status: "delivered" as const },
              },
            ],
          ]),
        };
      });
      await mod.testing.sweepOnceForTests();

      await waitForNoRequesterRuns();
    },
  );

  async function addExpiredRun(
    overrides?: Partial<Parameters<typeof mod.addSubagentRunForTests>[0]>,
  ) {
    await replaceSessionEntry(
      { agentId: "main", sessionKey: "agent:main:subagent:expired" },
      {
        sessionId: "session-expired",
        lifecycleRevision: "lifecycle-expired",
        updatedAt: Date.now(),
      },
    );
    await addCanonicalSubagentRunForTests({
      runId: "run-expired",
      childSessionKey: "agent:main:subagent:expired",
      childSessionIdentity: {
        sessionId: "session-expired",
        lifecycleRevision: "lifecycle-expired",
      },
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "expired run",
      cleanup: "delete",
      createdAt: Date.now() - 60_000,
      endedAt: Date.now() - 1,
      archiveAtMs: Date.now(),
      ...overrides,
    });
  }

  function expectSingleDelete() {
    expect(deleteSession).toHaveBeenCalledOnce();
    expect(vi.mocked(callGateway)).toHaveBeenCalledWith({
      assertDispatchCurrent: expect.any(Function),
      prepareDispatchCurrent: expect.any(Function),
      onDispatch: expect.any(Function),
      expectedSessionMutationTarget: {
        agentId: "main",
        sessionKey: "agent:main:subagent:expired",
        storePath: resolvePhysicalSessionStorePath({
          agentId: "main",
          sessionKey: "agent:main:subagent:expired",
        }),
        sessionId: "session-expired",
      },
      method: "sessions.delete",
      params: {
        key: "agent:main:subagent:expired",
        agentId: "main",
        deleteTranscript: true,
        emitLifecycleHooks: false,
        expectedSessionId: "session-expired",
        expectedLifecycleRevision: "lifecycle-expired",
      },
      timeoutMs: 10_000,
    });
  }

  it("keeps a result Stop left out until its retention ends", async () => {
    const stoppedAt = Date.now();
    await addExpiredRun({
      delivery: { status: "not_required", discardedAt: stoppedAt },
      suppressCompletionDelivery: true,
      archiveAtMs: stoppedAt + 60 * 60_000,
    });

    await sweepAndSettleCleanup();
    expect(deleteSession).not.toHaveBeenCalled();
    expect(mod.listSubagentRunsForRequester("agent:main:main")).toHaveLength(1);

    vi.setSystemTime(stoppedAt + 61 * 60_000);
    await sweepAndSettleCleanup();
    expectSingleDelete();
    await waitForNoRequesterRuns();
  });

  it("removes a result Stop left out once its parent chat is deleted, also after a restart", async () => {
    currentConfig = { agents: { defaults: { subagents: { archiveAfterMinutes: 0 } } } };
    setRuntimeConfigSnapshot(currentConfig);
    const parent = { agentId: "main", sessionKey: "agent:main:main" };
    await addExpiredRun({
      requesterStorePath: resolvePhysicalSessionStorePath(parent),
      delivery: { status: "not_required", discardedAt: Date.now() },
      cleanupCompletedAt: Date.now() - 10 * 60_000,
      archiveAtMs: undefined,
    });
    await sweepAndSettleCleanup();
    expect(deleteSession).not.toHaveBeenCalled();
    expect(mod.listSubagentRunsForRequester("agent:main:main")).toHaveLength(1);

    await releaseKeptSubagentResults("agent:main:main", "main", "/other/store.sqlite");
    expect(subagentRuns.get("run-expired")?.delivery?.discardedAt).toBeDefined();
    await releaseKeptSubagentResults(
      parent.sessionKey,
      parent.agentId,
      resolveSessionStorePathForScope(parent),
    );
    await restoreSubagentRunMetadata(subagentRuns, captureOpenClawStateWorkerContext(), noop);
    await sweepAndSettleCleanup();
    expectSingleDelete();
    await waitForNoRequesterRuns();
  });

  it.each(["agent:main:main", "global"])(
    "removes a result Stop left out after a restart only when its parent chat %s is gone",
    async (parentKey) => {
      currentConfig = { agents: { defaults: { subagents: { archiveAfterMinutes: 0 } } } };
      setRuntimeConfigSnapshot(currentConfig);
      const parent = { agentId: "main", sessionKey: parentKey };
      const storePath = resolvePhysicalSessionStorePath(parent);
      await addExpiredRun({
        requesterSessionKey: parentKey,
        requesterAgentId: parent.agentId,
        requesterStorePath: storePath,
        delivery: { status: "not_required", discardedAt: Date.now() },
        cleanupCompletedAt: Date.now(),
        archiveAtMs: undefined,
      });
      await replaceSessionEntry(parent, { sessionId: "parent-session", updatedAt: Date.now() });
      await releaseOrphanedSubagentResults();
      expect(subagentRuns.get("run-expired")?.delivery?.discardedAt).toBeDefined();

      await deleteSessionEntryLifecycle({
        agentId: parent.agentId,
        storePath,
        archiveTranscript: false,
        target: { canonicalKey: parent.sessionKey, storeKeys: [parent.sessionKey] },
      });
      await releaseOrphanedSubagentResults();
      await restoreSubagentRunMetadata(subagentRuns, captureOpenClawStateWorkerContext(), noop);
      await sweepAndSettleCleanup();
      expectSingleDelete();
      await waitForNoRequesterRuns();
    },
  );

  it("keeps archived delete-mode runs for retry when sessions.delete fails", async () => {
    const onSubagentEnded = vi.fn(async () => undefined);
    const attachmentsRootDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-sweep-retry-"));
    const attachmentsDir = path.join(attachmentsRootDir, "child");
    await fs.mkdir(attachmentsDir, { recursive: true });
    await fs.writeFile(path.join(attachmentsDir, "artifact.txt"), "artifact", "utf8");
    deleteSession.mockRejectedValueOnce(new Error("delete failed"));
    vi.mocked(ensureContextEnginesInitialized).mockResolvedValue(undefined);
    vi.mocked(resolveContextEngine).mockResolvedValue({
      info: { id: "test", name: "Test", version: "0.0.1" },
      ingest: async () => ({ ingested: false }),
      assemble: async ({ messages }) => ({ messages, estimatedTokens: 0 }),
      compact: async () => ({ ok: false, compacted: false }),
      onSubagentEnded,
    });

    await addExpiredRun({ attachmentsDir, attachmentsRootDir });

    await mod.testing.sweepOnceForTests();
    await vi.dynamicImportSettled();

    expectSingleDelete();
    expect(mod.listSubagentRunsForRequester("agent:main:main")).toHaveLength(1);
    expect(onSubagentEnded).not.toHaveBeenCalled();
    await fs.access(attachmentsDir);

    await mod.testing.sweepOnceForTests();
    await vi.dynamicImportSettled();

    expect(deleteSession).toHaveBeenCalledTimes(2);
    expect(mod.listSubagentRunsForRequester("agent:main:main")).toHaveLength(0);
  });

  registerArchiveCancellationTests({
    getRegistry: () => mod,
    addCanonicalSubagentRunForTests,
    sweepAndSettleCleanup,
    waitForNoRequesterRuns,
  });

  it("does not overlap archive sweep retries while sessions.delete is still in flight", async () => {
    const deleteGate = createEnteredGate();
    deleteSession.mockImplementationOnce(async () => {
      await deleteGate.wait();
      return {};
    });
    await addExpiredRun();

    const firstSweep = mod.testing.sweepOnceForTests();
    try {
      await deleteGate.waitForEntry(firstSweep, "archive sweep finished before delete dispatch");
      expectSingleDelete();

      await mod.testing.sweepOnceForTests();
      expect(deleteSession).toHaveBeenCalledOnce();
      expect(mod.listSubagentRunsForRequester("agent:main:main")).toHaveLength(1);
    } finally {
      deleteGate.release();
      await firstSweep;
    }
    await vi.dynamicImportSettled();
    await vi.waitFor(() => {
      expect(mod.listSubagentRunsForRequester("agent:main:main")).toHaveLength(0);
    });
  });
});
