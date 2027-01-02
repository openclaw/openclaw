import { getRuntimeConfig } from "../../config/config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { isAbortError } from "../../infra/abort-signal.js";
import { getSandboxBackendManager, usesSandboxRuntimeReservations } from "./backend.js";
import type { SandboxBackendManager, SandboxBackendRuntimeInfo } from "./backend.types.js";
import {
  BROWSER_BRIDGES,
  stopCachedBrowserBridgesForContainer,
  stopCachedBrowserBridge,
  type BrowserBridgeKey,
  type CachedBrowserBridge,
} from "./browser-bridges.js";
import { SandboxContainerEngineNotFoundError } from "./container-engine.js";
import { inspectSharedDockerRuntime } from "./container-inspect.js";
import { removeSandboxContainerRuntime } from "./container-lifecycle.js";
import { dockerSandboxBackendManager, prepareSharedDockerRemoval } from "./docker-backend.js";
import {
  SharedDockerIdentityError,
  sandboxInspectionSignal,
  verifyDockerDaemon,
} from "./docker-persistent-target.js";
import {
  execContainer,
  validateSandboxContainerEngineTarget,
  type SandboxContainerEngine,
} from "./docker.js";
import {
  withSandboxRegistryEntryLock,
  assertSandboxRegistryRetirementCurrent,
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

type ListedRuntime<T> = T & {
  running: boolean | null;
  imageMatch: boolean | null;
  unknownReason?: "docker-identity" | "docker-inspection" | "inspection";
  inspectionFailure?: { error: unknown };
};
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
  resolveRuntime: (entry: T) => null | {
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
    let runtime: SandboxBackendRuntimeInfo | null;
    try {
      const selected = resolveRuntime(entry);
      if (!selected) {
        results.push({ ...entry, running: null, imageMatch: null });
        continue;
      }
      if (!selected.manager) {
        throw new Error("Sandbox runtime manager is unavailable.");
      }
      runtime = await selected.manager.describeRuntime({
        entry: selected.entry,
        config,
        agentId: resolveSandboxAgentId(entry.sessionKey),
      });
    } catch (error) {
      if (isAbortError(error)) {
        throw error;
      }
      if (entry.sessionKey === "shared" && (entry.backendId ?? "docker") === "docker") {
        results.push({
          ...entry,
          running: null,
          imageMatch: null,
          unknownReason:
            error instanceof SharedDockerIdentityError ? "docker-identity" : "docker-inspection",
          ...(requireLiveStatus ? { inspectionFailure: { error } } : {}),
        });
        continue;
      }
      const remote =
        entry.sessionKey === "shared" &&
        (entry.backendId === "ssh" || entry.backendId === "openshell");
      if (requireLiveStatus && !remote) {
        throw error;
      }
      const missingDocker =
        error instanceof SandboxContainerEngineNotFoundError && error.engineId === "docker";
      results.push({
        ...entry,
        running: null,
        imageMatch: null,
        ...(!remote && !missingDocker ? { unknownReason: "inspection" as const } : {}),
      });
      continue;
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
    (entry) =>
      entry.sessionKey === "shared" &&
      (entry.backendId ?? "docker") === "docker" &&
      !entry.backendTarget &&
      !entry.dockerDaemonId
        ? null
        : {
            manager: getSandboxBackendManager(entry.backendId ?? "docker", entry.sessionKey),
            entry,
          },
    options,
  );
}

export async function listSandboxBrowsers(
  options: ListOptions = {},
): Promise<SandboxBrowserInfo[]> {
  return listSandboxRuntimes(
    readBrowserRegistry,
    (entry) =>
      entry.sessionKey === "shared" && !entry.backendTarget && !entry.dockerDaemonId
        ? null
        : {
            manager: dockerSandboxBackendManager,
            entry: toBrowserDockerRuntimeEntry(entry),
          },
    options,
  );
}

export async function removeSandboxRuntimeGeneration(params: {
  runtime:
    | { kind: "container"; entry: SandboxRegistryEntry }
    | { kind: "browser"; entry: SandboxBrowserRegistryEntry };
  database: { path?: string; env?: NodeJS.ProcessEnv; assertCurrent: () => void };
  engine: SandboxContainerEngine;
  id: string | null;
  bridges: ReadonlyArray<readonly [BrowserBridgeKey, CachedBrowserBridge]>;
  assertCurrent: () => void;
  verify?: (signal?: AbortSignal) => Promise<void>;
  assertGenerationCurrent?: () => void | Promise<void>;
  signal?: AbortSignal;
}): Promise<void> {
  const { runtime, engine, id } = params;
  const verify =
    params.verify ??
    (async (signal?: AbortSignal) => {
      if (runtime.entry.dockerDaemonId) {
        await verifyDockerDaemon(engine, runtime.entry.dockerDaemonId, signal);
      } else {
        await validateSandboxContainerEngineTarget(engine, runtime.entry.backendTarget, signal);
      }
    });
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
  await verify();
  await revalidateGeneration();
  assertCurrent();
  await removeSandboxContainerRuntime(engine, runtime.entry.containerName, {
    id,
    assertCurrent,
    signal: params.signal,
  });
  const assertAbsent = async () => {
    const signal = sandboxInspectionSignal(params.signal);
    const named = await execContainer(
      engine,
      ["inspect", "-f", "{{.Id}}", runtime.entry.containerName],
      { allowFailure: true, signal },
    );
    await revalidateGeneration();
    assertCurrent();
    await verify(signal);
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

export async function prepareSandboxRemoval(
  entry: SandboxRegistryEntry,
  config: OpenClawConfig,
  explicitRecreate: boolean,
  assertCurrent?: () => void,
  guard?: SandboxContainerEngine["stateGuard"],
) {
  const backendId = entry.backendId ?? "docker";
  const shared = entry.sessionKey === "shared";
  const sharedSsh = shared && backendId === "ssh";
  if (sharedSsh && (!entry.runtimeState || entry.runtimeState === "ready")) {
    const manager = getSandboxBackendManager(backendId, entry.sessionKey);
    const state = await manager?.describeRuntime({ entry, config });
    assertCurrent?.();
    if (!state?.running || !state.configLabelMatch) {
      throw new Error("Cannot verify the shared SSH workspace before removal.");
    }
  }
  return {
    reserveRuntime: sharedSsh || usesSandboxRuntimeReservations(backendId),
    remove:
      shared && backendId === "docker"
        ? await prepareSharedDockerRemoval(entry, explicitRecreate, assertCurrent, guard)
        : undefined,
  };
}

export async function removeSandboxContainer(
  containerName: string,
  assertCurrent?: () => void,
  explicitRecreate = false,
): Promise<void> {
  const config = getRuntimeConfig();
  const registry = await readRegistry();
  const entry = registry.entries.find((item) => item.containerName === containerName);
  if (entry) {
    const backendId = entry.backendId ?? "docker";
    const manager = getSandboxBackendManager(backendId, entry.sessionKey);
    if (!manager) {
      throw new Error(
        `Sandbox backend "${backendId}" is unavailable; enable its plugin before removing this runtime.`,
      );
    }
    assertCurrent?.();
    const { remove, reserveRuntime } = await prepareSandboxRemoval(
      entry,
      config,
      explicitRecreate,
      assertCurrent,
    );
    assertCurrent?.();
    await removeSandboxRegistryRuntime(
      entry,
      (current) => {
        assertCurrent?.();
        if (remove) {
          return remove();
        }
        return manager.removeRuntime({
          entry: current,
          config,
          ...(explicitRecreate ? { explicitRecreate } : {}),
          agentId: resolveSandboxAgentId(current.sessionKey),
        });
      },
      { reserveRuntime },
    );
    return;
  }
  await removeRegistryEntry(containerName);
}

export async function removeSharedSandboxBrowser(
  entry: SandboxBrowserRegistryEntry,
  assertCurrent: () => void,
  explicitRecreate = false,
  guard?: SandboxContainerEngine["stateGuard"],
) {
  const check = () => {
    assertCurrent();
    assertSandboxRegistryRetirementCurrent("browser", entry);
  };
  check();
  const { engine, state, verify } = await inspectSharedDockerRuntime(entry, {
    browser: true,
    explicitRecreate,
    guard,
  });
  await guard?.prepareHost?.();
  check();
  await removeSandboxRuntimeGeneration({
    runtime: { kind: "browser", entry },
    engine,
    database: { assertCurrent },
    id: state.exists ? state.id : null,
    bridges: [...BROWSER_BRIDGES].filter(
      ([, bridge]) => bridge.containerName === entry.containerName,
    ),
    verify,
    assertCurrent: check,
  });
}

export async function removeSandboxBrowserContainer(
  containerName: string,
  assertCurrent: () => void = () => {},
  explicitRecreate = false,
): Promise<void> {
  const config = getRuntimeConfig();
  const registry = await readBrowserRegistry();
  const entry = registry.entries.find((item) => item.containerName === containerName);
  if (entry?.sessionKey === "shared") {
    return withSandboxRegistryEntryLock(entry, async () => {
      if (
        !(await readBrowserRegistry()).entries.some(
          (current) => current.containerName === containerName,
        )
      ) {
        throw new Error("Shared browser registration changed during removal.");
      }
      await removeSharedSandboxBrowser(entry, assertCurrent, explicitRecreate);
    });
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
