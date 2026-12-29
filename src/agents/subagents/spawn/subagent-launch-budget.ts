import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { getRuntimeConfig } from "../../../config/config.js";
import { patchSessionEntryCore } from "../../../config/sessions/session-accessor.sqlite-entry.js";
import type { SessionEntryUpdater } from "../../../config/sessions/session-entry-patch-source.js";
import { preparePhysicalSessionStorePath } from "../../../config/sessions/session-store-path.js";
import type { InternalSessionEntry, SubagentLaunchOrigin } from "../../../config/sessions/types.js";
import { DEDUPE_MAX, DEDUPE_TTL_MS } from "../../../gateway/server-constants.js";
import { getAgentRunContext, hasLiveAgentRunContext } from "../../../infra/agent-run-registry.js";
import {
  isIncognitoSessionKey,
  resolveAgentIdFromSessionKey,
} from "../../../routing/session-key.js";
import { forEachRpcSource } from "../../../sessions/session-controller.rpc-sources.js";
import type { SessionTarget } from "../../../sessions/session-controller.target.js";
import { resolveTaskLaunchAdmission } from "../../child-admission.js";
import { hasOutstandingSubagentCompletion } from "../registry/subagent-delivery-state.js";
import { subagentRuns } from "../registry/subagent-registry-memory.js";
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
  return entry.subagentLaunchHistoryPruned === "untracked-turn"
    ? null
    : { subagentLaunchHistoryPruned: "untracked-turn" as const };
}

function retainReplayable<T extends { updatedAt: number }>(
  rows: T[],
  runId: (row: T) => string,
  retained?: (id: string) => boolean,
) {
  const cutoff = Date.now() - DEDUPE_TTL_MS;
  return rows.filter(
    (row, index) =>
      index >= rows.length - RECENT_TASKS + 1 ||
      row.updatedAt >= cutoff ||
      hasLiveAgentRunContext(runId(row)) ||
      retained?.(runId(row)),
  );
}
const missingTask =
  "sessions_spawn could not verify this task's launch budget. Start a new task in an active session.";
const writeOptions = { preserveActivity: true, skipMaintenance: true };

type LaunchTurn = {
  agentId?: string;
  sessionKey: string;
  sessionId: string;
  runId: string;
  storePath?: string;
};

type LaunchScope = { agentId: string; sessionKey: string; storePath?: string };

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
  return {
    agentId,
    sessionKey,
    storePath: await preparePhysicalSessionStorePath({ agentId, sessionKey, storePath }),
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

function patchLaunchEntry(scope: LaunchScope, update: SessionEntryUpdater) {
  if (!isIncognitoSessionKey(scope.sessionKey)) {
    return patchSessionEntryCore(scope, update, writeOptions);
  }
  return withSubagentSessionSource(scope, async (memory) =>
    memory
      ? patchSessionEntryCore({ ...scope, storePath: memory.path }, update, writeOptions)
      : null,
  );
}

type LaunchEntry = Pick<
  InternalSessionEntry,
  "sessionId" | "subagentLaunchTurns" | "subagentTaskLaunches" | "subagentLaunchHistoryPruned"
>;

function inheritedOrigin(entry: LaunchEntry, agentId: string, sessionKey: string, runId: string) {
  const saved = entry.subagentLaunchTurns?.find((row) => row.runId === runId);
  if (saved || entry.subagentLaunchHistoryPruned === "untracked-turn") {
    return saved?.origin;
  }
  const registered = subagentRuns.get(runId);
  return registered?.childSessionKey === sessionKey &&
    registered.childAgentId === agentId &&
    registered.childSessionIdentity?.sessionId === entry.sessionId
    ? registered.launchOrigin
    : undefined;
}

function activeTaskIds(entry: InternalSessionEntry, owner: SubagentLaunchOrigin) {
  const active = new Set<string>();
  const belongs = (origin: SubagentLaunchOrigin) =>
    origin.agentId === owner.agentId &&
    origin.sessionKey === owner.sessionKey &&
    origin.sessionId === owner.sessionId &&
    (!owner.storeId || !origin.storeId || owner.storeId === origin.storeId);
  for (const turn of entry.subagentLaunchTurns ?? []) {
    if (turn.origin && belongs(turn.origin) && hasLiveAgentRunContext(turn.runId)) {
      active.add(turn.origin.taskId);
    }
  }
  forEachRpcSource(({ adapter }) => {
    const origin = adapter.subagentLaunchOrigin;
    if (origin && belongs(origin)) {
      active.add(origin.taskId);
    }
  });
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
) {
  const taskId = owner.taskId;
  const others = (entry.subagentTaskLaunches ?? []).filter((row) => row.taskId !== taskId);
  let active: Set<string> | undefined;
  const next = retainReplayable(
    others,
    (row) => row.taskId,
    (id) => (active ??= activeTaskIds(entry, owner)).has(id),
  );
  if (next.length >= DEDUPE_MAX) {
    return null;
  }
  return {
    ...(next.length < others.length && !entry.subagentLaunchHistoryPruned
      ? { subagentLaunchHistoryPruned: true as const }
      : {}),
    subagentTaskLaunches: [...next, { taskId, updatedAt: Date.now(), requests }],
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
  const binding = inheritedOrigin(entry, agentId, sessionKey, runId);
  const inherited =
    binding === undefined && resumes
      ? inheritedOrigin(entry, agentId, sessionKey, resumes)
      : binding;
  const origin = inherited ?? { agentId, sessionKey, sessionId, taskId: resumes ?? runId };
  const known =
    Boolean(inherited) || entry.subagentTaskLaunches?.some((row) => row.taskId === origin.taskId);
  return {
    origin,
    known,
    inherited: Boolean(inherited),
    untracked:
      inherited === null ||
      (!known && !turn.userTurn && entry.subagentLaunchHistoryPruned === "untracked-turn"),
    needsBinding: Boolean(resumes && binding === undefined),
  };
}

function canInitializeTask(
  entry: InternalSessionEntry,
  task: ReturnType<typeof resolveLaunchTask>,
) {
  return !task.inherited && (!task.needsBinding || !entry.subagentLaunchHistoryPruned);
}

function appendLaunchBinding(
  entry: InternalSessionEntry,
  runId: string,
  origin: SubagentLaunchOrigin | null,
) {
  const turns = entry.subagentLaunchTurns ?? [];
  if (!origin && entry.subagentTaskLaunches?.some((row) => row.taskId === runId)) {
    return null;
  }
  const next = retainReplayable(turns, (row) => row.runId);
  if (next.length >= DEDUPE_MAX) {
    return "full" as const;
  }
  return {
    ...(next.length < turns.length && !entry.subagentLaunchHistoryPruned
      ? { subagentLaunchHistoryPruned: true as const }
      : {}),
    subagentLaunchTurns: [...next, { runId, origin, updatedAt: Date.now() }],
  };
}

type LaunchPeer = {
  agentId: string;
  sessionKey: string;
  entry: Pick<InternalSessionEntry, "sessionId" | "subagentLaunchTurns" | "subagentTaskLaunches">;
};

function isLaunchOwner({ agentId, sessionKey, entry }: LaunchPeer, origin: SubagentLaunchOrigin) {
  return (
    origin.agentId === agentId &&
    origin.sessionKey === sessionKey &&
    origin.sessionId === entry.sessionId
  );
}

function sharesLaunchTask(peer: LaunchPeer, origin: SubagentLaunchOrigin) {
  return (
    peer.entry.subagentLaunchTurns?.some((turn) => isDeepStrictEqual(turn.origin, origin)) ||
    (isLaunchOwner(peer, origin) &&
      peer.entry.subagentTaskLaunches?.some((task) => task.taskId === origin.taskId))
  );
}

function sharesRetainedTask(sender: LaunchPeer, peer: LaunchPeer) {
  const key = ({ agentId, sessionKey, sessionId, taskId, storeId }: SubagentLaunchOrigin) =>
    JSON.stringify([agentId, sessionKey, sessionId, taskId, storeId]);
  const retained = new Set<string>();
  const peerTasks = new Set(peer.entry.subagentTaskLaunches?.map((task) => task.taskId));
  for (const { origin } of sender.entry.subagentLaunchTurns ?? []) {
    if (!origin) {
      continue;
    }
    if (isLaunchOwner(peer, origin) && peerTasks.has(origin.taskId)) {
      return true;
    }
    retained.add(key(origin));
  }
  const senderTasks = new Set(sender.entry.subagentTaskLaunches?.map((task) => task.taskId));
  return peer.entry.subagentLaunchTurns?.some(
    ({ origin }) =>
      origin &&
      (retained.has(key(origin)) ||
        (isLaunchOwner(sender, origin) && senderTasks.has(origin.taskId))),
  );
}

type PreparedLaunchTurn = LaunchTurn & {
  agentId: string;
  userTurn?: boolean;
  sharedWith?: LaunchPeer;
  admittedTarget?: SessionTarget;
};

export async function prepareLaunchTurn(turn: PreparedLaunchTurn, resumesRunId?: string) {
  return (await prepareLaunchContinuation(turn, resumesRunId)) ?? undefined;
}

export async function prepareLaunchContinuation(turn: PreparedLaunchTurn, resumesRunId?: string) {
  let owner: SubagentLaunchOrigin | null | undefined;
  const { admittedTarget, agentId, sessionKey } = turn;
  const scope =
    admittedTarget?.physicalStorePath &&
    admittedTarget.agentId === agentId &&
    admittedTarget.sessionKey === sessionKey
      ? { agentId, sessionKey, storePath: admittedTarget.physicalStorePath }
      : await launchScope(turn);
  await patchLaunchEntry(scope, (entry) => {
    if (entry.sessionId !== turn.sessionId || entry.swarmCollector) {
      return null;
    }
    const task = resolveLaunchTask(entry, turn, resumesRunId);
    const origin = scopedOrigin(task.origin, scope);
    if (!origin) {
      return null;
    }
    if (turn.sharedWith) {
      const shared = task.untracked
        ? sharesRetainedTask({ agentId, sessionKey, entry }, turn.sharedWith)
        : task.known && sharesLaunchTask(turn.sharedWith, origin);
      if (!shared) {
        return null;
      }
    }
    owner = task.untracked ? null : origin;
    const binding = task.needsBinding ? appendLaunchBinding(entry, turn.runId, owner) : null;
    if (binding === "full") {
      owner = null;
      return markUntrackedTurn(entry);
    }
    if (!owner || task.known || !canInitializeTask(entry, task)) {
      return binding;
    }
    const history = taskHistoryPatch(entry, owner, []);
    return binding ? { ...binding, ...history } : history;
  });
  return owner;
}

export async function bindLaunchTurn(origin: SubagentLaunchOrigin, turn: LaunchTurn) {
  await writeTurnBinding(origin, turn, "launch");
}

export function bindContinuationTurn(origin: SubagentLaunchOrigin | null, turn: LaunchTurn) {
  return writeTurnBinding(origin, turn, "continuation");
}

async function writeTurnBinding(
  origin: SubagentLaunchOrigin | null,
  turn: LaunchTurn,
  purpose: "launch" | "continuation",
) {
  const scope = await launchScope(turn);
  const boundOrigin = origin === null ? null : scopedOrigin(origin, scope);
  if (
    boundOrigin === undefined ||
    (origin && isIncognitoSessionKey(origin.sessionKey) !== isIncognitoSessionKey(turn.sessionKey))
  ) {
    throw new Error(missingTask);
  }
  let bound: boolean | undefined;
  await patchLaunchEntry(scope, (entry) => {
    if (entry.sessionId !== turn.sessionId) {
      return null;
    }
    const prior = entry.subagentLaunchTurns?.find((row) => row.runId === turn.runId);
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
    const patch = appendLaunchBinding(entry, turn.runId, boundOrigin);
    if (patch === "full") {
      if (purpose === "launch") {
        throw new Error(historyFull);
      }
      bound = false;
      return markUntrackedTurn(entry);
    }
    bound = true;
    return patch;
  });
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
  const resolved = resolveLaunchTask(entry, turn);
  if (resolved.untracked) {
    if (resolved.needsBinding) {
      await bindContinuationTurn(null, turn);
    }
    return { error: untrackedTurn };
  }
  const source = resolved.origin;
  if (isIncognitoSessionKey(source.sessionKey) !== isIncognitoSessionKey(sessionKey)) {
    return { error: missingTask };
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
    return { error: missingTask };
  }
  if (resolved.needsBinding && !(await bindContinuationTurn(origin, turn))) {
    return { error: untrackedTurn };
  }
  const request = digest([agentId, sessionKey, sessionId, turnId, params.requestId]);
  let denial: string | undefined = missingTask;
  const written = await patchLaunchEntry(scope, (current) => {
    const tasks = current.subagentTaskLaunches ?? [];
    const task = tasks.find((row) => row.taskId === origin.taskId);
    if (current.sessionId !== origin.sessionId) {
      return null;
    }
    if (!task && current.subagentLaunchHistoryPruned === "untracked-turn") {
      denial = untrackedTurn;
      return null;
    }
    if (!task && !canInitializeTask(current, resolved)) {
      return null;
    }
    const requests = task?.requests ?? [];
    const admission = resolveTaskLaunchAdmission(requests, request, limit);
    if (!admission.ok) {
      denial = admission.error;
      return null;
    }
    const patch = taskHistoryPatch(current, origin, [...requests, request]);
    denial = patch ? undefined : historyFull;
    return patch;
  });
  if (denial || !written) {
    return { error: denial ?? missingTask };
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
        const tasks = current.subagentTaskLaunches;
        const task = tasks?.find((row) => row.taskId === origin.taskId);
        if (current.sessionId !== origin.sessionId || !tasks || !task?.requests.includes(request)) {
          return null;
        }
        task.requests = task.requests.filter((id) => id !== request);
        return { subagentTaskLaunches: tasks };
      });
    },
  };
}
