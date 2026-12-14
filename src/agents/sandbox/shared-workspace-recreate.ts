import { getRuntimeConfig } from "../../config/config.js";
import { resolveUserPath } from "../../infra/home-dir.js";
import { resolveSandboxConfigForAgent } from "./config.js";
import {
  type SandboxContainerEngine,
  type SandboxContainerEngineTarget,
} from "./container-engine.js";
import { containerState } from "./container-inspect.js";
import {
  bindDockerPersistentTarget,
  captureDockerPersistentTarget,
  dockerPersistentTargetFromEngineTarget,
  dockerPersistentTargetToEngineTarget,
} from "./docker-persistent-target.js";
import { resolveSandboxHostPathViaExistingAncestor } from "./host-paths.js";
import {
  bindPodmanSandboxEngine,
  resolvePodmanSandboxRuntimeInfo,
  validateSandboxContainerEngineTarget,
} from "./podman-runtime.js";
import { readBrowserRegistry, readRegistry, readSharedWorkspaceMigrations } from "./registry.js";
import { captureSharedWorkspaceEngineStore } from "./shared-workspace-engine.js";
import type { SharedWorkspaceRuntime } from "./shared-workspace-migration.types.js";
import {
  createSharedWorkspaceMigration,
  retireLegacySharedWorkspaceRuntime,
} from "./shared-workspace-retirement.js";
import { resolveSandboxAgentId } from "./shared.js";

export async function prepareLegacySharedWorkspaceRecreation(params: {
  containerName: string;
  browser: boolean;
  assertCurrent: () => void;
}) {
  let runtime: SharedWorkspaceRuntime | undefined;
  if (params.browser) {
    const entry = (await readBrowserRegistry()).entries.find(
      (candidate) => candidate.containerName === params.containerName,
    );
    if (entry) {
      runtime = { kind: "browser", entry };
    }
  } else {
    const entry = (await readRegistry()).entries.find(
      (candidate) => candidate.containerName === params.containerName,
    );
    if (entry) {
      runtime = { kind: "container", entry };
    }
  }
  params.assertCurrent();
  if (!runtime || runtime.entry.workspaceLayoutVersion === 1) {
    return null;
  }
  const { entry } = runtime;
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
    const current = recordedTarget
      ? dockerPersistentTargetFromEngineTarget(recordedTarget)
      : await captureDockerPersistentTarget();
    if (!current) {
      throw new Error(
        "Legacy workspace recovery requires an identifiable local Docker daemon. Restore the original daemon before retrying.",
      );
    }
    target = dockerPersistentTargetToEngineTarget(current);
    engine = bindDockerPersistentTarget(current);
    await validateSandboxContainerEngineTarget(engine, target);
  }
  const engineStore = await captureSharedWorkspaceEngineStore(engine);
  if (pending && pending.engineStore !== engineStore) {
    throw new Error("Original sandbox container store changed; recovery retained");
  }
  const state = await containerState(engine, pending?.id ?? entry.containerName, { strict: true });
  params.assertCurrent();
  if (!state.exists && !pending) {
    throw new Error(
      "The selected legacy runtime is absent. Restore its original engine before confirming recovery; its registry remains intact.",
    );
  }
  if (state.exists && !pending && state.sharedWorkspaceCutover) {
    return null;
  }
  if (
    state.exists &&
    (state.sessionKey !== entry.sessionKey ||
      (entry.configHash && state.configHash !== entry.configHash))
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
    recoveryDirectory: migration.recoveryDirectory,
    run: async () => {
      params.assertCurrent();
      await retireLegacySharedWorkspaceRuntime({
        runtime,
        engine,
        id: migration.id,
        rootDir,
        assertCurrent: params.assertCurrent,
        pending: migration,
      });
    },
  };
}
