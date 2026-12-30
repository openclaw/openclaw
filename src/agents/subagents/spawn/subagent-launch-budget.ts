import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { getRuntimeConfig } from "../../../config/config.js";
import { patchSessionEntryCore } from "../../../config/sessions/session-accessor.sqlite-entry.js";
import type { SessionEntryUpdater } from "../../../config/sessions/session-entry-patch-source.js";
import { preparePhysicalSessionStorePath } from "../../../config/sessions/session-store-path.js";
import type { InternalSessionEntry, SubagentLaunchOrigin } from "../../../config/sessions/types.js";
import { DEDUPE_MAX, DEDUPE_TTL_MS } from "../../../gateway/server-constants.js";
import { getAgentRunContext, hasLiveAgentRunContext } from "../../../infra/agent-run-registry.js";
import { getSqliteDatabaseAdmissionSourceForPath } from "../../../infra/sqlite-database-admission.js";
import {
  isIncognitoSessionKey,
  resolveAgentIdFromSessionKey,
} from "../../../routing/session-key.js";
import { forEachRpcSource } from "../../../sessions/session-controller.rpc-sources.js";
import type { SessionTarget } from "../../../sessions/session-controller.target.js";
import {
  forEachOwnedExecYieldOrigin,
  getOwnedExecYieldWait,
  hasOwnedExecYieldWait,
} from "../../bash-process-registry.js";
import { resolveTaskLaunchAdmission, type TaskLaunchEffects } from "../../child-admission.js";
import { hasOutstandingSubagentCompletion } from "../registry/subagent-delivery-state.js";
import {
  getSubagentRunsForChildSession,
  subagentRuns,
} from "../registry/subagent-registry-memory.js";
import {
  isRetainedUnendedSubagentRun,
  isYieldedSubagentRun,
} from "../registry/subagent-run-liveness.js";
import { withSubagentSessionSource } from "./subagent-session-source.js";

const RECENT_TASKS = 32;
const historyFull =
  "sessions_spawn cannot safely track another task while older launches can still replay. Wait for those tasks to settle, then retry.";
const untrackedTurn =
  "sessions_spawn cannot safely track this continuation's launch budget. Finish with the existing children or start a new task.";

function markUntrackedTurn(entry: InternalSessionEntry) {
  return entry.$subagentLaunchHistoryPruned === "untracked-turn"
    ? null
    : { $subagentLaunchHistoryPruned: "untracked-turn" as const };
}

type LaunchScope = { agentId: string; sessionKey: string; storePath?: string };
type LaunchSession = LaunchScope & { sessionId: string };

function activeTurn(runId: string, target: LaunchSession) {
  return hasLiveAgentRunContext(runId) || hasOwnedExecYieldWait(runId, target);
}

function retainReplayable<T extends { updatedAt: number }>(
  rows: T[],
  runId: (row: T) => string,
  target: LaunchSession,
  retained?: (id: string) => boolean,
) {
  const cutoff = Date.now() - DEDUPE_TTL_MS;
  return rows.filter(
    (row, index) =>
      index >= rows.length - RECENT_TASKS + 1 ||
      row.updatedAt >= cutoff ||
      activeTurn(runId(row), target) ||
      retained?.(runId(row)),
  );
}
const missingTask =
  "sessions_spawn could not verify this task's launch budget. Start a new task in an active session.";

type LaunchTurn = {
  agentId?: string;
  sessionKey: string;
  sessionId: string;
  runId: string;
  storePath?: string;
};

async function launchScope(
  input: Pick<LaunchTurn, "agentId" | "sessionKey" | "storePath">,
): Promise<LaunchScope> {
  const { sessionKey } = input;
  const agentId = input.agentId ?? resolveAgentIdFromSessionKey(sessionKey);
  if (isIncognitoSessionKey(sessionKey)) {
    return { agentId, sessionKey, storePath: input.storePath };
  }
  let storePath = input.storePath;
  if (!storePath) {
    const { resolveGatewaySessionStoreTargetInWorker } =
      await import("../../../gateway/session-utils-store-worker.js");
    const target = await resolveGatewaySessionStoreTargetInWorker({
      cfg: getRuntimeConfig(),
      agentId,
      key: sessionKey,
      projection: "list",
    });
    storePath = target.readSource?.path ?? target.storePath;
  }
  const admitted = getSqliteDatabaseAdmissionSourceForPath(storePath);
  return {
    agentId,
    sessionKey,
    storePath:
      admitted?.canonicalPath === storePath
        ? admitted.canonicalPath
        : await preparePhysicalSessionStorePath({ agentId, sessionKey, storePath }),
  };
}

function storeIdentity(scope: LaunchScope) {
  return scope.storePath && !isIncognitoSessionKey(scope.sessionKey)
    ? digest([scope.agentId, scope.storePath])
    : undefined;
}

function scopedOrigin(origin: SubagentLaunchOrigin, scope: LaunchScope) {
  if (origin.agentId !== scope.agentId || origin.sessionKey !== scope.sessionKey) {
    return origin;
  }
  const storeId = storeIdentity(scope);
  if (origin.storeId && origin.storeId !== storeId) {
    return undefined;
  }
  return storeId && !origin.storeId ? { ...origin, storeId } : origin;
}

function patchLaunchEntry(
  scope: LaunchScope,
  update: (entry: InternalSessionEntry, target: LaunchSession) => ReturnType<SessionEntryUpdater>,
  assertCommitAllowed?: () => void,
) {
  const patch = (selected: LaunchScope) =>
    patchSessionEntryCore(
      selected,
      (entry) => update(entry, { ...selected, sessionId: entry.sessionId }),
      { preserveActivity: true, skipMaintenance: true, assertCommitAllowed },
    );
  if (!isIncognitoSessionKey(scope.sessionKey)) {
    return patch(scope);
  }
  return withSubagentSessionSource(scope, async (memory) =>
    memory ? patch({ ...scope, storePath: memory.path }) : null,
  );
}

type LaunchEntry = Pick<
  InternalSessionEntry,
  "sessionId" | "$subagentLaunchTurns" | "$subagentTaskLaunches" | "$subagentLaunchHistoryPruned"
>;

export type LaunchBinding = Pick<
  NonNullable<LaunchEntry["$subagentLaunchTurns"]>[number],
  "origin" | "restrictedOrigin"
>;

type ContinuationTurn = LaunchTurn & {
  assertCommitAllowed?: () => void;
  restrictedOrigin?: SubagentLaunchOrigin;
  isReplay?: () => boolean;
};

function restrictedBinding(origin?: SubagentLaunchOrigin): LaunchBinding {
  return origin ? { origin: null, restrictedOrigin: origin } : { origin: null };
}

function inheritedBinding(
  entry: LaunchEntry,
  target: LaunchSession,
  runId: string,
): LaunchBinding | undefined {
  const { agentId, sessionKey } = target;
  const saved = entry.$subagentLaunchTurns?.find((row) => row.runId === runId);
  if (saved) {
    return saved;
  }
  const run = subagentRuns.get(runId);
  const registered =
    run?.childSessionKey === sessionKey &&
    run.childAgentId === agentId &&
    run.childSessionIdentity?.sessionId === entry.sessionId
      ? run
      : undefined;
  if (registered?.restrictedLaunchOrigin !== undefined && !registered.launchOrigin) {
    return restrictedBinding(registered.restrictedLaunchOrigin ?? undefined);
  }
  if (entry.$subagentLaunchHistoryPruned === "untracked-turn") {
    const restriction =
      registered?.restrictedLaunchOrigin ?? getOwnedExecYieldWait(runId, target)?.restrictedOrigin;
    return restriction && !entry.$subagentTaskLaunches?.some((row) => row.taskId === runId)
      ? restrictedBinding(restriction)
      : undefined;
  }
  return registered?.launchOrigin ? { origin: registered.launchOrigin } : undefined;
}

function activeTaskIds(
  entry: InternalSessionEntry,
  owner: SubagentLaunchOrigin,
  target: LaunchSession,
) {
  const active = new Set<string>();
  const belongs = (origin: SubagentLaunchOrigin) =>
    origin.agentId === owner.agentId &&
    origin.sessionKey === owner.sessionKey &&
    origin.sessionId === owner.sessionId &&
    (!owner.storeId || !origin.storeId || owner.storeId === origin.storeId);
  for (const turn of entry.$subagentLaunchTurns ?? []) {
    if (turn.origin && belongs(turn.origin) && activeTurn(turn.runId, target)) {
      active.add(turn.origin.taskId);
    }
  }
  const retain = (origin?: SubagentLaunchOrigin) => {
    if (origin && belongs(origin)) {
      active.add(origin.taskId);
    }
  };
  forEachRpcSource(({ adapter }) => retain(adapter.subagentLaunchOrigin));
  forEachOwnedExecYieldOrigin(retain);
  for (const child of subagentRuns.values()) {
    const origin = child.launchOrigin;
    if (
      origin &&
      belongs(origin) &&
      (isRetainedUnendedSubagentRun(child) ||
        isYieldedSubagentRun(child) ||
        hasOutstandingSubagentCompletion(child))
    ) {
      active.add(origin.taskId);
    }
  }
  return active;
}

function taskHistoryPatch(
  entry: InternalSessionEntry,
  owner: SubagentLaunchOrigin,
  requests: string[],
  target: LaunchSession,
) {
  const taskId = owner.taskId;
  const others = (entry.$subagentTaskLaunches ?? []).filter((row) => row.taskId !== taskId);
  let active: Set<string> | undefined;
  const next = retainReplayable(
    others,
    (row) => row.taskId,
    target,
    (id) => (active ??= activeTaskIds(entry, owner, target)).has(id),
  );
  if (next.length >= DEDUPE_MAX) {
    return null;
  }
  return {
    ...(next.length < others.length && !entry.$subagentLaunchHistoryPruned
      ? { $subagentLaunchHistoryPruned: true as const }
      : {}),
    $subagentTaskLaunches: [...next, { taskId, updatedAt: Date.now(), requests }],
  };
}

function resolveLaunchTask(entry: LaunchEntry, turn: PreparedLaunchTurn, predecessor?: string) {
  const { agentId, sessionKey, sessionId, runId } = turn;
  const run = getAgentRunContext(runId);
  const resumes =
    predecessor ??
    (run?.sessionId === sessionId &&
    run.sessionKey === sessionKey &&
    (!run.agentId || run.agentId === agentId)
      ? run.resumesRunId
      : undefined);
  const binding = inheritedBinding(entry, turn, runId);
  const source = binding ?? (resumes ? inheritedBinding(entry, turn, resumes) : undefined);
  const inherited = source?.origin;
  const origin = inherited ?? { agentId, sessionKey, sessionId, taskId: resumes ?? runId };
  const known =
    Boolean(inherited) || entry.$subagentTaskLaunches?.some((row) => row.taskId === origin.taskId);
  return {
    origin,
    known,
    inherited: Boolean(inherited),
    restrictedOrigin: source?.restrictedOrigin,
    untracked:
      inherited === null ||
      (!known && !turn.userTurn && entry.$subagentLaunchHistoryPruned === "untracked-turn"),
    unboundPredecessor: binding === undefined ? resumes : undefined,
  };
}

function canInitializeTask(
  entry: InternalSessionEntry,
  task: ReturnType<typeof resolveLaunchTask>,
) {
  return !task.inherited && (!task.unboundPredecessor || !entry.$subagentLaunchHistoryPruned);
}

function appendLaunchBinding(
  entry: InternalSessionEntry,
  runId: string,
  binding: LaunchBinding,
  target: LaunchSession,
) {
  const turns = entry.$subagentLaunchTurns ?? [];
  if (!binding.origin && entry.$subagentTaskLaunches?.some((row) => row.taskId === runId)) {
    return null;
  }
  const next = retainReplayable(turns, (row) => row.runId, target);
  if (next.length >= DEDUPE_MAX) {
    return "full" as const;
  }
  return {
    ...(next.length < turns.length && !entry.$subagentLaunchHistoryPruned
      ? { $subagentLaunchHistoryPruned: true as const }
      : {}),
    $subagentLaunchTurns: [...next, { ...binding, runId, updatedAt: Date.now() }],
  };
}

type LaunchPeer = {
  agentId: string;
  sessionKey: string;
  entry: LaunchEntry;
};

function isLaunchOwner({ agentId, sessionKey, entry }: LaunchPeer, origin: SubagentLaunchOrigin) {
  return (
    origin.agentId === agentId &&
    origin.sessionKey === sessionKey &&
    origin.sessionId === entry.sessionId
  );
}

function* retainedBindings({ agentId, sessionKey, entry }: LaunchPeer): Iterable<LaunchBinding> {
  yield* entry.$subagentLaunchTurns ?? [];
  if (entry.$subagentLaunchHistoryPruned === "untracked-turn") {
    for (const run of getSubagentRunsForChildSession(sessionKey, agentId)) {
      if (run.restrictedLaunchOrigin && run.childSessionIdentity?.sessionId === entry.sessionId) {
        yield restrictedBinding(run.restrictedLaunchOrigin);
      }
    }
  }
}

function sharedLaunchTask(peer: LaunchPeer, origin: SubagentLaunchOrigin) {
  if (
    isLaunchOwner(peer, origin) &&
    peer.entry.$subagentTaskLaunches?.some((row) => row.taskId === origin.taskId)
  ) {
    return "tracked";
  }
  let restricted = false;
  for (const binding of retainedBindings(peer)) {
    if (isDeepStrictEqual(binding.origin ?? binding.restrictedOrigin, origin)) {
      if (binding.origin) {
        return "tracked";
      }
      restricted = true;
    }
  }
  return restricted ? "restricted" : undefined;
}

function sharesRetainedTask(sender: LaunchPeer, peer: LaunchPeer) {
  const key = ({ agentId, sessionKey, sessionId, taskId, storeId }: SubagentLaunchOrigin) =>
    JSON.stringify([agentId, sessionKey, sessionId, taskId, storeId]);
  const retained = new Set<string>();
  const peerTasks = new Set(peer.entry.$subagentTaskLaunches?.map((task) => task.taskId));
  for (const binding of retainedBindings(sender)) {
    const origin = binding.origin ?? binding.restrictedOrigin;
    if (!origin) {
      continue;
    }
    if (isLaunchOwner(peer, origin) && peerTasks.has(origin.taskId)) {
      return true;
    }
    retained.add(key(origin));
  }
  const senderTasks = new Set(sender.entry.$subagentTaskLaunches?.map((task) => task.taskId));
  for (const binding of retainedBindings(peer)) {
    const origin = binding.origin ?? binding.restrictedOrigin;
    if (
      origin &&
      (retained.has(key(origin)) ||
        (isLaunchOwner(sender, origin) && senderTasks.has(origin.taskId)))
    ) {
      return true;
    }
  }
  return false;
}

type PreparedLaunchTurn = LaunchTurn & {
  agentId: string;
  userTurn?: boolean;
  sharedWith?: LaunchPeer;
  liveRestriction?: () => SubagentLaunchOrigin | undefined;
  admittedTarget?: SessionTarget;
};

export async function prepareLaunchTurn(turn: PreparedLaunchTurn, resumesRunId?: string) {
  return (await prepareLaunchContinuation(turn, resumesRunId))?.origin ?? undefined;
}

export async function prepareLaunchContinuation(turn: PreparedLaunchTurn, resumesRunId?: string) {
  let owner: LaunchBinding | undefined;
  const { admittedTarget, agentId, sessionKey } = turn;
  const scope =
    admittedTarget?.physicalStorePath &&
    admittedTarget.agentId === agentId &&
    admittedTarget.sessionKey === sessionKey
      ? { agentId, sessionKey, storePath: admittedTarget.physicalStorePath }
      : await launchScope(turn);
  await patchLaunchEntry(scope, (entry, target) => {
    if (entry.sessionId !== turn.sessionId || entry.swarmCollector) {
      return null;
    }
    const task = resolveLaunchTask(entry, { ...turn, ...target }, resumesRunId);
    const origin = scopedOrigin(task.origin, scope);
    if (!origin) {
      return null;
    }
    const related = task.untracked
      ? (task.restrictedOrigin ?? turn.liveRestriction?.())
      : task.known
        ? origin
        : undefined;
    let restrictedPeer = false;
    if (turn.sharedWith) {
      if (related) {
        const shared = sharedLaunchTask(turn.sharedWith, related);
        if (!shared) {
          return null;
        }
        restrictedPeer = shared === "restricted";
      } else if (
        !task.untracked ||
        !sharesRetainedTask({ agentId, sessionKey, entry }, turn.sharedWith)
      ) {
        return null;
      }
    }
    const sender = task.untracked ? restrictedBinding(related) : { origin };
    owner = restrictedPeer ? restrictedBinding(related) : sender;
    const binding = task.unboundPredecessor
      ? appendLaunchBinding(entry, turn.runId, sender, target)
      : null;
    if (binding === "full") {
      owner = restrictedBinding(related);
      return markUntrackedTurn(entry);
    }
    if (!owner.origin || task.known || !canInitializeTask(entry, task)) {
      return binding;
    }
    const history = taskHistoryPatch(entry, owner.origin, [], target);
    return binding ? { ...binding, ...history } : history;
  });
  return owner;
}

export async function bindLaunchTurn(origin: SubagentLaunchOrigin, turn: LaunchTurn) {
  await writeTurnBinding(origin, turn, "launch");
}

export function bindContinuationTurn(origin: SubagentLaunchOrigin | null, turn: ContinuationTurn) {
  return writeTurnBinding(origin, turn, "continuation");
}

async function writeTurnBinding(
  origin: SubagentLaunchOrigin | null,
  turn: ContinuationTurn,
  purpose: "launch" | "continuation",
  untrackedPredecessor?: string,
) {
  const scope = await launchScope(turn);
  let bound: boolean | undefined;
  const bind = (entry: InternalSessionEntry, target: LaunchSession) => {
    if (entry.sessionId !== turn.sessionId) {
      return null;
    }
    const source =
      origin ??
      turn.restrictedOrigin ??
      (untrackedPredecessor
        ? inheritedBinding(entry, target, untrackedPredecessor)?.restrictedOrigin
        : undefined);
    const scoped = source ? scopedOrigin(source, scope) : null;
    if (
      scoped === undefined ||
      (source &&
        isIncognitoSessionKey(source.sessionKey) !== isIncognitoSessionKey(turn.sessionKey))
    ) {
      throw new Error(missingTask);
    }
    const boundOrigin = origin && scoped;
    const prior = entry.$subagentLaunchTurns?.find((row) => row.runId === turn.runId);
    if (prior) {
      const saved = prior.origin;
      if (boundOrigin && saved === null && purpose === "continuation") {
        bound = false;
        return null;
      }
      if (
        boundOrigin &&
        (!saved ||
          saved.taskId !== boundOrigin.taskId ||
          saved.sessionId !== boundOrigin.sessionId ||
          saved.storeId !== boundOrigin.storeId ||
          saved.sessionKey !== boundOrigin.sessionKey ||
          saved.agentId !== boundOrigin.agentId)
      ) {
        throw new Error(missingTask);
      }
      bound = true;
      return null;
    }
    if (
      purpose === "continuation" &&
      entry.$subagentLaunchHistoryPruned === "untracked-turn" &&
      turn.isReplay?.()
    ) {
      bound = false;
      return null;
    }
    const patch = appendLaunchBinding(
      entry,
      turn.runId,
      boundOrigin ? { origin: boundOrigin } : restrictedBinding(scoped ?? undefined),
      target,
    );
    if (patch === "full") {
      if (purpose === "launch") {
        throw new Error(historyFull);
      }
      bound = false;
      return markUntrackedTurn(entry);
    }
    bound = true;
    return patch;
  };
  await patchLaunchEntry(scope, bind, turn.assertCommitAllowed);
  if (bound === undefined) {
    throw new Error(missingTask);
  }
  return bound;
}

export type TaskLaunch = {
  wasDispatched: () => boolean;
  origin: SubagentLaunchOrigin;
  bindTurn: (turn: LaunchTurn) => Promise<void>;
  dispatch: () => () => void;
  releaseUnsent: (confirmedNonStart?: boolean) => Promise<void>;
};

function digest(parts: string[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("base64url");
}

export async function reserveTaskLaunch(params: {
  limit: number;
  effects?: TaskLaunchEffects;
  sessionKey: string;
  agentId: string;
  entry?: LaunchEntry;
  storePath?: string;
  turnId?: string;
  requestId: string;
}): Promise<TaskLaunch | { error: string }> {
  const { limit, sessionKey, agentId, entry } = params;
  const sessionId = entry?.sessionId;
  const turnId = params.turnId?.trim();
  if (!turnId || !sessionId) {
    return { error: missingTask };
  }
  const turn = { agentId, sessionKey, sessionId, runId: turnId, storePath: params.storePath };
  const refuseWithoutWrite = (error: string) => {
    params.effects?.confirmNoWrite();
    return { error };
  };
  const resolved = resolveLaunchTask(entry, turn);
  if (resolved.untracked) {
    if (!resolved.unboundPredecessor) {
      return refuseWithoutWrite(untrackedTurn);
    }
    params.effects?.start();
    await writeTurnBinding(null, turn, "continuation", resolved.unboundPredecessor);
    return { error: untrackedTurn };
  }
  const source = resolved.origin;
  if (isIncognitoSessionKey(source.sessionKey) !== isIncognitoSessionKey(sessionKey)) {
    return refuseWithoutWrite(missingTask);
  }
  const local =
    source.sessionId === sessionId &&
    source.sessionKey === sessionKey &&
    source.agentId === agentId;
  const scope = await launchScope({
    agentId: source.agentId,
    sessionKey: source.sessionKey,
    storePath: local ? params.storePath : undefined,
  });
  const origin = scopedOrigin(source, scope);
  if (!origin) {
    return refuseWithoutWrite(missingTask);
  }
  if (resolved.unboundPredecessor) {
    params.effects?.start();
    if (!(await bindContinuationTurn(origin, turn))) {
      return { error: untrackedTurn };
    }
  }
  const request = digest([agentId, sessionKey, sessionId, turnId, params.requestId]);
  let denial: string | undefined;
  const written = await patchLaunchEntry(scope, (current, target) => {
    denial = missingTask;
    const tasks = current.$subagentTaskLaunches ?? [];
    const task = tasks.find((row) => row.taskId === origin.taskId);
    if (current.sessionId !== origin.sessionId) {
      return null;
    }
    if (!task && current.$subagentLaunchHistoryPruned === "untracked-turn") {
      denial = untrackedTurn;
      return null;
    }
    if (!task && !canInitializeTask(current, resolved)) {
      return null;
    }
    const requests = task?.requests ?? [];
    const admission = resolveTaskLaunchAdmission(requests, request, limit);
    const patch = admission.ok && taskHistoryPatch(current, origin, [...requests, request], target);
    if (!patch) {
      denial = admission.ok ? historyFull : admission.error;
      return null;
    }
    denial = undefined;
    params.effects?.start();
    return patch;
  });
  if (denial) {
    return resolved.unboundPredecessor ? { error: denial } : refuseWithoutWrite(denial);
  }
  if (!written) {
    return { error: missingTask };
  }
  let dispatched = false;
  let released = false;
  return {
    origin,
    wasDispatched: () => dispatched,
    async bindTurn(child) {
      await bindLaunchTurn(origin, child);
    },
    dispatch() {
      const previouslyDispatched = dispatched;
      dispatched = true;
      return () => {
        dispatched = previouslyDispatched;
      };
    },
    async releaseUnsent(confirmedNonStart = false) {
      if (released || (dispatched && !confirmedNonStart)) {
        return;
      }
      released = true;
      await patchLaunchEntry(scope, (current) => {
        const tasks = current.$subagentTaskLaunches;
        const task = tasks?.find((row) => row.taskId === origin.taskId);
        if (current.sessionId !== origin.sessionId || !tasks || !task?.requests.includes(request)) {
          return null;
        }
        task.requests = task.requests.filter((id) => id !== request);
        return { $subagentTaskLaunches: tasks };
      });
    },
  };
}
