import { expect, it } from "vitest";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../infra/kysely-sync.js";
import { runSqliteImmediateTransactionSync } from "../../infra/sqlite-transaction.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import type { TranscriptV2Database } from "../../state/openclaw-agent-transcript-v2-schema.js";
import type { TranscriptEvent } from "./session-accessor.sqlite-contract.js";
import { copySqliteSessionGenerationRows } from "./session-accessor.sqlite-generation-copy.js";
import { deleteSqliteSessionStateRows } from "./session-accessor.sqlite-lifecycle-state.js";
import {
  appendTranscriptEventsInTransaction,
  replaceSqliteTranscriptEventsInTransaction,
  rewriteSqliteTranscriptEventRowsInTransaction,
} from "./session-accessor.sqlite-transcript-store.js";
import { replaceSqliteTranscriptSuffixInTransaction } from "./session-accessor.sqlite-transcript-suffix.js";
import { SqliteTranscriptMutationConflictError } from "./session-mutation-conflict-error.js";
import { loadSessionTranscriptEvents as loadTranscriptEvents } from "./session-transcript-events.js";
import {
  transcriptScope,
  withTranscriptDatabase,
} from "./session-transcript-fixture.test-support.js";
import { messageEvent } from "./transcript-message.test-support.js";

function initialEvents(sessionId: string) {
  return [
    { type: "session", version: 3, id: sessionId },
    messageEvent("question", null, { role: "user", content: "What color?" }),
    messageEvent("answer", "question", { role: "assistant", content: "Blue." }),
  ];
}

function append(
  database: OpenClawAgentDatabase,
  scope: ReturnType<typeof transcriptScope>,
  events: TranscriptEvent[],
  options?: Parameters<typeof appendTranscriptEventsInTransaction>[3],
) {
  runSqliteImmediateTransactionSync(database.db, () =>
    appendTranscriptEventsInTransaction(database, scope, events, options),
  );
}

it("shares V2 fork messages, isolates later appends and keeps the child readable after parent purge", () =>
  withTranscriptDatabase("parent", async ({ database, scope: parent }) => {
    const child = transcriptScope(parent.env, "child", database.path);
    const parentEvents = initialEvents(parent.sessionId);
    const childEvents = initialEvents(child.sessionId);
    append(database, parent, parentEvents, { transcriptStorage: "v2" });
    append(database, child, childEvents, {
      transcriptStorage: "v2",
      transcriptSourceId: parent.sessionId,
    });
    const parentTail = messageEvent("next", "answer", { role: "user", content: "Parent only" });
    const childTail = messageEvent("next", "answer", { role: "user", content: "Child only" });
    append(database, parent, [parentTail]);
    append(database, child, [childTail]);

    expect(await loadTranscriptEvents(parent)).toEqual([...parentEvents, parentTail]);
    expect(await loadTranscriptEvents(child)).toEqual([...childEvents, childTail]);

    const db = getNodeSqliteKysely<TranscriptV2Database & Pick<DB, "transcript_events">>(
      database.db,
    );
    const heads = () =>
      executeSqliteQuerySync(
        database.db,
        db
          .selectFrom("transcript_v2_heads")
          .select(["session_id", "next_seq"])
          .orderBy("session_id"),
      ).rows;
    const cells = () =>
      executeSqliteQuerySync(
        database.db,
        db.selectFrom("transcript_v2_cells").select(["block_id", "seq"]).orderBy("seq"),
      ).rows;
    expect(heads()).toEqual([
      { session_id: child.sessionId, next_seq: 4 },
      { session_id: parent.sessionId, next_seq: 4 },
    ]);
    const stored = cells();
    expect(stored.map((cell) => cell.seq)).toEqual([1, 2, 3, 3]);
    const block = stored[0]?.block_id;
    expect(stored[1]?.block_id).toBe(block);
    const spans = executeSqliteQuerySync(
      database.db,
      db
        .selectFrom("transcript_v2_spans")
        .select(["session_id", "block_id"])
        .where("first_seq", "<=", 1)
        .where("end_seq", ">", 2)
        .orderBy("session_id"),
    ).rows;
    expect(spans).toEqual([
      { session_id: child.sessionId, block_id: block },
      { session_id: parent.sessionId, block_id: block },
    ]);
    const inherited = executeSqliteQuerySync(
      database.db,
      db
        .selectFrom("transcript_events")
        .select(["event_json", "event_zstd"])
        .where("seq", "in", [1, 2]),
    ).rows;
    expect(inherited).toEqual(
      Array.from({ length: 4 }, () => ({ event_json: null, event_zstd: null })),
    );

    runSqliteImmediateTransactionSync(database.db, () =>
      deleteSqliteSessionStateRows(database, parent.sessionId),
    );
    expect(heads()).toEqual([{ session_id: child.sessionId, next_seq: 4 }]);
    expect(cells().map((cell) => cell.seq)).toEqual([1, 2, 3]);
    expect(await loadTranscriptEvents(child)).toEqual([...childEvents, childTail]);
  }));

it("keeps unconfigured transcripts on V1 even when the database contains a V2 session", () =>
  withTranscriptDatabase("v1", async ({ database, scope }) => {
    const v2 = transcriptScope(scope.env, "v2", database.path);
    append(database, v2, initialEvents(v2.sessionId), { transcriptStorage: "v2" });
    const events = initialEvents(scope.sessionId);
    append(database, scope, events);

    const db = getNodeSqliteKysely<TranscriptV2Database>(database.db);
    const heads = executeSqliteQuerySync(
      database.db,
      db.selectFrom("transcript_v2_heads").select("session_id"),
    ).rows;
    expect(heads).toEqual([{ session_id: v2.sessionId }]);
    expect(await loadTranscriptEvents(scope)).toEqual(events);
  }));

it("rewrites one V2 history without changing the fork and can append after replacement", () =>
  withTranscriptDatabase("parent", async ({ database, scope: parent }) => {
    const child = transcriptScope(parent.env, "child", database.path);
    const before = initialEvents(parent.sessionId);
    const fork = initialEvents(child.sessionId);
    append(database, parent, before, { transcriptStorage: "v2" });
    append(database, child, fork, {
      transcriptStorage: "v2",
      transcriptSourceId: parent.sessionId,
    });
    const rewritten = [
      before[0]!,
      messageEvent("replacement", null, { role: "user", content: "Different history" }),
    ];
    runSqliteImmediateTransactionSync(database.db, () =>
      replaceSqliteTranscriptEventsInTransaction(database, parent, rewritten),
    );
    const tail = messageEvent("new-tail", "replacement", {
      role: "assistant",
      content: "New private tail",
    });
    append(database, parent, [tail]);
    expect(await loadTranscriptEvents(parent)).toEqual([...rewritten, tail]);
    expect(await loadTranscriptEvents(child)).toEqual(fork);
  }));

it("does not advance V2 ownership when a duplicate event is rejected", () =>
  withTranscriptDatabase("dedupe", async ({ database, scope }) => {
    const events = initialEvents(scope.sessionId);
    append(database, scope, events, { transcriptStorage: "v2" });
    append(database, scope, [events[1]!]);
    const tail = messageEvent("tail", "answer", { role: "user", content: "After duplicate" });
    append(database, scope, [tail]);
    expect(await loadTranscriptEvents(scope)).toEqual([...events, tail]);
  }));

it("replaces a bounded V2 suffix without changing a sibling's shared messages", () =>
  withTranscriptDatabase("parent", async ({ database, scope: parent }) => {
    const child = transcriptScope(parent.env, "child", database.path);
    const events = initialEvents(parent.sessionId);
    const fork = initialEvents(child.sessionId);
    append(database, parent, events, { transcriptStorage: "v2" });
    append(database, child, fork, {
      transcriptStorage: "v2",
      transcriptSourceId: parent.sessionId,
    });
    runSqliteImmediateTransactionSync(database.db, () =>
      replaceSqliteTranscriptSuffixInTransaction(
        database,
        { ...parent, path: database.path },
        { expectedEvents: events, nextEvents: events.slice(0, 2), persistedPrefixLength: 1 },
      ),
    );
    const tail = messageEvent("replacement", "question", { role: "assistant", content: "Green." });
    append(database, parent, [tail]);
    expect(await loadTranscriptEvents(parent)).toEqual([...events.slice(0, 2), tail]);
    expect(await loadTranscriptEvents(child)).toEqual(fork);
  }));

it("rejects a legacy V2 generation copy before writing navigation-only destination rows", () =>
  withTranscriptDatabase("copy-source", async ({ database, scope }) => {
    append(database, scope, initialEvents(scope.sessionId), { transcriptStorage: "v2" });
    const destination = openOpenClawAgentDatabase({ agentId: "destination", env: scope.env });
    expect(() =>
      copySqliteSessionGenerationRows({
        source: database,
        destination,
        sessionId: scope.sessionId,
        sourceWindowPresent: true,
      }),
    ).toThrow("do not support legacy generation copies");
    const db = getNodeSqliteKysely<Pick<DB, "transcript_events">>(destination.db);
    expect(
      executeSqliteQuerySync(destination.db, db.selectFrom("transcript_events").select("seq")).rows,
    ).toEqual([]);
    expect(await loadTranscriptEvents(scope)).toEqual(initialEvents(scope.sessionId));
  }));

it("rewrites a shared message with logical conflict detection and releases only its owner", () =>
  withTranscriptDatabase("parent", async ({ database, scope: parent }) => {
    const child = transcriptScope(parent.env, "child", database.path);
    const events = initialEvents(parent.sessionId);
    const fork = initialEvents(child.sessionId);
    append(database, parent, events, { transcriptStorage: "v2" });
    append(database, child, fork, {
      transcriptStorage: "v2",
      transcriptSourceId: parent.sessionId,
    });
    const changed = messageEvent("question", null, { role: "user", content: "What time?" });
    const rewrite = () =>
      runSqliteImmediateTransactionSync(database.db, () =>
        rewriteSqliteTranscriptEventRowsInTransaction(
          database,
          { ...parent, path: database.path },
          [{ seq: 1, event: changed, expectedEventJson: JSON.stringify(events[1]) }],
        ),
      );
    rewrite();
    expect(await loadTranscriptEvents(parent)).toEqual([events[0], changed, events[2]]);
    expect(await loadTranscriptEvents(child)).toEqual(fork);
    expect(rewrite).toThrow(SqliteTranscriptMutationConflictError);
    runSqliteImmediateTransactionSync(database.db, () =>
      deleteSqliteSessionStateRows(database, child.sessionId),
    );
    const db = getNodeSqliteKysely<TranscriptV2Database & Pick<DB, "transcript_events">>(
      database.db,
    );
    expect(
      executeSqliteQuerySync(
        database.db,
        db
          .selectFrom("transcript_events")
          .select(["event_json", "event_zstd"])
          .where("session_id", "=", parent.sessionId)
          .where("seq", "=", 1),
      ).rows,
    ).toEqual([{ event_json: null, event_zstd: null }]);
    const cells = () =>
      executeSqliteQuerySync(
        database.db,
        db.selectFrom("transcript_v2_cells").select("seq").orderBy("seq"),
      ).rows;
    expect(cells()).toEqual([{ seq: 1 }, { seq: 2 }]);
    const nextFork = transcriptScope(parent.env, "next-fork", database.path);
    const nextEvents = [
      { type: "session", version: 3, id: nextFork.sessionId },
      changed,
      events[2]!,
    ];
    append(database, nextFork, nextEvents, {
      transcriptStorage: "v2",
      transcriptSourceId: parent.sessionId,
    });
    expect(cells()).toEqual([{ seq: 1 }, { seq: 2 }]);
    expect(await loadTranscriptEvents(nextFork)).toEqual(nextEvents);
    expect(await loadTranscriptEvents(parent)).toEqual([events[0], changed, events[2]]);
  }));

it.each(["cell", "middle", "tail", "spans"] as const)(
  "rejects a V2 history with a missing %s",
  (missing) =>
    withTranscriptDatabase("corrupt", async ({ database, scope }) => {
      append(database, scope, initialEvents(scope.sessionId), { transcriptStorage: "v2" });
      const db = getNodeSqliteKysely<TranscriptV2Database & Pick<DB, "transcript_events">>(
        database.db,
      );
      runSqliteImmediateTransactionSync(database.db, () => {
        if (missing === "cell") {
          executeSqliteQuerySync(
            database.db,
            db.deleteFrom("transcript_v2_cells").where("seq", "=", 1),
          );
        } else if (missing === "spans") {
          executeSqliteQuerySync(
            database.db,
            db.deleteFrom("transcript_v2_spans").where("session_id", "=", scope.sessionId),
          );
        } else {
          executeSqliteQuerySync(
            database.db,
            db
              .deleteFrom("transcript_events")
              .where("session_id", "=", scope.sessionId)
              .where("seq", "=", missing === "middle" ? 1 : 2),
          );
        }
      });
      await expect(loadTranscriptEvents(scope)).rejects.toThrow("Incomplete V2 transcript");
    }),
);
