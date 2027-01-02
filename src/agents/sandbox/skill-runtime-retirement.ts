import type { SyncedSkillGeneration } from "../../skills/loading/workspace-skill-runtime-generation.js";
import type { SandboxBackendHandle } from "./backend-handle.types.js";
import type { SandboxStateOwnerPath } from "./state-owner-path.js";

/**
 * Read-write guests mount skills by scope, while other guests share a sandbox workspace.
 * Defer cleanup on contention and recheck the registered consumers under exclusive access.
 */
export async function retireUnusedSandboxSkillGenerations(params: {
  workspaceDir: string;
  scopeKey: string;
  materialized: boolean;
  managedRemote?: Pick<
    SandboxBackendHandle,
    "id" | "runtimeId" | "configLabel" | "skillRuntimeTransport"
  >;
  setupUse: () => void;
  qualified: SyncedSkillGeneration[];
  targetWorkspaceDir: string;
  stateOwnerPath?: SandboxStateOwnerPath;
  signal?: AbortSignal;
  assertCurrent: () => void;
  retire: (run: (assertCurrent: () => void) => Promise<void>) => Promise<void>;
}): Promise<void> {
  const assertCurrent = () => {
    params.signal?.throwIfAborted();
    params.assertCurrent();
  };
  assertCurrent();
  if (!params.qualified.length && !params.managedRemote?.skillRuntimeTransport?.retire) {
    return;
  }
  const { readRegistry, withSandboxRegistryEntryLock, assertSandboxRegistryRetirementCurrent } =
    await import("./registry.js");
  const { withSandboxContainerLifecycle, isSandboxContainerLifecycleBusy } =
    await import("./container-lifecycle.js");
  const { hasOtherActiveContainerUsage } = await import("./container-usage.js");
  const { hasSandboxPersistentExecCustody } = await import("./persistent-exec.js");
  const filter = params.materialized
    ? { scopeKey: params.scopeKey }
    : { workspaceDir: params.workspaceDir };
  const deferTransientRead = async (error: unknown) => {
    const { isTransientSqliteError } = await import("../../infra/unhandled-rejections.js");
    if (!isTransientSqliteError(error)) {
      throw error;
    }
    return undefined;
  };
  const readConsumers = async () => (await readRegistry(filter).catch(deferTransientRead))?.entries;
  const entries = await readConsumers();
  assertCurrent();
  const remote = params.managedRemote;
  const registeredRemote =
    remote &&
    entries?.find(
      (entry) =>
        entry.backendId === remote.id &&
        entry.containerName === remote.runtimeId &&
        entry.sessionKey === params.scopeKey &&
        entry.image === remote.configLabel,
    );
  if (
    !entries?.length ||
    (remote && !registeredRemote) ||
    entries.some(
      (entry) =>
        (entry.backendId &&
          entry.backendId !== "docker" &&
          entry.backendId !== "podman" &&
          entry !== registeredRemote) ||
        hasOtherActiveContainerUsage(entry, params.setupUse),
    )
  ) {
    return;
  }
  const lockNext = async (index: number): Promise<void> => {
    assertCurrent();
    const entry = entries[index];
    if (entry) {
      return withSandboxRegistryEntryLock(
        entry,
        async () => {
          assertCurrent();
          if (!isSandboxContainerLifecycleBusy(entry.containerName)) {
            await withSandboxContainerLifecycle(entry.containerName, undefined, () =>
              lockNext(index + 1),
            );
          }
        },
        { onBusy: () => undefined },
      );
    }
    const { retireWorkspaceSkillGenerations } =
      await import("../../skills/loading/workspace-skill-sync.runtime.js");
    await retireWorkspaceSkillGenerations({
      registeredConsumers: entries.map((current) => current.containerName),
      qualified: params.qualified,
      managedRemote: remote,
      targetWorkspaceDir: params.targetWorkspaceDir,
      signal: params.signal,
      stateOwnerPath: params.stateOwnerPath,
      assertCurrent,
      retire: async (run) => {
        await params.retire(async (assertUseCurrent) => {
          const { sameSandboxRegistryGeneration } = await import("./registry.kernel.js");
          const current = await readConsumers();
          assertCurrent();
          assertUseCurrent();
          if (
            current?.length !== entries.length ||
            current.some(
              (row, i) =>
                !sameSandboxRegistryGeneration(row, entries[i]!) ||
                hasOtherActiveContainerUsage(row, params.setupUse),
            )
          ) {
            return;
          }
          const assertExclusive = () => {
            assertUseCurrent();
            for (const consumer of entries) {
              assertSandboxRegistryRetirementCurrent("container", consumer);
              if (hasOtherActiveContainerUsage(consumer, params.setupUse)) {
                throw new Error("Sandbox generation still has an active command.");
              }
            }
          };
          for (const { containerName } of entries) {
            const custody = await hasSandboxPersistentExecCustody({ containerName }).catch(
              deferTransientRead,
            );
            assertCurrent();
            assertExclusive();
            if (custody !== false) {
              return;
            }
          }
          await run(assertExclusive);
        });
      },
    });
  };
  await lockNext(0);
  assertCurrent();
}
