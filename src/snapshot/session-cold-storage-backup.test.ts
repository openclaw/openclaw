import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { backupRestoreCommand } from "../commands/backup-restore.js";
import { backupCreateCommand } from "../commands/backup.js";
import { createTestRuntime } from "../commands/test-runtime-config-helpers.js";
import { embedSessionColdArchivesInSnapshotInWorker } from "../config/sessions/session-cold-storage-backup.worker.js";
import { resolveSessionColdArchivePath } from "../config/sessions/session-cold-storage-codec.js";
import {
  restoreSessionColdTranscript,
  runSessionColdStorageMaintenance,
} from "../config/sessions/session-cold-storage.js";
import {
  createSessionColdStorageFixture,
  historicalId as sessionId,
  maintenanceConfig,
} from "../config/sessions/session-cold-storage.test-support.js";
import { buildBackupArchivePath } from "../infra/backup-archive-path-policy.js";
import { withEnvAsync } from "../test-utils/env.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { restoreGitBackupDirectory } from "./git-backup-codec.js";
import { createGitBackup } from "./git-backup.js";
import { createLocalSqliteSnapshotProvider } from "./local-repository.js";

const states: OpenClawTestState[] = [];
const sessionKey = "agent:main:backup-cold-history";
const identity = { role: "agent", agentId: "main" } as const;

afterEach(async () => {
  for (const state of states.splice(0)) {
    await state.cleanup();
  }
});

async function createColdFixture() {
  const state = await createOpenClawTestState({ layout: "state-only", scenario: "minimal" });
  states.push(state);
  const { root, stateDir } = state;
  const sourcePath = path.join(state.agentDir(), "openclaw-agent.sqlite");
  const transcript = await createSessionColdStorageFixture(sourcePath, sessionKey);
  const database = transcript.database();
  expect(
    database
      .prepare("SELECT COUNT(*) AS count FROM transcript_events WHERE event_zstd IS NOT NULL")
      .get(),
  ).toEqual({ count: 1 });
  expect(await runSessionColdStorageMaintenance({ config: maintenanceConfig(sourcePath) })).toEqual(
    { archivedTranscripts: 1, externalizedTranscripts: 0 },
  );
  const archive = database
    .prepare("SELECT archive_name FROM session_transcript_cold_archives WHERE session_id = ?")
    .get(sessionId);
  if (typeof archive?.archive_name !== "string") {
    throw new Error("The archived transcript has no recorded file");
  }
  const archivePath = resolveSessionColdArchivePath(sourcePath, archive.archive_name);
  return { root, stateDir, sourcePath, ...transcript, archivePath };
}

type BackupKind = "full archive capture" | "SQLite snapshot" | "Git backup";
const backupKinds: BackupKind[] = ["full archive capture", "SQLite snapshot", "Git backup"];

async function captureFixture(
  kind: BackupKind,
  fixture: Awaited<ReturnType<typeof createColdFixture>>,
): Promise<string> {
  const { root, stateDir, sourcePath } = fixture;
  const targetPath = path.join(root, "restored.sqlite");
  if (kind === "full archive capture") {
    const runtime = createTestRuntime();
    const archive = await backupCreateCommand(runtime, {
      output: path.join(root, "backup.tar.gz"),
      includeWorkspace: false,
    });
    const restored = await backupRestoreCommand(runtime, {
      archive: archive.archivePath,
      target: path.join(root, "restored-archive"),
    });
    // Isolate the database so extracted cold files cannot hide missing embedded bytes.
    await fs.copyFile(
      path.join(restored.targetPath, buildBackupArchivePath(archive.archiveRoot, sourcePath)),
      targetPath,
    );
  } else if (kind === "SQLite snapshot") {
    const provider = createLocalSqliteSnapshotProvider({
      repositoryPath: path.join(root, "snapshots"),
    });
    const snapshot = await provider.create({
      path: sourcePath,
      identity,
    });
    await provider.restoreFresh(snapshot.ref, targetPath);
  } else {
    const repositoryPath = path.join(root, "git-backups");
    await withEnvAsync(
      {
        GIT_AUTHOR_NAME: "OpenClaw Backup Test",
        GIT_AUTHOR_EMAIL: "backup@example.invalid",
        GIT_COMMITTER_NAME: "OpenClaw Backup Test",
        GIT_COMMITTER_EMAIL: "backup@example.invalid",
      },
      () =>
        createGitBackup({ repositoryPath, stateDir, databases: [{ path: sourcePath, identity }] }),
    );
    await restoreGitBackupDirectory({
      sourcePath: path.join(repositoryPath, "agents", "main"),
      targetPath,
      expectedIdentity: identity,
    });
  }
  return targetPath;
}

it.each(backupKinds)("%s restores exact events without the source archive", async (kind) => {
  const fixture = await createColdFixture();
  const restoredPath = await captureFixture(kind, fixture);
  const source = fixture.database();
  expect(
    source.prepare("SELECT storage, archive_blob FROM session_transcript_cold_archives").get(),
  ).toEqual({
    storage: "file",
    archive_blob: null,
  });
  await fs.unlink(fixture.archivePath);
  await restoreSessionColdTranscript({ ...fixture.scope, storePath: restoredPath });
  using restored = new DatabaseSync(restoredPath, { readOnly: true });
  expect(fixture.snapshot(restored).events).toEqual(fixture.original.events);
  expect(
    restored
      .prepare(
        "SELECT message_id FROM session_transcript_fts WHERE session_transcript_fts MATCH 'Preserved'",
      )
      .all(),
  ).toEqual([{ message_id: "history-assistant" }]);
  expect(restored.prepare("PRAGMA quick_check").get()).toEqual({ quick_check: "ok" });
  expect(restored.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
});

it.each(["full archive capture", "SQLite snapshot"] as const)(
  "%s refuses a corrupt authoritative archive",
  async (kind) => {
    const fixture = await createColdFixture();
    await fs.writeFile(fixture.archivePath, "corrupt archive");
    await expect(captureFixture(kind, fixture)).rejects.toThrow(/failed verification/);
    await expect(fs.access(path.join(fixture.root, "restored.sqlite"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  },
);

async function createBatchEmbeddingFixture(count: number) {
  const root = await fs.mkdtemp(path.join(process.env.TEMP ?? "/tmp", "openclaw-cold-batch-"));
  const storePath = path.join(root, "openclaw-agent.sqlite");
  const database = new DatabaseSync(storePath);
  database.exec(`
    CREATE TABLE session_transcript_cold_archives (
      session_id TEXT PRIMARY KEY,
      storage TEXT NOT NULL,
      archive_name TEXT NOT NULL,
      archive_sha256 TEXT NOT NULL,
      archive_bytes INTEGER NOT NULL,
      archive_blob BLOB
    ) STRICT;
  `);
  const insert = database.prepare(`
    INSERT INTO session_transcript_cold_archives (
      session_id, storage, archive_name, archive_sha256, archive_bytes, archive_blob
    ) VALUES (?, 'file', ?, ?, ?, NULL)
  `);
  for (let i = 0; i < count; i += 1) {
    const payload = Buffer.from(`cold-archive-payload-${i}`);
    const sha256 = createHash("sha256").update(payload).digest("hex");
    const archiveName = `${sha256}.jsonl.zst`;
    const archivePath = resolveSessionColdArchivePath(storePath, archiveName);
    await fs.mkdir(path.dirname(archivePath), { recursive: true });
    await fs.writeFile(archivePath, payload);
    insert.run(`session-${String(i).padStart(4, "0")}`, archiveName, sha256, payload.byteLength);
  }
  return {
    root,
    storePath,
    database,
    cleanup: async () => {
      database.close();
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}

it("batches file-backed cold archive writes into a single transaction and rolls back on SQL failure", async () => {
  const batchFixture = await createBatchEmbeddingFixture(5);
  try {
    const execSpy = vi.spyOn(batchFixture.database, "exec");
    await embedSessionColdArchivesInSnapshotInWorker({
      database: batchFixture.database,
      sourceStorePath: batchFixture.storePath,
    });
    const txCommits = execSpy.mock.calls.filter(([sql]) => sql === "COMMIT");
    expect(txCommits).toHaveLength(1);
    const rows = batchFixture.database
      .prepare("SELECT session_id, storage, archive_blob FROM session_transcript_cold_archives")
      .all() as Array<{ session_id: string; storage: string; archive_blob: Uint8Array | null }>;
    expect(rows).toHaveLength(5);
    expect(rows.every((row) => row.storage === "sqlite" && row.archive_blob !== null)).toBe(true);
  } finally {
    await batchFixture.cleanup();
  }

  const rollbackFixture = await createBatchEmbeddingFixture(3);
  try {
    rollbackFixture.database.exec(`
      CREATE TRIGGER abort_second_archive BEFORE UPDATE ON session_transcript_cold_archives
      WHEN NEW.session_id = 'session-0001'
      BEGIN
        SELECT RAISE(ABORT, 'simulated write failure');
      END;
    `);
    await expect(
      embedSessionColdArchivesInSnapshotInWorker({
        database: rollbackFixture.database,
        sourceStorePath: rollbackFixture.storePath,
      }),
    ).rejects.toThrow(/simulated write failure/);
    const rows = rollbackFixture.database
      .prepare("SELECT storage FROM session_transcript_cold_archives ORDER BY session_id")
      .all() as Array<{ storage: string }>;
    expect(rows.map((row) => row.storage)).toEqual(["file", "file", "file"]);
  } finally {
    await rollbackFixture.cleanup();
  }
});
