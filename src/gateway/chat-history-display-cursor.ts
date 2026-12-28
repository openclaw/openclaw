import { randomUUID } from "node:crypto";
import { sha256StableValue } from "@openclaw/normalization-core/node-crypto";
import { transcriptDisplayRevision } from "../chat/transcript-display-position.js";
import type { ChatHistoryPage } from "../config/sessions/session-history-types.js";
import { readUserProfileVersion } from "../state/user-profile-events.js";

// Profile/link edits change cached messages without a transcript event. The
// process identity also prevents a restarted revision counter reusing a cursor.
const displayCursorEpoch = randomUUID();

/** A display cache key, never authority; stale cursors use the existing page reset. */
export function createChatHistoryDisplayCursor() {
  // A profile change during an admitted read is picked up by the next request.
  const prefix = "history-display:" + displayCursorEpoch + ":" + readUserProfileVersion() + ":";
  const write = (cursor?: string) => (cursor ? { deltaCursor: prefix + cursor } : {});
  return {
    // Backscroll and cursorless tails must agree even when only the tail supports deltas.
    page: (sessionId: string | undefined, page: ChatHistoryPage, supportsDelta: boolean) => ({
      ...write(supportsDelta ? page.deltaCursor : undefined),
      displayRevision: page.nativeSource
        ? transcriptDisplayRevision(
            sha256StableValue([sessionId, page.nativeSource]).digest,
            sha256StableValue(prefix).digest,
          )
        : undefined,
    }),
    // Empty is an invalid raw cursor: the transcript reader already returns reset.
    read: (cursor: string) => (cursor.startsWith(prefix) ? cursor.slice(prefix.length) : ""),
    write,
  };
}
