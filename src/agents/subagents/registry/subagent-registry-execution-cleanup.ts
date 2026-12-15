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
import { isDashboardSessionKey } from "../../../sessions/session-key-utils.js";
import { runInDetachedAsyncContext } from "../../../shared/detached-async-context.js";
import {
  captureExecRequestCancellation,
  stopTaskExecProcesses,
} from "../../bash-process-control.js";
import { describeEndedTaskCommands } from "../../bash-process-observation.js";
import {
  listExecSessionsForCancellation,
  listRunningSessions,
  type ProcessSession,
} from "../../bash-process-registry.js";
import { resolveActiveEmbeddedRunOwnerByRunId } from "../../embedded-agent-runner/runs.js";
import { retireRequesterFollowupAuthority } from "../requester-cron-authority.js";
import {
  matchesSubagentChildSessionIdentity,
  resolveSubagentChildAuthority,
} from "./subagent-child-owner-match.js";
import type { SubagentKillSession } from "./subagent-control-session.js";
import { isDeliveryTerminalForRequesterSettle } from "./subagent-delivery-state.js";
import { subagentRegistryLog as log } from "./subagent-registry-lifecycle-log.js";
import {
  getCurrentSubagentRunOwner,
  getRecordedSubagentChildAuthority,
  getSubagentRunsForChildSession,
  getSubagentRunsForRequesterSession,
  subagentRuns,
} from "./subagent-registry-memory.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { hasRequesterTurn, isSubagentPausedByYield } from "./subagent-requester-turn-custody.js";
import {
  getSubagentRunRuntimeKey,
  isSameSubagentRunOwner,
  isSameSubagentTask,
  latestSubagentRun,
} from "./subagent-run-generation.js";
import {
  hasSubagentRunEnded,
  isRetainedUnendedSubagentRun,
  isYieldedSubagentRun,
} from "./subagent-run-liveness.js";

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
  const pending = [entry];
  const visited = new Set<object>();
  const now = Date.now();
  for (const parent of pending) {
    const key = getSubagentRunRuntimeKey(parent);
    if (visited.has(key)) {
      continue;
    }
    visited.add(key);
    for (const child of getSubagentRunsForRequesterSession(parent.childSessionKey)) {
      const requester = reviewRequester(child);
      if (
        requester
          ? !isSameSubagentRunOwner(requester, parent)
          : !hasRequesterTurn(child, parent.runId)
      ) {
        continue;
      }
      if (
        hasSubagentRunEnded(child)
          ? typeof child.cleanupCompletedAt !== "number" &&
            !isDeliveryTerminalForRequesterSettle(child)
          : isRetainedUnendedSubagentRun(child, now)
      ) {
        return true;
      }
      pending.push(child);
    }
  }
  return false;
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
  // Completion can race both the binding read and the actual spawn.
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
          // The run row may expire before the launch lookup returns. Its runtime
          // key retains the completion decision without retaining the row.
          const key = owner ? getSubagentRunRuntimeKey(owner) : pendingTask.runtimeKey;
          const completion = boundAtCompletion.get(key);
          const taskRunId =
            active === false && completion !== true && (owner || completion !== undefined)
              ? pendingTask.taskRunId
              : undefined;
          if (taskRunId !== session.startedByTaskRunId) {
            await session.durable?.setTaskRunId?.(taskRunId).catch((error: unknown) => {
              log.warn("failed to persist a subagent command's task owner", {
                sessionKey,
                error,
              });
            });
            session.startedByTaskRunId = taskRunId;
          }
          delete session.pendingSubagentTask;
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
  session: ProcessSession,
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

async function releaseBoundCommands(taskRunId: string, sessionKey: string) {
  const scopes = new Set([sessionKey]);
  for (const session of listRunningSessions()) {
    if (belongsToTask(session, taskRunId, scopes)) {
      await session.durable?.setTaskRunId?.(undefined);
    }
  }
}

function canInspectEndedTask(
  entry: SubagentRunRecord,
): entry is SubagentRunRecord & { execution: { endedAt: number } } {
  return (
    hasSubagentRunEnded(entry) &&
    !holdsProcesses(entry) &&
    !isDashboardSessionKey(entry.childSessionKey)
  );
}

function endedSubagentTask(entry: SubagentRunRecord) {
  if (!canInspectEndedTask(entry)) {
    return undefined;
  }
  const { childSessionKey, childAgentId } = entry;
  const taskRunId = entry.taskRunId ?? entry.runId;
  if (taskIsLive(taskRunId, childSessionKey, childAgentId)) {
    return undefined;
  }
  const endedAt = entry.execution.endedAt;
  const runs = [...getSubagentRunsForChildSession(childSessionKey, childAgentId)];
  const legacy =
    runs.length > 0 &&
    runs.every(
      (run) =>
        run.spawnMode !== "session" &&
        isSameSubagentTask(run, entry) &&
        !holdsProcesses(run) &&
        (run.execution.endedAt ?? 0) <= endedAt,
    );
  const scopes = new Set([childSessionKey]);
  if (entry.childSessionIdentity?.sessionId) {
    scopes.add(entry.childSessionIdentity.sessionId);
  }
  const legacyScopes = new Set([childSessionKey]);
  if (legacy) {
    for (const run of runs) {
      if (run.childSessionIdentity?.sessionId) {
        legacyScopes.add(run.childSessionIdentity.sessionId);
      }
    }
  }
  const matches = (session: ProcessSession) => {
    if (session.startedByTaskRunId !== undefined) {
      return belongsToTask(session, taskRunId, scopes);
    }
    const launch = session.startedByRunId;
    if (launch) {
      const scope = session.sessionKey ?? session.scopeKey;
      if (
        session.startedAt <= endedAt &&
        scope !== undefined &&
        scopes.has(scope) &&
        runs.some(
          (run) =>
            run.spawnMode !== "session" &&
            isSameSubagentTask(run, entry) &&
            (matchesPersistedClientRunId(launch, run.runId) ||
              matchesPersistedClientRunId(launch, run.taskRunId ?? run.runId)),
        )
      ) {
        return true;
      }
    }
    return (
      legacy &&
      session.startedAt <= endedAt &&
      session.scopeKey !== undefined &&
      legacyScopes.has(session.scopeKey)
    );
  };
  return { taskRunId, endedAt, scopes, matches };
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
  // A completed follow-up's historical binding cannot be recovered. A live
  // follow-up still has its normal completion check ahead of it.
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
  const { childSessionKey, childAgentId } = run;
  const taskRunId = run.taskRunId ?? run.runId;
  const bound = boundAtCompletion.get(getSubagentRunRuntimeKey(run));
  if (!canInspectEndedTask(run) || taskIsLive(taskRunId, childSessionKey, childAgentId)) {
    return;
  }
  if (bound === true) {
    await releaseBoundCommands(taskRunId, childSessionKey);
    return;
  }
  if (run.spawnMode === "session" && bound !== false) {
    return;
  }
  const ended = endedSubagentTask(run);
  if (ended) {
    await stopTaskProcesses(ended.taskRunId, childSessionKey, childAgentId, ended.matches);
  }
}

export function stopEndedSubagentProcesses(event: { runIds: readonly string[] | undefined }) {
  for (const runId of event.runIds ?? []) {
    const run = subagentRuns.get(runId);
    if (!run || !canInspectEndedTask(run)) {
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
    // A binding adapter may never answer. Admit cleanup only once it does.
    boundAtCompletion.set(key, "unresolved");
    // A continuation can finish under a different physical run.
    const scopes = new Set([run.childSessionKey]);
    for (const session of listExecSessionsForCancellation()) {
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
          // A later lookup cannot establish the binding at completion.
          return;
        }
        boundAtCompletion.set(key, active);
        void finish();
      });
    });
  }
}

export function describeReadyEndedSubagentCommands(
  entry: SubagentRunRecord | undefined,
  replyEndedAt?: number,
) {
  if (!entry) {
    return undefined;
  }
  const bound =
    entry.spawnMode === "session" ? boundAtCompletion.get(getSubagentRunRuntimeKey(entry)) : false;
  if (bound === true) {
    return undefined;
  }
  const ended = endedSubagentTask(entry);
  const readyAt =
    ended?.endedAt ?? (entry.execution.endedAt === undefined ? replyEndedAt : undefined);
  if (readyAt === undefined || isDashboardSessionKey(entry.childSessionKey)) {
    return undefined;
  }
  const taskRunId = entry.taskRunId ?? entry.runId;
  const scopes = new Set([entry.childSessionKey]);
  if (entry.childSessionIdentity?.sessionId) {
    scopes.add(entry.childSessionIdentity.sessionId);
  }
  return describeEndedTaskCommands((session) => {
    const pendingTaskId = session.pendingSubagentTask?.taskRunId;
    if (session.startedByTaskRunId !== undefined || pendingTaskId !== undefined) {
      return belongsToTask(session, taskRunId, scopes, session.startedByTaskRunId ?? pendingTaskId);
    }
    return bound === false && ended?.matches(session) === true;
  }, readyAt);
}

export function captureSubagentRetainedWork() {
  const hasRetainedWork = (entry: SubagentRunRecord, visited = new Set<string>()): boolean => {
    if (visited.has(entry.runId)) {
      return false;
    }
    visited.add(entry.runId);
    return (
      entry.execution.status !== "terminal" ||
      !entry.execution.endedAt ||
      isSubagentPausedByYield(entry) ||
      Boolean(entry.requesterSettleWake) ||
      captureSubagentEmbeddedExecution(entry) !== undefined ||
      hasRetainedControllerExecution(entry) ||
      captureExecRequestCancellation({
        runId: entry.runId,
        sessionKey: entry.childSessionKey,
        sessionId: entry.childSessionIdentity?.sessionId,
        agentId: entry.childAgentId,
      }).owners.length > 0 ||
      subagentRuns.readLookup
        .selectControllers(new Set([entry.childSessionKey]))
        .some((id) => hasRetainedWork(subagentRuns.get(id)!, visited))
    );
  };
  return (entry: SubagentRunRecord) => hasRetainedWork(entry);
}
