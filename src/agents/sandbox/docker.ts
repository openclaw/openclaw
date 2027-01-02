import { observeDiagnosticsTimelinePhases } from "../../infra/diagnostics-timeline.js";
import { recordWritableShellBind } from "../../state/restricted-shell-write.js";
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
import { containerState, recordedPodmanContainerState } from "./container-inspect.js";
import {
  admitSandboxContainerSource,
  bindSandboxContainerSource,
  releaseSandboxContainerSource,
  withSandboxContainerLifecycle,
  type ContainerSourceLease,
} from "./container-lifecycle.js";
import { handleHotSandboxConfigMismatch } from "./current-config.js";
import {
  assertDockerBindsCurrent,
  unverifiedDockerBind,
  type PinnedDockerBind,
  type InspectedSandboxMount,
} from "./docker-mount-source.js";
import { throwAfterPartialSandboxCleanup } from "./docker-partial-cleanup.js";
import {
  dockerPersistentTargetFromEngineTarget,
  dockerPersistentTargetToEngineTarget,
} from "./docker-persistent-target.js";
import { hashTextSha256 } from "./hash.js";
import { getSandboxHostPathPolicyKey } from "./host-paths.js";
import {
  compareSandboxMountPlan,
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
  removeRegistryEntry,
  type SandboxBrowserRegistryEntry,
  type SandboxRegistryEntry,
  updateRegistry,
} from "./registry.js";
import { sameSandboxRegistryGeneration } from "./registry.kernel.js";
import { resolveDockerEnvPolicyEpoch } from "./sanitize-env-vars.js";
import { buildSandboxContainerName, slugifySessionKey } from "./shared.js";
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

export async function execDocker(args: string[], opts?: ExecContainerRawOptions) {
  return await execContainer(DOCKER_SANDBOX_ENGINE, args, opts);
}

type EnsureSandboxContainerParams = {
  workspaceSource?: "managed-worktree";
  assertCurrent?: () => void;
  operatorAuthority?: AdmittedRunOperatorAuthority;
  engine: SandboxContainerEngine;
  podmanTarget?: SandboxContainerEngineTarget;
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
  cfg: Pick<EnsureSandboxContainerParams["cfg"], "scope" | "docker">,
  scopeKey: string,
): string {
  const slug = cfg.scope === "shared" ? "shared" : slugifySessionKey(scopeKey);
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

const refusedStarts = new Map<
  string,
  { entry: SandboxRegistryEntry; id: string; startedAt: string }
>();

export function pendingDockerIdleStop(entry: SandboxRegistryEntry) {
  const pending = refusedStarts.get(entry.containerName);
  if (pending && sameSandboxRegistryGeneration(entry, pending.entry)) {
    return pending;
  }
  return undefined;
}

export function clearDockerIdleStop(entry: SandboxRegistryEntry) {
  if (pendingDockerIdleStop(entry)) {
    refusedStarts.delete(entry.containerName);
  }
}

export async function checkDockerBindReceipts(
  name: string,
  state: Extract<Awaited<ReturnType<typeof containerState>>, { exists: true }>,
  files: readonly PinnedDockerBind[] = [],
  {
    started,
    tool,
    browser,
    previous = tool?.dockerBindReceipts,
  }: {
    started?: boolean;
    previous?: Record<string, string>;
    browser?: SandboxBrowserRegistryEntry;
    tool?: SandboxRegistryEntry;
  } = {},
) {
  const receipts: Record<string, string> = {};
  assertDockerBindsCurrent(files, state.mounts);
  for (const mount of state.mounts) {
    if (mount.type !== "bind" || !mount.writable) {
      continue;
    }
    const entry = hashTextSha256(
      JSON.stringify([state.id, getSandboxHostPathPolicyKey(mount.source), mount.destination]),
    );
    const views = files.filter((file) => file.destination === mount.destination);
    const bind = views[0];
    if (bind?.file === undefined) {
      if (previous?.[entry]) {
        throw unverifiedDockerBind(mount);
      }
      continue;
    }
    if (!state.startedAt || !Number.isFinite(Date.parse(state.startedAt))) {
      throw unverifiedDockerBind(bind);
    }
    const identities = [...new Set(views.map((view) => view.identity))].toSorted((a, b) =>
      (a ?? "").localeCompare(b ?? ""),
    );
    const receipt = hashTextSha256(
      JSON.stringify([state.startedAt, identities.length === 1 ? bind.identity : identities]),
    );
    if (!started && previous?.[entry] !== receipt) {
      const idleEntry =
        browser ??
        (tool &&
        tool.idleStoppedAtLastUsedMs === tool.lastUsedAtMs &&
        (previous === undefined || previous[entry])
          ? tool
          : undefined);
      if (
        (bind.ordinaryDirectory && (idleEntry || !previous?.[entry])) ||
        (idleEntry && !bind.directory && bind.identity)
      ) {
        if (idleEntry && state.running) {
          refusedStarts.set(name, {
            entry: idleEntry,
            id: state.id,
            startedAt: state.startedAt,
          });
        }
        throw new Error(
          `Cannot verify running writable Docker bind ${bind.source} -> ${bind.destination}. ` +
            `Let work finish and wait for idle stop, or stop ${name} normally. ` +
            "After prior exposure, confine writers and verify or restore the shell before reuse. " +
            "Retry to let OpenClaw start the sandbox and verify the mapping. " +
            "For a disabled one-time automation, check what already ran before choosing Enable for a fresh attempt.",
        );
      }
      throw unverifiedDockerBind(bind);
    }
    receipts[entry] = receipt;
  }
  if (started) {
    for (const bind of files) {
      if (bind.file !== undefined && !bind.directory && bind.identity) {
        await recordWritableShellBind(bind.file, bind.identity);
      }
    }
    assertDockerBindsCurrent(files);
  }
  refusedStarts.delete(name);
  return receipts;
}

export async function startSandboxWithBinds(params: {
  containerName: string;
  containerId?: string;
  files?: readonly PinnedDockerBind[];
  engine: SandboxContainerEngine;
  assertCurrent?: () => void;
  prepareCurrent?: ExecContainerRawOptions["prepareCurrent"];
}) {
  const { containerName, engine, files } = params;
  let id = params.containerId ?? containerName;
  const tracked = files?.[0];
  if (tracked) {
    const created = await containerState(engine, id, { strict: true });
    if (
      !created.exists ||
      (params.containerId && created.id !== params.containerId) ||
      created.running
    ) {
      throw unverifiedDockerBind(tracked);
    }
    assertDockerBindsCurrent(files, created.mounts);
    id = created.id;
  }
  const assertCurrent = () => {
    params.assertCurrent?.();
    assertDockerBindsCurrent(files);
  };
  assertCurrent();
  await execContainer(engine, ["start", id], {
    assertCurrent,
    prepareCurrent: params.prepareCurrent,
  });
  if (tracked) {
    const current = await containerState(engine, id, { strict: true });
    assertCurrent();
    if (!current.exists || current.id !== id || !current.running) {
      throw unverifiedDockerBind(tracked);
    }
    return checkDockerBindReceipts(containerName, current, files, { started: true });
  }
  return undefined;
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
      await removeRegistryEntry(containerName, {}, stateGuard);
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
  const files = mountPlan.pinnedBinds;
  const assertCurrent = () => {
    params.assertCurrent?.();
    assertDockerBindsCurrent(files);
  };
  const start = async (rootIsReadOnly: boolean) => {
    const unsyncedRootArgs = rootIsReadOnly
      ? await resolvePodmanUnsyncedRootArgs(podmanRuntimeInfo?.volatileStorageConfigFile)
      : [];
    readyEntry.dockerBindReceipts = await startSandboxWithBinds({
      containerName,
      containerId,
      files,
      engine: { ...engine, globalArgs: [...(engine.globalArgs ?? []), ...unsyncedRootArgs] },
      assertCurrent: params.assertCurrent,
    });
  };
  const now = Date.now();
  const needsSetupReservation =
    Boolean(params.cfg.docker.setupCommand?.trim()) ||
    existingRegistryEntry?.runtimeState === "pending";
  phases.mark("attempt.setup.sandbox.backend.container_inspect");
  const state = await containerState(engine, containerName, { strict: needsSetupReservation });
  phases.mark("attempt.setup.sandbox.backend.config_match");
  let containerId = state.exists ? state.id : "";
  const readOnlyRoot = state.exists && state.readOnlyRoot;
  let hasContainer = state.exists;
  let running = state.running;
  let currentHash: string | null = null;
  let hashMismatch = false;
  const registryEntry = existingRegistryEntry;
  if (state.exists) {
    if (registryEntry?.runtimeState === "pending") {
      throw new Error(
        `Sandbox ${containerName} setup did not complete. Inspect the retained container and preserve needed data before explicitly recreating it.`,
      );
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
        const removed = await execContainer(engine, ["rm", "-f", containerId], {
          allowFailure: true,
        });
        if (
          removed.code !== 0 &&
          !/no such (?:container|object)|does not exist/iu.test(removed.stderr)
        ) {
          throw new Error(`Sandbox replacement failed; custody retained: ${removed.stderr.trim()}`);
        }
        releaseSandboxContainerSource(engine, containerName, containerId);
        hasContainer = false;
        running = false;
      }
    }
    if (
      engine.id === "docker" &&
      hasContainer &&
      running &&
      (files || params.cfg.docker.binds?.length)
    ) {
      await checkDockerBindReceipts(containerName, state, files, {
        tool: registryEntry ?? undefined,
      });
      assertCurrent();
    }
  }
  phases.mark("attempt.setup.sandbox.backend.registry_prepare");
  const readyEntry: SandboxRegistryEntry = {
    containerName,
    dockerBindReceipts: hasContainer ? registryEntry?.dockerBindReceipts : undefined,
    backendId: engine.id,
    ...(podmanRuntimeInfo ? { backendTarget: podmanRuntimeInfo.target } : {}),
    ...(params.dockerTarget
      ? { backendTarget: dockerPersistentTargetToEngineTarget(params.dockerTarget) }
      : {}),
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
    assertCurrent();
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
    if (params.workspaceSource === "managed-worktree" || needsSetupReservation) {
      params.assertCurrent?.();
      phases.mark("attempt.setup.sandbox.backend.registry_reserve");
      await updateRegistry(
        needsSetupReservation ? { ...readyEntry, runtimeState: "pending" } : readyEntry,
        stateGuard,
      );
    }
    let allocated = false;
    try {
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
        assertCurrent,
      });
      allocated = true;
      if (source) {
        bindSandboxContainerSource({ engine, name: containerName, id: containerId, owner: source });
      }
      params.assertCurrent?.();
      phases.mark("attempt.setup.sandbox.backend.container_start");
      await start(params.cfg.docker.readOnlyRoot);
      const setupCommand = params.cfg.docker.setupCommand;
      if (setupCommand?.trim()) {
        assertCurrent();
        phases.mark("attempt.setup.sandbox.backend.setup_command");
        await execContainer(engine, ["exec", "-i", containerId, "/bin/sh", "-lc", setupCommand], {
          signal: params.operatorAuthority?.signal,
          assertCurrent,
        });
      }
      params.assertCurrent?.();
      readyEntry.lastUsedAtMs = Date.now();
      phases.mark("attempt.setup.sandbox.backend.registry_publish");
      if (needsSetupReservation) {
        await completeSandboxRegistryReservation(readyEntry, false, stateGuard);
      } else {
        await updateRegistry(readyEntry, stateGuard);
      }
      params.assertCurrent?.();
      return await complete(expectedHash, true);
    } catch (creationError) {
      if (!allocated) {
        throw creationError;
      }
      if (params.operatorAuthority?.signal?.aborted) {
        if (params.workspaceSource !== "managed-worktree" && !needsSetupReservation) {
          phases.mark("attempt.setup.sandbox.backend.cancelled_registry_publish");
          await updateRegistry(readyEntry, stateGuard);
        }
        throw creationError;
      }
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
