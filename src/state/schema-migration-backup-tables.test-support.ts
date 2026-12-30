import { expect, onTestFinished } from "vitest";
import {
  AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION,
  AGENT_CONTINUATION_LINEAGE_TABLES,
} from "./openclaw-agent-continuation-lineage-schema.js";
import { SCHEMA_MIGRATION_BACKUP_TABLES } from "./schema-migration-backup-tables.js";

export const AGENT_CONTINUATION_BACKUP_TABLES = [
  "session_nodes",
  ...AGENT_CONTINUATION_LINEAGE_TABLES,
] as const;

export function declareAgentContinuationBackupTablesForTest(): void {
  const agent: Partial<Record<number, readonly string[]>> = SCHEMA_MIGRATION_BACKUP_TABLES.agent;
  expect(agent[AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION]).toBeUndefined();
  agent[AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION] = AGENT_CONTINUATION_BACKUP_TABLES;
  onTestFinished(() => {
    delete agent[AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION];
  });
}
