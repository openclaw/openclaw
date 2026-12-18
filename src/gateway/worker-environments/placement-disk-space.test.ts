import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { withinTest } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { NodeWorkerWorkspaceRuntime } from "../../node-host/node-worker-workspace.js";
import type { SpawnResult } from "../../process/exec.js";
import { onSessionLifecycleEvent } from "../../sessions/session-lifecycle-events.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { createCommandResult } from "../../test-utils/npm-spec-install-test-helpers.js";
import { StaleWorkerBuildError } from "./admission.js";
import { createWorkerPlacementDiskSpaceMonitor } from "./placement-disk-space.js";
import { createDispatchEnvironmentFixtures } from "./placement-dispatch-test-fixtures.js";
import { createWorkerPlacementRunnerAvailabilityReader } from "./placement-projector.js";
import type { WorkerSessionPlacementRecord } from "./placement-store.js";
import { activePlacement as makeActivePlacement } from "./placement-suite.test-support.js";
import type { WorkerEnvironmentService } from "./service.js";
import type { WorkerTunnelRequest, WorkerWorkspaceCommand } from "./tunnel-contract.js";

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.restoreAllMocks());

function activePlacement(
  overrides: Partial<Extract<WorkerSessionPlacementRecord, { state: "active" }>> = {},
): Extract<WorkerSessionPlacementRecord, { state: "active" }> {
  return makeActivePlacement("session-disk", {
    environmentId: "environment-disk",
    generation: 3,
    activeOwnerEpoch: 7,
    remoteWorkspaceDir: "/workspace/session-disk",
    updatedAtMs: 20,
    ...overrides,
  });
}

function result(availableBytes: number, totalBytes: number): SpawnResult {
  return createCommandResult({
    stdout: JSON.stringify({
      availableBytes: String(availableBytes),
      totalBytes: String(totalBytes),
    }),
  });
}

function createHarness(
  runWorkspaceCommand: (command: WorkerWorkspaceCommand) => Promise<SpawnResult> = async () =>
    result(6 * GIB, 10 * GIB),
) {
  let placement: WorkerSessionPlacementRecord = activePlacement();
  const { attached } = createDispatchEnvironmentFixtures();
  const nodeEnvironment = {
    ...attached,
    environmentId: placement.environmentId,
    ownerEpoch: placement.activeOwnerEpoch,
    attachedSessionIds: [placement.sessionId],
    nodeDeviceId: "node-1",
    sshEndpoint: null,
    bootstrapReceipt: { ...attached.bootstrapReceipt, installKind: "bundle" as const },
  };
  const get = vi.fn<WorkerEnvironmentService["get"]>(() => nodeEnvironment);
  let runnerOnline: boolean | undefined = true;
  const hasCurrentRunner = (deviceId: string) =>
    deviceId === nodeEnvironment.nodeDeviceId ? runnerOnline : undefined;
  const runnerAvailability = createWorkerPlacementRunnerAvailabilityReader({
    environments: { get },
    hasCurrentDeviceRunner: (deviceId) => hasCurrentRunner(deviceId) === true,
  });
  let nowMs = 1_000;
  vi.spyOn(Date, "now").mockImplementation(() => nowMs);
  const runCommand = vi.fn(runWorkspaceCommand);
  const unexpected = async () => {
    throw new Error("unexpected workspace mutation during a disk probe");
  };
  const startTunnel = vi.fn(async ({ environmentId, ownerEpoch }: WorkerTunnelRequest) => ({
    environmentId,
    ownerEpoch,
    runWorkspaceCommand: runCommand,
    quiesceWorkspace: unexpected,
    syncWorkspace: unexpected,
    reconcileWorkspace: unexpected,
    stop: async () => {},
  }));
  const warn = vi.fn();
  const releaseInventory = vi.fn();
  const prepareMaintenancePlacements = vi.fn(async () => ({
    placements: [placement],
    assertCurrent() {},
    release: releaseInventory,
  }));
  const monitor = createWorkerPlacementDiskSpaceMonitor({
    placements: { prepareMaintenancePlacements },
    environments: { get, startTunnel },
    runnerAvailability,
    hasCurrentRunner,
    warn,
  });
  return {
    monitor,
    get,
    nodeEnvironment,
    sshEndpoint: attached.sshEndpoint,
    startTunnel,
    warn,
    prepareMaintenancePlacements,
    releaseInventory,
    runCommand,
    state: () => ({
      sample: monitor.read(placement),
      version: monitor.version(),
      starts: startTunnel.mock.calls.length,
      warnings: warn.mock.calls.length,
      releases: releaseInventory.mock.calls.length,
      inventories: prepareMaintenancePlacements.mock.calls.length,
    }),
    async sweep(ms = 0) {
      nowMs += ms;
      await monitor.sweep();
    },
    snapshot: () => monitor.read(placement),
    get placement() {
      return placement;
    },
    setRunnerOnline(online: boolean | undefined) {
      runnerOnline = online;
      runnerAvailability.markChanged();
    },
    setPlacement(next: WorkerSessionPlacementRecord) {
      placement = next;
      monitor.invalidate();
    },
  };
}

it("measures a container session's device folder with the host runtime even without Node on PATH", async () => {
  const home = tempDirs.make("placement-disk-");
  const folder = path.join(home, "project");
  fs.mkdirSync(folder);
  const runtime = new NodeWorkerWorkspaceRuntime({
    root: path.join(home, "state"),
    env: { HOME: home, PATH: home },
    containerIsolation: true,
  });
  const placement = activePlacement({ remoteWorkspaceDir: folder });
  const harness = createHarness(({ argv, timeoutMs, signal }) =>
    runtime.exec(
      {
        gatewayNamespace: "gateway",
        environmentId: placement.environmentId,
        sessionId: placement.sessionId,
        generation: placement.activeOwnerEpoch,
        deviceFolder: folder,
        argv: [...argv],
        timeoutMs,
        nativeProcessOwner: true,
      },
      signal,
    ),
  );
  harness.setPlacement(placement);
  await harness.sweep();
  expect(harness.warn).not.toHaveBeenCalled();
  const stats = fs.statfsSync(folder);
  expect(harness.snapshot()?.totalBytes).toBe(stats.blocks * stats.bsize);
});

it("cancels an optional probe without publishing a late sample", async ({ signal }) => {
  const controller = new AbortController();
  const stopped = new Error("disk probe stopped");
  const entered = createDeferredCore();
  const harness = createHarness(async (command) => {
    entered.resolve();
    await new Promise<void>((_resolve, reject) => {
      command.signal?.addEventListener("abort", () => reject(stopped), { once: true });
    });
    return result(6 * GIB, 10 * GIB);
  });
  const sweeping = harness.monitor.sweep(controller.signal);
  await withinTest(entered.promise, signal);
  controller.abort(stopped);
  await withinTest(sweeping, signal);
  expect(harness.state()).toMatchObject({ releases: 1, sample: undefined, warnings: 0 });
});

it.each(["active", "inactive", "revoked"] as const)(
  "releases the %s placement inventory before leaving the sweep",
  async (state) => {
    const harness = createHarness(async () => {
      expect(harness.releaseInventory).toHaveBeenCalledTimes(1);
      return result(6 * GIB, 10 * GIB);
    });
    if (state === "inactive") {
      harness.setPlacement({ ...activePlacement(), state: "draining" });
    } else if (state === "revoked") {
      harness.prepareMaintenancePlacements.mockResolvedValueOnce({
        get placements(): WorkerSessionPlacementRecord[] {
          throw new Error("placement authority revoked");
        },
        assertCurrent() {},
        release: harness.releaseInventory,
      });
    }

    if (state === "revoked") {
      await expect(harness.monitor.sweep()).rejects.toThrow("placement authority revoked");
    } else {
      await harness.monitor.sweep();
    }

    expect(harness.state()).toMatchObject({
      releases: 1,
      starts: state === "active" ? 1 : 0,
      warnings: 0,
    });
  },
);

it("reuses an idle sample for fifteen minutes and refreshes after placement activity", async () => {
  const harness = createHarness();

  await harness.monitor.sweep();
  expect(harness.monitor.nextSweepAtMs()).toBe(1_000 + 15 * 60_000);
  for (let minute = 0; minute < 14; minute += 1) {
    await harness.sweep(60_000);
  }
  expect(harness.runCommand).toHaveBeenCalledTimes(1);
  expect(harness.state()).toMatchObject({ inventories: 1 });

  for (const [index, step] of [
    { ms: 60_000 },
    { placement: activePlacement({ updatedAtMs: 30 }) },
    { placement: activePlacement({ generation: 4, activeOwnerEpoch: 8 }) },
    { ms: 24 * 60 * 60_000 },
  ].entries()) {
    if (step.placement) {
      harness.setPlacement(step.placement);
    }
    await harness.sweep(step.ms);
    expect(harness.runCommand).toHaveBeenCalledTimes(index + 2);
  }
});

it("samples an idle active placement and emits only projected status transitions", async () => {
  let availableBytes = 6 * GIB;
  const harness = createHarness(async () => result(availableBytes, 10 * GIB));
  const events: Array<{ reason: string; sessionKey: string }> = [];
  const unsubscribe = onSessionLifecycleEvent((event) => events.push(event));
  try {
    await harness.monitor.sweep();
    expect(harness.snapshot()).toEqual({
      status: "ok",
      availableBytes,
      totalBytes: 10 * GIB,
      observedAtMs: 1_000,
    });
    expect(harness.runCommand.mock.calls[0]?.[0].argv.at(-1)).toBe("/workspace/session-disk");
    expect(harness.runCommand.mock.calls[0]?.[0].argv[2]).toContain("bavail");
    expect(harness.startTunnel).toHaveBeenCalledWith({
      environmentId: "environment-disk",
      ownerEpoch: 7,
      authorize: expect.any(Function),
    });
    expect(harness.monitor.version()).toBe(1);
    expect(events).toEqual([]);

    for (const [bytes, ms, status, version, eventCount] of [
      [400 * MIB, 15 * 60_000, "warning", 2, 1],
      [300 * MIB, 15 * 60_000, "warning", 3, 1],
      [300 * MIB, 0, "warning", 3, 1],
      [6 * GIB, 15 * 60_000, "ok", 4, 2],
    ] as const) {
      availableBytes = bytes;
      await harness.sweep(ms);
      expect(harness.state()).toMatchObject({ sample: { status, availableBytes }, version });
      expect(events).toEqual(
        Array.from({ length: eventCount }, () => ({
          reason: "worker-disk-space",
          sessionKey: "agent:main:session-disk",
          agentId: "main",
        })),
      );
    }
  } finally {
    unsubscribe();
  }
});

it.each([
  { availableBytes: 99 * MIB, totalBytes: 10 * GIB, status: "critical" },
  { availableBytes: 512 * MIB, totalBytes: 25 * GIB, status: "critical" },
  { availableBytes: 100 * MIB, totalBytes: GIB, status: "warning" },
  { availableBytes: 4 * GIB, totalBytes: 80 * GIB, status: "warning" },
  { availableBytes: 500 * MIB, totalBytes: GIB, status: "ok" },
  { availableBytes: 6 * GIB, totalBytes: 100 * GIB, status: "ok" },
] as const)("classifies $status pressure at $availableBytes available", async (sample) => {
  const harness = createHarness(async () => result(sample.availableBytes, sample.totalBytes));

  await harness.monitor.sweep();

  expect(harness.monitor.read(harness.placement)?.status).toBe(sample.status);
});

it("advances the projection fence when an observation loses its active placement", async () => {
  const harness = createHarness();

  await harness.monitor.sweep();
  expect(harness.monitor.version()).toBe(1);

  harness.setPlacement({ ...activePlacement(), state: "draining" });
  await harness.monitor.sweep();
  expect(harness.monitor.nextSweepAtMs()).toBe(Infinity);

  expect(harness.state()).toMatchObject({ sample: undefined, version: 2 });

  await harness.monitor.sweep();
  expect(harness.monitor.version()).toBe(2);
});

it("probes and warns once per stale worker build binding", async () => {
  const harness = createHarness();
  harness.startTunnel.mockRejectedValue(new StaleWorkerBuildError());

  for (const binding of [1, 2]) {
    if (binding === 2) {
      harness.setPlacement(activePlacement({ generation: 4, activeOwnerEpoch: 8 }));
    }
    await harness.sweep();
    expect(harness.monitor.nextSweepAtMs()).toBe(Infinity);
    await harness.sweep();
    if (binding === 1) {
      await harness.sweep();
    }
    expect(harness.state()).toMatchObject({ warnings: binding, starts: binding });
  }
});

it.each([
  ["device", "worker-turn"],
  ["device", "remote-exec"],
  ["hosted", "worker-turn"],
] as const)(
  "pauses offline %s %s probes and records a fresh sample after reconnect",
  async (providerId, executionMode) => {
    let availableBytes = 400 * MIB;
    const harness = createHarness(async () => result(availableBytes, 10 * GIB));
    harness.get.mockReturnValue({
      ...harness.nodeEnvironment,
      providerId,
      bootstrapReceipt: {
        ...harness.nodeEnvironment.bootstrapReceipt,
        installKind: providerId === "device" ? "local" : "bundle",
      },
    });
    harness.setPlacement(activePlacement({ executionMode }));
    await harness.monitor.sweep();
    const previous = harness.monitor.read(harness.placement);

    harness.setRunnerOnline(false);
    availableBytes = 6 * GIB;
    await harness.sweep(15 * 60_000);
    await harness.sweep(60_000);

    expect(harness.state()).toMatchObject({ starts: 1, version: 1 });
    expect(harness.snapshot()).toEqual(previous);
    expect(harness.monitor.nextSweepAtMs()).toBe(Infinity);

    harness.setRunnerOnline(true);
    await harness.monitor.sweep();

    expect(harness.state()).toMatchObject({
      starts: 2,
      sample: { status: "ok", availableBytes },
      version: 2,
      warnings: 0,
    });
  },
);

it("keeps disk probes paused while an offline paired device awaits teardown", async () => {
  const harness = createHarness();
  harness.get.mockReturnValue({
    ...harness.nodeEnvironment,
    providerId: "device",
    destroyRequestedAtMs: Date.now(),
  });
  harness.setRunnerOnline(false);
  await harness.monitor.sweep();
  expect(harness.state()).toMatchObject({ starts: 0, warnings: 0 });
  expect(harness.monitor.nextSweepAtMs()).toBe(Infinity);
});

it("keeps probing SSH, unknown transports, and placements without an exact offline runner", async () => {
  const harness = createHarness();
  const environment = harness.nodeEnvironment;
  harness.setRunnerOnline(false);
  for (const candidate of [
    { ...environment, nodeDeviceId: null, sshEndpoint: harness.sshEndpoint },
    { ...environment, bootstrapReceipt: null },
    { ...environment, ownerEpoch: environment.ownerEpoch + 1 },
    { ...environment, attachedSessionIds: ["other-session"] },
  ]) {
    harness.get.mockReturnValue(candidate);
    await harness.sweep(15 * 60_000);
  }
  harness.get.mockReturnValue(environment);
  harness.setRunnerOnline(undefined);
  await harness.sweep(15 * 60_000);
  expect(harness.state()).toMatchObject({ starts: 5, warnings: 0 });
});

it("keeps the last exact-binding sample and warns on every failed advisory probe", async () => {
  let fail = false;
  const harness = createHarness(async () => ({
    ...result(400 * MIB, 10 * GIB),
    code: fail ? 1 : 0,
  }));
  await harness.monitor.sweep();
  fail = true;
  await harness.sweep(15 * 60_000);
  await harness.sweep(60_000);

  expect(harness.state()).toMatchObject({ sample: { status: "warning" }, version: 1, warnings: 2 });
  expect(harness.warn).toHaveBeenCalledWith(
    expect.stringContaining("Worker disk-space check command failed"),
  );
});

it("parks an empty inventory until a placement receipt and retains receipts during reads", async () => {
  const harness = createHarness();
  harness.setPlacement({ ...activePlacement(), state: "draining" });
  await harness.monitor.sweep();
  await harness.sweep(24 * 60 * 60_000);
  expect(harness.prepareMaintenancePlacements).toHaveBeenCalledTimes(1);

  harness.setPlacement(activePlacement());
  harness.prepareMaintenancePlacements.mockImplementationOnce(async () => {
    harness.setPlacement(activePlacement());
    return { placements: [], assertCurrent() {}, release: harness.releaseInventory };
  });
  await harness.monitor.sweep();
  expect(harness.monitor.nextSweepAtMs()).toBe(1_000 + 24 * 60 * 60_000 + 60_000);
  await harness.monitor.sweep();
  expect(harness.state()).toMatchObject({ sample: { status: "ok" }, starts: 1 });
});
