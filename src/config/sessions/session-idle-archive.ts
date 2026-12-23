import { isAcpSessionKey, isSubagentSessionKey } from "../../sessions/session-key-utils.js";
import { isIncognitoSessionKey } from "../../shared/incognito-session-key.js";
import { finalDeliveriesSettled, resumableCronRun } from "./session-entry-patch-operation.js";
import { isCompletedRestartResumeSelection } from "./session-restart-resume-scope.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

export const IDLE_ARCHIVE_BUSY =
  "Cannot verify this chat is idle. Leave it open and retry after work finishes.";

export type IdleArchiveGuard = {
  sessionKey: string;
  sessionId: string;
  lifecycleRevision?: string;
  restartScope?: string;
};

export function isArchiveHelper(key: string, entry: SessionEntry): boolean {
  return Boolean(
    isAcpSessionKey(key) ||
    entry.acp ||
    entry.acpSessionBinding ||
    (entry.createdIndependently !== true &&
      (isSubagentSessionKey(key) ||
        entry.createdVia === "spawn" ||
        entry.completionOwnerSessionKey)),
  );
}

export function isSimpleArchiveTarget(key: string, entry: SessionEntry): boolean {
  return (
    !entry.initializationPending &&
    !entry.incognito &&
    !isIncognitoSessionKey(key) &&
    !isArchiveHelper(key, entry)
  );
}

export function assertIdleArchive(
  guard: IdleArchiveGuard,
  entry: SessionEntry | undefined,
  queued: boolean,
  children: Iterable<{ sessionKey: string; entry: SessionEntry }>,
) {
  const marker = entry?.resumeAfterRestart;
  const deliveries = entry?.pendingFinalDelivery?.deliveries;
  if (
    !entry ||
    !isSimpleArchiveTarget(guard.sessionKey, entry) ||
    entry.sessionId !== guard.sessionId ||
    entry.lifecycleRevision !== guard.lifecycleRevision ||
    (marker &&
      marker.scope === guard.restartScope &&
      !isCompletedRestartResumeSelection(entry, marker)) ||
    ((entry.mainRestartRecovery || (entry.lifecycleRunId && entry.status === undefined)) &&
      (marker ? marker.scope : entry.lifecycleRestartScope) === guard.restartScope) ||
    (entry.cronRunContinuation &&
      (entry.cronRunContinuation.basePersisted !== true ||
        !resumableCronRun(entry, guard.sessionId))) ||
    (entry.pendingFinalDelivery && !finalDeliveriesSettled(deliveries)) ||
    queued
  ) {
    throw new Error(IDLE_ARCHIVE_BUSY);
  }
  for (const child of children) {
    if (isArchiveHelper(child.sessionKey, child.entry)) {
      throw new Error(IDLE_ARCHIVE_BUSY);
    }
  }
}
