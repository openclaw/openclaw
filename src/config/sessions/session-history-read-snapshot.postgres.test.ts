import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { progressCardStore } from "../../gateway/progress-card-store.js";
import {
  readChatHistoryPage,
  readChatHistoryMessageById,
} from "../../gateway/server-methods/chat-history-pages.js";
import { readChatHistoryPendingInputs } from "../../gateway/server-methods/chat-history-pending-inputs.js";
import { historyParams, messageEvent } from "../../gateway/session-history-events.test-support.js";
import { readSessionHistoryRequest } from "../../gateway/session-history-worker-reader.js";
import {
  installDatabaseProcessRole,
  withEngineStoreAdmission,
} from "../../infra/database-engine/admission-scope.js";
import {
  getDatabaseEngineSelection,
  withDatabaseEngineSelection,
} from "../../infra/database-engine/context.js";
import {
  mixedAgentConnection,
  useMixedAgentPair,
} from "../../infra/database-engine/mixed-agent.conformance.test-support.js";
import {
  areDiagnosticsEnabledForProcess,
  setDiagnosticsEnabledForProcess,
  registerDiagnosticExporterListener,
  waitForDiagnosticEventsDrained,
  type DiagnosticExporterPrivateData,
} from "../../infra/diagnostic-events.js";
import { markTrustedOtelDiagnosticListener } from "../../infra/diagnostic-otel-listener-provenance.js";
import {
  createDiagnosticTraceContext,
  formatDiagnosticTraceparent,
  runWithDiagnosticTraceContext,
} from "../../infra/diagnostic-trace-context.js";
import { registerDiagnosticTracePropagationBridge } from "../../infra/diagnostic-trace-propagation.js";
import { isPostgresSqlConnection } from "../../infra/sql-connection.js";
import { readDatabasePathIdentitySync } from "../../infra/sqlite-worker-identity.js";
import {
  OpenClawAgentDatabaseReadOnlyScope,
  runInScopedOpenClawAgentReadSnapshot,
  withScopedOpenClawAgentDatabaseReadOnly,
} from "../../state/openclaw-agent-db-readonly-scope.js";
import { withOpenClawAgentDatabaseReadOnly } from "../../state/openclaw-agent-db-readonly.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { loadAgentTranscriptReadOperations } from "../../state/openclaw-agent-execution-transcript.worker.js";
import { getTranscriptLibrary } from "../../transcripts/library.js";
import {
  createTranscriptLibraryStoreFixture,
  transcriptLibrarySession,
} from "../../transcripts/library.store.test-support.js";
import { cursorScope, encodeCursor } from "../../transcripts/store-read.js";
import { transcriptSessionSelector } from "../../transcripts/store.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../runtime-snapshot.js";
import { stageSessionPendingInput } from "./session-accessor.pending-inputs.js";
import { replaceSessionEntrySync } from "./session-accessor.sqlite-entry.js";
import {
  resolveSqliteTranscriptScope,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import {
  ensureTranscriptGenerationInTransaction,
  ensureTranscriptSessionRoot,
} from "./session-accessor.sqlite-transcript-state.js";
import { replaceSqliteTranscriptEventsInTransaction } from "./session-accessor.sqlite-transcript-store.js";
import { prepareSessionHistoryReadOperation } from "./session-history-read-operation.worker.js";
import { createUserPendingInput } from "./session-pending-input.test-support.js";
import { reconcileSessionTranscriptIndexInTransaction } from "./session-transcript-index.js";
import { createSessionTranscriptHistoryPool } from "./session-transcript-read-pools.js";
import { withHistoryDatabase } from "./session-transcript-worker-scopes.js";
import { createTranscriptEventInserter } from "./transcript-payload.js";

const statements = channel("openclaw.database.statement");
let observed: string[] = [];
const observe = (message: unknown) => {
  observed.push((message as { sql?: string }).sql ?? "");
};
const begins = () => observed.filter((sql) => /^BEGIN\b/i.test(sql));
const closes = () => observed.filter((sql) => /^(?:COMMIT|ROLLBACK)$/i.test(sql));

afterEach(() => {
  statements.unsubscribe(observe);
  observed = [];
});

describe.skipIf(!mixedAgentConnection)("PostgreSQL chat.history page reads", () => {
  const pair = useMixedAgentPair("postgres", "postgres");
  beforeAll(() => {
    installDatabaseProcessRole("cli-oneshot");
  });

  it("reads legacy messages through the history worker with bounded query batches", async () => {
    const database = openOpenClawAgentDatabase({ agentId: "main" });
    const sessionId = randomUUID();
    const scope = {
      agentId: "main",
      storePath: database.path,
      sessionKey: `agent:main:history-${sessionId}`,
      sessionId,
    };
    const ids = Array.from({ length: 300 }, (_, index) =>
      index === 299 ? "needle" : `needle-${index}`,
    );
    replaceSessionEntrySync(scope, { sessionId, updatedAt: 1 });
    const resolved = resolveSqliteTranscriptScope(scope);
    runOpenClawAgentWriteTransaction((writable) => {
      ensureTranscriptSessionRoot(writable, resolved, 1);
      ensureTranscriptGenerationInTransaction(writable, sessionId);
      const insert = createTranscriptEventInserter(writable.db, sessionId);
      for (const [seq, id] of ids.entries()) {
        insert({
          seq,
          eventJson: JSON.stringify(
            messageEvent(
              id,
              { role: "assistant", content: "Bounded lookup" },
              ids[seq - 1] ?? null,
            ),
          ),
          createdAt: seq + 1,
        });
      }
      reconcileSessionTranscriptIndexInTransaction(writable.db, sessionId);
    }, toDatabaseOptions(resolved));
    const target = {
      transcript: { ...scope, sessionFile: scope.sessionKey },
      database: { agentId: database.agentId, path: database.path },
      entryValidationKey: scope.sessionKey,
    };
    await withHistoryDatabase(target.database, "history.by-id", async () => {
      const retained = withScopedOpenClawAgentDatabaseReadOnly(({ db }) => db, target.database);
      if (!retained.found || !isPostgresSqlConnection(retained.value)) {
        throw new Error("Expected the retained PostgreSQL history reader");
      }
      const db = retained.value;
      const batches: Array<{ rows: number; limit: unknown; keyset: boolean }> = [];
      const query = db.query.bind(db);
      const observer = vi.spyOn(db, "query").mockImplementation((sql, parameters) => {
        const result = query(sql, parameters);
        if (
          sql.includes('as "event_seq"') &&
          sql.includes('"identity"."seq" is null') &&
          sql.includes('"session_transcript_active_events" as "active"')
        ) {
          batches.push({
            rows: result.rows.length,
            limit: parameters?.at(-1),
            keyset: /"active"\."active_position" < \$/u.test(sql),
          });
        }
        return result;
      });
      const read = (messageId: string) =>
        readSessionHistoryRequest(
          {
            kind: "message-by-id",
            params: {
              target: target.transcript,
              messageId,
              options: { currentOnly: true, maxBytes: 64 * 1024 },
            },
          },
          target,
        );
      try {
        expect(await read("needle-")).toMatchObject({
          kind: "message-by-id",
          result: { found: false, oversized: false },
        });
        expect(batches).toEqual([
          { rows: 128, limit: 128, keyset: false },
          { rows: 128, limit: 128, keyset: true },
          { rows: 43, limit: 128, keyset: true },
        ]);
        const missing = batches.splice(0);
        expect(await read("needle")).toMatchObject({
          kind: "message-by-id",
          result: {
            found: true,
            seq: 300,
            message: { role: "assistant", content: "Bounded lookup" },
          },
        });
        expect(batches).toEqual([{ rows: 128, limit: 128, keyset: false }]);
        console.info("history-worker navigation batches", { missing, found: batches });
      } finally {
        observer.mockRestore();
      }
    });
  });

  it.each([
    { name: "sparse page", entry: {}, provider: undefined },
    {
      name: "Claude CLI session after a provider switch",
      entry: { cliSessionBindings: { "claude-cli": { sessionId: "claude-session" } } },
      provider: "openai",
    },
  ])("reads a $name in one read-only snapshot", async ({ entry, provider }) => {
    const database = withEngineStoreAdmission(() => openOpenClawAgentDatabase({ agentId: "main" }));
    const sessionId = randomUUID();
    const scope = {
      agentId: "main",
      storePath: database.path,
      sessionKey: `agent:main:history-${sessionId}`,
      sessionId,
    };
    const ids = Array.from({ length: 252 }, (_, index) => `row-${index}`);
    withEngineStoreAdmission(() => {
      replaceSessionEntrySync(scope, { sessionId, updatedAt: 1 });
      const resolved = resolveSqliteTranscriptScope(scope);
      runOpenClawAgentWriteTransaction(
        (writable) =>
          replaceSqliteTranscriptEventsInTransaction(writable, resolved, [
            { type: "session", version: 3, id: sessionId },
            ...ids.map((id, index) =>
              messageEvent(
                id,
                index === 0
                  ? { role: "user", content: "Question before silent activity" }
                  : {
                      role: "assistant",
                      content: index === ids.length - 1 ? "Visible final answer" : "NO_REPLY",
                    },
                ids[index - 1] ?? null,
              ),
            ),
          ]),
        toDatabaseOptions(resolved),
      );
    });
    const target = { agentId: "main", path: database.path };
    statements.subscribe(observe);
    const reply = await withHistoryDatabase(target, "history.rpc", () =>
      readSessionHistoryRequest(
        {
          kind: "rpc",
          params: {
            ...historyParams(scope, { sessionId, updatedAt: 1, ...entry }),
            provider,
            max: 2,
          },
        },
        {
          transcript: { ...scope, sessionFile: scope.sessionKey },
          database: target,
          stateDatabase: {
            path: path.join(pair.root, "state", "openclaw.sqlite"),
            environment: { ...process.env, OPENCLAW_STATE_DIR: pair.root },
          },
        },
      ),
    );
    statements.unsubscribe(observe);

    const page = reply.ok && reply.value.kind === "rpc" ? reply.value.page : undefined;
    expect(page?.messages.map((message) => (message as { content?: unknown }).content)).toEqual([
      "Question before silent activity",
      "Visible final answer",
    ]);
    expect(page?.pagination).toMatchObject({ totalMessages: 252, rawPageMessages: 252 });
    expect(begins()).toEqual(["BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"]);
    expect(closes()).toEqual(["COMMIT"]);
  });

  it("keeps an empty PostgreSQL batch when a cold transcript reader cannot connect", async () => {
    const agentId = "history-connect";
    const database = openOpenClawAgentDatabase({ agentId });
    const sessionId = randomUUID();
    const sessionKey = `agent:${agentId}:${sessionId}`;
    const scope = { agentId, sessionId, sessionKey, storePath: database.path };
    const entry = { sessionId, updatedAt: 1 };
    replaceSessionEntrySync(scope, entry);
    const selection = getDatabaseEngineSelection();
    if (!selection?.postgres) {
      throw new Error("Expected a PostgreSQL test database");
    }
    const missing = new URL(selection.postgres.connection);
    missing.pathname = "/" + selection.postgres.schemaPrefix + "_missing";
    const pool = createSessionTranscriptHistoryPool(1);
    try {
      const reply = await withDatabaseEngineSelection(
        { ...selection, postgres: { ...selection.postgres, connection: missing.href } },
        () =>
          pool.run(
            {
              kind: "history-page",
              database: { agentId, path: database.path },
              request: { kind: "rpc", params: historyParams(scope, entry) },
              target: {
                transcript: { ...scope, sessionFile: sessionKey },
                entryValidationKey: sessionKey,
              },
              timed: true,
              postgresTrace: {
                traceparent: formatDiagnosticTraceparent(createDiagnosticTraceContext())!,
                comment: false,
              },
            },
            {},
          ),
      );
      expect(reply).toMatchObject({
        ok: false,
        error: {
          kind: "read-error",
          message: expect.stringContaining("PostgreSQL connection failed"),
        },
      });
      expect(reply.readAt?.postgres).toEqual({ statements: [], dropped: 0 });
    } finally {
      await pool.close();
    }
  });

  it("traces saved and pending history, message lookups and persisted progress cards", async () => {
    const database = openOpenClawAgentDatabase({ agentId: "main" });
    const sessionId = randomUUID();
    const scope = {
      agentId: "main",
      storePath: database.path,
      sessionKey: `agent:main:history-${sessionId}`,
      sessionId,
    };
    const entry = { sessionId, updatedAt: 1 };
    replaceSessionEntrySync(scope, entry);
    const resolved = resolveSqliteTranscriptScope(scope);
    runOpenClawAgentWriteTransaction(
      (writable) =>
        replaceSqliteTranscriptEventsInTransaction(writable, resolved, [
          { type: "session", version: 3, id: sessionId },
          messageEvent("saved", { role: "user", content: "private saved page" }),
        ]),
      toDatabaseOptions(resolved),
    );
    const trace = createDiagnosticTraceContext();
    const exported = createDiagnosticTraceContext();
    const reads: unknown[] = [];
    const batches: NonNullable<DiagnosticExporterPrivateData["postgres"]>[] = [];
    const stop = registerDiagnosticExporterListener(
      markTrustedOtelDiagnosticListener(
        (event, _metadata, privateData: DiagnosticExporterPrivateData) => {
          if (
            event.type === "diagnostic.phase.completed" &&
            event.name === "session.history.read" &&
            privateData.postgres
          ) {
            reads.push(event.details?.read);
            batches.push(privateData.postgres);
          }
        },
      ),
      { include: ["diagnostic.phase.completed"] },
    );
    const unregister = registerDiagnosticTracePropagationBridge({
      postgresTraceComment: true,
      resolveTraceContext: () => exported,
    });
    setRuntimeConfigSnapshot({});
    try {
      const read = () => readChatHistoryPage(historyParams(scope, entry));
      const page = await runWithDiagnosticTraceContext(trace, read);
      expect(page.pagination?.totalMessages).toBe(1);
      const receipt = await stageSessionPendingInput(
        scope,
        createUserPendingInput(
          "pending-history",
          "private pending message",
          "pending-history:user",
        ),
      );
      try {
        const pending = () =>
          readChatHistoryPendingInputs(scope, {
            method: "chat.history",
            isCurrentSession: true,
            inputRunIds: ["pending-history"],
            client: null,
            limit: 10,
            maxChars: 8000,
          });
        const inputs = await runWithDiagnosticTraceContext(trace, pending);
        expect(inputs.pendingInputs).toMatchObject({ total: 1, items: [{ id: receipt?.inputId }] });
        expect(inputs.inputReceipts).toEqual([{ runId: "pending-history", state: "pending" }]);
        expect(JSON.stringify(inputs)).not.toContain(exported.traceId);
        const untraced = await pending();
        expect(untraced.pendingInputs).toEqual(inputs.pendingInputs);
        expect(untraced.inputReceipts).toEqual(inputs.inputReceipts);
      } finally {
        receipt?.finish("interrupted", "failed");
        await receipt?.settled?.();
      }
      for (const binding of [undefined, { "claude-cli": { sessionId: "saved-cli" } }]) {
        const lookup = () =>
          readChatHistoryMessageById({
            ...historyParams(scope, { ...entry, cliSessionBindings: binding }),
            messageId: "saved",
          });
        expect(await runWithDiagnosticTraceContext(trace, lookup)).toMatchObject({ found: true });
        await lookup();
      }
      await read();
      await progressCardStore.put(scope.sessionKey, { markdown: "private card" }, scope.agentId);
      const readCard = () => progressCardStore.get(scope.sessionKey, scope.agentId);
      const card = await runWithDiagnosticTraceContext(trace, readCard);
      expect(card?.markdown).toBe("private card");
      expect(card).toEqual(await readCard());
      await waitForDiagnosticEventsDrained();
      expect(reads).toEqual([
        "rpc",
        "pending-input",
        "pending-input-receipts",
        "message-by-id",
        "rpc-message",
        "session-progress-card",
      ]);
      for (const batch of batches) {
        expect(batch.traceparent).toBe(formatDiagnosticTraceparent(exported));
        const statementMs = batch.statements.reduce((sum, item) => sum + item.durationMs, 0);
        expect(batch.roundTrips).toBe(batch.statements.length);
        expect(batch.statementMs).toBeCloseTo(statementMs, 6);
        expect(batch.bridgeMs).toBeGreaterThanOrEqual(statementMs);
        expect(batch.statements).toContainEqual(
          expect.objectContaining({ operation: "SELECT", store: "agent", outcome: "ok" }),
        );
      }
      expect(JSON.stringify(batches)).not.toMatch(
        /private saved page|private pending message|private card/,
      );
      expect(JSON.stringify(page)).not.toContain(exported.traceId);
    } finally {
      clearRuntimeConfigSnapshot();
      unregister();
      stop();
    }
  });

  it("commits each raw delta page, rolls back rejected cursors and isolates SDK callbacks", async () => {
    const database = openOpenClawAgentDatabase({ agentId: "main" });
    const sessionId = randomUUID();
    const scope = {
      agentId: database.agentId,
      storePath: database.path,
      sessionKey: `agent:main:delta-${sessionId}`,
      sessionId,
    };
    replaceSessionEntrySync(scope, { sessionId, updatedAt: 1 });
    const resolved = resolveSqliteTranscriptScope(scope);
    runOpenClawAgentWriteTransaction(
      (writable) =>
        replaceSqliteTranscriptEventsInTransaction(writable, resolved, [
          { type: "session", version: 3, id: sessionId },
          messageEvent("saved", { role: "user", content: "Stored message" }),
        ]),
      toDatabaseOptions(resolved),
    );
    const target = { agentId: database.agentId, path: database.path };
    const expectedIdentity = readDatabasePathIdentitySync(database.path);
    const operations = await loadAgentTranscriptReadOperations();
    statements.subscribe(observe);
    for (const [limits, expected] of [
      [{}, { kind: "page" }],
      [{ cursor: "!" }, { kind: "reset", reason: "invalid_cursor", cursor: expect.any(String) }],
    ] as const) {
      const input = { scope, resolved, limits, expectedIdentity };
      const history = await prepareSessionHistoryReadOperation({
        kind: "transcript-raw-delta",
        database: target,
        ...input,
      });
      expect(await withHistoryDatabase(target, "transcript-raw-delta", history)).toMatchObject({
        ok: true,
        value: { result: expected },
      });
      expect(
        operations["session.transcript.rawDelta.read"](input, {
          open: () => database,
          options: target,
          admit: vi.fn(),
          writeTransaction: vi.fn(),
        }),
      ).toMatchObject({ ok: true, value: expected });
    }
    expect(withOpenClawAgentDatabaseReadOnly(() => 1, target, { snapshot: true })).toEqual({
      found: true,
      value: 1,
    });
    expect(begins()).toEqual(Array(5).fill("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"));
    expect(closes()).toEqual(["COMMIT", "COMMIT", "ROLLBACK", "ROLLBACK", "ROLLBACK"]);
  });

  it("commits a transcript page but rolls back invalid cursors before returning a typed error", async () => {
    const { store } = createTranscriptLibraryStoreFixture(pair.root);
    const session = transcriptLibrarySession("cursor-close");
    await store.writeSession(session);
    const selector = transcriptSessionSelector(session);
    const trace = createDiagnosticTraceContext();
    const enabled = areDiagnosticsEnabledForProcess();
    const operations: string[] = [];
    const stop = registerDiagnosticExporterListener(
      markTrustedOtelDiagnosticListener(
        (_event, _metadata, data: DiagnosticExporterPrivateData) => {
          for (const { operation } of data.postgres?.statements ?? []) {
            if (operation === "COMMIT" || operation === "ROLLBACK") {
              operations.push(operation);
            }
          }
        },
      ),
    );
    const unregister = registerDiagnosticTracePropagationBridge({
      resolveTraceContext: () => trace,
      postgresTraceComment: true,
    });
    try {
      setDiagnosticsEnabledForProcess(true);
      const get = (cursor?: string) =>
        runWithDiagnosticTraceContext(trace, () =>
          getTranscriptLibrary(store, { selector, cursor, limit: 1 }),
        );
      await expect(get()).resolves.toMatchObject({ session: { selector } });
      for (const cursor of ["!", encodeCursor(cursorScope(["get", selector, undefined]), [-1])]) {
        await expect(get(cursor)).rejects.toMatchObject({ type: "transcript_invalid_cursor" });
      }
      await waitForDiagnosticEventsDrained();
      expect(operations).toEqual(["COMMIT", "ROLLBACK", "ROLLBACK"]);
    } finally {
      unregister();
      stop();
      setDiagnosticsEnabledForProcess(enabled);
    }
  });

  it("rolls back a held snapshot after a failed read and opens a fresh one", async () => {
    const database = withEngineStoreAdmission(() => openOpenClawAgentDatabase({ agentId: "main" }));
    const target = { agentId: "main", path: database.path };
    const read = (sql: string) =>
      withScopedOpenClawAgentDatabaseReadOnly(({ db }) => db.prepare(sql).get(), target);
    statements.subscribe(observe);
    await new OpenClawAgentDatabaseReadOnlyScope().run(target, () =>
      runInScopedOpenClawAgentReadSnapshot(async () => {
        expect(() => read("SELECT 1 FROM openclaw_missing_table")).toThrow();
        await Promise.resolve();
        expect(read("SELECT 1 AS value")).toEqual({ found: true, value: { value: 1 } });
      }),
    );
    statements.unsubscribe(observe);
    expect(begins()).toHaveLength(2);
    expect(closes()).toEqual(["ROLLBACK", "COMMIT"]);
  });
});
