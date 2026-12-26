import { extractSqliteTableSchema } from "../infra/sqlite-schema-sql.js";
import { OPENCLAW_AGENT_SCHEMA_SQL } from "./openclaw-agent-schema.js";

export const TRANSCRIPT_REPORT_RUNS_TABLE = "transcript_report_runs";
export const TRANSCRIPT_REPORT_RUN_COVERAGE_TABLE = "transcript_report_run_coverage";
export const TRANSCRIPT_REPORT_RUN_TABLES = [
  TRANSCRIPT_REPORT_RUNS_TABLE,
  TRANSCRIPT_REPORT_RUN_COVERAGE_TABLE,
] as const;

export const agentTranscriptReportRunsSql = () =>
  extractSqliteTableSchema(OPENCLAW_AGENT_SCHEMA_SQL, TRANSCRIPT_REPORT_RUNS_TABLE, {
    endMarker: "CREATE TABLE IF NOT EXISTS context_engine_turn_outbox (",
    includeEndMarker: false,
    errorMessage: "OpenClaw transcript report run schema markers are missing.",
  });

export function withoutAgentTranscriptReportRuns(schema: string): string {
  return schema.replace(agentTranscriptReportRunsSql(), "");
}
