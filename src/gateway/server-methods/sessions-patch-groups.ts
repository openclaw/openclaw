import { groupPluginRecords as groupRecords } from "../../plugins/record-groups.js";
import { captureSessionTarget } from "../../sessions/session-controller.lifecycle.js";
import { isReadMarkerOnly } from "./session-unread-ack.js";
import type { PreparedPatchTarget } from "./sessions-patch-types.js";

export function resolveSessionPatchLifecycleTargets(targets: readonly PreparedPatchTarget[]) {
  return {
    kind: targets.every((target) => isReadMarkerOnly(target.fullPatch))
      ? ("read-marker" as const)
      : undefined,
    byPatch: new Map(
      targets.map(
        (target) =>
          [
            target,
            captureSessionTarget({
              storeScope: target.storePath,
              sessionKey: target.canonicalKey,
              aliases: target.lifecycleIdentities,
              incarnation: target.initialEntry?.sessionId,
              agentId: target.targetAgentId,
            }),
          ] as const,
      ),
    ),
  };
}

function groupByPhysicalStore(targets: readonly PreparedPatchTarget[]) {
  return groupRecords(targets, (target) => target.storePath + "\0" + target.targetAgentId);
}

export type SessionPatchGroupOptions = {
  isolateOnPreCommitFailure?: boolean;
};

export async function runSessionPatchGroups(
  targets: readonly PreparedPatchTarget[],
  apply: (group: PreparedPatchTarget[], options?: SessionPatchGroupOptions) => Promise<void>,
): Promise<void> {
  const ready = targets.filter(
    (target) => target.fullPatch.archived !== true || target.archivePreparation !== undefined,
  );
  if (
    ready.some(
      (target) =>
        target.fullPatch.archived === true &&
        target.fullPatch.expectedSidebarAncestors !== undefined,
    )
  ) {
    const byDepth = new Map<number, PreparedPatchTarget[]>();
    for (const target of ready) {
      const depth = target.fullPatch.expectedSidebarAncestors?.length ?? 0;
      let bucket = byDepth.get(depth);
      if (!bucket) {
        bucket = [];
        byDepth.set(depth, bucket);
      }
      bucket.push(target);
    }
    const depths = [...byDepth.keys()].toSorted((a, b) => b - a);
    for (const depth of depths) {
      let remaining = byDepth.get(depth)!;
      while (remaining.length > 0) {
        const referencedAncestors = new Set<string>();
        for (const target of remaining) {
          for (const ancestor of target.fullPatch.expectedSidebarAncestors ?? []) {
            const key = ancestor.key.trim();
            referencedAncestors.add(`${ancestor.agentId ?? target.targetAgentId}\0${key}`);
            referencedAncestors.add(`*\0${key}`);
          }
        }
        const wave: PreparedPatchTarget[] = [];
        const deferred: PreparedPatchTarget[] = [];
        for (const target of remaining) {
          const identity = `${target.targetAgentId}\0${target.canonicalKey}`;
          const wildcard = `*\0${target.canonicalKey}`;
          if (referencedAncestors.has(identity) || referencedAncestors.has(wildcard)) {
            deferred.push(target);
          } else {
            wave.push(target);
          }
        }
        if (wave.length === 0) {
          for (const target of remaining) {
            await apply([target]);
          }
          break;
        }
        await Promise.all(
          Array.from(groupByPhysicalStore(wave).values(), (group) =>
            apply(group, { isolateOnPreCommitFailure: group.length > 1 }),
          ),
        );
        remaining = deferred;
      }
    }
    return;
  }
  const groups = groupByPhysicalStore(ready);
  await Promise.all(Array.from(groups.values(), (group) => apply(group)));
}
