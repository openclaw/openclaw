import { isCronRunSessionKey } from "../../sessions/session-key-utils.js";
import type { InternalSessionEntry } from "./types.js";

export function startedByAutomationForOwner(entry: InternalSessionEntry | undefined): boolean {
  const owner = entry?.owner;
  const creator = entry?.$creatorSession;
  return (
    (creator?.startedByAutomation === true || isCronRunSessionKey(creator?.sessionKey)) &&
    owner?.assignedBy?.type === "agent" &&
    (owner.assignedAt ?? Infinity) <= (entry?.createdAt ?? 0)
  );
}

export function continuesAutomationStart(entry: InternalSessionEntry | undefined): boolean {
  return (
    startedByAutomationForOwner(entry) && !entry?.operatorSources?.[entry.owner?.actor.id ?? ""]
  );
}
