import { isChatHistoryEntryVisible } from "./chat-thread-facts.ts";
import { persistedMessageEntryId, talkInputKey } from "./chat-thread-item-identity.ts";
import { createTranscriptMemo } from "./components/chat-transcript-memo.ts";

const historyAnchors = createTranscriptMemo<Map<string, string | null>>();

export function savedMessageAnchors(messages: readonly unknown[]) {
  return historyAnchors(messages, [], () => {
    // Keep the saved ID for reconciliation, but place live speech at the
    // preceding visible entry when Chat filters that ID out of history.
    const anchors = new Map<string, string | null>();
    let previous: string | null = null;
    for (const [index, id] of messages.map(persistedMessageEntryId).entries()) {
      if (id) {
        if (isChatHistoryEntryVisible(messages[index])) {
          previous = id;
        }
        anchors.set(id, previous);
      }
      const input = talkInputKey(messages[index]);
      if (input) {
        anchors.set(input, id ? previous : input);
      }
    }
    return anchors;
  });
}

// A repeated fallback or late handoff reason has no row of its own. Resolve
// it the same way before grouping messages and when placing a caption.
export function resolveTalkRowAnchor(
  messages: readonly unknown[],
  anchor: string,
  rows: Pick<ReadonlySet<string>, "has">,
): string | null {
  if (rows.has(anchor)) {
    return anchor;
  }
  let previous: string | null = null;
  for (const id of savedMessageAnchors(messages).keys()) {
    if (id === anchor) {
      return previous;
    }
    if (rows.has(id)) {
      previous = id;
    }
  }
  return anchor;
}
