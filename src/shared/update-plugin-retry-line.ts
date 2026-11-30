/** Persisted plugin advice and summary recognition share this exact wording. */
export function formatUpdatePluginRetryLine(nextAction: string, activation = false): string {
  return `Run \`${nextAction}\` to retry${activation ? " activation" : ""}.`;
}
