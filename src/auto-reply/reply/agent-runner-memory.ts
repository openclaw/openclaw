import crypto from "node:crypto";
import { sha256HexPrefixCore } from "@openclaw/normalization-core/node-crypto";
import { asPositiveFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { resolveDefaultAgentId } from "../../agents/agent-scope-config.js";
import { MemoryFlushToolsUnavailableError } from "../../agents/agent-tools.memory-flush.js";
import { resolveBootstrapWarningSignaturesSeen } from "../../agents/bootstrap-budget.js";
import { runEmbeddedAgentEntry } from "../../agents/embedded-agent-runner/run-entry.js";
import { createDeferredEmbeddedRunLifecycleManager } from "../../agents/embedded-agent-runner/run/deferred-lifecycle-owner.js";
import { combineMemoryCheckpointSignal } from "../../agents/embedded-agent-runner/run/memory-checkpoint.js";
import { emitInternalRunUsageDiagnostic } from "../../agents/internal-run-usage.js";
import { resolveSessionSpeedModelRef } from "../../agents/session-model-ref.js";
import {
  resolveCompatibleAgentRuntimeForProvider,
  resolveSessionRuntimeOverrideForProvider,
} from "../../agents/session-runtime-compat.js";
import {
  resolveAgentIdFromSessionKey,
  resolveFreshSessionTotalTokens,
} from "../../config/sessions.js";
import { clearAgentRunContext, registerAgentRunContext } from "../../infra/agent-run-registry.js";
import { emitAgentRunStatusEvent } from "../../infra/agent-run-status-events.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { isMemoryFlushPlanNativeProviderOwned } from "../../plugins/memory-state.js";
import { CommandLane } from "../../process/lanes.js";
import { isIncognitoSessionKey } from "../../routing/session-key.js";
import { resolveSessionPinnedHarnessId } from "../../sessions/agent-harness-session-key.js";
import { createLazyImportLoader } from "../../shared/lazy-promise.js";
import type { ReplyPayload } from "../types.js";
import {
  followupOwnsNativeCompaction,
  followupUsesCliRuntime,
  resolveFollowupAgentRuntimeId,
  resolveFollowupContextTokens,
  resolveMemoryFlushSandbox,
  shouldEstimatePreflightTranscript,
} from "./agent-runner-memory-runtime.js";
import {
  estimateContextTokensFromSessionTranscript,
  readSessionLogSnapshot,
} from "./agent-runner-memory-transcript-context.js";
import type { MemoryFlushResult, MemoryFlushRunParams } from "./agent-runner-memory.types.js";
import { buildRunEntrySelection } from "./agent-runner-run-params.js";
import {
  buildEmbeddedRunExecutionParams,
  buildModelResolveContext,
  buildRunEntryThinking,
  resolveRunFastModeForFallbackCandidate,
} from "./agent-runner-utils.js";
import {
  buildVisibleMemoryFlushFailure,
  resolveVisibleMemoryFlushErrorPayloads,
} from "./memory-flush-errors.js";
import { recordMemoryFlushFailure, recordMemoryFlushSuccess } from "./memory-flush-outcome.js";
import {
  isToolsMemoryFlushPlan,
  memoryFlushResultIsSilent,
  resolveMemoryFlushPlanForRun,
  type MemoryFlushPlanForRunResolution,
} from "./memory-flush-plan.js";
import {
  estimatePromptTokensForMemoryFlush,
  resolveCompactionThreshold,
  resolveProjectedPromptTokens,
  shouldRunPreflightCompaction,
} from "./memory-flush.js";
import { startMemoryFlushStallGuard } from "./preflight-stall.js";
import { startFollowupRunPreAdoptionHeartbeat } from "./queue/lifecycle.js";
import { resolveFollowupAbortSignal } from "./queue/types.js";

const memoryFlushLog = createSubsystemLogger("auto-reply/memory-flush");

const embeddedAgentRuntimeLoader = createLazyImportLoader(
  () => import("../../agents/embedded-agent.js"),
);
const memoryFlushPreparationLoader = createLazyImportLoader(
  () => import("./memory-flush-prepare.js"),
);

export async function runMemoryFlushIfNeeded(
  params: MemoryFlushRunParams,
): Promise<MemoryFlushResult> {
  const abortSignal = combineMemoryCheckpointSignal(
    resolveFollowupAbortSignal({
      abortSignal: params.replyOperation?.abortSignal ?? params.abortSignal,
      operatorAuthority: params.followupRun.operatorAuthority,
    }),
    params.attemptSignal,
  );
  const assertMemoryFlushCurrent = () => abortSignal?.throwIfAborted();
  const { writable: memoryFlushWritable, toolPolicy: sandboxToolPolicy } =
    await resolveMemoryFlushSandbox(params, assertMemoryFlushCurrent);

  const entry =
    params.sessionEntry ??
    (params.sessionKey ? params.sessionStore?.[params.sessionKey] : undefined);
  if (entry?.incognito || entry?.privateSession || isIncognitoSessionKey(params.sessionKey)) {
    return { sessionEntry: entry, outcome: "skipped" };
  }
  const runtimeParams = { ...params, sessionEntry: entry };
  const runtimeId = resolveFollowupAgentRuntimeId(runtimeParams);
  const isCli =
    followupUsesCliRuntime(runtimeParams, runtimeId) ||
    followupOwnsNativeCompaction(runtimeParams, runtimeId);
  const canAttemptFlush = (memoryFlushWritable || isMemoryFlushPlanNativeProviderOwned()) && !isCli;
  if (!canAttemptFlush) {
    return { sessionEntry: entry, outcome: "skipped" };
  }

  const flushRunId = crypto.randomUUID();
  let flushRunRegistered = false;
  const transcriptSource = {
    agentId: params.followupRun.run.agentId,
    sessionId: params.followupRun.run.sessionId,
    sessionKey: params.sessionKey ?? params.followupRun.run.sessionKey,
    storePath: params.storePath,
    abortSignal,
  };
  let compactionCount = entry?.compactionCount ?? 0;
  const resolveCycle = async () => {
    const { contextBoundary } = await readSessionLogSnapshot({
      ...transcriptSource,
      includeByteSize: false,
      includeContextBoundary: true,
      includeUsage: false,
    });
    if (contextBoundary) {
      const cycle = sha256HexPrefixCore(`${contextBoundary}\0${compactionCount}`, 12);
      compactionCount = 2 ** 48 + Number.parseInt(cycle, 16);
    }
  };
  const recordFailure = (error: unknown) =>
    recordMemoryFlushFailure(error, params, compactionCount, entry);
  const contextWindowTokens = Math.min(
    resolveFollowupContextTokens(runtimeParams, runtimeId),
    params.recoveryContextTokenBudget ?? Number.POSITIVE_INFINITY,
  );
  let memoryFlushResolution: MemoryFlushPlanForRunResolution | null;
  try {
    memoryFlushResolution = resolveMemoryFlushPlanForRun({ cfg: params.cfg, contextWindowTokens });
  } catch (error) {
    await resolveCycle();
    return await recordFailure(error);
  }
  if (!memoryFlushResolution) {
    return { sessionEntry: entry, outcome: "skipped" };
  }
  const memoryFlushPlan = memoryFlushResolution.plan;
  if (!isToolsMemoryFlushPlan(memoryFlushPlan) && !memoryFlushWritable) {
    return { sessionEntry: entry, outcome: "skipped" };
  }

  if (!entry) {
    return { sessionEntry: entry, outcome: "skipped" };
  }
  const promptTokenEstimate = estimatePromptTokensForMemoryFlush(
    params.promptForEstimate ?? params.followupRun.prompt,
  );
  const persistedPromptTokens = resolveFreshSessionTotalTokens(entry);

  const flushThreshold = Math.max(
    0,
    resolveCompactionThreshold({
      contextWindowTokens,
      reserveTokensFloor: memoryFlushPlan.reserveTokensFloor,
    }) - Math.max(0, Math.floor(memoryFlushPlan.softThresholdTokens)),
  );

  const shouldReadTranscript = shouldEstimatePreflightTranscript(
    entry,
    params.sessionKey ?? params.followupRun.run.sessionKey,
    runtimeId,
    persistedPromptTokens,
  );

  const forceFlushTranscriptBytes = memoryFlushPlan.forceFlushTranscriptBytes;
  const sessionLogSnapshot = await readSessionLogSnapshot({
    ...transcriptSource,
    includeByteSize: asPositiveFiniteNumber(forceFlushTranscriptBytes) !== undefined,
    includeTurnTaint: true,
    includeUsage: shouldReadTranscript,
  });
  assertMemoryFlushCurrent();
  const transcriptByteSize = sessionLogSnapshot.byteSize;
  const shouldForceFlushByTranscriptSize =
    transcriptByteSize !== undefined && transcriptByteSize >= forceFlushTranscriptBytes;

  const transcriptUsageTokens = shouldReadTranscript
    ? await estimateContextTokensFromSessionTranscript(
        {
          agentId:
            params.followupRun.run.agentId ??
            resolveAgentIdFromSessionKey(params.sessionKey ?? params.followupRun.run.sessionKey),
          sessionId: entry.sessionId,
          sessionKey: params.sessionKey ?? params.followupRun.run.sessionKey,
          storePath: params.storePath,
          contextWindowTokens,
          abortSignal,
        },
        sessionLogSnapshot,
      )
    : undefined;
  assertMemoryFlushCurrent();
  const projectedTokenCount = resolveProjectedPromptTokens(
    asPositiveFiniteNumber(persistedPromptTokens),
    promptTokenEstimate,
    transcriptUsageTokens,
  );
  const tokenCountForFlush = asPositiveFiniteNumber(projectedTokenCount);

  const shouldFlushMemory =
    params.recoveryContextTokenBudget !== undefined ||
    params.compactionPending === true ||
    shouldRunPreflightCompaction({
      entry,
      tokenCount: tokenCountForFlush,
      threshold: flushThreshold,
    }) ||
    shouldForceFlushByTranscriptSize;

  if (!shouldFlushMemory) {
    return { sessionEntry: entry, outcome: "skipped" };
  }
  await resolveCycle();
  assertMemoryFlushCurrent();
  if (entry.memoryFlush?.compactionCount === compactionCount) {
    return { sessionEntry: entry, outcome: "skipped" };
  }
  await params.beforeFlush?.();
  assertMemoryFlushCurrent();

  let bootstrapPromptWarningSignaturesSeen = resolveBootstrapWarningSignaturesSeen(
    entry?.systemPromptReport ??
      (params.sessionKey
        ? params.sessionStore?.[params.sessionKey]?.systemPromptReport
        : undefined),
  );
  let persistenceToolCallSucceeded = false;
  let preparedAttempt: Awaited<
    ReturnType<typeof import("./memory-flush-prepare.js").prepareMemoryFlushAttempt>
  >;
  try {
    assertMemoryFlushCurrent();
    const runtime = await memoryFlushPreparationLoader.load();
    preparedAttempt = await runtime.prepareMemoryFlushAttempt({
      ...params,
      sessionEntry: entry,
      flushRunId,
      compactionCount,
      resolution: memoryFlushResolution,
      sandboxToolPolicy,
      abortSignal,
      assertCurrent: assertMemoryFlushCurrent,
      recordPersistenceToolSuccess: () => {
        persistenceToolCallSucceeded = true;
      },
    });
  } catch (error) {
    return await recordFailure(error);
  }
  if (!preparedAttempt) {
    return { sessionEntry: entry, outcome: "skipped" };
  }
  const {
    writePath: memoryFlushWritePath,
    systemPrompt: flushSystemPrompt,
    selection,
    preparedRunAdmission,
    memorySession,
    memoryAudience: flushMemoryAudience,
    memoryFlushTools,
    maintenanceRun,
    sourcePolicySessionKey,
  } = preparedAttempt;
  const stallGuard = startMemoryFlushStallGuard(params, selection, abortSignal);
  const deferredLifecycle = createDeferredEmbeddedRunLifecycleManager({
    runId: flushRunId,
    sessionId: memorySession.sessionId,
    sessionKey: memorySession.sessionKey,
    sessionFile: memorySession.sessionFile,
    abortSignal: stallGuard?.signal ?? abortSignal,
  });
  let visibleErrorPayloads: ReplyPayload[] = [];
  const parentRunId = params.opts?.runId;
  if (parentRunId) {
    emitAgentRunStatusEvent({
      runId: parentRunId,
      sessionKey: params.sessionKey,
      phase: "memory_flushing",
    });
  }
  const stopHeartbeat = startFollowupRunPreAdoptionHeartbeat(params.followupRun, abortSignal);
  const replyOperationPhaseBeforeFlush = params.replyOperation?.phase;
  params.replyOperation?.setPhase("memory_flushing");
  try {
    if (params.sessionKey) {
      registerAgentRunContext(flushRunId, {
        sessionKey: memorySession.sessionKey,
        sessionId: memorySession.sessionId,
        verboseLevel: params.resolvedVerboseLevel,
        isControlUiVisible: false,
        projectSessionActive: false,
        projectSessionLifecycle: false,
        projectSessionMessages: false,
      });
      flushRunRegistered = true;
    }
    memoryFlushLog.debug("memory flush dispatched", {
      event: "memory_flush_dispatched",
      runId: flushRunId,
      sessionKey: memorySession.sessionKey,
      sessionId: memorySession.sessionId,
      sourceSessionKey: params.sessionKey,
      sourceSessionId: entry?.sessionId,
    });
    const pinnedHarnessId = resolveSessionPinnedHarnessId(entry);
    const flushExecution = await runEmbeddedAgentEntry({
      preparedRunAdmission,
      modelResolve: {
        prompt: memoryFlushPlan.prompt,
        awaitSessionDiffBaseline: params.followupRun.runObservers?.awaitSessionDiffBaseline,
        cwd: maintenanceRun.cwd,
        modelSelectionLocked: maintenanceRun.modelSelectionLocked,
        context: buildModelResolveContext({
          run: maintenanceRun,
          sessionCtx: {},
          hasRepliedRef: undefined,
          trigger: "memory",
        }),
      },
      selection: {
        ...buildRunEntrySelection(selection, params.followupRun.run),
        ...(params.onlyAccount ? { fallbacksOverride: [] } : {}),
      },
      identity: {
        runId: flushRunId,
        agentId: params.followupRun.run.agentId,
        sessionId: memorySession.sessionId,
        sessionKey: memorySession.sessionKey,
        lane: CommandLane.Main,
      },
      harness: {
        workspaceDir: params.followupRun.run.workspaceDir,
        sessionKey: sourcePolicySessionKey,
        preparation: { kind: "direct" },
        resolveRuntimeOverride: (provider) =>
          resolveSessionRuntimeOverrideForProvider({
            provider,
            entry: { agentRuntimeOverride: entry?.agentRuntimeOverride },
            cfg: params.cfg,
          }),
      },
      thinking: {
        ...buildRunEntryThinking(params.followupRun.run, entry?.thinkingLevel),
        runtimeSessionEntry: entry,
      },
      behavior: { kind: "maintenance" },
      sessionOverride: { kind: "preserve" },
      abortSignal: deferredLifecycle.signal,
      runCandidate: async (provider, model, runOptions) => {
        stallGuard?.setModel(provider, model);
        const { servedSpeed } = params;
        const sessionRuntimeOverride = runOptions.agentHarnessRuntimeOverride;
        const keepPin =
          !sessionRuntimeOverride ||
          (sessionRuntimeOverride === pinnedHarnessId && sessionRuntimeOverride !== "openclaw");
        const runBaseParams = await buildEmbeddedRunExecutionParams({
          run: {
            ...maintenanceRun,
            thinkLevel: runOptions.plan.thinkLevel,
            thinkingExplicit: runOptions.plan.thinkingExplicit,
            ...(servedSpeed?.provider === provider && servedSpeed.model === model
              ? { fastMode: servedSpeed.fastMode }
              : resolveRunFastModeForFallbackCandidate({
                  run: maintenanceRun,
                  config: params.cfg,
                  provider,
                  model,
                  sessionEntry: entry,
                  sessionModel: resolveSessionSpeedModelRef(
                    params.cfg,
                    entry,
                    maintenanceRun.agentId,
                  ),
                })),
          },
          sessionCtx: {},
          hasRepliedRef: undefined,
          provider,
          model,
          runId: flushRunId,
          promptCacheKey: params.opts?.promptCacheKey,
          cooldownProbe: runOptions,
        });
        const runtime = await embeddedAgentRuntimeLoader.load();
        const result = await runtime.runEmbeddedAgent({
          preparedRunAdmission,
          ...runBaseParams,
          requestedThinkLevel: runOptions.plan.requestedThinkLevel,
          awaitSessionDiffBaseline: params.followupRun.runObservers?.awaitSessionDiffBaseline,
          ...memorySession,
          ...(params.onlyAccount ? { allowAuthProfileFallback: false } : {}),
          ...stallGuard?.runObservers(deferredLifecycle.signal),
          agentHarnessId: keepPin
            ? resolveCompatibleAgentRuntimeForProvider({
                provider,
                runtime: pinnedHarnessId,
                cfg: params.cfg,
              })
            : undefined,
          agentHarnessRuntimeOverride: sessionRuntimeOverride,
          sandboxSessionKey: sourcePolicySessionKey,
          memoryAudience: flushMemoryAudience,
          allowGatewaySubagentBinding: true,
          silentExpected: true,
          allowEmptyAssistantReplyAsSilent: true,
          terminalReplyExpectation: "optional",
          trigger: "memory",
          contextTokenBudget: contextWindowTokens,
          memoryFlushWritePath,
          memoryFlushTools,
          initialTurnTainted:
            !params.followupRun.run.senderIsOwner || sessionLogSnapshot?.turnTainted === true,
          prompt: memoryFlushPlan.prompt,
          extraSystemPrompt: flushSystemPrompt,
          isFinalFallbackAttempt: runOptions.isFinalFallbackAttempt,
          resolvedModelSelection: runOptions.resolvedModelSelection,
          modelFallbacksOverride: runOptions.modelFallbacksOverride,
          bootstrapPromptWarningSignaturesSeen,
          bootstrapPromptWarningSignature: bootstrapPromptWarningSignaturesSeen.at(-1),
          abortSignal: deferredLifecycle.signal,
          onDeferredLifecycleOwner: deferredLifecycle.adopt,
          onDeferredLifecycleAbort: deferredLifecycle.abort,
          onRetryWait: deferredLifecycle.beginRetryWait,
          assistantErrorTranscript: runOptions.assistantErrorTranscript,
          authProfileFailurePolicy: runOptions.authProfileFailurePolicy,
          modelWorkState: runOptions.modelWorkState,
          onExecutionPhase: (info) => runOptions.observeMeteredPhase?.(info.phase),
          contextEngineLogicalTurnLease: runOptions.contextEngineLogicalTurnLease,
          onContextEngineTurnCandidate: runOptions.onContextEngineTurnCandidate,
        });
        visibleErrorPayloads = resolveVisibleMemoryFlushErrorPayloads(result.payloads);
        bootstrapPromptWarningSignaturesSeen = resolveBootstrapWarningSignaturesSeen(
          result.meta?.systemPromptReport,
        );
        return result;
      },
    });
    await emitInternalRunUsageDiagnostic(flushExecution.result, {
      config: params.cfg,
      agentId: params.followupRun.run.agentId ?? resolveDefaultAgentId(params.cfg),
      agentDir: params.followupRun.run.agentDir,
      sessionId: memorySession.sessionId,
      sessionKey: memorySession.sessionKey,
      provider: flushExecution.provider,
      model: flushExecution.model,
    });
    deferredLifecycle.signal.throwIfAborted();
    if (visibleErrorPayloads.length > 0) {
      throw buildVisibleMemoryFlushFailure(visibleErrorPayloads);
    }
    if (
      memoryFlushTools &&
      !persistenceToolCallSucceeded &&
      !memoryFlushResultIsSilent(flushExecution.result)
    ) {
      throw new Error("no persistence tool call succeeded");
    }
    return params.compactionPending && entry?.memoryFlush?.kind !== "failed"
      ? { sessionEntry: entry, outcome: "completed" }
      : await recordMemoryFlushSuccess(
          params,
          params.compactionPending ? undefined : compactionCount,
          entry,
        );
  } catch (error) {
    if (error instanceof MemoryFlushToolsUnavailableError) {
      memoryFlushLog.debug(error.message);
      return { sessionEntry: entry, outcome: "skipped" };
    }
    return await recordFailure(stallGuard?.stall ?? error);
  } finally {
    stallGuard?.stop();
    stopHeartbeat?.();
    if (
      replyOperationPhaseBeforeFlush === "running" &&
      params.replyOperation?.phase === "memory_flushing"
    ) {
      params.replyOperation.setPhase("running");
    }
    if (parentRunId && !abortSignal?.aborted) {
      emitAgentRunStatusEvent({
        runId: parentRunId,
        sessionKey: params.sessionKey,
        phase: "preparing_context",
      });
    }
    await deferredLifecycle.complete();
    if (flushRunRegistered) {
      clearAgentRunContext(flushRunId);
    }
    preparedRunAdmission.close();
    preparedAttempt.release();
  }
}
