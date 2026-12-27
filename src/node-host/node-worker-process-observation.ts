import { randomUUID } from "node:crypto";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { createDeferredCore, type Deferred } from "../shared/deferred.js";
import type {
  NodeWorkerProcessInput,
  WorkerProcessObservationResult,
} from "../worker/worker-process-observation.js";
import { sendNodeWorkerInput } from "./node-worker-launch-transport.js";
import {
  nodeWorkerEnvironmentMatches,
  type NodeWorkerRunningChild,
  type NodeWorkerActiveOwnership,
  type NodeWorkerChildLifecycleOptions,
} from "./node-worker-supervisor-ownership.js";

export class NodeWorkerProcessObservations {
  private readonly pending = new Map<
    string,
    { owner: NodeWorkerRunningChild; result: Deferred<WorkerProcessObservationResult> }
  >();

  retire(owner: NodeWorkerRunningChild): void {
    for (const pending of this.pending.values()) {
      if (pending.owner === owner) {
        pending.result.reject(new Error("Worker process owner ended; refresh the process list."));
      }
    }
  }

  accept(owner: NodeWorkerRunningChild, frame: WorkerProcessObservationResult): void {
    const pending = this.pending.get(frame.requestId);
    if (pending?.owner === owner) {
      pending.result.resolve(frame);
    }
  }

  async observe(
    input: NodeWorkerProcessInput,
    signal: AbortSignal | undefined,
    owners: ReadonlyMap<string, NodeWorkerActiveOwnership>,
    options: NodeWorkerChildLifecycleOptions,
  ) {
    const findOwner = () =>
      [...owners.values()].find(
        (entry) =>
          entry.binding.environmentId === input.environmentId &&
          entry.binding.gatewayNamespace === input.gatewayNamespace,
      );
    let owner = findOwner();
    if (!owner && input.operation.action !== "stop" && !options.isClosed()) {
      await options.initialize();
      const launches = await options.store.listNonterminal();
      signal?.throwIfAborted();
      owner = findOwner();
      if (
        !owner &&
        !options.isClosed() &&
        !launches.some(
          (launch) =>
            launch.environmentId === input.environmentId &&
            launch.gatewayNamespace === input.gatewayNamespace,
        )
      ) {
        return input.operation.action === "list-requesters"
          ? { requesters: [] }
          : input.operation.action === "stop-requester"
            ? { requested: false }
            : { sessionId: input.sessionId, processes: [], truncated: false };
      }
    }
    if (!owner || owner.state !== "running" || options.isClosed()) {
      throw new Error(
        "Retained worker process observation unavailable; start a new turn and retry.",
      );
    }
    const activeOwner = owner;
    const assertCurrent = () => {
      signal?.throwIfAborted();
      if (
        options.isClosed() ||
        owners.get(activeOwner.launchId) !== activeOwner ||
        activeOwner.retiring ||
        activeOwner.stopState ||
        !nodeWorkerEnvironmentMatches(activeOwner.binding, input) ||
        activeOwner.binding.placementGeneration !== input.placementGeneration ||
        activeOwner.binding.bundleHash !== input.expectedBundleHash
      ) {
        throw new Error("Worker process owner changed; refresh the process list.");
      }
    };
    const timeout = AbortSignal.timeout(
      resolveTimeoutMs("node-host.node-worker-process-observation.observe", 10_000),
    );
    const lifetime = signal ? AbortSignal.any([signal, timeout]) : timeout;
    await racePromiseWithAbortSignal(activeOwner.journalReady, lifetime);
    if (this.pending.size >= 64) {
      throw new Error("Worker process observation is busy; retry shortly.");
    }
    const requestId = randomUUID();
    const result = createDeferredCore<WorkerProcessObservationResult>();
    this.pending.set(requestId, { owner: activeOwner, result });
    void result.promise.catch(() => undefined);
    try {
      assertCurrent();
      void sendNodeWorkerInput(activeOwner.adapter, {
        type: "process",
        requestId,
        environmentId: input.environmentId,
        sessionId: input.sessionId,
        ownerEpoch: input.ownerEpoch,
        operation: input.operation,
      }).catch((error: unknown) => result.reject(error));
      const response = await racePromiseWithAbortSignal(result.promise, lifetime);
      assertCurrent();
      if (!response.result) {
        throw new Error(response.error ?? "Worker process observation unavailable.");
      }
      return response.result;
    } finally {
      this.pending.delete(requestId);
    }
  }
}
