import { shouldForwardModelCommandToServer } from "../../../../src/auto-reply/commands-registry.shared.js";
import { isIncognitoSessionKey } from "../../../../src/shared/incognito-session-key.js";
import type { ApplicationContext } from "../../app/context.ts";
import { t } from "../../i18n/index.ts";
import type { ChatAttachment } from "../../lib/chat/chat-types.ts";
import { parseSlashCommand } from "../../lib/chat/commands.ts";
import { resolveChatModelSelectValues } from "../../lib/chat/model-select-state.ts";
import { captureChatOutboxAdmission } from "../../lib/chat/outbox-store.ts";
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
import { preparePaneSessionHandoff } from "./chat-pane-shared.ts";
import {
  captureChatCommandComposerRecovery,
  localCommandAttachmentRetention,
  restoreRejectedChatDelivery,
  retainsAttachment,
  submittedCommandScopeIsVisible,
} from "./chat-send-composer.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { canCreateChatSession, selectedChatSessionRow } from "./chat-state-route.ts";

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
  queuedCommandId,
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
  queuedCommandId?: string;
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
  if (!canCreateChatSession(state, queuedCommandId)) {
    setChatError(state, t("chat.sendErrors.newSessionBusy"));
    return false;
  }
  const currentAccess = readCreateAccess();
  if (!currentAccess.allowed) {
    setChatError(state, currentAccess.reason);
    return false;
  }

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
    const attachments = cloneChatAttachmentsForIndependentOwner(newCommandAttachments);
    const recovery = captureChatCommandComposerRecovery(
      state,
      resolveStoredUiConversationIdentity(state, previousSessionKey),
      { previousDraft: newCommandText, previousAttachments: attachments },
    );
    let retainedText = newCommandText;
    let retainedAttachments: readonly ChatAttachment[] = attachments;
    if (resetResult === "completed") {
      const handled = queuedCommandId ? Promise.withResolvers<void>() : undefined;
      const sending = state.handleSendChat(newCommandText, {
        attachmentsOverride: attachments,
        replyTargetOverride: null,
        queuedCommandId,
        onInputHandled: (remaining) => {
          retainedText = "";
          retainedAttachments = remaining;
          handled?.resolve();
        },
      });
      await (handled ? Promise.race([sending, handled.promise]) : sending);
    }
    if (retainedText || retainedAttachments.length) {
      if (
        signal.aborted ||
        !isCurrent() ||
        !submittedCommandScopeIsVisible(state, recovery) ||
        (recovery.owner && recovery.owner.resolveOwner() !== state)
      ) {
        releaseChatAttachmentPayloads(attachments);
        return false;
      }
      const command = parseSlashCommand(retainedText);
      const forwardsInlineHelp =
        command?.command.key === "help" &&
        (parseSlashCommand(newCommandText.trim().split(/\r?\n/u, 1)[0] ?? "")?.args ?? "") !== "";
      const localCommand =
        command?.command.executeLocal &&
        !forwardsInlineHelp &&
        !(command.command.key === "model" && shouldForwardModelCommandToServer(command.args));
      const admission = captureChatOutboxAdmission(state, previousSessionKey);
      const owner = chatOutboxOwner(state);
      const unused =
        command && localCommand
          ? retainedAttachments.filter((attachment) =>
              retainsAttachment(localCommandAttachmentRetention(command.command.key), attachment),
            )
          : [];
      const queued = owner.stage(state, admission.scope, {
        id: generateUUID(),
        text: retainedText,
        attachments: retainedAttachments.filter((attachment) => !unused.includes(attachment)),
        createdAt: Date.now(),
        sendState: "failed",
        sendError: state.chatError ?? undefined,
        ...admission.scope,
        routingSessionKey: resolveUiConversationIdentity(
          state,
          previousSessionKey,
          admission.scope.agentId,
        ).sessionKey,
        ...(command && localCommand
          ? { localCommandName: command.command.key, localCommandArgs: command.args }
          : {}),
      });
      if (
        !restoreRejectedChatDelivery(state, queued, {
          ...recovery.composer,
          previousDraft: retainedText,
          previousAttachments: [...retainedAttachments],
        })
      ) {
        const pending = [queued];
        if (unused.length) {
          pending.push(
            owner.stage(state, admission.scope, {
              ...queued,
              id: generateUUID(),
              createdAt: Date.now(),
              text: "",
              attachments: unused,
              localCommandName: undefined,
              localCommandArgs: undefined,
            }),
          );
        }
        for (const item of pending) {
          const result = owner.admit(state, admission, item);
          if (result !== "admitted" && result !== "unverified") {
            owner.keep(state, admission.scope, item, true);
          }
        }
      }
    }
    return true;
  }
  const nextSessionKey = await sessions.create(createParams, {
    signal,
  });
  if (signal.aborted || !isCurrent()) {
    return false;
  }
  if (
    !nextSessionKey ||
    state.sessionKey !== previousSessionKey ||
    !canCreateChatSession(state, queuedCommandId)
  ) {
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
  preparePaneSessionHandoff(context, paneId, nextSessionKey, {
    attachments: cloneChatAttachmentsForIndependentOwner([
      ...state.chatAttachments,
      ...newCommandAttachments,
    ]),
    draft: newCommandText ?? state.chatMessage,
    ...(!newCommandText && state.chatMentions?.length
      ? { mentions: state.chatMentions.map((mention) => ({ ...mention })) }
      : {}),
    ...(state.chatGoalDraftMode ? { goalMode: state.chatGoalDraftMode } : {}),
    ...(state.chatReplyTarget ? { replyTarget: state.chatReplyTarget } : {}),
    ...(newCommandText ? { send: true } : {}),
  });
  return true;
}
