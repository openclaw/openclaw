import { readSessionMessageIdentity } from "@openclaw/gateway-client/browser";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { nativeHistoryMessageSourceId } from "../../lib/chat/history-message-identity.ts";
import {
  hasValidQueuedRoutingSessionKey,
  sameQueuedDeliveryVersion,
} from "../../lib/chat/outbox-store-codec.ts";
import { isSessionTurnOpen } from "../../lib/session-run-state.ts";
import { isCompletedAssistantReply } from "./chat-assistant-reply.ts";
import { historySessionId, type ChatHistoryResult } from "./chat-history-snapshot.ts";
import { loadChatHistory } from "./chat-history.ts";
import { chatOutboxItemMatchesPane } from "./chat-outbox-owner.projection.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { flushChatQueueForEvent } from "./chat-outbox-resume.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import { waitForQueuedChatHistory } from "./chat-send-queue-state.ts";
import { isQueuedMessageBeingEdited } from "./queued-message-edit.ts";

export async function retryStoppedDelivery(
  host: ChatHost,
  item: ChatQueueItem,
  current: () => boolean,
) {
  const { id } = item;
  const owner = chatOutboxOwner(host);
  if (
    !current() ||
    (host.chatLoading && !(await waitForQueuedChatHistory(host, item, host.sessionKey)))
  ) {
    return;
  }
  const { scheduleStoredChatOutboxDrain, chatOutboxDrainDependencies } = await retryControlUiImport(
    () => import("./chat-send-delivery.runtime.ts"),
  );
  const latest = owner.locate(host, id);
  if (!current() || !latest?.durable || !sameQueuedDeliveryVersion(latest.item, item)) {
    return;
  }
  await scheduleStoredChatOutboxDrain(host, latest.scope, chatOutboxDrainDependencies, id, {
    routingSessionKey: host.sessionKey,
    userInitiated: true,
    canDispatch: current,
    retryAbortedAttempt: item.retryAbortedAttempt,
  });
}

function confirmsPath(
  history: ChatHistoryResult,
  item: ChatQueueItem,
  leaf: string | null | undefined,
) {
  const run = item.sendRunId;
  const receipt = history.inputReceipts?.find((row) => row.runId === run);
  if (!run || receipt?.state !== "consumed") {
    return false;
  }
  if (leaf === item.expectedLeafEntryId) {
    return true;
  }
  const { messages, sessionInfo } = history;
  if (
    !leaf ||
    !messages ||
    sessionInfo?.activeLeafEntryId !== leaf ||
    sessionInfo.status !== "done" ||
    sessionInfo.lastRunId !== run ||
    !receipt.consumedByEventId
  ) {
    return false;
  }
  const reply = messages.at(-1);
  const input = readSessionMessageIdentity(messages.at(-2));
  const answer = readSessionMessageIdentity(reply);
  return (
    nativeHistoryMessageSourceId(messages.at(-3)) === item.expectedLeafEntryId &&
    input?.role === "user" &&
    !input.isImported &&
    input.id === receipt.consumedByEventId &&
    (input.idempotencyKey === run || input.idempotencyKey === run + ":user") &&
    answer?.role === "assistant" &&
    !answer.isImported &&
    answer.id === leaf &&
    answer.runId === run &&
    isCompletedAssistantReply(reply, run)
  );
}

export async function checkChatDelivery(
  host: ChatHost,
  item: ChatQueueItem,
  current: () => boolean,
) {
  const owner = chatOutboxOwner(host);
  const located = owner.locate(host, item.id);
  if (!located || !hasValidQueuedRoutingSessionKey(item, located.scope)) {
    return;
  }
  const ownsTarget = () =>
    current() &&
    chatOutboxOwner(host) === owner &&
    host.currentSessionId === item.sessionId &&
    chatOutboxItemMatchesPane(host, located.scope, item);
  if (!ownsTarget() || !host.chatQueue.includes(item)) {
    return;
  }
  const leaf = host.chatDisplayedLeafEntryId;
  const next = host.chatQueue.find(
    (row) =>
      row.sendState === "waiting-idle" && chatOutboxItemMatchesPane(host, located.scope, row),
  );
  const history = await loadChatHistory(host, { reconcileBeforeSend: true });
  if (
    !next ||
    !ownsTarget() ||
    leaf !== item.expectedLeafEntryId ||
    history?.sessionInfo?.hasActiveRun !== false ||
    historySessionId(history) !== item.sessionId ||
    history.inFlightRun ||
    history.sessionInfo.activeRunIds?.length ||
    isSessionTurnOpen(history.sessionInfo) ||
    owner.locate(host, item.id)
  ) {
    return;
  }
  const queued = owner.locate(host, next.id);
  if (
    queued &&
    sameQueuedDeliveryVersion(queued.item, next) &&
    !isQueuedMessageBeingEdited(host, next.id) &&
    confirmsPath(history, item, host.chatDisplayedLeafEntryId)
  ) {
    await flushChatQueueForEvent(host);
  }
}
