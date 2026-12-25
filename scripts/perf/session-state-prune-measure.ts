import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { enableNodeSqliteKyselyStatementCache } from "../../src/infra/kysely-sync.js";
import { openNodeSqliteDatabase } from "../../src/infra/node-sqlite.js";
import { pruneSessionStateEventsInDatabase as candidate } from "../../src/sessions/session-state-events.kernel.js";
import { OPENCLAW_STATE_SCHEMA_SQL } from "../../src/state/openclaw-state-schema.js";

const { values } = parseArgs({ options: { baseline: { type: "string" } } });
assert(values.baseline, "Pass --baseline with the original session-state-events.kernel.ts");
const baseline: typeof candidate = (await import(pathToFileURL(values.baseline).href))
  .pruneSessionStateEventsInDatabase;
assert(typeof baseline === "function" && baseline !== candidate);
const now = 60 * 24 * 60 * 60_000;

function seed(path: string, rows: number, pairs: number, expired: number, bytes: number) {
  using db = openNodeSqliteDatabase(path);
  db.exec("PRAGMA journal_mode=WAL; BEGIN IMMEDIATE");
  db.exec(OPENCLAW_STATE_SCHEMA_SQL);
  const add = db.prepare(`INSERT INTO session_state_events
    (session_key,agent_id,dedupe_key,kind,actor_type,occurred_at,summary,payload_json)
    VALUES (?, ?, ?, 'turn', 'agent', ?, 'event', ?)`);
  const payload = JSON.stringify("x".repeat(bytes));
  for (let i = 0; i < rows; i++) {
    const pair = i % pairs;
    add.run(
      "session-" + Math.floor(pair / 4),
      "agent-" + (pair % 4),
      "key-" + i,
      i < expired ? i : now - i,
      payload,
    );
  }
  db.exec(`INSERT INTO session_state_heads (session_key,agent_id,last_sequence,updated_at)
     SELECT session_key,agent_id,max(sequence),1 FROM session_state_events GROUP BY session_key,agent_id;
     UPDATE session_state_heads SET pruned_max_sequence=last_sequence WHERE last_sequence%13=0;
     DELETE FROM session_state_heads WHERE last_sequence%37=0;
     COMMIT`);
}

function result(db: DatabaseSync) {
  const hash = createHash("sha256");
  for (const sql of [
    "SELECT sequence FROM session_state_events ORDER BY sequence",
    "SELECT * FROM session_state_heads ORDER BY session_key, agent_id",
  ]) {
    for (const row of db.prepare(sql).iterate()) {
      hash.update(JSON.stringify(row));
    }
  }
  return hash.digest("hex");
}

function stats(samples: number[]) {
  const sorted = samples.toSorted((a, b) => a - b);
  const at = (q: number) => {
    const value = sorted[Math.ceil(q * sorted.length) - 1];
    assert(value !== undefined);
    return Number(value.toFixed(4));
  };
  return { min: at(1 / sorted.length), median: at(0.5), p95: at(0.95), max: at(1) };
}

function openMeasuredDatabase(path: string) {
  const db = openNodeSqliteDatabase(path);
  try {
    enableNodeSqliteKyselyStatementCache(db);
    db.exec("PRAGMA synchronous=NORMAL; PRAGMA cache_size=-8192");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function measure(
  path: string,
  cold: boolean,
  samples: number,
  retained: number,
  coldDigest?: string,
) {
  let expected = coldDigest;
  const metrics = {
    baseline: { wall: Array<number>(), cpu: Array<number>() },
    candidate: { wall: Array<number>(), cpu: Array<number>() },
  };
  using warm = cold ? undefined : openMeasuredDatabase(path);
  for (let i = cold ? 0 : -2; i < samples; i++) {
    const order =
      i % 2 ? (["candidate", "baseline"] as const) : (["baseline", "candidate"] as const);
    for (const side of order) {
      using fresh = cold ? openMeasuredDatabase(path) : undefined;
      const db = fresh ?? warm;
      assert(db);
      db.exec("BEGIN IMMEDIATE");
      const prune = side === "baseline" ? baseline : candidate;
      const start = process.cpuUsage();
      const t = performance.now();
      prune(db, now);
      const elapsed = performance.now() - t;
      const cpu = process.cpuUsage(start);
      if (i >= 0) {
        metrics[side].wall.push(elapsed);
        metrics[side].cpu.push((cpu.system + cpu.user) / 1000);
      }
      if (i === 0) {
        assert.equal(
          db.prepare("SELECT count(*) AS n FROM session_state_events").get()?.n,
          retained,
        );
        const digest = result(db);
        expected ??= digest;
        assert.equal(digest, expected);
      }
      db.exec("ROLLBACK");
    }
  }
  const summarize = (m: typeof metrics.baseline) => ({
    wallMs: stats(m.wall),
    cpuMs: stats(m.cpu),
  });
  console.log(
    JSON.stringify({
      cold,
      samples,
      baseline: summarize(metrics.baseline),
      candidate: summarize(metrics.candidate),
      digest: expected,
      load: loadavg(),
    }),
  );
  assert(expected);
  return expected;
}

console.log(
  JSON.stringify({
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    load: loadavg(),
  }),
);
for (const [rows, pairs, expired, bytes] of [
  [20, 2, 0, 32],
  [50000, 50, 0, 32],
  [50002, 8, 0, 32],
  [52500, 50, 0, 32],
  [52500, 5249, 0, 32],
  [52500, 5249, 2450, 32],
  [55000, 5001, 5000, 768],
  [62000, 12500, 500, 96],
] as const) {
  const dir = mkdtempSync(join(tmpdir(), "prune-measure-"));
  try {
    const path = join(dir, "state.db");
    seed(path, rows, pairs, expired, bytes);
    const retained = Math.min(rows - expired, 50000);
    console.log(JSON.stringify({ rows, pairs, expired, bytes, retained }));
    const digest = measure(path, true, 11, retained);
    measure(path, false, rows > 50000 ? 31 : 101, retained, digest);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
