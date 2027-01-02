import {
  getLatestLiveSubagentRunByChildSessionKey,
  isSubagentRunLive,
  isSubagentRunQueued,
  listActiveSubagentSessionKeys,
} from "../../agents/subagents/registry/subagent-registry-read.js";
import { getSubagentRunRuntimeKey } from "../../agents/subagents/registry/subagent-run-generation.js";
import { isSwarmRunWaitingForCapacity } from "../../agents/subagents/swarm/swarm-scheduler.js";
import { isAgentRunPendingAdmission } from "../../infra/agent-run-capacity-wait.js";
import {
  resolveProjectedAgentRunProgressState,
  buildProjectedAgentRunIndex,
  type ProjectedAgentRunIndex,
} from "../../infra/agent-run-registry.js";
import { getPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { normalizeAgentId, parseAgentSessionKey } from "../../routing/session-key.js";
import {
  listActiveSessionRunIds,
  listActiveSessionRunKeys,
} from "../../sessions/session-controller.queries.js";
import {
  getRpcSourceProjectSessionActive,
  getRpcSourceStartedAt,
  isRpcSourceWaitingForTurn,
  listRpcSourceEntries,
  listRpcSourceEntriesForOwners,
  listRpcSourceEntriesForTarget,
  resolveRpcSourceSessionProgressState,
  type RpcSourceRef,
} from "../../sessions/session-controller.rpc-sources.js";
import {
  findSessionControllerEntries,
  getAttachedBackend,
  hasReplyOperationExecutionStarted,
  type SessionControllerEntry,
} from "../../sessions/session-controller.state.js";
import { chatRunBelongsToAgent, resolveChatRunOwnerAgentId } from "../chat-run-owner.js";
import {
  captureGatewayScopeMatcher,
  captureRuntimeSessionTarget,
  type SessionRuntimeScope,
} from "../session-runtime-scope.js";
import type {
  VisibleActiveSessionRunProjector,
  VisibleActiveSessionRunSelection,
  VisibleActiveSessionRunState,
} from "./shared-types.js";

export type { VisibleActiveSessionRunProjector } from "./shared-types.js";

type TrackedActiveSessionRun = {
  runId: string;
  owner: SessionControllerEntry;
  startedAt?: number;
  terminalPersistence?: boolean;
  progress?: "queued" | "running";
};

function forEachTrackedActiveSessionRun(
  params: {
    includeTerminalPersistence?: boolean;
    captured?: Iterable<readonly [string, RpcSourceRef]>;
    matchesGateway: (input: RpcSourceRef["input"]) => boolean;
    trackedRpcSourceRefs?: RpcSourceRef[];
  },
  onEligible: (
    runId: string,
    ref: RpcSourceRef,
    progress: "queued" | "running" | undefined,
    terminalPersistence: boolean,
  ) => void,
): void {
  const includeTerminalPersistence = params.includeTerminalPersistence ?? false;
  for (const [runId, ref] of params.captured ?? listRpcSourceEntries()) {
    if (!params.matchesGateway(ref.input)) {
      continue;
    }
    params.trackedRpcSourceRefs?.push(ref);
    const active = ref.adapter;
    const terminalPersistence =
      includeTerminalPersistence &&
      getRpcSourceProjectSessionActive(ref) === false &&
      active.projectSessionTerminalPending === true;
    const progress = ref.input.paused ? undefined : resolveRpcSourceSessionProgressState(ref);
    if ((progress || terminalPersistence) && active.controlUiVisible !== false) {
      onEligible(runId, ref, progress, terminalPersistence);
    }
  }
}

function collectTrackedActiveSessionRuns(
  includeTerminalPersistence = false,
  captured?: Iterable<readonly [string, RpcSourceRef]>,
  matchesGateway = captureGatewayScopeMatcher(
    getPluginRuntimeGatewayRequestScope()?.resolveGatewayContext,
  ),
  trackedRpcSourceRefs?: RpcSourceRef[],
): TrackedActiveSessionRun[] {
  const runs: TrackedActiveSessionRun[] = [];
  forEachTrackedActiveSessionRun(
    {
      includeTerminalPersistence,
      captured,
      matchesGateway,
      trackedRpcSourceRefs,
    },
    (runId, ref, progress, terminalPersistence) => {
      const startedAt =
        progress === "running" && !terminalPersistence && !ref.adapter.projectSessionTerminalPending
          ? getRpcSourceStartedAt(ref)
          : undefined;
      runs.push({
        runId,
        owner: ref.input.mailbox.owner,
        ...(typeof startedAt === "number" && Number.isFinite(startedAt) && startedAt > 0
          ? { startedAt }
          : {}),
        ...(progress ? { progress } : {}),
        ...(terminalPersistence ? { terminalPersistence: true } : {}),
      });
    },
  );
  return runs;
}

function findChatOwners(params: VisibleActiveSessionRunSelection): SessionControllerEntry[] {
  const agentId =
    params.agentId ??
    parseAgentSessionKey(params.canonicalKey)?.agentId ??
    parseAgentSessionKey(params.requestedKey)?.agentId ??
    params.defaultAgentId;
  if (params.storePath !== undefined) {
    const chat = captureRuntimeSessionTarget(
      { storePath: params.storePath, physicalPaths: params.physicalPaths },
      {
        sessionKey: params.canonicalKey,
        aliases: params.requestedKey === params.canonicalKey ? undefined : [params.requestedKey],
        agentId,
      },
    );
    return findSessionControllerEntries(chat.sessionKey, chat);
  }
  return [
    ...new Set(
      [params.canonicalKey, params.requestedKey].flatMap((key) =>
        findSessionControllerEntries(key),
      ),
    ),
  ].filter(
    (entry) =>
      !agentId ||
      !entry.target?.agentId ||
      normalizeAgentId(entry.target.agentId) === normalizeAgentId(agentId),
  );
}

function isTrackedActiveSessionRunForKey(
  active: { sessionKey?: string; agentId?: string },
  key: string,
  agentId?: string,
  defaultAgentId?: string,
): boolean {
  if (!active.sessionKey || active.sessionKey !== key) {
    return false;
  }
  const requestedAgentId = resolveChatRunOwnerAgentId({
    agentId,
    sessionKey: key,
    defaultAgentId,
  });
  if (!requestedAgentId) {
    return false;
  }
  return chatRunBelongsToAgent(
    { agentId: active.agentId, sessionKey: active.sessionKey, defaultAgentId },
    requestedAgentId,
  );
}

export function hasRegisteredChatRunForSessionKey(
  params: SessionRuntimeScope & {
    sessionKey: string;
    agentId: string | undefined;
    defaultAgentId?: string;
  },
): boolean {
  const matchesGateway = captureGatewayScopeMatcher(params.resolveGatewayContext);
  const chat = captureRuntimeSessionTarget(params, {
    sessionKey: params.sessionKey,
    agentId: params.agentId ?? params.defaultAgentId,
  });
  return listRpcSourceEntriesForTarget(chat).some(([, source]) => matchesGateway(source.input));
}

export function resolveVisibleActiveSessionRunState(
  params: VisibleActiveSessionRunSelection & {
    trackedActiveRuns?: readonly TrackedActiveSessionRun[];
    trackedRpcSourceRefs?: readonly RpcSourceRef[];
    projectedAgentRunIndex?: ProjectedAgentRunIndex;
    includeTerminalPersistence?: boolean;
  },
  matchesGateway = captureGatewayScopeMatcher(params.resolveGatewayContext),
  owners = findChatOwners(params),
): VisibleActiveSessionRunState {
  const { canonicalKey, requestedKey, defaultAgentId } = params;
  const sessionId = params.sessionId?.trim();
  const resolvedAgentId =
    params.agentId ??
    parseAgentSessionKey(canonicalKey)?.agentId ??
    parseAgentSessionKey(requestedKey)?.agentId;
  const ownerRpcSources =
    params.trackedActiveRuns !== undefined || owners.length === 0
      ? undefined
      : listRpcSourceEntriesForOwners(owners);
  const trackedRuns =
    params.trackedActiveRuns ??
    (ownerRpcSources && ownerRpcSources.length > 0
      ? collectTrackedActiveSessionRuns(
          params.includeTerminalPersistence,
          ownerRpcSources,
          matchesGateway,
        )
      : []);
  const runIds: string[] = [];
  let hasTerminalPersistence = false;
  let trackedRunning = false;
  let activeRunStart: VisibleActiveSessionRunState["activeRunStart"];
  let trackedQueued = false;
  for (const active of trackedRuns) {
    if (!owners.includes(active.owner)) {
      continue;
    }
    if (active.terminalPersistence) {
      hasTerminalPersistence = true;
    } else {
      runIds.push(active.runId);
    }
    if (active.progress === "running" && !isAgentRunPendingAdmission(active.runId)) {
      trackedRunning = true;
      if (!active.terminalPersistence && active.startedAt !== undefined) {
        activeRunStart = { runId: active.runId, startedAt: active.startedAt };
      }
    }
    trackedQueued ||= active.progress === "queued";
  }
  const directSubagent = getLatestLiveSubagentRunByChildSessionKey(
    canonicalKey,
    undefined,
    resolvedAgentId,
  );
  const matchesDirectSubagentSession = Boolean(
    directSubagent &&
    isTrackedActiveSessionRunForKey(
      { sessionKey: directSubagent.childSessionKey },
      canonicalKey,
      resolvedAgentId,
      defaultAgentId,
    ),
  );
  const hasLiveSubagent = matchesDirectSubagentSession && isSubagentRunLive(directSubagent);
  const hasQueuedSubagent = matchesDirectSubagentSession && isSubagentRunQueued(directSubagent);
  if (
    (hasLiveSubagent || hasQueuedSubagent) &&
    directSubagent &&
    !runIds.includes(directSubagent.runId)
  ) {
    runIds.push(directSubagent.runId);
  }
  const subagentCapacityWait =
    (hasLiveSubagent || hasQueuedSubagent) &&
    directSubagent &&
    (isAgentRunPendingAdmission(directSubagent.runId) ||
      isSwarmRunWaitingForCapacity(
        directSubagent.schedulerSlotId ?? directSubagent.runId,
        getSubagentRunRuntimeKey(directSubagent),
      ));
  const projectedRunState = resolveProjectedAgentRunProgressState({
    sessionKeys: [requestedKey, canonicalKey],
    sessionId: sessionId || undefined,
    agentId: resolvedAgentId || undefined,
    defaultAgentId: defaultAgentId || undefined,
    index: params.projectedAgentRunIndex,
  });
  const localOperations = owners.flatMap((entry) =>
    entry.active &&
    matchesGateway(entry.active) &&
    entry.attachment?.projectSessionActive !== false &&
    !entry.active.result
      ? [entry.active]
      : [],
  );
  const representedLocally =
    localOperations.length > 0 &&
    (
      params.trackedRpcSourceRefs ??
      (ownerRpcSources ?? listRpcSourceEntriesForOwners(owners)).map(([, ref]) => ref)
    ).some((ref) => {
      const operation = ref.input.claim?.operation;
      return operation !== undefined && localOperations.some((local) => local === operation);
    });
  const embeddedRunState =
    localOperations.length === 0 || representedLocally
      ? undefined
      : localOperations.every((operation) => {
            const runId = getAttachedBackend(operation)?.runId;
            return (
              operation.phase === "waiting_for_global_lane" ||
              (runId !== undefined && isAgentRunPendingAdmission(runId))
            );
          })
        ? "queued"
        : "running";
  const quietOwnerRunning =
    trackedQueued &&
    owners.some(
      (entry) =>
        entry.active &&
        !entry.active.result &&
        matchesGateway(entry.active) &&
        entry.attachment?.projectSessionActive === false &&
        hasReplyOperationExecutionStarted(entry.active),
    );
  const running =
    quietOwnerRunning ||
    ((hasLiveSubagent || hasQueuedSubagent) && !subagentCapacityWait) ||
    trackedRunning ||
    projectedRunState === "running" ||
    embeddedRunState === "running";
  const active =
    running ||
    hasTerminalPersistence ||
    runIds.length > 0 ||
    embeddedRunState === "queued" ||
    projectedRunState === "queued";
  const identitiesComplete =
    projectedRunState !== "running" &&
    projectedRunState !== "queued" &&
    embeddedRunState === undefined &&
    !hasTerminalPersistence;
  return {
    active,
    ...(identitiesComplete ? { runIds: runIds.toSorted() } : {}),
    ...(identitiesComplete &&
    !subagentCapacityWait &&
    projectedRunState !== "capacity-wait" &&
    runIds.length === 1 &&
    activeRunStart &&
    activeRunStart.runId === runIds[0]
      ? { activeRunStart }
      : {}),
    ...(active &&
    !running &&
    (embeddedRunState === "queued" ||
      subagentCapacityWait ||
      trackedQueued ||
      projectedRunState === "queued" ||
      projectedRunState === "capacity-wait")
      ? { status: "queued" as const }
      : {}),
  };
}

export function createSessionMessageCutRunProjector(
  resolveGatewayContext = getPluginRuntimeGatewayRequestScope()?.resolveGatewayContext,
) {
  return createVisibleActiveSessionRunProjector(
    undefined,
    listRpcSourceEntries().filter(([, source]) => !isRpcSourceWaitingForTurn(source)),
    resolveGatewayContext,
  );
}

export function createVisibleActiveSessionRunProjector(
  projectedAgentRunIndex = buildProjectedAgentRunIndex(),
  captured?: Iterable<readonly [string, RpcSourceRef]>,
  resolveGatewayContext = getPluginRuntimeGatewayRequestScope()?.resolveGatewayContext,
  physicalPaths?: (locator: string, agentId?: string) => readonly string[],
) {
  const matchesGateway = captureGatewayScopeMatcher(resolveGatewayContext);
  const trackedRpcSourceRefs: RpcSourceRef[] = [];
  const byOwner = new Map<SessionControllerEntry, TrackedActiveSessionRun[]>();
  const ownerRefsByOwner = new Map<SessionControllerEntry, RpcSourceRef[]>();
  if (captured !== undefined) {
    for (const run of collectTrackedActiveSessionRuns(
      false,
      captured,
      matchesGateway,
      trackedRpcSourceRefs,
    )) {
      const runs = byOwner.get(run.owner) ?? [];
      runs.push(run);
      byOwner.set(run.owner, runs);
    }
  }
  const readOwnerState = (owner: SessionControllerEntry) => {
    let runs = byOwner.get(owner);
    if (runs !== undefined) {
      return { runs, refs: ownerRefsByOwner.get(owner) ?? [] };
    }
    if (captured !== undefined) {
      return { runs: [], refs: ownerRefsByOwner.get(owner) ?? [] };
    }
    const refs: RpcSourceRef[] = [];
    const ownerSources = listRpcSourceEntriesForOwners([owner]);
    runs =
      ownerSources.length > 0
        ? collectTrackedActiveSessionRuns(false, ownerSources, matchesGateway, refs)
        : [];
    byOwner.set(owner, runs);
    ownerRefsByOwner.set(owner, refs);
    return { runs, refs };
  };
  const project: VisibleActiveSessionRunProjector = (params) => {
    const owners = findChatOwners({ ...params, physicalPaths });
    let ownerRuns: TrackedActiveSessionRun[] = [];
    let ownerRefs: RpcSourceRef[] | undefined =
      captured !== undefined ? trackedRpcSourceRefs : undefined;
    if (owners.length === 1) {
      const state = readOwnerState(owners[0]!);
      ownerRuns = state.runs;
      if (captured === undefined) {
        ownerRefs = state.refs;
      }
    } else if (owners.length > 1) {
      const refs: RpcSourceRef[] = [];
      for (const owner of owners) {
        const state = readOwnerState(owner);
        ownerRuns.push(...state.runs);
        refs.push(...state.refs);
      }
      if (captured === undefined) {
        ownerRefs = refs;
      }
    } else if (captured === undefined) {
      ownerRefs = [];
    }
    return resolveVisibleActiveSessionRunState(
      {
        ...params,
        projectedAgentRunIndex,
        trackedRpcSourceRefs: ownerRefs,
        trackedActiveRuns: ownerRuns,
      },
      matchesGateway,
      owners,
    );
  };
  let identities: Set<string> | undefined;
  const candidateSessionIdsOrKeys = (): ReadonlySet<string> => {
    if (!identities) {
      const next = new Set([
        ...projectedAgentRunIndex.ownerlessSessionKeys.keys(),
        ...listActiveSessionRunKeys(),
        ...projectedAgentRunIndex.ownerlessSessionIds.keys(),
        ...listActiveSessionRunIds(),
        ...listActiveSubagentSessionKeys(),
      ]);
      for (const source of [
        projectedAgentRunIndex.sessionKeys,
        projectedAgentRunIndex.sessionIds,
      ]) {
        for (const identity of source.keys()) {
          next.add(identity.slice(identity.indexOf("\0") + 1));
        }
      }
      if (captured !== undefined) {
        for (const owner of byOwner.keys()) {
          for (const alias of owner.aliases) {
            next.add(alias);
          }
        }
      } else {
        forEachTrackedActiveSessionRun({ matchesGateway }, (_runId, ref) => {
          for (const alias of ref.input.mailbox.owner.aliases) {
            next.add(alias);
          }
        });
      }
      next.delete("");
      identities = next;
    }
    return identities;
  };
  return Object.assign(project, { candidateSessionIdsOrKeys });
}
