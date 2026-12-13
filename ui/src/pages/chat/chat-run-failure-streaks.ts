import type { ChatItem } from "../../lib/chat/chat-types.ts";
import { isRealUserInput } from "../../lib/chat/message-normalizer.ts";

/** Keep the latest matching failure without changing transcript or intervening rows. */
export function projectRunFailureStreaks(items: ChatItem[]): ChatItem[] {
  // Walk backward so a superseded notice can be skipped without splicing the list.
  const result: ChatItem[] = [];
  result.length = items.length;
  let start = items.length;
  let seenRunIds: Set<string> | undefined;
  let latest: Extract<ChatItem, { kind: "notice" }> | undefined;
  let latestIndex = 0;
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index]!;
    if (item.kind === "message" && isRealUserInput(item.message)) {
      latest = undefined;
    } else if (item.kind === "notice" && item.runError) {
      // Replay of the same terminal receipt is not another failed reply.
      seenRunIds ??= new Set();
      if (seenRunIds.has(item.runError.runId)) {
        continue;
      }
      seenRunIds.add(item.runError.runId);
      if (
        latest?.runError?.summary === item.runError.summary &&
        latest.runError.presentation?.title === item.runError.presentation?.title &&
        latest.runError.presentation?.description === item.runError.presentation?.description
      ) {
        latest = { ...latest, repeatCount: (latest.repeatCount ?? 1) + (item.repeatCount ?? 1) };
        result[latestIndex] = latest;
        continue;
      }
      latest = item;
      latestIndex = start - 1;
    }
    result[--start] = item;
  }
  return result.slice(start);
}
