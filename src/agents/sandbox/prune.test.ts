import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, withinTest } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { createEnteredGate } from "../entered-gate.test-support.js";
import type { SandboxRegistryEntry } from "./registry.js";
import { acquireSandboxGatewayOwner } from "./registry.test-support.js";
import type { SharedWorkspaceRuntime } from "./shared-workspace-migration.types.js";
import { captureSandboxStateOwner } from "./state-owner.js";

let maybePruneSandboxes: typeof import("./prune.js").maybePruneSandboxes;
let BROWSER_BRIDGES: typeof import("./browser-bridges.js").BROWSER_BRIDGES;
let management: typeof import("./manage.js");
const processMocks = vi.hoisted(() => ({ listExecSessionsForCancellation: vi.fn() }));
vi.mock("../bash-process-registry.js", async (original) => ({
  ...(await original<typeof import("../bash-process-registry.js")>()),
  ...processMocks,
}));
const roots = useAutoCleanupTempDirTracker(afterEach);

const { configMocks, backendMocks, registryMocks, runtimeMocks, bridgeMocks, persistentExecMocks } =
  vi.hoisted(() => ({
    configMocks: { getRuntimeConfig: vi.fn() },
    backendMocks: {
      removeRuntime: vi.fn(),
      describeRuntime: vi.fn(),
      stopRuntime: vi.fn(),
    },
    registryMocks: {
      assertSandboxBrowserRegistryEntryCurrent: vi.fn(),
      listSharedWorkspaceFilesRecoveryMigrations: vi.fn(),
      readBrowserRegistry: vi.fn(),
      readRegistry: vi.fn(),
      readRegistryEntry: vi.fn(),
      readSharedWorkspaceFilesMigration: vi.fn(),
      readSharedWorkspaceMigrations: vi.fn(),
      updateRegistry: vi.fn(),
      removeBrowserRegistryEntry: vi.fn(),
      removeRegistryEntry: vi.fn(),
    },
    runtimeMocks: { error: vi.fn() },
    bridgeMocks: { stopBrowserBridgeServer: vi.fn() },
    persistentExecMocks: {
      hasSandboxPersistentExecCustody: vi.fn(),
      recoverSandboxPersistentExecOrphans:
        vi.fn<typeof import("./persistent-exec.js").recoverSandboxPersistentExecOrphans>(),
    },
  }));

vi.mock("../../config/config.js", () => ({
  getRuntimeConfig: configMocks.getRuntimeConfig,
}));

vi.mock("../../runtime.js", () => ({
  defaultRuntime: runtimeMocks,
}));

// mock-isolation: Pruning uses synthetic managers without loading native Docker/Podman backends.
vi.mock("./docker-backend.js", () => ({
  createDockerSandboxBackend: vi.fn(),
  createPodmanSandboxBackend: vi.fn(),
  dockerSandboxBackendManager: backendMocks,
  podmanSandboxBackendManager: { describeRuntime: vi.fn(), removeRuntime: vi.fn() },
}));

// mock-isolation: Persistent-exec tests own recovery; this fixture proves pruning continues after failure.
vi.mock("./persistent-exec.js", () => persistentExecMocks);

// mock-isolation: Prune selection uses synthetic rows; worker predicate behavior lives in registry tests.
vi.mock("./registry.js", () => ({
  assertSandboxRegistryRetirementCurrent: (_kind: string, current: unknown) =>
    registryMocks.assertSandboxBrowserRegistryEntryCurrent(current),
  ...registryMocks,
  removeSandboxRegistryGeneration: (
    _kind: string,
    current: SandboxRegistryEntry,
    assertCurrent?: () => void,
  ) => {
    assertCurrent?.();
    return registryMocks.removeBrowserRegistryEntry(current.containerName);
  },
  removeSandboxRegistryRuntime: async (
    current: SandboxRegistryEntry,
    removeRuntime: (current: SandboxRegistryEntry) => Promise<void>,
  ) => {
    await removeRuntime(current);
    await registryMocks.removeRegistryEntry(current.containerName);
  },
  withSandboxRegistryEntryLock: async (
    _entry: SandboxRegistryEntry,
    operation: () => Promise<unknown>,
  ) => operation(),
}));

vi.mock("../../plugin-sdk/browser-bridge.js", () => ({
  stopBrowserBridgeServer: bridgeMocks.stopBrowserBridgeServer,
}));

const prunePolicy = { idleHours: 1, maxAgeDays: 0 };
const pruneConfig: OpenClawConfig = {
  agents: { defaults: { sandbox: { mode: "all", prune: prunePolicy } } },
};
const browserEntry = (image = "openclaw-sandbox-browser:trixie-slim") => ({
  ...entry("browser-1", "coder", { image }),
  cdpPort: 9222,
});
function cacheBrowser(key: string | DisposableStack = "agent:coder:main") {
  const cached = {
    scopeKey: typeof key === "string" ? key : "agent:coder:main",
    containerName: "browser-1",
    bridge: { server: {} } as never,
  };
  BROWSER_BRIDGES.set(key, cached);
  return cached;
}
function expectBrowserRetained(cached: ReturnType<typeof cacheBrowser>) {
  expect(BROWSER_BRIDGES.get("agent:coder:main")).toBe(cached);
  expect(backendMocks.removeRuntime).not.toHaveBeenCalled();
  expect(registryMocks.removeBrowserRegistryEntry).not.toHaveBeenCalled();
}
function entry(
  containerName: string,
  agentId = "main",
  overrides: Partial<SandboxRegistryEntry> = {},
) {
  return {
    workspaceLayoutVersion: 1 as const,
    containerName,
    backendId: "docker",
    sessionKey: `agent:${agentId}:main`,
    createdAtMs: Date.now() - 4 * 60 * 60 * 1000,
    lastUsedAtMs: Date.now() - 2 * 60 * 60 * 1000,
    image: "openclaw-sandbox:trixie-slim",
    ...overrides,
  };
}

beforeEach(async () => {
  vi.resetModules();
  for (const mock of [configMocks, registryMocks, runtimeMocks, bridgeMocks]) {
    Object.values(mock).forEach((fn) => fn.mockReset());
  }
  backendMocks.removeRuntime.mockReset().mockResolvedValue(undefined);
  backendMocks.stopRuntime.mockReset().mockResolvedValue(undefined);
  backendMocks.describeRuntime.mockReset().mockResolvedValue({
    running: true,
    actualConfigLabel: "openclaw-sandbox-browser:trixie-slim",
    configLabelMatch: true,
  });
  bridgeMocks.stopBrowserBridgeServer.mockResolvedValue(undefined);
  persistentExecMocks.recoverSandboxPersistentExecOrphans.mockReset().mockResolvedValue(undefined);
  persistentExecMocks.hasSandboxPersistentExecCustody.mockReset().mockResolvedValue(false);
  processMocks.listExecSessionsForCancellation.mockReset().mockReturnValue([]);
  registryMocks.readRegistryEntry.mockImplementation(async (name: string) =>
    (await registryMocks.readRegistry()).entries.find(
      (candidate: SandboxRegistryEntry) => candidate.containerName === name,
    ),
  );

  configMocks.getRuntimeConfig.mockReturnValue({});
  registryMocks.listSharedWorkspaceFilesRecoveryMigrations.mockResolvedValue([]);
  registryMocks.readBrowserRegistry.mockResolvedValue({ entries: [] });
  registryMocks.readSharedWorkspaceFilesMigration.mockResolvedValue(undefined);
  registryMocks.readSharedWorkspaceMigrations.mockResolvedValue([]);
  registryMocks.readRegistry.mockResolvedValue({ entries: [entry("sandbox-1")] });
  ({ BROWSER_BRIDGES } = await import("./browser-bridges.js"));
  BROWSER_BRIDGES.clear();
  ({ maybePruneSandboxes } = await import("./prune.js"));
  management = await import("./manage.js");
});

describe("maybePruneSandboxes", () => {
  it("continues ordinary cleanup during a release trial and starts workspace preparation on commit", async ({
    signal,
  }) => {
    const stateRoot = roots.make("sandbox-prune-release-trial-");
    const workspaceRoot = path.join(stateRoot, "sandboxes");
    await fs.mkdir(workspaceRoot);
    const original = path.join(workspaceRoot, "work.txt");
    await fs.writeFile(original, "shared work");
    const current = entry("current");
    registryMocks.readRegistry.mockResolvedValue({ entries: [current] });
    configMocks.getRuntimeConfig.mockReturnValue({
      agents: {
        defaults: {
          sandbox: {
            mode: "all",
            scope: "shared",
            workspaceAccess: "none",
            workspaceRoot,
            prune: prunePolicy,
          },
        },
      },
    });
    const committed = Promise.withResolvers<void>();
    const trial = vi
      .spyOn(await import("../../infra/update-release-trial-migration.js"), "pendingReleaseTrial")
      .mockImplementation((trialSignal) =>
        Promise.resolve({ committed: racePromiseWithAbortSignal(committed.promise, trialSignal) }),
      );
    const admission = vi
      .spyOn(await import("./shared-workspace-migration.js"), "assertLegacySharedWorkspaceRetired")
      .mockRejectedValue(new Error("test workspace admission reached"));
    try {
      await withEnvAsync({ OPENCLAW_STATE_DIR: stateRoot }, async () => {
        using owner = acquireSandboxGatewayOwner(stateRoot);
        owner.assertCurrent();
        const { prepareSandboxRegistryClose } = await import("./registry-lifecycle.js");
        const { readSharedWorkspaceProgress } = await import("./shared-workspace-progress.js");
        const gateway = prepareSandboxRegistryClose();
        try {
          expect(readSharedWorkspaceProgress()).toMatchObject({
            state: "pending",
            completed: 0,
            remaining: 0,
          });
          await maybePruneSandboxes();
          expect(trial).toHaveBeenCalledOnce();
          expect(admission).not.toHaveBeenCalled();
          expect(readSharedWorkspaceProgress()).toMatchObject({
            state: "pending",
            completed: 0,
            remaining: 1,
          });
          expect(await fs.readFile(original, "utf8")).toBe("shared work");
          expect(
            persistentExecMocks.recoverSandboxPersistentExecOrphans,
          ).toHaveBeenCalledExactlyOnceWith([current]);
          expect(backendMocks.removeRuntime).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ entry: current }),
          );
          const resumed = Promise.withResolvers<void>();
          persistentExecMocks.recoverSandboxPersistentExecOrphans.mockImplementationOnce(async () =>
            resumed.resolve(),
          );
          trial.mockReturnValue(undefined);
          committed.resolve();
          await withinTest(resumed.promise, signal);
          expect(persistentExecMocks.recoverSandboxPersistentExecOrphans).toHaveBeenCalledTimes(2);
          expect(admission).toHaveBeenCalledOnce();
          expect(runtimeMocks.error).toHaveBeenCalledWith(
            expect.stringContaining("test workspace admission reached"),
          );
          expect(readSharedWorkspaceProgress()).toMatchObject({ state: "blocked", remaining: 1 });
        } finally {
          await gateway.drain();
        }
      });
    } finally {
      admission.mockRestore();
      trial.mockRestore();
    }
  });

  it("continues ordinary cleanup with a refreshed snapshot after workspace repair fails", async () => {
    const stateRoot = roots.make("sandbox-prune-failed-repair-");
    const initial = entry("stale-before-repair");
    const current = entry("current-after-repair");
    registryMocks.readRegistry
      .mockReset()
      .mockResolvedValueOnce({ entries: [initial] })
      .mockResolvedValue({ entries: [current] });
    const repair = vi
      .spyOn(await import("./workspace-layout.js"), "runSharedSandboxWorkspaceRepair")
      .mockRejectedValue(new Error("repair failed after registry mutation"));
    try {
      await withEnvAsync({ OPENCLAW_STATE_DIR: stateRoot }, async () => {
        using owner = acquireSandboxGatewayOwner(stateRoot);
        await maybePruneSandboxes(pruneConfig, owner.assertCurrent, owner.assertCurrent);
      });
    } finally {
      repair.mockRestore();
    }
    expect(persistentExecMocks.recoverSandboxPersistentExecOrphans).toHaveBeenCalledExactlyOnceWith(
      [current],
    );
    expect(backendMocks.removeRuntime).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ entry: current }),
    );
    expect(registryMocks.removeRegistryEntry).toHaveBeenCalledWith(current.containerName);
    expect(runtimeMocks.error).toHaveBeenCalledWith(
      expect.stringContaining("repair failed after registry mutation"),
    );
  });

  it.each([undefined, "docker", "podman"])(
    "retains expired and idle legacy %s runtimes while workspace repair is pending",
    async (backendId) => {
      registryMocks.readRegistry.mockResolvedValue({
        entries: [
          entry("legacy-expired", "main", {
            backendId,
            sessionKey: "shared",
            workspaceLayoutVersion: undefined,
          }),
          entry("legacy-idle", "main", {
            backendId,
            sessionKey: "shared",
            workspaceLayoutVersion: undefined,
            lastUsedAtMs: Date.now() - 20 * 60 * 1000,
          }),
          entry("cutover-expired"),
          entry("cutover-idle", "main", { lastUsedAtMs: Date.now() - 20 * 60 * 1000 }),
        ],
      });
      const browser = {
        ...browserEntry(),
        sessionKey: "shared",
        workspaceLayoutVersion: undefined,
      };
      registryMocks.readBrowserRegistry.mockResolvedValue({ entries: [browser] });
      const cached = cacheBrowser();
      const repair = vi
        .spyOn(await import("./workspace-layout.js"), "runSharedSandboxWorkspaceRepair")
        .mockResolvedValue({
          pending: true,
          repaired: 0,
          warnings: [],
          registryMayHaveChanged: false,
        });
      try {
        await maybePruneSandboxes(pruneConfig);
      } finally {
        repair.mockRestore();
      }
      expect(
        backendMocks.removeRuntime.mock.calls.map(([params]) => params.entry.containerName),
      ).toEqual(["cutover-expired"]);
      expect(backendMocks.stopRuntime.mock.calls.map(([runtime]) => runtime.containerName)).toEqual(
        ["cutover-idle"],
      );
      expect(BROWSER_BRIDGES.get("agent:coder:main")).toBe(cached);
      expect(registryMocks.removeBrowserRegistryEntry).not.toHaveBeenCalled();
      expect(registryMocks.removeRegistryEntry).toHaveBeenCalledExactlyOnceWith("cutover-expired");
    },
  );

  it.each(["agent:main:main", "shared"])(
    "prunes admitted legacy %s runtimes while retaining unfinished recovery generations",
    async (sessionKey) => {
      const expired = entry("legacy-private-expired", "main", {
        workspaceLayoutVersion: undefined,
        sessionKey,
      });
      const idle = entry("legacy-private-idle", "main", {
        workspaceLayoutVersion: undefined,
        sessionKey,
        lastUsedAtMs: Date.now() - 20 * 60 * 1000,
      });
      const pending = entry("legacy-private-pending", "main", {
        workspaceLayoutVersion: undefined,
        sessionKey,
      });
      const browser = { ...browserEntry(), workspaceLayoutVersion: undefined, sessionKey };
      registryMocks.readRegistry.mockResolvedValue({ entries: [expired, idle, pending] });
      registryMocks.readBrowserRegistry.mockResolvedValue({ entries: [browser] });
      registryMocks.readSharedWorkspaceMigrations.mockImplementation(
        async (_root: unknown, retained: boolean) =>
          retained
            ? []
            : [
                {
                  kind: "container",
                  containerName: pending.containerName,
                  createdAtMs: pending.createdAtMs,
                  rootDir: "/unavailable-legacy-root",
                  runtime: { kind: "container", entry: pending },
                },
                {
                  kind: "browser",
                  containerName: browser.containerName,
                  createdAtMs: browser.createdAtMs - 1,
                  rootDir: "/unavailable-legacy-root",
                  runtime: {
                    kind: "browser",
                    entry: { ...browser, createdAtMs: browser.createdAtMs - 1 },
                  },
                },
              ],
      );
      await maybePruneSandboxes(pruneConfig);
      expect(
        backendMocks.removeRuntime.mock.calls.map(([params]) => params.entry.containerName),
      ).toEqual([expired.containerName, browser.containerName]);
      expect(backendMocks.stopRuntime.mock.calls.map(([runtime]) => runtime.containerName)).toEqual(
        [idle.containerName],
      );
      expect(registryMocks.removeRegistryEntry).not.toHaveBeenCalledWith(pending.containerName);
      expect(registryMocks.removeBrowserRegistryEntry).toHaveBeenCalledExactlyOnceWith(
        browser.containerName,
      );
    },
  );

  it("prunes disjoint legacy runtimes while one shared root remains blocked", async () => {
    const expired = entry("legacy-disjoint-expired", "main", { workspaceLayoutVersion: undefined });
    const idle = entry("legacy-disjoint-idle", "main", {
      workspaceLayoutVersion: undefined,
      lastUsedAtMs: Date.now() - 20 * 60 * 1000,
    });
    const uncertain = entry("legacy-uncertain", "main", { workspaceLayoutVersion: undefined });
    const current = entry("current-private", "main", { workspaceDir: "/private-workspace" });
    const browser = { ...browserEntry(), workspaceLayoutVersion: undefined };
    registryMocks.readRegistry.mockResolvedValue({ entries: [expired, idle, uncertain, current] });
    registryMocks.readBrowserRegistry.mockResolvedValue({ entries: [browser] });
    const layout = await import("./workspace-layout.js");
    const repair = vi.spyOn(layout, "runSharedSandboxWorkspaceRepair").mockResolvedValue({
      pending: true,
      repaired: 0,
      warnings: [],
      registryMayHaveChanged: false,
      pendingRoots: ["/unavailable-shared-root"],
    });
    const admit = vi.fn(async ({ entry: candidate }: SharedWorkspaceRuntime) => {
      if (candidate.containerName === uncertain.containerName) {
        throw new Error("original engine unavailable");
      }
      return candidate.containerName === idle.containerName ? "b".repeat(64) : "a".repeat(64);
    });
    const files = await import("./shared-workspace-files.js");
    const protect = vi
      .spyOn(files, "protectSharedWorkspaceFiles")
      .mockRejectedValue(new Error("workspace exclusion unavailable"));
    const prepare = vi
      .spyOn(layout, "createSharedSandboxWorkspacePruneAdmission")
      .mockReturnValue(admit);
    try {
      await maybePruneSandboxes(pruneConfig);
      expect(protect).toHaveBeenCalledWith(expect.objectContaining({ workspaces: [current] }));
    } finally {
      protect.mockRestore();
      prepare.mockRestore();
      repair.mockRestore();
    }
    expect(
      backendMocks.removeRuntime.mock.calls.map(([params]) => params.entry.containerName),
    ).toEqual([expired.containerName, browser.containerName]);
    expect(backendMocks.stopRuntime.mock.calls.map(([runtime]) => runtime.containerName)).toEqual([
      idle.containerName,
    ]);
    expect(backendMocks.removeRuntime.mock.calls.map(([, generation]) => generation?.id)).toEqual([
      "a".repeat(64),
      "a".repeat(64),
    ]);
    expect(backendMocks.stopRuntime.mock.calls[0]?.[3]).toBe("b".repeat(64));
    expect(registryMocks.removeRegistryEntry).not.toHaveBeenCalledWith(uncertain.containerName);
    expect(registryMocks.removeRegistryEntry).not.toHaveBeenCalledWith(current.containerName);
    expect(admit).toHaveBeenCalledWith({ kind: "browser", entry: browser });
  });

  it.each(["pending", "failed"])(
    "retains unverified legacy private runtimes when workspace repair is %s",
    async (outcome) => {
      const legacy = entry("legacy-private-expired", "main", {
        workspaceLayoutVersion: undefined,
      });
      const idle = entry("legacy-private-idle", "main", {
        workspaceLayoutVersion: undefined,
        lastUsedAtMs: Date.now() - 20 * 60 * 1000,
      });
      const current = entry("current-private-expired");
      const browser = { ...browserEntry(), workspaceLayoutVersion: undefined };
      registryMocks.readRegistry.mockResolvedValue({ entries: [legacy, idle, current] });
      registryMocks.readBrowserRegistry.mockResolvedValue({ entries: [browser] });
      const repair = vi.spyOn(
        await import("./workspace-layout.js"),
        "runSharedSandboxWorkspaceRepair",
      );
      if (outcome === "failed") {
        repair.mockRejectedValue(new Error("workspace repair is unavailable"));
      } else {
        repair.mockResolvedValue({
          pending: true,
          repaired: 1,
          warnings: [],
          registryMayHaveChanged: true,
        });
      }
      try {
        await maybePruneSandboxes(pruneConfig);
      } finally {
        repair.mockRestore();
      }
      expect(backendMocks.removeRuntime).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ entry: current }),
      );
      expect(backendMocks.stopRuntime).not.toHaveBeenCalled();
      expect(registryMocks.removeBrowserRegistryEntry).not.toHaveBeenCalled();
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps scheduled pruning bound to its captured state alias",
    async () => {
      const first = roots.make("sandbox-prune-first-");
      const second = roots.make("sandbox-prune-second-");
      const alias = path.join(roots.make("sandbox-prune-alias-"), "selected");
      await fs.symlink(first, alias, "dir");
      await withEnvAsync({ OPENCLAW_STATE_DIR: alias }, async () => {
        using firstOwner = acquireSandboxGatewayOwner(first);
        const captured = await captureSandboxStateOwner();
        await fs.unlink(alias);
        await fs.symlink(second, alias, "dir");
        using _ = acquireSandboxGatewayOwner(second);
        firstOwner.assertCurrent();
        const { runSandboxPrune } = await import("./prune.js");
        await expect(runSandboxPrune(captured.assertCurrent, {}, captured)).rejects.toMatchObject({
          code: "GATEWAY_STATE_OWNER_REQUIRED",
        });
        expect(registryMocks.readRegistry).not.toHaveBeenCalled();
        expect(backendMocks.removeRuntime).not.toHaveBeenCalled();
      });
    },
  );

  it("stops legacy admission at the idle budget while still removing expired runtimes", async () => {
    const entries = Array.from({ length: 40 }, (_, index) =>
      entry(`idle-${String(index).padStart(2, "0")}`, "main", {
        workspaceLayoutVersion: undefined,
        lastUsedAtMs: Date.now() - 20 * 60 * 1000,
      }),
    );
    const expired = entry("zz-expired", "main", { workspaceLayoutVersion: undefined });
    entries.push(expired);
    registryMocks.readRegistry.mockResolvedValue({ entries });
    const layout = await import("./workspace-layout.js");
    const repair = vi.spyOn(layout, "runSharedSandboxWorkspaceRepair").mockResolvedValue({
      pending: true,
      repaired: 0,
      warnings: [],
      registryMayHaveChanged: false,
      pendingRoots: ["/unavailable-shared-root"],
    });
    const admit = vi.fn(async () => "a".repeat(64));
    const prepare = vi
      .spyOn(layout, "createSharedSandboxWorkspacePruneAdmission")
      .mockReturnValue(admit);
    try {
      await maybePruneSandboxes(pruneConfig);
    } finally {
      prepare.mockRestore();
      repair.mockRestore();
    }
    expect(backendMocks.stopRuntime).toHaveBeenCalledTimes(32);
    expect(admit).toHaveBeenCalledTimes(33);
    expect(backendMocks.removeRuntime).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ entry: expired }),
      expect.objectContaining({ id: "a".repeat(64) }),
    );
  });

  it("advances past more than a batch of persistently failing runtimes", async () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const entries: SandboxRegistryEntry[] = Array.from({ length: 70 }, (_, index) =>
      entry(`idle-${String(index).padStart(2, "0")}`, "main", {
        lastUsedAtMs: now - 20 * 60 * 1000,
      }),
    );
    configMocks.getRuntimeConfig.mockReturnValue({
      agents: { defaults: { sandbox: { prune: { idleHours: 0, maxAgeDays: 0 } } } },
    });
    registryMocks.readRegistry.mockImplementation(async () => ({ entries }));
    registryMocks.updateRegistry.mockImplementation(async (updated: SandboxRegistryEntry) => {
      entries[entries.findIndex((row) => row.containerName === updated.containerName)] = updated;
    });
    backendMocks.stopRuntime.mockImplementation(async (row: SandboxRegistryEntry) => {
      if (row.containerName < "idle-40") {
        throw new Error("recorded engine unavailable");
      }
    });
    for (let pass = 0; pass < 3; pass++) {
      const before = backendMocks.stopRuntime.mock.calls.length;
      await maybePruneSandboxes();
      expect(backendMocks.stopRuntime.mock.calls.length - before).toBe(32);
      now += 5 * 60 * 1000;
    }
    expect(entries.slice(40).every((row) => row.idleStoppedAtLastUsedMs === row.lastUsedAtMs)).toBe(
      true,
    );
    expect(entries.slice(0, 40).every((row) => row.idleStoppedAtLastUsedMs === undefined)).toBe(
      true,
    );
  });

  it("drains idle backlogs in bounded passes without charging protected work or skipping failures", async () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const entries: SandboxRegistryEntry[] = Array.from({ length: 36 }, (_, index) =>
      entry(`idle-${index}`, "main", { lastUsedAtMs: now - 20 * 60 * 1000 }),
    );
    configMocks.getRuntimeConfig.mockReturnValue({
      agents: { defaults: { sandbox: { prune: { idleHours: 0, maxAgeDays: 0 } } } },
    });
    processMocks.listExecSessionsForCancellation.mockReturnValue([
      { sandboxContainerName: "idle-0", exited: false },
    ]);
    registryMocks.readRegistry.mockImplementation(async () => ({ entries }));
    registryMocks.updateRegistry.mockImplementation(async (updated: SandboxRegistryEntry) => {
      entries[entries.findIndex((row) => row.containerName === updated.containerName)] = updated;
    });
    backendMocks.stopRuntime.mockRejectedValueOnce(new Error("engine busy"));
    await maybePruneSandboxes();
    expect(backendMocks.stopRuntime).toHaveBeenCalledTimes(32);
    expect(entries.filter((row) => row.idleStoppedAtLastUsedMs === row.lastUsedAtMs)).toHaveLength(
      31,
    );
    await maybePruneSandboxes();
    expect(backendMocks.stopRuntime).toHaveBeenCalledTimes(32);
    now += 5 * 60 * 1000;
    await maybePruneSandboxes();
    expect(backendMocks.stopRuntime).toHaveBeenCalledTimes(36);
    expect(entries.filter((row) => row.idleStoppedAtLastUsedMs === row.lastUsedAtMs)).toHaveLength(
      35,
    );
    expect(entries[0]!.idleStoppedAtLastUsedMs).toBeUndefined();
  });

  it("stops idle containers once, retaining their workspace and active runtime custody", async () => {
    const { acquireSandboxRuntimeUse } = await import("./registry-lifecycle.js");
    const clock = vi.spyOn(Date, "now");
    let now = Date.now();
    clock.mockImplementation(() => now);
    let runtime: SandboxRegistryEntry = entry("idle-runtime", "main", {
      lastUsedAtMs: now - 14 * 60 * 1000,
      workspaceDir: "/synthetic/persistent-workspace",
    });
    configMocks.getRuntimeConfig.mockReturnValue({
      agents: { defaults: { sandbox: { prune: { idleHours: 0, maxAgeDays: 0 } } } },
    });
    registryMocks.readRegistry.mockImplementation(async () => ({ entries: [runtime] }));
    registryMocks.updateRegistry.mockImplementation(async (updated: SandboxRegistryEntry) => {
      runtime = updated;
    });
    await maybePruneSandboxes();
    expect(backendMocks.stopRuntime).not.toHaveBeenCalled();
    const held = await acquireSandboxRuntimeUse({ workspaceDir: runtime.workspaceDir! });
    now += 6 * 60 * 1000;
    await maybePruneSandboxes();
    expect(backendMocks.stopRuntime).not.toHaveBeenCalled();
    held[Symbol.dispose]();
    processMocks.listExecSessionsForCancellation.mockReturnValue([
      { sandboxContainerName: runtime.containerName, agentId: "main", exited: false },
    ]);
    now += 6 * 60 * 1000;
    await maybePruneSandboxes();
    expect(backendMocks.stopRuntime).not.toHaveBeenCalled();
    processMocks.listExecSessionsForCancellation.mockReturnValue([
      { sandboxContainerName: "another-runtime", agentId: "main", exited: false },
    ]);
    persistentExecMocks.hasSandboxPersistentExecCustody.mockResolvedValueOnce(true);
    now += 6 * 60 * 1000;
    await maybePruneSandboxes();
    expect(backendMocks.stopRuntime).not.toHaveBeenCalled();
    backendMocks.stopRuntime.mockRejectedValueOnce(new Error("stop timed out"));
    now += 6 * 60 * 1000;
    await maybePruneSandboxes();
    expect(backendMocks.stopRuntime).toHaveBeenCalledOnce();
    expect(runtime.runtimeState).toBeUndefined();
    expect(runtimeMocks.error).toHaveBeenCalledWith(
      "Sandbox maintenance failed for idle-runtime: stop timed out",
    );
    now += 6 * 60 * 1000;
    await maybePruneSandboxes();
    expect(backendMocks.stopRuntime).toHaveBeenCalledTimes(2);
    expect(runtime).toMatchObject({
      idleStoppedAtLastUsedMs: runtime.lastUsedAtMs,
      workspaceDir: "/synthetic/persistent-workspace",
    });
    now += 6 * 60 * 1000;
    await maybePruneSandboxes();
    expect(backendMocks.stopRuntime).toHaveBeenCalledTimes(2);
    runtime = { ...runtime, lastUsedAtMs: now };
    now += 20 * 60 * 1000;
    await maybePruneSandboxes();
    expect(backendMocks.stopRuntime).toHaveBeenCalledTimes(3);
    expect(backendMocks.removeRuntime).not.toHaveBeenCalled();
    expect(registryMocks.removeRegistryEntry).not.toHaveBeenCalled();
  });

  it.each([
    { idleHours: 1, maxAgeDays: 0 },
    { idleHours: 0, maxAgeDays: 1 },
  ])("rechecks shared runtime expiry without another start (%j)", async (prune) => {
    const { acquireSandboxRuntimeUse, prepareSandboxRegistryClose } =
      await import("./registry-lifecycle.js");
    const { scheduleSandboxPrune } = await import("./prune.js");
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const gateway = prepareSandboxRegistryClose();
    const held = await acquireSandboxRuntimeUse({ scopeKey: "shared" });
    configMocks.getRuntimeConfig.mockReturnValue({
      agents: { defaults: { sandbox: { mode: "all", prune } } },
    });
    registryMocks.readRegistry.mockResolvedValue({
      entries: [
        entry("shared-runtime", "main", {
          sessionKey: "shared",
          createdAtMs: Date.now() - 2 * 86_400_000,
        }),
      ],
    });
    try {
      scheduleSandboxPrune(() => {});
      await maybePruneSandboxes();
      expect(backendMocks.removeRuntime).not.toHaveBeenCalled();
      held[Symbol.dispose]();
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
      await expect.poll(() => backendMocks.removeRuntime.mock.calls.length).toBe(1);
      await gateway.drain();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      held[Symbol.dispose]();
      await gateway.drain();
      vi.useRealTimers();
    }
  });

  it("keeps an expired browser while its workspace is in use", async () => {
    const { acquireSandboxRuntimeUse } = await import("./registry-lifecycle.js");
    const browser = { ...browserEntry(), workspaceDir: "/synthetic/managed-workspace" };
    registryMocks.readRegistry.mockResolvedValue({ entries: [] });
    registryMocks.readBrowserRegistry.mockResolvedValue({ entries: [browser] });
    const cached = cacheBrowser();
    const held = await acquireSandboxRuntimeUse({ workspaceDir: browser.workspaceDir });
    try {
      await maybePruneSandboxes(pruneConfig);
      expectBrowserRetained(cached);
    } finally {
      held[Symbol.dispose]();
    }
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6 * 60 * 1000);
    await maybePruneSandboxes(pruneConfig);
    expect(backendMocks.removeRuntime).toHaveBeenCalledOnce();
  });

  it("rejects hosted custody released during registry inspection before runtime removal", async () => {
    const root = roots.make("sandbox-prune-custody-");
    await withEnvAsync({ OPENCLAW_STATE_DIR: root }, async () => {
      const owner = acquireSandboxGatewayOwner(root);
      const { assertCurrent } = await captureSandboxStateOwner();
      const registryRead = createEnteredGate();
      const staleRegistry = await registryMocks.readRegistry();
      registryMocks.readRegistry.mockImplementationOnce(async () => {
        await registryRead.wait();
        return staleRegistry;
      });
      const pruning = maybePruneSandboxes(pruneConfig, assertCurrent);
      try {
        await awaitGateBeforeSettlement(
          registryRead.entered,
          pruning,
          "Pruning skipped registry inspection",
        );
        owner.release();
        registryRead.release();
        const result = await pruning.catch((error: unknown) => error);
        expect(backendMocks.removeRuntime).not.toHaveBeenCalled();
        expect(registryMocks.removeRegistryEntry).not.toHaveBeenCalled();
        expect(result).toMatchObject({ code: "GATEWAY_STATE_OWNER_REQUIRED" });
      } finally {
        registryRead.release();
        await pruning.catch(() => {});
        owner.release();
      }
    });
  });

  it.each([false, true])("uses the owning prune policy (shared=%s)", async (shared) => {
    configMocks.getRuntimeConfig.mockReturnValue({
      agents: {
        defaults: {
          sandbox: { mode: "all", prune: { idleHours: shared ? 24 : 1, maxAgeDays: 0 } },
        },
        entries: {
          main: { sandbox: { prune: { idleHours: 1, maxAgeDays: 0 } } },
          work: { sandbox: { prune: { idleHours: 24, maxAgeDays: 0 } } },
        },
      },
    });
    registryMocks.readRegistry.mockResolvedValue({
      entries: shared
        ? [entry("shared-runtime", "main", { sessionKey: "shared" })]
        : [entry("main-container", "main"), entry("work-container", "work")],
    });
    registryMocks.readBrowserRegistry.mockResolvedValue({
      entries: shared
        ? []
        : [
            { ...entry("main-browser", "main"), cdpPort: 9222 },
            { ...entry("work-browser", "work"), cdpPort: 9223 },
          ],
    });
    await maybePruneSandboxes();
    expect(
      backendMocks.removeRuntime.mock.calls.map(([params]) => params.entry.containerName),
    ).toEqual(shared ? [] : ["main-container", "main-browser"]);
    expect(backendMocks.removeRuntime.mock.calls.map(([params]) => params.agentId)).toEqual(
      shared ? [] : ["main", "main"],
    );
    if (!shared) {
      expect(registryMocks.removeRegistryEntry).toHaveBeenCalledExactlyOnceWith("main-container");
      expect(registryMocks.removeBrowserRegistryEntry).toHaveBeenCalledExactlyOnceWith(
        "main-browser",
      );
    }
  });

  it.each(["orphan recovery", "runtime removal", "invalid timestamp"])(
    "settles registry cleanup after %s",
    async (scenario) => {
      const name = scenario === "invalid timestamp" ? "sandbox-out-of-range" : "sandbox-1";
      registryMocks.readRegistry.mockResolvedValue({
        entries: [
          entry(
            name,
            "main",
            scenario === "invalid timestamp"
              ? { createdAtMs: Date.now(), lastUsedAtMs: Number.MAX_SAFE_INTEGER }
              : {},
          ),
        ],
      });
      if (scenario === "orphan recovery") {
        persistentExecMocks.recoverSandboxPersistentExecOrphans.mockRejectedValueOnce(
          new Error("original Docker daemon unavailable"),
        );
      } else if (scenario === "runtime removal") {
        backendMocks.removeRuntime.mockRejectedValueOnce(new Error("docker rm failed"));
      }
      await maybePruneSandboxes(pruneConfig);
      if (scenario === "runtime removal") {
        expect(registryMocks.removeRegistryEntry).not.toHaveBeenCalled();
      } else {
        expect(backendMocks.removeRuntime).toHaveBeenCalledTimes(1);
        expect(registryMocks.removeRegistryEntry).toHaveBeenCalledWith(name);
      }
      const error =
        scenario === "runtime removal"
          ? "Sandbox maintenance failed for sandbox-1: docker rm failed"
          : "Sandbox stream allocation cleanup failed: original Docker daemon unavailable";
      if (scenario !== "invalid timestamp") {
        expect(runtimeMocks.error).toHaveBeenCalledWith(error);
      }
    },
  );
});

it.each(["prune", "management"] as const)(
  "retains browser custody until %s cleanup can retry",
  async (mode) => {
    registryMocks.readRegistry.mockResolvedValue({ entries: [] });
    registryMocks.readBrowserRegistry.mockResolvedValue({
      entries: [{ ...browserEntry("stale-entry-image"), backendId: undefined }],
    });
    const cached = cacheBrowser();
    using lifetime = new DisposableStack();
    const finished = cacheBrowser(lifetime);
    lifetime.dispose();
    const remove = () =>
      mode === "prune"
        ? maybePruneSandboxes(pruneConfig)
        : management.removeSandboxBrowserContainer("browser-1");
    bridgeMocks.stopBrowserBridgeServer.mockRejectedValueOnce(new Error("bridge cleanup failed"));
    if (mode === "prune") {
      await remove();
      expect(runtimeMocks.error).toHaveBeenCalledWith(
        "Sandbox maintenance failed for browser-1: bridge cleanup failed",
      );
    } else {
      await expect(remove()).rejects.toThrow("bridge cleanup failed");
    }
    expectBrowserRetained(cached);
    expect(BROWSER_BRIDGES.get(lifetime)).toBe(finished);
    const order: string[] = [];
    for (const [name, mock] of [
      ["bridge", bridgeMocks.stopBrowserBridgeServer],
      ["runtime", backendMocks.removeRuntime],
      ["registry", registryMocks.removeBrowserRegistryEntry],
    ] as const) {
      mock.mockImplementation(async () => {
        order.push(name);
      });
    }
    using clock = vi.spyOn(Date, "now");
    clock.mockReturnValue(Date.now() + 6 * 60 * 1000);
    await expect(remove()).resolves.toBeUndefined();
    expect(order).toEqual(["bridge", "bridge", "runtime", "registry"]);
    expect(BROWSER_BRIDGES.has("agent:coder:main")).toBe(false);
    expect(BROWSER_BRIDGES.has(lifetime)).toBe(false);
    expect(backendMocks.removeRuntime).toHaveBeenCalledOnce();
    expect(registryMocks.removeBrowserRegistryEntry).toHaveBeenCalledOnce();
    if (mode === "management") {
      expect(backendMocks.removeRuntime.mock.calls[0]?.[0]).toMatchObject({
        entry: {
          containerName: "browser-1",
          configLabelKind: "BrowserImage",
          runtimeLabel: "browser-1",
          backendId: "docker",
        },
      });
      expect(registryMocks.removeBrowserRegistryEntry).toHaveBeenCalledWith("browser-1");
    }
  },
);

it("lists browser image metadata with the BrowserImage label", async () => {
  registryMocks.readBrowserRegistry.mockResolvedValue({
    entries: [browserEntry("stale-entry-image")],
  });
  const results = await management.listSandboxBrowsers();
  expect(backendMocks.describeRuntime.mock.calls[0]?.[0]).toMatchObject({
    agentId: "coder",
    entry: { configLabelKind: "BrowserImage" },
  });
  expect(results).toMatchObject([
    { image: "openclaw-sandbox-browser:trixie-slim", running: true, imageMatch: true },
  ]);
});

it.each(["prune", "management"] as const)(
  "preserves unavailable backend custody during %s",
  async (mode) => {
    registryMocks.readRegistry.mockResolvedValue({
      entries: [
        entry("openshell-1", "coder", {
          backendId: "openshell",
          runtimeLabel: "openshell-1",
          image: "openclaw",
        }),
      ],
    });
    const message =
      'Sandbox backend "openshell" is unavailable; enable its plugin before removing this runtime.';
    if (mode === "prune") {
      await maybePruneSandboxes(pruneConfig);
      expect(runtimeMocks.error).toHaveBeenCalledWith(
        `Sandbox maintenance failed for openshell-1: ${message}`,
      );
    } else {
      await expect(management.removeSandboxContainer("openshell-1")).rejects.toThrow(message);
    }
    expect(registryMocks.removeRegistryEntry).not.toHaveBeenCalled();
  },
);
