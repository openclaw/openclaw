/** Recovery attempts and the final correction share the run's cumulative transcript row. */
export function cliAssistantItemId(runId: string): string {
  return `cli-assistant:${runId}`;
}

/** Completed native answers retain the same key for deduplication and transcript retries. */
export function cliInterimAssistantItemId(
  runId: string,
  nativeIdentity: { cliSessionId: string; externalId: string },
): string {
  return `${cliAssistantItemId(runId)}:interim:${nativeIdentity.cliSessionId}:${nativeIdentity.externalId}`;
}

/**
 * The usage-only row of a turn whose answer was delivered by the message tool. The runner and
 * the command transcript fallback share it, so a turn is accounted once whichever writes first.
 */
export function cliTurnUsageItemId(runId: string): string {
  return `cli-usage:${runId}`;
}
