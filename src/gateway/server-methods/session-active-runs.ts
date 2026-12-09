import {
  getLatestLiveSubagentRunByChildSessionKey,
  isSubagentRunLive,
  isSubagentRunQueued,
  listActiveSubagentSessionKeys,
} from "../../agents/subagents/registry/subagent-registry-read.js";
import { getSubagentRunRuntimeKey } from "../../agents/subagents/registry/subagent-run-generation.js";
import { isSwarmRunWaitingForCapacity } from "../../agents/subagents/swarm/swarm-scheduler.js";
import { isAgentRunWaitingForCapacity } from "../../infra/agent-run-capacity-wait.js";
import {
  resolveProjectedAgentRunProgress,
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
  isRpcSourceWaitingForTurn,
  listRpcSourceEntries,
  listRpcSourceEntriesForTarget,
  resolveRpcSourceSessionProgressState,
  type RpcSourceRef,
} from "../../sessions/session-controller.rpc-sources.js";
import {
  findSessionControllerEntries,
  getOperationBackendRunIds,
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

/** Active-run matcher including hidden remote lifecycle projections. */
type TrackedActiveSessionRun = {
  runId: string;
  /** The chat this run belongs to: its source's controller entry. */
  owner: SessionControllerEntry;
  terminalPersistence?: boolean;
  progress?: "queued" | "running";
};

function collectTrackedActiveSessionRuns(
  includeTerminalPersistence = false,
  captured?: Iterable<readonly [string, RpcSourceRef]>,
  matchesGateway = captureGatewayScopeMatcher(
    getPluginRuntimeGatewayRequestScope()?.resolveGatewayContext,
  ),
  trackedRpcSourceRefs?: RpcSourceRef[],
): TrackedActiveSessionRun[] {
  const runs: TrackedActiveSessionRun[] = [];
  for (const [runId, ref] of captured ?? listRpcSourceEntries()) {
    if (!matchesGateway(ref.input)) {
      continue;
    }
    // Hidden and queued sources still correlate native operations in this Gateway.
    trackedRpcSourceRefs?.push(ref);
    const active = ref.adapter;
    const terminalPersistence =
      includeTerminalPersistence &&
      getRpcSourceProjectSessionActive(ref) === false &&
      active.projectSessionTerminalPending === true;
    const progress = resolveRpcSourceSessionProgressState(ref);
    if ((progress || terminalPersistence) && active.controlUiVisible !== false) {
      runs.push({
        runId,
        owner: ref.input.mailbox.owner,
        ...(progress ? { progress } : {}),
        ...(terminalPersistence ? { terminalPersistence: true } : {}),
      });
    }
  }
  return runs;
}

/** The chat's controller entries; a rewind or reset keeps the chat, so no session id is read. */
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
  // SDK publication callbacks select by logical identity; core rows supply their exact store.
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
  const trackedRuns =
    params.trackedActiveRuns ??
    collectTrackedActiveSessionRuns(params.includeTerminalPersistence, undefined, matchesGateway);
  const runIds: string[] = [];
  let hasTerminalPersistence = false;
  let trackedRunning = false;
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
    trackedRunning ||= active.progress === "running" && !isAgentRunWaitingForCapacity(active.runId);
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
    (isAgentRunWaitingForCapacity(directSubagent.runId) ||
      isSwarmRunWaitingForCapacity(
        directSubagent.schedulerSlotId ?? directSubagent.runId,
        getSubagentRunRuntimeKey(directSubagent),
      ));
  const projectedRun = resolveProjectedAgentRunProgress({
    sessionKeys: [requestedKey, canonicalKey],
    sessionId: sessionId || undefined,
    agentId: resolvedAgentId || undefined,
    defaultAgentId: defaultAgentId || undefined,
    index: params.projectedAgentRunIndex,
  });
  const projectedRunState = projectedRun?.status;
  // The chat's own active turn, including native attempts without RPC metadata.
  const localOperations = owners.flatMap((entry) =>
    entry.active &&
    matchesGateway(entry.active) &&
    entry.attachment?.projectSessionActive !== false &&
    !entry.active.result
      ? [entry.active]
      : [],
  );
  // RPC metadata is correlation for this very same logical owner, not another
  // liveness vote. Include hidden/queued refs in representation, not visibility.
  const representedLocally =
    localOperations.length > 0 &&
    (params.trackedRpcSourceRefs ?? listRpcSourceEntries().map(([, ref]) => ref)).some((ref) => {
      const operation = ref.input.claim?.operation;
      return operation !== undefined && localOperations.some((local) => local === operation);
    });
  // Native attempts without RPC metadata still belong to one captured physical owner.
  const embeddedRunState =
    localOperations.length === 0 || representedLocally
      ? undefined
      : localOperations.every((operation) => operation.phase === "waiting_for_global_lane")
        ? "queued"
        : "running";
  // Remote lifecycle/subagent facts remain separately attributed projections.
  const running =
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
  // Terminal persistence is history visibility, not operational run identity.
  // Omit the exact set until the persisted terminal projection releases it.
  // Match projections to an already visible run. An independent or unidentified
  // operation still prevents a complete set from being published.
  const projectedRunId = projectedRun?.soleRunId;
  const hasUnidentifiedProjection =
    (projectedRunState === "running" || projectedRunState === "queued") &&
    (projectedRunId === undefined || !runIds.includes(projectedRunId));
  const [localOperation] = localOperations;
  const localRunIds =
    embeddedRunState !== undefined && localOperation && localOperations.length === 1
      ? getOperationBackendRunIds(localOperation)
      : undefined;
  const hasUnidentifiedLocalRun =
    embeddedRunState !== undefined &&
    (localRunIds?.size !== 1 || !runIds.some((id) => localRunIds.has(id)));
  const identitiesComplete =
    !hasUnidentifiedProjection && !hasUnidentifiedLocalRun && !hasTerminalPersistence;
  return {
    active,
    ...(identitiesComplete ? { runIds: runIds.toSorted() } : {}),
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

/** History cuts may retire waiting input; admitted producers and terminal writers still block. */
export function createSessionMessageCutRunProjector(
  resolveGatewayContext = getPluginRuntimeGatewayRequestScope()?.resolveGatewayContext,
) {
  return createVisibleActiveSessionRunProjector(
    undefined,
    listRpcSourceEntries().filter(([, source]) => !isRpcSourceWaitingForTurn(source)),
    resolveGatewayContext,
  );
}

/** Request-scoped index; candidate selection must not rescan all controllers per row. */
export function createVisibleActiveSessionRunProjector(
  projectedAgentRunIndex = buildProjectedAgentRunIndex(),
  captured?: Iterable<readonly [string, RpcSourceRef]>,
  resolveGatewayContext = getPluginRuntimeGatewayRequestScope()?.resolveGatewayContext,
  physicalPaths?: (locator: string, agentId?: string) => readonly string[],
) {
  const matchesGateway = captureGatewayScopeMatcher(resolveGatewayContext);
  const trackedRpcSourceRefs: RpcSourceRef[] = [];
  const byOwner = new Map<SessionControllerEntry, TrackedActiveSessionRun[]>();
  const candidateKeys = new Set([
    ...projectedAgentRunIndex.ownerlessSessionKeys.keys(),
    ...listActiveSessionRunKeys(),
  ]);
  const candidateIds = new Set([
    ...projectedAgentRunIndex.ownerlessSessionIds.keys(),
    ...listActiveSessionRunIds(),
  ]);
  for (const [source, candidates] of [
    [projectedAgentRunIndex.sessionKeys, candidateKeys],
    [projectedAgentRunIndex.sessionIds, candidateIds],
  ] as const) {
    for (const identity of source.keys()) {
      candidates.add(identity.slice(identity.indexOf("\0") + 1));
    }
  }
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
  const project: VisibleActiveSessionRunProjector = (params) => {
    const sessionId = params.sessionId?.trim() ?? "";
    const owners = findChatOwners({ ...params, physicalPaths });
    // Inventory excludes absent owners; positive matches retain canonical agent policy.
    if (
      !owners.some((owner) => byOwner.has(owner) || owner.active) &&
      !candidateKeys.has(params.canonicalKey) &&
      !candidateKeys.has(params.requestedKey) &&
      !candidateIds.has(sessionId) &&
      !getLatestLiveSubagentRunByChildSessionKey(
        params.canonicalKey,
        (run) => isSubagentRunLive(run) || isSubagentRunQueued(run),
      )
    ) {
      return { active: false, runIds: [] };
    }
    return resolveVisibleActiveSessionRunState(
      {
        ...params,
        projectedAgentRunIndex,
        trackedRpcSourceRefs,
        trackedActiveRuns: owners.flatMap((owner) => byOwner.get(owner) ?? []),
      },
      matchesGateway,
      owners,
    );
  };
  let identities: Set<string> | undefined;
  const candidateSessionIdsOrKeys = (): ReadonlySet<string> => {
    if (!identities) {
      identities = new Set(candidateKeys);
      for (const id of candidateIds) {
        identities.add(id);
      }
      for (const key of listActiveSubagentSessionKeys()) {
        identities.add(key);
      }
      for (const owner of byOwner.keys()) {
        for (const alias of owner.aliases) {
          identities.add(alias);
        }
      }
      identities.delete("");
    }
    return identities;
  };
  return Object.assign(project, { candidateSessionIdsOrKeys });
}
