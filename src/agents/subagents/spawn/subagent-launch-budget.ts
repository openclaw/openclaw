import { createHash } from "node:crypto";
import { patchSessionEntryCore } from "../../../config/sessions/session-accessor.sqlite-entry.js";
import { resolveSessionStorePathForScope } from "../../../config/sessions/session-store-path.js";
import type { InternalSessionEntry, SubagentLaunchOrigin } from "../../../config/sessions/types.js";
import { DEDUPE_MAX, DEDUPE_TTL_MS } from "../../../gateway/server-constants.js";
import { getAgentRunContext, hasLiveAgentRunContext } from "../../../infra/agent-run-registry.js";
import { resolveTaskLaunchAdmission } from "../../child-admission.js";
import { hasOutstandingSubagentCompletion } from "../registry/subagent-delivery-state.js";
import { subagentRuns } from "../registry/subagent-registry-memory.js";
import {
  isRetainedUnendedSubagentRun,
  isYieldedSubagentRun,
} from "../registry/subagent-run-liveness.js";

const RECENT_TASKS = 32;
const historyFull =
  "sessions_spawn cannot safely track another task while older launches can still replay. Wait for those tasks to settle, then retry.";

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

function launchScope(scope: Pick<LaunchTurn, "agentId" | "sessionKey" | "storePath">) {
  return {
    agentId: scope.agentId,
    sessionKey: scope.sessionKey,
    storePath: resolveSessionStorePathForScope(scope),
  };
}

function inheritedOrigin(
  entry: Pick<InternalSessionEntry, "sessionId" | "subagentLaunchTurns">,
  agentId: string,
  sessionKey: string,
  runId: string,
) {
  const saved = entry.subagentLaunchTurns?.find((row) => row.runId === runId)?.origin;
  if (saved) {
    return saved;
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
    origin.sessionId === owner.sessionId;
  for (const turn of entry.subagentLaunchTurns ?? []) {
    if (belongs(turn.origin) && hasLiveAgentRunContext(turn.runId)) {
      active.add(turn.origin.taskId);
    }
  }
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
    ...(next.length < others.length ? { subagentLaunchHistoryPruned: true as const } : {}),
    subagentTaskLaunches: [...next, { taskId, updatedAt: Date.now(), requests }],
  };
}

export async function prepareLaunchTurn(
  turn: LaunchTurn & { agentId: string },
  resumesRunId?: string,
) {
  if (resumesRunId) {
    await bindLaunchTurn({ resumesRunId, agentId: turn.agentId }, turn);
    return undefined;
  }
  const { agentId, sessionKey, sessionId, runId } = turn;
  let owner: SubagentLaunchOrigin | undefined;
  await patchSessionEntryCore(
    launchScope(turn),
    (entry) => {
      if (entry.sessionId !== sessionId || entry.swarmCollector) {
        return null;
      }
      const inherited = inheritedOrigin(entry, agentId, sessionKey, runId);
      owner = inherited ?? { agentId, sessionKey, sessionId, taskId: runId };
      if (inherited || entry.subagentTaskLaunches?.some((row) => row.taskId === runId)) {
        return null;
      }
      return taskHistoryPatch(entry, owner, []);
    },
    writeOptions,
  );
  return owner;
}

export async function bindLaunchTurn(
  source: SubagentLaunchOrigin | { resumesRunId: string; agentId: string },
  turn: LaunchTurn,
) {
  let bound = false;
  await patchSessionEntryCore(
    launchScope(turn),
    (entry) => {
      if (entry.sessionId !== turn.sessionId) {
        return null;
      }
      let origin: SubagentLaunchOrigin;
      if ("resumesRunId" in source) {
        const { agentId, resumesRunId } = source;
        const inherited = inheritedOrigin(entry, agentId, turn.sessionKey, resumesRunId);
        origin = inherited ?? {
          agentId,
          sessionKey: turn.sessionKey,
          sessionId: turn.sessionId,
          taskId: resumesRunId,
        };
      } else {
        origin = source;
      }
      const turns = entry.subagentLaunchTurns ?? [];
      const prior = turns.find((row) => row.runId === turn.runId);
      if (prior) {
        bound =
          prior.origin.taskId === origin.taskId &&
          prior.origin.sessionId === origin.sessionId &&
          prior.origin.sessionKey === origin.sessionKey &&
          prior.origin.agentId === origin.agentId;
        return null;
      }
      const next = retainReplayable(turns, (row) => row.runId);
      if (next.length >= DEDUPE_MAX) {
        throw new Error(historyFull);
      }
      bound = true;
      return {
        ...(next.length < turns.length ? { subagentLaunchHistoryPruned: true as const } : {}),
        subagentLaunchTurns: [...next, { runId: turn.runId, origin, updatedAt: Date.now() }],
      };
    },
    writeOptions,
  );
  if (!bound) {
    throw new Error(missingTask);
  }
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
  entry?: Pick<InternalSessionEntry, "sessionId" | "subagentLaunchTurns">;
  turnId?: string;
  requestId: string;
}): Promise<TaskLaunch | { error: string }> {
  const { limit, sessionKey, agentId, entry } = params;
  const sessionId = entry?.sessionId;
  const turnId = params.turnId?.trim();
  if (!turnId || !sessionId) {
    return { error: missingTask };
  }
  const run = getAgentRunContext(turnId);
  const resumes =
    run?.sessionId === sessionId &&
    run.sessionKey === sessionKey &&
    (!run.agentId || run.agentId === agentId)
      ? run.resumesRunId
      : undefined;
  const sourceTurn = resumes ?? turnId;
  const binding = inheritedOrigin(entry, agentId, sessionKey, turnId);
  const inherited =
    binding ?? (resumes ? inheritedOrigin(entry, agentId, sessionKey, resumes) : undefined);
  const origin = inherited ?? { agentId, sessionKey, sessionId, taskId: sourceTurn };
  if (resumes && !binding) {
    await bindLaunchTurn(origin, { agentId, sessionKey, sessionId, runId: turnId });
  }
  const scope = launchScope(origin);
  const request = digest([agentId, sessionKey, sessionId, turnId, params.requestId]);
  let denial: string | undefined = missingTask;
  const written = await patchSessionEntryCore(
    scope,
    (current) => {
      const tasks = current.subagentTaskLaunches ?? [];
      const task = tasks.find((row) => row.taskId === origin.taskId);
      const missingContinuation = !task && (inherited || resumes);
      if (
        current.sessionId !== origin.sessionId ||
        (missingContinuation &&
          (current.subagentLaunchHistoryPruned ||
            origin.sessionId !== sessionId ||
            origin.agentId !== agentId ||
            origin.sessionKey !== sessionKey))
      ) {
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
    },
    writeOptions,
  );
  if (denial || !written) {
    return { error: denial ?? missingTask };
  }
  let dispatched = false;
  let released = false;
  return {
    origin,
    wasDispatched: () => dispatched,
    async bindTurn(turn) {
      await bindLaunchTurn(origin, turn);
      dispatched = true;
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
      await patchSessionEntryCore(
        scope,
        (current) => {
          const tasks = current.subagentTaskLaunches;
          const task = tasks?.find((row) => row.taskId === origin.taskId);
          if (
            current.sessionId !== origin.sessionId ||
            !tasks ||
            !task?.requests.includes(request)
          ) {
            return null;
          }
          task.requests = task.requests.filter((id) => id !== request);
          return { subagentTaskLaunches: tasks };
        },
        writeOptions,
      );
    },
  };
}
