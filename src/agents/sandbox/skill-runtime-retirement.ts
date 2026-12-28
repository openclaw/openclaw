import path from "node:path";
import { root } from "@openclaw/fs-safe/root";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { SandboxStateOwnerPath } from "./state-owner-path.js";

export async function retireUnusedSandboxSkillGenerations(params: {
  workspaceDir: string;
  targetWorkspaceDir: string;
  stateOwnerPath?: SandboxStateOwnerPath;
  assertCurrent: () => void;
  retire: (run: (assertCurrent: () => void) => Promise<void>) => Promise<void>;
}): Promise<void> {
  params.assertCurrent();
  let manifest: unknown;
  try {
    const directory = await root(path.join(params.targetWorkspaceDir, "skills"));
    const { buffer } = await directory.read(".openclaw-sync.json", {
      maxBytes: 1024 * 1024,
      symlinks: "reject",
      hardlinks: "reject",
    });
    manifest = JSON.parse(buffer.toString("utf8"));
  } catch {
    params.assertCurrent();
    return;
  }
  params.assertCurrent();
  if (!isRecord(manifest) || !isRecord(manifest.runtime)) {
    return;
  }
  const { currentSkillGenerations, parseSyncedSkillRuntime, replacedLegacySkillDestinations } =
    await import("../../skills/loading/workspace-skill-runtime-generation.js");
  const runtime = parseSyncedSkillRuntime(manifest.runtime);
  if (
    !runtime ||
    (currentSkillGenerations(runtime.generations).length === runtime.generations.length &&
      replacedLegacySkillDestinations(runtime).size === 0)
  ) {
    return;
  }
  const {
    readRegistry,
    readRegistryEntry,
    withSandboxRegistryEntryLock,
    assertSandboxRegistryRetirementCurrent,
  } = await import("./registry.js");
  const { withSandboxContainerLifecycle } = await import("./container-lifecycle.js");
  const { hasActiveContainerUsage } = await import("./container-usage.js");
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
      if (hasActiveContainerUsage(entry)) {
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
      await retireWorkspaceSkillGenerations({
        targetWorkspaceDir: params.targetWorkspaceDir,
        stateOwnerPath: params.stateOwnerPath,
        assertCurrent: assertRetirement,
        // Lock and queue waits precede exclusive use. A competing turn makes this
        // decline immediately; it must never wait for the requester's own leases.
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
          hasActiveContainerUsage(current)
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
