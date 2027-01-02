import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { stableStringify } from "@openclaw/normalization-core/stable-stringify";
import { shouldForwardModelCommandToServer } from "../../../../src/auto-reply/commands-registry.shared.js";
import {
  captureChatWorkContext,
  formatChatWorkContext,
} from "../../../../src/chat/work-context.js";
import { captureChatSend } from "../../api/gateway-request-trace.ts";
import {
  classifyControlUiErrorOutcome,
  getControlUiSendTiming,
  registerControlUiSendTiming,
} from "../../app/interaction-timing.ts";
import { sessionParticipationBlocked } from "../../app/operator-access.ts";
import { normalizeChatFollowUpModeOverride } from "../../app/settings.ts";
import { t } from "../../i18n/index.ts";
import { registerChatComposerEnglish } from "../../i18n/locales/en-chat-composer.ts";
import { registerChatGoalsEnglish } from "../../i18n/locales/en-chat-goals.ts";
import { registerMcpEnglish } from "../../i18n/locales/en-mcp.ts";
import { isCapturedInterrupt } from "../../lib/chat/chat-queue-order.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { canSubmitBeforeChatHistory, parseSlashCommand } from "../../lib/chat/commands.ts";
import { extractCompanionCommandQuestion } from "../../lib/chat/companion-question.ts";
import { resolveCurrentUserIdentity } from "../../lib/chat/current-user-identity.ts";
import { trimHumanMentions } from "../../lib/chat/human-mentions.ts";
import { offlineQueueMode } from "../../lib/chat/outbox-store-codec.ts";
import { outboxStorageScope } from "../../lib/chat/outbox-store-scope.ts";
import { captureChatOutboxAdmission } from "../../lib/chat/outbox-store.ts";
import { recordingTarget, saveRecording } from "../../lib/chat/recording-target.ts";
import { scopedAgentIdForSession, visibleSessionMatches } from "../../lib/sessions/navigation.ts";
import {
  resolveUiConversationIdentity,
  resolveStoredUiConversationIdentity,
} from "../../lib/sessions/session-key.ts";
import { showToast } from "../../lib/toast.ts";
import { uploadsEnabled, uploadsDisabledMessage } from "../../lib/uploads.ts";
import { generateUUID } from "../../lib/uuid.ts";
import { resolveCommandDraftPolicy } from "./chat-command-draft-policy.ts";
import {
  dispatchChatSlashCommand,
  localSlashCommandKeepsDraftInput,
  requireChatSessionAction,
  shouldQueueLocalSlashCommand,
} from "./chat-commands.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import { readChatFailureEvidence, retirePrivateChatFailure } from "./chat-failure-evidence.ts";
import {
  chatGoalCreationObjective,
  currentChatGoalSession,
  replaceExistingChatGoal,
} from "./chat-goals.ts";
import {
  chatHistoryRequests,
  getAcceptedChatHistorySession,
  getChatRefreshSendTarget,
  isChatSessionProvenAbsent,
  isInitialChatHistoryUnavailable,
  localTurn,
  setChatError,
} from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import { chatOutboxItemWaits } from "./chat-outbox-drain.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { chatProviderReviewRow } from "./chat-provider-review.ts";
import { anyChatOutboxPaneMatches, enqueueChatMessage } from "./chat-queue.ts";
import {
  captureChatCommandComposerRecovery,
  cancelChatDelivery,
  chatSubmitKey,
  clearSubmittedComposerState,
  settleChatCommandComposer,
  snapshotChatAttachments,
  submittedCommandScopeIsVisible,
} from "./chat-send-composer.ts";
import type {
  ChatComposerRetention,
  ChatHost,
  ChatSendSubmitOptions,
} from "./chat-send-contract.ts";
import { deliverChatQueueItem } from "./chat-send-delivery.ts";
import { sendDetachedCommandMessage } from "./chat-send-detached-command.ts";
import {
  canSendVolatileQueueItem,
  reconnectSafeQueuedSendState,
  waitForPendingChatSettings,
} from "./chat-send-eligibility.ts";
import {
  canJoinSessionTurn,
  canSteerSessionTurn,
  chatSendJoinsRun,
} from "./chat-send-queue-state.ts";
import { resolveDisplayedLeafEntryId } from "./chat-send-request.ts";
import {
  acceptsChatAmbientContext,
  captureChatSendContext,
  chatSendAdmissionHoldReason,
  chatSendHoldReason,
  formatChatQueueAdmissionError,
  isChatResetCommand,
  prependReplyQuote,
  annotationMessageContext,
} from "./chat-send-support.ts";
import { readChatComposeScope } from "./chat-session-action-access.ts";
import { getPendingChatPickerPatch } from "./chat-settings-patches.ts";
import {
  withChatSubmitGuard,
  withChatSubmitHandoff,
  type ChatSubmitGuard,
} from "./chat-submit-guard.ts";
import { attachmentBatchRejection } from "./components/chat-attachment-admission.ts";
import { isIncognitoComposerScope } from "./composer-persistence-state.ts";
import { updateStoredChatComposerQueueItems } from "./composer-queue-persistence.ts";
import { activeChatInputRecall, recordNonTranscriptInputHistory } from "./input-history.ts";
import {
  captureOutboxPayloadOwner,
  outboxPayloadError,
  prepareOutboxPayload,
  retireOutboxPayload,
} from "./outbox-payloads.ts";
import { foldPastedTextAttachments, isPastedTextAttachment } from "./pasted-text-card.ts";
import {
  activeQueuedMessageEdit,
  cancelQueuedMessageEdit,
  isBlankInterruptEdit,
  QUEUED_MESSAGE_EDIT_COMMAND_ERROR,
  retireEditedQueuedMessageSource,
} from "./queued-message-edit.ts";
import {
  chatFailureRunId,
  handleAbortChat,
  hasDirectSessionRun,
  isChatBusy,
  isChatStopCommand,
} from "./run-lifecycle.ts";
import { scheduleChatScroll } from "./scroll.ts";

registerChatComposerEnglish();
registerChatGoalsEnglish();
registerMcpEnglish();

async function waitForSubmittedRoute(host: ChatHost, sessionKey: string): Promise<boolean> {
  const pending = getPendingChatPickerPatch(host, sessionKey);
  if (pending && !(await waitForPendingChatSettings(host, sessionKey, pending))) {
    return false;
  }
  return host.sessionKey === sessionKey;
}

function recordingSubmissionId(
  host: ChatHost,
  override: string | undefined,
  opts: ChatSendSubmitOptions,
) {
  const draft = override == null ? host.chatAttachments : opts.attachmentsOverride;
  const recording = recordingTarget(draft);
  const text = override ?? host.chatMessage;
  if (!recording || !draft || opts.intent || isChatStopCommand(text)) {
    return undefined;
  }
  const reply = override == null ? host.chatReplyTarget : opts.replyTargetOverride;
  const mentions = override == null ? host.chatMentions : opts.mentionsOverride;
  if (!text && draft.length === 1 && !reply && !mentions?.length) {
    return recording.runId;
  }
  const parts = snapshotChatAttachments(draft).map((clip) => [
    clip.recordingTarget?.runId ?? clip.dataUrl,
    clip.fileName,
    clip.mimeType,
    clip.selectionAnnotation,
    clip.workContext,
    clip.browserAnnotation,
  ]);
  const identity = stableStringify([text, reply?.messageId, mentions ?? [], parts]);
  return bytesToHex(sha256(new TextEncoder().encode(identity)));
}

export async function handleSendChat(
  host: ChatHost,
  messageOverride?: string,
  opts: ChatSendSubmitOptions = {},
  submissionAction?: Event,
) {
  const sendRunId = opts.recoveryRunId
    ? `retry:${opts.recoveryRunId}`
    : (recordingSubmissionId(host, messageOverride, opts) ?? generateUUID());
  const releaseTrace = captureChatSend(sendRunId);
  try {
    return await submitChat(host, messageOverride, opts, submissionAction, sendRunId);
  } finally {
    releaseTrace?.();
  }
}

async function submitChat(
  host: ChatHost,
  messageOverride: string | undefined,
  opts: ChatSendSubmitOptions,
  submissionAction: Event | undefined,
  sendRunId: string,
) {
  const submitStartedAtMs = performance.now();
  if (host.isRouteSessionPending?.()) {
    return undefined;
  }
  const previousDraft = host.chatMessage;
  const rawMessage = messageOverride ?? previousDraft;
  const review = chatProviderReviewRow(host);
  let { intent } = opts;
  const { resumeQueuedMessageEditId: requestedEditId, widgetPrompt, recoveryRunId } = opts;
  const inlineEdit = requestedEditId ? activeQueuedMessageEdit(host) : null;
  const inlineInterrupt =
    inlineEdit && inlineEdit.id === requestedEditId && isCapturedInterrupt(inlineEdit.source)
      ? inlineEdit
      : null;
  if (review?.providerReview && !inlineInterrupt && !isChatStopCommand(rawMessage)) {
    setChatError(host, t("chat.providerReview.pausedBody"));
    return undefined;
  }
  if (
    isInitialChatHistoryUnavailable(host) &&
    (intent || (!requestedEditId && !canSubmitBeforeChatHistory(rawMessage)))
  ) {
    return undefined;
  }
  if (intent && review?.sendDisabledReason) {
    return undefined;
  }
  const editRevision = inlineEdit?.revision;
  const editIsCurrent = () => {
    if (!inlineEdit) {
      return true;
    }
    const session = chatProviderReviewRow(host);
    return (
      activeQueuedMessageEdit(host) === inlineEdit &&
      inlineEdit.revision === editRevision &&
      (!session?.providerReview || inlineInterrupt !== null) &&
      !(session && sessionParticipationBlocked(session)) &&
      ((!host.connected && !host.hello) ||
        readChatComposeScope(host.hello, session, !session && isChatSessionProvenAbsent(host))
          .allowed)
    );
  };
  if (inlineInterrupt) {
    if (!editIsCurrent() || isBlankInterruptEdit(inlineInterrupt)) {
      return false;
    }
    const { sessionKey, agentId, source: expected, draftText: text, mentions } = inlineInterrupt;
    const sendError = t("chat.sendErrors.reviewDraft");
    const next = { ...expected, text, mentions, sendError, sendState: "held" as const };
    const patch = [{ expected, next }];
    const result = updateStoredChatComposerQueueItems(host, sessionKey, patch, agentId);
    if (result !== "committed") {
      const reason = result === "stale" ? "source-changed" : "storage-failed";
      setChatError(host, formatChatQueueAdmissionError(reason, true));
      return false;
    }
    anyChatOutboxPaneMatches(host, (pane) => {
      chatHistoryRequests(pane).interruptRetries.delete(expected.id);
      return false;
    });
    setChatError(host, null);
    return cancelQueuedMessageEdit(host);
  }
  const fromComposer = messageOverride == null;
  const previousMentions = host.chatMentions?.map((mention) => ({ ...mention }));
  const previousReplyTarget = host.chatReplyTarget ? { ...host.chatReplyTarget } : null;
  const previousGoalDraftMode = host.chatGoalDraftMode;
  const draftMentions = fromComposer ? previousMentions : opts.mentionsOverride;
  let rawParsedCommand = intent ? null : parseSlashCommand(rawMessage);
  const draftAttachments = fromComposer ? host.chatAttachments : opts.attachmentsOverride;
  const attachmentsToSend =
    !intent && !widgetPrompt && isChatStopCommand(rawMessage)
      ? []
      : snapshotChatAttachments(draftAttachments ?? []);
  const forwardsInlineHelp =
    rawParsedCommand?.command.key === "help" &&
    (parseSlashCommand(rawMessage.trim().split(/\r?\n/u, 1)[0] ?? "")?.args ?? "") !== "";
  const keepsDraftInput =
    !widgetPrompt &&
    rawParsedCommand != null &&
    !forwardsInlineHelp &&
    (localSlashCommandKeepsDraftInput(rawParsedCommand.command.key) ||
      rawParsedCommand.command.key === "models" ||
      (rawParsedCommand.command.key === "model" && rawParsedCommand.args === "") ||
      (rawParsedCommand.command.key === "reset" && isChatResetCommand(rawMessage)));
  const draftCommand =
    !keepsDraftInput && !widgetPrompt && !forwardsInlineHelp ? rawParsedCommand : null;
  const draftPolicy =
    draftCommand && (previousReplyTarget || attachmentsToSend.some(isPastedTextAttachment))
      ? resolveCommandDraftPolicy(
          host,
          draftCommand.command,
          draftCommand.args,
          attachmentsToSend,
          previousReplyTarget,
          fromComposer ? activeChatInputRecall(host) : undefined,
        )
      : undefined;
  const draft = foldPastedTextAttachments(
    rawMessage,
    keepsDraftInput ? [] : (draftPolicy?.foldedAttachments ?? attachmentsToSend),
  );
  const submitted = trimHumanMentions(draft.text, draftMentions);
  let userMessage = intent ? draft.text : submitted.text;
  const submittedAtMs = performance.now();
  const createdAt = performance.timeOrigin + submittedAtMs;
  const submittedSessionKey = host.sessionKey;
  const submittedSessionId = host.currentSessionId;
  const submittedLeaf = host.chatDisplayedLeafEntryId;
  const branch = chatHistoryRequests(host).interruptRetries;
  const revision = getAcceptedChatHistorySession(host)?.lifecycleRevision;
  const inlineFailures = readChatFailureEvidence(host, submittedSessionKey)?.pending;
  const supersededFailureRunId =
    recoveryRunId ?? chatFailureRunId(host.chatRunError, review, host.chatMessages);
  const submittedConnectionIsCurrent = captureChatConnectionOwner(host, false);
  const submittedOwnerIsCurrent = captureOutboxPayloadOwner(host);
  const scopeIsCurrent = () => submittedOwnerIsCurrent() && host.sessionKey === submittedSessionKey;
  let expectedLeafEntryId = resolveDisplayedLeafEntryId(host);
  const submittedStoredScope = resolveStoredUiConversationIdentity(host, submittedSessionKey);
  const submitGuardOptions = {
    attachments: fromComposer ? attachmentsToSend : [],
    scope: resolveUiConversationIdentity(host, submittedSessionKey),
    isCurrent: () => scopeIsCurrent() && submittedConnectionIsCurrent(),
  };
  const recordHistory = () => {
    if (fromComposer) {
      recordNonTranscriptInputHistory(host, userMessage);
    }
  };
  const clearComposer = (
    retainAttachments: ChatComposerRetention = "references",
    sentReplyTarget = false,
  ) =>
    fromComposer
      ? clearSubmittedComposerState(
          host,
          previousDraft,
          attachmentsToSend,
          previousMentions,
          previousReplyTarget,
          keepsDraftInput
            ? "draft"
            : draftPolicy
              ? { pastedText: "keep", otherAttachments: retainAttachments }
              : retainAttachments,
          sentReplyTarget,
        )
      : {};
  const hasAttachments = draft.attachments.length > 0;
  if (
    draft.attachments.some((item) => !item.selectionAnnotation && !item.workContext) &&
    !uploadsEnabled(host.uploadConfig)
  ) {
    setChatError(host, uploadsDisabledMessage());
    return undefined;
  }
  if (intent) {
    if (draftMentions?.length) {
      setChatError(host, t("chat.mentions.unsupported"));
      return undefined;
    }
    if (!host.connected || !host.client) {
      setChatError(host, t("chat.goals.offline"));
      return undefined;
    }
  }
  if (requestedEditId != null && inlineEdit?.id !== requestedEditId) {
    return undefined;
  }
  if (userMessage !== rawMessage) {
    rawParsedCommand = intent ? null : parseSlashCommand(userMessage);
  }
  if (submitted.mentions?.length && rawParsedCommand) {
    setChatError(host, t("chat.mentions.unsupported"));
    return undefined;
  }
  if (inlineEdit && (rawParsedCommand || isChatStopCommand(userMessage))) {
    setChatError(host, QUEUED_MESSAGE_EDIT_COMMAND_ERROR);
    return undefined;
  }

  const goalObjective = widgetPrompt
    ? undefined
    : intent
      ? userMessage
      : chatGoalCreationObjective(userMessage);
  if (
    (intent || (goalObjective && currentChatGoalSession(host)?.goal?.status === "complete")) &&
    draft.attachments.some((item) => item.browserAnnotation || item.selectionAnnotation)
  ) {
    setChatError(host, t("chat.goals.annotationUnsupported"));
    return undefined;
  }
  if (intent && !userMessage.trim()) {
    return undefined;
  }
  if (goalObjective) {
    const replaced = await replaceExistingChatGoal(host, goalObjective);
    if (typeof replaced === "object") {
      intent = {
        kind: "session-goal-start",
        version: 1,
        issuedAtMs: intent?.issuedAtMs ?? Date.now(),
        expectedCompletedGoal: replaced,
      };
      userMessage = goalObjective;
      rawParsedCommand = null;
    } else if (replaced !== undefined) {
      if (
        replaced &&
        submitGuardOptions.isCurrent() &&
        host.currentSessionId === submittedSessionId
      ) {
        clearComposer("all");
        recordHistory();
      }
      return replaced;
    }
  }

  const connectionBound = Boolean(rawParsedCommand || intent || inlineEdit);
  const message = connectionBound
    ? userMessage
    : [...draft.attachments.map(annotationMessageContext), userMessage]
        .filter(Boolean)
        .join("\n\n");
  const deliveredAttachments = draft.attachments.filter(
    (item) =>
      !item.selectionAnnotation &&
      !item.workContext &&
      !(rawParsedCommand && item.browserAnnotation),
  );
  const attachments = deliveredAttachments.length ? deliveredAttachments : undefined;
  const rejectOversizedAttachments = () => {
    const error = attachmentBatchRejection(deliveredAttachments, host.hello?.policy);
    if (error === undefined) {
      return false;
    }
    showToast({ severity: "error", message: error });
    return true;
  };

  if (!message && !hasAttachments) {
    return undefined;
  }

  if (!intent) {
    if (!widgetPrompt && isChatStopCommand(userMessage)) {
      if (host.connected && !requireChatSessionAction(host, "abort")) {
        return undefined;
      }
      host.chatRunError = null;
      recordHistory();
      await handleAbortChat(host, { scope: "session", preserveDraft: !fromComposer });
      return undefined;
    }

    const parsed = rawParsedCommand;
    if (parsed?.command.key === "btw") {
      if (attachments?.some((item) => item.recordedAudio)) {
        setChatError(host, t("chat.composer.recordingMainChatOnly"));
        return undefined;
      }
      host.chatRunError = null;
      const text = extractCompanionCommandQuestion(userMessage);
      const reply = fromComposer ? previousReplyTarget : opts.replyTargetOverride;
      const keepReply = Boolean(
        reply && ((!text && !attachments) || !acceptsChatAmbientContext(text)),
      );
      const quote = reply && !keepReply ? prependReplyQuote("", reply) : "";
      if (/(?<!\\)(?:\\\\)*\$[\w:-]*[a-z]/u.test(quote.normalize("NFC"))) {
        showToast({ severity: "error", message: t("chat.composer.sideChatQuotedSkill") });
        return undefined;
      }
      const question = quote + text;
      const submitKey = chatSubmitKey(host, "local", message, deliveredAttachments);
      await withChatSubmitGuard(host, submitKey, submitGuardOptions, async () => {
        recordHistory();
        const open = () =>
          attachments
            ? host.openSessionCompanion?.(question, attachments)
            : host.openSessionCompanion?.(question);
        const waitForOpen = Boolean(attachments) || keepReply;
        if (waitForOpen && (!(await open()) || !submitGuardOptions.isCurrent())) {
          return;
        }
        const composer = clearComposer("annotations", Boolean(reply && !keepReply));
        if (keepReply && composer.previousReplyTarget) {
          host.chatReplyTarget = composer.previousReplyTarget;
          host.composerDraftChanged?.();
        }
        const recovery = captureChatCommandComposerRecovery(
          host,
          submitGuardOptions.scope,
          composer,
        );
        const opened = waitForOpen || (await open());
        settleChatCommandComposer(
          host,
          recovery,
          opened === true,
          recovery.composer?.previousAttachments,
        );
      });
      return undefined;
    }
    const clientPresentation = parsed?.command.clientPresentation;
    const dispatchClientPresentation = host.dispatchClientPresentation;
    if (
      host.connected &&
      parsed?.args === "" &&
      clientPresentation?.when === "no-arguments" &&
      !hasAttachments &&
      host.chatReplyTarget == null &&
      dispatchClientPresentation
    ) {
      const submitKey = chatSubmitKey(host, "local", message, []);
      const presentationResult = await withChatSubmitGuard(
        host,
        submitKey,
        submitGuardOptions,
        async () => {
          if (host.sessionKey !== submittedSessionKey) {
            return "not-handled" as const;
          }
          let handled = false;
          try {
            handled = await dispatchClientPresentation(clientPresentation.action);
          } catch {}
          if (!handled) {
            return "not-handled" as const;
          }
          if (host.sessionKey !== submittedSessionKey) {
            return "handled" as const;
          }
          host.chatRunError = null;
          clearComposer();
          recordHistory();
          return "handled" as const;
        },
      );
      if (presentationResult !== "not-handled") {
        return undefined;
      }
    }
    const localCommand =
      parsed?.command.executeLocal &&
      !forwardsInlineHelp &&
      !(parsed.command.key === "model" && shouldForwardModelCommandToServer(parsed.args));
    if (!localCommand && chatProviderReviewRow(host)?.sendDisabledReason) {
      return undefined;
    }
    host.chatRunError = null;
    if (
      parsed?.command.key === "approve" &&
      (isChatBusy(host) || isInitialChatHistoryUnavailable(host))
    ) {
      const submitKey = chatSubmitKey(host, "detached", message, attachmentsToSend);
      await withChatSubmitGuard(host, submitKey, submitGuardOptions, async () => {
        const request = chatOutboxOwner(host).admissions.beginRequest(
          host,
          submitGuardOptions.scope,
          generateUUID(),
        );
        try {
          if (
            !(await waitForSubmittedRoute(host, submittedSessionKey)) ||
            request.signal.aborted ||
            rejectOversizedAttachments()
          ) {
            return;
          }
        } finally {
          request.release();
        }
        const cleared = clearComposer("annotations");
        recordHistory();
        const recoveryScope = submittedStoredScope;
        scheduleChatScroll(host, true, false, { source: "manual" });
        await sendDetachedCommandMessage(host, message, {
          attachments,
          recovery: captureChatCommandComposerRecovery(host, recoveryScope, cleared),
        });
      });
      return undefined;
    }

    if (localCommand) {
      const { key } = parsed.command;
      if (shouldQueueLocalSlashCommand(key)) {
        if (chatSendHoldReason(host, submittedSessionKey)) {
          return undefined;
        }
        const submitKey = chatSubmitKey(host, "local", message, attachmentsToSend);
        await withChatSubmitGuard(host, submitKey, submitGuardOptions, async () => {
          const admission = captureChatOutboxAdmission(
            host,
            host.sessionKey,
            undefined,
            inlineFailures,
          );
          recordHistory();
          const { previousRecall } = clearComposer("all");
          const queued = enqueueChatMessage(
            host,
            message,
            isChatResetCommand(message),
            { args: parsed.args, name: key },
            resolveCurrentUserIdentity(host.hello, host.client?.instanceId, host.selfUser) ??
              undefined,
          );
          if (!queued) {
            return;
          }
          queued.supersededFailureRunId = supersededFailureRunId;
          queued.sendState = reconnectSafeQueuedSendState(host);
          const result = chatOutboxOwner(host).admit(host, admission, queued);
          if (result !== "admitted") {
            if (result !== "unverified") {
              chatOutboxOwner(host).remove(host, queued.id);
            }
            if (fromComposer && result !== "unverified") {
              host.chatMessage = previousDraft;
              host.chatMentions = previousMentions ?? [];
              host.chatInputRecall = previousRecall;
              host.chatReplyTarget = previousReplyTarget;
              host.chatAttachments = attachmentsToSend;
              host.composerDraftChanged?.();
            }
            setChatError(host, formatChatQueueAdmissionError(result, false));
            return;
          }
          retirePrivateChatFailure(host, admission.scope, supersededFailureRunId, inlineFailures);
          if (!chatOutboxItemWaits(host, admission.scope, queued)) {
            scheduleChatScroll(host, true, false, { source: "manual" });
          }
          await deliverChatQueueItem(host, queued, { routingSessionKey: host.sessionKey });
        });
        return undefined;
      }
      const waitsForPicker = key === "redirect";
      const isRunCommand = waitsForPicker || key === "steer";
      const forksConversation = key === "fork";
      const opensChatWithMessage = key === "new" && parsed.args.trim() !== "";
      const newChatReply =
        opensChatWithMessage && fromComposer && acceptsChatAmbientContext(parsed.args)
          ? previousReplyTarget
          : null;
      const commandArgs = newChatReply ? prependReplyQuote(parsed.args, newChatReply) : parsed.args;
      const newChatReferences =
        opensChatWithMessage &&
        acceptsChatAmbientContext(commandArgs.trim()) &&
        !isChatStopCommand(commandArgs)
          ? attachmentsToSend.filter((attachment) => attachment.workContext)
          : [];
      const newChatAttachments = newChatReferences.length
        ? [...newChatReferences, ...deliveredAttachments]
        : deliveredAttachments;
      const exportsSession = key === "export-session";
      const dispatchLocalCommand = async () => {
        if (waitsForPicker && !(await waitForSubmittedRoute(host, submittedSessionKey))) {
          return;
        }
        if (
          isRunCommand &&
          (!submitGuardOptions.isCurrent() ||
            !visibleSessionMatches(
              host,
              submitGuardOptions.scope.sessionKey,
              submitGuardOptions.scope.agentId,
            ) ||
            rejectOversizedAttachments())
        ) {
          return;
        }
        if (opensChatWithMessage && rejectOversizedAttachments()) {
          return;
        }
        const recoveryScope = submittedStoredScope;
        recordHistory();
        const recoveryComposer = exportsSession
          ? undefined
          : clearComposer(
              forksConversation ? "all" : isRunCommand ? "annotations" : "references",
              Boolean(newChatReply),
            );
        const recovery = captureChatCommandComposerRecovery(host, recoveryScope, recoveryComposer);
        if (isRunCommand) {
          scheduleChatScroll(host, true, false, { source: "manual" });
        }
        const dispatchResult = await dispatchChatSlashCommand(
          host,
          key,
          commandArgs,
          isRunCommand || opensChatWithMessage ? newChatAttachments : undefined,
        );
        const completed = dispatchResult === "completed";
        if (
          exportsSession &&
          completed &&
          fromComposer &&
          submittedCommandScopeIsVisible(host, recovery)
        ) {
          clearComposer("all");
        }
        if (completed || dispatchResult === "failed" || dispatchResult === "cancelled") {
          settleChatCommandComposer(
            host,
            recovery,
            completed,
            recovery.composer?.previousAttachments,
          );
        }
      };
      if (waitsForPicker || forksConversation) {
        const submitKey = chatSubmitKey(host, "local", message, attachmentsToSend);
        await withChatSubmitGuard(host, submitKey, submitGuardOptions, dispatchLocalCommand);
      } else {
        await dispatchLocalCommand();
      }
      return undefined;
    }
  }

  if (rejectOversizedAttachments()) {
    return undefined;
  }

  const { replyTargetOverride = previousReplyTarget } = opts;
  const replyTarget =
    inlineEdit || recoveryRunId || keepsDraftInput || draftPolicy?.replyBelongsToDraft
      ? null
      : replyTargetOverride;
  const replyToId = inlineEdit
    ? inlineEdit.replyToId
    : replyTarget?.sourceMessageId?.trim() || undefined;
  const quotedMessage =
    replyTarget && !replyToId && !intent ? prependReplyQuote(message, replyTarget) : message;
  const acceptsAmbientContext = !recoveryRunId && acceptsChatAmbientContext(userMessage, intent);
  const attachedContext = draft.attachments.find((item) => item.workContext)?.workContext;
  const { workContext, appContext } = acceptsAmbientContext
    ? inlineEdit
      ? {
          workContext: inlineEdit.source.workContext
            ? captureChatWorkContext(inlineEdit.source.workContext)
            : undefined,
          appContext: inlineEdit.source.appContext,
        }
      : (opts.contextOverride ??
        captureChatSendContext(host, userMessage, draft.attachments, {
          sessionKey: submittedSessionKey,
          agentId: submitGuardOptions.scope.agentId,
        }))
    : {};
  const keepsReference = !(workContext && attachedContext);
  const mentionOffset = quotedMessage.length - userMessage.length;
  const effectiveMentions = submitted.mentions?.map((mention) => ({
    profileId: mention.profileId,
    access: mention.access,
    start: mention.start + mentionOffset,
    end: mention.end + mentionOffset,
  }));

  const submitKey = chatSubmitKey(
    host,
    inlineEdit ? "queued-edit" : intent ? "goal" : "message",
    workContext ? `${quotedMessage}\n\n${formatChatWorkContext(workContext)}` : quotedMessage,
    attachmentsToSend,
    effectiveMentions,
    replyToId,
  );
  const submissionIsCurrent = () =>
    scopeIsCurrent() && (!connectionBound || submittedConnectionIsCurrent());
  const submitMessage = async (guard: ChatSubmitGuard) => {
    if (host.chatLoading && connectionBound && (host.connected || !inlineEdit)) {
      if (!(await loadChatHistory(host, { startup: isInitialChatHistoryUnavailable(host) }))) {
        return false;
      }
      expectedLeafEntryId = resolveDisplayedLeafEntryId(host);
    }
    if (host.sessionKey !== submittedSessionKey) {
      return false;
    }
    const submittedAgentId = scopedAgentIdForSession(host, submittedSessionKey);
    const submissionOwnerIsCurrent = () =>
      submissionIsCurrent() && visibleSessionMatches(host, submittedSessionKey, submittedAgentId);
    if (!visibleSessionMatches(host, submittedSessionKey, submittedAgentId)) {
      setChatError(host, t("mcpServers.sessionUnavailable"));
      return false;
    }
    if (!editIsCurrent()) {
      return false;
    }
    const admissionHoldReason = () =>
      rawParsedCommand || intent
        ? chatSendHoldReason(host, submittedSessionKey, false, submittedAgentId)
        : chatSendAdmissionHoldReason(host, submittedSessionKey, submittedAgentId);
    if (admissionHoldReason()) {
      return false;
    }
    let pendingSettings = getPendingChatPickerPatch(host, submittedSessionKey);
    const awaitingInitialHistory = isInitialChatHistoryUnavailable(host);
    const applyRunPolicy = hasDirectSessionRun(host) || isChatBusy(host) || awaitingInitialHistory;
    const refreshTarget =
      !connectionBound && !recoveryRunId && !applyRunPolicy
        ? getChatRefreshSendTarget(host)
        : undefined;
    const requestedFollowUpMode = host.hasPendingInitialTurn?.(submittedSessionKey)
      ? "queue"
      : inlineEdit
        ? (!inlineEdit.source.offlineTarget && inlineEdit.source.queueMode) || "queue"
        : (opts.followUpMode ??
          host.chatFollowUpMode ??
          normalizeChatFollowUpModeOverride(host.settings?.chatFollowUpMode));
    const followUpMode =
      requestedFollowUpMode === "queue" &&
      host.connected &&
      inlineEdit?.source.offlineTarget !== "captured" &&
      !host.hasPendingInitialTurn?.(submittedSessionKey)
        ? "followup"
        : requestedFollowUpMode;
    const allowFollowUpDuringRun =
      !intent &&
      followUpMode !== "queue" &&
      (awaitingInitialHistory || canJoinSessionTurn(host, followUpMode));
    const keepsOfflineOrder =
      followUpMode === "steer" &&
      !opts.followUpMode &&
      !host.settings?.chatFollowUpMode &&
      !inlineEdit &&
      (reconnectSafeQueuedSendState(host) === "waiting-reconnect" ||
        host.chatQueue.some((item) => item.sendState === "waiting-reconnect"));
    const activeRunQueueMode = opts.replacesQueued
      ? "followup"
      : allowFollowUpDuringRun && !keepsOfflineOrder
        ? followUpMode
        : undefined;
    const turn = activeRunQueueMode === "interrupt" ? localTurn(host) : undefined;
    const runId = !connectionBound && !recoveryRunId ? turn?.runId : undefined;
    if (runId && (!submittedSessionId?.trim() || turn?.sessionId !== submittedSessionId)) {
      setChatError(host, t("chat.queue.initialTurnPending"));
      return false;
    }
    const queuedText = trimHumanMentions(quotedMessage, effectiveMentions);
    if (!queuedText.text && !attachments) {
      return false;
    }
    const admission = captureChatOutboxAdmission(host, host.sessionKey, undefined, inlineFailures);
    const target = recordingTarget(attachments);
    const bindRecording =
      target &&
      target.sessionId === submittedSessionId &&
      submittedLeaf !== undefined &&
      !requestedEditId &&
      !recoveryRunId;
    const sender = resolveCurrentUserIdentity(host.hello, host.client?.instanceId, host.selfUser);
    const offlineTarget =
      inlineEdit?.source.offlineTarget === "captured"
        ? inlineEdit.source
        : !host.connected && !connectionBound
          ? { sessionId: submittedSessionId, expectedLeafEntryId }
          : undefined;
    let queued: ChatQueueItem = {
      storageScope: outboxStorageScope(host, Boolean(runId)),
      id: generateUUID(),
      text: intent ? quotedMessage : queuedText.text,
      ...(queuedText.mentions ? { mentions: queuedText.mentions } : {}),
      ...(workContext ? { workContext } : {}),
      ...(appContext ? { appContext } : {}),
      createdAt,
      ...(widgetPrompt ? { widgetPrompt } : {}),
      orderKey: inlineEdit?.orderKey ?? (attachments ? createdAt : undefined),
      attachments: bindRecording
        ? attachments?.map((clip) =>
            clip.recordingTarget && clip.recordingTarget.sessionId === submittedSessionId
              ? { ...clip, recordingTarget: { ...clip.recordingTarget, leaf: submittedLeaf } }
              : clip,
          )
        : attachments,
      refreshSessions: Boolean(intent) || isChatResetCommand(message),
      sendAttempts: 0,
      sendRunId,
      ...(refreshTarget?.history.sessionId ? { sessionId: refreshTarget.history.sessionId } : {}),
      ...(supersededFailureRunId ? { supersededFailureRunId } : {}),
      ...(activeRunQueueMode ? { queueMode: activeRunQueueMode } : {}),
      ...(opts.replacesQueued ? { replacesQueued: opts.replacesQueued } : {}),
      ...(intent
        ? { intent, ...(host.currentSessionId ? { sessionId: host.currentSessionId } : {}) }
        : {}),
      ...(offlineTarget?.sessionId && !intent && !activeRunQueueMode && !recoveryRunId
        ? {
            sessionId: offlineTarget.sessionId,
            offlineTarget: "captured",
            queueMode: offlineQueueMode(queuedText.text),
            expectedLeafEntryId: offlineTarget.expectedLeafEntryId,
          }
        : {}),
      ...(target ? { sessionId: target.sessionId } : {}),
      ...(intent && expectedLeafEntryId !== undefined ? { expectedLeafEntryId } : {}),
      sendSubmittedAtMs: submittedAtMs,
      ...admission.scope,
      // Editing preserves the source destination, including absent provenance on released records.
      routingSessionKey: inlineEdit
        ? inlineEdit.source.routingSessionKey
        : resolveUiConversationIdentity(host, submittedSessionKey, admission.scope.agentId)
            .sessionKey,
      ...(sender ? { sender } : {}),
      ...(replyToId ? { replyToId } : {}),
      asyncQuestionItemId: inlineEdit?.source.asyncQuestionItemId ?? opts.asyncQuestionItemId,
    };
    if (attachments) {
      const payload = await prepareOutboxPayload(host, queued);
      if (!submissionOwnerIsCurrent() || !editIsCurrent()) {
        if (payload.status === "ready") {
          retireOutboxPayload(payload.update);
        }
        return false;
      }
      if (payload.status === "failed") {
        setChatError(
          host,
          target && payload.reason !== "missing"
            ? t("chat.queue.recordingStorageFull")
            : outboxPayloadError(payload.reason),
        );
        return false;
      }
      queued = { ...queued, ...payload.update };
      if (admissionHoldReason()) {
        retireOutboxPayload(queued);
        return false;
      }
      pendingSettings ??= getPendingChatPickerPatch(host, submittedSessionKey);
    }
    const allowActiveRunSend = intent
      ? isChatBusy(host) || canSteerSessionTurn(host)
      : allowFollowUpDuringRun;
    queued.waitingForInjection = opts.replacesQueued
      ? true
      : chatSendJoinsRun(
          host,
          sendRunId,
          allowActiveRunSend &&
            !awaitingInitialHistory &&
            (Boolean(intent) || (!keepsOfflineOrder && followUpMode !== "interrupt")),
        );
    queued.sendState = pendingSettings ? "waiting-model" : reconnectSafeQueuedSendState(host);
    if (queued.savedRecording) {
      queued = saveRecording(queued, "local");
    } else if (runId) {
      const destination = { sessionId: submittedSessionId ?? undefined, expectedLeafEntryId };
      queued = { ...queued, ...destination, offlineTarget: "captured", sendState: "held" };
      delete queued.sendSubmittedAtMs;
    }
    const recovery = {
      ...clearComposer(
        rawParsedCommand ? "annotations" : keepsReference ? "references" : "none",
        Boolean(replyTarget),
      ),
      previousGoalDraftMode,
    };
    recordHistory();

    queued = chatOutboxOwner(host).stage(host, admission.scope, queued);
    const joinsActiveRun = allowActiveRunSend && !activeRunQueueMode;
    if (
      !inlineEdit &&
      !opts.replacesQueued &&
      !chatOutboxItemWaits(host, admission.scope, queued, joinsActiveRun)
    ) {
      scheduleChatScroll(host, true, true, { source: "manual" });
    }
    const admissionResult = chatOutboxOwner(host).admit(
      host,
      admission,
      queued,
      inlineEdit ? { id: inlineEdit.id, expected: inlineEdit.source } : undefined,
    );
    const admittedDurably = admissionResult === "admitted";
    if (admittedDurably) {
      guard.releaseAttachments();
      if (fromComposer && !rawParsedCommand && !intent && submissionOwnerIsCurrent()) {
        const retained = host.chatAttachments.filter(
          (attachment) =>
            (keepsReference && attachment.workContext) || !guard.canRetireAttachment(attachment),
        );
        if (retained.length !== host.chatAttachments.length) {
          host.chatAttachments = retained;
          host.composerDraftChanged?.();
        }
      }
    }
    if (inlineEdit && admissionResult !== "unverified") {
      retireEditedQueuedMessageSource(host, admittedDurably, queued.attachments, inlineEdit);
    }
    if (
      !admittedDurably &&
      (admissionResult === "unverified" ||
        queued.attachments?.length ||
        inlineEdit?.sourceWasDurable ||
        (opts.replacesQueued
          ? !isIncognitoComposerScope(host, admission.scope)
          : activeQueuedMessageEdit(host)) ||
        pendingSettings ||
        !canSendVolatileQueueItem(host, queued, submittedSessionKey))
    ) {
      if (admissionResult !== "unverified") {
        retireOutboxPayload(queued);
        cancelChatDelivery(host, queued, recovery);
      }
      setChatError(
        host,
        formatChatQueueAdmissionError(admissionResult, Boolean(inlineEdit || opts.replacesQueued)),
      );
      if (admissionResult === "unverified") {
        opts.onOutboxAdmitted?.({ sessionKey: submittedSessionKey, runId: sendRunId });
      }
      return false;
    }
    if (!admittedDurably) {
      queued = chatOutboxOwner(host).keep(
        host,
        admission.scope,
        { ...queued, sessionId: queued.sessionId ?? submittedSessionId ?? undefined },
        true,
      );
    }
    retirePrivateChatFailure(host, admission.scope, supersededFailureRunId, inlineFailures);
    setChatError(host, null);
    if (queued.savedRecording) {
      opts.onOutboxAdmitted?.({ sessionKey: submittedSessionKey, runId: sendRunId });
      return false;
    }
    registerControlUiSendTiming(sendRunId, submitStartedAtMs);
    host.autoRetryRunId =
      (fromComposer || opts.autoRetryEligible) && !rawParsedCommand && !intent
        ? sendRunId
        : undefined;
    opts.onOutboxAdmitted?.({ sessionKey: submittedSessionKey, runId: sendRunId });
    let sendResult: Awaited<ReturnType<typeof withChatSubmitHandoff>>;
    if (runId) {
      branch.set(queued.id, null);
    }
    try {
      sendResult = await withChatSubmitHandoff(
        host,
        queued,
        {
          yieldToInput:
            admittedDurably &&
            Boolean(submissionAction) &&
            (!queued.offlineTarget || !host.connected),
          isCurrent: () => submissionOwnerIsCurrent() && submittedConnectionIsCurrent(),
          allowActiveRunSend,
          pendingSettings,
        },
        (deliveryItem) =>
          deliverChatQueueItem(host, deliveryItem, {
            ...recovery,
            userInitiated: true,
            refreshTarget,
            interrupted: runId ? { runId, branch, revision } : undefined,
            queueModePendingHistory: Boolean(activeRunQueueMode && awaitingInitialHistory),
            ...(allowActiveRunSend && !activeRunQueueMode ? { allowActiveRunSend: true } : {}),
            ...(expectedLeafEntryId !== undefined ? { expectedLeafEntryId } : {}),
            ...(pendingSettings ? { pendingSettings } : {}),
            restoreOnTerminalFailure: Boolean(rawParsedCommand || intent),
            routingSessionKey: submittedSessionKey,
            storageMode: admittedDurably ? "durable" : "memory",
          }),
      );
    } catch (err) {
      const timing = getControlUiSendTiming(sendRunId);
      const isForeground = submissionOwnerIsCurrent() && submittedConnectionIsCurrent();
      const outcome = isForeground ? classifyControlUiErrorOutcome(err) : null;
      if (outcome) {
        timing?.finish(outcome);
      } else {
        timing?.cancel();
      }
      throw err;
    } finally {
      if (runId && branch.get(queued.id) === null) {
        branch.delete(queued.id);
      }
    }
    if (sendResult === "failed" || sendResult === "storage-failed") {
      const timing = getControlUiSendTiming(sendRunId);
      if (submissionOwnerIsCurrent() && submittedConnectionIsCurrent()) {
        timing?.finish("error");
      } else {
        timing?.cancel();
      }
    }
    return sendResult !== "failed" && sendResult !== "storage-failed";
  };
  const accepted = await withChatSubmitGuard(
    host,
    submitKey,
    {
      ...submitGuardOptions,
      isCurrent: submissionIsCurrent,
      action: submissionAction,
    },
    submitMessage,
  );
  return accepted ?? false;
}
