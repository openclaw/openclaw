/** Recovery attempts and the final correction share the run's cumulative transcript row. */
export function cliAssistantItemId(runId: string): string {
  return `cli-assistant:${runId}`;
}

/** Progress a failed attempt reported; keyed per model so each fallback attempt keeps its own row. */
export function cliFailedProgressItemId(runId: string, modelId: string): string {
  return `${cliAssistantItemId(runId)}:failed-progress:${modelId}`;
}

/** Completed native answers retain the same key for deduplication and transcript retries. */
export function cliInterimAssistantItemId(
  runId: string,
  nativeIdentity: { cliSessionId: string; externalId: string },
): string {
  return `${cliAssistantItemId(runId)}:interim:${nativeIdentity.cliSessionId}:${nativeIdentity.externalId}`;
}
