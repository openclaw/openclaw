import { describe, expect, it } from "vitest";
import { withEngineStoreAdmission as admit } from "../../infra/database-engine/admission-scope.js";
import {
  mixedAgentConnection,
  useMixedAgentPair,
} from "../../infra/database-engine/mixed-agent.conformance.test-support.js";
import { getPostgresPhysicalFacts } from "../../infra/database-engine/physical-facts.js";
import { isPostgresSqlConnection } from "../../infra/sql-connection.js";
import {
  closeOpenClawAgentDatabasesAsync,
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
  type OpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import { writeSessionEntry } from "./session-accessor.sqlite-entry-store.js";
import { deleteSqliteSessionStateRows } from "./session-accessor.sqlite-lifecycle-state.js";
import { mutateSqliteSessionAtMessageInTransaction } from "./session-accessor.sqlite-message-cut.js";
import { loadTranscriptEventsFromDatabase } from "./session-accessor.sqlite-read.js";
import { rewriteSqliteTranscriptEventRowsInTransaction } from "./session-accessor.sqlite-transcript-rewrite.js";
import { appendTranscriptEventsInTransaction } from "./session-accessor.sqlite-transcript-store.js";
import { prepareSharedSessionFork } from "./session-shared-fork-plan.js";
import { commitSharedSessionFork } from "./session-shared-fork.js";
import { messageEvent } from "./transcript-message.test-support.js";
import { withNewTranscriptStorage } from "./transcript-storage-policy.js";
import {
  assertTranscriptV2Coverage,
  hasTranscriptV2Storage,
  isTranscriptV2,
} from "./transcript-v2-read.js";

const EXPECTED_V2_READER_FLOOR = 50;

describe.skipIf(!mixedAgentConnection)("PostgreSQL shared transcript storage", () => {
  useMixedAgentPair("postgres", "postgres");

  it("adds the shared tables with the first V2 chat and keeps them after a reopen", async () => {
    const options = { agentId: "main" };
    const scope = { ...options, sessionKey: "agent:main:first", sessionId: "first" };
    const events = [
      { type: "session", version: 3, id: "first" },
      messageEvent("question", null, { role: "user", content: "hello" }),
      messageEvent("answer", "question", { role: "assistant", content: "hi" }),
    ];
    const write = (sessionId: string, transcriptStorage?: "v2") =>
      admit(() =>
        runOpenClawAgentWriteTransaction((database) => {
          const target = { ...scope, sessionId, sessionKey: "agent:main:" + sessionId };
          writeSessionEntry(database, target.sessionKey, { sessionId, updatedAt: 1 });
          appendTranscriptEventsInTransaction(
            database,
            target,
            [{ ...events[0], id: sessionId }, ...events.slice(1)],
            transcriptStorage ? { transcriptStorage } : {},
          );
        }, options),
      );
    const oldestReader = () =>
      admit(() => {
        const { db } = openOpenClawAgentDatabase(options);
        const row = db
          .prepare(
            "SELECT coalesce(min_reader, version) AS oldest FROM openclaw_schema_meta WHERE store = 'agent'",
          )
          .get();
        expect.assert(isPostgresSqlConnection(db));
        expect(getPostgresPhysicalFacts(db)?.minReader).toBe(Number(row?.oldest));
        return Number(row?.oldest);
      });
    const database = admit(() => openOpenClawAgentDatabase(options));
    expect(isPostgresSqlConnection(database.db)).toBe(true);
    write("plain");
    expect(oldestReader()).toBeLessThan(EXPECTED_V2_READER_FLOOR);
    expect(admit(() => hasTranscriptV2Storage(database.db))).toBe(false);
    write("first", "v2");
    expect(oldestReader()).toBe(EXPECTED_V2_READER_FLOOR);
    expect(admit(() => isTranscriptV2(database.db, "first"))).toBe(true);
    expect(admit(() => isTranscriptV2(database.db, "plain"))).toBe(false);
    expect(admit(() => loadTranscriptEventsFromDatabase(database, "first"))).toEqual(events);
    await closeOpenClawAgentDatabasesAsync();
    const reopened = admit(() => openOpenClawAgentDatabase(options));
    expect(oldestReader()).toBe(EXPECTED_V2_READER_FLOOR);
    expect(admit(() => isTranscriptV2(reopened.db, "first"))).toBe(true);
    expect(admit(() => loadTranscriptEventsFromDatabase(reopened, "first"))).toEqual(events);
    expect(admit(() => loadTranscriptEventsFromDatabase(reopened, "plain"))).toHaveLength(3);
  });

  it.each(["v1", "v2"] as const)(
    "shares the history of a %s chat, keeps edits private and hands rows over on delete",
    async (format) => {
      const options = { agentId: "main" };
      const [fresh, parent, whole] = [`${format}-fresh`, `${format}-parent`, `${format}-whole`];
      const scope = (sessionId: string) => ({
        ...options,
        sessionId,
        sessionKey: "agent:main:" + sessionId,
      });
      const history = [
        messageEvent("one", null, { role: "user", content: "first question" }),
        messageEvent("two", "one", { role: "assistant", content: "first answer" }),
        messageEvent("three", "two", { role: "user", content: "second question" }),
        messageEvent("four", "three", { role: "assistant", content: "second answer" }),
      ];
      const write = <T>(run: (database: OpenClawAgentDatabase) => T): T =>
        admit(() => runOpenClawAgentWriteTransaction(run, options));
      const read = (sessionId: string) =>
        admit(() => {
          const database = openOpenClawAgentDatabase(options);
          assertTranscriptV2Coverage(database.db, sessionId);
          return loadTranscriptEventsFromDatabase(database, sessionId).slice(1);
        });
      const stored = (sessionId: string) =>
        admit(() =>
          Number(
            openOpenClawAgentDatabase(options)
              .db.prepare("SELECT count(*) AS n FROM transcript_events WHERE session_id = ?")
              .get(sessionId)?.n,
          ),
        );
      const isV2 = (sessionId: string) =>
        admit(() => isTranscriptV2(openOpenClawAgentDatabase(options).db, sessionId));
      write((database) => {
        writeSessionEntry(database, scope(fresh).sessionKey, {
          sessionId: fresh,
          updatedAt: 1,
        });
        appendTranscriptEventsInTransaction(
          database,
          scope(fresh),
          [{ type: "session", version: 3, id: fresh }],
          { transcriptStorage: "v2" },
        );
      });
      write((database) => {
        writeSessionEntry(database, scope(parent).sessionKey, {
          sessionId: parent,
          lifecycleRevision: "one",
          updatedAt: 1,
        });
        appendTranscriptEventsInTransaction(
          database,
          scope(parent),
          [{ type: "session", version: 3, id: parent }, ...history],
          { transcriptStorage: format },
        );
      });
      expect(isV2(parent)).toBe(format === "v2");
      write((database) => {
        const shared = prepareSharedSessionFork(database, {
          sessionKey: scope(parent).sessionKey,
          sessionId: parent,
          parentSessionFile: "parent",
          targetSessionId: whole,
        });
        expect.assert(shared);
        writeSessionEntry(database, scope(whole).sessionKey, {
          sessionId: whole,
          updatedAt: 1,
        });
        commitSharedSessionFork(database, scope(whole), shared.events, shared.sharedFork);
      });
      const cut = write((database) =>
        withNewTranscriptStorage("v2", () =>
          mutateSqliteSessionAtMessageInTransaction(database, scope(parent), {
            canonicalSourceKey: scope(parent).sessionKey,
            entryId: "three",
            expectedState: { sessionId: parent, lifecycleRevision: "one" },
            mode: "fork",
            sourceKey: scope(parent).sessionKey,
            targetKey: `agent:main:${format}-cut`,
          }),
        ),
      );
      expect.assert(cut.status === "created");
      const cutId = cut.entry.sessionId;
      expect(read(whole)).toEqual(history);
      expect(read(cutId)).toEqual(history.slice(0, 2));
      expect([stored(whole), stored(cutId)]).toEqual([1, 1]);
      await closeOpenClawAgentDatabasesAsync();
      expect(isV2(parent)).toBe(true);
      expect(read(parent)).toEqual(history);
      expect(read(whole)).toEqual(history);
      expect(read(cutId)).toEqual(history.slice(0, 2));

      const reply = messageEvent("five", "four", { role: "user", content: "only in the fork" });
      write((database) => appendTranscriptEventsInTransaction(database, scope(whole), [reply]));
      const edited = messageEvent("two", "one", { role: "assistant", content: "edited answer" });
      write((database) =>
        rewriteSqliteTranscriptEventRowsInTransaction(
          database,
          { ...scope(whole), path: database.path },
          [{ seq: 2, event: edited, expectedEventJson: JSON.stringify(history[1]) }],
        ),
      );
      expect(read(whole)).toEqual([history[0], edited, history[2], history[3], reply]);
      expect(read(parent)).toEqual(history);
      expect(read(cutId)).toEqual(history.slice(0, 2));

      write((database) => deleteSqliteSessionStateRows(database, parent));
      expect(read(whole)).toEqual([history[0], edited, history[2], history[3], reply]);
      expect(read(cutId)).toEqual(history.slice(0, 2));
    },
  );
});
