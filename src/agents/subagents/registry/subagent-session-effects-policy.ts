import { isAgentEventLifecycleGenerationCurrent } from "../../../infra/agent-events.js";
import { resolveSubagentChildAuthority } from "./subagent-child-owner-match.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

export function shouldSuppressSubagentSessionEffects(entry: SubagentRunRecord): boolean {
  return (
    subagentRuns.isCompletionAuthorityRetired(entry) || shouldSuppressSubagentSessionCleanup(entry)
  );
}

export function shouldSuppressSubagentSessionCleanup(entry: SubagentRunRecord): boolean {
  if (
    resolveSubagentChildAuthority(entry).status !== "verified" ||
    entry.execution.suppressSessionEffects === true
  ) {
    return true;
  }
  if (!entry.killIntent) {
    return false;
  }
  const generation = entry.killIntent.lifecycleGeneration;
  return !generation || !isAgentEventLifecycleGenerationCurrent(generation);
}
