import { shouldForwardModelCommandToServer } from "../../../../src/auto-reply/commands-registry.shared.js";
import {
  captureChatWorkContext,
  formatChatWorkContext,
} from "../../../../src/chat/work-context.js";
import { traceChatOutbox } from "../../api/gateway-chat-decision-trace.ts";
import { normalizeChatFollowUpModeOverride } from "../../app/settings.ts";
import { t } from "../../i18n/index.ts";
import { registerChatGoalsEnglish } from "../../i18n/locales/en-chat-goals.ts";
import { registerMcpEnglish } from "../../i18n/locales/en-mcp.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { canSubmitBeforeChatHistory, parseSlashCommand } from "../../lib/chat/commands.ts";
import { extractCompanionCommandQuestion } from "../../lib/chat/companion-question.ts";
import { resolveCurrentUserIdentity } from "../../lib/chat/current-user-identity.ts";
import { trimHumanMentions } from "../../lib/chat/human-mentions.ts";
import { outboxStorageScope } from "../../lib/chat/outbox-payload-store.runtime.ts";
import { captureChatOutboxAdmission } from "../../lib/chat/outbox-store.ts";
import { captureMcpAppContext } from "../../lib/mcp-app-context.ts";
import { scopedAgentIdForSession, visibleSessionMatches } from "../../lib/sessions/navigation.ts";
import { resolveUiConversationIdentity } from "../../lib/sessions/session-key.ts";
import { showToast } from "../../lib/toast.ts";
import { uploadsEnabled, uploadsDisabledMessage } from "../../lib/uploads.ts";
import { generateUUID } from "../../lib/uuid.ts";
import {
  dispatchChatSlashCommand,
  requireChatSessionAction,
  shouldQueueLocalSlashCommand,
} from "./chat-commands.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import {
  chatGoalCreationObjective,
  currentChatGoalSession,
  replaceExistingChatGoal,
} from "./chat-goals.ts";
import { isInitialChatHistoryUnavailable, setChatError } from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { chatProviderReviewRow } from "./chat-provider-review.ts";
import { enqueueChatMessage } from "./chat-queue.ts";
import {
  captureChatCommandComposerRecovery,
  cancelChatDelivery,
  chatSubmitKey,
  clearSubmittedComposerState,
  type ChatComposerRetention,
  settleChatCommandComposer,
  snapshotChatAttachments,
  submittedCommandScopeIsVisible,
  type PendingComposerSnapshot,
} from "./chat-send-composer.ts";
import type { ChatHost, ChatSendSubmitOptions } from "./chat-send-contract.ts";
import { deliverChatQueueItem } from "./chat-send-delivery.ts";
import { sendDetachedCommandMessage } from "./chat-send-detached-command.ts";
import {
  canSendVolatileQueueItem,
  reconnectSafeQueuedSendState,
  waitForPendingChatSettings,
} from "./chat-send-eligibility.ts";
import { resolveDisplayedLeafEntryId } from "./chat-send-request.ts";
import {
  acceptsChatAmbientContext,
  chatSendAdmissionHoldReason,
  chatSendHoldReason,
  formatChatQueueAdmissionError,
  isChatResetCommand,
  chatOfflineQueueStorageError,
  prependReplyQuote,
  annotationMessageContext,
} from "./chat-send-support.ts";
import { getPendingChatPickerPatch } from "./chat-settings-patches.ts";
import {
  withChatSubmitGuard,
  withChatSubmitHandoff,
  type ChatSubmitGuard,
} from "./chat-submit-guard.ts";
import { attachmentBatchRejection } from "./components/chat-attachment-admission.ts";
import { recordNonTranscriptInputHistory } from "./input-history.ts";
import {
  captureOutboxPayloadOwner,
  outboxPayloadError,
  prepareOutboxPayload,
  retireOutboxPayload,
} from "./outbox-payloads.ts";
import { foldPastedTextAttachments } from "./pasted-text-card.ts";
import { activeQueuedMessageEdit, retireEditedQueuedMessageSource } from "./queued-message-edit.ts";
import {
  handleAbortChat,
  hasAbortableSessionRun,
  hasDirectSessionRun,
  isChatBusy,
  isChatStopCommand,
} from "./run-lifecycle.ts";
import { scheduleChatScroll } from "./scroll.ts";

registerChatGoalsEnglish();
registerMcpEnglish();

async function waitForSubmittedRoute(host: ChatHost, sessionKey: string): Promise<boolean> {
  const pending = getPendingChatPickerPatch(host, sessionKey);
  if (pending && !(await waitForPendingChatSettings(host, sessionKey, pending))) {
    return false;
  }
  return host.sessionKey === sessionKey;
}

export async function handleSendChat(
  host: ChatHost,
  messageOverride?: string,
  opts?: ChatSendSubmitOptions,
  submissionAction?: Event,
) {
  if (host.isRouteSessionPending?.()) {
    return undefined;
  }
  if (
    chatProviderReviewRow(host)?.providerReview &&
    !isChatStopCommand(messageOverride ?? host.chatMessage)
  ) {
    setChatError(host, t("chat.providerReview.pausedBody"));
    return undefined;
  }
  if (
    isInitialChatHistoryUnavailable(host) &&
    (opts?.intent ||
      (!opts?.resumeQueuedMessageEditId &&
        !canSubmitBeforeChatHistory(messageOverride ?? host.chatMessage)))
  ) {
    return undefined;
  }
  if (opts?.intent && chatProviderReviewRow(host)?.sendDisabledReason) {
    return undefined;
  }
  const previousDraft = host.chatMessage;
  const previousMentions = host.chatMentions?.map((mention) => ({ ...mention }));
  const previousReplyTarget = host.chatReplyTarget ? { ...host.chatReplyTarget } : null;
  const previousGoalDraftMode = host.chatGoalDraftMode;
  let intent = opts?.intent;
  const rawMessage = messageOverride ?? host.chatMessage;
  const draftMentions = messageOverride == null ? previousMentions : opts?.mentionsOverride;
  const attachmentsToSend = snapshotChatAttachments(
    messageOverride == null ? host.chatAttachments : (opts?.attachmentsOverride ?? []),
  );
  // Pasted-text cards are composer presentation: submit as if "Show in text field" ran first,
  // so commands, recipients and delivery treat the paste exactly like typed text.
  const draft = foldPastedTextAttachments(rawMessage, attachmentsToSend);
  const submitted = trimHumanMentions(draft.text, draftMentions);
  let userMessage = intent ? draft.text : submitted.text;
  const submittedAtMs = performance.now();
  const createdAt = performance.timeOrigin + submittedAtMs;
  const submittedSessionKey = host.sessionKey;
  const submittedSessionId = host.currentSessionId;
  const submittedConnectionIsCurrent = captureChatConnectionOwner(host, false);
  const submittedOwnerIsCurrent = captureOutboxPayloadOwner(host);
  const scopeIsCurrent = () => submittedOwnerIsCurrent() && host.sessionKey === submittedSessionKey;
  let expectedLeafEntryId = resolveDisplayedLeafEntryId(host);
  const submitGuardOptions = {
    attachments: messageOverride == null ? attachmentsToSend : [],
    scope: resolveUiConversationIdentity(host, submittedSessionKey),
    isCurrent: () => scopeIsCurrent() && submittedConnectionIsCurrent(),
  };
  const clearComposer = (retainAttachments: ChatComposerRetention = "references") =>
    messageOverride == null
      ? clearSubmittedComposerState(
          host,
          previousDraft,
          attachmentsToSend,
          previousMentions,
          previousReplyTarget,
          retainAttachments,
        )
      : {};
  const hasAttachments = draft.attachments.length > 0;
  // Selection comments and pasted text travel as message text and references as work
  // context, so only real files need uploads.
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
  const requestedEditId = opts?.resumeQueuedMessageEditId;
  const inlineEdit = requestedEditId ? activeQueuedMessageEdit(host) : null;
  if (requestedEditId != null && inlineEdit?.id !== requestedEditId) {
    return undefined;
  }
  const isInlineEditSubmission = requestedEditId != null && inlineEdit?.id === requestedEditId;
  const submittedInlineEditRevision = isInlineEditSubmission ? inlineEdit.revision : null;
  // Classify the operator's raw row draft before browser annotation context is
  // prepended. Otherwise annotation text can hide /stop, /compact, or a stop
  // alias from the inline-edit command fence.
  let rawParsedCommand = intent ? null : parseSlashCommand(userMessage);
  if (
    submitted.mentions?.length &&
    (rawParsedCommand || /^\/(?:btw|side)(?::|\s|$)/i.test(userMessage))
  ) {
    setChatError(host, t("chat.mentions.unsupported"));
    return undefined;
  }
  if (isInlineEditSubmission && (rawParsedCommand || isChatStopCommand(userMessage))) {
    setChatError(
      host,
      "Queued-row edits cannot run commands or stop aliases. Cancel this edit and send the command from the composer.",
    );
    return undefined;
  }

  const goalObjective = opts?.widgetPrompt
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
        if (messageOverride == null) {
          clearComposer("all");
          recordNonTranscriptInputHistory(host, userMessage);
        }
      }
      return replaced;
    }
  }

  // Commands own the raw composer text. Annotation context is model input and must not
  // turn a recognized command into an ordinary message.
  const message =
    rawParsedCommand || intent
      ? userMessage
      : [...draft.attachments.map(annotationMessageContext), userMessage]
          .filter(Boolean)
          .join("\n\n");
  // Slash commands may use ordinary files, but annotations belong to the next model prompt.
  // Selection comments are already message text and never upload as files.
  const deliveredAttachments = draft.attachments.filter(
    (item) =>
      !item.selectionAnnotation &&
      !item.workContext &&
      !(rawParsedCommand && item.browserAnnotation),
  );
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
    // Widget-prompt input is conversational text: skip the local stop-alias abort.
    const stopAliasCommand = !opts?.widgetPrompt && isChatStopCommand(userMessage);
    if (stopAliasCommand && (userMessage.startsWith("/") || hasAbortableSessionRun(host))) {
      if (host.connected && !requireChatSessionAction(host, "abort")) {
        return undefined;
      }
      host.chatRunError = null;
      if (messageOverride == null) {
        recordNonTranscriptInputHistory(host, userMessage);
      }
      await handleAbortChat(host, { scope: "session" });
      return undefined;
    }

    const parsed = rawParsedCommand;
    if (/^\/(?:btw|side)(?::|\s|$)/i.test(userMessage)) {
      host.chatRunError = null;
      const question = extractCompanionCommandQuestion(userMessage);
      const submitKey = chatSubmitKey(host, "local", message, []);
      await withChatSubmitGuard(host, submitKey, submitGuardOptions, async () => {
        if (messageOverride == null) {
          recordNonTranscriptInputHistory(host, userMessage);
          clearComposer("all");
        }
        await host.openSessionCompanion?.(question);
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
          } catch {
            // Presentation failures retain the established remote command path.
          }
          if (!handled) {
            return "not-handled" as const;
          }
          // The awaited action may outlive its submitted session; never mutate a newly selected one.
          if (host.sessionKey !== submittedSessionKey) {
            return "handled" as const;
          }
          host.chatRunError = null;
          if (messageOverride == null) {
            clearComposer();
            recordNonTranscriptInputHistory(host, message);
          }
          return "handled" as const;
        },
      );
      // An in-flight identical submit is already deciding whether to handle or fall through.
      if (presentationResult !== "not-handled") {
        return undefined;
      }
    }
    const forwardModel =
      parsed?.command.key === "model" && shouldForwardModelCommandToServer(parsed.args);
    if (
      (!parsed?.command.executeLocal || forwardModel) &&
      chatProviderReviewRow(host)?.sendDisabledReason
    ) {
      return undefined;
    }
    host.chatRunError = null;
    // Approval controls also precede the first snapshot that hydrates the local run.
    if (
      parsed?.command.key === "approve" &&
      (isChatBusy(host) || isInitialChatHistoryUnavailable(host))
    ) {
      const submitKey = chatSubmitKey(host, "detached", message, attachmentsToSend);
      await withChatSubmitGuard(host, submitKey, submitGuardOptions, async () => {
        if (!(await waitForSubmittedRoute(host, submittedSessionKey))) {
          return;
        }
        if (rejectOversizedAttachments()) {
          return;
        }
        const cleared = clearComposer("annotations");
        if (messageOverride == null) {
          recordNonTranscriptInputHistory(host, userMessage);
        }
        const recoveryScope = resolveUiConversationIdentity(host, submittedSessionKey);
        scheduleChatScroll(host, true, false, { source: "manual" });
        await sendDetachedCommandMessage(host, message, {
          attachments: deliveredAttachments.length ? deliveredAttachments : undefined,
          recovery: captureChatCommandComposerRecovery(host, recoveryScope, cleared),
        });
      });
      return undefined;
    }

    if (parsed?.command.executeLocal && !forwardModel) {
      if (shouldQueueLocalSlashCommand(parsed.command.key)) {
        if (chatSendHoldReason(host, submittedSessionKey)) {
          return undefined;
        }
        const submitKey = chatSubmitKey(host, "local", message, attachmentsToSend);
        await withChatSubmitGuard(host, submitKey, submitGuardOptions, async () => {
          const admission = captureChatOutboxAdmission(host, host.sessionKey);
          if (messageOverride == null) {
            recordNonTranscriptInputHistory(host, userMessage);
            clearComposer("all");
          }
          const queued = enqueueChatMessage(
            host,
            message,
            isChatResetCommand(message),
            {
              args: parsed.args,
              name: parsed.command.key,
            },
            resolveCurrentUserIdentity(host.hello, host.client?.instanceId, host.selfUser) ??
              undefined,
          );
          if (!queued) {
            return;
          }
          queued.sendState = reconnectSafeQueuedSendState(host);
          if (chatOutboxOwner(host).admit(host, admission, queued) !== "admitted") {
            chatOutboxOwner(host).remove(host, queued.id);
            if (messageOverride == null) {
              host.chatMessage = previousDraft;
              host.chatMentions = previousMentions ?? [];
              host.chatReplyTarget = previousReplyTarget;
              host.chatAttachments = attachmentsToSend;
              host.composerDraftChanged?.();
            }
            setChatError(host, chatOfflineQueueStorageError());
            return;
          }
          // Submission resumes follow; delayed command results respect later reader input.
          scheduleChatScroll(host, true, false, { source: "manual" });
          await deliverChatQueueItem(host, queued, { routingSessionKey: host.sessionKey });
        });
        return undefined;
      }
      const isRunCommand = parsed.command.key === "steer" || parsed.command.key === "redirect";
      const waitsForPicker = parsed.command.key === "redirect";
      const forksConversation = parsed.command.key === "fork";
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
        let recoveryComposer: PendingComposerSnapshot | undefined;
        const recoveryScope = isRunCommand
          ? submitGuardOptions.scope
          : resolveUiConversationIdentity(host, submittedSessionKey);
        if (messageOverride == null) {
          recordNonTranscriptInputHistory(host, userMessage);
          if (parsed.command.key !== "export-session") {
            recoveryComposer = clearComposer(
              forksConversation ? "all" : isRunCommand ? "annotations" : "references",
            );
          }
        }
        const recovery = captureChatCommandComposerRecovery(host, recoveryScope, recoveryComposer);
        if (parsed.command.key === "steer" || parsed.command.key === "redirect") {
          scheduleChatScroll(host, true, false, { source: "manual" });
        }
        const dispatchResult = await dispatchChatSlashCommand(
          host,
          parsed.command.key,
          parsed.args,
          isRunCommand ? deliveredAttachments : undefined,
        );
        if (
          parsed.command.key === "export-session" &&
          dispatchResult === "completed" &&
          messageOverride == null &&
          submittedCommandScopeIsVisible(host, recovery)
        ) {
          clearComposer("all");
        }
        if (dispatchResult === "failed" || dispatchResult === "cancelled") {
          settleChatCommandComposer(host, recovery, false, recovery.composer?.previousAttachments);
        } else if (dispatchResult === "completed") {
          settleChatCommandComposer(host, recovery, true, recovery.composer?.previousAttachments);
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

  const { replyTargetOverride = previousReplyTarget } = opts ?? {};
  const replyTarget = isInlineEditSubmission ? null : replyTargetOverride;
  // Persisted ids use replyToId; synthetic replies fall back to a quote.
  const replyToId = isInlineEditSubmission
    ? inlineEdit.replyToId
    : replyTarget?.sourceMessageId?.trim() || undefined;
  const quotedMessage =
    replyTarget && !replyToId && !intent ? prependReplyQuote(message, replyTarget) : message;
  const acceptsAmbientContext = acceptsChatAmbientContext(userMessage, quotedMessage, intent);
  const attachedContext = draft.attachments.find((item) => item.workContext)?.workContext;
  const context = acceptsAmbientContext
    ? isInlineEditSubmission
      ? inlineEdit.source.workContext
      : attachedContext
        ? { ...host.getWorkContext?.(), ...attachedContext }
        : host.getWorkContext?.()
    : undefined;
  const workContext = context ? captureChatWorkContext(context) : undefined;
  // An attached plugin reference stays for the next message unless this one carries it.
  const keepsReference = !(workContext && attachedContext);
  const appContext = acceptsAmbientContext
    ? isInlineEditSubmission
      ? inlineEdit.source.appContext
      : captureMcpAppContext(host.client, submittedSessionKey, submitGuardOptions.scope.agentId)
    : undefined;
  // Annotation and fallback-reply prefixes shift mentions; structured work context never does.
  const mentionOffset = quotedMessage.length - userMessage.length;
  const effectiveMentions = submitted.mentions?.map((mention) => ({
    profileId: mention.profileId,
    access: mention.access,
    start: mention.start + mentionOffset,
    end: mention.end + mentionOffset,
  }));

  // A row edit and a composer send may intentionally carry the same payload.
  // Keep their guards independent so submitting one cannot suppress the other.
  const submitKey = chatSubmitKey(
    host,
    requestedEditId ? "queued-edit" : intent ? "goal" : "message",
    workContext ? `${quotedMessage}\n\n${formatChatWorkContext(workContext)}` : quotedMessage,
    attachmentsToSend,
    effectiveMentions,
  );
  const connectionBound = Boolean(rawParsedCommand || intent || isInlineEditSubmission);
  const submissionIsCurrent = () =>
    scopeIsCurrent() && (!connectionBound || submittedConnectionIsCurrent());
  let accepted = false;
  const submitMessage = async (guard: ChatSubmitGuard) => {
    if (host.chatLoading && (intent || rawParsedCommand || isInlineEditSubmission)) {
      // Commands and row edits retain their draft until history resolves.
      if (!(await loadChatHistory(host, { startup: isInitialChatHistoryUnavailable(host) }))) {
        return;
      }
      expectedLeafEntryId = resolveDisplayedLeafEntryId(host);
    }
    if (host.sessionKey !== submittedSessionKey) {
      return;
    }
    const submittedAgentId = scopedAgentIdForSession(host, submittedSessionKey);
    const submissionOwnerIsCurrent = () =>
      submissionIsCurrent() && visibleSessionMatches(host, submittedSessionKey, submittedAgentId);
    if (!visibleSessionMatches(host, submittedSessionKey, submittedAgentId)) {
      setChatError(host, t("mcpServers.sessionUnavailable"));
      return;
    }
    if (intent && (isChatBusy(host) || hasDirectSessionRun(host))) {
      setChatError(host, t("chat.goals.busy"));
      return;
    }
    // History may settle after the operator cancels or changes the row edit.
    const resumedEditCandidate = activeQueuedMessageEdit(host);
    if (
      isInlineEditSubmission &&
      (resumedEditCandidate !== inlineEdit ||
        resumedEditCandidate.revision !== submittedInlineEditRevision)
    ) {
      return;
    }
    const admissionHoldReason = () =>
      intent || rawParsedCommand || isInlineEditSubmission
        ? chatSendHoldReason(host, submittedSessionKey, false, submittedAgentId)
        : chatSendAdmissionHoldReason(host, submittedSessionKey, submittedAgentId);
    if (admissionHoldReason()) {
      return;
    }
    let pendingSettings = getPendingChatPickerPatch(host, submittedSessionKey);
    const awaitingInitialHistory = isInitialChatHistoryUnavailable(host);
    const applyRunPolicy = hasDirectSessionRun(host) || awaitingInitialHistory;
    // The edited row hands its place to the replacement and is retired by the same
    // store write, so a rejected write leaves the original queued and editable.
    const resumedEdit =
      requestedEditId && resumedEditCandidate?.id === requestedEditId ? resumedEditCandidate : null;
    // Editing preserves the row's delivery choice; current composer defaults must
    // not turn an explicitly queued message into a steer or interrupt.
    const followUpMode = host.hasPendingInitialTurn?.(submittedSessionKey)
      ? "queue"
      : resumedEdit
        ? (resumedEdit.source.queueMode ?? "queue")
        : (opts?.followUpMode ??
          host.chatFollowUpMode ??
          normalizeChatFollowUpModeOverride(host.settings?.chatFollowUpMode));
    const allowActiveRunSend = !intent && applyRunPolicy && followUpMode !== "queue";
    const activeRunQueueMode = allowActiveRunSend ? followUpMode : undefined;
    const sendState = pendingSettings ? "waiting-model" : reconnectSafeQueuedSendState(host);
    const queuedText = trimHumanMentions(quotedMessage, effectiveMentions);
    if (!queuedText.text && !deliveredAttachments.length) {
      return;
    }
    const admission = captureChatOutboxAdmission(host, host.sessionKey);
    const sender = resolveCurrentUserIdentity(host.hello, host.client?.instanceId, host.selfUser);
    const sendRunId = generateUUID();
    let queued: ChatQueueItem = {
      storageScope: outboxStorageScope(host),
      id: generateUUID(),
      text: intent ? quotedMessage : queuedText.text,
      ...(queuedText.mentions ? { mentions: queuedText.mentions } : {}),
      ...(workContext ? { workContext } : {}),
      ...(appContext ? { appContext } : {}),
      createdAt,
      ...(opts?.widgetPrompt ? { widgetPrompt: true } : {}),
      orderKey: resumedEdit?.orderKey ?? (deliveredAttachments.length ? createdAt : undefined),
      attachments: deliveredAttachments.length ? deliveredAttachments : undefined,
      refreshSessions: Boolean(intent) || isChatResetCommand(message),
      sendAttempts: 0,
      sendRunId,
      sendState,
      ...(activeRunQueueMode ? { queueMode: activeRunQueueMode } : {}),
      ...(intent
        ? { intent, ...(host.currentSessionId ? { sessionId: host.currentSessionId } : {}) }
        : {}),
      ...(intent && expectedLeafEntryId !== undefined ? { expectedLeafEntryId } : {}),
      sendSubmittedAtMs: submittedAtMs,
      ...admission.scope,
      ...(sender ? { sender } : {}),
      ...(replyToId ? { replyToId } : {}),
    };
    queued.asyncQuestionItemId =
      resumedEdit?.source.asyncQuestionItemId ?? opts?.asyncQuestionItemId;
    if (queued.attachments?.length) {
      const payload = await prepareOutboxPayload(host, queued);
      const currentEdit = activeQueuedMessageEdit(host);
      const stillOwnsSubmission =
        submissionOwnerIsCurrent() &&
        (!isInlineEditSubmission ||
          (currentEdit === inlineEdit && currentEdit.revision === submittedInlineEditRevision));
      if (!stillOwnsSubmission) {
        if (payload.status === "ready") {
          retireOutboxPayload(payload.update);
        }
        return;
      }
      if (payload.status === "failed") {
        setChatError(host, outboxPayloadError(payload.reason));
        return;
      }
      queued = { ...queued, ...payload.update };
      const hold = admissionHoldReason();
      if (hold || (intent && (isChatBusy(host) || hasDirectSessionRun(host)))) {
        retireOutboxPayload(queued);
        if (!hold) {
          setChatError(host, t("chat.goals.busy"));
        }
        return;
      }
      // Retain the picker captured before storage; delivery follows the latest picker tail.
      pendingSettings ??= getPendingChatPickerPatch(host, submittedSessionKey);
      queued.sendState = pendingSettings ? "waiting-model" : reconnectSafeQueuedSendState(host);
    }
    const cleared = clearComposer(
      rawParsedCommand ? "annotations" : keepsReference ? "references" : "none",
    );
    if (messageOverride == null) {
      recordNonTranscriptInputHistory(host, userMessage);
    }

    queued = chatOutboxOwner(host).keep(host, admission.scope, queued);
    if (!resumedEdit) {
      scheduleChatScroll(host, true, true, { source: "manual" });
    }
    const admissionResult = chatOutboxOwner(host).admit(
      host,
      admission,
      queued,
      resumedEdit
        ? {
            id: resumedEdit.id,
            expected: resumedEdit.source,
          }
        : undefined,
    );
    const admittedDurably = admissionResult === "admitted";
    traceChatOutbox("admit", {
      id: queued.id,
      runId: sendRunId,
      state: queued.sendState,
      admissionResult,
      busy: isChatBusy(host),
      directRun: hasDirectSessionRun(host),
      historyUnavailable: awaitingInitialHistory,
      pendingSettings: Boolean(pendingSettings),
      activeRunMode: activeRunQueueMode,
      connected: host.connected,
    });
    if (admittedDurably) {
      guard.releaseAttachments();
      if (messageOverride == null && !rawParsedCommand && !intent && submissionOwnerIsCurrent()) {
        // Pending admissions retain their files until their own composer snapshot can settle.
        const attachments = host.chatAttachments.filter(
          (attachment) =>
            (keepsReference && attachment.workContext) || !guard.canRetireAttachment(attachment),
        );
        if (attachments.length !== host.chatAttachments.length) {
          host.chatAttachments = attachments;
          host.composerDraftChanged?.();
        }
      }
    }
    if (resumedEdit) {
      retireEditedQueuedMessageSource(host, admittedDurably, queued.attachments, resumedEdit);
    }
    const canSendFromMemory =
      !admittedDurably &&
      !queued.attachments?.length &&
      (!resumedEdit || !resumedEdit.sourceWasDurable) &&
      // A still-open edit means its stored source outlived the rejected write;
      // sending the replacement from memory would strand the original as a duplicate.
      !activeQueuedMessageEdit(host) &&
      !pendingSettings &&
      canSendVolatileQueueItem(host, queued, submittedSessionKey);
    if (!admittedDurably && !canSendFromMemory) {
      retireOutboxPayload(queued);
      cancelChatDelivery(host, queued, {
        ...cleared,
        previousGoalDraftMode,
      });
      setChatError(host, formatChatQueueAdmissionError(admissionResult, Boolean(resumedEdit)));
      return;
    }
    setChatError(host, null);
    opts?.onOutboxAdmitted?.({ sessionKey: submittedSessionKey, runId: sendRunId });
    const sendResult = await withChatSubmitHandoff(
      host,
      queued,
      {
        yieldToInput: admittedDurably && Boolean(submissionAction),
        isCurrent: () => submissionOwnerIsCurrent() && submittedConnectionIsCurrent(),
        allowActiveRunSend,
        pendingSettings,
      },
      (deliveryItem) =>
        deliverChatQueueItem(host, deliveryItem, {
          ...cleared,
          previousGoalDraftMode,
          ...(!intent &&
          !rawParsedCommand &&
          !isInlineEditSubmission &&
          !message.trimStart().startsWith("/") &&
          !message.trimStart().startsWith("!") &&
          (followUpMode === "queue" ||
            followUpMode === "steer" ||
            followUpMode === "interrupt" ||
            followUpMode === undefined)
            ? { earlyFollowUpMode: followUpMode ?? "queue" }
            : {}),
          queueModePendingHistory: Boolean(activeRunQueueMode && awaitingInitialHistory),
          // An explicit mode travels on the row and may be cleared by idle history.
          ...(allowActiveRunSend && !activeRunQueueMode ? { allowActiveRunSend: true } : {}),
          ...(expectedLeafEntryId !== undefined ? { expectedLeafEntryId } : {}),
          ...(pendingSettings ? { pendingSettings } : {}),
          restoreOnTerminalFailure: Boolean(rawParsedCommand || intent),
          routingSessionKey: submittedSessionKey,
          storageMode: canSendFromMemory ? "memory" : "durable",
        }),
    );
    traceChatOutbox("submit-result", { id: queued.id, result: sendResult });
    accepted = sendResult !== "failed";
  };
  await withChatSubmitGuard(
    host,
    submitKey,
    {
      ...submitGuardOptions,
      isCurrent: submissionIsCurrent,
      action: submissionAction,
    },
    submitMessage,
  );
  return accepted;
}
