import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { getEnvironmentData } from "node:worker_threads";
import { Client } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { writeSessionEntry } from "../../config/sessions/session-accessor.sqlite-entry-store.js";
import { mutateSqliteSessionAtMessageInTransaction } from "../../config/sessions/session-accessor.sqlite-message-cut.js";
import { appendTranscriptEventsInTransaction } from "../../config/sessions/session-accessor.sqlite-transcript-store.js";
import { prepareSharedSessionFork } from "../../config/sessions/session-shared-fork-plan.js";
import { commitSharedSessionFork } from "../../config/sessions/session-shared-fork.js";
import {
  transcriptScope,
  withTranscriptDatabase,
} from "../../config/sessions/session-transcript-fixture.test-support.js";
import { reconcileSessionTranscriptIndexInTransaction } from "../../config/sessions/session-transcript-index.js";
import { messageEvent } from "../../config/sessions/transcript-message.test-support.js";
import { withNewTranscriptStorage } from "../../config/sessions/transcript-storage-policy.js";
import { logicalTranscriptRowsSql } from "../../config/sessions/transcript-v2-reads.js";
import { closeOpenClawAgentDatabasesAsync } from "../../state/openclaw-agent-db.js";
import { TRANSCRIPT_V2_MIN_READER } from "../../state/openclaw-agent-transcript-v2-schema.js";
import { openNodeSqliteDatabase } from "../node-sqlite.js";
import { runSqliteImmediateTransactionSync } from "../sqlite-transaction.js";
import { agentPortProvider } from "./agent-port.js";
import { materializeDatabasePort } from "./port.worker.js";

const configured = getEnvironmentData("openclaw.test.state.conformance.connection");
const connection = typeof configured === "string" ? configured : undefined;

type Read = (query: string) => Promise<Record<string, unknown>[]>;

async function snapshot(read: Read) {
  const rows = async (query: string) =>
    (await read(query)).map((row) => Object.values(row).map(String));
  return {
    events: await rows(
      `SELECT session_id, seq, event_json FROM ${logicalTranscriptRowsSql("transcript_events")} AS e ORDER BY 1, 2`,
    ),
    stored: await rows(
      "SELECT session_id, count(*) AS events FROM transcript_events GROUP BY session_id ORDER BY 1",
    ),
    ranges: await rows(
      "SELECT session_id, first_seq, end_seq, owner_id FROM transcript_v2_ranges ORDER BY 1, 2",
    ),
    gaps: await rows("SELECT session_id, first_seq, end_seq FROM transcript_v2_gaps ORDER BY 1, 2"),
    search: await rows(
      "SELECT m.session_id, m.message_id, c.text FROM session_transcript_fts_rows AS m JOIN session_transcript_fts AS c ON c.rowid = m.id ORDER BY 1, 2",
    ),
  };
}

describe.skipIf(!connection)("agent database port with shared forks", () => {
  const client = new Client({ connectionString: connection });
  let namespace: string;
  beforeAll(() => client.connect());
  beforeEach(() => {
    namespace = "agent_forks_" + randomUUID().replaceAll("-", "");
  });
  afterEach(async () => {
    await client.query(`DROP SCHEMA IF EXISTS "${namespace}" CASCADE`);
  });
  afterAll(() => client.end());

  it.each([
    ["shared history", false],
    ["history shared with an original that is archived but not yet cleaned up", true],
  ])("moves %s to PostgreSQL and back without copying it", (_name, archived) =>
    withTranscriptDatabase("parent", async ({ database, scope: parent }) => {
      const write = <T>(run: () => T) => runSqliteImmediateTransactionSync(database.db, run);
      const message = (id: string, parentId: string | null, role: string) =>
        messageEvent(id, parentId, { role, content: "text of " + id });
      const whole = transcriptScope(parent.env, "whole", database.path);
      write(() => {
        appendTranscriptEventsInTransaction(
          database,
          parent,
          [
            { type: "session", version: 3, id: "parent" },
            message("one", null, "user"),
            message("two", "one", "assistant"),
            message("dropped-question", "two", "user"),
            message("dropped-answer", "dropped-question", "assistant"),
            {
              type: "leaf",
              id: "rewind",
              parentId: "dropped-answer",
              targetId: "two",
              timestamp: new Date(1e12).toISOString(),
            },
            message("three", "two", "user"),
            message("four", "three", "assistant"),
            message("five", "four", "user"),
          ],
          { transcriptStorage: "v2" },
        );
        writeSessionEntry(database, parent.sessionKey, {
          sessionId: "parent",
          lifecycleRevision: "one",
          updatedAt: 1,
        });
        reconcileSessionTranscriptIndexInTransaction(database.db, "parent");
      });
      write(() => {
        const shared = prepareSharedSessionFork(database, {
          sessionKey: parent.sessionKey,
          sessionId: "parent",
          parentSessionFile: "parent",
          targetSessionId: "whole",
        });
        expect.assert(shared);
        writeSessionEntry(database, whole.sessionKey, { sessionId: "whole", updatedAt: 1 });
        commitSharedSessionFork(database, whole, shared.events, shared.sharedFork);
        appendTranscriptEventsInTransaction(database, whole, [
          message("private", "five", "assistant"),
        ]);
      });
      const cut = write(() =>
        withNewTranscriptStorage("v2", () =>
          mutateSqliteSessionAtMessageInTransaction(database, parent, {
            canonicalSourceKey: parent.sessionKey,
            entryId: "five",
            expectedState: { sessionId: "parent", lifecycleRevision: "one" },
            mode: "fork",
            sourceKey: parent.sessionKey,
            targetKey: "agent:main:cut",
          }),
        ),
      );
      expect(cut.status).toBe("created");
      if (archived) {
        database.db
          .prepare(
            "INSERT INTO session_transcript_cold_archives (session_id, generation, archive_name, archive_sha256, event_count, raw_bytes, archive_bytes, last_seq, archived_at, storage, archive_blob) VALUES ('parent', 'one', 'parent.jsonl', ?, 9, 1, 1, 8, 1, 'sqlite', x'00')",
          )
          .run("0".repeat(64));
      }
      const { path } = database;
      await closeOpenClawAgentDatabasesAsync();

      const descriptor = await agentPortProvider.loadDescriptor();
      const storeId = randomUUID();
      const readSqlite =
        (db: DatabaseSync): Read =>
        async (query) =>
          db.prepare(query).all();
      using source = openNodeSqliteDatabase(path);
      const before = await snapshot(readSqlite(source));
      expect(before.ranges).toHaveLength(4);
      expect(before.gaps).toHaveLength(2);
      expect(before.search.map(([sessionId, id]) => sessionId + ":" + id)).toContain(
        "whole:private",
      );
      await materializeDatabasePort({
        source: { engine: "sqlite", db: source },
        destination: { engine: "postgres", db: client, namespace },
        descriptor,
        storeId,
        assertCurrent() {},
      });
      await client.query(`SET search_path TO "${namespace}"`);
      expect(await snapshot(async (query) => (await client.query(query)).rows)).toEqual(before);
      const [moved] = (
        await client.query("SELECT * FROM openclaw_schema_meta WHERE store = 'agent'")
      ).rows;
      expect(Number(moved.min_reader ?? moved.version)).toBe(TRANSCRIPT_V2_MIN_READER);

      using returned = openNodeSqliteDatabase(":memory:");
      await materializeDatabasePort({
        source: { engine: "postgres", db: client, namespace },
        destination: { engine: "sqlite", db: returned },
        descriptor,
        storeId,
        assertCurrent() {},
      });
      expect(await snapshot(readSqlite(returned))).toEqual(before);
      const restored = returned.prepare("SELECT * FROM schema_meta").get();
      expect(restored?.min_reader ?? restored?.schema_version).toBe(TRANSCRIPT_V2_MIN_READER);
    }),
  );
});
