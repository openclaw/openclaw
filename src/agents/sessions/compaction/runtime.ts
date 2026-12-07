import type { AgentCoreCompletionRuntimeDeps } from "../../../../packages/agent-core/src/runtime-deps.js";
import type { Usage } from "../../../llm/types.js";
import { openClawAgentCoreRuntime } from "../../runtime/index.js";

export type SessionModelUsageSink = (usage: Usage) => void;

/** Adds private summary execution facts without changing public result shapes. */
export function createCompactionRuntime(
  usageSink?: SessionModelUsageSink,
  sizing?: AgentCoreCompletionRuntimeDeps["internalSummaryInputBudget"],
) {
  return usageSink || sizing
    ? {
        ...openClawAgentCoreRuntime,
        internalUsageSink: usageSink,
        internalSummaryInputBudget: sizing,
      }
    : openClawAgentCoreRuntime;
}
