import path from "node:path";
import { spillFolderName, spillRootName } from "../agents/sessions/tools/private-temp-file.js";
import { getSessionMaintenanceActivityAt } from "../config/sessions/store-maintenance-activity.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isCronRunSessionKey, isCronSessionKey } from "../sessions/session-key-utils.js";
import { readCompleteSessionEntries } from "./complete-session-entries.js";

export async function readSavedOutputActivity(
  cfg: OpenClawConfig,
  since: number,
): Promise<ReadonlyMap<string, number>> {
  const active = new Map<string, number>();
  for await (const { agentId, sessionKey, entry } of readCompleteSessionEntries(
    cfg,
    "Saved output of chats",
    ["lastInteractionAt", "lastActivityAt", "sessionStartedAt", "usageFamilySessionIds"],
  )) {
    const activeAt = getSessionMaintenanceActivityAt(entry);
    if (activeAt < since) {
      continue;
    }
    // A scheduled job's own row lists the sessions of all its runs, which expire separately.
    const isJob = isCronSessionKey(sessionKey) && !isCronRunSessionKey(sessionKey);
    const earlier = isJob ? [] : (entry.usageFamilySessionIds ?? []);
    for (const sessionId of [entry.sessionId, ...earlier]) {
      const name = path.join(spillRootName(), spillFolderName({ agentId, sessionId }));
      active.set(name, Math.max(active.get(name) ?? 0, activeAt));
    }
  }
  return active;
}
