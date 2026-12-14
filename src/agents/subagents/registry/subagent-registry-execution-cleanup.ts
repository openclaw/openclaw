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
import {
  captureExecRequestCancellation,
  stopSessionExecProcesses,
} from "../../bash-process-control.js";
import { describeEndedTaskCommands } from "../../bash-process-observation.js";
import { resolveActiveEmbeddedRunOwnerByRunId } from "../../embedded-agent-runner/runs.js";
import { retireRequesterFollowupAuthority } from "../requester-cron-authority.js";
import { resolveSubagentChildAuthority } from "./subagent-child-owner-match.js";
import { isSubagentChildVisible } from "./subagent-child-visibility.js";
import type { SubagentKillSession } from "./subagent-control-session.js";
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

function getEndedSubagentTaskScopes(childSessionKey: string, childAgentId?: string) {
  if (isDashboardSessionKey(childSessionKey)) {
    return undefined;
  }
  const runs = [...getSubagentRunsForChildSession(childSessionKey, childAgentId)];
  if (
    runs.length === 0 ||
    runs.some(
      (run) =>
        !hasSubagentRunEnded(run) ||
        isYieldedSubagentRun(run) ||
        run.suppressAnnounceReason === "steer-restart",
    ) ||
    runs.every((run) => run.spawnMode === "session" && run.hiddenFollowup !== true)
  ) {
    return undefined;
  }
  let latestRun = runs[0];
  for (const run of runs) {
    if ((run.execution.endedAt ?? 0) > (latestRun.execution.endedAt ?? 0)) {
      latestRun = run;
    }
  }
  const needsVisibilityCheck =
    latestRun.followupReceipt === true && latestRun.hiddenFollowup !== true;
  const recheckBindingForHiddenReceipt =
    latestRun.followupReceipt === true && latestRun.hiddenFollowup === true;
  return {
    scopes: new Set(
      runs.flatMap((run) => [
        run.childSessionKey,
        ...(run.childSessionIdentity?.sessionId ? [run.childSessionIdentity.sessionId] : []),
      ]),
    ),
    endedAt: Math.max(...runs.map((run) => run.execution.endedAt ?? 0)),
    needsVisibilityCheck,
    recheckBindingForHiddenReceipt,
    executionKey: getSubagentRunRuntimeKey(latestRun),
  };
}

async function isEndedSubagentTaskVisible(
  childSessionKey: string,
  childAgentId?: string,
): Promise<boolean | undefined> {
  if (isDashboardSessionKey(childSessionKey)) {
    return true;
  }
  return isSubagentChildVisible(childSessionKey, childAgentId);
}

const endedTaskCleanupDecisions = new WeakMap<object, Promise<boolean>>();

function decideEndedTaskCleanup(
  childSessionKey: string,
  childAgentId: string | undefined,
  ended: { needsVisibilityCheck: boolean; recheckBindingForHiddenReceipt: boolean },
  executionKey: object,
): Promise<boolean> {
  let decision = endedTaskCleanupDecisions.get(executionKey);
  if (!decision) {
    decision = (async () => {
      if (!ended.needsVisibilityCheck && !ended.recheckBindingForHiddenReceipt) {
        return true;
      }
      const visible = await isEndedSubagentTaskVisible(childSessionKey, childAgentId);
      return ended.needsVisibilityCheck ? visible === false : visible !== true;
    })();
    endedTaskCleanupDecisions.set(executionKey, decision);
  }
  return decision;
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
    const ended = getEndedSubagentTaskScopes(childSessionKey, childAgentId);
    if (!ended) {
      continue;
    }
    void runWithGatewayDetachedWorkContinuation(async () => {
      if (
        !(await decideEndedTaskCleanup(childSessionKey, childAgentId, ended, ended.executionKey))
      ) {
        return;
      }
      await stopSessionExecProcesses(
        ended.scopes,
        () => {
          if (!getEndedSubagentTaskScopes(childSessionKey, childAgentId)) {
            throw new Error("Subagent task resumed before its processes were stopped");
          }
        },
        ended.endedAt,
      );
    }, "subagents:task-end-processes").catch((error: unknown) => {
      log.warn("failed to stop an ended subagent's processes", { childSessionKey, error });
    });
  }
}

export async function describeEndedSubagentCommands(
  childSessionKey: string,
  childAgentId?: string,
) {
  const ended = getEndedSubagentTaskScopes(childSessionKey, childAgentId);
  if (!ended) {
    return undefined;
  }
  if (!(await decideEndedTaskCleanup(childSessionKey, childAgentId, ended, ended.executionKey))) {
    return undefined;
  }
  return describeEndedTaskCommands(ended.scopes, ended.endedAt);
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
