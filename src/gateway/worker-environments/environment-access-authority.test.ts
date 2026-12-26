import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { STALE_WORKER_BUILD_REASON } from "./admission.js";
import type { WorkerEnvironmentNodeTunnel } from "./environment-access.js";
import { createStoppedTunnelManager } from "./environment-access.test-support.js";
import * as support from "./service.test-support.js";

support.setupWorkerEnvironmentServiceSuite();
afterEach(() => vi.restoreAllMocks());

it("rechecks queued desktop launch authority and lets started launches finish", async () => {
  const record = await support.seedReadyDesktop("worker-desktop-authority");
  const inspecting = createDeferred();
  const releaseInspection = createDeferred();
  const launching = createDeferred();
  const releaseLaunch = createDeferred();
  let holdLaunch = false;
  const launchApp = vi.fn(async () => {
    launching.resolve();
    if (holdLaunch) {
      await releaseLaunch.promise;
    }
  });
  const provider = support.createProvider({
    inspect: async () => {
      inspecting.resolve();
      await releaseInspection.promise;
      return { status: "active" };
    },
  });
  const service = support.createService(provider, {
    tunnelManager: createStoppedTunnelManager({ launchApp }),
  });
  const reconciliation = service.reconcileOnce();
  const controller = new AbortController();
  const authorize = () => controller.signal.throwIfAborted();
  const request = { environmentId: record.environmentId, app: "browser" as const };
  const revoked = new Error("Desktop requester removed");
  try {
    await inspecting.promise;
    const queued = service.launchDesktopApp(request, authorize);
    const rejected = expect(queued).rejects.toBe(revoked);
    controller.abort(revoked);
    expect(launchApp).not.toHaveBeenCalled();
    releaseInspection.resolve();
    await reconciliation;
    await rejected;
    expect(launchApp).not.toHaveBeenCalled();

    holdLaunch = true;
    const startedController = new AbortController();
    const started = service.launchDesktopApp(request, () =>
      startedController.signal.throwIfAborted(),
    );
    await launching.promise;
    startedController.abort(revoked);
    releaseLaunch.resolve();
    await expect(started).resolves.toEqual({ app: "browser", status: "ready" });
    expect(launchApp).toHaveBeenCalledOnce();
  } finally {
    releaseInspection.resolve();
    releaseLaunch.resolve();
    await reconciliation;
  }
});

it.each([
  ["ssh", "dispatch"],
  ["worker-turn", "current"],
  ["remote-exec", "current"],
  ["remote-exec", "credential"],
] as const)("checks %s startup authority: %s", async (executionMode, boundary) => {
  const tunnelManager = createStoppedTunnelManager();
  const nodeTunnelManager = {
    status: () => "stopped" as const,
    observeProcesses: vi.fn(async () => {
      throw new Error("Process observation is not configured in this fixture");
    }),
    start: vi.fn(async (request: Parameters<WorkerEnvironmentNodeTunnel["start"]>[0]) => ({
      environmentId: request.environmentId,
      ownerEpoch: request.ownerEpoch,
      runWorkspaceCommand: vi.fn(),
      quiesceWorkspace: vi.fn(),
      syncWorkspace: vi.fn(),
      reconcileWorkspace: vi.fn(),
      stop: vi.fn(async () => {}),
    })),
    stop: vi.fn(async () => {}),
    stopAll: vi.fn(async () => {}),
    beginClose: vi.fn(),
  };
  const node = executionMode !== "ssh";
  const provider = support.createProvider();
  if (node) {
    support.testState.config.cloudWorkers!.profiles!.development!.provider = "crabbox";
    provider.id = "crabbox";
    provider.supportedExecutionModes = ["worker-turn", "remote-exec"];
    provider.provision = async () => ({ leaseId: "cloud-lease", node: { deviceId: "device-1" } });
  }
  const workerService = support.createService(provider, {
    tunnelManager,
    nodeTunnelManager,
    ensureNodeWorkerBundle: async () => structuredClone(support.BOOTSTRAP_RECEIPT),
  });
  const environment =
    executionMode === "ssh"
      ? await support.seedReady("worker-revoked-tunnel", undefined, true)
      : await workerService.createWithRequest({
          profileId: "development",
          idempotencyKey: "cloud-node-tunnel-gate",
          executionMode,
        });
  const credential = node
    ? await workerService.attachSession({
        environmentId: environment.environmentId,
        ownerEpoch: environment.ownerEpoch,
        sessionId: "session-device",
      })
    : support.testState.store.getCredential(environment.environmentId);
  if (!credential) {
    throw new Error("missing startup credential fixture");
  }
  const target = { environmentId: environment.environmentId, ownerEpoch: credential.ownerEpoch };
  const start = (overrides: Partial<Parameters<typeof workerService.startTunnel>[0]> = {}) =>
    workerService.startTunnel({ ...target, ...overrides });
  const revoke = () => support.testState.store.revokeEnvironmentCredential(target.environmentId);
  const controller = new AbortController();
  const authorize = () => controller.signal.throwIfAborted();
  const closed = new Error("startup invocation closed");
  const prepareInstallation = vi.mocked(support.testState.prepareInstallation);
  const prepareCallsBeforeTunnel = prepareInstallation.mock.calls.length;

  if (boundary !== "current") {
    const preparing = createDeferred();
    const release = createDeferred<typeof support.BUNDLE_ARTIFACT>();
    prepareInstallation.mockImplementationOnce(async () => {
      preparing.resolve();
      return await release.promise;
    });
    const rejected = expect(start({ authorize })).rejects.toThrow(
      boundary === "dispatch" ? closed.message : "owner credential is not current",
    );
    await preparing.promise;
    if (boundary === "dispatch") {
      controller.abort(closed);
    } else {
      await revoke();
    }
    release.resolve(support.BUNDLE_ARTIFACT);
    await rejected;
    expect(tunnelManager.start).not.toHaveBeenCalled();
    expect(nodeTunnelManager.start).not.toHaveBeenCalled();
    return;
  }

  support.testState.nowMs = credential.expiresAtMs + 1;
  await expect(start({ authorize })).resolves.toMatchObject({
    environmentId: target.environmentId,
  });
  expect(tunnelManager.start).not.toHaveBeenCalled();
  expect(prepareInstallation).toHaveBeenCalledTimes(prepareCallsBeforeTunnel + 1);
  expect(nodeTunnelManager.start).toHaveBeenCalledWith(
    expect.objectContaining({
      executionMode,
      deviceId: "device-1",
      sessionId: "session-device",
      expectedBuild: expect.objectContaining({ bundleHash: support.BUNDLE_HASH }),
      authorize,
    }),
  );
  controller.abort(closed);
  expect(() => nodeTunnelManager.start.mock.calls[0]![0].authorize?.()).toThrow(closed.message);
  await expect(start({ ownerEpoch: credential.ownerEpoch - 1 })).rejects.toThrow(
    "owner credential is not current",
  );
  await revoke();
  await expect(start()).rejects.toThrow("owner credential is not current");
  expect(nodeTunnelManager.start).toHaveBeenCalledOnce();
});

it.each([
  ["paired device", "device"],
  ["cloud node", "crabbox"],
] as const)("checks a %s against its recorded build after a Gateway update", async (_name, id) => {
  const pairedDevice = id === "device";
  support.testState.config.cloudWorkers!.profiles!.development!.provider = id;
  const ensureNodeWorkerBundle = vi.fn(async () => structuredClone(support.BOOTSTRAP_RECEIPT));
  const observeProcesses = vi.fn(async () => {
    throw new Error("Process observation is not configured in this fixture");
  });
  const start = vi.fn(async (request: Parameters<WorkerEnvironmentNodeTunnel["start"]>[0]) => ({
    environmentId: request.environmentId,
    ownerEpoch: request.ownerEpoch,
    runWorkspaceCommand: vi.fn(),
    quiesceWorkspace: vi.fn(),
    syncWorkspace: vi.fn(),
    reconcileWorkspace: vi.fn(),
    stop: vi.fn(async () => {}),
  }));
  const service = support.createService(
    support.createProvider({
      id,
      provision: async () => ({ leaseId: "node-lease", node: { deviceId: "device-1" } }),
    }),
    {
      ensureNodeWorkerBundle,
      nodeTunnelManager: {
        status: () => "stopped",
        observeProcesses,
        start,
        stop: vi.fn(async () => {}),
        stopAll: vi.fn(async () => {}),
        beginClose: vi.fn(),
      },
    },
  );
  const environment = await service.createWithRequest({
    profileId: "development",
    idempotencyKey: `recorded-build-${id}`,
    executionMode: "remote-exec",
  });
  expect(ensureNodeWorkerBundle).toHaveBeenCalledTimes(pairedDevice ? 0 : 1);
  expect(support.testState.store.get(environment.environmentId)?.bootstrapReceipt).toMatchObject({
    bundleHash: support.BUNDLE_HASH,
    installKind: "bundle",
  });

  vi.mocked(support.testState.prepareInstallation).mockResolvedValue({
    ...support.BUNDLE_ARTIFACT,
    bundleHash: "c".repeat(64),
  });
  const attaching = service.attachSession({
    environmentId: environment.environmentId,
    ownerEpoch: environment.ownerEpoch,
    sessionId: "session-device",
  });
  if (!pairedDevice) {
    await expect(attaching).rejects.toThrow(STALE_WORKER_BUILD_REASON);
    await expect(
      service.observeProcesses(
        {
          environmentId: environment.environmentId,
          ownerEpoch: environment.ownerEpoch,
          sessionId: "session-device",
          placementGeneration: 1,
          operation: { action: "stop-requester", requester: { profileId: "member" } },
        },
        () => {},
      ),
    ).rejects.toThrow("update or restart the session worker, then retry");
    expect(observeProcesses).not.toHaveBeenCalled();
    return;
  }
  const { ownerEpoch } = await attaching;
  await service.startTunnel({ environmentId: environment.environmentId, ownerEpoch });
  expect(start).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      expectedBuild: expect.objectContaining({ bundleHash: support.BUNDLE_HASH }),
    }),
  );
  expect(ensureNodeWorkerBundle).not.toHaveBeenCalled();
});
