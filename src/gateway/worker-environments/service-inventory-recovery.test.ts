import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import {
  captureOpenClawStateDatabaseReadAdmission,
  registerOpenClawStateDatabaseAsyncResource,
} from "../../state/openclaw-state-db-cache.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseByPathAsync,
  openOpenClawStateDatabase,
} from "../../state/openclaw-state-db.js";
import { formatGatewayPendingCloseSteps } from "../restart-trace.js";
import { createNodeWorkerBundleTestNode } from "./node-worker-bundle.test-support.js";
import { createNodeWorkspaceRetainCoordinator } from "./node-workspace-retain-coordinator.js";
import * as support from "./service.test-support.js";
import { WorkerEnvironmentInventoryClosedError } from "./store-errors.js";
import { createWorkerEnvironmentStore } from "./store.js";

describe("worker inventory read-admission recovery", () => {
  support.setupWorkerEnvironmentServiceSuite();

  it("publishes node retention without reading display configuration for the inventory", async () => {
    const environment = await support.seedReadyNodeDesktop("retention-target");
    await support.seedReadyNodeDesktop("retention-other");
    const getConfig = vi.fn(() => support.testState.config);
    const service = support.createService(support.createProvider(), { getConfig });
    const node = createNodeWorkerBundleTestNode({
      nodeId: "node:retention-target",
      workerHost: { bundleRetention: 1 },
    });
    const warn = vi.fn();
    const coordinator = createNodeWorkspaceRetainCoordinator({
      gatewayNamespace: "retention-test",
      environments: service,
      placements: {
        prepareMaintenancePlacements: async () => ({
          placements: [],
          assertCurrent() {},
          release() {},
        }),
        prepareRuntimeRefresh: async () => {
          throw new Error("No attached session to prepare");
        },
      },
      warn,
    });
    const invoke = vi.fn(async () => ({
      ok: true,
      payloadJSON: JSON.stringify({ applied: true, deleted: 0, hasMore: false }),
    }));
    coordinator.bindTransport({
      getCurrentNode: async () => node,
      listCurrentNodes: async () => [node],
      hasCurrentRunner: () => true,
      isCurrent: () => true,
      invoke: async (request) => {
        expect(request.params).toMatchObject({
          retain: [],
          bundleHashes: [environment.bootstrapReceipt!.bundleHash],
        });
        return invoke();
      },
    });
    getConfig.mockClear();
    try {
      await coordinator.start();
      expect(invoke).toHaveBeenCalledOnce();
      expect(warn).not.toHaveBeenCalled();
      expect(getConfig).not.toHaveBeenCalled();
    } finally {
      await coordinator.stop();
    }
  });

  it("releases queued reconciliation while retaining the admitted provider mutation", async () => {
    const environment = await support.seedReady("shutdown-queued-reconcile");
    const entered = createDeferred();
    const remote = createDeferred();
    const inspect = vi.fn(async () => ({ status: "active" as const }));
    const service = support.createService(
      support.createProvider({
        inspect,
        destroy: async (lease) => {
          lease.assertCurrent?.();
          entered.resolve();
          await remote.promise;
          expect(lease.signal?.aborted).toBe(true);
        },
      }),
    );
    const mutation = service.destroy(environment.environmentId);
    await entered.promise;
    const reconciled = vi.fn();
    const reconciliation = service
      .reconcileEnvironment(environment.environmentId)
      .catch(() => undefined)
      .then(reconciled);
    service.beginClose();
    const stopped = vi.fn();
    const stopping = service.stop().then(stopped);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await vi.advanceTimersByTimeAsync(1_000);
      expect(reconciled).toHaveBeenCalledOnce();
      expect(stopped).not.toHaveBeenCalled();
      const inventoryRead = vi.spyOn(support.testState.store, "get").mockImplementation(() => {
        throw new WorkerEnvironmentInventoryClosedError();
      });
      try {
        const pending = formatGatewayPendingCloseSteps();
        expect(pending).toContain("environment=shutdown-queued-reconcile");
        expect(pending).toContain("provider=fake");
        expect(pending).toContain("step=destroy");
      } finally {
        inventoryRead.mockRestore();
      }
    } finally {
      vi.useRealTimers();
      remote.resolve();
      await Promise.all([mutation, reconciliation, stopping]);
    }
    expect(inspect).not.toHaveBeenCalled();
    expect(support.testState.store.get(environment.environmentId)?.state).toBe("destroyed");
  });

  it("resumes reconciliation after a sealed database reopens, but keeps shutdown final", async () => {
    const record = await support.seedReady("recover-after-seal");
    let sharedHost = false;
    const inspect = vi.fn(async () => ({ status: "active" as const, sharedHost }));
    const service = support.createService(support.createProvider({ inspect }));
    await service.ready();
    await service.reconcileOnce();
    const { store, stateDb } = support.testState;
    const observer = await createWorkerEnvironmentStore({ database: stateDb });
    const originalAdmission = captureOpenClawStateDatabaseReadAdmission(stateDb.path);
    const originalVersion = store.inventoryVersion();
    const revoked = vi.fn();
    const unsubscribe = observer.onCredentialRevoked(revoked);
    const entered = createDeferred();
    const release = createDeferred();
    const unregister = registerOpenClawStateDatabaseAsyncResource({
      async close(identity) {
        if (identity?.key === originalAdmission.identity.key) {
          entered.resolve();
          await release.promise;
        }
      },
    });
    const closing = closeOpenClawStateDatabaseByPathAsync(stateDb.path);
    try {
      await entered.promise;
      expect(originalAdmission.assertCurrent).toThrow(/read admission is closed/);
      await expect(service.reconcileOnce(record.environmentId)).rejects.toThrow();
    } finally {
      release.resolve();
      unregister();
      await closing;
    }

    support.testState.stateDb = openOpenClawStateDatabase({ path: stateDb.path });
    sharedHost = true;
    await service.reconcileEnvironment(record.environmentId);
    expect(store.get(record.environmentId)?.sharedHost).toBe(true);
    expect(store.inventoryVersion()).toBeGreaterThan(originalVersion);
    expect(originalAdmission.assertCurrent).toThrow(/read admission changed/);
    expect(() => observer.list()).toThrow(WorkerEnvironmentInventoryClosedError);

    await store.revokeEnvironmentCredential(record.environmentId, {
      fenceWorkspaceTransfers: true,
    });
    expect(revoked).toHaveBeenCalledWith(record.environmentId);
    unsubscribe();
    await service.stop();
    await closeOpenClawStateDatabaseAsync();
    support.testState.stateDb = openOpenClawStateDatabase({ path: stateDb.path });
    await expect(store.ready()).rejects.toBeInstanceOf(WorkerEnvironmentInventoryClosedError);
    await expect(observer.ready()).rejects.toBeInstanceOf(WorkerEnvironmentInventoryClosedError);
    expect(() => store.list()).toThrow(WorkerEnvironmentInventoryClosedError);
  });
});
