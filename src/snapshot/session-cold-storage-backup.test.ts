import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { backupRestoreCommand } from "../commands/backup-restore.js";
import { backupCreateCommand } from "../commands/backup.js";
import { createTestRuntime } from "../commands/test-runtime-config-helpers.js";
import { resolveSessionArtifactDirectory } from "../config/sessions/paths.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.js";
import { resolveSessionColdArchivePath } from "../config/sessions/session-cold-storage-codec.js";
import {
  restoreSessionColdTranscript,
  runSessionColdStorageMaintenance,
} from "../config/sessions/session-cold-storage.js";
import {
  createSessionColdStorageFixture,
  currentId,
  historicalId as sessionId,
  maintenanceConfig,
  setColdArchiveTime,
  setTranscriptActivity,
} from "../config/sessions/session-cold-storage.test-support.js";
import { buildBackupArchivePath } from "../infra/backup-archive-path-policy.js";
import * as snapshots from "../infra/sqlite-snapshot.js";
import { deleteSessionEntry } from "../plugin-sdk/session-store-runtime.js";
import { withEnvAsync } from "../test-utils/env.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { appendLogBatch, trajectoryLogPath } from "../trajectory/runtime-log.js";
import * as retention from "../trajectory/runtime-retention.js";
import { loadSqliteTrajectoryRuntimeEventRowsSync } from "../trajectory/runtime-store.sqlite.js";
import {
  appendSqliteTrajectoryRuntimeEvents,
  createTrajectoryEvent,
} from "../trajectory/runtime-store.test-support.js";
import { createTrajectoryRuntimeRecorder } from "../trajectory/runtime.js";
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

async function createColdFixture(custom = false) {
  const state = await createOpenClawTestState({ layout: "state-only", scenario: "minimal" });
  states.push(state);
  const { root, stateDir } = state;
  const sourcePath = custom
    ? path.join(stateDir, "sessions", "shared.sqlite")
    : path.join(state.agentDir(), "openclaw-agent.sqlite");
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

const backupKinds = [
  "full archive capture",
  "SQLite snapshot",
  "Git backup",
  "SDK repair backup",
] as const;
type BackupKind = (typeof backupKinds)[number];

async function captureFullState({ root, sourcePath }: { root: string; sourcePath: string }) {
  const runtime = createTestRuntime();
  const archive = await backupCreateCommand(runtime, {
    output: path.join(root, "backup.tar.gz"),
    includeWorkspace: false,
  });
  const restored = await backupRestoreCommand(runtime, {
    archive: archive.archivePath,
    target: path.join(root, "restored-archive"),
  });
  return path.join(restored.targetPath, buildBackupArchivePath(archive.archiveRoot, sourcePath));
}

async function captureFixture(
  kind: BackupKind,
  fixture: Awaited<ReturnType<typeof createColdFixture>>,
): Promise<string> {
  const { root, stateDir, sourcePath } = fixture;
  const targetPath = path.join(root, "restored.sqlite");
  if (kind === "full archive capture") {
    return captureFullState(fixture);
  } else if (kind === "SDK repair backup") {
    const backupDir = path.join(root, "repair");
    expect(
      await deleteSessionEntry({
        agentId: "main",
        sessionKey,
        storePath: path.join(stateDir, "agents", "main", "sessions", "sessions.json"),
        backupDir,
        archiveTranscript: true,
      }),
    ).toBe(true);
    return path.join(backupDir, path.basename(sourcePath));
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
    const restore = () =>
      restoreGitBackupDirectory({
        sourcePath: path.join(repositoryPath, "agents", "main"),
        targetPath,
        expectedIdentity: identity,
      });
    const logs = targetPath + ".trajectories";
    await fs.cp(sourcePath + ".trajectories", logs, { recursive: true });
    await expect(restore()).rejects.toThrow("restore path already exists");
    await fs.rename(logs, logs + ".previous");
    await restore();
  }
  return targetPath;
}

it.each(backupKinds)("%s restores exact events without the source archive", async (kind) => {
  const fixture = await createColdFixture(kind === "full archive capture");
  const target = { ...fixture.scope, sessionId: currentId };
  const text = "logged context ".repeat(500);
  const legacy = createTrajectoryEvent({
    sessionId: currentId,
    runId: "legacy-run",
    type: "session.ended",
    payloadSize: 4096,
    ts: new Date().toISOString(),
  });
  appendSqliteTrajectoryRuntimeEvents(target, [legacy]);
  const rows = () =>
    fixture.database().prepare("SELECT count(*) AS n FROM trajectory_runtime_events").get()?.n;
  expect(rows()).toBe(1);
  const sweep = vi.spyOn(retention, "scheduleSqliteTrajectoryRuntimeRetention");
  try {
    const recorder = await createTrajectoryRuntimeRecorder({
      ...target,
      sessionTarget: target,
      runId: "snapshot-run",
    });
    if (!recorder) {
      throw new Error("Missing trajectory recorder");
    }
    recorder.recordEvent("context.compiled", { text });
    recorder.recordEvent("session.ended");
    await recorder.flush();
    await sweep.mock.results.at(-1)?.value;
  } finally {
    sweep.mockRestore();
  }
  expect(rows()).toBe(0);
  if (kind === "SQLite snapshot") {
    const file = trajectoryLogPath(fixture.sourcePath, currentId);
    const create = snapshots.createVerifiedSqliteSnapshot;
    const size = (await fs.stat(file)).size;
    for (const action of ["delete", "append"]) {
      using capture = vi
        .spyOn(snapshots, "createVerifiedSqliteSnapshot")
        .mockImplementationOnce((params) =>
          create({
            ...params,
            transform: async (copy) => {
              if (action === "delete") {
                await fs.rename(file, file + ".removed");
              } else {
                const payload = JSON.stringify(legacy);
                await appendLogBatch(
                  file,
                  [
                    {
                      seq: 3,
                      at: 1,
                      observed: 1,
                      bytes: Buffer.byteLength(payload) + 1,
                      runId: "later",
                      payload,
                    },
                  ],
                  () => {},
                );
              }
              try {
                await params.transform?.(copy);
              } finally {
                if (action === "delete") {
                  await fs.rename(file + ".removed", file);
                } else {
                  await fs.truncate(file, size);
                }
              }
            },
          }),
        );
      await expect(captureFixture(kind, fixture)).rejects.toThrow(
        "Trajectory files changed during backup",
      );
      expect(capture).toHaveBeenCalledOnce();
    }
  }
  const restoredPath = await captureFixture(kind, fixture);
  expect(
    loadSqliteTrajectoryRuntimeEventRowsSync({ ...target, storePath: restoredPath }),
  ).toMatchObject([
    { seq: 0, event: legacy },
    { seq: 1, event: { type: "context.compiled", data: { text } } },
    { seq: 2, event: { type: "session.ended" } },
  ]);
  expect(rows()).toBe(0);
  if (kind === "SDK repair backup") {
    return;
  }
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

it("restores detached session artifacts only with a full-state backup", async () => {
  const fixture = await createColdFixture();
  const { sourcePath } = fixture;
  const config = maintenanceConfig(sourcePath);
  setTranscriptActivity(fixture.options, currentId);
  await runSessionColdStorageMaintenance({ config });
  const source = fixture.database();
  const archives = source
    .prepare(
      "SELECT session_id, storage, archive_name, archive_sha256 FROM session_transcript_cold_archives",
    )
    .all();
  expect(archives).toHaveLength(2);
  expect(archives).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ session_id: sessionId, storage: "file" }),
      expect.objectContaining({ session_id: currentId, storage: "file" }),
    ]),
  );
  const chunks = await Promise.all(
    archives.map(async ({ archive_name }) => {
      if (typeof archive_name !== "string") {
        throw new Error("Expected a file-backed cold archive");
      }
      return {
        name: archive_name,
        bytes: await fs.readFile(resolveSessionColdArchivePath(sourcePath, archive_name)),
      };
    }),
  );

  setColdArchiveTime(fixture.options, 1);
  replaceSessionEntrySync(fixture.scope, { sessionId: currentId, updatedAt: 1, archivedAt: 1 });
  await runSessionColdStorageMaintenance({
    config: {
      ...config,
      session: {
        ...config.session,
        maintenance: {
          ...config.session.maintenance,
          coldStorage: { ...config.session.maintenance.coldStorage, detachArchivedAfterDays: 1 },
        },
      },
    },
  });

  const expectDetachedFromSql = (database: DatabaseSync) => {
    for (const table of [
      "session_nodes",
      "session_windows",
      "transcript_events",
      "session_transcript_archives",
      "session_transcript_cold_archives",
      "session_transcript_cold_archive_chunks",
    ]) {
      expect(database.prepare(`SELECT * FROM ${table}`).all(), table).toEqual([]);
    }
  };
  expectDetachedFromSql(source);
  const manifestName = `detached-${createHash("sha256").update(currentId).digest("hex")}.json`;
  const manifest = await fs.readFile(path.join(path.dirname(fixture.archivePath), manifestName));
  expect(JSON.parse(manifest.toString("utf8"))).toMatchObject({
    version: 1,
    agentId: "main",
    sessionKey,
    sessionId: currentId,
    windows: expect.arrayContaining(
      archives.map((archive) =>
        expect.objectContaining({
          sessionId: archive.session_id,
          chunks: [expect.objectContaining({ sha256: archive.archive_sha256 })],
        }),
      ),
    ),
  });

  const restoredPath = await captureFullState(fixture);
  const restoredColdDir = path.join(resolveSessionArtifactDirectory(restoredPath), "cold");
  expect(await fs.readFile(path.join(restoredColdDir, manifestName))).toEqual(manifest);
  for (const { name, bytes } of chunks) {
    expect(await fs.readFile(path.join(restoredColdDir, name))).toEqual(bytes);
  }
  using restored = new DatabaseSync(restoredPath, { readOnly: true });
  expectDetachedFromSql(restored);

  const snapshotPath = await captureFixture("SQLite snapshot", fixture);
  using snapshot = new DatabaseSync(snapshotPath, { readOnly: true });
  expectDetachedFromSql(snapshot);
  const snapshotColdDir = path.join(resolveSessionArtifactDirectory(snapshotPath), "cold");
  await expect(fs.access(snapshotColdDir)).rejects.toMatchObject({ code: "ENOENT" });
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
