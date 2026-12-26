import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadavg } from "node:os";
import { selectReadableSessionEntryRows } from "../../src/config/sessions/session-accessor.sqlite-entry-query.js";
import { installDatabaseProcessRole } from "../../src/infra/database-engine/admission-scope.js";
import { sqliteStringSet } from "../../src/infra/kysely-sync.js";
import { openNodeSqliteDatabase } from "../../src/infra/node-sqlite.js";
import { PostgresSyncConnection } from "../../src/infra/postgres-sync/connection.js";

function snapshotProbes(plan) {
  const own = plan["Relation Name"] === "session_entry_snapshots" ? plan["Actual Loops"] : 0;
  return own + (plan.Plans ?? []).reduce((count, child) => count + snapshotProbes(child), 0);
}

const url = process.env.OPENCLAW_BENCH_POSTGRES_URL;
assert(url, "Set OPENCLAW_BENCH_POSTGRES_URL to a disposable PostgreSQL 17 database");
installDatabaseProcessRole("cli-oneshot");
const anchor = openNodeSqliteDatabase(":memory:");
const schema = "bench_session_snapshots";
const db = new PostgresSyncConnection(url, schema, anchor, schema);
try {
  db.exec("BEGIN");
  db.exec("CREATE SCHEMA bench_session_snapshots");
  db.exec(
    readFileSync(
      new URL("../../src/state/postgres-schema.generated/agent.postgres.sql", import.meta.url),
      "utf8",
    ),
  );
  db.exec(`
    INSERT INTO session_nodes(session_key, current_session_id, updated_at, entry_json, entry_valid, archived_at, label)
    SELECT 'agent:main:fixture:' || i, 'session-' || i, 1700000000000+i,
      json_build_object('sessionId', 'session-' || i, 'updatedAt', 1700000000000+i,
        'label', 'chat ' || i, 'status', 'done', 'inputTokens', i, 'outputTokens', i+600,
        'data', (SELECT string_agg(md5((i*1000+k)::text), '') FROM generate_series(1,100) k))::text,
      1, CASE WHEN i%4=0 THEN 1700000000000+i END, 'chat ' || i
    FROM generate_series(1,900) i;
    INSERT INTO session_entry_snapshots(session_key, field, value_json)
    SELECT 'agent:main:fixture:' || i, field,
      json_build_object('id',i,'prompt', (SELECT string_agg(md5((i*1000+k)::text), '')
        FROM generate_series(1,words) k), 'skills', json_build_array())::text
    FROM generate_series(1,900) i CROSS JOIN (VALUES
      ('skillsSnapshot',512,5),('systemPromptReport',256,3),('sessionDiffBaseline',64,2)
    ) f(field,words,skip) WHERE i%skip<>0;
    ANALYZE session_nodes;
    ANALYZE session_entry_snapshots;`);

  const keys = Array.from({ length: 900 }, (_, i) => "agent:main:fixture:" + (i + 1));
  console.log({ load: loadavg(), server: db.query("SHOW server_version").rows[0] });
  for (const count of [8, 128, 900]) {
    const queries = ["exact", "batch"].map((mode) =>
      selectReadableSessionEntryRows({ db }, "full", mode)
        .where("session_nodes.session_key", "in", sqliteStringSet(keys.slice(0, count)))
        .orderBy("session_nodes.session_key", "asc")
        .compile(),
    );
    const [before, after] = queries.map(({ sql, parameters }) => db.query(sql, parameters).rows);
    assert.equal(before.length, count);
    assert.deepEqual(after, before);
    for (const serialize of [false, true]) {
      const samples = [[], []];
      for (let i = 0; i <= 101; i++) {
        for (const [side, { sql, parameters }] of queries.entries()) {
          const options = serialize ? ", SERIALIZE TEXT" : "";
          const { rows } = db.query(
            `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON${options}) ${sql}`,
            parameters,
          );
          const [result] = JSON.parse(rows[0]["QUERY PLAN"]);
          if (i === 0) {
            console.log({
              count,
              serialize,
              side,
              hits: result.Plan["Shared Hit Blocks"],
              probes: snapshotProbes(result.Plan),
            });
          } else {
            samples[side].push(result["Execution Time"]);
          }
        }
      }
      for (const [side, times] of samples.entries()) {
        times.sort((a, b) => a - b);
        console.log({
          count,
          serialize,
          side,
          min: times[0],
          median: times[50],
          p95: times[95],
          max: times[100],
        });
      }
    }
  }
} finally {
  if (db.isTransaction) {
    db.exec("ROLLBACK");
  }
  db.close();
  anchor.close();
}
