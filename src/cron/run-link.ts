const CRON_EXECUTION_ID_RE = /^cron:(.+):(\d+)$/u;

export function cronRunEntryMatchesLink(
  linkedRunId: string,
  entry: { jobId: string; runId?: string; sessionId?: string; runAtMs?: number },
): boolean {
  if (entry.runId === linkedRunId || entry.sessionId === linkedRunId) {
    return true;
  }
  const match = CRON_EXECUTION_ID_RE.exec(linkedRunId);
  return match !== null && match[1] === entry.jobId && entry.runAtMs === Number(match[2]);
}
