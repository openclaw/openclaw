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
import {
  captureExecRequestCancellation,
  stopSessionExecProcesses,
} from "../../bash-process-control.js";
import { describeEndedTaskCommands } from "../../bash-process-observation.js";
import { resolveActiveEmbeddedRunOwnerByRunId } from "../../embedded-agent-runner/runs.js";
import { retireRequesterFollowupAuthority } from "../requester-cron-authority.js";
import { resolveSubagentChildAuthority } from "./subagent-child-owner-match.js";
import type { SubagentKillSession } from "./subagent-control-session.js";
import { pendingLateExecRunId } from "./subagent-delivery-state.js";
import { subagentRegistryLog as log } from "./subagent-registry-lifecycle-log.js";
import {
  getCurrentSubagentRunOwner,
  getSubagentRunsForChildSession,
  subagentRuns,
} from "./subagent-registry-memory.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { isSubagentPausedByYield } from "./subagent-requester-turn-custody.js";
import { getSubagentRunRuntimeKey } from "./subagent-run-generation.js";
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

/**
 * A requesterless plugin run continues an ordinary persistent conversation that the
 * user also drives (`subagent.run` without `completionDelivery: "current-requester"`
 * on an existing session), so its background commands must survive the turn and
 * wake the session when they exit. A plugin run *with* a requester stays a
 * hidden one-shot task whose processes are still stopped when the task ends.
 *
 * Uses the host-recorded plugin identity (`execution.startedByPluginId`) rather
 * than the display label, because a native `sessions_spawn` run can set a
 * `plugin:` label without being a Gateway-registered plugin run. The run must
 * also record no external requester: a fresh independent turn records the
 * session itself as its requester, while a run that resumed a paused hidden
 * task (`sessions_yield` adoption) keeps the original task's requester fields —
 * that successor continues the original task, so its leftover commands must
 * still be stopped when it ends. Finally the session must be an ongoing
 * conversation, not a one-shot worker session (`subagent:` / `cron:` key): a
 * requesterless `subagent.run` can also start a fresh hidden worker whose
 * session dies with the task, and those keep the existing task-end drain.
 */
function isRequesterlessPluginTurn(run: SubagentRunRecord): boolean {
  return (
    !isOneShotRunSessionKey(run.childSessionKey) &&
    run.execution.startedByPluginId !== undefined &&
    run.requesterOrigin === undefined &&
    run.requesterSessionKey === run.childSessionKey
  );
}

function endedSubagentTask(childSessionKey: string, childAgentId?: string) {
  if (isDashboardSessionKey(childSessionKey)) {
    return undefined;
  }
  const runs = [...getSubagentRunsForChildSession(childSessionKey, childAgentId)];
  // Active or preserved runs make the entire session ineligible for cleanup.
  if (
    runs.length === 0 ||
    runs.some(
      (run) =>
        !hasSubagentRunEnded(run) ||
        isYieldedSubagentRun(run) ||
        run.suppressAnnounceReason === "steer-restart" ||
        run.spawnMode === "session",
    )
  ) {
    return undefined;
  }
  // All runs have ended. If every ended run is a requesterless plugin turn,
  // their background commands must survive and deliver the exit wake — no cleanup.
  if (runs.every(isRequesterlessPluginTurn)) {
    return undefined;
  }
  // Identify the runs of the ending hidden task (everything that is not a
  // requesterless plugin turn). Only commands those runs started stop when the
  // task ends; commands recording a different starting run belong to another
  // turn in the same session and survive to deliver their own exit wake. A run
  // that continued an earlier task (`sessions_yield` adoption, steer restart)
  // keeps the original run under `taskRunId` and every replaced physical run id
  // under `taskHistoryRunIds` — the replaced rows are gone from the registry,
  // but commands launched during those executions still record their run ids,
  // so the whole task history is part of the task's run ids.
  const taskRunIds = new Set<string>();
  let ownedSelection = true;
  for (const run of runs) {
    if (isRequesterlessPluginTurn(run)) {
      continue;
    }
    taskRunIds.add(run.runId);
    if (run.taskRunId !== undefined && run.taskRunId !== run.runId) {
      taskRunIds.add(run.taskRunId);
    }
    for (const historicalRunId of run.taskHistoryRunIds ?? []) {
      taskRunIds.add(historicalRunId);
    }
  }
  if (isOneShotRunSessionKey(childSessionKey)) {
    // A dedicated one-shot worker session contains only the task's own work:
    // there is no other turn whose commands could be caught by a scope drain,
    // and rows carried over from before run history was tracked (or their
    // durable commands started by replaced runs) must still stop. Keep the
    // original scope-and-time drain there.
    ownedSelection = false;
  }
  return {
    scopes: new Set(
      runs.flatMap((run) => [
        run.childSessionKey,
        ...(run.childSessionIdentity?.sessionId ? [run.childSessionIdentity.sessionId] : []),
      ]),
    ),
    endedAt: Math.max(...runs.map((run) => run.execution.endedAt ?? 0)),
    taskRunIds: ownedSelection ? taskRunIds : undefined,
  };
}

export function stopEndedSubagentProcesses(event: { runIds: readonly string[] | undefined }) {
  const children = new Map<string, string | undefined>();
  for (const runId of event.runIds ?? []) {
    const run = subagentRuns.get(runId);
    if (run) {
      children.set(run.childSessionKey, run.childAgentId);
    }
  }
  for (const [childSessionKey, childAgentId] of children) {
    const ended = endedSubagentTask(childSessionKey, childAgentId);
    if (!ended) {
      continue;
    }
    // Stop only commands the ending task owns. Processes recording a different
    // starting run (a requesterless plugin turn's or an ordinary chat turn's
    // command in the same session) survive the task's end and deliver their own
    // exit wake; unrecorded leftovers of the task's session are still stopped.
    // ProcessSession.startedByRunId is set by the exec tool when a command is
    // launched during a turn, so it identifies which run started the command.
    void runWithGatewayDetachedWorkContinuation(
      () =>
        stopSessionExecProcesses(
          ended.scopes,
          () => {
            if (!endedSubagentTask(childSessionKey, childAgentId)) {
              throw new Error("Subagent task resumed before its processes were stopped");
            }
          },
          ended.endedAt,
          ended.taskRunIds,
        ),
      "subagents:task-end-processes",
    ).catch((error: unknown) => {
      log.warn("failed to stop an ended subagent's processes", { childSessionKey, error });
    });
  }
}

export function describeEndedSubagentCommands(childSessionKey: string, childAgentId?: string) {
  const ended = endedSubagentTask(childSessionKey, childAgentId);
  if (!ended) {
    return undefined;
  }
  // Report only commands the ending task owns, so a requester is told about
  // work that is actually being stopped and not about commands of other turns
  // in the same session that keep running.
  return describeEndedTaskCommands(ended.scopes, ended.endedAt, ended.taskRunIds);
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
      pendingLateExecRunId(entry) !== undefined ||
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
