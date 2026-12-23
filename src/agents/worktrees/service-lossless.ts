import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { removeWorktreeIfLossless, type WorktreeLosslessRemovalOptions } from "./gc-removal.js";
import { requireActiveWorktreeRecord, readRegistryWorktreeForMutation } from "./registry-read.js";
import { WorktreeRemovalLockError } from "./removal-errors.js";
import type { RemoveWorktreeParams } from "./removal.js";
import { withWorktreeRunEnd } from "./run-end-lifecycle.js";
import { rebindLiveWorktreeRepository } from "./service-preparation.js";
import type {
  ManagedWorktreeRecord,
  RemoveManagedWorktreeResult,
  WorktreeMutationGuard,
} from "./types.js";

type LosslessRemovalOwner = {
  release(id: string, guard: WorktreeMutationGuard): Promise<void>;
  remove(input: RemoveWorktreeParams): Promise<RemoveManagedWorktreeResult>;
};

export async function removeLosslessWithOwner(
  service: LosslessRemovalOwner,
  env: NodeJS.ProcessEnv,
  getConfig: () => OpenClawConfig,
  id: string,
  guard: WorktreeLosslessRemovalOptions & Pick<RemoveWorktreeParams, "admitRepositoryBinding">,
) {
  return withWorktreeRunEnd(env, async () => {
    guard.signal?.throwIfAborted();
    guard.commitGuard?.();
    const record = requireActiveWorktreeRecord(
      id,
      await readRegistryWorktreeForMutation({ ...guard, env, id }),
    );
    const admitRepositoryBinding = guard.ownerCleanup
      ? async (target: ManagedWorktreeRecord) => {
          if (target.repoRoot !== record.repoRoot) {
            throw new WorktreeRemovalLockError("busy", "session repository binding changed");
          }
          await guard.admitRepositoryBinding?.(target);
        }
      : guard.admitRepositoryBinding;
    return await removeWorktreeIfLossless({
      ...guard,
      record,
      env,
      getConfig,
      prepareRecord: (current, commitGuard) =>
        rebindLiveWorktreeRepository(env, current, {
          ...guard,
          commitGuard,
          admitRepositoryBinding,
        }),
      remove: async (params) => {
        await service.release(id, { ...guard, commitGuard: params.commitGuard });
        return await service.remove({
          ...guard,
          ...params,
          admitRepositoryBinding,
          reason: "run-end",
        });
      },
    });
  });
}
