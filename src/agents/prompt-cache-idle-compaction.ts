import type { SessionTranscriptRuntimeTarget } from "../config/sessions/session-accessor.types.js";
import { readActiveTranscriptEntryAnchorAsync } from "../config/sessions/session-transcript-anchor-read.js";
import { matchesSessionTranscriptAddress } from "../config/sessions/transcript-store-identity.js";
import type { PromptCacheIdleCompaction } from "./prompt-cache-keep-warm-candidates.js";
import { sessionManagerReadMessageAnchor } from "./sessions/session-manager-message-anchor.js";
import type { SessionEntry, SessionManager } from "./sessions/session-manager.js";

export async function resolveIdleCompactionSource(
  idle: PromptCacheIdleCompaction,
  manager: SessionManager,
  signal?: AbortSignal,
) {
  const scope = manager.getSessionTarget();
  if (matchesSessionTranscriptAddress(scope, idle.source)) {
    return scope;
  }
  const lastMessage = manager.getBranch().findLast((entry) => entry.type === "message");
  const receipt = manager[sessionManagerReadMessageAnchor](lastMessage?.id);
  if (matchesSessionTranscriptAddress(receipt, idle.source)) {
    return receipt;
  }
  return scope
    ? await readActiveTranscriptEntryAnchorAsync({ ...scope, entryId: idle.source.entryId }, signal)
    : undefined;
}

export function matchesIdleCompactionHistory(
  idle: PromptCacheIdleCompaction,
  scope: SessionTranscriptRuntimeTarget | undefined,
  manager: SessionManager,
  branch: readonly SessionEntry[],
): boolean {
  if (
    manager.getSessionId() !== idle.source.sessionId ||
    manager.getTranscriptSnapshotVersion()?.generation !== idle.source.generation
  ) {
    return false;
  }
  if (!matchesSessionTranscriptAddress(scope, idle.source)) {
    const latestMessage = branch.findLast((entry) => entry.type === "message");
    const receipt = manager[sessionManagerReadMessageAnchor](latestMessage?.id);
    if (!matchesSessionTranscriptAddress(receipt, idle.source)) {
      return false;
    }
  }
  const anchorIndex = branch.findIndex((entry) => entry.id === idle.source.entryId);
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
