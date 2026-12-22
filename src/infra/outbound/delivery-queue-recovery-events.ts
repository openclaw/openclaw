import { OUTBOUND_DELIVERY_LOG_SCOPE } from "./deliver-log.js";
import { buildPayloadSummary } from "./deliver-payload.js";
import { type OutboundDeliveryResult } from "./deliver-types.js";
import { type QueuedDelivery } from "./delivery-queue-storage.js";
import { createOutboundMessageSentEmitter, type MessageSentEvent } from "./message-sent-hook.js";
import { acceptedPreparedOutboundEntries } from "./prepared-batch.js";

export function emitRecoveredMessageSentEvents(
  entry: QueuedDelivery,
  events: readonly MessageSentEvent[],
): void {
  const { emitMessageSent } = createOutboundMessageSentEmitter(entry, OUTBOUND_DELIVERY_LOG_SCOPE);
  for (const event of events) {
    emitMessageSent(event);
  }
}

export type IndexedMessageSentEvent = {
  sourceIndex: number;
  event: MessageSentEvent;
};

export function emitRecoveredTerminalEvents(
  entry: QueuedDelivery,
  outcome:
    | { result: OutboundDeliveryResult }
    | { error: string; collected?: readonly IndexedMessageSentEvent[] },
): void {
  if (entry.legacyPreparedContentUnavailable) {
    return;
  }
  // Rendering can suppress an accepted payload before later payloads settle.
  // Source indices keep a gap from duplicating or misattributing events.
  const collectedBySourceIndex =
    "error" in outcome
      ? new Map(
          (outcome.collected ?? []).map(({ sourceIndex, event }) => [sourceIndex, event] as const),
        )
      : undefined;
  const preparedEntries = acceptedPreparedOutboundEntries(entry.preparedBatch);
  let messageIds: readonly (string | undefined)[] = [];
  if ("result" in outcome) {
    if (preparedEntries.length === 0) {
      return;
    }
    const { result } = outcome;
    const receiptMessageIds = result.receipt?.parts.length
      ? result.receipt.parts
          .toSorted((left, right) => left.index - right.index)
          .map((part) => part.platformMessageId)
      : result.receipt?.platformMessageIds;
    messageIds =
      preparedEntries.length === 1
        ? [result.messageId || receiptMessageIds?.[0]]
        : receiptMessageIds?.length === preparedEntries.length
          ? receiptMessageIds
          : [];
  }
  emitRecoveredMessageSentEvents(
    entry,
    preparedEntries.map((prepared, index) => {
      const summary = buildPayloadSummary(prepared.payload);
      const content = summary.hookContent ?? summary.text;
      if ("error" in outcome) {
        return (
          collectedBySourceIndex?.get(prepared.sourceIndex) ?? {
            success: false,
            content,
            error: outcome.error,
          }
        );
      }
      const messageId = messageIds[index];
      const event: MessageSentEvent = { success: true, content };
      if (messageId) {
        event.messageId = messageId;
      }
      return event;
    }),
  );
}
