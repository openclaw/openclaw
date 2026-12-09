import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import { t } from "../../i18n/index.ts";
import type { ChatAttachment } from "../../lib/chat/chat-types.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { clampText } from "../../lib/format.ts";
import {
  isUiSelectedGlobalSessionKey,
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
import { clearChatHistory } from "./chat-history-actions.ts";
import { CHAT_RESIDENT_WEIGHT_TARGET, messageWeight } from "./chat-history-cost.ts";
import { readChatHistoryStartCapability, setChatError } from "./chat-history-state.ts";
import { getChatPendingInputs } from "./chat-pending-inputs.ts";
import { readChatQueueForScope } from "./chat-queue.ts";
import { reduceChatSessionProjection } from "./history-merge.ts";
import { scheduleChatScroll } from "./scroll.ts";

function isChatCommandModelCacheOwnerCurrent(
  host: ChatCommandHost,
  target: ChatCommandTarget,
): boolean {
  if (!isChatCommandConnectionCurrent(host, target)) {
    return false;
  }
  // The selected-agent global session shares one UI cache key across agents.
  // Keep delayed results out when that selection changes on the same Gateway.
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

  if (result.trackRunId && targetIsCurrent()) {
    host.chatRunId = result.trackRunId;
    host.chatStream = "";
    host.chatSending = false;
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

  if (result.action === "refresh" && targetIsCurrent()) {
    await host.refreshCurrentChat?.();
  }

  if (targetIsCurrent()) {
    scheduleChatScroll(host, false, false, {
      contentChanged: Boolean(result.content),
    });
  }
  return "completed";
}

function injectCommandResult(host: ChatCommandHost, content: string) {
  const storage = { available: false };
  const queued = readChatQueueForScope(host, host.sessionKey, undefined, storage);
  // Gateway custody can precede transcript publication without joining the local queue.
  // A paged or unavailable view cannot establish absence for start placement.
  const pending = getChatPendingInputs(host);
  const emptySource =
    storage.available &&
    pending &&
    pending.before === undefined &&
    !pending.loading &&
    !pending.error &&
    pending.page.total === 0 &&
    pending.page.items.length === 0 &&
    pending.queuedCount === 0 &&
    pending.queuedInputs.length === 0 &&
    !queued.some((item) => !item.localCommandName) &&
    !host.chatSending &&
    !host.chatRunId &&
    !host.hasPendingInitialTurn?.(host.sessionKey)
      ? readChatHistoryStartCapability(host)
      : undefined;
  reduceChatSessionProjection(
    host,
    {
      type: "localOutput",
      message: boundChatLocalOutput({
        role: "system",
        content,
        timestamp: Date.now(),
      }),
    },
    { emptySource },
  );
}

/** Local text can be clipped; it must never borrow the intrinsic native-source exemption. */
export function boundChatLocalOutput<T extends { content: string }>(message: T): T {
  if (messageWeight(message) + 1 <= CHAT_RESIDENT_WEIGHT_TARGET) {
    return message;
  }
  let low = 0;
  let high = message.content.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const candidate = { ...message, content: clampText(message.content, middle) };
    if (messageWeight(candidate) + 1 <= CHAT_RESIDENT_WEIGHT_TARGET) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return { ...message, content: clampText(message.content, low) };
}
