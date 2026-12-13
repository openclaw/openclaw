import type { SessionEntry } from "../config/sessions/types.js";

export function deriveSessionUnread(
  entry?: Pick<SessionEntry, "createdAt" | "lastReadAt" | "markedUnreadAt" | "lastActivityAt">,
): boolean {
  const unreadBaselineAt = entry?.lastReadAt ?? entry?.createdAt;
  return (
    entry?.markedUnreadAt !== undefined ||
    (unreadBaselineAt !== undefined && (entry?.lastActivityAt ?? 0) > unreadBaselineAt)
  );
}
