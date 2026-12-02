import { getAgentRunContext } from "../../infra/agent-run-registry.js";
import { clearBoundaryMaintenance } from "../context-pressure.js";
import { forgetPromptBuildDrainCacheForRun } from "../plugin-turn-context.js";

/**
 * Releases per-run state that spans every fallback candidate of one logical turn.
 * Candidate settlement keeps it so a later candidate continues the same turn.
 */
export function releaseRunEntryTurnState(runId: string): void {
  // A candidate handoff continues only this logical turn's fallback chain.
  const finishedRunContext = getAgentRunContext(runId);
  if (finishedRunContext) {
    finishedRunContext.transcriptContinuation = undefined;
  }
  forgetPromptBuildDrainCacheForRun(runId);
  // Maintenance this turn declined stays declined for every later candidate.
  clearBoundaryMaintenance(runId);
}
