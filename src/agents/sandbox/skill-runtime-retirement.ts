import type { SyncedSkillGeneration } from "../../skills/loading/workspace-skill-runtime-generation.js";
import type { SandboxStateOwnerPath } from "./state-owner-path.js";

/**
 * Read-write guests mount skills by scope, while other guests share a sandbox workspace.
 * Defer cleanup on contention and recheck the registered consumers under exclusive access.
 */
export async function retireUnusedSandboxSkillGenerations(params: {
  workspaceDir: string;
  materializedScopeKey?: string;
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
  if (!params.qualified.length) {
    return;
  }
  const { readRegistry, withSandboxRegistryEntryLock, assertSandboxRegistryRetirementCurrent } =
    await import("./registry.js");
  const { withSandboxContainerLifecycle, isSandboxContainerLifecycleBusy } =
    await import("./container-lifecycle.js");
  const { hasOtherActiveContainerUsage } = await import("./container-usage.js");
  const { hasSandboxPersistentExecCustody } = await import("./persistent-exec.js");
  const filter =
    params.materializedScopeKey === undefined
      ? { workspaceDir: params.workspaceDir }
      : { scopeKey: params.materializedScopeKey };
  const { entries } = await readRegistry(filter);
  assertCurrent();
  if (
    !entries.length ||
    entries.some(
      (entry) =>
        (entry.backendId && entry.backendId !== "docker" && entry.backendId !== "podman") ||
        hasOtherActiveContainerUsage(entry, params.setupUse),
    )
  ) {
    return;
  }
  const assertRetirement = () => {
    assertCurrent();
    for (const entry of entries) {
      assertSandboxRegistryRetirementCurrent("container", entry);
      if (hasOtherActiveContainerUsage(entry, params.setupUse)) {
        throw new Error("Sandbox generation still has an active command.");
      }
    }
  };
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
      targetWorkspaceDir: params.targetWorkspaceDir,
      signal: params.signal,
      stateOwnerPath: params.stateOwnerPath,
      assertCurrent: assertRetirement,
      retire: async (run) => {
        await params.retire(async (assertUseCurrent) => {
          const assertExclusive = () => {
            assertRetirement();
            assertUseCurrent();
          };
          const current = await readRegistry(filter);
          assertExclusive();
          if (
            current.entries.length !== entries.length ||
            current.entries.some((row, i) => row.containerName !== entries[i]?.containerName)
          ) {
            return;
          }
          for (const { containerName } of entries) {
            if (await hasSandboxPersistentExecCustody({ containerName })) {
              return;
            }
            assertExclusive();
          }
          await run(assertExclusive);
        });
      },
    });
  };
  await lockNext(0);
  assertCurrent();
}
