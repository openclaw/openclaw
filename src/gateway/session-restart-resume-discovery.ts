import { getSubagentRunsForRequesterSession } from "../agents/subagents/registry/subagent-registry-memory.js";
import { readSessionEntrySummariesInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { listOrphanedSessionPendingInputTargets } from "../config/sessions/session-pending-input-withdrawal.js";
import { prepareSessionStoreTargetInventory } from "../config/sessions/session-store-target-inventory.js";
import { prepareSessionStoreTargetInventoryRead } from "../config/sessions/session-store-target-runtime.js";
import { listConfiguredSessionStoreAgentIds } from "../config/sessions/targets-configured-agents.js";
import { sleepWithAbort } from "../infra/backoff.js";
import type { GatewayRestartResumeWindow } from "../infra/gateway-boot-lifecycle.js";
import { retryAsync, type RetryOptions } from "../infra/retry.js";
import { createDeferredCore, type Deferred } from "../shared/deferred.js";
import type { GatewayRequestContext } from "./server-methods/types.js";

export type RestartResumeParams = {
  context: GatewayRequestContext;
  signal: AbortSignal;
  log: { warn: (message: string) => void };
};

export type RestartStoreTarget = {
  agentId: string;
  physicalAgentId: string;
  storePath: string;
  env?: NodeJS.ProcessEnv;
};
export type PreparedRestartStore = {
  target: RestartStoreTarget;
  windows?: GatewayRestartResumeWindow[];
  entries: Awaited<ReturnType<typeof readSessionEntrySummariesInWorker>>;
  orphaned: Awaited<ReturnType<typeof listOrphanedSessionPendingInputTargets>>;
  sessions: Map<string, Deferred>;
};

type RestartStorePreparation = Pick<RestartResumeParams, "signal" | "log"> & {
  context: Pick<GatewayRequestContext, "restartResumeWindows">;
};

export async function discoverRestartSessionStores(
  params: RestartResumeParams,
  env?: NodeJS.ProcessEnv,
  physicalAgentId?: string,
): Promise<RestartStoreTarget[]> {
  const { context, signal } = params;
  signal.throwIfAborted();
  const cfg = context.getRuntimeConfig();
  const configured = listConfiguredSessionStoreAgentIds(cfg);
  const agentIds =
    physicalAgentId && !cfg.session?.store
      ? configured.filter((id) => id === physicalAgentId)
      : configured;
  const inventoryRequest = prepareSessionStoreTargetInventory(cfg, agentIds, env, "configured");
  const inventory = prepareSessionStoreTargetInventoryRead(inventoryRequest);
  return inventory.withRead(
    async (snapshot) =>
      snapshot.agents.flatMap(({ reads }) =>
        reads.map(({ target, database }) => ({
          ...target,
          storePath: database.path,
          physicalAgentId: database.agentId,
          env: inventoryRequest.env,
        })),
      ),
    () => signal.throwIfAborted(),
    signal,
  );
}

async function prepareRestartStore(
  params: RestartStorePreparation,
  target: RestartStoreTarget,
): Promise<PreparedRestartStore | undefined> {
  const { signal, log } = params;
  signal.throwIfAborted();
  const retry: RetryOptions = {
    attempts: 4,
    minDelayMs: 250,
    maxDelayMs: 1_000,
    shouldRetry: () => !signal.aborted,
    sleep: (ms) => sleepWithAbort(ms, signal, { ref: false }),
    onRetry: ({ err, delayMs }) =>
      log.warn(
        `Agent ${target.agentId} resume deferred: agent database unavailable: ${String(err)}; retrying in ${delayMs}ms`,
      ),
  };
  let entries: PreparedRestartStore["entries"];
  try {
    const summaries = await retryAsync(() => readSessionEntrySummariesInWorker(target), retry);
    entries = summaries.filter(({ sessionKey, entry }) => {
      if (entry.resumeAfterRestart || entry.mainRestartRecovery || entry.lifecycleRunId) {
        return true;
      }
      // A settled requester has no run marker but can still owe a child result.
      for (const child of getSubagentRunsForRequesterSession(sessionKey)) {
        if (
          child.requesterSettleWake ||
          child.delivery?.status === "pending" ||
          child.delivery?.status === "in_progress" ||
          child.delivery?.disposition === "retryable"
        ) {
          return true;
        }
      }
      return false;
    });
    signal.throwIfAborted();
  } catch (error) {
    signal.throwIfAborted();
    log.warn(
      `Agent ${target.agentId} resume deferred: agent database unavailable: ${String(error)}`,
    );
    return undefined;
  }
  let orphaned: PreparedRestartStore["orphaned"] = [];
  try {
    const queuedInputIds = entries.flatMap(
      ({ entry }) => entry.resumeAfterRestart?.queuedInputIds ?? [],
    );
    orphaned = await retryAsync(
      () => listOrphanedSessionPendingInputTargets(target, queuedInputIds),
      retry,
    );
    signal.throwIfAborted();
  } catch (error) {
    signal.throwIfAborted();
    log.warn(`Skipped interrupted input settlement for agent ${target.agentId}: ${String(error)}`);
  }
  const windows = params.context.restartResumeWindows;
  return {
    target,
    entries,
    orphaned,
    sessions: new Map(
      [...entries, ...orphaned].map(({ sessionKey }) => [sessionKey, createDeferredCore()]),
    ),
    windows:
      windows && Object.hasOwn(windows, target.physicalAgentId)
        ? windows[target.physicalAgentId]
        : undefined,
  };
}

export async function prepareRestartStores(
  params: RestartStorePreparation,
  targets: RestartStoreTarget[],
): Promise<PreparedRestartStore[] | undefined> {
  const prepared: PreparedRestartStore[] = [];
  for (const target of targets) {
    const store = await prepareRestartStore(params, target);
    if (!store) {
      return undefined;
    }
    prepared.push(store);
  }
  return prepared;
}
