import { raceWithTimeout } from "../../../../packages/retry/src/index.js";
import { matchesPersistedClientRunId } from "../../../config/sessions/terminal-status.js";
import {
  clearGatewayContextResolver,
  getGatewayContextResolver,
} from "../../../plugins/runtime/gateway-request-scope.js";
import { runWithGatewayDetachedWorkContinuation } from "../../../process/gateway-work-admission.js";
import { captureSessionTarget } from "../../../sessions/session-controller.lifecycle.js";
import {
  getRpcSourceForGateway,
  getRpcSourceIdentity,
  getRpcSourceLifecycleGeneration,
  type RpcSourceRef,
} from "../../../sessions/session-controller.rpc-sources.js";
import { sessionTargetOwnersMatch } from "../../../sessions/session-controller.target.js";
import {
  isDashboardSessionKey,
  isOneShotRunSessionKey,
} from "../../../sessions/session-key-utils.js";
import { runInDetachedAsyncContext } from "../../../shared/detached-async-context.js";
import { captureExecRequestPresence, stopTaskExecProcesses } from "../../bash-process-control.js";
import { describeEndedTaskCommands } from "../../bash-process-observation.js";
import {
  listExecSessionsForCancellation,
  listRunningSessions,
  listRunningYieldedCommands,
  listUnreadExitSummaries,
  settleUnreadExitOwnership,
  type ProcessSession,
  type TaskCommandOwner,
} from "../../bash-process-registry.js";
import { resolveActiveEmbeddedRunOwnerByRunId } from "../../embedded-agent-runner/runs.js";
import { retireRequesterFollowupAuthority } from "../requester-cron-authority.js";
import {
  matchesSubagentChildSessionIdentity,
  resolveSubagentChildAuthority,
  resolveSubagentChildAgentId,
} from "./subagent-child-owner-match.js";
import type { SubagentKillSession } from "./subagent-control-session.js";
import {
  isDeliveryTerminalForRequesterSettle,
  pendingLateExecRunId,
} from "./subagent-delivery-state.js";
import { subagentRegistryLog as log } from "./subagent-registry-lifecycle-log.js";
import {
  getCurrentSubagentRunOwner,
  getRecordedSubagentChildAuthority,
  getSubagentRunsForChildSession,
  getSubagentRunsForRequesterSession,
  subagentRuns,
} from "./subagent-registry-memory.js";
import { hasDescendantRunAwaitingSettleFromRuns } from "./subagent-registry-queries.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { hasRequesterTurn, isSubagentPausedByYield } from "./subagent-requester-turn-custody.js";
import {
  getSubagentRunRuntimeKey,
  isSameSubagentRunOwner,
  isSameSubagentTask,
  latestSubagentRun,
} from "./subagent-run-generation.js";
import { hasSubagentRunEnded, isYieldedSubagentRun } from "./subagent-run-liveness.js";

const retiredExecutions = new WeakMap<object, RpcSourceRef | undefined>();

export type CapturedSubagentExecution = {
  readonly entry: SubagentRunRecord;
  readonly runId: string;
  readonly execution: RpcSourceRef;
};

export function captureSubagentEmbeddedExecution(entry: SubagentRunRecord) {
  if (resolveSubagentChildAuthority(entry).status === "mismatch") {
    return undefined;
  }
  const owner = resolveActiveEmbeddedRunOwnerByRunId(entry.runId);
  return owner?.sessionKey === entry.childSessionKey &&
    (!entry.childSessionIdentity?.sessionId ||
      owner.sessionId === entry.childSessionIdentity.sessionId)
    ? owner
    : undefined;
}

export function captureSubagentExecution(params: {
  entry: SubagentRunRecord;
  session: Pick<SubagentKillSession, "agentId" | "storePath" | "entry">;
}): CapturedSubagentExecution | undefined {
  const entry = getCurrentSubagentRunOwner(subagentRuns, params.entry) ?? params.entry;
  const authority = resolveSubagentChildAuthority(entry);
  if (authority.status === "mismatch") {
    return undefined;
  }
  const target = captureSessionTarget({
    storeScope: params.session.storePath,
    sessionKey: entry.childSessionKey,
    agentId: params.session.agentId,
    incarnation:
      authority.status === "legacy-unverified"
        ? entry.childSessionIdentity?.sessionId
        : params.session.entry?.sessionId,
  });
  const runtimeKey = getSubagentRunRuntimeKey(entry);
  const retiredExecution = retiredExecutions.get(runtimeKey);
  const execution = retiredExecutions.has(runtimeKey)
    ? retiredExecution
    : getRpcSourceForGateway(entry.runId, getGatewayContextResolver(entry), target);
  const retiredTarget = retiredExecution?.input.mailbox.owner.target;
  if (
    !execution ||
    execution.adapter.kind !== "agent" ||
    (retiredTarget && !sessionTargetOwnersMatch(retiredTarget, target))
  ) {
    return undefined;
  }
  const identity = getRpcSourceIdentity(execution);
  const lifecycleGeneration = getRpcSourceLifecycleGeneration(execution);
  if (
    identity.sessionKey !== entry.childSessionKey ||
    identity.agentId !== authority.childAgentId ||
    entry.childSessionIdentity?.lifecycleRevision !== params.session.entry?.lifecycleRevision ||
    (authority.status === "legacy-unverified"
      ? entry.childSessionIdentity?.sessionId !== undefined &&
        identity.sessionId !== entry.childSessionIdentity.sessionId
      : identity.sessionId !== params.session.entry?.sessionId) ||
    (entry.execution.lifecycleGeneration !== undefined &&
      lifecycleGeneration !== entry.execution.lifecycleGeneration)
  ) {
    return undefined;
  }
  return { entry, runId: entry.runId, execution };
}

export function assertCapturedSubagentExecutionCurrent(
  captured: CapturedSubagentExecution,
  selectedEntry: SubagentRunRecord,
): void {
  const input = captured.execution.input;
  const cleanupSettled = input.phase === "consumed" && !input.mailbox.entries.includes(input);
  if (!cleanupSettled) {
    const entry = getCurrentSubagentRunOwner(subagentRuns, selectedEntry) ?? captured.entry;
    const target = input.target;
    const rpcSource =
      target && getRpcSourceForGateway(captured.runId, getGatewayContextResolver(input), target);
    if (
      entry.runId !== captured.runId ||
      (rpcSource !== undefined && rpcSource !== captured.execution)
    ) {
      throw new Error("Subagent execution owner changed during cancellation");
    }
  }
}

export function retireSubagentGatewayBinding(observed: SubagentRunRecord): void {
  const entry = getCurrentSubagentRunOwner(subagentRuns, observed) ?? observed;
  retireRequesterFollowupAuthority(entry);
  const runtimeKey = getSubagentRunRuntimeKey(entry);
  if (!retiredExecutions.has(runtimeKey)) {
    const execution = getRpcSourceForGateway(entry.runId, getGatewayContextResolver(entry));
    retiredExecutions.set(runtimeKey, execution);
    if (execution) {
      const release = () => {
        retiredExecutions.set(runtimeKey, undefined);
      };
      void execution.input.settlement.promise.then(release, release);
    }
  }
  clearGatewayContextResolver(entry);
}

function hasRetainedControllerExecution(entry: SubagentRunRecord): boolean {
  const current = getCurrentSubagentRunOwner(subagentRuns, entry) ?? entry;
  const runtimeKey = getSubagentRunRuntimeKey(current);
  if (retiredExecutions.has(runtimeKey)) {
    return retiredExecutions.get(runtimeKey) !== undefined;
  }
  const resolver = getGatewayContextResolver(current);
  return resolver ? getRpcSourceForGateway(current.runId, resolver) !== undefined : false;
}

async function hasActiveBinding(sessionKey: string) {
  try {
    const { listSessionBindingsBySessionAsync } =
      await import("../../../infra/outbound/session-binding-service.js");
    const bindings = await listSessionBindingsBySessionAsync(sessionKey);
    return bindings.some((binding) => binding.status === "active");
  } catch {
    return undefined;
  }
}

function reviewRequester(child: SubagentRunRecord) {
  const requester =
    subagentRuns.getRequesterCompletion(child) ?? subagentRuns.getRequesterRunInstance(child);
  return requester && subagentRuns.get(requester.runId);
}

export function pendingDescendantReview(entry: SubagentRunRecord, replyReady = false) {
  if (
    (entry.execution.outcome?.status !== "ok" &&
      !(replyReady && entry.execution.endedAt === undefined)) ||
    entry.cleanupCompletedAt !== undefined ||
    entry.completion?.reviewedFinal ||
    entry.suppressCompletionDelivery ||
    entry.suppressAnnounceReason ||
    isDeliveryTerminalForRequesterSettle(entry)
  ) {
    return false;
  }
  if (entry.wakeOnDescendantSettle) {
    return true;
  }
  const runs = new Map([[entry.runId, entry]]);
  for (const parent of runs.values()) {
    for (const child of getSubagentRunsForRequesterSession(parent.childSessionKey)) {
      const requester = reviewRequester(child);
      if (
        requester
          ? isSameSubagentRunOwner(requester, parent)
          : hasRequesterTurn(child, parent.runId)
      ) {
        runs.set(child.runId, child);
      }
    }
  }
  return runs.size > 1 && hasDescendantRunAwaitingSettleFromRuns(runs, entry.childSessionKey);
}

function taskForReview(sessionKey: string, runId: string) {
  for (const child of getSubagentRunsForRequesterSession(sessionKey)) {
    const receipt = child.delivery?.requesterDelivery;
    if (
      receipt?.state !== "consumed" ||
      !receipt.runId ||
      !matchesPersistedClientRunId(receipt.runId, runId)
    ) {
      continue;
    }
    const parent = reviewRequester(child);
    if (parent && pendingDescendantReview(parent)) {
      return parent;
    }
  }
  return undefined;
}

const TASK_LAUNCH_BINDING_TIMEOUT_MS = 500;
const boundAtCompletion = new WeakMap<object, boolean | "unresolved">();

export async function captureSubagentProcessTask(
  runId: string,
  session: { sessionKey?: string; agentId?: string; sessionId?: string },
  signal?: AbortSignal,
) {
  const registered = subagentRuns.get(runId);
  if (!session.sessionKey || (registered && hasSubagentRunEnded(registered))) {
    return undefined;
  }
  const entry = registered ?? taskForReview(session.sessionKey, runId);
  if (!entry || entry.childSessionKey !== session.sessionKey) {
    return undefined;
  }
  const owner = getRecordedSubagentChildAuthority(entry);
  if (
    owner.status !== "verified" ||
    !matchesSubagentChildSessionIdentity(
      { childSessionIdentity: { sessionId: owner.sessionIdentity.sessionId } },
      session,
    ) ||
    (session.agentId && session.agentId !== owner.childAgentId)
  ) {
    return undefined;
  }
  const taskRunId = entry.taskRunId ?? entry.runId;
  if (entry.spawnMode !== "session") {
    return { taskRunId };
  }
  signal?.throwIfAborted();
  const binding = hasActiveBinding(entry.childSessionKey);
  const bound = await raceWithTimeout(
    binding,
    TASK_LAUNCH_BINDING_TIMEOUT_MS,
    () => "pending" as const,
    { signal },
  );
  if (bound !== false && bound !== "pending") {
    return undefined;
  }
  return {
    taskRunId: bound === false ? taskRunId : undefined,
    pendingTask: { taskRunId, runtimeKey: getSubagentRunRuntimeKey(entry), binding },
  };
}

export function settlePendingSubagentProcessTask(session: ProcessSession) {
  const { pendingSubagentTask: pendingTask, sessionKey, agentId } = session;
  if (!pendingTask || !sessionKey) {
    return;
  }
  if (session.startedByTaskRunId && !boundAtCompletion.has(pendingTask.runtimeKey)) {
    delete session.pendingSubagentTask;
    return;
  }
  runInDetachedAsyncContext(() => {
    void pendingTask.binding
      .then((active) =>
        runWithGatewayDetachedWorkContinuation(async () => {
          const currentTask = () =>
            latestSubagentRun(getSubagentRunsForChildSession(sessionKey, agentId), (run) =>
              isSameSubagentTask(run, { runId: pendingTask.taskRunId }),
            );
          const owner = currentTask();
          const key = owner ? getSubagentRunRuntimeKey(owner) : pendingTask.runtimeKey;
          const completion = boundAtCompletion.get(key);
          const taskRunId =
            active === false && completion !== true && (owner || completion !== undefined)
              ? pendingTask.taskRunId
              : undefined;
          if (taskRunId || session.startedByTaskRunId) {
            await session.durable?.setTaskRunId?.(taskRunId).catch((error: unknown) => {
              log.warn("failed to persist a subagent command's task owner", {
                sessionKey,
                error,
              });
            });
            session.startedByTaskRunId = taskRunId;
          }
          delete session.pendingSubagentTask;
          settleUnreadExitOwnership(sessionKey, pendingTask, taskRunId);
          for (const member of listExecSessionsForCancellation()) {
            if (member.pendingSubagentTask === pendingTask) {
              member.startedByTaskRunId = taskRunId;
              delete member.pendingSubagentTask;
            }
          }
          if (taskRunId) {
            const current = currentTask();
            if (current) {
              await finishEndedSubagentTask(current);
            } else if (boundAtCompletion.get(key) === false) {
              await stopTaskProcesses(taskRunId, sessionKey, agentId);
            }
          }
        }, "subagents:late-task-process-owner"),
      )
      .catch((error: unknown) => {
        log.warn("failed to record a subagent command's task owner", {
          sessionKey: session.sessionKey,
          error,
        });
      });
  });
}

function holdsProcesses(run: SubagentRunRecord) {
  return (
    !hasSubagentRunEnded(run) ||
    isYieldedSubagentRun(run) ||
    run.suppressAnnounceReason === "steer-restart" ||
    pendingDescendantReview(run)
  );
}

function taskIsLive(taskRunId: string, sessionKey: string, agentId?: string) {
  for (const run of getSubagentRunsForChildSession(sessionKey, agentId)) {
    if (isSameSubagentTask(run, { runId: taskRunId }) && holdsProcesses(run)) {
      return true;
    }
  }
  return false;
}

function belongsToTask(
  session: TaskCommandOwner,
  taskRunId: string,
  scopes: ReadonlySet<string>,
  startedByTaskRunId = session.startedByTaskRunId,
) {
  const scope = session.sessionKey ?? session.scopeKey;
  return Boolean(
    scope &&
    scopes.has(scope) &&
    startedByTaskRunId &&
    isSameSubagentTask({ runId: startedByTaskRunId }, { runId: taskRunId }),
  );
}

function taskCommands(entry: SubagentRunRecord, replyEndedAt?: number) {
  const { childSessionKey, childAgentId } = entry;
  const taskRunId = entry.taskRunId ?? entry.runId;
  const endedAt = entry.execution.endedAt ?? replyEndedAt;
  if (endedAt === undefined || isDashboardSessionKey(childSessionKey)) {
    return undefined;
  }
  if (
    entry.spawnMode === "run" &&
    entry.requesterSessionKey === childSessionKey &&
    entry.expectsCompletionMessage === false &&
    !isOneShotRunSessionKey(childSessionKey)
  ) {
    return undefined;
  }
  const ended = hasSubagentRunEnded(entry);
  if (ended && (holdsProcesses(entry) || taskIsLive(taskRunId, childSessionKey, childAgentId))) {
    return undefined;
  }

  const bound =
    entry.spawnMode === "session" ? boundAtCompletion.get(getSubagentRunRuntimeKey(entry)) : false;
  const scopes = new Set([childSessionKey]);
  if (entry.childSessionIdentity?.sessionId) {
    scopes.add(entry.childSessionIdentity.sessionId);
  }
  const runs =
    ended && bound === false
      ? [...getSubagentRunsForChildSession(childSessionKey, childAgentId)]
      : [];
  const oneShot = runs.filter(
    (run) => run.spawnMode !== "session" && isSameSubagentTask(run, entry),
  );
  const legacy =
    oneShot.length > 0 &&
    oneShot.length === runs.length &&
    oneShot.every((run) => (run.execution.endedAt ?? 0) <= endedAt);
  const legacyScopes = new Set([childSessionKey]);
  for (const run of oneShot) {
    if (run.childSessionIdentity?.sessionId) {
      legacyScopes.add(run.childSessionIdentity.sessionId);
    }
  }
  const matches = (session: TaskCommandOwner) => {
    const task = session.startedByTaskRunId ?? session.pendingSubagentTask?.taskRunId;
    if (task) {
      return belongsToTask(session, taskRunId, scopes, task);
    }
    if (session.taskOwnershipChecked || session.startedAt > endedAt) {
      return false;
    }
    const launch = session.startedByRunId;
    if (
      launch &&
      scopes.has(session.sessionKey ?? session.scopeKey ?? "") &&
      oneShot.some(
        (run) =>
          matchesPersistedClientRunId(launch, run.runId) ||
          matchesPersistedClientRunId(launch, taskRunId),
      )
    ) {
      return true;
    }
    const scope = session.scopeKey;
    return (
      legacy &&
      (!launch || !isSameSubagentTask(entry, { runId: entry.runId })) &&
      scope !== undefined &&
      legacyScopes.has(scope)
    );
  };
  return { taskRunId, endedAt, bound, matches };
}

function stopTaskProcesses(
  taskRunId: string,
  sessionKey: string,
  agentId: string | undefined,
  matches?: (session: ProcessSession) => boolean,
) {
  const scopes = new Set([sessionKey]);
  const select =
    matches ?? ((session: ProcessSession) => belongsToTask(session, taskRunId, scopes));
  return stopTaskExecProcesses(select, () => {
    if (taskIsLive(taskRunId, sessionKey, agentId)) {
      throw new Error("Subagent task resumed before its processes were stopped");
    }
  });
}

export function captureRestoredSubagentProcessTask(
  taskRunId: string,
  { sessionKey, agentId }: { sessionKey: string; agentId: string },
) {
  const owner = latestSubagentRun(getSubagentRunsForChildSession(sessionKey, agentId), (run) =>
    isSameSubagentTask(run, { runId: taskRunId }),
  );
  if (!owner || (owner.spawnMode !== "run" && !holdsProcesses(owner))) {
    return undefined;
  }
  const bindingKey = owner.spawnMode === "run" ? undefined : getSubagentRunRuntimeKey(owner);
  return () => {
    if (
      taskIsLive(taskRunId, sessionKey, agentId) ||
      (bindingKey && boundAtCompletion.get(bindingKey) !== false)
    ) {
      return;
    }
    void runWithGatewayDetachedWorkContinuation(
      () => stopTaskProcesses(taskRunId, sessionKey, agentId),
      "subagents:restored-task-processes",
    ).catch((error: unknown) => {
      log.warn("failed to stop a restored subagent's processes", { sessionKey, error });
    });
  };
}

async function finishEndedSubagentTask(run: SubagentRunRecord) {
  const task = taskCommands(run);
  if (task?.bound === false) {
    await stopTaskProcesses(task.taskRunId, run.childSessionKey, run.childAgentId, task.matches);
  } else if (task?.bound === true) {
    for (const session of listRunningSessions().filter(task.matches)) {
      await session.durable?.setTaskRunId?.(undefined);
    }
  }
}

export function stopEndedSubagentProcesses(event: { runIds: readonly string[] | undefined }) {
  for (const runId of event.runIds ?? []) {
    const run = subagentRuns.get(runId);
    if (!run || isDashboardSessionKey(run.childSessionKey) || holdsProcesses(run)) {
      continue;
    }
    const finish = () =>
      runWithGatewayDetachedWorkContinuation(
        () => finishEndedSubagentTask(run),
        "subagents:task-end-processes",
      ).catch((error: unknown) => {
        log.warn("failed to stop an ended subagent's processes", {
          childSessionKey: run.childSessionKey,
          error,
        });
      });
    const key = getSubagentRunRuntimeKey(run);
    const bound = boundAtCompletion.get(key);
    if (bound === "unresolved") {
      continue;
    }
    if (run.spawnMode !== "session" || bound !== undefined) {
      void finish();
      continue;
    }
    boundAtCompletion.set(key, "unresolved");
    const scopes = new Set([run.childSessionKey]);
    for (const session of [
      ...listExecSessionsForCancellation(),
      ...listUnreadExitSummaries(run.childSessionKey),
    ]) {
      const pending = session.pendingSubagentTask;
      if (
        pending &&
        belongsToTask(session, run.taskRunId ?? run.runId, scopes, pending.taskRunId)
      ) {
        pending.runtimeKey = key;
      }
    }
    runInDetachedAsyncContext(() => {
      void hasActiveBinding(run.childSessionKey).then((active) => {
        if (active === undefined) {
          boundAtCompletion.delete(key);
          return;
        }
        boundAtCompletion.set(key, active);
        void finish();
      });
    });
  }
}

export async function listCommandsAwaitedByReply(
  entry: SubagentRunRecord,
  replyEndedAt: number,
): Promise<ProcessSession[]> {
  const sessionKey = entry.childSessionKey;
  const agentId = resolveSubagentChildAgentId(entry);
  const task = taskCommands(entry, replyEndedAt);
  const commands =
    task && agentId ? listRunningYieldedCommands({ agentId, sessionKey }, task.matches) : [];
  return commands.length > 0 &&
    (entry.spawnMode !== "session" || (await hasActiveBinding(sessionKey)) === false)
    ? commands
    : [];
}

export function describeReadyEndedSubagentCommands(
  entry: SubagentRunRecord | undefined,
  replyEndedAt?: number,
) {
  const task = entry && taskCommands(entry, replyEndedAt);
  return task && task.bound !== true
    ? describeEndedTaskCommands(task.matches, task.endedAt, entry.childSessionKey)
    : undefined;
}

export function captureSubagentRetainedWork() {
  let hasCommand: ReturnType<typeof captureExecRequestPresence> | undefined;
  const hasDirectWork = (entry: SubagentRunRecord) =>
    entry.execution.status !== "terminal" ||
    !entry.execution.endedAt ||
    isSubagentPausedByYield(entry) ||
    Boolean(entry.requesterSettleWake) ||
    pendingLateExecRunId(entry) !== undefined ||
    captureSubagentEmbeddedExecution(entry) !== undefined ||
    hasRetainedControllerExecution(entry) ||
    (hasCommand ??= captureExecRequestPresence())({
      runId: entry.runId,
      sessionKey: entry.childSessionKey,
      sessionId: entry.childSessionIdentity?.sessionId,
      agentId: entry.childAgentId,
    });
  const descendantWork = new Map<string, boolean>();
  const scanDescendants = (root: string) => {
    const parents = new Map<string, string[]>([[root, []]]);
    const live = new Set<string>();
    // Reindexing can move a steered run to the end of its bucket. Preserve registration
    // order so an earlier live run still short-circuits later, potentially large subtrees.
    const open = (key: string) => ({
      key,
      rows: subagentRuns.readLookup.selectControllers(new Set([key])).values(),
    });
    const stack = [open(root)];
    while (stack.length) {
      const { key, rows } = stack.at(-1)!;
      const row = rows.next();
      if (row.done) {
        stack.pop();
        continue;
      }
      const child = subagentRuns.get(row.value);
      if (!child) {
        continue;
      }
      const next = child.childSessionKey;
      if (hasDirectWork(child) || descendantWork.get(next)) {
        live.add(key);
        break;
      }
      if (descendantWork.has(next)) {
        continue;
      }
      const incoming = parents.get(next);
      if (incoming) {
        incoming.push(key);
      } else {
        parents.set(next, [key]);
        stack.push(open(next));
      }
    }
    for (const key of live) {
      for (const parent of parents.get(key)!) {
        live.add(parent);
      }
    }
    for (const key of parents.keys()) {
      descendantWork.set(key, live.has(key));
    }
    return live.has(root);
  };
  return (entry: SubagentRunRecord) =>
    hasDirectWork(entry) ||
    (descendantWork.get(entry.childSessionKey) ?? scanDescendants(entry.childSessionKey));
}
