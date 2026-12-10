// Subagent registry steer-restart tests cover replacing child runs after steer
// commands while preserving lifecycle hooks and completion delivery.

import { expectDefined } from "@openclaw/normalization-core";
import { createRequireRecord } from "openclaw/plugin-sdk/test-fixtures";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { getRuntimeConfig } from "../../../config/config.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../../config/runtime-snapshot.js";
import type { ContextEngine } from "../../../context-engine/types.js";
import * as gatewayCallRuntime from "../../../gateway/call.js";
import * as attachmentCleanup from "../subagent-attachment-cleanup.js";
import { mutateSubagentRuns } from "./subagent-registry-persistence.js";
import { subscribeSubagentRunChanges } from "./subagent-registry-publication.js";
import { markSubagentRunPausedAfterYield } from "./subagent-registry-run-pause.js";
import { settleRestartInterruptedSubagentRun } from "./subagent-registry-sweep-settle.js";
import { observeRootWork } from "./subagent-registry.browser-cleanup.test-support.js";
import { settleSubagentRegistryPersistenceWork } from "./subagent-registry.persistence.test-support.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

const noop = () => {};
let lifecycleHandler:
  | ((evt: {
      stream?: string;
      runId: string;
      data?: {
        phase?: string;
        startedAt?: number;
        endedAt?: number;
        aborted?: boolean;
        error?: string;
        stopReason?: string;
      };
    }) => void)
  | undefined;

const sessionStore = vi.hoisted(
  () =>
    new Proxy<Record<string, { sessionId: string; lifecycleRevision: string; updatedAt: number }>>(
      {},
      {
        get(target, prop, receiver) {
          if (typeof prop !== "string" || prop in target) {
            return Reflect.get(target, prop, receiver);
          }
          return {
            sessionId: `sess-${prop}`,
            lifecycleRevision: `revision-${prop}`,
            updatedAt: 1,
          };
        },
      },
    ),
);

const gatewayCall = vi
  .spyOn(gatewayCallRuntime, "callGateway")
  .mockImplementation(async (request) => {
    if (request.method === "agent.wait") {
      return { status: "pending" };
    }
    return {};
  });
afterAll(() => gatewayCall.mockRestore());

vi.mock("../../../infra/agent-events.js", () => ({
  getAgentEventLifecycleGeneration: () => "test-generation",
  isAgentEventLifecycleGenerationCurrent: (generation: string) => generation === "test-generation",
  registerAgentEventLifecycleRotationHandler: vi.fn(),
  onAgentEvent: vi.fn((handler: typeof lifecycleHandler) => {
    lifecycleHandler = handler;
    return noop;
  }),
}));

vi.mock("../../../config/config.js", () => ({
  getRuntimeConfig: vi.fn(() => ({
    agents: { defaults: { subagents: { archiveAfterMinutes: 0 } } },
  })),
}));

vi.mock("../../../config/sessions.js", () => {
  return {
    loadSessionStore: vi.fn(() => sessionStore),
    resolveAgentIdFromSessionKey: (key: string) => {
      const match = key.match(/^agent:([^:]+)/);
      return match?.[1] ?? "main";
    },
    resolveMainSessionKey: () => "agent:main:main",
    resolveSessionStorePathCore: () => "/tmp/test-store",
    updateSessionStore: vi.fn(),
  };
});

vi.mock("../../../config/sessions/session-accessor.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../config/sessions/session-accessor.js")>()),
  listSessionEntriesReadOnly: () =>
    Object.entries(sessionStore).map(([sessionKey, entry]) => ({ sessionKey, entry })),
  loadSessionEntry: (scope: { sessionKey: string }) => sessionStore[scope.sessionKey],
  loadSessionEntryReadOnly: (scope: { sessionKey: string }) => sessionStore[scope.sessionKey],
  patchSessionEntryCore: async () => null,
}));

// Controller reservation reads use the same synthetic requester as lifecycle reads.
vi.mock("../../../config/sessions/session-entry-read-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../../config/sessions/session-entry-read-runtime.js")
  >()),
  ...(await import("./subagent-registry.mock-state.test-support.js")).createSessionEntryReadMocks(
    sessionStore,
  ),
}));

const announceSpy = vi.fn(
  async (_params: unknown): Promise<"delivered" | "undelivered"> => "delivered",
);
const runSubagentEndedHookMock = vi.fn(async (_eventValue?: unknown, _ctx?: unknown) => {});
const emitSessionLifecycleEventMock = vi.hoisted(() => vi.fn());
const removeInternalSessionEffectsSessionMock = vi.fn(async (_target?: unknown) => {});

function countMatching<T>(items: readonly T[], predicate: (item: T) => boolean) {
  let count = 0;
  for (const item of items) {
    if (predicate(item)) {
      count += 1;
    }
  }
  return count;
}

const requireRecord = createRequireRecord("record", "expected-label");

function requireSubagentEndedHookCall(runId: string): {
  event: Record<string, unknown>;
  ctx: Record<string, unknown>;
} {
  const call = runSubagentEndedHookMock.mock.calls.find((candidate) => {
    const ctx = candidate[1] as { runId?: string } | undefined;
    return ctx?.runId === runId;
  });
  if (!call) {
    throw new Error(`expected subagent_ended hook call for ${runId}`);
  }
  return {
    event: requireRecord(call[0], `${runId} subagent_ended event`),
    ctx: requireRecord(call[1], `${runId} subagent_ended context`),
  };
}

function requireSessionLifecycleEventCall(label: string): Record<string, unknown> {
  const call = emitSessionLifecycleEventMock.mock.calls[0];
  if (!call) {
    throw new Error(`expected ${label}`);
  }
  return requireRecord(call[0], label);
}

function requireFirstAnnounceCall(): Record<string, unknown> {
  const call = announceSpy.mock.calls[0];
  if (!call) {
    throw new Error("expected announce call");
  }
  return requireRecord(call[0], "announce params");
}

const noopContextEngine = {
  info: { id: "test-context-engine", name: "Test context engine" },
  ingest: async () => ({ ingested: false }),
  assemble: async () => ({ messages: [], estimatedTokens: 0 }),
  compact: async () => ({ ok: true, compacted: false }),
} satisfies ContextEngine;
vi.mock("../announce/subagent-announce.js", () => ({
  captureSubagentCompletionReply: vi.fn(async () => undefined),
  runSubagentAnnounceFlow: announceSpy,
}));

vi.mock("../../../browser-lifecycle-cleanup.js", () => ({
  cleanupBrowserSessionsForLifecycleEnd: vi.fn(async () => {}),
}));

vi.mock("../../../context-engine/init.js", () => ({ ensureContextEnginesInitialized: vi.fn() }));
vi.mock("../../../context-engine/registry.js", () => ({
  resolveContextEngine: vi.fn(async () => noopContextEngine),
}));
// mock-isolation: Steer tests supply registry handles without discovering installed plugins.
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

vi.mock("../../../plugins/hook-runner-global.js", () => ({
  getGlobalHookRunner: vi.fn(() => ({
    hasHooks: (hookName: string) => hookName === "subagent_ended",
    runSubagentEnded: runSubagentEndedHookMock,
  })),
  getGlobalPluginRegistry: vi.fn(() => null),
  hasGlobalHooks: vi.fn((hookName: string) => hookName === "subagent_ended"),
  initializeGlobalHookRunner: vi.fn(),
  resetGlobalHookRunner: vi.fn(),
}));

vi.mock("../../../sessions/session-lifecycle-events.js", async (importOriginal) => {
  const { onSessionIdentityMutation } =
    await importOriginal<typeof import("../../../sessions/session-lifecycle-events.js")>();
  return { emitSessionLifecycleEvent: emitSessionLifecycleEventMock, onSessionIdentityMutation };
});

vi.mock("../../internal-session-effects.js", () => ({
  removeInternalSessionEffectsSession: removeInternalSessionEffectsSessionMock,
}));

describe("subagent registry steer restarts", () => {
  let mod: typeof import("./subagent-registry.test-helpers.js");
  type RegisterSubagentRunInput = Parameters<typeof mod.registerSubagentRun>[0];
  const MAIN_REQUESTER_SESSION_KEY = "agent:main:main";
  const MAIN_REQUESTER_DISPLAY_KEY = "main";

  beforeAll(async () => {
    mod = await import("./subagent-registry.test-helpers.js");
  });

  beforeEach(async () => {
    setRuntimeConfigSnapshot(getRuntimeConfig());
    vi.useRealTimers();
    for (const key of Object.keys(sessionStore)) {
      delete sessionStore[key];
    }
    lifecycleHandler = undefined;
    announceSpy.mockReset();
    announceSpy.mockResolvedValue("delivered");
    runSubagentEndedHookMock.mockReset();
    runSubagentEndedHookMock.mockImplementation(async () => {});
    emitSessionLifecycleEventMock.mockReset();
    removeInternalSessionEffectsSessionMock.mockClear();
    await mod.resetSubagentRegistryForTests({ persist: false });
  });

  const createDeferredAnnounce = () => {
    const entered = createDeferred();
    const delivery = createDeferred<"delivered" | "undelivered">();
    announceSpy.mockImplementationOnce(() => {
      entered.resolve();
      return delivery.promise;
    });
    return { entered: entered.promise, resolve: delivery.resolve };
  };

  const registerCompletionModeRun = (
    runId: string,
    childSessionKey: string,
    task: string,
    options: Partial<Pick<RegisterSubagentRunInput, "spawnMode">> = {},
  ) => {
    return registerRun({
      runId,
      childSessionKey,
      task,
      expectsCompletionMessage: true,
      requesterOrigin: {
        channel: "discord",
        to: "channel:123",
        accountId: "work",
      },
      ...options,
    });
  };

  const registerRun = (
    params: {
      runId: string;
      childSessionKey: string;
      task: string;
      requesterSessionKey?: string;
      requesterDisplayKey?: string;
    } & Partial<
      Pick<RegisterSubagentRunInput, "spawnMode" | "requesterOrigin" | "expectsCompletionMessage">
    >,
  ) => {
    sessionStore[params.childSessionKey] = {
      sessionId: `sess-${params.childSessionKey}`,
      lifecycleRevision: `revision-${params.childSessionKey}`,
      updatedAt: 1,
    };
    return mod.registerSubagentRun({
      runId: params.runId,
      childSessionKey: params.childSessionKey,
      childAgentId: "main",
      sessionEntry: sessionStore[params.childSessionKey],
      requesterSessionKey: params.requesterSessionKey ?? MAIN_REQUESTER_SESSION_KEY,
      requesterDisplayKey: params.requesterDisplayKey ?? MAIN_REQUESTER_DISPLAY_KEY,
      requesterOrigin: params.requesterOrigin,
      task: params.task,
      cleanup: "keep",
      spawnMode: params.spawnMode,
      expectsCompletionMessage: params.expectsCompletionMessage,
    });
  };

  const listMainRuns = () => mod.listSubagentRunsForRequester(MAIN_REQUESTER_SESSION_KEY);

  const observeTerminalPublication = (runId: string) => {
    const committed = createDeferred();
    const stop = subscribeSubagentRunChanges("projection", () => {
      if (mod.getSubagentRunByRunId(runId)?.execution.status === "terminal") {
        committed.resolve();
      }
    });
    onTestFinished(stop);
    return committed.promise;
  };

  const updateRun = (runId: string, amend: (draft: SubagentRunRecord) => void) =>
    mutateSubagentRuns([runId], (rows) => {
      const draft = structuredClone(expectDefined(rows.get(runId), "registered fixture row"));
      amend(draft);
      return { value: draft, postimages: new Map([[runId, draft]]) };
    });

  const emitLifecycleEnd = (
    runId: string,
    data: {
      startedAt?: number;
      endedAt?: number;
      aborted?: boolean;
      error?: string;
      stopReason?: string;
      terminalReply?: { disposition: "visible"; text: string } | { disposition: "empty" };
    } = {},
  ) => {
    lifecycleHandler?.({
      stream: "lifecycle",
      runId,
      data: {
        phase: "end",
        terminalReply: { disposition: "visible", text: "final completion reply" },
        ...data,
      },
    });
  };

  const replaceRunAfterSteer = async (params: {
    previousRunId: string;
    nextRunId: string;
    transcriptTarget?: {
      agentId: string;
      sessionId: string;
      sessionKey: string;
      storePath: string;
    };
    task?: string;
    lifecycleGeneration?: string;
    preserveFrozenResultFallback?: boolean;
  }) => {
    const replaced = await mod.replaceSubagentRunAfterSteerCore({
      previousRunId: params.previousRunId,
      nextRunId: params.nextRunId,
      transcriptTarget: params.transcriptTarget,
      task: params.task,
      lifecycleGeneration: params.lifecycleGeneration,
      preserveFrozenResultFallback: params.preserveFrozenResultFallback,
    });
    expect(replaced).toBe(true);

    const runs = listMainRuns();
    expect(runs).toHaveLength(1);
    const run = expectDefined(runs[0], "replacement run");
    expect(run.runId).toBe(params.nextRunId);
    return run;
  };

  afterEach(async () => {
    vi.useRealTimers();
    await settleSubagentRegistryPersistenceWork();
    announceSpy.mockReset();
    announceSpy.mockResolvedValue("delivered");
    runSubagentEndedHookMock.mockReset();
    runSubagentEndedHookMock.mockImplementation(async () => {});
    emitSessionLifecycleEventMock.mockReset();
    lifecycleHandler = undefined;
    removeInternalSessionEffectsSessionMock.mockClear();
    await mod.resetSubagentRegistryForTests({ persist: false });
    clearRuntimeConfigSnapshot();
  });

  it("honors persisted steer suppression and only announces the replacement run", async () => {
    const settleRootWork = observeRootWork();
    try {
      await registerRun({
        runId: "run-old",
        childSessionKey: "agent:main:subagent:steer",
        task: "initial task",
      });

      const previous = expectDefined(listMainRuns()[0], "registered run");
      expect(previous.runId).toBe("run-old");
      await updateRun(previous.runId, (draft) => {
        draft.suppressAnnounceReason = "steer-restart";
      });
      emitSessionLifecycleEventMock.mockClear();

      emitLifecycleEnd("run-old");

      await settleSubagentRegistryPersistenceWork(() => settleRootWork(true));
      expect(announceSpy).not.toHaveBeenCalled();
      expect(runSubagentEndedHookMock).not.toHaveBeenCalled();
      expect(emitSessionLifecycleEventMock).not.toHaveBeenCalled();

      await replaceRunAfterSteer({
        previousRunId: "run-old",
        nextRunId: "run-new",
      });

      emitLifecycleEnd("run-new");

      await settleSubagentRegistryPersistenceWork(() => settleRootWork(true));
      expect(announceSpy).toHaveBeenCalledTimes(1);
      const matchingCalls = runSubagentEndedHookMock.mock.calls.filter((call) => {
        const ctx = call[1] as { runId?: string } | undefined;
        return ctx?.runId === "run-new";
      });
      expect(matchingCalls).toHaveLength(1);
      const hookCall = requireSubagentEndedHookCall("run-new");
      expect(hookCall.event.runId).toBe("run-new");
      expect(hookCall.ctx.runId).toBe("run-new");

      const announce = requireFirstAnnounceCall();
      expect(announce.childRunId).toBe("run-new");
    } finally {
      await settleRootWork();
    }
  });

  it("defers subagent_ended hook for completion-mode runs until announce delivery resolves", async () => {
    const announce = createDeferredAnnounce();
    await registerCompletionModeRun(
      "run-completion-delayed",
      "agent:main:subagent:completion-delayed",
      "completion-mode task",
    );
    try {
      emitLifecycleEnd("run-completion-delayed");
      await announce.entered;
      expect(announceSpy).toHaveBeenCalledTimes(1);
      expect(runSubagentEndedHookMock).not.toHaveBeenCalled();
      announce.resolve("delivered");
      await settleSubagentRegistryPersistenceWork();
      expect(runSubagentEndedHookMock).toHaveBeenCalledTimes(1);
      const hookCall = requireSubagentEndedHookCall("run-completion-delayed");
      expect(hookCall.event.targetSessionKey).toBe("agent:main:subagent:completion-delayed");
      expect(hookCall.event.reason).toBe("subagent-complete");
      expect(hookCall.event.sendFarewell).toBe(true);
      expect(hookCall.ctx.runId).toBe("run-completion-delayed");
      expect(hookCall.ctx.requesterSessionKey).toBe(MAIN_REQUESTER_SESSION_KEY);
    } finally {
      announce.resolve("delivered");
    }
  });

  it("does not emit subagent_ended on completion for persistent session-mode runs", async () => {
    const announce = createDeferredAnnounce();
    await registerCompletionModeRun(
      "run-persistent-session",
      "agent:main:subagent:persistent-session",
      "persistent session task",
      { spawnMode: "session" },
    );
    expect(listMainRuns()[0]?.archiveAtMs).toBeUndefined();
    try {
      emitLifecycleEnd("run-persistent-session");
      await announce.entered;
      expect(runSubagentEndedHookMock).not.toHaveBeenCalled();
      announce.resolve("delivered");
      await settleSubagentRegistryPersistenceWork();
      expect(runSubagentEndedHookMock).not.toHaveBeenCalled();
      const run = listMainRuns()[0];
      expect(run?.runId).toBe("run-persistent-session");
      expect(run?.cleanupCompletedAt).toBeTypeOf("number");
      expect(run?.endedHookEmittedAt).toBeUndefined();
    } finally {
      announce.resolve("delivered");
    }
  });

  it.each(["turn Stop", "explicit child kill"] as const)(
    "settles a persistent child follow-up after %s",
    async (action) => {
      const childSessionKey = "agent:main:subagent:stopped-followup";
      const settleRootWork = observeRootWork();
      await registerRun({
        runId: "stopped-turn",
        childSessionKey,
        task: "thread follow-up",
        spawnMode: "session",
      });

      if (action === "explicit child kill") {
        const { claimSubagentRunKill } = await import("./subagent-registry.js");
        const session = sessionStore[childSessionKey];
        expect(
          await claimSubagentRunKill({
            runId: "stopped-turn",
            expected: expectDefined(mod.getSubagentRunByRunId("stopped-turn"), "retained child"),
            sessionId: session.sessionId,
            sessionLifecycleRevision: session.lifecycleRevision,
          }),
        ).toBeDefined();
      }
      const committed = observeTerminalPublication("stopped-turn");
      emitLifecycleEnd("stopped-turn", {
        aborted: true,
        stopReason: "rpc",
        terminalReply: { disposition: "empty" },
      });
      await committed;
      vi.setSystemTime(Date.now() + 5 * 60_000);
      await mod.testing.sweepOnceForTests();
      await settleSubagentRegistryPersistenceWork(() => settleRootWork());

      if (action === "explicit child kill") {
        expect(runSubagentEndedHookMock).toHaveBeenCalledTimes(1);
        expect(requireSubagentEndedHookCall("stopped-turn").event).toMatchObject({
          targetSessionKey: childSessionKey,
          outcome: "killed",
          sendFarewell: true,
        });
        return;
      }
      expect(runSubagentEndedHookMock).not.toHaveBeenCalled();
      expect(mod.getSubagentRunByRunId("stopped-turn")).toMatchObject({
        childSessionKey,
        endedReason: "subagent-killed",
        execution: { status: "terminal" },
      });
      expect(
        await mod.replaceSubagentRunAfterSteerCore({
          previousRunId: "stopped-turn",
          nextRunId: "later-turn",
          sessionEntry: sessionStore[childSessionKey],
          preserveCompletedRun: true,
        }),
      ).toBe(true);
    },
  );

  it("clears terminal state and preserves cumulative timing after steer restart", async () => {
    await registerRun({
      runId: "run-terminal-state-old",
      childSessionKey: "agent:main:subagent:terminal-state",
      task: "terminal state",
    });
    const previous = expectDefined(listMainRuns()[0], "registered run");
    const endedAt = Date.now();
    const startedAt = endedAt - 120_000;
    await updateRun(previous.runId, (draft) => {
      draft.endedHookEmittedAt = endedAt;
      draft.endedReason = "subagent-error";
      draft.execution = { status: "terminal", startedAt, endedAt, outcome: { status: "error" } };
      draft.sessionStartedAt = startedAt;
      draft.accumulatedRuntimeMs = 0;
      draft.completion = { required: true, resultText: "stale completion", capturedAt: endedAt };
      draft.cleanupCompletedAt = endedAt;
      draft.cleanupHandled = true;
      draft.archiveAtMs = endedAt;
      draft.delivery = {
        status: "suspended",
        enqueuedAt: endedAt,
        deliveredAt: endedAt,
        announcedAt: endedAt,
        lastDropReason: "sink_unavailable",
        lastError: "gateway request timeout for agent",
        payload: {
          childRunId: draft.runId,
          childSessionKey: draft.childSessionKey,
          requesterSessionKey: draft.requesterSessionKey,
          requesterDisplayKey: draft.requesterDisplayKey,
          task: draft.task,
          endedAt,
        },
        suspendedAt: endedAt,
        suspendedReason: "expiry",
      };
    });

    const run = await replaceRunAfterSteer({
      previousRunId: previous.runId,
      nextRunId: "run-terminal-state-new",
      lifecycleGeneration: "test-generation",
    });
    expect(run.task).toBe(previous.task);
    expect(mod.getSubagentSessionStartedAt(run)).toBe(startedAt);
    expect(run.accumulatedRuntimeMs).toBe(120_000);
    expect(
      mod.getSubagentSessionRuntimeMs(
        run,
        expectDefined(run.execution.startedAt, "replacement start") + 30_000,
      ),
    ).toBe(150_000);
    expect(run.execution).toMatchObject({
      status: "running",
      lifecycleGeneration: "test-generation",
    });
    for (const key of ["endedHookEmittedAt", "endedReason", "cleanupCompletedAt"] as const) {
      expect(run[key], key).toBeUndefined();
    }
    expect(run.execution.endedAt).toBeUndefined();
    expect(run.completion?.resultText).toBeUndefined();
    expect(run.completion?.capturedAt).toBeUndefined();
    expect(run.cleanupHandled).toBe(false);
    expect(run.archiveAtMs).toBeUndefined();
    expect(run.delivery).toEqual({ status: "pending" });

    const settleRootWork = observeRootWork();
    const terminalPublished = observeTerminalPublication(run.runId);
    try {
      emitLifecycleEnd(run.runId);
      await terminalPublished;
      await settleRootWork(true);
      const hookCall = requireSubagentEndedHookCall(run.runId);
      expect(hookCall.event.runId).toBe(run.runId);
      expect(hookCall.ctx.runId).toBe(run.runId);
      expect(requireSessionLifecycleEventCall("replacement lifecycle event")).toMatchObject({
        sessionKey: previous.childSessionKey,
        reason: "subagent-status",
      });
    } finally {
      await settleRootWork();
    }
  });

  it("updates task to the dispatched steer message when provided", async () => {
    // Restart recovery must redispatch the steer instruction, not the original task.
    await registerRun({
      runId: "run-steer-task-old",
      childSessionKey: "agent:main:subagent:steer-task",
      task: "original pre-steer task",
    });

    const previous = listMainRuns()[0];
    expect(previous?.runId).toBe("run-steer-task-old");
    expect(previous?.taskRunId).toBe("run-steer-task-old");
    expect(previous?.generation).toBe(1);

    const run = expectDefined(
      await replaceRunAfterSteer({
        previousRunId: "run-steer-task-old",
        nextRunId: "run-steer-task-new",
        task: "new steer instruction from user",
      }),
      'replaceRunAfterSteer({ previousRunId: "run-steer-task-old", nextRunId... test invariant',
    );

    expect(run.task).toBe("new steer instruction from user");
    expect(run.taskRunId).toBe("run-steer-task-old");
    expect(run.generation).toBe(2);
  });

  it("rejects a replacement owned by a retired Gateway lifecycle", async () => {
    await registerRun({
      runId: "run-retired-generation-old",
      childSessionKey: "agent:main:subagent:retired-generation",
      task: "keep the current owner",
    });

    expect(
      await mod.replaceSubagentRunAfterSteerCore({
        previousRunId: "run-retired-generation-old",
        nextRunId: "run-retired-generation-new",
        lifecycleGeneration: "retired-generation",
      }),
    ).toBe(false);
    expect(listMainRuns()).toEqual([
      expect.objectContaining({ runId: "run-retired-generation-old" }),
    ]);
  });

  it("preserves frozen completion as fallback when replacing for wake continuation", async () => {
    await registerRun({
      runId: "run-wake-old",
      childSessionKey: "agent:main:subagent:wake",
      task: "wake result fallback",
    });

    const previous = listMainRuns()[0];
    expect(previous?.runId).toBe("run-wake-old");
    await updateRun(expectDefined(previous, "registered run").runId, (draft) => {
      draft.completion = {
        required: true,
        resultText: "final summary before wake",
        capturedAt: 1234,
      };
    });

    const replaced = await mod.replaceSubagentRunAfterSteerCore({
      previousRunId: "run-wake-old",
      nextRunId: "run-wake-new",
      preserveFrozenResultFallback: true,
    });
    expect(replaced).toBe(true);

    const run = listMainRuns().find((entry) => entry.runId === "run-wake-new");
    if (!run) {
      throw new Error("expected wake replacement run");
    }
    expect(run.completion?.resultText).toBeUndefined();
    expect(run.completion?.fallbackResultText).toBe("final summary before wake");
    expect(run.completion?.fallbackCapturedAt).toBe(1234);
  });

  it("retries deferred parent cleanup after a descendant announces", async () => {
    let parentAttempts = 0;
    announceSpy.mockImplementation(async (params: unknown) => {
      const typed = params as { childRunId?: string };
      if (typed.childRunId === "run-parent") {
        parentAttempts += 1;
        return parentAttempts >= 2 ? "delivered" : "undelivered";
      }
      return "delivered";
    });

    await registerRun({
      runId: "run-parent",
      childSessionKey: "agent:main:subagent:parent",
      task: "parent task",
    });
    await registerRun({
      runId: "run-child",
      childSessionKey: "agent:main:subagent:parent:subagent:child",
      requesterSessionKey: "agent:main:subagent:parent",
      requesterDisplayKey: "parent",
      task: "child task",
    });

    const settleRootWork = observeRootWork();
    const parentPublished = observeTerminalPublication("run-parent");
    const childPublished = observeTerminalPublication("run-child");
    try {
      emitLifecycleEnd("run-parent");
      await parentPublished;
      await settleRootWork(true);
      const initialChildRunIds = announceSpy.mock.calls.map(
        (call) => ((call[0] ?? {}) as { childRunId?: string }).childRunId,
      );
      expect(countMatching(initialChildRunIds, (id) => id === "run-parent")).toBe(1);

      emitLifecycleEnd("run-child");
      await childPublished;
      await settleRootWork(true);
      {
        const childRunIds = announceSpy.mock.calls.map(
          (call) => ((call[0] ?? {}) as { childRunId?: string }).childRunId,
        );
        expect(countMatching(childRunIds, (id) => id === "run-parent")).toBe(2);
        expect(countMatching(childRunIds, (id) => id === "run-child")).toBe(1);
      }

      const childRunIds = announceSpy.mock.calls.map(
        (call) => ((call[0] ?? {}) as { childRunId?: string }).childRunId,
      );
      expect(countMatching(childRunIds, (id) => id === "run-parent")).toBe(2);
      expect(countMatching(childRunIds, (id) => id === "run-child")).toBe(1);
    } finally {
      await settleRootWork();
    }
  });

  describe("graceful restart resume", () => {
    const childSessionKey = "agent:main:subagent:restart-resume";
    const keepForRestartResume = async (attachmentId?: string) => {
      await registerCompletionModeRun("run-interrupted", childSessionKey, "resumable task");
      // Graceful shutdown wrote this child's own resume marker with its saved requester.
      Object.assign(sessionStore[childSessionKey]!, {
        resumeAfterRestart: {
          sourceRunId: "run-interrupted",
          operatorSource: {
            kind: "channel-owner",
            sender: { channelId: "discord", accountId: "work", senderId: "111" },
          },
        },
      });
      // Shutdown aborts the child for the restart; restart resume owns its row.
      emitLifecycleEnd("run-interrupted", { aborted: true, stopReason: "restart" });
      await settleSubagentRegistryPersistenceWork();
      expect(announceSpy).not.toHaveBeenCalled();
      expect(mod.getSubagentRunByRunId("run-interrupted")?.execution.endedAt).toBeUndefined();
      // The next Gateway lifetime starts.
      await updateRun("run-interrupted", (draft) => {
        draft.execution.lifecycleGeneration = "previous-gateway";
        draft.attachmentId = attachmentId;
      });
    };

    it("wakes the parent once, with the resumed run's result", async () => {
      const settleRootWork = observeRootWork();
      using removeAttachments = vi.spyOn(
        attachmentCleanup,
        "cleanupMaterializedSubagentAttachments",
      );
      const attachmentId = "f566e64f-9288-4ba0-bd5c-a07aaedcadc0";
      try {
        await keepForRestartResume(attachmentId);

        await expect(
          mod.adoptRestartRetainedSubagentRun({ childSessionKey, runId: "run-resumed" }),
        ).resolves.toBe(true);
        expect(listMainRuns().map((run) => run.runId)).toEqual(["run-resumed"]);
        expect(removeAttachments).not.toHaveBeenCalled();
        emitLifecycleEnd("run-resumed");

        await settleSubagentRegistryPersistenceWork(() => settleRootWork(true));
        expect(removeAttachments).toHaveBeenCalledWith(
          expect.objectContaining({ childSessionKey, attachmentId }),
        );
        expect(announceSpy).toHaveBeenCalledTimes(1);
        expect(requireFirstAnnounceCall().childRunId).toBe("run-resumed");
      } finally {
        await settleRootWork();
      }
    });

    it("settles the kept row once as interrupted when the resume is refused", async () => {
      const settleRootWork = observeRootWork();
      try {
        await keepForRestartResume();
        // Startup cleared the marker after the refused admission.
        Object.assign(sessionStore[childSessionKey]!, { resumeAfterRestart: undefined });

        await mod.settleRestartRetainedSubagentRun(childSessionKey);
        await mod.settleRestartRetainedSubagentRun(childSessionKey);

        await settleSubagentRegistryPersistenceWork(() => settleRootWork(true));
        expect(announceSpy).toHaveBeenCalledTimes(1);
        expect(mod.getSubagentRunByRunId("run-interrupted")?.execution).toMatchObject({
          status: "terminal",
          outcome: { status: "error", error: expect.stringContaining("The Gateway restarted") },
        });
      } finally {
        await settleRootWork();
      }
    });

    it("still settles a crash-interrupted child once without a resume marker", async () => {
      await registerCompletionModeRun("run-crashed", childSessionKey, "crashed task");
      await updateRun("run-crashed", (draft) => {
        draft.execution.lifecycleGeneration = "previous-gateway";
      });
      const complete = vi.fn(async () => {});
      const entry = expectDefined(mod.getSubagentRunByRunId("run-crashed"), "crashed row");

      await expect(
        settleRestartInterruptedSubagentRun({
          runId: entry.runId,
          entry,
          complete,
          processStartedAt: Number.POSITIVE_INFINITY,
        }),
      ).resolves.toBe(true);
      expect(complete).toHaveBeenCalledOnce();
    });

    it("adopts a yielded child kept for graceful restart resume and wakes the parent once", async () => {
      const settleRootWork = observeRootWork();
      try {
        await registerCompletionModeRun("run-yielded", childSessionKey, "yielded exec task");
        await updateRun("run-yielded", (draft) => {
          markSubagentRunPausedAfterYield({ entry: draft, endedAt: Date.now() - 1_000 });
          draft.execution.lifecycleGeneration = "previous-gateway";
        });
        Object.assign(sessionStore[childSessionKey]!, {
          resumeAfterRestart: {
            sourceRunId: "run-yielded",
            operatorSource: {
              kind: "channel-owner",
              sender: { channelId: "telegram", accountId: "default", senderId: "111" },
            },
          },
        });

        await expect(
          mod.adoptRestartRetainedSubagentRun({ childSessionKey, runId: "run-yielded-resumed" }),
        ).resolves.toBe(true);
        const adopted = mod.getSubagentRunByRunId("run-yielded-resumed");
        expect(adopted?.pauseReason).toBeUndefined();
        expect(adopted?.execution.status).toBe("running");

        emitLifecycleEnd("run-yielded-resumed");
        await settleSubagentRegistryPersistenceWork(() => settleRootWork(true));
        expect(announceSpy).toHaveBeenCalledTimes(1);
        expect(requireFirstAnnounceCall().childRunId).toBe("run-yielded-resumed");
      } finally {
        await settleRootWork();
      }
    });

    it("settles a yielded child once when its graceful restart resume is refused", async () => {
      const settleRootWork = observeRootWork();
      try {
        await registerCompletionModeRun(
          "run-yielded-refused",
          childSessionKey,
          "yielded refused task",
        );
        await updateRun("run-yielded-refused", (draft) => {
          markSubagentRunPausedAfterYield({ entry: draft, endedAt: Date.now() - 1_000 });
          draft.execution.lifecycleGeneration = "previous-gateway";
        });
        Object.assign(sessionStore[childSessionKey]!, { resumeAfterRestart: undefined });

        await mod.settleRestartRetainedSubagentRun(childSessionKey);
        await mod.settleRestartRetainedSubagentRun(childSessionKey);

        await settleSubagentRegistryPersistenceWork(() => settleRootWork(true));
        expect(announceSpy).toHaveBeenCalledTimes(1);
        expect(mod.getSubagentRunByRunId("run-yielded-refused")?.execution).toMatchObject({
          status: "terminal",
          outcome: {
            status: "error",
            error: "Descendant completion can no longer continue this yielded requester.",
          },
        });
      } finally {
        await settleRootWork();
      }
    });
  });
});
