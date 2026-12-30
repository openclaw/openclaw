import { extractSqliteTableSchema } from "../infra/sqlite-schema-sql.js";
import { OPENCLAW_AGENT_SCHEMA_SQL } from "./openclaw-agent-schema.js";

const archiveStateSql = extractSqliteTableSchema(
  OPENCLAW_AGENT_SCHEMA_SQL,
  "trajectory_archive_state",
);
export const AGENT_TRAJECTORY_ARCHIVE_SQL = extractSqliteTableSchema(
  OPENCLAW_AGENT_SCHEMA_SQL,
  "trajectory_archive_runs",
  { endMarker: archiveStateSql },
);

export function withoutAgentTrajectoryArchive(schema: string): string {
  return schema.replace(`${AGENT_TRAJECTORY_ARCHIVE_SQL}\n\n`, "");
}

const postgresObjects =
  /CREATE TABLE "trajectory_archive_(?:runs|state)" \([\s\S]*?\n\);|(?:CREATE (?:UNIQUE )?INDEX "idx_agent_trajectory_archive_|ALTER TABLE "trajectory_archive_)[^;]+;/gu;

export function withoutAgentPostgresTrajectoryArchive(schema: string): string {
  return schema.replace(new RegExp("(?:" + postgresObjects.source + ")\\n\\n", "gu"), "");
}

export function agentTrajectoryArchivePostgresMigration(schema: string): string {
  const objects = schema.match(postgresObjects);
  if (objects?.length !== 6) {
    throw new Error("Trajectory archive schema is missing");
  }
  return objects.join("\n\n");
}
