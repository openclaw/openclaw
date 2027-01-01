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

function announcementCount(runId: string) {
  return announceSpy.mock.calls.filter(
    ([params]) => (params as { childRunId?: string } | undefined)?.childRunId === runId,
  ).length;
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

function expectOnlyAnnouncement(runId: string) {
  expect(announceSpy).toHaveBeenCalledTimes(1);
  expect(announceSpy.mock.calls[0]?.[0]).toMatchObject({ childRunId: runId });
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
    runSubagentEndedHookMock.mockReset();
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
    params: Pick<RegisterSubagentRunInput, "runId" | "childSessionKey" | "task"> &
      Partial<
        Pick<
          RegisterSubagentRunInput,
          | "requesterSessionKey"
          | "requesterDisplayKey"
          | "spawnMode"
          | "requesterOrigin"
          | "expectsCompletionMessage"
        >
      >,
  ) => {
    sessionStore[params.childSessionKey] = {
      sessionId: `sess-${params.childSessionKey}`,
      lifecycleRevision: `revision-${params.childSessionKey}`,
      updatedAt: 1,
    };
    return mod.registerSubagentRun({
      childAgentId: "main",
      sessionEntry: sessionStore[params.childSessionKey],
      requesterSessionKey: MAIN_REQUESTER_SESSION_KEY,
      requesterDisplayKey: MAIN_REQUESTER_DISPLAY_KEY,
      cleanup: "keep",
      ...params,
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

  const replaceRunAfterSteer = async (
    params: Parameters<typeof mod.replaceSubagentRunAfterSteerCore>[0],
  ) => {
    const replaced = await mod.replaceSubagentRunAfterSteerCore(params);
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
      expectOnlyAnnouncement("run-new");
      const matchingCalls = runSubagentEndedHookMock.mock.calls.filter((call) => {
        const ctx = call[1] as { runId?: string } | undefined;
        return ctx?.runId === "run-new";
      });
      expect(matchingCalls).toHaveLength(1);
      const hookCall = requireSubagentEndedHookCall("run-new");
      expect(hookCall.event.runId).toBe("run-new");
      expect(hookCall.ctx.runId).toBe("run-new");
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
      expect(emitSessionLifecycleEventMock.mock.calls[0]?.[0]).toMatchObject({
        sessionKey: previous.childSessionKey,
        reason: "subagent-status",
      });
    } finally {
      await settleRootWork();
    }
  });

  it("updates task to the dispatched steer message when provided", async () => {
    await registerRun({
      runId: "run-steer-task-old",
      childSessionKey: "agent:main:subagent:steer-task",
      task: "original pre-steer task",
    });

    const previous = listMainRuns()[0];
    expect(previous?.runId).toBe("run-steer-task-old");
    expect(previous?.taskRunId).toBe("run-steer-task-old");
    expect(previous?.generation).toBe(1);

    const run = await replaceRunAfterSteer({
      previousRunId: "run-steer-task-old",
      nextRunId: "run-steer-task-new",
      task: "new steer instruction from user",
    });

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

    const run = await replaceRunAfterSteer({
      previousRunId: "run-wake-old",
      nextRunId: "run-wake-new",
      preserveFrozenResultFallback: true,
    });
    expect(run.completion?.resultText).toBeUndefined();
    expect(run.completion?.fallbackResultText).toBe("final summary before wake");
    expect(run.completion?.fallbackCapturedAt).toBe(1234);
  });

  it("carries a held reply when a restart replaces the running continuation", async () => {
    await registerRun({
      runId: "run-held-old",
      childSessionKey: "agent:main:subagent:held",
      task: "held reply",
    });
    await updateRun("run-held-old", (draft) => {
      draft.completion = { required: true, resultText: "early answer", capturedAt: 1234 };
    });

    const run = await replaceRunAfterSteer({
      previousRunId: "run-held-old",
      nextRunId: "run-held-new",
    });
    expect(run.completion).toMatchObject({ resultText: "early answer", capturedAt: 1234 });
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
      expect(announcementCount("run-parent")).toBe(1);

      emitLifecycleEnd("run-child");
      await childPublished;
      await settleRootWork(true);
      expect(announcementCount("run-parent")).toBe(2);
      expect(announcementCount("run-child")).toBe(1);
    } finally {
      await settleRootWork();
    }
  });

  describe("graceful restart resume", () => {
    const childSessionKey = "agent:main:subagent:restart-resume";
    const keepForRestartResume = async (attachmentId?: string) => {
      await registerCompletionModeRun("run-interrupted", childSessionKey, "resumable task");
      Object.assign(sessionStore[childSessionKey]!, {
        resumeAfterRestart: {
          sourceRunId: "run-interrupted",
          operatorSource: {
            kind: "channel-owner",
            sender: { channelId: "discord", accountId: "work", senderId: "111" },
          },
        },
      });
      emitLifecycleEnd("run-interrupted", { aborted: true, stopReason: "restart" });
      await settleSubagentRegistryPersistenceWork();
      expect(announceSpy).not.toHaveBeenCalled();
      expect(mod.getSubagentRunByRunId("run-interrupted")?.execution.endedAt).toBeUndefined();
      await updateRun("run-interrupted", (draft) => {
        draft.execution.lifecycleGeneration = "previous-gateway";
        draft.attachmentId = attachmentId;
      });
    };

    const keepYieldedRun = async () => {
      await registerCompletionModeRun("run-yielded", childSessionKey, "yielded exec task");
      await updateRun("run-yielded", (draft) => {
        markSubagentRunPausedAfterYield({ entry: draft, endedAt: Date.now() - 1_000 });
        draft.execution.lifecycleGeneration = "previous-gateway";
      });
    };

    const expectRefusedResume = async (
      runId: string,
      error: unknown,
      settleRootWork: ReturnType<typeof observeRootWork>,
    ) => {
      Object.assign(sessionStore[childSessionKey]!, { resumeAfterRestart: undefined });
      await mod.settleRestartRetainedSubagentRun(childSessionKey);
      await mod.settleRestartRetainedSubagentRun(childSessionKey);
      await settleSubagentRegistryPersistenceWork(() => settleRootWork(true));
      expect(announceSpy).toHaveBeenCalledTimes(1);
      expect(mod.getSubagentRunByRunId(runId)?.execution).toMatchObject({
        status: "terminal",
        outcome: { status: "error", error },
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
        expectOnlyAnnouncement("run-resumed");
      } finally {
        await settleRootWork();
      }
    });

    it.each(["run", "session incarnation"] as const)(
      "keeps a row with its own run when another %s resumes",
      async (difference) => {
        await keepForRestartResume();
        await expect(
          mod.adoptRestartRetainedSubagentRun({
            childSessionKey,
            runId: "run-resumed",
            ...(difference === "run"
              ? { interruptedRunId: "newer-run" }
              : {
                  interruptedRunId: "run-interrupted",
                  sessionEntry: { sessionId: "replacement-session" },
                }),
          }),
        ).resolves.toBe(false);
        expect(listMainRuns()).toMatchObject([
          { runId: "run-interrupted", execution: { status: "running" } },
        ]);
        emitLifecycleEnd("run-resumed");
        await settleSubagentRegistryPersistenceWork();
        expect(announceSpy).not.toHaveBeenCalled();
      },
    );

    it("resumes every helper of one paused parent when their resumes overlap", async () => {
      const settleRootWork = observeRootWork();
      const batchRunIds = ["helper-1", "helper-2", "helper-3"];
      const keyOf = (runId: string) => `agent:main:subagent:${runId}`;
      const resumedIds = batchRunIds.map((runId) => `${runId}-resumed`);
      try {
        for (const runId of batchRunIds) {
          await registerCompletionModeRun(runId, keyOf(runId), `${runId} task`);
        }
        for (const runId of batchRunIds) {
          await updateRun(runId, (draft) => {
            draft.execution.lifecycleGeneration = "previous-gateway";
            draft.requesterSettleWake = {
              status: "pending",
              attemptCount: 0,
              batchRunIds,
              rearmGeneration: 1,
              requesterYieldBatch: true,
            };
          });
        }

        const resumed = await Promise.allSettled(
          batchRunIds.map((runId) =>
            mod.adoptRestartRetainedSubagentRun({
              childSessionKey: keyOf(runId),
              runId: `${runId}-resumed`,
            }),
          ),
        );

        expect(resumed).toEqual(batchRunIds.map(() => ({ status: "fulfilled", value: true })));
        const runs = listMainRuns();
        expect(runs.map((run) => run.runId).toSorted()).toEqual(resumedIds);
        for (const run of runs) {
          expect(run.execution.status).toBe("running");
          expect(run.requesterSettleWake?.batchRunIds).toEqual(resumedIds);
        }
      } finally {
        await settleRootWork();
      }
    });

    it("settles the kept row once as interrupted when the resume is refused", async () => {
      const settleRootWork = observeRootWork();
      try {
        await keepForRestartResume();
        await expectRefusedResume(
          "run-interrupted",
          expect.stringContaining("The Gateway restarted"),
          settleRootWork,
        );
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
        await keepYieldedRun();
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
        expectOnlyAnnouncement("run-yielded-resumed");
      } finally {
        await settleRootWork();
      }
    });

    it("settles a yielded child once when its graceful restart resume is refused", async () => {
      const settleRootWork = observeRootWork();
      try {
        await keepYieldedRun();
        await expectRefusedResume(
          "run-yielded",
          "Descendant completion can no longer continue this yielded requester.",
          settleRootWork,
        );
      } finally {
        await settleRootWork();
      }
    });
  });
});
