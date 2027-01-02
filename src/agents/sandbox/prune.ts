import { getRuntimeConfig } from "../../config/config.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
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
  clearDockerIdleStop,
  containerState,
  DOCKER_SANDBOX_ENGINE,
  execContainer,
  pendingDockerIdleStop,
} from "./docker.js";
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
  removeSandboxRegistryGeneration,
  removeSandboxRegistryRuntime,
  updateRegistry,
  withSandboxRegistryEntryLock,
  type SandboxRegistryEntry,
} from "./registry.js";
import { shouldPruneSandboxRegistryEntry, type SandboxRegistryPrune } from "./registry.kernel.js";
import { resolveSandboxAgentId } from "./shared.js";
import { captureSandboxStateOwner } from "./state-owner.js";

const IDLE_STOP_MS = 15 * 60 * 1000;
const MAX_IDLE_STOPS_PER_PASS = 32;

function shouldStopIdleContainer(entry: SandboxRegistryEntry, now: number): boolean {
  return (
    (entry.backendId === undefined ||
      entry.backendId === "docker" ||
      entry.backendId === "podman") &&
    (entry.runtimeState === undefined || entry.runtimeState === "ready") &&
    now - entry.lastUsedAtMs > IDLE_STOP_MS &&
    (entry.idleStoppedAtLastUsedMs !== entry.lastUsedAtMs || Boolean(pendingDockerIdleStop(entry)))
  );
}

async function pruneSandboxRegistryEntries<TEntry extends SandboxRegistryEntry>(params: {
  config: OpenClawConfig;
  assertCurrent?: () => void;
  entries: TEntry[];
  startAfter?: string;
  canStopIdle?: (entry: TEntry) => boolean;
  remove: (
    entry: TEntry,
    prune: SandboxRegistryPrune,
    assertPruneCurrent: () => void,
  ) => Promise<void>;
  stopIdle?: (
    entry: TEntry,
    prune: SandboxRegistryPrune,
    assertCurrent: () => void,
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
    const prune = {
      ...(entry.sessionKey.startsWith("worktree-dependencies:")
        ? { idleHours: 0, maxAgeDays: 0 }
        : resolveSandboxConfigForAgent(params.config, resolveSandboxAgentId(entry.sessionKey))
            .prune),
      now,
    };
    const retire = shouldPruneSandboxRegistryEntry(entry, prune)
      ? params.remove
      : shouldStopIdleContainer(entry, now) && (params.canStopIdle?.(entry) ?? true)
        ? params.stopIdle
        : undefined;
    if (!retire) {
      continue;
    }
    try {
      phases.mark("attempt.setup.sandbox.prune.retire");
      await withSandboxRuntimePrune(entry, (assertPruneCurrent) =>
        retire(entry, prune, assertPruneCurrent),
      );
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
) {
  const assertCurrent = guard.beforeLegacyApply;
  let idleStops = 0;
  let dockerMissing = false;
  await pruneSandboxRegistryEntries({
    config,
    assertCurrent,
    entries,
    startAfter: cursor.afterContainerName,
    stopIdle: (entry, prune, assertPruneCurrent) => {
      if (idleStops >= MAX_IDLE_STOPS_PER_PASS) {
        return Promise.resolve();
      }
      return withSandboxRegistryEntryLock(entry, () =>
        withSandboxContainerLifecycle(entry.containerName, undefined, async () => {
          const current = await readRegistryEntry(entry.containerName);
          assertCurrent?.();
          assertPruneCurrent();
          if (
            !current ||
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
          const pending = pendingDockerIdleStop(current);
          await manager.stopRuntime(current, assertStopCurrent, guard.prepareHost, pending);
          if (pending) {
            clearDockerIdleStop(current);
            return;
          }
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
    remove: (entry, prune, assertPruneCurrent) => {
      const assertRemovalCurrent = () => {
        assertCurrent?.();
        assertPruneCurrent();
      };
      if (entry.sessionKey.startsWith("worktree-dependencies:")) {
        return import("./dependency-template.js").then(({ retireSandboxDependencyBuilder }) =>
          retireSandboxDependencyBuilder(entry, assertRemovalCurrent, true, undefined, guard),
        );
      }
      return removeSandboxRegistryRuntime(
        entry,
        async (current) => {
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
          await manager.removeRuntime({
            entry: current,
            config,
            agentId: resolveSandboxAgentId(current.sessionKey),
          });
          assertRemovalCurrent();
          clearDockerIdleStop(current);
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
  assertCurrent?: () => void,
  guard?: WorkspaceStateGuard,
) {
  await pruneSandboxRegistryEntries({
    config,
    assertCurrent,
    entries: (await readBrowserRegistry()).entries,
    canStopIdle: (entry) => Boolean(pendingDockerIdleStop(entry)),
    stopIdle: (entry, prune, assertPruneCurrent) =>
      withSandboxRegistryEntryLock({ ...entry, backendId: "docker" }, async () => {
        const { containerName } = entry;
        const pending = pendingDockerIdleStop(entry);
        if (!pending || hasActiveContainerUsage(entry)) {
          return;
        }
        const { hasSandboxPersistentExecCustody } = await import("./persistent-exec.js");
        if (await hasSandboxPersistentExecCustody({ containerName })) {
          return;
        }
        const current = (await readBrowserRegistry()).entries.find(
          (candidate) => candidate.containerName === containerName,
        );
        if (
          !current ||
          current.lastUsedAtMs !== entry.lastUsedAtMs ||
          !shouldStopIdleContainer(current, prune.now)
        ) {
          return;
        }
        const signal = AbortSignal.timeout(
          resolveTimeoutMs("sandbox.browser-idle-stop", 30_000, config),
        );
        const assertStopCurrent = () => {
          signal.throwIfAborted();
          assertCurrent?.();
          assertPruneCurrent();
          assertSandboxRegistryRetirementCurrent("browser", entry);
          if (hasActiveContainerUsage(entry) || pendingDockerIdleStop(current) !== pending) {
            throw new Error("Sandbox browser is no longer idle");
          }
        };
        assertStopCurrent();
        const state = await containerState(DOCKER_SANDBOX_ENGINE, containerName, {
          strict: true,
          includePaused: true,
          signal,
        });
        if (
          !state.exists ||
          !state.running ||
          state.paused ||
          state.id !== pending.id ||
          state.startedAt !== pending.startedAt
        ) {
          return;
        }
        await guard?.prepareHost?.();
        assertStopCurrent();
        const options = {
          signal,
          assertCurrent: assertStopCurrent,
          prepareCurrent: guard?.prepareHost,
        };
        const { stdout } = await execContainer(
          DOCKER_SANDBOX_ENGINE,
          [
            "exec",
            state.id,
            "/bin/sh",
            "-ec",
            'cdp=$(printf "%04X" "${OPENCLAW_BROWSER_CDP_PORT:?}"); ' +
              "viewer=; " +
              'if [ "$OPENCLAW_BROWSER_ENABLE_NOVNC" = 1 ] && [ "$OPENCLAW_BROWSER_HEADLESS" != 1 ]; then ' +
              'viewer=$(printf "%04X" "${OPENCLAW_BROWSER_NOVNC_PORT:?}"); fi; ' +
              "for table in /proc/net/tcp /proc/net/tcp6; do " +
              'if [ "$table" = /proc/net/tcp6 ] && [ ! -e "$table" ]; then continue; fi; ' +
              "while read -r slot addr peer state rest; do " +
              'case "$state:${addr##*:}" in "01:$cdp"|"01:$viewer") exit 0;; esac; ' +
              'done < "$table"; done; echo idle',
          ],
          options,
        );
        assertStopCurrent();
        if (stdout.trim() !== "idle") {
          return;
        }
        await racePromiseWithAbortSignal(
          () => stopCachedBrowserBridgesForContainer(containerName, assertStopCurrent),
          signal,
        );
        assertStopCurrent();
        await execContainer(DOCKER_SANDBOX_ENGINE, ["stop", state.id], options);
        assertStopCurrent();
        clearDockerIdleStop(current);
      }),
    remove: async (entry, prune, assertPruneCurrent) => {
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
        if (!current || !shouldPruneSandboxRegistryEntry(current, prune)) {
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
        await dockerSandboxBackendManager.removeRuntime({
          entry: {
            ...current,
            backendId: "docker",
            runtimeLabel: current.containerName,
            configLabelKind: "Image",
          },
          config,
          agentId: resolveSandboxAgentId(current.sessionKey),
        });
        assertRemovalCurrent();
        phases.mark("attempt.setup.sandbox.prune.browser_registry_remove");
        await removeSandboxRegistryGeneration("browser", current, assertRemovalCurrent, {}, guard);
        clearDockerIdleStop(current);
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
    const { recoverSandboxPersistentExecOrphans } = await import("./persistent-exec.js");
    const { entries } = await readRegistry();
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
    );
    assertCurrent?.();
    phases.mark("attempt.setup.sandbox.prune.browsers");
    await pruneSandboxBrowsers(currentConfig, assertCurrent, prepared);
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
