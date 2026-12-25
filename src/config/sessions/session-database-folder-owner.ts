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
  /** False when the database names another agent that may not be admitted. */
  confirmed: boolean;
};

// A folder that no configured agent uses is only a hint about the owner of its database.
export function createDatabaseFolderOwnerResolver(cfg: OpenClawConfig, env: NodeJS.ProcessEnv) {
  const configured = new Set(listConfiguredSessionStoreAgentIds(cfg));
  let ownerForPath: ReturnType<typeof createAgentDatabaseOwnerLookup> | undefined;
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
    const known =
      configured.has(inspected.agentId) || inspected.agentId === LEGACY_IMPLICIT_AGENT_ID;
    const mainFolder = folderAgentId === LEGACY_IMPLICIT_AGENT_ID;
    let reason = mainFolder
      ? "a database in the main folder cannot be opened for another agent"
      : known
        ? "the database registry does not confirm that"
        : "that agent is not configured";
    try {
      if (known && !mainFolder) {
        ownerForPath ??= createAgentDatabaseOwnerLookup(
          readAgentDatabaseDeletionSnapshot(env)?.registeredAgentDatabases ?? [],
        );
        if (ownerForPath(sqlitePath) === inspected.agentId) {
          return { agentId: inspected.agentId, confirmed: true };
        }
      }
    } catch (error) {
      reason = String(error);
    }
    if (!warned.has(sqlitePath)) {
      warned.add(sqlitePath);
      log.warn(
        `Skipped ${sqlitePath}: it says it belongs to agent "${inspected.agentId}", but ${reason}. The database was not updated. Keep the file. Configure that agent or restore a backup of this profile with a matching registration, then run openclaw doctor --fix again.`,
      );
    }
    return { agentId: inspected.agentId, confirmed: false };
  };
}
