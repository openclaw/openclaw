import { describe, expect, it, vi } from "vitest";
import { replaceSessionEntrySync } from "../../config/sessions/session-accessor.sqlite-entry.js";
import { readTranscriptEventRows } from "../../config/sessions/session-accessor.sqlite-read.js";
import {
  appendTranscriptEventInTransaction,
  appendTranscriptEventsInTransaction,
} from "../../config/sessions/session-accessor.sqlite-transcript-store.js";
import {
  createSessionActorWorkerFixture,
  type Mutation,
} from "../../config/sessions/session-actor-worker.test-support.js";
import {
  createTranscriptIndexAppenderInTransaction,
  markSessionTranscriptIndexDirtyInTransaction,
  reconcileSessionTranscriptIndexInTransaction,
} from "../../config/sessions/session-transcript-index.js";
import { searchSessionTranscriptsReadOnlySync } from "../../config/sessions/session-transcript-search.worker.js";
import { buildSessionTranscriptTurnExpectedState } from "../../config/sessions/session-transcript-turn-state.js";
import type { SessionTurnPlan } from "../../config/sessions/session-turn.types.js";
import {
  createTranscriptEventInserter,
  TRANSCRIPT_INSERT_BATCH_SIZE,
} from "../../config/sessions/transcript-payload.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { isPostgresSqlConnection, type EngineConnection } from "../sql-connection.js";
import { runSqliteImmediateTransactionSync } from "../sqlite-transaction.js";
import { withEngineStoreAdmission as admit } from "./admission-scope.js";
import { mixedAgentConnection, useMixedAgentPair } from "./mixed-agent.conformance.test-support.js";

function projection(db: EngineConnection, sessionId: string) {
  const rows = (sql: string) => db.prepare(sql).all(sessionId);
  return {
    active: rows(
      "SELECT active_position, context_eligible, event_seq, message_position FROM session_transcript_active_events WHERE session_id = ? ORDER BY active_position",
    ),
    state: db
      .prepare(
        "SELECT active_event_count, active_message_count, indexed_seq, leaf_event_id, needs_rebuild FROM session_transcript_index_state WHERE session_id = ?",
      )
      .get(sessionId),
    fts: rows(
      "SELECT f.message_id, f.text, f.role, f.timestamp FROM session_transcript_fts_rows m JOIN session_transcript_fts f ON f.rowid = m.id WHERE m.session_id = ? ORDER BY m.id",
    ),
    facts: rows(
      "SELECT seq, serialized_bytes, dependency_navigation_json FROM session_transcript_active_event_facts WHERE session_id = ? ORDER BY seq",
    ),
    identities: rows(
      "SELECT message_id FROM session_transcript_fts_rows WHERE session_id = ? ORDER BY id",
    ),
  };
}

const indexState = (events: number, messages: number, seq: number, leaf: string, dirty = 0) => ({
  active_event_count: events,
  active_message_count: messages,
  indexed_seq: seq,
  leaf_event_id: leaf,
  needs_rebuild: dirty,
});

function transcriptWindow(db: EngineConnection, sessionId: string) {
  return db
    .prepare(
      "SELECT updated_at, transcript_updated_at, row_transcript_updated_at, row_transcript_json FROM session_windows WHERE session_id = ?",
    )
    .get(sessionId);
}

function transcriptIdentities(db: EngineConnection, sessionId: string) {
  return db
    .prepare("SELECT * FROM transcript_event_identities WHERE session_id = ? ORDER BY seq")
    .all(sessionId);
}

function observePgTrips(db: EngineConnection) {
  const statements: string[] = [];
  const spy = isPostgresSqlConnection(db) ? vi.spyOn(db, "query") : undefined;
  return {
    statements,
    restore() {
      statements.push(...(spy?.mock.calls.map(([statement]) => statement) ?? []));
      spy?.mockRestore();
    },
  };
}

function expectTrips(db: EngineConnection, run: () => void, count: number) {
  const trips = observePgTrips(db);
  try {
    run();
  } finally {
    trips.restore();
  }
  expect(trips.statements).toHaveLength(isPostgresSqlConnection(db) ? count : 0);
}

function message(
  id: string,
  parentId: string | null,
  role: string,
  content: string,
  timestamp: number,
  idempotencyKey?: string,
) {
  return {
    type: "message",
    id,
    parentId,
    timestamp: new Date(timestamp).toISOString(),
    message: { role, content, timestamp, ...(idempotencyKey ? { idempotencyKey } : {}) },
  };
}

describe.skipIf(!mixedAgentConnection).each(["sqlite", "postgres"] as const)(
  "%s transcript projection flush",
  (engine) => {
    useMixedAgentPair(engine, engine);

    function fixture(name: string) {
      const database = openOpenClawAgentDatabase({ agentId: "main" });
      const scope = {
        agentId: "main",
        storePath: database.path,
        sessionKey: `agent:main:projection-${name}`,
        sessionId: `projection-${name}`,
      };
      replaceSessionEntrySync(scope, { sessionId: scope.sessionId, updatedAt: 1 });
      return { database, scope };
    }

    it("flushes initialization payloads and projections once while preserving its three events", async () => {
      const seed = admit(() => fixture("initialization"));
      const f = createSessionActorWorkerFixture(seed, (options) =>
        admit(() => openOpenClawAgentDatabase(options)),
      );
      const timestamp = "2026-01-01T00:00:00.000Z";
      const events = [
        { type: "session", id: f.scope.sessionId, version: 3, timestamp },
        {
          type: "model_change",
          id: "model",
          parentId: null,
          provider: "synthetic",
          modelId: "synthetic",
          timestamp,
        },
        {
          type: "thinking_level_change",
          id: "thinking",
          parentId: "model",
          thinkingLevel: "high",
          timestamp,
        },
      ] as const;
      const command: Mutation = {
        type: "session.actor.appendTranscriptEvent",
        input: {
          target: f.target,
          commandId: "initialize",
          phaseId: "turn",
          append: {
            kind: "metadata",
            header: { scope: f.scope, event: JSON.stringify(events[0]), options: {} },
            input: {
              scope: f.scope,
              initialModel: events[1],
              event: JSON.stringify(events[2]),
              options: { appendIntent: "active-branch" },
            },
          },
        },
      };
      try {
        await f.prepare(command);
        const trips = observePgTrips(f.database.db);
        try {
          expect(admit(() => f.mutate(command)).kind).toBe("committed");
        } finally {
          trips.restore();
        }
        if (engine === "postgres") {
          expect(
            trips.statements.filter((sql) => /insert into "transcript_events"/iu.test(sql)),
          ).toHaveLength(1);
          expect(
            trips.statements.filter((sql) =>
              /(?:insert into|update) "session_transcript_index_state"/iu.test(sql),
            ),
          ).toHaveLength(1);
          expect(
            trips.statements.filter((sql) =>
              /update "session_windows" set[^;]*"transcript_updated_at"/iu.test(sql),
            ),
          ).toHaveLength(1);
        }
        expect(
          admit(() => readTranscriptEventRows(f.database, f.scope.sessionId)).map((row) =>
            JSON.parse(row.eventJson),
          ),
        ).toEqual(events);
        expect(admit(() => projection(f.database.db, f.scope.sessionId)).state).toEqual(
          indexState(2, 0, 2, "thinking"),
        );
      } finally {
        await f.close();
      }
    });

    it("uses one projection trip per accepted input, tool result, and final without changing persisted content", async () => {
      const seed = admit(() => {
        const fixtureState = fixture("turn");
        runSqliteImmediateTransactionSync(fixtureState.database.db, () =>
          appendTranscriptEventsInTransaction(fixtureState.database, fixtureState.scope, [
            { type: "session", id: fixtureState.scope.sessionId, version: 3 },
            message("previous", null, "assistant", "Previous answer", 1),
          ]),
        );
        return fixtureState;
      });
      const f = createSessionActorWorkerFixture(seed, (options) =>
        admit(() => openOpenClawAgentDatabase(options)),
      );
      const plan = (id: string, role: string, content: string, now: number): SessionTurnPlan => ({
        agentId: "main",
        sessionKey: f.scope.sessionKey,
        options: {
          expectedSessionId: f.scope.sessionId,
          sessionFile: f.scope.sessionKey,
          messages: [
            { eventId: id, message: { role, content, timestamp: now, idempotencyKey: id }, now },
          ],
        },
      });
      const execute = async (command: Mutation) => {
        await f.prepare(command);
        return admit(() => f.mutate(command));
      };
      const mutation = (
        operation: "acceptInput" | "appendToolResult" | "completeTurn",
        commandId: string,
        turn: SessionTurnPlan,
      ): Mutation => {
        const input = { target: f.target, commandId, phaseId: "turn", turn };
        return operation === "acceptInput"
          ? {
              type: "session.actor.acceptInput",
              input: {
                ...input,
                expectedState: buildSessionTranscriptTurnExpectedState(
                  admit(() => f.read()).entry!,
                ),
                lifecycle: {},
              },
            }
          : { type: `session.actor.${operation}`, input };
      };
      const readPersisted = () =>
        admit(() => ({
          transcript: readTranscriptEventRows(f.database, f.scope.sessionId),
          projection: projection(f.database.db, f.scope.sessionId),
          window: transcriptWindow(f.database.db, f.scope.sessionId),
          identities: transcriptIdentities(f.database.db, f.scope.sessionId),
        }));
      try {
        const commands: Mutation[] = [
          mutation("acceptInput", "input", plan("input", "user", "Needle question", 10)),
          mutation(
            "appendToolResult",
            "tool",
            plan("tool", "toolResult", "Needle tool output", 20),
          ),
          mutation("completeTurn", "final", plan("final", "assistant", "Needle answer", 30)),
        ];
        let expectedUpdatedAt: number | null | undefined;
        const trips = observePgTrips(f.database.db);
        try {
          for (const command of commands) {
            const outcome = await execute(command);
            expect(outcome.kind).toBe("committed");
            if (outcome.kind === "committed") {
              expectedUpdatedAt = outcome.receipt.transcript.after.updatedAt;
            }
          }
        } finally {
          trips.restore();
        }
        if (engine === "postgres") {
          const windowWrite = /update\s+"?session_windows"?\s+set[^;]*"transcript_updated_at"/iu;
          const projectionWrite =
            /(?:insert into|update)\s+"?session_transcript_(?:active_events|fts_rows|index_state)"?/iu;
          expect(
            trips.statements.filter((sql) => projectionWrite.test(sql) || windowWrite.test(sql)),
          ).toHaveLength(3);
          expect(
            [
              windowWrite,
              /insert into\s+"?transcript_(?:events|event_identities)"?/iu,
              /^BEGIN\b/iu,
              /^COMMIT\b/iu,
              /pg_advisory_xact_lock/iu,
            ].map((pattern) => trips.statements.filter((sql) => pattern.test(sql)).length),
          ).toEqual([3, 3, 3, 3, 3]);
        }
        const persisted = readPersisted();
        const search = admit(() =>
          searchSessionTranscriptsReadOnlySync(
            { agentId: "main", sessionId: f.scope.sessionId, query: "Needle", order: "recent" },
            { agentId: "main", path: f.database.path },
          ),
        );
        expect(persisted.transcript.map((row) => JSON.parse(row.eventJson))).toEqual([
          { type: "session", id: f.scope.sessionId, version: 3 },
          message("previous", null, "assistant", "Previous answer", 1),
          message("input", "previous", "user", "Needle question", 10, "input"),
          message("tool", "input", "toolResult", "Needle tool output", 20, "tool"),
          message("final", "tool", "assistant", "Needle answer", 30, "final"),
        ]);
        expect(persisted.projection.state).toEqual(indexState(4, 4, 4, "final"));
        expect(persisted.window).toMatchObject({
          updated_at: 30,
          transcript_updated_at: expectedUpdatedAt,
          row_transcript_updated_at: expectedUpdatedAt,
          row_transcript_json: expect.stringContaining("Needle answer"),
        });
        const retry = plan("final", "assistant", "Needle answer", 30);
        expect(
          search.hits.map(({ messageId, role, timestamp }) => ({
            messageId,
            role,
            timestamp,
          })),
        ).toEqual([
          { messageId: "final", role: "assistant", timestamp: 30 },
          { messageId: "input", role: "user", timestamp: 10 },
        ]);

        expect(await execute(mutation("appendToolResult", "retry", retry))).toMatchObject({
          kind: "committed",
        });
        const stable = readPersisted();
        const decoded = (snapshot: typeof stable) => ({
          ...snapshot,
          transcript: snapshot.transcript.map((row) => JSON.parse(row.eventJson)),
        });
        expect(decoded(stable)).toEqual(decoded(persisted));
        for (const refusal of ["rollback", "revoked grant"] as const) {
          if (refusal === "rollback") {
            f.hooks.withCommit = () => {
              throw new Error(refusal);
            };
          } else {
            f.hooks.admit = (stage) => {
              if (stage === "commit") {
                throw new Error(refusal);
              }
            };
          }
          const outcome = await execute(
            mutation(
              "completeTurn",
              refusal,
              plan(`refused-${refusal}`, "assistant", "Refused answer", 100),
            ),
          );
          expect(outcome).toMatchObject({ kind: "rolled-back", error: { message: refusal } });
          delete f.hooks.withCommit;
          delete f.hooks.admit;
          expect(readPersisted()).toEqual(stable);
        }
      } finally {
        await f.close();
      }
    });

    it("keeps row-only batches below the chunk bound without advancing the watermark", () =>
      admit(() => {
        const { database, scope } = fixture("batch");
        const db = database.db;
        runSqliteImmediateTransactionSync(db, () => {
          const empty = createTranscriptIndexAppenderInTransaction(db, scope.sessionId);
          expectTrips(
            db,
            () => {
              empty.flushRows();
              empty.flush();
            },
            0,
          );
          const append = createTranscriptIndexAppenderInTransaction(db, scope.sessionId);
          const insert = createTranscriptEventInserter(db, scope.sessionId);
          const count = TRANSCRIPT_INSERT_BATCH_SIZE + 1;
          const events = Array.from({ length: count }, (_, seq) =>
            message(
              `batch-${seq}`,
              seq ? `batch-${seq - 1}` : null,
              "user",
              `Needle ${seq}`,
              seq + 1,
            ),
          );
          insert.batch(
            events.map((event, seq) => ({
              seq,
              eventJson: JSON.stringify(event),
              createdAt: seq + 1,
            })),
          );
          for (const [seq, event] of events.entries()) {
            expect(append.append({ seq, event, eventId: event.id, createdAt: seq + 1 })).toBe(
              false,
            );
          }
          expectTrips(db, () => append.flushRows(), 2);
          const rowsOnly = projection(db, scope.sessionId);
          expect(rowsOnly.state).toBeUndefined();
          expect(rowsOnly.active).toHaveLength(count);
          expect(rowsOnly.identities).toEqual(
            Array.from({ length: count }, (_, seq) => ({ message_id: `batch-${seq}` })),
          );
          expect(rowsOnly.fts).toEqual(
            Array.from({ length: count }, (_, seq) => ({
              message_id: `batch-${seq}`,
              text: `Needle ${seq}`,
              role: "user",
              timestamp: seq + 1,
            })),
          );
          expectTrips(db, () => append.flushRows(), 0);
          expect(projection(db, scope.sessionId)).toEqual(rowsOnly);
          expectTrips(db, () => append.flush(), 1);
          expect(projection(db, scope.sessionId)).toEqual({
            ...rowsOnly,
            state: indexState(count, count, count - 1, `batch-${count - 1}`),
          });
        });
      }));

    it("retains branch and compaction rebuilds when a pending flush becomes dirty", () =>
      admit(() => {
        const { database, scope } = fixture("branch");
        const db = database.db;
        runSqliteImmediateTransactionSync(db, () => {
          const events = [
            { type: "session", id: scope.sessionId, version: 3 },
            message("root", null, "user", "Needle root", 1),
            message("abandoned", "root", "assistant", "Abandoned answer", 2),
            message("selected", "root", "assistant", "Needle selected", 3),
            {
              type: "compaction",
              id: "compact",
              parentId: "selected",
              summary: "Needle summary",
              firstKeptEntryId: "root",
              tokensBefore: 100,
              timestamp: new Date(4).toISOString(),
            },
          ];
          createTranscriptEventInserter(db, scope.sessionId).batch(
            events.map((event, seq) => ({ seq, eventJson: JSON.stringify(event), createdAt: seq })),
          );
          const append = createTranscriptIndexAppenderInTransaction(db, scope.sessionId);
          for (const [seq, event] of events.entries()) {
            expect(append.append({ seq, event, eventId: event.id, createdAt: seq })).toBe(seq >= 3);
          }
          append.flush();
          expect(projection(db, scope.sessionId).state).toEqual(
            indexState(2, 2, 2, "abandoned", 1),
          );
          expect(reconcileSessionTranscriptIndexInTransaction(db, scope.sessionId)).toBe(true);
          const current = projection(db, scope.sessionId);
          expect(current.active.map((row) => row.event_seq)).toEqual([1, 3, 4]);
          expect(current.state).toEqual(indexState(3, 2, 4, "compact"));
          expect(current.fts).toEqual([
            { message_id: "root", text: "Needle root", role: "user", timestamp: 1 },
            { message_id: "selected", text: "Needle selected", role: "assistant", timestamp: 3 },
          ]);
        });
      }));

    const question = message("question", "earlier", "user", "Needle question", 2);
    const answer = message("answer", "question", "assistant", "Needle first answer", 3);
    const side = (event: ReturnType<typeof message>) => ({ ...event, appendMode: "side" });
    const select = (targetId: string) => ({ type: "leaf", id: "select", parentId: null, targetId });
    it.each([
      {
        name: "revised-reply",
        events: [select("question"), message("revised", "question", "assistant", "Revised", 4)],
        active: [1, 2, 5],
        text: ["Earlier", "Needle question", "Revised"],
      },
      {
        name: "rejected-thinking",
        events: [
          side(message("answer-copy", "question", "assistant", "Copied answer", 3)),
          side(message("retry-copy", "answer-copy", "user", "Copied retry", 4)),
          select("retry-copy"),
          message("accepted", "retry-copy", "assistant", "Accepted", 5),
        ],
        active: [1, 2, 4, 5, 7],
        text: ["Earlier", "Needle question", "Copied answer", "Copied retry", "Accepted"],
      },
    ])("matches a full rebuild after every $name entry", ({ name, events, active, text }) =>
      admit(() => {
        const { database, scope } = fixture(name);
        const db = database.db;
        const resolved = { ...scope, env: process.env };
        runSqliteImmediateTransactionSync(db, () => {
          appendTranscriptEventsInTransaction(database, resolved, [
            { type: "session", id: scope.sessionId, version: 3 },
            message("earlier", null, "user", "Earlier", 1),
            question,
            answer,
          ]);
          for (const event of events) {
            appendTranscriptEventInTransaction(database, resolved, event);
            const appended = projection(db, scope.sessionId);
            expect(appended.state).toMatchObject({ needs_rebuild: 0 });
            markSessionTranscriptIndexDirtyInTransaction(db, scope.sessionId);
            expect(reconcileSessionTranscriptIndexInTransaction(db, scope.sessionId)).toBe(true);
            expect(appended).toEqual(projection(db, scope.sessionId));
          }
          const final = projection(db, scope.sessionId);
          expect(final.active.map((row) => row.event_seq)).toEqual(active);
          expect(final.fts.map((row) => row.text)).toEqual(text);
        });
      }),
    );
  },
);
