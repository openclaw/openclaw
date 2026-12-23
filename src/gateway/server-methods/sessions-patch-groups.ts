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

export async function runSessionPatchGroups(
  targets: readonly PreparedPatchTarget[],
  apply: (group: PreparedPatchTarget[]) => Promise<void>,
): Promise<void> {
  const ready = targets.filter(
    (target) => target.fullPatch.archived !== true || target.archivePreparation !== undefined,
  );
  if (
    ready.some(
      (target) =>
        target.fullPatch.archived === true &&
        (target.fullPatch.requireIdle || target.fullPatch.expectedSidebarAncestors !== undefined),
    )
  ) {
    for (const target of ready.toSorted(
      (a, b) =>
        (b.fullPatch.expectedSidebarAncestors?.length ?? 0) -
          (a.fullPatch.expectedSidebarAncestors?.length ?? 0) ||
        (a.archivePreparation?.drain.idleArchive?.targets.length ?? 0) -
          (b.archivePreparation?.drain.idleArchive?.targets.length ?? 0),
    )) {
      await apply([target]);
    }
    return;
  }
  const groups = groupRecords(ready, (target) => target.storePath + "\0" + target.targetAgentId);
  await Promise.all(Array.from(groups.values(), apply));
}
