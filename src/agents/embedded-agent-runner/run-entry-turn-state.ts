import { getAgentRunContext } from "../../infra/agent-run-registry.js";
import { forgetPromptBuildDrainCacheForRun } from "../plugin-turn-context.js";

export function releaseRunEntryTurnState(runId: string): void {
  const finishedRunContext = getAgentRunContext(runId);
  if (finishedRunContext) {
    finishedRunContext.transcriptContinuation = undefined;
    finishedRunContext.steeringInputs = undefined;
    finishedRunContext.reactivelyRefreshedAccounts = undefined;
  }
  forgetPromptBuildDrainCacheForRun(runId);
}
