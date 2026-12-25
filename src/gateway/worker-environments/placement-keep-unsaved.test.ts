import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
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
import { journalOwner, placementClaim } from "./placement-suite.test-support.js";
import { createWorkerSessionPlacementGate } from "./placement-worker-gate.js";
import * as support from "./service.test-support.js";
import { WorkerTunnelOwnerDisconnectedError } from "./tunnel-contract.js";
import type { WorkerTunnelManager } from "./tunnel.js";
import { workspaceJournal } from "./workspace-manifest-fixtures.test-support.js";
import type { WorkerWorkspaceReconciliationJournal as SavedJournal } from "./workspace-manifest.js";
import { applyWorkspace, gitInit, manifestFor } from "./workspace-recovery.test-support.js";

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
  environments.keepUnsavedWorkspace = service.keepUnsavedWorkspace;
  vi.mocked(environments.startTunnel).mockImplementation(async ({ ownerEpoch }) => {
    if (options.offline) {
      throw new WorkerTunnelOwnerDisconnectedError();
    }
    return harness.tunnelHandle(ownerEpoch);
  });
  return { placements, harness, service, active, attached, stop, warn, environmentId };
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
    const { harness, placements, service, stop, warn, environmentId, active } = device;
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
        unsaved: { directory: active.remoteWorkspaceDir, chat: "stopped" },
      }),
    );
    expect(support.testState.store.getCredential(environmentId)).toBeUndefined();
    expect(stop).toHaveBeenCalled();
    expectFilesKept(device);

    support.testState.nowMs += 6 * DAY_MS;
    await service.reconcileEnvironment(environmentId);
    expectFilesKept(device);
    expect(warn).toHaveBeenCalledTimes(offline ? 1 : 0);

    support.testState.nowMs += DAY_MS;
    stop.mockResolvedValue(undefined);
    await service.reconcileEnvironment(environmentId);
    expect(service.get(environmentId)?.state).toBe("destroyed");
  },
);

it.each(["before Stop", "during Stop"])(
  "refuses Stop while an unfinished Gateway save cannot be undone, then stops (%s)",
  async (phase) => {
    const device = await pairedDevice();
    const { harness, placements, active, environmentId } = device;
    const { root } = support.testState;
    const staged = path.join(root, ".git", "staged");
    await fs.mkdir(staged);
    await fs.writeFile(path.join(root, "a.txt"), "old a");
    await fs.writeFile(path.join(root, "b.txt"), "old b");
    await fs.writeFile(path.join(staged, "a.txt"), "new a");
    await fs.writeFile(path.join(staged, "b.txt"), "new b");
    const files = async () => [
      await fs.readFile(path.join(root, "a.txt"), "utf8"),
      await fs.readFile(path.join(root, "b.txt"), "utf8"),
    ];
    const entriesOnly = (manifest: Awaited<ReturnType<typeof manifestFor>>) => ({
      version: manifest.version,
      baseCommit: manifest.baseCommit,
      entries: manifest.entries.filter(({ path: name }) => /^[ab]\.txt$/u.test(name)),
    });
    const base = entriesOnly(await manifestFor(root));
    const current = entriesOnly(await manifestFor(staged));
    const interruptSave = async (begin: (journal: SavedJournal) => Promise<unknown>) => {
      const interrupted = new Error("save interrupted");
      await expect(
        applyWorkspace({
          root,
          stagingRoot: staged,
          base,
          current,
          begin: async (journal) => {
            await begin({ ...journal, baseManifestRef: active.workspaceBaseManifestRef });
            throw interrupted;
          },
        }),
      ).rejects.toBe(interrupted);
      await fs.writeFile(path.join(root, "a.txt"), "new a");
      await fs.writeFile(path.join(root, "b.txt"), "cut off");
    };
    if (phase === "before Stop") {
      await interruptSave((journal) =>
        placements.beginWorkspaceReconciliation(journalOwner(active), journal),
      );
    } else {
      const tunnel = harness.tunnelHandle(active.activeOwnerEpoch);
      vi.mocked(tunnel.reconcileWorkspace).mockImplementationOnce(async ({ source }) => {
        assert(source.kind === "local");
        await interruptSave(async (journal) => source.journal.begin?.(journal));
        throw new Error("Cloud reconciliation failed and rollback needs recovery");
      });
      vi.mocked(harness.environments.startTunnel).mockResolvedValue(tunnel);
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(harness.service.reclaim(REQUEST)).rejects.toThrow(
        "couldn’t undo an unfinished save on the Gateway",
      );
    }
    expect(placements.get(REQUEST.sessionId)).toMatchObject({
      state: phase === "before Stop" ? "active" : "draining",
      turnClaim: null,
    });
    expect(await placements.listWorkspaceReconciliationOwners()).toHaveLength(1);
    expect(harness.environments.destroy).not.toHaveBeenCalled();
    expect(device.service.get(environmentId)?.state).toBe("attached");

    await fs.rm(path.join(root, "b.txt"));
    await expect(harness.service.reclaim(REQUEST)).resolves.toMatchObject({ state: "reclaimed" });

    expect(await files()).toEqual(["old a", "old b"]);
    expect(await placements.listWorkspaceReconciliationOwners()).toEqual([]);
    expectFilesKept(device);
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

it("keeps retrying an interrupted stop until another Stop frees the chat", async () => {
  const device = await pairedDevice();
  const { harness, placements, active, environmentId } = device;
  await placements.startDrain({
    sessionId: active.sessionId,
    environmentId,
    ownerEpoch: active.activeOwnerEpoch,
    expectedGeneration: active.generation,
  });
  await harness.service.reconcileActive(environmentId);
  await harness.service.reconcileActive(environmentId);
  await harness.service.reconcileActive(environmentId);

  expect(harness.log.filter((entry) => entry === "workspace:reconcile")).toHaveLength(2);
  expect(placements.get(active.sessionId)?.state).toBe("draining");
  expect(await placements.listPendingWorkspaceResultsAsync()).toHaveLength(1);

  await expect(harness.service.reclaim(REQUEST)).resolves.toMatchObject({ state: "reclaimed" });

  expect(await placements.listPendingWorkspaceResultsAsync()).toEqual([]);
  expectFilesKept(device);
});

it("does not start the deletion period when an idle chat cannot be saved", async () => {
  const device = await pairedDevice();
  const { harness, placements, service, active, environmentId } = device;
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
  expect(placements.get(active.sessionId)?.state).toBe("draining");
  support.testState.nowMs += 8 * DAY_MS;
  await service.reconcileEnvironment(environmentId);
  expect(service.get(environmentId)).toMatchObject({
    state: "attached",
    destroyRequestedAtMs: null,
  });

  await expect(harness.service.reclaim(REQUEST)).resolves.toMatchObject({ state: "reclaimed" });
  expectFilesKept(device);
});
