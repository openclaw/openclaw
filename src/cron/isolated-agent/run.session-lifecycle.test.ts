import path from "node:path";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { afterAll, beforeEach, describe, expect, it, vi, assert } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import { resolvePreparedRunAdmission } from "../../agents/admitted-run-context.js";
import type { RunCliAgentParams } from "../../agents/cli-runner/types.js";
import { createAttemptNestedToolActivityState } from "../../agents/embedded-agent-runner/run/attempt-nested-tool-activity.js";
import { prepareEmbeddedAttemptStream } from "../../agents/embedded-agent-runner/run/attempt-stream-prepare.js";
import type { RunEmbeddedAgentInternalParams } from "../../agents/embedded-agent-runner/run/internal-params.js";
import type { RunEmbeddedAgentParams } from "../../agents/embedded-agent-runner/run/params.js";
import { clearTestEmbeddedRun as clearActiveEmbeddedRun } from "../../agents/embedded-agent-runner/runs.test-support.js";
import { createStubSessionHarness } from "../../agents/embedded-agent-subscribe.e2e-harness.js";
import { FailoverError } from "../../agents/failover-error.js";
import { GENERIC_EXTERNAL_RUN_FAILURE_TEXT } from "../../agents/failover/user-copy.js";
import { AgentHarnessPreflightError } from "../../agents/harness/errors.js";
import { createAgentRunRestartAbortError } from "../../agents/run-termination.js";
import { AuthStorage } from "../../agents/sessions/auth-storage.js";
import { ModelRegistry } from "../../agents/sessions/model-registry.js";
import { makeAssistantMessageFixture } from "../../agents/test-helpers/assistant-message-fixtures.js";
import { makeProviderModelFixture } from "../../agents/test-helpers/provider-model-fixture.js";
import { setReplyPayloadMetadata } from "../../auto-reply/reply-payload.js";
import {
  createChatRunState,
  createSessionEventSubscriberRegistry,
  createSessionMessageSubscriberRegistry,
} from "../../gateway/server-chat-state.js";
import { subscribeAgentEvents } from "../../gateway/server-chat.agent-events.test-helpers.js";
import {
  createAgentEventHandler,
  type AgentEventHandlerOptions,
} from "../../gateway/server-chat.js";
import {
  clearAgentRunContext,
  getAgentRunContextOwnership,
} from "../../infra/agent-run-registry.js";
import { createDiagnosticEmbeddedRunOwner } from "../../logging/diagnostic-run-activity.js";
import * as diagnostic from "../../logging/diagnostic.js";
import { getGlobalHookRunner } from "../../plugins/hook-runner-global.js";
import {
  getCurrentSessionControllerOwner,
  interruptSessionControllerEffects,
  isSessionControllerWorkActive,
  runSessionMutation,
} from "../../sessions/session-controller.lifecycle.js";
import type { UserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.types.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { makeIsolatedAgentJobFixture, makeIsolatedAgentParamsFixture } from "./job-fixtures.js";
import {
  dispatchCronDeliveryMock,
  isCliProviderMock,
  loadRunCronIsolatedAgentTurn,
  loadSessionEntryMock,
  callGatewayMock,
  makeCronSession,
  makeCronSessionEntry,
  mockRunCronFallbackPassthrough,
  patchSessionEntryMock,
  preflightCronModelProviderMock,
  resetRunCronIsolatedAgentTurnHarness,
  resolveCronSessionMock,
  resolveAllowedModelRefMock,
  resolveCronDeliveryPlanMock,
  resolveCronPayloadOutcomeMock,
  resolveDeliveryTargetMock,
  runEmbeddedAgentMock,
  runCliAgentMock,
  runWithModelFallbackMock,
  resolveConfiguredModelRefMock,
  resolveAgentModelFallbacksOverrideMock,
} from "./run.test-harness.js";

const runCronIsolatedAgentTurn = await loadRunCronIsolatedAgentTurn();
const accessor = await vi.importActual<typeof import("../../config/sessions/session-accessor.js")>(
  "../../config/sessions/session-accessor.js",
);
const inMemoryStorePath = "/tmp/store.json";

function makePersistentCronParams(sessionKey: string) {
  return makeIsolatedAgentParamsFixture({
    agentId: "main",
    sessionKey,
    job: makeIsolatedAgentJobFixture({
      sessionTarget: `session:${sessionKey}`,
      delivery: { mode: "none" },
    }),
  });
}

function seedPersistentSession(sessionKey: string, sessionId: string) {
  const initialSessionEntry = makeCronSessionEntry({ sessionId });
  resolveCronSessionMock.mockReturnValue(
    makeCronSession({
      store: { [sessionKey]: { ...initialSessionEntry } },
      initialSessionEntry,
      isNewSession: false,
      sessionEntry: { ...initialSessionEntry },
    }),
  );
  loadSessionEntryMock.mockReturnValue({ ...initialSessionEntry });
  return initialSessionEntry;
}

describe("runCronIsolatedAgentTurn session lifecycle", () => {
  const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-cron-prompt-provenance-");
  beforeEach(() => {
    resetRunCronIsolatedAgentTurnHarness();
    mockRunCronFallbackPassthrough();
  });

  it.each([
    [false, false, false],
    [true, false, false],
    [false, true, false],
    [false, false, true],
  ] as const)(
    "settles restart cleanup (restart again: %s, after prompt: %s, manual: %s)",
    async (restartAgain, afterPrompt, manualInterruption) => {
      const actualSession = await vi.importActual<typeof import("./session.js")>("./session.js");
      dispatchCronDeliveryMock.mockImplementation(
        (await vi.importActual<typeof import("./delivery-dispatch.js")>("./delivery-dispatch.js"))
          .dispatchCronDelivery,
      );
      resolveCronSessionMock.mockImplementation(actualSession.prepareCronSession);
      loadSessionEntryMock.mockImplementation(actualSession.loadCronSessionEntryLatest);
      const storePath = path.join(sessionDirs.make(), "openclaw-agent.sqlite");
      const jobId = "restart-resume";
      const baseKey = `agent:main:cron:${jobId}`;
      const run = (state?: Record<string, unknown>, manualRun?: boolean, deleteAfterRun = true) =>
        runCronIsolatedAgentTurn(
          makeIsolatedAgentParamsFixture({
            agentId: "main",
            cfg: { session: { store: storePath } },
            sessionKey: `cron:${jobId}`,
            trigger: "cron",
            manualRun,
            job: makeIsolatedAgentJobFixture({
              id: jobId,
              deleteAfterRun,
              delivery: { mode: "none" },
              ...(state ? { state: state as never } : {}),
            }),
          }),
        );
      runEmbeddedAgentMock.mockResolvedValue({
        payloads: [{ text: "ok" }],
        meta: { durationMs: 1 },
      });
      if (afterPrompt) {
        dispatchCronDeliveryMock.mockRejectedValueOnce(createAgentRunRestartAbortError());
      } else {
        runEmbeddedAgentMock.mockRejectedValueOnce(createAgentRunRestartAbortError());
      }

      const aborted = await run(undefined, manualInterruption);
      expect(aborted.interruptedByRestart).toBe(true);
      expect(aborted.sessionId).toBeTruthy();
      if (manualInterruption) {
        expect(callGatewayMock).toHaveBeenCalledWith(
          expect.objectContaining({
            method: "sessions.delete",
            params: expect.objectContaining({ expectedSessionId: aborted.sessionId }),
          }),
        );
        return;
      }
      expect(
        accessor.loadSessionEntry({
          agentId: "main",
          storePath,
          sessionKey: `${baseKey}:run:${aborted.sessionId}`,
        })?.cronRunContinuation,
      ).toMatchObject({ phase: "ready", basePersisted: false });
      expect(callGatewayMock).not.toHaveBeenCalledWith(
        expect.objectContaining({ method: "sessions.delete" }),
      );

      const manual = await run({ restartRetryConsumed: true }, true, false);
      expect(manual.status).toBe("ok");
      expect(manual.sessionId).not.toBe(aborted.sessionId);
      expect(
        accessor.loadSessionEntry({
          agentId: "main",
          storePath,
          sessionKey: `${baseKey}:run:${manual.sessionId}`,
        })?.cronRunContinuation,
      ).toMatchObject({ phase: "ready", basePersisted: true });

      if (restartAgain) {
        runEmbeddedAgentMock.mockRejectedValueOnce(createAgentRunRestartAbortError());
      }
      const resumed = await run({
        restartRetryConsumed: { sessionId: aborted.sessionId! },
      });
      expect(resumed.status).toBe(restartAgain ? "error" : "ok");
      expect(callGatewayMock).toHaveBeenCalledWith(
        expect.objectContaining({
          method: "sessions.delete",
          params: expect.objectContaining({ expectedSessionId: aborted.sessionId }),
        }),
      );
      expect(resumed.sessionId).toBe(aborted.sessionId);
      expect(resumed.sessionKey).toBe(`${baseKey}:run:${aborted.sessionId}`);
      expect(
        accessor.loadSessionEntry({ agentId: "main", storePath, sessionKey: baseKey })
          ?.cronRunContinuation,
      ).toBeUndefined();
    },
  );

  it("keeps the compacted transcript and original run key across a restart", async () => {
    const actual = await vi.importActual<typeof import("./session.js")>("./session.js");
    resolveCronSessionMock.mockImplementation(actual.prepareCronSession);
    loadSessionEntryMock.mockImplementation(actual.loadCronSessionEntryLatest);
    patchSessionEntryMock.mockImplementation(accessor.patchSessionEntryCore);
    const storePath = path.join(sessionDirs.make(), "openclaw-agent.sqlite");
    const run = (state = {}) =>
      runCronIsolatedAgentTurn(
        makeIsolatedAgentParamsFixture({
          agentId: "main",
          cfg: { session: { store: storePath } },
          sessionKey: "cron:report",
          trigger: "cron",
          job: makeIsolatedAgentJobFixture({ id: "report", delivery: { mode: "none" }, state }),
        }),
      );
    const sessionId = "compacted-report";
    runEmbeddedAgentMock.mockImplementationOnce(async (params: RunEmbeddedAgentInternalParams) => {
      assert(params.sessionKey);
      const target = { agentId: "main", storePath, sessionKey: params.sessionKey, sessionId };
      await accessor.patchSessionEntryCore(target, () => ({ sessionId }));
      params.onCompactionAccounting?.({
        kind: "durable",
        count: 1,
        hostCompactionCommitted: true,
        previousSessionId: params.sessionId,
        target,
      });
      throw createAgentRunRestartAbortError();
    });
    const interrupted = await run();
    expect(interrupted.interruptedByRestart).toBe(true);
    expect(interrupted.sessionId).toBe(sessionId);
    runEmbeddedAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "done" }],
      meta: { durationMs: 1 },
    });
    const resumed = await run({
      restartRetryConsumed: { sessionId },
      restartResume: {
        receiptId: "scheduled-report",
        phase: "running",
        sessionId,
        remainingTimeoutMs: 30000,
      },
    });
    expect(resumed.status).toBe("ok");
    expect(runEmbeddedAgentMock.mock.lastCall?.[0]).toMatchObject({
      sessionId,
      sessionKey: interrupted.sessionKey,
    });
  });

  it("keeps attempt timeouts separate from the cron budget across a restart resume", async () => {
    const actualSession = await vi.importActual<typeof import("./session.js")>("./session.js");
    resolveCronSessionMock.mockImplementation(actualSession.prepareCronSession);
    loadSessionEntryMock.mockImplementation(actualSession.loadCronSessionEntryLatest);
    const storePath = path.join(sessionDirs.make(), "openclaw-agent.sqlite");
    const jobId = "restart-timeout";
    const onExecutionStarted = vi.fn();
    const run = (state?: Record<string, unknown>) =>
      runCronIsolatedAgentTurn(
        makeIsolatedAgentParamsFixture({
          agentId: "main",
          cfg: { session: { store: storePath }, agents: { defaults: { timeoutSeconds: 60 } } },
          sessionKey: `cron:${jobId}`,
          trigger: "cron",
          onExecutionStarted,
          job: makeIsolatedAgentJobFixture({
            id: jobId,
            delivery: { mode: "none" },
            ...(state ? { state: state as never } : {}),
          }),
        }),
      );
    runEmbeddedAgentMock.mockImplementation(async (runParams: RunEmbeddedAgentParams) => {
      await runParams.onExecutionStarted?.();
      return { payloads: [{ text: "ok" }], meta: { durationMs: 1 } };
    });
    runEmbeddedAgentMock.mockRejectedValueOnce(createAgentRunRestartAbortError());

    const aborted = await run();
    expect(aborted.interruptedByRestart).toBe(true);
    expect(runEmbeddedAgentMock.mock.lastCall?.[0].timeoutMs).toBe(60_000);

    for (const [remainingTimeoutMs, expected] of [
      [45 * 60_000, 60_000],
      [5_000, 5_000],
    ] as const) {
      runEmbeddedAgentMock.mockRejectedValueOnce(createAgentRunRestartAbortError());
      await run({
        restartResume: {
          receiptId: "receipt",
          sessionId: aborted.sessionId,
          phase: "running",
          remainingTimeoutMs,
        },
      });
      expect(runEmbeddedAgentMock.mock.lastCall?.[0].timeoutMs).toBe(expected);
    }
    const resumed = await run({
      restartResume: {
        receiptId: "receipt",
        sessionId: aborted.sessionId,
        phase: "running",
        remainingTimeoutMs: 45 * 60_000,
      },
    });
    expect(resumed.status).toBe("ok");
    expect(resumed.sessionId).toBe(aborted.sessionId);
    expect(runEmbeddedAgentMock.mock.lastCall?.[0].timeoutMs).toBe(60_000);
    expect(onExecutionStarted).toHaveBeenCalled();
    for (const [info] of onExecutionStarted.mock.calls) {
      expect(info).not.toHaveProperty("timeoutMs");
    }
  });

  it("persists current-session CLI prompt provenance in the detached transcript", async () => {
    const dir = sessionDirs.make();
    const sessionId = "cron-provenance-run";
    const jobId = "daily-monitor";
    const sourceSessionKey = "agent:main:main";
    const runSessionKey = `agent:main:cron:${jobId}:run:${sessionId}`;
    const storePath = path.join(dir, "openclaw-agent.sqlite");
    const sourceEntry = { sessionId: "source-session", updatedAt: 1 };
    await accessor.replaceSessionEntry(
      { agentId: "main", sessionKey: sourceSessionKey, storePath },
      sourceEntry,
    );
    resolveCronSessionMock.mockReturnValue(
      makeCronSession({
        storePath,
        store: { [sourceSessionKey]: sourceEntry },
        sessionEntry: makeCronSessionEntry({ sessionId }),
      }),
    );
    isCliProviderMock.mockReturnValue(true);
    let modelPrompt: string | undefined;
    runCliAgentMock.mockImplementationOnce(
      async (runParams: {
        prompt: string;
        userTurnTranscriptRecorder: UserTurnTranscriptRecorder;
      }) => {
        modelPrompt = runParams.prompt;
        await runParams.userTurnTranscriptRecorder.persistApproved({ cwd: dir });
        return { payloads: [{ text: "Monitor complete" }], meta: { agentMeta: {} } };
      },
    );

    const result = await runCronIsolatedAgentTurn(
      makeIsolatedAgentParamsFixture({
        agentId: "main",
        cfg: { session: { store: storePath } },
        sessionKey: `cron:${jobId}`,
        job: makeIsolatedAgentJobFixture({
          id: jobId,
          name: "Daily monitor",
          sessionTarget: "current",
          sessionKey: sourceSessionKey,
          payload: { kind: "agentTurn", message: "Read REFRESH.md.\n    Keep indentation." },
        }),
      }),
    );

    expect(result.status).toBe("ok");
    expect(result.sessionKey).toBe(runSessionKey);
    expect(modelPrompt).toContain(
      `[cron:${jobId} Daily monitor] Read REFRESH.md.\n    Keep indentation.\nCurrent time:`,
    );
    const entries = (
      await accessor.loadTranscriptEvents({
        agentId: "main",
        sessionId,
        sessionKey: runSessionKey,
        storePath,
      })
    ).filter((entry) => asOptionalRecord(entry)?.type === "message");
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      message: {
        role: "user",
        content: modelPrompt,
        provenance: {
          kind: "internal_system",
          sourceTool: "cron",
          sourcePromptPrefix: `[cron:${jobId} Daily monitor]`,
          jobId,
          runId: sessionId,
          sourceSessionKey: runSessionKey,
        },
      },
    });
    expect(
      (
        await accessor.loadTranscriptEvents({
          agentId: "main",
          sessionId: sourceEntry.sessionId,
          sessionKey: sourceSessionKey,
          storePath,
        })
      ).filter((entry) => asOptionalRecord(entry)?.type === "message"),
    ).toEqual([]);
  });

  it.each(["base", "continuation", "interrupted clear"] as const)(
    "seals only accepted CLI continuity at %s settlement",
    async (failurePoint) => {
      const dir = sessionDirs.make();
      const target = {
        agentId: "main",
        sessionId: `binding-${failurePoint}`,
        sessionKey: "agent:main:cron:binding-settlement",
        storePath: path.join(dir, "openclaw-agent.sqlite"),
      };
      const previousBinding = { sessionId: "previous-native", authProfileId: "anthropic:cli" };
      const nextBinding = { ...previousBinding, sessionId: "next-native" };
      const clearing = failurePoint === "interrupted clear";
      await accessor.replaceSessionEntry(target, {
        sessionId: target.sessionId,
        lifecycleRevision: "binding-revision",
        updatedAt: 1,
        cliSessionBindings: { "claude-cli": previousBinding },
      });
      await accessor.appendTranscriptMessage(target, {
        message: { role: "user", content: "Synthetic cron continuity prompt" },
      });
      const initialSessionEntry = accessor.loadSessionEntry(target);
      if (!initialSessionEntry) {
        throw new Error("Expected the persisted CLI parent before admission");
      }
      resolveCronSessionMock.mockReturnValue(
        makeCronSession({
          storePath: target.storePath,
          store: { [target.sessionKey]: { ...initialSessionEntry } },
          initialSessionEntry,
          isNewSession: false,
          lifecycleRevision: "binding-revision",
          sessionEntry: { ...initialSessionEntry },
        }),
      );
      loadSessionEntryMock.mockImplementation(() => accessor.loadSessionEntry(target));
      isCliProviderMock.mockImplementation((provider) => provider === "claude-cli");
      resolveAllowedModelRefMock.mockReturnValue({
        ref: { provider: "claude-cli", model: "claude-sonnet-4-6" },
      });
      const controller = new AbortController();
      let interrupted = false;
      let cliReturned = false;
      const interrupt = () => {
        interrupted = true;
        controller.abort(new Error("Synthetic binding commit interruption"));
      };
      runCliAgentMock.mockImplementationOnce(async (params: RunCliAgentParams) => {
        expect(params.cliSessionId).toBe(previousBinding.sessionId);
        cliReturned = true;
        return {
          payloads: [{ text: "Synthetic cron answer" }],
          meta: {
            durationMs: 1,
            executionTrace: { runner: "cli" },
            agentMeta: clearing
              ? { sessionId: "", clearCliSessionBinding: true }
              : { sessionId: nextBinding.sessionId, cliSessionBinding: nextBinding },
          },
        };
      });
      const patchWithAbort: typeof accessor.patchSessionEntryCore = (scope, update, options) => {
        const assertCommitAllowed = options?.workerGuard?.assertCurrent;
        return accessor.patchSessionEntryCore(scope, update, {
          ...options,
          ...(assertCommitAllowed
            ? {
                workerGuard: {
                  ...options?.workerGuard,
                  assertCurrent: () => {
                    const isBase = scope.sessionKey === target.sessionKey;
                    if (cliReturned && (failurePoint !== "continuation") === isBase) {
                      interrupt();
                    }
                    assertCommitAllowed();
                  },
                },
              }
            : {}),
        });
      };
      patchSessionEntryMock.mockImplementation(patchWithAbort);

      const result = await runCronIsolatedAgentTurn(
        makeIsolatedAgentParamsFixture({
          agentId: "main",
          cfg: { session: { store: target.storePath } },
          sessionKey: "cron:binding-settlement",
          job: makeIsolatedAgentJobFixture({
            sessionTarget: `session:${target.sessionKey}`,
            delivery: { mode: "none" },
            payload: {
              kind: "agentTurn",
              message: "Synthetic cron continuity prompt",
              model: "claude-cli/claude-sonnet-4-6",
            },
          }),
          abortSignal: controller.signal,
        }),
      );

      expect(interrupted).toBe(true);
      expect(result.status).toBe("error");
      expect(runCliAgentMock).toHaveBeenCalledOnce();
      const acceptedBinding = clearing
        ? undefined
        : failurePoint === "base"
          ? previousBinding
          : nextBinding;
      expect(accessor.loadSessionEntry(target)?.cliSessionBindings?.["claude-cli"]).toEqual(
        acceptedBinding,
      );
      const continuation = accessor.loadSessionEntry({
        ...target,
        sessionKey: `${target.sessionKey}:run:${target.sessionId}`,
      });
      expect(continuation?.cronRunContinuation?.phase).toBe("ready");
      expect(continuation?.cliSessionBindings?.["claude-cli"]).toEqual(acceptedBinding);
    },
  );

  it("protects the isolated cron session throughout async model preparation", async () => {
    const sessionKey = "agent:main:cron:test-job";
    const initialSessionEntry = makeCronSessionEntry({
      lifecycleRevision: "initial-revision",
      sessionId: "previous-session",
    });
    const sessionEntry = makeCronSessionEntry({ sessionId: "isolated-session" });
    resolveCronSessionMock.mockReturnValue(
      makeCronSession({
        store: { [sessionKey]: { ...initialSessionEntry } },
        initialSessionEntry,
        sessionEntry,
      }),
    );
    loadSessionEntryMock.mockImplementation((_storePath, currentSessionKey) =>
      currentSessionKey === sessionKey ? initialSessionEntry : undefined,
    );
    const preflightStarted = createDeferred();
    const releasePreflight = createDeferred();
    preflightCronModelProviderMock.mockImplementationOnce(async () => {
      preflightStarted.resolve();
      await releasePreflight.promise;
      return { status: "available" };
    });

    const run = runCronIsolatedAgentTurn(
      makeIsolatedAgentParamsFixture({
        agentId: "main",
        sessionKey: "cron:test-job",
        job: makeIsolatedAgentJobFixture({ delivery: { mode: "none" } }),
      }),
    );
    await preflightStarted.promise;
    const sessionIsProtectedDuringPreflight = isSessionControllerWorkActive(inMemoryStorePath, [
      sessionKey,
      "previous-session",
      "isolated-session",
    ]);
    releasePreflight.resolve();

    expect(sessionIsProtectedDuringPreflight).toBe(true);
    await expect(run).resolves.toMatchObject({ status: "ok" });
    expect(runEmbeddedAgentMock).toHaveBeenCalledTimes(1);
    expect(patchSessionEntryMock).toHaveBeenCalledWith(
      expect.objectContaining({ sessionKey }),
      expect.any(Function),
      expect.objectContaining({
        fallbackEntry: expect.objectContaining({ sessionId: "isolated-session" }),
      }),
    );
  });

  it("interrupts persistent cron work and waits for its lifecycle lease to release", async () => {
    const sessionKey = "agent:main:telegram:direct:42";
    const sessionId = "shared-session";
    const admissionScope = { scope: inMemoryStorePath, identities: [sessionKey, sessionId] };
    seedPersistentSession(sessionKey, sessionId);
    const runnerStarted = createDeferred();
    const lifecycleInterrupted = createDeferred();
    const releaseRunner = createDeferred();
    runEmbeddedAgentMock.mockImplementationOnce(
      async ({ abortSignal }: { abortSignal?: AbortSignal }) => {
        runnerStarted.resolve();
        if (abortSignal?.aborted) {
          lifecycleInterrupted.resolve();
        } else {
          abortSignal?.addEventListener("abort", () => lifecycleInterrupted.resolve(), {
            once: true,
          });
        }
        await releaseRunner.promise;
        return {
          payloads: [],
          meta: { aborted: true, agentMeta: {} },
        };
      },
    );

    const run = runCronIsolatedAgentTurn(makePersistentCronParams(sessionKey));
    await awaitGateBeforeSettlement(
      runnerStarted.promise,
      run,
      "Cron settled before the persistent runner started",
    );
    let mutationCommitted = false;
    const mutation = runSessionMutation({
      ...admissionScope,
      prepare: async () => {
        await interruptSessionControllerEffects(admissionScope);
      },
      run: async () => {
        mutationCommitted = true;
      },
    });

    await lifecycleInterrupted.promise;
    expect(mutationCommitted).toBe(false);
    releaseRunner.resolve();

    const [result] = await Promise.all([run, mutation]);
    expect(result).toEqual(
      expect.objectContaining({
        status: "error",
        error: "Session effect interrupted",
        errorClassification: { kind: "aborted" },
        interruptedByRestart: false,
      }),
    );
    expect(mutationCommitted).toBe(true);
  });

  it("releases admission when final lifecycle marking fails", async () => {
    const sessionKey = "agent:main:cron:final-lifecycle-failure";
    const sessionId = "final-lifecycle-session";
    seedPersistentSession(sessionKey, sessionId);
    const originalLogSessionStateChange = diagnostic.logSessionStateChange;
    const logSessionStateChangeSpy = vi
      .spyOn(diagnostic, "logSessionStateChange")
      .mockImplementation((params) => {
        if (params.consumeQueuedTurn === true) {
          throw new Error("simulated final lifecycle failure");
        }
        return originalLogSessionStateChange(params);
      });

    try {
      await expect(runCronIsolatedAgentTurn(makePersistentCronParams(sessionKey))).rejects.toThrow(
        "simulated final lifecycle failure",
      );
      expect(isSessionControllerWorkActive(inMemoryStorePath, [sessionKey, sessionId])).toBe(false);
    } finally {
      logSessionStateChangeSpy.mockRestore();
    }
  });

  it.each(["silent", "best-effort", "execution error", "presentation warning"])(
    "settles isolated %s cleanup after releasing its lease",
    async (outcome) => {
      using preparation = vi.spyOn(
        await import("./run-session-state.js"),
        "beginCronPreparationEffect",
      );
      dispatchCronDeliveryMock.mockImplementationOnce(
        (await vi.importActual<typeof import("./delivery-dispatch.js")>("./delivery-dispatch.js"))
          .dispatchCronDelivery,
      );
      const bestEffort = outcome !== "silent";
      const failed = outcome === "execution error" || outcome === "presentation warning";
      resolveCronPayloadOutcomeMock.mockImplementation(
        (await vi.importActual<typeof import("./helpers.js")>("./helpers.js"))
          .resolveCronPayloadOutcome,
      );
      resolveCronDeliveryPlanMock.mockReturnValue({
        requested: true,
        mode: "announce",
      });
      resolveDeliveryTargetMock.mockResolvedValue({
        ok: false,
        mode: "implicit",
        error: new Error("delivery target unavailable"),
      });
      runEmbeddedAgentMock.mockResolvedValue({
        payloads: [
          ...(outcome === "silent" ? [] : [{ text: "Report" }]),
          ...(outcome === "presentation warning"
            ? [
                setReplyPayloadMetadata(
                  { text: "⚠️ Message failed", isError: true },
                  { toolErrorWarning: { toolName: "message" } },
                ),
              ]
            : []),
        ],
        meta: {
          agentMeta: {},
          terminalReply:
            outcome === "silent"
              ? { disposition: "silent" }
              : { disposition: "visible", text: "Report" },
          ...(outcome === "execution error"
            ? { error: { kind: "provider_error", message: "provider failed" } }
            : {}),
        },
      });
      const sessionKey = "agent:main:cron:test-job";
      const sessionId = "isolated-session";
      const storePath = inMemoryStorePath;
      resolveCronSessionMock.mockReturnValue(
        makeCronSession({
          sessionEntry: makeCronSessionEntry({ sessionId }),
        }),
      );
      let admissionActiveDuringDelete = true;
      callGatewayMock.mockImplementationOnce(async () => {
        const effect = await preparation.mock.results[0]?.value;
        assert(effect);
        admissionActiveDuringDelete = effect.isActive();
        return { ok: true, deleted: true };
      });

      const result = await runCronIsolatedAgentTurn(
        makeIsolatedAgentParamsFixture({
          agentId: "main",
          sessionKey: "cron:test-job",
          job: makeIsolatedAgentJobFixture({
            deleteAfterRun: true,
            delivery: { mode: "announce", bestEffort },
          }),
        }),
      );

      expect(result.status).toBe(failed ? "error" : "ok");
      expect(callGatewayMock).toHaveBeenCalledTimes(failed ? 0 : 1);
      if (!failed) {
        expect(admissionActiveDuringDelete).toBe(false);
      }
      expect(isSessionControllerWorkActive(storePath, [sessionKey, sessionId])).toBe(false);
    },
  );
});

describe("runCronIsolatedAgentTurn terminal lifecycle", () => {
  beforeEach(() => {
    resetRunCronIsolatedAgentTurnHarness();
    mockRunCronFallbackPassthrough();
  });

  it.each([
    ["cancelled", "aborted", undefined],
    ["cli-exhausted-result", "error", undefined],
    ["post-execution-abort", "final", "post-execution abort"],
    ["retry-preflight-failure", "error", "retry preparation failed"],
  ] as const)(
    "keeps a cron fallback active until outer $0 settlement",
    async (outcome, state, error) => {
      const sessionKey = "agent:main:cron:lifecycle-fallback";
      const sessionId = "cron-lifecycle-fallback";
      const usesContinuation = outcome === "post-execution-abort";
      const initialSessionEntry = makeCronSessionEntry({ sessionId });
      resolveCronSessionMock.mockReturnValue(
        makeCronSession({
          store: { [sessionKey]: { ...initialSessionEntry } },
          initialSessionEntry,
          isNewSession: usesContinuation,
          sessionEntry: { ...initialSessionEntry },
        }),
      );
      loadSessionEntryMock.mockImplementation((_storePath, key) =>
        key === sessionKey ? { ...initialSessionEntry } : undefined,
      );
      resolveConfiguredModelRefMock.mockReturnValue({ provider: "openai", model: "gpt-5.6-luna" });
      resolveAllowedModelRefMock.mockReturnValue({
        ref: { provider: "openai", model: "gpt-5.6-luna" },
      });
      const exhausted = outcome.includes("exhausted");
      const cliFallback = outcome.startsWith("cli-");
      const cancelled = outcome === "cancelled";
      resolveAgentModelFallbacksOverrideMock.mockReturnValue([
        cliFallback ? "claude-cli/fallback-model" : "openai/fallback-model",
      ]);
      if (cliFallback) {
        isCliProviderMock.mockImplementation((provider: string) => provider === "claude-cli");
      }
      const retryPreparationFailure = outcome === "retry-preflight-failure";
      const retryPreparationError = new AgentHarnessPreflightError("retry preparation failed");
      runWithModelFallbackMock.mockImplementation(
        (
          await vi.importActual<typeof import("../../agents/model-fallback-runner.js")>(
            "../../agents/model-fallback-runner.js",
          )
        ).runWithModelFallback,
      );
      const firstStarted = createDeferred();
      const releaseFirst = createDeferred();
      const secondPreparing = createDeferred();
      const releaseSecond = createDeferred();
      const secondStarted = createDeferred();
      const releaseCancellation = createDeferred();
      const postExecutionWriteStarted = createDeferred();
      const releasePostExecutionWrite = createDeferred();
      const controller = new AbortController();
      const onExecutionStarted = vi.fn();
      let completedContinuationSessionKey: string | undefined;
      if (usesContinuation) {
        const patchSessionEntry = patchSessionEntryMock.getMockImplementation();
        if (!patchSessionEntry) {
          throw new Error("expected guarded cron writer");
        }
        patchSessionEntryMock.mockImplementation(
          async (
            ...args: Parameters<
              typeof import("../../config/sessions/session-accessor.js").patchSessionEntryCore
            >
          ) => {
            if (args[0].sessionKey === completedContinuationSessionKey) {
              completedContinuationSessionKey = undefined;
              postExecutionWriteStarted.resolve();
              await releasePostExecutionWrite.promise;
            }
            return patchSessionEntry(...args);
          },
        );
      }
      const chatRunState = createChatRunState();
      const broadcast = vi.fn();
      const clearTrackedActiveRun = vi.fn();
      const persist = vi.fn<
        NonNullable<AgentEventHandlerOptions["persistGatewaySessionLifecycleEventForEvent"]>
      >(async () => {});
      const handler = createAgentEventHandler({
        broadcast,
        broadcastToConnIds: vi.fn(),
        nodeHasSessionSubscribers: () => false,
        nodeSendToSession: vi.fn(),
        agentRunSeq: new Map(),
        chatRunState,
        clearAgentRunContext,
        resolveSessionKeyForRun: () => sessionKey,
        toolEventRecipients: chatRunState.toolEventRecipients,
        sessionEventSubscribers: createSessionEventSubscriberRegistry(),
        sessionMessageSubscribers: createSessionMessageSubscriberRegistry(),
        persistGatewaySessionLifecycleEventForEvent: persist,
        clearTrackedActiveRun,
      });
      const unsubscribe = subscribeAgentEvents(handler);
      const runIds = new Set<string>();
      let attemptIndex = 0;
      runCliAgentMock.mockImplementation(async (runParams: RunCliAgentParams) => {
        runIds.add(runParams.runId);
        attemptIndex++;
        await runParams.onExecutionStarted?.();
        secondPreparing.resolve();
        await releaseSecond.promise;
        return {
          payloads: [{ text: GENERIC_EXTERNAL_RUN_FAILURE_TEXT }],
          meta: { agentMeta: {} },
        };
      });
      runEmbeddedAgentMock.mockImplementation(async (runParams: RunEmbeddedAgentParams) => {
        runIds.add(runParams.runId);
        const first = attemptIndex++ === 0;
        if (!first) {
          secondPreparing.resolve();
          await releaseSecond.promise;
          if (retryPreparationFailure) {
            throw retryPreparationError;
          }
        }
        const { provider, model, thinkLevel } = runParams;
        if (!provider || !model || !thinkLevel) {
          throw new Error("Cron did not prepare the model attempt");
        }
        const admittedRunContext = await resolvePreparedRunAdmission({
          ...runParams,
          runtimeKind: "embedded",
        });
        await runParams.onExecutionStarted?.();
        const authStorage = AuthStorage.inMemory();
        const native = createStubSessionHarness();
        const stream = prepareEmbeddedAttemptStream({
          attempt: {
            runId: runParams.runId,
            sessionId: runParams.sessionId,
            sessionKey: runParams.sessionKey,
            agentId: runParams.agentId,
            workspaceDir: runParams.workspaceDir,
            prompt: runParams.prompt,
            timeoutMs: runParams.timeoutMs,
            config: runParams.config,
            trigger: runParams.trigger,
            abortSignal: runParams.abortSignal,
            deferTerminalLifecycle: runParams.deferTerminalLifecycle,
            replyOperation: getCurrentSessionControllerOwner(),
            onAgentEvent: runParams.onAgentEvent,
            admittedRunContext,
            provider,
            modelId: model,
            model: makeProviderModelFixture({
              provider,
              id: model,
              api: "openai-responses",
              baseUrl: "https://provider.test",
            }),
            thinkLevel,
            sessionFile: sessionKey,
            authStorage,
            authProfileStore: { version: 1, profiles: {} },
            modelRegistry: ModelRegistry.inMemory(authStorage),
            startedAtMs: Date.now(),
          },
          agentSession: {
            activeSession: native.session,
            hookRunner: getGlobalHookRunner(),
            clientToolCallSlots: [],
            hasDeliveredSourceReply: () => false,
            markSourceReplyDelivered: vi.fn(),
            builtinToolNames: new Set(),
            coreBuiltinToolNames: new Set(),
            replaySafeToolNames: new Set(),
            codeModeExecToolNames: new Set(),
            sourceReplyCapableToolNames: new Set(),
            sideEffectToolOwners: new Map(),
            trustedLocalMediaToolNames: new Set(),
          },
          hookAgentId: "main",
          diagnosticTrace: { traceId: "1".repeat(32) },
          diagnosticOwner: createDiagnosticEmbeddedRunOwner({
            sessionId,
            sessionKey,
            runId: runParams.runId,
          }),
          nestedToolActivityState: createAttemptNestedToolActivityState(),
          isReplaySafeTool: () => false,
          runAbortController: new AbortController(),
          abortRun: vi.fn(),
          markExternalAbort: vi.fn(),
          getRunState: () => ({
            aborted: controller.signal.aborted,
            promptError: undefined,
            timedOut: false,
            yieldDetected: false,
          }),
          onBlockReply: undefined,
          onBlockReplyFlush: undefined,
        });
        const emitAssistantEnd = (overrides: Parameters<typeof makeAssistantMessageFixture>[0]) => {
          const message = makeAssistantMessageFixture({
            provider,
            model,
            errorMessage: undefined,
            ...overrides,
          });
          native.emit({ type: "message_start", message });
          native.emit({ type: "message_end", message });
          native.emit({ type: "agent_end", messages: [message], willRetry: false });
        };
        try {
          native.emit({ type: "agent_start" });
          if (first) {
            firstStarted.resolve();
            await releaseFirst.promise;
            const incomplete = outcome === "cli-exhausted-result";
            emitAssistantEnd({
              stopReason: incomplete ? "stop" : "error",
              errorMessage: incomplete ? undefined : "429 rate limit",
              content: incomplete ? [{ type: "thinking", thinking: "Still reasoning" }] : [],
            });
            if (incomplete) {
              return {
                payloads: [{ text: "Incomplete provider response", isError: true }],
                meta: {
                  agentMeta: {},
                  livenessState: "abandoned",
                  replayInvalid: true,
                  error: {
                    kind: "incomplete_turn",
                    message: "Incomplete provider response",
                    fallbackSafe: true,
                  },
                },
              };
            }
            throw new FailoverError("429 rate limit", { reason: "rate_limit", provider, model });
          }
          if (outcome === "cancelled") {
            secondStarted.resolve();
            await releaseCancellation.promise;
            emitAssistantEnd({ stopReason: "aborted", content: [] });
            return { payloads: [], meta: { aborted: true, stopReason: "aborted", agentMeta: {} } };
          }
          const text = "Final report";
          emitAssistantEnd({
            stopReason: "stop",
            content: [{ type: "text", text }],
            timestamp: Date.now(),
          });
          if (usesContinuation) {
            expect(runParams.sessionKey).toContain(":run:");
            completedContinuationSessionKey = runParams.sessionKey;
          }
          return {
            payloads: [{ text }],
            meta: { agentMeta: {}, stopReason: "stop" },
          };
        } finally {
          stream.subscription.unsubscribe();
          clearActiveEmbeddedRun(sessionId, stream.queueHandle, sessionKey);
        }
      });
      const run = runCronIsolatedAgentTurn({
        ...makeIsolatedAgentParamsFixture({
          agentId: "main",
          sessionKey,
          job: makeIsolatedAgentJobFixture({
            sessionTarget: usesContinuation ? "isolated" : `session:${sessionKey}`,
            delivery: { mode: "none" },
          }),
        }),
        abortSignal: controller.signal,
        onExecutionStarted,
      });
      const exited = run.then((result) => {
        throw new Error(`Cron exited before fallback boundary: ${JSON.stringify(result)}`);
      });
      try {
        await Promise.race([firstStarted.promise, exited]);
        vi.useFakeTimers();
        releaseFirst.resolve();
        await Promise.race([secondPreparing.promise, exited]);
        await vi.advanceTimersByTimeAsync(15_000);
        await unsubscribe.drain();
        expect(attemptIndex).toBe(2);
        expect(runCliAgentMock).toHaveBeenCalledTimes(cliFallback ? 1 : 0);
        expect(broadcast.mock.calls.filter(([event]) => event === "chat")).toHaveLength(0);
        expect(
          persist.mock.calls.filter(([params]) => params.event.data?.phase === "error"),
        ).toHaveLength(0);
        const [runId] = runIds;
        assert(runId);
        expect(runId).not.toBe(sessionId);
        expect(runIds.size).toBe(1);
        expect(getAgentRunContextOwnership(runId)?.clearRequested).toBe(false);
        expect(clearTrackedActiveRun).not.toHaveBeenCalled();
        releaseSecond.resolve();
        if (cancelled) {
          await Promise.race([secondStarted.promise, exited]);
          controller.abort();
          releaseCancellation.resolve();
        }
        if (outcome === "post-execution-abort") {
          await Promise.race([postExecutionWriteStarted.promise, exited]);
          controller.abort(new Error("post-execution abort"));
          releasePostExecutionWrite.resolve();
        }
        await expect(run).resolves.toMatchObject({ status: "error" });
        await unsubscribe.drain();
        if (error) {
          await expect(run).resolves.toMatchObject({
            error: retryPreparationFailure ? expect.stringContaining(error) : error,
          });
        }
        if (retryPreparationFailure) {
          await expect(runWithModelFallbackMock.mock.results[0]?.value).rejects.toBe(
            retryPreparationError,
          );
        }
        if (exhausted || retryPreparationFailure) {
          if (outcome === "cli-exhausted-result") {
            await expect(runWithModelFallbackMock.mock.results[0]?.value).resolves.toMatchObject({
              outcome: "exhausted",
              result: { result: { meta: { error: { kind: "incomplete_turn" } } } },
            });
          }
          expect({
            terminalWrites: persist.mock.calls.filter(
              ([params]) => params.event.data?.phase === "error",
            ).length,
            activityClears: clearTrackedActiveRun.mock.calls.length,
          }).toEqual({ terminalWrites: 1, activityClears: 1 });
          expect(clearTrackedActiveRun).toHaveBeenCalledExactlyOnceWith({
            runId,
            clientRunId: runId,
            sessionKey,
          });
        }
        expect(onExecutionStarted).toHaveBeenCalledTimes(retryPreparationFailure ? 1 : 2);
        expect(runIds.size).toBe(1);
        expect(
          broadcast.mock.calls.filter(
            ([event, payload]) => event === "chat" && payload.state !== "delta",
          ),
        ).toEqual([
          [
            "chat",
            expect.objectContaining({
              runId,
              state,
            }),
            expect.anything(),
          ],
        ]);
      } finally {
        releaseFirst.resolve();
        releaseSecond.resolve();
        releaseCancellation.resolve();
        releasePostExecutionWrite.resolve();
        await run.catch(() => {});
        await unsubscribe();
        await handler.dispose();
        vi.useRealTimers();
      }
    },
  );
});
