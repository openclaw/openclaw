/**
 * Identify the exec process in a finalization-failure warning so an operator can
 * find the record that held the session open; PIDs and cleanup state alone go
 * stale by the time the log is read, and command text never belongs in logs.
 */
export function formatExecFinalizationFailureWarning(
  detail: string,
  identity: { processId: string; sessionKey?: string },
): string {
  const labels = [
    `exec: finalization after process failure failed (${detail.trim()})`,
    `process=${identity.processId}`,
  ];
  const sessionKey = identity.sessionKey?.trim();
  if (sessionKey) {
    labels.push(`session=${sessionKey}`);
  }
  return `${labels.join(" ")}.`;
}
