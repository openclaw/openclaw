import { createSqliteAuditRecordStore } from "./sqlite-audit-record-store.js";
import {
  SYSTEM_AGENT_AUDIT_MAX_ENTRIES,
  SYSTEM_AGENT_AUDIT_SCOPE,
  type SystemAgentAuditEntry,
} from "./system-agent-audit.js";

export function listSystemAgentAuditEntriesForTests(params?: { env?: NodeJS.ProcessEnv }) {
  return createSqliteAuditRecordStore<SystemAgentAuditEntry>({
    scope: SYSTEM_AGENT_AUDIT_SCOPE,
    maxEntries: SYSTEM_AGENT_AUDIT_MAX_ENTRIES,
    ...(params?.env ? { env: params.env } : {}),
  }).entries();
}
