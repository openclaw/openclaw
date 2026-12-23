import type { SessionEntry } from "./types.js";

export const ARCHIVE_UNDO_CHANGED =
  "This Archive Undo is no longer current. Refresh the thread before restoring it.";
export type SessionArchiveUndoIntent =
  | { kind: "invalidate" }
  | { kind: "archive" | "undo"; digest: string; expiresAt: number };

const ARCHIVE_UNDO_REQUEST_FIELDS = new Set([
  "archived",
  "requireIdle",
  "requestArchiveUndo",
  "archiveUndoToken",
  "key",
  "agentId",
  "expectedSessionId",
  "expectedLifecycleRevision",
]);

export function isArchiveUndoRequestShape(
  patch: object,
  targets: readonly { expectedSessionId?: string }[],
): boolean {
  const allowed = (value: object) =>
    Object.keys(value).every((key) => ARCHIVE_UNDO_REQUEST_FIELDS.has(key));
  return allowed(patch) && targets.every((target) => target.expectedSessionId && allowed(target));
}

export function isArchivedOccurrenceRestore(patch: {
  archived?: boolean;
  expectedSessionId?: string;
}): boolean {
  return Boolean(patch.expectedSessionId) && patch.archived === false;
}

export function isSameSessionOccurrence(
  committed: Pick<SessionEntry, "sessionId" | "lifecycleRevision">,
  projected: Pick<SessionEntry, "sessionId" | "lifecycleRevision">,
): boolean {
  return (
    committed.sessionId === projected.sessionId &&
    committed.lifecycleRevision === projected.lifecycleRevision
  );
}
