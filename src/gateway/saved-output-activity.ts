import { lstat } from "node:fs/promises";
import path from "node:path";
import { spillFolderName, spillRootName } from "../agents/sessions/tools/private-temp-file.js";
import { listMemorySessionStoreTargets } from "../config/sessions/combined-store-gateway.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { readSessionEntrySummariesInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { resolveUnsuffixedSqliteTargetFromSessionStorePath } from "../config/sessions/session-sqlite-target.js";
import { getSessionMaintenanceActivityAt } from "../config/sessions/store-maintenance-activity.js";
import type { SessionStoreTarget } from "../config/sessions/targets-collision.js";
import {
  listKnownSessionStoreAgentIdsAsync,
  resolveAllAgentSessionStoreTargetsAsync,
} from "../config/sessions/targets-runtime.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { hasErrnoCode } from "../infra/errno.js";
import { isCronSessionKey, parseAgentSessionKey } from "../sessions/session-key-utils.js";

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
      throw new Error(`Saved output of chats was kept: sessions of ${agentId} cannot be read`);
    }
  }
}

export async function readSavedOutputActivity(
  cfg: OpenClawConfig,
  since: number,
): Promise<ReadonlyMap<string, number>> {
  const active = new Map<string, number>();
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
