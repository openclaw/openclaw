import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { trackSqliteStatementExecutions } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { openNodeSqliteDatabase } from "../../infra/node-sqlite.js";
import * as databaseAdmissions from "../../infra/sqlite-database-admission.js";
import { admitSqliteSchema, runSqliteReadOperationSync } from "../../infra/sqlite-schema-facts.js";
import { extractSqliteTableSchema } from "../../infra/sqlite-schema-sql.js";
import { runSqliteImmediateTransactionSync } from "../../infra/sqlite-transaction.js";
import {
  closeRetainedOpenClawStateReadConnections,
  withOpenClawStateReadOnlyLocation,
} from "../../state/openclaw-state-db-read-connection.js";
import { assertSupportedStateSchemaVersion } from "../../state/openclaw-state-db-schema-version.js";
import { OPENCLAW_STATE_SCHEMA_SQL } from "../../state/openclaw-state-schema.js";
import {
  buildAcpDatabaseSessionKey,
  deleteAcpSessionMetaRows,
  readPublishedAcpSessionRows,
  upsertAcpSessionMetaRow,
} from "./session-meta-keys.js";
import { createAcpMeta } from "./session-meta-lifecycle.test-support.js";
import type { AcpSessionReadCommand } from "./session-meta-read.types.js";
import {
  prepareAcpSessionMetadataRead,
  readAcpSessionCommand,
} from "./session-meta-read.worker.js";
import { applyAcpSessionMutation, bindAcpSessionMeta } from "./session-meta-write.kernel.js";

let resources = new DisposableStack();
const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(() => {
    resources.dispose();
    resources = new DisposableStack();
    cleanup();
  }),
);
const schema = extractSqliteTableSchema(OPENCLAW_STATE_SCHEMA_SQL, "acp_sessions", {
  endMarker: "CREATE TABLE IF NOT EXISTS acp_replay_sessions",
  includeEndMarker: false,
});
const key = buildAcpDatabaseSessionKey("agent:main:acp:cache", "main");
const command = {
  type: "acpSessions.metadata",
  entries: [{ keys: [key], entry: { sessionId: "session", lifecycleRevision: "generation" } }],
} satisfies AcpSessionReadCommand;
function insert(db: DatabaseSync, name: string, sessionKey = key) {
  upsertAcpSessionMetaRow(
    db,
    bindAcpSessionMeta({
      sessionKey,
      lifecycleRevision: "generation",
      updatedAt: 100,
      meta: createAcpMeta({ runtimeSessionName: name }),
    }),
  );
}
const expectName = (row: unknown, name: string) =>
  expect(row).toMatchObject({ runtime_session_name: name });
function fixture() {
  const pathname = path.join(tempDirs.make("openclaw-acp-read-cache-"), "state.sqlite");
  const writer = openNodeSqliteDatabase(pathname);
  resources.use(writer);
  resources.defer(closeRetainedOpenClawStateReadConnections);
  writer.exec(`PRAGMA journal_mode=WAL; ${schema}
    CREATE TABLE config_machine_state (state_key TEXT PRIMARY KEY, value_json TEXT, updated_at_ms INTEGER);`);
  const readerLocation = [pathname, pathname, undefined, undefined, undefined, true] as const;
  const withReader = <T>(
    run: Parameters<typeof withOpenClawStateReadOnlyLocation<T>>[0],
    admission?: Parameters<typeof withOpenClawStateReadOnlyLocation>[7],
  ) => withOpenClawStateReadOnlyLocation(run, ...readerLocation, admission);
  const read = (
    input: Extract<AcpSessionReadCommand, { type: "acpSessions.metadata" }> = command,
  ) => {
    const metadata = prepareAcpSessionMetadataRead(input);
    return withReader(({ db }) => metadata.read(db), metadata.readContentVersionRow);
  };
  return { writer, pathname, read, withReader };
}

it("matches missing rows and metadata beyond the first admission batch", () => {
  const { writer, read } = fixture();
  insert(writer, "last-cohort");
  const entries = Array.from({ length: 501 }, (_, index) => ({
    keys: [index === 500 ? key : `missing-${index}`],
    entry: command.entries[0]!.entry,
  }));
  const result = read({ type: "acpSessions.metadata", entries });
  expect(result.rows.slice(0, 500)).toEqual(Array.from({ length: 500 }, () => null));
  expectName(result.rows[500], "last-cohort");
});

it("bounds staged deletion receipts without retaining deleted metadata", () => {
  const { writer, read } = fixture();
  const keys = Array.from({ length: 129 }, (_, index) =>
    buildAcpDatabaseSessionKey("agent:main:acp:staged-" + index, "main"),
  );
  for (const sessionKey of keys) {
    insert(writer, "staged-session", sessionKey);
  }
  const publication = vi.spyOn(databaseAdmissions, "publishSqliteDatabaseAdmission");
  resources.defer(() => publication.mockRestore());
  runSqliteImmediateTransactionSync(writer, () => {
    deleteAcpSessionMetaRows(writer, keys);
    const stagedSizes = publication.mock.calls.flatMap(([, fact, value]) =>
      fact.name === "acp.metadata" && value instanceof Map ? [value.size] : [],
    );
    expect(stagedSizes.length).toBeGreaterThan(0);
    expect(Math.max(...stagedSizes)).toBeLessThanOrEqual(128);
  });
  for (const sessionKey of keys) {
    expect(
      read({
        ...command,
        entries: [{ keys: [sessionKey], entry: command.entries[0]!.entry }],
      }).rows,
    ).toEqual([null]);
  }
});

it.each([false, true])(
  "keeps committed metadata after a late absent read (evicted: %s)",
  (evicted) => {
    const { writer, pathname, read } = fixture();
    const publish = databaseAdmissions.publishSqliteDatabaseAdmission;
    let committed = false;
    const paused = vi
      .spyOn(databaseAdmissions, "publishSqliteDatabaseAdmission")
      .mockImplementation((database, fact, value, options) => {
        if (
          !committed &&
          fact.name === "acp.metadata" &&
          value instanceof Map &&
          value.has(key) &&
          value.get(key) === undefined
        ) {
          committed = true;
          insert(writer, "committed-during-read");
          if (evicted) {
            for (let index = 0; index < 128; index++) {
              insert(writer, "other-session", "other-" + index);
            }
          }
        }
        return publish(database, fact, value, options);
      });
    try {
      read();
      expect(committed).toBe(true);
      if (!evicted) {
        expectName(
          readPublishedAcpSessionRows(pathname, command.entries)?.[0],
          "committed-during-read",
        );
      }
      expectName(read().rows[0], "committed-during-read");
    } finally {
      paused.mockRestore();
    }
  },
);

it("invalidates local writes and retired readers while preserving a pinned ACP snapshot", () => {
  const { writer, pathname, read, withReader } = fixture();
  insert(writer, "before");
  admitSqliteSchema(writer);
  const localRead = () =>
    runSqliteReadOperationSync(writer, () => readAcpSessionCommand(writer, command));
  expectName(localRead().rows[0], "before");
  insert(writer, "local");
  expectName(localRead().rows[0], "local");
  expectName(read().rows[0], "local");
  withReader(({ db }) => {
    db.exec("BEGIN");
    const readPinned = () => {
      const metadata = prepareAcpSessionMetadataRead(command);
      return runSqliteReadOperationSync(db, () => {
        assertSupportedStateSchemaVersion(db, pathname, undefined, metadata.readContentVersionRow);
        return metadata.read(db);
      });
    };
    try {
      expectName(readPinned().rows[0], "local");
      insert(writer, "after");
      expectName(readPinned().rows[0], "local");
      expectName(readPublishedAcpSessionRows(pathname, command.entries)?.[0], "after");
    } finally {
      db.exec("COMMIT");
    }
  });
  expectName(read().rows[0], "after");
  closeRetainedOpenClawStateReadConnections();
  insert(writer, "reopened");
  expectName(read().rows[0], "reopened");
});

it("publishes decoded set and clear postimages without rereading metadata after either write", () => {
  const { writer, pathname, read } = fixture();
  const input = {
    agentId: "main",
    storageSessionKey: "agent:main:acp:cache",
    sessionKey: "agent:main:acp:cache",
    entry: { ...command.entries[0]!.entry, updatedAt: 200 },
  };
  const result = { kind: "acp", ...command.entries[0]!.entry, sessionStartedAt: undefined };
  const meta = createAcpMeta({
    runtimeSessionName: "returned-row",
    state: "error",
    lastActivityAt: 200,
    identity: {
      state: "resolved",
      source: "status",
      agentSessionId: "synthetic-agent-session",
      lastUpdatedAt: 200,
    },
    cwd: "/synthetic/workspace",
    runtimeOptions: { model: "fixture-model" },
    lastError: "synthetic error",
  });
  const counter = trackSqliteStatementExecutions(writer, ["read", "write"], (sql) =>
    /\bacp_sessions\b/iu.test(sql) ? (/^select\b/iu.test(sql) ? "read" : "write") : null,
  );
  resources.defer(counter.restore);
  const mutate = (decision: Parameters<typeof applyAcpSessionMutation>[1]["decision"]) =>
    applyAcpSessionMutation(writer, { ...input, decision });
  expect(mutate({ kind: "set", meta })).toEqual({ ...result, acp: meta });
  Object.assign(read().rows[0]!, { runtime_session_name: "caller-mutated" });
  expectName(read().rows[0], "returned-row");
  expect(
    read({ ...command, entries: [{ keys: [key], entry: { sessionId: "successor" } }] }).rows,
  ).toEqual([null]);
  expect(mutate({ kind: "clear" })).toEqual({ ...result, acp: null });
  expect(counter.counts).toEqual({ read: 0, write: 2 });
  expect(read().rows).toEqual([null]);
  expect(readPublishedAcpSessionRows(pathname, command.entries)).toEqual([null]);
});
