import fs from "node:fs";
import path from "node:path";
import { constants } from "node:sqlite";
import { gzipSync } from "node:zlib";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { cleanupTempDirs, makeTempDir } from "../../test/helpers/temp-dir.js";
import { sha256Hex } from "../infra/crypto-digest.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { resolveSqliteDatabaseFilePaths } from "../infra/sqlite-files.js";
import { SQLITE_IDLE_HANDLE_TTL_MS } from "../infra/sqlite-handle-lifecycle.js";
import { OpenClawStateOwnershipError } from "../infra/sqlite-lifecycle-errors.js";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db.js";
import { claimOpenClawStateOwnership } from "../state/openclaw-state-ownership-operations.js";
import { requireNativeSqliteDatabase } from "../test-utils/native-sqlite.js";
import {
  acquireDebugProxyCaptureStore,
  closeDebugProxyCaptureStore,
  DebugProxyCaptureStore,
  getDebugProxyCaptureStore,
  persistEventPayload,
} from "./store.sqlite.js";
import type { CaptureEventRecord, CaptureQueryPreset, CaptureSessionRecord } from "./types.js";

const cleanupDirs: string[] = [];
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length) {
    cleanups.pop()!();
  }
  closeDebugProxyCaptureStore();
  closeOpenClawStateDatabaseForTest();
  vi.useRealTimers();
  vi.restoreAllMocks();
  cleanupTempDirs(cleanupDirs);
});

function makeStore(kind: "shared" | "path" = "shared", env = makeStateEnv()) {
  return makeLease(kind, env).store;
}

function makeStateEnv(): NodeJS.ProcessEnv {
  return { OPENCLAW_STATE_DIR: makeTempDir(cleanupDirs, "proxy-capture-") };
}

function storagePaths(env: NodeJS.ProcessEnv) {
  return {
    dbPath: path.join(env.OPENCLAW_STATE_DIR!, "capture.sqlite"),
    blobDir: path.join(env.OPENCLAW_STATE_DIR!, "blobs"),
  };
}

function makeLease(kind: "shared" | "path", env = makeStateEnv()) {
  const { dbPath, blobDir } = storagePaths(env);
  const lease =
    kind === "path"
      ? acquireDebugProxyCaptureStore(dbPath, blobDir)
      : acquireDebugProxyCaptureStore({ env });
  cleanups.push(lease.release);
  return { ...lease, dbPath, blobDir };
}

function deny(store: DebugProxyCaptureStore, action: number, table: string) {
  const db = requireNativeSqliteDatabase(store.db);
  db.setAuthorizer((a, t) =>
    a === action && t === table ? constants.SQLITE_DENY : constants.SQLITE_OK,
  );
  const allow = () => db.setAuthorizer(null);
  cleanups.push(allow);
  return allow;
}

function upsertSession(store: DebugProxyCaptureStore, overrides: Partial<CaptureSessionRecord>) {
  store.upsertSession({
    id: "session-1",
    startedAt: 1,
    mode: "proxy-run",
    sourceScope: "openclaw",
    sourceProcess: "openclaw",
    ...overrides,
  });
}

function makeEvent(overrides: Partial<CaptureEventRecord>): CaptureEventRecord {
  return {
    sessionId: "session-1",
    ts: 1,
    sourceScope: "openclaw",
    sourceProcess: "openclaw",
    protocol: "https",
    direction: "outbound",
    kind: "request",
    flowId: "flow-1",
    ...overrides,
  };
}

function recordEvent(store: DebugProxyCaptureStore, overrides: Partial<CaptureEventRecord>) {
  store.recordEvent(makeEvent(overrides));
}

function recordPayload(store: DebugProxyCaptureStore, sessionId: string, data: string) {
  const blob = store.persistPayload(Buffer.from(data), "text/plain");
  recordEvent(store, { sessionId, dataBlobId: blob.blobId, dataSha256: blob.sha256 });
  return blob;
}

function createLegacyCapture(ids: (string | Buffer)[]) {
  const paths = storagePaths(makeStateEnv());
  using legacy = openNodeSqliteDatabase(paths.dbPath);
  legacy.exec(`
    CREATE TABLE capture_sessions (
      id TEXT PRIMARY KEY, started_at INTEGER NOT NULL, ended_at INTEGER,
      mode TEXT NOT NULL, source_scope TEXT NOT NULL, source_process TEXT NOT NULL,
      proxy_url TEXT, db_path TEXT NOT NULL, blob_dir TEXT NOT NULL
    );
    CREATE TABLE capture_events (
      id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, ts INTEGER NOT NULL,
      source_scope TEXT NOT NULL, source_process TEXT NOT NULL, protocol TEXT NOT NULL,
      direction TEXT NOT NULL, kind TEXT NOT NULL, flow_id TEXT NOT NULL, method TEXT,
      host TEXT, path TEXT, status INTEGER, close_code INTEGER, content_type TEXT,
      headers_json TEXT, data_text TEXT, data_blob_id TEXT, data_sha256 TEXT,
      error_text TEXT, meta_json TEXT
    );
  `);
  const session = legacy.prepare(
    "INSERT INTO capture_sessions VALUES (?, ?, NULL, 'sdk', 'openclaw', 'plugin', NULL, ?, ?)",
  );
  const event = legacy.prepare(`
    INSERT INTO capture_events
      (session_id, ts, source_scope, source_process, protocol, direction, kind, flow_id)
    VALUES (?, 10, 'openclaw', 'plugin', 'https', 'outbound', 'request', ?)
  `);
  for (const [index, id] of ids.entries()) {
    session.run(id, 7 + index, paths.dbPath, paths.blobDir);
    event.run(id, `flow-${index}`);
  }
  return paths;
}

const payload = Buffer.from("shared legacy payload");
const payloadId = sha256Hex(payload).slice(0, 24);
const uppercaseId = payloadId.toUpperCase();

function createLegacyPayloadPair(first: string | Buffer, second: string | Buffer) {
  const paths = createLegacyCapture(["first", "second"]);
  using legacy = openNodeSqliteDatabase(paths.dbPath);
  const update = legacy.prepare("UPDATE capture_events SET data_blob_id = ? WHERE id = ?");
  update.run(first, 1);
  update.run(second, 2);
  const file = path.join(paths.blobDir, `${payloadId}.bin.gz`);
  fs.mkdirSync(paths.blobDir);
  const bytes = gzipSync(payload);
  fs.writeFileSync(file, bytes);
  return { ...paths, bytes, file };
}

function observed(...entries: Array<[string, number]>) {
  return entries.map(([value, count]) => ({ value, count }));
}

function readMode(target: string): number {
  return fs.statSync(target).mode & 0o777;
}

function queryRow(store: DebugProxyCaptureStore, sql: string, ...params: string[]) {
  return store.db.prepare(sql).get(...params);
}

describe("DebugProxyCaptureStore", () => {
  it.each(["shared", "path"] as const)("summarizes %s capture labels", (kind) => {
    const store = makeStore(kind);
    const events = [
      { host: " localhost:7 ", metaJson: '{"provider":" alpha ","api":"chat","model":"one"}' },
      { host: "localhost:7", metaJson: '{"provider":"alpha","api":"chat","model":"two"}' },
      { host: "remote", metaJson: '{"provider":"beta","api":"other","model":"two"}' },
      { host: "localhost", metaJson: '{"provider":1,"api":[],"model":false}' },
      { host: "LOCALHOST:7", metaJson: "invalid" },
      { host: "[::1]:7", metaJson: "[]" },
      { metaJson: " " },
      {},
      { metaJson: "null" },
      { metaJson: "42" },
      { metaJson: '"text"' },
      { host: "remote", metaJson: '{"provider":"gamma","api":" ","model":""}' },
    ];
    for (const [index, metadata] of [
      ...events,
      { metaJson: '{"provider":"excluded"}' },
    ].entries()) {
      recordEvent(store, {
        sessionId: index < events.length ? "coverage" : "other",
        ...metadata,
      });
    }
    const summary = store.summarizeSessionCoverage("coverage");

    expect(summary).toMatchObject({
      sessionId: "coverage",
      totalEvents: 12,
      unlabeledEventCount: 8,
      providers: observed(["alpha", 2], ["beta", 1], ["gamma", 1]),
      apis: observed(["chat", 2], ["other", 1]),
      models: observed(["two", 2], ["one", 1]),
      localPeers: observed(["localhost:7", 2]),
    });
    expect(Object.fromEntries(summary.hosts.map(({ value, count }) => [value, count]))).toEqual({
      "localhost:7": 2,
      remote: 2,
      localhost: 1,
      "LOCALHOST:7": 1,
      "[::1]:7": 1,
    });
    expect(store.summarizeSessionCoverage("missing")).toMatchObject({ totalEvents: 0 });
  });

  it("retains leased stores, reopens released stores, and closes independent paths", () => {
    const options = { env: makeStateEnv() };

    const first = acquireDebugProxyCaptureStore(options);
    const second = acquireDebugProxyCaptureStore(options);
    const other = acquireDebugProxyCaptureStore({ env: makeStateEnv() });

    expect(second.store).toBe(first.store);
    first.release();
    expect(first.store.isClosed).toBe(false);

    second.release();
    expect(first.store.isClosed).toBe(true);
    expect(other.store.isClosed).toBe(false);
    first.store.close();
    expect(first.store.isClosed).toBe(true);

    const reopened = getDebugProxyCaptureStore(options);
    expect(Object.is(reopened, first.store)).toBe(false);
    expect(reopened.isClosed).toBe(false);
    closeDebugProxyCaptureStore();
    expect(other.store.isClosed).toBe(true);
    other.release();
  });

  it.each(["quiet", "active"] as const)(
    "retains %s capture through idle expiry and releases its native handle after close",
    (activity) => {
      const options = { env: makeStateEnv() };
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const store = getDebugProxyCaptureStore(options);
      const intervals =
        activity === "quiet"
          ? [SQLITE_IDLE_HANDLE_TTL_MS + 1]
          : [SQLITE_IDLE_HANDLE_TTL_MS / 2 + 1, SQLITE_IDLE_HANDLE_TTL_MS / 2 + 1];
      const expected = intervals.map((_, index) => `retained-${index}`).toReversed();
      for (const [index, interval] of intervals.entries()) {
        vi.advanceTimersByTime(interval);
        recordEvent(store, {
          sessionId: "retained-capture",
          ts: index,
          sourceProcess: "test",
          flowId: `retained-${index}`,
        });
      }
      expect(store.getSessionEvents("retained-capture").map((event) => event.flowId)).toEqual(
        expected,
      );
      store.close();
      expect(store.db.isOpen).toBe(true);
      vi.advanceTimersByTime(SQLITE_IDLE_HANDLE_TTL_MS - 1);
      expect(store.db.isOpen).toBe(true);
      vi.advanceTimersByTime(1);
      expect(store.db.isOpen).toBe(false);

      const reopened = getDebugProxyCaptureStore(options);
      expect(reopened.getSessionEvents("retained-capture").map((event) => event.flowId)).toEqual(
        expected,
      );
    },
  );

  it("rebinds a cached shared store after the state database closes underneath it", () => {
    const options = { env: makeStateEnv() };
    const stale = getDebugProxyCaptureStore(options);
    upsertSession(stale, { id: "exit-session", sourceProcess: "cli" });

    closeOpenClawStateDatabaseForTest();
    expect(stale.isClosed).toBe(true);

    const rebound = getDebugProxyCaptureStore(options);
    expect(Object.is(rebound, stale)).toBe(false);
    expect(() => rebound.endSession("exit-session")).not.toThrow();
  });

  it("fences a shared store that was opened before external ownership was claimed", () => {
    const env = makeStateEnv();
    const store = new DebugProxyCaptureStore({ env });
    env.OPENCLAW_SUPERVISOR_MODE = "external";
    claimOpenClawStateOwnership("gateway-supervisor", { env });
    delete env.OPENCLAW_SUPERVISOR_MODE;

    expect(() => upsertSession(store, { id: "preclaim-session", sourceProcess: "cli" })).toThrow(
      OpenClawStateOwnershipError,
    );
  });

  it("preserves the shipped path-based Plugin SDK overloads", () => {
    const { store, release, dbPath, blobDir } = makeLease("path");
    store.db.exec(`
      CREATE TABLE config_machine_state (
        state_key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      INSERT INTO config_machine_state VALUES ('gateway.supervision', '{"malformed":true}', 1);
    `);

    expect(getDebugProxyCaptureStore(dbPath, blobDir)).toBe(store);
    upsertSession(store, {
      id: "legacy-sdk-session",
      mode: "sdk",
      sourceProcess: "plugin",
      dbPath,
      blobDir,
    });
    upsertSession(store, {
      id: "legacy-sdk-session",
      startedAt: 0,
      mode: "replacement",
      sourceProcess: "updated-plugin",
      dbPath: "unused-database",
      blobDir: "unused-blobs",
    });
    expect(store.listSessions()).toMatchObject([
      {
        startedAt: 1,
        mode: "sdk",
        sourceProcess: "updated-plugin",
        endedAt: null,
        proxyUrl: null,
      },
    ]);
    const blob = recordPayload(store, "legacy-sdk-session", "legacy sdk payload");

    expect(store.readBlob(blob.blobId)).toBe("legacy sdk payload");
    const blobPath = path.join(blobDir, `${blob.blobId}.bin.gz`);
    expect(blob.path).toBe(blobPath);
    expect(fs.existsSync(dbPath)).toBe(true);
    expect(fs.existsSync(blobPath)).toBe(true);
    expect(
      queryRow(
        store,
        "SELECT db_path AS dbPath, blob_dir AS blobDir FROM capture_sessions WHERE id = ?",
        "legacy-sdk-session",
      ),
    ).toEqual({ dbPath, blobDir });
    expect(
      queryRow(
        store,
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'capture_blobs'",
      ),
    ).toBeUndefined();
    store.db.exec("DROP TABLE config_machine_state;");
    expect(
      queryRow(
        store,
        `SELECT COUNT(*) AS n FROM pragma_table_list
      WHERE schema = 'main' AND name IN ('capture_events', 'capture_sessions') AND strict = 1`,
      ),
    ).toEqual({ n: 2 });
    expect(queryRow(store, "PRAGMA user_version")).toEqual({ user_version: 1 });
    expect(store.deleteSessions(["legacy-sdk-session"])).toEqual({
      sessions: 1,
      events: 1,
      blobs: 1,
    });
    expect(fs.existsSync(blobPath)).toBe(false);

    release();
    expect(store.isClosed).toBe(true);
  });

  it("keeps listed legacy SDK session IDs usable after migration and reopen", () => {
    const { dbPath, blobDir } = createLegacyCapture([
      Buffer.from("legacy-sdk"),
      Buffer.from("\uFFFD"),
    ]);
    const store = getDebugProxyCaptureStore(dbPath, blobDir);
    const sessions = store.listSessions();
    expect(sessions).toMatchObject([
      { id: "\uFFFD", startedAt: 8, eventCount: 1 },
      { id: "legacy-sdk", startedAt: 7, eventCount: 1 },
    ]);
    const [session] = sessions;
    assert.isDefined(session);
    expect(store.getSessionEvents(session.id)).toMatchObject([{ flowId: "flow-1" }]);
    store.endSession(session.id, 42);
    expect(store.db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 1 });
    closeDebugProxyCaptureStore();

    const reopened = getDebugProxyCaptureStore(dbPath, blobDir);
    expect(reopened.listSessions()).toMatchObject([
      { id: "\uFFFD", startedAt: 8, endedAt: 42 },
      { id: "legacy-sdk", startedAt: 7, endedAt: null },
    ]);
    expect(reopened.getSessionEvents("legacy-sdk")).toMatchObject([{ flowId: "flow-0" }]);
    expect(
      reopened.db
        .prepare("SELECT strict FROM pragma_table_list WHERE name = 'capture_sessions'")
        .get(),
    ).toEqual({ strict: 1 });
  });

  it.each(["blob", "text"])(
    "rejects a malformed %s SDK ID without aliasing a literal replacement character",
    (storage) => {
      const { dbPath, blobDir } = createLegacyCapture([Buffer.from([0x80]), "\uFFFD"]);
      if (storage === "text") {
        using legacy = openNodeSqliteDatabase(dbPath);
        legacy.exec(`
          UPDATE capture_sessions SET id =
            CASE started_at WHEN 7 THEN CAST(id AS TEXT) ELSE CAST(id AS BLOB) END;
          UPDATE capture_events SET session_id =
            CASE flow_id WHEN 'flow-0' THEN CAST(session_id AS TEXT) ELSE CAST(session_id AS BLOB) END;
        `);
      }
      expect(() => getDebugProxyCaptureStore(dbPath, blobDir)).toThrow(
        /Check a copy.*invalid text/u,
      );

      using db = openNodeSqliteDatabase(dbPath);
      expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 0 });
      expect(
        db
          .prepare(
            "SELECT strict FROM pragma_table_list WHERE name IN ('capture_sessions', 'capture_events')",
          )
          .all(),
      ).toEqual([{ strict: 0 }, { strict: 0 }]);
      expect(
        db
          .prepare(`
            SELECT typeof(s.id) AS type, hex(s.id) AS bytes, s.started_at, s.ended_at, e.flow_id
            FROM capture_sessions AS s JOIN capture_events AS e ON e.session_id = s.id
            ORDER BY s.started_at
          `)
          .all(),
      ).toEqual([
        { type: storage, bytes: "80", started_at: 7, ended_at: null, flow_id: "flow-0" },
        {
          type: storage === "text" ? "blob" : "text",
          bytes: "EFBFBD",
          started_at: 8,
          ended_at: null,
          flow_id: "flow-1",
        },
      ]);
      expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    },
  );

  it.each([7, 8, null])("keeps distinct event groups with retained session start %s", (kept) => {
    const { dbPath, blobDir } = createLegacyCapture([Buffer.from("a"), "a"]);
    {
      using legacy = openNodeSqliteDatabase(dbPath);
      legacy.prepare("DELETE FROM capture_sessions WHERE started_at IS NOT ?").run(kept);
    }
    expect(() => getDebugProxyCaptureStore(dbPath, blobDir)).toThrow(
      /Check a copy.*conflicting session IDs/u,
    );
    using db = openNodeSqliteDatabase(dbPath);
    expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 0 });
    expect(
      db
        .prepare(`
          SELECT typeof(e.session_id) AS storage, hex(e.session_id) AS bytes, e.flow_id, s.started_at
          FROM capture_events AS e LEFT JOIN capture_sessions AS s ON e.session_id = s.id
          ORDER BY e.id
        `)
        .all(),
    ).toEqual([
      { storage: "blob", bytes: "61", flow_id: "flow-0", started_at: kept === 7 ? 7 : null },
      { storage: "text", bytes: "61", flow_id: "flow-1", started_at: kept === 8 ? 8 : null },
    ]);
  });

  it.each(["session", "event"])(
    "checks malformed native text on the %s side of a split ID",
    (side) => {
      const { dbPath, blobDir } = createLegacyCapture(["legacy"]);
      const session = side === "session";
      {
        using legacy = openNodeSqliteDatabase(dbPath);
        legacy.exec(`
          UPDATE capture_sessions SET id = ${session ? "CAST(X'80' AS TEXT)" : "X'EFBFBD'"};
          UPDATE capture_events SET session_id = ${session ? "X'EFBFBD'" : "CAST(X'80' AS TEXT)"};
        `);
      }
      expect(() => getDebugProxyCaptureStore(dbPath, blobDir)).toThrow(
        /Check a copy.*invalid text/u,
      );
      using db = openNodeSqliteDatabase(dbPath);
      expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 0 });
      expect(
        db
          .prepare(`
            SELECT hex(s.id) AS session, hex(e.session_id) AS event, s.id = e.session_id AS joined
            FROM capture_sessions AS s CROSS JOIN capture_events AS e
          `)
          .get(),
      ).toEqual({
        session: session ? "80" : "EFBFBD",
        event: session ? "EFBFBD" : "80",
        joined: 0,
      });
    },
  );

  it.each([
    [Buffer.from(" a "), "a"],
    [Buffer.from("a"), "\u00a0a"],
    [Buffer.from("\t"), "other"],
  ] as const)(
    "preserves both sessions when deletion would normalize a converted ID (%#)",
    (first, second) => {
      const { dbPath, blobDir } = createLegacyCapture([first, second]);
      expect(() => getDebugProxyCaptureStore(dbPath, blobDir)).toThrow(
        /Check a copy.*blank or padded session IDs/u,
      );
      using db = openNodeSqliteDatabase(dbPath);
      expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 0 });
      expect(
        db
          .prepare(`
            SELECT typeof(s.id) AS type, hex(s.id) AS bytes, s.started_at, e.flow_id
            FROM capture_sessions AS s JOIN capture_events AS e ON e.session_id = s.id
            ORDER BY s.started_at
          `)
          .all(),
      ).toEqual([
        {
          type: "blob",
          bytes: first.toString("hex").toUpperCase(),
          started_at: 7,
          flow_id: "flow-0",
        },
        {
          type: "text",
          bytes: Buffer.from(second).toString("hex").toUpperCase(),
          started_at: 8,
          flow_id: "flow-1",
        },
      ]);
    },
  );

  it("rejects a converted payload reference that deletion would trim", () => {
    const { dbPath, blobDir } = createLegacyCapture(["legacy"]);
    {
      using legacy = openNodeSqliteDatabase(dbPath);
      legacy.exec("UPDATE capture_events SET data_blob_id = CAST(' payload ' AS BLOB)");
    }
    expect(() => getDebugProxyCaptureStore(dbPath, blobDir)).toThrow(
      /Check a copy.*blank or padded blob IDs/u,
    );
    using db = openNodeSqliteDatabase(dbPath);
    expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 0 });
    expect(
      db
        .prepare(
          "SELECT typeof(data_blob_id) AS type, hex(data_blob_id) AS bytes FROM capture_events",
        )
        .get(),
    ).toEqual({
      type: "blob",
      bytes: "207061796C6F616420",
    });
  });

  it.each([
    [Buffer.from(uppercaseId), payloadId],
    [Buffer.from(payloadId), uppercaseId],
    [Buffer.from(payloadId), Buffer.from(uppercaseId)],
    [Buffer.from("custom"), payloadId],
  ] as const)(
    "keeps the original capture when a payload filename is not canonical (%#)",
    (first, second) => {
      const { dbPath, blobDir, file, bytes } = createLegacyPayloadPair(first, second);
      expect(() => getDebugProxyCaptureStore(dbPath, blobDir)).toThrow(
        /Check a copy.*noncanonical blob IDs/u,
      );
      expect(fs.readFileSync(file)).toEqual(bytes);
      using db = openNodeSqliteDatabase(dbPath);
      expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 0 });
      expect(
        db
          .prepare(`
            SELECT s.id, typeof(e.data_blob_id) AS storage, hex(e.data_blob_id) AS bytes
            FROM capture_events AS e JOIN capture_sessions AS s ON e.session_id = s.id ORDER BY e.id
          `)
          .all(),
      ).toEqual(
        [first, second].map((id, i) => ({
          id: i === 0 ? "first" : "second",
          storage: typeof id === "string" ? "text" : "blob",
          bytes: (typeof id === "string" ? Buffer.from(id) : id).toString("hex").toUpperCase(),
        })),
      );
    },
  );

  it("keeps a converted shared payload until its last session is deleted", () => {
    const id = Buffer.from(payloadId);
    const { dbPath, blobDir, file } = createLegacyPayloadPair(id, id);
    const store = getDebugProxyCaptureStore(dbPath, blobDir);
    expect(store.getSessionEvents("first")).toMatchObject([{ dataBlobId: payloadId }]);
    expect(store.deleteSessions(["first"])).toEqual({ sessions: 1, events: 1, blobs: 0 });
    expect(store.getSessionEvents("second")).toMatchObject([{ dataBlobId: payloadId }]);
    expect(store.readBlob(payloadId)).toBe(payload.toString());
    expect(store.deleteSessions(["second"])).toEqual({ sessions: 1, events: 1, blobs: 1 });
    expect(fs.existsSync(file)).toBe(false);
  });

  it("refuses to attach an orphan to a session with the same bytes", () => {
    const { dbPath, blobDir } = createLegacyCapture([Buffer.from("a")]);
    {
      using legacy = openNodeSqliteDatabase(dbPath);
      legacy.exec("UPDATE capture_events SET session_id = 'a'");
    }
    expect(() => getDebugProxyCaptureStore(dbPath, blobDir)).toThrow(/conflicting session IDs/u);
    using db = openNodeSqliteDatabase(dbPath);
    expect(
      db
        .prepare(
          "SELECT count(*) AS joined FROM capture_events AS e JOIN capture_sessions AS s ON s.id = e.session_id",
        )
        .get(),
    ).toEqual({ joined: 0 });
  });

  it.each(["flow", "blob"] as const)(
    "rejects ambiguous %s references during capture migration",
    (kind) => {
      const { dbPath, blobDir } = createLegacyCapture(["first", "second"]);
      const column = kind === "flow" ? "flow_id" : "data_blob_id";
      {
        using legacy = openNodeSqliteDatabase(dbPath);
        legacy.exec(
          `UPDATE capture_events SET ${column} = CASE id WHEN 1 THEN CAST('a' AS BLOB) ELSE 'a' END`,
        );
      }
      expect(() => getDebugProxyCaptureStore(dbPath, blobDir)).toThrow(`conflicting ${kind} IDs`);
      using db = openNodeSqliteDatabase(dbPath);
      expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 0 });
      expect(
        db.prepare(`SELECT typeof(${column}) AS storage FROM capture_events ORDER BY id`).all(),
      ).toEqual([{ storage: "blob" }, { storage: "text" }]);
    },
  );

  it("allows repeated keys and keeps unassociated events after migration", () => {
    const { dbPath, blobDir } = createLegacyCapture([Buffer.from("a"), "other"]);
    {
      using legacy = openNodeSqliteDatabase(dbPath);
      legacy.exec(`
        DELETE FROM capture_sessions WHERE started_at = 8;
        UPDATE capture_events SET flow_id = 'a', data_blob_id = 'a';
      `);
    }
    const store = getDebugProxyCaptureStore(dbPath, blobDir);
    expect(store.listSessions()).toMatchObject([{ id: "a", eventCount: 1 }]);
    expect(store.getSessionEvents("other")).toMatchObject([{ flowId: "a", dataBlobId: "a" }]);
    expect(store.deleteSessions(["a"])).toEqual({ sessions: 1, events: 1, blobs: 0 });
    expect(store.getSessionEvents("other")).toHaveLength(1);
  });

  it.each([
    ["path", "deleteSessions", "capture_sessions"],
    ["path", "purgeAll", "capture_sessions"],
    ["shared", "deleteSessions", "capture_sessions"],
    ["shared", "purgeAll", "capture_sessions"],
    ["shared", "deleteSessions", "capture_blobs"],
    ["shared", "purgeAll", "capture_blobs"],
  ] as const)("rolls back %s %s when %s deletion fails", (kind, operation, deniedTable) => {
    const { store, dbPath, blobDir } = makeLease(kind);
    const sessionId = "rollback-session";

    upsertSession(store, { id: sessionId, dbPath, blobDir });
    const blob = recordPayload(store, sessionId, "rollback payload");
    const blobPath = path.join(blobDir, `${blob.blobId}.bin.gz`);

    const cleanup = () =>
      operation === "deleteSessions" ? store.deleteSessions([sessionId]) : store.purgeAll();
    const allow = deny(store, constants.SQLITE_DELETE, deniedTable);

    if (deniedTable === "capture_blobs" && operation === "deleteSessions") {
      expect(() => store.deleteSessions(["missing"])).toThrow(/not authorized/u);
    }
    expect(cleanup).toThrow(/not authorized/u);
    allow();
    expect(store.listSessions()).toHaveLength(1);
    expect(store.getSessionEvents(sessionId)).toHaveLength(1);
    expect(store.readBlob(blob.blobId)).toBe("rollback payload");
    if (kind === "path") {
      expect(fs.existsSync(blobPath)).toBe(true);
    }

    expect(cleanup()).toEqual({ sessions: 1, events: 1, blobs: 1 });
    expect(store.listSessions()).toEqual([]);
    expect(store.getSessionEvents(sessionId)).toEqual([]);
    expect(store.readBlob(blob.blobId)).toBeNull();
    if (kind === "path") {
      expect(fs.existsSync(blobPath)).toBe(false);
    }
    expect(cleanup()).toEqual({ sessions: 0, events: 0, blobs: 0 });
  });

  it("uses rollback journaling for captures on NFS-backed volumes", () => {
    const stats = fs.statfsSync(".");
    stats.type = 0x6969;
    vi.spyOn(fs, "statfsSync").mockReturnValue(stats);

    const store = makeStore();
    expect(queryRow(store, "PRAGMA journal_mode")).toMatchObject({
      journal_mode: "delete",
    });
  });

  it.each(["shared", "path"] as const)(
    "retries a rejected %s event without retaining an implicit session",
    (kind) => {
      const { store } = makeLease(kind);
      const rejectedEvent = makeEvent({
        sessionId: "rejected-event",
        ts: 7,
        sourceProcess: "capture-test",
        protocol: "wss",
        direction: "inbound",
        kind: "ws-close",
        flowId: "write-flow",
        status: 429,
        closeCode: 1001,
        method: "GET",
        host: "slack.com",
        path: "/api/conversations.history",
        contentType: "application/json",
        headersJson: '{"x-fixture":"header"}',
        dataText: "preview",
        dataSha256: "payload-hash",
        errorText: "fixture error",
        metaJson: '{"fixture":true}',
      });
      const allow = deny(store, constants.SQLITE_INSERT, "capture_events");
      expect(() => store.recordEvent(rejectedEvent)).toThrow(/not authorized/u);
      allow();
      expect(store.listSessions()).toEqual([]);
      expect(store.getSessionEvents(rejectedEvent.sessionId)).toEqual([]);

      store.recordEvent(rejectedEvent);

      expect(store.getSessionEvents(rejectedEvent.sessionId)).toEqual([
        { ...rejectedEvent, id: expect.any(Number), dataBlobId: null },
      ]);
      expect(store.listSessions()).toHaveLength(kind === "shared" ? 1 : 0);
    },
  );

  it.runIf(process.platform !== "win32")(
    "stores capture blobs in the private shared state database",
    () => {
      const env = makeStateEnv();
      const root = env.OPENCLAW_STATE_DIR!;
      const store = makeStore("shared", env);
      const blob = store.persistPayload(Buffer.from("authorization: Bearer secret"));
      const row = queryRow(
        store,
        `SELECT encoding, size_bytes AS sizeBytes, sha256, data
           FROM capture_blobs
           WHERE blob_id = ?`,
        blob.blobId,
      ) as { data: Uint8Array; encoding: string; sha256: string; sizeBytes: number } | undefined;

      expect(store.dbPath).toBe(path.join(root, "state", "openclaw.sqlite"));
      expect(fs.existsSync(path.join(root, "debug-proxy", "capture.sqlite"))).toBe(false);
      expect(fs.existsSync(path.join(root, "debug-proxy", "blobs"))).toBe(false);
      expect(row).toMatchObject({
        encoding: "gzip",
        sha256: blob.sha256,
        sizeBytes: blob.sizeBytes,
      });
      expect(Buffer.from(row?.data ?? []).toString("utf8")).not.toContain("Bearer secret");
      expect(readMode(path.dirname(store.dbPath))).toBe(0o700);
      for (const databaseFile of resolveSqliteDatabaseFilePaths(store.dbPath).filter(
        fs.existsSync,
      )) {
        expect(readMode(databaseFile)).toBe(0o600);
      }
    },
  );

  it.each(["shared", "path"] as const)(
    "preserves %s diagnostic grouping, session scope, and native read retries",
    (kind) => {
      const store = makeStore(kind);
      const record = (overrides: Partial<CaptureEventRecord>) =>
        recordEvent(store, {
          sessionId: "captured",
          sourceProcess: "test",
          flowId: "cross-session",
          host: "api.example",
          path: "/send",
          method: "POST",
          ...overrides,
        });
      for (const [index, id] of ["captured", "other", "empty"].entries()) {
        upsertSession(store, { id, startedAt: index, mode: "test", sourceProcess: "test" });
      }
      for (const eventKind of ["request", "ws-frame"] as const) {
        for (const dataSha256 of ["first", "second"]) {
          record({ kind: eventKind, dataSha256 });
          record({ kind: eventKind, dataSha256 });
        }
      }
      for (const status of [428, 429, 500]) {
        record({ kind: "response", direction: "inbound", status });
      }
      record({ path: "/cache?variant" });
      record({ path: "/cache", headersJson: "CACHE-CONTROL" });
      record({ path: "/pragma", headersJson: "pragma" });
      record({ sessionId: "other", kind: "ws-frame", direction: "inbound" });
      record({ kind: "error", host: undefined, path: undefined });
      const presets: CaptureQueryPreset[] = [
        "double-sends",
        "retry-storms",
        "cache-busting",
        "ws-duplicate-frames",
        "missing-ack",
        "error-bursts",
      ];
      const location = { host: "api.example", path: "/send" };
      const queryPresets = () =>
        Object.fromEntries(
          presets.map((preset) => [preset, store.queryPreset(preset, "captured")]),
        );
      const results = queryPresets();
      expect(results).toEqual({
        "double-sends": [
          { ...location, method: "POST", duplicateCount: 2 },
          { ...location, method: "POST", duplicateCount: 2 },
        ],
        "retry-storms": [{ ...location, errorCount: 2 }],
        "cache-busting": expect.arrayContaining([
          { host: "api.example", path: "/cache", variantCount: 1 },
          { host: "api.example", path: "/cache?variant", variantCount: 1 },
          { host: "api.example", path: "/pragma", variantCount: 1 },
        ]),
        "ws-duplicate-frames": [
          { ...location, duplicateFrames: 2 },
          { ...location, duplicateFrames: 2 },
        ],
        "missing-ack": [{ flowId: "cross-session", ...location, outboundFrames: 4 }],
        "error-bursts": [{ host: null, path: null, errorCount: 1 }],
      });
      expect(results["cache-busting"]).toHaveLength(3);
      expect(store.queryPreset("missing-ack")).toEqual([]);
      expect(store.queryPreset("missing-ack", "")).toEqual([]);
      expect(store.queryPreset("error-bursts", " captured ")).toEqual([]);
      expect(store.listSessions(1)).toMatchObject([{ id: "empty", eventCount: 0 }]);
      for (const id of ["empty-z", "empty-a"]) {
        upsertSession(store, { id, startedAt: 2, mode: "test", sourceProcess: "test" });
      }
      expect(store.listSessions(2).map(({ id, eventCount }) => ({ id, eventCount }))).toEqual([
        { id: "empty", eventCount: 0 },
        { id: "empty-a", eventCount: 0 },
      ]);
      expect(store.listSessions(0)).toEqual([]);
      expect(store.listSessions(-1)).toHaveLength(5);

      const allow = deny(store, constants.SQLITE_READ, "capture_events");
      for (const preset of presets) {
        expect(() => store.queryPreset(preset, "captured")).toThrow(/prohibited/u);
      }
      expect(() => store.listSessions()).toThrow(/prohibited/u);
      expect(store.db.isOpen).toBe(true);
      allow();
      expect(queryPresets()).toEqual(results);
    },
  );

  it("creates and later upgrades an implicit session for direct event capture", () => {
    const store = makeStore();
    recordEvent(store, {
      sessionId: "session-direct",
      ts: 20,
      sourceProcess: "provider",
      flowId: "flow-direct",
      dataBlobId: "already-purged",
    });

    expect(store.listSessions(10)[0]).toMatchObject({ id: "session-direct", mode: "implicit" });
    expect(store.getSessionEvents("session-direct", 10)[0]).toMatchObject({ dataBlobId: null });
    recordEvent(store, {
      sessionId: "session-direct",
      sourceProcess: "another-provider",
      flowId: "earlier-flow",
      dataBlobId: "",
    });
    expect(store.listSessions()[0]).toMatchObject({ startedAt: 20, mode: "implicit" });
    expect(store.getSessionEvents("session-direct").map((event) => event.dataBlobId)).toEqual([
      null,
      null,
    ]);

    upsertSession(store, {
      id: "session-direct",
      startedAt: 10,
      mode: "runtime",
      endedAt: 40,
      proxyUrl: "http://synthetic.invalid",
    });
    upsertSession(store, {
      id: "session-direct",
      startedAt: 30,
      mode: "replacement",
      sourceProcess: "updated-process",
    });

    expect(store.listSessions(10)[0]).toMatchObject({
      id: "session-direct",
      mode: "runtime",
      startedAt: 10,
      endedAt: null,
      proxyUrl: null,
      sourceProcess: "updated-process",
    });
  });

  it.each(["shared", "path"] as const)("preserves %s blob custody and cleanup counts", (kind) => {
    const env = makeStateEnv();
    const { blobDir } = storagePaths(env);
    const store = makeStore(kind, env);
    const data = `${"x".repeat(8191)}étail`;
    const sharedPayload = persistEventPayload(store, { data, contentType: "text/plain" });
    if (kind === "shared") {
      const sql = "SELECT * FROM capture_blobs WHERE blob_id = ?";
      const original = queryRow(store, sql, sharedPayload.dataBlobId ?? "");
      const duplicate = store.persistPayload(Buffer.from(data), "application/json");
      expect(duplicate).toMatchObject({
        blobId: sharedPayload.dataBlobId,
        contentType: "application/json",
      });
      expect(queryRow(store, sql, duplicate.blobId)).toEqual(original);
    }

    for (const sessionId of ["session-a", "session-b"]) {
      upsertSession(store, { id: sessionId, startedAt: Date.now() });
      recordEvent(store, { sessionId, ...sharedPayload });
    }
    expect(store.getSessionEvents("session-a")[0]?.dataText).toBe("x".repeat(8191));
    const result = store.deleteSessions([" session-a ", "session-a", "", " "]);

    expect(result).toEqual({ sessions: 1, events: 1, blobs: 0 });
    expect(store.readBlob(sharedPayload.dataBlobId ?? "")).toBe(data);
    expect(store.listSessions(10).map((session) => session.id)).toEqual(["session-b"]);

    expect(store.deleteSessions(["session-b"])).toEqual({ sessions: 1, events: 1, blobs: 1 });
    expect(store.readBlob(sharedPayload.dataBlobId ?? "")).toBeNull();
    store.persistPayload(Buffer.from("unreferenced capture"));
    if (kind === "path") {
      fs.writeFileSync(path.join(blobDir, "extra-artifact.txt"), "capture artifact");
    }
    expect(store.purgeAll()).toEqual({ sessions: 0, events: 0, blobs: kind === "path" ? 2 : 1 });
    if (kind === "path") {
      expect(fs.readdirSync(blobDir)).toEqual([]);
    }
    expect(store.purgeAll()).toEqual({ sessions: 0, events: 0, blobs: 0 });
  });
});
