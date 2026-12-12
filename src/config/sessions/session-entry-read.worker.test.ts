import fs from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import {
  isSessionNodePayloadSelect,
  trackSqliteStatementExecutions,
} from "../../../test/helpers/sqlite-statement-execution-counter.js";
import * as boardStore from "../../boards/sqlite-board-store.kernel.js";
import * as transcriptBackfillWorker from "../../gateway/session-row-transcript-backfill.worker.js";
import { openNodeSqliteDatabase, requireNodeSqlite } from "../../infra/node-sqlite.js";
import { runSqliteImmediateTransactionSync } from "../../infra/sqlite-transaction.js";
import { chatRef } from "../../sessions/chat-ref.js";
import { runSessionMutation } from "../../sessions/session-controller.lifecycle.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import { closeOpenClawAgentDatabaseByPathAsync } from "../../state/openclaw-agent-db-lifecycle.js";
import { OpenClawAgentDatabaseReadOnlyScope } from "../../state/openclaw-agent-db-readonly-scope.js";
import type { OpenClawAgentReadOnlyDatabase } from "../../state/openclaw-agent-db-readonly.js";
import { withOpenClawAgentDatabaseReadOnly } from "../../state/openclaw-agent-db-readonly.js";
import {
  openOpenClawAgentDatabase,
  resolveOpenClawAgentSqlitePath,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { runOpenClawAgentWriteAdmission } from "../../state/openclaw-agent-write-admission.js";
import { requireNativeSqliteDatabase } from "../../test-utils/native-sqlite.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import * as entryCache from "./session-accessor.sqlite-entry-cache.js";
import * as entryReads from "./session-accessor.sqlite-entry-read.js";
import {
  deleteSessionEntryRows,
  writeSessionEntry,
} from "./session-accessor.sqlite-entry-store.js";
import { replaceSessionEntrySync } from "./session-accessor.sqlite-entry.js";
import { recordSessionParticipant } from "./session-accessor.sqlite-participants.native.js";
import {
  resolveSqliteScope,
  resolveSqliteTranscriptScope,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import { appendTranscriptEventsInTransaction } from "./session-accessor.sqlite-transcript-store.js";
import {
  captureCanonicalSessionReaderContinuation,
  markCanonicalSessionValidationPending,
} from "./session-canonical-key.js";
import { prepareChatDeliveryLease } from "./session-delivery-generation.js";
import {
  readSessionEntriesFromStoreInWorker,
  readSessionEntryReadOnlyInWorker,
  readSessionEntrySummariesInWorker,
  withSessionEntriesFromStoresInWorker,
} from "./session-entry-read-runtime.js";
import {
  readExactSessionEntriesWithLifecycle,
  readSessionRowDatabaseFacts,
} from "./session-entry-read.worker.js";
import type { SessionEntrySnapshotField } from "./session-entry-snapshot-values.js";
import { addSessionMember } from "./session-sharing-store.native.js";
import { promptReport } from "./system-prompt-report.test-support.js";

type Database = ReturnType<typeof openOpenClawAgentDatabase>;
type Target = { agentId: string; path: string };

function withDatabase(run: (database: Database, env: NodeJS.ProcessEnv) => Promise<void>) {
  return withOpenClawTestState({ scenario: "minimal" }, ({ env }) =>
    run(openOpenClawAgentDatabase({ agentId: "main", env }), env),
  );
}

function withRetainedReader(target: Target, run: () => void) {
  const retained = new OpenClawAgentDatabaseReadOnlyScope();
  using _ = { [Symbol.dispose]: () => retained.close() };
  retained.run(target, run);
}

function openReader(target: Target, env: NodeJS.ProcessEnv): OpenClawAgentReadOnlyDatabase {
  const opened = withOpenClawAgentDatabaseReadOnly((reader) => reader, { ...target, env });
  if (!opened.found) {
    throw new Error("Expected seeded read-only database");
  }
  return opened.value;
}

function readExact(
  target: Target,
  env: NodeJS.ProcessEnv,
  sessionKeys: string[],
  projection: "lifecycle" | "sharing",
) {
  return readExactSessionEntriesWithLifecycle({
    kind: "session-exact-entries",
    database: target,
    env,
    sessionKeys,
    projection,
  });
}

it("hydrates only requested snapshots while retaining exact-read lifecycle and authorization facts", () =>
  withDatabase(async (database, env) => {
    const sessionKey = "agent:main:scoped-snapshots";
    const sessionId = "snapshot-session";
    const parent = "agent:main:dashboard:parent";
    const lineage = { sidebarRoot: true, parentSessionKey: parent, spawnedBy: parent };
    const entry = {
      sessionId,
      ...lineage,
      updatedAt: 1,
      createdAt: 1,
      sessionStartedAt: 1,
      status: "done" as const,
      skillsSnapshot: { prompt: "saved prompt".repeat(8192), skills: [] },
      sessionDiffBaseline: { version: 1 as const, sessionId, root: "/synthetic", files: [] },
      systemPromptReport: promptReport(1, 1, 0),
    };
    replaceSessionEntrySync({ agentId: "main", env, sessionKey }, entry);
    const target = { agentId: database.agentId, path: database.path };
    await closeOpenClawAgentDatabaseByPathAsync(database.path, database.agentId);
    withRetainedReader(target, () => {
      const reader = openReader(target, env);
      const read = (snapshotFields?: readonly SessionEntrySnapshotField[], exact = false) =>
        readExactSessionEntriesWithLifecycle({
          kind: "session-exact-entries",
          database: target,
          env,
          sessionKeys: [sessionKey, "agent:main:absent"],
          projection: exact ? "exact" : "full",
          snapshotFields,
          lifecycleSessionKey: sessionKey,
          includeAuthorization: true,
          includeMembers: true,
          includeParticipantRecords: true,
        });
      // Admit the physical file before measuring the requested row payload.
      expect(read().entries[0]?.entry).toMatchObject(entry);
      const payloads = trackSqliteStatementExecutions(
        requireNativeSqliteDatabase(reader.db),
        ["entry"],
        (sql) =>
          isSessionNodePayloadSelect(sql) ||
          (sql.includes('from "session_nodes"') && sql.includes('"entry_json"'))
            ? "entry"
            : null,
      );
      using _ = { [Symbol.dispose]: () => payloads.restore() };

      for (const fields of [[], ["systemPromptReport"], ["sessionDiffBaseline"]] as const) {
        payloads.textBytes.entry = 0;
        const selected = read(fields);
        expect(selected.entries).toHaveLength(1);
        expect(selected.entries[0]?.entry).toMatchObject(lineage);
        expect(selected.databaseIdentity?.identity).toBeTypeOf("string");
        expect(selected.lifecycleTimestamps.sessionStartedAt).toBe(1);
        expect(selected.members).toEqual({ [sessionKey]: [] });
        expect(selected.participantRecords).toEqual({});
        for (const field of [
          "skillsSnapshot",
          "systemPromptReport",
          "sessionDiffBaseline",
        ] as const) {
          expect(selected.entries[0]?.entry[field]).toEqual(
            fields.some((selectedField) => selectedField === field) ? entry[field] : undefined,
          );
        }
        expect(payloads.textBytes.entry).toBeLessThan(2048);
        expect(read(fields, true).entries).toEqual(selected.entries);
      }
      expect(read().entries[0]?.entry).toMatchObject(entry);
    });
    let unrelatedReads = 0;
    const transported = await readSessionEntriesFromStoreInWorker({
      agentId: target.agentId,
      storePath: target.path,
      env: {
        ...env,
        get OPENCLAW_TEST_UNRELATED() {
          unrelatedReads++;
          return "padding";
        },
      },
      sessionKeys: [sessionKey],
      snapshotFields: ["sessionDiffBaseline"],
    });
    expect(transported.entries[0]?.entry).toMatchObject(lineage);
    expect(transported.entries[0]?.entry.sessionDiffBaseline).toEqual(entry.sessionDiffBaseline);
    expect(transported.entries[0]?.entry.skillsSnapshot).toBeUndefined();
    expect(unrelatedReads).toBe(0);
    expect(transported.entries[0]?.entry.systemPromptReport).toBeUndefined();
  }));

it("publishes lifecycle snapshot admission only after commit and reuses it on the retained reader", () =>
  withDatabase(async (database, env) => {
    const sessionKey = "agent:main:cron:admission";
    writeSessionEntry(database, sessionKey, { sessionId: "admitted-session", updatedAt: 1 });
    const target = { agentId: database.agentId, path: database.path };
    await closeOpenClawAgentDatabaseByPathAsync(database.path, database.agentId);
    withRetainedReader(target, () => {
      const reader = openReader(target, env);
      const read = () => readExact(target, env, [sessionKey], "lifecycle");
      const commitFailure = new Error("Injected snapshot commit failure");
      const exec = reader.db.exec.bind(reader.db);
      {
        using _ = vi.spyOn(reader.db, "exec").mockImplementation((sql) => {
          if (sql === "COMMIT") {
            throw commitFailure;
          }
          return exec(sql);
        });
        expect(read).toThrow(commitFailure);
        expect(reader.db.isTransaction).toBe(false);
        expect(captureCanonicalSessionReaderContinuation(reader)).toBeUndefined();
      }
      const queries = trackSqliteStatementExecutions(
        requireNativeSqliteDatabase(reader.db),
        ["validation"],
        (sql) =>
          sql.includes("retained_window") ||
          sql.includes('from "session_canonical_validation_pending"')
            ? "validation"
            : null,
      );
      using _ = { [Symbol.dispose]: () => queries.restore() };

      expect(read().entries[0]?.entry.sessionId).toBe("admitted-session");
      const admission = captureCanonicalSessionReaderContinuation(reader);
      expect(admission).toBeDefined();
      admission?.release();
      queries.counts.validation = 0;
      expect(read().entries[0]?.entry.sessionId).toBe("admitted-session");
      expect(queries.counts.validation).toBe(0);
    });
  }));

it("keeps pending archive facts in the lifecycle snapshot and observes later commits", () =>
  withDatabase(async (database, env) => {
    const sessionKey = "agent:main:archive-admission";
    writeSessionEntry(database, sessionKey, { sessionId: "live-session", updatedAt: 1 });
    const target = { agentId: database.agentId, path: database.path };
    await closeOpenClawAgentDatabaseByPathAsync(database.path, database.agentId);
    using peer = new (requireNodeSqlite().DatabaseSync)(target.path);
    const readEntries = entryCache.readExactSessionEntryCandidatesInDatabase;
    using _ = vi
      .spyOn(entryCache, "readExactSessionEntryCandidatesInDatabase")
      .mockImplementationOnce((...args) => {
        const selected = readEntries(...args);
        peer
          .prepare(
            "INSERT INTO session_transcript_archives (session_id, generation, session_key, reason, encoding, archive_blob, archive_sha256, archive_name, created_at) VALUES ('deleted-session', 'generation', ?, 'deleted', 'identity', X'', ?, 'pending.jsonl', 1)",
          )
          .run(sessionKey, "0".repeat(64));
        return selected;
      });
    withRetainedReader(target, () => {
      const read = () => readExact(target, env, [sessionKey], "lifecycle");
      expect(read()).toMatchObject({
        entries: [{ sessionKey, entry: { sessionId: "live-session" } }],
        pendingArchives: false,
      });
      expect(read().pendingArchives).toBe(true);
      peer.exec("UPDATE session_transcript_archives SET published_at = 2");
      expect(read().pendingArchives).toBe(false);
    });
  }));

it.each([false, true])("reads row metadata (continuation: %s)", (useContinuation) =>
  withDatabase(async (database, env) => {
    const sessionKey = "agent:main:cron:row-facts-\ufffd";
    const rawKey = "agent:main:cron:row-facts-\ud800";
    const sessionId = "row-facts-session";
    const siblingKey = "agent:main:cron:without-summary";
    const sessionKeys = [
      sessionKey,
      siblingKey,
      ...Array.from({ length: 61 }, (_, index) => `agent:main:cron:cohort-${index}`),
    ];
    writeSessionEntry(database, sessionKey, {
      sessionId,
      updatedAt: 1,
      label: "before",
      activitySummary: {
        version: 1,
        text: "Stored summary",
        updatedAt: 1,
        sessionId,
        generation: "hot-generation",
        maxSeq: 41,
        leafEntryId: null,
        coveredMessages: 1,
        totalMessages: 1,
        omittedContent: false,
      },
    });
    for (const key of sessionKeys.slice(1)) {
      writeSessionEntry(database, key, { sessionId: key, updatedAt: 1 });
    }
    recordSessionParticipant(
      { agentId: database.agentId, storePath: database.path, env, sessionKey },
      { identity: { type: "agent", id: "before-participant" }, promptedAt: 1 },
    );
    const boardKeys = sessionKeys.filter((_, index) => index % 2 === 0);
    const insertTab = database.db.prepare(
      "INSERT INTO board_tabs (session_key, tab_id, title, position, created_by, revision) VALUES (?, ?, 'Board', 0, 'user', 0)",
    );
    for (const key of boardKeys) {
      for (let tab = 0; tab < 4; tab++) {
        insertTab.run(key, `tab-${tab}`);
      }
    }
    database.db
      .prepare(
        "INSERT INTO transcript_rewrite_watermarks (session_id, generation, updated_at) VALUES (?, 'hot-generation', 1)",
      )
      .run(sessionId);
    database.db
      .prepare(
        "INSERT INTO session_transcript_cold_archives (session_id, generation, archive_name, archive_sha256, event_count, raw_bytes, archive_bytes, last_seq, archived_at, storage) VALUES (?, 'archive-generation', 'synthetic-archive', ?, 1, 0, 0, 41, 1, 'file')",
      )
      .run(sessionId, "0".repeat(64));
    const target = { agentId: database.agentId, path: database.path };
    await closeOpenClawAgentDatabaseByPathAsync(database.path, database.agentId);
    const peer = new (requireNodeSqlite().DatabaseSync)(target.path);
    const prepareRows = entryReads.prepareExactSessionEntryRowReads;
    const concurrentCommit = vi.spyOn(entryReads, "prepareExactSessionEntryRowReads");
    try {
      withRetainedReader(target, () => {
        const reader = openReader(target, env);
        if (useContinuation) {
          readExact(target, env, [sessionKey], "lifecycle");
        }
        const continuation = useContinuation
          ? captureCanonicalSessionReaderContinuation(reader)
          : undefined;
        if (useContinuation && !continuation) {
          throw new Error("Expected committed reader admission");
        }
        concurrentCommit.mockImplementationOnce((...args) => {
          const readRow = prepareRows(...args);
          // Commit after entry acquisition; the remaining facts must retain its original snapshot.
          runSqliteImmediateTransactionSync(peer, () => {
            peer
              .prepare(
                "UPDATE session_nodes SET entry_json = json_set(entry_json, '$.label', 'after') WHERE session_key = ?",
              )
              .run(sessionKey);
            peer.prepare("DELETE FROM board_tabs WHERE session_key = ?").run(sessionKey);
            peer
              .prepare("UPDATE session_participants SET actor_id = ? WHERE session_key = ?")
              .run("after-participant", sessionKey);
            peer
              .prepare(
                "UPDATE transcript_rewrite_watermarks SET generation = 'next-generation' WHERE session_id = ?",
              )
              .run(sessionId);
            peer
              .prepare(
                "UPDATE session_transcript_cold_archives SET last_seq = 42 WHERE session_id = ?",
              )
              .run(sessionId);
          });
          return readRow;
        });
        const exec = vi.spyOn(reader.db, "exec");
        const queries = trackSqliteStatementExecutions(
          requireNativeSqliteDatabase(reader.db),
          ["boards", "entries", "participants"],
          (sql) => {
            if (/\bfrom "session_nodes"/iu.test(sql) && sql.includes('"entry_json"')) {
              return "entries";
            }
            if (/\bfrom "board_tabs"/iu.test(sql)) {
              return "boards";
            }
            if (/\bfrom "session_participants"/iu.test(sql)) {
              return "participants";
            }
            return null;
          },
        );
        const parse = vi.spyOn(JSON, "parse");
        const entryParseCount = () =>
          parse.mock.calls.filter(
            ([value]) =>
              typeof value === "string" &&
              value.includes('"sessionId":') &&
              (value.includes(sessionId) ||
                sessionKeys.slice(1).some((key) => value.includes(key))),
          ).length;
        try {
          const read = (requestedKeys = [...sessionKeys, rawKey]) =>
            readSessionRowDatabaseFacts({
              kind: "session-row-facts",
              database: target,
              env,
              sessionKeys: requestedKeys,
              continuation: continuation?.receipt,
            });
          const first = read();
          expect(first.rows).toHaveLength(64);
          expect(queries.counts.boards).toBe(0);
          expect(queries.counts.entries).toBe(1);
          expect(queries.rowCounts.entries).toBe(63);
          expect(entryParseCount()).toBe(64);
          expect(first.rows.filter((row) => row.hasBoard).map((row) => row.sessionKey)).toEqual(
            boardKeys,
          );
          expect(first.rows[0]).toMatchObject({
            sessionKey,
            entry: {
              label: "before",
              participants: [{ identity: { type: "agent", id: "before-participant" } }],
              participantCount: 1,
            },
            hasBoard: true,
            activitySummaryWatermark: { generation: "hot-generation", maxSeq: 41 },
          });
          expect(first.rows[1]).toMatchObject({
            sessionKey: siblingKey,
            hasBoard: false,
          });
          expect(first.rows[1]).not.toHaveProperty("activitySummaryWatermark");
          expect(first.rows.at(-1)).toMatchObject({
            sessionKey: rawKey,
            entry: { label: "before" },
            hasBoard: false,
          });
          expect(read().rows[0]).toMatchObject({
            entry: {
              label: "after",
              participants: [{ identity: { type: "agent", id: "after-participant" } }],
              participantCount: 1,
            },
            hasBoard: false,
            activitySummaryWatermark: { generation: "next-generation", maxSeq: 42 },
          });
          expect(queries.counts.boards).toBe(0);
          expect(queries.counts.entries).toBe(2);
          expect(queries.counts.participants).toBe(0);
          expect(entryParseCount()).toBe(128);
          expect(
            exec.mock.calls
              .map(([sql]) => sql)
              .filter((sql) => /^(?:BEGIN|COMMIT|SAVEPOINT|RELEASE|ROLLBACK)\b/iu.test(sql)),
          ).toEqual(["BEGIN", "COMMIT", "BEGIN", "COMMIT"]);
          expect(read([boardKeys[1]!]).rows[0]?.hasBoard).toBe(true);
        } finally {
          continuation?.release();
          exec.mockRestore();
          parse.mockRestore();
          queries.restore();
        }
      });
    } finally {
      concurrentCommit.mockRestore();
      peer.close();
    }
  }),
);

it("consumes admitted board absence for a cohort and observes first use and published DDL", () =>
  withDatabase(async (database, env) => {
    const sessionKeys = Array.from(
      { length: 64 },
      (_, index) => `agent:main:cron:absent-boards-${index}`,
    );
    for (const sessionKey of sessionKeys) {
      writeSessionEntry(database, sessionKey, { sessionId: sessionKey, updatedAt: 1 });
    }
    database.db.exec("DROP TABLE board_widgets; DROP TABLE board_tabs");
    const target = { agentId: database.agentId, path: database.path };
    await closeOpenClawAgentDatabaseByPathAsync(database.path, database.agentId);
    using peer = openNodeSqliteDatabase(target.path);

    withRetainedReader(target, () => {
      const reader = openReader(target, env);
      const read = () =>
        readSessionRowDatabaseFacts({
          kind: "session-row-facts",
          database: target,
          env,
          sessionKeys,
        });
      const queries = trackSqliteStatementExecutions(
        requireNativeSqliteDatabase(reader.db),
        ["boards", "catalog"],
        (sql) =>
          /sqlite_master/iu.test(sql)
            ? "catalog"
            : /\bfrom "board_tabs"/iu.test(sql)
              ? "boards"
              : null,
      );
      try {
        for (let refresh = 0; refresh < 2; refresh++) {
          const result = read();
          expect(result.rows).toHaveLength(64);
          expect(result.rows.every((row) => !row.hasBoard)).toBe(true);
        }
        expect(queries.counts).toEqual({ boards: 0, catalog: 0 });
      } finally {
        queries.restore();
      }
      boardStore.ensureBoardSchema({ db: peer, path: target.path });
      peer
        .prepare(
          "INSERT INTO board_tabs (session_key, tab_id, title, position, created_by, revision) VALUES (?, 'tab', 'Board', 0, 'user', 0)",
        )
        .run(sessionKeys[0]!);
      expect(
        read()
          .rows.filter((row) => row.hasBoard)
          .map((row) => row.sessionKey),
      ).toEqual([sessionKeys[0]]);
      peer.exec("DROP TABLE board_widgets; DROP TABLE board_tabs");
      expect(read().rows.every((row) => !row.hasBoard)).toBe(true);
    });
  }));

it.each(["worker", "exact", "full", "children", "worktree", "source-checks", "row-facts"] as const)(
  "refuses unavailable session metadata in the %s reader instead of reporting missing sessions",
  (reader) =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ env }) => {
      const storePath = resolveOpenClawAgentSqlitePath({ agentId: "main", env });
      const sessionKeys = ["agent:main:subagent:retained"];
      const read = () =>
        reader === "row-facts"
          ? readSessionRowDatabaseFacts({
              kind: "session-row-facts",
              database: { agentId: "main", path: storePath },
              env,
              sessionKeys,
            }).rows
          : readExactSessionEntriesWithLifecycle({
              kind: "session-exact-entries",
              database: { agentId: "main", path: storePath },
              env,
              ...(reader === "children"
                ? {
                    selection: { kind: "children" as const, parentSessionKeys: sessionKeys },
                    projection: "list" as const,
                  }
                : {
                    sessionKeys,
                    projection:
                      reader === "exact" || reader === "full" || reader === "worktree"
                        ? reader
                        : "list",
                  }),
              ...(reader === "source-checks" ? { sourceChecks: [] } : {}),
            }).entries;
      expect(read()).toEqual([]);
      fs.mkdirSync(path.dirname(storePath), { recursive: true });
      fs.writeFileSync(storePath, "");
      expect(read).toThrow("Session metadata unavailable (schema-missing)");
    }),
);

it("returns detached metadata and rejects asynchronous batch consumers", () =>
  withDatabase(async (database, env) => {
    const sessionKey = "agent:main:consumer";
    writeSessionEntry(database, sessionKey, { sessionId: "consumer-session", updatedAt: 1 });
    const input = { agentId: "main", storePath: database.path, sessionKeys: [sessionKey], env };
    await withSessionEntriesFromStoresInWorker([input], ([read]) => {
      expect(read!.result.entries[0]?.entry.sessionId).toBe("consumer-session");
      read!.assertCurrent();
    });
    await expect(withSessionEntriesFromStoresInWorker([input], async () => {})).rejects.toThrow(
      "consumers must remain synchronous",
    );
  }));

function seedRetainedSessionHeader(
  database: ReturnType<typeof openOpenClawAgentDatabase>,
  sessionKey: string,
  sessionId: string,
) {
  writeSessionEntry(database, sessionKey, { sessionId, updatedAt: 1 });
  database.db
    .prepare("UPDATE session_nodes SET entry_json = '{}' WHERE session_key = ?")
    .run(sessionKey);
  database.db
    .prepare("UPDATE session_nodes SET entry_valid = -1 WHERE session_key = ?")
    .run(sessionKey);
}

it.each(["sharing", "list"] as const)(
  "returns %s metadata through the worker boundary",
  (projection) =>
    withDatabase(async (database, env) => {
      const sessionKey = "agent:main:retained-header";
      seedRetainedSessionHeader(database, sessionKey, "retained-session");
      replaceSessionEntrySync(
        { agentId: "main", env, sessionKey: "agent:main:ordinary" },
        {
          sessionId: "ordinary-session",
          updatedAt: 1,
          skillsSnapshot: { prompt: "saved prompt stays in storage", skills: [] },
        },
      );
      const result = await readSessionEntriesFromStoreInWorker({
        agentId: "main",
        storePath: database.path,
        env,
        sessionKeys: [sessionKey, "agent:main:ordinary", "agent:main:absent"],
        projection,
      });
      expect(result.entries.map((row) => row.sessionKey)).toEqual(["agent:main:ordinary"]);
      expect(result.entries[0]?.entry).not.toHaveProperty("skillsSnapshot");
      if (projection === "sharing") {
        expect(result.sharing?.placeholders).toEqual([
          { sessionKey, sessionId: "retained-session" },
        ]);
        expect(result.sharing?.members).toEqual([
          { sessionKey: "agent:main:ordinary", identityIds: [] },
        ]);
      } else {
        expect(result.sharing).toBeUndefined();
      }
    }),
);

it("keeps healthy production reads available and reports a quarantined sibling", () =>
  withDatabase(async (database, env) => {
    const healthy = "agent:main:healthy-production";
    const broken = "agent:main:broken-production";
    for (const sessionKey of [healthy, broken]) {
      writeSessionEntry(database, sessionKey, { sessionId: sessionKey, updatedAt: 1 });
    }
    markCanonicalSessionValidationPending(database, [broken]);
    database.db
      .prepare("UPDATE session_nodes SET entry_json = '{', entry_valid = 0 WHERE session_key = ?")
      .run(broken);
    await closeOpenClawAgentDatabaseByPathAsync(database.path, database.agentId);

    const healthyEntry = await readSessionEntryReadOnlyInWorker({
      agentId: database.agentId,
      storePath: database.path,
      sessionKey: healthy,
      env,
    });
    const quarantined: string[][] = [];
    const summaries = await readSessionEntrySummariesInWorker({
      agentId: database.agentId,
      storePath: database.path,
      env,
      captureInvalidSessionKeys: (keys) => quarantined.push([...keys]),
    });

    expect(healthyEntry?.sessionId).toBe(healthy);
    expect(summaries.map(({ sessionKey }) => sessionKey)).toEqual([healthy]);
    expect(quarantined).toEqual([[broken]]);
    await expect(
      readSessionEntryReadOnlyInWorker({
        agentId: database.agentId,
        storePath: database.path,
        sessionKey: broken,
        env,
      }),
    ).rejects.toThrow(
      /invalid persisted session row requires repair for agent:main:broken-production.*openclaw doctor --fix/,
    );
  }));

it.each(["label", "session-id-or-key", "transcript-aliases"] as const)(
  "refuses a quarantined row selected by %s",
  (selector) =>
    withDatabase(async (database, env) => {
      const sessionKey = "agent:main:selector-quarantine";
      writeSessionEntry(database, sessionKey, {
        sessionId: "selector-session",
        updatedAt: 1,
        label: "selector-label",
      });
      markCanonicalSessionValidationPending(database, [sessionKey]);
      database.db
        .prepare("UPDATE session_nodes SET entry_valid = -1 WHERE session_key = ?")
        .run(sessionKey);
      await closeOpenClawAgentDatabaseByPathAsync(database.path, database.agentId);

      const request =
        selector === "label"
          ? {
              kind: "session-exact-entries" as const,
              database: { agentId: database.agentId, path: database.path },
              env,
              selection: { kind: "label" as const, label: "selector-label" },
              projection: "list" as const,
            }
          : selector === "session-id-or-key"
            ? {
                kind: "session-exact-entries" as const,
                database: { agentId: database.agentId, path: database.path },
                env,
                selection: { kind: "session-id-or-key" as const, sessionIdOrKey: sessionKey },
                projection: "list" as const,
              }
            : {
                kind: "session-exact-entries" as const,
                database: { agentId: database.agentId, path: database.path },
                env,
                sessionKeys: [],
                selection: {
                  kind: "transcript-aliases" as const,
                  sessionIds: ["selector-session"],
                },
                projection: "list" as const,
              };
      expect(() => readExactSessionEntriesWithLifecycle(request)).toThrow(
        /invalid persisted session row requires repair for agent:main:selector-quarantine.*openclaw doctor --fix/,
      );
    }),
);

it.each(["selected", "listing"] as const)("quarantines dirty siblings in %s worker reads", (mode) =>
  withDatabase(async (database, env) => {
    const sessionKey = "agent:main:selected";
    const sibling = "agent:main:matrix:channel:!mixed:example.org";
    for (const key of [sessionKey, sibling]) {
      writeSessionEntry(database, key, { sessionId: key, updatedAt: 1 });
    }
    const read = async () =>
      mode === "listing"
        ? readSessionEntrySummariesInWorker({
            agentId: "main",
            storePath: database.path,
            env,
          })
        : (
            await readSessionEntriesFromStoreInWorker({
              agentId: "main",
              storePath: database.path,
              env,
              sessionKeys: [sessionKey],
              projection: "list",
            })
          ).entries;
    expect(await read()).toHaveLength(mode === "listing" ? 2 : 1);
    markCanonicalSessionValidationPending(database, [sibling]);
    database.db.prepare("UPDATE session_nodes SET entry_json = ? WHERE session_key = ?").run(
      JSON.stringify({
        sessionId: sibling,
        updatedAt: 1,
        delivery: normalizeSessionDeliveryState({
          context: { channel: "matrix", to: "!Mixed:example.org" },
        }),
      }),
      sibling,
    );
    database.db
      .prepare("UPDATE session_nodes SET entry_valid = 1 WHERE session_key = ?")
      .run(sibling);
    // The dirty sibling is quarantined; the healthy selected row remains readable.
    await expect(read()).resolves.toHaveLength(1);
  }),
);

it("returns only matching session summaries from the worker across key namespaces", () =>
  withDatabase(async (database, env) => {
    const supervision = "harness:codex:supervision:requested";
    const keys = [
      "agent:main:discord:channel:999",
      "agent:other:discord:channel:111:thread:999:branch",
      "agent:main:discord:channel:99900",
      "agent:main:discord:channel:1999",
      `agent:main:${supervision}`,
      `agent:other:${supervision}`,
      `agent:other:${supervision}:other`,
      "global",
      "agent:other:zalouser:group:peer",
      "agent:other:zalouser:groups:peer",
    ];
    for (const sessionKey of keys) {
      writeSessionEntry(database, sessionKey, { sessionId: sessionKey, updatedAt: 1 });
    }
    const scope = { agentId: "main", storePath: database.path, env };
    const full = await readSessionEntrySummariesInWorker(scope);
    expect(full.map(({ sessionKey }) => sessionKey)).toEqual(keys.toSorted());
    await expect(
      readSessionEntrySummariesInWorker({
        ...scope,
        keySelection: { kind: "segment", segment: "999" },
      }),
    ).resolves.toEqual(full.filter(({ sessionKey }) => /:999(?::|$)/i.test(sessionKey)));
    await expect(
      readSessionEntrySummariesInWorker({
        ...scope,
        keySelection: { kind: "agent-rest", rests: [supervision] },
      }),
    ).resolves.toEqual(full.filter(({ sessionKey }) => sessionKey.endsWith(`:${supervision}`)));
    await expect(
      readSessionEntrySummariesInWorker({
        ...scope,
        keySelection: { kind: "agent-namespace", namespace: "zalouser:group" },
      }),
    ).resolves.toEqual(full.filter(({ sessionKey }) => sessionKey === keys[8]));
    await expect(
      readSessionEntrySummariesInWorker({
        ...scope,
        keySelection: { kind: "exact", keys: [keys[4]!, "agent:main:absent", keys[4]!] },
      }),
    ).resolves.toEqual(full.filter(({ sessionKey }) => sessionKey === keys[4]));
  }));

it(
  "discovers restart markers in a large session store within the transcript worker limit",
  () =>
    withDatabase(async (database, env) => {
      const expected: string[] = [];
      const history = "synthetic transcript ".repeat(8_192);
      const checkpoints = '{"id":"checkpoint","entries":[]},'.repeat(24_000).slice(0, -1);
      runOpenClawAgentWriteTransaction(
        (writer) => {
          const saveMetadata = writer.db.prepare(
            "UPDATE session_nodes SET entry_json = ? WHERE session_key = ?",
          );
          for (let index = 0; index < 260; index++) {
            const sessionId = `restart-fixture-${String(index).padStart(3, "0")}`;
            const sessionKey = `agent:main:${sessionId}`;
            const entry = { sessionId, updatedAt: 1 };
            writeSessionEntry(writer, sessionKey, entry);
            const marker = index >= 16 && index % 4 === 0 ? ',"resumeAfterRestart":{}' : "";
            saveMetadata.run(
              `${JSON.stringify(entry).slice(0, -1)}${marker},"compactionCheckpoints":[${checkpoints}]}`,
              sessionKey,
            );
            if (marker) {
              expected.push(sessionKey);
              appendTranscriptEventsInTransaction(
                writer,
                resolveSqliteTranscriptScope({ agentId: "main", env, sessionKey, sessionId }),
                [
                  { type: "session", version: 3, id: sessionId },
                  ...Array.from({ length: 12 }, (_, event) => ({
                    type: "message" as const,
                    id: `m${event}`,
                    parentId: event ? `m${event - 1}` : null,
                    message: { role: "user" as const, content: history },
                  })),
                ],
              );
            }
          }
        },
        { agentId: "main", env },
      );
      await closeOpenClawAgentDatabaseByPathAsync(database.path, database.agentId);
      const summaries = await readSessionEntrySummariesInWorker({
        agentId: "main",
        storePath: database.path,
        env,
        restartRecovery: {
          select: ({ entry }) => Boolean(entry.resumeAfterRestart),
          signal: new AbortController().signal,
        },
      });
      expect(summaries.map(({ sessionKey }) => sessionKey)).toEqual(expected);
    }),
  30_000,
);

it("reads retained headers and entries from one committed sharing snapshot", () =>
  withDatabase(async (database, env) => {
    const sessionKey = "agent:main:retained-snapshot";
    seedRetainedSessionHeader(database, sessionKey, "retained-session");
    const target = { agentId: database.agentId, path: database.path };
    await closeOpenClawAgentDatabaseByPathAsync(database.path, database.agentId);
    using peer = new (requireNodeSqlite().DatabaseSync)(target.path);
    const readEntries = entryCache.readExactSessionEntryCandidatesInDatabase;
    using _ = vi
      .spyOn(entryCache, "readExactSessionEntryCandidatesInDatabase")
      .mockImplementationOnce((...args) => {
        const selected = readEntries(...args);
        runSqliteImmediateTransactionSync(peer, () => {
          peer
            .prepare("UPDATE session_nodes SET entry_json = ? WHERE session_key = ?")
            .run(JSON.stringify({ sessionId: "retained-session", updatedAt: 1 }), sessionKey);
          peer
            .prepare("UPDATE session_nodes SET entry_valid = 1 WHERE session_key = ?")
            .run(sessionKey);
        });
        return selected;
      });
    withRetainedReader(target, () => {
      const read = () => readExact(target, env, [sessionKey], "sharing");
      const first = read();
      expect(first.entries).toEqual([]);
      expect(first.sharing?.placeholders).toEqual([{ sessionKey, sessionId: "retained-session" }]);
      const next = read();
      expect(next.entries).toMatchObject([
        { sessionKey, entry: { sessionId: "retained-session" } },
      ]);
      expect(next.sharing?.placeholders).toEqual([]);
    });
  }));

it("settles header-only history without a bounded transcript read", () =>
  withDatabase(async (database, env) => {
    const sessions = [
      { sessionKey: "agent:main:header-only", sessionId: "header-only", messages: false },
      { sessionKey: "agent:main:messaged", sessionId: "messaged", messages: true },
    ];
    for (const { sessionKey, sessionId, messages } of sessions) {
      writeSessionEntry(database, sessionKey, { sessionId, updatedAt: 1 });
      runOpenClawAgentWriteTransaction(
        (writer) =>
          appendTranscriptEventsInTransaction(
            writer,
            resolveSqliteTranscriptScope({ agentId: "main", env, sessionKey, sessionId }),
            [
              { type: "session", version: 3, id: sessionId },
              ...(messages
                ? [
                    {
                      type: "message",
                      id: "m1",
                      parentId: null,
                      message: { role: "user", content: "Hi" },
                    },
                  ]
                : []),
            ],
          ),
        { agentId: "main", env },
      );
    }
    // Rows written before the cache existed carry no row transcript facts.
    database.db.exec("UPDATE session_windows SET row_transcript_json = NULL");
    const target = { agentId: database.agentId, path: database.path };
    await closeOpenClawAgentDatabaseByPathAsync(database.path, database.agentId);
    const derive = vi.spyOn(transcriptBackfillWorker, "readSessionRowTranscriptFieldsInDatabase");
    const { rows } = readSessionRowDatabaseFacts({
      kind: "session-row-facts",
      database: target,
      env,
      sessionKeys: sessions.map((session) => session.sessionKey),
      transcript: true,
    });
    expect(rows.map((row) => [row.sessionKey, row.transcriptHasMessages])).toEqual([
      ["agent:main:header-only", false],
      ["agent:main:messaged", true],
    ]);
    expect(derive.mock.calls.map(([, params]) => params.sessionId)).toEqual(["messaged"]);

    for (const { sessionKey, sessionId } of sessions) {
      runOpenClawAgentWriteTransaction(
        (writer) =>
          transcriptBackfillWorker.backfillSessionRowTranscriptFieldsInDatabase(writer, {
            agentId: "main",
            storePath: database.path,
            sessionKey,
            sessionId,
          }),
        { agentId: "main", env },
      );
    }
    await closeOpenClawAgentDatabaseByPathAsync(database.path, database.agentId);
    derive.mockClear();
    const stored = readSessionRowDatabaseFacts({
      kind: "session-row-facts",
      database: target,
      env,
      sessionKeys: sessions.map((session) => session.sessionKey),
      transcript: true,
    });
    expect(stored.rows.map((row) => [row.sessionKey, row.transcriptHasMessages])).toEqual([
      ["agent:main:header-only", false],
      ["agent:main:messaged", true],
    ]);
    expect(derive).not.toHaveBeenCalled();

    {
      using peer = openNodeSqliteDatabase(database.path);
      peer.exec(
        "UPDATE session_windows SET row_transcript_updated_at = row_transcript_updated_at - 1",
      );
    }
    await closeOpenClawAgentDatabaseByPathAsync(database.path, database.agentId);
    derive.mockClear();
    const stale = readSessionRowDatabaseFacts({
      kind: "session-row-facts",
      database: target,
      env,
      sessionKeys: sessions.map((session) => session.sessionKey),
    });
    expect(stale.rows.map((row) => [row.sessionKey, row.transcriptHasMessages])).toEqual([
      ["agent:main:header-only", false],
      ["agent:main:messaged", undefined],
    ]);
    expect(derive).not.toHaveBeenCalled();
  }));

it.each(["unsettled marker", "missing window"] as const)(
  "refuses an uncertified retained header with %s instead of reporting absence",
  (defect) =>
    withDatabase(async (database, env) => {
      const sessionKey = "agent:main:uncertified-header";
      seedRetainedSessionHeader(database, sessionKey, "uncertified-session");
      if (defect === "unsettled marker") {
        database.db
          .prepare("UPDATE session_nodes SET entry_valid = 0 WHERE session_key = ?")
          .run(sessionKey);
      } else {
        database.db.prepare("DELETE FROM session_windows WHERE session_key = ?").run(sessionKey);
      }
      await expect(
        readSessionEntriesFromStoreInWorker({
          agentId: "main",
          storePath: database.path,
          env,
          sessionKeys: [sessionKey],
          projection: "sharing",
        }),
      ).rejects.toThrow();
    }),
);

it("keeps durable delivery generations live only through same-generation writes", () =>
  withOpenClawTestState({ scenario: "minimal" }, async ({ env }) => {
    const sessionKey = "agent:main:delivery";
    const scope = { agentId: "main", sessionKey, env };
    const entry = { sessionId: "original", updatedAt: 1 };
    replaceSessionEntrySync(scope, entry);
    const database = openOpenClawAgentDatabase(toDatabaseOptions(resolveSqliteScope(scope)));
    const descriptor = {
      agentId: "main",
      storePath: database.path,
      sessionKey,
      sessionId: entry.sessionId,
      lifecycleRevision: null,
    };
    const other = openOpenClawAgentDatabase({
      agentId: "main",
      env,
      path: path.join(path.dirname(database.path), "other", "openclaw-agent.sqlite"),
    });
    writeSessionEntry(other, sessionKey, { sessionId: "another-store-session", updatedAt: 1 });
    const unavailable = expect.objectContaining({
      code: "SESSION_DELIVERY_GENERATION_UNAVAILABLE",
    });
    const revoked = expect.objectContaining({ code: "SESSION_DELIVERY_GENERATION_REVOKED" });
    const authority = await prepareChatDeliveryLease(chatRef(descriptor));
    try {
      await runSessionMutation({
        scope: database.path,
        identities: [sessionKey, entry.sessionId],
        prepare: async () => {
          expect(authority.assertCurrent).toThrow(unavailable);
        },
        run: async () => {
          expect(authority.assertCurrent).toThrow(unavailable);
        },
      });
      authority.assertCurrent();
      replaceSessionEntrySync(scope, {
        ...entry,
        updatedAt: 2,
        delivery: normalizeSessionDeliveryState({
          context: { channel: "matrix", accountId: "another-account", to: "!ordinary:example" },
          origin: { provider: "matrix", accountId: "another-account", to: "!ordinary:example" },
        }),
        activeWriterRunId: "new-ordinary-run",
      });
      addSessionMember(
        { ...scope, storePath: database.path },
        { identityId: "ordinary-member", addedBy: "owner", addedAt: 2 },
      );
      const queries = trackSqliteStatementExecutions(
        requireNativeSqliteDatabase(database.db),
        ["all"],
        () => "all",
      );
      try {
        authority.assertCurrent();
        // Native writers can share a handle with raw SDK writes; one final row read certifies it.
        expect(queries.counts.all).toBe(1);
        authority.assertCurrent();
        expect(queries.counts.all).toBe(1);
      } finally {
        queries.restore();
      }
      // A revisionless descriptor links the chat by key: each store resolves its own entry.
      const otherStore = await prepareChatDeliveryLease(
        chatRef({
          ...descriptor,
          storePath: other.path,
        }),
      );
      otherStore.assertCurrent();
      otherStore.release();
      authority.assertCurrent();
      replaceSessionEntrySync(scope, { ...entry, lifecycleRevision: "reset-generation" });
      expect(authority.assertCurrent).toThrow(revoked);
      // A revisionless descriptor is key-linked, so a fresh lease follows the reset chat.
      (await prepareChatDeliveryLease(chatRef(descriptor))).release();
      const replay = await prepareChatDeliveryLease(
        chatRef({
          ...descriptor,
        }),
      );
      try {
        replay.assertCurrent();
        runOpenClawAgentWriteTransaction(
          (writer) => {
            deleteSessionEntryRows(writer, sessionKey);
            writeSessionEntry(writer, sessionKey, { sessionId: "replacement", updatedAt: 3 });
          },
          toDatabaseOptions(resolveSqliteScope(scope)),
        );
        expect(replay.assertCurrent).toThrow(revoked);
        (await prepareChatDeliveryLease(chatRef(descriptor))).release();
        const replacement = await prepareChatDeliveryLease(
          chatRef({
            ...descriptor,
          }),
        );
        replacement.assertCurrent();
        replacement.release();
        expect(replacement.assertCurrent).toThrow(unavailable);
      } finally {
        replay.release();
      }
    } finally {
      authority.release();
    }
  }));

it("orders native reads with writers and ignores unrelated metadata notifications", () =>
  withDatabase(async (database, env) => {
    const sessionKey = "agent:main:ordered-consumer";
    writeSessionEntry(database, sessionKey, { sessionId: "ordered-session", updatedAt: 1 });
    const input = { agentId: "main", storePath: database.path, sessionKeys: [sessionKey], env };
    let escaped: (() => void) | undefined;
    await withSessionEntriesFromStoresInWorker(
      [input],
      ([read]) => {
        escaped = read!.assertCurrent;
        sessionChanges.emit({ sessionKey, scope: "runtime" });
        sessionChanges.emit({ all: true, scope: "agent-runs" });
        sessionChanges.emit({ all: true, scope: "worker-placements" });
        sessionChanges.emit({ all: true, scope: "profiles" });
        sessionChanges.emit({ sessionKey, agentId: "main" });
        sessionChanges.emit({ sessionKey, storePath: database.path, facts: { kind: "unchanged" } });
        sessionChanges.emit({
          all: true,
          scope: { storePath: path.join(path.dirname(database.path), "unrelated.sqlite") },
          factsInvalidated: true,
        });
        read!.assertCurrent();
        expect(read!.result.entries[0]?.entry.sessionId).toBe("ordered-session");
        sessionChanges.emit({ sessionKey, storePath: database.path, factsInvalidated: true });
        expect(read!.assertCurrent).toThrow("Session entry changed during read");
      },
      { ordered: true },
    );
    expect(escaped).toThrow("consumer is no longer active");
    await expect(
      runOpenClawAgentWriteAdmission({ agentId: "main", path: database.path, env }, () =>
        withSessionEntriesFromStoresInWorker([input], () => {}, { ordered: true }),
      ),
    ).resolves.toBeUndefined();
  }));

it.each(["entry", "store", "topology", "native"] as const)(
  "revokes an ordered reader after authoritative %s changes",
  (change) =>
    withDatabase(async (database, env) => {
      const sessionKey = "agent:main:changed-consumer";
      writeSessionEntry(database, sessionKey, { sessionId: "original", updatedAt: 1 });
      let consumed = 0;
      const reading = withSessionEntriesFromStoresInWorker(
        [{ agentId: "main", storePath: database.path, sessionKeys: [sessionKey], env }],
        ([read]) => {
          consumed += 1;
          read!.assertCurrent();
          if (change === "entry") {
            writeSessionEntry(database, sessionKey, { sessionId: "successor", updatedAt: 2 });
          } else if (change === "native") {
            database.db
              .prepare("UPDATE session_nodes SET updated_at = updated_at + 1 WHERE session_key = ?")
              .run(sessionKey);
            read!.assertCurrent();
          } else if (change === "store") {
            sessionChanges.emit({
              all: true,
              scope: { storePath: database.path },
              factsInvalidated: true,
            });
          } else {
            sessionChanges.emit({ all: true, scope: "stores" });
          }
          expect(read!.assertCurrent).toThrow("Session entry changed during read");
        },
        { ordered: true },
      );
      if (change === "native") {
        await expect(reading).rejects.toThrow("Session entry changed during read");
      } else {
        await reading;
      }
      expect(consumed).toBe(1);
    }),
);
