import { DatabaseSync } from "node:sqlite";
import { sql as rawSql } from "kysely";
import { beforeEach, afterEach, expect, it } from "vitest";
import { engineIndexHint } from "../../infra/database-engine/index-hint.js";
import { executeSqliteQuerySync } from "../../infra/kysely-sync.js";
import { persistAgentSchemaMetadata } from "../../state/openclaw-agent-db-metadata-write.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import { OPENCLAW_AGENT_SCHEMA_SQL } from "../../state/openclaw-agent-schema.js";
import { ensureTranscriptV2Schema } from "../../state/openclaw-agent-transcript-v2-schema.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "../../state/openclaw-schema-versions.js";
import { readSelectedSessionEntryRows } from "./session-accessor.sqlite-entry-select.js";
import {
  isolateTranscriptEvents,
  isolateTranscriptRows,
  dropTranscriptGaps,
  releaseTranscriptRows,
  shareTranscriptRuns,
  transcriptSeqAtIndex,
} from "./transcript-v2-ranges.js";
import { assertTranscriptV2Coverage } from "./transcript-v2-read.js";
import {
  createTranscriptQueryCache,
  getTranscriptKysely,
  logicalTranscriptRowsSql,
} from "./transcript-v2-reads.js";

let db: DatabaseSync;

function session(id: string) {
  db.prepare(
    "INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES (?, ?, '{}', 1)",
  ).run("key:" + id, id);
  db.prepare(
    "INSERT INTO session_windows (session_id, session_key, created_at, updated_at) VALUES (?, ?, 1, 1)",
  ).run(id, "key:" + id);
  append(id, 0);
}

function append(id: string, seq: number, text = id + ":" + seq) {
  db.prepare(
    "INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, ?, ?, ?)",
  ).run(id, seq, JSON.stringify({ text }), seq);
  db.prepare(
    "INSERT INTO transcript_event_identities (session_id, event_id, seq, event_type, created_at) VALUES (?, ?, ?, 'message', ?)",
  ).run(id, text, seq, seq);
  if (seq > 0) {
    db.prepare(
      "INSERT INTO session_transcript_active_events (session_id, active_position, event_seq, message_position, context_eligible) VALUES (?, ?, ?, ?, 1)",
    ).run(id, seq - 1, seq, seq - 1);
    db.prepare(
      "INSERT INTO session_transcript_active_event_facts (session_id, seq, serialized_bytes, dependency_navigation_json) VALUES (?, ?, 1, '{}')",
    ).run(id, seq);
  }
}

function history(id: string) {
  return db
    .prepare(
      `SELECT i.event_id AS id FROM ${logicalTranscriptRowsSql("transcript_events")} e JOIN ${logicalTranscriptRowsSql("transcript_event_identities")} i ON i.session_id = e.session_id AND i.seq = e.seq WHERE e.session_id = ? AND e.seq > 0 ORDER BY e.seq`,
    )
    .all(id)
    .map((row) => row.id);
}

function stored(id: string) {
  return db.prepare("SELECT count(*) AS n FROM transcript_events WHERE session_id = ?").get(id)?.n;
}

const remove = (id: string) =>
  db.prepare("DELETE FROM session_windows WHERE session_id = ?").run(id);

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(OPENCLAW_AGENT_SCHEMA_SQL);
  persistAgentSchemaMetadata(db, "main", OPENCLAW_AGENT_SCHEMA_VERSION);
  db.exec("BEGIN");
  ensureTranscriptV2Schema(db);
  session("parent");
  for (let seq = 1; seq <= 4; seq++) {
    append("parent", seq);
  }
  session("child");
});

afterEach(() => db.close());

it("shares a prefix without copying it and keeps later turns private", () => {
  shareTranscriptRuns(db, "parent", "child", [{ first: 1, end: 4 }]);
  append("child", 4);
  append("parent", 5);
  expect(stored("child")).toBe(2);
  expect(history("child")).toEqual(["parent:1", "parent:2", "parent:3", "child:4"]);
  expect(history("parent")).toEqual(["parent:1", "parent:2", "parent:3", "parent:4", "parent:5"]);
});

it("refuses to delete an owner before its rows are handed off", () => {
  shareTranscriptRuns(db, "parent", "child", [{ first: 1, end: 4 }]);
  expect(() => remove("parent")).toThrow(/FOREIGN KEY/);
  expect(history("child")).toEqual(["parent:1", "parent:2", "parent:3"]);
});

it("keeps every fork readable as owners are deleted and frees rows with the last one", () => {
  session("short");
  session("nested");
  shareTranscriptRuns(db, "parent", "short", [{ first: 1, end: 3 }]);
  shareTranscriptRuns(db, "parent", "child", [{ first: 1, end: 5 }]);
  append("child", 5);
  shareTranscriptRuns(db, "child", "nested", [{ first: 1, end: 6 }]);
  const nested = ["parent:1", "parent:2", "parent:3", "parent:4", "child:5"];
  expect(history("nested")).toEqual(nested);
  expect(stored("nested")).toBe(1);
  for (const id of ["parent", "child"]) {
    releaseTranscriptRows(db, id);
    remove(id);
    expect(history("nested")).toEqual(nested);
    expect(history("short")).toEqual(["parent:1", "parent:2"]);
  }
  releaseTranscriptRows(db, "nested");
  remove("nested");
  expect(history("short")).toEqual(["parent:1", "parent:2"]);
  remove("short");
  db.prepare("DELETE FROM session_windows").run();
  expect(db.prepare("SELECT count(*) AS n FROM transcript_events").get()?.n).toBe(0);
});

it("hands different ranges to different forks after their owner detached", () => {
  session("early");
  session("late");
  shareTranscriptRuns(db, "parent", "child", [{ first: 1, end: 4 }]);
  append("child", 4);
  append("child", 5);
  shareTranscriptRuns(db, "child", "early", [{ first: 1, end: 6 }]);
  isolateTranscriptRows(db, "child", { firstSeq: 1 });
  shareTranscriptRuns(db, "child", "late", [{ first: 1, end: 3 }]);
  const early = ["parent:1", "parent:2", "parent:3", "child:4", "child:5"];
  releaseTranscriptRows(db, "child");
  remove("child");
  expect(history("early")).toEqual(early);
  expect(history("late")).toEqual(["parent:1", "parent:2"]);
  releaseTranscriptRows(db, "parent");
  remove("parent");
  expect(history("early")).toEqual(early);
  expect(history("late")).toEqual(["parent:1", "parent:2"]);
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
});

it("splits an overlapping range between its old and new owners", () => {
  session("late");
  shareTranscriptRuns(db, "parent", "child", [{ first: 1, end: 5 }]);
  shareTranscriptRuns(db, "parent", "late", [{ first: 1, end: 5 }]);
  db.prepare("UPDATE transcript_v2_ranges SET first_seq = 3 WHERE session_id = 'child'").run();
  db.prepare("INSERT INTO transcript_v2_ranges VALUES ('child', 1, 3, 'late', 0, 1)").run();
  db.prepare("UPDATE transcript_v2_ranges SET end_seq = 4 WHERE session_id = 'late'").run();
  releaseTranscriptRows(db, "parent");
  remove("parent");
  expect(history("child")).toEqual(["parent:1", "parent:2", "parent:3", "parent:4"]);
  expect(history("late")).toEqual(["parent:1", "parent:2", "parent:3"]);
});

it("gives an edited fork its own rows without changing its parent", () => {
  shareTranscriptRuns(db, "parent", "child", [{ first: 1, end: 4 }]);
  isolateTranscriptRows(db, "child", { firstSeq: 1 });
  db.prepare("DELETE FROM transcript_events WHERE session_id = 'child' AND seq >= 2").run();
  expect(history("child")).toEqual(["parent:1"]);
  expect(history("parent")).toHaveLength(4);
  remove("parent");
  expect(history("child")).toEqual(["parent:1"]);
});

function linkedHistory(id: string) {
  const query = getTranscriptKysely<DB>(db)
    .selectFrom("session_transcript_active_events as active")
    .innerJoin("transcript_events as event", (join) =>
      join
        .onRef("event.session_id", "=", "active.session_id")
        .onRef("event.seq", "=", "active.event_seq"),
    )
    .leftJoin("session_transcript_active_events as previous", (join) =>
      join
        .onRef("previous.session_id", "=", "active.session_id")
        .on("previous.active_position", "=", (eb) => eb("active.active_position", "-", 1)),
    )
    .leftJoin("transcript_event_identities as parent", (join) =>
      join
        .onRef("parent.session_id", "=", "previous.session_id")
        .onRef("parent.seq", "=", "previous.event_seq"),
    )
    .leftJoin("session_transcript_active_event_facts as facts", (join) =>
      join
        .onRef("facts.session_id", "=", "active.session_id")
        .onRef("facts.seq", "=", "active.event_seq"),
    )
    .select([
      "active.session_id",
      "active.active_position",
      "event.event_json",
      "parent.event_id as parent_id",
      "facts.serialized_bytes",
    ])
    .where("active.session_id", "=", id)
    .orderBy("active.active_position");
  const { sql, parameters } = query.compile();
  // SAFETY: this query binds only the string and number values written above.
  const plan = db.prepare("EXPLAIN QUERY PLAN " + sql).all(...(parameters as (string | number)[]));
  return {
    rows: executeSqliteQuerySync(db, query).rows,
    plan: plan.map((row) => String(row.detail)),
  };
}

it("reads shared history exactly like an independent copy without scanning every session", () => {
  shareTranscriptRuns(db, "parent", "child", [{ first: 1, end: 4 }]);
  append("child", 4);
  append("child", 5);
  const shared = linkedHistory("child");
  expect(shared.rows).toHaveLength(5);
  expect(shared.rows.map((row) => row.parent_id)).toEqual([
    null,
    "parent:1",
    "parent:2",
    "parent:3",
    "child:4",
  ]);
  expect(
    shared.plan.filter((step) => /AUTOMATIC|SCAN (event|active|parent|facts|e|a|i|f)\b/.test(step)),
  ).toEqual([]);
  isolateTranscriptRows(db, "child", { firstSeq: 1 });
  expect(linkedHistory("child").rows).toEqual(shared.rows);
});

it("isolates only edits that reach shared rows", () => {
  shareTranscriptRuns(db, "parent", "child", [{ first: 1, end: 4 }]);
  isolateTranscriptRows(db, "parent", { firstSeq: 4 });
  expect(stored("child")).toBe(1);
  isolateTranscriptRows(db, "parent", { firstSeq: 2 });
  db.prepare("DELETE FROM transcript_events WHERE session_id = 'parent' AND seq >= 2").run();
  expect(history("child")).toEqual(["parent:1", "parent:2", "parent:3"]);
  expect(history("parent")).toEqual(["parent:1"]);
});

it("deletes only a session's own rows through the shared reader", () => {
  shareTranscriptRuns(db, "parent", "child", [{ first: 1, end: 4 }]);
  append("child", 4);
  executeSqliteQuerySync(
    db,
    getTranscriptKysely<DB>(db)
      .deleteFrom("transcript_events")
      .where("session_id", "=", "child")
      .where("seq", ">", 0),
  );
  expect(history("child")).toEqual(["parent:1", "parent:2", "parent:3"]);
  expect(history("parent")).toHaveLength(4);
});

it("resolves index-hinted identity reads to one owner per row", () => {
  shareTranscriptRuns(db, "parent", "child", [{ first: 1, end: 4 }]);
  append("child", 4);
  const reader = getTranscriptKysely<DB>(db);
  const identity = reader
    .selectFrom("transcript_event_identities")
    .select(["session_id", "event_id", "seq"])
    .modifyEnd(engineIndexHint(db, "idx_agent_transcript_event_identity_sequence"))
    .as("identity");
  const query = reader
    .selectFrom("transcript_events as event")
    .leftJoin(identity, (join) =>
      join
        .onRef("identity.session_id", "=", "event.session_id")
        .onRef("identity.seq", "=", "event.seq"),
    )
    .select(["event.seq", "identity.event_id"])
    .where("event.session_id", "=", "child")
    .orderBy("event.seq");
  expect(executeSqliteQuerySync(db, query).rows.map((row) => row.event_id)).toEqual([
    "child:0",
    "parent:1",
    "parent:2",
    "parent:3",
    "child:4",
  ]);
  const { sql, parameters } = query.compile();
  // SAFETY: this query binds only the session id string.
  const plan = db.prepare("EXPLAIN QUERY PLAN " + sql).all(...(parameters as string[]));
  expect(plan.filter((row) => /AUTOMATIC|MATERIALIZE/.test(String(row.detail)))).toEqual([]);
});

it("goes straight to the rows it needs instead of walking the chat or other chats", () => {
  shareTranscriptRuns(db, "parent", "child", [{ first: 1, end: 4 }]);
  append("child", 4);
  append("child", 5);
  const reader = getTranscriptKysely<DB>(db);
  const read = (query: Parameters<typeof executeSqliteQuerySync>[1]) => {
    const { sql, parameters } = query.compile();
    // SAFETY: these queries bind only the string and number values written below.
    const plan = db
      .prepare("EXPLAIN QUERY PLAN " + sql)
      .all(...(parameters as (string | number)[]));
    return {
      rows: executeSqliteQuerySync(db, query).rows,
      plan: plan.map((row) => String(row.detail)).join("\n"),
    };
  };
  const last = read(
    reader
      .selectFrom("transcript_events")
      .select((eb) => eb.fn.max("seq").as("seq"))
      .where("session_id", "=", "child"),
  );
  expect(last.rows).toEqual([{ seq: 5 }]);
  expect(last.plan).toContain("CORRELATED SCALAR SUBQUERY");

  const tail = read(
    reader
      .selectFrom("session_transcript_active_events as active")
      .select(["active.event_seq", "active.message_position"])
      .where("active.session_id", "=", "child")
      .where("active.message_position", ">=", 2)
      .orderBy("active.message_position"),
  );
  expect(tail.rows).toEqual([
    { event_seq: 3, message_position: 2 },
    { event_seq: 4, message_position: 3 },
    { event_seq: 5, message_position: 4 },
  ]);
  expect(tail.plan).toContain("idx_agent_transcript_active_messages");

  const pending = read(
    reader
      .selectFrom("session_transcript_active_events")
      .select("event_seq")
      .where("session_id", "=", "child")
      .where("context_eligible", "is", null),
  );
  expect(pending.rows).toEqual([]);
  expect(pending.plan).toContain("idx_agent_transcript_context_pending");

  const named = read(
    reader
      .selectFrom(reader.selectNoFrom((eb) => eb.val("child").as("session_id")).as("target"))
      .leftJoin("transcript_event_identities as identity", (join) =>
        join
          .onRef("identity.session_id", "=", "target.session_id")
          .on("identity.event_id", "=", "parent:2"),
      )
      .select(["identity.event_id", "identity.seq"]),
  );
  expect(named.rows).toEqual([{ event_id: "parent:2", seq: 2 }]);
  expect(named.plan).not.toContain("session_windows");
});

it("uses the stored rows directly for a chat that borrows none, and only for that chat", () => {
  shareTranscriptRuns(db, "parent", "child", [{ first: 1, end: 4 }]);
  append("child", 4);
  const reader = getTranscriptKysely<DB>(db);
  const target = (id: string) => reader.selectNoFrom((eb) => eb.val(id).as("session_id"));
  const queries = (id: string): Parameters<typeof executeSqliteQuerySync>[1][] => [
    reader
      .selectFrom("transcript_events")
      .select("seq")
      .where("session_id", "=", id)
      .orderBy("seq"),
    reader
      .selectFrom("session_transcript_active_events as active")
      .innerJoin("transcript_event_identities as identity", (join) =>
        join
          .onRef("identity.session_id", "=", "active.session_id")
          .onRef("identity.seq", "=", "active.event_seq"),
      )
      .leftJoin("session_transcript_active_event_facts as facts", (join) =>
        join
          .onRef("facts.session_id", "=", "identity.session_id")
          .onRef("facts.seq", "=", "identity.seq"),
      )
      .select(["identity.event_id", "facts.serialized_bytes"])
      .where("active.session_id", "=", id)
      .orderBy("active.active_position"),
    reader.selectFrom(target(id).as("target")).select((eb) =>
      eb
        .selectFrom("transcript_events as event")
        .select((count) => count.fn.countAll<number>().as("count"))
        .whereRef("event.session_id", "=", "target.session_id")
        .as("count"),
    ),
    reader
      .selectFrom("transcript_events as event")
      .leftJoin(
        reader
          .selectFrom("transcript_event_identities")
          .select(["session_id", "seq", "event_id"])
          .as("identity"),
        (join) =>
          join
            .onRef("identity.session_id", "=", "event.session_id")
            .onRef("identity.seq", "=", "event.seq"),
      )
      .select("identity.event_id")
      .where("event.session_id", "=", id)
      .where("event.seq", "=", 2),
  ];
  const run = (id: string) =>
    queries(id).map((query) => ({
      rows: executeSqliteQuerySync(db, query).rows,
      shared: query.compile().sql.includes("transcript_v2_ranges"),
    }));
  const seqs = (...values: number[]) => values.map((seq) => ({ seq }));
  const events = (...ids: string[]) => ids.map((event_id) => ({ event_id, serialized_bytes: 1 }));
  for (let round = 0; round < 2; round++) {
    expect(run("parent")).toEqual([
      { rows: seqs(0, 1, 2, 3, 4), shared: false },
      { rows: events("parent:1", "parent:2", "parent:3", "parent:4"), shared: false },
      { rows: [{ count: 5 }], shared: false },
      { rows: [{ event_id: "parent:2" }], shared: true },
    ]);
    expect(run("child")).toEqual([
      { rows: seqs(0, 1, 2, 3, 4), shared: true },
      { rows: events("parent:1", "parent:2", "parent:3", "child:4"), shared: true },
      { rows: [{ count: 5 }], shared: true },
      { rows: [{ event_id: "parent:2" }], shared: true },
    ]);
  }
  for (const query of [...queries("parent"), ...queries("child")]) {
    expect(query.compile().sql).not.toContain("session_windows");
  }
  const both = target("parent").unionAll(target("child"));
  const counts = reader
    .selectFrom(both.as("target"))
    .leftJoin("transcript_events as event", "event.session_id", "target.session_id")
    .select(["target.session_id", (eb) => eb.fn.count<number>("event.seq").as("joined")])
    .select((eb) =>
      eb
        .selectFrom("transcript_events as event")
        .select((count) => count.fn.countAll<number>().as("count"))
        .whereRef("event.session_id", "=", "target.session_id")
        .as("counted"),
    )
    .groupBy("target.session_id")
    .orderBy("target.session_id");
  expect(executeSqliteQuerySync(db, counts).rows).toEqual([
    { session_id: "child", joined: 5, counted: 5 },
    { session_id: "parent", joined: 5, counted: 5 },
  ]);
  const mixed = reader
    .selectFrom("transcript_events as own")
    .innerJoin("transcript_event_identities as other", "other.seq", "own.seq")
    .select(["other.session_id", "other.event_id"])
    .where("own.session_id", "=", "parent")
    .where("own.seq", "=", 2)
    .orderBy("other.session_id");
  expect(executeSqliteQuerySync(db, mixed).rows).toEqual([
    { session_id: "child", event_id: "parent:2" },
    { session_id: "parent", event_id: "parent:2" },
  ]);
});

it("keeps required and cross joins on one owner without temporary indexes", () => {
  shareTranscriptRuns(db, "parent", "child", [{ first: 1, end: 4 }]);
  append("child", 4);
  const read = () => {
    const reader = getTranscriptKysely<DB>(db);
    const boundaries = reader
      .selectFrom("transcript_event_identities as identity")
      .innerJoin("session_transcript_active_events as active", (join) =>
        join
          .onRef("active.session_id", "=", "identity.session_id")
          .onRef("active.event_seq", "=", "identity.seq"),
      )
      .select((eb) => [
        "active.session_id",
        "active.active_position",
        eb.fn.count("identity.seq").over().as("total"),
      ])
      .where("active.session_id", "=", "child")
      .where("identity.event_type", "in", ["message", "reset"])
      .orderBy("active.active_position");
    const crossed = reader
      .selectFrom("transcript_event_identities as identity")
      .crossJoin("session_transcript_active_events as active")
      .crossJoin("transcript_events as event")
      .whereRef("identity.session_id", "=", "active.session_id")
      .whereRef("identity.seq", "=", "active.event_seq")
      .whereRef("event.session_id", "=", "active.session_id")
      .whereRef("event.seq", "=", "active.event_seq")
      .where("active.session_id", "=", "child")
      .select(["active.session_id", "identity.event_id", "event.event_json"])
      .orderBy("active.active_position");
    return [boundaries, crossed].map((query) => {
      const { sql, parameters } = query.compile();
      // SAFETY: these queries bind only the string values written above.
      const plan = db.prepare("EXPLAIN QUERY PLAN " + sql).all(...(parameters as string[]));
      return {
        rows: executeSqliteQuerySync(db, query as typeof boundaries).rows,
        scans: plan
          .map((row) => String(row.detail))
          .filter((step) => /AUTOMATIC|BLOOM|SCAN (active|event|identity|a|e|i)\b/.test(step)),
      };
    });
  };
  const shared = read();
  expect(shared.map(({ rows }) => rows.length)).toEqual([4, 4]);
  expect(shared.map(({ scans }) => scans)).toEqual([[], []]);
  isolateTranscriptRows(db, "child", { firstSeq: 1 });
  expect(read().map(({ rows }) => rows)).toEqual(shared.map(({ rows }) => rows));
});

it("reads each listed session through its own ranges instead of scanning every session", () => {
  shareTranscriptRuns(db, "parent", "child", [{ first: 1, end: 4 }]);
  const reader = getTranscriptKysely<DB>(db);
  const query = reader
    .selectFrom("session_windows as window")
    .leftJoin("session_transcript_active_events as latest", (join) =>
      join.onRef("latest.session_id", "=", "window.session_id").on("latest.event_seq", "=", (eb) =>
        eb
          .selectFrom("transcript_event_identities as identity")
          .innerJoin("session_transcript_active_events as active", (inner) =>
            inner
              .onRef("active.session_id", "=", "identity.session_id")
              .onRef("active.event_seq", "=", "identity.seq"),
          )
          .select("identity.seq")
          .whereRef("identity.session_id", "=", "window.session_id")
          .where("identity.event_type", "=", "message")
          .orderBy("identity.seq", "desc")
          .limit(1),
      ),
    )
    .select((eb) => [
      "window.session_id",
      "latest.event_seq",
      eb
        .selectFrom("transcript_events")
        .select((inner) => inner.fn.countAll<number>().as("count"))
        .whereRef("transcript_events.session_id", "=", "window.session_id")
        .as("events"),
    ])
    .orderBy("window.session_id");
  expect(executeSqliteQuerySync(db, query).rows).toEqual([
    { session_id: "child", event_seq: 3, events: 4 },
    { session_id: "parent", event_seq: 4, events: 5 },
  ]);
  const { sql, parameters } = query.compile();
  // SAFETY: this query binds only string and number literals.
  const plan = db.prepare("EXPLAIN QUERY PLAN " + sql).all(...(parameters as (string | number)[]));
  expect(
    plan
      .map((row) => String(row.detail))
      .filter((step) => /AUTOMATIC|BLOOM|SCAN (session_windows|transcript_v2_ranges)/.test(step)),
  ).toEqual([]);
});

it("resolves tables named through raw SQL helpers", () => {
  shareTranscriptRuns(db, "parent", "child", [{ first: 1, end: 4 }]);
  const query = getTranscriptKysely<DB>(db)
    .selectFrom(
      /* kysely-allow-raw: this fixture exercises the fixed relation helper shape. */
      rawSql.table("transcript_events").$castTo<DB["transcript_events"]>().as("transcript_events"),
    )
    .select("seq")
    .where("session_id", "=", "child")
    .orderBy("seq");
  expect(executeSqliteQuerySync(db, query).rows.map((row) => row.seq)).toEqual([0, 1, 2, 3]);
});

it("rewrites an embedded query once so repeated composition keeps its owner lookups", () => {
  shareTranscriptRuns(db, "parent", "child", [{ first: 1, end: 4 }]);
  const reader = getTranscriptKysely<DB>(db);
  const inner = reader
    .selectFrom("session_transcript_active_events as active")
    .leftJoin("session_transcript_active_event_facts as facts", (join) =>
      join
        .onRef("facts.session_id", "=", "active.session_id")
        .onRef("facts.seq", "=", "active.event_seq"),
    )
    .select(["active.event_seq", "facts.serialized_bytes"])
    .where("active.session_id", "=", "child");
  const query = reader
    .with("dependency", () => inner)
    .selectFrom("dependency")
    .selectAll()
    .orderBy("event_seq");
  expect(executeSqliteQuerySync(db, query).rows).toEqual([
    { event_seq: 1, serialized_bytes: 1 },
    { event_seq: 2, serialized_bytes: 1 },
    { event_seq: 3, serialized_bytes: 1 },
  ]);
  expect(query.compile().sql).not.toContain("transcript_v2_facts");
});

it("rebuilds cached queries on an open connection when the first shared fork appears", () => {
  const connection = new DatabaseSync(":memory:");
  try {
    connection.exec(OPENCLAW_AGENT_SCHEMA_SQL);
    persistAgentSchemaMetadata(connection, "main", OPENCLAW_AGENT_SCHEMA_VERSION);
    const cached = createTranscriptQueryCache((database) => ({
      count: getTranscriptKysely<DB>(database)
        .selectFrom("transcript_events")
        .select((eb) => eb.fn.countAll<number>().as("count"))
        .where("session_id", "=", "child")
        .compile(),
    }));
    expect(cached(connection).count.sql).toContain('from "transcript_events"');
    connection.exec("BEGIN");
    ensureTranscriptV2Schema(connection);
    connection.exec("COMMIT");
    expect(cached(connection).count.sql).toContain("transcript_v2_ranges");
  } finally {
    connection.close();
  }
});

it("reports inherited history for a fork that has no private turns or stored preview", () => {
  const present = () =>
    readSelectedSessionEntryRows({ agentId: "main", db }, "key:child", "full", "canonical", {
      includeBoardPresence: true,
      includeRowTranscriptProjection: true,
    }).map((row) => Reflect.get(row, "row_transcript_present"));
  db.prepare("UPDATE transcript_events SET navigation_type = 'session' WHERE seq = 0").run();
  db.prepare("UPDATE transcript_events SET navigation_type = 'message' WHERE seq > 0").run();
  expect(present()).toEqual([0]);
  shareTranscriptRuns(db, "parent", "child", [{ first: 1, end: 4 }]);
  expect(present()).toEqual([1]);
});

function ranges(id: string) {
  return db
    .prepare(
      "SELECT owner_id, first_seq, end_seq, first_active, last_active FROM transcript_v2_ranges WHERE session_id = ? ORDER BY first_seq",
    )
    .all(id)
    .map((row) => Object.values(row));
}

it("moves only an edited event out of sharing for the fork and its owner", () => {
  session("other");
  shareTranscriptRuns(db, "parent", "child", [{ first: 1, end: 5 }]);
  shareTranscriptRuns(db, "parent", "other", [{ first: 1, end: 5 }]);
  isolateTranscriptEvents(db, "child", [2]);
  expect(stored("child")).toBe(2);
  expect(ranges("child")).toEqual([
    ["parent", 1, 2, 0, 0],
    ["parent", 3, 5, 2, 3],
  ]);
  isolateTranscriptEvents(db, "parent", [3]);
  expect(ranges("child")).toEqual([
    ["parent", 1, 2, 0, 0],
    ["other", 3, 4, 2, 2],
    ["parent", 4, 5, 3, 3],
  ]);
  expect(ranges("other")).toEqual([
    ["parent", 1, 3, 0, 1],
    ["parent", 4, 5, 3, 3],
  ]);
  session("nested");
  shareTranscriptRuns(db, "child", "nested", [{ first: 1, end: 5 }]);
  expect(ranges("nested")).toEqual([
    ["parent", 1, 2, 0, 0],
    ["child", 2, 3, 1, 1],
    ["other", 3, 4, 2, 2],
    ["parent", 4, 5, 3, 3],
  ]);
  const all = ["parent:1", "parent:2", "parent:3", "parent:4"];
  for (const id of ["parent", "child", "other", "nested"]) {
    expect(history(id)).toEqual(all);
  }
  releaseTranscriptRows(db, "parent");
  remove("parent");
  releaseTranscriptRows(db, "child");
  remove("child");
  expect(history("other")).toEqual(all);
  expect(history("nested")).toEqual(all);
});

it("joins neighbouring ranges again after a sweep moves them to the same owner", () => {
  session("other");
  shareTranscriptRuns(db, "parent", "child", [{ first: 1, end: 5 }]);
  shareTranscriptRuns(db, "parent", "other", [{ first: 1, end: 5 }]);
  for (let seq = 1; seq < 5; seq++) {
    isolateTranscriptRows(db, "parent", { firstSeq: seq, endSeq: seq + 1 });
  }
  expect(ranges("child")).toEqual([]);
  expect(ranges("other")).toEqual([["child", 1, 5, 0, 3]]);
});

it("refuses row IDs through the shared reader because they can name another session's rows", () => {
  shareTranscriptRuns(db, "parent", "child", [{ first: 1, end: 4 }]);
  type Stored = DB & {
    session_transcript_active_events: DB["session_transcript_active_events"] & { rowid: number };
  };
  const query = getTranscriptKysely<Stored>(db)
    .selectFrom("session_transcript_active_events")
    .select("rowid")
    .where("session_id", "=", "child");
  expect(() => executeSqliteQuerySync(db, query)).toThrow("physical query handle");
});

function gaps(id: string) {
  return db
    .prepare("SELECT first_seq, end_seq FROM transcript_v2_gaps WHERE session_id = ? ORDER BY 1")
    .all(id)
    .map((row) => Object.values(row));
}

it("shares only the selected stretches and still detects a missing event", () => {
  session("nested");
  db.prepare("INSERT INTO transcript_v2_heads VALUES ('child'), ('nested')").run();
  shareTranscriptRuns(db, "parent", "child", [
    { first: 1, end: 2 },
    { first: 4, end: 5 },
  ]);
  append("child", 5);
  expect(stored("child")).toBe(2);
  expect(history("child")).toEqual(["parent:1", "parent:4", "child:5"]);
  expect(gaps("child")).toEqual([[2, 4]]);
  expect([0, 1, 2, 3, 4].map((index) => transcriptSeqAtIndex(db, "child", index))).toEqual([
    0, 1, 4, 5, 6,
  ]);
  shareTranscriptRuns(db, "child", "nested", [{ first: 1, end: 6 }]);
  expect(history("nested")).toEqual(["parent:1", "parent:4", "child:5"]);
  expect(gaps("nested")).toEqual([[2, 4]]);
  assertTranscriptV2Coverage(db, "child");
  assertTranscriptV2Coverage(db, "nested");
  releaseTranscriptRows(db, "parent");
  remove("parent");
  releaseTranscriptRows(db, "child");
  remove("child");
  expect(history("nested")).toEqual(["parent:1", "parent:4", "child:5"]);
  expect(gaps("nested")).toEqual([[2, 4]]);
  assertTranscriptV2Coverage(db, "nested");
  db.prepare("DELETE FROM transcript_events WHERE session_id = 'nested' AND seq = 4").run();
  expect(() => assertTranscriptV2Coverage(db, "nested")).toThrow("Incomplete V2 transcript");
});

it("forgets skipped positions once a cut lets new events reuse them", () => {
  db.prepare("INSERT INTO transcript_v2_heads VALUES ('child')").run();
  shareTranscriptRuns(db, "parent", "child", [
    { first: 1, end: 2 },
    { first: 4, end: 5 },
  ]);
  isolateTranscriptRows(db, "child", { firstSeq: 3, removed: "projection" });
  db.prepare("DELETE FROM transcript_events WHERE session_id = 'child' AND seq >= 3").run();
  dropTranscriptGaps(db, "child", 3);
  expect(gaps("child")).toEqual([[2, 3]]);
  dropTranscriptGaps(db, "child", 2);
  append("child", 2);
  assertTranscriptV2Coverage(db, "child");
  expect(history("child")).toEqual(["parent:1", "child:2"]);
});
