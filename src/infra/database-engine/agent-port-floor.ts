// Reader floor of an agent store through a port. The agent port descriptor references these two
// functions; `check:schema-reader-floor` guards this file and checks that reference.
import type { DatabaseSync } from "node:sqlite";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "../../state/openclaw-agent-db-contract.js";
import { readExistingAgentSchemaMeta } from "../../state/openclaw-agent-db-schema-helpers.js";
import { agentReaderFloor } from "../../state/openclaw-schema-versions.js";
import { ensureColumn } from "../../state/openclaw-state-db-schema-helpers.js";
import type { PortEndpoint } from "./port-types.js";
import { pgSearchName } from "./postgres-search-schema.js";

/** The floor a port destination records: the source's recorded floor under the shared policy. */
export async function readAgentPortMinReader(source: PortEndpoint): Promise<number> {
  const recorded =
    source.engine === "sqlite"
      ? readExistingAgentSchemaMeta(source.db)?.minReader
      : (
          await source.db.query<{ metadata: { min_reader?: number | null } }>(
            `SELECT to_jsonb(meta) AS metadata
             FROM ${pgSearchName(source.namespace)}.openclaw_schema_meta AS meta WHERE store = 'agent'`,
          )
        ).rows[0]?.metadata.min_reader;
  return agentReaderFloor(
    { version: OPENCLAW_AGENT_SCHEMA_VERSION, minReader: recorded ?? undefined },
    OPENCLAW_AGENT_SCHEMA_VERSION,
  );
}

/** Records a lower reader floor on a SQLite port destination after its rows are copied. */
export function writeAgentSqliteMinReader(db: DatabaseSync, minReader: number): void {
  ensureColumn(db, "schema_meta", "min_reader INTEGER");
  // sqlite-allow-raw: the floor column is outside the copied descriptor columns.
  db.prepare("UPDATE schema_meta SET min_reader = ? WHERE meta_key = 'primary'").run(minReader);
}
