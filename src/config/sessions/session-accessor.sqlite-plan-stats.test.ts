import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  applyTranscriptPlanStatistics,
  captureTranscriptSql,
  seedTranscriptPlanStatsFixture,
} from "../../../test/helpers/transcript-plan-stats.js";
import { SOURCE_PAGE_MAX_MESSAGES } from "../../gateway/session-transcript-source-pages.js";
import { runSqliteReadSnapshotSync } from "../../infra/sqlite-transaction.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { requireNativeSqliteDatabase } from "../../test-utils/native-sqlite.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { readSessionTranscriptBoundedActiveContextCore } from "./session-accessor.sqlite-active-context.js";
import { withRecentSessionTranscriptActiveEventsInSnapshot } from "./session-accessor.sqlite-active-events-read.js";
import { readSessionTranscriptSourcePageFromProjection } from "./session-accessor.sqlite-history-source.js";
import {
  readCurrentProjectionSnapshot,
  type CurrentTranscriptProjection,
} from "./session-accessor.sqlite-projection-read.js";
import { readPreviousIndexedTranscriptEventSync } from "./session-accessor.sqlite-suffix-read.js";
import { readTranscriptVisibleTailEntryIdInTransaction } from "./session-accessor.sqlite-transcript-parent.js";

const dirs = useSessionStoreTempDirs(afterAll, "transcript-plan-stats-");
let database: ReturnType<typeof openOpenClawAgentDatabase>;
let db: ReturnType<typeof requireNativeSqliteDatabase>;
let projection: CurrentTranscriptProjection;
const scope = {
  agentId: "synthetic",
  sessionId: "long",
  sessionKey: "agent:synthetic:long",
  env: {} as NodeJS.ProcessEnv,
};
beforeAll(() => {
  scope.env = { ...process.env, OPENCLAW_STATE_DIR: dirs.make() };
  database = openOpenClawAgentDatabase({ agentId: scope.agentId, env: scope.env });
  db = requireNativeSqliteDatabase(database.db);
  seedTranscriptPlanStatsFixture(db);
  readCurrentProjectionSnapshot(database, scope, (value) => {
    projection = value;
  });
});

function expectActiveProbes(read: () => unknown, select: (columns: string[]) => boolean) {
  const { result, queries } = captureTranscriptSql(db, read);
  const selected = queries.filter((query) => select(query.columns));
  expect(selected.length).toBeGreaterThan(0);
  for (const query of selected) {
    const plan = db
      .prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
      .all()
      .map((row) => String(row.detail));
    expect(plan.find((detail) => detail.startsWith("SEARCH "))).toMatch(/^SEARCH active /u);
    expect(plan).toContainEqual(
      expect.stringMatching(/^SEARCH event .*\(session_id=\? AND seq=\?\)/u),
    );
    expect(plan).not.toContain("USE TEMP B-TREE FOR ORDER BY");
  }
  return result;
}

describe.each(["none", "analyzed", "team"] as const)("%s statistics", (state) => {
  beforeAll(() => applyTranscriptPlanStatistics(db, state));
  it("looks up a full source page by session and event ID", () => {
    const messageIds = [
      "event-19999",
      "event-19991",
      "event-19999",
      ...Array.from({ length: SOURCE_PAGE_MAX_MESSAGES - 3 }, (_, index) => `missing-${index}`),
    ];
    const { result, queries } = captureTranscriptSql(db, () =>
      readSessionTranscriptSourcePageFromProjection(projection, {
        mode: "page",
        includeOffPathMessages: true,
        messageIds,
      }),
    );
    expect(result).toMatchObject({ events: [{ eventSeq: 19991 }, { eventSeq: 19999 }] });
    expect(result).not.toHaveProperty("nextCursor");
    const lookups = queries.filter(
      ({ sql, columns }) =>
        columns.length === 1 && columns[0] === "seq" && sql.includes("transcript_event_identities"),
    );
    expect(lookups).toHaveLength(1);
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${lookups[0]!.sql}`).all();
    expect(plan).toContainEqual(
      expect.objectContaining({
        detail: expect.stringMatching(/\(session_id=\? AND event_id=\?\)/u),
      }),
    );
  });

  it.each([
    ["long", 3],
    ["dense", 9998],
  ] as const)("reads the latest boundary payload by sequence in %s", (sessionId, boundaryCount) => {
    const { result, queries } = captureTranscriptSql(db, () =>
      runSqliteReadSnapshotSync(database.db, () =>
        readSessionTranscriptBoundedActiveContextCore(
          { ...scope, sessionId, sessionKey: `agent:synthetic:${sessionId}` },
          { maxEvents: 20, maxBytes: 100000, transaction: database },
        ),
      ),
    );
    expect(result).toMatchObject({ boundaryCount, totalEvents: 20000 });
    const boundaries = queries.filter(({ columns }) => columns.includes("boundary_count"));
    expect(boundaries).toHaveLength(1);
    const plan = db
      .prepare(`EXPLAIN QUERY PLAN ${boundaries[0]!.sql}`)
      .all()
      .map((row) => String(row.detail));
    expect(plan).toContainEqual(
      expect.stringMatching(/^SEARCH event .*\(session_id=\? AND seq=\?\)/u),
    );
    expect(plan).not.toContainEqual(expect.stringMatching(/^SEARCH event .*\(session_id=\?\)/u));
  });
  it("checks only unresolved dependency identities by sequence", () => {
    db.exec("SAVEPOINT dependency_probes");
    try {
      db.exec(`INSERT INTO session_transcript_active_event_facts
        (session_id, seq, serialized_bytes, dependency_navigation_json)
        SELECT session_id, seq, coalesce(event_utf8_bytes, octet_length(event_json)) + 1, '{}'
        FROM transcript_events JOIN transcript_event_identities USING (session_id, seq)
        WHERE session_id = 'long' AND event_type = 'message'`);
      const { result, queries } = captureTranscriptSql(db, () =>
        readSessionTranscriptBoundedActiveContextCore(scope, {
          maxEvents: 20,
          maxBytes: 100000,
          transaction: database,
        }),
      );
      expect(result).toMatchObject({ boundaryCount: 3, totalEvents: 20000 });
      const dependencies = queries.filter(
        ({ columns }) => columns.includes("event_seq") && columns.includes("navigation_json"),
      );
      expect(dependencies).toHaveLength(1);
      const sql = dependencies[0]!.sql;
      const plan = db
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all()
        .map((row) => String(row.detail));
      expect(plan).toContainEqual(
        expect.stringMatching(
          /^SEARCH transcript_event_identities .*\(session_id=\? AND seq=\?\)/u,
        ),
      );

      const probes: string[] = [];
      db.function("observe_dependency_type", (type) => {
        probes.push(String(type));
        return type;
      });
      db.exec(`CREATE TEMP VIEW transcript_event_identities AS
        SELECT session_id, seq, event_id, observe_dependency_type(event_type) AS event_type
        FROM main.transcript_event_identities`);
      expect(db.prepare(sql).all()).toHaveLength(2);
      expect(probes).toContain("reset");
      expect(probes).not.toContain("message");
    } finally {
      db.exec("ROLLBACK TO dependency_probes; RELEASE dependency_probes");
    }
  });
  it("reads a recent active tail without scanning or sorting payloads", () => {
    expect(
      expectActiveProbes(
        () =>
          withRecentSessionTranscriptActiveEventsInSnapshot(projection, 3, (visit) => {
            const events: unknown[] = [];
            visit((event) => events.push(event));
            return events;
          }),
        (columns) => columns.includes("event_zstd"),
      ),
    ).toMatchObject([{ id: "event-19999" }, { id: "event-19998" }, { id: "event-19997" }]);
  });
  it("reads the visible append parent with one payload probe", () => {
    expect(
      expectActiveProbes(
        () =>
          readTranscriptVisibleTailEntryIdInTransaction(database, scope.sessionId, "event-19999"),
        (columns) => columns.length === 1 && columns.includes("event_json"),
      ),
    ).toBe("event-19999");
  });
  it("selects the previous indexed position before reading its payload", () => {
    for (const before of [3, 10000, 19998]) {
      expect(
        expectActiveProbes(
          () => readPreviousIndexedTranscriptEventSync(scope, before),
          (columns) => columns.includes("seq") && columns.includes("event_json"),
        ),
      ).toMatchObject({ seq: before - 1, event: { id: `event-${before - 1}` } });
    }
    expect(readPreviousIndexedTranscriptEventSync(scope, 0)).toBeUndefined();
    expect(
      readPreviousIndexedTranscriptEventSync(
        { ...scope, sessionId: "dense", sessionKey: "agent:synthetic:dense" },
        10001,
      ),
    ).toMatchObject({ seq: 10000, event: { type: "compaction" } });
    expect(readPreviousIndexedTranscriptEventSync(scope, 10001)).toMatchObject({
      seq: 10000,
      event: { type: "message" },
    });
    db.exec("SAVEPOINT missing_identity");
    try {
      db.prepare("DELETE FROM transcript_event_identities WHERE session_id = ? AND seq = ?").run(
        scope.sessionId,
        19997,
      );
      expect(readPreviousIndexedTranscriptEventSync(scope, 19998)).toMatchObject({
        seq: 19996,
        event: { id: "event-19996" },
      });
    } finally {
      db.exec("ROLLBACK TO missing_identity; RELEASE missing_identity");
    }
  });
});
