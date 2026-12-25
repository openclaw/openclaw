import { isRegularFileWithoutFollowingSymlinks } from "../../infra/session-sqlite-migration-manifest.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { LEGACY_IMPLICIT_AGENT_ID } from "../../routing/session-key.js";
import { agentEngineInput } from "../../state/openclaw-agent-db-engine.js";
import { inspectOpenClawAgentDatabaseOwner } from "../../state/openclaw-agent-db-owner-read.js";
import { isReservedSystemAgentId } from "../../system-agent/agent-id.js";
import type { OpenClawConfig } from "../types.openclaw.js";
import { listConfiguredSessionStoreAgentIds } from "./targets.js";

const log = createSubsystemLogger("sessions");

export type DatabaseFolderOwner = {
  /** Owner named by the database itself, or the folder name when that is not in question. */
  agentId: string;
  /** False when the database names an agent that is not configured. */
  confirmed: boolean;
};

// A folder that no configured agent uses is only a hint about the owner of its database.
export function createDatabaseFolderOwnerResolver(cfg: OpenClawConfig) {
  const configured = new Set(listConfiguredSessionStoreAgentIds(cfg));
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
    if (configured.has(inspected.agentId) || inspected.agentId === LEGACY_IMPLICIT_AGENT_ID) {
      return { agentId: inspected.agentId, confirmed: true };
    }
    if (!warned.has(sqlitePath)) {
      warned.add(sqlitePath);
      log.warn(
        `Skipped ${sqlitePath}: it says it belongs to agent "${inspected.agentId}", which is not configured. The database was not updated. Keep the file. Configure that agent, then run openclaw doctor --fix again.`,
      );
    }
    return { agentId: inspected.agentId, confirmed: false };
  };
}
