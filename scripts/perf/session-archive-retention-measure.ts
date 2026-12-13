/**
 * Synthetic archive-retention SELECT page-read measurement (sqlite3 CLI required).
 * Before changing the reader:
 * node --import ./scripts/tsx.mjs scripts/perf/session-archive-retention-measure.ts --capture /tmp/archive-before.json
 * After changing the reader (five interleaved baseline/candidate samples):
 * node --import ./scripts/tsx.mjs scripts/perf/session-archive-retention-measure.ts --baseline /tmp/archive-before.json
 * Each sample replays the captured production SQL on the same synthetic database
 * with a cold SQLite connection and a warm OS cache. Bytes = cache misses * 4096.
 * This excludes worker startup, IPC, other maintenance queries, and file cleanup.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { parseArgs } from "node:util";
import { z } from "zod";
import { readSessionArchivePruningInDatabase } from "../../src/config/sessions/session-history-archive-pruning.worker.ts";
import { ensureSessionTranscriptArchiveSchema } from "../../src/state/openclaw-agent-session-transcript-archive-schema.ts";

type ArchiveReadQuery = { sql: string; parameters: SQLInputValue[] };

const { values } = parseArgs({
  options: {
    capture: { type: "string" },
    baseline: { type: "string" },
  },
});
const root = fs.mkdtempSync(path.join(os.tmpdir(), "archive-retention-measure-"));
try {
  const file = path.join(root, "agent.sqlite");
  const db = new DatabaseSync(file);
  // Reproduce existing pre-incremental-vacuum stores, including blob overflow walks.
  db.exec("PRAGMA auto_vacuum=0; PRAGMA page_size=4096;");
  ensureSessionTranscriptArchiveSchema(db);
  db.exec("BEGIN");
  const insert = db.prepare(`INSERT INTO session_transcript_archives
    (session_id, generation, session_key, reason, encoding, archive_blob,
     archive_sha256, archive_name, created_at, published_at)
    VALUES (?, 'g', ?, 'deleted', 'identity', zeroblob(524288), ?, ?, 995, 1)`);
  for (let i = 0; i < 200; i++) {
    insert.run(`s${i}`, `agent:main:s${i}`, "0".repeat(64), `s${i}.jsonl`);
  }
  db.exec("COMMIT");
  let captured: ArchiveReadQuery | undefined;
  const prepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    const statement = prepare(sql);
    if (/^select .* from "session_transcript_archives" /i.test(sql)) {
      const all = statement.all.bind(statement);
      statement.all = (...parameters: Array<SQLInputValue | Record<string, SQLInputValue>>) => {
        assert(parameters.every((p): p is number => typeof p === "number"));
        captured = { sql, parameters };
        return all(...parameters);
      };
    }
    return statement;
  };
  const selected = readSessionArchivePruningInDatabase(
    { db, agentId: "main", path: file },
    256,
    0,
    990,
  ).archives.length;
  assert(captured, "Production archive selection was not captured");
  db.close();
  if (values.capture) {
    fs.writeFileSync(values.capture, JSON.stringify(captured));
  }
  const querySchema = z.object({ sql: z.string(), parameters: z.array(z.number()) });
  const queries: Record<string, ArchiveReadQuery> = values.baseline
    ? {
        baseline: querySchema.parse(JSON.parse(fs.readFileSync(values.baseline, "utf8"))),
        candidate: captured,
      }
    : { current: captured };
  const samples: Record<string, unknown[]> = {};
  const plans: Record<string, string> = {};
  for (let i = 0; i < 5; i++) {
    for (const [label, query] of Object.entries(queries)) {
      assert(query.parameters.every((p): p is number => typeof p === "number"));
      const bindings = query.parameters.map((p, n) => `.parameter set ?${n + 1} ${p}`).join("\n");
      const run = (commands: string) =>
        execFileSync("sqlite3", ["-readonly", file], {
          input: `${bindings}\n${commands}\n`,
          encoding: "utf8",
        });
      if (i === 0) {
        plans[label] = run(`EXPLAIN QUERY PLAN ${query.sql};`).trim();
      }
      const output = run(`PRAGMA cache_size=-2048;\n.stats on\n.timer on\n${query.sql};`);
      const pages = Number(/Page cache misses:\s+(\d+)/.exec(output)?.[1]);
      const seconds = Number(/Run Time: real ([\d.]+)/.exec(output)?.[1]);
      assert(Number.isFinite(pages) && Number.isFinite(seconds), output);
      (samples[label] ??= []).push({ pages, bytes: pages * 4096, seconds });
    }
  }
  console.log(
    JSON.stringify(
      {
        rows: 200,
        blobBytes: 104857600,
        autoVacuum: 0,
        pageSize: 4096,
        selected,
        node: process.version,
        sqlite: execFileSync("sqlite3", ["--version"], { encoding: "utf8" }).trim(),
        loadavg: os.loadavg(),
        plans,
        samples,
      },
      null,
      2,
    ),
  );
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
