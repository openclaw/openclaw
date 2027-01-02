import { lstat } from "node:fs/promises";
import { listMemorySessionStoreTargets } from "../config/sessions/combined-store-gateway.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { readSessionEntrySummariesInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { resolveUnsuffixedSqliteTargetFromSessionStorePath } from "../config/sessions/session-sqlite-target-paths.js";
import type { SessionStoreTarget } from "../config/sessions/targets-collision.js";
import {
  listKnownSessionStoreAgentIdsAsync,
  resolveAllAgentSessionStoreTargetsAsync,
  resolveExistingAgentSessionStoreTargetsAsync,
} from "../config/sessions/targets-runtime.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { hasErrnoCode } from "../infra/errno.js";
import { parseAgentSessionKey } from "../sessions/session-key-utils.js";
import { findRefusalHidingSessions } from "../state/agent-database-admission.js";

const unreadable = (kept: string, agentId: string) =>
  new Error(`${kept} was kept: sessions of ${agentId} cannot be read`);

const databasePath = (storePath: string) =>
  resolveUnsuffixedSqliteTargetFromSessionStorePath(storePath).path;

async function resolveEveryStore(cfg: OpenClawConfig, kept: string, env?: NodeJS.ProcessEnv) {
  const found: SessionStoreTarget[] = await resolveAllAgentSessionStoreTargetsAsync(cfg, { env });
  const agentIds = await listKnownSessionStoreAgentIdsAsync(cfg, { env });
  for (const agentId of agentIds) {
    const existing = await resolveExistingAgentSessionStoreTargetsAsync(cfg, agentId, env).catch(
      () => {
        throw unreadable(kept, agentId);
      },
    );
    for (const target of existing) {
      if (
        !found.some(
          (known) => known.agentId === target.agentId && known.storePath === target.storePath,
        )
      ) {
        found.push(target);
      }
    }
  }
  const paths = new Set(found.map(({ storePath }) => databasePath(storePath)));
  for (const agentId of agentIds) {
    const file = databasePath(resolveSessionStorePathCore(cfg.session?.store, { agentId, env }));
    if (paths.has(file)) {
      continue;
    }
    const missing = await lstat(file).then(
      () => false,
      (error: unknown) => hasErrnoCode(error, "ENOENT"),
    );
    if (!missing) {
      throw unreadable(kept, agentId);
    }
  }
  return found;
}

export async function* readCompleteSessionEntries(
  cfg: OpenClawConfig,
  kept: string,
  fields: readonly (keyof SessionEntry)[],
  env?: NodeJS.ProcessEnv,
) {
  const refused = findRefusalHidingSessions(cfg);
  if (refused) {
    throw unreadable(kept, refused.agentId);
  }
  const stored = await resolveEveryStore(cfg, kept, env);
  for (const target of [...stored, ...listMemorySessionStoreTargets(env)]) {
    const rows = await readSessionEntrySummariesInWorker({
      ...target,
      env,
      fields,
      includeParticipants: false,
    });
    for (const { sessionKey, entry } of rows) {
      yield {
        agentId: parseAgentSessionKey(sessionKey)?.agentId ?? target.agentId,
        sessionKey,
        entry,
      };
    }
  }
}
