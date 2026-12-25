import { getRuntimeConfig } from "../../config/config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { getSandboxBackendManager, usesSandboxRuntimeReservations } from "./backend.js";
import type { SandboxBackendManager, SandboxBackendRuntimeInfo } from "./backend.types.js";
import {
  stopCachedBrowserBridgesForContainer,
  stopCachedBrowserBridge,
  type BrowserBridgeKey,
  type CachedBrowserBridge,
} from "./browser-bridges.js";
import { withSandboxBrowserContainerLifecycle } from "./browser.js";
import { SandboxContainerEngineNotFoundError } from "./container-engine.js";
import { removeSandboxContainerRuntime } from "./container-lifecycle.js";
import { dockerSandboxBackendManager, podmanSandboxBackendManager } from "./docker-backend.js";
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
import { sshSandboxBackendManager } from "./ssh-backend.js";

type ListedRuntime<T> = T & { running: boolean | null; imageMatch: boolean | null };
export type SandboxContainerInfo = ListedRuntime<SandboxRegistryEntry>;
export type SandboxBrowserInfo = ListedRuntime<SandboxBrowserRegistryEntry>;

type ListOptions = {
  matches?: (entry: SandboxRegistryEntry) => boolean;
  requireLiveStatus?: boolean;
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
  { matches, requireLiveStatus }: ListOptions,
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
      if (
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
  await validateSandboxContainerEngineTarget(
    engine,
    runtime.kind === "container" ? runtime.entry.backendTarget : undefined,
  );
  await revalidateGeneration();
  assertCurrent();
  await removeSandboxContainerRuntime(engine, runtime.entry.containerName, {
    id,
    assertCurrent,
    signal: params.signal,
  });
  const assertAbsent = async () => {
    const named = await execContainer(
      engine,
      ["inspect", "-f", "{{.Id}}", runtime.entry.containerName],
      { allowFailure: true, signal: AbortSignal.timeout(30_000) },
    );
    await revalidateGeneration();
    assertCurrent();
    if (named.code === 0 || !/no such (?:container|object)|does not exist/iu.test(named.stderr)) {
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
  await removeSandboxRegistryGeneration(
    runtime.kind,
    runtime.entry,
    assertCurrent,
    params.database,
    engine.stateGuard,
  );
}

function resolveLiveSandboxRemovalRunner(
  manager: SandboxBackendManager,
):
  | ((params: {
      entry: SandboxRegistryEntry;
      config: OpenClawConfig;
      agentId?: string;
      assertCurrent: () => void;
      onBeforeEffect?: () => void;
    }) => Promise<void>)
  | null {
  if (manager === dockerSandboxBackendManager) {
    return ({ entry, assertCurrent, onBeforeEffect }) =>
      dockerSandboxBackendManager.removeLiveRuntime({ entry, assertCurrent, onBeforeEffect });
  }
  if (manager === podmanSandboxBackendManager) {
    return ({ entry, assertCurrent, onBeforeEffect }) =>
      podmanSandboxBackendManager.removeLiveRuntime({ entry, assertCurrent, onBeforeEffect });
  }
  if (manager === sshSandboxBackendManager) {
    return (params) => sshSandboxBackendManager.removeLiveRuntime(params);
  }
  return null;
}

export async function removeSandboxContainer(
  containerName: string,
  options?: { config?: OpenClawConfig; assertCurrent?: () => void },
): Promise<void> {
  const config = options?.config ?? getRuntimeConfig();
  const assertCurrent = options?.assertCurrent;
  assertCurrent?.();
  const registry = await readRegistry();
  assertCurrent?.();
  const entry = registry.entries.find((item) => item.containerName === containerName);
  if (entry) {
    const backendId = entry.backendId ?? "docker";
    const manager = getSandboxBackendManager(backendId);
    if (!manager) {
      throw new Error(
        `Sandbox backend "${backendId}" is unavailable; enable its plugin before removing this runtime.`,
      );
    }
    if (assertCurrent) {
      const liveRemove = resolveLiveSandboxRemovalRunner(manager);
      if (!liveRemove) {
        throw new Error(
          `Sandbox backend "${backendId}" does not support live request-authority enforcement for sandbox.recreate; use offline \`openclaw sandbox recreate\` instead. Registry custody retained.`,
        );
      }
      await removeSandboxRegistryRuntime(
        entry,
        (current, hooks) =>
          liveRemove({
            entry: current,
            config,
            agentId: resolveSandboxAgentId(current.sessionKey),
            assertCurrent: hooks!.assertCurrent,
            onBeforeEffect: hooks!.markEffectStarted,
          }),
        {
          reserveRuntime: usesSandboxRuntimeReservations(backendId),
          assertCurrent,
        },
      );
      return;
    }
    await removeSandboxRegistryRuntime(
      entry,
      (current) =>
        manager.removeRuntime({
          entry: current,
          config,
          agentId: resolveSandboxAgentId(current.sessionKey),
        }),
      {
        reserveRuntime: usesSandboxRuntimeReservations(backendId),
      },
    );
    return;
  }
  await removeRegistryEntry(containerName, undefined, undefined, assertCurrent);
}

export async function removeSandboxBrowserContainer(
  containerName: string,
  options?: { assertCurrent?: () => void },
): Promise<void> {
  const assertCurrent = options?.assertCurrent;
  assertCurrent?.();
  await withSandboxBrowserContainerLifecycle(containerName, async () => {
    assertCurrent?.();
    const registry = await readBrowserRegistry();
    assertCurrent?.();
    const entry = registry.entries.find((item) => item.containerName === containerName);
    await stopCachedBrowserBridgesForContainer(containerName, assertCurrent);
    if (entry) {
      assertCurrent?.();
      const dockerEntry = toBrowserDockerRuntimeEntry(entry);
      if (assertCurrent) {
        await dockerSandboxBackendManager.removeLiveRuntime({
          entry: dockerEntry,
          assertCurrent,
        });
      } else {
        await dockerSandboxBackendManager.removeRuntime({
          entry: dockerEntry,
          config: {},
        });
      }
      // Container removal already completed; settle the browser registry entry without re-checking request authority.
      await removeSandboxRegistryGeneration("browser", entry);
      return;
    }
    await removeBrowserRegistryEntry(containerName, assertCurrent);
  });
}
