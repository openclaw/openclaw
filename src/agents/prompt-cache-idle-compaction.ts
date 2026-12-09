import type { SessionTranscriptRuntimeTarget } from "../config/sessions/session-accessor.types.js";
import {
  findSessionTranscriptPrefixAnchor,
  matchesSessionTranscriptAddress,
} from "../config/sessions/transcript-store-identity.js";
import type { PromptCacheIdleCompaction } from "./prompt-cache-keep-warm-candidates.js";
import { sessionManagerReadMessageAnchor } from "./sessions/session-manager-message-anchor.js";
import type { SessionEntry, SessionManager } from "./sessions/session-manager.js";

export function matchesIdleCompactionHistory(
  idle: PromptCacheIdleCompaction,
  scope: SessionTranscriptRuntimeTarget | undefined,
  manager: SessionManager,
  branch: readonly SessionEntry[],
): boolean {
  const anchorIndex = findSessionTranscriptPrefixAnchor(idle.source, {
    sessionId: manager.getSessionId(),
    version: manager.getTranscriptSnapshotVersion(),
    branch,
  });
  if (anchorIndex < 0) {
    return false;
  }
  if (!matchesSessionTranscriptAddress(scope, idle.source)) {
    const latestMessage = branch.findLast((entry) => entry.type === "message");
    const receipt = manager[sessionManagerReadMessageAnchor](latestMessage?.id);
    if (!matchesSessionTranscriptAddress(receipt, idle.source)) {
      return false;
    }
  }
  const firstKeptIndex = branch.findIndex((entry) => entry.id === idle.result.firstKeptEntryId);
  return (
    firstKeptIndex >= 0 &&
    firstKeptIndex <= anchorIndex &&
    !branch
      .slice(anchorIndex + 1)
      .some(
        (entry) =>
          entry.type === "compaction" ||
          entry.type === "reset" ||
          entry.type === "model_change" ||
          (entry.type === "message" && entry.message.role !== "user"),
      )
  );
}
