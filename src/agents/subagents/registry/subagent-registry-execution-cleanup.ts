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
import type { ProcessSession } from "../../bash-process-registry.js";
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

function endedSubagentTask(childSessionKey: string, childAgentId?: string) {
  if (isDashboardSessionKey(childSessionKey)) {
    return undefined;
  }
  const runs = [...getSubagentRunsForChildSession(childSessionKey, childAgentId)];
  if (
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
  const oneShot = isOneShotRunSessionKey(childSessionKey);
  const tasks = oneShot
    ? runs
    : runs.filter(
        (run) =>
          run.requesterSessionKey !== childSessionKey || run.expectsCompletionMessage !== false,
      );
  if (tasks.length === 0) {
    return undefined;
  }
  const scopes = new Set<string>();
  const taskRunIds = oneShot ? undefined : new Set<string>();
  let endedAt = 0;
  for (const run of tasks) {
    scopes.add(run.childSessionKey);
    if (run.childSessionIdentity?.sessionId) {
      scopes.add(run.childSessionIdentity.sessionId);
    }
    taskRunIds?.add(run.runId);
    endedAt = Math.max(endedAt, run.execution.endedAt ?? 0);
  }
  return {
    scopes,
    endedAt,
    matches: (session: ProcessSession) =>
      session.startedAt <= endedAt &&
      (!taskRunIds ||
        (session.startedByRunId !== undefined && taskRunIds.has(session.startedByRunId))),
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
    void runWithGatewayDetachedWorkContinuation(
      () =>
        stopSessionExecProcesses(
          ended.scopes,
          () => {
            if (!endedSubagentTask(childSessionKey, childAgentId)) {
              throw new Error("Subagent task resumed before its processes were stopped");
            }
          },
          ended.matches,
        ),
      "subagents:task-end-processes",
    ).catch((error: unknown) => {
      log.warn("failed to stop an ended subagent's processes", { childSessionKey, error });
    });
  }
}

export function describeEndedSubagentCommands(childSessionKey: string, childAgentId?: string) {
  const ended = endedSubagentTask(childSessionKey, childAgentId);
  return ended ? describeEndedTaskCommands(ended.scopes, ended.endedAt, ended.matches) : undefined;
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
