import { isCronRunSessionKey } from "../../sessions/session-key-utils.js";
import type { InternalSessionEntry } from "./types.js";

export function continuesAutomationStart(entry: InternalSessionEntry | undefined): boolean {
  const owner = entry?.owner;
  return (
    isCronRunSessionKey(entry?.$creatorSession?.sessionKey) &&
    owner?.assignedBy?.type === "agent" &&
    (owner.assignedAt ?? Infinity) <= (entry?.createdAt ?? 0) &&
    !entry?.operatorSources?.[owner.actor.id ?? ""]
  );
}
