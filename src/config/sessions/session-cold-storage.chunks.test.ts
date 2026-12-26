import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { trackSqliteStatementExecutions } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { clearNodeSqliteKyselyCacheForDatabase } from "../../infra/kysely-sync.js";
import { openNodeSqliteDatabase } from "../../infra/node-sqlite.js";
import * as sqliteTransactions from "../../infra/sqlite-transaction.js";
import { copyColdArchives } from "../../infra/update-candidate-cold-archives.worker.js";
import { closeOpenClawAgentDatabasesAsync } from "../../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseAsync } from "../../state/openclaw-state-db.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { applySessionEntryOperation } from "./session-accessor.sqlite-entry.js";
import { loadTranscriptEventsSync } from "./session-accessor.sqlite-read.js";
import { resetSessionStore } from "./session-accessor.sqlite-reset.js";
import * as sessionWrites from "./session-accessor.sqlite-scope.js";
import { replaceTranscriptEvents } from "./session-accessor.sqlite-transcript-write.test-support.js";
import { prepareSessionArchiveSnapshot } from "./session-cold-storage-backup.js";
import {
  hashSessionColdChunks,
  iterateSessionColdRecords,
  readSessionColdChunks,
} from "./session-cold-storage-chunks.js";
import * as coldCodec from "./session-cold-storage-codec.js";
import { resolveSessionColdArchivePath } from "./session-cold-storage-codec.js";
import * as coldMutations from "./session-cold-storage-mutation.js";
import { prepareSessionColdBatchInWorker } from "./session-cold-storage-prepare.js";
import { findSessionTranscriptEventInWorker } from "./session-cold-storage-read.worker.js";
import { restoreSessionColdTranscriptInWorker } from "./session-cold-storage-restore.js";
import { readSessionColdTranscript } from "./session-cold-storage-state.js";
import {
  mutateSessionColdTranscriptInWorker,
  prepareSessionColdRestoreInWorker,
} from "./session-cold-storage-worker.js";
import {
  restoreSessionColdTranscript,
  runSessionColdStorageMaintenance,
} from "./session-cold-storage.js";
import {
  createSessionColdStorageFixture,
  currentId,
  historicalId,
  maintenanceConfig,
  setTranscriptActivity,
} from "./session-cold-storage.test-support.js";
import { createSessionTranscriptFtsInserter } from "./session-transcript-fts.js";
import { waitForSessionTranscriptIndexReconcile } from "./session-transcript-reconcile.js";
import { searchSessionTranscriptsReadOnlySync } from "./session-transcript-search.worker.js";

vi.mock("./session-cold-storage-codec.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-cold-storage-codec.js")>()),
  MAX_COLD_ARCHIVE_BYTES: 4096,
}));

let state: OpenClawTestState;
let fixture: Awaited<ReturnType<typeof createSessionColdStorageFixture>>;
let original: ReturnType<typeof fixture.snapshot>;
let seedPath: string;

beforeAll(async () => {
  state = await createOpenClawTestState({ scenario: "minimal" });
  fixture = await createSessionColdStorageFixture(state.statePath("chunks.sqlite"));
  await replaceTranscriptEvents(fixture.scope, [
    { type: "session", id: historicalId, version: 3 },
    ...Array.from({ length: 12 }, (_, index) => ({
      type: "message",
      id: `event-${index}`,
      parentId: index ? `event-${index - 1}` : null,
      timestamp: new Date(10 + index).toISOString(),
      message: {
        role: index % 2 ? "assistant" : "user",
        content: [{ type: "text", text: `message ${index}: ${"hello 🦞\n".repeat(3)}` }],
      },
    })),
  ]);
  await waitForSessionTranscriptIndexReconcile(fixture.options);
  fixture
    .database()
    .prepare(
      "UPDATE session_windows SET updated_at = 1, transcript_updated_at = 1 WHERE session_id = ?",
    )
    .run(historicalId);
  fixture
    .database()
    .prepare(
      "UPDATE transcript_event_identities SET message_idempotency_key = 'preserved-key' WHERE session_id = ? AND event_id = 'event-0'",
    )
    .run(historicalId);
  original = fixture.snapshot();
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
  seedPath = state.statePath("seed.sqlite");
  await fs.copyFile(fixture.scope.storePath, seedPath);
});
beforeEach(async () => {
  await fs.copyFile(seedPath, fixture.scope.storePath);
});
afterEach(async () => {
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
});
afterAll(async () => {
  await state.cleanup();
});

async function archive(maxBytes = 4096) {
  const batch = await prepareSessionColdBatchInWorker({
    databaseOptions: fixture.options,
    admissionIdentities: [],
    liveSessionKeys: [],
    cooledSessionIds: [],
    beforeMs: 100,
    maxTranscripts: 128,
    maxBytes,
  });
  return mutateSessionColdTranscriptInWorker(
    {
      kind: "cold-batch",
      databaseOptions: fixture.options,
      prepared: batch.prepared,
      externalizations: batch.externalizations,
      protectionKeys: batch.protectionKeys,
      beforeMs: 100,
      liveSessionKeys: [],
    },
    undefined,
    () => {},
  );
}

function restorationPlan(descriptor: NonNullable<ReturnType<typeof readSessionColdTranscript>>) {
  return {
    kind: "cold-restore" as const,
    databaseOptions: fixture.options,
    sessionId: historicalId,
    archive: descriptor,
  };
}

it("fails preparation without committing when a later chunk verification fails after the snapshot closes", async () => {
  let snapshotDatabase:
    | Parameters<typeof sqliteTransactions.runSqliteReadSnapshotSync>[0]
    | undefined;
  const readSnapshot = sqliteTransactions.runSqliteReadSnapshotSync;
  const snapshot = vi
    .spyOn(sqliteTransactions, "runSqliteReadSnapshotSync")
    .mockImplementation((db, run, options) => {
      if (options?.operationLabel === "cold transcript snapshot") {
        snapshotDatabase = db;
      }
      return readSnapshot(db, run, options);
    });
  const decoding = vi.spyOn(coldCodec, "decodeSessionColdRecords");
  const verify = coldCodec.verifyPublishedSessionColdArchive;
  const failure = new Error("synthetic published chunk verification failure");
  let verified = 0;
  const verification = vi
    .spyOn(coldCodec, "verifyPublishedSessionColdArchive")
    .mockImplementation((...args) => {
      verify(...args);
      if (++verified === 2) {
        expect(snapshotDatabase).toBeDefined();
        expect(snapshotDatabase!.isTransaction).toBe(false);
        throw failure;
      }
    });
  try {
    await expect(archive()).rejects.toThrow(failure);
    expect(verified).toBe(2);
    expect(decoding.mock.calls).toHaveLength(2);
    for (const [bytes] of decoding.mock.calls) {
      expect(bytes.buffer.byteLength).toBe(bytes.byteLength);
    }
    expect(fixture.snapshot()).toEqual(original);
    for (const table of [
      "session_transcript_cold_archives",
      "session_transcript_cold_archive_chunks",
    ]) {
      expect(fixture.database().prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n).toBe(0);
    }
  } finally {
    verification.mockRestore();
    decoding.mockRestore();
    snapshot.mockRestore();
  }
});

it("publishes large compressed windows in order during preparation and restores every event", async () => {
  await replaceTranscriptEvents(
    fixture.scope,
    Array.from({ length: 32 }, (_event, index) => {
      const text = Array.from({ length: 8 }, (_block, part) =>
        createHash("sha256").update(`event-${index}-${part}`).digest("base64"),
      ).join("");
      return {
        type: "message",
        id: `large-${index}`,
        parentId: index === 0 ? null : `large-${index - 1}`,
        message: { role: "user", content: [{ type: "text", text }] },
      };
    }),
  );
  await waitForSessionTranscriptIndexReconcile(fixture.options);
  setTranscriptActivity(fixture.options, historicalId);
  const expected = fixture.snapshot();
  const compression = vi.spyOn(zlib, "zstdCompressSync");
  const verification = vi.spyOn(coldCodec, "verifyPublishedSessionColdArchive");
  const readSnapshot = sqliteTransactions.runSqliteReadSnapshotSync;
  let lastCompressionInSnapshot: number | undefined;
  let publishedBeforeClose = 0;
  const snapshot = vi
    .spyOn(sqliteTransactions, "runSqliteReadSnapshotSync")
    .mockImplementation((db, run, options) =>
      readSnapshot(
        db,
        () => {
          const result = run();
          if (options?.operationLabel === "cold transcript snapshot") {
            lastCompressionInSnapshot = compression.mock.invocationCallOrder.at(-1);
            publishedBeforeClose = verification.mock.calls.length;
          }
          return result;
        },
        options,
      ),
    );
  try {
    expect((await archive()).archivedTranscripts).toBe(1);
    const descriptor = readSessionColdTranscript(fixture.database(), historicalId)!;
    const chunks = readSessionColdChunks(fixture.database(), descriptor);
    expect(descriptor.archive_bytes).toBeGreaterThan(coldCodec.MAX_COLD_ARCHIVE_BYTES);
    expect(verification.mock.invocationCallOrder[0]).toBeLessThan(lastCompressionInSnapshot!);
    expect(publishedBeforeClose).toBe(chunks.length);
    const names = chunks.map((chunk) => chunk.archive_name);
    const verified = verification.mock.calls.map(([, chunk]) => chunk.archive_name);
    expect(verified.slice(0, publishedBeforeClose)).toEqual(names);
    expect(verified.slice(publishedBeforeClose)).toEqual(names);
    await expect(
      restoreSessionColdTranscriptInWorker(
        restorationPlan(descriptor),
        async (run) => run(),
        () => {},
      ),
    ).resolves.toMatchObject({ restored: true });
    expect(fixture.snapshot()).toEqual(expected);
  } finally {
    snapshot.mockRestore();
    verification.mockRestore();
    compression.mockRestore();
  }
});

it("restores multi-chunk history archived by the maintenance worker", async () => {
  const roundtrip = await createSessionColdStorageFixture(
    state.statePath("maintenance-roundtrip.sqlite"),
  );
  const payload = "a".repeat(1024 * 1024);
  await replaceTranscriptEvents(
    roundtrip.scope,
    Array.from({ length: 17 }, (_, index) => ({
      type: "custom",
      customType: "cold-roundtrip",
      id: `roundtrip-${index}`,
      data: { index, payload },
    })),
  );
  await waitForSessionTranscriptIndexReconcile(roundtrip.options);
  setTranscriptActivity(roundtrip.options, historicalId);
  const digest = () => {
    const hash = createHash("sha256");
    for (const event of loadTranscriptEventsSync(roundtrip.scope)) {
      hash.update(JSON.stringify(event)).update("\n");
    }
    return hash.digest("hex");
  };
  const expected = digest();
  await expect(
    runSessionColdStorageMaintenance({ config: maintenanceConfig(roundtrip.options.path) }),
  ).resolves.toMatchObject({ archivedTranscripts: 1 });
  const descriptor = readSessionColdTranscript(roundtrip.database(), historicalId)!;
  expect(readSessionColdChunks(roundtrip.database(), descriptor).length).toBeGreaterThan(1);
  await restoreSessionColdTranscript(roundtrip.scope);
  expect(digest()).toBe(expected);
});

it.each(["restore", "maintenance"] as const)(
  "keeps a cold transcript searchable while partial navigation recovers through %s",
  async (recovery) => {
    await archive();
    const expectSearchable = () => {
      for (const query of ["hello", "🦞"]) {
        const found = searchSessionTranscriptsReadOnlySync(
          { agentId: "main", query, sessionId: historicalId, limit: 25 },
          fixture.options,
        );
        expect(found.hits).toHaveLength(12);
        expect(found).not.toHaveProperty("archivedTranscriptsExcluded");
      }
    };
    expectSearchable();
    const navigation = mutateSessionColdTranscriptInWorker(
      {
        kind: "cold-sweep",
        databaseOptions: fixture.options,
        sessionId: historicalId,
        afterSeq: -1,
        maxRows: 3,
      },
      undefined,
      () => {},
    );
    expect(navigation.sweep?.rows).toBe(3);
    if (recovery === "maintenance") {
      await closeOpenClawAgentDatabasesAsync();
      await closeOpenClawStateDatabaseAsync();
      await runSessionColdStorageMaintenance({ config: maintenanceConfig(fixture.options.path) });
      expect(
        fixture
          .database()
          .prepare(
            "SELECT count(*) AS n FROM transcript_events WHERE session_id = ? AND navigation_json IS NOT NULL AND (event_json IS NOT NULL OR event_zstd IS NOT NULL)",
          )
          .get(historicalId)!.n,
      ).toBe(0);
    }
    expectSearchable();
    const plan = restorationPlan(readSessionColdTranscript(fixture.database(), historicalId)!);
    await restoreSessionColdTranscriptInWorker(
      plan,
      async (run) => run(),
      () => {},
    );
    expect(fixture.snapshot()).toEqual(original);
    expectSearchable();
  },
);

it("finishes an interrupted text backfill below the rows of newer chats", async () => {
  await archive();
  const { search } = fixture.snapshot();
  const rowIds = (where: string) =>
    fixture
      .database()
      .prepare(`SELECT id FROM session_transcript_fts_rows WHERE session_id ${where} ORDER BY id`)
      .all(historicalId)
      .map((row) => Number(row.id));
  const find = () =>
    searchSessionTranscriptsReadOnlySync(
      { agentId: "main", query: "hello", sessionId: historicalId, limit: 25 },
      fixture.options,
    );
  const database = fixture.database();
  database.exec(
    "DELETE FROM session_transcript_fts_rows; DELETE FROM session_transcript_cold_text",
  );
  createSessionTranscriptFtsInserter(
    database,
    currentId,
  )([{ messageId: "newer", text: "newer", role: "user", timestamp: 20 }]);
  expect(find()).toMatchObject({ hits: [], archivedTranscriptsExcluded: 1 });

  const plan = {
    kind: "cold-text" as const,
    databaseOptions: fixture.options,
    sessionId: historicalId,
    archive: readSessionColdTranscript(database, historicalId)!,
  };
  const interrupted = new Error("interrupted text backfill");
  await expect(
    restoreSessionColdTranscriptInWorker(
      plan,
      async (run) => {
        const result = run();
        if (rowIds("= ?").length > 0) {
          throw interrupted;
        }
        return result;
      },
      () => {},
    ),
  ).rejects.toBe(interrupted);
  expect(rowIds("= ?")).toHaveLength(12);
  expect(find()).toMatchObject({ hits: [], archivedTranscriptsExcluded: 1 });

  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
  await runSessionColdStorageMaintenance({ config: maintenanceConfig(fixture.options.path) });
  expect(find().hits).toHaveLength(12);
  expect(find()).not.toHaveProperty("archivedTranscriptsExcluded");
  expect(fixture.snapshot().search.filter((row) => row.session_id === historicalId)).toEqual(
    search,
  );
  expect(readSessionColdTranscript(fixture.database(), historicalId)).toBeDefined();
  expect(Math.max(...rowIds("= ?"))).toBeLessThan(Math.min(...rowIds("!= ?")));
  expect(
    fixture
      .database()
      .prepare(
        "SELECT message_id FROM session_transcript_fts_rows WHERE session_id = ? AND message_id LIKE 'event-%' ORDER BY id",
      )
      .all(historicalId)
      .map((row) => row.message_id),
  ).toEqual(Array.from({ length: 12 }, (_, index) => `event-${index}`));
});

it("counts a chat as left out after an interrupted restore cleared its text, and refills it", async () => {
  await archive();
  const find = () =>
    searchSessionTranscriptsReadOnlySync(
      { agentId: "main", query: "hello", sessionId: historicalId, limit: 25 },
      fixture.options,
    );
  expect(find().hits).toHaveLength(12);
  const interrupted = new Error("interrupted restore");
  await expect(
    restoreSessionColdTranscriptInWorker(
      restorationPlan(readSessionColdTranscript(fixture.database(), historicalId)!),
      async (run) => {
        run();
        throw interrupted;
      },
      () => {},
    ),
  ).rejects.toBe(interrupted);
  expect(readSessionColdTranscript(fixture.database(), historicalId)).toBeDefined();
  expect(find()).toMatchObject({ hits: [], archivedTranscriptsExcluded: 1 });

  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
  await runSessionColdStorageMaintenance({ config: maintenanceConfig(fixture.options.path) });
  expect(find().hits).toHaveLength(12);
  expect(find()).not.toHaveProperty("archivedTranscriptsExcluded");
});

it("hides and then refills a chat whose text backfill stopped partway", async () => {
  await archive();
  const find = () =>
    searchSessionTranscriptsReadOnlySync(
      { agentId: "main", query: "hello", sessionId: historicalId, limit: 25 },
      fixture.options,
    );
  fixture
    .database()
    .prepare(
      "DELETE FROM session_transcript_fts_rows WHERE id IN (SELECT id FROM session_transcript_fts_rows WHERE session_id = ? ORDER BY id LIMIT 6)",
    )
    .run(historicalId);
  fixture.database().exec("DELETE FROM session_transcript_cold_text");
  expect(find()).toMatchObject({ hits: [], archivedTranscriptsExcluded: 1 });

  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
  await runSessionColdStorageMaintenance({ config: maintenanceConfig(fixture.options.path) });
  expect(find().hits).toHaveLength(12);
  expect(find()).not.toHaveProperty("archivedTranscriptsExcluded");
});

it("leaves out text that index cleanup would drop until doctor migrates the chat's navigation", async () => {
  await archive();
  const database = fixture.database();
  database.exec(
    "DELETE FROM session_transcript_fts_rows; DELETE FROM transcript_events; DELETE FROM session_transcript_cold_text",
  );
  await runSessionColdStorageMaintenance({ config: maintenanceConfig(fixture.options.path) });
  expect(readSessionColdTranscript(fixture.database(), historicalId)).toBeDefined();
  expect(fixture.snapshot().search).toEqual([]);
});

it("archives a window larger than the per-file bound and restores all bytes and metadata", async () => {
  expect((await archive()).archivedTranscripts).toBe(1);
  const descriptor = readSessionColdTranscript(fixture.database(), historicalId)!;
  expect(descriptor.event_count).toBe(13);
  const chunks = readSessionColdChunks(fixture.database(), descriptor);
  expect(chunks.length).toBeGreaterThan(2);
  for (const chunk of chunks) {
    const bytes = await fs.readFile(
      resolveSessionColdArchivePath(fixture.scope.storePath, chunk.archive_name),
    );
    expect(zlib.zstdDecompressSync(bytes).byteLength).toBeLessThanOrEqual(4096);
  }
  const plan = restorationPlan(descriptor);
  const tables = ["transcript_events"] as const;
  const inserts = trackSqliteStatementExecutions(
    fixture.database(),
    tables,
    (sql) => tables.find((table) => sql.startsWith(`insert into "${table}"`)) ?? null,
  );
  const decompress = vi.spyOn(zlib, "zstdDecompressSync");
  try {
    expect(
      (
        await restoreSessionColdTranscriptInWorker(
          plan,
          async (run) => run(),
          () => {},
        )
      ).restored,
    ).toBe(true);
    expect(decompress).toHaveBeenCalledTimes(chunks.length);
    expect(chunks.length).toBeLessThan(descriptor.event_count);
    for (const table of tables) {
      expect(inserts.counts[table], table).toBeGreaterThan(0);
      expect(inserts.counts[table], table).toBeLessThanOrEqual(chunks.length);
    }
  } finally {
    decompress.mockRestore();
    inserts.restore();
  }
  expect(fixture.snapshot()).toEqual(original);
});

it("keeps the archive cold when a checksummed chunk fails its final metadata check", async () => {
  expect((await archive()).archivedTranscripts).toBe(1);
  const descriptor = readSessionColdTranscript(fixture.database(), historicalId)!;
  const chunks = readSessionColdChunks(fixture.database(), descriptor);
  const last = chunks.at(-1)!;
  last.raw_bytes++;
  const hash = hashSessionColdChunks(chunks);
  fixture
    .database()
    .prepare(
      "UPDATE session_transcript_cold_archive_chunks SET raw_bytes = raw_bytes + 1 WHERE session_id = ? AND chunk_index = ?",
    )
    .run(historicalId, last.chunk_index);
  fixture
    .database()
    .prepare(
      "UPDATE session_transcript_cold_archives SET raw_bytes = raw_bytes + 1, archive_sha256 = ?, archive_name = ? WHERE session_id = ?",
    )
    .run(hash, `${hash}.jsonl.zst`, historicalId);
  const changedArchive = readSessionColdTranscript(fixture.database(), historicalId)!;
  const plan = restorationPlan(changedArchive);
  const before = fixture.snapshot();
  await expect(
    restoreSessionColdTranscriptInWorker(
      plan,
      async (run) => run(),
      () => {},
    ),
  ).rejects.toThrow("Cold transcript archive metadata does not match its contents");
  expect(fixture.snapshot().events).toEqual(before.events);
  expect(readSessionColdTranscript(fixture.database(), historicalId)).toEqual(changedArchive);
});

it.each(["retained", "legacy"])(
  "retries interrupted %s restoration after reopening without publishing partial history",
  async (layout) => {
    await replaceTranscriptEvents(
      fixture.scope,
      Array.from({ length: 600 }, (_, index) => ({
        type: "message",
        id: `recovery-${index}`,
        parentId: index ? `recovery-${index - 1}` : null,
        message: { role: "user", content: "Recoverable synthetic history. ".repeat(40) },
      })),
    );
    await waitForSessionTranscriptIndexReconcile(fixture.options);
    fixture
      .database()
      .prepare(
        "UPDATE session_windows SET updated_at=1, transcript_updated_at=1 WHERE session_id=?",
      )
      .run(historicalId);
    const expected = fixture.snapshot();
    await runSessionColdStorageMaintenance({ config: maintenanceConfig(fixture.options.path) });
    const descriptor = readSessionColdTranscript(fixture.database(), historicalId)!;
    if (layout === "legacy") {
      fixture
        .database()
        .prepare("DELETE FROM transcript_events WHERE session_id=?")
        .run(historicalId);
      fixture
        .database()
        .prepare("DELETE FROM session_transcript_index_state WHERE session_id=?")
        .run(historicalId);
    }
    let wrotePayloads = false;
    await expect(
      restoreSessionColdTranscriptInWorker(
        restorationPlan(descriptor),
        async (run) => {
          if (wrotePayloads) {
            throw new Error("interrupted before hot publication");
          }
          const result = run();
          wrotePayloads = result.restorePending === true && result.restoreCleanupRows === undefined;
          expect(readSessionColdTranscript(fixture.database(), historicalId)).toEqual(descriptor);
          return result;
        },
        () => {},
      ),
    ).rejects.toThrow("interrupted before hot publication");
    await closeOpenClawAgentDatabasesAsync();
    await closeOpenClawStateDatabaseAsync();
    expect(readSessionColdTranscript(fixture.database(), historicalId)).toEqual(descriptor);
    expect(
      [...iterateSessionColdRecords(fixture.database(), fixture.scope.storePath, descriptor)]
        .filter((record) => record.kind === "event")
        .map((record) => record.row.event_json),
    ).toEqual(
      expected.events.filter((row) => row.session_id === historicalId).map((row) => row.event_json),
    );
    expect(
      (
        await restoreSessionColdTranscriptInWorker(
          restorationPlan(descriptor),
          async (run) => run(),
          () => {},
        )
      ).restored,
    ).toBe(true);
    expect(fixture.snapshot()).toEqual(expected);
  },
);

it.each(["missing", "corrupt"])(
  "rolls back restoration when a middle chunk becomes %s",
  async (failure) => {
    expect((await archive()).archivedTranscripts).toBe(1);
    const descriptor = readSessionColdTranscript(fixture.database(), historicalId)!;
    const chunks = readSessionColdChunks(fixture.database(), descriptor);
    const middle = chunks[Math.floor(chunks.length / 2)]!;
    const file = resolveSessionColdArchivePath(fixture.scope.storePath, middle.archive_name);
    const bytes = await fs.readFile(file);
    const plan = restorationPlan(descriptor);
    await prepareSessionColdRestoreInWorker(plan);
    const before = fixture.snapshot();
    try {
      if (failure === "missing") {
        await fs.unlink(file);
      } else {
        await fs.writeFile(file, Buffer.alloc(bytes.length));
      }
      await expect(prepareSessionColdRestoreInWorker(plan)).rejects.toThrow(
        failure === "missing" ? "missing or unreadable" : "failed verification",
      );
      await expect(
        restoreSessionColdTranscriptInWorker(
          plan,
          async (run) => run(),
          () => {},
        ),
      ).rejects.toThrow(failure === "missing" ? "missing or unreadable" : "failed verification");
      expect(fixture.snapshot()).toEqual(before);
      expect(readSessionColdTranscript(fixture.database(), historicalId)).toEqual(descriptor);
    } finally {
      await fs.writeFile(file, bytes);
    }
  },
);

it("rolls back pending chunk writes when the snapshot parent cannot be embedded", async () => {
  await archive();
  const database = fixture.database();
  database.exec(
    "CREATE TRIGGER refuse_parent BEFORE UPDATE OF storage ON session_transcript_cold_archives BEGIN SELECT RAISE(ABORT, 'refused parent'); END",
  );
  const embed = await prepareSessionArchiveSnapshot(
    fixture.scope.storePath,
    path.dirname(fixture.scope.storePath),
  );
  await expect(embed.embed(database)).rejects.toThrow("refused parent");
  expect(
    database
      .prepare(
        "SELECT count(*) AS n FROM session_transcript_cold_archive_chunks WHERE archive_blob IS NOT NULL",
      )
      .get()?.n,
  ).toBe(0);
});

it("embeds every chunk for a self-contained backup and re-externalizes it", async () => {
  expect((await archive()).archivedTranscripts).toBe(1);
  const descriptor = readSessionColdTranscript(fixture.database(), historicalId)!;
  const chunks = readSessionColdChunks(fixture.database(), descriptor);
  const database = fixture.database();
  clearNodeSqliteKyselyCacheForDatabase(database);
  const hostPrepare = vi.spyOn(database, "prepare");
  try {
    const embed = await prepareSessionArchiveSnapshot(
      fixture.scope.storePath,
      path.dirname(fixture.scope.storePath),
    );
    await embed.embed(database);
    expect(
      hostPrepare.mock.calls.filter(([statement]) =>
        statement.includes("session_transcript_cold_archive"),
      ),
    ).toEqual([]);
  } finally {
    hostPrepare.mockRestore();
  }
  for (const chunk of chunks) {
    await fs.unlink(resolveSessionColdArchivePath(fixture.scope.storePath, chunk.archive_name));
  }
  const plan = restorationPlan(descriptor);
  await prepareSessionColdRestoreInWorker(plan);
  const decompress = vi.spyOn(zlib, "zstdDecompressSync");
  try {
    expect((await archive(1)).externalizedTranscripts).toBe(0);
    expect(decompress).toHaveBeenCalledTimes(1);
    decompress.mockClear();
    expect((await archive()).externalizedTranscripts).toBe(1);
    expect(decompress).toHaveBeenCalledTimes(chunks.length);
  } finally {
    decompress.mockRestore();
  }
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
  await runSessionColdStorageMaintenance({ config: maintenanceConfig(fixture.options.path) });
  expect(
    fixture
      .database()
      .prepare(
        "SELECT count(*) AS count FROM session_transcript_cold_archive_chunks WHERE archive_blob IS NOT NULL",
      )
      .get()?.count,
  ).toBe(0);
  expect(
    (
      await restoreSessionColdTranscriptInWorker(
        plan,
        async (run) => run(),
        () => {},
      )
    ).restored,
  ).toBe(true);
  expect(fixture.snapshot()).toEqual(original);
});

it("projects every file chunk and falls back to an independent copy across filesystems", async () => {
  await archive();
  const descriptor = readSessionColdTranscript(fixture.database(), historicalId)!;
  const chunks = readSessionColdChunks(fixture.database(), descriptor);
  expect(chunks.length).toBeGreaterThan(1);
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
  const target = state.statePath("rehearsal", "agent", "openclaw-agent.sqlite");
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.copyFile(fixture.scope.storePath, target);
  using database = openNodeSqliteDatabase(target);
  const link = vi
    .spyOn(fs, "link")
    .mockRejectedValueOnce(
      Object.assign(new Error("synthetic cross-device link"), { code: "EXDEV" }),
    );
  try {
    await copyColdArchives(database, fixture.scope.storePath, target);
  } finally {
    link.mockRestore();
  }
  expect(readSessionColdTranscript(database, historicalId)).toEqual(descriptor);
  const source = resolveSessionColdArchivePath(fixture.scope.storePath, chunks[0]!.archive_name);
  const copy = resolveSessionColdArchivePath(target, chunks[0]!.archive_name);
  expect((await fs.stat(source, { bigint: true })).ino).not.toBe(
    (await fs.stat(copy, { bigint: true })).ino,
  );
  for (const chunk of chunks) {
    await fs.unlink(resolveSessionColdArchivePath(fixture.scope.storePath, chunk.archive_name));
  }
  expect(
    [...iterateSessionColdRecords(database, target, descriptor)]
      .filter((record) => record.kind === "event")
      .map((record) => record.row.event_json),
  ).toEqual(
    original.events.filter((row) => row.session_id === historicalId).map((row) => row.event_json),
  );
});

it("removes every chunk file and cascading child row on full-history deletion", async () => {
  expect((await archive()).archivedTranscripts).toBe(1);
  const descriptor = readSessionColdTranscript(fixture.database(), historicalId)!;
  const chunks = readSessionColdChunks(fixture.database(), descriptor);
  await resetSessionStore({ agentId: "main", storePath: fixture.scope.storePath });
  expect(
    fixture
      .database()
      .prepare("SELECT count(*) AS count FROM session_transcript_cold_archive_chunks")
      .get()?.count,
  ).toBe(0);
  for (const chunk of chunks) {
    await expect(
      fs.stat(resolveSessionColdArchivePath(fixture.scope.storePath, chunk.archive_name)),
    ).rejects.toMatchObject({ code: "ENOENT" });
  }
});

it("finishes short navigation pages and keeps search rows without empty writer admissions", async () => {
  const mutate = coldMutations.runColdMutation;
  const sweptRows: number[] = [];
  using _ = vi.spyOn(coldMutations, "runColdMutation").mockImplementation(async (...args) => {
    const result = await mutate(...args);
    if (result.sweep) {
      sweptRows.push(result.sweep.rows);
      return { ...result, sweep: { ...result.sweep, elapsedMs: 1 } };
    }
    return result;
  });
  await expect(
    runSessionColdStorageMaintenance({ config: maintenanceConfig(fixture.options.path) }),
  ).resolves.toMatchObject({ archivedTranscripts: 1 });
  expect(sweptRows).toEqual([
    original.events.filter((row) => row.session_id === historicalId).length,
  ]);
  expect(fixture.snapshot().search).toEqual(original.search);
});

it("admits an interactive entry patch between cold sweep transactions", async () => {
  await replaceTranscriptEvents(
    fixture.scope,
    Array.from({ length: 600 }, (_, index) => ({
      type: "message",
      id: `sweep-${index}`,
      parentId: index ? `sweep-${index - 1}` : null,
      message: { role: "user", content: [{ type: "text", text: `message ${index}` }] },
    })),
  );
  await waitForSessionTranscriptIndexReconcile(fixture.options);
  fixture
    .database()
    .prepare(
      "UPDATE session_windows SET updated_at = 1, transcript_updated_at = 1 WHERE session_id = ?",
    )
    .run(historicalId);
  const remaining = () =>
    Number(
      fixture
        .database()
        .prepare("SELECT count(*) AS n FROM session_transcript_fts WHERE session_id = ?")
        .get(historicalId)!.n,
    );
  expect(remaining()).toBe(600);
  const originalWrite = sessionWrites.runExclusiveSqliteSessionWrite;
  let sweeps = 0;
  let patched = false;
  vi.spyOn(sessionWrites, "runExclusiveSqliteSessionWrite").mockImplementation(async (...args) => {
    if (args[2] === "session.cold.sweep" && sweeps > 0) {
      expect(patched).toBe(true);
    }
    const result = await originalWrite(...args);
    if (args[2] === "session.cold.sweep" && ++sweeps === 1) {
      expect(remaining()).toBe(600);
      await applySessionEntryOperation(fixture.scope, {
        kind: "fields",
        patch: { label: "interactive between sweeps" },
      });
      patched = true;
    }
    return result;
  });
  await expect(
    runSessionColdStorageMaintenance({ config: maintenanceConfig(fixture.options.path) }),
  ).resolves.toMatchObject({ archivedTranscripts: 1 });
  expect(patched).toBe(true);
  expect(sweeps).toBeGreaterThan(2);
  expect(remaining()).toBe(600);
});

it("reports statement timing for transcript search and cold archive snapshots", async () => {
  const snapshot = sqliteTransactions.runSqliteReadSnapshotSync;
  const logger = { warn: vi.fn() };
  using _ = vi
    .spyOn(sqliteTransactions, "runSqliteReadSnapshotSync")
    .mockImplementation((db, read, options) =>
      snapshot(db, read, { ...options, logger, slowTransactionHoldMs: 0 }),
    );

  const search = searchSessionTranscriptsReadOnlySync(
    { agentId: "main", query: "hello", sessionId: historicalId },
    fixture.options,
  );
  expect(search.hits.length).toBeGreaterThan(0);
  expect((await archive()).archivedTranscripts).toBe(1);
  for (const operation of ["session transcript search", "cold transcript snapshot"]) {
    expect(logger.warn).toHaveBeenCalledWith(
      "slow SQLite transaction hold",
      expect.objectContaining({
        operation,
        statementTiming: expect.objectContaining({
          slowest: expect.objectContaining({ id: expect.stringMatching(/^[a-f0-9]{16}$/) }),
        }),
      }),
    );
  }
});

it("matches active events from archived navigation when the legacy hot index is absent", async () => {
  const answer = {
    type: "message",
    id: "legacy-answer",
    message: {
      role: "assistant",
      stopReason: "stop",
      content: "Complete legacy answer",
      __openclaw: { runId: "legacy-run" },
    },
  };
  await replaceTranscriptEvents(fixture.scope, [
    { type: "session", id: historicalId, version: 3 },
    ...Array.from({ length: 8 }, (_, index) => ({
      type: "message",
      id: `legacy-tool-${index}`,
      parentId: null,
      timestamp: new Date(index + 2).toISOString(),
      message: { role: "toolResult", content: "legacy payload ".repeat(80) },
    })),
    answer,
  ]);
  await waitForSessionTranscriptIndexReconcile(fixture.options);
  fixture
    .database()
    .prepare("UPDATE session_windows SET updated_at=1, transcript_updated_at=1 WHERE session_id=?")
    .run(historicalId);
  await expect(archive(64 * 1024)).resolves.toMatchObject({ archivedTranscripts: 1 });

  const database = fixture.database();
  const coldArchive = readSessionColdTranscript(database, historicalId)!;
  expect(readSessionColdChunks(database, coldArchive).length).toBeGreaterThan(1);
  const records = [...iterateSessionColdRecords(database, fixture.scope.storePath, coldArchive)];
  expect(records.some((record) => record.kind === "active")).toBe(true);
  expect(records.some((record) => record.kind === "index")).toBe(true);
  database.prepare("DELETE FROM transcript_events WHERE session_id=?").run(historicalId);
  database
    .prepare("DELETE FROM session_transcript_index_state WHERE session_id=?")
    .run(historicalId);
  database
    .prepare("DELETE FROM session_transcript_active_events WHERE session_id=?")
    .run(historicalId);

  const matched = findSessionTranscriptEventInWorker(
    { db: database, path: fixture.scope.storePath },
    {
      target: {
        agentId: fixture.scope.agentId,
        sessionId: historicalId,
        sessionKey: fixture.scope.sessionKey,
      },
      match: { kind: "active-assistant", runId: "legacy-run" },
    },
  );
  expect(matched).toEqual({ event: answer });
  expect(readSessionColdTranscript(database, historicalId)).toEqual(coldArchive);
  const hotEventCount = database
    .prepare("SELECT COUNT(*) AS count FROM transcript_events WHERE session_id=?")
    .get(historicalId) as { count: number };
  expect(hotEventCount.count).toBe(0);
});
