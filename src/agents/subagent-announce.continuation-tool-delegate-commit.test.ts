// C2 regression: the announce-path tool delegate accepted branch must finish
// (commit) the consumed TaskFlow row and thread continuationDelegateFlowId into
// the spawn, exactly like the shared dispatcher (delegate-dispatch.ts).
// Previously it only logged, so consumePendingDelegates left the row `running`
// and restart recovery re-drove it as duplicate continuation work. Mirrors the
// mocked chain-guard harness so only the announce tool path is exercised.

import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { dispatchToolDelegates } from "../auto-reply/continuation/delegate-dispatch.js";

type DispatchToolDelegatesParams = Parameters<typeof dispatchToolDelegates>[0];
type DispatchToolDelegatesResult = Awaited<ReturnType<typeof dispatchToolDelegates>>;

vi.mock("./subagents/announce/subagent-announce.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readSessionMessagesAsync: vi.fn(async () => []),
}));

// mock-isolation: Gateway calls get scripted replies; no live Gateway is contacted.
vi.mock("../gateway/call.js", () => ({
  callGateway: vi.fn(async (request: Record<string, unknown>) => {
    if (request.method === "chat.history") {
      return { messages: [] };
    }
    return {};
  }),
}));

// mock-isolation: Subagent depth is fixed by the test instead of read from the session store.
vi.mock("./subagents/spawn/subagent-depth.js", () => ({
  getSubagentDepthFromSessionStore: () => 1,
  getSubagentDepthFromSessionStoreInWorker: async () => 1,
}));

// mock-isolation: Embedded agent runs are scripted; no agent session or provider runs.
vi.mock("./embedded-agent.js", () => ({
  isEmbeddedAgentRunActive: () => false,
  queueEmbeddedAgentMessage: () => false,
  waitForEmbeddedAgentRunEnd: async () => true,
}));

vi.mock("./subagents/registry/subagent-registry-read.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  countActiveDescendantRuns: () => 0,
  countPendingDescendantRuns: () => 0,
  countPendingDescendantRunsExcludingRun: () => 0,
  isSubagentSessionRunActive: () => true,
  listSubagentRunsForRequester: () => [],
  replaceSubagentRunAfterSteer: () => true,
  resolveRequesterForChildSession: () => null,
  shouldIgnorePostCompletionAnnounceForSession: () => false,
}));
// The descendant wake loads the registry module directly (the runtime barrel is
// gone); only the steer replacement this suite stubbed there is intercepted.
vi.mock("./subagents/registry/subagent-registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./subagents/registry/subagent-registry.js")>()),
  replaceSubagentRunAfterSteerCore: () => true,
}));

vi.mock("../auto-reply/continuation/state.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auto-reply/continuation/state.js")>()),
  registerContinuationTimerHandle: vi.fn(),
  retainContinuationTimerRef: vi.fn(),
  releaseContinuationTimerRef: vi.fn(),
  unregisterContinuationTimerHandle: vi.fn(),
}));

// mock-isolation: Delegate custody is scripted; only the pure spawn-result classifier comes from the real store.
vi.mock("../auto-reply/continuation/delegate-store.js", async (importOriginal) => ({
  annotateQueuedDelegatesChainTokensFold: vi.fn(async () => []),
  clearQueuedDelegatesChainTokensFold: vi.fn(async () => 0),
  consumePendingDelegates: vi.fn(async () => []),
  enqueuePendingDelegate: vi.fn(),
  markPendingDelegateFailed: vi.fn(),
  markPendingDelegateSpawnAccepted: vi.fn(async () => true),
  peekEarliestQueuedDelegateDueAt: vi.fn(async () => undefined),
  requeuePendingDelegate: vi.fn(),
  revalidatePendingDelegateForSpawn: vi.fn(async () => ({ allowed: true })),
  // The phase classifier is pure; keep the owner's rule.
  spawnResultNeverDispatched: (
    await importOriginal<typeof import("../auto-reply/continuation/delegate-store.js")>()
  ).spawnResultNeverDispatched,
}));

// mock-isolation: Post-compaction delegate staging and cleanup are recorded without the custody store.
vi.mock("../auto-reply/continuation/delegate-store-post-compaction.js", () => ({
  failStagedPostCompactionDelegatesForCleanup: vi.fn(() => 0),
  stagePostCompactionDelegate: vi.fn(),
}));

const { runUnderGrantMock } = vi.hoisted(() => ({ runUnderGrantMock: vi.fn() }));

vi.mock("../auto-reply/continuation/delegate-dispatch-grant.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../auto-reply/continuation/delegate-dispatch-grant.js")>();
  runUnderGrantMock.mockImplementation(actual.runUnderContinuationDelegateDispatchGrant);
  return { ...actual, runUnderContinuationDelegateDispatchGrant: runUnderGrantMock };
});

const { dispatchToolDelegatesMock } = vi.hoisted(() => ({
  dispatchToolDelegatesMock: vi.fn(
    async (params: DispatchToolDelegatesParams): Promise<DispatchToolDelegatesResult> => ({
      dispatched: 0,
      rejected: 0,
      chainState: params.chainState,
    }),
  ),
}));

// mock-isolation: Delegate dispatch is recorded without spawning delegates.
vi.mock("../auto-reply/continuation/delegate-dispatch.js", () => ({
  dispatchToolDelegates: (params: DispatchToolDelegatesParams) => dispatchToolDelegatesMock(params),
}));

/*
 * These non-bracket tests reach the direct path by failing the initial shared
 * drain before it claims the queued row.
 */
function failSharedDelegateDispatchOnce(): void {
  dispatchToolDelegatesMock.mockRejectedValueOnce(new Error("shared delegate dispatch failed"));
}

import {
  consumePendingDelegates,
  markPendingDelegateFailed,
  markPendingDelegateSpawnAccepted,
  requeuePendingDelegate,
} from "../auto-reply/continuation/delegate-store.js";
import { setRuntimeConfigSnapshot, clearRuntimeConfigSnapshot } from "../config/config.js";
import { resolveSessionStorePathCore } from "../config/sessions.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { GatewayDispatchUnavailableError } from "../infra/restart-recovery-errors.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
vi.mock("../config/sessions/session-history.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/sessions/session-history.js")>()),
  findSessionTranscriptArchiveEventReadOnly: async () => undefined,
}));
vi.mock("../config/sessions/session-accessor.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/sessions/session-accessor.js")>()),
  findTranscriptEvent: (
    scope: unknown,
    match: Parameters<typeof findSeededContinuationTranscriptEvent>[1],
  ) => findSeededContinuationTranscriptEvent(scope, match),
}));
import {
  findSeededContinuationTranscriptEvent,
  runSubagentAnnounceWithAuthoritativeTranscript,
} from "./subagent-announce.continuation-transcript.test-support.js";
import { runSubagentAnnounceFlow as runSubagentAnnounceFlowRaw } from "./subagents/announce/subagent-announce.js";
import type { SubagentAnnounceFlowParams } from "./subagents/announce/subagent-announce.types.js";

const runSubagentAnnounceFlow = (params: SubagentAnnounceFlowParams) =>
  runSubagentAnnounceWithAuthoritativeTranscript(runSubagentAnnounceFlowRaw, params);
import * as subagentSpawn from "./subagents/spawn/subagent-spawn.js";

type AnnounceFlowParams = Parameters<typeof runSubagentAnnounceFlow>[0];

function makeConfig() {
  return {
    session: { mainKey: "main", scope: "per-sender" as const },
    agents: {
      defaults: {
        continuation: {
          enabled: true,
          maxChainLength: 10,
          costCapTokens: 500_000,
          minDelayMs: 0,
          maxDelayMs: 0,
          crossSessionTargeting: "disabled" as const,
        },
      },
    },
  };
}

async function writeSessionStore(data: Record<string, unknown>) {
  const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });
  for (const [sessionKey, entry] of Object.entries(data)) {
    await replaceSessionEntry({ agentId: "main", sessionKey, storePath }, entry as SessionEntry);
  }
}

function buildToolDelegateParams(): AnnounceFlowParams {
  return {
    childSessionKey: "agent:main:subagent:tool-hop-1",
    childRunId: "run-tool-hop-1",
    requesterSessionKey: "agent:main:discord:dm:test-c2",
    task: "[continuation:chain-hop:1] Tool-delegated from sub-agent (depth 1): do research",
    roundOneReply: "Research complete.",
    timeoutMs: 30_000,
    cleanup: "delete",
    outcome: { status: "ok" as const },
    silentAnnounce: true,
    wakeOnReturn: true,
  };
}

const mockedConsumePendingDelegates = vi.mocked(consumePendingDelegates);
const mockedMarkPendingDelegateFailed = vi.mocked(markPendingDelegateFailed);
const mockedMarkPendingDelegateSpawnAccepted = vi.mocked(markPendingDelegateSpawnAccepted);

describe("announce tool-delegate accepted spawn commits the custody record (C2)", () => {
  let spawnSpy: ReturnType<typeof vi.spyOn>;
  let testState: OpenClawTestState;

  beforeEach(async () => {
    testState = await createOpenClawTestState({
      layout: "state-only",
      prefix: "openclaw-continuation-tool-commit-",
    });
    await writeSessionStore({
      "agent:main:subagent:tool-hop-1": {
        sessionId: "session-tool-hop-1",
        updatedAt: Date.now(),
      },
    });
    setRuntimeConfigSnapshot(makeConfig() as never);
    spawnSpy = vi.spyOn(subagentSpawn, "spawnSubagentDirect").mockResolvedValue({
      status: "accepted",
      context: "isolated",
      childSessionKey: "agent:main:subagent:continuation-child",
      runId: "run-continuation-child",
    });
    mockedConsumePendingDelegates.mockResolvedValue([]);
    dispatchToolDelegatesMock.mockClear();
    mockedMarkPendingDelegateFailed.mockClear();
    mockedMarkPendingDelegateSpawnAccepted.mockReset().mockResolvedValue(true);
  });

  afterEach(async () => {
    spawnSpy.mockRestore();
    mockedConsumePendingDelegates.mockResolvedValue([]);
    dispatchToolDelegatesMock.mockReset().mockImplementation(async (params) => ({
      dispatched: 0,
      rejected: 0,
      chainState: params.chainState,
    }));
    clearRuntimeConfigSnapshot();
    await testState.cleanup();
  });

  it("threads continuationDelegateFlowId and commits the flow via markPendingDelegateSpawnAccepted", async () => {
    mockedConsumePendingDelegates.mockResolvedValueOnce([
      {
        task: "continue next step",
        flowId: "flow-tool-c2",
        expectedRevision: 3,
        spawnAttempt: { attemptId: 1, childRunId: "continuation:flow-tool-c2:1" },
      },
    ]);
    failSharedDelegateDispatchOnce();

    await runSubagentAnnounceFlow(buildToolDelegateParams());
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });

    expect(spawnSpy).toHaveBeenCalledTimes(1);
    expect(dispatchToolDelegatesMock).toHaveBeenCalledTimes(1);
    const spawnArgs = spawnSpy.mock.calls[0][0] as Record<string, unknown>;
    expect(spawnArgs.continuationDelegateFlowId).toBe("flow-tool-c2");
    // The claim's precomputed child run ID is the spawn's run ID (RFC §5.4.4).
    expect(spawnArgs.continuationChildRunId).toBe("continuation:flow-tool-c2:1");
    expect(spawnArgs.drainsContinuationDelegateQueue).toBe(true);

    // Accepted spawn commits the consumed row so recovery does not re-drive it.
    expect(mockedMarkPendingDelegateSpawnAccepted).toHaveBeenCalledTimes(1);
    const acceptArgs = expectDefined(
      mockedMarkPendingDelegateSpawnAccepted.mock.calls.at(0),
      "spawn acceptance call",
    );
    expect(acceptArgs[0]).toMatchObject({ flowId: "flow-tool-c2", expectedRevision: 3 });
    expect(acceptArgs[1]).toBe("agent:main:subagent:continuation-child");
    expect(acceptArgs[2]).toEqual({ childRunId: "run-continuation-child" });
    expect(mockedMarkPendingDelegateFailed).not.toHaveBeenCalled();
  });

  it("forwards typed inputs from a recovered nested delegate into the grandchild spawn", async () => {
    const attachments = [
      {
        name: "brief.md",
        content: "nested continuation input",
        encoding: "utf8" as const,
        mimeType: "text/markdown",
      },
    ];
    mockedConsumePendingDelegates.mockResolvedValueOnce([
      {
        task: "continue with recovered inputs",
        delayMs: 30_000,
        attachments,
        attachAs: { mountPath: "inputs" },
        flowId: "flow-tool-attachments",
        expectedRevision: 4,
      },
    ]);
    failSharedDelegateDispatchOnce();

    await runSubagentAnnounceFlow(buildToolDelegateParams());
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });

    expect(spawnSpy).toHaveBeenCalledTimes(1);
    const spawnArgs = spawnSpy.mock.calls[0][0] as Record<string, unknown>;
    expect(spawnArgs.attachments).toEqual(attachments);
    expect(spawnArgs.attachMountPath).toBe("inputs");
  });

  it("does not commit the flow when the spawn is rejected", async () => {
    mockedConsumePendingDelegates.mockResolvedValueOnce([
      { task: "continue next step", flowId: "flow-tool-c2-reject", expectedRevision: 1 },
    ]);
    failSharedDelegateDispatchOnce();
    spawnSpy.mockResolvedValue({ status: "forbidden", error: "depth exceeded" });

    await runSubagentAnnounceFlow(buildToolDelegateParams());
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });

    expect(spawnSpy).toHaveBeenCalledTimes(1);
    expect(mockedMarkPendingDelegateSpawnAccepted).not.toHaveBeenCalled();
    expect(mockedMarkPendingDelegateFailed).toHaveBeenCalledTimes(1);
  });

  it.each([
    { retryable: true, requeues: 1, fails: 0, drains: 2 },
    { retryable: false, requeues: 0, fails: 1, drains: 1 },
  ])(
    "keeps the delegate only while the grant's Gateway may still answer (retryable=$retryable)",
    async ({ retryable, requeues, fails, drains }) => {
      vi.mocked(requeuePendingDelegate).mockReset().mockResolvedValue(true);
      mockedConsumePendingDelegates.mockResolvedValueOnce([
        { task: "continue next step", flowId: "flow-tool-c2-grant", expectedRevision: 1 },
      ]);
      failSharedDelegateDispatchOnce();
      runUnderGrantMock.mockRejectedValueOnce(
        new GatewayDispatchUnavailableError("operator recovery", retryable),
      );

      await runSubagentAnnounceFlow(buildToolDelegateParams());

      await vi.waitFor(() => expect(dispatchToolDelegatesMock).toHaveBeenCalledTimes(drains));
      expect(requeuePendingDelegate).toHaveBeenCalledTimes(requeues);
      expect(mockedMarkPendingDelegateFailed).toHaveBeenCalledTimes(fails);
      expect(spawnSpy).not.toHaveBeenCalled();
    },
  );

  it("retries a grant restore from the hop the turn already spent", async () => {
    vi.mocked(requeuePendingDelegate).mockReset().mockResolvedValue(true);
    mockedConsumePendingDelegates.mockResolvedValueOnce([
      { task: "first", flowId: "flow-tool-c2-spent", expectedRevision: 1 },
      { task: "second", flowId: "flow-tool-c2-retry", expectedRevision: 1 },
    ]);
    failSharedDelegateDispatchOnce();
    runUnderGrantMock
      .mockImplementationOnce(async (_params: unknown, run: () => Promise<unknown>) => await run())
      .mockRejectedValueOnce(new GatewayDispatchUnavailableError("operator recovery", true));

    await runSubagentAnnounceFlow(buildToolDelegateParams());

    await vi.waitFor(() => expect(dispatchToolDelegatesMock).toHaveBeenCalledTimes(2));
    expect(spawnSpy).toHaveBeenCalledTimes(1);
    expect(dispatchToolDelegatesMock.mock.calls[1]?.[0].chainState.currentChainCount).toBe(2);
  });

  it("rolls back an accepted child and preserves the hop when source acceptance is stale", async () => {
    const rollbackAccepted = vi.fn(async () => undefined);
    mockedConsumePendingDelegates.mockResolvedValueOnce([
      { task: "continue stale step", flowId: "flow-tool-stale", expectedRevision: 2 },
    ]);
    failSharedDelegateDispatchOnce();
    spawnSpy.mockResolvedValue({
      status: "accepted",
      context: "isolated",
      childSessionKey: "agent:main:subagent:stale-child",
      runId: "run-stale-child",
      rollbackAccepted,
    });
    mockedMarkPendingDelegateSpawnAccepted.mockResolvedValueOnce(false);

    await runSubagentAnnounceFlow(buildToolDelegateParams());
    await vi.waitFor(() => {
      expect(rollbackAccepted).toHaveBeenCalledOnce();
    });

    expect(mockedMarkPendingDelegateFailed).toHaveBeenCalledWith(
      expect.objectContaining({ flowId: "flow-tool-stale" }),
      "Tool delegate source acceptance became stale.",
      "Delegate cancelled",
    );
    expect(dispatchToolDelegatesMock).toHaveBeenCalledOnce();
    expect(dispatchToolDelegatesMock.mock.calls[0]?.[0].chainState.currentChainCount).toBe(0);
  });
});
