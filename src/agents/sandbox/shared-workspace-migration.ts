import path from "node:path";
import { formatCliCommand } from "../../cli/command-format.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { root as openFsSafeRoot } from "../../infra/fs-safe.js";
import { isPathInside } from "../../infra/path-guards.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { listAgentIds, resolveAgentWorkspaceDir } from "../agent-scope-config.js";
import { runWorkspaceFilesystemOperation } from "../workspace-filesystem.js";
import type { WorkspaceStateGuard } from "../workspace-state-store.worker-contract.js";
import { splitSandboxBindSpec } from "./bind-spec.js";
import { resolveSandboxBrowserDockerCreateConfig, resolveSandboxConfigForAgent } from "./config.js";
import {
  SANDBOX_AGENT_WORKSPACE_MOUNT,
  SANDBOX_SHARED_WORKSPACE_CUTOVER_LABEL,
} from "./constants.js";
import {
  execContainer,
  type SandboxContainerEngine,
  type SandboxContainerEngineTarget,
} from "./container-engine.js";
import { containerState } from "./container-inspect.js";
import { resolveDockerSourceNamespace } from "./docker-mount-source.js";
import {
  getSandboxHostPathPolicyKey,
  resolveSandboxHostPathViaExistingAncestor,
} from "./host-paths.js";
import { bindPodmanSandboxEngine, resolvePodmanSandboxRuntimeInfo } from "./podman-runtime.js";
import { readBrowserRegistry, readRegistry, readSharedWorkspaceMigrations } from "./registry.js";
import {
  bindSharedWorkspaceDockerTarget,
  captureSharedWorkspaceDockerTarget,
  captureSharedWorkspaceEngineStore,
  validateSharedWorkspaceEngineTarget,
} from "./shared-workspace-engine.js";
import type {
  SharedWorkspaceMigration,
  SharedWorkspaceRuntime,
} from "./shared-workspace-migration.types.js";
import {
  createSharedWorkspaceMigration,
  forgetAbsentLegacySharedWorkspaceRuntime,
  retireLegacySharedWorkspaceRuntime,
} from "./shared-workspace-retirement.js";
import type { SandboxConfig } from "./types.js";

/** A configured root may be an alias; a generated managed leaf may not. */
export async function createManagedSandboxWorkspaceDirectory(params: {
  rootDir: string;
  workspaceDir: string;
  guard?: WorkspaceStateGuard;
  assertCurrent?: () => void;
}): Promise<void> {
  const assertCurrent = () => {
    params.assertCurrent?.();
    params.guard?.assertHost?.();
  };
  assertCurrent();
  await runWorkspaceFilesystemOperation({ kind: "mkdir", dir: params.rootDir }, params.guard);
  assertCurrent();
  const root = await openFsSafeRoot(params.rootDir, {
    mutationSymlinks: "reject",
    assertBeforeMutation: assertCurrent,
  });
  await root.mkdir(path.relative(params.rootDir, params.workspaceDir));
}

function engineKey(engine: SandboxContainerEngine): string {
  return JSON.stringify([engine.id, engine.globalArgs ?? []]);
}

export function createSharedWorkspaceMigrationInventory() {
  const listings = new Map<
    string,
    Promise<Array<{ id: string; name?: string; cutover: boolean }>>
  >();
  const retired = new Set<string>();
  return {
    retire(engine: SandboxContainerEngine, id: string) {
      retired.add(JSON.stringify([engineKey(engine), id]));
    },
    async list(engine: SandboxContainerEngine, signal: AbortSignal) {
      signal.throwIfAborted();
      const key = engineKey(engine);
      let listing = listings.get(key);
      if (!listing) {
        listing = execContainer(
          engine,
          [
            "ps",
            "--all",
            "--no-trunc",
            "--format",
            `{{.ID}}\t{{.Names}}\t${engine.id === "podman" ? `{{index .ListContainer.Labels "${SANDBOX_SHARED_WORKSPACE_CUTOVER_LABEL}"}}` : `{{.Label "${SANDBOX_SHARED_WORKSPACE_CUTOVER_LABEL}"}}`}`,
            "--filter",
            "label=openclaw.sandbox=1",
          ],
          { signal },
        ).then(({ stdout }) =>
          stdout
            .trim()
            .split(/\r?\n/u)
            .filter(Boolean)
            .map((line) => {
              const [id, name, marker] = line.split("\t", 3);
              if (!id || !/^[a-f0-9]{64}$/u.test(id)) {
                throw new Error("Shared sandbox inventory returned an invalid runtime identity.");
              }
              return { id, name, cutover: marker === "1" };
            }),
        );
        listings.set(key, listing);
      }
      const entries = await racePromiseWithAbortSignal(listing, signal);
      signal.throwIfAborted();
      return entries.filter(({ id }) => !retired.has(JSON.stringify([key, id])));
    },
  };
}

/**
 * Old shared containers mounted the namespace root, so changing future mount
 * selection cannot revoke their access. The canonical runtime owner preserves
 * recoverable work and retires only locally owned, idle generations.
 */
export async function assertLegacySharedWorkspaceRetired(
  params: {
    cfg: SandboxConfig;
    config?: OpenClawConfig;
    rootDir: string;
    workspaceDir?: string;
    scopeKey: string;
    assertCurrent: () => void;
    guard?: WorkspaceStateGuard;
    signal?: AbortSignal;
  },
  inventory = createSharedWorkspaceMigrationInventory(),
): Promise<void> {
  const probeSignal = () => {
    const deadline = AbortSignal.timeout(30_000);
    return params.signal ? AbortSignal.any([params.signal, deadline]) : deadline;
  };
  const canonicalRoot = resolveSandboxHostPathViaExistingAncestor(params.rootDir);
  const requestedWorkspace = resolveSandboxHostPathViaExistingAncestor(
    params.workspaceDir ?? params.rootDir,
  );
  const pending = await readSharedWorkspaceMigrations();
  const [containers, browsers] = await Promise.all([readRegistry(), readBrowserRegistry()]);
  params.assertCurrent();
  const registered = [
    ...containers.entries.map((entry) => ({ kind: "container" as const, entry })),
    ...browsers.entries.map((entry) => ({ kind: "browser" as const, entry })),
  ];
  const engines = new Map<
    string,
    {
      engine: SandboxContainerEngine;
      target: SandboxContainerEngineTarget;
      store?: string;
      configured: boolean;
      owners: Map<string, SharedWorkspaceRuntime>;
    }
  >();
  const configuredBackends = new Set<"docker" | "podman">();
  if (params.cfg.backend === "docker" || params.cfg.backend === "podman") {
    configuredBackends.add(params.cfg.backend);
  }
  if (params.cfg.browser.enabled) {
    configuredBackends.add("docker");
  }
  const recordedMigrations = new Map<SharedWorkspaceRuntime, SharedWorkspaceMigration>();
  let currentDockerTarget: Promise<SandboxContainerEngineTarget> | undefined;
  let currentPodmanTarget: Promise<SandboxContainerEngineTarget> | undefined;
  const currentTarget = (backend: "docker" | "podman") =>
    backend === "docker"
      ? (currentDockerTarget ??= captureSharedWorkspaceDockerTarget(params.signal))
      : (currentPodmanTarget ??= resolvePodmanSandboxRuntimeInfo().then((info) => info.target));
  const overlaps = (left: string, right: string) =>
    isPathInside(left, right) || isPathInside(right, left);
  const relevant = (runtime: SharedWorkspaceRuntime, receipt?: SharedWorkspaceMigration) => {
    const recorded = [runtime.entry.workspaceDir, receipt?.rootDir].filter(
      (value): value is string => Boolean(value),
    );
    return (
      recorded.length === 0 ||
      recorded.some((value) =>
        overlaps(resolveSandboxHostPathViaExistingAncestor(value), requestedWorkspace),
      )
    );
  };
  const recoveryError = (runtime: SharedWorkspaceRuntime, cause: unknown) => {
    const command = formatCliCommand(
      `openclaw sandbox recreate --runtime ${runtime.entry.containerName}${runtime.kind === "browser" ? " --browser" : ""}`,
    );
    return new Error(
      `Cannot establish the workspace mounts of legacy sandbox ${runtime.entry.containerName} before preparing ${params.rootDir}. ` +
        `Select its original engine and use ${command} to preserve and recreate it. ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  };
  const addEngine = async (
    backend: "docker" | "podman",
    target: SandboxContainerEngineTarget,
    configured = false,
  ) => {
    const engine =
      backend === "podman"
        ? bindPodmanSandboxEngine(target)
        : bindSharedWorkspaceDockerTarget(target);
    const key = backend === "docker" ? target.key : engineKey(engine);
    let selected = engines.get(key);
    if (!selected) {
      await validateSharedWorkspaceEngineTarget(engine, target, params.signal);
      const store = await captureSharedWorkspaceEngineStore(engine, params.signal);
      selected = { engine, target, store, configured, owners: new Map() };
      engines.set(key, selected);
    } else if (JSON.stringify(selected.target) !== JSON.stringify(target)) {
      await validateSharedWorkspaceEngineTarget(engine, target, params.signal);
    }
    selected.configured ||= configured;
    return selected;
  };
  for (const backend of configuredBackends) {
    await addEngine(backend, await currentTarget(backend), true);
  }
  for (const runtime of registered) {
    if (runtime.entry.workspaceLayoutVersion === 1) {
      continue;
    }
    const backend = runtime.kind === "container" ? (runtime.entry.backendId ?? "docker") : "docker";
    if (backend !== "docker" && backend !== "podman") {
      continue;
    }
    const receipt = pending.find(
      (migration) =>
        migration.kind === runtime.kind &&
        migration.containerName === runtime.entry.containerName &&
        migration.createdAtMs === runtime.entry.createdAtMs,
    );
    const recordedTarget =
      receipt?.engineTarget ??
      (runtime.kind === "container" ? runtime.entry.backendTarget : undefined);
    try {
      if (!recordedTarget && !configuredBackends.has(backend)) {
        if (relevant(runtime, receipt)) {
          throw new Error("The original container engine is not recorded.");
        }
        continue;
      }
      const selected =
        (backend === "docker" && recordedTarget ? engines.get(recordedTarget.key) : undefined) ??
        (await addEngine(backend, recordedTarget ?? (await currentTarget(backend))));
      if (receipt && selected.store !== receipt.engineStore) {
        throw new Error("The original container store changed.");
      }
      if (receipt) {
        recordedMigrations.set(runtime, receipt);
      }
      selected.owners.set(runtime.entry.containerName, runtime);
    } catch (cause) {
      params.signal?.throwIfAborted();
      if (relevant(runtime, receipt)) {
        throw recoveryError(runtime, cause);
      }
    }
  }
  params.assertCurrent();
  for (const { engine, target, store, configured, owners } of engines.values()) {
    for (const migration of pending) {
      const runtime = owners.get(migration.containerName);
      if (
        !runtime ||
        runtime.kind !== migration.kind ||
        runtime.entry.createdAtMs !== migration.createdAtMs ||
        engine.id !== migration.engineId ||
        (engine.id === "docker"
          ? migration.engineTarget?.key !== target.key
          : JSON.stringify(engine.globalArgs ?? []) !==
            JSON.stringify(
              migration.engineTarget
                ? bindPodmanSandboxEngine(migration.engineTarget).globalArgs
                : [],
            ))
      ) {
        continue;
      }
      if (!relevant(runtime, migration)) {
        const original = await containerState(engine, migration.id, {
          strict: true,
          signal: probeSignal(),
        }).catch((cause: unknown) => {
          params.signal?.throwIfAborted();
          if (configured) {
            throw cause;
          }
          return { exists: true };
        });
        if (original.exists) {
          continue;
        }
      }
      await retireLegacySharedWorkspaceRuntime({
        runtime,
        engine,
        id: migration.id,
        rootDir: migration.rootDir,
        guard: params.guard,
        assertCurrent: params.assertCurrent,
        signal: params.signal,
        pending: engine.id === "docker" ? { ...migration, engineTarget: target } : migration,
      });
      inventory.retire(engine, migration.id);
    }
    const loadComparison = async () => {
      const namespace = await racePromiseWithAbortSignal(
        resolveDockerSourceNamespace(engine),
        params.signal,
      );
      const daemonSource = (hostPath: string): string | undefined => {
        if (!namespace) {
          return getSandboxHostPathPolicyKey(hostPath);
        }
        const containing = namespace
          .filter((mount) => isPathInside(mount.destination, hostPath))
          .toSorted((a, b) => b.destination.length - a.destination.length)[0];
        return containing?.type === "bind"
          ? getSandboxHostPathPolicyKey(
              path.posix.join(
                containing.source,
                path.posix.relative(containing.destination, hostPath),
              ),
            )
          : undefined;
      };
      const requestedSource = daemonSource(requestedWorkspace);
      if (!requestedSource) {
        throw new Error(
          "The requested workspace is not backed by an inspectable Gateway bind mount.",
        );
      }
      const sources = [requestedSource];
      for (const mount of namespace ?? []) {
        if (
          mount.destination !== requestedWorkspace &&
          isPathInside(requestedWorkspace, mount.destination)
        ) {
          if (mount.type !== "bind") {
            throw new Error("The requested workspace contains an uninspectable Gateway mount.");
          }
          sources.push(getSandboxHostPathPolicyKey(mount.source));
        }
      }
      const runtimeSource = (source: string) => getSandboxHostPathPolicyKey(source);
      return { sources, daemonSource, runtimeSource, namespaced: namespace !== undefined };
    };
    let comparison: Awaited<ReturnType<typeof loadComparison>> | undefined;
    let listed: Awaited<ReturnType<typeof inventory.list>>;
    try {
      listed = await inventory.list(engine, probeSignal());
    } catch (cause) {
      params.signal?.throwIfAborted();
      if (
        configured ||
        [...owners.values()].some((runtime) => relevant(runtime, recordedMigrations.get(runtime)))
      ) {
        throw cause;
      }
      continue;
    }
    for (const runtime of owners.values()) {
      if (
        recordedMigrations.has(runtime) ||
        listed.some(({ name }) => name === runtime.entry.containerName)
      ) {
        continue;
      }
      const recordedTarget = runtime.kind === "container" ? runtime.entry.backendTarget : undefined;
      if (recordedTarget && engine.id === "docker") {
        await forgetAbsentLegacySharedWorkspaceRuntime({
          runtime,
          engine,
          target,
          engineStore: store,
          assertCurrent: params.assertCurrent,
          signal: params.signal,
        });
      } else if (relevant(runtime)) {
        throw recoveryError(
          runtime,
          new Error("The original runtime is absent from the configured engine."),
        );
      }
    }
    params.assertCurrent();
    for (const { id, name, cutover } of listed) {
      if (cutover) {
        continue;
      }
      const state = await containerState(engine, id, { strict: true, signal: probeSignal() });
      params.assertCurrent();
      // This immutable-generation label is emitted only by the canonical
      // creator after selecting the shared sibling layout or the configured
      // rw workspace. Broader binds on that generation are intentional sharing.
      // Historical registry paths can survive a workspaceRoot change and do
      // not establish this fact.
      if (!state.exists || state.sharedWorkspaceCutover) {
        continue;
      }
      let runtime = name ? owners.get(name) : undefined;
      const recorded = runtime ? recordedMigrations.get(runtime) : undefined;
      const migration = recorded?.id === id ? recorded : undefined;
      if (
        runtime &&
        (state.sessionKey !== runtime.entry.sessionKey ||
          (runtime.entry.configHash && state.configHash !== runtime.entry.configHash))
      ) {
        if (relevant(runtime, recorded)) {
          throw recoveryError(
            runtime,
            new Error("The runtime does not match its registered owner."),
          );
        }
        runtime = undefined;
      }
      const { sources, daemonSource, runtimeSource, namespaced } = (comparison ??=
        await loadComparison());
      const layoutOwner = runtime;
      const ownerAgentId = layoutOwner
        ? parseAgentSessionKey(layoutOwner.entry.sessionKey)?.agentId
        : undefined;
      const ownerConfig =
        layoutOwner && params.config
          ? resolveSandboxConfigForAgent(params.config, ownerAgentId)
          : undefined;
      const dockerConfig =
        ownerConfig && layoutOwner?.kind === "browser"
          ? resolveSandboxBrowserDockerCreateConfig(ownerConfig)
          : ownerConfig?.docker;
      const intentionalSources: Array<{
        source: string | undefined;
        destination: string;
        readOnly: boolean;
      }> = (dockerConfig?.binds ?? []).flatMap((spec) => {
        const bind = splitSandboxBindSpec(spec);
        if (!bind) {
          return [];
        }
        return [
          {
            source: getSandboxHostPathPolicyKey(bind.host),
            destination: path.posix.normalize(bind.container),
            readOnly: bind.options.split(",").includes("ro"),
          },
        ];
      });
      if (
        ownerConfig &&
        ownerConfig.workspaceAccess !== "none" &&
        params.config &&
        layoutOwner?.entry.workspaceDir &&
        dockerConfig
      ) {
        for (const agentId of ownerAgentId ? [ownerAgentId] : listAgentIds(params.config)) {
          const configuredWorkspace = resolveAgentWorkspaceDir(params.config, agentId);
          if (ownerConfig.workspaceAccess === "ro") {
            intentionalSources.push({
              source: daemonSource(resolveSandboxHostPathViaExistingAncestor(configuredWorkspace)),
              destination: SANDBOX_AGENT_WORKSPACE_MOUNT,
              readOnly: true,
            });
          } else if (
            resolveSandboxHostPathViaExistingAncestor(configuredWorkspace) ===
            resolveSandboxHostPathViaExistingAncestor(layoutOwner.entry.workspaceDir)
          ) {
            intentionalSources.push({
              source: daemonSource(resolveSandboxHostPathViaExistingAncestor(configuredWorkspace)),
              destination: path.posix.normalize(dockerConfig.workdir),
              readOnly: false,
            });
          }
        }
      }
      if (
        params.cfg.workspaceAccess === "ro" &&
        layoutOwner?.entry.sessionKey === params.scopeKey
      ) {
        intentionalSources.push({
          source: daemonSource(requestedWorkspace),
          destination: SANDBOX_AGENT_WORKSPACE_MOUNT,
          readOnly: true,
        });
      }
      const ownsRequestedWorkspace =
        params.workspaceDir !== undefined &&
        !namespaced &&
        layoutOwner?.entry.sessionKey === params.scopeKey &&
        layoutOwner.entry.workspaceDir !== undefined &&
        layoutOwner.entry.workspaceDir.length > 0 &&
        getSandboxHostPathPolicyKey(
          resolveSandboxHostPathViaExistingAncestor(layoutOwner.entry.workspaceDir),
        ) === getSandboxHostPathPolicyKey(requestedWorkspace);
      // Browser images keep their image workdir, so inspect all mounts
      // rather than infer the legacy workspace from Config.WorkingDir.
      if (
        !state.mounts.some((mount) => {
          if (mount.type !== "bind") {
            return false;
          }
          const sourceKey = runtimeSource(mount.source);
          if (
            ownsRequestedWorkspace &&
            sources.some((candidate) => isPathInside(candidate, sourceKey))
          ) {
            return false;
          }
          if (
            intentionalSources.some(
              (intentional) =>
                intentional.source === sourceKey &&
                intentional.destination === path.posix.normalize(mount.destination) &&
                (!intentional.readOnly || !mount.writable),
            )
          ) {
            return false;
          }
          const mountOverlaps = sources.some(
            (candidate) => isPathInside(sourceKey, candidate) || isPathInside(candidate, sourceKey),
          );
          if (!mountOverlaps && !runtime) {
            throw new Error(
              `Cannot establish physical workspace separation for unregistered legacy sandbox ${id}. Preserve it and finish recovery through its original Gateway.`,
            );
          }
          return (
            mountOverlaps ||
            Boolean(!ownsRequestedWorkspace && runtime && relevant(runtime, recorded))
          );
        })
      ) {
        continue;
      }
      if (!runtime) {
        throw new Error(
          `Legacy sandbox ${id} exposes managed workspace root ${params.rootDir}, but belongs to another or unfinished state owner. Preserve it and finish migration through its original Gateway.`,
        );
      }
      if (
        state.sessionKey !== runtime.entry.sessionKey ||
        (runtime.entry.configHash && state.configHash !== runtime.entry.configHash)
      ) {
        throw new Error(
          `Legacy sandbox ${id} no longer matches its recorded owner; recovery retained`,
        );
      }
      const selectedMigration = migration
        ? engine.id === "docker"
          ? { ...migration, engineTarget: target }
          : migration
        : createSharedWorkspaceMigration({
            runtime,
            engine,
            target,
            engineStore: store,
            id,
            rootDir: canonicalRoot,
          });
      try {
        await retireLegacySharedWorkspaceRuntime({
          runtime,
          engine,
          id,
          rootDir: canonicalRoot,
          guard: params.guard,
          assertCurrent: params.assertCurrent,
          signal: params.signal,
          pending: selectedMigration,
        });
        inventory.retire(engine, id);
      } catch (cause) {
        throw new Error(
          `Legacy sandbox ${id} still exposes managed workspace root ${params.rootDir}. Its runtime and recovery work remain owned; retry after the owning operation settles. ${cause instanceof Error ? cause.message : String(cause)}`,
          { cause },
        );
      }
    }
  }
}
