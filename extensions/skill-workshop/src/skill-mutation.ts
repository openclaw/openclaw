import { randomUUID } from "node:crypto";
import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { KeyedAsyncQueue } from "openclaw/plugin-sdk/keyed-async-queue";
import {
  commitSkillChange,
  listSkillCopyFiles,
  listSkillFiles,
} from "openclaw/plugin-sdk/skill-authoring-runtime";
import {
  listWorkshopChanges,
  readWorkshopActivity,
  recordWorkshopChange,
  WORKSHOP_CHANGES_MAX_LIMIT,
  type WorkshopActor,
  type WorkshopChange,
} from "openclaw/plugin-sdk/skill-workshop-host-runtime";
import {
  listVersions,
  pruneVersions,
  type MutationPaths,
  type SkillPaths,
  type WorkshopChangeAction,
} from "./skill-versions.js";
import { WorkshopWriteError } from "./workshop-write-error.js";

export type WorkshopMutationContext = {
  config: OpenClawConfig;
  agentId: string;
  actor: WorkshopActor;
  sessionKey?: string;
  runId?: string;
  undoReviewChange?: { runId: string; id: string };
  assertLive?: () => void;
  onInstructions?: (bytes: string | Buffer | null) => void;
};

const skillLocks = new KeyedAsyncQueue();

async function hasRecentSkillChange(
  ctx: WorkshopMutationContext,
  name: string,
  paths: SkillPaths,
  cutoffMs: number,
): Promise<boolean> {
  const recorded = await readWorkshopActivity(ctx.agentId, name);
  if (recorded !== null) {
    return recorded > cutoffMs;
  }

  const recentRemovals = (await listVersions(paths.versionsDir)).filter(
    (version) => version.createdAtMs > cutoffMs && version.action === "remove_file",
  );
  if (recentRemovals.length === 0) {
    return false;
  }
  const current = new Set((await listSkillFiles({ ...paths.target, skillName: name })).files);
  for (const version of recentRemovals) {
    const copyDir = path.relative(paths.root, path.join(paths.versionsDir, version.id));
    const saved = await listSkillCopyFiles({ ...paths.target, copyDir });
    if (saved.files.some((file) => !current.has(file))) {
      return true;
    }
  }
  return false;
}

async function withSkillLocks<T>(keys: readonly string[], run: () => Promise<T>): Promise<T> {
  const [first, ...rest] = [...new Set(keys)].toSorted((a, b) => a.localeCompare(b));
  return first === undefined
    ? await run()
    : await skillLocks.enqueue(first, () => withSkillLocks(rest, run));
}

export function firstReviewChangeForCurrentSkill(
  feed: readonly WorkshopChange[],
  name: string,
  reviewChangeIds: ReadonlySet<string>,
): WorkshopChange | undefined {
  let first: WorkshopChange | undefined;
  for (const row of feed) {
    if (row.skillName !== name) {
      continue;
    }
    if (row.actor === "review" && reviewChangeIds.has(row.id)) {
      first = row;
    } else if (row.action === "create") {
      break;
    }
  }
  return first;
}

export type ApplySkillMutation = (
  paths: MutationPaths,
) => Promise<{ summary: string; versionId?: string; changeId?: string }>;

export function prepareSkillMutation(
  ctx: WorkshopMutationContext,
  name: string,
  paths: SkillPaths,
  action: WorkshopChangeAction,
  apply: ApplySkillMutation,
  alsoLock: readonly SkillPaths[] = [],
) {
  const lockKeys = [paths.skillDir, ...alsoLock.map((other) => other.skillDir)];
  const commit = async (): Promise<WorkshopChange> => {
    ctx.assertLive?.();
    const undo = ctx.undoReviewChange;
    if (undo) {
      const limit = WORKSHOP_CHANGES_MAX_LIMIT;
      const [reviewChanges, feed] = await Promise.all([
        listWorkshopChanges(ctx.agentId, { runId: undo.runId, limit }),
        listWorkshopChanges(ctx.agentId, { limit }),
      ]);
      const reviewChangeIds = new Set(reviewChanges.map((change) => change.id));
      if (firstReviewChangeForCurrentSkill(feed, name, reviewChangeIds)?.id !== undo.id) {
        throw new WorkshopWriteError(
          `Cannot undo the review change to "${name}": its history changed. Refresh the Workshop and try again.`,
        );
      }
    }
    let change: WorkshopChange | undefined;
    await commitSkillChange({
      config: ctx.config,
      agentId: ctx.agentId,
      skillName: name,
      apply: async () => {
        const applied = await apply({ ...paths, assertLive: () => ctx.assertLive?.() });
        await pruneVersions(paths.versionsDir);
        return applied;
      },
      beforeDispatch: async ({ summary, versionId, changeId }) => {
        change = {
          id: changeId ?? randomUUID(),
          agentId: ctx.agentId,
          skillName: name,
          action,
          actor: ctx.actor,
          summary,
          ...(versionId ? { versionId } : {}),
          ...(ctx.sessionKey ? { sessionKey: ctx.sessionKey } : {}),
          ...(ctx.runId ? { runId: ctx.runId } : {}),
          createdAtMs: Date.now(),
        };
        await recordWorkshopChange(change);
      },
    });
    if (!change) {
      throw new Error("Skill change finished without a change record.");
    }
    return change;
  };
  return {
    commit: () => withSkillLocks(lockKeys, commit),
    decide: <T>(check: (save: typeof commit) => Promise<T>) =>
      withSkillLocks(lockKeys, () => check(commit)),
    commitIfInactiveSince: (cutoffMs: number) =>
      withSkillLocks(lockKeys, async () => {
        if (await hasRecentSkillChange(ctx, name, paths, cutoffMs)) {
          return undefined;
        }
        return await commit();
      }),
  };
}
