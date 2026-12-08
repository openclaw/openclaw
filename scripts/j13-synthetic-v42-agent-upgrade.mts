#!/usr/bin/env node
// Rehearse the j13 agent schema ladder on a newly created synthetic SQLite store only.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { openNodeSqliteDatabase } from "../src/infra/node-sqlite.js";
import { withAgentDatabaseMaintenanceLease } from "../src/state/openclaw-agent-db-maintenance-lease.js";
import { ensureOpenClawAgentSchema } from "../src/state/openclaw-agent-db-schema.js";
import { getOpenClawAgentMigrationSchema } from "../src/state/openclaw-agent-schema-history.js";
import {
  AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION,
  AGENT_SEARCH_CASE_SCHEMA_VERSION,
  OPENCLAW_AGENT_SCHEMA_VERSION,
} from "../src/state/openclaw-schema-versions.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
} from "../src/state/openclaw-state-db.js";

if (process.argv.length !== 2) {
  throw new Error(
    "This rehearsal creates its own synthetic v42 store; it accepts no database path.",
  );
}
assert.equal(OPENCLAW_AGENT_SCHEMA_VERSION, AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION);
const stateDir = mkdtempSync(path.join(tmpdir(), "j13b-synthetic-v42-upgrade-"));
const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
openOpenClawStateDatabase({ env });
await closeOpenClawStateDatabaseAsync();
const pathname = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
mkdirSync(path.dirname(pathname), { recursive: true });
using database = openNodeSqliteDatabase(pathname);
database.exec(getOpenClawAgentMigrationSchema(42));
database.exec(`PRAGMA user_version = 42;
  INSERT INTO schema_meta (meta_key, role, schema_version, agent_id, created_at, updated_at)
    VALUES ('primary', 'agent', 42, 'main', 1, 1);`);
database
  .prepare(
    "INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES (?, ?, ?, ?)",
  )
  .run("agent:main:synthetic-witness", "witness-id", '{"sessionId":"witness-id"}', 1);

function readStep(version: number) {
  const userVersion = (database.prepare("PRAGMA user_version").get() as { user_version: number })
    .user_version;
  const floorColumn = database
    .prepare("SELECT name FROM pragma_table_info('schema_meta') WHERE name = 'min_reader'")
    .get();
  const metadata = database
    .prepare(
      `SELECT schema_version${floorColumn ? ", min_reader" : ""} FROM schema_meta WHERE meta_key = 'primary'`,
    )
    .get() as { schema_version: number; min_reader?: number };
  assert.equal(userVersion, version);
  assert.equal(metadata.schema_version, version);
  const witness = database
    .prepare("SELECT current_session_id FROM session_nodes WHERE session_key = ?")
    .get("agent:main:synthetic-witness") as { current_session_id?: string } | undefined;
  assert.equal(witness?.current_session_id, "witness-id");
  console.log(JSON.stringify({ version, userVersion, schemaMeta: metadata }));
}

console.log(`synthetic database: ${pathname}`);
readStep(42);
for (let version = 43; version <= OPENCLAW_AGENT_SCHEMA_VERSION; version++) {
  await withAgentDatabaseMaintenanceLease({ env }, async () => {
    ensureOpenClawAgentSchema(database, "main", pathname, version);
  });
  readStep(version);
  if (version === AGENT_SEARCH_CASE_SCHEMA_VERSION) {
    assert.equal(
      database
        .prepare(
          "SELECT name FROM sqlite_schema WHERE type='table' AND name='session_recipient_authority'",
        )
        .get(),
      undefined,
    );
  }
}
assert.equal(
  (database.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check,
  "ok",
);
console.log("synthetic v42-to-v48 ladder passed");
