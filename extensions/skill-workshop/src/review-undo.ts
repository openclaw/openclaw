import { KeyedAsyncQueue } from "openclaw/plugin-sdk/keyed-async-queue";
import {
  WORKSHOP_CHANGES_MAX_LIMIT,
  type WorkshopChange,
} from "openclaw/plugin-sdk/skill-workshop-host-runtime";
import {
  archiveWorkshopSkill,
  listWorkshopArchive,
  listWorkshopChanges,
  listWorkshopSkills,
  restoreWorkshopSkill,
  WorkshopWriteError,
  type WorkshopMutationContext,
} from "./library.js";
import { getWorkshopRuntime } from "./runtime.js";
import { firstReviewChangeForCurrentSkill } from "./skill-mutation.js";

const REVIEW_RUN_PREFIX = "skill-workshop-review:";
const UNDO_RUN_PREFIX = "skill-workshop-undo:";

export function workshopReviewRunId(reviewId: string): string {
  return `${REVIEW_RUN_PREFIX}${reviewId}`;
}

export function workshopReviewIdOf(runId: string): string | undefined {
  return runId.startsWith(REVIEW_RUN_PREFIX) && runId.length > REVIEW_RUN_PREFIX.length
    ? runId.slice(REVIEW_RUN_PREFIX.length)
    : undefined;
}

export class WorkshopReviewNotFoundError extends WorkshopWriteError {
  override name = "WorkshopReviewNotFoundError";
}

export type WorkshopReviewUndoResult = {
  status: "undone" | "already-undone";
  changes: WorkshopChange[];
};

export function describeWorkshopReviewUndo(changes: readonly WorkshopChange[]): string {
  return changes
    .map(
      (change) =>
        `${change.action === "archive" ? "archived" : "restored"} \`${change.skillName}\``,
    )
    .join("; ");
}

function notifyReviewedSession(
  ctx: WorkshopMutationContext,
  reviewChanges: readonly WorkshopChange[],
  reviewId: string,
  reverted: readonly WorkshopChange[],
) {
  const sessionKey = reviewChanges.find((change) => change.sessionKey)?.sessionKey;
  if (!sessionKey || reverted.length === 0) {
    return;
  }
  getWorkshopRuntime().system.enqueueSystemEvent(
    `The user already undid background skill review ${reviewId} from its notice (${describeWorkshopReviewUndo(reverted)}). That skill change is reverted; do not revert it again if asked to undo it.`,
    { sessionKey, agentId: ctx.agentId },
  );
}

async function revertReview(
  ctx: WorkshopMutationContext,
  runId: string,
  reviewId: string,
): Promise<WorkshopReviewUndoResult> {
  const limit = WORKSHOP_CHANGES_MAX_LIMIT;
  const [newestReviewChanges, feed] = await Promise.all([
    listWorkshopChanges(ctx.agentId, { runId, limit }),
    listWorkshopChanges(ctx.agentId, { limit }),
  ]);
  const reviewChanges = newestReviewChanges.toReversed();
  const reviewStart = reviewChanges[0];
  if (!reviewStart) {
    throw new WorkshopReviewNotFoundError(`No skill changes recorded for review ${runId}.`);
  }
  const oldestRetained = feed.at(-1);
  if (
    feed.length >= WORKSHOP_CHANGES_MAX_LIMIT &&
    oldestRetained &&
    oldestRetained.createdAtMs >= reviewStart.createdAtMs
  ) {
    throw new WorkshopWriteError(
      `Review ${reviewId} is too old to undo in one step: part of its history was pruned. Restore its skills one by one in the Skill Workshop.`,
    );
  }
  const undoRunId = `${UNDO_RUN_PREFIX}${reviewId}`;
  const undone = new Set(
    (
      await listWorkshopChanges(ctx.agentId, {
        runId: undoRunId,
        limit: WORKSHOP_CHANGES_MAX_LIMIT,
      })
    ).map((change) => change.skillName),
  );
  const reviewChangeIds = new Set(reviewChanges.map((change) => change.id));
  const names = new Set(reviewChanges.map((change) => change.skillName));
  const live = new Set(
    (await listWorkshopSkills(ctx.config, ctx.agentId)).map((skill) => skill.name),
  );
  const targets = [...names].flatMap((name) => {
    const first = firstReviewChangeForCurrentSkill(feed, name, reviewChangeIds);
    return first && !undone.has(name) && (first.versionId || live.has(name)) ? [first] : [];
  });
  const retained = new Map(
    (await listWorkshopArchive(ctx.config, ctx.agentId)).map((skill) => [
      skill.name,
      new Set(skill.versions.map((version) => version.id)),
    ]),
  );
  const pruned = targets.find(
    ({ skillName, versionId }) => versionId && !retained.get(skillName)?.has(versionId),
  );
  if (pruned) {
    throw new WorkshopWriteError(
      `Cannot undo review ${reviewId}: the version of "${pruned.skillName}" saved before it is no longer kept. Restore that skill from the Skill Workshop.`,
    );
  }
  const changes: WorkshopChange[] = [];
  try {
    for (const { skillName: name, versionId, id } of targets) {
      const undoCtx = { ...ctx, runId: undoRunId, undoReviewChange: { id, runId } };
      changes.push(
        versionId
          ? await restoreWorkshopSkill(undoCtx, {
              name,
              versionId,
              summary: "undid background review",
            })
          : await archiveWorkshopSkill(undoCtx, { name, reason: "undo" }),
      );
    }
  } catch (error) {
    if (changes.length === 0) {
      throw error;
    }
    notifyReviewedSession(ctx, reviewChanges, reviewId, changes);
    const reason = error instanceof Error ? error.message : String(error);
    throw new WorkshopWriteError(
      `Partly undone (${describeWorkshopReviewUndo(changes)}); ${reason}`,
      { cause: error },
    );
  }
  if (changes.length === 0) {
    return { status: "already-undone", changes };
  }
  notifyReviewedSession(ctx, reviewChanges, reviewId, changes);
  return { status: "undone", changes };
}

const inFlight = new KeyedAsyncQueue();

export async function undoWorkshopReview(
  ctx: WorkshopMutationContext,
  params: { runId: string },
): Promise<WorkshopReviewUndoResult> {
  const reviewId = workshopReviewIdOf(params.runId);
  if (!reviewId) {
    throw new WorkshopReviewNotFoundError(`No skill changes recorded for review ${params.runId}.`);
  }
  const key = `${ctx.agentId}\0${reviewId}`;
  return await inFlight.enqueue(key, () => revertReview(ctx, params.runId, reviewId));
}
