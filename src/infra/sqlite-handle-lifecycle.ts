import { getDatabaseProcessRole } from "./database-engine/admission-scope.js";

export const SQLITE_IDLE_HANDLE_TTL_MS = 30 * 60_000;

const SQLITE_CLI_AGENT_IDLE_HANDLE_TTL_MS = 30_000;

export function resolveAgentDatabaseIdleHandleTtlMs(): number {
  return getDatabaseProcessRole() === "cli-oneshot"
    ? SQLITE_CLI_AGENT_IDLE_HANDLE_TTL_MS
    : SQLITE_IDLE_HANDLE_TTL_MS;
}
