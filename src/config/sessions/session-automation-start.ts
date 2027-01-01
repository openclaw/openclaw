import { isCronRunSessionKey } from "../../sessions/session-key-utils.js";
import type { InternalSessionEntry } from "./types.js";

export function startedByAutomationForOwner(entry: InternalSessionEntry | undefined): boolean {
  const owner = entry?.owner;
  return (
    isCronRunSessionKey(entry?.$creatorSession?.sessionKey) &&
    owner?.assignedBy?.type === "agent" &&
    (owner.assignedAt ?? Infinity) <= (entry?.createdAt ?? 0)
  );
}

export function continuesAutomationStart(entry: InternalSessionEntry | undefined): boolean {
  return (
    startedByAutomationForOwner(entry) && !entry?.operatorSources?.[entry.owner?.actor.id ?? ""]
  );
}
