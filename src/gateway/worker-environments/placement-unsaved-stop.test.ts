import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import {
  createDispatchEnvironmentFixtures,
  REQUEST,
  seedActivePlacement,
} from "./placement-dispatch-test-fixtures.js";
import { createHarness } from "./placement-dispatch-test-harness.js";
import { createWorkerPlacementIdleSweep } from "./placement-idle-sweep.js";
import { createWorkerSessionPlacementStore } from "./placement-store.js";
import { placementClaim } from "./placement-suite.test-support.js";
import { createWorkerSessionPlacementGate } from "./placement-worker-gate.js";
import * as support from "./service.test-support.js";
import { WorkerTunnelOwnerDisconnectedError } from "./tunnel-contract.js";
import type { WorkerTunnelManager } from "./tunnel.js";
import { waitForPendingWorkerResult } from "./worker-turn-admission.js";
import { gitInit } from "./workspace-recovery.test-support.js";

support.setupWorkerEnvironmentServiceSuite();

async function pairedDevice(options: { offline?: boolean } = {}) {
  const { stateDb: database, store, root } = support.testState;
  await gitInit(root);
  const placements = createWorkerSessionPlacementStore({ database });
  const harness = await createHarness(database, placements, {
    workspacePath: root,
    reconcileFails: true,
    deviceRunnerAvailable: !options.offline,
  });
  const environmentId = harness.ready.environmentId;
  const receipt = expectDefined(
    createDispatchEnvironmentFixtures().attached.bootstrapReceipt,
    "bootstrap receipt",
  );
  await store.createIntent({
    environmentId,
    providerId: "device",
    profileId: "device:node-1",
    profileSnapshot: { settings: { deviceId: "node-1" }, executionMode: "remote-exec" },
    provisionOperationId: `provision:${environmentId}`,
  });
  await store.transition({ environmentId, from: "requested", to: "provisioning" });
  await store.transition({
    environmentId,
    from: "provisioning",
    to: "ready",
    patch: {
      ...support.readyPatch(environmentId, receipt),
      leaseId: "device:node-1",
      nodeDeviceId: "node-1",
      sharedHost: true,
      sshEndpoint: null,
    },
  });
  const attached = await store.transition({
    environmentId,
    from: "ready",
    to: "attached",
    patch: support.attachedPatch(environmentId, REQUEST.sessionId),
  });
  const active = await seedActivePlacement(placements, {
    environmentId,
    ownerEpoch: attached.ownerEpoch,
    executionMode: "remote-exec",
  });
  if (active.state !== "active") {
    throw new Error("Expected active placement");
  }
  const stop = vi.fn(async () => {
    if (options.offline) {
      throw new WorkerTunnelOwnerDisconnectedError();
    }
  });
  const warn = vi.fn();
  const service = support.createService(
    support.createProvider({
      id: "device",
      supportedExecutionModes: ["worker-turn", "remote-exec"],
      inspect: async () => ({ status: "active", sharedHost: true }),
    }),
    {
      logger: { warn },
      placementStore: createWorkerSessionPlacementGate(placements),
      tunnelManager: {
        status: () => "stopped",
        start: vi.fn(),
        stop,
        stopAll: vi.fn(async () => {}),
      } as unknown as WorkerTunnelManager,
    },
  );
  const { environments } = harness;
  vi.mocked(environments.get).mockImplementation(service.get);
  vi.mocked(environments.destroy).mockImplementation(service.destroy);
  environments.reclaim = service.reclaim;
  vi.mocked(environments.startTunnel).mockImplementation(async ({ ownerEpoch }) => {
    if (options.offline) {
      throw new WorkerTunnelOwnerDisconnectedError();
    }
    return harness.tunnelHandle(ownerEpoch);
  });
  return { placements, harness, service, active, environmentId };
}

function expectFilesDiscarded({ service, environmentId }: PairedDevice) {
  expect(service.get(environmentId)?.destroyRequestedAtMs).toEqual(expect.any(Number));
}

function expectFilesStay({ service, environmentId }: PairedDevice) {
  expect(service.get(environmentId)).toMatchObject({
    state: "attached",
    destroyRequestedAtMs: null,
  });
}

type PairedDevice = Awaited<ReturnType<typeof pairedDevice>>;

function confirmedStop(generation: number) {
  return { ...REQUEST, discardUnsaved: { expectedGeneration: generation } };
}

it("stops a chat whose device files cannot be saved and discards them", async () => {
  const device = await pairedDevice();
  const { harness, placements, active } = device;

  await expect(harness.service.reclaim(confirmedStop(active.generation))).resolves.toMatchObject({
    state: "reclaimed",
    turnClaim: null,
  });

  expect(await placements.listPendingWorkspaceResultsAsync()).toEqual([]);
  expect(harness.reportWorkspaceResultRecoveryFailure).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      unsaved: { directory: active.remoteWorkspaceDir, chat: "stopped" },
    }),
  );
  expectFilesDiscarded(device);
});

it("keeps the chat running with its files when a cleanup stops it without the person confirming", async () => {
  const device = await pairedDevice();
  const { harness, placements, active } = device;

  await expect(harness.service.reclaim(REQUEST)).rejects.toThrow();

  expect(placements.get(REQUEST.sessionId)).toMatchObject({ state: "active", turnClaim: null });
  expect(await placements.listPendingWorkspaceResultsAsync()).toEqual([]);
  expect(harness.reportWorkspaceResultRecoveryFailure).toHaveBeenCalledWith(
    expect.objectContaining({
      unsaved: { directory: active.remoteWorkspaceDir, chat: "running" },
    }),
  );
  expectFilesStay(device);
});

it("keeps the files of a placement that replaced the one the person confirmed", async () => {
  const device = await pairedDevice();
  const { harness, placements, active } = device;

  await expect(harness.service.reclaim(confirmedStop(active.generation - 1))).rejects.toThrow();

  expect(placements.get(REQUEST.sessionId)).toMatchObject({ state: "active", turnClaim: null });
  expect(harness.reportWorkspaceResultRecoveryFailure).toHaveBeenCalledWith(
    expect.objectContaining({
      unsaved: { directory: active.remoteWorkspaceDir, chat: "running" },
    }),
  );
  expectFilesStay(device);
});

it("keeps the device files when the device is offline during Stop", async () => {
  const device = await pairedDevice({ offline: true });

  await expect(
    device.harness.service.reclaim(confirmedStop(device.active.generation)),
  ).rejects.toThrow();

  expect(device.harness.reportWorkspaceResultRecoveryFailure).not.toHaveBeenCalledWith(
    expect.objectContaining({ unsaved: expect.anything() }),
  );
  expectFilesStay(device);
});

async function leaveSaveFromBeforeRestart({ placements, active }: PairedDevice) {
  const claim = await placements.claimTurn(placementClaim(active, "unfinished-turn"));
  await placements.markWorkspaceResultPending(claim);
  await placements.handoffWorkspaceResultRecovery(claim);
  await placements.clearLocalTurnClaimsAfterRestartAsync();
}

it("stops a chat whose save from before a restart cannot finish", async () => {
  const device = await pairedDevice();
  await leaveSaveFromBeforeRestart(device);

  await expect(
    device.harness.service.reclaim(confirmedStop(device.active.generation)),
  ).resolves.toMatchObject({
    state: "reclaimed",
  });

  expect(await device.placements.listPendingWorkspaceResultsAsync()).toEqual([]);
  expectFilesDiscarded(device);
});

it("lets the next message run when a save from before a restart cannot finish", async () => {
  const device = await pairedDevice();
  await leaveSaveFromBeforeRestart(device);

  await waitForPendingWorkerResult({
    placements: device.placements,
    environments: device.service,
    sessionId: REQUEST.sessionId,
  });

  expect(await device.placements.listPendingWorkspaceResultsAsync()).toEqual([]);
  expect(device.placements.get(REQUEST.sessionId)).toMatchObject({
    state: "active",
    turnClaim: null,
  });
  expectFilesStay(device);
});

it("keeps an idle chat that cannot be saved running with its files until someone stops it", async () => {
  const device = await pairedDevice();
  const { harness, placements, active } = device;
  const idleSweep = createWorkerPlacementIdleSweep({
    placements,
    environments: harness.environments,
    dispatch: harness.service,
    reportChanges: (operation) => operation(),
    getConfig: () => ({
      cloudWorkers: { profiles: { "device:node-1": { provider: "device", suspendAfter: "1m" } } },
    }),
    info: vi.fn(),
    warn: vi.fn(),
  });
  vi.spyOn(Date, "now").mockReturnValue(active.updatedAtMs + 60_000);

  await idleSweep.sweep();

  expect(harness.log).toContain("workspace:reconcile");
  expect(placements.get(active.sessionId)).toMatchObject({ state: "active", turnClaim: null });
  expectFilesStay(device);

  const resumed = placements.get(active.sessionId);
  await expect(harness.service.reclaim(confirmedStop(resumed!.generation))).resolves.toMatchObject({
    state: "reclaimed",
  });
  expectFilesDiscarded(device);
});
