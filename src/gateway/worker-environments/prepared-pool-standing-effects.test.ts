import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, withinTest } from "../../../test/helpers/promise.js";
import { clearRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { WorkerProviderError } from "../../plugins/capability-provider.types.js";
import { resetPluginRuntimeStateForTest } from "../../plugins/runtime.js";
import type { WorkerProvider } from "../../plugins/types.js";
import type { NodeWorkerBundleInstallInput } from "../../worker/node-bundle-install-protocol.js";
import type { NodeWorkerSupervisorTransport } from "../node-registry-private.js";
import { completeWorkerNodeSetupForTest } from "./node-enrollment.test-support.js";
import { createGatewayNodeWorkerBundleInstaller } from "./node-worker-bundle-installer.js";
import { createNodeWorkerBundleTransferService } from "./node-worker-bundle-transfer-service.js";
import { createNodeWorkerBundleTestNode } from "./node-worker-bundle.test-support.js";
import type { WorkerProviderPreparedIntent } from "./preparation-identity.js";
import {
  createStandingService,
  installStandingPolicy,
} from "./prepared-pool-standing.test-support.js";
import {
  createPreparationArtifacts,
  PREPARATION_TARGET,
  usePreparedPoolFixture,
} from "./prepared-pool.test-support.js";

const switches = vi.hoisted(() => ({ portals: true, nodes: true }));
vi.mock(import("../../infra/gateway-subsystems.js"), async (original) => ({
  ...(await original()),
  gatewaySubsystems: switches,
}));
afterEach(() => {
  switches.nodes = true;
});

const f = usePreparedPoolFixture();
afterEach(() => {
  resetPluginRuntimeStateForTest();
  clearRuntimeConfigSnapshot();
  vi.useRealTimers();
});

function lifecycle(beforeAllocate?: () => Promise<void>, beforeArtifacts?: () => Promise<void>) {
  const artifacts = createPreparationArtifacts();
  const allocate = vi.fn(
    async (
      operationId: string,
      options: NonNullable<Parameters<WorkerProvider["provision"]>[2]>,
    ) => {
      const enrollment = await options.beginNodeEnrollment!();
      if (enrollment.mode !== "connect") {
        throw new Error("Expected a fresh node enrollment");
      }
      const deviceId = "node:" + operationId;
      await completeWorkerNodeSetupForTest({
        baseDir: f.root,
        store: f.store,
        setupId: enrollment.setupId,
        deviceId,
        completedAtMs: f.nowMs,
      });
      return { leaseId: "lease:" + operationId, node: { deviceId }, sharedHost: false };
    },
  );
  const destroy = vi.fn<WorkerProvider["destroy"]>(async () => {});
  f.provider = {
    ...f.provider,
    requiresNodeEnrollment: true,
    supportedExecutionModes: ["worker-turn"],
    supportsProjectPreparation: () => true,
    resolvePreparationTarget: () => PREPARATION_TARGET,
    resolveAllocation: async (_profile, operationId) => ({
      leaseId: "lease:" + operationId,
      sharedHost: false,
    }),
    prepareProvision: async (_profile, operationId, options) => {
      await beforeAllocate?.();
      return () => allocate(operationId, options!);
    },
    destroy,
  };
  const warn = vi.fn();
  const service = (overrides: Parameters<typeof createStandingService>[1] = {}) => {
    f.service = createStandingService(f, {
      logger: { warn },
      prepareNodeArtifacts: async () => {
        await beforeArtifacts?.();
        return { artifacts, assertCurrent: () => {} };
      },
      ...overrides,
    });
    return f.service;
  };
  return { service, allocate, destroy, warn };
}

it("pauses standing node capacity before artifact preparation and reservation", async () => {
  installStandingPolicy(f.config);
  f.developmentProfile.readyWorkers = 1;
  const artifacts = vi.fn(async () => {});
  const effects = lifecycle(undefined, artifacts);
  const service = effects.service();
  const reserve = vi.spyOn(f.store, "ensurePreparedIntent");
  switches.nodes = false;
  await service.setHumanPresence(false);
  await service.setHumanPresence(false);
  expect(artifacts).not.toHaveBeenCalled();
  expect(reserve).not.toHaveBeenCalled();
  expect(f.store.list()).toEqual([]);
  expect(effects.allocate).not.toHaveBeenCalled();
  expect(effects.warn).not.toHaveBeenCalled();
  switches.nodes = true;
  await service.setHumanPresence(false);
  expect(effects.allocate).toHaveBeenCalledTimes(1);
  expect(f.reserves()).toHaveLength(1);
});

it.each(["readyWorkers", "maxTotal"] as const)(
  "drains only unused paused node capacity when %s is withdrawn after restart",
  async (policy) => {
    installStandingPolicy(f.config);
    f.developmentProfile.readyWorkers = 2;
    const artifacts = vi.fn(async () => {});
    const effects = lifecycle(undefined, artifacts);
    const first = effects.service();
    await first.setHumanPresence(false);
    const [reserved, idle] = f.reserves();
    const attached = await f.attach(reserved!);
    await first.stop();
    await f.reopenStore();
    switches.nodes = false;
    artifacts.mockClear();
    effects.allocate.mockClear();
    const reserve = vi.spyOn(f.store, "ensurePreparedIntent");
    const restarted = effects.service();
    await restarted.setHumanPresence(false);
    expect(f.store.get(idle!.environmentId)).toEqual(idle);
    expect(effects.destroy).not.toHaveBeenCalled();
    if (policy === "readyWorkers") {
      f.developmentProfile.readyWorkers = 0;
    } else {
      f.config.cloudWorkers!.preparedPool = { maxTotal: 0 };
    }
    await restarted.setHumanPresence(false);
    expect(f.store.get(idle!.environmentId)?.state).toBe("destroyed");
    expect(effects.destroy).toHaveBeenCalledOnce();
    expect(f.store.get(attached.environmentId)).toEqual(attached);
    expect(artifacts).not.toHaveBeenCalled();
    expect(reserve).not.toHaveBeenCalled();
    expect(effects.allocate).not.toHaveBeenCalled();
  },
);

it("rejects direct node intents before preparing artifacts", async () => {
  installStandingPolicy(f.config);
  const artifacts = vi.fn(async () => {});
  const service = lifecycle(undefined, artifacts).service();
  switches.nodes = false;
  await expect(
    service.prepareProjectIntent("development", {
      imageReserve: true,
      executionMode: "worker-turn",
    }),
  ).rejects.toThrow("Paired nodes disabled");
  expect(artifacts).not.toHaveBeenCalled();
});

it("refills capacity after an attached cloud node never reconnects", async () => {
  installStandingPolicy(f.config);
  f.developmentProfile.readyWorkers = 1;
  const effects = lifecycle();
  const waiting = f.gate();
  const service = effects.service({
    waitForRetainedNode: async () => {
      waiting.entered.resolve();
      await waiting.release.promise;
    },
  });
  await service.setHumanPresence(false);
  const attached = await f.attach(f.reserves()[0]!);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const recovering = service.recoverDisconnectedNode(attached.environmentId, attached.ownerEpoch);
  try {
    await waiting.entered.promise;
    await vi.advanceTimersByTimeAsync(45_000);
    await expect(recovering).resolves.toBe("retired");
    expect(effects.destroy).toHaveBeenCalledOnce();
    await service.setHumanPresence(false);
    expect(f.store.get(attached.environmentId)?.state).toBe("failed");
    expect(f.reserves().filter((record) => record.state === "ready")).toHaveLength(1);
    expect(effects.allocate).toHaveBeenCalledTimes(2);
  } finally {
    waiting.release.resolve();
    vi.useRealTimers();
    await recovering;
  }
});

it("keeps an admitted refill within capacity when the consumed reserve starts cleanup", async () => {
  installStandingPolicy(f.config);
  f.developmentProfile.readyWorkers = 1;
  f.config.cloudWorkers!.preparedPool = { maxTotal: 1 };
  const effects = lifecycle();
  const service = effects.service();
  await service.setHumanPresence(false);
  const consumed = await f.attach(f.reserves()[0]!);
  const prepare = f.provider.prepareProvision!;
  f.provider.prepareProvision = async (profile, operationId, options) => {
    const allocate = await prepare(profile, operationId, options);
    return async () => {
      await f.store.requestDestroy({
        environmentId: consumed.environmentId,
        state: consumed.state,
      });
      options!.assertCurrent!();
      return allocate();
    };
  };
  await service.setHumanPresence(false);
  expect(
    f.reserves().filter((row) => row.state === "ready"),
    JSON.stringify(f.reserves().map((row) => ({ state: row.state, error: row.lastError }))),
  ).toHaveLength(1);
  expect(effects.allocate).toHaveBeenCalledTimes(2);
  expect(effects.warn).not.toHaveBeenCalled();
});

it.for(["destroy", "destroyUnattached"] as const)(
  "%s records reserve cancellation and aborts a stalled download before joining provisioning",
  async (method, { signal }) => {
    installStandingPolicy(f.config);
    f.developmentProfile.readyWorkers = 1;
    const effects = lifecycle();
    const download = f.gate();
    const cancelled = f.gate();
    const prepare = f.provider.prepareProvision!;
    let downloadSignal: AbortSignal | undefined;
    f.provider.prepareProvision = async (profile, operationId, options) => {
      const allocate = await prepare(profile, operationId, options);
      return async () => {
        downloadSignal = options!.signal;
        downloadSignal!.addEventListener("abort", () => cancelled.entered.resolve(), {
          once: true,
        });
        download.entered.resolve();
        await download.release.promise;
        downloadSignal!.throwIfAborted();
        return allocate();
      };
    };
    const service = effects.service();
    const running = service.setHumanPresence(false);
    f.operations.add(running);
    await awaitGateBeforeSettlement(download.entered.promise, running, "Download not reached");
    const reserve = f.reserves()[0]!;
    const destroying = service[method](reserve.environmentId);
    try {
      await withinTest(cancelled.entered.promise, signal);
      expect(downloadSignal?.aborted).toBe(true);
      expect(f.store.get(reserve.environmentId)?.destroyRequestedAtMs).toBe(f.nowMs);
      expect(effects.destroy).not.toHaveBeenCalled();
    } finally {
      download.release.resolve();
      await Promise.allSettled([running, destroying]);
    }
    expect(f.store.get(reserve.environmentId)?.state).toBe("destroyed");
    expect(effects.destroy).toHaveBeenCalledOnce();
    f.provider.prepareProvision = prepare;
    await service.setHumanPresence(false);
    expect(f.reserves().filter((row) => row.state === "ready")).toHaveLength(1);
  },
);

it("retires a reserve after a stalled download fails and refills on the next pool pass", async () => {
  installStandingPolicy(f.config);
  f.developmentProfile.readyWorkers = 1;
  const effects = lifecycle();
  const download = f.gate();
  const prepare = f.provider.prepareProvision!;
  f.provider.prepareProvision = async (_profile, operationId) => async () => {
    download.entered.resolve();
    await download.release.promise;
    throw WorkerProviderError.cleanupComplete(
      "lease:" + operationId,
      new Error("Cloud worker bootstrap download stalled. Reprovision the worker"),
    );
  };
  const service = effects.service();
  const running = service.setHumanPresence(false);
  f.operations.add(running);
  await awaitGateBeforeSettlement(download.entered.promise, running, "Download not reached");
  const reserve = f.reserves()[0]!;
  download.release.resolve();
  await running;
  expect(f.store.get(reserve.environmentId)).toMatchObject({
    state: "failed",
    lastError: expect.stringContaining("download stalled"),
  });
  f.provider.prepareProvision = prepare;
  await service.setHumanPresence(false);
  expect(f.reserves().filter((row) => row.state === "ready")).toHaveLength(1);
});

it.each(["active", "unknown", "destroyed", "unavailable"] as const)(
  "retires and refills a disconnected provisioning reserve when inspection is %s",
  async (status) => {
    installStandingPolicy(f.config);
    f.developmentProfile.readyWorkers = 1;
    const effects = lifecycle();
    f.provider.inspect = vi.fn(async () => {
      if (status === "unavailable") {
        throw new Error("Provider inspection unavailable");
      }
      return { status };
    });
    const waiting = f.gate();
    const transfer = createNodeWorkerBundleTransferService();
    let lostNodeId: string | undefined;
    let reconnectSignal: AbortSignal | undefined;
    const ensure = createGatewayNodeWorkerBundleInstaller({
      gatewayNamespace: "reserve-reconnect-test",
      transfer,
      log: { info: () => {}, warn: () => {} },
      getTransport: () => transport,
    });
    const transport: NodeWorkerSupervisorTransport = {
      hasCurrentRunner: () => true,
      isCurrent: () => true,
      listCurrentNodes: async () => [],
      getCurrentNode: async (
        nodeId: string,
        reconnect?: { afterConnId?: string; signal?: AbortSignal },
      ) => {
        if (reconnect?.afterConnId) {
          reconnectSignal = reconnect.signal;
          waiting.entered.resolve();
          return await new Promise<never>(() => {});
        }
        return createNodeWorkerBundleTestNode({ nodeId });
      },
      invoke: vi.fn<NodeWorkerSupervisorTransport["invoke"]>(async ({ node, params }) => {
        lostNodeId ??= node.nodeId;
        if (node.nodeId === lostNodeId) {
          return { ok: false, error: { code: "DISCONNECTED", message: "node disconnected" } };
        }
        return { ok: true, payload: (params as NodeWorkerBundleInstallInput).build };
      }),
    };
    const service = effects.service({ ensureNodeWorkerBundle: ensure });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const running = service.setHumanPresence(false);
    f.operations.add(running);
    try {
      await awaitGateBeforeSettlement(waiting.entered.promise, running, "Node never disconnected");
      const original = f.reserves()[0]!;
      expect(original.state).toBe("provisioning");
      const startedAt = performance.now();
      const elapsedMs = status === "active" || status === "unavailable" ? 45_000 : 0;
      await vi.advanceTimersByTimeAsync(elapsedMs);
      await running;
      expect(performance.now() - startedAt).toBe(elapsedMs);
      expect(reconnectSignal?.aborted).toBe(true);
      expect(f.store.get(original.environmentId)).toMatchObject({
        state: "failed",
        lastError: expect.stringContaining("Node provisioning could not resume after DISCONNECTED"),
      });
      expect(effects.destroy).toHaveBeenCalledOnce();
      expect(f.provider.inspect).toHaveBeenCalledOnce();
      expect(f.store.get(original.environmentId)?.lastError).toContain(
        elapsedMs ? "reconnect window expired" : "Worker provider no longer recognizes the lease",
      );
      await service.setHumanPresence(false);
      expect(f.reserves().filter((record) => record.state === "ready")).toHaveLength(1);
      expect(effects.allocate).toHaveBeenCalledTimes(2);
    } finally {
      transfer.closeAll();
      vi.useRealTimers();
    }
  },
);

it.each(["disabled", "load-error", "disposed"] as const)(
  "cleans up finite and pending reserves under %s integration policy, then recovers",
  async (failure) => {
    const policy = installStandingPolicy(f.config);
    f.developmentProfile.readyWorkers = 3;
    const effects = lifecycle();
    const service = effects.service();
    const intent = await service.prepareProjectIntent("development", {
      imageReserve: true,
      executionMode: "worker-turn",
    });
    const expiresAtMs = f.nowMs + 500;
    for (let i = 0; i < 3; i++) {
      await f.store.createIntent({
        environmentId: "finite-" + i,
        provisionOperationId: "finite-op-" + i,
        providerId: intent.providerId,
        profileId: "development",
        profileSnapshot: intent.profileSnapshot,
        preparation: {
          purpose: "reserve",
          key: intent.profileSnapshot.runtimePreparation!.key,
          demandAtMs: f.nowMs,
          expiresAtMs,
        },
      });
    }
    await service.setHumanPresence(false);
    expect(effects.allocate).toHaveBeenCalledTimes(3);
    expect(f.reserves().every((record) => record.state === "ready")).toBe(true);
    expect(effects.allocate.mock.calls.every(([, options]) => options.project === undefined)).toBe(
      true,
    );
    const attached = await f.attach(f.store.get("finite-0")!);
    const pending = f.store.get("finite-1")!;
    await f.store.requestPreparedDestroy({
      environmentId: pending.environmentId,
      ownerEpoch: pending.ownerEpoch,
      preparationKey: pending.preparation!.key,
      reason: "invalidated",
      assertCurrent: () => {},
    });
    if (failure === "disposed") {
      await policy.instance.dispose();
    } else if (failure === "disabled") {
      policy.record.enabled = false;
    } else {
      policy.record.status = "error";
    }
    f.developmentProfile.readyWorkers = 0;
    f.nowMs = expiresAtMs + 1;
    effects.warn.mockClear();
    await expect(service.setHumanPresence(false)).resolves.toBeUndefined();
    expect(effects.warn).toHaveBeenCalledWith(
      expect.stringContaining("Prepared worker maintenance will retry:"),
    );
    expect(f.store.get("finite-1")?.state).toBe("destroyed");
    expect(f.store.get("finite-2")?.state).toBe("destroyed");
    expect(effects.destroy).toHaveBeenCalledTimes(2);
    expect(f.store.get(attached.environmentId)?.state).toBe("attached");
    expect(f.store.get("finite-2")?.preparation?.expiresAtMs).toBe(expiresAtMs);
    expect(effects.allocate).toHaveBeenCalledTimes(3);
    expect(policy.credentials).not.toHaveBeenCalled();
    const recovered = installStandingPolicy(f.config);
    f.developmentProfile.readyWorkers = 1;
    await service.setHumanPresence(false);
    expect(effects.allocate).toHaveBeenCalledTimes(4);
    expect(f.reserves().filter((record) => record.state === "ready")).toHaveLength(1);
    expect(recovered.credentials).not.toHaveBeenCalled();
  },
);

it.each([
  { change: "integration-disabled", recovered: false },
  { change: "integration-replaced", recovered: false },
  { change: "profile-changed", recovered: false },
  { change: "profile-removed", recovered: false },
  { change: "target-disabled", recovered: false },
  { change: "integration-replaced", recovered: true },
  { change: "target-disabled", recovered: true },
  { change: "profile-changed", recovered: true },
  { change: "profile-removed", recovered: true },
])(
  "rejects $change before allocation I/O (recovered=$recovered)",
  async ({ change, recovered }) => {
    const policy = installStandingPolicy(f.config);
    const gate = f.gate();
    const effects = lifecycle(async () => {
      gate.entered.resolve();
      await gate.release.promise;
    });
    let service = effects.service();
    if (recovered) {
      const intent = await service.prepareProjectIntent("development", {
        imageReserve: true,
        executionMode: "worker-turn",
      });
      await f.store.createIntent({
        environmentId: "recovered-request",
        provisionOperationId: "recovered-operation",
        providerId: intent.providerId,
        profileId: "development",
        profileSnapshot: intent.profileSnapshot,
        preparation: {
          purpose: "reserve",
          key: intent.profileSnapshot.runtimePreparation!.key,
          demandAtMs: f.nowMs,
          expiresAtMs: f.nowMs + 500,
        },
      });
      await service.stop();
      await f.reopenStore();
      service = effects.service();
    }
    const running = service.setHumanPresence(false);
    f.operations.add(running);
    await awaitGateBeforeSettlement(
      gate.entered.promise,
      running,
      "Standing policy never reached provider preparation",
    );
    if (change === "integration-disabled") {
      policy.record.enabled = false;
    } else if (change === "integration-replaced") {
      installStandingPolicy(f.config);
    } else if (change === "profile-removed") {
      delete f.config.cloudWorkers!.profiles!.development;
    } else if (change === "target-disabled") {
      f.developmentProfile.readyWorkers = 0;
    } else {
      f.developmentProfile.settings = { region: "changed" };
    }
    gate.release.resolve();
    await running;
    expect(effects.allocate).not.toHaveBeenCalled();
    expect(f.reserves().some((record) => record.state === "ready")).toBe(false);
    expect(policy.credentials).not.toHaveBeenCalled();
  },
);

it("keeps stable v1 project rows, active ownership, settings, and finite deadlines on reopen", async () => {
  const expiresAtMs = f.nowMs + 10;
  const legacyProfile = {
    settings: {},
    executionMode: "worker-turn",
    project: {
      key: "a".repeat(64),
      root: path.join(f.root, "stable-project"),
      baseCommit: "d".repeat(40),
      preparation: {
        key: "b".repeat(64),
        cacheKey: "9".repeat(64),
        contractVersion: 1,
        target: { machineClass: "standard", platform: "linux", arch: "x64" },
        artifacts: {
          nodeBootstrapSha256: "e".repeat(64),
          enabledPluginIds: [],
          workerBundleHash: "c".repeat(64),
          workerArchiveSha256: "f".repeat(64),
          openclawVersion: "2026.8.1",
          protocolFeatures: [],
        },
      },
    },
  } satisfies WorkerProviderPreparedIntent["profileSnapshot"];
  const createLegacy = (environmentId: string, reserve: boolean) =>
    f.store.createIntent({
      environmentId,
      providerId: f.provider.id,
      profileId: "development",
      provisionOperationId: "operation:" + environmentId,
      profileSnapshot: legacyProfile,
      ...(reserve
        ? {
            preparation: {
              purpose: "reserve",
              key: legacyProfile.project.preparation.key,
              demandAtMs: f.nowMs,
              expiresAtMs,
            },
          }
        : {}),
    });
  const spare = await f.ready(await createLegacy("stable-finite", true));
  const attached = await f.attach(await f.ready(await createLegacy("stable-active", false)));
  const legacyIntent = { providerId: f.provider.id, profileSnapshot: legacyProfile };
  const settings = structuredClone(f.config);
  await f.reopenStore();
  expect(f.store.get(spare.environmentId)).toEqual(spare);
  expect(f.store.get(attached.environmentId)).toEqual(attached);
  const effects = lifecycle();
  const service = effects.service();
  expect(service.getPreparedCandidates(legacyIntent).map((record) => record.environmentId)).toEqual(
    [spare.environmentId],
  );
  f.nowMs = expiresAtMs + 1;
  expect(service.getPreparedCandidates(legacyIntent)).toEqual([]);
  await service.setHumanPresence(false);
  expect(f.store.get(spare.environmentId)).toMatchObject({
    state: "destroyed",
    profileSnapshot: spare.profileSnapshot,
    preparation: { expiresAtMs },
  });
  expect(f.store.get(attached.environmentId)).toEqual(attached);
  expect(f.config).toEqual(settings);
  expect(effects.allocate).not.toHaveBeenCalled();
  expect(effects.destroy).toHaveBeenCalledOnce();
});

it("preserves standing IDs during restart reconstruction while expiry and requested cleanup run", async () => {
  installStandingPolicy(f.config);
  f.developmentProfile.readyWorkers = 2;
  const preparation = f.gate();
  const cleanup = f.gate();
  let restarting = false;
  const effects = lifecycle(undefined, async () => {
    if (restarting) {
      preparation.entered.resolve();
      await preparation.release.promise;
    }
  });
  let service = effects.service();
  await service.setHumanPresence(false);
  const originalIds = f
    .reserves()
    .map((record) => record.environmentId)
    .toSorted();
  expect(originalIds).toHaveLength(2);
  const intent = await service.prepareProjectIntent("development", {
    imageReserve: true,
    executionMode: "worker-turn",
  });
  for (const [environmentId, expiresAtMs] of [
    ["expired", f.nowMs + 1],
    ["cancelled", f.nowMs + 10_000],
  ] as const) {
    await f.ready(
      await f.store.createIntent({
        environmentId,
        provisionOperationId: "operation:" + environmentId,
        providerId: intent.providerId,
        profileId: "development",
        profileSnapshot: intent.profileSnapshot,
        preparation: {
          purpose: "reserve",
          key: intent.profileSnapshot.runtimePreparation!.key,
          demandAtMs: f.nowMs,
          expiresAtMs,
        },
      }),
    );
  }
  const cancelled = f.store.get("cancelled")!;
  await f.store.requestPreparedDestroy({
    environmentId: cancelled.environmentId,
    ownerEpoch: cancelled.ownerEpoch,
    preparationKey: cancelled.preparation!.key,
    reason: "invalidated",
    assertCurrent: () => {},
  });
  effects.destroy.mockImplementation(async (lease) => {
    if (lease.leaseId === "lease:expired") {
      cleanup.entered.resolve();
    }
  });
  await service.stop();
  await f.reopenStore();
  f.nowMs += 2;
  restarting = true;
  service = effects.service();
  const running = service.setHumanPresence(false);
  f.operations.add(running);
  await awaitGateBeforeSettlement(
    preparation.entered.promise,
    running,
    "No reconstruction preparation",
  );
  await awaitGateBeforeSettlement(
    cleanup.entered.promise,
    running,
    "Expiry must not wait for reconstruction",
  );
  preparation.release.resolve();
  await running;
  expect(
    f
      .reserves()
      .filter((record) => record.state === "ready")
      .map((record) => record.environmentId)
      .toSorted(),
  ).toEqual(originalIds);
  expect(effects.allocate).toHaveBeenCalledTimes(2);
  expect(effects.destroy.mock.calls.map(([lease]) => lease.leaseId).toSorted()).toEqual([
    "lease:cancelled",
    "lease:expired",
  ]);
});

it.each(["load-error", "disabled", "intent-validation"] as const)(
  "retains ready standing reserves through %s and recovery while independent cleanup runs",
  async (failure) => {
    const policy = installStandingPolicy(f.config);
    f.developmentProfile.readyWorkers = 2;
    const effects = lifecycle();
    const service = effects.service();
    await service.setHumanPresence(false);
    const original = f.reserves().filter((record) => record.state === "ready");
    expect(original).toHaveLength(2);
    const source = original[0]!;
    for (const [environmentId, expiresAtMs] of [
      ["expired", f.nowMs + 1],
      ["cancelled", f.nowMs + 10_000],
    ] as const) {
      await f.ready(
        await f.store.createIntent({
          environmentId,
          provisionOperationId: "operation:" + environmentId,
          providerId: source.providerId,
          profileId: source.profileId,
          profileSnapshot: source.profileSnapshot,
          preparation: {
            purpose: "reserve",
            key: source.preparation!.key,
            demandAtMs: f.nowMs,
            expiresAtMs,
          },
        }),
      );
    }
    const cancelled = f.store.get("cancelled")!;
    await f.store.requestPreparedDestroy({
      environmentId: cancelled.environmentId,
      ownerEpoch: cancelled.ownerEpoch,
      preparationKey: cancelled.preparation!.key,
      reason: "invalidated",
      assertCurrent: () => {},
    });
    const resolveTarget = f.provider.resolvePreparationTarget;
    if (failure === "intent-validation") {
      f.provider.resolvePreparationTarget = () => {
        throw new Error("target resolution unavailable");
      };
    } else if (failure === "disabled") {
      policy.record.enabled = false;
    } else {
      policy.record.status = "error";
    }
    f.nowMs += 2;
    effects.warn.mockClear();
    await expect(service.setHumanPresence(false)).resolves.toBeUndefined();
    expect(effects.warn).toHaveBeenCalledWith(
      expect.stringContaining("Prepared worker maintenance will retry:"),
    );
    for (const record of original) {
      expect(f.store.get(record.environmentId)).toMatchObject({
        state: "ready",
        destroyRequestedAtMs: null,
        preparation: { expiresAtMs: record.preparation!.expiresAtMs },
      });
    }
    expect(effects.allocate).toHaveBeenCalledTimes(2);
    expect(effects.destroy.mock.calls.map(([lease]) => lease.leaseId).toSorted()).toEqual([
      "lease:cancelled",
      "lease:expired",
    ]);

    policy.record.enabled = true;
    policy.record.status = "loaded";
    f.provider.resolvePreparationTarget = resolveTarget;
    await service.setHumanPresence(false);
    expect(
      f
        .reserves()
        .filter((record) => record.state === "ready")
        .map((record) => record.environmentId)
        .toSorted(),
    ).toEqual(original.map((record) => record.environmentId).toSorted());
    expect(effects.allocate).toHaveBeenCalledTimes(2);

    f.developmentProfile.settings = { region: "changed" };
    await service.setHumanPresence(false);
    for (const record of original) {
      expect(f.store.get(record.environmentId)?.state).toBe("destroyed");
    }
    expect(effects.destroy).toHaveBeenCalledTimes(4);
  },
);
