import { getRuntimeConfig } from "../../config/config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { observeDiagnosticsTimelinePhases } from "../../infra/diagnostics-timeline.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { defaultRuntime } from "../../runtime.js";
import type { WorkspaceStateGuard } from "../workspace-state-store.worker-contract.js";
import { getSandboxBackendManager, usesSandboxRuntimeReservations } from "./backend.js";
import { stopCachedBrowserBridgesForContainer } from "./browser-bridges.js";
import { resolveSandboxConfigForAgent } from "./config.js";
import { SandboxContainerEngineNotFoundError } from "./container-engine.js";
import { withSandboxContainerLifecycle } from "./container-lifecycle.js";
import { hasActiveContainerUsage } from "./container-usage.js";
import { dockerSandboxBackendManager, podmanSandboxBackendManager } from "./docker-backend.js";
import {
  maybeRunSandboxRegistryHousekeeping,
  startSandboxRegistryHousekeeping,
  withSandboxRuntimePrune,
  type SandboxPruneCursor,
} from "./registry-lifecycle.js";
import {
  assertSandboxRegistryRetirementCurrent,
  readBrowserRegistry,
  readRegistry,
  readRegistryEntry,
  readSharedWorkspaceMigrations,
  removeSandboxRegistryGeneration,
  removeSandboxRegistryRuntime,
  updateRegistry,
  withSandboxRegistryEntryLock,
  type SandboxRegistryEntry,
} from "./registry.js";
import {
  sameSandboxRegistryGeneration,
  shouldPruneSandboxRegistryEntry,
  type SandboxRegistryPrune,
} from "./registry.kernel.js";
import type { SharedWorkspaceRuntime } from "./shared-workspace-migration.types.js";
import { resolveSandboxAgentId } from "./shared.js";
import { captureSandboxStateOwner } from "./state-owner.js";

const IDLE_STOP_MS = 15 * 60 * 1000;
const MAX_IDLE_STOPS_PER_PASS = 32;

function isLegacyContainerRuntime(entry: SandboxRegistryEntry): boolean {
  const backend = entry.backendId ?? "docker";
  return entry.workspaceLayoutVersion !== 1 && (backend === "docker" || backend === "podman");
}

function isAdmittedPruneGeneration(current: SandboxRegistryEntry, expected: SandboxRegistryEntry) {
  const { runtimeState: _currentState, ...currentGeneration } = current;
  const { runtimeState: _expectedState, ...expectedGeneration } = expected;
  return sameSandboxRegistryGeneration(currentGeneration, expectedGeneration);
}

type LegacyPruneAdmission = (runtime: SharedWorkspaceRuntime) => Promise<string>;

function shouldStopIdleContainer(entry: SandboxRegistryEntry, now: number): boolean {
  return (
    (entry.backendId === undefined ||
      entry.backendId === "docker" ||
      entry.backendId === "podman") &&
    (entry.runtimeState === undefined || entry.runtimeState === "ready") &&
    entry.idleStoppedAtLastUsedMs !== entry.lastUsedAtMs &&
    now - entry.lastUsedAtMs > IDLE_STOP_MS
  );
}

async function pruneSandboxRegistryEntries<TEntry extends SandboxRegistryEntry>(params: {
  kind: "container" | "browser";
  legacyPruningReady: boolean;
  admitLegacy?: (entry: TEntry) => Promise<string>;
  config: OpenClawConfig;
  guard?: WorkspaceStateGuard;
  assertCurrent?: () => void;
  entries: TEntry[];
  startAfter?: string;
  canStopIdle?: () => boolean;
  remove: (
    entry: TEntry,
    prune: SandboxRegistryPrune,
    assertPruneCurrent: () => void,
    legacyRuntimeId?: string,
  ) => Promise<void>;
  stopIdle?: (
    entry: TEntry,
    prune: SandboxRegistryPrune,
    assertCurrent: () => void,
    legacyRuntimeId?: string,
  ) => Promise<void>;
}) {
  using phases = observeDiagnosticsTimelinePhases("attempt.setup.sandbox.prune.registry_read");
  const now = Date.now();
  params.assertCurrent?.();
  const startAfter = params.startAfter;
  const start = startAfter
    ? Math.max(
        0,
        params.entries.findIndex((entry) => entry.containerName > startAfter),
      )
    : 0;
  for (let offset = 0; offset < params.entries.length; offset++) {
    const entry = params.entries[(start + offset) % params.entries.length]!;
    if (!params.legacyPruningReady && !params.admitLegacy && isLegacyContainerRuntime(entry)) {
      continue;
    }
    const prune = {
      ...(entry.sessionKey.startsWith("worktree-dependencies:")
        ? { idleHours: 0, maxAgeDays: 0 }
        : resolveSandboxConfigForAgent(params.config, resolveSandboxAgentId(entry.sessionKey))
            .prune),
      now,
    };
    const retire = shouldPruneSandboxRegistryEntry(entry, prune)
      ? params.remove
      : shouldStopIdleContainer(entry, now) && params.canStopIdle?.() !== false
        ? params.stopIdle
        : undefined;
    if (!retire) {
      continue;
    }
    try {
      phases.mark("attempt.setup.sandbox.prune.retire");
      await withSandboxRuntimePrune(entry, async (assertPruneCurrent) => {
        if (
          isLegacyContainerRuntime(entry) &&
          (await readSharedWorkspaceMigrations(undefined, false, { current: true })).some(
            (migration) =>
              migration.kind === params.kind &&
              migration.containerName === entry.containerName &&
              migration.createdAtMs === entry.createdAtMs,
          )
        ) {
          return;
        }
        params.assertCurrent?.();
        assertPruneCurrent();
        if (retire === params.remove && entry.workspaceDir) {
          const { protectSharedWorkspaceFiles } = await import("./shared-workspace-files.js");
          await protectSharedWorkspaceFiles({
            config: params.config,
            workspaces: [entry],
            guard: params.guard,
            assertCurrent: params.assertCurrent,
          });
        }
        const legacyRuntimeId =
          !params.legacyPruningReady && isLegacyContainerRuntime(entry)
            ? await params.admitLegacy?.(entry)
            : undefined;
        assertPruneCurrent();
        await retire(entry, prune, assertPruneCurrent, legacyRuntimeId);
      });
      params.assertCurrent?.();
    } catch (error) {
      params.assertCurrent?.();
      const message =
        error instanceof Error
          ? error.message
          : typeof error === "string"
            ? error
            : JSON.stringify(error);
      defaultRuntime.error?.(
        `Sandbox maintenance failed for ${entry.containerName}: ${message ?? "unknown error"}`,
      );
    }
  }
}

async function pruneSandboxContainers(
  config: OpenClawConfig,
  guard: WorkspaceStateGuard,
  entries: SandboxRegistryEntry[],
  cursor: SandboxPruneCursor,
  legacyPruningReady: boolean,
  admitLegacy?: LegacyPruneAdmission,
) {
  const assertCurrent = guard.beforeLegacyApply;
  let idleStops = 0;
  let dockerMissing = false;
  await pruneSandboxRegistryEntries({
    kind: "container",
    legacyPruningReady,
    admitLegacy: admitLegacy ? (entry) => admitLegacy({ kind: "container", entry }) : undefined,
    config,
    guard,
    assertCurrent,
    entries,
    startAfter: cursor.afterContainerName,
    canStopIdle: () => idleStops < MAX_IDLE_STOPS_PER_PASS,
    stopIdle: (entry, prune, assertPruneCurrent, legacyRuntimeId) => {
      return withSandboxRegistryEntryLock(entry, () =>
        withSandboxContainerLifecycle(entry.containerName, undefined, async () => {
          const current = await readRegistryEntry(entry.containerName);
          assertCurrent?.();
          assertPruneCurrent();
          if (
            !current ||
            (!legacyPruningReady &&
              isLegacyContainerRuntime(current) &&
              !isAdmittedPruneGeneration(current, entry)) ||
            !shouldStopIdleContainer(current, prune.now) ||
            hasActiveContainerUsage(current)
          ) {
            return;
          }
          const assertStopCurrent = () => {
            assertCurrent?.();
            assertPruneCurrent();
            assertSandboxRegistryRetirementCurrent("container", current);
            if (hasActiveContainerUsage(current)) {
              throw new Error("Sandbox runtime still owns an active command");
            }
          };
          const { hasSandboxPersistentExecCustody } = await import("./persistent-exec.js");
          if (await hasSandboxPersistentExecCustody({ containerName: current.containerName })) {
            return;
          }
          assertStopCurrent();
          const manager =
            current.backendId === "podman"
              ? podmanSandboxBackendManager
              : dockerSandboxBackendManager;
          idleStops++;
          cursor.afterContainerName = current.containerName;
          await manager.stopRuntime(current, assertStopCurrent, guard.prepareHost, legacyRuntimeId);
          await updateRegistry(
            { ...current, idleStoppedAtLastUsedMs: current.lastUsedAtMs },
            {
              ...guard,
              beforeLegacyApply: assertStopCurrent,
            },
          );
        }),
      );
    },
    remove: (entry, prune, assertPruneCurrent, legacyRuntimeId) => {
      const assertRemovalCurrent = () => {
        assertCurrent?.();
        assertPruneCurrent();
      };
      if (entry.sessionKey.startsWith("worktree-dependencies:")) {
        return import("./dependency-template.js").then(({ retireSandboxDependencyBuilder }) =>
          retireSandboxDependencyBuilder(
            entry,
            assertRemovalCurrent,
            true,
            undefined,
            guard,
            legacyRuntimeId,
          ),
        );
      }
      return removeSandboxRegistryRuntime(
        entry,
        async (current) => {
          if (
            current.workspaceDir !== entry.workspaceDir ||
            (!legacyPruningReady &&
              isLegacyContainerRuntime(current) &&
              !isAdmittedPruneGeneration(current, entry))
          ) {
            throw new Error("Sandbox changed during workspace preparation. Retry cleanup.");
          }
          using _ = observeDiagnosticsTimelinePhases("attempt.setup.sandbox.prune.backend_remove");
          const backendId = current.backendId ?? "docker";
          const manager = getSandboxBackendManager(backendId);
          if (!manager) {
            throw new Error(
              `Sandbox backend "${backendId}" is unavailable; enable its plugin before removing this runtime.`,
            );
          }
          await guard.prepareHost?.();
          assertRemovalCurrent();
          const removal = {
            entry: current,
            config,
            agentId: resolveSandboxAgentId(current.sessionKey),
          };
          if (legacyRuntimeId) {
            const containerManager =
              backendId === "podman" ? podmanSandboxBackendManager : dockerSandboxBackendManager;
            await containerManager.removeRuntime(removal, {
              id: legacyRuntimeId,
              assertCurrent: assertRemovalCurrent,
            });
          } else {
            await manager.removeRuntime(removal);
          }
          assertRemovalCurrent();
        },
        {
          reserveRuntime: usesSandboxRuntimeReservations(entry.backendId ?? "docker"),
          prune,
          guard: { ...guard, beforeLegacyApply: assertRemovalCurrent },
          preservePersistentExecs: true,
        },
      ).catch((error: unknown) => {
        if (
          !(error instanceof SandboxContainerEngineNotFoundError) ||
          error.engineId !== "docker"
        ) {
          throw error;
        }
        dockerMissing = true;
      });
    },
  });
  if (dockerMissing && !cursor.dockerCleanupDeferred) {
    defaultRuntime.error?.(
      'Sandbox maintenance deferred: Docker is not in PATH. Expired Docker containers remain registered; cleanup resumes when the "docker" command is available.',
    );
  }
  cursor.dockerCleanupDeferred = dockerMissing;
}

async function pruneSandboxBrowsers(
  config: OpenClawConfig,
  legacyPruningReady: boolean,
  assertCurrent?: () => void,
  guard?: WorkspaceStateGuard,
  admitLegacy?: LegacyPruneAdmission,
) {
  await pruneSandboxRegistryEntries({
    kind: "browser",
    legacyPruningReady,
    admitLegacy: admitLegacy ? (entry) => admitLegacy({ kind: "browser", entry }) : undefined,
    config,
    guard,
    assertCurrent,
    entries: (await readBrowserRegistry()).entries,
    remove: async (entry, prune, assertPruneCurrent, legacyRuntimeId) => {
      const assertRemovalCurrent = () => {
        assertCurrent?.();
        assertPruneCurrent();
      };
      using phases = observeDiagnosticsTimelinePhases("attempt.setup.sandbox.prune.browser_lock");
      await withSandboxRegistryEntryLock({ ...entry, backendId: "docker" }, async () => {
        phases.mark("attempt.setup.sandbox.prune.browser_read");
        assertRemovalCurrent();
        const current = (await readBrowserRegistry()).entries.find(
          (candidate) => candidate.containerName === entry.containerName,
        );
        assertRemovalCurrent();
        if (
          !current ||
          current.workspaceDir !== entry.workspaceDir ||
          (!legacyPruningReady &&
            isLegacyContainerRuntime(current) &&
            !isAdmittedPruneGeneration(current, entry)) ||
          !shouldPruneSandboxRegistryEntry(current, prune)
        ) {
          return;
        }
        try {
          phases.mark("attempt.setup.sandbox.prune.browser_authority");
          assertSandboxRegistryRetirementCurrent("browser", entry);
        } catch {
          return;
        }
        phases.mark("attempt.setup.sandbox.prune.browser_bridge_stop");
        await guard?.prepareHost?.();
        assertRemovalCurrent();
        await stopCachedBrowserBridgesForContainer(current.containerName, assertRemovalCurrent);
        assertRemovalCurrent();
        phases.mark("attempt.setup.sandbox.prune.browser_remove");
        await guard?.prepareHost?.();
        assertRemovalCurrent();
        await dockerSandboxBackendManager.removeRuntime(
          {
            entry: {
              ...current,
              backendId: "docker",
              runtimeLabel: current.containerName,
              configLabelKind: "Image",
            },
            config,
            agentId: resolveSandboxAgentId(current.sessionKey),
          },
          legacyRuntimeId
            ? { id: legacyRuntimeId, assertCurrent: assertRemovalCurrent }
            : undefined,
        );
        assertRemovalCurrent();
        phases.mark("attempt.setup.sandbox.prune.browser_registry_remove");
        await removeSandboxRegistryGeneration("browser", current, assertRemovalCurrent, {}, guard);
        assertRemovalCurrent();
      });
    },
  });
}

export async function runSandboxPrune(
  assertHost: () => void,
  cursor: SandboxPruneCursor,
  capturedOwner?: Awaited<ReturnType<typeof captureSandboxStateOwner>>,
): Promise<void> {
  assertHost();
  const owner = capturedOwner ?? (await captureSandboxStateOwner());
  if (capturedOwner) {
    await capturedOwner.prepareCurrent();
  }
  const assertCurrent = () => {
    assertHost();
    owner.assertCurrent();
  };
  assertCurrent();
  await pruneSandboxes(cursor, undefined, assertCurrent, assertCurrent, {
    stateOwnerPath: owner.stateOwnerPath,
    prepareHost: owner.prepareCurrent,
  });
}

export function scheduleSandboxPrune(
  assertHost: () => void,
  request = false,
  capturedOwner?: Awaited<ReturnType<typeof captureSandboxStateOwner>>,
): void {
  startSandboxRegistryHousekeeping(
    (cursor) => runSandboxPrune(assertHost, cursor, capturedOwner),
    (error) => defaultRuntime.error?.(`Sandbox prune failed: ${formatErrorMessage(error)}`),
    undefined,
    request,
  );
}

export async function maybePruneSandboxes(
  config?: OpenClawConfig,
  assertCurrent?: () => void,
  assertHost?: () => void,
) {
  assertCurrent?.();
  return maybeRunSandboxRegistryHousekeeping((cursor) =>
    pruneSandboxes(cursor, config, assertCurrent, assertHost),
  );
}

async function pruneSandboxes(
  cursor: SandboxPruneCursor,
  config?: OpenClawConfig,
  assertCurrent?: () => void,
  assertHost?: () => void,
  prepared?: WorkspaceStateGuard,
) {
  using phases = observeDiagnosticsTimelinePhases("attempt.setup.sandbox.prune.import");
  try {
    const currentConfig = config ?? getRuntimeConfig();
    const workspaceGuard = { ...prepared, assertHost, beforeLegacyApply: assertCurrent };
    const { entries: initialEntries } = await readRegistry();
    const { runSharedSandboxWorkspaceRepair, createSharedSandboxWorkspacePruneAdmission } =
      await import("./workspace-layout.js");
    let registryMayHaveChanged = true;
    let legacyPruningReady = false;
    let admitLegacy: LegacyPruneAdmission | undefined;
    try {
      const workspaceRepair = await runSharedSandboxWorkspaceRepair({
        config: currentConfig,
        containerEntries: initialEntries,
        guard: workspaceGuard,
        assertCurrent: () => {
          assertHost?.();
          assertCurrent?.();
        },
        cursor,
      });
      registryMayHaveChanged = workspaceRepair.registryMayHaveChanged;
      legacyPruningReady = !workspaceRepair.pending;
      if (workspaceRepair.pendingRoots) {
        admitLegacy = createSharedSandboxWorkspacePruneAdmission({
          config: currentConfig,
          roots: workspaceRepair.pendingRoots,
          guard: workspaceGuard,
          assertCurrent: () => {
            assertHost?.();
            assertCurrent?.();
          },
        });
      }
      for (const warning of workspaceRepair.warnings) {
        defaultRuntime.error?.(`${warning} Run openclaw doctor --fix to retry.`);
      }
    } catch (error) {
      assertHost?.();
      assertCurrent?.();
      defaultRuntime.error?.(
        `Some shared workspaces still need preparation. ${formatErrorMessage(error)}. After resolving the issue, run openclaw doctor --fix to retry.`,
      );
    }
    const { runRetainedSharedWorkspacePrune } =
      await import("./shared-workspace-retained-cleanup.js");
    await runRetainedSharedWorkspacePrune(currentConfig, workspaceGuard, cursor);
    const { recoverSandboxPersistentExecOrphans } = await import("./persistent-exec.js");
    const entries = registryMayHaveChanged ? (await readRegistry()).entries : initialEntries;
    try {
      phases.mark("attempt.setup.sandbox.prune.orphan_recovery");
      await recoverSandboxPersistentExecOrphans(entries);
    } catch (error) {
      defaultRuntime.error?.(
        `Sandbox stream allocation cleanup failed: ${formatErrorMessage(error)}`,
      );
    }
    phases.mark("attempt.setup.sandbox.prune.containers");
    await pruneSandboxContainers(
      currentConfig,
      { ...prepared, assertHost, beforeLegacyApply: assertCurrent },
      entries,
      cursor,
      legacyPruningReady,
      admitLegacy,
    );
    assertCurrent?.();
    phases.mark("attempt.setup.sandbox.prune.browsers");
    await pruneSandboxBrowsers(
      currentConfig,
      legacyPruningReady,
      assertCurrent,
      prepared,
      admitLegacy,
    );
    assertCurrent?.();
  } catch (error) {
    assertCurrent?.();
    const message =
      error instanceof Error
        ? error.message
        : typeof error === "string"
          ? error
          : JSON.stringify(error);
    defaultRuntime.error?.(`Sandbox prune failed: ${message ?? "unknown error"}`);
  }
}
