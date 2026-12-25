import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { settleWithCleanup } from "../../infra/error-graph-internal.js";
import { FILE_LOCK_TIMEOUT_ERROR_CODE } from "../../infra/file-lock.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../infra/sqlite-worker-contract.js";
import { createSqliteWorkerWriteAdmission } from "../../infra/sqlite-worker-store.js";
import { enqueueKeyedTask } from "../../plugin-sdk/keyed-async-queue.js";
import { executeExistingOpenClawStateRead } from "../../state/openclaw-state-db-readonly.js";
import {
  captureOpenClawStateReadWorkerContext,
  captureOpenClawStateWorkerContext,
} from "../../state/openclaw-state-worker-context.js";
import type { OpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.types.js";
import type { WorkspaceStateGuard } from "../workspace-state-store.worker-contract.js";
import {
  createSandboxHostPathIdentityReader,
  isSandboxHostPathInside,
  resolveSandboxHostPathViaExistingAncestor,
  sameSandboxHostPath,
} from "./host-paths.js";
import {
  assertSandboxRegistryFactsCurrent,
  captureSandboxRegistryFacts,
} from "./registry-currentness.js";
import { settleSandboxRegistryWrite, withSandboxRegistrySettlement } from "./registry-lifecycle.js";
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
import type {
  SharedWorkspaceFilesMigration,
  SharedWorkspaceMigration,
  SharedWorkspaceRuntime,
} from "./shared-workspace-migration.types.js";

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

export async function writeSharedWorkspaceFilesMigration(
  migration: SharedWorkspaceFilesMigration,
  guard?: WorkspaceStateGuard,
): Promise<void> {
  await executeRegistry(
    { type: "sandboxRegistry.workspaceFilesMigration", input: { migration } },
    guard,
  );
}

type WorkspaceFilesTarget = Pick<SharedWorkspaceFilesMigration, "key" | "rootDir" | "workspaceDir">;

export async function readSharedWorkspaceFilesMigration(
  target: WorkspaceFilesTarget,
  migrations?: readonly SharedWorkspaceFilesMigration[],
  checkPendingRetirements = false,
): Promise<SharedWorkspaceFilesMigration | undefined> {
  const reply = migrations
    ? {
        migration: migrations.find((item) => item.key === target.key),
        candidates: migrations,
        legacyRoots: [],
      }
    : await executeExistingOpenClawStateRead(
        {},
        {
          type: "sandboxRegistry.workspaceFilesMigrated",
          input: { key: target.key, checkPendingRetirements },
        },
        { context: captureOpenClawStateReadWorkerContext(), current: checkPendingRetirements },
      );
  if (reply?.legacyRoots.length) {
    const readIdentity = createSandboxHostPathIdentityReader();
    for (const root of reply.legacyRoots) {
      const canonical = resolveSandboxHostPathViaExistingAncestor(root);
      if (
        (await isSandboxHostPathInside(target.rootDir, canonical, undefined, readIdentity)) ||
        (await isSandboxHostPathInside(canonical, target.rootDir, undefined, readIdentity))
      ) {
        return undefined;
      }
    }
  }
  if (reply?.migration) {
    return reply.migration;
  }
  for (const candidate of reply?.candidates ?? []) {
    if (
      (await sameSandboxHostPath(candidate.rootDir, target.rootDir)) &&
      (path.relative(candidate.rootDir, candidate.workspaceDir) ===
        path.relative(target.rootDir, target.workspaceDir) ||
        ((await sameSandboxHostPath(candidate.workspaceDir, target.workspaceDir)) &&
          (await fs.lstat(candidate.workspaceDir)).isDirectory()))
    ) {
      return candidate;
    }
  }
  return undefined;
}

export async function listSharedWorkspaceFilesRecoveryMigrations(): Promise<
  SharedWorkspaceFilesMigration[]
> {
  const reply = await executeExistingOpenClawStateRead(
    {},
    { type: "sandboxRegistry.workspaceFilesRecovery", input: {} },
    { context: captureOpenClawStateReadWorkerContext() },
  );
  return reply?.migrations ?? [];
}

export async function writeSharedWorkspaceMigration(
  runtime: SharedWorkspaceRuntime,
  migration: SharedWorkspaceMigration,
  guard?: WorkspaceStateGuard,
  begin = false,
): Promise<SharedWorkspaceMigration> {
  return executeRegistry(
    { type: "sandboxRegistry.workspaceMigration", input: { runtime, migration, begin } },
    guard,
  );
}

export async function readSharedWorkspaceMigrations(
  rootDir?: string,
  retained = false,
  options: { current?: boolean } = {},
): Promise<SharedWorkspaceMigration[]> {
  const context = captureOpenClawStateReadWorkerContext();
  const reply = await executeExistingOpenClawStateRead(
    {},
    { type: "sandboxRegistry.workspaceMigrations", input: { rootDir, retained } },
    { context, current: options.current },
  );
  return reply?.migrations ?? [];
}

export async function readRegistry(
  options: {
    path?: string;
    env?: NodeJS.ProcessEnv;
    workspaceDir?: string;
    current?: boolean;
  } = {},
): Promise<SandboxRegistry> {
  const context = captureOpenClawStateReadWorkerContext(options);
  const install = captureSandboxRegistryFacts(context);
  const reply = await executeExistingOpenClawStateRead(
    options,
    { type: "sandboxRegistry.list", input: { workspaceDir: options.workspaceDir } },
    { context, current: options.current },
  );
  if (!reply) {
    return { entries: [] };
  }
  return { entries: install("container", reply.entries) };
}

export async function readRegistryEntry(
  containerName: string,
  options: { path?: string; env?: NodeJS.ProcessEnv; current?: boolean } = {},
): Promise<SandboxRegistryEntry | null> {
  const context = captureOpenClawStateReadWorkerContext(options);
  const install = captureSandboxRegistryFacts(context);
  const reply = await executeExistingOpenClawStateRead(
    options,
    { type: "sandboxRegistry.get", input: { containerName } },
    { context, current: options.current },
  );
  if (!reply) {
    return null;
  }
  return reply.entry ? install("container", [reply.entry])[0]! : null;
}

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

export async function updateRegistry(entry: SandboxRegistryEntry, guard?: WorkspaceStateGuard) {
  await writeRegistry({ operation: "update", entry }, guard);
}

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

export function assertSandboxRegistryEntryCurrent(entry: SandboxRegistryEntry): void {
  assertSandboxRegistryFactsCurrent(entry, "container");
}

export async function completeSandboxRegistryReservation(
  entry: SandboxRegistryEntry,
  retired = false,
  guard?: WorkspaceStateGuard,
): Promise<void> {
  await writeRegistry({ operation: "complete", entry, retired }, guard);
}

const registryLockTails = new Map<string, Promise<void>>();
const REGISTRY_LOCK_RETRIES = 9_000;
const REGISTRY_LOCK_RETRY_MS = 100;

export async function withSandboxRegistryEntryLock<T>(
  entry: SandboxRegistryEntry,
  operation: () => Promise<T>,
  context = captureOpenClawStateWorkerContext(),
): Promise<T> {
  const { containerName } = entry;
  const identity = { ...context.admission.identity };
  const key = JSON.stringify([identity.canonicalPath, containerName]);
  const timeout = Object.assign(
    new Error(`Timed out waiting for the sandbox registry lock for "${containerName}"`),
    { code: FILE_LOCK_TIMEOUT_ERROR_CODE },
  );
  const waiting = new AbortController();
  const timer = setTimeout(
    () => waiting.abort(timeout),
    REGISTRY_LOCK_RETRIES * REGISTRY_LOCK_RETRY_MS,
  ).unref();
  try {
    return await withSandboxRegistrySettlement(context, () =>
      enqueueKeyedTask({
        tails: registryLockTails,
        key,
        signal: waiting.signal,
        task: async () => {
          const { runOpenClawStateWorkerOperation } =
            await import("../../state/openclaw-state-worker-store.js");
          const run = <Key extends "sandboxRegistry.acquireLock" | "sandboxRegistry.releaseLock">(
            type: Key,
          ) =>
            runOpenClawStateWorkerOperation(context, (scope) => scope.execute({ type, input }), {
              createAdmission: createSqliteWorkerWriteAdmission(context.admission.assertCurrent, [
                context.admission.databasePath,
              ]),
            });
          const input = { containerName, owner: randomUUID() };
          const release = { type: "sandboxRegistry.releaseLock" as const, input };
          const settle = () => settleSandboxRegistryWrite(context, identity, release);
          let acquired = false;
          try {
            for (let retry = 0; retry <= REGISTRY_LOCK_RETRIES; retry++) {
              waiting.signal.throwIfAborted();
              acquired = await run("sandboxRegistry.acquireLock");
              if (acquired) {
                break;
              }
              if (retry < REGISTRY_LOCK_RETRIES) {
                await sleep(REGISTRY_LOCK_RETRY_MS);
              }
            }
          } catch (error) {
            if (hasSqliteWorkerOutcomeUnknown(error)) {
              try {
                await settle();
              } catch (cleanupError) {
                throw new AggregateError(
                  [error, cleanupError],
                  "Sandbox registry lock acquisition and cleanup failed",
                  { cause: cleanupError },
                );
              }
            }
            throw error;
          }
          if (!acquired) {
            throw timeout;
          }
          clearTimeout(timer);
          return await settleWithCleanup(
            Promise.resolve().then(operation),
            async () => {
              try {
                await run("sandboxRegistry.releaseLock");
              } catch {
                await settle();
              }
            },
            "Sandbox registry operation failed and lock release is unresolved",
          );
        },
      }),
    );
  } finally {
    clearTimeout(timer);
  }
}

export async function beginSandboxRegistryRemoval(
  entry: SandboxRegistryEntry,
  guard: WorkspaceStateGuard,
): Promise<SandboxRegistryEntry | null> {
  return executeRegistry(
    { type: "sandboxRegistry.beginRemoval", input: { entry, reserveRuntime: true } },
    guard,
  );
}

export async function removeSandboxRegistryRuntime(
  entry: SandboxRegistryEntry,
  removeRuntime: (entry: SandboxRegistryEntry) => Promise<void>,
  options: {
    reserveRuntime?: boolean;
    prune?: SandboxRegistryPrune;
    preservePersistentExecs?: boolean;
    finishRemoval?: (entry: SandboxRegistryEntry) => Promise<void>;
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
    const selected = await executeRegistry(
      { type: "sandboxRegistry.beginRemoval", input },
      options.guard,
      undefined,
      context,
    );
    assertCurrent();
    if (!selected) {
      return;
    }
    const remove = async (current: SandboxRegistryEntry) => {
      assertCurrent();
      const identity = { ...context.admission.identity };
      const generation = structuredClone(current);
      const finish = async () => {
        await removeRuntime(current);
        if (options.finishRemoval) {
          await options.finishRemoval(current);
        } else {
          await settleSandboxRegistryWrite(
            context,
            identity,
            { type: "sandboxRegistry.finishRemoval", input: generation },
            options.guard,
          );
        }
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
      context,
    );
  });
}

export async function readBrowserRegistry(
  options: {
    path?: string;
    env?: NodeJS.ProcessEnv;
    workspaceDir?: string;
    current?: boolean;
  } = {},
): Promise<SandboxBrowserRegistry> {
  const context = captureOpenClawStateReadWorkerContext(options);
  const install = captureSandboxRegistryFacts(context);
  const reply = await executeExistingOpenClawStateRead(
    options,
    { type: "sandboxRegistry.browsers", input: { workspaceDir: options.workspaceDir } },
    { context, current: options.current },
  );
  if (!reply) {
    return { entries: [] };
  }
  return { entries: install("browser", reply.entries) };
}

export function assertSandboxBrowserRegistryEntryCurrent(entry: SandboxBrowserRegistryEntry): void {
  assertSandboxRegistryFactsCurrent(entry, "browser");
}

export async function updateBrowserRegistry(
  entry: SandboxBrowserRegistryEntry,
  assertCurrent?: () => void,
  guard?: WorkspaceStateGuard,
) {
  await writeRegistry({ operation: "updateBrowser", entry }, guard, assertCurrent);
}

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

export async function removeBrowserRegistryEntry(containerName: string) {
  await writeRegistry({ operation: "removeBrowser", containerName });
}
