import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { registerListener } from "../shared/listeners.js";
import { getAgentEventExecutionContext } from "./agent-event-execution-context.js";
import type { AgentEventPayload, AgentEventState } from "./agent-events.types.js";
import {
  getAgentRunContext,
  getAgentRunContextOwnership,
  getAgentRunLifecycleGeneration,
} from "./agent-run-registry.js";
import type { AgentRunContext } from "./agent-run-registry.types.js";

export function getAgentEventState(): AgentEventState {
  // Lifecycle owners can register before an importing runtime chunk finishes initialization.
  return resolveGlobalSingleton<AgentEventState>(Symbol.for("openclaw.agentEvents.state"), () => ({
    runs: new Map(),
    listeners: { registrations: [] },
    runListeners: new Map(),
    nextListenerId: 0,
    auditListeners: { lifecycle: new Set(), exec: new Set() },
  }));
}

/** Subscribes the plugin bridge to private tool attempt and review events. */
export function onAgentExecAuditEvent(listener: (evt: AgentEventPayload) => void) {
  return registerListener(getAgentEventState().auditListeners.exec, listener);
}

export function resolveAgentEventRouting(
  event: Pick<AgentEventPayload, "runId" | "lifecycleGeneration">,
  claimId?: string,
  expectedContext?: AgentRunContext,
) {
  const currentLifecycleGeneration = getAgentRunLifecycleGeneration();
  const owners = getAgentRunContextOwnership(event.runId);
  if (claimId !== undefined) {
    if (
      owners?.lifecycleGeneration !== currentLifecycleGeneration ||
      owners.exclusiveClaimId !== claimId ||
      !owners.claimIds.has(claimId) ||
      owners.clearRequested
    ) {
      return undefined;
    }
  } else if (
    owners?.lifecycleGeneration === currentLifecycleGeneration &&
    owners.exclusiveClaimId
  ) {
    return undefined;
  }
  const context = getAgentRunContext(event.runId);
  if (expectedContext && context !== expectedContext) {
    return undefined;
  }
  const scope = getAgentEventExecutionContext().getStore();
  const executionLifecycleGeneration = event.lifecycleGeneration ?? scope?.lifecycleGeneration;
  const ownedLifecycleGeneration = executionLifecycleGeneration ?? context?.lifecycleGeneration;
  if (
    executionLifecycleGeneration &&
    context?.lifecycleGeneration &&
    executionLifecycleGeneration !== context.lifecycleGeneration
  ) {
    return undefined;
  }
  if (ownedLifecycleGeneration && ownedLifecycleGeneration !== currentLifecycleGeneration) {
    return undefined;
  }
  const record = scope?.routingByRun?.get(event.runId);
  const captured =
    record?.routing.lifecycleGeneration === ownedLifecycleGeneration ? record : undefined;
  const capturedOwner = captured?.owner.deref();
  if (captured && context && capturedOwner !== context) {
    return undefined;
  }
  const routing = context ?? captured?.routing;
  // A bare run ID can locate routing, but only a producer binding identifies its plugin execution.
  const subagentRunOwner = (claimId !== undefined || expectedContext ? context : captured?.routing)
    ?.subagentRunOwner;
  return {
    context,
    routing,
    capturedOwner,
    subagentRunOwner,
    ownedLifecycleGeneration,
    currentLifecycleGeneration,
  };
}
