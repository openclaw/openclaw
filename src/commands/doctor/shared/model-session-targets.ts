import { resolveUnsuffixedSqliteTargetFromSessionStorePath } from "../../../config/sessions/session-sqlite-target-paths.js";
import {
  listConfiguredSessionStoreAgentIds,
  resolveAllAgentSessionStoreTargetsSync,
  resolveConfiguredAgentDatabaseTargets,
  type SessionStoreTarget,
} from "../../../config/sessions/targets.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { LEGACY_IMPLICIT_AGENT_ID } from "../../../routing/session-key.js";
import { createAgentDatabaseOwnerLookup } from "../../../state/agent-database-path-discovery.js";
import { createRetainedAgentDatabaseMatcherFromSnapshot } from "../../../state/agent-deletion-discovery.js";
import { readAgentDatabaseDeletionSnapshot } from "../../../state/agent-deletion-journal.read.js";
import { isReservedSystemAgentId } from "../../../system-agent/agent-id.js";

export function resolveDoctorModelSessionTargets(cfg: OpenClawConfig, env: NodeJS.ProcessEnv) {
  const snapshot = readAgentDatabaseDeletionSnapshot(env);
  const retained = createRetainedAgentDatabaseMatcherFromSnapshot(
    env,
    () => resolveConfiguredAgentDatabaseTargets(cfg, { env }),
    snapshot,
  );
  const ownerForPath = createAgentDatabaseOwnerLookup(snapshot?.registeredAgentDatabases ?? []);
  const configured = new Set([
    LEGACY_IMPLICIT_AGENT_ID,
    ...listConfiguredSessionStoreAgentIds(cfg),
  ]);
  const targets: SessionStoreTarget[] = [];
  const foreign: SessionStoreTarget[] = [];
  const discovered = resolveAllAgentSessionStoreTargetsSync(cfg, {
    env,
    onForeignTarget: (target) => foreign.push(target),
  });
  for (const { agentId, storePath } of foreign) {
    const { path } = resolveUnsuffixedSqliteTargetFromSessionStorePath(storePath);
    const owner = ownerForPath(path);
    if (owner && owner !== agentId && !retained(path, owner)) {
      targets.push({ agentId: owner, storePath: path });
    }
  }
  for (const target of discovered) {
    if (retained(target.storePath, target.agentId)) {
      continue;
    }
    const native = resolveUnsuffixedSqliteTargetFromSessionStorePath(target.storePath);
    const agentId =
      native.agentId === target.agentId &&
      !configured.has(target.agentId) &&
      !isReservedSystemAgentId(target.agentId)
        ? ownerForPath(native.path)
        : undefined;
    if (!agentId || agentId === target.agentId) {
      targets.push(target);
    } else if (!retained(native.path, agentId)) {
      // Only the SQLite file belongs to this registration, not a sibling legacy JSON store.
      targets.push({ agentId, storePath: native.path });
    }
  }
  return targets;
}
