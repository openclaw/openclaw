import { isRegularFileWithoutFollowingSymlinks } from "../../infra/session-sqlite-migration-manifest.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { LEGACY_IMPLICIT_AGENT_ID } from "../../routing/session-key.js";
import { createAgentDatabaseOwnerLookup } from "../../state/agent-database-path-discovery.js";
import { readAgentDatabaseDeletionSnapshot } from "../../state/agent-deletion-journal.read.js";
import { agentEngineInput } from "../../state/openclaw-agent-db-engine.js";
import { inspectOpenClawAgentDatabaseOwner } from "../../state/openclaw-agent-db-owner-read.js";
import { isReservedSystemAgentId } from "../../system-agent/agent-id.js";
import type { OpenClawConfig } from "../types.openclaw.js";
import { listConfiguredSessionStoreAgentIds } from "./targets.js";

const log = createSubsystemLogger("sessions");

export type DatabaseFolderOwner = {
  /** Owner named by the database itself, or the folder name when that is not in question. */
  agentId: string;
  /** False when the database names another agent and the registry does not agree. */
  confirmed: boolean;
};

// A folder that no configured agent uses is only a hint about the owner of its database.
export function createDatabaseFolderOwnerResolver(cfg: OpenClawConfig, env: NodeJS.ProcessEnv) {
  const configured = new Set([
    LEGACY_IMPLICIT_AGENT_ID,
    ...listConfiguredSessionStoreAgentIds(cfg),
  ]);
  const ownerForPath = createAgentDatabaseOwnerLookup(
    readAgentDatabaseDeletionSnapshot(env)?.registeredAgentDatabases ?? [],
  );
  const warned = new Set<string>();
  return (folderAgentId: string, sqlitePath: string): DatabaseFolderOwner => {
    const unchanged = { agentId: folderAgentId, confirmed: true };
    if (
      agentEngineInput() ||
      configured.has(folderAgentId) ||
      isReservedSystemAgentId(folderAgentId) ||
      !isRegularFileWithoutFollowingSymlinks(sqlitePath)
    ) {
      return unchanged;
    }
    const inspected = inspectOpenClawAgentDatabaseOwner(sqlitePath);
    if (inspected.status !== "owned" || inspected.agentId === folderAgentId) {
      return unchanged;
    }
    let conflict = "the database registry does not confirm that";
    try {
      if (ownerForPath(sqlitePath) === inspected.agentId) {
        return { agentId: inspected.agentId, confirmed: true };
      }
    } catch (error) {
      conflict = String(error);
    }
    if (!warned.has(sqlitePath)) {
      warned.add(sqlitePath);
      log.warn(
        `Skipped ${sqlitePath}: it says it belongs to agent "${inspected.agentId}", but ${conflict}. The database was not updated. Keep the file. Restore a backup of this profile in which the database and its registration name the same owner, then run openclaw doctor --fix again.`,
      );
    }
    return { agentId: inspected.agentId, confirmed: false };
  };
}
