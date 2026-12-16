import type { InternalSessionEntry as SessionEntry } from "./types.js";

export function isUnsharedTerminalTarget(entry: SessionEntry): boolean {
  return (
    !entry.incognito &&
    !entry.publicShare &&
    !entry.groupId &&
    !entry.groupChannel &&
    (!entry.chatType || entry.chatType === "direct") &&
    !entry.initializationPending &&
    !entry.acp &&
    !entry.subagentRole &&
    !entry.cronRunContinuation &&
    (!entry.visibility || entry.visibility === "draft") &&
    (entry.participantCount ?? entry.participants?.length ?? 0) ===
      (entry.participants?.length ?? 0) &&
    (entry.participants?.length ?? 0) <= 1
  );
}
