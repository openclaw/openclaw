import { observeDiagnosticsTimelinePhases } from "../../infra/diagnostics-timeline.js";
import type { AdmittedRunOperatorAuthority } from "../admitted-run-context.js";
import { computeSandboxConfigHash } from "./config-hash.js";
import { SANDBOX_DOCKER_CREATE_ARGS_EPOCH } from "./constants.js";
import { allocateSandboxContainer } from "./container-allocation.js";
import {
  DOCKER_SANDBOX_ENGINE,
  execContainer,
  execContainerRaw,
  type ExecContainerRawOptions,
  type ExecDockerRawResult,
  type SandboxContainerEngine,
  type SandboxContainerEngineTarget,
} from "./container-engine.js";
import {
  assertSharedDockerAbsent,
  assertSharedDockerIdentity,
  containerState,
  recordedPodmanContainerState,
} from "./container-inspect.js";
import {
  admitSandboxContainerSource,
  bindSandboxContainerSource,
  releaseSandboxContainerSource,
  withSandboxContainerLifecycle,
  type ContainerSourceLease,
} from "./container-lifecycle.js";
import { handleHotSandboxConfigMismatch } from "./current-config.js";
import type { InspectedSandboxMount } from "./docker-mount-source.js";
import { throwAfterPartialSandboxCleanup } from "./docker-partial-cleanup.js";
import {
  sandboxInspectionSignal,
  verifyDockerDaemon,
  dockerPersistentTargetFromEngineTarget,
  dockerPersistentTargetToEngineTarget,
} from "./docker-persistent-target.js";
import {
  compareSandboxMountPlan,
  assertSharedSandboxMountPlan,
  prepareSandboxMountPlan,
  type SandboxMountPlan,
} from "./mount-plan.js";
import { getBlockedNetworkModeReason } from "./network-mode.js";
import type { DockerPersistentExecTarget } from "./persistent-exec.types.js";
import {
  assertPodmanSandboxTarget,
  bindPodmanSandboxEngine,
  resolvePodmanSandboxConfigHash,
  resolvePodmanSandboxContainerPrefix,
  resolvePodmanSandboxRuntimeInfo,
} from "./podman-runtime.js";
import { resolvePodmanUnsyncedRootArgs } from "./podman-unsynced-root.js";
import {
  completeSandboxRegistryReservation,
  readRegistryEntry,
  removeSandboxRegistryGeneration,
  updateRegistry,
} from "./registry.js";
import { resolveDockerEnvPolicyEpoch } from "./sanitize-env-vars.js";
import { buildSandboxContainerName, sandboxContainerSlug } from "./shared.js";
import type { SandboxConfig } from "./types.js";
import { validateSandboxBindsBeforeRestart } from "./validate-sandbox-security.js";
import { SANDBOX_MOUNT_FORMAT_VERSION } from "./workspace-mounts.js";

export { allocateSandboxContainer, buildSandboxCreateArgs } from "./container-allocation.js";
export {
  formatDockerDaemonUnavailableError,
  isDockerDaemonUnavailable,
} from "./container-image.js";

export {
  DOCKER_SANDBOX_ENGINE,
  execContainer,
  execContainerRaw,
  PODMAN_SANDBOX_ENGINE,
} from "./container-engine.js";
export type {
  ExecDockerRawResult,
  SandboxContainerEngine,
  SandboxContainerEngineTarget,
} from "./container-engine.js";
export { bindPodmanSandboxEngine, validateSandboxContainerEngineTarget } from "./podman-runtime.js";
export {
  containerState,
  dockerContainerState,
  readDockerContainerLabel,
  readDockerContainerEnvVar,
  readDockerPort,
} from "./container-inspect.js";
export { resolveDockerEnvPolicyEpoch } from "./sanitize-env-vars.js";

export async function execDockerRaw(
  args: string[],
  opts?: ExecContainerRawOptions,
): Promise<ExecDockerRawResult> {
  return await execContainerRaw(DOCKER_SANDBOX_ENGINE, args, opts);
}

const HOT_CONTAINER_WINDOW_MS = 5 * 60 * 1000;

export async function execDocker(
  args: string[],
  opts?: ExecContainerRawOptions & { engine?: SandboxContainerEngine },
) {
  return await execContainer(opts?.engine ?? DOCKER_SANDBOX_ENGINE, args, opts);
}

type EnsureSandboxContainerParams = {
  workspaceSource?: "managed-worktree";
  assertCurrent?: () => void;
  operatorAuthority?: AdmittedRunOperatorAuthority;
  engine: SandboxContainerEngine;
  podmanTarget?: SandboxContainerEngineTarget;
  dockerDaemonId?: string;
  dockerTarget?: DockerPersistentExecTarget;
  scopeKey: string;
  workspaceDir: string;
  agentWorkspaceDir: string;
  skillsWorkspaceDir?: string;
  readOnlyResourceMounts?: Array<{ hostPath: string; containerPath: string }>;
  cfg: SandboxConfig;
  requireCurrentConfig?: boolean;
};

type SandboxContainerAllocation = {
  containerName: string;
  containerId: string;
  podmanTarget?: SandboxContainerEngineTarget;
  configHash: string | null;
  mountPlan: SandboxMountPlan;
  mounts?: readonly InspectedSandboxMount[];
  currentConfig: boolean;
};

export function resolveSandboxContainerName(
  engineId: SandboxContainerEngine["id"],
  cfg: Pick<EnsureSandboxContainerParams["cfg"], "scope" | "docker" | "workspaceAccess">,
  scopeKey: string,
): string {
  const slug = sandboxContainerSlug(cfg, scopeKey);
  const prefix =
    engineId === "podman"
      ? resolvePodmanSandboxContainerPrefix(cfg.docker.containerPrefix)
      : cfg.docker.containerPrefix;
  return buildSandboxContainerName(prefix, slug);
}

export function ensureSandboxContainer(
  params: EnsureSandboxContainerParams,
): Promise<SandboxContainerAllocation>;
export function ensureSandboxContainer<T>(
  params: EnsureSandboxContainerParams,
  prepare: (allocation: SandboxContainerAllocation) => Promise<T>,
): Promise<T>;
export async function ensureSandboxContainer<T>(
  params: EnsureSandboxContainerParams,
  prepare?: (allocation: SandboxContainerAllocation) => Promise<T>,
) {
  using phases = observeDiagnosticsTimelinePhases("attempt.setup.sandbox.backend.lifecycle_wait");
  const containerName = resolveSandboxContainerName(params.engine.id, params.cfg, params.scopeKey);

  return await withSandboxContainerLifecycle(
    containerName,
    params.cfg.scope === "shared" ? undefined : params.operatorAuthority,
    (source) => {
      phases[Symbol.dispose]();
      return ensureSandboxContainerLifecycle(params, containerName, source, prepare);
    },
  );
}

async function ensureSandboxContainerLifecycle<T>(
  params: EnsureSandboxContainerParams,
  containerName: string,
  source: ContainerSourceLease | undefined,
  prepare?: (allocation: SandboxContainerAllocation) => Promise<T>,
) {
  using phases = observeDiagnosticsTimelinePhases("attempt.setup.sandbox.backend.runtime_info");
  const configuredEngine = params.engine;
  const podmanRuntimeInfo =
    configuredEngine.id === "podman" ? await resolvePodmanSandboxRuntimeInfo() : undefined;
  if (podmanRuntimeInfo) {
    assertPodmanSandboxTarget(params.podmanTarget, podmanRuntimeInfo.target);
  }
  const engine = podmanRuntimeInfo
    ? {
        ...bindPodmanSandboxEngine(podmanRuntimeInfo.target),
        stateGuard: configuredEngine.stateGuard,
      }
    : configuredEngine;
  const stateGuard = engine.stateGuard && {
    assertHost: engine.stateGuard.assertHost,
    stateOwnerPath: engine.stateGuard.stateOwnerPath,
  };
  params.assertCurrent?.();
  phases.mark("attempt.setup.sandbox.backend.registry_read");
  let existingRegistryEntry = await readRegistryEntry(containerName);
  if (existingRegistryEntry?.retainedParent) {
    throw new Error(
      "This shared sandbox is retained for file recovery. Choose another container prefix.",
    );
  }
  if (
    engine.id === "docker" &&
    params.scopeKey === "shared" &&
    existingRegistryEntry &&
    !existingRegistryEntry.backendTarget &&
    (!existingRegistryEntry.dockerDaemonId ||
      existingRegistryEntry.dockerDaemonId !== params.dockerDaemonId)
  ) {
    throw new Error(
      "Cannot verify the original Docker daemon for this shared sandbox. Restore its live container and recreate by exact runtime name.",
    );
  }
  if (engine.id === "docker" && existingRegistryEntry?.backendTarget) {
    const recorded = dockerPersistentTargetFromEngineTarget(existingRegistryEntry.backendTarget);
    if (
      !params.dockerTarget ||
      recorded.endpoint !== params.dockerTarget.endpoint ||
      recorded.daemonId !== params.dockerTarget.daemonId
    ) {
      throw new Error(
        "The Docker sandbox belongs to a different daemon; restore its recorded target or explicitly recreate it.",
      );
    }
  }
  if (
    existingRegistryEntry?.runtimeState === "removing" ||
    existingRegistryEntry?.runtimeState === "removing-pending"
  ) {
    throw new Error(
      `Sandbox ${containerName} is being removed; retry after sandbox recreate completes.`,
    );
  }
  if (engine.id === "podman" && existingRegistryEntry) {
    if (!existingRegistryEntry.backendTarget) {
      throw Object.assign(
        new Error(
          `Podman sandbox runtime ${containerName} has no recorded engine target. Remove that unshipped runtime manually before recreating it.`,
        ),
        { code: "INVALID_CONFIG" },
      );
    }
    try {
      assertPodmanSandboxTarget(existingRegistryEntry.backendTarget, podmanRuntimeInfo!.target);
    } catch (error) {
      if (existingRegistryEntry.backendTarget.globalArgs.length === 0) {
        throw error;
      }
      const recordedEngine = bindPodmanSandboxEngine(existingRegistryEntry.backendTarget);
      phases.mark("attempt.setup.sandbox.backend.recorded_target_inspect");
      const recordedState = await recordedPodmanContainerState(recordedEngine, containerName);
      if (recordedState.exists) {
        throw error;
      }
      phases.mark("attempt.setup.sandbox.backend.stale_registry_remove");
      await removeSandboxRegistryGeneration(
        "container",
        existingRegistryEntry,
        params.assertCurrent,
        {},
        stateGuard,
      );
      existingRegistryEntry = null;
    }
  }
  phases.mark("attempt.setup.sandbox.backend.mount_prepare");
  const mountPlan = await prepareSandboxMountPlan({
    engine,
    workspaceDir: params.workspaceDir,
    workspaceSource: params.workspaceSource,
    assertCurrent: params.assertCurrent,
    agentWorkspaceDir: params.agentWorkspaceDir,
    skillsWorkspaceDir: params.skillsWorkspaceDir,
    workdir: params.cfg.docker.workdir,
    workspaceAccess: params.cfg.workspaceAccess,
    binds: params.cfg.docker.binds,
    tmpfs: params.cfg.docker.tmpfs,
    readOnlyResourceMounts: params.readOnlyResourceMounts,
  });
  phases.mark("attempt.setup.sandbox.backend.config_hash");
  const genericConfigHash = computeSandboxConfigHash({
    docker: params.cfg.docker,
    dockerEnvPolicyEpoch: resolveDockerEnvPolicyEpoch(params.cfg.docker.env),
    workspaceAccess: params.cfg.workspaceAccess,
    workspaceDir: params.workspaceDir,
    agentWorkspaceDir: params.agentWorkspaceDir,
    mountFormatVersion: SANDBOX_MOUNT_FORMAT_VERSION,
    createArgsEpoch: SANDBOX_DOCKER_CREATE_ARGS_EPOCH,
    managedMounts: mountPlan.binds,
  });
  const expectedHash =
    engine.id === "podman"
      ? resolvePodmanSandboxConfigHash({
          genericConfigHash,
          configuredUser: Boolean(params.cfg.docker.user),
          dockerTmpfsSource: params.cfg.dockerTmpfsSource,
        })
      : genericConfigHash;
  const start = async (rootIsReadOnly: boolean) => {
    const unsyncedRootArgs = rootIsReadOnly
      ? await resolvePodmanUnsyncedRootArgs(podmanRuntimeInfo?.volatileStorageConfigFile)
      : [];
    return execContainer(
      { ...engine, globalArgs: [...(engine.globalArgs ?? []), ...unsyncedRootArgs] },
      ["start", containerId],
      { assertCurrent: params.assertCurrent },
    );
  };
  const now = Date.now();
  const needsSetupReservation =
    Boolean(params.cfg.docker.setupCommand?.trim()) ||
    existingRegistryEntry?.runtimeState === "pending";
  phases.mark("attempt.setup.sandbox.backend.container_inspect");
  const sharedWorkspace = params.scopeKey === "shared" && params.cfg.workspaceAccess !== "rw";
  const sharedDocker = params.scopeKey === "shared" && engine.id === "docker";
  const inspection = sharedDocker
    ? sandboxInspectionSignal(params.operatorAuthority?.signal)
    : undefined;
  const state = await containerState(engine, containerName, {
    strict: needsSetupReservation || params.scopeKey === "shared",
    signal: inspection,
  });
  const checkDaemon = async (signal?: AbortSignal) => {
    const daemonId = params.dockerTarget?.daemonId ?? params.dockerDaemonId;
    if (sharedDocker && daemonId) {
      await verifyDockerDaemon(engine, daemonId, signal);
      params.assertCurrent?.();
    }
  };
  if (sharedDocker && !state.exists) {
    await assertSharedDockerAbsent(engine, existingRegistryEntry?.instanceId, inspection);
  }
  await checkDaemon(inspection);
  await assertSharedSandboxMountPlan(
    params,
    engine,
    mountPlan,
    state.exists ? state.mounts : undefined,
  );
  params.assertCurrent?.();
  phases.mark("attempt.setup.sandbox.backend.config_match");
  let containerId = state.exists ? state.id : "";
  const readOnlyRoot = state.exists && state.readOnlyRoot;
  let hasContainer = state.exists;
  let running = state.running;
  let currentHash: string | null = null;
  let hashMismatch = false;
  let registryEntry = existingRegistryEntry;
  if (state.exists) {
    if (registryEntry?.runtimeState === "pending") {
      throw new Error(
        `Sandbox ${containerName} setup did not complete. Inspect the retained container and preserve needed data before explicitly recreating it.`,
      );
    }
    if (sharedDocker) {
      assertSharedDockerIdentity(state, registryEntry, false);
    }
    currentHash = state.configHash ?? registryEntry?.configHash ?? null;
    hashMismatch = !currentHash || currentHash !== expectedHash;
    if (hashMismatch) {
      const lastUsedAtMs = registryEntry?.lastUsedAtMs;
      phases.mark("attempt.setup.sandbox.backend.persistent_import");
      const { hasSandboxPersistentExecCustody } = await import("./persistent-exec.js");
      phases.mark("attempt.setup.sandbox.backend.persistent_custody");
      const persistent = await hasSandboxPersistentExecCustody({ containerName, containerId });
      params.assertCurrent?.();
      const preserveForNetworkPolicy =
        getBlockedNetworkModeReason({
          network: params.cfg.docker.network,
          backend: engine.id,
          allowContainerNamespaceJoin: params.cfg.docker.dangerouslyAllowContainerNamespaceJoin,
          allowDangerousNetworkMode: params.cfg.dangerous_network_mode,
        }) === "podman_host_loopback";
      let isHot =
        preserveForNetworkPolicy ||
        persistent ||
        (running &&
          (typeof lastUsedAtMs !== "number" || now - lastUsedAtMs < HOT_CONTAINER_WINDOW_MS));
      if (isHot) {
        phases.mark("attempt.setup.sandbox.backend.mount_compare");
        const mounts = params.requireCurrentConfig
          ? "match"
          : await compareSandboxMountPlan({
              engine,
              containerName: containerId,
              plan: mountPlan,
              mounts: state.mounts,
            });
        if (
          mounts === "protected-mounts-added" &&
          !preserveForNetworkPolicy &&
          !persistent &&
          readOnlyRoot &&
          typeof lastUsedAtMs === "number" &&
          lastUsedAtMs < performance.timeOrigin
        ) {
          isHot = false;
        }
        params.assertCurrent?.();
        if (isHot) {
          handleHotSandboxConfigMismatch({
            containerName,
            scope: params.cfg.scope,
            sessionKey: params.scopeKey,
            mountsChanged: mounts !== "match",
            requireCurrentConfig: params.requireCurrentConfig,
          });
        }
      }
      if (!isHot) {
        params.assertCurrent?.();
        phases.mark("attempt.setup.sandbox.backend.container_replace");
        await checkDaemon();
        const removed = await execContainer(engine, ["rm", "-f", containerId], {
          allowFailure: true,
        });
        if (
          removed.code !== 0 &&
          !/no such (?:container|object)|does not exist/iu.test(removed.stderr)
        ) {
          throw new Error(`Sandbox replacement failed; custody retained: ${removed.stderr.trim()}`);
        }
        if (sharedDocker) {
          const signal = sandboxInspectionSignal(params.operatorAuthority?.signal);
          if ((await containerState(engine, containerName, { strict: true, signal })).exists) {
            throw new Error("Shared Docker sandbox removal is unconfirmed.");
          }
          await checkDaemon(signal);
        }
        releaseSandboxContainerSource(engine, containerName, containerId);
        hasContainer = false;
        running = false;
      }
    }
  }
  phases.mark("attempt.setup.sandbox.backend.registry_prepare");
  if (!hasContainer && sharedWorkspace && engine.id === "docker" && registryEntry) {
    const { hasSandboxPersistentExecCustody } = await import("./persistent-exec.js");
    if (await hasSandboxPersistentExecCustody({ containerName })) {
      throw new Error(
        `A sandbox stream still needs "${containerName}". Stop the watcher and finish cleanup before recreating this runtime.`,
      );
    }
  }
  if (
    !hasContainer &&
    sharedWorkspace &&
    registryEntry &&
    registryEntry.workspaceDir !== params.workspaceDir
  ) {
    await removeSandboxRegistryGeneration(
      "container",
      registryEntry,
      params.assertCurrent,
      {},
      stateGuard,
    );
    registryEntry = null;
  }
  const readyEntry = {
    containerName,
    ...(sharedDocker && hasContainer ? { instanceId: containerId } : {}),
    backendId: engine.id,
    ...(podmanRuntimeInfo ? { backendTarget: podmanRuntimeInfo.target } : {}),
    ...(params.dockerTarget
      ? { backendTarget: dockerPersistentTargetToEngineTarget(params.dockerTarget) }
      : {}),
    ...(params.dockerDaemonId ? { dockerDaemonId: params.dockerDaemonId } : {}),
    runtimeLabel: containerName,
    sessionKey: params.scopeKey,
    workspaceDir: registryEntry?.workspaceDir ?? params.workspaceDir,
    workspaceSource: registryEntry?.workspaceSource ?? params.workspaceSource,
    createdAtMs: registryEntry?.createdAtMs ?? now,
    lastUsedAtMs: now,
    image: params.cfg.docker.image,
    configLabelKind: "Image" as const,
    configHash: expectedHash,
  };
  const complete = async (configHash: string | null, currentConfig: boolean) => {
    const allocation = {
      containerName,
      containerId,
      ...(podmanRuntimeInfo ? { podmanTarget: podmanRuntimeInfo.target } : {}),
      configHash,
      mountPlan,
      mounts: hasContainer && state.exists ? state.mounts : undefined,
      currentConfig,
    };
    return prepare ? await prepare(allocation) : allocation;
  };
  if (!hasContainer) {
    let previous = registryEntry;
    const publishAllocation = async () => {
      const entry = needsSetupReservation
        ? { ...readyEntry, runtimeState: "pending" as const }
        : { ...readyEntry };
      if (sharedDocker) {
        await updateRegistry(entry, stateGuard, previous);
        previous = entry;
      } else {
        await updateRegistry(entry, stateGuard);
      }
    };
    if (params.workspaceSource === "managed-worktree" || needsSetupReservation) {
      params.assertCurrent?.();
      phases.mark("attempt.setup.sandbox.backend.registry_reserve");
      await publishAllocation();
    }
    let allocated = false;
    try {
      await checkDaemon();
      phases.mark("attempt.setup.sandbox.backend.container_allocate");
      containerId = await allocateSandboxContainer({
        engine,
        name: containerName,
        cfg: params.cfg.docker,
        dangerous_network_mode: params.cfg.dangerous_network_mode,
        dockerTmpfsSource: params.cfg.dockerTmpfsSource,
        workspaceDir: params.workspaceDir,
        workspaceAccess: params.cfg.workspaceAccess,
        agentWorkspaceDir: params.agentWorkspaceDir,
        scopeKey: params.scopeKey,
        configHash: expectedHash,
        mountPlan,
        podmanRuntimeInfo,
        assertCurrent: params.assertCurrent,
      });
      allocated = true;
      if (sharedDocker) {
        readyEntry.instanceId = containerId;
        readyEntry.lastUsedAtMs = Date.now();
        await publishAllocation();
        await checkDaemon();
      }
      if (source) {
        bindSandboxContainerSource({ engine, name: containerName, id: containerId, owner: source });
      }
      params.assertCurrent?.();
      phases.mark("attempt.setup.sandbox.backend.container_start");
      await start(params.cfg.docker.readOnlyRoot);
      const setupCommand = params.cfg.docker.setupCommand;
      if (setupCommand?.trim()) {
        params.assertCurrent?.();
        await checkDaemon();
        phases.mark("attempt.setup.sandbox.backend.setup_command");
        await execContainer(engine, ["exec", "-i", containerId, "/bin/sh", "-lc", setupCommand], {
          signal: params.operatorAuthority?.signal,
          assertCurrent: params.assertCurrent,
        });
      }
      params.assertCurrent?.();
      readyEntry.lastUsedAtMs = Date.now();
      phases.mark("attempt.setup.sandbox.backend.registry_publish");
      if (needsSetupReservation) {
        await completeSandboxRegistryReservation(readyEntry, false, stateGuard);
      } else if (!sharedDocker || params.workspaceSource === "managed-worktree") {
        await publishAllocation();
      }
      params.assertCurrent?.();
      return await complete(expectedHash, true);
    } catch (creationError) {
      if (!allocated) {
        throw creationError;
      }
      if (params.operatorAuthority?.signal?.aborted) {
        if (
          !sharedDocker &&
          params.workspaceSource !== "managed-worktree" &&
          !needsSetupReservation
        ) {
          phases.mark("attempt.setup.sandbox.backend.cancelled_registry_publish");
          await updateRegistry(readyEntry, stateGuard);
        }
        throw creationError;
      }
      await checkDaemon();
      phases.mark("attempt.setup.sandbox.backend.partial_cleanup");
      await throwAfterPartialSandboxCleanup({
        engine,
        containerName,
        containerId,
        creationError,
        onRemoved: () => releaseSandboxContainerSource(engine, containerName, containerId),
      });
    }
  } else {
    params.assertCurrent?.();
    phases.mark("attempt.setup.sandbox.backend.source_admission");
    if (
      await admitSandboxContainerSource({
        engine,
        name: containerName,
        id: containerId,
        running,
        source,
      })
    ) {
      running = false;
    }
    params.assertCurrent?.();
    if (!running) {
      validateSandboxBindsBeforeRestart(containerName, {
        ...params.cfg.docker,
        allowedSourceRoots: [params.workspaceDir, params.agentWorkspaceDir],
      });
      phases.mark("attempt.setup.sandbox.backend.container_start");
      await checkDaemon();
      await start(readOnlyRoot);
    }
  }
  phases.mark("attempt.setup.sandbox.backend.registry_publish");
  await updateRegistry(
    {
      ...readyEntry,
      lastUsedAtMs: Date.now(),
      configHash: hashMismatch ? (currentHash ?? undefined) : expectedHash,
    },
    stateGuard,
  );
  params.assertCurrent?.();
  return await complete(hashMismatch ? currentHash : expectedHash, !hashMismatch);
}
