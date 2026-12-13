import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { closeStateDatabaseForTest } from "../test-utils/database-cleanup.js";
import * as artifacts from "./update-managed-service-handoff-artifacts.test-support.js";
import { createManagedServiceManagerBoundary as managerBoundary } from "./update-managed-service-handoff-boundary.test-support.js";
import { createManagedServiceChildMock as childMock } from "./update-managed-service-handoff-command.test-support.js";
import { signalMockManagedUpdateHandoffReady as signalReady } from "./update-managed-service-handoff.test-support.js";

const { kill, tmp, spawn, worker, windowsSpawn, systemdInstallation } = vi.hoisted(() => ({
  kill: vi.fn(),
  tmp: vi.fn(),
  spawn: vi.fn(),
  worker: { real: false },
  windowsSpawn: vi.fn(),
  systemdInstallation:
    vi.fn<typeof import("../daemon/systemd-scope.js").findSystemdGatewayInstallation>(),
}));

const mockedChildren = new Set<ReturnType<typeof createSpawnMock>>();

export function createSpawnMock(params?: { pid?: number }) {
  const child = childMock(params);
  mockedChildren.add(child);
  return child;
}

vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawn,
}));

vi.mock("./update-managed-service-handoff-native.js", async (original) => ({
  ...(await original<typeof import("./update-managed-service-handoff-native.js")>()),
  loadWindowsManagedHandoffSpawner: () => windowsSpawn,
}));

vi.mock("../daemon/systemd-scope.js", async (original) => ({
  ...(await original<typeof import("../daemon/systemd-scope.js")>()),
  findSystemdGatewayInstallation: systemdInstallation,
}));

vi.mock("../process/child-process-tree.js", async (original) => ({
  ...(await original<typeof import("../process/child-process-tree.js")>()),
  forceKillChildProcessTree: kill,
}));

vi.mock("./tmp-openclaw-dir.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./tmp-openclaw-dir.js")>()),
  resolvePreferredOpenClawTmpDir: tmp,
}));

vi.mock("./update-managed-service-handoff-worker.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./update-managed-service-handoff-worker.js")>();
  const { prepareManagedHandoffParentStoreForTest } =
    await import("./update-managed-service-handoff-worker.test-support.js");
  return {
    ...actual,
    prepareManagedHandoffParentStore: (
      options: Parameters<typeof actual.prepareManagedHandoffParentStore>[0],
    ) =>
      (worker.real
        ? actual.prepareManagedHandoffParentStore
        : prepareManagedHandoffParentStoreForTest)({
        ...options,
        databasePath: options.databasePath ?? path.join(tmp(), "managed-update-handoffs.sqlite"),
      }),
  };
});

export function useManagedServiceHandoffLifecycleFixture(
  nativeCoordinator = false,
  realLeaseWorker = false,
) {
  const originalTempDir = process.env.TMPDIR;
  const tempDirs = artifacts.createManagedHandoffTempDirTracker();
  const processCleanups = new Set<() => Promise<void>>();
  const leaseCleanups = new Set<() => void>();
  const handoffs = new Map<string, string>();

  beforeEach(() => {
    worker.real = realLeaseWorker;
    let coordinator = tempDirs.make("openclaw-handoff-coordinator-");
    if (nativeCoordinator) {
      process.env.TMPDIR = coordinator;
      coordinator = path.join(
        coordinator,
        process.getuid ? `openclaw-${process.getuid()}` : "openclaw",
      );
      mkdirSync(coordinator, { mode: 0o700 });
    }
    tmp.mockReturnValue(coordinator);
    kill.mockReset();
    spawn.mockReset();
    windowsSpawn.mockReset().mockImplementation((...args) => spawn(...args));
    // Service fixtures must not discover or read an operator's system units.
    systemdInstallation.mockReset().mockResolvedValue({ kind: "none" });
    spawn.mockImplementation((_command: string, args: string[]) => {
      const child = createSpawnMock();
      const { paramsPath } = artifacts.readManagedHandoffArtifacts(args);
      const params: { updateLeaseKey: string; handoffId: string } = JSON.parse(
        readFileSync(paramsPath, "utf8"),
      );
      handoffs.set(params.updateLeaseKey, params.handoffId);
      process.nextTick(() => signalReady({ child, paramsPath, cleanups: leaseCleanups }));
      return child;
    });
  });

  afterEach(async () => {
    vi.useRealTimers();
    await Promise.all([...processCleanups].map((cleanup) => cleanup()));
    processCleanups.clear();
    for (const child of mockedChildren) {
      child.emit("exit", 0, null);
    }
    for (const cleanup of leaseCleanups) {
      cleanup();
    }
    try {
      const { cancelManagedServiceUpdateHandoff: cancel } =
        await import("./update-managed-service-handoff.js");
      for (const [installRoot, handoffId] of handoffs) {
        await expect(
          cancel({ kind: "managed-update-handoff", installRoot, handoffId }),
        ).resolves.toBe("restored-in-process");
      }
    } finally {
      handoffs.clear();
      for (const child of mockedChildren) {
        child.stdin.destroy();
        child.stdout.destroy();
      }
      mockedChildren.clear();
      await closeStateDatabaseForTest();
      await tempDirs.cleanup();
      if (nativeCoordinator) {
        if (originalTempDir === undefined) {
          delete process.env.TMPDIR;
        } else {
          process.env.TMPDIR = originalTempDir;
        }
      }
    }
  });

  return {
    forceKillChildProcessTreeMock: kill,
    resolvePreferredOpenClawTmpDirMock: tmp,
    spawnMock: spawn,
    spawnWindowsProcessMock: windowsSpawn,
    tempDirs,
    runManagedServiceManagerBoundary: managerBoundary({
      spawnMock: spawn,
      tempDirs,
      cleanups: processCleanups,
    }),
  };
}
