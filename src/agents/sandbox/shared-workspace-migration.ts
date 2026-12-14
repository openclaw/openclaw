import net from "node:net";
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
import { SANDBOX_AGENT_WORKSPACE_MOUNT } from "./constants.js";
import {
  DOCKER_SANDBOX_ENGINE,
  execContainer,
  SandboxContainerEngineNotFoundError,
  type SandboxContainerEngine,
} from "./container-engine.js";
import { containerState } from "./container-inspect.js";
import { resolveDockerSourceNamespace } from "./docker-mount-source.js";
import {
  bindDockerPersistentTarget,
  captureDockerPersistentTarget,
} from "./docker-persistent-target.js";
import {
  getSandboxHostPathPolicyKey,
  resolveSandboxHostPathViaExistingAncestor,
} from "./host-paths.js";
import { bindPodmanSandboxEngine, resolvePodmanSandboxRuntimeInfo } from "./podman-runtime.js";
import { readBrowserRegistry, readRegistry, readSharedWorkspaceMigrations } from "./registry.js";
import {
  bindSharedWorkspaceDockerTarget,
  captureSharedWorkspaceEngineStore,
  validateSharedWorkspaceEngineTarget,
} from "./shared-workspace-engine.js";
import type { SharedWorkspaceRuntime } from "./shared-workspace-migration.types.js";
import { retireLegacySharedWorkspaceRuntime } from "./shared-workspace-retirement.js";
import type { SandboxConfig } from "./types.js";

async function absentDockerSocket(detail: string, signal: AbortSignal): Promise<boolean> {
  const endpoint =
    /^Cannot connect to the Docker daemon at ([^\n]+)\. Is the docker daemon running\?$/u.exec(
      detail,
    )?.[1];
  const socketPath = endpoint?.startsWith("unix:///")
    ? endpoint.slice("unix://".length)
    : process.platform === "win32"
      ? (endpoint?.startsWith("npipe:////./pipe/")
          ? endpoint.slice("npipe://".length)
          : /\bopen (\/\/\.\/pipe\/[^:\n]+):/u.exec(detail)?.[1]
        )?.replaceAll("/", "\\")
      : undefined;
  if (!socketPath) {
    return false;
  }
  return await new Promise<boolean>((resolve) => {
    const socket = net.createConnection({ path: socketPath, signal });
    socket.once("connect", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      socket.destroy();
      resolve(error.code === "ENOENT" || error.code === "ECONNREFUSED");
    });
  });
}

function intentionalWorkspaceSource(runtime: SharedWorkspaceRuntime, config?: OpenClawConfig) {
  if (!config || !runtime.entry.workspaceDir) {
    return undefined;
  }
  const agentId = parseAgentSessionKey(runtime.entry.sessionKey)?.agentId;
  if (resolveSandboxConfigForAgent(config, agentId).workspaceAccess !== "rw") {
    return undefined;
  }
  const recorded = resolveSandboxHostPathViaExistingAncestor(runtime.entry.workspaceDir);
  return (agentId ? [agentId] : listAgentIds(config)).some(
    (id) =>
      getSandboxHostPathPolicyKey(
        resolveSandboxHostPathViaExistingAncestor(resolveAgentWorkspaceDir(config, id)),
      ) === getSandboxHostPathPolicyKey(recorded),
  )
    ? recorded
    : undefined;
}

/** A configured root may be an alias; a generated managed leaf may not. */
export async function prepareManagedSandboxWorkspaceDirectory(params: {
  cfg: SandboxConfig;
  config?: OpenClawConfig;
  rootDir: string;
  workspaceDir: string;
  scopeKey: string;
  guard?: WorkspaceStateGuard;
  signal?: AbortSignal;
  assertCurrent?: () => void;
}): Promise<void> {
  const assertCurrent = () => {
    params.assertCurrent?.();
    params.guard?.assertHost?.();
  };
  assertCurrent();
  await runWorkspaceFilesystemOperation({ kind: "mkdir", dir: params.rootDir }, params.guard);
  assertCurrent();
  await assertLegacySharedWorkspaceRetired({ ...params, assertCurrent });
  const root = await openFsSafeRoot(params.rootDir, {
    mutationSymlinks: "reject",
    assertBeforeMutation: assertCurrent,
  });
  await root.mkdir(path.relative(params.rootDir, params.workspaceDir));
}

/**
 * Old shared containers mounted the namespace root, so changing future mount
 * selection cannot revoke their access. The canonical runtime owner preserves
 * recoverable work and retires only locally owned, idle generations.
 */
export async function assertLegacySharedWorkspaceRetired(params: {
  cfg: SandboxConfig;
  config?: OpenClawConfig;
  rootDir: string;
  workspaceDir?: string;
  scopeKey: string;
  assertCurrent: () => void;
  guard?: WorkspaceStateGuard;
  signal?: AbortSignal;
}): Promise<void> {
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
    { engine: SandboxContainerEngine; owners: Map<string, SharedWorkspaceRuntime> }
  >();
  let currentDockerEngine: Promise<SandboxContainerEngine> | undefined;
  const resolveCurrentDockerEngine = () =>
    (currentDockerEngine ??= racePromiseWithAbortSignal(
      captureDockerPersistentTarget(),
      params.signal,
    ).then((target) => (target ? bindDockerPersistentTarget(target) : DOCKER_SANDBOX_ENGINE)));
  const addEngine = (engine: SandboxContainerEngine, owner?: (typeof registered)[number]) => {
    const key = JSON.stringify([engine.id, engine.globalArgs ?? []]);
    let selected = engines.get(key);
    if (!selected) {
      selected = { engine, owners: new Map() };
      engines.set(key, selected);
    }
    if (owner) {
      selected.owners.set(owner.entry.containerName, owner);
    }
  };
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
    const recordedTarget = runtime.kind === "container" ? runtime.entry.backendTarget : undefined;
    const target = receipt?.engineTarget ?? recordedTarget;
    let engine: SandboxContainerEngine;
    try {
      if (backend === "podman") {
        if (!target || !receipt?.engineStore) {
          throw new Error("The original Podman container store is not recorded.");
        }
        engine = bindPodmanSandboxEngine(target);
        const store = await captureSharedWorkspaceEngineStore(engine, params.signal);
        if (receipt && store !== receipt.engineStore) {
          throw new Error("The original Podman container store changed.");
        }
      } else {
        if (!target) {
          throw new Error("The original Docker daemon is not recorded.");
        }
        engine = bindSharedWorkspaceDockerTarget(target);
      }
      if (engine.id === "docker") {
        await validateSharedWorkspaceEngineTarget(engine, target!, params.signal);
        if (!receipt) {
          const current = await containerState(engine, runtime.entry.containerName, {
            strict: true,
            signal: probeSignal(),
          });
          if (current.exists && !current.sharedWorkspaceCutover) {
            if (
              current.sessionKey !== runtime.entry.sessionKey ||
              (runtime.entry.configHash && current.configHash !== runtime.entry.configHash)
            ) {
              throw new Error("The legacy sandbox no longer matches its recorded owner.");
            }
          }
          if (!current.exists || !current.sharedWorkspaceCutover) {
            throw new Error("The legacy sandbox physical generation is not recorded.");
          }
        }
      }
    } catch (cause) {
      params.signal?.throwIfAborted();
      const command = formatCliCommand(
        `openclaw sandbox recreate --runtime ${runtime.entry.containerName}${runtime.kind === "browser" ? " --browser" : ""}`,
      );
      throw new Error(
        `Cannot establish the workspace mounts of legacy sandbox ${runtime.entry.containerName} before preparing ${params.rootDir}. ` +
          `Stop this Gateway, select the original engine, and use ${command} to confirm ownership and preserve its runtime work before recreation. ${cause instanceof Error ? cause.message : String(cause)}`,
        { cause },
      );
    }
    params.assertCurrent();
    addEngine(engine, runtime);
  }
  const optionalEngine = async (resolve: () => Promise<SandboxContainerEngine>) => {
    const signal = probeSignal();
    try {
      const engine = await racePromiseWithAbortSignal(resolve(), signal);
      await execContainer(
        engine,
        ["info", "--format", engine.id === "docker" ? "{{.ID}}" : "{{json .Store}}"],
        { signal },
      );
      return engine;
    } catch (cause) {
      signal.throwIfAborted();
      const detail = cause instanceof Error ? cause.message : String(cause);
      if (
        cause instanceof SandboxContainerEngineNotFoundError ||
        (!/permission denied|access denied|unauthorized|forbidden/iu.test(detail) &&
          (/(?:dial|connect|socket)[^\n]*(?:no such file or directory|connection refused)/iu.test(
            detail,
          ) ||
            (await absentDockerSocket(detail, signal))))
      ) {
        return undefined;
      }
      throw new Error(
        "Cannot inspect a selected sandbox engine; workspace admission remains blocked.",
        { cause },
      );
    }
  };
  const resolveCurrentPodmanEngine = async () =>
    bindPodmanSandboxEngine(
      (await racePromiseWithAbortSignal(resolvePodmanSandboxRuntimeInfo(), params.signal)).target,
    );
  if (params.cfg.backend === "docker") {
    addEngine(await resolveCurrentDockerEngine());
  } else {
    const docker = await optionalEngine(resolveCurrentDockerEngine);
    if (docker) {
      addEngine(docker);
    }
  }
  if (params.cfg.backend === "podman") {
    addEngine(await resolveCurrentPodmanEngine());
  } else {
    const podman = await optionalEngine(resolveCurrentPodmanEngine);
    if (podman) {
      addEngine(podman);
    }
  }
  params.assertCurrent();
  for (const { engine, owners } of engines.values()) {
    for (const migration of pending) {
      const runtime = owners.get(migration.containerName);
      if (
        !runtime ||
        runtime.kind !== migration.kind ||
        runtime.entry.createdAtMs !== migration.createdAtMs ||
        engine.id !== migration.engineId ||
        JSON.stringify(engine.globalArgs ?? []) !==
          JSON.stringify(
            migration.engineId === "podman" && migration.engineTarget
              ? bindPodmanSandboxEngine(migration.engineTarget).globalArgs
              : (migration.engineTarget?.globalArgs ?? []),
          )
      ) {
        continue;
      }
      if (!isPathInside(migration.rootDir, requestedWorkspace)) {
        const original = await containerState(engine, migration.id, {
          strict: true,
          signal: probeSignal(),
        });
        params.assertCurrent();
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
        pending: migration,
      });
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
    const listed = await execContainer(
      engine,
      [
        "ps",
        "--all",
        "--no-trunc",
        "--format",
        "{{.ID}}\t{{.Names}}",
        "--filter",
        "label=openclaw.sandbox=1",
      ],
      { signal: probeSignal() },
    );
    params.assertCurrent();
    for (const line of listed.stdout.trim().split(/\r?\n/u).filter(Boolean)) {
      const [id, name] = line.split("\t", 2);
      if (!id || !/^[a-f0-9]{64}$/u.test(id)) {
        throw new Error("Shared sandbox inventory returned an invalid runtime identity.");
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
      const { sources, daemonSource, runtimeSource, namespaced } = (comparison ??=
        await loadComparison());
      const runtime = name ? owners.get(name) : undefined;
      const layoutOwner =
        runtime ??
        registered.find(
          (candidate) =>
            candidate.entry.containerName === name &&
            (candidate.kind === "browser" ? "docker" : (candidate.entry.backendId ?? "docker")) ===
              engine.id &&
            state.sessionKey === candidate.entry.sessionKey &&
            (!candidate.entry.configHash || candidate.entry.configHash === state.configHash) &&
            (intentionalWorkspaceSource(candidate, params.config) ||
              (params.config &&
                resolveSandboxConfigForAgent(
                  params.config,
                  parseAgentSessionKey(candidate.entry.sessionKey)?.agentId,
                ).workspaceAccess === "ro") ||
              (candidate.entry.sessionKey === params.scopeKey &&
                candidate.entry.workspaceDir &&
                getSandboxHostPathPolicyKey(
                  resolveSandboxHostPathViaExistingAncestor(candidate.entry.workspaceDir),
                ) === getSandboxHostPathPolicyKey(requestedWorkspace))),
        );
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
      // Browser images keep their image workdir, so inspect all mounts
      // rather than infer the legacy workspace from Config.WorkingDir.
      if (
        !state.mounts.some((mount) => {
          if (mount.type !== "bind") {
            return false;
          }
          const sourceKey = runtimeSource(mount.source);
          if (
            !namespaced &&
            layoutOwner?.entry.sessionKey === params.scopeKey &&
            layoutOwner.entry.workspaceDir &&
            getSandboxHostPathPolicyKey(
              resolveSandboxHostPathViaExistingAncestor(layoutOwner.entry.workspaceDir),
            ) === getSandboxHostPathPolicyKey(requestedWorkspace) &&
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
          const overlaps = sources.some(
            (candidate) => isPathInside(sourceKey, candidate) || isPathInside(candidate, sourceKey),
          );
          if (!overlaps) {
            throw new Error(
              `Cannot establish separation of legacy sandbox ${id} bind source ${mount.source} from ${requestedWorkspace} in the original engine filesystem. Preserve the runtime and finish recovery through its original Gateway.`,
            );
          }
          return overlaps;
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
      const migration = pending.find(
        (candidate) =>
          candidate.kind === runtime.kind &&
          candidate.containerName === runtime.entry.containerName &&
          candidate.createdAtMs === runtime.entry.createdAtMs &&
          candidate.id === id,
      );
      if (!migration) {
        const command = formatCliCommand(
          `openclaw sandbox recreate --runtime ${runtime.entry.containerName}${runtime.kind === "browser" ? " --browser" : ""}`,
        );
        throw new Error(
          `Legacy sandbox ${id} exposes ${requestedWorkspace}, but its physical generation is not recorded. Stop this Gateway, select the original engine, and use ${command} to confirm ownership and preserve its runtime work before recreation.`,
        );
      }
      try {
        await retireLegacySharedWorkspaceRuntime({
          runtime,
          engine,
          id,
          rootDir: canonicalRoot,
          guard: params.guard,
          assertCurrent: params.assertCurrent,
          signal: params.signal,
          pending: migration,
        });
      } catch (cause) {
        throw new Error(
          `Legacy sandbox ${id} still exposes managed workspace root ${params.rootDir}. Its runtime and recovery work remain owned; retry after the owning operation settles. ${cause instanceof Error ? cause.message : String(cause)}`,
          { cause },
        );
      }
    }
  }
}
