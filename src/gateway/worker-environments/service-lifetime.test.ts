import { describe, expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  nextEventLoopTurn,
  withinTest,
} from "../../../test/helpers/promise.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { NODE_WORKER_ENVIRONMENT_STOP_COMMAND } from "../../infra/node-commands.js";
import {
  resetGatewayWorkAdmission,
  tryBeginGatewaySuspendAdmission,
} from "../../process/gateway-work-admission.js";
import { requireOpenClawStateDatabaseIdentity } from "../../state/openclaw-state-db-cache.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../../test-utils/gateway-scheduler-clock.js";
import { installWorkerPlacementReconcileGuard } from "../server-worker-placement-reconcile-guard.js";
import * as nodeTunnelSupport from "./node-worker-tunnel.test-support.js";
import { createWorkerSessionPlacementStore } from "./placement-store.js";
import * as support from "./service.test-support.js";
import { WorkerEnvironmentInventoryClosedError } from "./store-errors.js";
import { workerEnvironmentProjections } from "./store-projection.js";
import { WorkerTunnelOwnerDisconnectedError } from "./tunnel-contract.js";
import type { WorkerTunnelManager } from "./tunnel.js";

type WorkerEnvironmentServiceError = support.WorkerEnvironmentServiceError;
type WorkerLifecycleLease = support.WorkerLifecycleLease;

describe("worker environment service", () => {
  support.setupWorkerEnvironmentServiceSuite();

  it("cancels inspections on suspend, resumes, then settles them on shutdown", async () => {
    const environment = await support.seedReady("suspend-in-flight");
    const entered = createDeferred<AbortSignal | undefined>();
    const release = createDeferred();
    const inspect = vi.fn(async ({ signal }: WorkerLifecycleLease) => {
      entered.resolve(signal);
      await release.promise;
      return { status: "unknown" as const };
    });
    const workerService = support.createService(support.createProvider({ inspect }));
    const reconciliation = workerService.reconcileOnce();
    try {
      const signal = await entered.promise;
      const suspension = tryBeginGatewaySuspendAdmission(() => {});
      expect(suspension).not.toBeNull();
      expect(signal?.aborted).toBe(true);
      await reconciliation;
      suspension?.rollback();
      const resumed = workerService.reconcileOnce();
      await support.waitForFast(() => expect(inspect).toHaveBeenCalledTimes(2));
      await workerService.stop();
      await resumed;
      expect(inspect.mock.calls[1]![0].signal?.aborted).toBe(true);
      expect(support.testState.store.get(environment.environmentId)).toEqual(environment);
    } finally {
      resetGatewayWorkAdmission();
      release.resolve();
      await reconciliation;
    }
  });

  it.each(["stop", "inspection budget"] as const)(
    "releases a late read-only inspection on %s without publishing its result",
    async (reason) => {
      const environment = await support.seedReady("late-inspection");
      const entered = createDeferred<AbortSignal | undefined>();
      const release = createDeferred();
      const workerService = support.createService(
        support.createProvider({
          inspect: async ({ signal }) => {
            entered.resolve(signal);
            await release.promise;
            return { status: "unknown" };
          },
        }),
      );
      if (reason === "inspection budget") {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      }
      const reconciliation = workerService.reconcileOnce();
      try {
        const signal = await entered.promise;
        if (reason === "stop") {
          await workerService.stop();
        } else {
          await vi.advanceTimersByTimeAsync(15_000);
        }
        expect(signal?.aborted).toBe(true);
        await reconciliation;
        expect(workerService.get(environment.environmentId)).toMatchObject({
          state: environment.state,
          ownerEpoch: environment.ownerEpoch,
          destroyRequestedAtMs: null,
          lastError:
            reason === "stop" ? environment.lastError : expect.stringContaining("15s budget"),
        });
      } finally {
        vi.useRealTimers();
        release.resolve();
        await reconciliation;
      }
      expect(workerService.get(environment.environmentId)?.destroyRequestedAtMs).toBeNull();
    },
  );

  it("cancels an idle reconciliation's owner lookup before joining the guard", async () => {
    const environment = await support.seedReady("shutdown-owner-read");
    const placements = createWorkerSessionPlacementStore({ database: support.testState.stateDb });
    const entered = createDeferred();
    const release = createDeferred<undefined>();
    vi.spyOn(placements, "readEnvironmentOwner").mockImplementation(async (_id, signal) => {
      entered.resolve();
      return racePromiseWithAbortSignal(release.promise, signal);
    });
    const inspect = vi.fn(async () => ({ status: "active" as const }));
    const service = support.createService(support.createProvider({ inspect }));
    installWorkerPlacementReconcileGuard({
      placements,
      environments: service,
      dispatch: {
        isPlacementOperationInFlight: () => false,
      },
      isStopping: service.isStopping,
    });
    const reconciliation = service.reconcileEnvironment(environment.environmentId);
    await entered.promise;
    let stopped = false;
    const stopping = service.stop().then(() => {
      stopped = true;
    });
    try {
      await support.waitForFast(() => expect(stopped).toBe(true));
      expect(inspect).not.toHaveBeenCalled();
      expect(support.testState.store.get(environment.environmentId)).toEqual(environment);
    } finally {
      release.resolve(undefined);
      await Promise.all([reconciliation, stopping]);
    }
  });

  it.each([false, true])(
    "withdraws dedicated access before persistence settles (rejected=%s)",
    async (rejected) => {
      const node = await support.seedReadyNodeDesktop("preview-withdrawal");
      let sharedHost: boolean | undefined = false;
      const service = support.createService(
        support.createProvider({
          resolveAllocation: async () => ({ leaseId: node.leaseId!, sharedHost: false }),
          inspect: async () => ({ status: "active", sharedHost }),
        }),
      );
      await service.reconcileOnce();
      const qualification = service.getDedicatedNodeLeaseSignal(node.environmentId)!;
      expect(qualification.aborted).toBe(false);
      const entered = createDeferred();
      const finish = createDeferred();
      const store = support.testState.store;
      const persist = store.reconcileSharedHost.bind(store);
      vi.spyOn(store, "reconcileSharedHost").mockImplementationOnce(async (input) => {
        entered.resolve();
        await finish.promise;
        if (rejected) {
          throw new Error("fixture persistence failure");
        }
        return persist(input);
      });
      sharedHost = undefined;
      const reconciliation = service.reconcileOnce();
      try {
        await entered.promise;
        expect(qualification.aborted).toBe(true);
        expect(service.getDedicatedNodeLeaseSignal(node.environmentId)).toBeUndefined();
      } finally {
        finish.resolve();
        await reconciliation;
      }
      expect(service.getDedicatedNodeLeaseSignal(node.environmentId)).toBeUndefined();
    },
  );

  it("requires fresh explicit dedicated-node inspection for restricted previews without changing legacy classification", async () => {
    const node = await support.seedReadyNodeDesktop("preview-dedicated");
    let sharedHost: boolean | undefined;
    let inspectionFails = false;
    const provider = support.createProvider({
      resolveAllocation: async () => ({ leaseId: node.leaseId!, sharedHost: false }),
      inspect: async () => {
        if (inspectionFails) {
          throw new Error("provider temporarily unavailable");
        }
        return { status: "active", ...(sharedHost === undefined ? {} : { sharedHost }) };
      },
    });
    const service = support.createService(provider);
    expect(Boolean(service.getDedicatedNodeLeaseSignal(node.environmentId))).toBe(false);
    await service.reconcileOnce();
    expect(service.get(node.environmentId)?.sharedHost).toBe(false);
    expect(Boolean(service.getDedicatedNodeLeaseSignal(node.environmentId))).toBe(false);
    sharedHost = false;
    await service.reconcileOnce();
    expect(Boolean(service.getDedicatedNodeLeaseSignal(node.environmentId))).toBe(true);
    const firstQualification = service.getDedicatedNodeLeaseSignal(node.environmentId)!;
    await service.reconcileOnce();
    expect(service.getDedicatedNodeLeaseSignal(node.environmentId)).toBe(firstQualification);
    expect(firstQualification.aborted).toBe(false);
    inspectionFails = true;
    await service.reconcileOnce();
    expect(service.getDedicatedNodeLeaseSignal(node.environmentId)).toBe(firstQualification);
    expect(firstQualification.aborted).toBe(false);
    inspectionFails = false;
    sharedHost = undefined;
    await service.reconcileOnce();
    expect(service.get(node.environmentId)?.sharedHost).toBe(false);
    expect(Boolean(service.getDedicatedNodeLeaseSignal(node.environmentId))).toBe(false);
    expect(firstQualification.aborted).toBe(true);
    sharedHost = false;
    await service.reconcileOnce();
    expect(Boolean(service.getDedicatedNodeLeaseSignal(node.environmentId))).toBe(true);
    sharedHost = true;
    await service.reconcileOnce();
    expect(Boolean(service.getDedicatedNodeLeaseSignal(node.environmentId))).toBe(false);
    sharedHost = false;
    await service.reconcileOnce();
    expect(Boolean(service.getDedicatedNodeLeaseSignal(node.environmentId))).toBe(true);
    await service.stop();
    expect(Boolean(service.getDedicatedNodeLeaseSignal(node.environmentId))).toBe(false);
    const restarted = support.createService(provider);
    expect(Boolean(restarted.getDedicatedNodeLeaseSignal(node.environmentId))).toBe(false);
    await restarted.reconcileOnce();
    expect(Boolean(restarted.getDedicatedNodeLeaseSignal(node.environmentId))).toBe(true);
    const epoch = restarted.get(node.environmentId)!.ownerEpoch;
    const restartedQualification = restarted.getDedicatedNodeLeaseSignal(node.environmentId)!;
    await support.testState.store.revokeEnvironmentCredential(node.environmentId);
    expect(restarted.getDedicatedNodeLeaseSignal(node.environmentId)).toBe(restartedQualification);
    expect(restartedQualification.aborted).toBe(false);
    await support.testState.store.revokeEnvironmentCredential(node.environmentId, {
      expectedOwnerEpoch: epoch,
      fenceWorkspaceTransfers: true,
    });
    expect(Boolean(restarted.getDedicatedNodeLeaseSignal(node.environmentId))).toBe(false);
    expect(restartedQualification.aborted).toBe(true);
  });

  it("exposes the catalog display identity without allocating a worker", () => {
    const provider = support.createProvider({ resolveDisplayId: () => "aws" });
    const provision = vi.spyOn(provider, "provision");
    const service = support.createService(provider);
    expect(service.readProviderDisplayId("development")).toBe("aws");
    expect(provision).not.toHaveBeenCalled();
    expect(support.testState.store.list()).toEqual([]);
  });

  it("warms machine catalogs at startup only for nonterminal environment profiles", async () => {
    const { store } = support.testState;
    const active = await store.createIntent({
      environmentId: "startup-worker",
      providerId: "fake",
      profileId: "development",
      profileSnapshot: { settings: { region: "test" } },
      provisionOperationId: "provision:startup",
    });
    await store.createIntent({
      environmentId: "terminal-worker",
      providerId: "fake",
      profileId: "terminal",
      profileSnapshot: { settings: { region: "terminal" } },
      provisionOperationId: "provision:terminal",
    });
    await store.transition({ environmentId: "terminal-worker", from: "requested", to: "failed" });
    support.testState.config.cloudWorkers!.profiles!.terminal = {
      provider: "fake",
      settings: { region: "terminal" },
    };
    const listMachineOptions = vi.fn(async () => [
      { id: "medium", label: "Medium", cpu: 4, memoryGb: 16, default: true },
    ]);
    const listOperatingSystems = vi.fn(async () => [
      { id: "linux", label: "Linux", default: true },
    ]);
    const service = support.createService(
      support.createProvider({ listMachineOptions, listOperatingSystems }),
    );
    service.installReconcileEnvironmentGuard(async () => {});
    expect(service.readMachineShape(active.environmentId)).toBeUndefined();
    service.start();
    await support.waitForFast(() =>
      expect(service.readMachineShape(active.environmentId)).toEqual({
        class: "medium",
        os: "linux",
        osLabel: "Linux",
        cpu: 4,
        memoryGb: 16,
      }),
    );
    expect(listMachineOptions).toHaveBeenCalledExactlyOnceWith({ region: "test" });
    expect(listOperatingSystems).toHaveBeenCalledExactlyOnceWith({ region: "test" });
    expect(store.get(active.environmentId)?.profileSnapshot).toEqual(active.profileSnapshot);
  });

  it.each(["service", "scheduler"] as const)(
    "keeps maintenance off reconciliation and allocation while %s shutdown aborts and drains it",
    async (closingOwner) => {
      const { promise: pending, resolve: finish } = createDeferred();
      const maintainProviders = vi.fn(async (_signal: AbortSignal) => pending);
      const scheduler = createTestGatewayScheduler();
      const workerService = support.createService(support.createProvider(), {
        maintainProviders,
        scheduler,
      });
      let stopped = false;
      let stopping: Promise<void> | undefined;
      try {
        await workerService.reconcileOnce();
        await workerService.reconcileOnce();
        expect(maintainProviders).toHaveBeenCalledOnce();
        await expect(
          workerService.createWithRequest({
            profileId: "development",
            idempotencyKey: "during-maintenance",
          }),
        ).resolves.toMatchObject({ state: "ready" });
        if (closingOwner === "scheduler") {
          scheduler.beginClose();
          expect(maintainProviders.mock.calls[0]![0].aborted).toBe(true);
        }
        stopping = workerService.stop().then(() => {
          stopped = true;
        });
        expect(maintainProviders.mock.calls[0]![0].aborted).toBe(true);
        await Promise.resolve();
        expect(stopped).toBe(false);
      } finally {
        finish();
        await (stopping ?? workerService.stop());
        await scheduler.stop();
      }
      expect(stopped).toBe(true);
      await workerService.reconcileOnce();
      expect(maintainProviders).toHaveBeenCalledOnce();
    },
  );

  it("reports failed maintenance and retries on the next sweep", async () => {
    const warn = vi.fn();
    const maintainProviders = vi.fn(async () => {
      throw new Error("fixture maintenance failure");
    });
    const workerService = support.createService(support.createProvider(), {
      maintainProviders,
      logger: { warn },
    });
    await workerService.reconcileOnce();
    await support.waitForFast(() => expect(warn).toHaveBeenCalledOnce());
    await workerService.reconcileOnce();
    await support.waitForFast(() => expect(maintainProviders).toHaveBeenCalledTimes(2));
    expect(warn).toHaveBeenCalledWith(
      "Worker provider maintenance sweep failed; cleanup will retry",
    );
  });

  it("reconciles unrelated leases concurrently", async () => {
    await support.seedReady("worker-concurrent-a");
    await support.seedReady("worker-concurrent-b");
    const { promise: blocked, resolve: release } = createDeferred();
    const inspected: WorkerLifecycleLease[] = [];
    const provider = support.createProvider({
      inspect: async (lease) => {
        inspected.push(lease);
        await blocked;
        return { status: "active" };
      },
    });

    const reconciliation = support.createService(provider).reconcileOnce();
    try {
      await support.waitForFast(() => expect(inspected).toHaveLength(2));
    } finally {
      release?.();
    }
    await reconciliation;

    expect(new Set(inspected.map(({ leaseId }) => leaseId))).toEqual(
      new Set(["lease:worker-concurrent-a", "lease:worker-concurrent-b"]),
    );
  });

  it("coalesces targeted and full inspection while retaining full-sweep maintenance", async () => {
    const targetId = "worker-targeted-overlap";
    const siblingId = "worker-full-sweep-sibling";
    await support.seedReady(targetId);
    await support.seedReady(siblingId);
    const targetStarted = createDeferred();
    const siblingStarted = createDeferred();
    const finishTarget = createDeferred();
    const inspect = vi.fn(async ({ leaseId }: WorkerLifecycleLease) => {
      if (leaseId === `lease:${targetId}`) {
        targetStarted.resolve();
        await finishTarget.promise;
      } else {
        siblingStarted.resolve();
      }
      return { status: "active" as const };
    });
    const maintainProviders = vi.fn(async () => {});
    const prune = vi.spyOn(support.testState.store, "pruneTerminalEnvironments");
    const workerService = support.createService(support.createProvider({ inspect }), {
      maintainProviders,
    });
    const uninstall = workerService.installReconcileEnvironmentGuard(async (_id, core) => {
      await core();
    });
    const targeted = workerService.reconcileOnce(targetId);
    let direct: Promise<void> | undefined;
    let full: Promise<void> | undefined;
    try {
      await targetStarted.promise;
      expect(inspect.mock.calls.map(([lease]) => lease.leaseId)).toEqual([`lease:${targetId}`]);
      expect(maintainProviders).not.toHaveBeenCalled();
      expect(prune).not.toHaveBeenCalled();
      direct = workerService.reconcileEnvironment(targetId);
      full = workerService.reconcileOnce();
      await siblingStarted.promise;
      expect(inspect).toHaveBeenCalledTimes(2);
    } finally {
      finishTarget.resolve();
      await Promise.all([targeted, direct, full]);
      await uninstall();
    }
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(maintainProviders).toHaveBeenCalledOnce();
    expect(prune).toHaveBeenCalledOnce();
  });

  it("skips terminal retention reads for empty inventory and resumes after a committed create", async () => {
    const prune = vi.spyOn(support.testState.store, "pruneTerminalEnvironments");
    const workerService = support.createService(support.createProvider());

    await workerService.reconcileOnce();
    await workerService.reconcileOnce();
    expect(prune).not.toHaveBeenCalled();

    await support.seedReady("retention-created-worker");
    await workerService.reconcileOnce();
    expect(prune).toHaveBeenCalledOnce();
  });

  it("propagates terminal cleanup failures", async () => {
    await support.seedReady("retention-failure-worker");
    const error = Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" });
    const prune = vi
      .spyOn(support.testState.store, "pruneTerminalEnvironments")
      .mockImplementation(() => {
        throw error;
      });

    await expect(support.createService(support.createProvider()).reconcileOnce()).rejects.toBe(
      error,
    );
    expect(prune).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    "settles the pending transition before failing an unallocated timeout (committed=%s)",
    async (committed) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const transitionEntered = createDeferred();
      const releaseTransition = createDeferred();
      const store = support.testState.store;
      const transition = store.transition.bind(store);
      vi.spyOn(store, "transition").mockImplementation(async (input) => {
        if (input.from !== "requested" || input.to !== "provisioning") {
          return transition(input);
        }
        const record = committed ? await transition(input) : undefined;
        transitionEntered.resolve();
        await releaseTransition.promise;
        return record ?? transition(input);
      });
      const settled = vi.fn();
      const provision = vi.fn(support.createProvider().provision);
      const workerService = support.createService(support.createProvider({ provision }), {
        providerCallTimeoutMs: 5,
      });
      const creationResult = workerService
        .createWithRequest({
          profileId: "development",
          idempotencyKey: "request-provision-transition-timeout",
        })
        .then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error }),
        )
        .finally(settled);
      try {
        await Promise.race([
          transitionEntered.promise,
          creationResult.then((result) => {
            throw new Error("Creation ended before provisioning transition", { cause: result });
          }),
        ]);
        expect(store.list()[0]?.state).toBe(committed ? "provisioning" : "requested");
        await vi.advanceTimersByTimeAsync(5);
        expect(settled).not.toHaveBeenCalled();
      } finally {
        releaseTransition.resolve();
        await creationResult;
      }

      expect(await creationResult).toMatchObject({
        ok: false,
        error: { code: "provider_failure" } satisfies Partial<WorkerEnvironmentServiceError>,
      });
      expect(provision).not.toHaveBeenCalled();
      expect(store.list()[0]).toMatchObject({
        state: "failed",
        lastError: "Worker provider operation timed out after 5ms",
      });
    },
  );

  it("defers unreachable worker stops instead of failing Gateway shutdown", async () => {
    const disconnected = new WorkerTunnelOwnerDisconnectedError("node is not connected");
    const workerService = support.createService(support.createProvider(), {
      tunnelManager: {
        stopAll: vi.fn(async () => {
          throw disconnected;
        }),
      } as unknown as WorkerTunnelManager,
    });

    await expect(workerService.stop()).resolves.toBeUndefined();
  });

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
        error: { code: "provider_failure" } satisfies Partial<WorkerEnvironmentServiceError>,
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

  it("reconciles periodically through the placement guard and retires the schedule on stop", async () => {
    const environmentId = "worker-guarded-reconcile";
    await support.seedReady(environmentId);
    const time = createGatewaySchedulerClock();
    const scheduler = createTestGatewayScheduler(time.clock);
    const inspect = vi.fn(async () => ({ status: "active" as const }));
    const liveEvents = support.createLiveEvents();
    const unsubscribeTurnClaimClosed = vi.fn();
    const placementStore = {
      fenceWorkerTurnForRecovery: vi.fn(),
      prepareWorkerRuntimeRefresh: vi.fn(async () => {
        throw new Error("Runtime refresh is outside this timer fixture");
      }),
      readWorkerTurnClaim: vi.fn(),
      readWorkerTurnLiveAckCursor: vi.fn(() => 0),
      validateWorkerTurn: vi.fn(() => false),
      isWorkerTurnToolAuthorized: vi.fn(() => false),
      updateAckCursors: vi.fn(async () => {}),
      prepareWorkspaceResultOwnerRevocation: vi.fn(async () => {}),
      registerTurnClaimClosedHandler: vi.fn(() => unsubscribeTurnClaimClosed),
    };
    const workerService = support.createService(support.createProvider({ inspect }), {
      liveEvents,
      placementStore,
      scheduler,
    });
    const guardedEnvironmentIds: string[] = [];
    const uninstallGuard = workerService.installReconcileEnvironmentGuard(
      async (guardedEnvironmentId, reconcileCore) => {
        guardedEnvironmentIds.push(guardedEnvironmentId);
        await reconcileCore();
      },
    );

    expect(placementStore.registerTurnClaimClosedHandler).toHaveBeenCalledOnce();
    await workerService.reconcileEnvironment(environmentId);
    workerService.start();
    workerService.start();
    await workerService.reconcileOnce();
    await time.advanceBy(25);
    await workerService.reconcileOnce();
    expect(guardedEnvironmentIds).toEqual([environmentId, environmentId, environmentId]);
    expect(inspect).toHaveBeenCalledTimes(3);
    await uninstallGuard();
    await workerService.reconcileEnvironment(environmentId);
    expect(guardedEnvironmentIds).toHaveLength(3);
    expect(inspect).toHaveBeenCalledTimes(4);
    await workerService.stop();

    expect(liveEvents.clear).toHaveBeenCalledTimes(2);
    expect(unsubscribeTurnClaimClosed).toHaveBeenCalledOnce();
    await time.advanceBy(25);
    expect(inspect).toHaveBeenCalledTimes(4);
  });

  it("closes new guarded reconciliation and drains the admitted operation on uninstall", async () => {
    const environmentId = "worker-guard-uninstall";
    await support.seedReady(environmentId);
    const inspect = vi.fn(async () => ({ status: "active" as const }));
    const workerService = support.createService(support.createProvider({ inspect }));
    const { promise: guardPending, resolve: releaseGuard } = createDeferred();
    const { promise: guardStarted, resolve: signalGuardStarted } = createDeferred();
    const uninstallGuard = workerService.installReconcileEnvironmentGuard(
      async (_guardedEnvironmentId, reconcileCore) => {
        signalGuardStarted?.();
        await guardPending;
        await reconcileCore();
      },
    );
    const reconciliation = workerService.reconcileEnvironment(environmentId);
    await guardStarted;
    let uninstalled = false;
    const uninstalling = uninstallGuard().then(() => {
      uninstalled = true;
    });
    await workerService.reconcileEnvironment(environmentId);
    await Promise.resolve();
    expect(uninstalled).toBe(false);
    expect(inspect).not.toHaveBeenCalled();

    releaseGuard?.();
    await Promise.all([reconciliation, uninstalling]);
    expect(inspect).toHaveBeenCalledOnce();
    await workerService.reconcileEnvironment(environmentId);
    expect(inspect).toHaveBeenCalledTimes(2);
  });

  it.each(["reconcileEnvironment", "reconcileOnce"] as const)(
    "closes guarded reconciliation admission and drains admitted %s recovery during stop",
    async (method) => {
      const environmentId = "worker-guard-stop";
      await support.seedReady(environmentId);
      const inspect = vi.fn(async () => ({ status: "active" as const }));
      const workerService = support.createService(support.createProvider({ inspect }));
      const { promise: guardPending, resolve: releaseGuard } = createDeferred();
      const { promise: guardStarted, resolve: signalGuardStarted } = createDeferred();
      let guardCompleted = false;
      const uninstallGuard = workerService.installReconcileEnvironmentGuard(
        async (_guardedEnvironmentId, reconcileCore) => {
          signalGuardStarted?.();
          await guardPending;
          await reconcileCore();
          guardCompleted = true;
        },
      );
      const admitted = workerService[method](environmentId);
      await guardStarted;

      let stopped = false;
      const stopping = workerService.stop().then(() => {
        stopped = true;
      });
      await workerService[method](environmentId);
      await Promise.resolve();
      expect(stopped).toBe(false);
      expect(guardCompleted).toBe(false);
      expect(inspect).not.toHaveBeenCalled();

      releaseGuard?.();
      await Promise.all([admitted, stopping]);
      await uninstallGuard();
      expect(guardCompleted).toBe(true);
      expect(inspect).not.toHaveBeenCalled();
    },
  );

  it("rejects a create queued before service shutdown once its lock is acquired", async () => {
    const { promise: bootstrapPending, resolve: finishBootstrap } = createDeferred();
    support.testState.bootstrapWorker = vi.fn(async () => {
      await bootstrapPending;
      return support.BOOTSTRAP_RECEIPT;
    });
    const provision = vi.fn(support.createProvider().provision);
    const workerService = support.createService(support.createProvider({ provision }));
    const first = workerService.createWithRequest({
      profileId: "development",
      idempotencyKey: "request-queued-before-stop",
    });
    await support.waitForFast(() =>
      expect(support.testState.bootstrapWorker).toHaveBeenCalledTimes(1),
    );
    const queued = workerService.createWithRequest({
      profileId: "development",
      idempotencyKey: "request-queued-before-stop",
    });
    const queuedResult = expect(queued).rejects.toMatchObject({
      code: "invalid_state",
    } satisfies Partial<WorkerEnvironmentServiceError>);

    const stopping = workerService.stop();
    finishBootstrap?.();

    await expect(first).resolves.toMatchObject({ state: "ready" });
    await queuedResult;
    await stopping;
    expect(provision).toHaveBeenCalledTimes(1);
  });

  it("retains a destroy queued behind bootstrap when shutdown interrupts it", async ({
    signal,
  }) => {
    const bootstrapEntered = createDeferred();
    const { promise: bootstrapPending, resolve: finishBootstrap } = createDeferred();
    support.testState.bootstrapWorker = vi.fn(async () => {
      bootstrapEntered.resolve();
      await bootstrapPending;
      return support.BOOTSTRAP_RECEIPT;
    });
    const destroy = vi.fn(async () => {});
    const workerService = support.createService(support.createProvider({ destroy }));
    const creation = workerService.createWithRequest({
      profileId: "development",
      idempotencyKey: "request-destroy-before-stop",
    });
    try {
      await withinTest(
        awaitGateBeforeSettlement(bootstrapEntered.promise, creation, "Creation skipped bootstrap"),
        signal,
      );
      const environmentId = support.testState.store.list()[0]?.environmentId;
      expect(environmentId).toBeTruthy();
      const teardown = workerService.destroy(environmentId!);
      const stopping = workerService.stop();
      finishBootstrap();

      await Promise.all([
        expect(creation).resolves.toMatchObject({ state: "ready" }),
        expect(teardown).rejects.toThrow("Worker reconciliation paused"),
        stopping,
      ]);
      expect(support.testState.bootstrapWorker).toHaveBeenCalledTimes(1);
      expect(destroy).not.toHaveBeenCalled();
      expect(workerService.get(environmentId!)).toMatchObject({
        state: "destroying",
        lastError: "Worker reconciliation paused",
      });
      const restarted = support.createService(support.createProvider({ destroy }));
      await restarted.reconcileOnce();
      expect(restarted.get(environmentId!)?.state).toBe("destroyed");
      expect(destroy).toHaveBeenCalledTimes(1);
    } finally {
      finishBootstrap();
    }
  });

  it.each([false, true])(
    "settles inventory retirement during reconciliation (stopping=%s)",
    async (stopping) => {
      const ready = createDeferred();
      const closed = new WorkerEnvironmentInventoryClosedError();
      vi.spyOn(support.testState.store, "ready").mockReturnValue(ready.promise);
      const service = support.createService(support.createProvider());
      const reconciliation = service.reconcileOnce("retired-environment");
      const result = stopping
        ? expect(reconciliation).resolves.toBeUndefined()
        : expect(reconciliation).rejects.toBe(closed);
      const stopped = stopping ? service.stop() : undefined;
      ready.reject(closed);
      await result;
      await stopped;
    },
  );

  it("drains accepted operations after readiness rejects during shutdown", async ({ signal }) => {
    const durableStore = support.testState.store;
    const bootstrapEntered = createDeferred();
    const { promise: bootstrapPending, resolve: finishBootstrap } = createDeferred();
    support.testState.bootstrapWorker = vi.fn(async () => {
      bootstrapEntered.resolve();
      await bootstrapPending;
      return support.BOOTSTRAP_RECEIPT;
    });
    const workerService = support.createService(support.createProvider());
    const creation = workerService.createWithRequest({
      profileId: "development",
      idempotencyKey: "request-stop-after-reconcile-failure",
    });
    try {
      await withinTest(
        awaitGateBeforeSettlement(bootstrapEntered.promise, creation, "Creation skipped bootstrap"),
        signal,
      );
      vi.spyOn(durableStore, "ready").mockRejectedValueOnce(
        new Error("reconcile database read failed"),
      );
      const reconciliation = workerService.reconcileOnce("reconcile-failure");
      const reconciliationResult = expect(reconciliation).rejects.toThrow(
        "reconcile database read failed",
      );
      let stopped = false;
      const stopping = workerService.stop().then(() => {
        stopped = true;
      });

      await reconciliationResult;
      await Promise.resolve();
      expect(stopped).toBe(false);
      finishBootstrap?.();

      await expect(creation).resolves.toMatchObject({ state: "ready" });
      await stopping;
      expect(stopped).toBe(true);
      expect(support.testState.bootstrapWorker).toHaveBeenCalledTimes(1);
      expect(durableStore.list()).toHaveLength(1);
    } finally {
      finishBootstrap();
    }
  });

  it.each(
    (["ssh", "node"] as const).flatMap((transport) =>
      (["scheduler", "suspend"] as const).map((interruption) => ({
        transport,
        interruption,
      })),
    ),
  )(
    "retains a $transport bootstrap lease on $interruption interruption before service teardown",
    async ({ transport, interruption }) => {
      const environmentId = "worker-scheduler-bootstrap";
      const initial = await (transport === "ssh"
        ? support.seedBootstrapping(environmentId)
        : (async () => {
            await support.testState.store.createIntent({
              environmentId,
              providerId: "fake",
              profileId: "development",
              profileSnapshot: { settings: { region: "test" } },
              provisionOperationId: `provision:${environmentId}`,
            });
            return support.testState.store.transition({
              environmentId,
              from: "requested",
              to: "provisioning",
            });
          })());
      const entered = createDeferred();
      const finishProducer = createDeferred();
      let activeSignal: AbortSignal | undefined;
      const install = async (workSignal?: AbortSignal) => {
        activeSignal = workSignal;
        entered.resolve();
        await finishProducer.promise;
        workSignal?.throwIfAborted();
        return support.BOOTSTRAP_RECEIPT;
      };
      support.testState.bootstrapWorker = vi.fn(({ signal }) => install(signal));
      const destroy = vi.fn(async () => {});
      const scheduler = createTestGatewayScheduler();
      const workerService = support.createService(
        support.createProvider({
          provision: async () => ({
            leaseId: "lease:provisioning",
            node: { deviceId: "node:provisioning" },
          }),
          destroy,
        }),
        { scheduler, ensureNodeWorkerBundle: ({ signal }) => install(signal) },
      );
      const reconciliation = workerService
        .reconcileEnvironment(environmentId)
        .catch(() => undefined);
      try {
        await entered.promise;
        if (interruption === "scheduler") {
          scheduler.beginClose();
        } else {
          expect(tryBeginGatewaySuspendAdmission(() => {})).not.toBeNull();
        }
        expect(activeSignal?.aborted).toBe(true);
        finishProducer.resolve();
        await reconciliation;
        expect(destroy).not.toHaveBeenCalled();
        expect(support.testState.store.get(environmentId)).toMatchObject({
          state: initial.state,
          leaseId: initial.leaseId,
          ownerEpoch: initial.ownerEpoch,
          provisionOperationId: initial.provisionOperationId,
          destroyRequestedAtMs: null,
          lastError: initial.lastError,
        });
      } finally {
        resetGatewayWorkAdmission();
        finishProducer.resolve();
        await reconciliation;
        await workerService.stop();
      }
    },
  );

  it.each(["provision", "provision-node", "bootstrap", "bundle", "npm", "refresh"] as const)(
    "cancels startup %s before teardown and retains its actual producer until settlement",
    async (kind) => {
      const environmentId = "worker-owner-cancellation";
      const preparing = kind === "bundle" || kind === "npm";
      const initial = await (kind === "provision" || kind === "provision-node"
        ? (async () => {
            await support.testState.store.createIntent({
              environmentId,
              providerId: "fake",
              profileId: "development",
              profileSnapshot: { settings: { region: "test" } },
              provisionOperationId: `provision:${environmentId}`,
            });
            return support.testState.store.transition({
              environmentId,
              from: "requested",
              to: "provisioning",
            });
          })()
        : kind === "refresh"
          ? support.seedReadyNodeDesktop(environmentId)
          : kind === "bootstrap" || preparing
            ? support.seedBootstrapping(environmentId, kind === "npm" ? "npm" : "bundle")
            : support.seedReady(environmentId));
      const entered = createDeferred();
      const finishProducer = createDeferred();
      let activeSignal: AbortSignal | undefined;
      let producerSettled = false;
      const holdProducer = async (signal?: AbortSignal) => {
        activeSignal = signal;
        entered.resolve();
        await finishProducer.promise;
        producerSettled = true;
      };
      if (kind === "bootstrap") {
        support.testState.bootstrapWorker = vi.fn(async ({ signal }) => {
          await holdProducer(signal);
          signal.throwIfAborted();
          return support.BOOTSTRAP_RECEIPT;
        });
      }
      if (preparing || kind === "refresh") {
        support.testState.prepareInstallation = vi.fn(async (install) => {
          if (install === kind) {
            await holdProducer();
          }
          return install === "bundle"
            ? { ...support.BUNDLE_ARTIFACT, bundleHash: "c".repeat(64) }
            : support.NPM_ARTIFACT;
        });
      }
      const destroy = vi.fn(async () => {});
      const provider = support.createProvider({
        provision: async (_profile, _operationId, options) => {
          if (kind === "provision-node") {
            return { leaseId: "lease:provisioning", node: { deviceId: "node:provisioning" } };
          }
          await holdProducer(options?.signal);
          options?.signal?.throwIfAborted();
          return { leaseId: "lease:unexpected", ssh: support.SSH_ENDPOINT };
        },
        inspect: async () => ({ status: "active" }),
        destroy,
      });
      const workerService = support.createService(provider, {
        ensureNodeWorkerBundle: async ({ signal }) => {
          await holdProducer(signal);
          signal?.throwIfAborted();
          return support.BOOTSTRAP_RECEIPT;
        },
      });
      let stopping: Promise<void> | undefined;
      let stopped = false;
      try {
        const reconciliation = workerService.reconcileEnvironment(environmentId);
        const reconciled = reconciliation.catch(() => undefined);
        await entered.promise;
        if (!preparing) {
          expect(activeSignal?.aborted).toBe(false);
        }
        workerService.beginClose();
        if (!preparing) {
          expect(activeSignal?.aborted).toBe(true);
        } else {
          await reconciled;
        }
        expect(producerSettled).toBe(false);
        stopping = workerService.stop().then(() => {
          stopped = true;
        });
        await workerService.reconcileOnce();
        await Promise.resolve();
        expect(stopped).toBe(false);
      } finally {
        finishProducer.resolve();
        await (stopping ?? workerService.stop());
      }
      expect(producerSettled).toBe(true);
      expect(stopped).toBe(true);
      expect(destroy).not.toHaveBeenCalled();
      expect(support.testState.store.get(environmentId)).toMatchObject({
        state: initial.state,
        leaseId: initial.leaseId,
        ownerEpoch: initial.ownerEpoch,
        provisionOperationId: initial.provisionOperationId,
        destroyRequestedAtMs: null,
        lastError: initial.lastError,
      });
      await expect(
        workerService.createWithRequest({
          profileId: "development",
          idempotencyKey: "request-after-stop",
        }),
      ).rejects.toMatchObject({
        code: "invalid_state",
      } satisfies Partial<WorkerEnvironmentServiceError>);
      await expect(workerService.destroy(environmentId)).rejects.toMatchObject({
        code: "invalid_state",
      } satisfies Partial<WorkerEnvironmentServiceError>);
    },
  );
});
