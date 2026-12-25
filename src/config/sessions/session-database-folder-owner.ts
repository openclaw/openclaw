import { listAgentIds } from "../../agents/agent-scope-config.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { LEGACY_IMPLICIT_AGENT_ID } from "../../routing/session-key.js";
import { agentEngineInput } from "../../state/openclaw-agent-db-engine.js";
import { inspectOpenClawAgentDatabaseOwner } from "../../state/openclaw-agent-db-owner-read.js";
import { isReservedSystemAgentId } from "../../system-agent/agent-id.js";
import type { OpenClawConfig } from "../types.openclaw.js";

const log = createSubsystemLogger("sessions");

// A folder that no configured agent uses is only a hint about the owner of its database.
// Returns undefined when the database and the registry do not agree on another owner.
export function resolveDatabaseFolderOwner(
  cfg: OpenClawConfig,
  agentId: string,
  sqlitePath: string,
  ownerForPath: (pathname: string) => string | undefined,
): string | undefined {
  if (
    agentEngineInput() ||
    agentId === LEGACY_IMPLICIT_AGENT_ID ||
    isReservedSystemAgentId(agentId) ||
    listAgentIds(cfg).includes(agentId)
  ) {
    return agentId;
  }
  const inspected = inspectOpenClawAgentDatabaseOwner(sqlitePath);
  if (inspected.status !== "owned" || inspected.agentId === agentId) {
    return agentId;
  }
  try {
    if (ownerForPath(sqlitePath) === inspected.agentId) {
      return inspected.agentId;
    }
  } catch (error) {
    log.warn(`Skipped ${sqlitePath}: ${String(error)}. The database was not updated.`);
    return undefined;
  }
  log.warn(
    `Skipped ${sqlitePath}: it says it belongs to agent "${inspected.agentId}", but the database registry does not confirm that. The database was not updated.`,
  );
  return undefined;
}
