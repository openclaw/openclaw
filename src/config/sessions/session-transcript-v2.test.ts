import { expect, it } from "vitest";
import { observeSqliteReadSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../infra/kysely-sync.js";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { runSqliteImmediateTransactionSync } from "../../infra/sqlite-transaction.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import type { TranscriptV2Database } from "../../state/openclaw-agent-transcript-v2-schema.js";
import { readSessionTranscriptBoundedActiveContextCore } from "./session-accessor.sqlite-active-context.js";
import type { TranscriptEvent } from "./session-accessor.sqlite-contract.js";
import {
  copySqliteSessionGenerationRows,
  readSqliteSessionGenerationComparison,
  readSqliteSessionGenerationWindows,
} from "./session-accessor.sqlite-generation-copy.js";
import { deleteSqliteSessionStateRows } from "./session-accessor.sqlite-lifecycle-state.js";
import { readSessionTranscriptModelContext } from "./session-accessor.sqlite-model-context.js";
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
import { appendSharedFork } from "./transcript-v2-fork.test-support.js";
import { shareTranscriptRuns } from "./transcript-v2-ranges.js";
import { isTranscriptV2 } from "./transcript-v2-read.js";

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
    appendSharedFork(database, parent.sessionId, child, childEvents[0]!, childEvents.length - 1);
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
        db.selectFrom("transcript_v2_heads").select("session_id").orderBy("session_id"),
      ).rows;
    expect(heads()).toEqual([{ session_id: child.sessionId }, { session_id: parent.sessionId }]);
    const stored = () =>
      database.db
        .prepare(
          "SELECT session_id, seq FROM transcript_events WHERE seq > 0 ORDER BY session_id, seq",
        )
        .all()
        .map((row) => String(row.session_id) + ":" + String(row.seq));
    const [childId, parentId] = [child.sessionId, parent.sessionId];
    expect(stored()).toEqual(
      [childId + ":3", ...[1, 2, 3].map((seq) => parentId + ":" + String(seq))].toSorted(),
    );
    expect(
      database.db
        .prepare("SELECT session_id, owner_id, first_seq, end_seq FROM transcript_v2_ranges")
        .all(),
    ).toEqual([{ session_id: childId, owner_id: parentId, first_seq: 1, end_seq: 3 }]);

    runSqliteImmediateTransactionSync(database.db, () =>
      deleteSqliteSessionStateRows(database, parent.sessionId),
    );
    expect(heads()).toEqual([{ session_id: child.sessionId }]);
    expect(stored()).toEqual([1, 2, 3].map((seq) => childId + ":" + String(seq)));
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
    appendSharedFork(database, parent.sessionId, child, fork[0]!, fork.length - 1);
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
    appendSharedFork(database, parent.sessionId, child, fork[0]!, fork.length - 1);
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

it("copies a shared fork to another database with its whole history", () =>
  withTranscriptDatabase("parent", async ({ database, scope: parent }) => {
    const child = transcriptScope(parent.env, "child", database.path);
    const inherited = initialEvents(child.sessionId);
    append(database, parent, initialEvents(parent.sessionId), { transcriptStorage: "v2" });
    appendSharedFork(database, parent.sessionId, child, inherited[0]!, inherited.length - 1);
    const tail = messageEvent("tail", "answer", { role: "user", content: "Why blue?" });
    append(database, child, [tail]);

    const destination = openOpenClawAgentDatabase({ agentId: "destination", env: parent.env });
    const inDestination = (sessionId: string) => ({
      ...transcriptScope(parent.env, sessionId, destination.path),
      agentId: "destination",
      sessionKey: `agent:destination:${sessionId}`,
    });
    const copied = inDestination(child.sessionId);
    const borrower = inDestination("borrower");
    const borrowed = initialEvents(borrower.sessionId);
    append(destination, copied, inherited, { transcriptStorage: "v2" });
    appendSharedFork(destination, copied.sessionId, borrower, borrowed[0]!, borrowed.length - 1);

    runSqliteImmediateTransactionSync(destination.db, () =>
      copySqliteSessionGenerationRows({
        source: database,
        destination,
        sessionId: child.sessionId,
        sourceWindowPresent: true,
      }),
    );
    expect(await loadTranscriptEvents(copied)).toEqual([...inherited, tail]);
    expect(await loadTranscriptEvents(borrower)).toEqual(borrowed);
    expect(await loadTranscriptEvents(child)).toEqual([...inherited, tail]);
    const fingerprint = (source: OpenClawAgentDatabase) =>
      readSqliteSessionGenerationWindows(source, [], [child.sessionId]).map(
        (window) => readSqliteSessionGenerationComparison(source, window).contentFingerprint,
      );
    expect(fingerprint(destination)).toEqual(fingerprint(database));
  }));

it("trims a fork of a branched chat after moving it to another database", () =>
  withTranscriptDatabase("parent", async ({ database, scope: parent }) => {
    const child = transcriptScope(parent.env, "child", database.path);
    const say = (id: string, parentId: string | null, role: "user" | "assistant") =>
      messageEvent(id, parentId, { role, content: `Message ${id}` });
    const root = say("root", null, "user");
    const kept = say("kept", "root", "assistant");
    append(
      database,
      parent,
      [
        { type: "session", version: 3, id: parent.sessionId },
        root,
        say("abandoned", "root", "assistant"),
        say("abandoned-reply", "abandoned", "user"),
        kept,
      ],
      { transcriptStorage: "v2" },
    );
    append(database, child, [{ type: "session", version: 3, id: child.sessionId }], {
      transcriptStorage: "v2",
    });
    runSqliteImmediateTransactionSync(database.db, () =>
      shareTranscriptRuns(database.db, parent.sessionId, child.sessionId, [
        { first: 1, end: 2 },
        { first: 4, end: 5 },
      ]),
    );
    const tail = say("tail", "kept", "user");
    append(database, child, [tail]);
    const events = await loadTranscriptEvents(child);
    expect(events.slice(1)).toEqual([root, kept, tail]);

    const destination = openOpenClawAgentDatabase({ agentId: "destination", env: parent.env });
    const copied = {
      ...child,
      agentId: "destination",
      sessionKey: "agent:destination:child",
      storePath: destination.path,
    };
    append(destination, copied, [events[0]!]);
    runSqliteImmediateTransactionSync(destination.db, () =>
      copySqliteSessionGenerationRows({
        source: database,
        destination,
        sessionId: child.sessionId,
        sourceWindowPresent: true,
      }),
    );
    expect(isTranscriptV2(destination.db, child.sessionId)).toBe(true);
    const replacement = say("replacement", "kept", "user");
    runSqliteImmediateTransactionSync(destination.db, () =>
      replaceSqliteTranscriptSuffixInTransaction(
        destination,
        { ...copied, path: destination.path },
        {
          expectedEvents: events,
          nextEvents: [...events.slice(0, 3), replacement],
          persistedPrefixLength: 3,
        },
      ),
    );
    expect(await loadTranscriptEvents(copied)).toEqual([...events.slice(0, 3), replacement]);
    expect(await loadTranscriptEvents(child)).toEqual(events);
  }));

it("rewrites a shared message with logical conflict detection and releases only its owner", () =>
  withTranscriptDatabase("parent", async ({ database, scope: parent }) => {
    const child = transcriptScope(parent.env, "child", database.path);
    const events = initialEvents(parent.sessionId);
    const fork = initialEvents(child.sessionId);
    append(database, parent, events, { transcriptStorage: "v2" });
    appendSharedFork(database, parent.sessionId, child, fork[0]!, fork.length - 1);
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
    const nextFork = transcriptScope(parent.env, "next-fork", database.path);
    const nextEvents = [
      { type: "session", version: 3, id: nextFork.sessionId },
      changed,
      events[2]!,
    ];
    appendSharedFork(database, parent.sessionId, nextFork, nextEvents[0]!, nextEvents.length - 1);
    expect(await loadTranscriptEvents(nextFork)).toEqual(nextEvents);
    expect(await loadTranscriptEvents(parent)).toEqual([events[0], changed, events[2]]);
  }));

it("reads a fork's newest messages without sorting it or walking its parent's later ones", () =>
  withTranscriptDatabase("parent", async ({ database, scope: parent }) => {
    const child = transcriptScope(parent.env, "child", database.path);
    const message = (index: number, prefix = "m") =>
      messageEvent(prefix + String(index), index > 1 ? "m" + String(index - 1) : null, {
        role: index % 2 ? "user" : "assistant",
        content: prefix + String(index),
      });
    const history = Array.from({ length: 40 }, (_, index) => message(index + 1));
    append(database, parent, [initialEvents(parent.sessionId)[0]!, ...history], {
      transcriptStorage: "v2",
    });
    appendSharedFork(database, parent.sessionId, child, initialEvents(child.sessionId)[0]!, 6);
    append(database, child, [message(7, "own")]);

    const reads: Array<[string, readonly unknown[]]> = [];
    const observer = observeSqliteReadSql(
      requireNodeSqlite().StatementSync.prototype,
      (sql, bindings) => reads.push([sql, bindings]),
    );
    const limits = { maxEvents: 3, maxBytes: 100_000 };
    const newest = [history[4], history[5], message(7, "own")];
    try {
      expect(readSessionTranscriptBoundedActiveContextCore(child, limits)).toMatchObject({
        events: [{ type: "session", id: child.sessionId }, ...newest],
        truncated: true,
      });
      expect(readSessionTranscriptModelContext(child, undefined, limits).events).toHaveLength(4);
    } finally {
      observer.restore();
    }
    const plans = reads
      .filter(([sql]) =>
        /order by "(?:seq|active"\."active_position)" (?:asc|desc) limit \?$/u.test(sql),
      )
      .map(([sql, bindings]) =>
        database.db
          .prepare("EXPLAIN QUERY PLAN " + sql)
          .all(...(bindings as string[]))
          .map((row) => String(row.detail))
          .join("\n"),
      );
    expect(plans.length).toBeGreaterThanOrEqual(3);
    expect(plans.filter((plan) => plan.includes("USE TEMP B-TREE FOR ORDER BY"))).toEqual([]);
    const walks = plans.filter((plan) => plan.includes("active_position"));
    expect(walks.length).toBeGreaterThan(0);
    for (const plan of walks) {
      expect(plan).toContain("active_position>? AND active_position<?");
    }
  }));

it.each(["middle", "tail"] as const)("rejects a V2 history with a missing %s", (missing) =>
  withTranscriptDatabase("corrupt", async ({ database, scope }) => {
    append(database, scope, initialEvents(scope.sessionId), { transcriptStorage: "v2" });
    database.db
      .prepare("DELETE FROM transcript_events WHERE session_id = ? AND seq = ?")
      .run(scope.sessionId, missing === "middle" ? 1 : 2);
    await expect(loadTranscriptEvents(scope)).rejects.toThrow("Incomplete V2 transcript");
  }),
);

it("rejects a fork when shared history is missing from its owner", () =>
  withTranscriptDatabase("owner", async ({ database, scope: parent }) => {
    const child = transcriptScope(parent.env, "child", database.path);
    append(database, parent, initialEvents(parent.sessionId), { transcriptStorage: "v2" });
    appendSharedFork(database, parent.sessionId, child, initialEvents(child.sessionId)[0]!, 2);
    database.db
      .prepare("DELETE FROM transcript_events WHERE session_id = ? AND seq = 1")
      .run(parent.sessionId);
    await expect(loadTranscriptEvents(child)).rejects.toThrow("missing shared history");
  }));
