import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { trackSqliteStatementExecutions } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { enableNodeSqliteKyselyStatementCache } from "../../infra/kysely-sync.js";
import { openNodeSqliteDatabase } from "../../infra/node-sqlite.js";
import type * as SqliteDatabaseAdmission from "../../infra/sqlite-database-admission.js";
import type { AdmissionOperations } from "../../infra/sqlite-database-admission.worker.test-support.js";
import { withSqlitePostCommitPublications } from "../../infra/sqlite-post-commit.js";
import { admitSqliteSchema } from "../../infra/sqlite-schema-facts.js";
import { runSqliteImmediateTransactionSync } from "../../infra/sqlite-transaction.js";
import { SqliteWorkerBroker } from "../../infra/sqlite-worker-broker.js";
import { persistAgentSchemaMetadata } from "../../state/openclaw-agent-db-metadata-write.js";
import { OPENCLAW_AGENT_SCHEMA_SQL } from "../../state/openclaw-agent-schema.js";
import { ensureTranscriptV2Schema } from "../../state/openclaw-agent-transcript-v2-schema.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "../../state/openclaw-schema-versions.js";
import {
  drainTranscriptIndexStatus,
  resumeTranscriptIndexScan,
  type TranscriptIndexScan,
} from "./session-transcript-index-maintenance.js";
import { scanTranscriptIndexPages } from "./session-transcript-index-scan.worker.js";
import { maintainSessionTranscriptIndexStatus } from "./session-transcript-index-status.worker.js";
import { sessionTranscriptIndexNeedsReconcile } from "./session-transcript-index.js";
import {
  bindSqliteWorkerBackend,
  type TranscriptProjectionPublicationOperations,
} from "./session-transcript-projection-publication.worker.js";

const siblingRevision = vi.hoisted(() => ({ unknown: false }));
vi.mock("../../infra/sqlite-database-admission.js", async (importOriginal) => {
  const actual = await importOriginal<typeof SqliteDatabaseAdmission>();
  return {
    ...actual,
    readSqliteDatabaseSiblingWriteRevision: (db: DatabaseSync) =>
      siblingRevision.unknown ? undefined : actual.readSqliteDatabaseSiblingWriteRevision(db),
  };
});

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const db of databases.splice(0).toReversed()) {
    db.close();
  }
});

function createDatabase(filename = ":memory:") {
  const db = openNodeSqliteDatabase(filename);
  databases.push(db);
  db.exec(OPENCLAW_AGENT_SCHEMA_SQL);
  db.exec("PRAGMA foreign_keys = ON");
  enableNodeSqliteKyselyStatementCache(db);
  admitSqliteSchema(db);
  return db;
}

function pairedDatabases(label: string) {
  const filename = path.join(tempDirs.make(label), "agent.sqlite");
  const db = createDatabase(filename);
  const other = openNodeSqliteDatabase(filename);
  databases.push(other);
  return { filename, db, other };
}

function seedCleanSession(db: DatabaseSync, sessionId: string) {
  const key = `agent:main:${sessionId}`;
  db.prepare(`INSERT INTO session_nodes
    (session_key, current_session_id, entry_json, updated_at) VALUES (?, ?, '{}', 1)`).run(
    key,
    sessionId,
  );
  db.prepare(`INSERT INTO session_windows
    (session_id, session_key, created_at, updated_at) VALUES (?, ?, 1, 1)`).run(sessionId, key);
  db.prepare(`INSERT INTO transcript_events
    (session_id, seq, event_json, created_at) VALUES (?, 0, '{}', 1)`).run(sessionId);
  db.prepare(`INSERT INTO session_transcript_active_events
    (session_id, active_position, event_seq, context_eligible) VALUES (?, 0, 0, 1)`).run(sessionId);
  db.prepare(`INSERT INTO session_transcript_index_state
    (session_id, indexed_seq, active_event_count, updated_at) VALUES (?, 0, 1, 1)`).run(sessionId);
}

function expectStatus(
  actual: ReturnType<typeof withoutTraversal>,
  sessionIds: string[] = [],
  hasMore = false,
  traversalComplete = !hasMore,
) {
  expect(actual).toEqual({ sessionIds, hasMore, traversalComplete });
}

function maintain(db: DatabaseSync) {
  return withoutTraversal(transaction(db, () => maintainSessionTranscriptIndexStatus(db)));
}

function withoutTraversal(result: ReturnType<typeof maintainSessionTranscriptIndexStatus>) {
  const { traversal: _traversal, ...status } = result;
  return status;
}

function transaction<T>(db: DatabaseSync, run: () => T): T {
  return withSqlitePostCommitPublications(db, () => runSqliteImmediateTransactionSync(db, run));
}

function seedSessions(db: DatabaseSync, prefix: string, count = 300) {
  transaction(db, () => {
    db.prepare(`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ?),
      ids(id) AS (SELECT ? || printf('%03d', i) FROM n)
      INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at)
        SELECT 'agent:main:' || id, id, '{}', 1 FROM ids`).run(count, prefix);
    db.exec(`INSERT INTO session_windows (session_id, session_key, created_at, updated_at)
        SELECT current_session_id, session_key, 1, 1 FROM session_nodes;
      INSERT INTO transcript_events (session_id, seq, event_json, created_at)
        SELECT session_id, 0, '{}', 1 FROM session_windows;
      INSERT INTO session_transcript_active_events
        (session_id, active_position, event_seq, context_eligible)
        SELECT session_id, 0, 0, 1 FROM session_windows;
      INSERT INTO session_transcript_index_state
        (session_id, indexed_seq, active_event_count, updated_at)
        SELECT session_id, 0, 1, 1 FROM session_windows;`);
  });
}

function settle(db: DatabaseSync, limit = 30) {
  for (let pass = 0; pass < limit; pass++) {
    const result = maintain(db);
    if (!result.hasMore) {
      return result;
    }
  }
  throw new Error("Bounded projection maintenance did not finish");
}

it.each(["preflight", "listPendingSessions", "sweep"] as const)(
  "%s leaves the writer lock free during both host grants and reads subsequent writes",
  (type) => {
    const { filename, db, other } = pairedDatabases("index-admission-");
    other.exec("PRAGMA busy_timeout = 0");
    const writable: boolean[] = [];
    const backend = bindSqliteWorkerBackend(undefined, {
      database: db,
      databasePath: filename,
      admit(stage) {
        try {
          other.exec("BEGIN IMMEDIATE");
          writable.push(true);
          if (stage === "commit") {
            seedCleanSession(other, "arrived-during-admission");
            other.exec("UPDATE session_transcript_index_state SET needs_rebuild = 1");
          }
          other.exec("COMMIT");
        } catch {
          writable.push(false);
          if (other.isTransaction) {
            other.exec("ROLLBACK");
          }
        }
      },
    });
    const result = backend.execute({ type, input: undefined });
    expect(writable).toEqual([true, true]);
    expect(result).toMatchObject(
      type === "preflight" ? { hasPending: true } : { sessionIds: ["arrived-during-admission"] },
    );
    backend.assertSettled();
  },
);

it("settles search on newly confirmed work and rechecks a pending row cleared by a peer", async () => {
  const { filename, db, other } = pairedDatabases("index-readiness-");
  seedSessions(db, "s-");
  db.exec(
    "UPDATE session_transcript_index_state SET needs_rebuild = 1 WHERE session_id IN ('s-000', 's-299')",
  );
  const backend = bindSqliteWorkerBackend(undefined, {
    database: db,
    databasePath: filename,
    admit() {},
  });
  const preflight = vi.fn(async () => {
    const status = backend.execute({ type: "preflight", input: undefined });
    if (!status || typeof status !== "object" || !("hasPending" in status)) {
      throw new Error("Expected a preflight receipt");
    }
    return status;
  });

  expect(await drainTranscriptIndexStatus(preflight)).toMatchObject({ hasPending: true });
  expect(preflight).toHaveBeenCalledTimes(1);
  expectStatus(settle(db), ["s-000", "s-299"]);

  other.exec("UPDATE session_transcript_index_state SET needs_rebuild = 0");
  expect(await drainTranscriptIndexStatus(preflight)).toMatchObject({
    hasPending: false,
    hasMore: false,
  });
  backend.assertSettled();
});

it("yields contended maintenance without a transaction and reacquires admission on retry", () => {
  const { filename, db, other } = pairedDatabases("index-contention-");
  const admit = vi.fn();
  const backend = bindSqliteWorkerBackend(undefined, {
    database: db,
    databasePath: filename,
    admit,
  });
  other.exec("BEGIN IMMEDIATE");
  try {
    expect(backend.execute({ type: "preflight", input: undefined })).toEqual({
      hasPending: false,
      hasMore: true,
      traversalComplete: false,
    });
    backend.assertSettled();
  } finally {
    other.exec("ROLLBACK");
  }
  expect(admit.mock.calls).toEqual([["transaction"], ["commit"]]);
  expect(backend.execute({ type: "preflight", input: undefined })).toMatchObject({
    hasPending: false,
    hasMore: false,
    traversalComplete: true,
  });
  expect(admit.mock.calls).toEqual([["transaction"], ["commit"], ["transaction"], ["commit"]]);
});

it("does not reconcile an empty transcript because of orphaned or another session's projection", () => {
  const db = createDatabase();
  seedCleanSession(db, "empty");
  seedCleanSession(db, "other");
  db.exec(`DELETE FROM transcript_events WHERE session_id = 'empty';
    UPDATE session_transcript_index_state SET needs_rebuild = 1 WHERE session_id = 'empty';
    UPDATE session_transcript_active_events SET context_eligible = NULL WHERE session_id = 'other';`);
  expect(sessionTranscriptIndexNeedsReconcile(db, "empty")).toBe(false);
  expect(sessionTranscriptIndexNeedsReconcile(db, "missing")).toBe(false);
  expect(sessionTranscriptIndexNeedsReconcile(db, "other")).toBe(true);
});

it("queues invalid projection positions while leaving healthy, empty, and cold sessions alone", () => {
  const db = createDatabase();
  for (const sessionId of ["gap", "overflow", "healthy", "empty", "cold"]) {
    seedCleanSession(db, sessionId);
  }
  db.exec(`INSERT INTO transcript_events (session_id, seq, event_json, created_at)
      VALUES ('gap', 1, '{}', 1), ('gap', 2, '{}', 1);
    INSERT INTO session_transcript_active_events
      (session_id, active_position, event_seq, context_eligible)
      VALUES ('gap', 1, 1, 1), ('gap', 2, 2, 1);
    UPDATE session_transcript_index_state SET indexed_seq = 2, active_event_count = 3
      WHERE session_id = 'gap';`);
  expectStatus(settle(db));
  db.exec(`UPDATE session_transcript_index_state SET active_event_count = 0 WHERE session_id = 'overflow';
    DELETE FROM session_transcript_active_events WHERE session_id = 'gap' AND active_position = 1;
    DELETE FROM session_transcript_active_events WHERE session_id = 'cold';
    DELETE FROM transcript_events WHERE session_id = 'empty';`);
  db.prepare(`INSERT INTO session_transcript_cold_archives
    (session_id, generation, archive_name, archive_sha256, event_count, raw_bytes,
     archive_bytes, last_seq, archived_at, storage)
    VALUES ('cold', 'g', 'cold.zst', ?, 1, 0, 0, 0, 0, 'file')`).run("0".repeat(64));

  expect(sessionTranscriptIndexNeedsReconcile(db, "gap")).toBe(false);
  expect(maintain(db).sessionIds).toEqual(["gap", "overflow"]);
});

it("classifies only locally changed sessions after settling a large account", () => {
  const db = createDatabase();
  seedSessions(db, "s-", 16_384);
  const reads = trackSqliteStatementExecutions(db, ["page", "classify"], (sql) => {
    if (sql.includes('as "candidates"')) {
      return "page";
    }
    return sql.includes('as "needs_reconcile"') ? "classify" : null;
  });
  try {
    expectStatus(settle(db, 130));
    expect(reads.rowCounts.page).toBe(16_384);
    const update = db.prepare(`UPDATE session_windows SET updated_at = updated_at + 1
      WHERE session_id IN (SELECT session_id FROM session_windows ORDER BY session_id LIMIT ?)`);
    for (const [dirty, batches] of [
      [127, 1],
      [128, 1],
      [129, 2],
      [1024, 8],
    ] as const) {
      const pages = reads.counts.page;
      const calls = reads.counts.classify;
      const visited = reads.rowCounts.classify;
      update.run(dirty);
      expectStatus(settle(db, 130));
      expect(reads.counts.page - pages).toBe(0);
      expect(reads.counts.classify - calls).toBe(batches);
      expect(reads.rowCounts.classify - visited).toBe(dirty);
    }
  } finally {
    reads.restore();
  }
});

it("bounds admission and detects writes behind its cursor without starving later sessions", () => {
  const db = createDatabase();
  seedSessions(db, "z-");
  expectStatus(maintain(db), [], true);
  transaction(db, () => {
    seedCleanSession(db, "a-behind-cursor");
    db.prepare(
      "UPDATE session_transcript_index_state SET needs_rebuild = 1 WHERE session_id = ?",
    ).run("a-behind-cursor");
  });
  expect(maintain(db).sessionIds).toEqual(["a-behind-cursor"]);
  db.exec("UPDATE session_transcript_index_state SET needs_rebuild = 0");
  expectStatus(settle(db));
  expectStatus(maintain(db));
  db.exec(
    "UPDATE session_transcript_index_state SET needs_rebuild = 1 WHERE session_id LIKE 'z-%'",
  );
  expect(maintain(db)).toMatchObject({ hasMore: true, traversalComplete: false });
  const requeuePrefix = db.prepare(`UPDATE session_transcript_index_state SET needs_rebuild = 1
    WHERE session_id >= 'z-000' AND session_id < 'z-128'`);
  requeuePrefix.run();
  expect(maintain(db).sessionIds).toContain("z-255");
  requeuePrefix.run();
  const tail = maintain(db);
  expect(tail).toMatchObject({ hasMore: true, traversalComplete: true });
  expect(tail.sessionIds).toContain("z-299");
  const pending = settle(db);
  expect(pending).toMatchObject({ hasMore: false, traversalComplete: true });
  expect(pending.sessionIds).toHaveLength(300);
  const backend = bindSqliteWorkerBackend(undefined, {
    database: db,
    databasePath: ":memory:",
    admit() {},
  });
  const reads = trackSqliteStatementExecutions(db, ["pending"], (sql) =>
    sql.includes('"openclaw_transcript_index_pending"') ? "pending" : null,
  );
  try {
    const readiness = backend.execute({ type: "preflight", input: undefined });
    expect(reads.rowCounts.pending).toBeLessThanOrEqual(1);
    expect(readiness).toMatchObject({ hasPending: true, hasMore: false, traversalComplete: true });
    expect(readiness).not.toHaveProperty("sessionIds");
    expect(backend.execute({ type: "listPendingSessions", input: undefined })).toMatchObject({
      sessionIds: pending.sessionIds,
    });
  } finally {
    reads.restore();
  }
});

it("rolls back the pending cursor with a savepoint and wraps to changes behind it", () => {
  const db = createDatabase();
  seedSessions(db, "s-", 129);
  expectStatus(settle(db));
  db.exec(`UPDATE session_transcript_index_state SET needs_rebuild = session_id = 's-128'`);
  transaction(db, () => {
    expect(() =>
      transaction(db, () => {
        expectStatus(withoutTraversal(maintainSessionTranscriptIndexStatus(db)), [], true);
        throw new Error("cancel batch");
      }),
    ).toThrow("cancel batch");
    expectStatus(withoutTraversal(maintainSessionTranscriptIndexStatus(db)), [], true);
  });
  db.exec(`UPDATE session_transcript_index_state SET needs_rebuild = 1 WHERE session_id = 's-000';
    DELETE FROM session_nodes WHERE session_key = 'agent:main:s-128';`);
  expectStatus(maintain(db), [], true, true);
  expectStatus(maintain(db), ["s-000"]);
});

it.each(["sibling", "schema", "restart", "missing revision"] as const)(
  "resumes global discovery after a %s invalidates the pending cursor",
  (cause) => {
    const { db, other } = pairedDatabases("index-invalidate-");
    seedSessions(db, "s-");
    expectStatus(settle(db));
    db.exec("UPDATE session_transcript_index_state SET needs_rebuild = (session_id = 's-299')");
    expectStatus(maintain(db), [], true);
    let writer = db;
    if (cause === "restart") {
      db.close();
      databases.splice(databases.indexOf(db), 1);
      writer = other;
      admitSqliteSchema(writer);
    } else if (cause === "schema") {
      db.exec("ALTER TABLE transcript_events ADD COLUMN repaired_note TEXT");
      admitSqliteSchema(db);
    } else if (cause === "sibling") {
      other.exec(
        "UPDATE session_transcript_index_state SET needs_rebuild = 1 WHERE session_id = 's-000'",
      );
    }
    siblingRevision.unknown = cause === "missing revision";
    try {
      const first = transaction(writer, () => maintainSessionTranscriptIndexStatus(writer));
      expect(first.traversal?.position).toBeDefined();
      expectStatus(withoutTraversal(first), cause === "sibling" ? ["s-000"] : [], true);
    } finally {
      siblingRevision.unknown = false;
    }
    expectStatus(settle(writer), cause === "sibling" ? ["s-000", "s-299"] : ["s-299"]);
  },
);

it("pages unique session keys without a recursive lookup per row", () => {
  const db = createDatabase();
  seedSessions(db, "page-", 129);
  db.exec(
    "UPDATE session_transcript_index_state SET needs_rebuild = 1 WHERE session_id = 'page-128'",
  );
  const queries = new Set<string>();
  const reads = trackSqliteStatementExecutions(db, ["page"], (sql) => {
    if (!sql.includes('as "candidates"')) {
      return null;
    }
    queries.add(sql);
    return "page";
  });
  try {
    expectStatus(maintain(db), [], true);
    expectStatus(maintain(db), ["page-128"]);
    expect(reads.rowCounts.page).toBe(129);
  } finally {
    reads.restore();
  }
  expect(queries.size).toBe(2);
  for (const query of queries) {
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${query}`).all();
    // Only active events and FTS rows can have multiple rows per session.
    expect(plan.filter((step) => step.detail === "RECURSIVE STEP").length).toBeLessThanOrEqual(2);
  }
});

it("reads the pending list only when the caller can use it", async () => {
  const db = createDatabase();
  seedSessions(db, "pending-");
  db.exec("UPDATE session_transcript_index_state SET needs_rebuild = 1");
  const pages: number[] = [];
  let previous: ReturnType<typeof maintainSessionTranscriptIndexStatus>["traversal"];
  const result = await drainTranscriptIndexStatus(async () => {
    const status = transaction(db, () =>
      maintainSessionTranscriptIndexStatus(db, false, { previous }),
    );
    previous = status.traversal;
    pages.push(status.sessionIds.length);
    return status;
  });
  expect(pages.length).toBeGreaterThan(1);
  expect(pages.slice(0, -1).every((size) => size === 0)).toBe(true);
  expect(result.sessionIds).toEqual(
    Array.from({ length: 300 }, (_, index) => `pending-${String(index).padStart(3, "0")}`),
  );
});

it("classifies a pending batch with bounded SQL and preserves later projection changes", () => {
  const db = createDatabase();
  settle(db);
  const sessionIds = Array.from(
    { length: 96 },
    (_, index) => `session-${String(index).padStart(3, "0")}`,
  );
  transaction(db, () => {
    for (const sessionId of sessionIds) {
      seedCleanSession(db, sessionId);
    }
    db.exec("UPDATE session_transcript_index_state SET needs_rebuild = 1");
  });
  const statements = trackSqliteStatementExecutions(db, ["all", "status"], (sql) =>
    /^update "temp"\."openclaw_transcript_index_status"\s+set\b/iu.test(sql) ? "status" : "all",
  );
  try {
    expectStatus(maintain(db), sessionIds);
    expect(statements.counts.status).toBe(0);
    expect(statements.counts.all + statements.counts.status).toBeLessThanOrEqual(16);
  } finally {
    statements.restore();
  }
  transaction(db, () => {
    db.exec(`UPDATE session_transcript_index_state SET needs_rebuild = 0
      WHERE session_id <> 'session-095';
      INSERT INTO transcript_events (session_id, seq, event_json, created_at)
        VALUES ('session-000', 1, '{}', 2);
      UPDATE session_transcript_active_events SET context_eligible = NULL
        WHERE session_id = 'session-001';`);
  });
  expectStatus(maintain(db), ["session-000", "session-001", "session-095"]);
});

it("rolls back admission and pending facts with raw writes, including nested savepoints", () => {
  const db = createDatabase();
  seedCleanSession(db, "seed");
  expect(() =>
    transaction(db, () => {
      maintainSessionTranscriptIndexStatus(db);
      throw new Error("cancel admission");
    }),
  ).toThrow("cancel admission");
  expectStatus(settle(db));
  transaction(db, () => {
    expect(() =>
      transaction(db, () => {
        db.exec(`INSERT INTO transcript_events
        (session_id, seq, event_json, created_at) VALUES ('seed', 1, '{}', 2)`);
        expect(maintainSessionTranscriptIndexStatus(db).sessionIds).toEqual(["seed"]);
        throw new Error("cancel append");
      }),
    ).toThrow("cancel append");
    const restored = maintainSessionTranscriptIndexStatus(db);
    expect(restored.traversal?.completedTraversals).toBe(1);
    expectStatus(withoutTraversal(restored));
  });
  db.exec(`INSERT INTO transcript_events
    (session_id, seq, event_json, created_at) VALUES ('seed', 1, '{}', 2)`);
  expect(maintain(db).sessionIds).toEqual(["seed"]);
  db.exec(`INSERT OR REPLACE INTO transcript_events
    (session_id, seq, event_json, created_at) VALUES ('seed', 1, '{}', 3)`);
  expect(maintain(db).sessionIds).toEqual(["seed"]);
  db.exec("UPDATE session_transcript_index_state SET indexed_seq = 1");
  expectStatus(maintain(db));
});

it("refreshes worker append, classification, orphan, and deletion receipts without freshness probes", async () => {
  const filename = path.join(tempDirs.make("projection-status-"), "agent.sqlite");
  const db = createDatabase(filename);
  db.exec("PRAGMA journal_mode = WAL");
  seedCleanSession(db, "worker");
  expectStatus(settle(db));
  const broker = new SqliteWorkerBroker();
  const probes = trackSqliteStatementExecutions(db, ["fresh"], (sql) =>
    /\bdata_version\b/iu.test(sql) ? "fresh" : null,
  );
  try {
    const store = await broker.open<AdmissionOperations>({
      moduleUrl: new URL(
        "../../infra/sqlite-database-admission.worker.test-support.ts",
        import.meta.url,
      ),
      databasePath: filename,
      input: undefined,
    });
    const write = (sql: string) =>
      broker.runOperation(store!, (scope) => scope.execute({ type: "writeRows", input: { sql } }));
    await write(`BEGIN;
      INSERT INTO transcript_events
        (session_id, seq, event_json, created_at) VALUES ('worker', 1, '{}', 2);
      INSERT INTO session_transcript_fts_rows (session_id) VALUES ('orphan');
      COMMIT;`);
    expectStatus(settle(db), ["worker"]);
    expect(db.prepare("SELECT count(*) AS count FROM session_transcript_fts_rows").get()).toEqual({
      count: 0,
    });
    await write(`UPDATE session_transcript_index_state SET indexed_seq = 1;
      UPDATE session_transcript_active_events SET context_eligible = NULL;`);
    expect(settle(db).sessionIds).toEqual(["worker"]);
    await write("UPDATE session_transcript_active_events SET context_eligible = 1");
    expectStatus(settle(db));
    db.exec("ALTER TABLE transcript_events ADD COLUMN repaired_note TEXT");
    admitSqliteSchema(db);
    expectStatus(settle(db));
    db.exec("UPDATE session_transcript_index_state SET needs_rebuild = 1");
    expect(maintain(db).sessionIds).toEqual(["worker"]);
    await write(`PRAGMA foreign_keys = ON;
      DELETE FROM session_nodes WHERE session_key = 'agent:main:worker';`);
    expectStatus(settle(db));
    expect(probes.counts.fresh).toBe(0);
  } finally {
    probes.restore();
    await broker.close();
  }
});

it("bounds empty-window projection probes by maintenance page, not session count", () => {
  const db = createDatabase();
  seedSessions(db, "empty-", 1000);
  db.exec(`DELETE FROM transcript_events;
    DELETE FROM session_transcript_active_events;
    DELETE FROM session_transcript_index_state;`);
  const reads = trackSqliteStatementExecutions(db, ["projection"], (sql) =>
    /^select .*"rowid" as "rowId" from "session_transcript_/iu.test(sql) ? "projection" : null,
  );
  try {
    expectStatus(settle(db));
    expect(reads.counts.projection).toBe(3 * Math.ceil(1000 / 128));
  } finally {
    reads.restore();
  }
});

it("limits orphan deletion per table while completing all sessions and FTS content", () => {
  const db = createDatabase();
  expectStatus(settle(db));
  db.exec("PRAGMA foreign_keys = OFF");
  transaction(db, () => {
    const active = db.prepare(`INSERT INTO session_transcript_active_events
      (session_id, active_position, event_seq, context_eligible) VALUES (?, ?, ?, 1)`);
    const identity = db.prepare("INSERT INTO session_transcript_fts_rows (session_id) VALUES (?)");
    const content = db.prepare(`INSERT INTO session_transcript_fts (rowid, text, session_id)
      VALUES (last_insert_rowid(), 'orphan text', ?)`);
    for (const sessionId of ["orphan-a", "orphan-b", "orphan-c"]) {
      db.prepare(`INSERT INTO session_transcript_index_state
        (session_id, indexed_seq, updated_at) VALUES (?, 599, 1)`).run(sessionId);
      for (let index = 0; index < 600; index++) {
        active.run(sessionId, index, index);
        identity.run(sessionId);
        content.run(sessionId);
      }
    }
  });
  db.exec("PRAGMA foreign_keys = ON");
  expectStatus(maintain(db), [], true);
  const tables = [
    "session_transcript_active_events",
    "session_transcript_fts_rows",
    "session_transcript_fts",
    "session_transcript_index_state",
  ];
  const counts = (names: string[]) =>
    names.map((table) => db.prepare(`SELECT count(*) AS count FROM ${table}`).get());
  expect(counts(tables.slice(0, 3))).toEqual(Array.from({ length: 3 }, () => ({ count: 1288 })));
  expectStatus(settle(db));
  expect(counts(tables)).toEqual(Array.from({ length: 4 }, () => ({ count: 0 })));
});

function scanAhead(
  reader: DatabaseSync,
  { traversal }: ReturnType<typeof maintainSessionTranscriptIndexStatus>,
  previous?: TranscriptIndexScan,
  onRead?: () => void,
) {
  const scan = resumeTranscriptIndexScan(previous, traversal)!;
  while (!scan.end && scan.sessionIds.length < 128) {
    onRead?.();
    const page = scanTranscriptIndexPages(reader, scan.through);
    scan.sessionIds.push(...page.sessionIds);
    scan.through = page.through;
    scan.end = page.end;
  }
  return scan;
}

it("finishes a long traversal in two writer turns when a reader scans ahead", () => {
  const { db, other } = pairedDatabases("index-scan-");
  seedSessions(db, "s-", 2000);
  db.exec(`UPDATE session_transcript_index_state SET needs_rebuild = 1 WHERE session_id = 's-1500';
    DELETE FROM transcript_events WHERE session_id = 's-1600';
    DELETE FROM session_transcript_active_events WHERE session_id = 's-1600';
    DELETE FROM session_transcript_index_state WHERE session_id = 's-1600';
    INSERT INTO session_transcript_fts_rows (session_id) VALUES ('zz-orphan');`);
  const turn = (scan?: TranscriptIndexScan) =>
    transaction(db, () => maintainSessionTranscriptIndexStatus(db, false, undefined, scan));

  const first = turn();
  expect(first).toMatchObject({ hasMore: true, traversalComplete: false });
  const scan = scanAhead(other, first);
  expect(scan.sessionIds).toEqual(["s-1500", "zz-orphan"]);
  // The writer's own changes after the scan stay tracked, even behind the scanned range.
  db.exec("UPDATE session_transcript_index_state SET needs_rebuild = 1 WHERE session_id = 's-300'");
  const second = turn(scan);
  expectStatus(withoutTraversal(second), ["s-1500", "s-300"]);
  expect(db.prepare("SELECT session_id FROM session_transcript_fts_rows").all()).toEqual([]);
});

it("pages chats by index once shared history exists and still finds a fork without rows", () => {
  const { db, other } = pairedDatabases("index-scan-shared-");
  seedSessions(db, "s-", 600);
  persistAgentSchemaMetadata(db, "main", OPENCLAW_AGENT_SCHEMA_VERSION);
  transaction(db, () => {
    ensureTranscriptV2Schema(db);
    db.exec(`INSERT INTO transcript_events (session_id, seq, event_json, created_at)
        VALUES ('s-000', 1, '{}', 1);
      INSERT INTO session_transcript_active_events
        (session_id, active_position, event_seq, context_eligible) VALUES ('s-000', 1, 1, 1);
      UPDATE session_transcript_index_state SET indexed_seq = 1, active_event_count = 2
        WHERE session_id = 's-000';`);
    seedCleanSession(db, "t-fork");
    db.exec(`DELETE FROM transcript_events WHERE session_id = 't-fork';
      DELETE FROM session_transcript_active_events WHERE session_id = 't-fork';
      DELETE FROM session_transcript_index_state WHERE session_id = 't-fork';
      INSERT INTO transcript_v2_heads (session_id) VALUES ('t-fork');
      INSERT INTO transcript_v2_ranges (session_id, first_seq, end_seq, owner_id)
        VALUES ('t-fork', 1, 2, 's-000');`);
  });
  admitSqliteSchema(db);
  const pageSql = new Set<string>();
  const observers = [db, other].map((connection) =>
    trackSqliteStatementExecutions(connection, ["page"], (sql) => {
      if (!sql.includes('"session_keys"')) {
        return null;
      }
      pageSql.add(sql);
      return "page";
    }),
  );
  try {
    const first = transaction(db, () => maintainSessionTranscriptIndexStatus(db));
    expect(scanAhead(other, first).sessionIds).toEqual(["t-fork"]);
    expectStatus(settle(db), ["t-fork"]);
  } finally {
    for (const observer of observers) {
      observer.restore();
    }
  }
  expect(pageSql.size).toBe(3);
  for (const sql of pageSql) {
    const plan = db
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all()
      .map((row) => String(row.detail));
    expect(plan.filter((detail) => /transcript_v2_|AUTOMATIC/u.test(detail))).toEqual([]);
  }
});

it("repeats the traversal when another connection writes behind a finished scan", () => {
  const { db, other } = pairedDatabases("index-scan-sibling-");
  seedSessions(db, "s-", 600);
  const turn = (scan?: TranscriptIndexScan) =>
    transaction(db, () => maintainSessionTranscriptIndexStatus(db, false, undefined, scan));
  const first = turn();
  const scan = scanAhead(other, first);
  other.exec(
    "UPDATE session_transcript_index_state SET needs_rebuild = 1 WHERE session_id = 's-400'",
  );
  const missed = turn(scan);
  expectStatus(withoutTraversal(missed), [], true, true);
  // A scan from the superseded traversal must not stand in for the new one.
  const restarted = turn(scan);
  expect(restarted).toMatchObject({ hasMore: true, traversalComplete: false });
  expectStatus(withoutTraversal(turn(scanAhead(other, restarted))), ["s-400"]);
});

it("rechecks queued sessions inside a scanned range and stops at the writer's batch size", () => {
  const { db, other } = pairedDatabases("index-scan-backlog-");
  seedSessions(db, "s-", 900);
  db.exec("UPDATE session_transcript_index_state SET needs_rebuild = 1");
  const turn = (scan?: TranscriptIndexScan) =>
    transaction(db, () => maintainSessionTranscriptIndexStatus(db, false, undefined, scan));
  let status = turn();
  let turns = 1;
  while (status.hasMore) {
    expect(++turns).toBeLessThanOrEqual(Math.ceil(900 / 128) + 1);
    status = turn(scanAhead(other, status));
  }
  expect(status.sessionIds).toHaveLength(900);
  other.exec("UPDATE session_transcript_index_state SET needs_rebuild = 0");
  status = turn();
  let reads = 0;
  let scan: TranscriptIndexScan | undefined;
  for (turns = 0; status.hasMore; turns++) {
    expect(turns).toBeLessThan(10);
    scan = scanAhead(other, status, scan, () => reads++);
    status = turn(scan);
  }
  expect(status.sessionIds).toEqual([]);
  // The writer needs several turns, but the reader covers the sessions once.
  expect(reads).toBe(1);
});

it("clears a queued last session that another connection deleted before the scan", () => {
  const { db, other } = pairedDatabases("index-scan-deleted-tail-");
  seedSessions(db, "s-");
  db.exec("UPDATE session_transcript_index_state SET needs_rebuild = 1 WHERE session_id = 's-299'");
  expectStatus(settle(db), ["s-299"]);
  other.exec(`PRAGMA foreign_keys = ON;
    DELETE FROM session_transcript_index_state WHERE session_id = 's-299';
    DELETE FROM session_transcript_active_events WHERE session_id = 's-299';
    DELETE FROM session_nodes WHERE session_key = 'agent:main:s-299';`);
  const turn = (scan?: TranscriptIndexScan) =>
    transaction(db, () => maintainSessionTranscriptIndexStatus(db, false, undefined, scan));
  const scan = scanAhead(other, turn());
  expect(scan).toMatchObject({ sessionIds: [], through: "s-298", end: true });
  expectStatus(withoutTraversal(turn(scan)));
});

it("cleans late orphans during continuous sibling commits and certifies readiness afterward", async () => {
  const filename = path.join(tempDirs.make("projection-status-busy-"), "agent.sqlite");
  const db = createDatabase(filename);
  db.exec("PRAGMA journal_mode = WAL");
  seedSessions(db, "session-");
  const peer = openNodeSqliteDatabase(filename);
  databases.push(peer);
  peer.exec("INSERT INTO session_transcript_fts_rows (session_id) VALUES ('zzzz-orphan')");
  let calls = 0;
  const result = await drainTranscriptIndexStatus(async () => {
    if (++calls > 32) {
      throw new Error("Status admission waited for a quiet database");
    }
    peer.exec(
      "UPDATE session_transcript_index_state SET needs_rebuild = 1, updated_at = updated_at + 1 WHERE session_id = 'session-000'",
    );
    return maintain(db);
  });
  expectStatus(result, ["session-000"], true, true);
  expect(peer.prepare("SELECT session_id FROM session_transcript_fts_rows").all()).toEqual([]);
  expectStatus(settle(db), ["session-000"]);
});

it("reaches a late dirty session while the sibling write revision stays unknown", async () => {
  const db = createDatabase();
  seedSessions(db, "z-");
  db.exec("UPDATE session_transcript_index_state SET needs_rebuild = 1 WHERE session_id = 'z-299'");
  siblingRevision.unknown = true;
  try {
    let traversal: TranscriptProjectionPublicationOperations["preflight"]["output"]["traversal"];
    for (let pass = 0; pass < 3; pass++) {
      const status = await drainTranscriptIndexStatus(
        async () => transaction(db, () => maintainSessionTranscriptIndexStatus(db)),
        traversal,
      );
      if (status.traversalComplete) {
        expect(status.sessionIds).toEqual(["z-299"]);
        return;
      }
      traversal = status.traversal;
    }
    throw new Error("Backlog traversal never reached the late dirty session");
  } finally {
    siblingRevision.unknown = false;
  }
});

it.runIf(process.platform === "linux")(
  "keeps index tracking larger than the default cache off temp files",
  () => {
    const db = createDatabase(path.join(tempDirs.make("index-temp-store-"), "agent.sqlite"));
    db.exec("PRAGMA temp_store = FILE");
    maintain(db);
    transaction(db, () =>
      db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 40000)
        INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at)
          SELECT 'agent:main:temp-' || i, 'temp-' || i, '{}', 1 FROM n ORDER BY i * 7919 % 40000;
        INSERT INTO session_windows (session_id, session_key, created_at, updated_at)
          SELECT current_session_id, session_key, 1, 1 FROM session_nodes ORDER BY rowid;`),
    );
    maintain(db);
    const ids = db
      .prepare("SELECT session_id FROM session_windows ORDER BY session_id LIMIT 128")
      .all()
      .map((row) => (row as { session_id: string }).session_id);
    transaction(db, () =>
      db
        .prepare(
          `DELETE FROM session_windows WHERE session_id IN (${ids.map(() => "?").join(", ")})`,
        )
        .run(...ids),
    );
    const tempFiles = fs.readdirSync("/proc/self/fd").filter((fd) => {
      try {
        return fs.readlinkSync(`/proc/self/fd/${fd}`).includes("etilqs_");
      } catch {
        return false;
      }
    });
    expect(
      (db.prepare("PRAGMA temp.page_count").get() as { page_count: number }).page_count,
    ).toBeGreaterThan(500);
    expect(tempFiles).toEqual([]);
  },
);
