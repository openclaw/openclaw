import { AsyncLocalStorage } from "node:async_hooks";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { AgentRunContext } from "./agent-run-registry.types.js";

type Routing = Pick<
  AgentRunContext,
  | "agentId"
  | "sessionKey"
  | "sessionId"
  | "completionSource"
  | "isControlUiVisible"
  | "projectSessionLifecycle"
  | "preserveSessionActivity"
  | "projectSessionMessages"
  | "mainSessionRestartRecovery"
  | "lifecycleStartedAt"
  | "lifecycleGeneration"
  | "verboseLevel"
  | "registeredAt"
  | "eventState"
>;

type RoutingRecord = { owner: WeakRef<AgentRunContext>; routing: Routing };
type ExecutionContext = {
  lifecycleGeneration: string;
  onceByRun: Map<string, Promise<unknown>>;
  routingByRun?: Map<string, RoutingRecord>;
};

export function getAgentEventExecutionContext() {
  return resolveGlobalSingleton(
    Symbol.for("openclaw.agentEvents.executionContext"),
    () => new AsyncLocalStorage<ExecutionContext>(),
  );
}

export function recordAgentEventRouting(
  runId: string,
  context: AgentRunContext,
  predecessor?: AgentRunContext,
): void {
  const scope = getAgentEventExecutionContext().getStore();
  if (!scope || scope.lifecycleGeneration !== context.lifecycleGeneration) {
    return;
  }
  const routingByRun = (scope.routingByRun ??= new Map());
  const record = routingByRun.get(runId);
  const previousOwner = record?.owner.deref();
  const routing: Routing = record && previousOwner === context ? record.routing : {};
  routing.agentId = context.agentId;
  routing.sessionKey = context.sessionKey;
  routing.sessionId = context.sessionId;
  routing.completionSource = context.completionSource;
  routing.isControlUiVisible = context.isControlUiVisible;
  routing.projectSessionLifecycle = context.projectSessionLifecycle;
  routing.preserveSessionActivity = context.preserveSessionActivity;
  routing.projectSessionMessages = context.projectSessionMessages;
  routing.mainSessionRestartRecovery = context.mainSessionRestartRecovery;
  routing.lifecycleStartedAt = context.lifecycleStartedAt;
  routing.lifecycleGeneration = context.lifecycleGeneration;
  routing.verboseLevel = context.verboseLevel;
  routing.registeredAt = context.registeredAt;
  routing.eventState = context.eventState;
  if (
    record &&
    (previousOwner === context ||
      (predecessor !== undefined &&
        previousOwner === predecessor &&
        record.routing.lifecycleGeneration !== context.lifecycleGeneration))
  ) {
    if (previousOwner !== context) {
      record.owner = new WeakRef(context);
    }
    record.routing = routing;
  } else {
    routingByRun.set(runId, { owner: new WeakRef(context), routing });
  }
}
