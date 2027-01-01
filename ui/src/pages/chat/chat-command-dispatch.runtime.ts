import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import { t } from "../../i18n/index.ts";
import { registerChatCommandResultsEnglish } from "../../i18n/locales/en-chat-command-results.ts";
import type { ChatAttachment, ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { resolveCurrentUserIdentity } from "../../lib/chat/current-user-identity.ts";
import { outboxOwnerKey } from "../../lib/chat/outbox-owner-registry.ts";
import type { StoredChatOutbox } from "../../lib/chat/outbox-store-projection.ts";
import { chatOutboxDeliveryKey } from "../../lib/chat/outbox-store.ts";
import { formatUiError } from "../../lib/format-error.ts";
import {
  visibleDeliverySessionMatches,
  visibleSessionMatches,
} from "../../lib/sessions/navigation.ts";
import {
  isUiSelectedGlobalSessionKey,
  resolveStoredUiConversationIdentity,
  resolveUiSelectedGlobalAgentId,
  resolveUiDefaultAgentId,
} from "../../lib/sessions/session-key.ts";
import { uploadsEnabled, uploadsDisabledMessage } from "../../lib/uploads.ts";
import { releaseDisplacedChatAttachmentPayloads } from "./attachment-payload-store.ts";
import type { executeSlashCommand } from "./chat-command-executor.ts";
import {
  captureChatCommandTarget,
  dispatchChatSlashCommand,
  readChatCommandTargetAccess,
  currentSessionAccessSnapshot,
  isChatCommandConnectionCurrent,
  isChatCommandTargetCurrent,
  confirmConversationResetForCurrentSession,
  requireChatSessionAction,
  type ChatCommandAdmission,
  type ChatCommandDispatchResult,
  type ChatCommandHost,
  type ChatCommandTarget,
} from "./chat-commands.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import { setChatError } from "./chat-history-state.ts";
import type {
  ChatOutboxDrainDependencies,
  QueuedChatSendOptions,
  QueuedChatSendResult,
  StoredChatOutboxReadiness,
} from "./chat-outbox-drain.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { chatOutboxConversationKey, readChatOutboxLane } from "./chat-outbox-scopes.ts";
import { getChatPendingInputs } from "./chat-pending-inputs.ts";
import { removeQueuedMessage, updateQueuedMessage } from "./chat-queue.ts";
import {
  localCommandAttachmentRetention,
  restoreRejectedChatDelivery,
  retainsAttachment,
} from "./chat-send-composer.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import {
  chatSendHoldReason,
  storedChatSendHoldReason,
  chatOfflineQueueStorageError,
  surfaceChatDeliveryFailure,
} from "./chat-send-support.ts";
import { admitChatSubmission, publishChatSessionProjectionMessages } from "./history-merge.ts";
import { foldPastedTextAttachments } from "./pasted-text-card.ts";
import { adoptStartedChatRun } from "./run-lifecycle.ts";
import { scheduleChatScroll } from "./scroll.ts";
import { buildLocalUserMessage } from "./user-message-content.ts";

registerChatCommandResultsEnglish();

function isChatCommandModelCacheOwnerCurrent(
  host: ChatCommandHost,
  target: ChatCommandTarget,
): boolean {
  if (!isChatCommandConnectionCurrent(host, target)) {
    return false;
  }
  return (
    !isUiSelectedGlobalSessionKey(host, target.sessionKey) ||
    resolveUiSelectedGlobalAgentId(host) === target.agentId
  );
}

export async function dispatchCapturedChatSlashCommand(
  host: ChatCommandHost,
  name: string,
  args: string,
  attachments: readonly ChatAttachment[] | undefined,
  target: ChatCommandTarget | null,
  isCurrent: () => boolean,
  runId: string | undefined,
  request: ChatCommandAdmission | undefined,
): Promise<ChatCommandDispatchResult> {
  switch (name) {
    case "btw": {
      const input = foldPastedTextAttachments(args, attachments ?? []);
      const files = input.attachments.filter(
        (item) => !item.selectionAnnotation && !item.workContext && !item.browserAnnotation,
      );
      if (files.some((item) => item.recordedAudio)) {
        setChatError(host, t("chat.composer.recordingMainChatOnly"));
        return "failed";
      }
      if (
        input.attachments.some((item) => !item.selectionAnnotation && !item.workContext) &&
        !uploadsEnabled(host.uploadConfig)
      ) {
        setChatError(host, uploadsDisabledMessage());
        return "failed";
      }
      const opened = files.length
        ? await host.openSessionCompanion?.(input.text, files)
        : await host.openSessionCompanion?.(input.text);
      return opened === true ? "completed" : "failed";
    }
    case "new":
      if (!host.createChatSession) {
        setChatError(host, t("chat.commandResults.newUnavailable"));
        return "failed";
      }
      return (await host.createChatSession(args.trim() || undefined, attachments))
        ? "completed"
        : "cancelled";
    case "fork":
      if (!host.forkChatSession) {
        setChatError(host, t("chat.commandResults.forkUnavailable"));
        return "failed";
      }
      return host.forkChatSession(args.trim() || undefined);
    case "clear": {
      if (!requireChatSessionAction(host, "reset")) {
        return "failed";
      }
      if (!target) {
        return "failed";
      }
      const confirmation = await confirmConversationResetForCurrentSession(host);
      if (confirmation !== "confirmed") {
        return confirmation;
      }
      const { clearChatHistory } = await retryControlUiImport(
        () => import("./chat-history-clear.runtime.ts"),
      );
      if (!isCurrent() || !isChatCommandTargetCurrent(host, target)) {
        setChatError(host, t("chat.commandResults.connectionChanged"));
        return "failed";
      }
      if (!requireChatSessionAction(host, "reset")) {
        return "failed";
      }
      return clearChatHistory(host);
    }
    case "compact":
      if (!requireChatSessionAction(host, "compact")) {
        return "failed";
      }
      break;
    case "export-session": {
      if (args.trim()) {
        setChatError(host, t("chat.commandResults.exportPathUnsupported"));
        return "failed";
      }
      setChatError(host, null);
      const { sessionKey, currentSessionId } = host;
      const targetIsCurrent = () =>
        host.sessionKey === sessionKey &&
        host.currentSessionId === currentSessionId &&
        (!target || isChatCommandTargetCurrent(host, target));
      try {
        const result = await host.exportCurrentChat?.();
        if (!targetIsCurrent()) {
          return "cancelled";
        }
        if (result === "empty") {
          injectCommandResult(host, t("chat.commandResults.emptyExport"));
          scheduleChatScroll(host, false, false, { contentChanged: true });
        }
        return "completed";
      } catch (error) {
        if (targetIsCurrent()) {
          setChatError(host, formatUiError(error));
        }
        return "failed";
      }
    }
  }

  if (!target) {
    setChatError(host, t("chat.commandResults.notConnected"));
    injectCommandResult(host, t("chat.commandResults.cannotRunDisconnected", { name }));
    scheduleChatScroll(host, false, false, {
      contentChanged: true,
    });
    return "failed";
  }

  const targetIsCurrent = () => !request?.signal.aborted && isCurrent();
  const submittedAt = Date.now();
  let result: Awaited<ReturnType<typeof executeSlashCommand>>;
  try {
    const { executeSlashCommand } = await retryControlUiImport(
      () => import("./chat-command-executor.ts"),
    );
    if (!targetIsCurrent()) {
      return "failed";
    }
    result = await executeSlashCommand(target.client, target.sessionKey, name, args, {
      sessions: host.sessions,
      attachments,
      sessionAccessSnapshot: currentSessionAccessSnapshot(host),
      readSessionAccessSnapshot: () => currentSessionAccessSnapshot(host),
      isCurrent: targetIsCurrent,
      runRequest: request && runId ? { runId, signal: request.signal } : undefined,
      chatModelCatalog: host.chatModelCatalog,
      defaultAgentId: resolveUiDefaultAgentId(host),
      agentId: target.agentId,
      ownsModelOverride: () => isChatCommandModelCacheOwnerCurrent(host, target),
    });
  } catch (err) {
    if (targetIsCurrent()) {
      setChatError(host, formatUiError(err));
      injectCommandResult(host, t("chat.commandResults.failedUnexpectedly", { name }));
      scheduleChatScroll(host, false, false, {
        contentChanged: true,
      });
    }
    return "failed";
  } finally {
    request?.release();
  }

  if (result.content && targetIsCurrent()) {
    injectCommandResult(host, result.content);
  }
  if (result.failed) {
    if (targetIsCurrent()) {
      setChatError(host, result.content || t("chat.commandResults.failed", { name }));
      scheduleChatScroll(host, false, false, {
        contentChanged: Boolean(result.content),
      });
    }
    return "failed";
  }

  const pendingRunId = result.pendingInputRunId;
  if (pendingRunId && targetIsCurrent()) {
    const inputs = getChatPendingInputs(host)?.page.items;
    const message = buildLocalUserMessage(
      {
        text: args,
        sender:
          resolveCurrentUserIdentity(host.hello, target.client.instanceId, host.selfUser) ??
          undefined,
        attachments,
        runId: pendingRunId,
        queueMode: "steer",
        createdAt: submittedAt,
      },
      "available",
    );
    if (message && host.chatSubmissions) {
      const scope = resolveStoredUiConversationIdentity(host, target.sessionKey, target.agentId);
      const submission = host.chatSubmissions.retain({
        kind: "delivered",
        deliveryKey: chatOutboxDeliveryKey(host, scope, pendingRunId),
        owner: target.client,
        ...scope,
        sessionKey: target.sessionKey,
        sessionId: host.currentSessionId ?? undefined,
        pendingRunId,
        message,
      });
      admitChatSubmission(host, inputs, submission);
    }
  }

  if (result.trackRunId && targetIsCurrent()) {
    adoptStartedChatRun(host, result.trackRunId, submittedAt);
  }

  if (result.action === "refresh" && targetIsCurrent()) {
    await host.refreshCurrentChat?.();
  }

  if (targetIsCurrent()) {
    scheduleChatScroll(host, false, false, {
      contentChanged: Boolean(result.content || pendingRunId),
    });
  }
  return "completed";
}

function injectCommandResult(host: ChatCommandHost, content: string) {
  publishChatSessionProjectionMessages(host, [
    ...host.chatMessages,
    {
      role: "system",
      content,
      timestamp: Date.now(),
    },
  ]);
}

const UNCERTAIN_CLEAR_SUCCESSOR_ERROR =
  "A preceding /clear may have completed. Review the current conversation before retrying.";

export async function executeQueuedChatCommand(
  host: ChatHost,
  outbox: StoredChatOutbox,
  item: ChatQueueItem,
  state: {
    freshAdmissions: Set<string>;
    pendingOptions: Map<string, QueuedChatSendOptions>;
    outcomes: Map<string, QueuedChatSendResult>;
  },
  sendQueuedChatMessage: ChatOutboxDrainDependencies["sendQueuedChatMessage"],
  reconcileHead: () => Promise<StoredChatOutboxReadiness>,
): Promise<"continue" | "stop" | "blocked"> {
  const commandName = item.localCommandName!;
  const routingSessionKey = item.routingSessionKey;
  const route = routingSessionKey ?? outbox.sessionKey;
  const commandKey = chatOutboxConversationKey(host, outbox, item);
  const holdReason =
    routingSessionKey === undefined ? storedChatSendHoldReason : chatSendHoldReason;
  const ownerKey = outboxOwnerKey(host);
  const connectionIsCurrent = captureChatConnectionOwner(host);
  const ownerIsCurrent = () => connectionIsCurrent() && outboxOwnerKey(host) === ownerKey;
  const setCommandState = (sendState: ChatQueueItem["sendState"], sendError?: string) => {
    const updated = updateQueuedMessage(host, item.id, (entry) => ({
      ...entry,
      sendError,
      sendState,
    }));
    if (!updated) {
      surfaceChatDeliveryFailure(
        host,
        outbox.sessionKey,
        outbox.agentId,
        chatOfflineQueueStorageError(),
        {
          routingSessionKey,
          presentationSessionKey: route,
        },
      );
    }
    return updated;
  };
  const sendAsChatMessage = async (
    commandTarget: ChatCommandTarget,
  ): Promise<"continue" | "stop" | "blocked"> => {
    const currentAccess = readChatCommandTargetAccess(host, commandTarget);
    if (!currentAccess.allowed) {
      if (!setCommandState("failed", currentAccess.reason)) {
        return "stop";
      }
      setChatError(host, currentAccess.reason);
      return "blocked";
    }
    state.pendingOptions.set(item.id, {
      ...state.pendingOptions.get(item.id),
      target: commandTarget,
    });
    const result = await sendQueuedChatMessage(
      host,
      item.id,
      state.pendingOptions.get(item.id),
      outbox.sessionKey,
    );
    if (!ownerIsCurrent()) {
      return "stop";
    }
    state.outcomes.set(item.id, result);
    state.pendingOptions.delete(item.id);
    if (result === "storage-failed") {
      return "stop";
    }
    if (result !== "sent") {
      return "blocked";
    }
    return "continue";
  };
  if (!visibleSessionMatches(host, route, outbox.agentId)) {
    return "blocked";
  }
  chatOutboxOwner(host).syncHost(host);
  if (commandName === "reset") {
    const resetTarget = captureChatCommandTarget(host);
    if (!resetTarget) {
      setCommandState("failed", "The Gateway connection changed. Retry the command.");
      return "stop";
    }
    const initialAccess = readChatCommandTargetAccess(host, resetTarget);
    if (!initialAccess.allowed) {
      if (!setCommandState("failed", initialAccess.reason)) {
        return "stop";
      }
      setChatError(host, initialAccess.reason);
      return "blocked";
    }
    const confirmation = await confirmConversationResetForCurrentSession(host, {
      sessionKey: route,
      ...(outbox.agentId ? { agentId: outbox.agentId } : {}),
    });
    // Confirmation may outlive its connection or account; protect both cancellation and dispatch.
    if (!ownerIsCurrent()) {
      return "stop";
    }
    if (confirmation === "deferred") {
      return setCommandState("waiting-idle") ? "blocked" : "stop";
    }
    if (confirmation === "cancelled") {
      if (!chatOutboxOwner(host).remove(host, item.id)) {
        return "stop";
      }
      return "continue";
    }
    return sendAsChatMessage(resetTarget);
  }
  const target = captureChatCommandTarget(host);
  if (!target) {
    return "blocked";
  }
  const physicalSessionId = host.currentSessionId ?? null;
  // History recovery can finish after navigation or reconnect; it cannot retarget a command.
  const commandScopeIsCurrent = () =>
    isChatCommandTargetCurrent(host, target) &&
    outboxOwnerKey(host) === ownerKey &&
    (host.currentSessionId ?? null) === physicalSessionId &&
    visibleSessionMatches(host, route, outbox.agentId);
  const freshAdmission = state.freshAdmissions.delete(item.id);
  state.pendingOptions.delete(item.id);
  if (!freshAdmission) {
    const reconciled = await reconcileHead();
    if (!ownerIsCurrent()) {
      return "stop";
    }
    if (reconciled === "stop") {
      return "stop";
    }
    if (reconciled === "blocked") {
      return "blocked";
    }
    if (reconciled === "continue") {
      return "continue";
    }
  }
  if (!commandScopeIsCurrent()) {
    return "blocked";
  }
  if (holdReason(host, route, false, outbox.agentId)) {
    return "blocked";
  }
  if (commandName === "compact" && item.localCommandArgs) {
    return sendAsChatMessage(target);
  }
  const claimed = setCommandState("executing-command");
  if (!claimed) {
    return "stop";
  }
  const capturedCommandKey = target.sessionKey;
  const failCommand = (error: string, expose = false): boolean => {
    const updated = setCommandState("failed", error);
    if (updated && expose) {
      surfaceChatDeliveryFailure(host, outbox.sessionKey, outbox.agentId, error, {
        routingSessionKey,
        presentationSessionKey: capturedCommandKey,
      });
    }
    return updated !== null;
  };
  try {
    const dispatchResult = await dispatchChatSlashCommand(
      host,
      claimed.localCommandName ?? commandName,
      claimed.localCommandArgs ?? "",
      claimed.attachments,
    );
    if (!ownerIsCurrent()) {
      return "stop";
    }
    if (dispatchResult === "deferred") {
      return setCommandState("waiting-idle") ? "blocked" : "stop";
    }
    if (dispatchResult === "failed") {
      const commandStillCurrent = commandScopeIsCurrent();
      const error =
        (commandStillCurrent ? host.lastError : null) ?? `Command /${commandName} failed.`;
      const paneHidden = !visibleDeliverySessionMatches(
        host,
        outbox,
        routingSessionKey,
        capturedCommandKey,
      );
      return failCommand(error, !commandStillCurrent && paneHidden) ? "blocked" : "stop";
    }
    if (dispatchResult === "uncertain") {
      const currentOutbox = readChatOutboxLane(host, outbox);
      const currentIndex = currentOutbox?.queue.findIndex((entry) => entry.id === item.id) ?? -1;
      // Legacy rows name the stored destination, not every sibling in its shared bucket.
      const successor =
        currentIndex >= 0 && commandKey !== undefined
          ? currentOutbox?.queue
              .slice(currentIndex + 1)
              .find((entry) => chatOutboxConversationKey(host, outbox, entry) === commandKey)
          : undefined;
      if (
        successor &&
        !updateQueuedMessage(host, successor.id, (entry) => ({
          ...entry,
          sendError: UNCERTAIN_CLEAR_SUCCESSOR_ERROR,
          sendState: "held",
        }))
      ) {
        surfaceChatDeliveryFailure(
          host,
          outbox.sessionKey,
          outbox.agentId,
          chatOfflineQueueStorageError(),
          { routingSessionKey, presentationSessionKey: capturedCommandKey },
        );
        return "stop";
      }
    }
    const retention =
      dispatchResult === "completed" ? localCommandAttachmentRetention(commandName) : "all";
    const retainedAttachments = claimed.attachments?.filter((attachment) =>
      retainsAttachment(retention, attachment),
    );
    if (retainedAttachments?.length) {
      const retained = updateQueuedMessage(host, item.id, (entry) => ({
        ...entry,
        text: "",
        localCommandName: undefined,
        localCommandArgs: undefined,
        attachments: retainedAttachments,
        sendState: "failed",
        sendError: undefined,
      }));
      if (!retained) {
        return "stop";
      }
      releaseDisplacedChatAttachmentPayloads(claimed.attachments ?? [], [
        retainedAttachments,
        host.chatAttachments,
      ]);
      const restored = restoreRejectedChatDelivery(host, retained, {
        previousDraft: "",
        previousAttachments: retainedAttachments,
      });
      if (commandScopeIsCurrent()) {
        setChatError(host, null);
      }
      return restored && dispatchResult !== "uncertain" ? "continue" : "blocked";
    }
    if (removeQueuedMessage(host, item.id) !== "removed") {
      surfaceChatDeliveryFailure(
        host,
        outbox.sessionKey,
        outbox.agentId,
        chatOfflineQueueStorageError(),
        { routingSessionKey, presentationSessionKey: capturedCommandKey },
      );
      return "stop";
    }
    if (dispatchResult === "uncertain") {
      return "blocked";
    }
    if (commandScopeIsCurrent()) {
      setChatError(host, null);
    }
  } catch (err) {
    if (!ownerIsCurrent()) {
      return "stop";
    }
    failCommand(formatUiError(err), true);
    return "stop";
  }
  return "continue";
}
