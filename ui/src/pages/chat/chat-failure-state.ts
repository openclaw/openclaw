export function chatFailureState(
  runId: string,
  recovery?: {
    failureActionsRunId?: string;
    runId?: string | null;
    runActive?: boolean;
    runWorking?: boolean;
  },
) {
  const busy = recovery?.runActive || recovery?.runWorking;
  if (runId === recovery?.failureActionsRunId) {
    return busy ? "busy" : "current";
  }
  return busy && recovery.runId === runId ? "busy" : "previous";
}
