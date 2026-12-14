import { createHash } from "node:crypto";
import path from "node:path";
import { resolveStateDir } from "../../config/state-dir.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import type { WorkspaceStateGuard } from "../workspace-state-store.worker-contract.js";
import { BROWSER_BRIDGES } from "./browser-bridges.js";
import { execContainer, type SandboxContainerEngine } from "./container-engine.js";
import { containerState } from "./container-inspect.js";
import { waitForSandboxContainerUsage } from "./container-usage.js";
import { dockerPersistentTargetToEngineTarget } from "./docker-persistent-target.js";
import { removeSandboxRuntimeGeneration } from "./manage.js";
import { validateSandboxContainerEngineTarget } from "./podman-runtime.js";
import { withSandboxRuntimePrune } from "./registry-lifecycle.js";
import {
  assertSandboxRegistryRetirementCurrent,
  removeSandboxRegistryRuntime,
  withSandboxRegistryEntryLock,
  writeSharedWorkspaceMigration,
} from "./registry.js";
import { captureSharedWorkspaceEngineStore } from "./shared-workspace-engine.js";
import type {
  SharedWorkspaceMigration,
  SharedWorkspaceRuntime,
} from "./shared-workspace-migration.types.js";
import { preserveSharedWorkspaceRuntime } from "./shared-workspace-recovery.js";

const log = createSubsystemLogger("sandbox");

/** Admission selects scope; this operation owns one locally registered physical generation. */
export async function retireLegacySharedWorkspaceRuntime(params: {
  runtime: SharedWorkspaceRuntime;
  engine: SandboxContainerEngine;
  id: string;
  rootDir: string;
  guard?: WorkspaceStateGuard;
  assertCurrent: () => void;
  pending?: SharedWorkspaceMigration;
}): Promise<void> {
  const context = captureOpenClawStateWorkerContext();
  const { engine, runtime } = params;
  const database = {
    path: context.admission.databasePath,
    env: context.environment,
    assertCurrent: () => context.admission.assertCurrent(),
  };
  const guard: WorkspaceStateGuard = {
    ...params.guard,
    stateOwnerPath: {
      path: database.path,
      canonicalPath: context.admission.identity.canonicalPath,
    },
  };
  let target =
    params.pending?.engineTarget ??
    (runtime.kind === "container" ? runtime.entry.backendTarget : undefined);
  if (!target && engine.id === "docker" && engine.globalArgs?.[0] === "--host") {
    const info = await execContainer(engine, ["info", "--format", "{{.ID}}"]);
    target = dockerPersistentTargetToEngineTarget({
      kind: "docker",
      endpoint: engine.globalArgs[1]!,
      daemonId: info.stdout.trim(),
    });
  }
  if (!target) {
    throw new Error(
      "Legacy sandbox has no supported immutable engine identity; restore its original engine",
    );
  }
  await validateSandboxContainerEngineTarget(engine, target);
  const engineStore = await captureSharedWorkspaceEngineStore(engine);
  if (params.pending && params.pending.engineStore !== engineStore) {
    throw new Error("Original sandbox container store changed; recovery retained");
  }
  const key =
    "sandbox-shared-workspace-v1:" +
    createHash("sha256")
      .update(JSON.stringify([engine.id, target, params.id]))
      .digest("hex");
  let migration: SharedWorkspaceMigration = params.pending ?? {
    key,
    phase: "pending",
    rootDir: params.rootDir,
    kind: runtime.kind,
    containerName: runtime.entry.containerName,
    createdAtMs: runtime.entry.createdAtMs,
    id: params.id,
    engineId: engine.id,
    engineTarget: target,
    ...(engineStore ? { engineStore } : {}),
    recoveryDirectory: path.join(
      resolveStateDir(context.environment),
      "workspace-recovery",
      key.replace(":", "-"),
    ),
    files: [],
  };
  let entered = false;
  let progressShown = false;
  const progressTimer = setTimeout(() => {
    progressShown = true;
    log.info(
      `Recovering legacy sandbox ${runtime.entry.containerName} before automatic recreation.`,
    );
  }, 1_000);
  progressTimer.unref();
  try {
    await withSandboxRuntimePrune(
      runtime.entry,
      async (assertPruneCurrent) => {
        entered = true;
        const assertCurrent = () => {
          params.assertCurrent();
          database.assertCurrent();
          assertPruneCurrent();
        };
        assertCurrent();
        await waitForSandboxContainerUsage(runtime.entry);
        if (runtime.kind === "container" && runtime.entry.runtimeState === "pending") {
          throw new Error(
            "Legacy sandbox allocation is still pending; retry after its owner settles",
          );
        }
        if (engine.id === "docker") {
          const { waitForSandboxPersistentExecCustody } = await import("./persistent-exec.js");
          await waitForSandboxPersistentExecCustody({
            containerName: runtime.entry.containerName,
            containerId: params.id,
          });
        }
        assertCurrent();
        migration = await writeSharedWorkspaceMigration(runtime, migration, guard, true);
        const remove = async (selected: SharedWorkspaceRuntime) => {
          if ((await captureSharedWorkspaceEngineStore(engine)) !== engineStore) {
            throw new Error("Original sandbox container store changed; recovery retained");
          }
          const named = await containerState(engine, selected.entry.containerName, {
            strict: true,
            includePaused: true,
          });
          assertCurrent();
          if (named.exists && named.id !== params.id) {
            throw new Error("Legacy sandbox physical generation changed; recovery retained");
          }
          const record = async (next: SharedWorkspaceMigration) => {
            migration = await writeSharedWorkspaceMigration(selected, next, guard);
          };
          await removeSandboxRuntimeGeneration({
            runtime: selected,
            database,
            engine,
            id: params.id,
            bridges:
              selected.kind === "browser"
                ? [...BROWSER_BRIDGES].filter(
                    ([, bridge]) => bridge.containerName === selected.entry.containerName,
                  )
                : [],
            assertCurrent,
            assertGenerationCurrent: () =>
              assertSandboxRegistryRetirementCurrent(selected.kind, selected.entry, database),
            retainRegistry: true,
            preserve: (removePhysicalGeneration) =>
              preserveSharedWorkspaceRuntime({
                engine,
                migration,
                assertCurrent,
                recovered: record,
                remove: async () => {
                  if ((await captureSharedWorkspaceEngineStore(engine)) !== engineStore) {
                    throw new Error("Original sandbox container store changed; recovery retained");
                  }
                  await removePhysicalGeneration();
                },
              }),
          });
        };
        const complete = async (selected: SharedWorkspaceRuntime) => {
          if (migration.phase !== "recovered") {
            throw new Error("Legacy sandbox recovery is incomplete");
          }
          migration = await writeSharedWorkspaceMigration(
            selected,
            { ...migration, phase: "completed" },
            guard,
          );
        };
        if (runtime.kind === "container") {
          await removeSandboxRegistryRuntime(
            runtime.entry,
            (entry) => remove({ kind: "container", entry }),
            {
              reserveRuntime: true,
              preservePersistentExecs: true,
              guard,
              finishRemoval: (entry) => complete({ kind: "container", entry }),
            },
          );
        } else {
          await withSandboxRegistryEntryLock(
            runtime.entry,
            async () => {
              await remove(runtime);
              await complete(runtime);
            },
            database.path,
          );
        }
      },
      context,
      true,
    );
  } finally {
    clearTimeout(progressTimer);
  }
  if (!entered) {
    throw new Error("Legacy sandbox still has admitted work; retry after it settles");
  }
  if (migration.phase !== "completed") {
    throw new Error("Legacy sandbox retirement did not settle; retry through its original owner");
  }
  if (progressShown) {
    log.info(
      `Recovered legacy sandbox ${runtime.entry.containerName}; continuing with an isolated workspace.`,
    );
  }
}
