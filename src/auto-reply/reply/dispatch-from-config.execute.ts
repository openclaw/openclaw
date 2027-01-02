import { formatErrorMessage as formatErrorWithRedactor } from "@openclaw/normalization-core/error-coercion";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import {
  hasOutboundReplyContent,
  isFastModeAutoProgressPayload,
} from "openclaw/plugin-sdk/reply-payload";
import { GENERIC_EXTERNAL_RUN_FAILURE_TEXT } from "../../agents/failover/user-copy.js";
import { isRequiredReplyExpectation } from "../../agents/reply-completion.js";
import { isAskUserPromptPending } from "../../agents/tools/ask-user-tool.js";
import { settleProgressVisibilityCallbackResult } from "../../channels/progress-visibility.js";
import { normalizeAgentPlanSteps } from "../../channels/streaming.js";
import { logVerbose } from "../../globals.js";
import { resolveDiagnosticModelContentCapturePolicy } from "../../infra/diagnostic-llm-content.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { isFileLogLevelEnabled } from "../../logging/logger.js";
import { redactToolPayloadText } from "../../logging/redact.js";
import { cleanDeferredFinalText } from "../../tts/captioned-final.js";
import { cleanPartialTtsDirectiveText } from "../../tts/payload-directives.js";
import { observeAgentRunStart } from "../agent-run-start.js";
import { isExplicitFollowupCommandTurn } from "../command-turn-context.js";
import { registerReplyDispatcherSettledTask } from "../dispatch-dispatcher.js";
import type { PartialReplyPayload } from "../get-reply-options.types.js";
import {
  getReplyPayloadMetadata,
  isCommandReplyForDelivery,
  markReplyPayloadForSourceSuppressionDelivery,
  readAskUserQuestionId,
} from "../reply-payload.js";
import { buildTerminalAgentRunFailureReplyPayload } from "./agent-runner-failure-reply.js";
import { takeCommandSessionMetadataChanges } from "./command-session-metadata.js";
import { runWithDispatchAbortSignal } from "./dispatch-from-config.abort.js";
import { createDispatchBlockReplyHandler } from "./dispatch-from-config.block-reply.js";
import {
  hasAskUserPayload,
  prepareReplyPayloadForSideEffects as preparePayload,
  requiresDurableToolResultDelivery,
} from "./dispatch-from-config.payloads.js";
import type { PrepareDispatchExecutionReadyState } from "./dispatch-from-config.prepare-execution.js";
import { runReplyDispatchHook } from "./dispatch-from-config.reply-dispatch-hook.js";
import { requireQueuedReplyDelivery } from "./dispatch-from-config.turn-ledger.js";
import { runWithCommandNativeSubagents } from "./dispatch-native-subagent.js";
import type { PendingContinuationSettlement } from "./get-reply.types.js";
import { bindPreparedReplyDispatchRuntime } from "./prepared-reply-dispatch-context.js";
import { waitForReplyDispatcherIdle } from "./reply-dispatcher.js";
import { REPLY_OPERATION_RUN_STATE } from "./reply-operation-run-state.js";
import { readReplySourceInput, readReplySourcePreparationRetry } from "./reply-source-binding.js";

export async function executeDispatch(state: PrepareDispatchExecutionReadyState) {
  const {
    cfg,
    commentaryPayloadsEnabled,
    ctx,
    deferFinalTtsText,
    dispatcher,
    failDispatchReplyOperation,
    flushPendingCommentaryProgress,
    getAgentRunTerminalOutcome,
    getDispatchAbortOperation,
    getDispatchAbortSignal,
    isDispatchOperationAborted,
    markInboundDedupeReplayUnsafe,
    markProgress,
    maybeApplyTtsWithFinalizationLease,
    normalizeReplyMediaPayload,
    noteCapturedFinalResponse,
    notifySessionMetadataChanges,
    onToolResultFromReplyOptions,
    onReasoningStream,
    params,
    reasoningPayloadsEnabled,
    replyConfig,
    resolveToolDeliveryPayload,
    runWithDispatchLifecycleAdmission,
    sendPayloadAsync,
    shouldForwardProgressCallback,
    shouldRouteToOriginating,
    trackDispatchLifecycleWork,
    typing,
    waitForPendingDirectBlockReplyDelivery,
    wrapProgressCallback,
  } = state;
  const preparedReplyResolver = bindPreparedReplyDispatchRuntime(
    params.configOverride ? undefined : state.preparedReplyDispatchRuntime,
    state.replyResolver,
  );
  const runPreparation = readReplySourcePreparationRetry(readReplySourceInput(params.replyOptions));
  const replyResolver: typeof preparedReplyResolver = runPreparation
    ? (...args) => runPreparation(() => preparedReplyResolver(...args))
    : preparedReplyResolver;
  let pendingContinuation = false;
  let pendingContinuationSettlement: PendingContinuationSettlement | undefined;
  let rawLlmResponse: string | undefined;
  const releasePendingContinuation = async () => {
    const settlement = pendingContinuationSettlement;
    pendingContinuationSettlement = undefined;
    await settlement?.settle(false);
  };
  let didDeliverVisiblePartialReply = false;
  let replyResolverError: string | undefined;
  const pendingToolProgress = new Set<Promise<void>>();
  let explicitFollowupStartNotice: Promise<void> | undefined;
  const {
    onBlockReply,
    onPreparedBlockReply,
    flush: flushBlockTtsText,
  } = createDispatchBlockReplyHandler(state);
  const flushDeferredFinalText = async () => {
    try {
      if (!state.deferFinalTtsText) {
        return;
      }
      const deferredVisibleText = state.cleanBlockTtsDirectiveText
        ? cleanDeferredFinalText(state.progressState.accumulatedBlockTtsText)
        : state.progressState.accumulatedBlockText;
      if (!deferredVisibleText.trim()) {
        return;
      }
      const fallback = await state.sendFinalPayload(
        { text: deferredVisibleText },
        { abortSignal: isDispatchOperationAborted() ? false : undefined, skipTts: true },
      );
      if (fallback.queuedFinal || fallback.routedFinalCount !== 0) {
        state.progressState.accumulatedBlockText = "";
        state.progressState.accumulatedBlockTtsText = "";
        didDeliverVisiblePartialReply = true;
      }
    } catch (error) {
      logVerbose(
        `dispatch-from-config: deferred final text fallback failed: ${formatErrorMessage(error)}`,
      );
    }
  };
  const forwardToolProgress = async (forward: () => unknown) => {
    if (isDispatchOperationAborted()) {
      return;
    }
    markProgress();
    await waitForPendingDirectBlockReplyDelivery(getDispatchAbortOperation()?.abortSignal);
    if (isDispatchOperationAborted()) {
      return;
    }
    markInboundDedupeReplayUnsafe();
    if (
      (await shouldForwardProgressCallback({
        forwardWhenSourceDeliverySuppressed: true,
        requiresToolSummaryVisibility: true,
      })) &&
      !isDispatchOperationAborted()
    ) {
      state.assertProgressCurrent();
      await forward();
    }
  };
  const replyResult = await runWithDispatchLifecycleAdmission(async () => {
    const resolverWork = runWithDispatchAbortSignal(
      getDispatchAbortSignal(),
      () =>
        state.traceReplyPhase("reply.run_reply_resolver", async () => {
          const toolProgressOptions = {
            forwardWhenSourceDeliverySuppressed: true,
            requiresToolSummaryVisibility: true,
            waitForDirectBlockReplyDelivery: true,
          };
          const toolLifecycleOptions = {
            ...toolProgressOptions,
            allowWhenToolSummariesHidden:
              params.replyOptions?.allowToolLifecycleWhenProgressHidden === true,
          };
          const replyOptions = state.getReplyOptions();
          const result = await replyResolver(
            ctx,
            {
              ...replyOptions,
              ...observeAgentRunStart(replyOptions, () => {
                if (
                  !explicitFollowupStartNotice &&
                  isExplicitFollowupCommandTurn(ctx) &&
                  state.replyOperationRunState.admission?.status !== "accepted"
                ) {
                  explicitFollowupStartNotice = Promise.resolve(
                    onBlockReply(
                      markReplyPayloadForSourceSuppressionDelivery({
                        text: "Your followup has started.",
                        isStatusNotice: true,
                      }),
                    ),
                  );
                  trackDispatchLifecycleWork(explicitFollowupStartNotice, "delivery");
                }
              }),
              preparedTtsPreferences: state.preparedTtsPreferences,
              withCommandNativeSubagents: (binding, run) =>
                runWithCommandNativeSubagents(state, binding, run),
              [REPLY_OPERATION_RUN_STATE]: state.replyOperationRunState,
              sourceReplyDeliveryMode: state.sourceReplyDeliveryMode,
              sessionPromptSourceReplyDeliveryMode: state.sessionStableSourceReplyDeliveryMode,
              ...state.sourceReplyDeliveryRuntimeOptions,
              mediaNormalizationOwner: state.isInternalWebchatTurn ? "gateway" : undefined,
              providerNoticeDeliveryChannel: state.deliveryChannel,
              onPendingContinuation: (settlement) => {
                pendingContinuation = true;
                pendingContinuationSettlement ??= settlement;
              },
              ...(resolveDiagnosticModelContentCapturePolicy(cfg).outputMessages
                ? {
                    onRawLlmResponse: (response: string) => {
                      rawLlmResponse = response;
                      noteCapturedFinalResponse(response);
                    },
                  }
                : {}),
              onSessionMetadataChanges: notifySessionMetadataChanges,
              onSessionPrepared: state.notePreparedSession,
              onRunVerbosityResolved: (settings) => {
                state.noteRunVerbosity(settings);
                params.replyOptions?.onRunVerbosityResolved?.(settings);
              },
              onObservedReplyDelivery: state.markObservedReplyDelivery,
              onExecRequestOwnersCaptured: state.noteExecRequestOwners,
              questionPromptsHidden:
                state.sendPolicyDenied || state.suppressAcpChildUserDelivery || deferFinalTtsText,
              typingPolicy: typing.typingPolicy,
              suppressTyping: typing.suppressTyping,
              onPartialReply:
                deferFinalTtsText || !params.replyOptions?.onPartialReply
                  ? undefined
                  : (() => {
                      const partialReplyCallback = params.replyOptions.onPartialReply;
                      const cleanPartialPayload = (
                        payload: PartialReplyPayload,
                      ): { payload: PartialReplyPayload; skip: boolean } => {
                        const rawText = payload.text;
                        if (typeof rawText !== "string" || !rawText.includes("[")) {
                          return { payload, skip: false };
                        }
                        const cleanedText = cleanPartialTtsDirectiveText(rawText);
                        if (!cleanedText.trim() && !payload.mediaUrls?.length) {
                          return { payload, skip: true };
                        }
                        if (cleanedText === rawText) {
                          return { payload, skip: false };
                        }
                        return {
                          payload: {
                            ...payload,
                            text: cleanedText,
                            ...(payload.delta !== undefined ? { delta: undefined } : {}),
                          },
                          skip: false,
                        };
                      };
                      return wrapProgressCallback(
                        (payload: PartialReplyPayload) => {
                          const cleaned = cleanPartialPayload(payload);
                          if (cleaned.skip) {
                            return false;
                          }
                          return partialReplyCallback(cleaned.payload);
                        },
                        {
                          onForward: async (payload) => {
                            if (cleanPartialPayload(payload).skip) {
                              return;
                            }
                            await explicitFollowupStartNotice;
                            if (
                              !state.deliverStandaloneCommentaryProgress &&
                              !state.preserveProgressCallbackStartOrder
                            ) {
                              return;
                            }
                            await Promise.allSettled(pendingToolProgress);
                            if (state.deliverStandaloneCommentaryProgress) {
                              await flushPendingCommentaryProgress();
                            }
                            if (
                              state.deliverStandaloneCommentaryProgress ||
                              dispatcher.getQueuedCounts().tool > 0
                            ) {
                              await waitForReplyDispatcherIdle(
                                dispatcher,
                                getDispatchAbortSignal(),
                              );
                            }
                          },
                          onVisible: (payload) => {
                            didDeliverVisiblePartialReply ||= hasOutboundReplyContent(
                              cleanPartialPayload(payload).payload,
                              {
                                trimText: true,
                              },
                            );
                            if (didDeliverVisiblePartialReply) {
                              state
                                .getDispatchReplyOperation()
                                ?.watchdog.progress("finalization", "reply:partial_delivered");
                            }
                          },
                        },
                      );
                    })(),
              onReasoningStream,
              onReasoningProgress: wrapProgressCallback(params.replyOptions?.onReasoningProgress, {
                forwardWhenSourceDeliverySuppressed: true,
              }),
              streamReasoningInNonStreamModes: params.replyOptions?.streamReasoningInNonStreamModes,
              onReasoningEnd: wrapProgressCallback(params.replyOptions?.onReasoningEnd),
              onAssistantMessageStart: wrapProgressCallback(
                params.replyOptions?.onAssistantMessageStart,
              ),
              onQueuedFollowupSettled: async (outcome, delivered) => {
                try {
                  await flushBlockTtsText();
                  await waitForPendingDirectBlockReplyDelivery();
                  if (
                    dispatcher.getFailedCounts().block > 0 &&
                    state.turnLedger.canAttemptFallback()
                  ) {
                    await dispatcher.waitForIdle();
                  }
                } catch (error) {
                  try {
                    await params.replyOptions?.onQueuedFollowupSettled?.("failed");
                  } catch (cleanupError) {
                    logVerbose(
                      `dispatch-from-config: queued cleanup failed; preserving delivery error: ${formatErrorMessage(cleanupError)}`,
                    );
                  }
                  throw error;
                }
                await params.replyOptions?.onQueuedFollowupSettled?.(outcome, delivered);
              },
              onBlockReplyQueued: wrapProgressCallback(params.replyOptions?.onBlockReplyQueued),
              onToolStart: wrapProgressCallback(params.replyOptions?.onToolStart, {
                ...toolLifecycleOptions,
                onForward: async () => {
                  await flushPendingCommentaryProgress();
                },
              }),
              onItemEvent: state.onItemEvent,
              commentaryProgressEnabled:
                state.deliverStandaloneCommentaryProgress ||
                state.canForwardSuppressedSourceItemEvents ||
                params.replyOptions?.commentaryProgressEnabled,
              reasoningPayloadsEnabled,
              commentaryPayloadsEnabled,
              onCommandOutput: wrapProgressCallback(
                params.replyOptions?.onCommandOutput,
                toolProgressOptions,
              ),
              onCompactionStart: wrapProgressCallback(
                params.replyOptions?.onCompactionStart,
                toolLifecycleOptions,
              ),
              onCompactionEnd: wrapProgressCallback(
                params.replyOptions?.onCompactionEnd,
                toolLifecycleOptions,
              ),
              onToolResult: (payload) => {
                state.getDispatchReplyOperation()?.recordActivity();
                markProgress();
                const run = async () => {
                  if (isDispatchOperationAborted()) {
                    return;
                  }
                  await waitForPendingDirectBlockReplyDelivery(
                    getDispatchAbortOperation()?.abortSignal,
                  );
                  if (isDispatchOperationAborted()) {
                    return;
                  }
                  markInboundDedupeReplayUnsafe();
                  await flushPendingCommentaryProgress();
                  const isFastModeAutoProgress = isFastModeAutoProgressPayload(payload);
                  const isForcedToolProgress =
                    state.shouldDeliverForcedToolProgressDespiteSourceSuppression();
                  const forceToolResultProgress =
                    params.replyOptions?.forceToolResultProgress === true;
                  const allowProgressCallbacksWhenSourceDeliverySuppressed =
                    params.replyOptions?.allowProgressCallbacksWhenSourceDeliverySuppressed ===
                      true && ctx.InboundEventKind !== "room_event";
                  const durableToolResult = requiresDurableToolResultDelivery(payload);
                  const requiresDurableToolResult = forceToolResultProgress && durableToolResult;
                  const shouldDeliverFastModeAutoProgress =
                    isFastModeAutoProgress &&
                    ((!state.suppressAutomaticSourceDelivery &&
                      (forceToolResultProgress || (await state.shouldSendToolSummariesAsync()))) ||
                      isForcedToolProgress ||
                      (await state.shouldDeliverVerboseProgressDespiteSourceSuppression()));
                  if (params.replyOptions?.suppressToolProgressMessages && !durableToolResult) {
                    return;
                  }
                  const shouldForwardToolResultProgress = forceToolResultProgress
                    ? !requiresDurableToolResult &&
                      (isFastModeAutoProgress || !(await state.shouldEmitVerboseProgressAsync())) &&
                      (await shouldForwardProgressCallback({
                        forwardWhenSourceDeliverySuppressed:
                          allowProgressCallbacksWhenSourceDeliverySuppressed,
                      }))
                    : ((await state.shouldSendToolSummariesAsync()) ||
                        (isFastModeAutoProgress &&
                          params.replyOptions?.allowToolLifecycleWhenProgressHidden === true)) &&
                      (await shouldForwardProgressCallback(
                        isFastModeAutoProgress
                          ? {
                              forwardWhenSourceDeliverySuppressed:
                                allowProgressCallbacksWhenSourceDeliverySuppressed,
                            }
                          : undefined,
                      ));
                  const toolResultProgressCallback = shouldForwardToolResultProgress
                    ? onToolResultFromReplyOptions
                    : undefined;
                  let toolResultProgressVisible = false;
                  if (isDispatchOperationAborted()) {
                    return;
                  }
                  state.assertProgressCurrent();
                  if (toolResultProgressCallback) {
                    toolResultProgressVisible = (
                      await settleProgressVisibilityCallbackResult(
                        toolResultProgressCallback(payload),
                      )
                    ).visible;
                  }
                  if (isDispatchOperationAborted()) {
                    return;
                  }
                  if (
                    toolResultProgressCallback &&
                    (isFastModeAutoProgress
                      ? toolResultProgressVisible || !shouldDeliverFastModeAutoProgress
                      : forceToolResultProgress)
                  ) {
                    return;
                  }
                  if (state.sendPolicyDenied) {
                    return;
                  }
                  const bypassToolSummarySuppression =
                    isForcedToolProgress || shouldDeliverFastModeAutoProgress;
                  if (
                    (await state.shouldSuppressProgressDelivery()) &&
                    !bypassToolSummarySuppression &&
                    !hasAskUserPayload(payload)
                  ) {
                    return;
                  }
                  const visibleToolPayload = preparePayload(
                    dispatcher,
                    "tool",
                    bypassToolSummarySuppression
                      ? payload
                      : await resolveToolDeliveryPayload(payload),
                    state.progressState,
                  );
                  if (!visibleToolPayload) {
                    return;
                  }
                  const ttsPayload = await maybeApplyTtsWithFinalizationLease(
                    visibleToolPayload,
                    "tool",
                  );
                  const normalizedPayload = await normalizeReplyMediaPayload(ttsPayload);
                  const deliveryPayload = bypassToolSummarySuppression
                    ? normalizedPayload
                    : await resolveToolDeliveryPayload(normalizedPayload);
                  if (!deliveryPayload || isDispatchOperationAborted()) {
                    return;
                  }
                  if (
                    state.shouldSuppressLateTextOnlyToolProgress(deliveryPayload) &&
                    !bypassToolSummarySuppression
                  ) {
                    return;
                  }
                  if (await state.shouldSuppressMessageToolOnlyTextErrorProgress(deliveryPayload)) {
                    return;
                  }
                  if (
                    !(await state.shouldSendToolSummariesAsync()) &&
                    !bypassToolSummarySuppression &&
                    !requiresDurableToolResultDelivery(deliveryPayload)
                  ) {
                    return;
                  }
                  const askUserQuestionId = readAskUserQuestionId(deliveryPayload);
                  if (
                    askUserQuestionId !== undefined &&
                    !(await isAskUserPromptPending(askUserQuestionId))
                  ) {
                    return;
                  }
                  if (isDispatchOperationAborted()) {
                    return;
                  }
                  state.assertProgressCurrent();
                  if (shouldRouteToOriginating) {
                    await sendPayloadAsync(deliveryPayload);
                  } else {
                    const delivery = state.turnLedger.sendQueued("tool", deliveryPayload);
                    if (hasAskUserPayload(deliveryPayload)) {
                      await requireQueuedReplyDelivery({
                        delivery,
                        dispatcher,
                        abortSignal: getDispatchAbortOperation()?.abortSignal,
                      });
                    }
                  }
                };
                const pending = run();
                pendingToolProgress.add(pending);
                void pending.then(
                  () => pendingToolProgress.delete(pending),
                  () => pendingToolProgress.delete(pending),
                );
                return pending;
              },
              progressCardVisibleInChat: state.progressCardVisibleInChat,
              onPlanUpdate: async (payload) => {
                if (isDispatchOperationAborted()) {
                  return;
                }
                const steps = normalizeAgentPlanSteps(payload.steps);
                const normalized = {
                  phase: payload.phase,
                  title: payload.title,
                  explanation: payload.explanation,
                  ...(payload.explanationFormat
                    ? { explanationFormat: payload.explanationFormat }
                    : {}),
                  steps,
                  source: payload.source,
                };
                await forwardToolProgress(() => state.onPlanUpdateFromReplyOptions?.(normalized));
                if (isDispatchOperationAborted()) {
                  return;
                }
                if (payload.phase !== "update" || !(await state.shouldSendToolSummariesAsync())) {
                  return;
                }
                await state.sendPlanUpdate({
                  explanation: normalized.explanation,
                  explanationFormat: normalized.explanationFormat,
                  steps,
                });
              },
              onApprovalEvent: (payload) =>
                forwardToolProgress(() => state.onApprovalEventFromReplyOptions?.(payload)),
              onPatchSummary: (payload) =>
                forwardToolProgress(() => state.onPatchSummaryFromReplyOptions?.(payload)),
              onBlockReply: (payload, context) =>
                explicitFollowupStartNotice
                  ? explicitFollowupStartNotice.then(() => onBlockReply(payload, context))
                  : onBlockReply(payload, context),
              onPreparedBlockReply: (plan, context) =>
                explicitFollowupStartNotice
                  ? explicitFollowupStartNotice.then(() => onPreparedBlockReply(plan, context))
                  : onPreparedBlockReply(plan, context),
            },
            state.preparedReplyDispatchRuntime && !params.configOverride ? undefined : replyConfig,
          );
          for (const reply of Array.isArray(result) ? result : result ? [result] : []) {
            const continuation = getReplyPayloadMetadata(reply)?.progressContinuation;
            if (continuation) {
              if (isDispatchOperationAborted()) {
                continuation.close();
              } else {
                registerReplyDispatcherSettledTask(dispatcher, continuation.close);
              }
            }
          }
          return result;
        }),
      trackDispatchLifecycleWork,
    );
    try {
      return await resolverWork;
    } finally {
      await explicitFollowupStartNotice;
      await flushBlockTtsText();
    }
  }).catch(async (error: unknown) => {
    await releasePendingContinuation();
    await flushDeferredFinalText();
    const failedAgentRun = getAgentRunTerminalOutcome() === "failed";
    const adopted = state.turnAdoptionState?.adopted === true;
    if (
      (!failedAgentRun && !didDeliverVisiblePartialReply && !adopted) ||
      isDispatchOperationAborted()
    ) {
      throw error;
    }
    if (isFileLogLevelEnabled("debug")) {
      replyResolverError = truncateUtf16Safe(
        formatErrorWithRedactor(error, { redact: redactToolPayloadText }),
        2_048,
      );
    }
    const operation = state.getDispatchReplyOperation();
    const answered =
      !failedAgentRun &&
      operation?.sourceReplyDelivered === true &&
      operation.result?.kind !== "failed";
    failDispatchReplyOperation(error, "failed");
    if (answered) {
      await state.markObservedReplyDelivery().catch((observerError: unknown) => {
        logVerbose(`observed reply delivery callback failed: ${String(observerError)}`);
      });
      return undefined;
    }
    if (!didDeliverVisiblePartialReply) {
      return adopted &&
        isRequiredReplyExpectation(state.replyOperationRunState.replyCompletion?.expectation) &&
        state.replyOperationRunState.replyCompletion?.outcome !== "blocked" &&
        !state.suppressDelivery &&
        !state.getObservedReplyDelivery()
        ? { text: GENERIC_EXTERNAL_RUN_FAILURE_TEXT, isError: true }
        : undefined;
    }
    return buildTerminalAgentRunFailureReplyPayload({
      replyExpectation: state.replyOperationRunState.replyCompletion?.expectation ?? "required",
      visibleReplyDelivered: true,
    });
  });
  try {
    if (isDispatchOperationAborted()) {
      await flushDeferredFinalText();
    }
    const sessionMetadataChanges = takeCommandSessionMetadataChanges(ctx);
    notifySessionMetadataChanges(sessionMetadataChanges);
    const resolvedCommandReply = isCommandReplyForDelivery(replyResult);
    const finalDispatchAcquisition = resolvedCommandReply
      ? ({ status: "ready" } as const)
      : await state.ensureDispatchReplyOperation("dispatch");
    if (finalDispatchAcquisition.status !== "ready") {
      const result =
        finalDispatchAcquisition.status === "aborted"
          ? state.finishReplyOperationAbortedDispatch()
          : state.finishReplyOperationBusyDispatch({
              recordAgentDispatchCompleted: true,
              ...(state.routeState.sessionMetadataChangesForResult
                ? { sessionMetadataChanges: state.routeState.sessionMetadataChangesForResult }
                : {}),
            });
      if (params.replyOptions?.internalEventExecution) {
        result.sessionEventFinalDispatchRefusal = finalDispatchAcquisition.status;
      }
      return { status: "complete" as const, result };
    }

    if (state.ctx.AcpDispatchTailAfterReset === true) {
      state.ctx.AcpDispatchTailAfterReset = false;
      const tailDispatchResult = await runReplyDispatchHook(state, {
        shouldSendToolSummaries: state.shouldSendToolSummaries,
        shouldSendToolSummariesAsync: state.shouldSendToolSummariesAsync,
        isTailDispatch: true,
      });
      if (tailDispatchResult?.handled) {
        state.commitInboundDedupeIfClaimed();
        state.recordAgentDispatchCompleted("completed");
        state.completeDispatchReplyOperation();
        return {
          status: "complete" as const,
          result: state.attachSourceReplyDeliveryMode({
            queuedFinal: tailDispatchResult.queuedFinal,
            counts: tailDispatchResult.counts,
            ...(state.routeState.sessionMetadataChangesForResult
              ? { sessionMetadataChanges: state.routeState.sessionMetadataChangesForResult }
              : {}),
          }),
        };
      }
    }
    const nextState = Object.assign(state, {
      resolvedCommandReply,
      pendingContinuation,
      pendingContinuationSettlement,
      replyResult,
      replyResolverError,
      rawLlmResponse,
    });
    pendingContinuationSettlement = undefined;
    return { status: "ready" as const, state: nextState };
  } finally {
    await releasePendingContinuation();
  }
}
