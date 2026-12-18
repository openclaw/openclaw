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
import { resolveDockerSourceNamespace, type InspectedSandboxMount } from "./docker-mount-source.js";
import {
  getSandboxHostPathPolicyKey,
  resolveSandboxHostPathViaExistingAncestor,
} from "./host-paths.js";
import { bindPodmanSandboxEngine, resolvePodmanSandboxRuntimeInfo } from "./podman-runtime.js";
import {
  readBrowserRegistry,
  readRegistry,
  readRegistryEntry,
  readSharedWorkspaceMigrations,
} from "./registry.js";
import { sameSandboxRegistryGeneration } from "./registry.kernel.js";
import {
  bindSharedWorkspaceDockerTarget,
  captureSharedWorkspaceDockerTarget,
  createSharedWorkspaceProbeSignal,
  captureSharedWorkspaceEngineStore,
  validateSharedWorkspaceEngineTarget,
} from "./shared-workspace-engine.js";
import type {
  SharedWorkspaceMigration,
  SharedWorkspaceRuntime,
} from "./shared-workspace-migration.types.js";
import { assertRetainedSharedWorkspaceRuntimeStopped } from "./shared-workspace-retained.js";
import {
  createSharedWorkspaceMigration,
  forgetAbsentLegacySharedWorkspaceRuntime,
  retireLegacySharedWorkspaceRuntime,
} from "./shared-workspace-retirement.js";
import type { SandboxConfig } from "./types.js";
import { normalizeMountContainerPath } from "./workspace-mounts.js";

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
  const retainedRoots = new Set<string>();
  const retainedSources = new Map<string, Promise<readonly string[]>>();
  const retainedChecks = new Map<string, Promise<void>>();
  const engineProbes = new Map<string, Promise<string | undefined>>();
  const sourceNamespaces = new Map<string, Promise<readonly InspectedSandboxMount[] | undefined>>();
  const retainedKey = (engine: SandboxContainerEngine, migration: SharedWorkspaceMigration) =>
    JSON.stringify([
      engineKey(engine),
      migration.engineStore,
      migration.id,
      migration.retainedName,
    ]);
  return {
    retire(engine: SandboxContainerEngine, id: string, rootDir?: string) {
      retired.add(JSON.stringify([engineKey(engine), id]));
      if (rootDir) {
        retainedRoots.add(rootDir);
      }
    },
    isRetired: (engine: SandboxContainerEngine, id: string) =>
      retired.has(JSON.stringify([engineKey(engine), id])),
    retainedRoots: () => [...retainedRoots],
    takeRetainedRoots() {
      const roots = [...retainedRoots];
      retainedRoots.clear();
      return roots;
    },
    async engineStore(
      engine: SandboxContainerEngine,
      target: SandboxContainerEngineTarget,
      signal?: AbortSignal,
    ): Promise<string | undefined> {
      const key = JSON.stringify([engineKey(engine), target]);
      let pending = engineProbes.get(key);
      if (!pending) {
        pending = (async () => {
          await validateSharedWorkspaceEngineTarget(engine, target, signal);
          return captureSharedWorkspaceEngineStore(engine, signal);
        })();
        engineProbes.set(key, pending);
      }
      return racePromiseWithAbortSignal(pending, signal);
    },
    async sourceNamespace(engine: SandboxContainerEngine, signal?: AbortSignal) {
      const key = JSON.stringify([engine, process.env.DOCKER_HOST, process.env.DOCKER_CONTEXT]);
      let pending = sourceNamespaces.get(key);
      if (!pending) {
        pending = resolveDockerSourceNamespace(engine);
        sourceNamespaces.set(key, pending);
      }
      return racePromiseWithAbortSignal(pending, signal);
    },
    async retainedMountSources(params: {
      engine: SandboxContainerEngine;
      migration: SharedWorkspaceMigration;
      signal: AbortSignal;
    }): Promise<readonly string[]> {
      if (params.migration.mountSources) {
        return params.migration.mountSources;
      }
      const key = retainedKey(params.engine, params.migration);
      let pending = retainedSources.get(key);
      if (!pending) {
        pending = (async () => {
          const state = await containerState(params.engine, params.migration.id, {
            strict: true,
            signal: params.signal,
          });
          const mountSources = state.exists
            ? state.mounts
                .filter((mount) => mount.type === "bind")
                .map((mount) => getSandboxHostPathPolicyKey(mount.source))
            : [];
          return mountSources;
        })().catch((error: unknown) => {
          retainedSources.delete(key);
          throw error;
        });
        retainedSources.set(key, pending);
      }
      return racePromiseWithAbortSignal(pending, params.signal);
    },
    async assertRetainedStopped(
      engine: SandboxContainerEngine,
      migration: SharedWorkspaceMigration,
      signal: AbortSignal,
    ): Promise<void> {
      const key = retainedKey(engine, migration);
      let pending = retainedChecks.get(key);
      if (!pending) {
        pending = assertRetainedSharedWorkspaceRuntimeStopped({ engine, migration, signal }).catch(
          (error: unknown) => {
            retainedChecks.delete(key);
            throw error;
          },
        );
        retainedChecks.set(key, pending);
      }
      await racePromiseWithAbortSignal(pending, signal);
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

export async function assertLegacySharedWorkspaceRetired(
  params: {
    cfg: SandboxConfig;
    config?: OpenClawConfig;
    rootDir: string;
    workspaceDir?: string;
    ownerWorkspaceDir?: string;
    scopeKey: string;
    assertCurrent: () => void;
    guard?: WorkspaceStateGuard;
    signal?: AbortSignal;
  },
  inventory = createSharedWorkspaceMigrationInventory(),
): Promise<void> {
  const probeSignal = () => createSharedWorkspaceProbeSignal(params.signal);
  const canonicalRoot = resolveSandboxHostPathViaExistingAncestor(params.rootDir);
  const requestedWorkspace = resolveSandboxHostPathViaExistingAncestor(
    params.workspaceDir ?? params.rootDir,
  );
  const ownerWorkspaceDir = params.ownerWorkspaceDir ?? params.workspaceDir;
  const ownerWorkspace =
    ownerWorkspaceDir === undefined
      ? undefined
      : resolveSandboxHostPathViaExistingAncestor(ownerWorkspaceDir);
  const pending = await readSharedWorkspaceMigrations();
  const retained = await readSharedWorkspaceMigrations(undefined, true);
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
  const recordedMigrations = new Map<SharedWorkspaceRuntime, SharedWorkspaceMigration>();
  let currentDockerTarget: Promise<SandboxContainerEngineTarget> | undefined;
  let currentPodmanTarget: Promise<SandboxContainerEngineTarget> | undefined;
  const currentTarget = (backend: "docker" | "podman") =>
    backend === "docker"
      ? (currentDockerTarget ??= captureSharedWorkspaceDockerTarget(params.signal))
      : (currentPodmanTarget ??= resolvePodmanSandboxRuntimeInfo().then((info) => info.target));
  const overlaps = (left: string, right: string) =>
    isPathInside(left, right) || isPathInside(right, left);
  const replacementRoot = (migration: SharedWorkspaceMigration) =>
    resolveSandboxHostPathViaExistingAncestor(migration.rootDir) === canonicalRoot ||
    (migration.runtime?.entry.sessionKey === "shared" &&
      migration.runtime.entry.workspaceDir &&
      resolveSandboxHostPathViaExistingAncestor(migration.runtime.entry.workspaceDir) ===
        canonicalRoot)
      ? params.rootDir
      : undefined;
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
  const retainedRecoveryError = (migration: SharedWorkspaceMigration, cause: unknown) =>
    new Error(
      `Cannot establish the workspace mounts of retained sandbox ${migration.id} (${migration.retainedName}) before preparing ${params.rootDir}. ` +
        `Restore its original ${migration.engineId} engine target ${migration.engineTarget?.key} and container store ${migration.engineStore ?? "recorded in the recovery receipt"}. ` +
        `Keep that immutable generation stopped with automatic restart disabled, recover needed files with the original engine's cp or export command, and retry. ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  const bindEngine = (backend: "docker" | "podman", target: SandboxContainerEngineTarget) =>
    backend === "podman"
      ? bindPodmanSandboxEngine(target)
      : bindSharedWorkspaceDockerTarget(target);
  const inspectComparison = async (engine: SandboxContainerEngine) => {
    const namespace = await inventory.sourceNamespace(engine, params.signal);
    const gatewayMount = (hostPath: string) =>
      namespace
        ?.filter((mount) => isPathInside(mount.destination, hostPath))
        .toSorted((a, b) => b.destination.length - a.destination.length)[0];
    const daemonSource = (hostPath: string): string | undefined => {
      if (!namespace) {
        return getSandboxHostPathPolicyKey(hostPath);
      }
      const containing = gatewayMount(hostPath);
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
    const verifiedRuntimeSource = (source: string): string | undefined => {
      const sourceKey = runtimeSource(source);
      if (!namespace) {
        return sourceKey;
      }
      for (const mount of namespace
        .filter((candidate) => candidate.type === "bind" && isPathInside(candidate.source, source))
        .toSorted((left, right) => right.source.length - left.source.length)) {
        const gatewayPath = path.posix.join(
          mount.destination,
          path.posix.relative(mount.source, source),
        );
        if (daemonSource(gatewayPath) !== sourceKey) {
          continue;
        }
        const canonicalPath = resolveSandboxHostPathViaExistingAncestor(gatewayPath);
        if (daemonSource(canonicalPath) === sourceKey) {
          return sourceKey;
        }
      }
      return undefined;
    };
    return {
      sources,
      ownerSource: ownerWorkspace === undefined ? undefined : daemonSource(ownerWorkspace),
      daemonSource,
      runtimeSource,
      verifiedRuntimeSource,
      namespaced: namespace !== undefined,
    };
  };
  const comparisonLoads = new Map<string, ReturnType<typeof inspectComparison>>();
  const loadComparison = (engine: SandboxContainerEngine) => {
    const key = engineKey(engine);
    let comparison = comparisonLoads.get(key);
    if (!comparison) {
      comparison = inspectComparison(engine);
      comparisonLoads.set(key, comparison);
    }
    return comparison;
  };
  const mountsCouldExpose = async (
    engine: SandboxContainerEngine,
    mountSources: readonly string[],
  ) => {
    if (mountSources.length === 0) {
      return false;
    }
    try {
      const { sources } = await loadComparison(engine);
      return mountSources.some((mount) => sources.some((source) => overlaps(mount, source)));
    } catch {
      params.signal?.throwIfAborted();
      return true;
    }
  };
  const addEngine = async (
    backend: "docker" | "podman",
    target: SandboxContainerEngineTarget,
    configured = false,
  ) => {
    const engine = bindEngine(backend, target);
    const key = backend === "docker" ? target.key : engineKey(engine);
    let selected = engines.get(key);
    if (!selected) {
      const store = await inventory.engineStore(engine, target, params.signal);
      selected = { engine, target, store, configured, owners: new Map() };
      engines.set(key, selected);
    } else if (JSON.stringify(selected.target) !== JSON.stringify(target)) {
      await inventory.engineStore(engine, target, params.signal);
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
  const separatedRetained = new Set<string>();
  const retireRetained = (engine: SandboxContainerEngine, migration: SharedWorkspaceMigration) =>
    inventory.retire(
      engine,
      migration.id,
      migration.replacementReadyAtMs === undefined ? replacementRoot(migration) : undefined,
    );
  const checkRetained = async (
    engine: SandboxContainerEngine,
    migration: SharedWorkspaceMigration,
  ) => {
    try {
      const mountSources = await inventory.retainedMountSources({
        engine,
        migration,
        signal: probeSignal(),
      });
      params.assertCurrent();
      if (await mountsCouldExpose(engine, mountSources)) {
        await inventory.assertRetainedStopped(engine, migration, probeSignal());
        params.assertCurrent();
      }
    } catch (cause) {
      params.signal?.throwIfAborted();
      throw retainedRecoveryError(migration, cause);
    }
    retireRetained(engine, migration);
  };
  for (const migration of retained) {
    if (!migration.engineTarget || !migration.runtime) {
      continue;
    }
    try {
      const engine = bindEngine(migration.engineId, migration.engineTarget);
      if (
        migration.mountSources !== undefined &&
        !(await mountsCouldExpose(engine, migration.mountSources))
      ) {
        separatedRetained.add(migration.key);
        retireRetained(engine, migration);
        continue;
      }
      const selected = await addEngine(migration.engineId, migration.engineTarget);
      if (selected.store !== migration.engineStore) {
        throw new Error("The original retained container store changed.");
      }
    } catch (cause) {
      params.signal?.throwIfAborted();
      throw retainedRecoveryError(migration, cause);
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
      inventory.retire(engine, migration.id, replacementRoot(migration));
    }
    let comparison: Awaited<ReturnType<typeof loadComparison>> | undefined;
    for (const migration of retained) {
      if (
        !migration.runtime ||
        migration.engineId !== engine.id ||
        migration.engineStore !== store ||
        (engine.id === "docker"
          ? migration.engineTarget?.key !== target.key
          : JSON.stringify(migration.engineTarget?.globalArgs ?? []) !==
            JSON.stringify(target.globalArgs))
      ) {
        continue;
      }
      if (separatedRetained.has(migration.key)) {
        retireRetained(engine, migration);
        continue;
      }
      await checkRetained(engine, migration);
    }
    const reconciledOwners = new Map<
      string,
      { runtime: SharedWorkspaceRuntime; migration: SharedWorkspaceMigration }
    >();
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
    const runtimeKey = (
      kind: SharedWorkspaceRuntime["kind"],
      entry: Pick<SharedWorkspaceMigration, "containerName" | "createdAtMs">,
    ) => JSON.stringify([kind, entry.containerName, entry.createdAtMs]);
    let currentMigrations:
      | Promise<{
          byId: Map<string, SharedWorkspaceMigration>;
          byRuntime: Map<string, SharedWorkspaceMigration>;
        }>
      | undefined;
    const reconcileRetirement = async (
      selected: { id: string } | { runtime: SharedWorkspaceRuntime },
    ): Promise<boolean> => {
      currentMigrations ??= (async () => {
        const currentPending = await readSharedWorkspaceMigrations(undefined, false, {
          current: true,
        });
        const currentRetained = await readSharedWorkspaceMigrations(undefined, true, {
          current: true,
        });
        const byId = new Map<string, SharedWorkspaceMigration>();
        const byRuntime = new Map<string, SharedWorkspaceMigration>();
        for (const entry of [...currentPending, ...currentRetained]) {
          if (
            entry.runtime &&
            entry.engineId === engine.id &&
            entry.engineStore === store &&
            entry.engineTarget?.key === target.key &&
            (engine.id === "docker" ||
              JSON.stringify(entry.engineTarget.globalArgs) === JSON.stringify(target.globalArgs))
          ) {
            byId.set(entry.id, entry);
            byRuntime.set(runtimeKey(entry.kind, entry), entry);
          }
        }
        return { byId, byRuntime };
      })();
      const indexed = await currentMigrations;
      const migration =
        "id" in selected
          ? indexed.byId.get(selected.id)
          : indexed.byRuntime.get(runtimeKey(selected.runtime.kind, selected.runtime.entry));
      if (!migration?.runtime) {
        return false;
      }
      if (migration.phase === "retained") {
        await checkRetained(engine, migration);
        return true;
      }
      let runtime = migration.runtime;
      if (runtime.kind === "container") {
        const current = await readRegistryEntry(runtime.entry.containerName, { current: true });
        if (current) {
          const { runtimeState: _currentState, ...currentGeneration } = current;
          const { runtimeState: _recordedState, ...recordedGeneration } = runtime.entry;
          if (sameSandboxRegistryGeneration(currentGeneration, recordedGeneration)) {
            runtime = { kind: "container", entry: current };
          }
        }
      } else {
        const current = (await readBrowserRegistry({ current: true })).entries.find((entry) =>
          sameSandboxRegistryGeneration(entry, runtime.entry),
        );
        if (current) {
          runtime = { kind: "browser", entry: current };
        }
      }
      if (
        !relevant(runtime, migration) &&
        (await containerState(engine, migration.id, { strict: true, signal: probeSignal() })).exists
      ) {
        reconciledOwners.set(migration.id, { runtime, migration });
        return true;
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
      params.assertCurrent();
      inventory.retire(engine, migration.id, replacementRoot(migration));
      return true;
    };
    for (const runtime of owners.values()) {
      if (
        recordedMigrations.has(runtime) ||
        listed.some(({ name }) => name === runtime.entry.containerName)
      ) {
        continue;
      }
      if (await reconcileRetirement({ runtime })) {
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
      if (cutover || inventory.isRetired(engine, id)) {
        continue;
      }
      let runtime = reconciledOwners.get(id)?.runtime ?? (name ? owners.get(name) : undefined);
      if (!runtime && (await reconcileRetirement({ id })) && inventory.isRetired(engine, id)) {
        continue;
      }
      const reconciled = reconciledOwners.get(id);
      runtime ??= reconciled?.runtime;
      const recorded =
        reconciled?.migration ?? (runtime ? recordedMigrations.get(runtime) : undefined);
      const migration = recorded?.id === id ? recorded : undefined;
      const state = await containerState(engine, id, { strict: true, signal: probeSignal() });
      params.assertCurrent();
      if (!state.exists || state.sharedWorkspaceCutover) {
        continue;
      }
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
      const {
        sources,
        ownerSource,
        daemonSource,
        runtimeSource,
        verifiedRuntimeSource,
        namespaced,
      } = (comparison ??= await loadComparison(engine));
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
            destination: normalizeMountContainerPath(bind.container),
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
              destination: normalizeMountContainerPath(dockerConfig.workdir),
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
      const isIntentionalMount = (mount: InspectedSandboxMount) =>
        intentionalSources.some(
          (intentional) =>
            intentional.source === runtimeSource(mount.source) &&
            intentional.destination === normalizeMountContainerPath(mount.destination) &&
            (!intentional.readOnly || !mount.writable),
        );
      const ownsRequestedWorkspace =
        ownerWorkspace !== undefined &&
        layoutOwner !== undefined &&
        (layoutOwner.entry.sessionKey === params.scopeKey ||
          (ownerConfig?.workspaceAccess === "rw" &&
            state.mounts.some(
              (mount) =>
                isIntentionalMount(mount) &&
                normalizeMountContainerPath(mount.destination) ===
                  normalizeMountContainerPath(dockerConfig?.workdir ?? params.cfg.docker.workdir),
            ))) &&
        layoutOwner.entry.workspaceDir !== undefined &&
        layoutOwner.entry.workspaceDir.length > 0 &&
        getSandboxHostPathPolicyKey(
          resolveSandboxHostPathViaExistingAncestor(layoutOwner.entry.workspaceDir),
        ) === getSandboxHostPathPolicyKey(ownerWorkspace) &&
        (!namespaced ||
          state.mounts.some(
            (mount) =>
              mount.type === "bind" &&
              (runtimeSource(mount.source) === ownerSource || isIntentionalMount(mount)) &&
              normalizeMountContainerPath(mount.destination) ===
                normalizeMountContainerPath(dockerConfig?.workdir ?? params.cfg.docker.workdir),
          ));
      if (
        !state.mounts.some((mount) => {
          if (mount.type !== "bind") {
            return false;
          }
          const sourceKey = runtimeSource(mount.source);
          const verifiedSource = verifiedRuntimeSource(mount.source);
          if (
            ownsRequestedWorkspace &&
            verifiedSource !== undefined &&
            sources.some((candidate) => isPathInside(candidate, verifiedSource))
          ) {
            return false;
          }
          if (isIntentionalMount(mount)) {
            return false;
          }
          const comparisonSource = verifiedSource ?? sourceKey;
          const mountOverlaps = sources.some(
            (candidate) =>
              isPathInside(comparisonSource, candidate) ||
              isPathInside(candidate, comparisonSource),
          );
          if (!mountOverlaps && !runtime && (!namespaced || verifiedSource === undefined)) {
            throw new Error(
              `Cannot establish physical workspace separation for unregistered legacy sandbox ${id}. Preserve it and finish recovery through its original Gateway.`,
            );
          }
          return (
            mountOverlaps ||
            Boolean(
              (!ownsRequestedWorkspace || verifiedSource === undefined) &&
              runtime &&
              relevant(runtime, recorded),
            )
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
        inventory.retire(engine, id, replacementRoot(selectedMigration));
      } catch (cause) {
        throw new Error(
          `Legacy sandbox ${id} still exposes managed workspace root ${params.rootDir}. Its runtime and recovery work remain owned; retry after the owning operation settles. ${cause instanceof Error ? cause.message : String(cause)}`,
          { cause },
        );
      }
    }
  }
}
