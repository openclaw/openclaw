import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { trackSqliteStatementExecutions } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { runSqliteDeferredTransactionSync } from "../../infra/sqlite-transaction.js";
import { readSessionStateDeleteSnapshot } from "./session-accessor.sqlite-delete-snapshot.js";
import { withTranscriptDatabase } from "./session-transcript-fixture.test-support.js";

it("reads complete lifecycle fences in one statement and observes foreign commits after snapshots", () =>
  withTranscriptDatabase("first", async ({ database: { db, path } }) => {
    expect.assert(db instanceof DatabaseSync);
    const peer = new DatabaseSync(path);
    try {
      peer.exec(`
        PRAGMA foreign_keys = ON;
        BEGIN;
        INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES
          ('agent:main:first', 'first', '{}', 1), ('agent:main:other', 'other', '{}', 1);
        INSERT INTO session_windows
          (session_id, session_key, created_at, updated_at, transcript_updated_at) VALUES
          ('first', 'agent:main:first', 1, 20, 10), ('other', 'agent:main:other', 1, 1, NULL);
        INSERT INTO transcript_rewrite_watermarks VALUES ('first', 'generation-one', 1);
        INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES
          ('first', 2, '{}', 1), ('first', 8, '{}', 1), ('other', 999, '{}', 1);
        INSERT INTO trajectory_runtime_events (session_id, seq, event_json, created_at) VALUES
          ('first', 3, '{}', 1), ('first', 7, '{}', 1), ('other', 999, '{}', 1);
        INSERT INTO acp_parent_stream_events (session_id, run_id, seq, event_json, created_at) VALUES
          ('first', 'run', 1, '{}', 1), ('first', 'run', 2, '{}', 1), ('other', 'run', 999, '{}', 1);
        COMMIT;
      `);
      const queries = trackSqliteStatementExecutions(db, ["snapshot"], () => "snapshot");
      const read = (sessionId: string) => {
        const before = queries.counts.snapshot;
        const snapshot = readSessionStateDeleteSnapshot(db, sessionId);
        expect(queries.counts.snapshot - before).toBe(1);
        return [
          snapshot.acpParentStreamEventCount,
          snapshot.generation,
          snapshot.lastSeq,
          snapshot.sessionKey,
          snapshot.sessionUpdatedAt,
          snapshot.trajectoryLastSeq,
          snapshot.transcriptUpdatedAt,
        ];
      };
      try {
        const original = [2, "generation-one", 8, "agent:main:first", 20, 7, 10];
        expect(read("first")).toEqual(original);
        runSqliteDeferredTransactionSync(db, () => {
          expect(read("first")).toEqual(original);
          peer.exec(`
            BEGIN IMMEDIATE;
            INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at)
              VALUES ('agent:main:renamed', 'first', '{}', 1);
            UPDATE session_windows SET session_key = 'agent:main:renamed', transcript_updated_at = 30, updated_at = 40 WHERE session_id = 'first';
            UPDATE transcript_rewrite_watermarks SET generation = 'generation-two' WHERE session_id = 'first';
            INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES ('first', 12, '{}', 1);
            INSERT INTO trajectory_runtime_events (session_id, seq, event_json, created_at) VALUES ('first', 13, '{}', 1);
            INSERT INTO acp_parent_stream_events (session_id, run_id, seq, event_json, created_at) VALUES ('first', 'run', 3, '{}', 1);
            COMMIT;
          `);
          expect(read("first")).toEqual(original);
        });
        const updated = [3, "generation-two", 12, "agent:main:renamed", 40, 13, 30];
        expect(read("first")).toEqual(updated);
        peer.exec("DELETE FROM session_windows WHERE session_id = 'first'");
        const missing = [0, null, null, null, null, null, null];
        expect(read("first")).toEqual(missing);
        expect(read("missing")).toEqual(missing);
        expect(read("other")).toEqual([1, null, 999, "agent:main:other", 1, 999, null]);
      } finally {
        queries.restore();
      }
    } finally {
      peer.close();
    }
  }));
