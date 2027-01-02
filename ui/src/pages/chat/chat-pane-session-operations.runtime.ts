import { isIncognitoSessionKey } from "../../../../src/shared/incognito-session-key.js";
import { readOfflineStorageScope } from "../../app/boot-record.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { capturePlacementStartupConnection } from "../../app/session-placement-startup.ts";
import { t } from "../../i18n/index.ts";
import type { ChatAttachment, ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { parseSlashCommand } from "../../lib/chat/commands.ts";
import { resolveCurrentUserIdentity } from "../../lib/chat/current-user-identity.ts";
import { resolveChatModelSelectValues } from "../../lib/chat/model-select-state.ts";
import { sameQueuedDeliveryVersion } from "../../lib/chat/outbox-store-codec.ts";
import { outboxStorageScope } from "../../lib/chat/outbox-store-scope.ts";
import { captureChatOutboxAdmission } from "../../lib/chat/outbox-store.ts";
import { formatUiError } from "../../lib/format-error.ts";
import type { SessionMethodAccess } from "../../lib/session-method-access.ts";
import {
  areUiSessionKeysEquivalent,
  resolveStoredUiConversationIdentity,
  resolveUiConversationIdentity,
} from "../../lib/sessions/session-key.ts";
import { generateUUID } from "../../lib/uuid.ts";
import {
  cloneChatAttachmentsForIndependentOwner,
  releaseChatAttachmentPayloads,
} from "./attachment-payload-store.ts";
import { setChatError } from "./chat-history-state.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import type { PaneSessionHandoff } from "./chat-pane-handoff-lifecycle.ts";
import { sendDraftSessionHandoff } from "./chat-pane-handoff.runtime.ts";
import { preparePaneSessionHandoff } from "./chat-pane-shared.ts";
import {
  captureChatCommandComposerRecovery,
  restoreRejectedChatDelivery,
  submittedCommandScopeIsVisible,
} from "./chat-send-composer.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import { deliverChatQueueItem } from "./chat-send-delivery.ts";
import { reconnectSafeQueuedSendState } from "./chat-send-eligibility.ts";
import { captureChatSendContext, formatChatQueueAdmissionError } from "./chat-send-support.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { canCreateChatSession, selectedChatSessionRow } from "./chat-state-route.ts";
import {
  captureOutboxPayloadOwner,
  outboxPayloadError,
  prepareOutboxPayload,
  retireOutboxPayload,
} from "./outbox-payloads.ts";
import { isChatStopCommand } from "./run-lifecycle.ts";

type SessionOperation = {
  state: ChatPageHost;
  context: ApplicationContext;
  sessions: ApplicationContext["sessions"];
  paneId: string;
  isCurrent: () => boolean;
  onSessionChange: (nextSessionKey: string) => boolean | void;
};

type HarnessUpdateSessionTarget = {
  agentId: string;
  sourceSessionKey: string;
  model: string | undefined;
  create: ApplicationContext["sessions"]["createResult"];
  open: (key: string) => boolean | void;
  signal: AbortSignal;
  isCurrent: () => boolean;
};

export async function createHarnessUpdateSession(
  target: HarnessUpdateSessionTarget,
  summary: string,
) {
  if (target.signal.aborted || !target.isCurrent()) {
    return false;
  }
  const result = await target.create(
    {
      agentId: target.agentId,
      ...(isIncognitoSessionKey(target.sourceSessionKey) ? { incognito: true } : {}),
      ...(target.model ? { model: target.model, agentRuntime: "openclaw" as const } : {}),
      message: t("chat.recovery.harnessUpdatePrompt", { summary }),
    },
    { signal: target.signal },
  );
  if (!result || target.signal.aborted || !target.isCurrent()) {
    return false;
  }
  return target.open(result.key) !== false;
}

async function sendCapturedChatSessionMessage({
  state,
  text,
  submittedAttachments,
  gateway,
  isCurrent,
}: {
  state: ChatHost;
  text: string;
  submittedAttachments: readonly ChatAttachment[];
  gateway: ApplicationContext["gateway"];
  isCurrent: () => boolean;
}): Promise<void> {
  await Promise.resolve();
  if (isCurrent() && !readOfflineStorageScope(state)) {
    await new Promise<void>((resolve) => {
      const stop = gateway.subscribe(() => {
        if (!isCurrent() || readOfflineStorageScope(state)) {
          stop();
          resolve();
        }
      });
    });
  }
  if (!isCurrent()) {
    return;
  }
  const sessionKey = state.sessionKey;
  const admission = captureChatOutboxAdmission(state, sessionKey);
  const owner = chatOutboxOwner(state);
  const ownsPayloads = captureOutboxPayloadOwner(state, admission.scope);
  const attachments = submittedAttachments;
  const context = captureChatSendContext(state, text, attachments, {
    sessionKey,
    agentId: resolveUiConversationIdentity(state, sessionKey).agentId,
  });
  const sender = resolveCurrentUserIdentity(state.hello, state.client?.instanceId, state.selfUser);
  let queued = owner.keep(
    state,
    admission.scope,
    {
      id: generateUUID(),
      storageScope: outboxStorageScope(state),
      text,
      attachments: attachments.filter((attachment) => !attachment.workContext),
      ...context,
      createdAt: Date.now(),
      sendAttempts: 0,
      sendState: "submitting",
      ...admission.scope,
      routingSessionKey: resolveUiConversationIdentity(state, sessionKey, admission.scope.agentId)
        .sessionKey,
      ...(sender ? { sender } : {}),
    },
    true,
  );
  let storageMode: "durable" | "memory" = "durable";
  owner.admissions.hold(admission.scope, [queued.id]);
  try {
    const payload = await prepareOutboxPayload(state, queued);
    const retained = owner.locate(state, queued.id)?.item;
    if (!ownsPayloads() || !retained || !sameQueuedDeliveryVersion(retained, queued)) {
      if (payload.status === "ready") {
        retireOutboxPayload(payload.update);
      }
      return;
    }
    if (payload.status === "failed") {
      owner.change(
        state,
        queued.id,
        (item) => ({
          ...item,
          sendState: "failed",
          sendError: outboxPayloadError(payload.reason),
        }),
        true,
      );
      return;
    }
    queued = {
      ...queued,
      ...payload.update,
      sendRunId: generateUUID(),
      sendState: reconnectSafeQueuedSendState(state),
    };
    const result = owner.admit(state, admission, queued);
    if (result !== "admitted") {
      if (result === "unverified" || queued.attachments?.length) {
        const error = formatChatQueueAdmissionError(result, false);
        if (result !== "unverified") {
          owner.keep(
            state,
            admission.scope,
            { ...queued, sendState: "failed", sendError: error },
            true,
          );
        }
        if (state.sessionKey === sessionKey) {
          setChatError(state, error);
        }
        return;
      }
      queued = owner.keep(state, admission.scope, queued, true);
      storageMode = "memory";
    }
  } finally {
    if (queued.sendState === "submitting") {
      owner.change(
        state,
        queued.id,
        (item) => (item.sendState === "submitting" ? { ...item, sendState: "held" } : item),
        true,
      );
    }
    owner.admissions.release(queued.id);
  }
  state.autoRetryRunId = queued.sendRunId;
  await deliverChatQueueItem(state, queued, {
    routingSessionKey: sessionKey,
    storageMode,
    userInitiated: true,
  });
}

export async function createCapturedChatSession({
  state,
  context,
  sessions,
  paneId,
  isCurrent,
  onSessionChange,
  previousSessionKey,
  expiredIncognito,
  preservesBoard,
  createParams,
  harnessUpdateSummary,
  newCommandText,
  newCommandAttachments = [],
  readCreateAccess,
  confirmReset,
  signal,
}: SessionOperation & {
  previousSessionKey: string;
  expiredIncognito: boolean;
  preservesBoard: boolean;
  createParams: Parameters<ApplicationContext["sessions"]["create"]>[0] & { agentId: string };
  harnessUpdateSummary?: string;
  newCommandText?: string;
  newCommandAttachments?: readonly ChatAttachment[];
  readCreateAccess: () => SessionMethodAccess;
  confirmReset: () => Promise<boolean>;
  signal: AbortSignal;
}): Promise<boolean> {
  if (harnessUpdateSummary !== undefined) {
    const access = readCreateAccess();
    if (!access.allowed) {
      if (isCurrent()) {
        setChatError(state, access.reason);
      }
      return false;
    }
    const selection = resolveChatModelSelectValues({
      activeSession: selectedChatSessionRow(state),
      agentDefaultModel: state
        .readChatAgentsList()
        ?.agents.find((row) => row.id === createParams.agentId)?.model?.primary,
      modelOverrides: state.sessions.state.modelOverrides,
      sessionKey: previousSessionKey,
      sessionsResult: state.sessionsResult ?? null,
      chatModelCatalog: state.chatModelCatalog,
      modelSelectionPolicy: state.chatModelSelectionPolicy,
    });
    return await createHarnessUpdateSession(
      {
        agentId: createParams.agentId,
        sourceSessionKey: previousSessionKey,
        model: selection.currentOverride || selection.defaultModel || undefined,
        create: sessions.createResult,
        open: onSessionChange,
        signal,
        isCurrent: () =>
          isCurrent() && state.sessionKey === previousSessionKey && canCreateChatSession(state),
      },
      harnessUpdateSummary,
    );
  }
  if (signal.aborted || !isCurrent() || state.sessionKey !== previousSessionKey) {
    return false;
  }
  const capturedSend =
    newCommandText && !parseSlashCommand(newCommandText) && !isChatStopCommand(newCommandText);
  const capturedContext =
    preservesBoard && newCommandText && capturedSend
      ? captureChatSendContext(state, newCommandText, newCommandAttachments, {
          sessionKey: previousSessionKey,
          agentId: resolveUiConversationIdentity(state, previousSessionKey).agentId,
        })
      : undefined;
  if (!expiredIncognito && !(await confirmReset())) {
    return false;
  }
  const { clearChatHistory } = preservesBoard
    ? await import("./chat-history-clear.runtime.ts")
    : {};
  if (
    signal.aborted ||
    !isCurrent() ||
    !areUiSessionKeysEquivalent(state.sessionKey, previousSessionKey)
  ) {
    return false;
  }
  if (!canCreateChatSession(state)) {
    setChatError(state, t("chat.sendErrors.newSessionBusy"));
    return false;
  }
  const currentAccess = readCreateAccess();
  if (!currentAccess.allowed) {
    setChatError(state, currentAccess.reason);
    return false;
  }

  const referenceIds = new Set(
    newCommandAttachments
      .filter((attachment) => attachment.workContext)
      .map((attachment) => attachment.id),
  );
  setChatError(state, null);
  if (clearChatHistory) {
    const resetResult = await clearChatHistory(state);
    if (resetResult === "failed") {
      return false;
    }
    if (!newCommandText) {
      return true;
    }
    if (
      signal.aborted ||
      !isCurrent() ||
      !areUiSessionKeysEquivalent(state.sessionKey, previousSessionKey)
    ) {
      return false;
    }
    if (capturedContext) {
      const attachments = cloneChatAttachmentsForIndependentOwner(newCommandAttachments);
      const recovery = captureChatCommandComposerRecovery(
        state,
        resolveStoredUiConversationIdentity(state, previousSessionKey),
        { previousDraft: newCommandText, previousAttachments: attachments },
      );
      const canRecover = () =>
        !signal.aborted &&
        isCurrent() &&
        submittedCommandScopeIsVisible(state, recovery) &&
        (!recovery.owner || recovery.owner.resolveOwner() === state);
      const removeSubmittedReferences = () => {
        if (!referenceIds.size || !canRecover()) {
          return;
        }
        const remaining = state.chatAttachments.filter(
          (attachment) => !referenceIds.has(attachment.id),
        );
        if (remaining.length !== state.chatAttachments.length) {
          state.chatAttachments = remaining;
          state.composerDraftChanged?.();
        }
      };
      let admitted = false;
      const sent =
        resetResult === "completed"
          ? await state.handleSendChat(newCommandText, {
              attachmentsOverride: attachments,
              replyTargetOverride: null,
              contextOverride: capturedContext,
              autoRetryEligible: true,
              onOutboxAdmitted: () => {
                admitted = true;
                removeSubmittedReferences();
              },
            })
          : false;
      if (sent === true) {
        removeSubmittedReferences();
      } else if (!admitted) {
        if (!canRecover()) {
          releaseChatAttachmentPayloads(attachments);
          return false;
        }
        const admission = captureChatOutboxAdmission(state, previousSessionKey);
        const owner = chatOutboxOwner(state);
        let queued: ChatQueueItem = {
          id: generateUUID(),
          sendRunId: generateUUID(),
          storageScope: outboxStorageScope(state),
          text: newCommandText,
          attachments: attachments.filter((attachment) => !attachment.workContext),
          ...capturedContext,
          createdAt: Date.now(),
          sendState: "failed",
          sendError: state.chatError ?? undefined,
          ...admission.scope,
          routingSessionKey: resolveUiConversationIdentity(
            state,
            previousSessionKey,
            admission.scope.agentId,
          ).sessionKey,
        };
        const payload = await prepareOutboxPayload(state, queued);
        if (!canRecover()) {
          if (payload.status === "ready") {
            retireOutboxPayload(payload.update);
          }
          releaseChatAttachmentPayloads(attachments);
          return false;
        }
        queued =
          payload.status === "ready"
            ? { ...queued, ...payload.update }
            : { ...queued, sendError: queued.sendError ?? outboxPayloadError(payload.reason) };
        queued = owner.stage(state, admission.scope, queued);
        removeSubmittedReferences();
        if (restoreRejectedChatDelivery(state, queued, recovery.composer)) {
          retireOutboxPayload(queued);
        } else {
          const result = owner.admit(state, admission, queued);
          if (result !== "admitted" && result !== "unverified") {
            owner.keep(state, admission.scope, queued, true);
          }
        }
      }
      return true;
    }
    state.chatAttachments = [
      ...state.chatAttachments,
      ...cloneChatAttachmentsForIndependentOwner(newCommandAttachments),
    ];
    state.handleChatDraftChange(newCommandText, []);
    state.composerDraftChanged?.();
    if (resetResult === "completed") {
      await state.handleSendChat();
    }
    return true;
  }
  const nextSessionKey = await sessions.create(createParams, {
    signal,
  });
  if (signal.aborted || !isCurrent()) {
    return false;
  }
  if (!nextSessionKey || state.sessionKey !== previousSessionKey || !canCreateChatSession(state)) {
    if (!nextSessionKey) {
      setChatError(
        state,
        state.sessionsError ??
          (state.sessionsLoading
            ? t("chat.sendErrors.newSessionLoading")
            : t("chat.sendErrors.newSessionFailed")),
      );
    }
    return false;
  }
  if (onSessionChange(nextSessionKey) === false) {
    return false;
  }
  let send: PaneSessionHandoff["send"] = newCommandText
    ? sendDraftSessionHandoff(newCommandText)
    : undefined;
  if (newCommandText && capturedSend) {
    const text = newCommandText;
    const submittedAttachments = cloneChatAttachmentsForIndependentOwner([
      ...newCommandAttachments.filter((attachment) => !attachment.workContext),
      ...state.chatAttachments.filter((attachment) => referenceIds.has(attachment.id)),
    ]);
    const gateway = context.gateway;
    const ownsConnection = capturePlacementStartupConnection(gateway, {
      gatewayUrl: gateway.connection.gatewayUrl,
      recoveryScope: gateway.snapshot.client?.recoveryScope || undefined,
    });
    send = (destination) => {
      const ownsSubmission = () => ownsConnection() && destination.sessionKey === nextSessionKey;
      return sendCapturedChatSessionMessage({
        state: destination,
        text,
        submittedAttachments,
        gateway,
        isCurrent: ownsSubmission,
      }).catch((error: unknown) => {
        if (ownsSubmission()) {
          setChatError(destination, formatUiError(error));
        }
      });
    };
  }
  preparePaneSessionHandoff(context, paneId, nextSessionKey, {
    attachments: cloneChatAttachmentsForIndependentOwner([
      ...state.chatAttachments.filter(
        (attachment) => !capturedSend || !referenceIds.has(attachment.id),
      ),
      ...(!capturedSend
        ? newCommandAttachments.filter((attachment) => !attachment.workContext)
        : []),
    ]),
    draft: capturedSend ? state.chatMessage : (newCommandText ?? state.chatMessage),
    ...((!newCommandText || capturedSend) && state.chatMentions?.length
      ? { mentions: state.chatMentions.map((mention) => ({ ...mention })) }
      : {}),
    ...(state.chatGoalDraftMode ? { goalMode: state.chatGoalDraftMode } : {}),
    ...(state.chatReplyTarget ? { replyTarget: state.chatReplyTarget } : {}),
    ...(send ? { send } : {}),
  });
  return true;
}
