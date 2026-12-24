import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { gatewayDiscoveryReadOptions } from "../config/sessions/combined-store-paths.js";
import { listSessionEntriesReadOnly } from "../config/sessions/session-accessor.sqlite-entry-list.read.js";
import { resolveSqliteReadScope } from "../config/sessions/session-accessor.sqlite-read-scope.js";
import { toDatabaseOptions } from "../config/sessions/session-accessor.sqlite-scope-helpers.js";
import { resolveAllAgentSessionStoreTargetsSync } from "../config/sessions/targets.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import { readAgentDatabaseDeletionSnapshot } from "../state/agent-deletion-journal.read.js";
import { withOpenClawAgentDatabaseReadOnly } from "../state/openclaw-agent-db-readonly.js";
import type { DB } from "../state/openclaw-agent-db.generated.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import type { SessionGroupMembershipSnapshot } from "./session-group-catalog.types.js";
import type { SessionMutationTarget } from "./session-mutation-authorization-error.js";

/** Discovery runs on a read worker; mutation guards call it inside their owning transaction. */
export function readSessionGroupMembership(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv,
): SessionGroupMembershipSnapshot {
  const stores = resolveAllAgentSessionStoreTargetsSync(
    cfg,
    gatewayDiscoveryReadOptions(cfg, {
      env,
      snapshot: readAgentDatabaseDeletionSnapshot(env, "runtime-discovery"),
    }),
  ).map((target) => {
    const resolved = resolveSqliteReadScope({ ...target, env });
    const options = toDatabaseOptions(resolved);
    const store = { agentId: target.agentId, storePath: resolveOpenClawAgentSqlitePath(options) };
    // Load only grouped sessions: a large store does not fit in the read worker.
    const grouped = withOpenClawAgentDatabaseReadOnly(({ db }) => {
      const nodes = getNodeSqliteKysely<DB>(db).selectFrom("session_nodes").select("session_key");
      return executeSqliteQuerySync(db, nodes.where("category", "is not", null)).rows;
    }, options);
    const sessionKeys = grouped.found ? grouped.value.map((row) => row.session_key) : [];
    return { store, sessionKeys };
  });
  const groups = new Map<string, SessionMutationTarget[]>();
  for (const { store, sessionKeys } of stores) {
    for (const { sessionKey, entry } of listSessionEntriesReadOnly({
      ...store,
      env,
      sessionKeys,
      projection: "list",
      clone: false,
    })) {
      const name = normalizeOptionalString(entry.category);
      if (name) {
        const members = groups.get(name) ?? [];
        members.push({ sessionKey, agentId: store.agentId });
        groups.set(name, members);
      }
    }
  }
  return { stores: stores.map(({ store }) => store), groups: [...groups] };
}
