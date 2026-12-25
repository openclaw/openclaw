import { getRuntimeConfig } from "../../config/config.js";
import { getSandboxBackendManager, usesSandboxRuntimeReservations } from "./backend.js";
import type { SandboxBackendManager, SandboxBackendRuntimeInfo } from "./backend.types.js";
import {
  stopCachedBrowserBridgesForContainer,
  stopCachedBrowserBridge,
  type BrowserBridgeKey,
  type CachedBrowserBridge,
} from "./browser-bridges.js";
import {
  SandboxContainerEngineNotFoundError,
  type SandboxContainerEngineTarget,
} from "./container-engine.js";
import { removeSandboxContainerRuntime } from "./container-lifecycle.js";
import { dockerSandboxBackendManager } from "./docker-backend.js";
import {
  execContainer,
  validateSandboxContainerEngineTarget,
  type SandboxContainerEngine,
} from "./docker.js";
import {
  readBrowserRegistry,
  readRegistry,
  removeBrowserRegistryEntry,
  removeRegistryEntry,
  removeSandboxRegistryRuntime,
  removeSandboxRegistryGeneration,
  type SandboxBrowserRegistryEntry,
  type SandboxRegistryEntry,
} from "./registry.js";
import { resolveSandboxAgentId } from "./shared.js";

type ListedRuntime<T> = T & { running: boolean | null; imageMatch: boolean | null };
export type SandboxContainerInfo = ListedRuntime<SandboxRegistryEntry>;
export type SandboxBrowserInfo = ListedRuntime<SandboxBrowserRegistryEntry>;

type ListOptions = {
  matches?: (entry: SandboxRegistryEntry) => boolean;
  requireLiveStatus?: boolean;
  onStatusError?: (entry: SandboxRegistryEntry, error: unknown) => void;
};

function toBrowserDockerRuntimeEntry(entry: SandboxBrowserRegistryEntry): SandboxRegistryEntry {
  return {
    ...entry,
    backendId: "docker",
    runtimeLabel: entry.containerName,
    configLabelKind: "BrowserImage",
  };
}

async function listSandboxRuntimes<T extends SandboxRegistryEntry>(
  read: () => Promise<{ entries: T[] }>,
  resolveRuntime: (entry: T) => {
    manager: SandboxBackendManager | null;
    entry: SandboxRegistryEntry;
  },
  { matches, requireLiveStatus, onStatusError }: ListOptions,
): Promise<ListedRuntime<T>[]> {
  const config = getRuntimeConfig();
  const registry = await read();
  const results: ListedRuntime<T>[] = [];
  for (const entry of registry.entries) {
    if (matches && !matches(entry)) {
      continue;
    }
    const selected = resolveRuntime(entry);
    let runtime: SandboxBackendRuntimeInfo | null;
    try {
      runtime = selected.manager
        ? await selected.manager.describeRuntime({
            entry: selected.entry,
            config,
            agentId: resolveSandboxAgentId(entry.sessionKey),
          })
        : { running: false, configLabelMatch: true };
    } catch (error) {
      if (onStatusError) {
        onStatusError(entry, error);
      } else if (
        requireLiveStatus ||
        !(error instanceof SandboxContainerEngineNotFoundError) ||
        error.engineId !== "docker"
      ) {
        throw error;
      }
      runtime = null;
    }
    results.push({
      ...entry,
      image: runtime?.actualConfigLabel ?? entry.image,
      running: runtime?.running ?? null,
      imageMatch: runtime?.configLabelMatch ?? null,
    });
  }
  return results;
}

export async function listSandboxContainers(
  options: ListOptions = {},
): Promise<SandboxContainerInfo[]> {
  return listSandboxRuntimes(
    readRegistry,
    (entry) => ({
      manager: getSandboxBackendManager(entry.backendId ?? "docker"),
      entry,
    }),
    options,
  );
}

export async function listSandboxBrowsers(
  options: ListOptions = {},
): Promise<SandboxBrowserInfo[]> {
  return listSandboxRuntimes(
    readBrowserRegistry,
    (entry) => ({
      manager: dockerSandboxBackendManager,
      entry: toBrowserDockerRuntimeEntry(entry),
    }),
    options,
  );
}

export async function removeSandboxRuntimeGeneration(params: {
  runtime:
    | { kind: "container"; entry: SandboxRegistryEntry }
    | { kind: "browser"; entry: SandboxBrowserRegistryEntry };
  database: { path: string; env: NodeJS.ProcessEnv; assertCurrent: () => void };
  engine: SandboxContainerEngine;
  id: string | null;
  bridges: ReadonlyArray<readonly [BrowserBridgeKey, CachedBrowserBridge]>;
  assertCurrent: () => void;
  assertGenerationCurrent?: () => void | Promise<void>;
  signal?: AbortSignal;
  retain?: () => Promise<void>;
  retainRegistry?: boolean;
  dockerTarget?: SandboxContainerEngineTarget;
}): Promise<void> {
  const { runtime, engine, id } = params;
  const revalidateGeneration = async () => {
    await params.assertGenerationCurrent?.();
    params.assertCurrent();
  };
  const assertCurrent = () => {
    params.database.assertCurrent();
    params.assertCurrent();
  };
  if (id !== null && !/^[a-f0-9]{64}$/u.test(id)) {
    throw new Error("Invalid sandbox runtime generation");
  }
  await revalidateGeneration();
  assertCurrent();
  const recordedTarget = runtime.kind === "container" ? runtime.entry.backendTarget : undefined;
  if (params.dockerTarget) {
    if (
      engine.id !== "docker" ||
      (recordedTarget && recordedTarget.key !== params.dockerTarget.key) ||
      JSON.stringify(engine.globalArgs ?? []) !== JSON.stringify(params.dockerTarget.globalArgs)
    ) {
      throw new Error("Original Docker daemon changed; runtime retained");
    }
    const { validateSharedWorkspaceEngineTarget } = await import("./shared-workspace-engine.js");
    await validateSharedWorkspaceEngineTarget(engine, params.dockerTarget, params.signal);
  } else {
    await validateSandboxContainerEngineTarget(engine, recordedTarget);
  }
  await revalidateGeneration();
  assertCurrent();
  await removeSandboxContainerRuntime(engine, runtime.entry.containerName, {
    id,
    assertCurrent,
    signal: params.signal,
    retain: params.retain,
  });
  const assertAbsent = async () => {
    const named = await execContainer(
      engine,
      ["inspect", "-f", "{{.Id}}", runtime.entry.containerName],
      { allowFailure: true, signal: AbortSignal.timeout(30_000) },
    );
    await revalidateGeneration();
    assertCurrent();
    if (
      named.code === 0 ||
      !/no such (?:container|object)|container .* does not exist|no container with name or id .* found/iu.test(
        named.stderr,
      )
    ) {
      throw new Error(
        "Sandbox runtime generation changed or removal is unconfirmed; custody retained",
      );
    }
  };
  await assertAbsent();
  for (const [key, bridge] of params.bridges) {
    assertCurrent();
    await stopCachedBrowserBridge(key, bridge, assertCurrent);
    await revalidateGeneration();
    assertCurrent();
  }
  if (params.bridges.length) {
    await assertAbsent();
  }
  if (params.retainRegistry) {
    return;
  }
  await removeSandboxRegistryGeneration(
    runtime.kind,
    runtime.entry,
    assertCurrent,
    params.database,
    engine.stateGuard,
  );
}

export async function removeSandboxContainer(containerName: string): Promise<void> {
  const config = getRuntimeConfig();
  const registry = await readRegistry();
  const entry = registry.entries.find((item) => item.containerName === containerName);
  if (entry) {
    const backendId = entry.backendId ?? "docker";
    const manager = getSandboxBackendManager(backendId);
    if (!manager) {
      throw new Error(
        `Sandbox backend "${backendId}" is unavailable; enable its plugin before removing this runtime.`,
      );
    }
    const { protectSharedWorkspaceFiles } = await import("./shared-workspace-files.js");
    await protectSharedWorkspaceFiles({ config, workspaces: [entry] });
    await removeSandboxRegistryRuntime(
      entry,
      (current) =>
        manager.removeRuntime({
          entry: current,
          config,
          agentId: resolveSandboxAgentId(current.sessionKey),
        }),
      { reserveRuntime: usesSandboxRuntimeReservations(backendId) },
    );
    return;
  }
  await removeRegistryEntry(containerName);
}

export async function removeSandboxBrowserContainer(containerName: string): Promise<void> {
  const config = getRuntimeConfig();
  const registry = await readBrowserRegistry();
  const entry = registry.entries.find((item) => item.containerName === containerName);
  await stopCachedBrowserBridgesForContainer(containerName);
  if (entry) {
    const { protectSharedWorkspaceFiles } = await import("./shared-workspace-files.js");
    await protectSharedWorkspaceFiles({ config, workspaces: [entry] });
    await dockerSandboxBackendManager.removeRuntime({
      entry: toBrowserDockerRuntimeEntry(entry),
      config,
    });
  }
  await removeBrowserRegistryEntry(containerName);
}
