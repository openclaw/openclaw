import { emitSessionLifecycleEvent } from "../sessions/session-lifecycle-events.js";
import { bumpAgentRunIndexVersion } from "./agent-run-registry-state.js";
import { getAgentRunContext, getAgentRunLifecycleGeneration } from "./agent-run-registry.js";

export function isAgentRunWaitingForCapacity(runId: string): boolean {
  const context = getAgentRunContext(runId);
  return (
    context !== undefined &&
    context.lifecycleGeneration === getAgentRunLifecycleGeneration() &&
    (context.capacityWaits?.size ?? 0) > 0
  );
}

export function isAgentRunPendingAdmission(runId: string): boolean {
  const context = getAgentRunContext(runId);
  return (
    context !== undefined &&
    context.lifecycleGeneration === getAgentRunLifecycleGeneration() &&
    (context.abandonedCapacityWait === true || (context.capacityWaits?.size ?? 0) > 0)
  );
}

export function registerAgentRunCapacityWait(
  runId: string,
  lifecycleGeneration: string,
): ((outcome?: "admitted" | "abandoned") => void) | undefined {
  const context = getAgentRunContext(runId);
  if (
    !context ||
    context.lifecycleGeneration !== lifecycleGeneration ||
    lifecycleGeneration !== getAgentRunLifecycleGeneration()
  ) {
    return undefined;
  }
  context.abandonedCapacityWait = undefined;
  const waits = (context.capacityWaits ??= new Set());
  const token = Symbol("agent-run-capacity-wait");
  const publish = () => {
    bumpAgentRunIndexVersion(runId, context);
    if (
      context.sessionKey &&
      context.projectSessionLifecycle !== false &&
      context.projectSessionActive !== false
    ) {
      emitSessionLifecycleEvent({
        sessionKey: context.sessionKey,
        agentId: context.agentId,
        reason: "run-capacity",
        scope: "runtime",
      });
    }
  };
  waits.add(token);
  if (waits.size === 1) {
    publish();
  }
  return (outcome) => {
    if (
      getAgentRunContext(runId) !== context ||
      context.lifecycleGeneration !== getAgentRunLifecycleGeneration() ||
      !waits.delete(token) ||
      waits.size > 0
    ) {
      return;
    }
    delete context.capacityWaits;
    if (outcome === "abandoned") {
      context.abandonedCapacityWait = true;
      return;
    }
    publish();
  };
}
