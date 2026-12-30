import type { Virtualizer } from "@tanstack/virtual-core";
import { maxTranscriptScrollOffset } from "./chat-transcript-geometry.ts";

export function activeTranscriptMessageId(
  scrollElement: HTMLDivElement | null,
  virtualizer: Virtualizer<HTMLDivElement, HTMLElement>,
  messageIds: readonly string[],
  messageRowKeysById: ReadonlyMap<string, string>,
  rowIndexesByKey: ReadonlyMap<string, number>,
): string | null {
  if (!scrollElement || messageIds.length === 0) {
    return null;
  }
  const maxOffset = maxTranscriptScrollOffset(scrollElement);
  if (maxOffset !== null && Math.abs(maxOffset - scrollElement.scrollTop) <= 1) {
    return messageIds.findLast((messageId) => messageRowKeysById.has(messageId)) ?? null;
  }
  const activeRow = virtualizer.getVirtualItemForOffset(
    scrollElement.scrollTop + scrollElement.clientHeight * 0.5,
  );
  if (!activeRow) {
    return null;
  }
  let precedingId: string | null = null;
  for (const messageId of messageIds) {
    const rowKey = messageRowKeysById.get(messageId);
    const rowIndex = rowKey ? rowIndexesByKey.get(rowKey) : undefined;
    if (rowIndex === undefined) {
      continue;
    }
    if (rowIndex > activeRow.index) {
      return precedingId ?? messageId;
    }
    precedingId = messageId;
  }
  return precedingId;
}
