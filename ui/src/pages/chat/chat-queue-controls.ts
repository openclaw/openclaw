import { t } from "../../i18n/index.ts";
import { isRealUserInput } from "../../lib/chat/message-normalizer.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import { withdrawQueuedChatInput } from "./chat-history-actions.ts";
import { setChatError } from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import { flushChatQueueForEvent } from "./chat-outbox-resume.ts";
import { getChatPendingInputs } from "./chat-pending-inputs.ts";
import type { ChatPendingInputView } from "./chat-pending-inputs.types.ts";
import { isQueuedSendInlineState } from "./chat-progress.ts";
import { parkedChatQueueRows, setChatQueuePaused } from "./chat-queue-pause.ts";
import { removeQueuedMessage } from "./chat-queue.ts";
import { patchGatewayQueue } from "./chat-send-actions.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import { chatOfflineQueueStorageError } from "./chat-send-support.ts";
import { isQueuedMessageBeingEdited } from "./queued-message-edit.ts";

export async function resumeChatQueue(host: ChatHost): Promise<void> {
  if (!setChatQueuePaused(host, false)) {
    setChatError(host, t("chat.queue.pauseNotSaved"));
  }
  const flushing = flushChatQueueForEvent(host);
  const view = getChatPendingInputs(host);
  const current = captureChatConnectionOwner(host, false);
  if (!view?.queuedInputs.some((input) => input.paused)) {
    return flushing;
  }
  const cleared = view.clearing ? await view.clearing : true;
  if (cleared && current() && getChatPendingInputs(host) === view) {
    void patchGatewayQueue(host, view, { queuePausedAt: null });
  }
  return flushing;
}

async function clearGatewayQueue(host: ChatHost, view: ChatPendingInputView): Promise<boolean> {
  const { client } = host;
  if (!client || !host.connected) {
    return false;
  }
  const connected = captureChatConnectionOwner(host, false);
  const current = () => connected() && getChatPendingInputs(host) === view;
  const beingEdited = (input: { id: string }) =>
    isQueuedMessageBeingEdited(host, `pending-input:${input.id}`);
  const editedAtStart = new Set(view.queuedInputs.filter(beingEdited).map((input) => input.id));
  const waiting: ChatPendingInputView["queuedInputs"] = [];
  let pendingBefore: number | undefined;
  try {
    do {
      const { sessionId, pendingInputs } = await client.request<{
        sessionId?: string;
        pendingInputs?: ChatPendingInputView["page"];
      }>("chat.history", {
        sessionKey: view.sessionKey,
        agentId: view.agentId,
        limit: 20,
        maxBytes: 8 * 1024,
        toolResultMaxChars: 2_000,
        ...(pendingBefore === undefined ? {} : { pendingBefore }),
      });
      if (!current() || sessionId !== view.sessionId || !pendingInputs) {
        return false;
      }
      waiting.push(...pendingInputs.items.filter((input) => input.queued));
      pendingBefore = pendingInputs.nextBefore;
    } while (pendingBefore !== undefined);
  } catch (error) {
    if (current()) {
      setChatError(host, formatUiError(error));
    }
    return false;
  }
  const withdrawn = await Promise.all(
    waiting
      .filter(
        (input) =>
          input.paused &&
          isRealUserInput(input.message) &&
          !editedAtStart.has(input.id) &&
          !beingEdited(input),
      )
      .map((input) => withdrawQueuedChatInput(host, view, input, false)),
  );
  if (current()) {
    void loadChatHistory(host, { supersedeInFlight: true });
  }
  return withdrawn.every(Boolean);
}

export function clearChatQueue(host: ChatHost): void {
  const view = getChatPendingInputs(host);
  if (view && !view.clearing) {
    view.clearing = clearGatewayQueue(host, view).finally(() => {
      view.clearing = undefined;
    });
  }
  const parked = parkedChatQueueRows(host);
  for (const item of host.chatQueue) {
    if (
      (item.paused || parked?.has(item.id)) &&
      !isQueuedSendInlineState(item) &&
      !isQueuedMessageBeingEdited(host, item.id) &&
      removeQueuedMessage(host, item.id, { discard: true }) === "rejected"
    ) {
      setChatError(host, chatOfflineQueueStorageError());
    }
  }
}
