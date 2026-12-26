import { extractSqliteTableSchema } from "../infra/sqlite-schema-sql.js";
import { OPENCLAW_AGENT_SCHEMA_SQL } from "./openclaw-agent-schema.js";

export { AGENT_COLD_TEXT_SCHEMA_VERSION } from "./openclaw-schema-versions.js";

export const AGENT_COLD_TEXT_SQL = extractSqliteTableSchema(
  OPENCLAW_AGENT_SCHEMA_SQL,
  "session_transcript_cold_text",
);

export function withoutAgentColdText(schema: string): string {
  return schema.replace(`${AGENT_COLD_TEXT_SQL}\n\n`, "");
}

const postgresObjects =
  /CREATE TABLE "session_transcript_cold_text" \([\s\S]*?\n\);|ALTER TABLE "session_transcript_cold_text" [^\n]+/gu;

export function withoutAgentPostgresColdText(schema: string): string {
  return schema.replace(new RegExp("(?:" + postgresObjects.source + ")\\n\\n", "gu"), "");
}

export function agentColdTextPostgresMigration(schema: string): string {
  const objects = schema.match(postgresObjects);
  if (objects?.length !== 2) {
    throw new Error("Cold transcript text schema is missing");
  }
  return objects.join("\n\n");
}
