import type { ChatSubmissionOrder } from "../../app/chat-submissions.ts";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import { t } from "../../i18n/index.ts";
import { registerChatCommandResultsEnglish } from "../../i18n/locales/en-chat-command-results.ts";
import type { ChatAttachment } from "../../lib/chat/chat-types.ts";
import { resolveCurrentUserIdentity } from "../../lib/chat/current-user-identity.ts";
import { chatOutboxDeliveryKey } from "../../lib/chat/outbox-store.ts";
import { formatUiError } from "../../lib/format-error.ts";
import {
  isUiSelectedGlobalSessionKey,
  resolveUiConversationIdentity,
  resolveUiSelectedGlobalAgentId,
  resolveUiDefaultAgentId,
} from "../../lib/sessions/session-key.ts";
import type { executeSlashCommand } from "./chat-command-executor.ts";
import {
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
import { setChatError } from "./chat-history-state.ts";
import { getChatPendingInputs } from "./chat-pending-inputs.ts";
import { admitChatSubmission, publishChatSessionProjectionMessages } from "./history-merge.ts";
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
  requestOrder: ChatSubmissionOrder | undefined,
): Promise<ChatCommandDispatchResult> {
  switch (name) {
    case "new":
      if (!host.createChatSession) {
        setChatError(host, t("chat.commandResults.newUnavailable"));
        return "failed";
      }
      return (await host.createChatSession()) ? "completed" : "cancelled";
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
    if (requestOrder && host.chatRunId && host.chatRunId !== pendingRunId) {
      requestOrder.targetRunId ??= host.chatRunId;
    }
    const message = buildLocalUserMessage(
      {
        text: args,
        sender:
          resolveCurrentUserIdentity(host.hello, target.client.instanceId, host.selfUser) ??
          undefined,
        attachments,
        runId: pendingRunId,
        steerTargetRunId: requestOrder?.targetRunId,
        queueMode: "steer",
        createdAt: submittedAt,
      },
      "available",
    );
    if (message && host.chatSubmissions) {
      const scope = resolveUiConversationIdentity(host, target.sessionKey, target.agentId);
      const submission = host.chatSubmissions.retain({
        kind: "delivered",
        deliveryKey: chatOutboxDeliveryKey(host, scope, pendingRunId),
        requestOrder,
        owner: target.client,
        ...scope,
        sessionId: host.currentSessionId ?? undefined,
        pendingRunId,
        message,
      });
      admitChatSubmission(host, inputs, submission);
    }
  }

  if (result.trackRunId && targetIsCurrent()) {
    host.chatRunId = result.trackRunId;
    host.chatStream = "";
    host.chatSending = false;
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
