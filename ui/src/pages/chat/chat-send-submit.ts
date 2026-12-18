import { shouldForwardModelCommandToServer } from "../../../../src/auto-reply/commands-registry.shared.js";
import {
  captureChatWorkContext,
  formatChatWorkContext,
} from "../../../../src/chat/work-context.js";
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
import { listen } from "../../lib/reactive/listener.ts";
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
import { readChatFailureEvidence, retirePrivateChatFailure } from "./chat-failure-evidence.ts";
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
  retainsAttachment,
  type ChatComposerRetention,
  settleChatCommandComposer,
  snapshotChatAttachments,
  submittedCommandScopeIsVisible,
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
import { draftMetadata } from "./composer-draft-storage.ts";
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
  chatFailureRunId,
  handleAbortChat,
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

function executesLocalCommand(parsed: ReturnType<typeof parseSlashCommand>) {
  return (
    parsed?.command.executeLocal &&
    !(parsed.command.key === "model" && shouldForwardModelCommandToServer(parsed.args))
  );
}

type RecoveredSubmission = {
  isCurrent: () => boolean;
  release: () => void;
};

export async function handleSendChat(
  host: ChatHost,
  messageOverride?: string,
  opts: ChatSendSubmitOptions = {},
  submissionAction?: Event,
): Promise<boolean | undefined> {
  const result = await submitChatDraft(host, messageOverride, opts, submissionAction);
  if (typeof result !== "object") {
    return result;
  }
  try {
    const submitted = await submitChatDraft(host, messageOverride, opts, submissionAction, result);
    return typeof submitted === "boolean" ? submitted : undefined;
  } finally {
    result.release();
  }
}

async function submitChatDraft(
  host: ChatHost,
  messageOverride: string | undefined,
  opts: ChatSendSubmitOptions,
  submissionAction: Event | undefined,
  recoveredSubmission?: RecoveredSubmission,
): Promise<boolean | RecoveredSubmission | undefined> {
  if (host.isRouteSessionPending?.() || (recoveredSubmission && !recoveredSubmission.isCurrent())) {
    return undefined;
  }
  const previousDraft = host.chatMessage;
  const rawMessage = messageOverride ?? previousDraft;
  const review = chatProviderReviewRow(host);
  if (review?.providerReview && !isChatStopCommand(rawMessage)) {
    setChatError(host, t("chat.providerReview.pausedBody"));
    return undefined;
  }
  let { intent } = opts;
  const { resumeQueuedMessageEditId: requestedEditId, widgetPrompt, recoveryRunId } = opts;
  if (
    isInitialChatHistoryUnavailable(host) &&
    (intent || (!requestedEditId && !canSubmitBeforeChatHistory(rawMessage)))
  ) {
    return undefined;
  }
  if (intent && review?.sendDisabledReason) {
    return undefined;
  }
  const fromComposer = messageOverride == null;
  const inputAttachments = () =>
    fromComposer ? host.chatAttachments : (opts.attachmentsOverride ?? []);
  const stop = async (command: string) => {
    if (host.connected && !requireChatSessionAction(host, "abort")) {
      return;
    }
    host.chatRunError = null;
    if (fromComposer) {
      recordNonTranscriptInputHistory(host, command);
    }
    await handleAbortChat(host, { scope: "session", preserveDraft: !fromComposer });
  };
  if (
    !intent &&
    !widgetPrompt &&
    !requestedEditId &&
    isChatStopCommand(rawMessage) &&
    isChatStopCommand(foldPastedTextAttachments(rawMessage, inputAttachments()).text)
  ) {
    await stop(rawMessage);
    return undefined;
  }
  const readDisplayedMetadata = () =>
    draftMetadata(host.chatMentions, host.chatGoalDraftMode, host.chatReplyTarget);
  const displayedMetadata = fromComposer && readDisplayedMetadata();
  const afterAttachmentRecovery = (
    policy?: "known" | "live",
    retention: ChatComposerRetention = "none",
  ) => {
    const recovery =
      fromComposer &&
      host.waitForSubmissionAttachments?.(
        policy,
        (attachment) => !retainsAttachment(retention, attachment),
      );
    if (!recovery) {
      return undefined;
    }
    if (recoveredSubmission) {
      return recovery.then(() => undefined);
    }
    const request = chatOutboxOwner(host).admissions.beginRequest(
      host,
      submitGuardOptions.scope,
      generateUUID(),
    );
    const cancelled = Promise.withResolvers<false>();
    const unlisten = listen(request.signal, "abort", () => cancelled.resolve(false), {
      once: true,
    });
    const isCurrent = () => !request.signal.aborted && submitGuardOptions.isCurrent();
    const release = () => {
      unlisten();
      request.release();
    };
    return Promise.race([recovery, cancelled.promise]).then(
      (ready) => {
        if (
          ready &&
          isCurrent() &&
          host.currentSessionId === submittedSessionId &&
          host.chatMessage === previousDraft &&
          readDisplayedMetadata() === displayedMetadata
        ) {
          return { isCurrent, release };
        }
        release();
        return undefined;
      },
      (error: unknown) => {
        release();
        throw error;
      },
    );
  };
  const previousMentions = host.chatMentions?.map((mention) => ({ ...mention }));
  const previousReplyTarget = host.chatReplyTarget ? { ...host.chatReplyTarget } : null;
  const previousGoalDraftMode = host.chatGoalDraftMode;
  const draftMentions = fromComposer ? previousMentions : opts.mentionsOverride;
  const attachmentsToSend = snapshotChatAttachments(inputAttachments());
  const draft = foldPastedTextAttachments(rawMessage, attachmentsToSend);
  const submitted = trimHumanMentions(draft.text, draftMentions);
  let userMessage = intent ? draft.text : submitted.text;
  const submittedAtMs = performance.now();
  const createdAt = performance.timeOrigin + submittedAtMs;
  const submittedSessionKey = host.sessionKey;
  const submittedSessionId = host.currentSessionId;
  const inlineFailures = readChatFailureEvidence(host, submittedSessionKey)?.pending;
  const supersededFailureRunId = recoveryRunId ?? chatFailureRunId(host.chatRunError, review);
  const submittedConnectionIsCurrent = captureChatConnectionOwner(host, false);
  const submittedOwnerIsCurrent = captureOutboxPayloadOwner(host);
  const scopeIsCurrent = () => submittedOwnerIsCurrent() && host.sessionKey === submittedSessionKey;
  let expectedLeafEntryId = resolveDisplayedLeafEntryId(host);
  const submitGuardOptions = {
    attachments: fromComposer ? attachmentsToSend : [],
    scope: resolveUiConversationIdentity(host, submittedSessionKey),
    isCurrent: () =>
      (recoveredSubmission?.isCurrent() ?? true) &&
      scopeIsCurrent() &&
      submittedConnectionIsCurrent(),
  };
  const recordHistory = () => {
    if (fromComposer) {
      recordNonTranscriptInputHistory(host, userMessage);
    }
  };
  const clearComposer = (retainAttachments: ChatComposerRetention = "references") =>
    fromComposer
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
  const inlineEdit = requestedEditId ? activeQueuedMessageEdit(host) : null;
  if (requestedEditId != null && inlineEdit?.id !== requestedEditId) {
    return undefined;
  }
  const editRevision = inlineEdit?.revision;
  const editIsCurrent = () =>
    !inlineEdit ||
    (activeQueuedMessageEdit(host) === inlineEdit && inlineEdit.revision === editRevision);
  let rawParsedCommand = intent ? null : parseSlashCommand(userMessage);
  if (submitted.mentions?.length && rawParsedCommand) {
    setChatError(host, t("chat.mentions.unsupported"));
    return undefined;
  }
  if (inlineEdit && (rawParsedCommand || isChatStopCommand(userMessage))) {
    setChatError(
      host,
      "Queued-row edits cannot run commands. Cancel this edit and send the command from the composer.",
    );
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
    const recovered = afterAttachmentRecovery();
    if (recovered) {
      return recovered;
    }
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

  if (!intent) {
    if (!widgetPrompt && isChatStopCommand(userMessage)) {
      await stop(userMessage);
      return undefined;
    }

    const parsed = rawParsedCommand;
    if (parsed?.command.key === "btw") {
      const retention = "all";
      const recovered = afterAttachmentRecovery("known", retention);
      if (recovered) {
        return recovered;
      }
      host.chatRunError = null;
      const question = extractCompanionCommandQuestion(userMessage);
      const submitKey = chatSubmitKey(host, "local", message, []);
      await withChatSubmitGuard(host, submitKey, submitGuardOptions, async () => {
        recordHistory();
        clearComposer(retention);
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
    const localCommand = parsed && executesLocalCommand(parsed);
    if (!localCommand && chatProviderReviewRow(host)?.sendDisabledReason) {
      return undefined;
    }
    host.chatRunError = null;
    if (
      parsed?.command.key === "approve" &&
      (isChatBusy(host) || isInitialChatHistoryUnavailable(host))
    ) {
      const retention = "annotations";
      const recovered = afterAttachmentRecovery("live", retention);
      if (recovered) {
        return recovered;
      }
      const submitKey = chatSubmitKey(host, "detached", message, attachmentsToSend);
      await withChatSubmitGuard(host, submitKey, submitGuardOptions, async () => {
        if (
          !(await waitForSubmittedRoute(host, submittedSessionKey)) ||
          rejectOversizedAttachments()
        ) {
          return;
        }
        const cleared = clearComposer(retention);
        recordHistory();
        const recoveryScope = resolveUiConversationIdentity(host, submittedSessionKey);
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
          clearComposer("all");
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
          if (chatOutboxOwner(host).admit(host, admission, queued) !== "admitted") {
            chatOutboxOwner(host).remove(host, queued.id);
            if (fromComposer) {
              host.chatMessage = previousDraft;
              host.chatMentions = previousMentions ?? [];
              host.chatReplyTarget = previousReplyTarget;
              host.chatAttachments = attachmentsToSend;
              host.composerDraftChanged?.();
            }
            setChatError(host, chatOfflineQueueStorageError());
            return;
          }
          retirePrivateChatFailure(host, admission.scope, supersededFailureRunId, inlineFailures);
          scheduleChatScroll(host, true, false, { source: "manual" });
          await deliverChatQueueItem(host, queued, { routingSessionKey: host.sessionKey });
        });
        return undefined;
      }
      const waitsForPicker = key === "redirect";
      const isRunCommand = waitsForPicker || key === "steer";
      const forksConversation = key === "fork";
      const exportsSession = key === "export-session";
      if (isRunCommand || forksConversation) {
        const recovered = afterAttachmentRecovery(forksConversation ? "known" : undefined);
        if (recovered) {
          return recovered;
        }
      }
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
        const recoveryScope = isRunCommand
          ? submitGuardOptions.scope
          : resolveUiConversationIdentity(host, submittedSessionKey);
        recordHistory();
        const recoveryComposer = exportsSession
          ? undefined
          : clearComposer(forksConversation ? "all" : isRunCommand ? "annotations" : "references");
        const recovery = captureChatCommandComposerRecovery(host, recoveryScope, recoveryComposer);
        if (isRunCommand) {
          scheduleChatScroll(host, true, false, { source: "manual" });
        }
        const dispatchResult = await dispatchChatSlashCommand(
          host,
          key,
          parsed.args,
          isRunCommand ? deliveredAttachments : undefined,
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

  const recovered = afterAttachmentRecovery(!intent ? "live" : undefined);
  if (recovered) {
    return recovered;
  }
  if ((!message && !hasAttachments) || rejectOversizedAttachments()) {
    return undefined;
  }

  const { replyTargetOverride = previousReplyTarget } = opts;
  const replyTarget = inlineEdit || recoveryRunId ? null : replyTargetOverride;
  const replyToId = inlineEdit
    ? inlineEdit.replyToId
    : replyTarget?.sourceMessageId?.trim() || undefined;
  const quotedMessage =
    replyTarget && !replyToId && !intent ? prependReplyQuote(message, replyTarget) : message;
  const acceptsAmbientContext = !recoveryRunId && acceptsChatAmbientContext(userMessage, intent);
  const attachedContext = draft.attachments.find((item) => item.workContext)?.workContext;
  const context = acceptsAmbientContext
    ? inlineEdit
      ? inlineEdit.source.workContext
      : attachedContext
        ? { ...host.getWorkContext?.(), ...attachedContext }
        : host.getWorkContext?.()
    : undefined;
  const workContext = context ? captureChatWorkContext(context) : undefined;
  const keepsReference = !(workContext && attachedContext);
  const appContext = acceptsAmbientContext
    ? inlineEdit
      ? inlineEdit.source.appContext
      : captureMcpAppContext(host.client, submittedSessionKey, submitGuardOptions.scope.agentId)
    : undefined;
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
  );
  const submissionIsCurrent = () =>
    (recoveredSubmission?.isCurrent() ?? true) &&
    scopeIsCurrent() &&
    (!connectionBound || submittedConnectionIsCurrent());
  const submitMessage = async (guard: ChatSubmitGuard) => {
    if (host.chatLoading && connectionBound) {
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
    const goalIsBusy = () => intent && (isChatBusy(host) || hasDirectSessionRun(host));
    if (goalIsBusy()) {
      setChatError(host, t("chat.goals.busy"));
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
    const applyRunPolicy = hasDirectSessionRun(host) || awaitingInitialHistory;
    const followUpMode = host.hasPendingInitialTurn?.(submittedSessionKey)
      ? "queue"
      : inlineEdit
        ? (inlineEdit.source.queueMode ?? "queue")
        : (opts.followUpMode ??
          host.chatFollowUpMode ??
          normalizeChatFollowUpModeOverride(host.settings?.chatFollowUpMode));
    const allowActiveRunSend = !intent && applyRunPolicy && followUpMode !== "queue";
    const activeRunQueueMode = allowActiveRunSend ? followUpMode : undefined;
    const queuedText = trimHumanMentions(quotedMessage, effectiveMentions);
    if (!queuedText.text && !attachments) {
      return false;
    }
    const admission = captureChatOutboxAdmission(host, host.sessionKey, undefined, inlineFailures);
    const sender = resolveCurrentUserIdentity(host.hello, host.client?.instanceId, host.selfUser);
    const sendRunId = recoveryRunId ? `retry:${recoveryRunId}` : generateUUID();
    let queued: ChatQueueItem = {
      storageScope: outboxStorageScope(host),
      id: generateUUID(),
      text: intent ? quotedMessage : queuedText.text,
      ...(queuedText.mentions ? { mentions: queuedText.mentions } : {}),
      ...(workContext ? { workContext } : {}),
      ...(appContext ? { appContext } : {}),
      createdAt,
      ...(widgetPrompt ? { widgetPrompt } : {}),
      orderKey: inlineEdit?.orderKey ?? (attachments ? createdAt : undefined),
      attachments,
      refreshSessions: Boolean(intent) || isChatResetCommand(message),
      sendAttempts: 0,
      sendRunId,
      ...(supersededFailureRunId ? { supersededFailureRunId } : {}),
      ...(activeRunQueueMode ? { queueMode: activeRunQueueMode } : {}),
      ...(intent
        ? { intent, ...(host.currentSessionId ? { sessionId: host.currentSessionId } : {}) }
        : {}),
      ...(intent && expectedLeafEntryId !== undefined ? { expectedLeafEntryId } : {}),
      sendSubmittedAtMs: submittedAtMs,
      ...admission.scope,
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
        setChatError(host, outboxPayloadError(payload.reason));
        return false;
      }
      queued = { ...queued, ...payload.update };
      const hold = admissionHoldReason();
      if (hold || goalIsBusy()) {
        retireOutboxPayload(queued);
        if (!hold) {
          setChatError(host, t("chat.goals.busy"));
        }
        return false;
      }
      pendingSettings ??= getPendingChatPickerPatch(host, submittedSessionKey);
    }
    queued.sendState = pendingSettings ? "waiting-model" : reconnectSafeQueuedSendState(host);
    const recovery = {
      ...clearComposer(rawParsedCommand ? "annotations" : keepsReference ? "references" : "none"),
      previousGoalDraftMode,
    };
    recordHistory();

    queued = chatOutboxOwner(host).keep(host, admission.scope, queued);
    if (!inlineEdit) {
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
    if (inlineEdit) {
      retireEditedQueuedMessageSource(host, admittedDurably, queued.attachments, inlineEdit);
    }
    if (
      !admittedDurably &&
      (queued.attachments?.length ||
        inlineEdit?.sourceWasDurable ||
        activeQueuedMessageEdit(host) ||
        pendingSettings ||
        !canSendVolatileQueueItem(host, queued, submittedSessionKey))
    ) {
      retireOutboxPayload(queued);
      cancelChatDelivery(host, queued, recovery);
      setChatError(host, formatChatQueueAdmissionError(admissionResult, Boolean(inlineEdit)));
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
    opts.onOutboxAdmitted?.({ sessionKey: submittedSessionKey, runId: sendRunId });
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
          ...recovery,
          queueModePendingHistory: Boolean(activeRunQueueMode && awaitingInitialHistory),
          ...(allowActiveRunSend && !activeRunQueueMode ? { allowActiveRunSend: true } : {}),
          ...(expectedLeafEntryId !== undefined ? { expectedLeafEntryId } : {}),
          ...(pendingSettings ? { pendingSettings } : {}),
          restoreOnTerminalFailure: Boolean(rawParsedCommand || intent),
          routingSessionKey: submittedSessionKey,
          storageMode: admittedDurably ? "durable" : "memory",
        }),
    );
    return sendResult !== "failed";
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
