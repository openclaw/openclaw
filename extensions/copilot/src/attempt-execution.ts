import type {
  AgentMessage,
  AnyAgentTool,
  SandboxContext,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  resolveAttemptFsWorkspaceOnly,
  resolveAttemptSpawnWorkspaceDir,
  resolveCompactionTimeoutMs,
  runAgentHarnessAfterToolCallHook,
  runAgentHarnessAfterCompactionHook,
  runAgentHarnessBeforeCompactionHook,
  clearActiveEmbeddedRun,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { normalizeAcceptedSessionSpawnResult } from "openclaw/plugin-sdk/agent-harness-tool-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";
import { registerCopilotActiveRun } from "./attempt-active-run.js";
import {
  deferBackgroundCompactionCleanup,
  disconnectCopilotSession,
  preserveCopilotAttemptCleanupError,
} from "./attempt-cleanup.js";
import {
  createMessageOptions,
  createResult,
  isSdkSendAndWaitTimeoutError,
  readNonEmptyString,
  readResolvedAttemptPath,
  resolvePoolAcquire,
  toCopilotError,
} from "./attempt-config.js";
import { completeCopilotAttempt } from "./attempt-finalize.js";
import { isRawCopilotModelRun } from "./attempt-mode.js";
import { resolveCopilotAttemptSandbox } from "./attempt-prepare.js";
import { createCopilotSessionSetup } from "./attempt-session-setup.js";
import {
  createAttemptTranscriptJournal,
  type AttemptTranscriptJournal,
} from "./attempt-transcript-journal.js";
import { assertCopilotAttemptHostCapabilities } from "./attempt-types.js";
import type {
  AgentHarnessAttemptResult,
  AttemptParamsLike,
  CopilotAttemptDeps,
  CopilotAgentEndHookParams,
  ModelRef,
  CopilotAttemptParams,
} from "./attempt-types.js";
import { createCopilotByokProxy } from "./byok-proxy.js";
import { attachEventBridge, type SessionLike } from "./event-bridge.js";
import { createPromptError } from "./prompt-error.js";
import { isMissingCopilotSessionError } from "./replay-shim.js";
import type { PooledClient } from "./runtime.js";
import { createCopilotToolBridge } from "./tool-bridge.js";
import type { CopilotUserInputBridge } from "./user-input-bridge.js";
export async function runCopilotExecution(context: {
  params: CopilotAttemptParams;
  deps: CopilotAttemptDeps;
  now: () => number;
  attemptStartedAt: number;
  settledToolFinalization: boolean;
  input: AttemptParamsLike;
  ringZeroSystemAgentRun: boolean;
  messages: AgentMessage[];
  modelRef: ModelRef;
  resolvedWorkspaceForSandbox: string | undefined;
  sandboxSessionKey: string | undefined;
  sessionAgentId: string;
  hookContextWindowFields: {
    contextTokenBudget?: number;
    contextWindowReferenceTokens?: number;
    contextWindowSource?: NonNullable<AttemptParamsLike["contextWindowInfo"]>["source"];
  };
  hookContext: CopilotAgentEndHookParams["ctx"];
  finishAttempt: (result: AgentHarnessAttemptResult) => Promise<AgentHarnessAttemptResult>;
  settledFinalizationSessionId: string | undefined;
}): Promise<AgentHarnessAttemptResult> {
  const {
    params,
    deps,
    now,
    attemptStartedAt,
    settledToolFinalization,
    input,
    ringZeroSystemAgentRun,
    messages,
    modelRef,
    resolvedWorkspaceForSandbox,
    sandboxSessionKey,
    sessionAgentId,
    hookContextWindowFields,
    hookContext,
    finishAttempt,
    settledFinalizationSessionId,
  } = context;
  let abortRequested = false;
  let aborted = false;
  let externalAbort = false;
  let settled = false;
  let sentTurnStarted = false;
  let settledFinalizationAssistantCompleted = false;
  let timedOutDuringCompaction = false;
  let timedOut = false;
  let promptError: Error | undefined;
  let sdkSessionId: string | undefined;
  let runtimeArtifact: AgentHarnessAttemptResult["runtimeArtifact"];
  // Resumed sessions may predate the atomic journal or survive a crash. Only a
  // session created under this journal can be deleted after incomplete cleanup.
  let nativeSessionCreatedFresh = false;
  let nativeSessionHistoryValidated = false;
  let handle: PooledClient | undefined;
  let session: SessionLike | undefined;
  let bridge: ReturnType<typeof attachEventBridge> | undefined;
  let transcriptJournal: AttemptTranscriptJournal | undefined;
  let initialSdkUserValidated = false;
  let activeRunRegistrationRef: ReturnType<typeof registerCopilotActiveRun> | undefined;
  let userInputBridgeRef: CopilotUserInputBridge | undefined;
  let cleanupToolBridge: (() => void) | undefined;
  let settleToolCalls: (() => Promise<void>) | undefined;
  const detached = input.sessionPersistence === "detached";
  let releaseError: Error | undefined;
  let downgradedFromResume = false;
  let resumeFailureRecovered = false;
  let yieldDetected = false;
  let yieldAcknowledgment: string | undefined;
  const acceptedSessionSpawns: NonNullable<AgentHarnessAttemptResult["acceptedSessionSpawns"]> = [];
  let lastToolError: AgentHarnessAttemptResult["lastToolError"];
  const hostObserveToolTerminal = input.observeToolTerminal;
  const observeToolTerminal = hostObserveToolTerminal
    ? (observation: Parameters<typeof hostObserveToolTerminal>[0]) => {
        const terminal = hostObserveToolTerminal(observation);
        lastToolError = terminal.lastToolError;
        return terminal;
      }
    : undefined;
  const markExternalAbort = () => {
    abortRequested = true;
    externalAbort = true;
    aborted = true;
  };
  const abortActiveSession = () => {
    // Signal and backend cancellation can reach the same native turn.
    if (abortRequested) {
      return;
    }
    markExternalAbort();
    if (settled || !sentTurnStarted || !session) {
      return;
    }
    void session.abort().catch(() => undefined);
  };
  let sandbox: SandboxContext | null = null;
  let effectiveWorkspaceDir = resolvedWorkspaceForSandbox;
  if (resolvedWorkspaceForSandbox) {
    try {
      ({ sandbox, effectiveWorkspaceDir } = await resolveCopilotAttemptSandbox({
        input,
        resolvedWorkspaceForSandbox,
        sandboxSessionKey,
      }));
    } catch (error: unknown) {
      if (params.abortSignal?.aborted) {
        return finishAttempt(
          createResult(input, {
            aborted: true,
            externalAbort: true,
            messagesSnapshot: messages,
            promptError: undefined,
          }),
        );
      }
      return finishAttempt(
        createResult(input, {
          messagesSnapshot: messages,
          promptError: createPromptError(
            "sandbox_resolution_failure",
            `[copilot-attempt] sandbox resolution failed: ${toCopilotError(error).message}`,
            error,
          ),
        }),
      );
    }
  }
  hookContext.workspaceDir = effectiveWorkspaceDir;
  const requestedCwd = readResolvedAttemptPath(input.cwd);
  if (sandbox?.enabled && requestedCwd && requestedCwd !== resolvedWorkspaceForSandbox) {
    return finishAttempt(
      createResult(input, {
        messagesSnapshot: messages,
        promptError: createPromptError(
          "sandbox_cwd_override_unsupported",
          "[copilot-attempt] cwd override is not supported for sandboxed Copilot runs; omit cwd or use the agent workspace as cwd",
        ),
      }),
    );
  }
  const effectiveCwd = sandbox?.enabled
    ? effectiveWorkspaceDir
    : (requestedCwd ?? effectiveWorkspaceDir);
  const effectiveFsWorkspaceOnly = resolveAttemptFsWorkspaceOnly({
    config: input.config,
    sessionAgentId,
  });
  const sandboxAwareSpawnWorkspaceDir = resolvedWorkspaceForSandbox
    ? resolveAttemptSpawnWorkspaceDir({
        sandbox,
        resolvedWorkspace: resolvedWorkspaceForSandbox,
      })
    : undefined;
  const resolvedPoolAcquire = resolvePoolAcquire(input);
  const poolAcquire = settledToolFinalization
    ? {
        ...resolvedPoolAcquire,
        options: {
          ...resolvedPoolAcquire.options,
          mode: "empty" as const,
        },
      }
    : resolvedPoolAcquire;
  let byokProxy: Awaited<ReturnType<typeof createCopilotByokProxy>>;
  try {
    byokProxy = await createCopilotByokProxy(poolAcquire.provider);
  } catch (error) {
    return finishAttempt(
      createResult(input, {
        messagesSnapshot: messages,
        promptError: createPromptError("model_not_supported", toCopilotError(error).message, error),
      }),
    );
  }
  const cleanupByokProxy = byokProxy?.close;
  const sessionProvider = byokProxy?.provider ?? poolAcquire.provider;
  const sessionRef: { current: SessionLike | undefined } = { current: undefined };
  const computerContextEpoch: {
    value: number;
    frameToolCallId?: string;
    frameImageIdentity?: string;
  } = { value: 0 };
  let codeModeEngaged: boolean | undefined;
  let promptToolPolicy:
    | Awaited<ReturnType<typeof createCopilotToolBridge>>["promptToolPolicy"]
    | undefined;
  try {
    if (!settledToolFinalization && effectiveCwd && !sandbox?.enabled) {
      // The native owner resolved this local cwd; prepare before any tools or inference.
      input.hostCapabilities?.prepareContinuationRetryCount?.({ cwd: effectiveCwd });
    }
    params.abortSignal?.addEventListener("abort", abortActiveSession, { once: true });
    if (params.abortSignal?.aborted) {
      abortActiveSession();
    }
    let resultContentSourceByToolName = new Map<
      string,
      NonNullable<AnyAgentTool["resultContentSource"]>
    >();
    if (!settledToolFinalization) {
      try {
        assertCopilotAttemptHostCapabilities(input);
        const toolBridge = await createCopilotToolBridge({
          allowModelTools: poolAcquire.provider.mode === "byok",
          modelProvider: modelRef.provider,
          modelId: modelRef.id,
          agentId: readNonEmptyString(params.agentId) ?? "copilot",
          sessionId: readNonEmptyString(input.sessionId) ?? "copilot-session",
          agentDir: readNonEmptyString(input.agentDir),
          workspaceDir: effectiveWorkspaceDir,
          cwd: effectiveCwd,
          sandbox,
          spawnWorkspaceDir: sandboxAwareSpawnWorkspaceDir,
          attemptParams: observeToolTerminal ? { ...input, observeToolTerminal } : input,
          computerContextEpoch,
          sessionRef,
          onYieldDetected: (_message, acknowledgment) => {
            yieldDetected = true;
            yieldAcknowledgment = acknowledgment;
          },
          onToolCompleted: async (completion) => {
            bridge?.completeTool(completion);
            const { args, error, result, startedAt, toolCallId, toolName } = completion;
            const acceptedSessionSpawn =
              toolName === "sessions_spawn" && !completion.isError
                ? normalizeAcceptedSessionSpawnResult(result)
                : null;
            if (acceptedSessionSpawn) {
              acceptedSessionSpawns.push(acceptedSessionSpawn);
            }
            // A call this turn refused never ran; tool-call hooks do not observe it.
            if (!completion.pureGate) {
              await runAgentHarnessAfterToolCallHook({
                toolName,
                toolCallId,
                runId: input.runId,
                agentId: sessionAgentId,
                sessionId: input.sessionId,
                sessionKey: hookContext.sessionKey,
                channelId: hookContext.channelId,
                startArgs: args,
                ...(result !== undefined ? { result } : {}),
                ...(error ? { error } : {}),
                startedAt,
              });
            }
          },
        });
        cleanupToolBridge = toolBridge.cleanup;
        settleToolCalls = toolBridge.settle;
        codeModeEngaged = toolBridge.codeModeEngaged;
        promptToolPolicy = toolBridge.promptToolPolicy;
        resultContentSourceByToolName = new Map(
          toolBridge.sourceTools.flatMap((tool) =>
            tool.resultContentSource ? [[tool.name, tool.resultContentSource] as const] : [],
          ),
        );
      } catch (error: unknown) {
        const result = createResult(input, {
          messagesSnapshot: messages,
          promptError: createPromptError(
            "tool_bridge_failure",
            `[copilot-attempt] tool-bridge construction failed: ${toCopilotError(error).message}`,
            error,
          ),
        });
        return finishAttempt(result);
      }
    }
    const artifactRequest =
      input.captureRuntimeArtifact || input.expectedRuntimeArtifact
        ? { expected: input.expectedRuntimeArtifact }
        : undefined;
    handle = artifactRequest
      ? await deps.pool.acquire(poolAcquire.key, poolAcquire.options, artifactRequest)
      : await deps.pool.acquire(poolAcquire.key, poolAcquire.options);
    runtimeArtifact = handle.runtimeArtifact;
    if (artifactRequest && !runtimeArtifact) {
      throw new Error("[copilot] verified attempt requires a captured runtime artifact");
    }
    const client = handle.client;
    const sessionSetup = await createCopilotSessionSetup({
      attempt: input,
      byokProxy,
      effectiveCwd,
      effectiveWorkspaceDir,
      hookContext,
      modelRef,
      messages,
      poolAcquire,
      ringZeroSystemAgentRun,
      promptToolPolicy,
      sessionProvider,
      settledToolFinalization,
      signal: params.abortSignal,
    });
    const {
      attemptInput,
      compactionSessionConfig,
      emitLlmInput,
      hasNativePromptHook,
      sessionConfig,
      userInputBridge,
    } = sessionSetup;
    userInputBridgeRef = userInputBridge;
    const previousSessionId = detached
      ? undefined
      : normalizeOptionalString(input.initialReplayState?.sdkSessionId);
    downgradedFromResume = Boolean(
      previousSessionId && input.initialReplayState?.replayInvalid === true,
    );
    const resumeSessionId = settledToolFinalization
      ? settledFinalizationSessionId
      : downgradedFromResume
        ? undefined
        : previousSessionId;
    if (resumeSessionId) {
      try {
        session = (await client.resumeSession(resumeSessionId, {
          ...sessionConfig,
          continuePendingWork: false,
          // Settled finalization must not replay lifecycle from the completed turn.
          ...(settledToolFinalization ? { suppressResumeEvent: true } : {}),
        })) as unknown as SessionLike;
        nativeSessionHistoryValidated = input.initialReplayState?.journalValidated === true;
      } catch (error: unknown) {
        if (settledToolFinalization) {
          throw createPromptError(
            "settled_finalization_resume_failed",
            `[copilot-attempt] settled tool finalization could not resume the existing Copilot SDK session: ${toCopilotError(error).message}`,
            error,
          );
        }
        if (!isMissingCopilotSessionError(error)) {
          throw error;
        }
        resumeFailureRecovered = true;
      }
    }
    if (!session) {
      session = (await client.createSession(sessionConfig)) as unknown as SessionLike;
      nativeSessionCreatedFresh = true;
      nativeSessionHistoryValidated = true;
    }
    sessionRef.current = session;
    if (settledToolFinalization) {
      const remote = session.rpc?.remote;
      if (!remote) {
        throw new Error("[copilot] SDK cannot disable remote export for finalization");
      }
      await raceWithTimeout(
        () => remote.disable(),
        input.timeoutMs,
        () => {
          throw new Error("[copilot] timed out disabling remote export for finalization");
        },
        { signal: params.abortSignal },
      );
    }
    sdkSessionId =
      readNonEmptyString(session.sessionId) ??
      readNonEmptyString(session.id) ??
      (resumeFailureRecovered ? undefined : resumeSessionId);
    if (!sdkSessionId) {
      throw createPromptError(
        "transcript_persistence_failed",
        "[copilot-attempt] saved transcript persistence requires the Copilot SDK session id",
      );
    }
    if (deps.onSessionEstablished && !settledToolFinalization) {
      try {
        await deps.onSessionEstablished({
          compactionSessionConfig,
          sdkSessionId,
          pooledClient: handle,
          sessionConfig,
        });
      } catch {
        // Binding observers are best effort; the journal still owns transcript writes.
      }
    }
    transcriptJournal = createAttemptTranscriptJournal({
      abortSession: () => session?.abort() ?? Promise.resolve(),
      attempt: input,
      messages,
      onInitialSdkUserValidated: () => {
        initialSdkUserValidated = true;
      },
      sdkSessionId,
    });
    bridge = attachEventBridge(session, {
      runId: input.runId,
      sessionKey: input.sessionKey,
      onAssistantDelta: settledToolFinalization ? undefined : input.onAssistantDelta,
      onAgentEvent: settledToolFinalization ? undefined : input.onAgentEvent,
      onContextCompacted: () => {
        computerContextEpoch.value += 1;
        delete computerContextEpoch.frameToolCallId;
        delete computerContextEpoch.frameImageIdentity;
      },
      onCompactionStart: async () => {
        if (settledToolFinalization) {
          return;
        }
        const sessionFile = readNonEmptyString(input.sessionFile);
        if (!sessionFile) {
          return;
        }
        await runAgentHarnessBeforeCompactionHook({
          sessionFile,
          ctx: hookContext,
        });
      },
      onCompactionComplete: async ({ messagesRemoved, success }) => {
        if (settledToolFinalization) {
          return;
        }
        const sessionFile = readNonEmptyString(input.sessionFile);
        if (!success || !sessionFile) {
          return;
        }
        await runAgentHarnessAfterCompactionHook({
          sessionFile,
          compactedCount: messagesRemoved ?? -1,
          ctx: hookContext,
        });
      },
      getSdkSessionId: () => sdkSessionId,
      isAborted: () => aborted || transcriptJournal?.hasFailed() === true,
      transcriptProjection: {
        journal: transcriptJournal,
        modelRef,
        now,
        resultContentSourceByToolName,
      },
    });
    if (!settledToolFinalization) {
      assertCopilotAttemptHostCapabilities(input);
      if (!userInputBridge) {
        throw new Error("[copilot-attempt] ordinary attempts require a user-input bridge");
      }
      activeRunRegistrationRef = registerCopilotActiveRun({
        abortActiveSession,
        agentId: sessionAgentId,
        bridge,
        canAcceptSteering: () => initialSdkUserValidated,
        startedAtMs: input.startedAtMs,
        input,
        isAborted: () => aborted,
        isSettled: () => settled,
        session,
        transcriptJournal,
        userInputBridge,
      });
    }
    const messageOptions = await createMessageOptions(attemptInput, {
      includeInboundContext: !settledToolFinalization && !isRawCopilotModelRun(attemptInput),
      effectiveCwd,
      effectiveWorkspaceDir,
      provider: poolAcquire.provider,
      sandbox,
      workspaceOnly: effectiveFsWorkspaceOnly,
    });
    sessionSetup.setPromptImagesCount(messageOptions.attachments?.length ?? 0);
    if (!settledToolFinalization) {
      await transcriptJournal.persistInitialUser();
    }
    if (abortRequested || params.abortSignal?.aborted) {
      aborted = true;
      externalAbort = true;
    } else {
      sentTurnStarted = true;
      input.userTurnTranscriptRecorder?.markSentToProvider?.();
      if (!hasNativePromptHook) {
        emitLlmInput(messageOptions.prompt);
      }
      const result = await session.sendAndWait(messageOptions, input.timeoutMs);
      await bridge.awaitDeltaChain();
      await bridge.awaitAgentEventChain();
      const assistantCompleted = bridge.recordSendResult(result);
      await transcriptJournal.barrier("sendAndWait");
      settledFinalizationAssistantCompleted = settledToolFinalization && assistantCompleted;
      if (!assistantCompleted && !aborted) {
        timedOut = true;
        timedOutDuringCompaction = bridge.isCompacting();
      }
      const snap = bridge.snapshot();
      if (!promptError && !timedOut && !aborted && snap.streamError) {
        promptError = snap.streamError;
      }
    }
  } catch (error: unknown) {
    if (!aborted) {
      if (isSdkSendAndWaitTimeoutError(error)) {
        timedOut = true;
        timedOutDuringCompaction = bridge?.isCompacting() === true;
        try {
          await bridge?.awaitDeltaChain();
        } catch {
          // Preserve the timeout and still drain canonical transcript writes below.
        }
        await bridge?.awaitAgentEventChain();
        bridge?.flushTranscriptProjection();
        try {
          await transcriptJournal?.barrier("timeout");
        } catch (transcriptError) {
          promptError = toCopilotError(transcriptError);
        }
      } else {
        try {
          bridge?.flushTranscriptProjection();
          await transcriptJournal?.barrier("attempt error");
          promptError = toCopilotError(error);
        } catch (transcriptError) {
          promptError = toCopilotError(transcriptError);
        }
      }
    }
  } finally {
    settled = true;
    if (detached) {
      // Seal native tool admission and join accepted effects before the final journal barrier.
      await settleToolCalls?.();
    }
    try {
      bridge?.flushTranscriptProjection();
      await transcriptJournal?.barrier("bridge detach");
    } catch (transcriptError) {
      promptError = toCopilotError(transcriptError);
    }
    userInputBridgeRef?.cancelPending();
    if (activeRunRegistrationRef) {
      const { attachment, handle: activeRunHandle } = activeRunRegistrationRef;
      clearActiveEmbeddedRun(
        input.sessionId,
        activeRunHandle,
        input.sessionKey,
        input.sessionFile,
        undefined,
        attachment,
      );
    }
    const journalSnapshot = transcriptJournal?.snapshot();
    const initialUserValidated =
      !sentTurnStarted ||
      settledToolFinalization ||
      journalSnapshot?.initialSdkUserValidated === true;
    const retainSessionForDeferredCleanup =
      journalSnapshot?.replayInvalid !== true &&
      (bridge?.hasObservedCompaction() || (timedOut && bridge?.hasObservedSessionIdle() === false));
    if (retainSessionForDeferredCleanup && bridge && session && handle) {
      const cleanupAbort = new AbortController();
      const cleanup = deferBackgroundCompactionCleanup({
        abortSignal: params.abortSignal
          ? AbortSignal.any([params.abortSignal, cleanupAbort.signal])
          : cleanupAbort.signal,
        awaitSessionIdle: !bridge.hasObservedSessionIdle(),
        bridge,
        cleanupToolBridge,
        cleanupByokProxy,
        deleteSessionOnIncompleteCleanup: nativeSessionCreatedFresh && initialUserValidated,
        deleteSessionOnCleanup: detached && nativeSessionCreatedFresh,
        handle,
        pool: deps.pool,
        sdkSessionId,
        session,
        timeoutMs: resolveCompactionTimeoutMs(input.config),
      });
      if (detached) {
        try {
          await cleanup;
        } catch (error) {
          promptError = preserveCopilotAttemptCleanupError(promptError, error);
        }
      } else {
        void cleanup.catch(() => undefined);
      }
      if (!detached && sdkSessionId && !settledToolFinalization) {
        try {
          await deps.onDeferredCompaction?.({
            abort: () => cleanupAbort.abort(),
            cleanup,
            sdkSessionId,
          });
        } catch {
          // A cleanup observer cannot replace the turn's already-selected outcome.
        }
      }
      params.abortSignal?.removeEventListener("abort", abortActiveSession);
    } else {
      await bridge?.awaitCompactionChain();
      bridge?.detach();
      await bridge?.awaitAgentEventChain();
      cleanupToolBridge?.();
      try {
        await cleanupByokProxy?.();
      } catch (error) {
        if (detached) {
          promptError = preserveCopilotAttemptCleanupError(promptError, error);
        } else {
          releaseError = toCopilotError(error);
        }
      }
      params.abortSignal?.removeEventListener("abort", abortActiveSession);
      if (session && handle) {
        try {
          await disconnectCopilotSession({
            session,
            client: handle.client,
            deleteSessionId: detached && nativeSessionCreatedFresh ? sdkSessionId : undefined,
          });
        } catch (error: unknown) {
          if (detached) {
            promptError = preserveCopilotAttemptCleanupError(promptError, error);
          } else if (!promptError && !timedOut) {
            promptError = toCopilotError(error);
          }
        }
      }
      if (handle) {
        try {
          await deps.pool.release(handle);
        } catch (error: unknown) {
          const releaseFailure = toCopilotError(error);
          if (promptError) {
            console.warn(
              "[copilot-attempt] pool.release failed after primary error",
              releaseFailure,
            );
          } else {
            releaseError = releaseFailure;
          }
        }
      }
    }
  }
  return await completeCopilotAttempt({
    acceptedSessionSpawns,
    aborted,
    attemptStartedAt,
    bridge,
    codeModeEngaged,
    downgradedFromResume,
    externalAbort,
    hookContext,
    hookContextWindowFields,
    input,
    lastToolError,
    messages,
    nativeSessionHistoryUnvalidated: !nativeSessionHistoryValidated,
    transcriptJournal,
    modelRef,
    now,
    promptError,
    releaseError,
    resumeFailureRecovered,
    runtimeArtifact,
    sdkSessionId,
    sentTurnStarted,
    settledFinalizationAssistantCompleted,
    settledToolFinalization,
    timedOut,
    timedOutDuringCompaction,
    yieldDetected,
    yieldAcknowledgment,
  });
}
