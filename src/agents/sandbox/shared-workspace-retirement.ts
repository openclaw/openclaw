import { createHash } from "node:crypto";
import path from "node:path";
import { resolveStateDir } from "../../config/state-dir.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import type { WorkspaceStateGuard } from "../workspace-state-store.worker-contract.js";
import { BROWSER_BRIDGES } from "./browser-bridges.js";
import {
  execContainer,
  type SandboxContainerEngine,
  type SandboxContainerEngineTarget,
} from "./container-engine.js";
import { containerState } from "./container-inspect.js";
import { waitForSandboxContainerUsage } from "./container-usage.js";
import { resolveSandboxHostPathViaExistingAncestor } from "./host-paths.js";
import { removeSandboxRuntimeGeneration } from "./manage.js";
import { withSandboxRuntimePrune } from "./registry-lifecycle.js";
import {
  assertSandboxRegistryRetirementCurrent,
  removeSandboxRegistryGeneration,
  removeSandboxRegistryRuntime,
  withSandboxRegistryEntryLock,
  writeSharedWorkspaceMigration,
} from "./registry.js";
import {
  captureSharedWorkspaceEngineStore,
  createSharedWorkspaceProbeSignal,
  validateSharedWorkspaceEngineTarget,
} from "./shared-workspace-engine.js";
import type {
  SharedWorkspaceMigration,
  SharedWorkspaceRuntime,
} from "./shared-workspace-migration.types.js";
import { captureSharedWorkspaceProgress } from "./shared-workspace-progress.js";
import {
  assertRetainedSharedWorkspaceRuntimeStopped,
  retainSharedWorkspaceRuntime,
} from "./shared-workspace-retained.js";

export {
  markRetainedSharedWorkspaceReplaced,
  runRetainedSharedWorkspacePrune,
} from "./shared-workspace-retained-cleanup.js";

export async function forgetAbsentLegacySharedWorkspaceRuntime(params: {
  runtime: SharedWorkspaceRuntime;
  engine: SandboxContainerEngine;
  target: SandboxContainerEngineTarget;
  engineStore?: string;
  pending?: SharedWorkspaceMigration;
  assertCurrent: () => void;
  signal?: AbortSignal;
}): Promise<void> {
  const context = captureOpenClawStateWorkerContext();
  const { runtime, engine, target } = params;
  await withSandboxRuntimePrune(
    runtime.entry,
    async (assertPruneCurrent) => {
      const assertCurrent = () => {
        params.signal?.throwIfAborted();
        params.assertCurrent();
        context.admission.assertCurrent();
        assertPruneCurrent();
      };
      await waitForSandboxContainerUsage(runtime.entry, params.signal);
      const assertAbsent = async () => {
        assertCurrent();
        const signal = createSharedWorkspaceProbeSignal(params.signal);
        await validateSharedWorkspaceEngineTarget(engine, target, signal);
        if (
          (await captureSharedWorkspaceEngineStore(engine, signal)) !== params.engineStore ||
          (await containerState(engine, runtime.entry.containerName, { strict: true, signal }))
            .exists ||
          (params.pending &&
            (await containerState(engine, params.pending.id, { strict: true, signal })).exists)
        ) {
          throw new Error("Legacy sandbox identity changed after confirmation; registry retained");
        }
        assertCurrent();
      };
      const complete = params.pending
        ? async (selected: SharedWorkspaceRuntime) => {
            assertCurrent();
            await writeSharedWorkspaceMigration(selected, {
              ...params.pending!,
              phase: "completed",
              pausedByMigration: false,
            });
          }
        : undefined;
      if (runtime.kind === "container") {
        await removeSandboxRegistryRuntime(runtime.entry, assertAbsent, {
          reserveRuntime: true,
          preservePersistentExecs: true,
          ...(complete ? { finishRemoval: (entry) => complete({ kind: "container", entry }) } : {}),
        });
      } else {
        await withSandboxRegistryEntryLock(
          runtime.entry,
          async () => {
            await assertAbsent();
            if (complete) {
              await complete(runtime);
            } else {
              await removeSandboxRegistryGeneration("browser", runtime.entry, assertCurrent);
            }
          },
          context,
        );
      }
    },
    context,
    true,
    params.signal,
  );
}

export function createSharedWorkspaceMigration(params: {
  runtime: SharedWorkspaceRuntime;
  engine: SandboxContainerEngine;
  target: SandboxContainerEngineTarget;
  engineStore?: string;
  id: string;
  rootDir: string;
}): SharedWorkspaceMigration {
  if (!/^[a-f0-9]{64}$/u.test(params.id)) {
    throw new Error("Invalid legacy sandbox physical generation");
  }
  const context = captureOpenClawStateWorkerContext();
  context.admission.assertCurrent();
  const key =
    "sandbox-shared-workspace-v1:" +
    createHash("sha256")
      .update(JSON.stringify([params.engine.id, params.target, params.id]))
      .digest("hex");
  return {
    key,
    phase: "pending",
    rootDir: params.rootDir,
    kind: params.runtime.kind,
    containerName: params.runtime.entry.containerName,
    createdAtMs: params.runtime.entry.createdAtMs,
    id: params.id,
    engineId: params.engine.id,
    engineTarget: params.target,
    ...(params.engineStore ? { engineStore: params.engineStore } : {}),
    recoveryDirectory: path.join(
      resolveStateDir(context.environment),
      "workspace-recovery",
      key.replace(":", "-"),
    ),
    files: [],
    runtime: params.runtime,
  };
}

export async function retireLegacySharedWorkspaceRuntime(params: {
  runtime: SharedWorkspaceRuntime;
  engine: SandboxContainerEngine;
  id: string;
  rootDir: string;
  guard?: WorkspaceStateGuard;
  assertCurrent: () => void;
  pending?: SharedWorkspaceMigration;
  archiveRecovery?: boolean;
  signal?: AbortSignal;
}): Promise<void> {
  const context = captureOpenClawStateWorkerContext();
  const { engine, runtime } = params;
  if (
    params.pending &&
    (params.pending.id !== params.id ||
      params.pending.engineId !== engine.id ||
      params.pending.kind !== runtime.kind ||
      params.pending.containerName !== runtime.entry.containerName ||
      params.pending.createdAtMs !== runtime.entry.createdAtMs)
  ) {
    throw new Error("Legacy sandbox recovery identity changed");
  }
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
  const target =
    params.pending?.engineTarget ??
    (runtime.kind === "container" ? runtime.entry.backendTarget : undefined);
  if (!target) {
    throw new Error(
      "Legacy sandbox has no supported immutable engine identity; restore its original engine",
    );
  }
  await validateSharedWorkspaceEngineTarget(engine, target, params.signal);
  const engineStore = await captureSharedWorkspaceEngineStore(engine, params.signal);
  if (params.pending && params.pending.engineStore !== engineStore) {
    throw new Error("Original sandbox container store changed; recovery retained");
  }
  let migration =
    params.pending ??
    createSharedWorkspaceMigration({
      runtime,
      engine,
      target,
      engineStore,
      id: params.id,
      rootDir: params.rootDir,
    });
  let entered = false;
  let finish:
    | Awaited<ReturnType<ReturnType<typeof captureSharedWorkspaceProgress>["begin"]>>
    | undefined;
  let failure: unknown;
  try {
    await withSandboxRuntimePrune(
      runtime.entry,
      async (assertPruneCurrent) => {
        entered = true;
        const assertCurrent = () => {
          params.signal?.throwIfAborted();
          params.assertCurrent();
          database.assertCurrent();
          assertPruneCurrent();
        };
        assertCurrent();
        await waitForSandboxContainerUsage(runtime.entry, params.signal);
        if (
          runtime.kind === "container" &&
          runtime.entry.runtimeState === "pending" &&
          !params.pending
        ) {
          throw new Error(
            "Legacy sandbox allocation is still pending; retry after its owner settles",
          );
        }
        if (engine.id === "docker") {
          const { waitForSandboxPersistentExecCustody } = await import("./persistent-exec.js");
          await waitForSandboxPersistentExecCustody({
            containerName: runtime.entry.containerName,
            containerId: params.id,
            signal: params.signal,
          });
        }
        assertCurrent();
        migration = await writeSharedWorkspaceMigration(runtime, migration, guard, true);
        if (migration.phase === "completed") {
          return;
        }
        if (migration.phase === "retained") {
          if (
            migration.engineId !== engine.id ||
            migration.engineTarget?.key !== target.key ||
            migration.engineStore !== engineStore
          ) {
            throw new Error("Original sandbox container store changed; recovery retained");
          }
          await assertRetainedSharedWorkspaceRuntimeStopped({
            engine,
            migration,
            signal: params.signal,
          });
          assertCurrent();
          return;
        }
        finish = await captureSharedWorkspaceProgress().begin(
          resolveSandboxHostPathViaExistingAncestor(params.rootDir),
          `Retiring sandbox ${runtime.entry.containerName}`,
        );
        assertCurrent();
        if (
          engine.id === "docker" &&
          JSON.stringify(migration.engineTarget) !== JSON.stringify(target)
        ) {
          if (migration.engineTarget?.key !== target.key) {
            throw new Error("Original Docker daemon changed; recovery retained");
          }
          migration = await writeSharedWorkspaceMigration(
            runtime,
            { ...migration, engineTarget: target },
            guard,
          );
        }
        const remove = async (selected: SharedWorkspaceRuntime) => {
          const inspectionSignal = createSharedWorkspaceProbeSignal(params.signal);
          await validateSharedWorkspaceEngineTarget(engine, target, inspectionSignal);
          if ((await captureSharedWorkspaceEngineStore(engine, inspectionSignal)) !== engineStore) {
            throw new Error("Original sandbox container store changed; recovery retained");
          }
          const named = await containerState(engine, selected.entry.containerName, {
            strict: true,
            includePaused: true,
            signal: inspectionSignal,
          });
          assertCurrent();
          if (named.exists && named.id !== params.id) {
            throw new Error("Legacy sandbox physical generation changed; recovery retained");
          }
          const record = async (next: SharedWorkspaceMigration) => {
            migration = await writeSharedWorkspaceMigration(selected, next, guard);
          };
          const assertCleanupCurrent = () => {
            database.assertCurrent();
            assertPruneCurrent();
          };
          const validateCleanupTarget = async (signal: AbortSignal) => {
            await validateSharedWorkspaceEngineTarget(engine, target, signal);
            if ((await captureSharedWorkspaceEngineStore(engine, signal)) !== engineStore) {
              throw new Error("Original sandbox container store changed; recovery retained");
            }
            assertCleanupCurrent();
          };
          await removeSandboxRuntimeGeneration({
            runtime: selected,
            database,
            engine,
            ...(engine.id === "docker" ? { dockerTarget: target } : {}),
            id: params.id,
            bridges:
              selected.kind === "browser"
                ? [...BROWSER_BRIDGES].filter(
                    ([, bridge]) => bridge.containerName === selected.entry.containerName,
                  )
                : [],
            assertCurrent,
            signal: params.signal,
            assertGenerationCurrent: () =>
              assertSandboxRegistryRetirementCurrent(selected.kind, selected.entry, database),
            retainRegistry: true,
            preserve: async (removePhysicalGeneration) => {
              const archiveRecovery =
                params.archiveRecovery ||
                migration.archiveRecovery ||
                migration.pausedByMigration ||
                (migration.phase === "recovered" && !migration.retainedName);
              if (archiveRecovery && !migration.archiveRecovery) {
                await record({ ...migration, archiveRecovery: true });
              }
              const recover = archiveRecovery
                ? (await import("./shared-workspace-recovery.js")).preserveSharedWorkspaceRuntime
                : retainSharedWorkspaceRuntime;
              await recover({
                engine,
                migration: { ...migration, runtime: migration.runtime ?? selected },
                assertCurrent,
                signal: params.signal,
                resume: async (next) => {
                  const signal = createSharedWorkspaceProbeSignal();
                  await validateCleanupTarget(signal);
                  const current = await containerState(engine, params.id, {
                    strict: true,
                    includePaused: true,
                    signal,
                  });
                  assertCleanupCurrent();
                  if (current.exists && current.paused) {
                    await execContainer(engine, ["unpause", params.id], {
                      assertCurrent: assertCleanupCurrent,
                      signal,
                    });
                  }
                  migration = await writeSharedWorkspaceMigration(selected, next, {
                    stateOwnerPath: guard.stateOwnerPath,
                    assertHost: assertCleanupCurrent,
                  });
                },
                cleanupHelper: async (helperId) => {
                  if (!/^[a-f0-9]{64}$/u.test(helperId)) {
                    throw new Error("Invalid sandbox recovery helper identity");
                  }
                  const signal = createSharedWorkspaceProbeSignal();
                  await validateCleanupTarget(signal);
                  const removed = await execContainer(engine, ["rm", "-f", helperId], {
                    allowFailure: true,
                    assertCurrent: assertCleanupCurrent,
                    signal,
                  });
                  if (
                    removed.code !== 0 &&
                    (await containerState(engine, helperId, { strict: true, signal })).exists
                  ) {
                    throw new Error("Could not remove sandbox recovery helper; recovery retained");
                  }
                  assertCleanupCurrent();
                },
                recovered: record,
                remove: async () => {
                  await validateSharedWorkspaceEngineTarget(engine, target, params.signal);
                  if (
                    (await captureSharedWorkspaceEngineStore(engine, params.signal)) !== engineStore
                  ) {
                    throw new Error("Original sandbox container store changed; recovery retained");
                  }
                  assertCurrent();
                  await removePhysicalGeneration(createSharedWorkspaceProbeSignal(params.signal));
                },
              });
            },
          });
        };
        const complete = async (selected: SharedWorkspaceRuntime) => {
          if (migration.phase !== "recovered") {
            throw new Error("Legacy sandbox recovery is incomplete");
          }
          migration = await writeSharedWorkspaceMigration(
            selected,
            { ...migration, phase: migration.retainedName ? "retained" : "completed" },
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
            context,
          );
        }
      },
      context,
      true,
      params.signal,
    );
  } catch (error) {
    failure = params.signal?.aborted ? undefined : error;
    throw error;
  } finally {
    await finish?.({ error: failure });
  }
  if (!entered) {
    throw new Error("Legacy sandbox still has admitted work; retry after it settles");
  }
  if (migration.phase !== "completed" && migration.phase !== "retained") {
    throw new Error("Legacy sandbox retirement did not settle; retry through its original owner");
  }
}
