import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as terminalNote from "../../packages/terminal-core/src/note.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { prepareTranscriptPayload } from "../config/sessions/transcript-payload.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { createSqliteReadOnlyWorkerScope } from "../infra/sqlite-readonly-worker-context.js";
import * as snapshotSource from "../infra/sqlite-snapshot-source.js";
import {
  createUpdateDoctorHistoricalScanCapture,
  UPDATE_DOCTOR_HISTORICAL_SCANS_ENV,
  type UpdateDoctorHistoricalScans,
} from "../infra/update-doctor-scan-receipts.js";
import { readUpdatePhysicalDatabaseGenerations } from "../infra/update-physical-database-generations.js";
import { withArtifactPreservingStateReads } from "../state/artifact-preserving-state-reads.js";
import { createOpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-db-async-lifecycle.js";
import { createLegacyWorkerPromptFixture } from "./doctor-session-legacy-worker-prompts.test-support.js";
import { ReadOnlySqliteTranscriptReader } from "./doctor-session-sqlite-transcript-readers.js";
import { scanDoctorSessionTranscripts } from "./doctor-session-transcript-scan.js";
import { withDoctorSqliteMaintenanceLock } from "./doctor-sqlite-maintenance-lock.js";

let database: ReturnType<typeof openNodeSqliteDatabase>;
const accept = () => true;
beforeEach(() => {
  database = openNodeSqliteDatabase(":memory:");
});
afterEach(() => {
  database.close();
  vi.restoreAllMocks();
});
function tables(table = "transcript_events", extraColumns = "") {
  database.exec(`
        CREATE TABLE ${table} (session_id TEXT, seq INTEGER, created_at INTEGER, event_json TEXT ${extraColumns});
        CREATE TABLE session_windows (session_id TEXT${table === "source_rows" ? " PRIMARY KEY" : ""}, session_key TEXT);
      `);
}
function seed(sessionId: string, events: (string | null)[], table = "transcript_events") {
  database
    .prepare("INSERT INTO session_windows VALUES (?, ?)")
    .run(sessionId, `agent:main:${sessionId}`);
  const insert = database.prepare(`INSERT INTO ${table} VALUES (?, ?, ?, ?)`);
  events.forEach((eventJson, seq) => insert.run(sessionId, seq, 20 + seq, eventJson));
}
function digest(
  rows: Array<{ eventJson: string; seq: number; createdAt?: number }>,
  kind: "events" | "storage" = "events",
) {
  let sha256 =
    kind === "events"
      ? createHash("sha256").update("openclaw-transcript-snapshot-v1").digest("hex")
      : undefined;
  const storageHash = kind === "storage" ? createHash("sha256") : undefined;
  let count = 0;
  let lastSeq: number | null = null;
  for (const row of rows) {
    if (kind === "events") {
      sha256 = createHash("sha256")
        .update(JSON.stringify([sha256, count, row.seq, row.eventJson]))
        .digest("hex");
    } else {
      storageHash?.update(JSON.stringify([row.createdAt, row.eventJson, row.seq]));
    }
    count++;
    lastSeq = row.seq;
  }
  const digestSha256 =
    storageHash?.digest("hex") ??
    sha256 ??
    createHash("sha256").update("openclaw-transcript-snapshot-v1").digest("hex");
  return { count, lastSeq, sha256: digestSha256 };
}
function labelSnapshot(events: string[], firstSeq = 0) {
  return {
    ok: true,
    snapshot: digest(events.map((eventJson, index) => ({ eventJson, seq: index + firstSeq }))),
    updates: events.map((eventJson, index) => ({
      eventJson: JSON.stringify(JSON.parse(eventJson)),
      seq: index + firstSeq,
    })),
    hasMalformedRow: false,
  };
}
function headerSnapshot(events: string[], headerSession: string, firstSeq = 0) {
  return {
    ok: true,
    snapshot: digest(
      events.map((eventJson, index) => ({
        eventJson,
        seq: index + firstSeq,
        createdAt: 20 + index,
      })),
      "storage",
    ),
    createdAt: events.map((_, index) => 20 + index),
    sessionKey: `agent:main:${headerSession}`,
  };
}

it("selects legacy headerless sessions by first sequence and full JSON semantics", () => {
  tables();
  const event = '{"type":"message"}';
  for (const [id, events] of [
    ["candidate", [event]],
    ["\uE000", ['{"type":"session","type":"message"}']],
    ["healthy", ['{"type":"message","type":"session"}']],
    ["invalid", [null]],
    ["malformed", ["{", event]],
    ["\u{10000}", [event]],
  ] as const) {
    seed(id, [...events]);
  }
  database.exec("UPDATE transcript_events SET seq = seq + 7");
  const reader = new ReadOnlySqliteTranscriptReader(database);
  expect(reader.headerlessSessionIds(() => {})).toEqual([
    "candidate",
    "invalid",
    "\uE000",
    "\u{10000}",
  ]);
  expect(reader.headerlessSnapshot("invalid", accept)).toMatchObject({ ok: false });
  expect(reader.headerlessSnapshot("candidate", accept)).toEqual(
    headerSnapshot([event], "candidate", 7),
  );
});

it("preserves exact compressed payloads in label and header repair snapshots", () => {
  tables("transcript_events", ", event_zstd BLOB, event_utf8_bytes INTEGER, navigation_json TEXT");
  database.exec("INSERT INTO session_windows VALUES ('compressed', 'agent:main:compressed')");
  const originals = [
    ` { "type": "message", "id": "first", "message": {"role":"user","content":"${"🦞".repeat(500)}"} } `,
    `{"type":"message","id":"second","message":{"role":"assistant","content":"${"kept".repeat(500)}"}}`,
    `{"type":"message","id":"tool","message":{"role":"toolResult","content":"${"tool output".repeat(200)}"}}`,
  ];
  const insert = database.prepare("INSERT INTO transcript_events VALUES (?, ?, ?, NULL, ?, ?, ?)");
  for (const [seq, eventJson] of originals.entries()) {
    const { event_zstd, event_utf8_bytes, navigation_json } = prepareTranscriptPayload(
      database,
      eventJson,
      undefined,
      "UTF-8",
    );
    expect(event_zstd).toBeInstanceOf(Uint8Array);
    insert.run("compressed", seq, 20 + seq, event_zstd, event_utf8_bytes, navigation_json);
  }
  const reader = new ReadOnlySqliteTranscriptReader(database);
  expect(reader.headerlessSessionIds(() => {})).toEqual(["compressed"]);
  expect(reader.labelRepairSnapshot("compressed", accept, accept)).toEqual(
    labelSnapshot(originals),
  );
  expect(reader.headerlessSnapshot("compressed", accept)).toEqual(
    headerSnapshot(originals, "compressed"),
  );
  expect(reader.sessionIds()).toEqual(["compressed"]);
  database.exec(`
    CREATE TABLE session_transcript_cold_archives (session_id TEXT PRIMARY KEY);
    INSERT INTO session_transcript_cold_archives VALUES ('archived');
    INSERT INTO transcript_events
      SELECT 'archived', seq, created_at,
        CASE WHEN seq = 2 THEN '{"type":"metadata"}' ELSE NULL END,
        NULL, event_utf8_bytes, navigation_json FROM transcript_events;
  `);
  expect(reader.sessionIds()).toEqual(["compressed"]);
  const errors: string[] = [];
  expect(reader.headerlessSessionIds((id) => errors.push(id))).toEqual(["compressed"]);
  expect(errors).toEqual([]);
  database.exec(`
    UPDATE transcript_events SET event_json = '{"type":"metadata"}'
      WHERE session_id = 'archived' AND seq = 0;
  `);
  expect(reader.headerlessSessionIds((id) => errors.push(id))).toEqual(["compressed"]);
  expect(errors).toEqual([]);
  database
    .prepare("UPDATE transcript_events SET event_zstd = ? WHERE session_id = ? AND seq = 2")
    .run(new Uint8Array([0]), "compressed");
  expect(reader.labelRepairSnapshot("compressed", accept, accept)).toMatchObject({ ok: false });
  database
    .prepare("UPDATE transcript_events SET event_zstd = ? WHERE session_id = ? AND seq = 0")
    .run(new Uint8Array([0]), "compressed");
  expect(reader.headerlessSessionIds((id) => errors.push(id))).toEqual([]);
  expect(errors).toEqual(["compressed"]);
});

it("closes a rejected header snapshot before the next database operation", () => {
  tables();
  seed("rejected", ['{"type":"message","id":"first"}', '{"type":"session","id":"rejected"}']);
  const reader = new ReadOnlySqliteTranscriptReader(database);
  expect(reader.headerlessSnapshot("rejected", () => false)).toMatchObject({
    ok: true,
    createdAt: [],
    snapshot: { count: 0 },
  });
  expect(() => database.exec("DROP TABLE transcript_events")).not.toThrow();
});

it.each([
  { stage: "label detection", header: false, failingSeq: 0 },
  { stage: "nested label snapshot", header: false, failingSeq: 1 },
  { stage: "header snapshot", header: true, failingSeq: 1 },
])("isolates a $stage step failure from the next session", ({ header, failingSeq }) => {
  tables("source_rows", ", PRIMARY KEY (session_id, seq)");
  database.exec(`
        CREATE VIEW transcript_events AS
          SELECT session_id, seq, created_at, json(event_json) AS event_json FROM source_rows;
      `);
  seed(
    "broken",
    [...(failingSeq === 1 ? ['{"type":"message","id":"first"}'] : []), "{"],
    "source_rows",
  );
  const healthyEvents = [
    '{"type":"message","id":"healthy-first"}',
    '{"type":"message","id":"healthy-second"}',
  ];
  seed("healthy", healthyEvents, "source_rows");

  const reader = new ReadOnlySqliteTranscriptReader(database);
  const read = (sessionId: string) =>
    header
      ? reader.headerlessSnapshot(sessionId, accept)
      : reader.labelRepairSnapshot(sessionId, accept, accept);
  expect(read("broken")).toMatchObject({
    ok: false,
    error: { message: expect.stringMatching(/malformed JSON/iu) },
  });
  expect(read("healthy")).toEqual(
    header ? headerSnapshot(healthyEvents, "healthy") : labelSnapshot(healthyEvents),
  );
});

it("keeps only exact digests and repair outputs for whole-session snapshots", () => {
  tables();
  const legacy = JSON.stringify({ type: "message", needsRepair: true });
  const large = JSON.stringify({ type: "message", content: "x".repeat(1_000_000) });
  seed("large", [legacy, large]);
  const reader = new ReadOnlySqliteTranscriptReader(database);
  const hash = digest([
    { seq: 0, eventJson: legacy },
    { seq: 1, eventJson: large },
  ]).sha256;
  const normalized = JSON.stringify({ type: "message", needsRepair: false });

  expect(
    reader.labelRepairSnapshot(
      "large",
      (event) => {
        if (typeof event !== "object" || event === null || !("needsRepair" in event)) {
          return false;
        }
        (event as { needsRepair: boolean }).needsRepair = false;
        return true;
      },
      (eventJson) => eventJson.includes("needsRepair"),
    ),
  ).toEqual({
    ok: true,
    snapshot: { count: 2, lastSeq: 1, sha256: hash },
    updates: [{ seq: 0, eventJson: normalized }],
    hasMalformedRow: false,
  });
  expect(reader.headerlessSnapshot("large", () => true)).toEqual({
    ok: true,
    snapshot: {
      count: 2,
      lastSeq: 1,
      sha256: createHash("sha256")
        .update(JSON.stringify([20, legacy, 0]))
        .update(JSON.stringify([21, large, 1]))
        .digest("hex"),
    },
    createdAt: [20, 21],
    sessionKey: "agent:main:large",
  });
});

const legacyReaderDirs = useAutoCleanupTempDirTracker(afterEach);

it.each(["prepare", "open", "cancel", "owner"] as const)(
  "preserves target isolation, stop authority, and clean receipts after %s failure",
  async (failure) => {
    const root = fs.realpathSync(legacyReaderDirs.make("transcript-scan-setup-"));
    const targets = ["failed", "healthy"].map((agentId) => {
      const file = path.join(root, `${agentId}.sqlite`);
      using writer = openNodeSqliteDatabase(file);
      writer.exec("CREATE TABLE transcript_events(session_id TEXT, seq INTEGER, event_json TEXT)");
      writer.prepare("INSERT INTO transcript_events VALUES (?, 1, '{}')").run(agentId);
      return { agentId, storePath: file, sqlitePath: file };
    });
    const paths = targets.map((target) => target.sqlitePath);
    const refusal = new Error("synthetic transcript setup failure");
    const controller = new AbortController();
    let valid = true;
    const maintenance =
      failure === "owner"
        ? createOpenClawDatabaseMaintenanceScope({
            assertOwnerCurrent: () => {
              if (!valid) {
                throw refusal;
              }
            },
          })
        : undefined;
    const inspection = createSqliteReadOnlyWorkerScope({
      signal: controller.signal,
      deadlineOwnedByCaller: true,
    });
    let failing = true;
    const assertReadable = (file: string) => {
      if (failing && file === paths[0]) {
        if (failure === "cancel") {
          controller.abort(refusal);
        }
        valid = failure !== "owner";
        throw refusal;
      }
    };
    if (failure !== "open") {
      const prepare = snapshotSource.prepareArtifactPreservingSqliteRead;
      vi.spyOn(snapshotSource, "prepareArtifactPreservingSqliteRead").mockImplementation(
        async (...args) => {
          assertReadable(args[0]);
          return prepare(...args);
        },
      );
    } else {
      const open = snapshotSource.openSqliteReadOnlyDatabaseWithSource;
      vi.spyOn(snapshotSource, "openSqliteReadOnlyDatabaseWithSource").mockImplementation(
        (...args) => {
          assertReadable(args[0]);
          return open(...args);
        },
      );
    }
    const note = vi.spyOn(terminalNote, "note").mockImplementation(() => {});
    const env = { ...process.env, OPENCLAW_STATE_DIR: path.join(root, "state") };
    let visited: string[] = [];
    const pass = async (previous: UpdateDoctorHistoricalScans = []) => {
      const warnings: string[] = [];
      const capture = createUpdateDoctorHistoricalScanCapture({
        env: { ...env, [UPDATE_DOCTOR_HISTORICAL_SCANS_ENV]: JSON.stringify(previous) },
        warn: (message) => warnings.push(message),
      });
      capture.observe(paths);
      capture.admit(await readUpdatePhysicalDatabaseGenerations(paths));
      visited = [];
      const scan = () =>
        capture.run(() =>
          scanDoctorSessionTranscripts(
            {
              cfg: {},
              env,
              targets,
              title: "Transcript setup",
              failureLabel: "Failed to inspect transcripts",
              cleanScanIdentity: (target) => ["setup-failure", target.agentId],
            },
            ({ sessionId }) => {
              visited.push(sessionId);
            },
          ),
        );
      await inspection.run(() => (maintenance ? maintenance.run(scan) : scan()));
      const receipts = capture.settle(await readUpdatePhysicalDatabaseGenerations(paths));
      expect(warnings).toEqual([]);
      return { visited, receipts };
    };
    try {
      if (failure === "cancel" || failure === "owner") {
        await expect(pass()).rejects.toBe(refusal);
        expect(visited).toEqual([]);
        expect(note).not.toHaveBeenCalled();
        return;
      }
      const first = await pass();
      expect(first.visited).toEqual(["healthy"]);
      expect(first.receipts.map((receipt) => receipt.databasePath)).toEqual([paths[1]]);
      expect(note).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining(refusal.message),
        "Transcript setup",
      );
      failing = false;
      note.mockClear();
      const retry = await pass(first.receipts);
      expect(retry.visited).toEqual(["failed"]);
      expect(retry.receipts.map((receipt) => receipt.databasePath)).toEqual(paths);
      expect(note).not.toHaveBeenCalled();
    } finally {
      valid = true;
      await inspection.close();
      await maintenance?.close();
    }
  },
);

it.each(["writable", "readonly"] as const)(
  "preserves an admitted immutable source through worker inspection (%s)",
  async (directoryMode) => {
    const root = fs.realpathSync(legacyReaderDirs.make("legacy-immutable-reader-"));
    const sourceDir = path.join(root, "source");
    fs.mkdirSync(sourceDir);
    const file = path.join(sourceDir, "agent.sqlite");
    const fixture = createLegacyWorkerPromptFixture({ text: "Keep the attachment." });
    {
      using writer = openNodeSqliteDatabase(file);
      writer.exec(
        "PRAGMA journal_mode=WAL; CREATE TABLE transcript_events(session_id TEXT, seq INTEGER, created_at INTEGER, event_json TEXT); CREATE TABLE session_windows(session_id TEXT, session_key TEXT)",
      );
      const insert = writer.prepare("INSERT INTO transcript_events VALUES ('legacy', ?, 1, ?)");
      fixture.events.forEach((event, seq) => insert.run(seq, JSON.stringify(event)));
      writer.exec("INSERT INTO session_windows VALUES ('legacy', 'agent:main:legacy')");
    }
    expect(fs.existsSync(file + "-wal")).toBe(false);
    expect(fs.existsSync(file + "-shm")).toBe(false);
    const before = fs.readFileSync(file);
    const sourceEntries = fs.readdirSync(sourceDir).toSorted();
    const sidecarEvents = new Set<string>();
    const watcher = fs.watch(sourceDir, (_event, filename) => {
      if (filename && /agent\.sqlite-(?:wal|shm|journal)/u.test(filename)) {
        sidecarEvents.add(filename);
      }
    });
    if (directoryMode === "readonly") {
      fs.chmodSync(sourceDir, 0o555);
    }
    const env = { ...process.env, OPENCLAW_STATE_DIR: path.join(root, "state") };
    try {
      await withDoctorSqliteMaintenanceLock({
        env,
        operation: "legacy immutable inspection proof",
        run: async (authority) => {
          const scope = createOpenClawDatabaseMaintenanceScope({
            schemaMaintenance: true,
            assertOwnerCurrent: () => authority.assertCurrent(),
            assertDatabaseAccess: () => authority.assertCurrent(),
          });
          try {
            await scope.run(() =>
              withArtifactPreservingStateReads(
                async () => {
                  {
                    using admitted = snapshotSource.openSqliteReadOnlyDatabase(file);
                    expect(() => admitted.exec("DELETE FROM transcript_events")).toThrow(
                      /readonly/iu,
                    );
                  }
                  const errors: unknown[] = [];
                  let inspected = false;
                  await scanDoctorSessionTranscripts(
                    {
                      cfg: {},
                      env,
                      targets: [{ agentId: "main", storePath: file, sqlitePath: file }],
                      title: "Legacy inspection",
                      failureLabel: "Legacy inspection failed",
                      onError: (_message, error) => errors.push(error),
                    },
                    async ({ reader, sessionId }) => {
                      const result = (await reader.userPromptRepairSnapshots([sessionId])).get(
                        sessionId,
                      );
                      expect(result).toMatchObject({
                        ok: true,
                        cold: false,
                        plan: { preservedIntervals: 0 },
                      });
                      if (!result?.ok) {
                        throw new Error("Legacy inspection failed");
                      }
                      expect(result.plan.updates).toHaveLength(2);
                      inspected = true;
                    },
                  );
                  expect(errors).toEqual([]);
                  expect(inspected).toBe(true);
                  await setImmediate();
                  expect(sidecarEvents.size).toBe(0);
                  expect(fs.readFileSync(file)).toEqual(before);
                  expect(fs.readdirSync(sourceDir).toSorted()).toEqual(sourceEntries);
                },
                { agentDatabases: true },
              ),
            );
          } finally {
            await scope.close();
          }
        },
      });
    } finally {
      watcher.close();
      fs.chmodSync(sourceDir, 0o755);
    }
    expect(fs.readFileSync(file)).toEqual(before);
    expect(fs.readdirSync(sourceDir).toSorted()).toEqual(sourceEntries);
  },
);
