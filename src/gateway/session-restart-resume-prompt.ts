export const GATEWAY_RESTART_RESUME_TEXT =
  "The Gateway restarted while you were working. Resume your work: check the current state of anything that was in progress (files, processes, subagents, external actions) before repeating it, then continue. Child runs do not resume independently. Inspect their saved work; send a fresh instruction to the same retained child session when appropriate. A stopped execution is not a yielded pause, and restarting it does not transfer workspace or publication ownership.";

export function buildGatewayRestartResumeText(sourceRunId?: string): string {
  if (!sourceRunId || !/^[A-Za-z0-9_.:-]{1,128}$/.test(sourceRunId)) {
    return GATEWAY_RESTART_RESUME_TEXT;
  }
  return `${GATEWAY_RESTART_RESUME_TEXT} Inspect recorded tool results for interrupted run ${sourceRunId}; do not treat older results as proof of this run's outcome.`;
}
