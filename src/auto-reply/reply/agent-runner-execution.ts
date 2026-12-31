import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import { hasNonEmptyString } from "@openclaw/normalization-core/string-coerce";
import { hasOutboundReplyContent } from "openclaw/plugin-sdk/reply-payload";
import {
  assertAdmittedRunOperatorAuthority,
  type AdmittedRunContext,
  type PreparedAgentRunAdmission,
} from "../../agents/admitted-run-context.js";
import { resolveBootstrapWarningSignaturesSeen } from "../../agents/bootstrap-budget.js";
import { resolveRunStartupPhase } from "../../agents/embedded-agent-runner/execution-phase.js";
import type { DeferredEmbeddedRunLifecycleManager } from "../../agents/embedded-agent-runner/run/deferred-lifecycle-owner.js";
import type { RunEmbeddedAgentParams } from "../../agents/embedded-agent-runner/run/params.js";
import { appendCurrentInboundContext } from "../../agents/embedded-agent-runner/run/runtime-context-prompt.js";
import { FailoverError } from "../../agents/failover-error.js";
import { appendProviderErrorDetail } from "../../agents/failover/assistant-request-failure-copy.js";
import { classifyFailoverReason } from "../../agents/failover/classify.js";
import { resolveReplyFailoverFacts } from "../../agents/failover/request-error-facts.js";
import type { FailoverReason } from "../../agents/failover/signal.js";
import { renderRateLimitOrOverloadedCopy } from "../../agents/failover/user-copy.js";
import { LiveSessionModelSwitchError } from "../../agents/live-model-switch-error.js";
import { leaseMcpAppModelContextForSessionTurn } from "../../agents/mcp-ui-resource.js";
import { createAgentPatchedSessionModelRunGuard } from "../../agents/session-model-auto-revert.js";
import { suspendSession } from "../../agents/session-suspension.js";
import {
  captureAgentWorkspaceReadiness,
  runWithAgentWorkspaceReadiness,
} from "../../agents/workspace-readiness.js";
import { carriesRecreatedNotice } from "../../agents/worktrees/recreated-notice.js";
import { prepareChildSessionPublication } from "../../channels/message-access/child-session-publication.js";
import { selectLiveRuntimeConfig } from "../../config/runtime-snapshot.js";
import type { SessionEntry } from "../../config/sessions.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import type { CronWorkspaceLease } from "../../cron/run-workspace.js";
import { logVerbose } from "../../globals.js";
import {
  captureAgentRunLifecycleGeneration,
  withAgentRunLifecycleGeneration,
} from "../../infra/agent-events.js";
import { clearAgentRunContext, registerAgentRunContext } from "../../infra/agent-run-registry.js";
import { emitAgentRunStatusEvent } from "../../infra/agent-run-status-events.js";
import { bindAgentRunTerminalWriteSettlement } from "../../infra/agent-run-terminal-writes.js";
import { isDiagnosticsEnabled } from "../../infra/diagnostic-events.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { logSessionTurnCreated } from "../../logging/diagnostic.js";
import {
  isCronExecutionInputProvenance,
  internalTurnRunProjection,
  readHiddenWakeSource,
} from "../../sessions/input-provenance.js";
import { turnInputRecorders } from "../../sessions/reply-operation-steered-input.js";
import { markReplyOperationExecutionStarted } from "../../sessions/session-controller.js";
import {
  ERROR_DETAILS_SEPARATOR,
  isProviderErrorDetailsEnabled,
} from "../../shared/provider-run-failure-presentation.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import { notifyPreparedAgentRunStart } from "../agent-run-start.js";
import type { PreparedReplyTranscriptStart } from "../get-reply-options.types.js";
import { getReplyPayloadMetadata } from "../reply-payload.js";
import { prepareReplyTurnExecution, readRunReplyOrigin } from "./agent-runner-admission.js";
import {
  clearRecoveredAutoFallbackPrimaryProbeSelection,
  resolveRunAfterAutoFallbackPrimaryProbeRecheck,
} from "./agent-runner-auto-fallback.js";
import {
  handleAgentExecutionError,
  isNativeWorkExecutionPhase,
  type ThreadBusyRetryState,
} from "./agent-runner-error-handler.js";
import {
  applyMcpAppModelContext,
  type AppContextTurnParams,
} from "./agent-runner-execution-mcp-context.js";
import { runAgentTurnWithOutcome } from "./agent-runner-execution-outcome.js";
import type {
  AgentTurnCompaction,
  AgentTurnExecutionResult,
  AgentTurnInternalResult,
  AgentTurnParams,
} from "./agent-runner-execution.types.js";
import {
  isNonDirectConversationContext,
  resolveSharedProviderFailureText,
} from "./agent-runner-failure-audience.js";
import {
  markAgentRunFailureReplyPayload,
  resolveTerminalAgentRunFailurePayload,
} from "./agent-runner-failure-reply.js";
import { runAgentFallbackCandidates } from "./agent-runner-fallback-candidate.js";
import type {
  AgentFallbackCycleParams,
  AgentFallbackCycleResult,
  AgentFallbackCycleState,
} from "./agent-runner-fallback-cycle.types.js";
import { settleAgentFallbackCycle } from "./agent-runner-fallback-settlement.js";
import { buildReplyMediaContextParams } from "./agent-runner-media-context.js";
import { createAgentTurnPresentation } from "./agent-runner-presentation.js";
import { prepareReplySubagentContinuation } from "./agent-runner-subagent.js";
import { createAgentTurnTimingTracker } from "./agent-runner-turn-timing.js";
import { shouldNotifyUserAboutCompaction } from "./compaction-notice.js";
import { type CurrentTurnImages, resolveCurrentTurnImages } from "./current-turn-images.js";
import type { FollowupRun } from "./queue.js";
import { resolveReplyFailureVisibility, type DirectBlockDelivery } from "./reply-delivery.js";
import { createReplyMediaContext, type ReplyMediaContext } from "./reply-media-paths.js";
import { resolveReplyOperationAbortReason } from "./reply-operation-abort.js";
import { resolveReplySessionEventDelivery } from "./reply-operation-run-state.js";
import { isReplyProfilerEnabled } from "./reply-timing-tracker.js";
import { resolveReplyRunTrigger } from "./reply-turn-kind.js";

async function executeAgentTurnInternalLoop(
  inputParams: AppContextTurnParams,
  runId: string,
  commitTerminalOutcome: () => void,
  prepareMcpAppModelContext: () => Promise<AppContextTurnParams["mcpAppContextLease"]>,
  preparedRunAdmission: PreparedAgentRunAdmission,
  admittedRunContext: { current?: AdmittedRunContext },
  deferredLifecycle: DeferredEmbeddedRunLifecycleManager,
  compaction: AgentTurnCompaction,
  scheduledMessageActionTurnCapability?: string,
): Promise<AgentTurnInternalResult> {
  let params = inputParams;
  const directBlockDeliveries: DirectBlockDelivery[] = [];
  const runnableRun =
    params.replyOperation?.turnKind === "queued_followup"
      ? params.followupRun.run
      : resolveRunAfterAutoFallbackPrimaryProbeRecheck({
          run: params.followupRun.run,
          entry:
            params.activeSessionStore?.[params.sessionKey ?? ""] ?? params.getActiveSessionEntry(),
          sessionKey: params.sessionKey,
        });
  if (runnableRun !== params.followupRun.run) {
    params.followupRun.run = runnableRun;
  }
  const runtimeConfig = selectLiveRuntimeConfig(runnableRun.config);
  const effectiveRun =
    runtimeConfig === runnableRun.config
      ? runnableRun
      : {
          ...runnableRun,
          config: runtimeConfig,
        };
  let liveModelSwitchRuntimeEntry:
    | Pick<
        SessionEntry,
        "agentHarnessId" | "agentRuntimeOverride" | "modelSelectionLocked" | "pluginOwnerId"
      >
    | undefined;
  const applyLiveModelSwitchToRun = (
    run: FollowupRun["run"],
    err: LiveSessionModelSwitchError,
  ): void => {
    if (run.hasSessionModelOverride) {
      run.modelOverrideSource = "user";
    }
    delete run.hasAutoFallbackProvenance;
    run.provider = err.provider;
    run.model = err.model;
    run.authProfileId = err.authProfileId;
    run.authProfileIdSource = err.authProfileId ? err.authProfileIdSource : undefined;
    run.autoFallbackPrimaryProbe = undefined;
    liveModelSwitchRuntimeEntry = { agentRuntimeOverride: err.agentRuntimeOverride };
  };

  const agentTurnTiming = createAgentTurnTimingTracker({
    profilerEnabled: isReplyProfilerEnabled({ config: runtimeConfig }),
  });
  const messageProvider =
    params.followupRun.run.messageProvider ??
    params.sessionCtx.Surface ??
    params.sessionCtx.Provider;
  const shouldSurfaceToControlUi = isInternalMessageChannel(messageProvider);
  const compactionNotices = { enabled: shouldNotifyUserAboutCompaction(runtimeConfig) };
  const lifecycleGeneration = captureAgentRunLifecycleGeneration(runId);
  if (params.sessionKey) {
    registerAgentRunContext(runId, {
      sessionKey: params.sessionKey,
      ...readRunReplyOrigin(params.sessionCtx),
      ...(params.followupRun.run.sessionId ? { sessionId: params.followupRun.run.sessionId } : {}),
      agentId: params.followupRun.run.agentId,
      lifecycleGeneration,
      verboseLevel: params.resolvedVerboseLevel,
      isControlUiVisible: shouldSurfaceToControlUi,
      webchatCompactionNotices: shouldSurfaceToControlUi && compactionNotices.enabled,
      ...internalTurnRunProjection(
        params.followupRun.run.inputProvenance,
        shouldSurfaceToControlUi,
      ),
      ...(isCronExecutionInputProvenance(params.followupRun.run.inputProvenance) && {
        preserveSessionActivity: true,
      }),
      completionSource: params.completionSource,
      ...(params.opts?.onRestartResumeSaved &&
      params.opts.sourceReplyDeliveryMode !== "message_tool_only"
        ? { onRestartResumeSaved: AsyncLocalStorage.bind(params.opts.onRestartResumeSaved) }
        : {}),
      sessionEventDelivery: resolveReplySessionEventDelivery(params.opts, params.followupRun.run),
      privateParentCompletion:
        params.followupRun.run.internalEventExecution?.privateParentCompletion,
      sessionEventScheduledOrigin: params.followupRun.run.internalEventExecution?.scheduledOrigin,
      sessionEventRequesterOrigin: params.followupRun.run.internalEventExecution?.requesterOrigin,
      sessionEventRequesterSteerEligible:
        params.followupRun.run.internalEventExecution?.requesterSteerEligible,
      execSourceRunId: params.followupRun.run.internalEventExecution?.execSourceRunId,
      resumesRunId: params.followupRun.run.internalEventExecution?.resumesRunId,
      wakeSource: readHiddenWakeSource(params.followupRun.run.inputProvenance),
    });
    bindAgentRunTerminalWriteSettlement(preparedRunAdmission.operationalRunInstance);
  }
  if (isDiagnosticsEnabled(runtimeConfig)) {
    const trigger = resolveReplyRunTrigger(params);
    logSessionTurnCreated({
      runId,
      sessionKey: params.sessionKey,
      sessionId: params.followupRun.run.sessionId,
      agentId: params.followupRun.run.agentId,
      channel: messageProvider,
      trigger: trigger === "cron" ? "event" : trigger,
    });
  }
  let replyMediaContext: ReplyMediaContext;
  let currentTurnImages: CurrentTurnImages;
  let modelPatch: Awaited<ReturnType<typeof createAgentPatchedSessionModelRunGuard>>;
  try {
    replyMediaContext =
      params.replyMediaContext ??
      agentTurnTiming.measureSync("reply_media_context", () =>
        createReplyMediaContext(
          buildReplyMediaContextParams(params.followupRun, params.sessionKey, runtimeConfig),
        ),
      );
    const hasQueuedCurrentTurnImages =
      params.followupRun.currentTurnImagesPrepared === true ||
      Object.hasOwn(params.followupRun, "images") ||
      Object.hasOwn(params.followupRun, "imageOrder");
    currentTurnImages = hasQueuedCurrentTurnImages
      ? {
          images: params.followupRun.images,
          imageOrder: params.followupRun.imageOrder,
          mediaImageLayout: params.followupRun.mediaImageLayout,
        }
      : await agentTurnTiming.measure("current_turn_images", () =>
          resolveCurrentTurnImages({
            ctx: params.sessionCtx,
            cfg: runtimeConfig,
            images: params.opts?.images,
            imageOrder: params.opts?.imageOrder,
          }),
        );
    const modelContextLease = await prepareMcpAppModelContext();
    if (modelContextLease) {
      params = { ...params, mcpAppContextLease: modelContextLease };
    }
    ({ params, currentTurnImages } = applyMcpAppModelContext(params, currentTurnImages));
    modelPatch = await createAgentPatchedSessionModelRunGuard({
      cfg: runtimeConfig,
      agentId: params.followupRun.run.agentId,
      sessionKey: params.sessionKey,
      storePath: params.storePath,
      assertReadCurrent: () => {
        params.replyOperation?.abortSignal?.throwIfAborted();
        params.opts?.abortSignal?.throwIfAborted();
        preparedRunAdmission.assertSourceCurrent();
      },
      onError: (error) =>
        logVerbose(`agent model patch reconciliation failed: ${formatErrorMessage(error)}`),
    });
  } catch (error) {
    clearAgentRunContext(runId, lifecycleGeneration);
    throw error;
  }
  let didNotifyAgentRunStart = false;
  let lastRunStartupPhase: ReturnType<typeof resolveRunStartupPhase>;
  let toolExecutionStarted = false;
  let nativeWorkObserved = false;
  const createAgentRunStartCallbacks = () => {
    let active = true;
    let preparedTranscriptStart: PreparedReplyTranscriptStart | null | undefined =
      (params.opts?.onPreparedAgentRunStart || params.opts?.onAgentRunStart) && params.sessionKey
        ? undefined
        : null;
    let transcriptStartPreparation: Promise<void> | undefined;
    const prepareAgentRunStart = () => {
      if (
        !active ||
        didNotifyAgentRunStart ||
        preparedTranscriptStart !== undefined ||
        !params.sessionKey
      ) {
        return undefined;
      }
      if (transcriptStartPreparation) {
        return transcriptStartPreparation;
      }
      const target = {
        agentId: effectiveRun.agentId,
        sessionId: params.replyOperation?.sessionId ?? effectiveRun.sessionId,
        sessionKey: params.sessionKey,
        storePath:
          params.storePath ??
          resolveSessionStorePathCore(runtimeConfig.session?.store, {
            agentId: effectiveRun.agentId,
          }),
      };
      return (transcriptStartPreparation = (async () => {
        using _ = agentTurnTiming.observe(params.opts?.onTranscriptStartPreparation);
        const { readSessionTranscriptStartAsync } =
          await import("../../config/sessions/session-transcript-watermark.js");
        const prepared = await readSessionTranscriptStartAsync(target);
        preparedRunAdmission.assertSourceCurrent();
        params.opts?.abortSignal?.throwIfAborted();
        params.replyOperation?.abortSignal?.throwIfAborted();
        if (active && !didNotifyAgentRunStart) {
          preparedTranscriptStart = prepared;
        }
      })());
    };
    const notifyAgentRunStart = (transcriptStart?: PreparedReplyTranscriptStart | null) => {
      const prepared = transcriptStart === undefined ? preparedTranscriptStart : transcriptStart;
      if (!active || didNotifyAgentRunStart || prepared === undefined) {
        return;
      }
      didNotifyAgentRunStart = true;
      if (params.replyOperation) {
        markReplyOperationExecutionStarted(params.replyOperation);
      }
      params.followupRun.run.internalEventExecution?.onStarted(runId);
      notifyPreparedAgentRunStart(params.opts, {
        runId,
        executionIdentityToken: admittedRunContext.current?.executionIdentityToken,
        transcriptStart: prepared,
      });
    };
    const signalExecutionPhaseForTyping = (
      info: Parameters<NonNullable<RunEmbeddedAgentParams["onExecutionPhase"]>>[0],
    ) => {
      if (isNativeWorkExecutionPhase(info.phase)) {
        nativeWorkObserved = true;
      }
      if (!active) {
        return;
      }
      agentTurnTiming.logExecutionPhaseIfSlow({
        runId,
        sessionId: params.followupRun.run.sessionId,
        sessionKey: params.sessionKey,
        phase: info.phase,
      });
      const startupPhase = resolveRunStartupPhase(info.phase);
      if (startupPhase && startupPhase !== lastRunStartupPhase) {
        lastRunStartupPhase = startupPhase;
        emitAgentRunStatusEvent({ runId, phase: startupPhase });
      }
      if (
        info.phase === "turn_accepted" ||
        info.phase === "model_call_started" ||
        info.phase === "process_spawned"
      ) {
        params.mcpAppContextLease?.commit();
      }
      if (info.phase === "tool_execution_started") {
        toolExecutionStarted = true;
      }
      if (info.phase === "before_agent_reply") {
        params.followupRun.run.internalEventExecution?.onStarted(runId);
      }
      const isUserVisibleExecutionActivity =
        info.phase === "turn_accepted" ||
        info.phase === "process_spawned" ||
        info.phase === "model_call_started" ||
        info.phase === "tool_execution_started" ||
        info.phase === "assistant_output_started";
      if (isUserVisibleExecutionActivity) {
        notifyAgentRunStart();
        void (
          params.typingSignals.signalExecutionActivity?.() ?? params.typingSignals.signalRunStart()
        ).catch((err: unknown) => {
          logVerbose(`execution phase typing signal failed: ${String(err)}`);
        });
      }
      const automation = params.followupRun.run.scheduledAutomation;
      automation?.onExecutionPhase?.({
        ...info,
        jobId: automation.job.id,
        agentId: effectiveRun.agentId,
        sessionId: params.followupRun.run.sessionId,
        sessionKey: params.sessionKey,
        runId,
      });
    };
    return {
      prepareAgentRunStart,
      notifyAgentRunStart,
      hasAgentRunStarted: () => didNotifyAgentRunStart,
      signalExecutionPhaseForTyping,
      close: () => {
        active = false;
      },
    };
  };
  let cycle: AgentFallbackCycleResult;
  let liveModelSwitchRetries = 0;
  const threadBusyRetry: ThreadBusyRetryState = { attempts: 0 };
  const fallbackCycleState: AgentFallbackCycleState = {
    goalUsage: params.goalUsage ?? {},
    deferredLifecycle,
    lifecycleGeneration,
    turnStartedAtMs: Date.now(),
    compaction,
    postCompactionModelAttempted: false,
    attemptedRuntimeProvider: params.followupRun.run.provider,
    attemptedRuntimeModel: params.followupRun.run.model,
    bootstrapPromptWarningSignaturesSeen: resolveBootstrapWarningSignaturesSeen(
      params.getActiveSessionEntry()?.systemPromptReport,
    ),
  };
  const clearRecoveredAutoFallbackPrimaryProbe = async (paramsForClear: {
    provider: string;
    model: string;
  }): Promise<void> =>
    clearRecoveredAutoFallbackPrimaryProbeSelection({
      run: effectiveRun,
      ...paramsForClear,
      sessionKey: params.sessionKey,
      activeSessionStore: params.activeSessionStore,
      getActiveSessionEntry: params.getActiveSessionEntry,
      storePath: params.storePath,
    });

  let subagentContinuationPrepared = false;
  while (true) {
    fallbackCycleState.cliSlotSuspension = undefined;
    try {
      await prepareChildSessionPublication(params.followupRun.run);
      if (!subagentContinuationPrepared) {
        await prepareReplySubagentContinuation(params, runId, runtimeConfig, preparedRunAdmission);
        subagentContinuationPrepared = true;
      }
      const presentation = createAgentTurnPresentation({
        turn: params,
        replyMediaContext,
        directBlockDeliveries,
      });
      const cycleParams: AgentFallbackCycleParams = {
        preparedRunAdmission,
        scheduledMessageActionTurnCapability,
        turn: params,
        effectiveRun,
        runtimeConfig,
        liveModelSwitchRuntimeEntry,
        runId,
        runAbortSignal: fallbackCycleState.deferredLifecycle.signal,
        currentTurnImages,
        state: fallbackCycleState,
        presentation,
        directBlockDeliveries,
        createAgentRunStartCallbacks,
        compactionNotices,
        timing: agentTurnTiming,
        modelPatch,
        shouldSurfaceToControlUi,
        commitTerminalOutcome,
        clearRecoveredAutoFallbackPrimaryProbe,
      };
      let fallbackResult: Awaited<ReturnType<typeof runAgentFallbackCandidates>>;
      try {
        fallbackResult = await runAgentFallbackCandidates(cycleParams);
      } finally {
        await captureAgentWorkspaceReadiness(params.sessionKey)?.waitUntilReady();
      }
      cycleParams.timing.logIfSlow({
        runId: cycleParams.runId,
        sessionId: cycleParams.turn.followupRun.run.sessionId,
        sessionKey: cycleParams.turn.sessionKey,
        outcome: "completed",
      });
      cycle = await settleAgentFallbackCycle({ cycle: cycleParams, fallbackResult });
    } catch (err) {
      if (err instanceof LiveSessionModelSwitchError) {
        liveModelSwitchRetries += 1;
      }
      const action = await handleAgentExecutionError({
        turn: params,
        error: err,
        toolExecutionStarted,
        runtimeConfig,
        runId,
        state: fallbackCycleState,
        liveModelSwitchRetries,
        threadBusyRetry,
        nativeWorkStarted: nativeWorkObserved,
        shouldSurfaceToControlUi,
        timing: agentTurnTiming,
        modelPatch,
        resolveVisibleReplyDelivery: () =>
          resolveReplyFailureVisibility(params.resolveVisibleReplyDelivery, directBlockDeliveries),
      });
      if (action.kind !== "retry") {
        cycle = action;
        if (action.kind === "final" && fallbackCycleState.cliSlotSuspension) {
          void suspendSession(fallbackCycleState.cliSlotSuspension);
        }
      } else {
        if (action.liveModelSwitchError) {
          for (const run of new Set([params.followupRun.run, runnableRun, effectiveRun])) {
            applyLiveModelSwitchToRun(run, action.liveModelSwitchError);
          }
        }
        continue;
      }
    }
    if (cycle.kind !== "completed" || cycle.terminalRunFailed) {
      for (const recorder of turnInputRecorders(
        params.replyOperation,
        params.followupRun.userTurnTranscriptRecorder ?? params.opts?.userTurnTranscriptRecorder,
      )) {
        if (recorder.getPersistedMessage?.()?.["__openclaw"]?.chatSendRuntime?.recordingRevision) {
          await recorder.waitForRuntimePersistence();
        } else if (cycle.kind !== "aborted" || cycle.reason === "user") {
          const revision =
            recorder.getPendingInputMessage?.()?.["__openclaw"]?.chatSendRuntime?.recordingRevision;
          if (revision && !recorder.isBlocked()) {
            const { excludeUnsentRecording } =
              await import("../../sessions/user-turn-transcript-updates.js");
            await excludeUnsentRecording(recorder, revision, () =>
              preparedRunAdmission.assertSourceCurrent(),
            );
          }
        }
      }
    }
    if (cycle.kind === "aborted") {
      return { ...cycle, sessionWriter: fallbackCycleState.sessionWriter };
    }
    if (cycle.kind === "final") {
      return {
        ...cycle,
        ...fallbackCycleState.goalUsage,
        sessionWriter: fallbackCycleState.sessionWriter,
        resolved: {
          provider: fallbackCycleState.attemptedRuntimeProvider,
          model: fallbackCycleState.attemptedRuntimeModel,
        },
      };
    }
    break;
  }
  const {
    runResult,
    fallbackProvider,
    fallbackModel,
    fallbackExhausted,
    fallbackAttempts,
    terminalRunFailed,
  } = cycle;

  let sharedFailureRendered = false;
  const audience = params.followupRun.providerFailureAudience;
  if (audience) {
    for (const payload of runResult.payloads ?? []) {
      const metadata = getReplyPayloadMetadata(payload);
      const failure = metadata?.providerFailure;
      if (
        !payload.isError ||
        !metadata?.terminalProviderError ||
        metadata.precedingInputAnswer ||
        (failure?.reason !== "server_error" && failure?.reason !== "overloaded")
      ) {
        continue;
      }
      const raw = failure.rawError ?? "";
      const error = new FailoverError(raw, {
        reason: failure.reason,
        rateLimitResetAt: failure.rateLimitResetAt,
        rateLimitRetriesExhausted: failure.rateLimitRetriesExhausted,
      });
      const text = resolveSharedProviderFailureText({
        error,
        facts: resolveReplyFailoverFacts(error, raw, runtimeConfig),
        sessionCtx: params.sessionCtx,
        audience,
        toolExecutionStarted,
        config: runtimeConfig,
      });
      if (text) {
        payload.text = text;
        sharedFailureRendered = true;
        break;
      }
    }
  }
  const groupChat = isNonDirectConversationContext(params.sessionCtx);
  const showDetail = isProviderErrorDetailsEnabled(runtimeConfig, groupChat ? "group" : "direct");
  const withDetail = (copy: string, raw: unknown, reason?: FailoverReason | null, code?: string) =>
    showDetail ? appendProviderErrorDetail(copy, raw, reason, code, groupChat) : copy;
  if (groupChat || !showDetail) {
    for (const payload of runResult.payloads ?? []) {
      const metadata = getReplyPayloadMetadata(payload);
      if (metadata?.providerNoticeSentence) {
        continue;
      }
      const failure = metadata?.providerFailure;
      const copy = payload.text?.split(ERROR_DETAILS_SEPARATOR)[0];
      if (payload.isError && copy && (failure || copy !== payload.text)) {
        payload.text = withDetail(copy, failure?.rawError, failure?.reason, failure?.code);
      }
    }
  }
  const hasPreservedContent = runResult.payloads?.some((payload) =>
    payload.isError
      ? getReplyPayloadMetadata(payload)?.providerNoticeSentence
      : !payload.isReasoning && hasOutboundReplyContent(payload, { trimText: true }),
  );
  if (!sharedFailureRendered && !hasPreservedContent) {
    const providerFailure = runResult.payloads
      ?.filter((payload) => payload.isError)
      .map((payload) => getReplyPayloadMetadata(payload)?.providerFailure)
      .find((failure) => failure?.rateLimitRetriesExhausted !== undefined);
    const metaErrorMsg = runResult.meta?.error?.message ?? "";
    const rawErrorPayloadText =
      runResult.payloads?.find(
        (p) => p.isError && hasNonEmptyString(p.text) && !p.text.startsWith("⚠️"),
      )?.text ?? "";
    const errorCandidate = metaErrorMsg || rawErrorPayloadText;
    const candidateReason =
      providerFailure?.reason ?? (errorCandidate ? classifyFailoverReason(errorCandidate) : null);
    const formattedErrorCandidate =
      candidateReason === "rate_limit" || candidateReason === "overloaded"
        ? renderRateLimitOrOverloadedCopy({
            reason: candidateReason,
            raw: errorCandidate,
            rateLimitRetriesExhausted: providerFailure?.rateLimitRetriesExhausted,
          })
        : undefined;
    if (formattedErrorCandidate) {
      const failure = runResult.payloads?.find(
        (payload) => payload.isError && payload.failure?.failoverReason === candidateReason,
      )?.failure;
      runResult.payloads = [
        markAgentRunFailureReplyPayload({
          text: withDetail(
            formattedErrorCandidate,
            providerFailure?.rawError ?? errorCandidate,
            candidateReason,
          ),
          isError: true,
          ...(failure ? { failure } : {}),
        }),
      ];
    }
  }
  const patchedModelNeedsRevert = terminalRunFailed
    ? false
    : (modelPatch.captureFallbackFailure(fallbackAttempts) ?? false);
  await modelPatch.finish(!terminalRunFailed && !patchedModelNeedsRevert);
  if (terminalRunFailed && runResult.meta.suppressErrorNotice === true) {
    runResult.payloads = runResult.payloads?.filter((payload) => payload.isError !== true);
  }
  const terminalFailurePayload = terminalRunFailed
    ? await resolveTerminalAgentRunFailurePayload({
        result: runResult,
        run: {
          ...params.followupRun.run,
          replyOperation: params.replyOperation,
          scheduledAutomation: params.followupRun.run.scheduledAutomation !== undefined,
          trigger: resolveReplyRunTrigger(params),
          currentInboundEventKind: params.followupRun.currentInboundEventKind,
        },
        visibleReplyDelivered: () =>
          resolveReplyFailureVisibility(params.resolveVisibleReplyDelivery, directBlockDeliveries),
      })
    : undefined;

  return {
    kind: "settled",
    ...(cycle.goalUsageUnavailable ? { goalUsageUnavailable: true as const } : {}),
    ...(cycle.goalTokens !== undefined ? { goalTokens: cycle.goalTokens } : {}),
    sessionWriter: fallbackCycleState.sessionWriter,
    maintenanceAuthProfile: fallbackCycleState.maintenanceAuthProfile,
    result: runResult,
    resolved: { provider: fallbackProvider, model: fallbackModel },
    fallback: {
      exhausted: fallbackExhausted,
      attempts: fallbackAttempts,
      liveNotice: fallbackCycleState.liveFallbackNotice,
    },
    autoCompactionCount: compaction.count,
    hasDirectlySentBlockReply:
      directBlockDeliveries.some((delivery) => delivery.terminalDeliveryConfirmed === true) ||
      undefined,
    directBlockDeliveries,
    ...(terminalRunFailed
      ? {
          status: "failed" as const,
          terminalFailurePayload,
          ...(fallbackCycleState.postCompactionModelAttempted
            ? { postCompactionModelFailure: true as const }
            : {}),
        }
      : { status: "ok" as const }),
  };
}

async function executeAgentTurnOutcome(
  executionParams: AppContextTurnParams,
  runId: string,
): Promise<AgentTurnExecutionResult> {
  const requester = executionParams.followupRun.operatorAuthority;
  if (requester) {
    assertAdmittedRunOperatorAuthority(requester);
  }
  let modelContextLease: AppContextTurnParams["mcpAppContextLease"];
  const prepareMcpAppModelContext = async () => {
    modelContextLease = await leaseMcpAppModelContextForSessionTurn({
      agentId: executionParams.followupRun.run.agentId,
      sessionId: executionParams.followupRun.run.sessionId,
      sessionKey: executionParams.sessionKey ?? executionParams.followupRun.run.sessionKey,
      requesterId: requester?.profileId,
    });
    return modelContextLease;
  };
  const compaction: AgentTurnCompaction = { count: 0, durable: [] };
  const completedCompaction = () =>
    compaction.count > 0 || compaction.durable.length > 0
      ? { compaction: { count: compaction.count, durable: [...compaction.durable] } }
      : {};
  let terminalOutcomeCommitted = false;
  const commitTerminalOutcome = () => {
    if (terminalOutcomeCommitted) {
      return;
    }
    terminalOutcomeCommitted = true;
    executionParams.replyOperation?.freezeAbort();
  };
  const lifecycleGeneration = captureAgentRunLifecycleGeneration(runId);
  try {
    const internal = await withAgentRunLifecycleGeneration(lifecycleGeneration, async () => {
      try {
        const execution = await prepareReplyTurnExecution(executionParams, runId);
        let workspaceLease: CronWorkspaceLease | undefined;
        let acquiring: Promise<void> | undefined;
        let closed = false;
        try {
          execution.preparedRunAdmission.assertSourceCurrent();
          const run = executionParams.followupRun.run;
          const entry = executionParams.getActiveSessionEntry();
          const readiness = captureAgentWorkspaceReadiness(executionParams.sessionKey);
          let ready: Promise<void> | undefined;
          if (run.scheduledAutomation) {
            const { prepareCronSessionWorktree } = await import("../../cron/run-workspace.js");
            execution.preparedRunAdmission.assertSourceCurrent();
            const workspace = await prepareCronSessionWorktree({
              sessionKey: executionParams.sessionKey ?? run.sessionKey ?? run.sessionId,
              entry,
              workspaceDir: run.workspaceDir,
              cwd: run.cwd,
              assertCurrent: () => {
                execution.deferredLifecycle.signal?.throwIfAborted();
                execution.preparedRunAdmission.assertSourceCurrent();
              },
              signal: execution.deferredLifecycle.signal,
            });
            workspaceLease = workspace.lease;
            run.workspaceDir = workspace.workspaceDir;
            run.cwd = workspace.cwd;
            if (workspace.notice && !carriesRecreatedNotice(executionParams.followupRun)) {
              executionParams.followupRun.currentInboundContext = appendCurrentInboundContext(
                executionParams.followupRun.currentInboundContext,
                [{ kind: "runtime-instruction", text: workspace.notice }],
              );
            }
          } else if (entry?.worktree) {
            const { id } = entry.worktree;
            const retain = async () => {
              const { acquireWorktreeRunLease } =
                await import("../../agents/worktrees/run-lease.js");
              execution.preparedRunAdmission.assertSourceCurrent();
              execution.deferredLifecycle.signal?.throwIfAborted();
              workspaceLease = await acquireWorktreeRunLease(id);
            };
            if (readiness?.isReady?.() === false) {
              ready = readiness.waitUntilReady().then(() => {
                if (!closed) {
                  acquiring = retain();
                }
                return acquiring;
              });
              void ready.catch(() => {});
            } else {
              await retain();
            }
          }
          execution.preparedRunAdmission.assertSourceCurrent();
          const execute = () =>
            executeAgentTurnInternalLoop(
              executionParams,
              runId,
              commitTerminalOutcome,
              prepareMcpAppModelContext,
              execution.preparedRunAdmission,
              execution.admittedRunContext,
              execution.deferredLifecycle,
              compaction,
              execution.scheduledMessageActionTurnCapability,
            );
          return await (ready && readiness
            ? runWithAgentWorkspaceReadiness({ ...readiness, waitUntilReady: () => ready }, execute)
            : execute());
        } finally {
          closed = true;
          try {
            await execution.close();
          } finally {
            await acquiring?.catch(() => {});
            await workspaceLease?.release();
          }
        }
      } finally {
        modelContextLease?.rollback();
        commitTerminalOutcome();
      }
    });
    const abortReason =
      internal.kind !== "aborted" &&
      resolveReplyOperationAbortReason(executionParams.replyOperation);
    if (abortReason) {
      return {
        runId,
        outcome: {
          kind: "aborted",
          reason: abortReason,
          sessionWriter: internal.sessionWriter,
          ...completedCompaction(),
        },
      };
    }
    const outcome: AgentTurnExecutionResult["outcome"] =
      internal.kind === "final"
        ? {
            kind: "rejected",
            ...(internal.goalUsageUnavailable ? { goalUsageUnavailable: true as const } : {}),
            ...(internal.goalTokens !== undefined ? { goalTokens: internal.goalTokens } : {}),
            sessionWriter: internal.sessionWriter,
            payload: internal.payload,
            resolved: internal.resolved,
            ...(internal.postCompactionModelFailure
              ? { postCompactionModelFailure: internal.postCompactionModelFailure }
              : {}),
          }
        : internal;
    return {
      runId,
      outcome: { ...outcome, ...completedCompaction() },
    };
  } catch (error) {
    const abortReason = resolveReplyOperationAbortReason(executionParams.replyOperation, error);
    if (abortReason) {
      return { runId, outcome: { kind: "aborted", reason: abortReason, ...completedCompaction() } };
    }
    throw error;
  }
}

export async function executeAgentTurn(params: AgentTurnParams): Promise<AgentTurnExecutionResult> {
  params.opts?.onRunVerbosityResolved?.({
    verboseLevelOverride: params.followupRun.run.verboseLevelOverride,
    resolvedVerboseLevel: params.resolvedVerboseLevel,
  });
  const runId = params.opts?.runId ?? crypto.randomUUID();
  const executionParams =
    params.opts?.runId === runId ? params : { ...params, opts: { ...params.opts, runId } };
  return await runAgentTurnWithOutcome(executionParams, runId, () =>
    executeAgentTurnOutcome(executionParams, runId),
  );
}
