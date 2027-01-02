import { extractSqliteTableSchema } from "../infra/sqlite-schema-sql.js";
import {
  DOCTOR_OWNED_STATE_TABLES,
  FIRST_USE_STATE_INDEXES,
  FIRST_USE_STATE_TABLES,
  LAZY_ADDITIVE_STATE_INDEXES,
  LAZY_ADDITIVE_STATE_TABLES,
} from "./openclaw-state-db-contract.js";
import { withLegacyStateHeadLayout } from "./openclaw-state-db-schema-v26-layout.js";
import { withLegacyStateWriteIndexes } from "./openclaw-state-db-schema-v27-indexes.js";
import { withLegacyLocalWorkspaceManifests } from "./openclaw-state-db-schema-v31-workspace-manifests.js";
import { withLegacyLocalWorkspaceCas } from "./openclaw-state-db-schema-v35-workspace-cas.js";
import { withLegacyTemplateStateSchema } from "./openclaw-state-db-schema-v36-template-names.js";
import { withLegacyWorkerResourceReceipts } from "./openclaw-state-db-schema-v37-resource-receipts.js";
import { withLegacyRepositoryDiskAuthority } from "./openclaw-state-db-schema-v38-repository-disk.js";
import { withLegacyWorkerRetention } from "./openclaw-state-db-schema-v39-worker-retention.js";
import { withLegacyStateV40Additions } from "./openclaw-state-db-schema-v40-lazy-additions.js";
import { withLegacyWorkerProvisionSource } from "./openclaw-state-db-schema-v40-worker-provision-source.js";
import { withLegacyApprovalProfile } from "./openclaw-state-db-schema-v41-approval-profile.js";
import { withLegacyWorkerLossRecovery } from "./openclaw-state-db-schema-v42-worker-loss-recovery.js";
import { withLegacySubagentMaintenanceProtected } from "./openclaw-state-schema-legacy.js";
import { OPENCLAW_STATE_SCHEMA_SQL } from "./openclaw-state-schema.js";

const runtimeSchemaCache = new Map<string, string>();

export function getOpenClawStateRuntimeSchema(
  options: {
    includeVersionLazyAdditiveTables: boolean;
    includeAgentDeletionJournal?: boolean;
  },
  schemaSql = OPENCLAW_STATE_SCHEMA_SQL,
): string {
  const { includeVersionLazyAdditiveTables, includeAgentDeletionJournal = true } = options;
  const isCurrentSchema = schemaSql === OPENCLAW_STATE_SCHEMA_SQL;
  const sourceKey = isCurrentSchema ? "current" : schemaSql;
  const key = `${includeVersionLazyAdditiveTables}:${includeAgentDeletionJournal}:${sourceKey}`;
  const cached = runtimeSchemaCache.get(key);
  if (cached !== undefined) {
    return cached;
  }
  let schema = schemaSql;
  const omittedTables = [
    ...(includeVersionLazyAdditiveTables ? FIRST_USE_STATE_TABLES : LAZY_ADDITIVE_STATE_TABLES),
    ...(includeAgentDeletionJournal ? [] : DOCTOR_OWNED_STATE_TABLES),
  ];
  const omittedIndexes = includeVersionLazyAdditiveTables
    ? FIRST_USE_STATE_INDEXES
    : LAZY_ADDITIVE_STATE_INDEXES;
  for (const tableName of omittedTables) {
    if (!isCurrentSchema && !schema.includes(`CREATE TABLE IF NOT EXISTS ${tableName} (`)) {
      continue;
    }
    schema = schema.replace(
      extractSqliteTableSchema(schema, tableName, {
        errorMessage: `lazy additive state schema block is missing for ${tableName}`,
      }),
      "",
    );
  }
  for (const indexName of omittedIndexes) {
    const plainStart = schema.indexOf(`CREATE INDEX IF NOT EXISTS ${indexName}`);
    const uniqueStart = schema.indexOf(`CREATE UNIQUE INDEX IF NOT EXISTS ${indexName}`);
    const start = plainStart >= 0 ? plainStart : uniqueStart;
    if (start < 0 && !isCurrentSchema) {
      continue;
    }
    const end = start >= 0 ? schema.indexOf(";", start) : -1;
    if (start < 0 || end < 0) {
      throw new Error(`lazy additive state schema index is missing for ${indexName}`);
    }
    schema = `${schema.slice(0, start)}${schema.slice(end + 1)}`;
  }
  runtimeSchemaCache.set(key, schema);
  return schema;
}

export function withLegacyWorkshopActivity(schema: string): string {
  const activityTable = extractSqliteTableSchema(schema, "skill_workshop_activity");
  return schema.replace(`${activityTable}\n\n`, "");
}

export { withLegacySubagentMaintenanceProtected } from "./openclaw-state-schema-legacy.js";

export function withLegacySessionInbox(schema: string): string {
  const inbox = extractSqliteTableSchema(schema, "session_inbox", {
    endMarker: "WHERE state <> 'delivered';",
  });
  return schema.replace(`${inbox}\n\n`, "");
}

export function withLegacyWebPushOpenClawIdGrants(schema: string): string {
  const grants = extractSqliteTableSchema(schema, "web_push_subscription_openclaw_id_grants");
  return schema.replace(`\n${grants}\n`, "");
}

export function withLegacyPluginNotifications(schema: string): string {
  return [
    "plugin_notifications",
    "plugin_notification_dismissals",
    "plugin_notification_mutes",
  ].reduce(
    (current, table) => current.replace(`${extractSqliteTableSchema(current, table)}\n\n`, ""),
    schema,
  );
}

export function getOpenClawStatePredecessorSchema(version: number): string {
  let schema = OPENCLAW_STATE_SCHEMA_SQL;
  for (const [introduced, transform] of [
    [42, withLegacyPluginNotifications],
    [42, withLegacyWebPushOpenClawIdGrants],
    [42, withLegacySubagentMaintenanceProtected],
    [42, withLegacySessionInbox],
    [42, withLegacyWorkshopActivity],
    [42, withLegacyWorkerLossRecovery],
    [41, withLegacyApprovalProfile],
    [40, withLegacyWorkerProvisionSource],
    [40, withLegacyStateV40Additions],
    [39, withLegacyWorkerRetention],
    [38, withLegacyRepositoryDiskAuthority],
    [37, withLegacyWorkerResourceReceipts],
    [36, withLegacyTemplateStateSchema],
    [35, withLegacyLocalWorkspaceCas],
    [31, withLegacyLocalWorkspaceManifests],
    [27, withLegacyStateWriteIndexes],
    [26, withLegacyStateHeadLayout],
  ] as const) {
    if (version < introduced) {
      schema = transform(schema);
    }
  }
  return schema;
}
