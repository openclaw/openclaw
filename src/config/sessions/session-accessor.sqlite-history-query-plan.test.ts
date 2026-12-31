import { DatabaseSync, type StatementSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { trackSqliteStatementExecutions } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { makeAgentAssistantMessage } from "../../agents/test-helpers/agent-message-fixtures.js";
import { createReadonlySessionHistoryReader } from "../../gateway/session-history-readonly-reader.js";
import { clearNodeSqliteKyselyCacheForDatabase } from "../../infra/kysely-sync.js";
import { runSqliteReadSnapshotSync } from "../../infra/sqlite-transaction.js";
import {
  OpenClawAgentDatabaseReadOnlyScope,
  withScopedOpenClawAgentDatabaseReadOnly,
} from "../../state/openclaw-agent-db-readonly-scope.js";
import {
  closeOpenClawAgentDatabaseByPathAsync,
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
  type OpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import { requireNativeSqliteDatabase } from "../../test-utils/native-sqlite.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../runtime-snapshot.js";
import {
  appendTranscriptEvent,
  appendTranscriptMessage,
  waitForSessionTranscriptProjection,
  type SessionTranscriptReadScope,
} from "./session-accessor.js";
import { readSessionTranscriptCompactionPlanInTransaction } from "./session-accessor.sqlite-active-context-read.js";
import { readSessionTranscriptBoundedActiveContextCore } from "./session-accessor.sqlite-active-context.js";
import { readRecentSessionTranscriptHistoryEvents } from "./session-accessor.sqlite-history-events.test-support.js";
import {
  insertSyntheticHistory,
  historyActivity,
  clearHistoryNavigation,
  persistHistory,
  useHistoryEventScope,
} from "./session-accessor.sqlite-history.test-support.js";
import { selectTranscriptAppendState } from "./session-accessor.sqlite-transcript-state.queries.js";
import { waitForSessionTranscriptIndexReconcile } from "./session-transcript-reconcile.js";
import { transcriptMessage } from "./transcript-message.test-support.js";

const fixtureScope = useHistoryEventScope();
beforeEach(() => setRuntimeConfigSnapshot({}));
afterEach(clearRuntimeConfigSnapshot);

async function seedHistory(sessionId: string) {
  const scope = {
    ...fixtureScope,
    sessionId,
    sessionKey: `agent:main:${sessionId}`,
  };
  await seedTranscript(scope);
  const database = openOpenClawAgentDatabase({ agentId: scope.agentId, env: scope.env });
  return { scope, database };
}

async function seedTranscript(scope: Parameters<typeof persistHistory>[0]) {
  await persistHistory(scope, [transcriptMessage("seed", null, { role: "user", content: "seed" })]);
}

function expectPage(
  page: ReturnType<typeof readRecentSessionTranscriptHistoryEvents>,
  ids: string[],
  firstSequence: number,
  totalMessages: number,
) {
  expect(page.totalMessages).toBe(totalMessages);
  expect(page.events.map(({ seq, event }) => [seq, event])).toEqual(
    ids.map((id, index) => [firstSequence + index, expect.objectContaining({ id })]),
  );
}

type ObservedQuery = { columns: string[]; expandedSQL: string };

function observeQueries(nativeDb: ReturnType<typeof requireNativeSqliteDatabase>) {
  const prototype: StatementSync = Object.getPrototypeOf(nativeDb.prepare("SELECT 1"));
  const statements = new Map<StatementSync, ObservedQuery>();
  const observers = (["all", "get", "iterate"] as const).map((method) => {
    const original = prototype[method];
    return vi.spyOn(prototype, method).mockImplementation(
      new Proxy(original, {
        apply(invoke, statement: StatementSync, args) {
          const result = Reflect.apply(invoke, statement, args);
          statements.set(statement, {
            columns: statement.columns().map(({ name }) => name),
            expandedSQL: statement.expandedSQL,
          });
          return result;
        },
      }),
    );
  });
  return {
    statements,
    restore: () => observers.forEach((observer) => observer.mockRestore()),
    plans: (selected: Iterable<ObservedQuery> = statements.values()) =>
      [...selected].flatMap(({ expandedSQL }) =>
        nativeDb
          .prepare(`EXPLAIN QUERY PLAN ${expandedSQL}`)
          .all()
          .map(({ detail }) => detail),
      ),
  };
}

function readHistoryWithQueryPlans(
  database: OpenClawAgentDatabase,
  scope: SessionTranscriptReadScope,
) {
  const nativeDb = requireNativeSqliteDatabase(database.db);
  clearNodeSqliteKyselyCacheForDatabase(nativeDb);
  const observed = observeQueries(nativeDb);
  let page: ReturnType<typeof readRecentSessionTranscriptHistoryEvents>;
  try {
    page = readRecentSessionTranscriptHistoryEvents(scope, {
      maxMessages: 20,
      maxLines: 20,
      maxBytes: 1_000_000,
    });
  } finally {
    observed.restore();
  }
  const select = (matches: (columns: string[]) => boolean) =>
    [...observed.statements.values()].filter(({ columns }) => matches(columns));
  const markers = select((columns) => columns.includes("following_message_position"));
  const anchors = select(
    (columns) => columns.length === 2 && columns.includes("event_id") && columns.includes("seq"),
  );
  const searches = (statements: ObservedQuery[]) =>
    observed
      .plans(statements)
      .filter((detail) => typeof detail === "string" && detail.startsWith("SEARCH "));
  expect(markers.length).toBeLessThanOrEqual(1);
  return { page, drivingSearch: searches(markers)[0], anchorSearches: searches(anchors) };
}

it("plans compaction beyond the function argument limit without losing transcript rows", async () => {
  const { scope, database } = await seedHistory("long-compaction");
  const eventCount = 150_001;
  insertSyntheticHistory(database, scope.sessionId, eventCount - 1);
  let selected = 0;
  const plan = runSqliteReadSnapshotSync(database.db, () =>
    readSessionTranscriptCompactionPlanInTransaction(database, scope, {
      compaction: true,
      onRead: (_projection, rows) => {
        // The header occupies sequence zero, followed by the seed and appended events.
        selected = rows.length;
        expect(rows.every((row, index) => row.rawSeq === index)).toBe(true);
      },
    }),
  );
  expect(selected).toBe(eventCount + 1);
  expect(plan.totalEvents).toBe(eventCount);
  expect(plan.truncated).toBe(false);
  expect(plan.activeLeafEntryId).toBe(`synthetic-message-${eventCount}`);
});

it.each([false, true])("keeps history marker reads selective (analyzed=%s)", async (analyzed) => {
  const { scope, database } = await seedHistory("history-events-test");
  const sibling = (sessionId: string) => ({
    ...scope,
    sessionId,
    sessionKey: `agent:main:${sessionId}`,
  });
  const denseScope = sibling("dense-marker-history");
  const plainScope = sibling("plain-message-history");
  const compactionScope = sibling("dense-compaction-history");
  for (const target of [denseScope, plainScope, compactionScope]) {
    await seedTranscript(target);
  }
  const messageCount = 10_000;
  insertSyntheticHistory(database, scope.sessionId, messageCount);
  insertSyntheticHistory(database, denseScope.sessionId, messageCount, true, "custom_message");
  insertSyntheticHistory(database, plainScope.sessionId, messageCount);
  insertSyntheticHistory(database, compactionScope.sessionId, messageCount / 2, true);
  await appendTranscriptEvent(scope, {
    type: "compaction",
    id: "rare-marker",
    parentId: `synthetic-message-${messageCount + 1}`,
    summary: "sparse history marker",
  });
  if (analyzed) {
    await waitForSessionTranscriptIndexReconcile(scope);
    database.db.exec("ANALYZE");
  }
  const { drivingSearch } = readHistoryWithQueryPlans(database, scope);
  expect(drivingSearch).toMatch(/\(session_id=\? AND event_type=\?/u);

  const branchIds = Array.from({ length: 20 }, (_, index) => `branch-message-${index}`);
  async function readBranch(target: typeof scope, type: "compaction" | "custom_message") {
    const markerId = `${type}-branch-marker`;
    await appendTranscriptEvent(target, {
      type,
      id: markerId,
      parentId: "seed",
      ...(type === "compaction"
        ? { summary: "Current branch marker" }
        : { customType: "synthetic-notice", content: "Current branch marker", display: true }),
    });
    await persistHistory(
      target,
      branchIds.map((id, index) =>
        transcriptMessage(id, index === 0 ? markerId : branchIds[index - 1]!, {
          role: index % 2 === 0 ? "user" : "assistant",
          content: id,
        }),
      ),
    );
    await waitForSessionTranscriptProjection(target);
    if (analyzed) {
      await waitForSessionTranscriptIndexReconcile(scope);
      database.db.exec("ANALYZE");
    }
    return readHistoryWithQueryPlans(database, target);
  }

  for (const [target, type, search] of [
    [denseScope, "custom_message", /^SEARCH active .*\(session_id=\?/u],
    [plainScope, "compaction", /\(session_id=\? AND event_type=\?/u],
  ] as const) {
    const branch = await readBranch(target, type);
    expectPage(branch.page, branchIds, 3, 22);
    expect(branch.drivingSearch).toMatch(search);
  }
});

it.each([false, true])(
  "looks up background dependency payloads by exact sequence (analyzed=%s)",
  async (analyzed) => {
    const { scope, database } = await seedHistory("bounded-dependencies");
    const messageCount = 2_000;
    insertSyntheticHistory(database, scope.sessionId, messageCount);
    await appendTranscriptEvent(scope, {
      type: "custom",
      id: "unrelated",
      parentId: `synthetic-message-${messageCount + 1}`,
      customType: "synthetic.unrelated",
      data: {},
    });
    await persistHistory(scope, [
      transcriptMessage("excluded-input", "unrelated", {
        role: "user",
        content: "Excluded",
        excludeFromContext: true,
      }),
    ]);
    await appendTranscriptMessage(scope, {
      eventId: "pending-result",
      message: {
        ...makeAgentAssistantMessage({
          provider: "openclaw",
          model: "automation-result",
          content: [{ type: "text", text: "Required background result" }],
        }),
        excludeFromContext: true,
        openclawModelPlacement: "pending",
      },
    });
    await persistHistory(scope, [
      transcriptMessage("tail", "pending-result", { role: "user", content: "Continue" }),
    ]);
    await waitForSessionTranscriptProjection(scope);
    if (analyzed) {
      await waitForSessionTranscriptIndexReconcile(scope);
      database.db.exec("ANALYZE");
    }
    const nativeDb = requireNativeSqliteDatabase(database.db);
    const nativeJson = new DatabaseSync(":memory:");
    const validJson = nativeJson.prepare("SELECT json_valid(?) AS value");
    const extractJson = nativeJson.prepare("SELECT json_extract(?, ?) AS value");
    let unrelatedTypeReads = 0;
    let emptyTypeReads = 0;
    nativeDb.function("json_extract", { deterministic: true }, (value, jsonPath) => {
      if (
        jsonPath === "$.type" &&
        typeof value === "string" &&
        value.includes("synthetic.unrelated")
      ) {
        unrelatedTypeReads++;
      }
      if (jsonPath === "$.type" && value === "{}") {
        emptyTypeReads++;
      }
      return extractJson.get(value, jsonPath)?.value ?? null;
    });
    let dependencyProjections = 0;
    nativeDb.function("json_valid", { deterministic: true }, (value) => {
      if (typeof value === "string" && value.includes('"pending-result"')) {
        dependencyProjections++;
      }
      return validJson.get(value)?.value ?? 0;
    });
    clearNodeSqliteKyselyCacheForDatabase(nativeDb);
    const observed = observeQueries(nativeDb);
    try {
      let full: ReturnType<typeof readSessionTranscriptBoundedActiveContextCore> | undefined;
      nativeDb.exec("SAVEPOINT active_fact_coverage");
      try {
        for (const coverage of ["full", "partial", "none"] as const) {
          if (coverage !== "full") {
            nativeDb
              .prepare(
                coverage === "partial"
                  ? `DELETE FROM session_transcript_active_event_facts WHERE session_id = ?
                    AND seq = (SELECT seq FROM transcript_event_identities
                      WHERE session_id = ? AND event_id = 'pending-result')`
                  : "DELETE FROM session_transcript_active_event_facts WHERE session_id = ?",
              )
              .run(
                ...(coverage === "partial"
                  ? [scope.sessionId, scope.sessionId]
                  : [scope.sessionId]),
              );
          }
          dependencyProjections = 0;
          unrelatedTypeReads = 0;
          emptyTypeReads = 0;
          const context = runSqliteReadSnapshotSync(nativeDb, () =>
            readSessionTranscriptBoundedActiveContextCore(scope, {
              maxEvents: 1,
              maxBytes: 16_384,
              transaction: database,
            }),
          );
          expect(context.events.slice(1)).toMatchObject([{ id: "pending-result" }, { id: "tail" }]);
          full ??= context;
          expect(context).toEqual(full);
          expect(dependencyProjections).toBe(coverage === "full" ? 0 : 1);
          if (coverage !== "none") {
            expect(emptyTypeReads).toBe(0);
            expect(unrelatedTypeReads).toBeLessThanOrEqual(1);
          }
        }
      } finally {
        nativeDb.exec("ROLLBACK TO active_fact_coverage; RELEASE active_fact_coverage");
      }
      const dependencies = [...observed.statements.values()].filter(({ columns }) =>
        columns.includes("navigation_json"),
      );
      expect(dependencies.length).toBeGreaterThanOrEqual(1);
      const eventSearches = observed
        .plans(dependencies)
        .filter((detail) => typeof detail === "string" && detail.startsWith("SEARCH event "));
      expect(eventSearches.length).toBeGreaterThan(0);
      for (const search of eventSearches) {
        expect(search).toMatch(/\(session_id=\? AND seq=\?\)/u);
      }
      expect(observed.plans(dependencies)).toContainEqual(
        expect.stringMatching(/SEARCH facts USING PRIMARY KEY \(session_id=\? AND seq=\?\)/u),
      );
    } finally {
      observed.restore();
      await closeOpenClawAgentDatabaseByPathAsync(database.path);
      nativeJson.close();
    }
  },
);

it("reads only appended metadata for a warm marker-heavy page and quoted messages", async () => {
  const { scope, database } = await seedHistory("incremental-history");
  insertSyntheticHistory(database, scope.sessionId, 2_000, true);
  runOpenClawAgentWriteTransaction(
    (writeDatabase) => clearHistoryNavigation(writeDatabase, scope.sessionId),
    { agentId: database.agentId, path: database.path },
  );
  const limits = { maxMessages: 3, maxLines: 3, maxBytes: 64 * 1024 };
  const target = {
    transcript: { ...scope, sessionFile: scope.sessionKey, storePath: database.path },
    database: { agentId: database.agentId, path: database.path },
  };
  const owner = new OpenClawAgentDatabaseReadOnlyScope();
  const reader = createReadonlySessionHistoryReader(target);
  const readPage = () =>
    owner.run(target.database, () =>
      reader.readHistoryEventPage({ ...limits, offset: 0, recentAtHead: limits }),
    );
  const readMessage = (id: string, currentOnly = false) =>
    owner.run(target.database, () =>
      reader.readSessionMessageByIdAsync(
        target.transcript,
        id,
        currentOnly ? { currentOnly, maxBytes: limits.maxBytes } : undefined,
      ),
    );
  try {
    expect(readPage().totalMessages).toBe(4_001);
    await persistHistory(scope, [
      transcriptMessage("new-tail", "synthetic-message-4001", {
        role: "assistant",
        content: "New reply",
      }),
    ]);
    const retained = owner.run(target.database, () =>
      withScopedOpenClawAgentDatabaseReadOnly(({ db }) => db, target.database),
    );
    if (!retained.found) {
      throw new Error("Expected the retained history reader");
    }
    const nativeDb = requireNativeSqliteDatabase(retained.value);
    const observed = observeQueries(nativeDb);
    const counter = trackSqliteStatementExecutions(nativeDb, ["read"], () => "read");
    try {
      const page = readPage();
      expectPage(
        page,
        ["synthetic-boundary-4000", "synthetic-message-4001", "new-tail"],
        4_000,
        4_002,
      );
      for (const seq of [3, 1_999, 3_999]) {
        expect(await readMessage(`synthetic-message-${seq}`)).toMatchObject({
          found: true,
          seq,
          message: { content: "synthetic" },
        });
      }
      expect(await readMessage("synthetic-boundary-2000")).toMatchObject({
        found: true,
        seq: 2_000,
      });
      expect(counter.rowCounts.read).toBeGreaterThan(3);
      expect(counter.rowCounts.read).toBeLessThan(100);
    } finally {
      counter.restore();
      observed.restore();
    }
    const searches = observed.plans();
    expect(searches).toContainEqual(
      expect.stringMatching(/SEARCH event .*\(session_id=\? AND seq>\? AND seq<\?\)/u),
    );
    await appendTranscriptEvent(scope, {
      type: "custom_message",
      id: "branch",
      parentId: "seed",
      customType: "notice",
      content: "Different active branch",
      display: true,
    });
    await waitForSessionTranscriptProjection(scope);
    expectPage(readPage(), ["seed", "branch"], 1, 2);
    expect(await readMessage("synthetic-boundary-2000", true)).toMatchObject({ found: false });
  } finally {
    owner.close();
  }
});

it("looks up nested activity anchors without scanning unrelated transcript identities", async () => {
  const { scope, database } = await seedHistory("history-anchors");
  insertSyntheticHistory(database, scope.sessionId, 2_000);
  const anchors = ["seed", "seed", "missing"];
  await persistHistory(
    scope,
    anchors.map((afterEntryId, index) => ({
      eventId: `activity-${index}`,
      parentId: index === 0 ? "synthetic-message-2001" : `activity-${index - 1}`,
      message: historyActivity({
        afterEntryId,
        startOrder: index,
        toolCallId: `tool-${index}`,
      }),
    })),
  );
  const { page, anchorSearches } = readHistoryWithQueryPlans(database, scope);
  expect(
    page.events.slice(-3).map(({ displayPosition }) => displayPosition?.activity?.afterRawSeq),
  ).toEqual([1, 1, undefined]);
  expect(anchorSearches).toHaveLength(1);
  expect(anchorSearches[0]).toMatch(/\(session_id=\? AND event_id=\?\)/u);
});

it("probes the append parent without transcript event statistics", async () => {
  const { scope, database } = await seedHistory("append-parent-plan");
  insertSyntheticHistory(database, scope.sessionId, 200);
  database.db.exec("ANALYZE");
  database.db.exec("DELETE FROM sqlite_stat1");
  const stat = database.db.prepare("INSERT INTO sqlite_stat1 (tbl, idx, stat) VALUES (?, ?, ?)");
  for (const [idx, value] of [
    ["sqlite_autoindex_transcript_event_identities_1", "6284704 251 1"],
    ["idx_agent_transcript_event_identity_sequence", "6284704 251 1"],
    ["idx_agent_transcript_event_sequence", "6284704 251 48 1"],
  ] as const) {
    stat.run("transcript_event_identities", idx, value);
  }
  database.db.exec("ANALYZE sqlite_schema");
  const { sql, parameters } = selectTranscriptAppendState(database, scope, true).compile();
  const plan = database.db
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all(...(parameters as string[]))
    .map(({ detail }) => String(detail));
  expect(plan).not.toContainEqual(expect.stringMatching(/TEMP B-TREE/u));
  expect(plan).toContainEqual(
    expect.stringMatching(/^SEARCH te USING INDEX \S+ \(session_id=\? AND seq=\?\)$/u),
  );
});
