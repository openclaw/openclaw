import { resolveGlobalMap } from "../shared/global-singleton.js";

type ActiveSessionForShutdown = {
  sessionKey: string;
  sessionId: string;
  storePath: string;
  sessionFile?: string;
  agentId: string;
  privateSession?: boolean;
};

const trackedSessions = resolveGlobalMap<string, ActiveSessionForShutdown>(
  Symbol.for("openclaw.activeSessionsForShutdown"),
  "close-and-restart",
);

export function noteActiveSessionForShutdown(entry: ActiveSessionForShutdown): void {
  if (!entry.sessionId) {
    return;
  }
  trackedSessions.set(entry.sessionId, entry);
}

export function forgetActiveSessionForShutdown(sessionId: string | undefined): void {
  if (!sessionId) {
    return;
  }
  trackedSessions.delete(sessionId);
}

export function listActiveSessionsForShutdown(): ActiveSessionForShutdown[] {
  return Array.from(trackedSessions.values());
}
