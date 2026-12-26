import { getRuntimeConfig } from "../../config/config.js";
import { resolveUserPath } from "../../infra/home-dir.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { listAgentIds } from "../agent-scope-config.js";
import { BROWSER_BRIDGES } from "./browser-bridges.js";
import { resolveSandboxConfigForAgent } from "./config.js";
import type { SandboxContainerEngine, SandboxContainerEngineTarget } from "./container-engine.js";
import { containerState } from "./container-inspect.js";
import { resolveSandboxHostPathViaExistingAncestor } from "./host-paths.js";
import { removeSandboxRuntimeGeneration } from "./manage.js";
import {
  bindPodmanSandboxEngine,
  resolvePodmanSandboxRuntimeInfo,
  validateSandboxContainerEngineTarget,
} from "./podman-runtime.js";
import {
  assertSandboxRegistryRetirementCurrent,
  readBrowserRegistry,
  readRegistry,
  readRegistryEntry,
  readSharedWorkspaceMigrations,
  removeSandboxRegistryRuntime,
  withSandboxRegistryEntryLock,
} from "./registry.js";
import { sameSandboxRegistryGeneration } from "./registry.kernel.js";
import {
  assertSharedWorkspaceDockerTargetSelected,
  bindSharedWorkspaceDockerTarget,
  captureSharedWorkspaceDockerTarget,
  captureSharedWorkspaceEngineStore,
  createSharedWorkspaceProbeSignal,
  validateSharedWorkspaceEngineTarget,
} from "./shared-workspace-engine.js";
import { protectSharedWorkspaceFiles } from "./shared-workspace-files.js";
import type { SharedWorkspaceRuntime } from "./shared-workspace-migration.types.js";
import {
  createSharedWorkspaceMigration,
  forgetAbsentLegacySharedWorkspaceRuntime,
  retireLegacySharedWorkspaceRuntime,
} from "./shared-workspace-retirement.js";
import { resolveSandboxAgentId } from "./shared.js";
import { createSharedSandboxWorkspacePruneAdmission } from "./workspace-layout.js";

async function readRecreationRuntime(
  containerName: string,
  browser?: boolean,
): Promise<SharedWorkspaceRuntime | undefined> {
  if (browser) {
    const entry = (await readBrowserRegistry()).entries.find(
      (candidate) => candidate.containerName === containerName,
    );
    return entry ? { kind: "browser", entry } : undefined;
  }
  const entry = await readRegistryEntry(containerName);
  return entry ? { kind: "container", entry } : undefined;
}

export function createDisjointLegacySandboxRecreation(params: {
  browser?: boolean;
  assertCurrent: () => void;
  signal?: AbortSignal;
}) {
  const config = getRuntimeConfig();
  const assertCurrent = () => {
    params.signal?.throwIfAborted();
    params.assertCurrent();
  };
  const guard = { assertHost: assertCurrent, beforeLegacyApply: assertCurrent };
  let admit: ReturnType<typeof createSharedSandboxWorkspacePruneAdmission> | undefined;
  return async (containerName: string) => {
    const runtime = await readRecreationRuntime(containerName, params.browser);
    if (!runtime || runtime.entry.workspaceLayoutVersion === 1) {
      throw new Error("The original legacy container engine or registry generation is unverified");
    }
    const target =
      runtime.kind === "browser"
        ? await captureSharedWorkspaceDockerTarget(params.signal)
        : runtime.entry.backendTarget;
    if (!target) {
      throw new Error("The original legacy container engine or registry generation is unverified");
    }
    if (!admit) {
      const [containers, browsers, pending, retained] = await Promise.all([
        readRegistry(),
        readBrowserRegistry(),
        readSharedWorkspaceMigrations(),
        readSharedWorkspaceMigrations(undefined, true),
      ]);
      const roots = [
        ...new Set([
          ...listAgentIds(config).map(
            (agentId) => resolveSandboxConfigForAgent(config, agentId).workspaceRoot,
          ),
          ...[...containers.entries, ...browsers.entries].flatMap((candidate) => {
            const backend = "backendId" in candidate ? candidate.backendId : "docker";
            return candidate.sessionKey === "shared" &&
              candidate.workspaceLayoutVersion !== 1 &&
              candidate.workspaceDir &&
              (backend === undefined || backend === "docker" || backend === "podman")
              ? [candidate.workspaceDir]
              : [];
          }),
          ...[...pending, ...retained].map((migration) => migration.rootDir),
        ]),
      ];
      admit = createSharedSandboxWorkspacePruneAdmission({
        config,
        roots,
        guard,
        assertCurrent,
        signal: params.signal,
      });
    }
    const id = await admit(runtime, runtime.kind === "browser" ? target : undefined);
    await protectSharedWorkspaceFiles({
      config,
      workspaces: [runtime.entry],
      guard,
      assertCurrent,
    });
    const context = captureOpenClawStateWorkerContext();
    const database = {
      path: context.admission.databasePath,
      env: context.environment,
      assertCurrent,
    };
    const engine =
      runtime.kind === "container" && runtime.entry.backendId === "podman"
        ? bindPodmanSandboxEngine(target)
        : bindSharedWorkspaceDockerTarget(target);
    const remove = async (selected: SharedWorkspaceRuntime, retainRegistry: boolean) => {
      await removeSandboxRuntimeGeneration({
        runtime: selected,
        database,
        engine,
        ...(engine.id === "docker" ? { dockerTarget: target } : {}),
        id,
        bridges:
          selected.kind === "browser"
            ? [...BROWSER_BRIDGES].filter(([, bridge]) => bridge.containerName === containerName)
            : [],
        assertCurrent,
        signal: params.signal,
        assertGenerationCurrent: () =>
          assertSandboxRegistryRetirementCurrent(selected.kind, selected.entry, database),
        retainRegistry,
      });
    };
    if (runtime.kind === "browser") {
      await withSandboxRegistryEntryLock(runtime.entry, () => remove(runtime, false), context);
      return;
    }
    const { entry } = runtime;
    await removeSandboxRegistryRuntime(
      entry,
      async (current) => {
        if (
          !sameSandboxRegistryGeneration(
            { ...current, runtimeState: undefined },
            { ...entry, runtimeState: undefined },
          )
        ) {
          throw new Error("The sandbox registry generation changed during recreation");
        }
        await remove({ kind: "container", entry: current }, true);
      },
      { reserveRuntime: true, guard },
    );
  };
}

export async function prepareLegacySharedWorkspaceRecreation(params: {
  containerName: string;
  browser: boolean;
  assertCurrent: () => void;
  signal?: AbortSignal;
}) {
  const registeredRuntime = await readRecreationRuntime(params.containerName, params.browser);
  params.assertCurrent();
  if (!registeredRuntime || registeredRuntime.entry.workspaceLayoutVersion === 1) {
    return null;
  }
  const runtime = registeredRuntime;
  const { entry } = runtime;
  const protect = () =>
    protectSharedWorkspaceFiles({
      config: getRuntimeConfig(),
      workspaces: [entry],
      assertCurrent: params.assertCurrent,
    });
  const backend = runtime.kind === "browser" ? "docker" : (runtime.entry.backendId ?? "docker");
  if (backend !== "docker" && backend !== "podman") {
    return null;
  }
  const pending = (await readSharedWorkspaceMigrations()).find(
    (migration) =>
      migration.kind === runtime.kind &&
      migration.containerName === entry.containerName &&
      migration.createdAtMs === entry.createdAtMs,
  );
  const recordedTarget =
    pending?.engineTarget ??
    (runtime.kind === "container" ? runtime.entry.backendTarget : undefined);
  let engine: SandboxContainerEngine;
  let target: SandboxContainerEngineTarget;
  if (backend === "podman") {
    const current = await resolvePodmanSandboxRuntimeInfo();
    target = recordedTarget ?? current.target;
    engine = bindPodmanSandboxEngine(target);
    await validateSandboxContainerEngineTarget(engine, target);
  } else {
    target = recordedTarget ?? (await captureSharedWorkspaceDockerTarget(params.signal));
    await assertSharedWorkspaceDockerTargetSelected(target, params.signal);
    engine = bindSharedWorkspaceDockerTarget(target);
    await validateSharedWorkspaceEngineTarget(engine, target, params.signal);
  }
  const engineStore = await captureSharedWorkspaceEngineStore(engine, params.signal);
  if (pending && pending.engineStore !== engineStore) {
    throw new Error("Original sandbox container store changed; recovery retained");
  }
  const state = await containerState(engine, pending?.id ?? entry.containerName, {
    strict: true,
    signal: createSharedWorkspaceProbeSignal(params.signal),
  });
  params.assertCurrent();
  if (!state.exists) {
    return {
      containerName: entry.containerName,
      engine: engine.displayName,
      target: target.key,
      endpoint: target.globalArgs.join(" ") || "native local store",
      ...(engineStore ? { store: engineStore } : {}),
      id: null,
      run: async () => {
        if (backend === "docker") {
          await assertSharedWorkspaceDockerTargetSelected(target, params.signal);
        }
        await protect();
        await forgetAbsentLegacySharedWorkspaceRuntime({
          runtime,
          engine,
          target,
          engineStore,
          pending,
          assertCurrent: params.assertCurrent,
          signal: params.signal,
        });
      },
    };
  }
  if (state.exists && !pending && state.sharedWorkspaceCutover) {
    return null;
  }
  if (
    state.exists &&
    (state.sessionKey !== entry.sessionKey ||
      (entry.configHash &&
        state.configHash !== entry.configHash &&
        (runtime.kind !== "browser" || state.configHash !== null)))
  ) {
    throw new Error(
      "The selected legacy runtime does not match its registered owner; recovery retained",
    );
  }
  const cfg = resolveSandboxConfigForAgent(
    getRuntimeConfig(),
    resolveSandboxAgentId(entry.sessionKey),
  );
  const rootDir =
    pending?.rootDir ??
    resolveSandboxHostPathViaExistingAncestor(
      resolveUserPath(entry.workspaceDir ?? cfg.workspaceRoot),
    );
  const migration =
    pending ??
    createSharedWorkspaceMigration({
      runtime,
      engine,
      target,
      engineStore,
      id: state.exists ? state.id : "",
      rootDir,
    });
  return {
    containerName: entry.containerName,
    engine: engine.displayName,
    target: target.key,
    endpoint: target.globalArgs.join(" ") || "native local store",
    ...(engineStore ? { store: engineStore } : {}),
    id: migration.id,
    run: async () => {
      params.assertCurrent();
      if (backend === "docker") {
        await assertSharedWorkspaceDockerTargetSelected(target, params.signal);
      }
      await protect();
      await retireLegacySharedWorkspaceRuntime({
        runtime,
        engine,
        id: migration.id,
        rootDir,
        assertCurrent: params.assertCurrent,
        signal: params.signal,
        pending: migration,
      });
    },
  };
}
