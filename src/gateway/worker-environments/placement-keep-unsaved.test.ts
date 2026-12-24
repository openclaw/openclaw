import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import {
  createDispatchEnvironmentFixtures,
  REQUEST,
  seedActivePlacement,
} from "./placement-dispatch-test-fixtures.js";
import { createHarness } from "./placement-dispatch-test-harness.js";
import { createWorkerSessionPlacementStore } from "./placement-store.js";
import { journalOwner, placementClaim } from "./placement-suite.test-support.js";
import { createWorkerSessionPlacementGate } from "./placement-worker-gate.js";
import * as support from "./service.test-support.js";
import { WorkerTunnelOwnerDisconnectedError } from "./tunnel-contract.js";
import type { WorkerTunnelManager } from "./tunnel.js";
import { workspaceJournal } from "./workspace-manifest-fixtures.test-support.js";
import { gitInit } from "./workspace-recovery.test-support.js";

const DAY_MS = 24 * 60 * 60 * 1_000;

support.setupWorkerEnvironmentServiceSuite();

async function pairedDevice(
  options: { offline?: boolean; executionMode?: "remote-exec" | "worker-turn" } = {},
) {
  const { stateDb: database, store, root } = support.testState;
  const executionMode = options.executionMode ?? "remote-exec";
  await gitInit(root);
  const placements = createWorkerSessionPlacementStore({ database });
  const harness = await createHarness(database, placements, {
    workspacePath: root,
    reconcileFails: true,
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
    profileSnapshot: { settings: { deviceId: "node-1" }, executionMode },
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
    executionMode,
  });
  if (active.state !== "active") {
    throw new Error("Expected active placement");
  }
  const stop = vi.fn(async () => {
    if (options.offline) {
      throw new WorkerTunnelOwnerDisconnectedError();
    }
  });
  const service = support.createService(
    support.createProvider({
      id: "device",
      supportedExecutionModes: ["worker-turn", "remote-exec"],
    }),
    {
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
  environments.keepUnsavedWorkspace = service.keepUnsavedWorkspace;
  vi.mocked(environments.startTunnel).mockImplementation(async ({ ownerEpoch }) => {
    if (options.offline) {
      throw new WorkerTunnelOwnerDisconnectedError();
    }
    return harness.tunnelHandle(ownerEpoch);
  });
  return { placements, harness, service, active, attached, stop, environmentId };
}

function expectFilesKept({ service, attached, active, environmentId }: PairedDevice) {
  expect(service.get(environmentId)).toMatchObject({
    state: "attached",
    ownerEpoch: attached.ownerEpoch,
    attachedSessionIds: [REQUEST.sessionId],
    error: expect.stringContaining(active.remoteWorkspaceDir),
  });
}

type PairedDevice = Awaited<ReturnType<typeof pairedDevice>>;

it.each([{ offline: false }, { offline: true }])(
  "stops a chat whose device files cannot be saved and keeps them for a week (offline: $offline)",
  async ({ offline }) => {
    const device = await pairedDevice({ offline });
    const { harness, placements, service, stop, environmentId, active } = device;
    await placements.beginWorkspaceReconciliation(
      journalOwner(active),
      workspaceJournal(active.workspaceBaseManifestRef, `sha256:${"d".repeat(64)}`),
    );

    await expect(harness.service.reclaim(REQUEST)).resolves.toMatchObject({
      state: "reclaimed",
      turnClaim: null,
    });

    expect(await placements.listPendingWorkspaceResultsAsync()).toEqual([]);
    expect(await placements.listWorkspaceReconciliationOwners()).toEqual([]);
    expect(harness.reportWorkspaceResultRecoveryFailure).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        unsaved: { directory: active.remoteWorkspaceDir, stopped: true },
      }),
    );
    expect(support.testState.store.getCredential(environmentId)).toBeUndefined();
    expect(stop).toHaveBeenCalled();
    expectFilesKept(device);

    support.testState.nowMs += 6 * DAY_MS;
    await service.reconcileEnvironment(environmentId);
    expectFilesKept(device);

    support.testState.nowMs += DAY_MS;
    stop.mockResolvedValue(undefined);
    await service.reconcileEnvironment(environmentId);
    expect(service.get(environmentId)?.state).toBe("destroyed");
  },
);

it("finishes an interrupted stop after restart without deleting the kept files", async () => {
  const device = await pairedDevice();
  const { harness, placements, service, active, attached, environmentId } = device;
  await placements.startDrain({
    sessionId: active.sessionId,
    environmentId,
    ownerEpoch: active.activeOwnerEpoch,
    expectedGeneration: active.generation,
  });
  await expect(
    service.keepUnsavedWorkspace(
      environmentId,
      {
        sessionId: active.sessionId,
        ownerEpoch: attached.ownerEpoch,
        directory: active.remoteWorkspaceDir,
        authorize() {},
      },
      async () => {
        throw new Error("Gateway stopped");
      },
    ),
  ).rejects.toThrow("Gateway stopped");

  await harness.service.reconcile();

  expect(placements.get(active.sessionId)).toMatchObject({ state: "reclaimed" });
  expect(harness.environments.destroy).not.toHaveBeenCalled();
  expectFilesKept(device);
});

it.each([
  { executionMode: "remote-exec", restarted: true },
  { executionMode: "worker-turn", restarted: false },
] as const)(
  "stops a chat whose turn left a save the offline device cannot finish ($executionMode, restarted: $restarted)",
  async ({ executionMode, restarted }) => {
    const device = await pairedDevice({ offline: true, executionMode });
    const { harness, placements, active } = device;
    const claim = await placements.claimTurn(placementClaim(active, "unfinished-turn"));
    await placements.markWorkspaceResultPending(claim);
    await placements.handoffWorkspaceResultRecovery(claim);
    if (restarted) {
      await placements.clearLocalTurnClaimsAfterRestartAsync();
    }

    await expect(harness.service.reclaim(REQUEST)).resolves.toMatchObject({ state: "reclaimed" });

    expect(await placements.listPendingWorkspaceResultsAsync()).toEqual([]);
    expectFilesKept(device);
  },
);
