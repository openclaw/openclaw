import path from "node:path";
import { spillFolderName, spillRootName } from "../agents/sessions/tools/private-temp-file.js";
import { listMemorySessionStoreTargets } from "../config/sessions/combined-store-gateway.js";
import { readSessionEntrySummariesInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { getSessionMaintenanceActivityAt } from "../config/sessions/store-maintenance-activity.js";
import { resolveAllAgentSessionStoreTargetsAsync } from "../config/sessions/targets-runtime.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isCronSessionKey, parseAgentSessionKey } from "../sessions/session-key-utils.js";

export async function readSavedOutputActivity(
  cfg: OpenClawConfig,
  since: number,
): Promise<ReadonlyMap<string, number>> {
  const active = new Map<string, number>();
  const targets = [
    ...(await resolveAllAgentSessionStoreTargetsAsync(cfg)),
    ...listMemorySessionStoreTargets(),
  ];
  for (const target of targets) {
    const rows = await readSessionEntrySummariesInWorker({
      ...target,
      fields: ["lastInteractionAt", "lastActivityAt", "sessionStartedAt", "usageFamilySessionIds"],
      includeParticipants: false,
    });
    for (const { sessionKey, entry } of rows) {
      const activeAt = getSessionMaintenanceActivityAt(entry);
      if (activeAt < since) {
        continue;
      }
      const agentId = parseAgentSessionKey(sessionKey)?.agentId ?? target.agentId;
      // Each scheduled run is a conversation of its own, so its predecessors are not kept.
      const earlier = isCronSessionKey(sessionKey) ? [] : (entry.usageFamilySessionIds ?? []);
      for (const sessionId of [entry.sessionId, ...earlier]) {
        const name = path.join(spillRootName(), spillFolderName({ agentId, sessionId }));
        active.set(name, Math.max(active.get(name) ?? 0, activeAt));
      }
    }
  }
  return active;
}
