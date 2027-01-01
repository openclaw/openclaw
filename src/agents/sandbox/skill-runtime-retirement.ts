import type { SyncedSkillGeneration } from "../../skills/loading/workspace-skill-runtime-generation.js";
import type { SandboxStateOwnerPath } from "./state-owner-path.js";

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
  params.assertCurrent();
  if (!params.qualified.length) {
    return;
  }
  const {
    readRegistry,
    readRegistryEntry,
    withSandboxRegistryEntryLock,
    assertSandboxRegistryRetirementCurrent,
  } = await import("./registry.js");
  const { withSandboxContainerLifecycle } = await import("./container-lifecycle.js");
  const { hasOtherActiveContainerUsage } = await import("./container-usage.js");
  const { hasSandboxPersistentExecCustody } = await import("./persistent-exec.js");
  const { entries } = await readRegistry({ workspaceDir: params.workspaceDir });
  params.assertCurrent();
  if (
    !entries.length ||
    entries.some(
      (entry) => entry.backendId && entry.backendId !== "docker" && entry.backendId !== "podman",
    )
  ) {
    return;
  }
  const ordered = entries.toSorted((a, b) => a.containerName.localeCompare(b.containerName, "en"));
  const held: typeof entries = [];
  const assertRetirement = () => {
    params.assertCurrent();
    for (const entry of held) {
      assertSandboxRegistryRetirementCurrent("container", entry);
      if (hasOtherActiveContainerUsage(entry, params.setupUse)) {
        throw new Error("Sandbox generation still has an active command.");
      }
    }
  };
  const lockNext = async (index: number): Promise<void> => {
    const entry = ordered[index];
    if (!entry) {
      assertRetirement();
      const { retireWorkspaceSkillGenerations } =
        await import("../../skills/loading/workspace-skill-sync.runtime.js");
      const consumers = held.filter(
        (current) =>
          params.materializedScopeKey === undefined ||
          current.sessionKey === params.materializedScopeKey,
      );
      if (!consumers.length) {
        return;
      }
      await retireWorkspaceSkillGenerations({
        registeredConsumers: consumers.map((current) => current.containerName),
        qualified: params.qualified,
        targetWorkspaceDir: params.targetWorkspaceDir,
        signal: params.signal,
        stateOwnerPath: params.stateOwnerPath,
        assertCurrent: assertRetirement,
        retire: async (run) => {
          await params.retire(async (assertUseCurrent) => {
            const assertCurrent = () => {
              assertRetirement();
              assertUseCurrent();
            };
            for (const current of held) {
              if (await hasSandboxPersistentExecCustody({ containerName: current.containerName })) {
                return;
              }
              assertCurrent();
            }
            await run(assertCurrent);
          });
        },
      });
      return;
    }
    await withSandboxRegistryEntryLock(entry, () =>
      withSandboxContainerLifecycle(entry.containerName, undefined, async () => {
        const current = await readRegistryEntry(entry.containerName);
        params.assertCurrent();
        if (
          !current ||
          current.workspaceDir !== params.workspaceDir ||
          hasOtherActiveContainerUsage(current, params.setupUse)
        ) {
          return;
        }
        held.push(current);
        try {
          assertRetirement();
          await lockNext(index + 1);
        } finally {
          held.pop();
        }
      }),
    );
  };
  await lockNext(0);
}
