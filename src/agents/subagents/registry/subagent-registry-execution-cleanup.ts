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
import { resolveActiveEmbeddedRunOwnerByRunId } from "../../embedded-agent-runner/runs.js";
import { retireRequesterFollowupAuthority } from "../requester-cron-authority.js";
import { resolveSubagentChildAuthority } from "./subagent-child-owner-match.js";
import type { SubagentKillSession } from "./subagent-control-session.js";
import { subagentRegistryLog as log } from "./subagent-registry-lifecycle-log.js";
import {
  getCurrentSubagentRunOwner,
  getSubagentRunsForChildSession,
  subagentRuns,
} from "./subagent-registry-memory.js";
import { resolveControllerSessionKey } from "./subagent-registry-read-topology.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { getSubagentRunRuntimeKey } from "./subagent-run-generation.js";
import { hasSubagentRunEnded, isYieldedSubagentRun } from "./subagent-run-liveness.js";

// A retired row retains only its exact source reference; the controller owns cleanup.
// Empty weak slots prevent that runtime incarnation from adopting a replacement.
const retiredExecutions = new WeakMap<object, RpcSourceRef | undefined>();

export type CapturedSubagentExecution = {
  readonly entry: SubagentRunRecord;
  readonly runId: string;
  readonly execution: RpcSourceRef;
};

/** Captures the exact physical backend of a legacy row, not a replacement session. */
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

/** Captures the exact controller source owned by the selected subagent run. */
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

/** Validate the captured controller owner after its asynchronous cancellation cleanup. */
export function assertCapturedSubagentExecutionCurrent(
  captured: CapturedSubagentExecution,
  selectedEntry: SubagentRunRecord,
): void {
  const input = captured.execution.input;
  // Async cleanup keeps a consumed input resident until its settlement receipt completes.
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

/** Retires the registry projection; controller source settlement retains physical cleanup. */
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

/** A hidden subagent chat whose task ended: its scope keys and when it ended; undefined while it can still take a turn. */
function endedSubagentTask(childSessionKey: string, childAgentId?: string) {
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
        run.suppressAnnounceReason === "steer-restart" ||
        run.spawnMode === "session",
    )
  ) {
    return undefined;
  }
  return {
    // The row counts processes under the same keys, so whatever it counts is stopped.
    scopes: new Set(
      runs.flatMap((run) => [
        run.childSessionKey,
        ...(run.childSessionIdentity?.sessionId ? [run.childSessionIdentity.sessionId] : []),
      ]),
    ),
    // A retained row can outlive a reset of its child key; later processes are not its own.
    endedAt: Math.max(...runs.map((run) => run.execution.endedAt ?? 0)),
  };
}

/**
 * A hidden subagent whose task ended (done, failed, killed, timed out) holds no process:
 * nothing would manage it. Derived from the stored rows on every registry publication, so
 * no end path can skip it. A yielded subagent keeps the command it waits on. Accepted edge:
 * a command that starts after the recorded end (a kill racing a spawn) is left running.
 */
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
          ended.endedAt,
        ),
      "subagents:task-end-processes",
    ).catch((error: unknown) => {
      log.warn("failed to stop an ended subagent's processes", { childSessionKey, error });
    });
  }
}

/** Capture controller topology once for a synchronous cancellation selection. */
export function captureSubagentRetainedWork() {
  const children = new Map<string, SubagentRunRecord[]>();
  for (const entry of subagentRuns.values()) {
    const key = resolveControllerSessionKey(entry);
    const group = children.get(key) ?? [];
    group.push(entry);
    children.set(key, group);
  }
  const hasDirectWork = (entry: SubagentRunRecord) =>
    entry.execution.status !== "terminal" ||
    !entry.execution.endedAt ||
    entry.pauseReason === "sessions_yield" ||
    Boolean(entry.requesterSettleWake) ||
    captureSubagentEmbeddedExecution(entry) !== undefined ||
    hasRetainedControllerExecution(entry) ||
    captureExecRequestCancellation({
      runId: entry.runId,
      sessionKey: entry.childSessionKey,
      sessionId: entry.childSessionIdentity?.sessionId,
      agentId: entry.childAgentId,
    }).owners.length > 0;
  const descendantWork = new Map<string, boolean>();
  const scanDescendants = (root: string) => {
    const parents = new Map<string, string[]>([[root, []]]);
    const live = new Set<string>();
    // Preserve registration order and stop at the first live descendant.
    const open = (key: string) => ({
      key,
      rows: (children.get(key) ?? []).values(),
    });
    const stack = [open(root)];
    while (stack.length) {
      const { key, rows } = stack.at(-1)!;
      const row = rows.next();
      if (row.done) {
        stack.pop();
        continue;
      }
      const child = row.value;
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
