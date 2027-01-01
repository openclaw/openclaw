import { getRuntimeConfig } from "../../config/config.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { getSandboxBackendManager, usesSandboxRuntimeReservations } from "./backend.js";
import type { SandboxBackendManager, SandboxBackendRuntimeInfo } from "./backend.types.js";
import {
  BROWSER_BRIDGES,
  stopCachedBrowserBridgesForContainer,
  stopCachedBrowserBridge,
  type BrowserBridgeKey,
  type CachedBrowserBridge,
} from "./browser-bridges.js";
import { SHARED_SANDBOX_CONFIG_HASH_PREFIX } from "./config-hash.js";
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
  assertSandboxRegistryRetirementCurrent,
  removeBrowserRegistryEntry,
  removeRegistryEntry,
  removeSandboxRegistryRuntime,
  removeSandboxRegistryGeneration,
  type SandboxBrowserRegistryEntry,
  type SandboxRegistryEntry,
} from "./registry.js";
import { sameSandboxRegistryGeneration } from "./registry.kernel.js";
import type { SandboxRecoveryConfirmation } from "./shared-workspace-retirement.js";
import { resolveSandboxAgentId } from "./shared.js";

type ListedRuntime<T> = T & { running: boolean | null; imageMatch: boolean | null };
export type SandboxContainerInfo = ListedRuntime<SandboxRegistryEntry>;
export type SandboxBrowserInfo = ListedRuntime<SandboxBrowserRegistryEntry>;

type ListOptions = {
  matches?: (entry: SandboxRegistryEntry) => boolean;
  liveStatus?: "required" | "skip";
};
type NamedRecovery = SandboxRecoveryConfirmation & { signal?: AbortSignal };
type RegisteredRuntime =
  | { kind: "container"; entry: SandboxRegistryEntry }
  | { kind: "browser"; entry: SandboxBrowserRegistryEntry };

const previousShared = (entry: SandboxRegistryEntry | SandboxBrowserRegistryEntry) =>
  entry.sessionKey === "shared" && !entry.configHash?.startsWith(SHARED_SANDBOX_CONFIG_HASH_PREFIX);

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
  { matches, liveStatus }: ListOptions,
): Promise<ListedRuntime<T>[]> {
  const config = getRuntimeConfig();
  const registry = await read();
  const results: ListedRuntime<T>[] = [];
  for (const entry of registry.entries) {
    if (matches && !matches(entry)) {
      continue;
    }
    if (liveStatus === "skip") {
      results.push({ ...entry, running: null, imageMatch: null });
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
        liveStatus === "required" ||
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
  runtime: RegisteredRuntime;
  database: { path: string; env: NodeJS.ProcessEnv; assertCurrent: () => void };
  engine: SandboxContainerEngine;
  target?: SandboxContainerEngineTarget;
  id: string | null;
  bridges: ReadonlyArray<readonly [BrowserBridgeKey, CachedBrowserBridge]>;
  assertCurrent: () => void;
  assertGenerationCurrent?: () => void | Promise<void>;
  signal?: AbortSignal;
  retainRegistration?: true;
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
    params.signal,
  );
  await revalidateGeneration();
  assertCurrent();
  if (engine.id === "docker" && previousShared(runtime.entry)) {
    const { retirePreviousSharedStreams } = await import("./shared-workspace-retirement.js");
    await retirePreviousSharedStreams({
      runtime,
      engine,
      target: params.target,
      id,
      database: params.database,
      assertCurrent: () => {
        assertCurrent();
        assertSandboxRegistryRetirementCurrent(runtime.kind, runtime.entry, params.database);
      },
      signal: params.signal ?? new AbortController().signal,
    });
    await revalidateGeneration();
    assertCurrent();
  }
  await removeSandboxContainerRuntime(engine, runtime.entry.containerName, {
    id,
    assertCurrent,
    signal: params.signal,
  });
  const assertAbsent = async () => {
    const timeout = AbortSignal.timeout(resolveTimeoutMs("sandbox.engine-command", 30_000));
    const named = await execContainer(
      engine,
      ["inspect", "-f", "{{.Id}}", runtime.entry.containerName],
      {
        allowFailure: true,
        signal: params.signal ? AbortSignal.any([params.signal, timeout]) : timeout,
      },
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
  if (!params.retainRegistration) {
    await removeSandboxRegistryGeneration(
      runtime.kind,
      runtime.entry,
      assertCurrent,
      params.database,
      engine.stateGuard,
    );
  }
}

async function prepareNativeRecovery(
  runtime: RegisteredRuntime,
  assertCallerCurrent: (() => void) | undefined,
  named?: NamedRecovery,
) {
  const assertCurrent = () => assertCallerCurrent?.();
  const { prepareSandboxRecoveryGeneration } = await import("./shared-workspace-retirement.js");
  const generation = await prepareSandboxRecoveryGeneration(
    runtime,
    assertCurrent,
    named?.signal ?? new AbortController().signal,
    named,
  );
  const context = captureOpenClawStateWorkerContext();
  return (current: RegisteredRuntime, retainRegistration?: true) => {
    const signal = named?.signal
      ? AbortSignal.any([
          named.signal,
          AbortSignal.timeout(resolveTimeoutMs("sandbox.runtime-removal", 120_000)),
        ])
      : undefined;
    return removeSandboxRuntimeGeneration({
      runtime: current,
      database: {
        path: context.admission.databasePath,
        env: context.environment,
        assertCurrent: () => context.admission.assertCurrent(),
      },
      engine: generation.engine,
      target: generation.target,
      id: generation.id,
      bridges:
        current.kind === "browser"
          ? [...BROWSER_BRIDGES].filter(
              ([, bridge]) => bridge.containerName === current.entry.containerName,
            )
          : [],
      assertCurrent,
      assertGenerationCurrent: async () => {
        await generation.validate(signal);
        assertSandboxRegistryRetirementCurrent(current.kind, current.entry);
      },
      signal,
      retainRegistration,
    });
  };
}

export async function removeSandboxContainer(
  containerName: string,
  assertCurrent?: () => void,
  named?: NamedRecovery,
): Promise<void> {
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
    assertCurrent?.();
    if (named?.originalDockerDaemon && backendId !== "docker") {
      throw new Error("--original-docker-daemon applies only to Docker runtimes.");
    }
    if (named?.originalPodmanStore !== undefined && backendId !== "podman") {
      throw new Error(
        "--original-podman-store applies only to previous shared local Podman runtimes.",
      );
    }
    const removeGeneration =
      (named || previousShared(entry)) && (backendId === "docker" || backendId === "podman")
        ? await prepareNativeRecovery({ kind: "container", entry }, assertCurrent, named)
        : undefined;
    await removeSandboxRegistryRuntime(
      entry,
      async (current) => {
        assertCurrent?.();
        if (removeGeneration) {
          const { runtimeState: _state, ...currentGeneration } = current;
          const { runtimeState: _initialState, ...initialGeneration } = entry;
          if (!sameSandboxRegistryGeneration(currentGeneration, initialGeneration)) {
            throw new Error("Sandbox runtime generation changed during recreation.");
          }
          await removeGeneration({ kind: "container", entry: current }, true);
          return;
        }
        return manager.removeRuntime({
          entry: current,
          config,
          agentId: resolveSandboxAgentId(current.sessionKey),
        });
      },
      { reserveRuntime: usesSandboxRuntimeReservations(backendId) },
    );
    return;
  }
  await removeRegistryEntry(containerName);
}

export async function removeSandboxBrowserContainer(
  containerName: string,
  assertCurrent?: () => void,
  named?: NamedRecovery,
): Promise<void> {
  const config = getRuntimeConfig();
  const registry = await readBrowserRegistry();
  const entry = registry.entries.find((item) => item.containerName === containerName);
  if (entry && (named || previousShared(entry))) {
    const runtime = { kind: "browser" as const, entry };
    const removeGeneration = await prepareNativeRecovery(runtime, assertCurrent, named);
    await removeGeneration(runtime);
    return;
  }
  await stopCachedBrowserBridgesForContainer(containerName);
  if (entry) {
    await dockerSandboxBackendManager.removeRuntime({
      entry: toBrowserDockerRuntimeEntry(entry),
      config,
    });
  }
  await removeBrowserRegistryEntry(containerName);
}
