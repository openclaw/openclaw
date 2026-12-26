import { readSessionMessageSequence } from "@openclaw/gateway-client/browser";
import { isChatHistoryEntryVisible } from "./chat-thread-facts.ts";
import { persistedMessageEntryId, talkInputKey } from "./chat-thread-item-identity.ts";
import { createTranscriptMemo } from "./components/chat-transcript-memo.ts";

const historyAnchors = createTranscriptMemo<{
  anchors: Map<string, string | null>;
  sequences: Map<string, number>;
  firstSeq: number | null;
}>();

export function savedMessageIndex(messages: readonly unknown[]) {
  return historyAnchors(messages, [], () => {
    // Keep the saved ID for reconciliation, but place live speech at the
    // preceding visible entry when Chat filters that ID out of history.
    const anchors = new Map<string, string | null>();
    const sequences = new Map<string, number>();
    let firstSeq: number | null = null;
    let previous: string | null = null;
    for (const [index, id] of messages.map(persistedMessageEntryId).entries()) {
      const seq = readSessionMessageSequence(messages[index]);
      if (seq !== null) {
        firstSeq = Math.min(firstSeq ?? seq, seq);
        if (id) {
          sequences.set(id, seq);
        }
      }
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
    return { anchors, sequences, firstSeq };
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
  for (const id of savedMessageIndex(messages).anchors.keys()) {
    if (id === anchor) {
      return previous;
    }
    if (rows.has(id)) {
      previous = id;
    }
  }
  return anchor;
}
