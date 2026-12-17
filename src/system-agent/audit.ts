import { randomUUID } from "node:crypto";
import { createSqliteAuditRecordWriter } from "../infra/sqlite-audit-record-store.async.js";
import { redactSecrets } from "../logging/redact.js";

export type SystemAgentAuditEntry = {
  timestamp: string;
  operation: string;
  summary: string;
  configPath?: string;
  configHashBefore?: string | null;
  configHashAfter?: string | null;
  details?: Record<string, unknown>;
};

export const SYSTEM_AGENT_AUDIT_SCOPE = "system-agent-audit";
export const SYSTEM_AGENT_AUDIT_MAX_ENTRIES = 50_000;
export const SYSTEM_AGENT_AUDIT_STORE_LABEL =
  "SQLite diagnostic_events/system-agent-audit state (latest 50000 rows)";

export async function appendSystemAgentAuditEntry(
  entry: Omit<SystemAgentAuditEntry, "timestamp">,
  opts: { env?: NodeJS.ProcessEnv } = {},
): Promise<string> {
  const record = redactSecrets({
    timestamp: new Date().toISOString(),
    ...entry,
  } satisfies SystemAgentAuditEntry);
  await createSqliteAuditRecordWriter<SystemAgentAuditEntry>({
    scope: SYSTEM_AGENT_AUDIT_SCOPE,
    maxEntries: SYSTEM_AGENT_AUDIT_MAX_ENTRIES,
    env: opts.env,
  }).register(`${record.timestamp}:${randomUUID()}`, record, Date.parse(record.timestamp));
  return SYSTEM_AGENT_AUDIT_STORE_LABEL;
}
