import { lstat } from "node:fs/promises";
import path from "node:path";
import { listAgentIds } from "../agents/agent-roster.js";
import { spillFolderName, spillRootName } from "../agents/sessions/tools/private-temp-file.js";
import { listMemorySessionStoreTargets } from "../config/sessions/combined-store-gateway.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { readSessionEntrySummariesInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { resolveUnsuffixedSqliteTargetFromSessionStorePath } from "../config/sessions/session-sqlite-target-paths.js";
import { getSessionMaintenanceActivityAt } from "../config/sessions/store-maintenance-activity.js";
import type { SessionStoreTarget } from "../config/sessions/targets-collision.js";
import {
  listKnownSessionStoreAgentIdsAsync,
  resolveAllAgentSessionStoreTargetsAsync,
} from "../config/sessions/targets-runtime.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { hasErrnoCode } from "../infra/errno.js";
import {
  isCronRunSessionKey,
  isCronSessionKey,
  parseAgentSessionKey,
} from "../sessions/session-key-utils.js";
import { listAgentDatabaseAdmissionRefusals } from "../state/agent-database-admission.js";

const unreadable = (agentId: string) =>
  new Error(`Saved output of chats was kept: sessions of ${agentId} cannot be read`);

const databasePath = (storePath: string) =>
  resolveUnsuffixedSqliteTargetFromSessionStorePath(storePath).path;

async function assertEveryStoreFound(cfg: OpenClawConfig, found: readonly SessionStoreTarget[]) {
  const paths = new Set(found.map(({ storePath }) => databasePath(storePath)));
  for (const agentId of await listKnownSessionStoreAgentIdsAsync(cfg)) {
    const file = databasePath(resolveSessionStorePathCore(cfg.session?.store, { agentId }));
    if (paths.has(file)) {
      continue;
    }
    const missing = await lstat(file).then(
      () => false,
      (error: unknown) => hasErrnoCode(error, "ENOENT"),
    );
    if (!missing) {
      throw unreadable(agentId);
    }
  }
}

export async function readSavedOutputActivity(
  cfg: OpenClawConfig,
  since: number,
): Promise<ReadonlyMap<string, number>> {
  const active = new Map<string, number>();
  // Discovery leaves out refused databases without saying so. Deleted agents, and held
  // ones that are no longer configured, have no live chats.
  const configured = new Set(listAgentIds(cfg));
  const refused = listAgentDatabaseAdmissionRefusals().find(({ agentId, code }) =>
    code === "agent-database-held" ? configured.has(agentId) : code !== "agent-deletion",
  );
  if (refused) {
    throw unreadable(refused.agentId);
  }
  const stored = await resolveAllAgentSessionStoreTargetsAsync(cfg);
  await assertEveryStoreFound(cfg, stored);
  for (const target of [...stored, ...listMemorySessionStoreTargets()]) {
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
      // A scheduled job's own row lists the sessions of all its runs, which expire separately.
      const isJob = isCronSessionKey(sessionKey) && !isCronRunSessionKey(sessionKey);
      const earlier = isJob ? [] : (entry.usageFamilySessionIds ?? []);
      for (const sessionId of [entry.sessionId, ...earlier]) {
        const name = path.join(spillRootName(), spillFolderName({ agentId, sessionId }));
        active.set(name, Math.max(active.get(name) ?? 0, activeAt));
      }
    }
  }
  return active;
}
