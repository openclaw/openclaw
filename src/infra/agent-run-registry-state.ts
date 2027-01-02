import { randomUUID } from "node:crypto";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { recordAgentEventRouting } from "./agent-event-execution-context.js";
import { isCurrentAgentRunApprovalAuthority } from "./agent-run-approval-leases.js";
import type { AgentRunDelegatedAuthority } from "./agent-run-authority.types.js";
import type {
  AgentRunContext,
  AgentRunContextOwnership,
  AgentRunRegistryState,
} from "./agent-run-registry.types.js";

const AGENT_RUN_REGISTRY_STATE_KEY = Symbol.for("openclaw.agentRunRegistry.state");

const registryState = resolveGlobalSingleton<AgentRunRegistryState>(
  AGENT_RUN_REGISTRY_STATE_KEY,
  () => ({
    contexts: new Map<string, AgentRunContext>(),
    owners: new Map<string, AgentRunContextOwnership>(),
    lifecycleGeneration: randomUUID(),
    version: 0,
  }),
);

export function getAgentRunRegistryState(): AgentRunRegistryState {
  return registryState;
}

export function collectAgentRunRegistryMetrics() {
  const metrics = (registryState.metrics ??= {
    subscribers: 0,
    startedAt: performance.now(),
    installs: 0,
    replacements: 0,
    clears: 0,
    sweeps: 0,
  });
  metrics.subscribers++;
  let stopped = false;
  return {
    read: () => {
      if (stopped) {
        return undefined;
      }
      const { contexts, owners, queuedRunContextLeases } = registryState;
      let claims = 0;
      let deferred = 0;
      let queuedLeases = 0;
      const now = performance.now();
      let oldest = now;
      for (const [runId, owner] of owners) {
        claims += owner.claimIds.size;
        if (
          owner.clearRequested &&
          owner.claimIds.size &&
          contexts.get(runId)?.lifecycleGeneration === owner.lifecycleGeneration
        ) {
          deferred++;
          oldest = Math.min(
            oldest,
            Math.max(metrics.startedAt, owner.clearRequestedAt ?? metrics.startedAt),
          );
        }
      }
      if (queuedRunContextLeases) {
        for (const context of contexts.values()) {
          queuedLeases += queuedRunContextLeases.get(context) ?? 0;
        }
      }
      return {
        contexts: contexts.size,
        claims,
        queuedLeases,
        deferred,
        oldestDeferredSeconds: (now - oldest) / 1000,
        installs: metrics.installs,
        replacements: metrics.replacements,
        clears: metrics.clears,
        sweeps: metrics.sweeps,
      };
    },
    stop: () => {
      if (!stopped) {
        stopped = true;
        if (--metrics.subscribers === 0) {
          registryState.metrics = undefined;
        }
      }
    },
  };
}

export function storeRunContext(
  runId: string,
  context: AgentRunContext,
  predecessor?: AgentRunContext,
) {
  context.capacityWaits = undefined;
  context.abandonedCapacityWait = undefined;
  context.executionActivity = undefined;
  context.localModelWait = undefined;
  context.eventState = { seq: 0 };
  context.modelCallSequence = { value: 0 };
  context.projectMemoryBudget = undefined;
  // A replacement (predecessor present) continues the same logical run, so an
  // in-flight transcript-continuation handoff must survive the re-store; a
  // fresh registration starts clean. The end-of-turn clear in
  // releaseRunEntryTurnState remains the deliberate final wipe.
  context.transcriptContinuation =
    context.transcriptContinuation ?? predecessor?.transcriptContinuation;
  context.reactivelyRefreshedAccounts = undefined;
  context.registeredAt ??= Date.now();
  registryState.contexts.set(runId, context);
  if (registryState.metrics) {
    registryState.metrics.installs++;
    if (predecessor) {
      registryState.metrics.replacements++;
    }
  }
  recordAgentEventRouting(runId, context, predecessor);
}

export function readAgentRunIndexVersion(): number {
  return registryState.version;
}

export function getAgentRunLifecycleGeneration(): string {
  return registryState.lifecycleGeneration;
}

export function getAgentRunApprovalSessionId(
  authority: AgentRunDelegatedAuthority,
  sessionKey: string,
): string | undefined {
  const context = getAgentRunRegistryState().contexts.get(authority.operationalRunInstance.runId);
  if (!context?.delegatedAuthority || (context.sessionKey && context.sessionKey !== sessionKey)) {
    return undefined;
  }
  return isCurrentAgentRunApprovalAuthority(
    context.delegatedAuthority,
    context.approvalLeases,
    authority,
  )
    ? context.sessionId
    : undefined;
}

export function listAgentRunsForSession(params: {
  sessionKey: string;
  sessionId?: string;
  anySessionId?: true;
}): Array<{ runId: string; lifecycleGeneration: string }> {
  const state = getAgentRunRegistryState();
  const runs: Array<{ runId: string; lifecycleGeneration: string }> = [];
  for (const [runId, context] of state.contexts) {
    const matches =
      context.sessionKey === params.sessionKey &&
      (params.anySessionId || !context.sessionId || context.sessionId === params.sessionId);
    if (matches && context.lifecycleGeneration === state.lifecycleGeneration) {
      runs.push({ runId, lifecycleGeneration: context.lifecycleGeneration });
    }
  }
  return runs.toSorted((a, b) => a.runId.localeCompare(b.runId));
}

export function getAgentRunContextOwnerStatus(
  runId: string,
  claimId: string,
  lifecycleGeneration: string,
): "active" | "clear-requested" | undefined {
  const state = getAgentRunRegistryState();
  const owners = state.owners.get(runId);
  if (
    lifecycleGeneration !== state.lifecycleGeneration ||
    owners?.lifecycleGeneration !== lifecycleGeneration ||
    !owners.claimIds.has(claimId)
  ) {
    return undefined;
  }
  return owners.clearRequested ? "clear-requested" : "active";
}

export function bumpAgentRunIndexVersion(
  runId?: string,
  context?: AgentRunContext,
  previous?: AgentRunContext,
): void {
  getAgentRunRegistryState().version += 1;
  for (const target of previous &&
  (previous.sessionKey !== context?.sessionKey ||
    ((!previous.sessionKey || previous.sessionId) && previous.sessionId !== context?.sessionId) ||
    previous.agentId !== context?.agentId)
    ? [previous, context]
    : [context]) {
    const { sessionKey, sessionId, agentId } = target ?? {};
    sessionChanges.emit(
      sessionKey
        ? {
            sessionKey,
            agentId,
            scope: "runtime",
            runtimeRunId: runId,
            ...(sessionId ? { runtimeSession: { sessionId, agentId } } : {}),
          }
        : {
            all: true,
            scope: "agent-runs",
            runtimeRunId: runId,
            ...(sessionId ? { runtimeSession: { sessionId, agentId } } : {}),
          },
    );
  }
}
