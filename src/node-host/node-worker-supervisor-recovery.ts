import { setTimeout as delay } from "node:timers/promises";
import { raceWithTimeout } from "../../packages/retry/src/index.js";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { NodeWorkerCapacity } from "./node-worker-capacity.js";
import type { NodeWorkerContainerLifecycle } from "./node-worker-container-lifecycle.js";
import type { NodeWorkerLaunchReceipt, NodeWorkerLaunchStore } from "./node-worker-launch-store.js";
import {
  getNodeWorkerBootIdentity,
  inspectNodeWorkerProcessIdentity,
} from "./node-worker-process-identity.js";
import {
  NODE_WORKER_STOP_GRACE_MS,
  NODE_WORKER_FORCE_STOP_WAIT_MS,
  nodeWorkerReceiptMatchesOwner,
  type NodeWorkerStopState,
  type NodeWorkerActiveOwnership,
  type NodeWorkerObservedTerminal,
} from "./node-worker-supervisor-ownership.js";
import {
  inspectOwnedNodeWorkerTree,
  signalOwnedNodeWorkerAnchor,
  signalOwnedNodeWorkerTree,
  waitForOwnedNodeWorkerTreeDeath,
} from "./node-worker-tree-control.js";
import type { NodeWorkerTurnStore } from "./node-worker-turn-store.js";

const log = createSubsystemLogger("node/worker");

export type NodeWorkerRecovery = {
  params: Parameters<typeof recoverNodeWorkerLaunch>[0];
  done: Promise<NodeWorkerLaunchReceipt>;
};

export function createNodeWorkerLaunchRecovery(
  options: Omit<
    Parameters<typeof recoverNodeWorkerLaunch>[0],
    "receipt" | "notifyCapacity" | "state"
  > & { recoveries: Map<string, NodeWorkerRecovery> },
) {
  const { recoveries, ...context } = options;
  return async (
    receipt: NodeWorkerLaunchReceipt,
    notifyCapacity = true,
    state?: NodeWorkerStopState,
    awaitCleanup = false,
  ): Promise<NodeWorkerLaunchReceipt> => {
    const params = { ...context, receipt, notifyCapacity, state };
    if (
      !context.isRecoveryActive() ||
      receipt.state !== "running" ||
      !["owned-anchor", "linux-subreaper", "windows-job"].includes(
        receipt.workerCleanupMode ?? "",
      ) ||
      !receipt.worker ||
      receipt.container
    ) {
      return await recoverNodeWorkerLaunch(params);
    }
    const key = JSON.stringify([
      receipt.launchId,
      receipt.planHash,
      receipt.gatewayNamespace,
      receipt.environmentId,
      receipt.sessionId,
      receipt.ownerEpoch,
      receipt.placementGeneration,
      receipt.runId,
      receipt.supervisor.pid,
      receipt.supervisor.startTime,
      receipt.worker.pid,
      receipt.worker.startTime,
    ]);
    let recovery = recoveries.get(key);
    if (!recovery) {
      const done = recoverNodeWorkerLaunch(params).finally(() => {
        recoveries.delete(key);
      });
      recovery = { params, done };
      recoveries.set(key, recovery);
      void done.catch((error: unknown) => {
        log.warn(`Worker ${receipt.launchId} recovery failed: ${formatErrorMessage(error)}`);
      });
    } else {
      recovery.params.notifyCapacity ||= notifyCapacity;
      if (state === "cancelled") {
        recovery.params.state = state;
      }
    }
    if (awaitCleanup) {
      return await recovery.done;
    }
    const observed = await raceWithTimeout(
      recovery.done,
      resolveTimeoutMs(
        "node-host.node-worker-supervisor-ownership.node-worker-stop-grace",
        NODE_WORKER_STOP_GRACE_MS,
      ),
      () => null,
      {
        ref: false,
      },
    );
    if (observed !== null) {
      return observed;
    }
    recovery.params.notifyCapacity = true;
    return (await context.store.get(receipt.launchId)) ?? receipt;
  };
}

async function recoverNodeWorkerLaunch(params: {
  receipt: NodeWorkerLaunchReceipt;
  store: NodeWorkerLaunchStore;
  capacity: NodeWorkerCapacity;
  containerLifecycle?: NodeWorkerContainerLifecycle;
  notifyCapacity: boolean;
  state?: "cancelled" | "interrupted";
  isRecoveryActive: () => boolean;
}): Promise<NodeWorkerLaunchReceipt> {
  const { receipt } = params;
  const latest = async () => (await params.store.get(receipt.launchId)) ?? receipt;
  const stillOwned = async () => {
    if (!params.isRecoveryActive()) {
      return false;
    }
    const current = await params.store.getMatching(receipt);
    return (
      params.isRecoveryActive() &&
      current?.state === receipt.state &&
      current.gatewayNamespace === receipt.gatewayNamespace &&
      current.workerCleanupMode === receipt.workerCleanupMode &&
      nodeWorkerReceiptMatchesOwner(current, receipt.supervisor, receipt.worker, receipt.container)
    );
  };
  if ((receipt.state !== "pending" && receipt.state !== "running") || !(await stillOwned())) {
    return latest();
  }
  const bootId = getNodeWorkerBootIdentity();
  const rebooted = Boolean(receipt.bootId && bootId && receipt.bootId !== bootId);
  const previousSupervisor = rebooted
    ? "dead"
    : inspectNodeWorkerProcessIdentity(receipt.supervisor);
  if (previousSupervisor !== "dead" && previousSupervisor !== "reused") {
    return latest();
  }
  if (!receipt.worker && params.containerLifecycle) {
    await params.containerLifecycle.initialize();
    if (!(await stillOwned())) {
      return latest();
    }
  }
  if (receipt.container) {
    if (!params.containerLifecycle) {
      throw new Error("node worker container isolation has no lifecycle owner");
    }
    const containerState = await params.containerLifecycle.inspect(receipt.container, receipt);
    if (!(await stillOwned())) {
      return latest();
    }
    if (containerState === "unknown" || containerState === "reused") {
      if (params.state === "cancelled") {
        return latest();
      }
      throw new Error(
        containerState === "unknown"
          ? `node worker container ${receipt.container.containerId} could not be inspected; restore its ${receipt.container.engine} engine before enabling worker hosting`
          : `node worker launch ${receipt.launchId} lost its container ownership`,
      );
    }
    await params.containerLifecycle.remove(receipt.container, receipt);
  } else if (
    !rebooted &&
    receipt.worker &&
    (receipt.workerCleanupMode === "linux-subreaper" || receipt.workerCleanupMode === "windows-job")
  ) {
    let owner = inspectNodeWorkerProcessIdentity(receipt.worker);
    while (owner === "live" && (await stillOwned())) {
      await delay(25);
      owner = inspectNodeWorkerProcessIdentity(receipt.worker);
    }
    if (owner !== "dead" && owner !== "reused") {
      return latest();
    }
    if (receipt.workerCleanupMode === "windows-job") {
      await delay(
        resolveTimeoutMs(
          "node-host.node-worker-supervisor-ownership.node-worker-stop-grace",
          NODE_WORKER_STOP_GRACE_MS,
        ),
      );
    } else if ((await params.store.getMatching(receipt))?.workerDescendantsReaped !== true) {
      log.warn(
        `Worker ${receipt.launchId} lost its native process owner without recorded descendant extinction; capacity remains reserved.`,
      );
      return latest();
    }
  } else if (!rebooted && receipt.worker) {
    const worker = receipt.worker;
    let workerState = inspectOwnedNodeWorkerTree(worker);
    if (workerState === "unknown") {
      return latest();
    }
    if (workerState === "live") {
      if (!(await stillOwned())) {
        return latest();
      }
      const ownedAnchor = receipt.workerCleanupMode === "owned-anchor";
      if (ownedAnchor) {
        await signalOwnedNodeWorkerAnchor(receipt.worker, stillOwned);
      } else {
        await signalOwnedNodeWorkerTree(receipt.worker, "SIGTERM");
      }
      workerState = await waitForOwnedNodeWorkerTreeDeath(
        receipt.worker,
        ownedAnchor
          ? undefined
          : resolveTimeoutMs(
              "node-host.node-worker-supervisor-ownership.node-worker-stop-grace",
              NODE_WORKER_STOP_GRACE_MS,
            ),
        async () =>
          (await stillOwned()) &&
          (!ownedAnchor || inspectNodeWorkerProcessIdentity(worker) === "live"),
      );
      if (
        ownedAnchor &&
        workerState === "live" &&
        (await params.store.getMatching(receipt))?.workerLineageSettled === true
      ) {
        workerState = await waitForOwnedNodeWorkerTreeDeath(worker, undefined, stillOwned);
      }
      if (workerState === "live" && !ownedAnchor) {
        if (!(await stillOwned())) {
          return latest();
        }
        await signalOwnedNodeWorkerTree(receipt.worker, "SIGKILL");
        workerState = await waitForOwnedNodeWorkerTreeDeath(
          receipt.worker,
          resolveTimeoutMs(
            "node-host.node-worker-supervisor-ownership.node-worker-force-stop-wait",
            NODE_WORKER_FORCE_STOP_WAIT_MS,
          ),
          stillOwned,
        );
      }
    }
    if (workerState !== "dead") {
      return latest();
    }
    if (
      receipt.workerCleanupMode === "owned-anchor" &&
      (await params.store.getMatching(receipt))?.workerLineageSettled !== true
    ) {
      log.warn(
        `Worker ${receipt.launchId} lost its cleanup anchor without recorded lineage completion; capacity remains reserved. Inspect remaining worker descendants and node-host logs; restarting alone cannot verify cleanup.`,
      );
      return latest();
    }
  }
  if (!(await stillOwned())) {
    return latest();
  }
  const state = params.state ?? "interrupted";
  return params.capacity.finish(
    {
      launchId: receipt.launchId,
      planHash: receipt.planHash,
      supervisor: receipt.supervisor,
      worker: receipt.worker,
      state,
      errorText:
        state === "cancelled"
          ? "node worker launch cancelled"
          : rebooted
            ? "node host rebooted before the worker launch completed"
            : receipt.worker
              ? "node host stopped before the worker launch completed"
              : "node host stopped before the worker launch started",
    },
    params.notifyCapacity,
  );
}

export function createNodeWorkerTerminalReconciliation(options: {
  active: Map<string, NodeWorkerActiveOwnership>;
  turns: NodeWorkerTurnStore;
  capacity: NodeWorkerCapacity;
}) {
  return function reconcileActiveTerminal(
    active: NodeWorkerObservedTerminal,
  ): Promise<NodeWorkerLaunchReceipt> {
    if (active.reconciliation) {
      return active.reconciliation;
    }
    const operation = (async () => {
      if (active.cancelledTurn) {
        const turn = await options.turns.finish({
          expected: active.cancelledTurn,
          ownerLaunchId: active.launchId,
          supervisor: active.supervisor,
          worker: active.worker,
          state: "cancelled",
          errorText: active.outcome.errorText ?? "node worker turn cancelled",
        });
        if (!turn || turn.state === "pending" || turn.state === "running") {
          throw new Error("node worker cancellation lost its physical owner");
        }
      }
      const receipt = await options.capacity.finish({
        launchId: active.launchId,
        planHash: active.planHash,
        supervisor: active.supervisor,
        worker: active.worker,
        ...active.outcome,
      });
      if (receipt.state === "pending" || receipt.state === "running") {
        throw new Error(`node worker launch ${active.launchId} terminal state was not persisted`);
      }
      active.turn?.settle();
      active.turn = undefined;
      if (options.active.get(active.launchId) === active) {
        options.active.delete(active.launchId);
      }
      return receipt;
    })();
    const pending = operation.finally(() => {
      active.reconciliation = undefined;
    });
    active.reconciliation = pending;
    return pending;
  };
}
