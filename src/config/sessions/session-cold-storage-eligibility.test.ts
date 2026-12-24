import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { trackSqliteStatementExecutions } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { OPENCLAW_AGENT_SCHEMA_SQL } from "../../state/openclaw-agent-schema.js";
import * as entryStatus from "./session-accessor.sqlite-status.js";
import { readSessionColdStorageProtection } from "./session-cold-storage-eligibility.js";
import { readSessionAdmissionProtectionKeys } from "./session-cold-storage-selection.js";
import * as entryCodec from "./session-entry-json.js";
import { deriveSessionPredicateColumns } from "./session-predicate-columns.js";

let database: DatabaseSync;
const cutoff = 1_000;

beforeEach(() => {
  database = new DatabaseSync(":memory:");
  for (const table of ["session_nodes", "conversations", "session_windows"]) {
    const ddl = OPENCLAW_AGENT_SCHEMA_SQL.match(
      new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\([\\s\\S]*?\\) STRICT;`),
    )?.[0];
    if (!ddl) {
      throw new Error(`Missing canonical fixture table ${table}`);
    }
    database.exec(ddl);
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  database.close();
});

function addNode(id: string, metadata: Record<string, unknown> = {}, raw?: string) {
  const key = `agent:main:${id}`;
  const entryJson = raw ?? JSON.stringify({ sessionId: id, updatedAt: 1, ...metadata });
  const predicates = deriveSessionPredicateColumns(entryJson);
  database
    .prepare(
      "INSERT INTO session_nodes (session_key,current_session_id,entry_json,updated_at,session_started_at,has_optional_references) VALUES (?,?,?,1,?,?)",
    )
    .run(key, id, entryJson, predicates.session_started_at, predicates.has_optional_references);
  addWindow(key, id);
  return { key };
}

function addWindow(key: string, id: string, updatedAt = 1, transcriptAt: number | null = 1) {
  database
    .prepare(
      "INSERT INTO session_windows (session_id,session_key,created_at,updated_at,transcript_updated_at) VALUES (?,?,1,?,?)",
    )
    .run(id, key, updatedAt, transcriptAt);
}

function protect(beforeMs = cutoff, liveSessionKeys: ReadonlySet<string> = new Set()) {
  return readSessionColdStorageProtection({ db: database }, beforeMs, liveSessionKeys);
}

function expectProtection(ids: string[], beforeMs = cutoff, liveKeys: string[] = []) {
  expect(protect(beforeMs, new Set(liveKeys))).toEqual(new Set(ids));
}

function checkpoint(sessionId: string, before = sessionId, after = sessionId) {
  return { sessionId, preCompaction: { sessionId: before }, postCompaction: { sessionId: after } };
}

it("selects live, marked, and recent windows without preserving idle history", () => {
  const idle = addNode("idle", { archivedAt: 2, pinnedAt: 3 });
  for (let i = 0; i < 1_000; i++) {
    addWindow(idle.key, `history-${i}`, cutoff - 1, i % 2 === 0 ? null : cutoff - 1);
  }
  addWindow(idle.key, "recent-history", cutoff, null);
  addWindow(idle.key, "recent-transcript", cutoff - 1, cutoff);
  const live = addNode("live-history");
  addWindow(live.key, "running-history", cutoff - 1, null);
  const protectedNode = addNode("busy", { resumeAfterRestart: {} });
  addWindow(protectedNode.key, "old-busy-history", cutoff - 1, null);
  for (const column of ["updated_at", "last_activity_at", "last_interaction_at"]) {
    addNode(column, { updatedAt: column === "updated_at" ? cutoff : 1 });
    database
      .prepare(`UPDATE session_nodes SET ${column} = ? WHERE current_session_id = ?`)
      .run(cutoff, column);
  }
  const expected = new Set([
    "recent-history",
    "recent-transcript",
    "live-history",
    "running-history",
    "busy",
    "old-busy-history",
    "updated_at",
    "last_activity_at",
    "last_interaction_at",
  ]);
  expect(protect(cutoff, new Set([live.key]))).toEqual(expected);
});

it("retains explicit cross-generation references without treating archive or pin as activity", () => {
  addNode("idle", {
    archivedAt: 2,
    pinnedAt: 3,
    previousSessionId: "previous",
    usageFamilySessionIds: ["idle", "usage"],
    compactionCheckpoints: [checkpoint("checkpoint", "before", "after")],
  });
  expectProtection(["previous", "checkpoint", "before", "after"]);
});

it("lets idle runs of an active rotating session cool despite usage-family lineage", () => {
  const runs = Array.from({ length: 50 }, (_, i) => `run-${i}`);
  const { key } = addNode("cron", {
    previousSessionId: "run-49",
    usageFamilySessionIds: [...runs, "cron"],
  });
  for (const id of runs) {
    addWindow(key, id);
  }
  database.prepare("UPDATE session_nodes SET last_activity_at = ?").run(cutoff);
  expectProtection(["cron", "run-49"]);
  expect(
    readSessionColdStorageProtection({ db: database }, cutoff, new Set(), ["run-0", "run-49"]),
  ).toEqual(new Set(["cron", "run-49"]));
});

it("does not let legacy checkpoint self-references protect an idle current window", () => {
  addNode("idle", {
    compactionCheckpoints: [checkpoint("idle"), checkpoint("idle", "older-generation")],
  });
  expectProtection(["older-generation"]);
  database
    .prepare("UPDATE session_nodes SET last_activity_at = ? WHERE current_session_id = ?")
    .run(cutoff, "idle");
  expectProtection(["idle", "older-generation"]);
});

it.each([
  "not-json",
  "{}",
  '{"sessionId":"other","updatedAt":1}',
  '{"sessionId":"corrupt","updatedAt":2}',
])("fails closed for unreadable or mismatched node metadata (%s)", (raw) => {
  const { key } = addNode("corrupt", {}, raw);
  addWindow(key, "old-corrupt-window");
  addNode("unrelated-idle");
  expectProtection(["corrupt", "old-corrupt-window"]);
});

it("preserves the zero fallback for a null transcript timestamp", () => {
  const { key } = addNode("negative-time");
  database
    .prepare("UPDATE session_nodes SET updated_at = -1, entry_json = ?")
    .run(JSON.stringify({ sessionId: "negative-time", updatedAt: -1 }));
  database
    .prepare("UPDATE session_windows SET updated_at = -1, transcript_updated_at = NULL")
    .run();
  addWindow(key, "old-nonnull", -1, -1);
  addWindow(key, "null-history", -1, null);
  expectProtection(["negative-time", "null-history"], 0);
});

it.each([false, true])(
  "protects owned queued inputs and ignores inert rows with consumption column=%s",
  (consumption) => {
    for (const id of ["queued", "interrupted", "unowned", "consumed"]) {
      addNode(id);
    }
    database.exec(`CREATE TABLE session_pending_inputs (
      session_key TEXT, session_id TEXT, state TEXT${consumption ? ", consumed_event_id TEXT" : ""}
    )`);
    database.exec(
      "INSERT INTO session_pending_inputs (session_key,session_id,state) VALUES ('agent:main:queued','queued','queued'),('agent:main:interrupted','interrupted','interrupted'),('agent:main:unowned','unowned','queued')",
    );
    if (consumption) {
      database.exec(
        "INSERT INTO session_pending_inputs VALUES ('agent:main:consumed','consumed','queued','event')",
      );
    }
    expectProtection(["queued"], cutoff, ["agent:main:queued"]);
  },
);

it("checks selected windows against their owners and all cross-generation references", () => {
  const busy = addNode("marked", { resumeAfterRestart: {} });
  addWindow(busy.key, "busy-history");
  const invalid = addNode("invalid", {}, "not-json");
  addWindow(invalid.key, "invalid-history");
  addNode("reference-owner", { previousSessionId: "referenced-history" });
  const idle = addNode("idle");
  addWindow(idle.key, "referenced-history");
  addWindow(idle.key, "idle-history");
  addWindow(idle.key, "recent-history", cutoff);
  const expected = ["busy-history", "invalid-history", "referenced-history", "recent-history"];
  const selected = [...expected, "idle-history"];
  for (let i = 0; i < 100; i++) {
    addNode(`unrelated-${i}`);
  }
  const parse = vi.spyOn(entryCodec, "parseCanonicalSqliteSessionEntry");
  const narrowed = readSessionColdStorageProtection({ db: database }, cutoff, new Set(), selected);
  expect(selected.filter((id) => narrowed.has(id))).toEqual(expected);
  expect(parse).toHaveBeenCalledTimes(4);
});

it("uses admitted reference facts while retaining invalid and trimmed current IDs", () => {
  addNode("current");
  addNode(" padded ");
  addNode("\ttabbed\t");
  for (let i = 0; i < 100; i++) {
    addNode(`unrelated-${i}`);
  }
  database.exec("UPDATE session_nodes SET entry_valid = 1");
  addNode("reference-owner", { previousSessionId: "historical" });
  addNode("invalid", {}, "not-json");
  const parse = vi.spyOn(entryStatus, "parseSessionEntryJson");
  const work = trackSqliteStatementExecutions(database, ["nodes"], (sql) =>
    sql.includes('from "session_nodes"') ? "nodes" : null,
  );
  try {
    expect(readSessionAdmissionProtectionKeys({ db: database }, [])).toEqual(new Set());
    expect(work.counts.nodes).toBe(0);
    expect(
      readSessionAdmissionProtectionKeys({ db: database }, [
        "current",
        "padded",
        "tabbed",
        "historical",
        "invalid",
      ]),
    ).toEqual(
      new Set([
        "agent:main:current",
        "agent:main: padded",
        "agent:main:\ttabbed",
        "agent:main:reference-owner",
        "agent:main:invalid",
      ]),
    );
    expect(work.rowCounts.nodes).toBe(5);
    expect(parse).toHaveBeenCalledTimes(2);
  } finally {
    work.restore();
  }
});

it("reads each end of a session ID at most once during cold admission", () => {
  const ids = ["ordinary", "!bounded!", "history\u00a0"];
  for (const id of ids) {
    addNode(id);
  }
  database.exec("UPDATE session_nodes SET entry_valid = 1");
  using native = new DatabaseSync(":memory:");
  const unicode = native.prepare("SELECT unicode(?) AS code");
  let inspections = 0;
  database.function("unicode", { deterministic: true }, (value) => {
    inspections++;
    return unicode.get(value)?.code ?? null;
  });

  const keys = readSessionAdmissionProtectionKeys({ db: database }, ["history"]);

  expect(keys).toEqual(new Set(["agent:main:history"]));
  expect(inspections).toBeLessThanOrEqual(2 * ids.length);
});

it("filters valid unreferenced nodes in SQL and skips JSON parsing when entry_json is unneeded", () => {
  for (let i = 0; i < 100; i++) {
    addNode(`unrelated-old-${i}`);
  }
  const recent = addNode("recent-valid");
  const marked = addNode("marked-valid", { resumeAfterRestart: {} });
  addWindow(marked.key, "marked-history");
  const escaped = addNode(
    "escaped-marked",
    {},
    '{"sessionId":"escaped-marked","updatedAt":1,"resum\\u0065AfterRestart":{}}',
  );
  addWindow(escaped.key, "escaped-history");
  database.exec("UPDATE session_nodes SET entry_valid = 1");
  database
    .prepare("UPDATE session_nodes SET last_activity_at = ? WHERE session_key = ?")
    .run(cutoff, recent.key);
  addNode("reference-owner", { previousSessionId: "referenced-old" });
  const invalid = addNode("invalid-node", {}, "not-json");
  addWindow(invalid.key, "invalid-history");

  const parse = vi.spyOn(entryCodec, "parseCanonicalSqliteSessionEntry");
  const work = trackSqliteStatementExecutions(database, ["nodes"], (sql) =>
    sql.includes('from "session_nodes"') ? "nodes" : null,
  );
  try {
    expectProtection([
      "recent-valid",
      "marked-valid",
      "marked-history",
      "escaped-marked",
      "escaped-history",
      "referenced-old",
      "invalid-node",
      "invalid-history",
    ]);
    // 100 old valid rows are skipped by SQL; recent-valid skips JSON parsing.
    expect(work.rowCounts.nodes).toBe(5);
    expect(parse).toHaveBeenCalledTimes(4);
  } finally {
    work.restore();
  }
});
