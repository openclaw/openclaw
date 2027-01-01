import { asPositiveFiniteNumber as resolvePositiveContextTokens } from "@openclaw/normalization-core/number-coercion";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  hasAcceptedSessionSpawn,
  hasOwedSessionSpawn,
} from "../../agents/accepted-session-spawn.js";
import { listChatRunningSessions } from "../../agents/bash-tools.exec-notify.js";
import {
  formatMcpCatalogMissMessage,
  isEmbeddedRunTerminalToolFailure,
} from "../../agents/embedded-agent-runner/terminal-tool-failure.js";
import { keepsLearning, learningProgress } from "../../agents/knowledge-scribe-scope.js";
import { prepareSessionAccessProgramRepair } from "../../agents/session-access-program.js";
import {
  getReplyPayloadMetadata,
  shouldSuppressReasoningPayload,
} from "../../auto-reply/reply-payload.js";
import { SESSION_TOTAL_TOKENS_VERSION } from "../../config/sessions.js";
import {
  resolveProjectedSessionContextTokens,
  resolveTrustedSessionContextTokens,
} from "../../config/sessions/context-token-provenance.js";
import { reduceSessionBookkeeping } from "../../config/sessions/session-entry-patch-operation.js";
import type { AutomationResult } from "../../infra/agent-run-registry.types.js";
import { runWithExportedDiagnosticTraceContext } from "../../infra/diagnostic-trace-propagation.js";
import { resolveSourceDeliveryOutcome } from "../../infra/outbound/source-delivery-plan.js";
import { hasReplyPayloadContent } from "../../interactive/payload.js";
import type { ReplyOperation } from "../../sessions/session-controller.contracts.js";
import { readSessionWatchdogFailure } from "../../sessions/session-controller.watchdog-error.js";
import { createLazyImportLoader } from "../../shared/lazy-promise.js";
import { hasPendingAutomationContinuation } from "../automation-result.js";
import { normalizeCronCompletionText } from "../completion-status.js";
import { learningReportError } from "../conversation-learning.js";
import {
  createCronRunDiagnosticsFromAgentResult,
  createCronRunDiagnosticsFromError,
  mergeCronRunDiagnostics,
} from "../run-diagnostics.js";
import type {
  CronDeliveryTrace,
  CronDeliveryTraceMessageTarget,
  CronFailureNotificationDetail,
  CronRunTelemetry,
} from "../types.js";
import { resolveCronChannelOutputPolicy } from "./channel-output-policy.js";
import type { DispatchCronDeliveryState } from "./delivery-dispatch-types.js";
import { resolveCronPayloadOutcome } from "./helpers.js";
import {
  buildCronDeliveryTrace,
  collectFinalCronMessageToolTargets,
  loadCronDeliveryRuntime,
} from "./run-delivery-trace.js";
import type { PreparedCronRunContext } from "./run-prepare.js";
import {
  adoptCronRunSessionMetadata,
  setCronSessionAgentHarnessId,
  setCronSessionRuntimeModel,
} from "./run-session-state.js";
import { resolveCronRunUsage } from "./run-usage.js";
import {
  DEFAULT_CONTEXT_TOKENS,
  deriveSessionTotalTokens,
  hasNonzeroUsage,
} from "./run.runtime.js";
import type { CronExecutionResult, RunCronAgentTurnResult } from "./run.types.js";
import { cleanupCronRunSessionAfterRun } from "./session-cleanup.js";

const cronContextRuntimeLoader = createLazyImportLoader(() => import("./run-context.runtime.js"));

export function resolveCronRecoveryClassification(
  operation?: Pick<ReplyOperation, "staleExpiryReason" | "recoveryClassification" | "abortSignal">,
  options?: { includePendingTools: boolean },
): string | undefined {
  if (operation?.staleExpiryReason === "rate_limited") {
    return undefined;
  }
  const classification = operation?.recoveryClassification;
  const failure = options?.includePendingTools
    ? readSessionWatchdogFailure(operation?.abortSignal.reason)
    : undefined;
  return classification && failure?.pendingTools.length
    ? `${classification} staleReason=${failure.staleReason} pendingTools=${JSON.stringify(failure.pendingTools)}`
    : classification;
}

export function resolveCronRecoveryFailureDetail(
  classification?: string,
): CronFailureNotificationDetail | undefined {
  return classification?.trim() ? { kind: "agent-stall", classification } : undefined;
}

export async function finalizeCronRun(params: {
  runId: string;
  prepared: PreparedCronRunContext;
  automationResult?: AutomationResult;
  execution: CronExecutionResult;
  abortReason: () => string;
  isAborted: () => boolean;
  settleUsage: (contextTokens: number) => Promise<CronRunTelemetry["usage"]>;
  markCronRunSessionCleanupHandled: () => void;
  beforeSessionDelete: () => void;
  recoveryClassification?: string;
  recoveryError?: string;
}): Promise<RunCronAgentTurnResult> {
  const { prepared, execution, recoveryClassification, recoveryError } = params;
  const onResultReady = () =>
    prepared.input.onExecutionPhase?.({ jobId: prepared.input.job.id, phase: "result_ready" });
  if (
    prepared.deliveryRequested &&
    !hasAcceptedSessionSpawn(execution.runResult.acceptedSessionSpawns)
  ) {
    onResultReady();
  }
  const finalRunResult = execution.runResult;
  // A denial from another attempt belongs in diagnostics, not ahead of the selected failure.
  const failureSignal = finalRunResult.meta?.failureSignal ?? execution.carriedExecDenial;
  const diagnosticResult = execution.carriedExecDenial
    ? { ...finalRunResult, meta: { ...finalRunResult.meta, failureSignal } }
    : finalRunResult;
  const replyDisposition = finalRunResult.meta?.terminalReply?.disposition ?? "empty";
  const pendingContinuation = hasPendingAutomationContinuation(finalRunResult.meta);
  const includeReasoning = prepared.agentPayload?.includeReasoning === true;
  const visiblePayloads = (finalRunResult.payloads ?? []).filter(
    (payload) => !shouldSuppressReasoningPayload(payload),
  );
  const conflictNotice = finalRunResult.meta?.workspaceConflictNotice;
  const notices = visiblePayloads.filter(
    (payload) => conflictNotice !== undefined && payload.text === conflictNotice,
  );
  const payloads = visiblePayloads.filter((payload) => !notices.includes(payload));
  const finishRun: typeof prepared.withRunSession = (outcome) =>
    prepared.withRunSession(conflictNotice ? { ...outcome, conflictNotice } : outcome);
  const cleanupRunSession = async (reason: string) => {
    await cleanupCronRunSessionAfterRun({
      job: prepared.input.job,
      agentSessionKey: prepared.agentSessionKey,
      sessionId: prepared.currentRunSessionId(),
      lifecycleRevision: prepared.cronSession.lifecycleRevision,
      sessionUpdatedAt: prepared.cronSession.sessionEntry.updatedAt,
      beforeDelete: params.beforeSessionDelete,
      reason,
    });
    params.markCronRunSessionCleanupHandled();
  };

  if (!params.isAborted()) {
    if (finalRunResult.meta?.systemPromptReport) {
      prepared.cronSession.sessionEntry.systemPromptReport = finalRunResult.meta.systemPromptReport;
    }
    if (finalRunResult.meta?.executionTrace?.runner !== "cli") {
      adoptCronRunSessionMetadata({
        entry: prepared.cronSession.sessionEntry,
        sessionKey: prepared.agentSessionKey,
        runMeta: finalRunResult.meta?.agentMeta,
      });
    }
  }
  const usage = resolveCronRunUsage(execution.completedPromptRuns);
  const lastCallUsage = finalRunResult.meta?.agentMeta?.lastCallUsage;
  const promptTokens = finalRunResult.meta?.agentMeta?.promptTokens;
  const modelUsed = finalRunResult.meta?.agentMeta?.model ?? execution.fallbackModel;
  const providerUsed = finalRunResult.meta?.agentMeta?.provider ?? execution.fallbackProvider;
  const runtimeContextTokens = resolvePositiveContextTokens(
    finalRunResult.meta?.agentMeta?.contextTokens,
  );
  const { contextTokens: modelContextTokens, authoredContextTokens } = (
    await cronContextRuntimeLoader.load()
  ).resolveModelContextTokenProjection({
    cfg: prepared.cfgWithAgentDefaults,
    provider: providerUsed,
    model: modelUsed,
    allowAsyncLoad: false,
  });
  const agentHarnessId = normalizeOptionalString(finalRunResult.meta?.agentMeta?.agentHarnessId);
  const retainedRuntimeContextTokens = resolveTrustedSessionContextTokens({
    entry: prepared.cronSession.sessionEntry,
    provider: providerUsed,
    model: modelUsed,
    agentHarnessId,
  });
  const projectedContextTokens = resolveProjectedSessionContextTokens({
    entry: prepared.cronSession.sessionEntry,
    provider: providerUsed,
    model: modelUsed,
    agentHarnessId,
    resolvedContextTokens: modelContextTokens,
    authoredContextTokens,
  });
  const contextTokens = runtimeContextTokens ?? projectedContextTokens ?? DEFAULT_CONTEXT_TOKENS;
  const projectedUsesPersistedContext =
    retainedRuntimeContextTokens !== undefined &&
    (prepared.cronSession.sessionEntry.modelSelectionLocked === true ||
      (authoredContextTokens === undefined &&
        projectedContextTokens === retainedRuntimeContextTokens));
  const contextTokensSource =
    runtimeContextTokens !== undefined
      ? (finalRunResult.meta?.agentMeta?.contextTokensSource ?? "resolved")
      : projectedUsesPersistedContext
        ? prepared.cronSession.sessionEntry.contextTokensSource
        : "resolved";

  if (!params.isAborted()) {
    const repair =
      prepared.input.job.cyberAccessProgram === undefined
        ? prepareSessionAccessProgramRepair({
            config: prepared.cfgWithAgentDefaults,
            agentId: prepared.agentId,
            entry: prepared.cronSession.sessionEntry,
            meta: finalRunResult.meta?.agentMeta,
          })
        : undefined;
    if (repair) {
      Object.assign(
        prepared.cronSession.sessionEntry,
        reduceSessionBookkeeping(prepared.cronSession.sessionEntry, repair),
      );
    }
    setCronSessionRuntimeModel({
      entry: prepared.cronSession.sessionEntry,
      provider: providerUsed,
      model: modelUsed,
    });
    setCronSessionAgentHarnessId({
      entry: prepared.cronSession.sessionEntry,
      agentHarnessId,
    });
    prepared.cronSession.sessionEntry.contextTokens = contextTokens;
    prepared.cronSession.sessionEntry.contextTokensSource = contextTokensSource;
  }
  if (
    execution.currentContextSnapshot ||
    hasNonzeroUsage(usage) ||
    hasNonzeroUsage(finalRunResult.meta?.agentMeta?.usage)
  ) {
    const totalTokens = execution.currentContextSnapshot
      ? execution.currentContextSnapshot.tokens
      : deriveSessionTotalTokens({ lastCallUsage, contextTokens, promptTokens });
    if (totalTokens !== undefined) {
      prepared.cronSession.sessionEntry.totalTokens = totalTokens;
      prepared.cronSession.sessionEntry.totalTokensFresh = true;
      prepared.cronSession.sessionEntry.totalTokensVersion = SESSION_TOTAL_TOKENS_VERSION;
    } else {
      prepared.cronSession.sessionEntry.totalTokens = undefined;
      prepared.cronSession.sessionEntry.totalTokensFresh = false;
      prepared.cronSession.sessionEntry.totalTokensVersion = undefined;
    }
    if (prepared.runSessionKey === prepared.agentSessionKey) {
      prepared.cronSession.contextTotalsAccounted = true;
    }
  }
  const telemetry: CronRunTelemetry = {
    model: modelUsed,
    provider: providerUsed,
    usage: await params.settleUsage(contextTokens),
  };

  if (params.isAborted()) {
    return finishRun({
      status: "error",
      error: params.abortReason(),
      replyDisposition,
      diagnostics: mergeCronRunDiagnostics(
        prepared.preflightDiagnostics,
        createCronRunDiagnosticsFromAgentResult(diagnosticResult, { finalStatus: "error" }),
        createCronRunDiagnosticsFromError("cron-setup", params.abortReason()),
      ),
      ...telemetry,
    });
  }
  const cronPayloadOutcome = resolveCronPayloadOutcome({
    payloads,
    notices,
    terminalReplyDisposition: replyDisposition,
    runLevelError: finalRunResult.meta?.error,
    failureSignal:
      finalRunResult.meta?.error || finalRunResult.meta?.aborted
        ? finalRunResult.meta.failureSignal
        : failureSignal,
    finalAssistantVisibleText:
      replyDisposition === "visible" ? finalRunResult.meta?.finalAssistantVisibleText : undefined,
    preferFinalAssistantVisibleText: (
      await resolveCronChannelOutputPolicy(prepared.resolvedDelivery.channel, {
        deliveryRequested: prepared.deliveryRequested,
      })
    ).preferFinalAssistantVisibleText,
  });
  if (finalRunResult.meta?.aborted === true && !cronPayloadOutcome.hasFatalErrorPayload) {
    const metaErrorMessage = normalizeOptionalString(finalRunResult.meta.error?.message);
    const error =
      metaErrorMessage ||
      (recoveryClassification && recoveryClassification.trim().length > 0
        ? (recoveryError ?? recoveryClassification)
        : "cron isolated agent run aborted");
    await cleanupRunSession("cron-delete-after-run-aborted");
    return finishRun({
      status: "error",
      error,
      failureNotificationDetail: resolveCronRecoveryFailureDetail(recoveryClassification),
      replyDisposition,
      diagnostics: mergeCronRunDiagnostics(
        prepared.preflightDiagnostics,
        createCronRunDiagnosticsFromAgentResult(diagnosticResult, { finalStatus: "error" }),
        createCronRunDiagnosticsFromError("agent-run", error),
      ),
      ...telemetry,
    });
  }
  const { deliveryDisposition, hasFatalStructuredErrorPayload, pendingPresentationWarningError } =
    cronPayloadOutcome;
  let {
    synthesizedText,
    deliveryPayloads,
    summary,
    outputText,
    hasFatalErrorPayload,
    embeddedRunError,
  } = cronPayloadOutcome;
  if (includeReasoning && !hasFatalErrorPayload && deliveryDisposition.kind === "visible") {
    deliveryPayloads = [
      ...(finalRunResult.payloads ?? []).filter(shouldSuppressReasoningPayload),
      ...deliveryPayloads,
    ];
  }
  const terminalToolFailure = finalRunResult.meta?.terminalToolFailure;
  const hasTerminalToolFailure = isEmbeddedRunTerminalToolFailure(terminalToolFailure);
  if (hasFatalErrorPayload && hasTerminalToolFailure) {
    summary = embeddedRunError = formatMcpCatalogMissMessage(terminalToolFailure);
  }
  if (
    prepared.deliveryRequested &&
    !hasFatalErrorPayload &&
    deliveryDisposition.kind === "visible" &&
    keepsLearning(prepared.input.job)
  ) {
    const error = learningReportError(summary, learningProgress.getStore() ?? {});
    if (error) {
      hasFatalErrorPayload = true;
      embeddedRunError = summary = outputText = synthesizedText = error;
      deliveryPayloads = [{ text: error }];
    }
  }
  const agentDiagnostics = createCronRunDiagnosticsFromAgentResult(diagnosticResult, {
    finalStatus: hasFatalErrorPayload ? "error" : "ok",
  });
  const runningCommandIds = listChatRunningSessions({
    agentId: prepared.agentId,
    sessionKey: prepared.runSessionKey,
  })
    .filter((session) => session.backgrounded)
    .map((session) => session.id);
  const runDiagnostics = mergeCronRunDiagnostics(
    prepared.preflightDiagnostics,
    agentDiagnostics,
    runningCommandIds.length > 0
      ? createCronRunDiagnosticsFromError(
          "exec",
          `Background commands still running after the run ended: ${runningCommandIds.join(", ")}. Inspect them with process log.`,
          { severity: "info" },
        )
      : undefined,
  );
  const resolveRunOutcome = (
    result?: Partial<DispatchCronDeliveryState> & {
      delivery?: CronDeliveryTrace;
      finalMessageToolSentTo?: readonly CronDeliveryTraceMessageTarget[];
    },
  ) => {
    const disposition = result?.disposition;
    const failure =
      disposition?.kind === "error" && disposition.errorKind !== "delivery-target"
        ? disposition
        : undefined;
    const useRunFailure = hasFatalErrorPayload && !failure;
    const runError = embeddedRunError ?? "cron isolated run returned an error payload";
    const deliveryError = disposition && useRunFailure ? undefined : result?.deliveryError;
    const deliveryDiagnosticError = deliveryError ?? failure?.error;
    const output = failure
      ? {}
      : disposition && !useRunFailure
        ? { summary: result?.summary, outputText: result?.outputText }
        : { summary, outputText };
    const finalStatus = failure || hasFatalErrorPayload ? "error" : "ok";
    const resolvedResult =
      pendingContinuation || spawnOnlyHandoff || disposition?.kind === "pending"
        ? undefined
        : params.automationResult;
    const structuredResultSummary =
      resolvedResult &&
      !hasFatalErrorPayload &&
      !failure &&
      disposition?.kind !== "pending" &&
      resolvedResult.outcome !== "no_change"
        ? resolvedResult.summary
        : undefined;
    const hasFinalMessageToolReport = (result?.finalMessageToolSentTo?.length ?? 0) > 0;
    const settledPayloads = result?.deliveryPayloads ?? deliveryPayloads;
    const hasSettledNonTextOutput = settledPayloads.some((payload) => {
      if (
        normalizeCronCompletionText("spokenText" in payload ? payload.spokenText : undefined) !==
          undefined ||
        normalizeCronCompletionText(getReplyPayloadMetadata(payload)?.tts?.text) !== undefined
      ) {
        return true;
      }
      return hasReplyPayloadContent(
        { ...payload, text: undefined },
        {
          trimText: true,
          extraContent: "location" in payload && payload.location != null,
        },
      );
    });
    const hasVisibleSettledOutput =
      normalizeCronCompletionText(structuredResultSummary) !== undefined ||
      normalizeCronCompletionText(output.outputText) !== undefined ||
      ((deliveryDisposition.kind === "visible" || result?.deliveryState?.status === "delivered") &&
        hasSettledNonTextOutput);
    const deliveredFinalResult =
      !announcesNoticeOnly &&
      result?.deliveryState?.status === "delivered" &&
      hasVisibleSettledOutput;
    const hasFinalOutput =
      finalStatus === "ok" &&
      resolvedResult?.outcome !== "no_change" &&
      (hasFinalMessageToolReport ||
        (!announcesNoticeOnly &&
          disposition?.kind !== "suppressed" &&
          result?.deliverySuppressionReason === undefined &&
          (deliveredFinalResult ||
            ((spawnOnlyHandoff || replyDisposition !== "silent") && hasVisibleSettledOutput))));
    return finishRun({
      status: finalStatus,
      ...(useRunFailure &&
      !hasTerminalToolFailure &&
      !pendingPresentationWarningError &&
      finalRunResult.meta?.aborted !== true
        ? {
            agentTerminal: hasFatalStructuredErrorPayload
              ? cronPayloadOutcome.agentTerminal
              : finalRunResult.meta?.failureSignal === undefined && finalRunResult.meta?.error
                ? finalRunResult.meta.agentTerminal
                : undefined,
          }
        : {}),
      ...(failure
        ? { error: failure.error, ...(failure.errorKind ? { errorKind: failure.errorKind } : {}) }
        : hasFatalErrorPayload
          ? { error: runError }
          : {}),
      ...output,
      result: resolvedResult,
      ...(resolvedResult && !hasFatalErrorPayload && !failure && disposition?.kind !== "pending"
        ? {
            summary: resolvedResult.outcome === "no_change" ? undefined : resolvedResult.summary,
          }
        : {}),
      replyDisposition,
      deliveryState: result?.deliveryState,
      delivered:
        useRunFailure && disposition?.kind === "pending"
          ? undefined
          : (failure?.delivered ?? result?.delivered),
      deliveryAttempted: result?.deliveryAttempted,
      deliveryError,
      deliverySuppressionReason: result?.deliverySuppressionReason,
      delivery: result?.delivery,
      hasFinalOutput,
      finalMessageToolSentTo: result?.finalMessageToolSentTo,
      diagnostics: mergeCronRunDiagnostics(
        runDiagnostics,
        result?.diagnostics,
        useRunFailure && !hasTerminalToolFailure
          ? createCronRunDiagnosticsFromError("agent-run", runError)
          : undefined,
        deliveryDiagnosticError
          ? createCronRunDiagnosticsFromError("delivery", deliveryDiagnosticError)
          : undefined,
      ),
      ...telemetry,
    });
  };
  const acceptedSessionSpawn = hasOwedSessionSpawn(finalRunResult.acceptedSessionSpawns);
  const quietResponse = !hasFatalErrorPayload && deliveryDisposition.kind !== "visible";
  const spawnOnlyHandoff =
    acceptedSessionSpawn &&
    (quietResponse ||
      (deliveryPayloads.length === 0 && normalizeOptionalString(synthesizedText) === undefined));
  if (spawnOnlyHandoff && quietResponse) {
    deliveryPayloads = [];
    synthesizedText = undefined;
    summary = undefined;
    outputText = undefined;
  }
  const announcesNoticeOnly =
    prepared.deliveryRequested &&
    quietResponse &&
    replyDisposition !== "silent" &&
    !spawnOnlyHandoff &&
    notices.length > 0;
  if (announcesNoticeOnly) {
    deliveryPayloads = notices;
  }
  const skipQuietDelivery =
    prepared.deliveryRequested && quietResponse && !spawnOnlyHandoff && !announcesNoticeOnly;
  const noChange =
    params.automationResult?.outcome === "no_change" &&
    !hasFatalErrorPayload &&
    !pendingContinuation &&
    !spawnOnlyHandoff;
  const policySuppression = !prepared.resolvedDelivery.ok
    ? prepared.resolvedDelivery.deliverySuppressionReason
    : undefined;
  const sourceDeliveryOutcome = resolveSourceDeliveryOutcome(prepared.sourceDelivery, {
    didSendViaMessageTool: finalRunResult.didSendViaMessagingTool,
    messageToolSentTargets: finalRunResult.messagingToolSentTargets,
  });
  const finalMessageToolSentTo = collectFinalCronMessageToolTargets({
    sourceDeliveryOutcome,
    resolvedDelivery: prepared.resolvedDelivery,
  });
  const hasIntentionalSilentReply = replyDisposition === "silent";
  if (hasFatalStructuredErrorPayload && prepared.deliveryRequested) {
    await cleanupRunSession("cron-delete-after-run-fatal-error");
    const deliveryTrace = buildCronDeliveryTrace({
      deliveryPlan: prepared.deliveryPlan,
      resolvedDelivery: prepared.resolvedDelivery,
      sourceDeliveryOutcome,
      fallbackUsed: false,
      delivered: sourceDeliveryOutcome.verifiedMessageToolDelivery,
    });
    return resolveRunOutcome({
      delivered: sourceDeliveryOutcome.verifiedMessageToolDelivery,
      deliveryAttempted: sourceDeliveryOutcome.verifiedMessageToolDelivery,
      delivery: deliveryTrace,
      finalMessageToolSentTo,
    });
  }
  params.markCronRunSessionCleanupHandled();
  const { dispatchCronDelivery } = await loadCronDeliveryRuntime();
  const deliveryParams: Parameters<typeof dispatchCronDelivery>[0] = {
    cfgWithAgentDefaults: prepared.cfgWithAgentDefaults,
    deps: prepared.input.deps,
    job: prepared.input.job,
    deliveryAttemptFence: prepared.input.deliveryAttemptFence,
    onResultReady,
    agentId: prepared.agentId,
    workspaceDir: prepared.workspaceDir,
    agentSessionKey: prepared.agentSessionKey,
    sourceSessionKey: prepared.sourceSessionKey,
    sourceSessionGeneration: prepared.sourceSessionGeneration,
    runSessionKey: prepared.runSessionKey,
    sessionId: prepared.currentRunSessionId(),
    lifecycleRevision: prepared.cronSession.lifecycleRevision,
    sessionUpdatedAt: prepared.cronSession.sessionEntry.updatedAt,
    beforeSessionDelete: params.beforeSessionDelete,
    runStartedAt: execution.runStartedAt,
    timeoutMs: prepared.timeoutMs,
    resolvedDelivery: prepared.resolvedDelivery,
    deliveryPlan: prepared.deliveryPlan,
    deliveryRequested: prepared.deliveryRequested,
    undeliveredRunStatus: hasFatalErrorPayload || pendingPresentationWarningError ? "error" : "ok",
    executionReplyAlreadyVisible:
      prepared.inputProvenance === undefined &&
      prepared.agentSessionKey === prepared.runSessionKey &&
      replyDisposition === "visible",
    skipDelivery:
      policySuppression ??
      (noChange
        ? "silent"
        : skipQuietDelivery
          ? hasIntentionalSilentReply
            ? "silent"
            : deliveryDisposition.kind
          : undefined),
    spawnOnlyHandoff,
    sourceDeliveryOutcome,
    deliveryBestEffort: prepared.input.job.delivery?.bestEffort === true,
    dropReplyMedia: prepared.input.dropReplyMedia,
    deliveryPayloads,
    synthesizedText,
    ttsAuto: prepared.cronSession.sessionEntry.ttsAuto,
    summary,
    outputText,
    abortSignal: prepared.input.abortSignal ?? prepared.input.signal,
    isAborted: params.isAborted,
    abortReason: params.abortReason,
  };
  const deliveryResult = await runWithExportedDiagnosticTraceContext(
    finalRunResult.diagnosticTrace,
    () => dispatchCronDelivery(deliveryParams),
  );
  const deliveryTrace = buildCronDeliveryTrace({
    deliveryPlan: prepared.deliveryPlan,
    resolvedDelivery: prepared.resolvedDelivery,
    sourceDeliveryOutcome,
    fallbackUsed:
      prepared.deliveryRequested &&
      deliveryResult.deliveryAttempted &&
      !sourceDeliveryOutcome.satisfiesSourceDelivery,
    delivered: deliveryResult.delivered,
    receipts: deliveryResult.deliveryReceipts,
  });
  if (!deliveryResult.disposition) {
    summary = deliveryResult.summary;
    outputText = deliveryResult.outputText;
  }
  if (pendingPresentationWarningError && deliveryResult.delivered !== true) {
    hasFatalErrorPayload = true;
    embeddedRunError = pendingPresentationWarningError;
  }
  return resolveRunOutcome({
    ...deliveryResult,
    delivery: deliveryTrace,
    finalMessageToolSentTo,
  });
}
