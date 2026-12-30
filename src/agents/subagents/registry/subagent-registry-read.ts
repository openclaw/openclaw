import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { getRuntimeConfigSnapshot } from "../../../config/runtime-snapshot.js";
import { matchesSessionGeneration } from "../../../config/sessions/session-delivery-generation.types.js";
import { readSessionEntryReadOnlyInWorker } from "../../../config/sessions/session-entry-read-runtime.js";
import { preparePhysicalSessionStorePath } from "../../../config/sessions/session-store-path.js";
import type { InternalSessionEntry } from "../../../config/sessions/types.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import type { QueuedOperatorRecoverySource } from "../../../gateway/operator-run-recovery-source.codec.js";
import { listLiveAgentRunIds } from "../../../infra/agent-run-registry.js";
import {
  sessionTargetOwnersMatch,
  type SessionTarget,
} from "../../../sessions/session-controller.target.js";
import { normalizeDeliveryContext } from "../../../utils/delivery-context.shared.js";
import type { DeliveryContext } from "../../../utils/delivery-context.types.js";
import { hasExecYieldWake } from "../../bash-process-registry.js";
import { listSwarmRunReservationIds } from "../swarm/swarm-scheduler.js";
import {
  matchesSubagentChildSessionIdentity,
  resolveRecordedRequester,
  resolveSubagentChildAgentId,
} from "./subagent-child-owner-match.js";
import {
  getRecordedSubagentChildAuthority,
  getSubagentActivationRuns,
  getSubagentChildSessionCandidates,
  getSubagentRunsForChildSession,
  getSubagentRunsForRequesterSession,
  getSubagentSessionReadLookup,
  subagentRuns,
} from "./subagent-registry-memory.js";
import { listAncestorSessionKeysFromRuns } from "./subagent-registry-queries.continuation.js";
import {
  buildLatestSubagentRunReadIndexFromRuns,
  getLatestSubagentRunForChild,
  buildScopedSubagentRunReadIndexFromRuns,
  getLatestSubagentRunByChildSessionKeyFromRuns,
  getSubagentRunByChildSessionKeyFromRuns,
  listRunsForControllerFromRuns,
  listRunsForRequesterFromRuns,
  shouldIgnorePostCompletionAnnounceForSessionFromRuns,
  type LatestSubagentRunReadIndex,
  type SubagentRunReadIndex,
} from "./subagent-registry-queries.js";
import { captureSubagentSessionListReadIndex } from "./subagent-registry-read-index.js";
import type { SubagentRunReadRecord } from "./subagent-registry-read.types.js";
import {
  getSubagentSessionListRunsSnapshotForChildSessions,
  getSubagentRunsSnapshotForChildSession,
  getSubagentRunsSnapshotForRead,
  getSubagentSessionListRunsSnapshotForRead,
  getSubagentSessionListRunsSnapshotForSessions,
  prepareSubagentSessionListReadCache,
} from "./subagent-registry-state.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { owesRequesterCompletion } from "./subagent-requester-settle-identity.js";
import {
  compareSubagentRunGeneration,
  isSameSubagentTask,
  latestSubagentRun,
} from "./subagent-run-generation.js";
import {
  hasSubagentRunEnded,
  isRetainedUnendedSubagentRun,
  isSubagentRunAwaitingStart,
  isSubagentRunLive,
  isSubagentRunQueued,
  isYieldedSubagentRun,
} from "./subagent-run-liveness.js";
export { isSubagentRunLive, isSubagentRunQueued } from "./subagent-run-liveness.js";

export type { SubagentRunReadIndex } from "./subagent-registry-queries.js";
export type { SubagentRunRecord } from "./subagent-registry.types.js";

export type SubagentRootRequester = {
  sessionKey: string;
  agentId?: string;
  storePath?: string;
};

export function restartSessionOwnerKey(owner: Required<SubagentRootRequester>): string {
  return JSON.stringify([owner.agentId, owner.storePath, owner.sessionKey]);
}

/** A shutdown-settled child has an outcome to deliver, not work to resume. */
export function hasTerminalSubagentRunForChildSession(
  sessionKey: string,
  agentId: string,
): boolean {
  const latest = latestSubagentRun(getSubagentRunsForChildSession(sessionKey, agentId));
  return latest !== undefined && hasSubagentRunEnded(latest) && latest.pauseReason === undefined;
}

export async function resolveRootSubagentRequester(
  start: Required<SubagentRootRequester>,
  cfg: OpenClawConfig,
  chatRoots: ReadonlySet<string>,
): Promise<
  Required<SubagentRootRequester> & {
    sourceChildRunId?: string;
    operatorSource?: QueuedOperatorRecoverySource;
  }
> {
  let root: Required<SubagentRootRequester> & {
    sourceChildRunId?: string;
    operatorSource?: QueuedOperatorRecoverySource;
  } = start;
  const visited = new Set<string>();
  for (;;) {
    const identity = restartSessionOwnerKey(root);
    if (visited.has(identity) || chatRoots.has(identity)) {
      return root;
    }
    visited.add(identity);
    const entry = latestSubagentRun(getSubagentRunsForChildSession(root.sessionKey, root.agentId));
    if (!entry) {
      return root;
    }
    const authority = getRecordedSubagentChildAuthority(entry);
    if (authority.status === "mismatch") {
      return root;
    }
    const session = await readSessionEntryReadOnlyInWorker({
      ...root,
      projection: "list",
    });
    if (!matchesSubagentChildSessionIdentity(entry, session ?? null)) {
      return root;
    }
    const spawnedBy = normalizeOptionalString(session?.spawnedBy);
    if (!spawnedBy && session?.createdVia !== "spawn") {
      return root;
    }
    const parent =
      spawnedBy ??
      normalizeOptionalString(session?.parentSessionKey) ??
      entry.controllerSessionKey ??
      entry.requesterSessionKey;
    const parentAgentId =
      parent === entry.requesterSessionKey
        ? resolveRecordedRequester(entry)
        : resolveSubagentChildAgentId({ childSessionKey: parent });
    if (!parentAgentId) {
      return root;
    }
    const requester = {
      sessionKey: parent,
      agentId: parentAgentId,
      storePath:
        parent === entry.requesterSessionKey
          ? entry.requesterStorePath
          : parent === entry.controllerSessionKey
            ? entry.controllerStorePath
            : undefined,
    };
    root = {
      ...requester,
      storePath: await preparePhysicalSessionStorePath(requester, cfg),
      sourceChildRunId: root.sourceChildRunId ?? entry.runId,
      operatorSource: root.operatorSource ??
        entry.requesterOperatorSource ?? {
          kind: "unavailable",
          reason: "no-source",
        },
    };
  }
}

export function* listLiveSubagentSessions(): Generator<
  SubagentRootRequester & { sessionId?: string; operatorSource?: QueuedOperatorRecoverySource }
> {
  for (const entry of subagentRuns.values()) {
    if (isSubagentRunLive(entry) || isSubagentRunAwaitingStart(entry)) {
      yield {
        sessionKey: entry.childSessionKey,
        agentId: entry.childAgentId,
        sessionId: entry.childSessionIdentity?.sessionId,
        operatorSource: entry.requesterOperatorSource,
      };
    }
  }
}

function isWaitingSubagentRun(entry: SubagentRunRecord): boolean {
  return !entry.collect && isYieldedSubagentRun(entry);
}

export function hasRequesterWakeForRun(child: SubagentRunRecord, runId: string): boolean {
  return child.requesterSettleWake?.requesterRunId === runId;
}

type YieldWaitSource = "waiting" | "resume" | undefined;

export function resolveYieldWaitingChild(
  sessionKey: string,
  agentId: string,
  runId: string,
  visited: Set<string>,
): YieldWaitSource {
  let source: YieldWaitSource;
  for (const child of getSubagentRunsForRequesterSession(sessionKey)) {
    if (
      resolveRecordedRequester(child) !== agentId ||
      child.requesterSettleWake?.requesterYieldBatch !== true
    ) {
      continue;
    }
    const wakeRunId = child.requesterSettleWake.requesterRunId;
    if (wakeRunId && !hasRequesterWakeForRun(child, runId)) {
      const owner = subagentRuns.getRequesterCompletion(child);
      const requester = subagentRuns.get(runId);
      if (
        (!owner || !isSameSubagentTask(owner, { runId })) &&
        (!requester || !isSameSubagentTask(requester, { runId: wakeRunId }))
      ) {
        continue;
      }
    }
    const childSource = subagentRuns.isCompletionAuthorityRetired(child)
      ? "resume"
      : isYieldedSubagentRun(child)
        ? owesRequesterCompletion(child)
          ? resolveSubagentYieldWaitSource(child, visited)
          : undefined
        : owesRequesterCompletion(child) &&
            (isSubagentRunLive(child) ||
              child.execution.status === "running" ||
              child.execution.status === "terminal")
          ? "waiting"
          : "resume";
    if (childSource === "resume") {
      return childSource;
    }
    source ??= childSource;
  }
  return source;
}

export function resolveSubagentYieldWaitSource(
  entry: SubagentRunRecord,
  visited = new Set<string>(),
): YieldWaitSource {
  if (!isWaitingSubagentRun(entry) || visited.has(entry.runId)) {
    return undefined;
  }
  visited.add(entry.runId);
  if (entry.waitForMessage) {
    return "waiting";
  }
  const authority = getRecordedSubagentChildAuthority(entry);
  if (authority.status !== "verified") {
    return undefined;
  }
  if (hasExecYieldWake({ agentId: authority.childAgentId, sessionKey: entry.childSessionKey })) {
    return "waiting";
  }
  return resolveYieldWaitingChild(
    entry.childSessionKey,
    authority.childAgentId,
    entry.runId,
    visited,
  );
}

export function* listYieldWaitingSessions() {
  for (const entry of getSubagentActivationRuns(subagentRuns)) {
    if (isWaitingSubagentRun(entry)) {
      const childAgentId = resolveSubagentChildAgentId(entry);
      const execWait =
        !entry.waitForMessage &&
        childAgentId !== undefined &&
        hasExecYieldWake({ agentId: childAgentId, sessionKey: entry.childSessionKey });
      yield {
        sessionKey: entry.childSessionKey,
        agentId: entry.childAgentId,
        sessionId: entry.childSessionIdentity?.sessionId,
        parked: true,
        ...(execWait
          ? {
              liveChild: true as const,
              sourceRunId: entry.runId,
              operatorSource: entry.requesterOperatorSource,
            }
          : {}),
      };
    }
    if (entry.requesterSettleWake?.requesterYieldBatch) {
      yield {
        sessionKey: entry.requesterSessionKey,
        agentId: resolveRecordedRequester(entry),
        storePath: entry.requesterStorePath,
        sessionId: entry.completionRequesterSessionId,
        parked: true,
      };
    }
  }
}

export function resolveSessionYieldedRequesterRunId(
  session: Pick<
    InternalSessionEntry,
    "lifecycleRunId" | "activeWriterRunId" | "status" | "endedAt" | "pendingFinalDelivery"
  >,
): string | undefined {
  return session.lifecycleRunId &&
    session.status === undefined &&
    Number.isFinite(session.endedAt) &&
    !session.pendingFinalDelivery &&
    (!session.activeWriterRunId || session.activeWriterRunId === session.lifecycleRunId)
    ? session.lifecycleRunId
    : undefined;
}

type SessionWaitTarget = {
  goalTarget?: SessionTarget;
  sessionKey: string;
  agentId: string;
  storePath: string;
  entry: InternalSessionEntry | undefined;
};

export function readLiveSessionSubagentYieldWait(
  target: SessionWaitTarget,
): "children" | "message" | undefined {
  const { sessionKey, agentId, entry } = target;
  const runId = entry && resolveSessionYieldedRequesterRunId(entry);
  if (!entry || !runId || entry.archivedAt !== undefined) {
    return undefined;
  }
  const ownRun = subagentRuns.get(runId);
  if (
    ownRun?.waitForMessage === true &&
    ownRun.childSessionKey === sessionKey &&
    resolveSubagentChildAgentId(ownRun) === agentId &&
    getRecordedSubagentChildAuthority(ownRun).status === "verified" &&
    matchesSubagentChildSessionIdentity(ownRun, entry) &&
    isWaitingSubagentRun(ownRun)
  ) {
    return "message";
  }
  return hasLiveRequesterChildWait(target, "batch") ? "children" : undefined;
}

export function hasLiveRequesterChildWait(
  { sessionKey, agentId, storePath, entry, goalTarget }: SessionWaitTarget,
  mode: "batch" | { now: number },
  children?: Set<string>,
): boolean {
  if (!entry || entry.archivedAt !== undefined) {
    return false;
  }
  const runId = resolveSessionYieldedRequesterRunId(entry);
  return getSubagentRunsForRequesterSession(sessionKey).some((child) => {
    const wake = child.requesterSettleWake;
    const sameTurn = runId !== undefined && hasRequesterWakeForRun(child, runId);
    const pending =
      mode === "batch"
        ? wake?.requesterYieldBatch &&
          wake.requesterRunId &&
          wake.batchRunIds?.includes(child.runId)
        : !child.collect &&
          (wake ||
            isRetainedUnendedSubagentRun(child, mode.now) ||
            isYieldedSubagentRun(child) ||
            child.delivery?.status === "pending" ||
            child.delivery?.status === "in_progress");
    const matches =
      Boolean(pending) &&
      resolveRecordedRequester(child) === agentId &&
      (child.requesterStorePath
        ? child.requesterStorePath === storePath ||
          (goalTarget &&
            sessionTargetOwnersMatch(goalTarget, {
              ...goalTarget,
              storeScope: child.requesterStorePath,
            }))
        : sameTurn) &&
      owesRequesterCompletion(child) &&
      !subagentRuns.isCompletionAuthorityRetired(child) &&
      matchesSessionGeneration(
        {
          exact: "transcript",
          sessionId: child.completionRequesterSessionId || (sameTurn ? entry.sessionId : undefined),
          lifecycleRevision:
            child.completionRequesterLifecycleRevision ||
            (sameTurn ? entry.lifecycleRevision : undefined),
        },
        entry,
      );
    if (matches) {
      children?.add(JSON.stringify([resolveSubagentChildAgentId(child), child.childSessionKey]));
    }
    return matches && !children;
  });
}

export function resolveSessionYieldWait(
  sessionKey: string,
  session: Pick<
    InternalSessionEntry,
    | "sessionId"
    | "lifecycleRevision"
    | "lifecycleRunId"
    | "lastRunId"
    | "activeWriterRunId"
    | "archivedAt"
    | "incognito"
    | "status"
    | "endedAt"
    | "pendingFinalDelivery"
  >,
  agentId: string,
): YieldWaitSource | "unreachable" {
  if (session.archivedAt !== undefined || session.incognito) {
    return undefined;
  }
  const interruptedRunId = session.lifecycleRunId ?? session.lastRunId;
  if (interruptedRunId?.startsWith("announce:requester-settle:")) {
    for (const child of getSubagentRunsForRequesterSession(sessionKey)) {
      if (
        !subagentRuns.isCompletionAuthorityRetired(child) &&
        resolveRecordedRequester(child) === agentId &&
        child.requesterSettleWake !== undefined
      ) {
        return "waiting";
      }
    }
  }
  const ownWait = getLatestLiveSubagentRunByChildSessionKey(
    sessionKey,
    (run) =>
      run.runId === session.lifecycleRunId &&
      (!session.activeWriterRunId || session.activeWriterRunId === run.runId) &&
      isWaitingSubagentRun(run) &&
      matchesSubagentChildSessionIdentity(run, session),
    agentId,
  );
  if (ownWait) {
    return resolveSubagentYieldWaitSource(ownWait) ? "waiting" : "unreachable";
  }
  const requesterRunId = resolveSessionYieldedRequesterRunId(session);
  if (!requesterRunId) {
    return undefined;
  }
  const source = resolveYieldWaitingChild(sessionKey, agentId, requesterRunId, new Set());
  if (source) {
    return source;
  }
  for (const child of getSubagentRunsForRequesterSession(sessionKey)) {
    if (
      resolveRecordedRequester(child) === agentId &&
      (child.requesterSettleWake ||
        (owesRequesterCompletion(child) &&
          (child.execution.status !== "terminal" ||
            isYieldedSubagentRun(child) ||
            child.delivery?.status === "pending" ||
            child.delivery?.status === "in_progress")))
    ) {
      return "waiting";
    }
  }
  return "unreachable";
}

export function listActiveSubagentSessionKeys(): string[] {
  const runIds = new Set([...listLiveAgentRunIds(), ...listSwarmRunReservationIds()]);
  return listSubagentSessionKeysForRuns(runIds, true);
}

export function listSubagentSessionKeysForRuns(
  runIds: ReadonlySet<string>,
  activeOnly = false,
): string[] {
  const sessionKeys = new Set<string>();
  for (const runId of getSubagentSessionReadLookup(subagentRuns).selectRunIds(runIds)) {
    const entry = subagentRuns.get(runId);
    if (entry && (!activeOnly || isSubagentRunLive(entry) || isSubagentRunQueued(entry))) {
      sessionKeys.add(entry.childSessionKey);
    }
  }
  return [...sessionKeys];
}

export function buildSubagentSessionListReadIndex(
  now = Date.now(),
  sessionKeys?: readonly string[],
  preparedRuns?: Map<string, SubagentRunReadRecord>,
  requesterAgentId?: string,
): SubagentRunReadIndex<SubagentRunReadRecord> {
  const cfg = getRuntimeConfigSnapshot({ capture: true });
  const runs =
    preparedRuns ??
    (sessionKeys
      ? getSubagentSessionListRunsSnapshotForSessions(subagentRuns, sessionKeys, {
          cfg,
          requesterAgentId,
        })
      : getSubagentSessionListRunsSnapshotForRead(subagentRuns));
  return captureSubagentSessionListReadIndex(
    runs,
    now,
    sessionKeys ? undefined : subagentRuns.values(),
    cfg,
  );
}

export function listSubagentSessionListRunsForControllers(
  controllerSessionKeys: readonly string[],
): SubagentRunReadRecord[] {
  const runs = getSubagentSessionListRunsSnapshotForRead(subagentRuns, controllerSessionKeys);
  return controllerSessionKeys.flatMap((key) => listRunsForControllerFromRuns(runs, key));
}

export function buildLatestSubagentSessionListReadIndex(
  childSessionKeys: readonly string[],
): LatestSubagentRunReadIndex<SubagentRunReadRecord> {
  return buildLatestSubagentRunReadIndexFromRuns(
    getSubagentSessionListRunsSnapshotForChildSessions(childSessionKeys),
  );
}

export function getSubagentSessionListRunByChildSessionKey(
  childSessionKey: string,
): SubagentRunReadRecord | null {
  return getSubagentRunByChildSessionKeyFromRuns(
    getSubagentSessionListRunsSnapshotForChildSessions([childSessionKey]),
    childSessionKey,
    undefined,
    subagentRuns,
  );
}

export async function countPendingDescendantRuns(
  rootSessionKey: string,
  assertCurrent: () => void,
  options?: {
    excludeSettledDelivery?: boolean;
    childSessionKeys?: readonly string[];
    requesterAgentId?: string;
  },
): Promise<number> {
  assertCurrent();
  await prepareSubagentSessionListReadCache();
  assertCurrent();
  return buildSubagentSessionListReadIndex(
    Date.now(),
    [rootSessionKey],
    undefined,
    options?.requesterAgentId,
  ).countPendingDescendantRuns(rootSessionKey, options);
}

/**
 * Counts active descendant runs for a requester/session tree through the prepared reader.
 * Continuation-owned delete cleanup uses this to defer deletion while descendants still
 * depend on the child session.
 */
export async function countActiveDescendantRuns(
  rootSessionKey: string,
  requesterAgentId?: string,
): Promise<number> {
  await prepareSubagentSessionListReadCache();
  if (!requesterAgentId) {
    return buildSubagentSessionListReadIndex(Date.now(), [
      rootSessionKey,
    ]).countActiveDescendantRuns(rootSessionKey);
  }
  // A raw session key such as `global` names a different session under every agent, so
  // count only the descendants this agent's session requested.
  const runs = getSubagentSessionListRunsSnapshotForSessions(subagentRuns, [rootSessionKey], {
    cfg: getRuntimeConfigSnapshot({ capture: true }),
    requesterAgentId,
  });
  return buildScopedSubagentRunReadIndexFromRuns(
    runs,
    rootSessionKey,
    requesterAgentId,
    undefined,
    undefined,
    {
      now: Date.now(),
    },
  ).countActiveDescendantRuns(rootSessionKey);
}

export async function resolveRequesterForChildSession(
  childSessionKey: string,
  childAgentId?: string,
): Promise<{
  requesterSessionKey: string;
  requesterAgentId?: string;
  requesterOrigin?: DeliveryContext;
} | null> {
  const resolved = getLatestSubagentRunForChild(
    // Only this child's runs: a full snapshot here puts every read on the Gateway loop (#154727).
    await getSubagentRunsSnapshotForChildSession(subagentRuns, childSessionKey, childAgentId),
    { childSessionKey, childAgentId },
  );
  if (!resolved) {
    return null;
  }
  return {
    requesterSessionKey: resolved.requesterSessionKey,
    requesterAgentId: resolved.requesterAgentId,
    requesterOrigin: normalizeDeliveryContext(resolved.requesterOrigin),
  };
}

export async function shouldIgnorePostCompletionAnnounceForSession(
  childSessionKey: string,
  childAgentId?: string,
): Promise<boolean> {
  return shouldIgnorePostCompletionAnnounceForSessionFromRuns(
    // Only this child's runs: a full snapshot here puts every read on the Gateway loop (#154727).
    await getSubagentRunsSnapshotForChildSession(subagentRuns, childSessionKey, childAgentId),
    childSessionKey,
    childAgentId,
  );
}

export function isSubagentSessionRunActive(
  childSessionKey: string,
  childAgentId?: string,
): boolean {
  return isSubagentRunLive(
    getLatestLiveSubagentRunByChildSessionKey(childSessionKey, undefined, childAgentId),
  );
}

export function listSubagentRunsForRequester(
  requesterSessionKey: string,
  options?: Parameters<typeof listRunsForRequesterFromRuns>[2],
  runIds?: readonly string[],
): SubagentRunRecord[] {
  const lookup = getSubagentSessionReadLookup(subagentRuns);
  return listRunsForRequesterFromRuns(
    subagentRuns,
    requesterSessionKey,
    options,
    runIds
      ? runIds.map((runId) => subagentRuns.get(runId)).filter((entry) => entry !== undefined)
      : lookup
          .selectReadScope([requesterSessionKey], lookup, false)
          .map((runId) => subagentRuns.get(runId)!),
  );
}

/** Lists ancestor session keys for a session, walking the requester chain. */
export function listAncestorSessionKeys(sessionKey: string): string[] {
  return listAncestorSessionKeysFromRuns(getSubagentRunsSnapshotForRead(subagentRuns), sessionKey);
}

/** Prefer the child's unended run, else its latest; child-scoped async read (feature seam). */
export async function getSubagentRunByChildSessionKey(
  childSessionKey: string,
  childAgentId?: string,
): Promise<SubagentRunRecord | null> {
  return getSubagentRunByChildSessionKeyFromRuns(
    await getSubagentRunsSnapshotForChildSession(subagentRuns, childSessionKey, childAgentId),
    childSessionKey,
    childAgentId,
  );
}

export async function getLatestSubagentRunByChildSessionKey(
  childSessionKey: string,
  childAgentId?: string,
  task?: { taskRunId: string; sessionId: string; lifecycleRevision: string | null },
): Promise<SubagentRunRecord | null> {
  const runs = await getSubagentRunsSnapshotForChildSession(
    subagentRuns,
    childSessionKey,
    childAgentId,
  );
  return (
    getLatestSubagentRunByChildSessionKeyFromRuns(
      runs,
      childSessionKey,
      task &&
        ((entry) =>
          isSameSubagentTask(entry, { runId: task.taskRunId }) &&
          matchesSessionGeneration({ ...task, exact: "transcript" }, entry.childSessionIdentity)),
      childAgentId,
    ) ?? null
  );
}

export function getLatestLiveSubagentRunByChildSessionKey(
  childSessionKey: string,
  matches?: (entry: SubagentRunRecord) => boolean,
  childAgentId?: string,
): SubagentRunRecord | null {
  const key = childSessionKey.trim();
  return latestSubagentRun(getSubagentRunsForChildSession(key, childAgentId), matches) ?? null;
}

const qualifiedChildKey = /^agent:/i;

export function getSubagentChildControllerSessionKey(
  childSessionKey: string,
  session: { sessionId?: string; lifecycleRevision?: string },
): string | undefined {
  const key = childSessionKey.trim();
  if (!qualifiedChildKey.test(key)) {
    return undefined;
  }
  const candidates = getSubagentChildSessionCandidates(key);
  let latest: SubagentRunRecord | undefined;
  let index = 0;
  while (index < candidates.length) {
    const candidate = candidates[index++]!;
    if (
      (isSubagentRunLive(candidate) || isSubagentRunQueued(candidate)) &&
      getRecordedSubagentChildAuthority(candidate).status !== "mismatch" &&
      matchesSubagentChildSessionIdentity(candidate, session) &&
      (!latest || compareSubagentRunGeneration(candidate, latest) > 0)
    ) {
      latest = candidate;
    }
  }
  return (
    normalizeOptionalString(latest?.controllerSessionKey) ??
    normalizeOptionalString(latest?.requesterSessionKey)
  );
}
