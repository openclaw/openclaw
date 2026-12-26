import type { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { withoutAgentPostgresColdTextState } from "./openclaw-agent-cold-text-schema.js";
import { agentEngineSchema } from "./openclaw-agent-db-engine.js";
import { getOpenClawAgentMigrationSchema } from "./openclaw-agent-schema-history.js";
import { assertOpenClawMigrationWitnessPreserved } from "./openclaw-migration-witness.js";
import {
  agentWitness,
  expectVersion,
  migrationFixture,
  seedVersion,
} from "./schema-migration.test-support.js";

function seed(database: DatabaseSync) {
  database.exec(getOpenClawAgentMigrationSchema(49));
  seedVersion(database, 49);
  database.exec(`INSERT INTO session_nodes(session_key,current_session_id,entry_json,entry_valid,updated_at)
      VALUES ('agent:main:test','test','{"sessionId":"test","updatedAt":1}',1,1);
    INSERT INTO session_windows(session_id,session_key,created_at,updated_at)
      VALUES ('test','agent:main:test',1,1);
    INSERT INTO session_transcript_cold_archives(session_id,generation,archive_name,archive_sha256,event_count,raw_bytes,archive_bytes,last_seq,archived_at,storage)
      VALUES ('test','generation','test.jsonl.zst','${"a".repeat(64)}',3,30,20,2,7,'file');
    INSERT INTO cache_entries(scope,key,blob,updated_at) VALUES ('unrelated','bytes',X'00FF01',1);`);
}
const fixture = migrationFixture({
  seed,
  predecessor: 49,
  target: 50,
  scope: ["schema_meta", "session_transcript_cold_archives"],
});
const archives = (database: DatabaseSync) =>
  database.prepare("SELECT * FROM session_transcript_cold_archives").all();

it.each(["commit", "rollback"])(
  "adds unset text state to existing cold archives so their text gets backfilled (%s)",
  async (outcome) => {
    await fixture("cold-text.sqlite", async ({ database, migrate }) => {
      const before = archives(database);
      const witness = agentWitness(database);
      await migrate(outcome);
      expectVersion(database, outcome === "commit" ? 50 : 49);
      expect(assertOpenClawMigrationWitnessPreserved(witness, agentWitness(database))).toEqual({
        warnings: [],
      });
      expect(archives(database)).toEqual(
        outcome === "commit"
          ? before.map((archive) => ({ ...archive, text_indexed_at: null }))
          : before,
      );
    });
  },
);

it("registers an exact consecutive PostgreSQL migration", () => {
  const step = agentEngineSchema.postgresMigrations?.find((migration) => migration.version === 50);
  expect(agentEngineSchema.postgres).toContain('"text_indexed_at" bigint,');
  expect(withoutAgentPostgresColdTextState(agentEngineSchema.postgres)).not.toContain(
    '"text_indexed_at"',
  );
  expect(step?.minReader).toBe(43);
  expect(step?.sql).toContain(
    "ALTER TABLE session_transcript_cold_archives ADD COLUMN text_indexed_at BIGINT;",
  );
});
