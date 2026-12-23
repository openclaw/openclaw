import { isSubagentSessionKey } from "../../sessions/session-key-utils.js";
import { isSubagentSessionRow } from "../../shared/session-list-visibility.js";
import { isCompletedRestartResumeSelection } from "./session-restart-resume-scope.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

export function isSubagent(sessionKey: string, entry: SessionEntry): boolean {
  return (
    entry.createdIndependently !== true &&
    (isSubagentSessionKey(sessionKey) ||
      (entry.createdVia === "spawn" &&
        Boolean(entry.completionOwnerSessionKey) &&
        isSubagentSessionRow(sessionKey, entry)))
  );
}

export function archiveParentKey(sessionKey: string, entry: SessionEntry): string | undefined {
  return isSubagent(sessionKey, entry) ? (entry.spawnedBy ?? entry.parentSessionKey) : undefined;
}

export const IDLE_ARCHIVE_BUSY =
  "Session or hidden helper is busy or changed. Wait for work to finish before archiving.";

export type IdleArchiveTarget = {
  sessionKey: string;
  sessionId: string;
  lifecycleRevision?: string;
};
export type IdleArchiveGuard = { targets: IdleArchiveTarget[]; restartScope?: string };

export function assertIdleArchive(
  guard: IdleArchiveGuard,
  read: (key: string) => SessionEntry | undefined,
  queued: (key: string, id: string) => boolean,
  children: (keys: string[]) => Iterable<{ sessionKey: string; entry: SessionEntry }>,
) {
  const expected = new Map(guard.targets.map((t) => [t.sessionKey, t]));
  const root = guard.targets[0];
  if (!root) {
    throw new Error(IDLE_ARCHIVE_BUSY);
  }
  const seen = new Set<string>();
  const pending = [root.sessionKey];
  while (pending.length) {
    const parents = pending.splice(0, 32);
    for (const key of parents) {
      seen.add(key);
      const target = expected.get(key);
      if (!target) {
        continue;
      }
      const entry = read(key);
      if (!entry) {
        throw new Error(IDLE_ARCHIVE_BUSY);
      }
      const marker = entry.resumeAfterRestart;
      if (
        entry.sessionId !== target.sessionId ||
        entry.lifecycleRevision !== target.lifecycleRevision ||
        (marker &&
          marker.scope === guard.restartScope &&
          !isCompletedRestartResumeSelection(entry, marker)) ||
        ((entry.mainRestartRecovery || (entry.lifecycleRunId && entry.status === undefined)) &&
          (marker ? marker.scope : entry.lifecycleRestartScope) === guard.restartScope) ||
        entry.pendingFinalDelivery?.deliveries?.some(
          (delivery) => delivery.state === "prepared" || delivery.state === "queued",
        ) ||
        queued(key, entry.sessionId)
      ) {
        throw new Error(IDLE_ARCHIVE_BUSY);
      }
      expected.delete(key);
    }
    for (const { sessionKey, entry } of children(parents)) {
      const parent = archiveParentKey(sessionKey, entry);
      if (parent && parents.includes(parent) && !seen.has(sessionKey)) {
        if (entry.archivedAt === undefined && !expected.has(sessionKey)) {
          throw new Error(IDLE_ARCHIVE_BUSY);
        }
        seen.add(sessionKey);
        pending.push(sessionKey);
      }
    }
  }
  if (expected.size) {
    throw new Error(IDLE_ARCHIVE_BUSY);
  }
}
