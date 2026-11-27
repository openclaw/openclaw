import { readSessionEntryReadOnlyInWorker } from "./session-entry-read-runtime.js";

/** Read committed reply-recovery custody for this execution and session incarnation. */
export async function hasSessionRestartResume(
  target: { agentId: string; sessionKey: string; storePath: string; sessionId: string },
  runId: string | undefined,
): Promise<boolean> {
  if (!runId) {
    return false;
  }
  const entry = await readSessionEntryReadOnlyInWorker({ ...target, readConsistency: "latest" });
  const marker = entry?.resumeAfterRestart;
  return (
    entry?.sessionId === target.sessionId &&
    marker?.resumeTurn !== false &&
    marker?.sourceRunId === runId
  );
}
