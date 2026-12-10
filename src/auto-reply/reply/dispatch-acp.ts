import {
  isSessionIdentityPending,
  resolveSessionIdentityFromMeta,
} from "@openclaw/acp-core/runtime/session-identity";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { normalizeUniqueTrimmedStringList } from "@openclaw/normalization-core/string-normalization";
import {
  isAcpLoopbackMcpBridgeEnabled,
  prepareAcpTurnLoopbackMcp,
  type PreparedAcpTurnLoopbackMcp,
} from "../../acp/control-plane/acp-loopback-mcp.js";
import {
  prepareAcpTurnPromptContext,
  readAcpPromptBootstrapFingerprint,
  recordAcpPromptBootstrapFingerprint,
} from "../../acp/control-plane/acp-prompt-bootstrap.js";
import { resolveAcpAgentPolicyError, resolveAcpDispatchPolicyError } from "../../acp/policy.js";
import {
  AcpRuntimeError,
  formatAcpRuntimeErrorText,
  toAcpRuntimeError,
} from "../../acp/runtime/errors.js";
import {
  closeAdmittedRunDelegatedAuthority,
  getAdmittedRunDelegatedAuthority,
  type AdmittedRunContext,
} from "../../agents/admitted-run-context.js";
import { buildAgentRunTerminalOutcomeFromLifecycleEvent } from "../../agents/agent-run-terminal-outcome.js";
import {
  resolveAgentDir,
  resolveAgentWorkspaceDir,
  resolveSessionAgentId,
} from "../../agents/agent-scope.js";
import { runAgentEndSideEffectsAsync } from "../../agents/harness/agent-end-side-effects.js";
import { hasCompletedSourceReplyDeliveryEvidence } from "../../agents/embedded-agent-runner/delivery-evidence.js";
import {
  PreparedQuestionAnswerRefusedError,
  QuestionAnswerUnconfirmedError,
} from "../../agents/harness/gateway-question-dispatch.js";
import { claimPreparedPendingAgentQuestionAnswer } from "../../agents/harness/gateway-question.js";
import { toolPolicyRestrictsTools } from "../../agents/tool-policy.js";
import { recordRuntimeActionDecision } from "../../audit/runtime-action-decision.js";
import { readChannelContextAdmissionEvidence } from "../../channels/message-access/admission-evidence.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { getGatewayLocalUserIngress } from "../../gateway/local-user-ingress.js";
import { logVerbose } from "../../globals.js";
import { isDiagnosticsEnabled } from "../../infra/diagnostic-events.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { generateSecureUuid } from "../../infra/secure-random.js";
import { markDiagnosticSessionProgress } from "../../logging/diagnostic.js";
import { stripExtractedFileImageMetadata } from "../../media-understanding/extracted-file-images.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { recordAcceptedSessionParticipantInput } from "../../sessions/session-participant-input-recording.js";
import { prepareChannelParticipantObservation } from "../../sessions/session-participant-input.js";
import { classifySessionStateActor } from "../../sessions/session-state-events.js";
import { bindUserTurnInput } from "../../sessions/user-turn-transcript-runtime-context.js";
import { createLazyPromise } from "../../shared/lazy-promise.js";
import { shouldDeferFinalTtsText } from "../../tts/captioned-final-eligibility.js";
import { prepareTtsPreferences } from "../../tts/tts-preferences.js";
import type {
  ReplyDispatchRun,
  ReplyDispatchAssistantTranscript,
} from "../get-reply-options.types.js";
import type { FinalizedRuntimeMsgContext } from "../templating.js";
import { resolveAcpChannelAnswerScope } from "./acp-channel-answer-scope.js";
import { createLazyAcpElicitationHandler } from "./acp-elicitation-handler-lazy.js";
import { createAcpReplyProjector } from "./acp-projector.js";
import { resolveAcpProjectionSettings } from "./acp-stream-settings.js";
import {
  collectDescribedImageAttachmentIndexes,
  loadAgentTurnMediaRuntime,
  resolveAgentTurnAttachments,
  resolveInlineAgentImageAttachments,
} from "./agent-turn-attachments.js";
import { prepareChannelRunAdmission } from "./channel-run-admission.js";
import { createAcpDispatchDeliveryCoordinator } from "./dispatch-acp-delivery.js";
import type {
  AcpDispatchAttemptParams,
  AcpDispatchAttemptResult,
} from "./dispatch-acp-delivery.types.js";
import { finalizeAcpTurnOutput } from "./dispatch-acp-finalize.js";
import { resolveAcpTurnText } from "./dispatch-acp-prompt.js";
import { appendRecentHistoryImageContext } from "./history-media.js";
import { hasInboundMediaForUnderstanding } from "./inbound-media.js";
import { resolveInboundConversationToolPolicy } from "./reply-tool-authority-inbound.js";
import { assertPreparedConversationBindingRouteCurrent } from "./session-conversation-binding.js";

const loadDispatchAcpManagerRuntime = createLazyPromise(
  () => import("./dispatch-acp-manager.runtime.js"),
);
const loadDispatchAcpAuditRuntime = createLazyPromise(
  () => import("../../agents/command/acp-lifecycle.js"),
);

const loadDispatchAcpTranscriptRuntime = createLazyPromise(
  () => import("./dispatch-acp-transcript.runtime.js"),
);

function resolveAcpRequestId(ctx: FinalizedRuntimeMsgContext): string {
  const id = ctx.MessageSidFull ?? ctx.MessageSid ?? ctx.MessageSidFirst ?? ctx.MessageSidLast;
  return (
    normalizeOptionalString(id) ??
    (typeof id === "number" || typeof id === "bigint" ? String(id) : generateSecureUuid())
  );
}

export async function tryDispatchAcpReplyCore(
  params: AcpDispatchAttemptParams,
): Promise<AcpDispatchAttemptResult | null> {
  const sessionKey = normalizeOptionalString(params.sessionKey);
  if (!sessionKey || params.bypassForCommand) {
    return null;
  }
  prepareChannelParticipantObservation(params.ctx);
  const inputRecorder = params.userTurnTranscriptRecorder;
  const input = bindUserTurnInput(inputRecorder, () => params.abortSignal?.throwIfAborted());

  const { getAcpSessionManager, maybeUnbindStaleBoundConversations, prepareAcpDispatchStart } =
    await loadDispatchAcpManagerRuntime();
  const acpManager = getAcpSessionManager();
  const acpResolution = await acpManager.resolveSessionAsync({
    cfg: params.cfg,
    sessionKey,
    agentId: resolveSessionAgentId({
      config: params.cfg,
      sessionKey,
      fallbackAgentId: params.ctx.AgentId,
    }),
    assertCurrent: input.assertLifetimeCurrent,
  });
  await input.withCurrent(() => {});
  if (acpResolution.kind === "none") {
    return null;
  }
  const canonicalSessionKey = acpResolution.sessionKey;
  const transcriptSessionId =
    acpResolution.kind === "ready" ? acpResolution.entry?.sessionId : undefined;
  const acpAgentId = acpResolution.agentId;
  const participantTarget = {
    agentId: acpAgentId,
    sessionKey: canonicalSessionKey,
    storePath: resolveSessionStorePathCore(params.cfg.session?.store, { agentId: acpAgentId }),
    onError: (error: unknown) =>
      logVerbose(`dispatch-acp: participant persistence failed: ${formatErrorMessage(error)}`),
  };
  const progressSessionKeys = isDiagnosticsEnabled(params.cfg)
    ? normalizeUniqueTrimmedStringList([params.ctx.SessionKey, sessionKey, canonicalSessionKey])
    : [];
  const markAcpProgress =
    progressSessionKeys.length > 0
      ? () => {
          for (const key of progressSessionKeys) {
            markDiagnosticSessionProgress({ sessionKey: key });
          }
        }
      : undefined;

  const identityPendingBeforeTurn = isSessionIdentityPending(
    resolveSessionIdentityFromMeta(acpResolution.kind === "ready" ? acpResolution.meta : undefined),
  );
  const normalizedDispatchChannel = normalizeOptionalLowercaseString(
    params.ctx.OriginatingChannel ?? params.ctx.Surface ?? params.ctx.Provider,
  );
  const dispatchChannels = params.cfg.channels as
    | Record<string, { defaultAccount?: unknown } | undefined>
    | undefined;
  const defaultDispatchAccount =
    normalizedDispatchChannel == null
      ? undefined
      : dispatchChannels?.[normalizedDispatchChannel]?.defaultAccount;
  const effectiveDispatchAccountId =
    normalizeOptionalString(params.ctx.AccountId) ??
    normalizeOptionalString(defaultDispatchAccount);
  const hasBoundConversationForSession = async (): Promise<boolean> => {
    const channel = normalizedDispatchChannel;
    if (!channel) {
      return false;
    }
    const normalizedAccountId =
      normalizeOptionalLowercaseString(effectiveDispatchAccountId) ?? "default";
    const { listSessionBindingsBySessionAsync } = await loadDispatchAcpManagerRuntime();
    const bindings = await listSessionBindingsBySessionAsync(canonicalSessionKey);
    return bindings.some(
      (binding) =>
        normalizeOptionalLowercaseString(binding.conversation.channel) === channel &&
        (normalizeOptionalLowercaseString(binding.conversation.accountId) || "default") ===
          normalizedAccountId &&
        Boolean(normalizeOptionalString(binding.conversation.conversationId)),
    );
  };

  const shouldEmitResolvedIdentityNotice =
    !params.suppressUserDelivery &&
    identityPendingBeforeTurn &&
    ((params.ctx.MessageThreadId != null && String(params.ctx.MessageThreadId).trim() !== "") ||
      (await hasBoundConversationForSession()));

  const resolvedAcpAgent =
    acpResolution.kind === "ready"
      ? (normalizeOptionalString(acpResolution.meta.agent) ??
        normalizeOptionalString(params.cfg.acp?.defaultAgent) ??
        resolveAgentIdFromSessionKey(canonicalSessionKey))
      : resolveAgentIdFromSessionKey(canonicalSessionKey);
  const preparedTtsPreferences = params.preparedTtsPreferences ?? (await prepareTtsPreferences());
  await input.withCurrent(() => {});
  const shouldDeferVisibleTextForTts = await shouldDeferFinalTtsText({
    preparedTtsPreferences,
    cfg: params.cfg,
    ttsAuto: params.sessionTtsAuto,
    agentId: acpAgentId,
    channelId: params.ttsChannel,
    accountId: effectiveDispatchAccountId,
    inboundAudio: params.inboundAudio,
  });
  let queuedFinal = false;
  const delivery = await createAcpDispatchDeliveryCoordinator({
    ...params,
    preparedTtsPreferences,
    agentId: acpAgentId,
    sessionKey: canonicalSessionKey,
    suppressBlockUserDelivery: shouldDeferVisibleTextForTts,
  });
  const pendingAnswerText = params.ctx.agentText.trim();
  const persistInput = inputRecorder
    ? async () => {
        await input.withCurrent(() => {});
        await inputRecorder.persistApproved();
        await input.withCurrent(() => {});
        if (!inputRecorder.hasPersisted()) {
          throw new Error("ACP input must be durably committed before dispatch.");
        }
      }
    : undefined;
  try {
    if (
      pendingAnswerText &&
      !params.images?.length &&
      !params.extractedFileImages?.length &&
      !hasInboundMediaForUnderstanding(params.ctx) &&
      (await claimPreparedPendingAgentQuestionAnswer(
        {
          sessionKey: acpResolution.sessionKey,
          channelAnswerScope: resolveAcpChannelAnswerScope(params.ctx),
          text: pendingAnswerText,
          sourceRecorder: inputRecorder,
          // The released question dispatcher retains its opaque synchronous source guard.
          authority: { kind: "run", assertCurrent: input.assertNativeCurrent },
        },
        () => assertPreparedConversationBindingRouteCurrent(params.ctx),
      ))
    ) {
      recordAcceptedSessionParticipantInput(params.ctx, participantTarget);
      const counts = params.dispatcher.getQueuedCounts();
      params.recordProcessed("completed", { reason: "acp_question_answer" });
      params.markIdle("message_completed");
      return { queuedFinal: false, counts };
    }
  } catch (error) {
    if (
      !(error instanceof QuestionAnswerUnconfirmedError) &&
      !(error instanceof PreparedQuestionAnswerRefusedError)
    ) {
      throw error;
    }
    // Throwing would make the reply hook fall through and execute the input again.
    // Settle refused or uncertain answers without bypassing delivery policy.
    params.recordProcessed("error", {
      reason:
        error instanceof QuestionAnswerUnconfirmedError
          ? "acp_question_answer_unconfirmed"
          : "acp_question_answer_refused",
      error: error.message,
    });
    // Delivery failure cannot reopen this prepared input for another route.
    const queuedNotice = await delivery
      .deliver("final", { text: error.message, isError: true })
      .catch((deliveryError: unknown) => {
        logVerbose(
          `dispatch-acp: question notice delivery failed: ${formatErrorMessage(deliveryError)}`,
        );
        return false;
      });
    params.markIdle("message_error");
    const counts = delivery.applyRoutedCounts(params.dispatcher.getQueuedCounts());
    return { queuedFinal: queuedNotice, counts };
  }
  const deliverDeferredTextFallback = async (): Promise<boolean> =>
    shouldDeferVisibleTextForTts ? await delivery.recoverBlockText() : false;
  const isLive = resolveAcpProjectionSettings(params.cfg).deliveryMode === "live";
  let streamedText = "";
  const projector = createAcpReplyProjector({
    cfg: params.cfg,
    shouldSendToolSummaries: params.shouldSendToolSummaries,
    shouldSendFullToolDetails: params.shouldSendFullToolDetails,
    deliver: async (kind, payload, meta) => {
      const delivered = await delivery.deliver(kind, payload, meta);
      const text = isLive && kind === "block" ? delivery.getVisibleBlockDisplayText() : "";
      const delta = text.startsWith(streamedText) ? text.slice(streamedText.length) : text;
      if (delta && !auditOnly && !params.suppressUserDelivery) {
        auditRuntime.emitAcpAssistantDelta({ runId: auditRunId, text, delta });
        streamedText = text;
      }
      return delivered;
    },
    getConversationContext: () => params.ctx.agentText,
    onProgress: markAcpProgress,
    provider: params.ctx.Surface ?? params.ctx.Provider,
    accountId: effectiveDispatchAccountId,
  });

  const finishAttempt = (
    finalQueued: boolean,
    error?: AcpRuntimeError,
  ): AcpDispatchAttemptResult => {
    const counts = delivery.applyRoutedCounts(params.dispatcher.getQueuedCounts());
    const hasQueuedDelivery = counts.tool + counts.block + counts.final > 0 || finalQueued;
    const suppressionReason = hasQueuedDelivery
      ? undefined
      : delivery.getDeliverySuppressionReason();
    params.recordProcessed("completed", {
      reason: error
        ? `acp_error:${normalizeLowercaseStringOrEmpty(error.code)}`
        : (suppressionReason ?? "acp_dispatch"),
    });
    params.markIdle("message_completed");
    return { queuedFinal: finalQueued, counts };
  };
  const requestId = resolveAcpRequestId(params.ctx);
  const existingRunId = normalizeOptionalString(params.runId);
  const auditOnly = existingRunId === undefined;
  let completionSource: ReplyDispatchRun["completionSource"] | undefined;
  const auditRunId = existingRunId ?? generateSecureUuid();
  const auditRuntime = await loadDispatchAcpAuditRuntime();
  const auditToolTracker = auditRuntime.createAcpToolLifecycleTracker();
  const auditContext = {
    runId: auditRunId,
    sessionKey: canonicalSessionKey,
    agentId: acpAgentId,
    auditOnly,
  };
  let auditStarted = false;
  let auditFinished = false;
  let auditTerminalOutcome: "blocked" | undefined;
  let auditStopReason: string | undefined;
  let auditResultStatus: "completed" | "cancelled" | undefined;
  let assistantTranscript: ReplyDispatchAssistantTranscript | undefined;
  let terminalOutcome: ReturnType<ReplyDispatchRun["getResult"]>["terminalOutcome"];
  const notifyDispatchStart = await prepareAcpDispatchStart({
    scope: participantTarget,
    sessionId: transcriptSessionId,
    runId: auditRunId,
    onAgentRunStart: params.onAgentRunStart,
    onPreparedAgentRunStart: params.onPreparedAgentRunStart,
    getResult: () => ({ assistantTranscript, terminalOutcome }),
  });
  await input.withCurrent(() => {});
  let auditEndFields: ReturnType<typeof auditRuntime.resolveAcpLifecycleEndFields> | undefined;
  const resolveAuditEndFields = () =>
    (auditEndFields ??= auditRuntime.resolveAcpLifecycleEndFields(
      params.abortSignal,
      auditStopReason,
      auditResultStatus,
    ));
  const emitAuditStart = () => {
    if (auditStarted) {
      return;
    }
    auditStarted = true;
    completionSource = notifyDispatchStart();
    auditRuntime.emitAcpLifecycleStart({
      ...auditContext,
      startedAt: Date.now(),
      completionSource,
    });
  };
  const emitAuditTerminal = (error?: AcpRuntimeError) => {
    if (auditFinished) {
      return;
    }
    emitAuditStart();
    auditFinished = true;
    const lifecycle = {
      ...auditContext,
      toolTracker: auditToolTracker,
      completionSource,
    };
    terminalOutcome = error
      ? auditRuntime.emitAcpLifecycleError({
          ...lifecycle,
          ...(params.abortSignal ? { abortSignal: params.abortSignal } : {}),
          ...(auditTerminalOutcome ? { terminalOutcome: auditTerminalOutcome } : {}),
          error,
        })
      : auditRuntime.emitAcpLifecycleEnd({ ...lifecycle, endFields: resolveAuditEndFields() });
  };
  // Hoisted so the failure path can persist the same user turn the success path
  // records: a bound ACP session must not silently diverge from the channel.
  let transcriptPromptText = "";
  let preparedWorkspaceDir =
    (acpResolution.kind === "ready" ? acpResolution.meta.cwd : undefined) ??
    resolveAgentWorkspaceDir(params.cfg, acpAgentId);
  const turnStartedAt = Date.now();
  let turnFailure: unknown;
  // Set once the turn is actually dispatched. Attachment-only turns carry an
  // empty prompt, so prompt text alone cannot stand in for "a turn happened".
  let turnDispatched = false;
  // Exactly one transcript record per turn: a failure after the success write
  // (e.g. finalization throwing) must not append the same user turn twice.
  let transcriptPersistenceAttempted = false;
  const persistTranscript = async (finalText: string): Promise<void> => {
    if (transcriptPersistenceAttempted) {
      return;
    }
    transcriptPersistenceAttempted = true;
    // Capture before any persistence await so a later abort cannot rewrite the completed execution.
    terminalOutcome ??= buildAgentRunTerminalOutcomeFromLifecycleEvent({
      phase: "end",
      data: resolveAuditEndFields(),
    });
    const { persistAcpDispatchTranscript } = await loadDispatchAcpTranscriptRuntime();
    assistantTranscript = await persistAcpDispatchTranscript({
      cfg: params.cfg,
      sessionKey: canonicalSessionKey,
      agentId: acpAgentId,
      expectedSessionId: transcriptSessionId,
      promptText: transcriptPromptText,
      finalText,
      terminalOutcome,
      meta: acpResolution.kind === "ready" ? acpResolution.meta : undefined,
      threadId: params.ctx.MessageThreadId,
      userTurnTranscriptRecorder: params.userTurnTranscriptRecorder,
      prepareAssistantTranscriptMessage: params.prepareAssistantTranscriptMessage,
      assistantIdempotencyKey: existingRunId,
    });
    try {
      await runAgentEndSideEffectsAsync({
        event: {
          messages: [
            { role: "user", content: transcriptPromptText, timestamp: turnStartedAt },
            { role: "assistant", content: finalText, timestamp: Date.now() },
          ],
          success:
            !turnFailure && auditResultStatus !== "cancelled" && !params.abortSignal?.aborted,
          ...(turnFailure ? { error: formatErrorMessage(turnFailure) } : {}),
          durationMs: Date.now() - turnStartedAt,
        },
        ...(assistantTranscript?.anchor
          ? {
              completedTurnSource: {
                agentId: assistantTranscript.agentId,
                sessionId: assistantTranscript.sessionId,
                sessionKey: assistantTranscript.sessionKey,
                storePath: assistantTranscript.storePath,
                entryId: assistantTranscript.anchor.entryId,
              },
            }
          : {}),
        ctx: {
          runId: auditRunId,
          agentId: acpAgentId,
          sessionId: assistantTranscript?.sessionId ?? transcriptSessionId,
          sessionKey: canonicalSessionKey,
          workspaceDir: preparedWorkspaceDir,
          config: params.cfg,
        },
      });
    } catch (error) {
      logVerbose(`dispatch-acp: agent_end side effects failed: ${formatErrorMessage(error)}`);
    }
  };
  let admittedRunContext: AdmittedRunContext | undefined;
  let loopbackMcp: PreparedAcpTurnLoopbackMcp | undefined;
  let messagingEvidence: ReturnType<PreparedAcpTurnLoopbackMcp["getMessagingEvidence"]> | undefined;
  let nativeActionEvidenceRecorded = false;
  const recordUnsupportedNativeActionEvidence = () => {
    if (nativeActionEvidenceRecorded) {
      return;
    }
    nativeActionEvidenceRecorded = true;
    recordRuntimeActionDecision({
      token: admittedRunContext?.executionIdentityToken,
      family: "native-runtime",
      operation: "action-evidence",
      outcome: "not-applicable",
      coverageState: "unsupported",
      reasonCode: "native_action_callback_unsupported",
      owner: "acp-runtime",
      decisionBoundary: "acp-runtime.prompt-submitted",
      summary:
        "ACP runtime action evidence is unsupported because the adapter exposes no authoritative native-action callback.",
      missingEvidence: ["native.action_callback"],
      remediation: [
        {
          code: "instrument_native_action_callback",
          text: "Instrument an authoritative native-action callback in the ACP adapter before claiming action evidence.",
        },
      ],
    });
  };
  try {
    const dispatchPolicyError = resolveAcpDispatchPolicyError(params.cfg);
    if (dispatchPolicyError) {
      auditTerminalOutcome = "blocked";
      throw dispatchPolicyError;
    }
    const { ctx, cfg: config } = params;
    if (
      (params.toolsAllow !== undefined &&
        !params.toolsAllow.some((entry) => normalizeLowercaseStringOrEmpty(entry) === "*")) ||
      toolPolicyRestrictsTools(
        resolveInboundConversationToolPolicy({ ctx, config, sessionKey: params.sessionKey }),
      )
    ) {
      auditTerminalOutcome = "blocked";
      throw new AcpRuntimeError(
        "ACP_DISPATCH_DISABLED",
        "This session's bound runtime cannot enforce its permission or tool policy; use an embedded runtime for this restricted conversation.",
      );
    }
    if (acpResolution.kind === "stale") {
      emitAuditTerminal(acpResolution.error);
      await maybeUnbindStaleBoundConversations({
        targetSessionKey: canonicalSessionKey,
        error: acpResolution.error,
      });
      const delivered = await delivery.deliver("final", {
        text: formatAcpRuntimeErrorText(acpResolution.error),
        isError: true,
      });
      return finishAttempt(delivered, acpResolution.error);
    }
    const agentPolicyError = resolveAcpAgentPolicyError(params.cfg, resolvedAcpAgent);
    if (agentPolicyError) {
      auditTerminalOutcome = "blocked";
      throw agentPolicyError;
    }
    // Resolve bytes once before understanding so marker accounting shares the same snapshot.
    const resolvedTurnAttachments = await resolveAgentTurnAttachments({
      ctx: params.ctx,
      cfg: params.cfg,
    });
    let extractedFileImages = params.extractedFileImages ?? [];
    if (hasInboundMediaForUnderstanding(params.ctx) && !params.ctx.MediaUnderstanding?.length) {
      try {
        const { applyMediaUnderstanding } = await loadAgentTurnMediaRuntime();
        const mediaResult = await applyMediaUnderstanding({
          ctx: params.ctx,
          cfg: params.cfg,
          deliveredImageIndexes: new Set(resolvedTurnAttachments.attachmentIndexes ?? []),
          agentId: acpAgentId,
          agentDir: resolveAgentDir(params.cfg, acpAgentId),
          workspaceDir: resolveAgentWorkspaceDir(params.cfg, acpAgentId),
        });
        if (mediaResult.extractedFileImages.length > 0) {
          extractedFileImages = [...extractedFileImages, ...mediaResult.extractedFileImages];
        }
      } catch (err) {
        logVerbose(
          `dispatch-acp: media understanding failed, proceeding with raw content: ${formatErrorMessage(err)}`,
        );
      }
    }

    const promptText = params.ctx.agentText.trim();
    const describedImageIndexes = collectDescribedImageAttachmentIndexes(params.ctx);
    const recentHistoryStart =
      resolvedTurnAttachments.attachments.length -
      resolvedTurnAttachments.recentHistoryImages.length;
    const mediaAttachmentEntries = resolvedTurnAttachments.attachments.flatMap(
      (attachment, index) => {
        const sourceIndex = resolvedTurnAttachments.attachmentIndexes?.[index];
        return sourceIndex !== undefined &&
          !describedImageIndexes.has(sourceIndex) &&
          (describedImageIndexes.size === 0 || index < recentHistoryStart)
          ? [{ attachment, sourceIndex }]
          : [];
      },
    );
    const recentHistoryImages =
      describedImageIndexes.size === 0 ? resolvedTurnAttachments.recentHistoryImages : [];
    const inlineAttachments = resolveInlineAgentImageAttachments(params.images);
    const extractedAttachments = resolveInlineAgentImageAttachments(
      extractedFileImages.map(stripExtractedFileImageMetadata),
    );
    const useMediaAttachments =
      mediaAttachmentEntries.length > 0 &&
      !(
        mediaAttachmentEntries.length === recentHistoryImages.length &&
        (inlineAttachments.length > 0 || extractedAttachments.length > 0)
      );
    const attachments = [
      ...(useMediaAttachments
        ? mediaAttachmentEntries
        : inlineAttachments.map((attachment) => ({ attachment, sourceIndex: undefined }))),
      ...extractedAttachments.map((attachment, index) => ({
        attachment,
        sourceIndex: extractedFileImages[index]?.attachmentIndex,
      })),
    ]
      .map(({ attachment, sourceIndex }, sequence) => ({ attachment, sourceIndex, sequence }))
      .toSorted((left, right) => {
        if (left.sourceIndex !== undefined && right.sourceIndex !== undefined) {
          return left.sourceIndex - right.sourceIndex || left.sequence - right.sequence;
        }
        return left.sequence - right.sequence;
      })
      .map((entry) => entry.attachment);
    const withRecentImages = (text: string) =>
      useMediaAttachments
        ? appendRecentHistoryImageContext({ promptText: text, images: recentHistoryImages })
        : text;
    const turnPromptText = withRecentImages(promptText);
    const transcript = params.ctx.MediaUnderstandingTranscriptText;
    transcriptPromptText = transcript === undefined ? turnPromptText : withRecentImages(transcript);
    if (!turnPromptText && attachments.length === 0) {
      const counts = delivery.applyRoutedCounts(params.dispatcher.getQueuedCounts());
      params.recordProcessed("completed", { reason: "acp_empty_prompt" });
      params.markIdle("message_completed");
      return { queuedFinal: false, counts };
    }

    const resolvedAcpBackend = normalizeOptionalLowercaseString(
      acpResolution.kind === "ready" ? acpResolution.meta.backend : params.cfg.acp?.backend,
    );
    const shouldPrepareLoopbackMcp =
      isAcpLoopbackMcpBridgeEnabled(params.cfg) && resolvedAcpBackend === "acpx";
    const bootstrapIdentity = {
      agentId: acpAgentId,
      sessionKey: canonicalSessionKey,
      sessionId: transcriptSessionId,
      lifecycleRevision:
        acpResolution.kind === "ready" ? acpResolution.entry?.lifecycleRevision : undefined,
      runtimeSessionName:
        acpResolution.kind === "ready" ? acpResolution.meta.runtimeSessionName : undefined,
      agentSessionId:
        acpResolution.kind === "ready" ? acpResolution.meta.identity?.agentSessionId : undefined,
    };
    const previousBootstrapFingerprint = readAcpPromptBootstrapFingerprint(bootstrapIdentity);
    const preparedPrompt = await prepareAcpTurnPromptContext({
      cfg: params.cfg,
      agentId: acpAgentId,
      sessionKey: canonicalSessionKey,
      sessionId: transcriptSessionId,
      promptText: turnPromptText,
      meta: acpResolution.kind === "ready" ? acpResolution.meta : undefined,
      workspaceDir: preparedWorkspaceDir,
      channelId: normalizedDispatchChannel ?? undefined,
      hasLoopbackMcp: shouldPrepareLoopbackMcp,
      previousBootstrapFingerprint,
    });
    preparedWorkspaceDir = preparedPrompt.workspaceDir;
    transcriptPromptText = preparedPrompt.transcriptPromptText;

    admittedRunContext = await prepareChannelRunAdmission({
      cfg: params.cfg,
      runId: requestId,
      agentId: acpAgentId,
      ingressKind: "acp",
      boundary: "auto-reply.acp",
      evidence: readChannelContextAdmissionEvidence(params.ctx),
      gatewayLocalUserIngress: getGatewayLocalUserIngress(params.ctx),
      channelOwnerIdentity: {
        channelId: params.ctx.Provider ?? params.ctx.Surface ?? "",
        accountId: effectiveDispatchAccountId ?? "",
        senderId: params.ctx.SenderId ?? "",
        // SenderId alone is a transport claim; ACP dispatch has no verified sender fact here.
        authentication: "asserted",
      },
    }).admit("acp");
    recordAcceptedSessionParticipantInput(params.ctx, participantTarget);
    const turnAdmission = admittedRunContext;
    const onElicitation = createLazyAcpElicitationHandler({
      channelAnswerScope: resolveAcpChannelAnswerScope(params.ctx),
      sourceSessionKey: sessionKey,
      targetSessionKey: canonicalSessionKey,
      outerRequestId: requestId,
      agentId: acpAgentId,
      runId: auditRunId,
      delivery,
      isActive: () =>
        params.abortSignal?.aborted !== true &&
        admittedRunContext === turnAdmission &&
        getAdmittedRunDelegatedAuthority(turnAdmission) !== undefined,
    });
    // ACP can act before its terminal transcript arrives. Consume accepted input
    // before submission while leaving final assistant/outcome persistence below.
    await persistInput?.();
    // Start publications clear prior lifecycle facts; settle input before they can race its guard.
    emitAuditStart();
    try {
      await delivery.startReplyLifecycle();
    } catch (error) {
      logVerbose(`dispatch-acp: start reply lifecycle failed: ${formatErrorMessage(error)}`);
    }
    await assertPreparedConversationBindingRouteCurrent(params.ctx);
    if (shouldPrepareLoopbackMcp) {
      try {
        loopbackMcp = await prepareAcpTurnLoopbackMcp({
          cfg: params.cfg,
          sessionKey: canonicalSessionKey,
          agentId: acpAgentId,
          sessionId: transcriptSessionId,
          runId: requestId,
          workspaceDir: preparedWorkspaceDir,
          cwd: acpResolution.kind === "ready" ? acpResolution.meta.cwd : undefined,
          admittedRunContext,
          sessionEntry: acpResolution.kind === "ready" ? acpResolution.entry : undefined,
          storePath: acpResolution.kind === "ready" ? acpResolution.storePath : undefined,
          senderId: params.ctx.SenderId,
          senderIsOwner: admittedRunContext.channelOwner === true,
          messageProvider: params.ctx.Provider ?? params.ctx.Surface,
          accountId: effectiveDispatchAccountId,
          currentChannelId: params.ctx.To,
          currentThreadTs:
            params.ctx.MessageThreadId != null ? String(params.ctx.MessageThreadId) : undefined,
          currentMessageId: params.ctx.MessageSid,
          clientCaps: params.clientCaps ?? params.ctx.GatewayClientCaps,
          conversationToolPolicy: resolveInboundConversationToolPolicy({
            ctx: params.ctx,
            config: params.cfg,
            sessionKey: params.sessionKey,
          }),
          sourceReplyDeliveryMode: params.sourceReplyDeliveryMode,
          abortSignal: params.abortSignal,
        });
      } catch (err) {
        logVerbose(`dispatch-acp: loopback MCP preparation skipped: ${formatErrorMessage(err)}`);
      }
    }
    const turnInput: Parameters<typeof acpManager.runTurn>[0] = {
      admittedRunContext,
      cfg: params.cfg,
      sessionKey: canonicalSessionKey,
      agentId: acpAgentId,
      provenance: classifySessionStateActor({
        inputProvenance: params.ctx.InputProvenance,
        sessionEffects: params.ctx.InboundEventKind === "room_event" ? "internal" : "visible",
      }).actorType,
      text: resolveAcpTurnText({
        promptText: preparedPrompt.promptText,
        sourceReplyDeliveryMode: params.sourceReplyDeliveryMode,
      }),
      attachments: attachments.length > 0 ? attachments : undefined,
      mode: "prompt",
      requestId,
      ...(loopbackMcp ? { mcpServers: [loopbackMcp.acpMcpServer] } : {}),
      ...(params.abortSignal ? { signal: params.abortSignal } : {}),
      onBeforePrompt: async () => {
        await input.withCurrent(() => {});
        await params.turnAdoption?.adopt();
        await assertPreparedConversationBindingRouteCurrent(params.ctx);
        await input.withCurrent(() => {
          if (getAdmittedRunDelegatedAuthority(turnAdmission) === undefined) {
            throw new Error("ACP turn admission ended before input dispatch.");
          }
        });
      },
      onElicitation,
      onLifecycle: recordUnsupportedNativeActionEvidence,
      onEvent: async (event) => {
        auditRuntime.emitAcpRuntimeEvent({
          ...auditContext,
          toolTracker: auditToolTracker,
          ...(params.abortSignal ? { abortSignal: params.abortSignal } : {}),
          event,
        });
        if (event.type === "done") {
          auditStopReason = event.stopReason;
          auditResultStatus = event.status;
        }
        await projector.onEvent(event);
      },
    };
    try {
      await input.withCurrent(() => {
        if (getAdmittedRunDelegatedAuthority(turnAdmission) === undefined) {
          throw new Error("ACP turn admission ended before input dispatch.");
        }
        turnDispatched = true;
        return acpManager.runTurn(turnInput);
      });
    } finally {
      messagingEvidence = loopbackMcp?.getMessagingEvidence();
    }

    const completedSourceReplyDelivery =
      messagingEvidence !== undefined &&
      hasCompletedSourceReplyDeliveryEvidence(messagingEvidence);

    if (!completedSourceReplyDelivery) {
      await projector.flush();
      await delivery.flushBlockText();
    }
    if (auditResultStatus !== "cancelled" && !params.abortSignal?.aborted) {
      queuedFinal =
        (await finalizeAcpTurnOutput({
          preparedTtsPreferences,
          cfg: params.cfg,
          sessionKey: canonicalSessionKey,
          agentId: acpAgentId,
          delivery,
          inboundAudio: params.inboundAudio,
          sessionTtsAuto: params.sessionTtsAuto,
          ttsChannel: params.ttsChannel,
          ttsAccountId: effectiveDispatchAccountId,
          shouldDeferVisibleTextForTts,
          shouldEmitResolvedIdentityNotice,
          suppressFinalDelivery: completedSourceReplyDelivery,
          abortSignal: params.abortSignal,
        })) || queuedFinal;
    }
    // Recheck cancellation after final delivery settles so a late abort keeps
    // only confirmed output in the cancelled turn's transcript.
    if (auditResultStatus === "cancelled" || params.abortSignal?.aborted) {
      queuedFinal = (await deliverDeferredTextFallback()) || queuedFinal;
      await persistTranscript(await delivery.resolveAccumulatedDeliveredTranscriptText());
      queuedFinal =
        delivery.hasPendingAnswerDelivery() ||
        delivery.hasPendingFinalTtsMedia() ||
        delivery.hasDeliveredFinalReply() ||
        queuedFinal;
      const counts = delivery.applyRoutedCounts(params.dispatcher.getQueuedCounts());
      params.recordProcessed("completed", { reason: "acp_aborted" });
      params.markIdle("message_aborted");
      emitAuditTerminal();
      return { queuedFinal, counts };
    }

    await persistTranscript(delivery.getAccumulatedTranscriptText());

    if (preparedPrompt.injectedBootstrap) {
      recordAcpPromptBootstrapFingerprint(
        bootstrapIdentity,
        preparedPrompt.bootstrapFingerprint,
      );
    }

    const result = finishAttempt(queuedFinal);
    emitAuditTerminal();
    return result;
  } catch (err) {
    turnFailure = err;
    params.turnAdoption?.assertCurrent();
    await loopbackMcp?.drain().catch(() => {});
    messagingEvidence = loopbackMcp?.getMessagingEvidence();
    const completedSourceReplyDelivery =
      messagingEvidence !== undefined &&
      hasCompletedSourceReplyDeliveryEvidence(messagingEvidence);
    const acpError = toAcpRuntimeError({
      error: err,
      fallbackCode: "ACP_TURN_FAILED",
      fallbackMessage: "ACP turn failed before completion.",
    });
    emitAuditTerminal(acpError);
    if (!completedSourceReplyDelivery) {
      await projector.flush();
      await delivery.flushBlockText();
      queuedFinal = (await deliverDeferredTextFallback()) || queuedFinal;
    }
    await maybeUnbindStaleBoundConversations({
      targetSessionKey: canonicalSessionKey,
      error: acpError,
    });
    const errorText = formatAcpRuntimeErrorText(acpError);
    // Snapshot streamed output before delivering the error: delivery accumulates
    // what it sends, so reading after would fold the error text in twice.
    const partialText = delivery.getAccumulatedTranscriptText();
    const delivered = completedSourceReplyDelivery
      ? false
      : await delivery.deliver("final", {
          text: errorText,
          isError: true,
        });
    // Record what the channel actually showed. Without this a failed bound turn
    // leaves the ACP transcript empty while the user sees the reply, and the next
    // turn resumes from history that never mentions it. Setup failures before
    // dispatch have no user turn to attach the error to.
    if (turnDispatched) {
      await persistTranscript(partialText ? `${partialText}\n\n${errorText}` : errorText);
    }
    queuedFinal = queuedFinal || delivered;
    return finishAttempt(queuedFinal, acpError);
  } finally {
    await loopbackMcp?.cleanup().catch(() => {});
    if (admittedRunContext) {
      closeAdmittedRunDelegatedAuthority(admittedRunContext);
    }
  }
}

export type { AcpDispatchAttemptResult } from "./dispatch-acp-delivery.types.js";
