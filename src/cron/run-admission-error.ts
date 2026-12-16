const CRON_STORE_OWNER_MISMATCH =
  /SQLite session store path belongs to agent ([^;]+); requested agent ([^.;]+)/i;

/**
 * Expands a run-admission refusal into its concrete cause and the one next step. A bare
 * "recreate from a chat that still has access" misreads a cross-agent owner/store mismatch,
 * because the run is refused before any chat can repair it.
 */
export function buildCronRunAdmissionError(
  cause: string,
  options: { recreateHint?: boolean } = {},
): string {
  const detail = cause.trim();
  const introduction = `This automation's access could not be admitted (${detail}), so the run did not start.`;
  const mismatch = CRON_STORE_OWNER_MISMATCH.exec(detail);
  const storeAgentId = mismatch?.[1]?.trim();
  const requestedAgentId = mismatch?.[2]?.trim();
  if (!storeAgentId || !requestedAgentId || storeAgentId === requestedAgentId) {
    return options.recreateHint === false
      ? introduction
      : `${introduction} Recreate the automation from a chat that still has access.`;
  }
  return (
    `${introduction} It runs as agent ${storeAgentId}, but its recorded owner session belongs ` +
    `to agent ${requestedAgentId}; a session store is per agent, so that owner session cannot ` +
    `be resolved where the run starts. Recreate the automation from agent ${storeAgentId}'s ` +
    `conversation so it carries no foreign owner.`
  );
}
