import type { InternalSessionEntry as SessionEntry } from "./types.js";

export function isRecoverableTerminalSessionStatus(
  status: SessionEntry["status"] | undefined,
): boolean {
  return status === "failed" || status === "timeout" || status === "killed";
}

export function recoverTerminalSessionEntryForVisibleTurn(entry: SessionEntry): SessionEntry {
  return {
    ...entry,
    status: undefined,
    lifecycleRunId: undefined,
    lastRunId: undefined,
    startedAt: undefined,
    endedAt: undefined,
    runtimeMs: undefined,
    lastRunError: undefined,
    suppressErrorNotice: undefined,
    abortedLastRun: undefined,
  };
}

export function matchesLiveRunId(registered: string, requested: string): boolean {
  return registered === requested;
}

export function matchesPersistedClientRunId(stored: string, wire: string): boolean {
  return matchesLiveRunId(stored, wire) || stored === wire.trim();
}

export function samePersistedSessionRun(
  before: SessionEntry | undefined,
  after: SessionEntry | undefined,
): boolean {
  return (
    before === after ||
    (before?.sessionId === after?.sessionId &&
      before?.lastRunId === after?.lastRunId &&
      before?.lifecycleRunId === after?.lifecycleRunId &&
      before?.status === after?.status &&
      before?.startedAt === after?.startedAt &&
      before?.endedAt === after?.endedAt)
  );
}
