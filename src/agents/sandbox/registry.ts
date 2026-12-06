/**
 * Persistent sandbox registry storage.
 *
 * Tracks runtime and browser containers in the shared state DB.
 */
import { createHash } from "node:crypto";
import { withFileLock } from "../../infra/file-lock.js";
import { createSqliteWorkerWriteAdmission } from "../../infra/sqlite-worker-store.js";
import { executeExistingOpenClawStateRead } from "../../state/openclaw-state-db-readonly.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import {
  captureOpenClawStateReadWorkerContext,
  captureOpenClawStateWorkerContext,
} from "../../state/openclaw-state-worker-context.js";
import type { OpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.types.js";
import type { WorkspaceStateGuard } from "../workspace-state-store.worker-contract.js";
import { SandboxRuntimeRemovalRefusedError } from "./container-lifecycle.js";
import {
  assertSandboxRegistryFactsCurrent,
  captureSandboxRegistryFacts,
} from "./registry-currentness.js";
import {
  finishSandboxRegistryRemoval,
  withSandboxRegistrySettlement,
} from "./registry-lifecycle.js";
import { withSandboxRegistryPublication } from "./registry-publication.js";
import {
  shouldPruneSandboxRegistryEntry,
  type SandboxRegistryOperations,
  type SandboxRegistryPrune,
  type SandboxRegistryWrite,
} from "./registry.kernel.js";
import type {
  SandboxBrowserRegistry,
  SandboxBrowserRegistryEntry,
  SandboxRegistry,
  SandboxRegistryEntry,
} from "./registry.types.js";

export type { SandboxRegistryEntry, SandboxBrowserRegistryEntry } from "./registry.types.js";
export { assertSandboxRegistryRetirementCurrent } from "./registry-currentness.js";

type SandboxRegistryKind = "container" | "browser";
async function executeRegistry<Key extends keyof SandboxRegistryOperations>(
  command: { type: Key; input: SandboxRegistryOperations[Key]["input"] },
  guard?: WorkspaceStateGuard,
  assertCallerCurrent?: () => void,
  context = captureOpenClawStateWorkerContext(),
): Promise<SandboxRegistryOperations[Key]["output"]> {
  guard?.assertHost?.();
  guard?.beforeLegacyApply?.();
  const assertCurrent = () => {
    guard?.assertHost?.();
    context.admission.assertCurrent();
    context.maintenanceScope?.assertAdmission();
    assertCallerCurrent?.();
  };
  const { runOpenClawStateWorkerOperation } =
    await import("../../state/openclaw-state-worker-store.js");
  // Reservation checks stay outside grants; the worker checks its authoritative rows.
  guard?.beforeLegacyApply?.();
  return runOpenClawStateWorkerOperation(
    context,
    (scope) =>
      scope.execute({
        ...command,
        input: { ...command.input, stateOwnerPath: guard?.stateOwnerPath },
      }),
    {
      assertCurrent,
      createAdmission: withSandboxRegistryPublication(
        createSqliteWorkerWriteAdmission(assertCurrent, [context.admission.databasePath]),
        () => context.admission.identity.key,
        () => context.admission.assertCurrent(),
      ),
    },
  );
}

function writeRegistry(
  write: SandboxRegistryWrite,
  guard?: WorkspaceStateGuard,
  assertCallerCurrent?: () => void,
  context?: OpenClawStateWorkerContext,
): Promise<void> {
  return executeRegistry(
    { type: "sandboxRegistry.write", input: write },
    guard,
    assertCallerCurrent,
    context,
  );
}

/** Reads registered sandbox runtime containers, optionally for one workspace. */
export async function readRegistry(
  options: { path?: string; env?: NodeJS.ProcessEnv; workspaceDir?: string } = {},
): Promise<SandboxRegistry> {
  const context = captureOpenClawStateReadWorkerContext(options);
  const install = captureSandboxRegistryFacts(context);
  const reply = await executeExistingOpenClawStateRead(
    options,
    { type: "sandboxRegistry.list", input: { workspaceDir: options.workspaceDir } },
    { context },
  );
  if (!reply) {
    return { entries: [] };
  }
  return { entries: install("container", reply.entries) };
}

/** Reads one registered sandbox runtime container by container name. */
export async function readRegistryEntry(
  containerName: string,
  options: { path?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<SandboxRegistryEntry | null> {
  const context = captureOpenClawStateReadWorkerContext(options);
  const install = captureSandboxRegistryFacts(context);
  const reply = await executeExistingOpenClawStateRead(
    options,
    { type: "sandboxRegistry.get", input: { containerName } },
    { context },
  );
  if (!reply) {
    return null;
  }
  return reply.entry ? install("container", [reply.entry])[0]! : null;
}

/** Reads registered runtime IDs for one backend-owned sandbox scope, newest first. */
export async function readRegisteredSandboxRuntimeIds(params: {
  backendId: string;
  scopeKey: string;
}): Promise<string[]> {
  const reply = await executeExistingOpenClawStateRead(
    {},
    { type: "sandboxRegistry.runtimeIds", input: { ...params } },
  );
  if (!reply) {
    return [];
  }
  return reply.runtimeIds;
}

/** Creates or updates one sandbox runtime registry entry, preserving immutable creation fields. */
export async function updateRegistry(entry: SandboxRegistryEntry, guard?: WorkspaceStateGuard) {
  await writeRegistry({ operation: "update", entry }, guard);
}

/** Removes one sandbox runtime registry entry by container name. */
export async function removeRegistryEntry(
  containerName: string,
  options: { preserveRemovalIntent?: boolean } = {},
  guard?: WorkspaceStateGuard,
) {
  await writeRegistry(
    {
      operation: "remove",
      containerName,
      preserveRemovalIntent: options.preserveRemovalIntent,
    },
    guard,
  );
}

/** Atomically select one generation for a backend/scope before provider allocation. */
export async function reserveSandboxRegistryEntry(
  candidate: SandboxRegistryEntry,
  guard?: WorkspaceStateGuard,
): Promise<SandboxRegistryEntry> {
  const context = captureOpenClawStateWorkerContext();
  const install = captureSandboxRegistryFacts(context);
  const entry = await executeRegistry(
    { type: "sandboxRegistry.reserve", input: candidate },
    guard,
    undefined,
    context,
  );
  return install("container", [entry])[0]!;
}

/** Validate the exact generation; retained handles cannot outlive removal intent. */
export function assertSandboxRegistryEntryCurrent(entry: SandboxRegistryEntry): void {
  assertSandboxRegistryFactsCurrent(entry, "container");
}

/** Publish only a still-current reservation, or forget a provider-confirmed terminal generation. */
export async function completeSandboxRegistryReservation(
  entry: SandboxRegistryEntry,
  retired = false,
  guard?: WorkspaceStateGuard,
): Promise<void> {
  await writeRegistry({ operation: "complete", entry, retired }, guard);
}

/** Serialize provider operations across Gateway/CLI; only dead owners permit lock recovery. */
export async function withSandboxRegistryEntryLock<T>(
  entry: SandboxRegistryEntry,
  operation: () => Promise<T>,
  databasePath = resolveOpenClawStateSqlitePath(),
): Promise<T> {
  const key = createHash("sha256").update(entry.containerName).digest("hex");
  return await withFileLock(
    `${databasePath}.sandbox-${key}`,
    {
      // Cover provider warmup (10 minutes), inspection, and cleanup contention.
      retries: { retries: 9000, factor: 1, minTimeout: 100, maxTimeout: 100 },
      stale: 0,
      staleRecovery: "remove-if-definitely-stale",
    },
    operation,
  );
}

/** Persist removal intent before waiting for provisioning, and retain failed cleanup for retry. */
export async function beginSandboxRegistryRemoval(
  entry: SandboxRegistryEntry,
  guard: WorkspaceStateGuard,
): Promise<SandboxRegistryEntry | null> {
  const started = await executeRegistry(
    { type: "sandboxRegistry.beginRemoval", input: { entry, reserveRuntime: true } },
    guard,
  );
  return started?.entry ?? null;
}

export async function removeSandboxRegistryRuntime(
  entry: SandboxRegistryEntry,
  removeRuntime: (entry: SandboxRegistryEntry) => Promise<void>,
  options: {
    reserveRuntime?: boolean;
    prune?: SandboxRegistryPrune;
    preservePersistentExecs?: boolean;
    guard?: WorkspaceStateGuard;
  } = {},
): Promise<void> {
  const context = captureOpenClawStateWorkerContext();
  const assertCurrent = () => {
    context.admission.assertCurrent();
    options.guard?.assertHost?.();
    options.guard?.beforeLegacyApply?.();
  };
  assertCurrent();
  const input = {
    entry,
    reserveRuntime: options.reserveRuntime || (entry.backendId ?? "docker") === "docker",
    preservePersistentExecs: options.preservePersistentExecs,
    prune: options.prune,
  };
  return withSandboxRegistrySettlement(context, async () => {
    const started = await executeRegistry(
      { type: "sandboxRegistry.beginRemoval", input },
      options.guard,
      undefined,
      context,
    );
    assertCurrent();
    if (!started) {
      return;
    }
    const selected = started.entry;
    // The state the live row held when this removal began, not the caller's snapshot.
    const priorRuntimeState = started.priorRuntimeState;
    const remove = async (current: SandboxRegistryEntry) => {
      assertCurrent();
      const identity = { ...context.admission.identity };
      const generation = structuredClone(current);
      const finish = async () => {
        try {
          await removeRuntime(current);
        } catch (error) {
          // Only a removal that fenced the row may restore it: an unfenced removal's restore could clear
          // a fence a concurrent removal set on the same generation.
          if (error instanceof SandboxRuntimeRemovalRefusedError && started.fenced) {
            // A refused removal removed nothing, so the row goes back to the state its removal read.
            await executeRegistry(
              {
                type: "sandboxRegistry.write",
                input: {
                  operation: "restoreRemoval",
                  entry: { ...generation, runtimeState: priorRuntimeState },
                },
              },
              options.guard,
              undefined,
              context,
            );
          }
          throw error;
        }
        await finishSandboxRegistryRemoval(context, identity, generation, options.guard);
      };
      if ((current.backendId ?? "docker") !== "docker") {
        await finish();
        return;
      }
      const { prepareSandboxPersistentExecRetirement } =
        await import("./persistent-exec-retirement.js");
      const retirement = await prepareSandboxPersistentExecRetirement({
        containerName: current.containerName,
        assertCurrent,
        env: context.environment,
      });
      const settle = async () => {
        await retirement.finish();
        await finish();
      };
      if (retirement.requiresCheckpoint) {
        if (!current.workspaceDir) {
          throw new Error(
            "Stopped sandbox streams lost their workspace binding; preserve custody before recreating this runtime.",
          );
        }
        const { withSettledLocalWorkspaceProjectionPath } =
          await import("../../gateway/worker-environments/local-workspace-settlement.js");
        await withSettledLocalWorkspaceProjectionPath(
          {
            projectionPath: current.workspaceDir,
            requireProjection: current.workspaceSource === "managed-worktree",
            assertCurrent,
            env: context.environment,
          },
          settle,
        );
      } else {
        await settle();
      }
    };
    if (!selected.runtimeState) {
      await remove(selected);
      return;
    }
    await withSandboxRegistryEntryLock(
      selected,
      async () => {
        assertCurrent();
        const reply = await executeExistingOpenClawStateRead(
          { path: context.admission.databasePath, env: context.environment },
          { type: "sandboxRegistry.get", input: { containerName: selected.containerName } },
          { context, current: true },
        );
        assertCurrent();
        const current = reply?.entry;
        if (
          !current ||
          (current.runtimeState !== "removing" && current.runtimeState !== "removing-pending") ||
          current.backendId !== selected.backendId ||
          current.sessionKey !== selected.sessionKey ||
          current.createdAtMs !== selected.createdAtMs ||
          (input.prune && !shouldPruneSandboxRegistryEntry(current, input.prune))
        ) {
          return;
        }
        await remove(current);
      },
      context.admission.databasePath,
    );
  });
}

/** Reads registered browser sandbox containers, optionally for one workspace. */
export async function readBrowserRegistry(
  options: { path?: string; env?: NodeJS.ProcessEnv; workspaceDir?: string } = {},
): Promise<SandboxBrowserRegistry> {
  const context = captureOpenClawStateReadWorkerContext(options);
  const install = captureSandboxRegistryFacts(context);
  const reply = await executeExistingOpenClawStateRead(
    options,
    { type: "sandboxRegistry.browsers", input: { workspaceDir: options.workspaceDir } },
    { context },
  );
  if (!reply) {
    return { entries: [] };
  }
  return { entries: install("browser", reply.entries) };
}

/** Validate the exact browser workspace owner before local reconciliation effects. */
export function assertSandboxBrowserRegistryEntryCurrent(entry: SandboxBrowserRegistryEntry): void {
  assertSandboxRegistryFactsCurrent(entry, "browser");
}

/** Creates or updates one browser sandbox registry entry, preserving immutable creation fields. */
export async function updateBrowserRegistry(
  entry: SandboxBrowserRegistryEntry,
  assertCurrent?: () => void,
  guard?: WorkspaceStateGuard,
) {
  await writeRegistry({ operation: "updateBrowser", entry }, guard, assertCurrent);
}

/** Forget only the inspected allocation, under the caller's still-live settlement lease. */
export async function removeSandboxRegistryGeneration(
  kind: SandboxRegistryKind,
  entry: SandboxRegistryEntry | SandboxBrowserRegistryEntry,
  assertCurrent?: () => void,
  options: { path?: string; env?: NodeJS.ProcessEnv } = {},
  guard?: WorkspaceStateGuard,
): Promise<void> {
  await writeRegistry(
    { operation: "removeGeneration", kind, entry },
    guard,
    assertCurrent,
    captureOpenClawStateWorkerContext(options),
  );
}

/** Removes one browser sandbox registry entry by container name. */
export async function removeBrowserRegistryEntry(containerName: string) {
  await writeRegistry({ operation: "removeBrowser", containerName });
}
