import { normalizeAgentId, parseAgentSessionKey } from "../routing/session-key.js";
import type {
  AgentRunContext,
  AgentRunModel,
  ProjectedAgentRunIndex,
  ProjectedAgentRunProgress,
} from "./agent-run-registry.types.js";

export function projectedRunIdentity(agentId: string, value: string): string {
  return `${normalizeAgentId(agentId)}\0${value}`;
}

/** Activity selected by a session key must belong to the agent encoded in that key. */
export function* iterateProjectedAgentRunSessionKeys(index: ProjectedAgentRunIndex) {
  for (const identity of index.sessionKeys.keys()) {
    const key = identity.slice(identity.indexOf("\0") + 1);
    const agentId = parseAgentSessionKey(key)?.agentId;
    if (agentId && identity === projectedRunIdentity(agentId, key)) {
      yield key;
    }
  }
}

export function areAgentRunModelsEqual(
  left: AgentRunModel | null | undefined,
  right: AgentRunModel | null | undefined,
): boolean {
  return left?.provider === right?.provider && left?.model === right?.model;
}

/** Admission waits cannot hide an independently running or queued producer. */
function mergeProjectedAgentRunProgress(
  previous: ProjectedAgentRunProgress | undefined,
  next: ProjectedAgentRunProgress | undefined,
): ProjectedAgentRunProgress | undefined {
  if (!next) {
    return previous;
  }
  if (!previous || previous.status === "capacity-wait") {
    return next;
  }
  if (next.status === "capacity-wait" || previous === next) {
    return previous;
  }
  const status = previous.status === "running" ? previous.status : next.status;
  const soleRunId = previous.soleRunId === next.soleRunId ? previous.soleRunId : undefined;
  return status === previous.status && soleRunId === previous.soleRunId
    ? previous
    : { status, soleRunId };
}

export function resolveAgentRunProjectionProgress(
  params: {
    sessionKeys: readonly string[];
    sessionId?: string;
    agentId?: string;
    defaultAgentId?: string;
  },
  index: ProjectedAgentRunIndex,
): ProjectedAgentRunProgress | undefined {
  let agentId = params.agentId;
  if (agentId === undefined) {
    for (const key of params.sessionKeys) {
      agentId = parseAgentSessionKey(key)?.agentId;
      if (agentId !== undefined) {
        break;
      }
    }
    agentId ??= params.defaultAgentId;
  }
  if (!agentId) {
    return undefined;
  }
  const agentPrefix = projectedRunIdentity(agentId, "");
  const mayAdoptOwnerless =
    params.defaultAgentId !== undefined &&
    agentPrefix === projectedRunIdentity(params.defaultAgentId, "");
  let progress: ProjectedAgentRunProgress | undefined;
  for (const sessionKey of params.sessionKeys) {
    progress = mergeProjectedAgentRunProgress(
      progress,
      index.sessionKeys.get(agentPrefix + sessionKey),
    );
    if (mayAdoptOwnerless) {
      progress = mergeProjectedAgentRunProgress(
        progress,
        index.ownerlessSessionKeys.get(sessionKey),
      );
    }
  }
  if (params.sessionId !== undefined) {
    progress = mergeProjectedAgentRunProgress(
      progress,
      index.sessionIds.get(agentPrefix + params.sessionId),
    );
    if (mayAdoptOwnerless) {
      progress = mergeProjectedAgentRunProgress(
        progress,
        index.ownerlessSessionIds.get(params.sessionId),
      );
    }
  }
  return progress;
}

/** Canonicalizes every run-context field consumed by the session projection. */
export function projectedAgentRunInputKey(context: Readonly<AgentRunContext>): string {
  const agentId = context.agentId ?? parseAgentSessionKey(context.sessionKey)?.agentId;
  return JSON.stringify([
    context.lifecycleGeneration ?? null,
    agentId ? normalizeAgentId(agentId) : null,
    context.sessionId ?? null,
    context.sessionKey ?? null,
    context.projectSessionActive ?? null,
    context.projectSessionLifecycle ?? null,
    context.isControlUiVisible ?? null,
    (context.capacityWaits?.size ?? 0) > 0,
    context.activeModel?.provider ?? null,
    context.activeModel?.model ?? null,
  ]);
}

export function buildAgentRunProjectionIndex(params: {
  contexts: Iterable<readonly [string, Readonly<AgentRunContext>]>;
  lifecycleGeneration: string;
}): ProjectedAgentRunIndex {
  const modelsBySessionId = new Map<string, AgentRunModel | null>();
  const pendingModelSessionIds = new Set<string>();
  const sessionKeys = new Map<string, ProjectedAgentRunProgress>();
  const sessionIds = new Map<string, ProjectedAgentRunProgress>();
  const ownerlessSessionKeys = new Map<string, ProjectedAgentRunProgress>();
  const ownerlessSessionIds = new Map<string, ProjectedAgentRunProgress>();
  const add = (
    index: Map<string, ProjectedAgentRunProgress>,
    key: string,
    progress: ProjectedAgentRunProgress,
  ) => {
    const previous = index.get(key);
    const merged = mergeProjectedAgentRunProgress(previous, progress);
    if (merged && previous !== merged) {
      index.set(key, merged);
    }
  };
  for (const [runId, context] of params.contexts) {
    const queued = (context.capacityWaits?.size ?? 0) > 0;
    const agentId = context.agentId ?? parseAgentSessionKey(context.sessionKey)?.agentId;
    if (
      context.lifecycleGeneration === params.lifecycleGeneration &&
      agentId &&
      context.sessionId &&
      context.sessionKey &&
      context.projectSessionActive !== false &&
      context.projectSessionLifecycle !== false &&
      context.isControlUiVisible !== false
    ) {
      const key = projectedRunIdentity(agentId, context.sessionId);
      pendingModelSessionIds.add(key);
      if (!queued && (context.activeModel !== undefined || context.projectSessionActive === true)) {
        const model = context.activeModel ?? null;
        const previous = modelsBySessionId.get(key);
        modelsBySessionId.set(
          key,
          previous === undefined || areAgentRunModelsEqual(previous, model) ? model : null,
        );
      }
    }
    if (
      context.lifecycleGeneration !== params.lifecycleGeneration ||
      (context.projectSessionActive !== true &&
        (!queued ||
          context.projectSessionActive === false ||
          context.projectSessionLifecycle === false))
    ) {
      continue;
    }
    const progress: ProjectedAgentRunProgress = !queued
      ? { status: "running", soleRunId: runId }
      : context.projectSessionActive === true
        ? { status: "queued", soleRunId: runId }
        : { status: "capacity-wait" };
    if (context.sessionKey !== undefined && agentId) {
      add(sessionKeys, projectedRunIdentity(agentId, context.sessionKey), progress);
    } else if (context.sessionKey !== undefined) {
      add(ownerlessSessionKeys, context.sessionKey, progress);
    }
    if (context.sessionId !== undefined && agentId) {
      add(sessionIds, projectedRunIdentity(agentId, context.sessionId), progress);
    } else if (context.sessionId !== undefined) {
      add(ownerlessSessionIds, context.sessionId, progress);
    }
  }
  // Admission and queue waits have no candidate yet; they must not hide an executing sibling.
  for (const key of pendingModelSessionIds) {
    if (!modelsBySessionId.has(key)) {
      modelsBySessionId.set(key, null);
    }
  }
  return { modelsBySessionId, sessionKeys, sessionIds, ownerlessSessionKeys, ownerlessSessionIds };
}
