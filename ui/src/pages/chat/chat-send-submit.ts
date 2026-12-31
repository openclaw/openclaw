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
import { normalizeChatFollowUpModeOverride } from "../../app/settings.ts";
import { t } from "../../i18n/index.ts";
import { registerChatComposerEnglish } from "../../i18n/locales/en-chat-composer.ts";
import { registerChatGoalsEnglish } from "../../i18n/locales/en-chat-goals.ts";
import { registerMcpEnglish } from "../../i18n/locales/en-mcp.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { canSubmitBeforeChatHistory, parseSlashCommand } from "../../lib/chat/commands.ts";
import { extractCompanionCommandQuestion } from "../../lib/chat/companion-question.ts";
import { resolveCurrentUserIdentity } from "../../lib/chat/current-user-identity.ts";
import { trimHumanMentions } from "../../lib/chat/human-mentions.ts";
import { INTERRUPTED_SETTINGS_WAIT_ERROR } from "../../lib/chat/outbox-store-codec.ts";
import { outboxStorageScope } from "../../lib/chat/outbox-store-scope.ts";
import { captureChatOutboxAdmission } from "../../lib/chat/outbox-store.ts";
import { captureMcpAppContext } from "../../lib/mcp-app-context.ts";
import { scopedAgentIdForSession, visibleSessionMatches } from "../../lib/sessions/navigation.ts";
import {
  resolveUiConversationIdentity,
  resolveStoredUiConversationIdentity,
} from "../../lib/sessions/session-key.ts";
import { showToast } from "../../lib/toast.ts";
import { uploadsEnabled, uploadsDisabledMessage } from "../../lib/uploads.ts";
import { generateUUID } from "../../lib/uuid.ts";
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
  getChatRefreshSendTarget,
  isInitialChatHistoryUnavailable,
  setChatError,
} from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import { chatOutboxItemWaits, scheduleStoredChatOutboxDrain } from "./chat-outbox-drain.ts";
import type { ChatOutboxHost } from "./chat-outbox-owner.projection.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { captureOfflineDelivery, findRecoveryPane } from "./chat-outbox-scopes.ts";
import { chatProviderReviewRow } from "./chat-provider-review.ts";
import { forgetParkedChatQueueItem, readParkedChatQueueRows } from "./chat-queue-parked.ts";
import { enqueueChatMessage } from "./chat-queue.ts";
import {
  captureChatCommandComposerRecovery,
  cancelChatDelivery,
  chatSubmitKey,
  clearSubmittedComposerState,
  composerMatchesSubmittedDraft,
  type ChatComposerRetention,
  isLiveSubmitPane,
  restoreWaitingChatComposer,
  settleChatCommandComposer,
  snapshotChatAttachments,
  submittedCommandScopeIsVisible,
} from "./chat-send-composer.ts";
import type { ChatHost, ChatSendSubmitOptions } from "./chat-send-contract.ts";
import {
  chatOutboxDrainDependencies,
  deliverChatQueueItem,
  settleDeliverySettings,
} from "./chat-send-delivery.ts";
import { sendDetachedCommandMessage } from "./chat-send-detached-command.ts";
import {
  canSendVolatileQueueItem,
  canSettleChatSave,
  canVerifyChatSave,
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
  chatOfflineQueueStorageError,
  chatSendAdmissionHoldReason,
  chatSendHoldReason,
  formatChatQueueAdmissionError,
  isChatResetCommand,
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
import { verifyStoredChatQueueItem } from "./composer-queue-persistence.ts";
import { recordNonTranscriptInputHistory } from "./input-history.ts";
import {
  captureOutboxPayloadOwner,
  outboxPayloadError,
  prepareOutboxPayload,
  retireOutboxPayload,
} from "./outbox-payloads.ts";
import { foldPastedTextAttachments } from "./pasted-text-card.ts";
import {
  activeQueuedMessageEdit,
  publishQueuedMessageEdit,
  queuedEditSettlementTarget,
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

export async function handleSendChat(
  host: ChatHost,
  messageOverride?: string,
  opts: ChatSendSubmitOptions = {},
  submissionAction?: Event,
) {
  const sendRunId = opts.recoveryRunId ? `retry:${opts.recoveryRunId}` : generateUUID();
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
      (rawParsedCommand.command.key === "model" && rawParsedCommand.args === "") ||
      (rawParsedCommand.command.key === "reset" && isChatResetCommand(rawMessage)));
  const draft = foldPastedTextAttachments(rawMessage, keepsDraftInput ? [] : attachmentsToSend);
  const submitted = trimHumanMentions(draft.text, draftMentions);
  let userMessage = intent ? draft.text : submitted.text;
  const submittedAtMs = performance.now();
  const createdAt = performance.timeOrigin + submittedAtMs;
  const submittedSessionKey = host.sessionKey;
  const submittedSessionId = host.currentSessionId;
  const inlineFailures = readChatFailureEvidence(host, submittedSessionKey)?.pending;
  const supersededFailureRunId = recoveryRunId ?? chatFailureRunId(host.chatRunError, review);
  const submittedConnectionIsCurrent = captureChatConnectionOwner(host, false);
  const submittedStoredScope = resolveStoredUiConversationIdentity(host, submittedSessionKey);
  const submittedOwnerIsCurrent = captureOutboxPayloadOwner(host, submittedStoredScope);
  const scopeIsCurrent = () => submittedOwnerIsCurrent() && host.sessionKey === submittedSessionKey;
  let expectedLeafEntryId = resolveDisplayedLeafEntryId(host);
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
    target = host,
  ) =>
    fromComposer
      ? clearSubmittedComposerState(
          target,
          previousDraft,
          attachmentsToSend,
          previousMentions,
          previousReplyTarget,
          keepsDraftInput ? "draft" : retainAttachments,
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
  const inlineEdit = requestedEditId ? activeQueuedMessageEdit(host) : null;
  if (requestedEditId != null && inlineEdit?.id !== requestedEditId) {
    return undefined;
  }
  if (inlineEdit?.verify && inlineEdit.verify() !== "missing") {
    return false;
  }
  const editsFailedDraft = inlineEdit && chatOutboxOwner(host).failedDraft(inlineEdit.id);
  const editRevision = inlineEdit?.revision;
  const editIsCurrent = () =>
    !inlineEdit ||
    (activeQueuedMessageEdit(host) === inlineEdit && inlineEdit.revision === editRevision);
  if (userMessage !== rawMessage) {
    rawParsedCommand = intent ? null : parseSlashCommand(userMessage);
  }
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
  const message =
    connectionBound && !editsFailedDraft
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
      const question = extractCompanionCommandQuestion(userMessage);
      const images = deliveredAttachments.filter((item) => item.mimeType.startsWith("image/"));
      const submitKey = chatSubmitKey(host, "local", message, images);
      await withChatSubmitGuard(host, submitKey, submitGuardOptions, async () => {
        recordHistory();
        if (images.length) {
          const sent = await host.openSessionCompanion?.(question, images);
          if (!sent || !submitGuardOptions.isCurrent()) {
            return;
          }
        }
        const recovery = captureChatCommandComposerRecovery(
          host,
          submitGuardOptions.scope,
          clearComposer(
            images.length ? { sentIds: new Set(images.map((image) => image.id)) } : "all",
          ),
        );
        const opened = images.length > 0 || (await host.openSessionCompanion?.(question));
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
          const result = chatOutboxOwner(host).admit(host, admission, queued);
          if (result !== "admitted") {
            if (result !== "unverified") {
              chatOutboxOwner(host).remove(host, queued.id);
            }
            if (fromComposer && result !== "unverified") {
              host.chatMessage = previousDraft;
              host.chatMentions = previousMentions ?? [];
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
          : clearComposer(forksConversation ? "all" : isRunCommand ? "annotations" : "references");
        const recovery = captureChatCommandComposerRecovery(host, recoveryScope, recoveryComposer);
        if (isRunCommand) {
          scheduleChatScroll(host, true, false, { source: "manual" });
        }
        const dispatchResult = await dispatchChatSlashCommand(
          host,
          key,
          parsed.args,
          isRunCommand || opensChatWithMessage ? deliveredAttachments : undefined,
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
  const replyTarget = inlineEdit
    ? inlineEdit.replyTarget
    : recoveryRunId
      ? null
      : replyTargetOverride;
  const replyToId = inlineEdit
    ? inlineEdit.replyToId
    : replyTarget?.sourceMessageId?.trim() || undefined;
  const quotedMessage =
    replyTarget && !replyToId && !intent ? prependReplyQuote(message, replyTarget) : message;
  const acceptsAmbientContext = !recoveryRunId && acceptsChatAmbientContext(userMessage, intent);
  const attachedContext = draft.attachments.find((item) => item.workContext)?.workContext;
  const ambientContext = acceptsAmbientContext && !inlineEdit ? host.getWorkContext?.() : undefined;
  const context = acceptsAmbientContext
    ? inlineEdit
      ? inlineEdit.source.workContext
      : attachedContext
        ? {
            ...(ambientContext?.selection ? ambientContext : undefined),
            ...attachedContext,
            title: attachedContext.title,
          }
        : ambientContext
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
    const directRun = hasDirectSessionRun(host);
    const applyRunPolicy = directRun || isChatBusy(host) || awaitingInitialHistory;
    const refreshTarget =
      !connectionBound && !recoveryRunId && !applyRunPolicy
        ? getChatRefreshSendTarget(host)
        : undefined;
    const followUpMode = host.hasPendingInitialTurn?.(submittedSessionKey)
      ? "queue"
      : inlineEdit
        ? (inlineEdit.source.queueMode ?? "queue")
        : (opts.followUpMode ??
          host.chatFollowUpMode ??
          normalizeChatFollowUpModeOverride(host.settings?.chatFollowUpMode));
    const allowFollowUpDuringRun =
      !intent &&
      followUpMode !== "queue" &&
      (awaitingInitialHistory || canJoinSessionTurn(host, followUpMode));
    const keepsSubmissionOrder =
      followUpMode === "steer" &&
      !opts.followUpMode &&
      !host.settings?.chatFollowUpMode &&
      !inlineEdit &&
      (guard.reservation?.ordered ||
        reconnectSafeQueuedSendState(host) === "waiting-reconnect" ||
        host.chatQueue.some((item) => item.sendState === "waiting-reconnect"));
    const activeRunQueueMode =
      allowFollowUpDuringRun && !keepsSubmissionOrder ? followUpMode : undefined;
    const queuedText =
      quotedMessage === submitted.text && mentionOffset === 0
        ? submitted
        : trimHumanMentions(quotedMessage, effectiveMentions);
    if (!queuedText.text && !attachments) {
      return false;
    }
    const owner = chatOutboxOwner(host);
    if (!connectionBound && activeRunQueueMode === "steer") {
      guard.reservation ??= owner.admissions.track(submitGuardOptions.scope, sendRunId);
    }
    const { reservation } = guard;
    const admission = captureChatOutboxAdmission(host, host.sessionKey, undefined, inlineFailures);
    const sender = resolveCurrentUserIdentity(host.hello, host.client?.instanceId, host.selfUser);
    const offlineTarget =
      inlineEdit?.source.offlineTarget === "captured"
        ? inlineEdit.source
        : !host.connected && !connectionBound
          ? { sessionId: submittedSessionId, expectedLeafEntryId }
          : undefined;
    const order = owner.admissions.submissionOrder(submitGuardOptions.scope, createdAt);
    let queued: ChatQueueItem = {
      storageScope: outboxStorageScope(host),
      id: generateUUID(),
      ...queuedText,
      ...(workContext ? { workContext } : {}),
      ...(appContext ? { appContext } : {}),
      createdAt,
      ...(widgetPrompt ? { widgetPrompt } : {}),
      orderKey: inlineEdit?.orderKey ?? (attachments || order !== createdAt ? order : undefined),
      attachments,
      refreshSessions: Boolean(intent) || isChatResetCommand(message),
      sendAttempts: 0,
      sendRunId,
      ...(refreshTarget?.history.sessionId ? { sessionId: refreshTarget.history.sessionId } : {}),
      ...(supersededFailureRunId ? { supersededFailureRunId } : {}),
      ...(activeRunQueueMode ? { queueMode: activeRunQueueMode } : {}),
      ...(intent
        ? {
            intent,
            text: quotedMessage,
            ...(host.currentSessionId ? { sessionId: host.currentSessionId } : {}),
            ...(expectedLeafEntryId !== undefined ? { expectedLeafEntryId } : {}),
          }
        : {}),
      ...(offlineTarget?.sessionId && !intent && !activeRunQueueMode && !recoveryRunId
        ? {
            sessionId: offlineTarget.sessionId,
            offlineTarget: "captured",
            expectedLeafEntryId: offlineTarget.expectedLeafEntryId,
          }
        : {}),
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
    const accountIsCurrent = (target = host) => {
      const gateway = target.outboxRecovery?.gateway ?? host.outboxRecovery?.gateway;
      return (
        submittedOwnerIsCurrent(target) &&
        (!gateway ||
          (queued.storageScope !== undefined &&
            outboxStorageScope({
              settings: gateway.connection,
              client: gateway.snapshot.client,
              connected: gateway.snapshot.phase === "connected",
            }) === queued.storageScope))
      );
    };
    const canSettle = (pane: ChatHost) =>
      accountIsCurrent(pane) &&
      canSettleChatSave(
        pane,
        submitGuardOptions.scope,
        pane === host && submittedConnectionIsCurrent(),
      );
    const canDeliver = (pane: ChatHost) =>
      accountIsCurrent(pane) && canVerifyChatSave(pane, submitGuardOptions.scope);
    const canRecover = (pane: ChatHost) =>
      accountIsCurrent(pane) &&
      canVerifyChatSave(
        pane,
        submitGuardOptions.scope,
        pane === host && submittedConnectionIsCurrent(),
      );
    const foreground = () =>
      submissionOwnerIsCurrent() &&
      (!reservation?.ordered || (accountIsCurrent() && isLiveSubmitPane(host)));
    const submitSteer =
      directRun &&
      activeRunQueueMode === "steer" &&
      (fromComposer || opts.followUpMode === "steer") &&
      reconnectSafeQueuedSendState(host) === "waiting-idle";
    const earlier = reservation?.waitForPredecessors(submitSteer);
    const isParked = () =>
      readParkedChatQueueRows(owner.ownerGatewayKey, admission.scope)?.has(queued.id);
    const releaseAdmittedInput = () => {
      guard.releaseAttachments();
      if (!fromComposer || rawParsedCommand || intent || !foreground()) {
        return;
      }
      const retained = host.chatAttachments.filter(
        (attachment) =>
          (keepsReference && attachment.workContext) || !guard.canRetireAttachment(attachment),
      );
      if (retained.length !== host.chatAttachments.length) {
        host.chatAttachments = retained;
        host.composerDraftChanged?.();
      }
    };
    const composerHasInput = (target: ChatHost) =>
      fromComposer &&
      target.chatGoalDraftMode === previousGoalDraftMode &&
      composerMatchesSubmittedDraft(
        target,
        previousDraft,
        attachmentsToSend,
        previousMentions,
        previousReplyTarget,
      );
    const submittedFileDraft = fromComposer && reservation && attachments;
    const original = submittedFileDraft ? host.captureComposerRecoveryOwner?.() : undefined;
    const savedDraft =
      original && host.getComposerPersistence?.()?.captureSubmittedDraft(attachmentsToSend);
    const restoredOwner = (fallback?: ChatHost, eligible = canRecover) => {
      const pane = original?.resolveOwner("restored");
      if (pane && eligible(pane)) {
        return pane;
      }
      return fallback && eligible(fallback) ? fallback : undefined;
    };
    const matchingOwner = (eligible = canRecover, includeRestored = false, fallback?: ChatHost) => {
      const target = original ? original.resolveOwner() : host;
      if (
        target &&
        target.canRestoreComposer?.() !== false &&
        eligible(target) &&
        composerHasInput(target)
      ) {
        return target;
      }
      const replacement = includeRestored ? restoredOwner(fallback, eligible) : undefined;
      return savedDraft?.matchesRestored(replacement?.getComposerPersistence?.())
        ? replacement
        : undefined;
    };
    if (reservation) {
      if (submittedFileDraft) {
        reservation.ownsDraft = (pane) =>
          (pane !== host || Boolean(reservation.verify)) &&
          savedDraft?.current() !== false &&
          matchingOwner(canRecover, !savedDraft?.recalled, pane) === pane;
      }
      reservation.row = queued;
      reservation.isParked = isParked;
      reservation.parkable ||= directRun;
      if (attachments && !earlier) {
        reservation.displaced = () => !matchingOwner(canRecover, true);
      }
    }
    let composer: ReturnType<typeof captureChatCommandComposerRecovery> | undefined;
    let settleAfterAdmission = false;
    const clear = () => {
      if (reservation?.ordered) {
        reservation.parkable = true;
      }
      const visible = foreground();
      settleAfterAdmission = Boolean(submittedFileDraft && (!visible || isParked()));
      const snapshot = {
        ...(visible &&
        !settleAfterAdmission &&
        (!reservation?.ordered || host.chatGoalDraftMode === previousGoalDraftMode)
          ? clearComposer(
              rawParsedCommand ? "annotations" : keepsReference ? "references" : "none",
              Boolean(replyTarget),
            )
          : {}),
        previousGoalDraftMode,
      };
      if (reservation?.ordered && snapshot.previousDraft !== undefined) {
        composer = captureChatCommandComposerRecovery(host, admission.scope, snapshot);
      }
      return snapshot;
    };
    const payload = attachments ? await prepareOutboxPayload(host, queued) : undefined;
    if (reservation && original) {
      reservation.ordered ||= original.resolveOwner() !== host;
    }
    let recovery =
      earlier && !reservation?.cancelled && payload?.status !== "failed" ? clear() : undefined;
    const failWaiting = (error: string, target = host) => {
      const stopped = reservation?.cancelled;
      if (stopped && (stopped !== "interrupted" || !reservation.displaced?.())) {
        return false;
      }
      if (!stopped && foreground() && !reservation?.verify) {
        recordHistory();
        setChatError(host, error);
      }
      const composerWithInput =
        !stopped &&
        (submittedFileDraft && !composer && (!foreground() || isParked())
          ? matchingOwner(canRecover, true, target)
          : accountIsCurrent() &&
            !isParked() &&
            (composer
              ? restoreWaitingChatComposer(host, composer)
              : foreground() && composerHasInput(host) && host));
      if (composerWithInput || reservation?.verify) {
        forgetParkedChatQueueItem(owner.ownerGatewayKey, admission.scope, queued.id);
      }
      if (composerWithInput) {
        guard.preserveComposerAttachments(composerWithInput);
        retireOutboxPayload(queued);
        owner.change(target, queued.id);
      } else {
        owner.keep(
          target,
          admission.scope,
          { ...queued, sendState: "failed", sendError: error },
          true,
          {
            draftText: draft.text,
            attachments: draft.attachments,
            mentions: draftMentions,
            replyTarget,
          },
        );
      }
      return false;
    };
    const precedingRunIds = earlier && (await earlier);
    if (payload || earlier) {
      pendingSettings ??= getPendingChatPickerPatch(host, submittedSessionKey, submittedAgentId);
      let settingsFailed = false;
      if (
        pendingSettings &&
        reservation?.ordered &&
        !foreground() &&
        accountIsCurrent() &&
        !reservation.cancelled
      ) {
        settingsFailed = !(await waitForPendingChatSettings(
          host,
          submittedSessionKey,
          pendingSettings,
        ));
        pendingSettings = undefined;
      }
      const canAdmit =
        !reservation?.cancelled &&
        (!reservation?.ordered || accountIsCurrent()) &&
        (submissionOwnerIsCurrent() ||
          (reservation?.ordered && host.sessionKey !== submittedSessionKey)) &&
        editIsCurrent();
      const hold = canAdmit ? admissionHoldReason() : undefined;
      const error =
        payload?.status === "failed"
          ? outboxPayloadError(payload.reason)
          : (hold ?? (settingsFailed ? INTERRUPTED_SETTINGS_WAIT_ERROR : null));
      if (!canAdmit || error) {
        if (payload?.status === "ready") {
          retireOutboxPayload(payload.update);
        }
        if (reservation?.cancelled) {
          return failWaiting(t("chat.composer.runInterrupted"));
        }
        if (reservation?.ordered) {
          return failWaiting((canAdmit && error) || t("chat.sendErrors.sendFailed"));
        }
        if (error && canAdmit && foreground()) {
          setChatError(host, error);
        }
        return false;
      }
      if (payload?.status === "ready") {
        queued = { ...queued, ...payload.update };
      }
    }
    const allowActiveRunSend = intent
      ? isChatBusy(host) || canSteerSessionTurn(host)
      : allowFollowUpDuringRun;
    queued.waitingForInjection = chatSendJoinsRun(
      host,
      sendRunId,
      allowActiveRunSend &&
        !awaitingInitialHistory &&
        (Boolean(intent) || (!keepsSubmissionOrder && followUpMode !== "interrupt")),
    );
    recovery ??= clear();
    queued.sendState = pendingSettings ? "waiting-model" : reconnectSafeQueuedSendState(host);
    if (foreground()) {
      recordHistory();
    }

    queued = owner.stage(host, admission.scope, queued);
    if (reservation?.cancelled) {
      owner.change(host, queued.id);
      retireOutboxPayload(queued);
      return false;
    }
    const joinsActiveRun = allowActiveRunSend && !activeRunQueueMode;
    if (
      foreground() &&
      !inlineEdit &&
      !chatOutboxItemWaits(host, admission.scope, queued, joinsActiveRun)
    ) {
      scheduleChatScroll(host, true, true, { source: "manual" });
    }
    const admissionResult = owner.admit(
      host,
      admission,
      queued,
      inlineEdit ? { id: inlineEdit.id, expected: inlineEdit.source } : undefined,
    );
    const admittedDurably = admissionResult === "admitted";
    const settleDraft = (target: ChatHost, durable: boolean, editor?: ChatOutboxHost) => {
      if (inlineEdit) {
        retireEditedQueuedMessageSource(target, durable, queued, inlineEdit, editRevision, editor);
      }
      if (settleAfterAdmission && savedDraft?.current() !== false) {
        const eligible = durable ? canSettle : canRecover;
        const pane = matchingOwner(eligible);
        const replacement = target !== host || !submittedConnectionIsCurrent();
        if (pane) {
          recovery = {
            ...clearComposer(keepsReference ? "references" : "none", Boolean(replyTarget), pane),
            previousGoalDraftMode,
          };
        } else if (savedDraft && (replacement || !original?.resolveOwner())) {
          return savedDraft.clearStored(
            { replyTarget: Boolean(replyTarget), keepReferences: keepsReference },
            () =>
              restoredOwner(replacement ? target : undefined, eligible)?.getComposerPersistence?.(),
            target,
            () => (replacement ? eligible(target) : accountIsCurrent()),
          );
        }
      }
      return undefined;
    };
    if (admissionResult === "unverified") {
      const claim = inlineEdit
        ? owner.admissions.track(submitGuardOptions.scope, sendRunId)
        : reservation;
      const error = inlineEdit
        ? t("chat.queue.editUnverified")
        : claim
          ? t("chat.queue.saveUnverified")
          : formatChatQueueAdmissionError(admissionResult, false);
      if (claim) {
        const custody = inlineEdit
          ? host.captureComposerRecoveryOwner?.()
          : (original ?? composer?.owner);
        claim.parkable = true;
        claim.row = queued;
        claim.isParked = isParked;
        claim.sourceId = inlineEdit?.id;
        claim.verify = () => {
          const originalPane = custody?.resolveOwner() ?? host;
          const verificationTarget = canSettle(originalPane)
            ? originalPane
            : findRecoveryPane(owner, canSettle);
          if (!verificationTarget) {
            return "unverified";
          }
          const result = verifyStoredChatQueueItem(
            verificationTarget,
            admission.scope,
            queued,
            inlineEdit?.sourceWasDurable ? inlineEdit.source.attachmentPayload : undefined,
          );
          if (result === "unverified") {
            return result;
          }
          const needsRecovery =
            result === "missing" || Boolean(inlineEdit && inlineEdit.revision !== editRevision);
          const target =
            needsRecovery && !canRecover(verificationTarget)
              ? canRecover(originalPane)
                ? originalPane
                : findRecoveryPane(owner, canRecover)
              : verificationTarget;
          if (!target) {
            return "unverified";
          }
          const editor = inlineEdit
            ? queuedEditSettlementTarget(
                originalPane,
                inlineEdit,
                needsRecovery,
                target,
                (available) =>
                  findRecoveryPane(owner, (pane) => canRecover(pane) && available(pane)),
              )
            : target;
          if (!editor) {
            return "unverified";
          }
          if (target !== host) {
            owner.releaseProjection(host, queued.id);
          }
          if (inlineEdit) {
            delete claim.verify;
            delete inlineEdit.verify;
            if (target === host && (result === "missing" || editor !== host)) {
              owner.change(host, queued.id);
            }
          } else {
            claim.verify = () => result;
          }
          if (target.chatError === error && foreground()) {
            setChatError(target, null);
          }
          if (result === "missing") {
            if (inlineEdit) {
              forgetParkedChatQueueItem(owner.ownerGatewayKey, admission.scope, queued.id);
              retireOutboxPayload(queued);
              publishQueuedMessageEdit(editor);
            } else {
              failWaiting(chatOfflineQueueStorageError(), target);
            }
            claim.release();
          } else {
            const settling = settleDraft(target, true, editor);
            if (settling) {
              void settling.then(claim.release, claim.release);
            } else {
              claim.release();
            }
            if (pendingSettings || (!isParked() && canDeliver(target))) {
              void settleDeliverySettings(
                target,
                queued,
                "durable",
                admission.scope.sessionKey,
                { ...recovery, pendingSettings, routingSessionKey: submittedSessionKey },
                () => {
                  if (!isParked() && canDeliver(target) && isLiveSubmitPane(target)) {
                    void scheduleStoredChatOutboxDrain(
                      target,
                      admission.scope,
                      chatOutboxDrainDependencies,
                    );
                  }
                  return "pending";
                },
              );
            }
          }
          return result;
        };
        const verify = claim.verify;
        if (inlineEdit) {
          inlineEdit.verify = verify;
        }
        void pendingSettings?.then(() => {
          if (claim.verify === verify && foreground()) {
            verify();
          }
        });
      }
      if (foreground()) {
        setChatError(host, error);
      }
      if (inlineEdit) {
        owner.syncHost(host);
      }
      return false;
    }
    if (admittedDurably || (inlineEdit && !editsFailedDraft)) {
      const settling = settleDraft(host, admittedDurably);
      if (settling) {
        await settling;
      }
      if (reservation && queued.queueMode === "steer" && !isParked()) {
        reservation.parkable = false;
      } else {
        reservation?.release();
      }
      releaseAdmittedInput();
    }
    if (
      !admittedDurably &&
      (earlier ||
        isParked() ||
        !foreground() ||
        queued.attachments?.length ||
        inlineEdit?.sourceWasDurable ||
        activeQueuedMessageEdit(host) ||
        pendingSettings ||
        !canSendVolatileQueueItem(host, queued, submittedSessionKey))
    ) {
      const error = formatChatQueueAdmissionError(admissionResult, Boolean(inlineEdit));
      if (reservation?.ordered) {
        return failWaiting(error);
      }
      retireOutboxPayload(queued);
      if (foreground()) {
        cancelChatDelivery(host, queued, recovery);
      } else {
        owner.change(host, queued.id);
      }
      if (foreground()) {
        setChatError(host, error);
      }
      return false;
    }
    if (!admittedDurably) {
      queued = owner.keep(
        host,
        admission.scope,
        { ...queued, sessionId: queued.sessionId ?? submittedSessionId ?? undefined },
        true,
      );
    }
    opts.onOutboxAdmitted?.({ sessionKey: submittedSessionKey, runId: sendRunId });
    if (!pendingSettings && isParked()) {
      return admittedDurably;
    }
    if (!foreground() || reservation?.cancelled) {
      reservation?.release();
      if (admittedDurably && reservation?.ordered && !reservation.cancelled && accountIsCurrent()) {
        const next = captureOfflineDelivery(
          host,
          admission.scope,
          queued.routingSessionKey,
        ).resolve();
        if (next && next !== host && next.isSubmitPanePresented?.() !== false) {
          await scheduleStoredChatOutboxDrain(next, admission.scope, chatOutboxDrainDependencies);
        }
      }
      return admittedDurably;
    }
    retirePrivateChatFailure(host, admission.scope, supersededFailureRunId, inlineFailures);
    setChatError(host, null);
    registerControlUiSendTiming(sendRunId, submitStartedAtMs);
    host.autoRetryRunId = fromComposer && !rawParsedCommand && !intent ? sendRunId : undefined;
    const finishFailedSend = (error?: unknown) => {
      const timing = getControlUiSendTiming(sendRunId);
      const outcome =
        submissionOwnerIsCurrent() && submittedConnectionIsCurrent()
          ? classifyControlUiErrorOutcome(error)
          : null;
      if (outcome) {
        timing?.finish(outcome);
      } else {
        timing?.cancel();
      }
    };
    let sendResult: Awaited<ReturnType<typeof withChatSubmitHandoff>>;
    try {
      sendResult = await withChatSubmitHandoff(
        host,
        queued,
        {
          yieldToInput:
            admittedDurably &&
            Boolean(submissionAction) &&
            (!queued.offlineTarget || !host.connected),
          onHandoff: reservation?.release,
          isCurrent: () => foreground() && submittedConnectionIsCurrent(),
          allowActiveRunSend,
          pendingSettings,
        },
        (deliveryItem) =>
          deliverChatQueueItem(host, deliveryItem, {
            ...recovery,
            userInitiated: true,
            submitSteer,
            refreshTarget,
            precedingRunIds,
            queueModePendingHistory: Boolean(activeRunQueueMode && awaitingInitialHistory),
            allowActiveRunSend: joinsActiveRun || undefined,
            expectedLeafEntryId,
            pendingSettings,
            restoreOnTerminalFailure: Boolean(rawParsedCommand || intent),
            routingSessionKey: submittedSessionKey,
            storageMode: admittedDurably ? "durable" : "memory",
          }),
      );
    } catch (err) {
      finishFailedSend(err);
      throw err;
    }
    if (sendResult === "failed" || sendResult === "storage-failed") {
      finishFailedSend();
      return false;
    }
    return true;
  };
  const accepted = await withChatSubmitGuard(
    host,
    submitKey,
    {
      ...submitGuardOptions,
      isCurrent: submissionIsCurrent,
      runId: sendRunId,
      kind: connectionBound ? undefined : attachments ? "payload" : "text",
      action: submissionAction,
    },
    submitMessage,
  );
  return accepted ?? false;
}
