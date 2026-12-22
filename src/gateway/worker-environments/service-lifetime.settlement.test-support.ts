import { expect, it, vi } from "vitest";
import { createDeferred, nextEventLoopTurn } from "../../../test/helpers/promise.js";
import { NODE_WORKER_ENVIRONMENT_STOP_COMMAND } from "../../infra/node-commands.js";
import { requireOpenClawStateDatabaseIdentity } from "../../state/openclaw-state-db-cache.js";
import * as nodeTunnelSupport from "./node-worker-tunnel.test-support.js";
import * as support from "./service.test-support.js";
import { workerEnvironmentProjections } from "./store-projection.js";
export function registerServiceSettlementCases() {
  it("drains cleanup accepted while bulk tunnel shutdown is running", async () => {
    const tunnelsEntered = createDeferred();
    const finishTunnels = createDeferred();
    const cleanupEntered = createDeferred();
    const finishCleanup = createDeferred();
    const nodeTunnels = nodeTunnelSupport.createManager(nodeTunnelSupport.environment());
    vi.spyOn(nodeTunnels, "stopAll").mockImplementation(async (settled) => {
      await settled;
      tunnelsEntered.resolve();
      await finishTunnels.promise;
    });
    vi.spyOn(nodeTunnels, "stop").mockImplementation(async () => {
      cleanupEntered.resolve();
      await finishCleanup.promise;
    });
    const closeArtifacts = vi.fn(async () => {});
    const workerService = support.createService(support.createProvider(), {
      nodeTunnelManager: nodeTunnels,
      closeNodeBootstrapArtifacts: closeArtifacts,
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let stopped = false;
    const stopping = workerService.stop().then(() => {
      stopped = true;
    });
    let cleanup: Promise<void> | undefined;

    try {
      await tunnelsEntered.promise;
      cleanup = workerService.stopTunnel("late-cleanup-worker");
      await cleanupEntered.promise;
      finishTunnels.resolve();
      await nextEventLoopTurn();
      expect(stopped).toBe(false);
      expect(closeArtifacts).not.toHaveBeenCalled();
    } finally {
      finishTunnels.resolve();
      finishCleanup.resolve();
      try {
        await Promise.all([stopping, cleanup]);
      } finally {
        vi.useRealTimers();
      }
    }

    expect(stopped).toBe(true);
    expect(closeArtifacts).toHaveBeenCalledOnce();
  });

  it("stops readable nodes while an unsettled record waits for provider work", async () => {
    let providerFinished = false;
    const pendingReads: boolean[] = [];
    const connectedId = "connected-shutdown-worker";
    const restoredId = "restored-shutdown-worker";
    const pendingId = "pending-shutdown-worker";
    await support.seedReadyNodeDesktop(restoredId);
    await support.testState.store.transition({
      environmentId: restoredId,
      from: "ready",
      to: "attached",
      patch: support.attachedPatch(restoredId, "restored-session"),
    });
    await support.seedReadyNodeDesktop(pendingId);
    await support.seedReadyNodeDesktop(connectedId);
    const connected = await support.testState.store.transition({
      environmentId: connectedId,
      from: "ready",
      to: "attached",
      patch: support.attachedPatch(connectedId, "connected-session"),
    });
    const transport = nodeTunnelSupport.transport();
    const [connectedNode] = await transport.listCurrentNodes();
    const [restoredNode] = await transport.listCurrentNodes();
    connectedNode!.nodeId = `node:${connectedId}`;
    restoredNode!.nodeId = `node:${restoredId}`;
    transport.listCurrentNodes = async () => [connectedNode!, restoredNode!];
    const stops: Array<{ id: string; at: number; aborted: boolean }> = [];
    const invoke = transport.invoke.bind(transport);
    transport.invoke = async (request) => {
      if (request.command === NODE_WORKER_ENVIRONMENT_STOP_COMMAND) {
        stops.push({
          id: request.node.nodeId,
          at: performance.now(),
          aborted: request.signal?.aborted ?? false,
        });
      }
      return invoke(request);
    };
    const closeAll = vi.fn(async () => {});
    const workspaceTransfer = nodeTunnelSupport.workspaceTransfer({ closeAll });
    const listEnvironments = () => support.testState.store.list();
    const nodeTunnels = nodeTunnelSupport.createManager(connected, {
      getEnvironment: (id) => {
        if (id === pendingId) {
          pendingReads.push(providerFinished);
        }
        return support.testState.store.get(id);
      },
      listEnvironments,
      getTransport: () => transport,
      workspaceTransfer,
    });
    await nodeTunnels.start({
      environmentId: connectedId,
      ownerEpoch: connected.ownerEpoch,
      deviceId: `node:${connectedId}`,
      sessionId: "connected-session",
      executionMode: "worker-turn",
      expectedBuild: support.BOOTSTRAP_RECEIPT,
    });
    const projection = workerEnvironmentProjections.get(
      requireOpenClawStateDatabaseIdentity(support.testState.stateDb),
    );
    if (!projection) {
      throw new Error("Worker store projection is missing");
    }
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    const provisionStarted = createDeferred();
    const { promise: provisionPending, resolve: finishProvision } = createDeferred();
    const provision = vi.fn(async () => {
      provisionStarted.resolve();
      await provisionPending;
      providerFinished = true;
      return { leaseId: "lease-stop-timeout", ssh: support.SSH_ENDPOINT };
    });
    const teardownStarted = createDeferred();
    const workerService = support.createService(support.createProvider({ provision }), {
      providerCallTimeoutMs: 5,
      nodeTunnelManager: nodeTunnels,
      stopNodeWorkerBundleTransfers: async () => {
        teardownStarted.resolve();
      },
    });
    const creationResult = workerService
      .createWithRequest({
        profileId: "development",
        idempotencyKey: "request-stop-provider-timeout",
      })
      .then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
    const mutation = {};
    let stopped = false;
    let stopping: Promise<void> | undefined;

    try {
      await Promise.race([
        provisionStarted.promise,
        creationResult.then((result) => {
          throw new Error("Creation ended before provider entry", { cause: result });
        }),
      ]);
      await vi.advanceTimersByTimeAsync(5);
      expect(await creationResult).toMatchObject({
        ok: false,
        error: {
          code: "provider_failure",
        } satisfies Partial<support.WorkerEnvironmentServiceError>,
      });
      projection.fence(
        [
          {
            environmentId: pendingId,
            environmentAuthority: "unknown",
            credentialAuthority: "unknown",
            transferAuthority: "unknown",
            attachmentAuthority: "unknown",
          },
        ],
        mutation,
      );
      const closeStarted = performance.now();
      stopping = workerService.stop().then(() => {
        stopped = true;
      });
      await teardownStarted.promise;
      await vi.advanceTimersByTimeAsync(4_999);
      expect(stops.map((stop) => stop.id).toSorted()).toEqual(
        [connectedId, restoredId].map((id) => `node:${id}`).toSorted(),
      );
      for (const stop of stops) {
        expect(stop.at - closeStarted).toBeLessThan(5_000);
        expect(stop.aborted).toBe(false);
      }
      expect(pendingReads).toEqual([false]);
      expect(providerFinished).toBe(false);
      expect(stopped).toBe(false);
      await vi.advanceTimersByTimeAsync(2);
      expect(stopped).toBe(false);
    } finally {
      projection.release(mutation);
      finishProvision();
      try {
        await creationResult;
        await stopping;
      } finally {
        vi.useRealTimers();
      }
    }

    expect(stopped).toBe(true);
    expect(stops).toHaveLength(2);
    expect(pendingReads).toEqual([false, true]);
    expect(closeAll).toHaveBeenCalledOnce();
  });
}
