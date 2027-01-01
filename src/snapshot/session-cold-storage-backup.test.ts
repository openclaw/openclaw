import { createHash } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { backupRestoreCommand } from "../commands/backup-restore.js";
import { backupCreateCommand } from "../commands/backup.js";
import { createTestRuntime } from "../commands/test-runtime-config-helpers.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { resolveSessionArtifactDirectory } from "../config/sessions/paths.js";
import {
  appendTranscriptMessage,
  createSessionEntryWithTranscript,
  forkSessionAtMessage,
  loadSessionEntry,
  loadTranscriptEvents,
  loadTranscriptEventsSync,
  replaceSessionEntrySync,
} from "../config/sessions/session-accessor.js";
import { prepareSessionForkTranscript } from "../config/sessions/session-accessor.sqlite-parent-session.js";
import { prepareSessionArchiveSnapshot } from "../config/sessions/session-cold-storage-backup.js";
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
import { waitForSessionTranscriptIndexReconcile } from "../config/sessions/session-transcript-reconcile.js";
import { messageEvent } from "../config/sessions/transcript-message.test-support.js";
import { buildBackupArchivePath } from "../infra/backup-archive-path-policy.js";
import * as snapshots from "../infra/sqlite-snapshot.js";
import { deleteSessionEntry } from "../plugin-sdk/session-store-runtime.js";
import { closeOpenClawAgentDatabaseByPathAsync } from "../state/openclaw-agent-db.js";
import { withEnvAsync } from "../test-utils/env.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { readTrajectoryLog, trajectoryLogPath } from "../trajectory/runtime-log.js";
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
  clearRuntimeConfigSnapshot();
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

it.each(["append", "create", "publish", "roll", "delete"] as const)(
  "restores the captured trajectory generation after a %s during SQLite copy",
  async (action) => {
    const fixture = await createColdFixture();
    fixture
      .database()
      .exec(
        "CREATE TABLE backup_padding(data BLOB); INSERT INTO backup_padding VALUES (zeroblob(2097152));",
      );
    const target = { ...fixture.scope, sessionId: currentId };
    const legacy = createTrajectoryEvent({
      sessionId: currentId,
      runId: "legacy",
      type: "session.ended",
    });
    appendSqliteTrajectoryRuntimeEvents(target, [legacy]);
    const sweep = vi.spyOn(retention, "scheduleSqliteTrajectoryRuntimeRetention");
    try {
      const recorder = await createTrajectoryRuntimeRecorder({
        ...target,
        sessionTarget: target,
        runId: "captured",
      });
      if (!recorder) {
        throw new Error("Missing trajectory recorder");
      }
      recorder.recordEvent("session.ended");
      await recorder.flush();
      await sweep.mock.results.at(-1)?.value;
    } finally {
      sweep.mockRestore();
    }
    const file = trajectoryLogPath(fixture.sourcePath, currentId);
    const log = await readTrajectoryLog(file);
    if (!log) {
      throw new Error("Missing trajectory log");
    }
    const payload = JSON.stringify(
      createTrajectoryEvent({ sessionId: currentId, runId: "later", type: "session.ended" }),
    );
    const later = {
      seq: (log.records.at(-1)?.seq ?? -1) + 1,
      at: 1,
      observed: 1,
      bytes: Buffer.byteLength(payload) + 1,
      runId: "later",
      payload,
    };
    const encode = (records: typeof log.records) => {
      const blocks: Buffer[] = [
        Buffer.from(
          JSON.stringify({ sessionId: log.sessionId, importedDigest: log.importedDigest }),
        ),
      ];
      for (const record of records) {
        const { payload: recordPayload, ...meta } = record;
        blocks.push(Buffer.from(`\x1e${JSON.stringify(meta)}\t`));
        blocks.push(
          typeof recordPayload === "string"
            ? Buffer.from(recordPayload, meta.compressed ? "latin1" : "utf8")
            : recordPayload,
        );
      }
      blocks.push(Buffer.from("\n"));
      return Buffer.concat(blocks);
    };
    const create = snapshots.createVerifiedSqliteSnapshot;
    let mutated = false;
    using capture = vi
      .spyOn(snapshots, "createVerifiedSqliteSnapshot")
      .mockImplementationOnce((params) =>
        create({
          ...params,
          onProgress: (progress) => {
            params.onProgress?.(progress);
            if (mutated || progress.remainingPages === 0) {
              return;
            }
            mutated = true;
            if (action === "append") {
              const { payload: appendPayload, ...meta } = later;
              fsSync.appendFileSync(file, `${JSON.stringify(meta)}\t${appendPayload}\n`);
            } else if (action === "create") {
              fsSync.writeFileSync(
                trajectoryLogPath(fixture.sourcePath, "later-session"),
                `${JSON.stringify({ sessionId: "later-session" })}\n`,
              );
            } else if (action === "publish") {
              fsSync.writeFileSync(file + ".tmp", encode([...log.records, later]));
              fsSync.renameSync(file + ".tmp", file);
            } else if (action === "roll") {
              fsSync.writeFileSync(file + ".tmp", encode(log.records.slice(1)));
              fsSync.renameSync(file + ".tmp", file);
            } else {
              fsSync.unlinkSync(file);
            }
          },
          transform: async (copy) => {
            expect(mutated).toBe(true);
            await params.transform?.(copy);
          },
        }),
      );
    const restoredPath = await captureFixture("SQLite snapshot", fixture);
    expect(
      loadSqliteTrajectoryRuntimeEventRowsSync({ ...target, storePath: restoredPath }).map(
        (row) => row.seq,
      ),
    ).toEqual(log.records.map((row) => row.seq));
    expect(capture).toHaveBeenCalledOnce();
    expect(mutated).toBe(true);
  },
);

it("recaptures a log removed during initial staging through the SQLite snapshot entry", async () => {
  const fixture = await createColdFixture();
  const file = trajectoryLogPath(fixture.sourcePath, currentId);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, "log removed before its first copy");
  const copyFile = fs.copyFile;
  let removed = false;
  const copy = vi.spyOn(fs, "copyFile").mockImplementation(async (source, target, mode) => {
    if (source === file && !removed) {
      removed = true;
      fsSync.unlinkSync(file);
    }
    return copyFile(source, target, mode);
  });
  try {
    const restoredPath = await captureFixture("SQLite snapshot", fixture);
    expect(removed).toBe(true);
    using restored = new DatabaseSync(restoredPath, { readOnly: true });
    expect(restored.prepare("PRAGMA quick_check").get()).toEqual({ quick_check: "ok" });
  } finally {
    copy.mockRestore();
  }
});

it("retries a trajectory change between staging and the SQLite read cut", async () => {
  const fixture = await createColdFixture();
  const file = trajectoryLogPath(fixture.sourcePath, currentId);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, "header\n");
  const prepared = await prepareSessionArchiveSnapshot(fixture.sourcePath, fixture.root);
  const database = fixture.database();
  let cuts = 0;
  try {
    await expect(
      prepared.captureSource(
        () => {
          database.exec("BEGIN;");
          database.prepare("PRAGMA schema_version;").get();
          cuts++;
          fsSync.appendFileSync(file, "later\n");
        },
        () => database.exec("ROLLBACK;"),
      ),
    ).rejects.toThrow("Trajectory files changed during backup capture");
    expect(cuts).toBe(3);
    expect(database.isTransaction).toBe(false);
  } finally {
    await prepared.cleanup();
  }
});

it.each(["create", "delete", "replace", "truncate", "temporary file churn"] as const)(
  "recaptures the trajectory generation when a %s lands before the SQLite read cut",
  async (action) => {
    const fixture = await createColdFixture();
    const file = trajectoryLogPath(fixture.sourcePath, currentId);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, "header\nold\n");
    if (action === "temporary file churn") {
      await fs.utimes(path.dirname(file), 1, 1);
    }
    const prepared = await prepareSessionArchiveSnapshot(fixture.sourcePath, fixture.root);
    const database = fixture.database();
    let cuts = 0;
    try {
      await prepared.captureSource(
        () => {
          if (cuts === 0) {
            if (action === "create") {
              fsSync.writeFileSync(trajectoryLogPath(fixture.sourcePath, "new-session"), "new\n");
            } else if (action === "delete") {
              fsSync.unlinkSync(file);
            } else if (action === "replace") {
              fsSync.writeFileSync(file + ".tmp", "header\nnew\n");
              fsSync.renameSync(file + ".tmp", file);
            } else if (action === "truncate") {
              fsSync.truncateSync(file, 7);
            } else {
              fsSync.writeFileSync(file + ".tmp", "temporary\n");
              fsSync.unlinkSync(file + ".tmp");
            }
          }
          database.exec("BEGIN;");
          database.prepare("PRAGMA schema_version;").get();
          cuts++;
        },
        () => database.exec("ROLLBACK;"),
      );
      expect(cuts).toBe(2);
      expect(database.isTransaction).toBe(true);
      database.exec("ROLLBACK;");
    } finally {
      await prepared.cleanup();
    }
  },
);

it("rejects a trajectory write during artifact-preserving SQLite acquisition", async () => {
  const fixture = await createColdFixture();
  const file = trajectoryLogPath(fixture.sourcePath, currentId);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify({ sessionId: currentId })}\n`);
  const capture = await prepareSessionArchiveSnapshot(fixture.sourcePath, fixture.root);
  let mutated = false;
  try {
    await expect(
      snapshots.createVerifiedSqliteSnapshot({
        sourcePath: fixture.sourcePath,
        targetPath: path.join(fixture.root, "preserved.sqlite"),
        preserveRowIds: true,
        sourceAcquisition: {
          mode: "isolated-process",
          stagingRoot: fixture.root,
          preserveSourceArtifacts: true,
        },
        captureSource: capture,
        onStage: (stage, phase) => {
          if (stage === "source-acquisition" && phase === "start") {
            queueMicrotask(() => {
              fsSync.appendFileSync(file, "later\n");
              mutated = true;
            });
          }
        },
        transform: capture.embed,
      }),
    ).rejects.toThrow("Trajectory files changed during backup capture");
    expect(mutated).toBe(true);
  } finally {
    await capture.cleanup();
  }
});

it("preserves a divergent fork when its parent goes cold and full state is restored", async () => {
  const state = await createOpenClawTestState({ layout: "state-only", scenario: "minimal" });
  states.push(state);
  const sourcePath = path.join(state.agentDir(), "openclaw-agent.sqlite");
  const parent = { agentId: "main", storePath: sourcePath, sessionKey, sessionId: currentId };
  const shared = [
    messageEvent("question", null, { role: "user", content: "Shared question" }),
    messageEvent("answer", "question", { role: "assistant", content: "Shared answer" }),
  ];
  const cut = messageEvent("cut", "answer", { role: "user", content: "Parent only" });
  await createSessionEntryWithTranscript(parent, () => ({
    ok: true,
    entry: { sessionId: currentId, updatedAt: Date.now() },
    transcriptEvents: [{ type: "session", version: 3, id: currentId }, ...shared, cut],
  }));
  const targetKey = `${sessionKey}:fork`;
  await expect(
    forkSessionAtMessage({ ...parent, entryId: cut.id, targetKey }),
  ).resolves.toMatchObject({
    status: "created",
    editorText: "Parent only",
  });
  const child = { agentId: "main", sessionKey: targetKey, storePath: sourcePath };
  const childId = loadSessionEntry(child)?.sessionId;
  if (!childId) {
    throw new Error("Missing fork entry");
  }
  const childTurn = messageEvent("child", "answer", { role: "user", content: "Child only" });
  await appendTranscriptMessage(
    { ...child, sessionId: childId },
    {
      eventId: childTurn.id,
      parentId: childTurn.parentId,
      message: childTurn.message,
    },
  );
  const parentTurn = messageEvent("later", "cut", {
    role: "assistant",
    content: "Later parent answer",
  });
  await appendTranscriptMessage(parent, {
    eventId: parentTurn.id,
    parentId: parentTurn.parentId,
    message: parentTurn.message,
  });
  const options = { agentId: "main", path: sourcePath };
  await waitForSessionTranscriptIndexReconcile(options);
  replaceSessionEntrySync(parent, {
    ...loadSessionEntry(parent),
    sessionId: currentId,
    updatedAt: 1,
  });
  setTranscriptActivity(options, currentId);
  await expect(
    runSessionColdStorageMaintenance({ config: maintenanceConfig(sourcePath) }),
  ).resolves.toMatchObject({ archivedTranscripts: 1 });
  expect(() => loadTranscriptEventsSync(parent)).toThrow(/cold storage/);
  const expectFork = async (storePath: string) => {
    const scope = { ...child, storePath };
    expect(loadSessionEntry(scope)?.sessionId).toBe(childId);
    await expect(loadTranscriptEvents({ ...scope, sessionId: childId })).resolves.toMatchObject([
      { type: "session", id: childId },
      ...shared,
      childTurn,
    ]);
  };
  await expectFork(sourcePath);
  const restoredPath = await captureFullState({ root: state.root, sourcePath });
  await closeOpenClawAgentDatabaseByPathAsync(sourcePath, "main");
  await fs.rename(state.agentDir(), path.join(state.root, "original-agent"));
  await expectFork(restoredPath);
  await expect(loadTranscriptEvents({ ...parent, storePath: restoredPath })).resolves.toMatchObject(
    [{ type: "session", id: currentId }, ...shared, cut, parentTurn],
  );
});

it.each(["full archive capture", "SQLite snapshot"] as const)(
  "%s restores a cold V2 parent and its shared hot fork without the source",
  async (kind) => {
    const state = await createOpenClawTestState({ layout: "state-only", scenario: "minimal" });
    states.push(state);
    const sourcePath = path.join(state.agentDir(), "openclaw-agent.sqlite");
    const parent = { agentId: "main", storePath: sourcePath, sessionKey, sessionId: currentId };
    const child = {
      ...parent,
      sessionKey: `${sessionKey}:v2-fork`,
      sessionId: "v2-backup-child",
    };
    const shared = [
      messageEvent("question", null, { role: "user", content: "Shared V2 question" }),
      messageEvent("answer", "question", { role: "assistant", content: "Shared V2 answer" }),
    ];
    const parentTail = messageEvent("private-tail", "answer", {
      role: "user",
      content: "Parent only before backup",
    });
    const childTail = messageEvent("private-tail", "answer", {
      role: "user",
      content: "Child only before backup",
    });
    const parentEvents = [
      { type: "session", version: 3, id: parent.sessionId },
      ...shared,
      parentTail,
    ];
    setRuntimeConfigSnapshot({ session: { transcriptStorage: "v2" } });
    await expect(
      createSessionEntryWithTranscript(parent, () => ({
        ok: true,
        entry: { sessionId: parent.sessionId, updatedAt: Date.now() },
        transcriptEvents: parentEvents,
      })),
    ).resolves.toMatchObject({ ok: true });
    const prepared = await prepareSessionForkTranscript({
      agentId: "main",
      parentEntry: { sessionId: parent.sessionId, updatedAt: Date.now() },
      parentSessionKey: parent.sessionKey,
      sessionKey: child.sessionKey,
      storePath: sourcePath,
      targetSessionId: child.sessionId,
      forkFrom: "last-completed",
    });
    expect.assert(prepared.status === "prepared" && prepared.sharedFork);
    const { events: transcriptEvents, sharedFork } = prepared;
    await expect(
      createSessionEntryWithTranscript(child, () => ({
        ok: true,
        entry: { sessionId: child.sessionId, updatedAt: Date.now() },
        transcriptEvents,
        sharedFork,
      })),
    ).resolves.toMatchObject({ ok: true });
    await appendTranscriptMessage(child, {
      eventId: childTail.id,
      parentId: childTail.parentId,
      message: childTail.message,
    });
    const childEvents = await loadTranscriptEvents(child);
    expect(childEvents.slice(1, 3)).toEqual(shared);
    const options = { agentId: "main", path: sourcePath };
    await waitForSessionTranscriptIndexReconcile(options);
    await closeOpenClawAgentDatabaseByPathAsync(sourcePath, "main");
    {
      using source = new DatabaseSync(sourcePath, { readOnly: true });
      expect(
        source.prepare("SELECT session_id FROM transcript_v2_heads ORDER BY session_id").all(),
      ).toEqual([{ session_id: parent.sessionId }, { session_id: child.sessionId }]);
      expect(
        source
          .prepare(
            "SELECT session_id, owner_id, first_seq, end_seq FROM transcript_v2_ranges ORDER BY session_id",
          )
          .all(),
      ).toEqual([
        { session_id: child.sessionId, owner_id: parent.sessionId, first_seq: 1, end_seq: 3 },
      ]);
    }
    replaceSessionEntrySync(parent, {
      ...loadSessionEntry(parent),
      sessionId: parent.sessionId,
      updatedAt: 1,
    });
    setTranscriptActivity(options, parent.sessionId);
    await expect(
      runSessionColdStorageMaintenance({ config: maintenanceConfig(sourcePath) }),
    ).resolves.toEqual({ archivedTranscripts: 1, externalizedTranscripts: 0 });
    expect(() => loadTranscriptEventsSync(parent)).toThrow(/cold storage/);
    expect(loadTranscriptEventsSync(child)).toEqual(childEvents);

    let restore: () => Promise<string>;
    if (kind === "full archive capture") {
      const runtime = createTestRuntime();
      const archive = await backupCreateCommand(runtime, {
        output: path.join(state.root, "v2-backup.tar.gz"),
        includeWorkspace: false,
      });
      restore = async () => {
        const restored = await backupRestoreCommand(runtime, {
          archive: archive.archivePath,
          target: path.join(state.root, "restored-v2-archive"),
        });
        return path.join(
          restored.targetPath,
          buildBackupArchivePath(archive.archiveRoot, sourcePath),
        );
      };
    } else {
      const provider = createLocalSqliteSnapshotProvider({
        repositoryPath: path.join(state.root, "v2-snapshots"),
      });
      const snapshot = await provider.create({ path: sourcePath, identity });
      restore = async () => {
        const targetPath = path.join(state.root, "restored-v2.sqlite");
        await provider.restoreFresh(snapshot.ref, targetPath);
        return targetPath;
      };
    }
    await closeOpenClawAgentDatabaseByPathAsync(sourcePath, "main");
    await fs.rename(state.agentDir(), path.join(state.root, "original-v2-agent"));
    await expect(fs.access(sourcePath)).rejects.toMatchObject({ code: "ENOENT" });
    const restoredPath = await restore();
    const restoredParent = { ...parent, storePath: restoredPath };
    const restoredChild = { ...child, storePath: restoredPath };
    expect(loadSessionEntry(restoredParent)?.sessionId).toBe(parent.sessionId);
    expect(loadSessionEntry(restoredChild)?.sessionId).toBe(child.sessionId);
    expect(() => loadTranscriptEventsSync(restoredParent)).toThrow(/cold storage/);
    expect(loadTranscriptEventsSync(restoredChild)).toEqual(childEvents);
    await restoreSessionColdTranscript(restoredParent);
    await expect(loadTranscriptEvents(restoredParent)).resolves.toEqual(parentEvents);
    await expect(loadTranscriptEvents(restoredChild)).resolves.toEqual(childEvents);

    const parentNext = messageEvent("after-restore", "private-tail", {
      role: "assistant",
      content: "Parent only after restore",
    });
    const childNext = messageEvent("after-restore", "private-tail", {
      role: "assistant",
      content: "Child only after restore",
    });
    await appendTranscriptMessage(restoredParent, {
      eventId: parentNext.id,
      parentId: parentNext.parentId,
      message: parentNext.message,
    });
    await expect(loadTranscriptEvents(restoredChild)).resolves.toEqual(childEvents);
    await appendTranscriptMessage(restoredChild, {
      eventId: childNext.id,
      parentId: childNext.parentId,
      message: childNext.message,
    });
    await expect(loadTranscriptEvents(restoredParent)).resolves.toMatchObject([
      ...parentEvents,
      parentNext,
    ]);
    await expect(loadTranscriptEvents(restoredChild)).resolves.toMatchObject([
      ...childEvents,
      childNext,
    ]);
    await waitForSessionTranscriptIndexReconcile({ ...options, path: restoredPath });
    await closeOpenClawAgentDatabaseByPathAsync(restoredPath, "main");
    using restored = new DatabaseSync(restoredPath, { readOnly: true });
    expect(
      restored
        .prepare("SELECT session_id FROM transcript_v2_heads WHERE session_id = ?")
        .get(child.sessionId),
    ).toEqual({ session_id: child.sessionId });
    expect(restored.prepare("PRAGMA quick_check").get()).toEqual({ quick_check: "ok" });
    expect(restored.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  },
);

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
