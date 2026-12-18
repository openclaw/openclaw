import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Worker } from "node:worker_threads";
import { zstdDecompressSync } from "node:zlib";
import { collectNestedErrorCandidates } from "@openclaw/normalization-core/error-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { Compilable } from "kysely";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  nextEventLoopTurn,
  withinTest,
} from "../../../test/helpers/promise.js";
import { readSessionArchiveText } from "../../../test/helpers/session-archive.js";
import { recordAcpParentStreamEventsForTest as recordAcpParentStreamEvents } from "../../agents/subagents/spawn/acp-parent-stream-store.sqlite.test-support.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../infra/kysely-sync.js";
import { listUsageCountedTranscriptStats } from "../../infra/session-cost-usage-collection.test-support.js";
import { openSqliteReadOnlyDatabaseWithSource } from "../../infra/sqlite-snapshot-source.js";
import * as workerCpu from "../../infra/worker-cpu.js";
import { withArtifactPreservingStateReads } from "../../state/artifact-preserving-state-reads.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { trajectoryLogPath } from "../../trajectory/runtime-log.js";
import {
  appendSqliteTrajectoryRuntimeEvents,
  createTrajectoryEvent,
} from "../../trajectory/runtime-store.test-support.js";
import { createTrajectoryRuntimeRecorder } from "../../trajectory/runtime.js";
import { measureSessionPhysicalDiskUsage } from "./disk-budget.js";
import {
  applySessionEntryLifecycleMutation,
  deleteSessionEntryLifecycle,
  loadSessionEntry,
  loadTranscriptEvents,
  replaceSessionEntry,
} from "./session-accessor.js";
import { writeTranscriptArchive } from "./session-accessor.sqlite-archive-artifact.js";
import {
  runScopedSqliteArchiveOperation,
  withSqliteTranscriptArchiveInspection,
  withSqliteTranscriptArchiveSession,
} from "./session-accessor.sqlite-archive-session.js";
import { joinSqliteArchiveWorkerCleanup } from "./session-accessor.sqlite-archive-worker-lifetime.js";
import {
  createSqliteTranscriptArchiveWorker,
  materializeSessionStateDeletePlans,
  readLegacyWorkerPromptRepairSnapshots,
  runExclusiveSqliteTranscriptArchiveWorker,
} from "./session-accessor.sqlite-archive.js";
import { planSessionStateDeleteIfUnreferenced } from "./session-accessor.sqlite-delete-snapshot.js";
import { deleteMaterializedSessionStatePlans } from "./session-accessor.sqlite-lifecycle-state.js";
import { recoverSessionDeletionArchives } from "./session-accessor.sqlite-lifecycle.js";
import { touchTranscriptMutationInTransaction } from "./session-accessor.sqlite-transcript-state.js";
import { replaceTranscriptEvents } from "./session-accessor.sqlite-transcript-write.test-support.js";
import { resolveSqliteTargetFromSessionStorePath } from "./session-sqlite-target.js";
import {
  waitForSessionTranscriptIndexReconcilesInStateDir,
  waitForSessionTranscriptProjection,
} from "./session-transcript-reconcile.js";
import { normalizeStoreSessionKey } from "./store-entry.js";
import { prepareTranscriptPayload } from "./transcript-payload.js";

afterEach(() => vi.restoreAllMocks());

type TestEvent = { id: string; [key: string]: unknown };
const event = (id: string, content = "archive me"): TestEvent => ({ type: "session", id, content });
const sha256 = (content: string | Uint8Array) => createHash("sha256").update(content).digest("hex");
const jsonl = (events: TestEvent[]) => `${events.map((row) => JSON.stringify(row)).join("\n")}\n`;

const trajectory = (sessionId: string) =>
  createTrajectoryEvent({ sessionId, type: "test.concurrent-delete" });

function expectArchive(archivePath: string | undefined, expected: TestEvent) {
  assert.ok(archivePath, "expected archive path");
  const lines = readSessionArchiveText(archivePath).trim().split("\n");
  expect(lines).toEqual([JSON.stringify(expected)]);
}

describe("SQLite transcript archive worker", () => {
  let tempDir: string;
  let storePath: string;
  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-sqlite-archive-worker-"));
    storePath = path.join(tempDir, "agents", "main", "sessions", "sessions.json");
  });
  afterEach(async () => {
    await waitForSessionTranscriptIndexReconcilesInStateDir(tempDir);
    await closeOpenClawAgentDatabasesAsync(tempDir);
    closeOpenClawAgentDatabasesForTest(tempDir);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const scope = (sessionId: string) => ({
    sessionId,
    sessionKey: normalizeStoreSessionKey(`agent:main:${sessionId}`),
    storePath,
  });
  const entry = async (target: ReturnType<typeof scope>, updatedAt = Date.now()) =>
    replaceSessionEntry(target, { sessionId: target.sessionId, updatedAt });
  async function seed(sessionId: string, events = [event(sessionId)], withEntry = true) {
    const target = scope(sessionId);
    if (withEntry) {
      await entry(target);
    }
    await replaceTranscriptEvents(target, events);
    return target;
  }
  function database() {
    const target = resolveSqliteTargetFromSessionStorePath(storePath);
    assert.ok(target.path, "expected SQLite database path");
    return openOpenClawAgentDatabase({ agentId: target.agentId ?? "main", path: target.path });
  }
  function databaseQueries() {
    const db = database();
    const query = getNodeSqliteKysely<DB>(db.db);
    return {
      db,
      query,
      rows: <Row>(statement: Compilable<Row>) => executeSqliteQuerySync(db.db, statement).rows,
      archives: query.selectFrom("session_transcript_archives").selectAll(),
      write: (run: Parameters<typeof runOpenClawAgentWriteTransaction>[0]) =>
        runOpenClawAgentWriteTransaction(run, { agentId: db.agentId, path: db.path }),
    };
  }
  async function acp(target: ReturnType<typeof scope>, text: string, runId: string) {
    const db = database();
    await recordAcpParentStreamEvents({
      agentId: db.agentId,
      path: db.path,
      sessionId: target.sessionId,
      runId,
      events: [{ event: { type: "output", text }, createdAt: Date.now() }],
    });
  }
  function deletion(sessionKey: string) {
    return deleteSessionEntryLifecycle({
      archiveTranscript: true,
      storePath,
      target: { canonicalKey: sessionKey, storeKeys: [sessionKey] },
    });
  }
  function plan(sessionId: string, archiveTranscript = true) {
    const result = planSessionStateDeleteIfUnreferenced({
      archiveDirectory: path.dirname(storePath),
      archiveTranscript,
      database: database(),
      referencedSessionIds: new Set(),
      sessionId,
    });
    assert.ok(result, `expected archive plan for ${sessionId}`);
    return result;
  }
  function deletePlans(
    plans: Parameters<typeof deleteMaterializedSessionStatePlans>[1],
    sessionKey: string,
  ) {
    return databaseQueries().write((transaction) =>
      deleteMaterializedSessionStatePlans(transaction, plans, undefined, new Set([sessionKey])),
    );
  }

  it("does not reuse lifecycle staging files as legacy archives", () => {
    const sessionId = "staging-reuse";
    const archiveDirectory = path.dirname(storePath);
    const content = `${JSON.stringify(event("reuse-event", "archive once"))}\n`;
    fs.mkdirSync(archiveDirectory, { recursive: true });
    const stagedPath = path.join(
      archiveDirectory,
      `${sessionId}.jsonl.deleted.2026-09-02T10-00-00.000Z.generation.jsonl-stage`,
    );
    fs.writeFileSync(stagedPath, content);
    const archivedPath = writeTranscriptArchive({
      archiveDirectory,
      content,
      sessionId,
    });
    expect(archivedPath).not.toBe(stagedPath);
    expect(fs.existsSync(stagedPath)).toBe(true);
    expect(readSessionArchiveText(archivedPath)).toBe(content);
  });

  it("keeps the event loop responsive while a transcript archive is built", async () => {
    const sessionId = "off-main-archive-session";
    const events = Array.from({ length: 64 }, (_, index) =>
      event(
        `${sessionId}-${index}`,
        `${index === 0 ? "first: 你好\n" : index === 63 ? "last: 🦞\n" : `${index}:`}${randomBytes(576 * 1024).toString("base64")}`,
      ),
    );
    events.splice(
      1,
      0,
      ...Array.from({ length: 1_000 }, (_, index) =>
        event(`small-${index}`, `你好 🦞\n${"small row ".repeat(16)}`),
      ),
    );
    await seed(sessionId, events);
    let heartbeatCount = 0;
    const heartbeat = setInterval(() => {
      heartbeatCount += 1;
    }, 5);
    let materialized: Awaited<ReturnType<typeof materializeSessionStateDeletePlans>>;
    try {
      materialized = await materializeSessionStateDeletePlans([plan(sessionId)]);
    } finally {
      clearInterval(heartbeat);
    }
    expect(heartbeatCount).toBeGreaterThan(5);
    expect(materialized).toHaveLength(1);
    const archive = materialized[0]?.archive;
    expect(archive).toBeTruthy();
    expect(fs.existsSync(materialized[0]?.archivedTranscript?.archivedPath ?? "")).toBe(false);
    expect(archive?.encoding).toBe("zstd");
    expect(
      zstdDecompressSync(Buffer.from(archive?.bytes ?? new Uint8Array())).toString("utf8"),
    ).toBe(jsonl(events));
  });

  it("caps private sessions across the archive byte limit without truncating their archives", async () => {
    const largeContent = "x".repeat(33 * 1024 * 1024);
    const sessions = [0, 1].map((index) => ({
      storePath,
      sessionKey: `agent:main:subagent:worker-byte-${index}`,
      sessionId: `worker-byte-session-${index}`,
      event: event(`worker-byte-session-${index}`, `${index}:${largeContent}`),
    }));
    for (const [index, session] of sessions.entries()) {
      await entry(session, Date.now() + index);
      await replaceTranscriptEvents(session, [session.event]);
    }
    const retained = {
      ...scope("subagent:worker-byte-retained"),
      sessionId: "worker-byte-session-retained",
    };
    await entry(retained, Date.now() + sessions.length);
    const result = await applySessionEntryLifecycleMutation({
      storePath,
      maintenanceOverride: {
        maxEntries: 1,
        mode: "enforce",
        pruneAfterMs: Number.MAX_SAFE_INTEGER,
      },
    });
    const expected = { afterCount: 1, beforeCount: 3, capped: 2, modelRunPruned: 0, pruned: 0 };
    expect(result).toMatchObject(expected);
    expect(result.archivedTranscriptDirectories).toEqual([path.dirname(storePath)]);
    expect(loadSessionEntry(retained)).toBeDefined();
    const { archives, rows } = databaseQueries();
    const registered = rows(archives.orderBy("session_id"));
    expect(registered).toHaveLength(2);
    for (const session of sessions) {
      expect(loadSessionEntry(session)).toBeUndefined();
      await expect(loadTranscriptEvents(session)).resolves.toEqual([]);
      const archive = registered.find((row) => row.session_id === session.sessionId);
      expect(archive).toMatchObject({
        archive_sha256: expect.any(String),
        published_at: expect.any(Number),
      });
      const archivePath = path.join(path.dirname(storePath), archive?.archive_name ?? "");
      expect(sha256(fs.readFileSync(archivePath))).toBe(archive?.archive_sha256);
      const content = jsonl([session.event]);
      expect(
        zstdDecompressSync(fs.readFileSync(archivePath), {
          maxOutputLength: Buffer.byteLength(content),
        }).toString("utf8"),
      ).toBe(content);
    }
  });

  it("counts lifecycle archives for a custom store whose parent directory is named agent", async () => {
    storePath = path.join(tempDir, "backup", "agent", "sessions.json");
    const transcript = event("custom-directory-archive", "retain the custom-store transcript");
    const target = await seed(transcript.id, [transcript]);
    const result = await deletion(target.sessionKey);
    expect(result.deleted).toBe(true);
    const archivePath = result.archivedTranscripts[0]?.archivedPath ?? "";
    expect(fs.realpathSync.native(path.dirname(archivePath))).toBe(
      fs.realpathSync.native(path.join(tempDir, "backup", "sessions")),
    );
    expectArchive(archivePath, transcript);
    const log = trajectoryLogPath(
      resolveSqliteTargetFromSessionStorePath(storePath).path,
      "retained",
    );
    fs.mkdirSync(path.dirname(log), { recursive: true });
    fs.writeFileSync(log, "retained trajectory");
    const bytes = fs.statSync(archivePath).size + fs.statSync(log).size;
    for (const selector of [storePath, resolveSqliteTargetFromSessionStorePath(storePath).path]) {
      const usage = await measureSessionPhysicalDiskUsage(selector);
      const databaseBytes = fs.statSync(
        resolveSqliteTargetFromSessionStorePath(selector).path,
      ).size;
      expect(usage.totalBytes).toBe(databaseBytes + usage.databaseWalBytes + bytes);
    }
  });

  it.runIf(process.platform !== "win32" && process.getuid?.() !== 0)(
    "keeps the session until its trajectory directory allows deletion",
    async () => {
      const target = await seed("blocked-log");
      const file = trajectoryLogPath(database().path, target.sessionId);
      const directory = path.dirname(file);
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(file, "retained trajectory");
      fs.chmodSync(directory, 0o500);
      try {
        await expect(deletion(target.sessionKey)).rejects.toThrow(/EACCES|permission denied/i);
        expect(loadSessionEntry(target)?.sessionId).toBe(target.sessionId);
        expect(fs.readFileSync(file, "utf8")).toBe("retained trajectory");
      } finally {
        fs.chmodSync(directory, 0o700);
      }
      await expect(deletion(target.sessionKey)).resolves.toMatchObject({ deleted: true });
      expect(fs.existsSync(file)).toBe(false);
    },
  );

  it("retains distinct transcript generations after a physical session id is restored", async () => {
    const sessionId = "restored-archive-session";
    const target = await seed(sessionId, [event(sessionId, "first generation")]);
    const first = (await deletion(target.sessionKey)).archivedTranscripts[0];
    assert.ok(first, "expected first transcript archive");
    fs.rmSync(first.archivedPath);
    database()
      .db.prepare(
        "UPDATE session_transcript_archives SET published_at = NULL WHERE session_id = ? AND generation = ?",
      )
      .run(target.sessionId, first.generation);
    await entry(target, 2);
    await replaceTranscriptEvents(target, [event(target.sessionId, "second generation")]);
    const second = await deletion(target.sessionKey);
    expect(second.archivedTranscripts).toHaveLength(1);
    expect(second.archivedTranscripts[0]?.archivedPath).not.toBe(first.archivedPath);
    expectArchive(first.archivedPath, event(target.sessionId, "first generation"));
    expectArchive(
      second.archivedTranscripts[0]?.archivedPath,
      event(target.sessionId, "second generation"),
    );
    const { archives, rows } = databaseQueries();
    expect(rows(archives.where("session_id", "=", sessionId))).toHaveLength(2);
  });

  it.each([
    { kind: "oversized", sessionId: `retry-committed-${"x".repeat(300)}` },
    { kind: "colon", sessionId: "cron:fixture" },
    ...(process.platform === "win32" ? [{ kind: "drive-relative", sessionId: "fixture" }] : []),
  ])("publishes and retries $kind session archives", async ({ kind, sessionId: id }) => {
    const sessionId = kind === "drive-relative" ? path.parse(tempDir).root.slice(0, 2) + id : id;
    const target = await seed(sessionId, [event(sessionId, "retry pending export")]);
    const first = await deletion(target.sessionKey);
    expect(first.deleted).toBe(true);
    expect(loadSessionEntry(target)).toBeUndefined();
    const archivePath = first.archivedTranscripts[0]?.archivedPath;
    assert.ok(archivePath, "expected published archive");
    const archiveName = path.basename(archivePath);
    expect(Buffer.byteLength(archiveName, "utf8")).toBeLessThan(256);
    expect(archiveName.startsWith(`session-${sha256(sessionId)}.jsonl.deleted.`)).toBe(true);
    expectArchive(archivePath, event(sessionId, "retry pending export"));
    const { query, archives, rows } = databaseQueries();
    expect(rows(archives.where("archive_name", "=", archiveName))).toMatchObject([
      { session_id: sessionId, session_key: target.sessionKey },
    ]);
    await expect(listUsageCountedTranscriptStats("main", { storePath })).resolves.toEqual([
      expect.objectContaining({ sessionId }),
    ]);
    // Released Windows writers resolved a same-drive ID to an ordinary basename.
    // Both that file and a POSIX literal could be linked just before a crash.
    const previousName = id + archiveName.slice(archiveName.indexOf("."));
    const previousPath = path.join(path.dirname(archivePath), previousName);
    const interrupted =
      kind === "drive-relative" || (kind === "colon" && process.platform !== "win32");
    const originalInode = fs.statSync(archivePath, { bigint: true }).ino;
    if (interrupted) {
      fs.renameSync(archivePath, previousPath);
    } else {
      fs.rmSync(archivePath);
    }
    rows(
      query
        .updateTable("session_transcript_archives")
        .set({ archive_name: previousName, published_at: null })
        .where("session_id", "=", sessionId),
    );
    if (interrupted) {
      const archived = fs.readFileSync(previousPath);
      fs.writeFileSync(previousPath, "collision");
      await expect(deletion(target.sessionKey)).rejects.toThrow("remain pending in SQLite");
      expect(rows(archives.where("session_id", "=", sessionId))).toMatchObject([
        {
          archive_name: previousName,
          published_at: null,
          last_publish_error: expect.stringContaining("collision"),
        },
      ]);
      expect(fs.readFileSync(previousPath, "utf8")).toBe("collision");
      expect(fs.existsSync(archivePath)).toBe(false);
      fs.writeFileSync(previousPath, archived);
    }
    await expect(deletion(target.sessionKey)).resolves.toMatchObject({
      archivedTranscripts: [],
      deleted: false,
    });
    const [persisted] = rows(archives.where("session_id", "=", sessionId));
    assert.ok(typeof persisted?.archive_name === "string", "expected republished archive name");
    if (interrupted) {
      expect(fs.statSync(previousPath, { bigint: true }).ino).toBe(originalInode);
      expect(fs.existsSync(archivePath)).toBe(false);
    }
    expect(persisted).toMatchObject({
      archive_name: interrupted ? previousName : archiveName,
      session_id: sessionId,
      last_publish_error: null,
      published_at: expect.any(Number),
    });
    expectArchive(
      path.join(path.dirname(storePath), persisted.archive_name),
      event(sessionId, "retry pending export"),
    );
  });

  it.each([
    { sessionId: `nested/${"x".repeat(100)}`, kind: "hashed" },
    { sessionId: "./fixture", kind: "normalized" },
  ])(
    "reuses a released $kind basename after interrupted publication",
    async ({ sessionId, kind }) => {
      const transcript = event(sessionId, "already published");
      const target = await seed(sessionId, [transcript]);
      const [archive] = (await deletion(target.sessionKey)).archivedTranscripts;
      assert.ok(archive);
      const name = path.basename(archive.archivedPath);
      const component = kind === "hashed" ? `session-${sha256(sessionId)}` : "fixture";
      expect(name.startsWith(`${component}.jsonl.deleted.`)).toBe(true);
      const inode = fs.statSync(archive.archivedPath, { bigint: true }).ino;
      const { query, archives, rows } = databaseQueries();
      rows(
        query
          .updateTable("session_transcript_archives")
          .set({ published_at: null })
          .where("session_id", "=", sessionId),
      );
      await expect(deletion(target.sessionKey)).resolves.toMatchObject({ deleted: false });
      expect(rows(archives.where("session_id", "=", sessionId))).toMatchObject([
        { archive_name: name, generation: archive.generation, published_at: expect.any(Number) },
      ]);
      expect(fs.statSync(archive.archivedPath, { bigint: true }).ino).toBe(inode);
      expectArchive(archive.archivedPath, transcript);
    },
  );

  it("recovers pending deletion archives for the exact key without draining other keys", async () => {
    const target = await seed("recover-missing");
    const sibling = await seed("recover-sibling");
    const archives = [];
    for (const fixture of [target, sibling]) {
      const result = await deletion(fixture.sessionKey);
      const archive = result.archivedTranscripts[0]!;
      fs.rmSync(archive.archivedPath);
      archives.push(archive);
    }
    const { db } = databaseQueries();
    db.db.exec("UPDATE session_transcript_archives SET published_at = NULL");
    const recover = (canonicalKey: string) =>
      recoverSessionDeletionArchives(
        { agentId: "main", storePath, canonicalKey, storeKeys: [canonicalKey] },
        () => {},
      );
    await expect(recover("agent:main:never-existed")).resolves.toEqual([]);
    await expect(recover(target.sessionKey)).resolves.toMatchObject([archives[0]]);
    expectArchive(archives[0]!.archivedPath, event(target.sessionId));
    expect(fs.existsSync(archives[1]!.archivedPath)).toBe(false);
    await expect(recover(target.sessionKey)).resolves.toEqual([]);
  });

  it("archives a logical agent transcript through the exact database's physical owner", async () => {
    storePath = path.join(tempDir, "shared.sqlite");
    const main = { ...scope("shared-main"), agentId: "main", defaultAgentId: "main" };
    const ops = {
      ...scope("shared-ops"),
      sessionKey: "agent:ops:shared-ops",
      agentId: "ops",
      defaultAgentId: "main",
    };
    for (const target of [main, ops]) {
      await entry(target);
      await replaceTranscriptEvents(target, [event(target.sessionId)]);
    }
    const result = await deleteSessionEntryLifecycle({
      agentId: ops.agentId,
      archiveTranscript: true,
      storePath,
      target: { canonicalKey: ops.sessionKey, storeKeys: [ops.sessionKey] },
    });
    expectArchive(result.archivedTranscripts[0]?.archivedPath, event(ops.sessionId));
    await expect(loadTranscriptEvents(ops)).resolves.toEqual([]);
    await expect(loadTranscriptEvents(main)).resolves.toEqual([event(main.sessionId)]);
    expect(loadSessionEntry(main)).toMatchObject({ sessionId: main.sessionId });
  });

  it("rejects deduped plans with different transcript snapshots", async () => {
    const target = await seed("conflicting-plan-snapshots", undefined, false);
    const planned = plan(target.sessionId);
    const conflict = {
      ...planned,
      snapshot: {
        ...planned.snapshot,
        transcriptUpdatedAt: (planned.snapshot.transcriptUpdatedAt ?? 0) + 1,
      },
    };
    await expect(materializeSessionStateDeletePlans([planned, conflict])).rejects.toThrow(
      `Conflicting SQLite transcript archive plans for ${target.sessionId}`,
    );
  });

  it.each(["empty", "nonempty"] as const)(
    "preserves events appended after a planned %s transcript snapshot",
    async (initial) => {
      const target = scope("changed-before-worker-snapshot");
      const original = event(target.sessionId, "original transcript");
      if (initial === "empty") {
        await entry(target);
      } else {
        await replaceTranscriptEvents(target, [original]);
      }
      const planned = plan(target.sessionId);
      if (initial === "empty") {
        expect(planned.snapshot.lastSeq).toBeNull();
      }
      const appended = event("concurrent-event", "concurrent append");
      const events = initial === "empty" ? [appended] : [original, appended];
      await replaceTranscriptEvents(target, events);
      if (initial === "empty") {
        const materialized = await materializeSessionStateDeletePlans([planned]);
        expect(() => deletePlans(materialized, target.sessionKey)).toThrow(
          `SQLite session state changed before deletion for ${target.sessionId}`,
        );
      } else {
        await expect(materializeSessionStateDeletePlans([planned])).rejects.toThrow(
          `SQLite session state changed before archive materialization for ${target.sessionId}`,
        );
      }
      await expect(loadTranscriptEvents(target)).resolves.toEqual(events);
      const directory = path.dirname(storePath);
      const names = fs.existsSync(directory) ? fs.readdirSync(directory) : [];
      expect(names.filter((name) => name.startsWith(`${target.sessionId}.jsonl.deleted.`))).toEqual(
        [],
      );
    },
  );

  it.each([false, true])(
    "preserves lifecycle state on publication failure (capture=%s)",
    async (capture) => {
      const target = await seed("nested/archive-worker-lifecycle-failure", [
        {
          type: "message",
          id: "failure-message",
          message: { role: "user", content: "preserve every lifecycle row" },
        },
      ]);
      appendSqliteTrajectoryRuntimeEvents(target, [trajectory(target.sessionId)]);
      await acp(target, "preserve ACP state", "failure-run");
      const { db } = databaseQueries();
      const tables = [
        "acp_parent_stream_events",
        "session_transcript_fts",
        "session_transcript_index_state",
        "transcript_rewrite_watermarks",
        "trajectory_runtime_events",
        "transcript_events",
        "session_windows",
      ] as const;
      const counts = () =>
        [...tables, "session_nodes"].map(
          (table) =>
            db.db
              .prepare(
                `SELECT COUNT(*) AS count FROM ${table} WHERE ${table === "session_nodes" ? "current_session_id" : "session_id"} = ?`,
              )
              .get(target.sessionId)?.count ?? 0,
        );
      await waitForSessionTranscriptProjection(target);
      const before = counts();
      if (capture) {
        expect(
          await applySessionEntryLifecycleMutation({
            captureArtifactCleanupError: true,
            removals: [{ archiveRemovedTranscript: true, sessionKey: target.sessionKey }],
            skipMaintenance: true,
            storePath,
          }),
        ).toMatchObject({ removedEntries: 0, artifactCleanupError: expect.any(Error) });
      } else {
        await expect(deletion(target.sessionKey)).rejects.toThrow(
          "Cannot archive SQLite transcript outside",
        );
      }
      expect(loadSessionEntry(target)).toMatchObject({ sessionId: target.sessionId });
      await expect(loadTranscriptEvents(target)).resolves.toHaveLength(1);
      expect(counts()).toEqual(before);
      expect(before).toEqual(Array(8).fill(1));
    },
  );

  it.each([
    "rewrite generation",
    "transcript mutation watermark",
    "window metadata",
    "non-archive append",
    "trajectory",
    "trajectory log",
    "ACP parent-stream",
  ] as const)("keeps rows when %s changes after deletion planning", async (kind) => {
    const target = await seed("stale-snapshot", undefined, false);
    const { sessionId, sessionKey } = target;
    const { query: sql, rows, write } = databaseQueries();
    const planned = plan(sessionId, kind !== "non-archive append");
    const { generation, sessionUpdatedAt, transcriptUpdatedAt } = planned.snapshot;
    expect([generation, sessionUpdatedAt, transcriptUpdatedAt]).not.toContain(null);
    const materialized = await materializeSessionStateDeletePlans([planned]);
    const updateWindow = (change: { transcript_updated_at?: number; updated_at?: number }) =>
      rows(sql.updateTable("session_windows").set(change).where("session_id", "=", sessionId));
    const mutations = {
      "rewrite generation": () =>
        rows(
          sql
            .updateTable("transcript_rewrite_watermarks")
            .set({
              generation: `${generation ?? "missing"}-changed`,
              updated_at: Date.now(),
            })
            .where("session_id", "=", sessionId),
        ),
      "transcript mutation watermark": () =>
        updateWindow({ transcript_updated_at: (transcriptUpdatedAt ?? 0) + 1 }),
      "window metadata": () => updateWindow({ updated_at: (sessionUpdatedAt ?? 0) + 1 }),
      "non-archive append": () =>
        write((transaction) => {
          rows(
            sql.insertInto("transcript_events").values({
              session_id: sessionId,
              seq: 1,
              ...prepareTranscriptPayload(
                transaction.db,
                JSON.stringify(event("concurrent-event")),
              ),
              created_at: Date.now(),
            }),
          );
          touchTranscriptMutationInTransaction(transaction, sessionId);
        }),
      trajectory: () => appendSqliteTrajectoryRuntimeEvents(target, [trajectory(sessionId)]),
      "trajectory log": async () => {
        const recorder = await createTrajectoryRuntimeRecorder({
          ...target,
          sessionTarget: { ...target, agentId: "main" },
        });
        assert.ok(recorder);
        recorder.recordEvent("session.started");
        await recorder.flush();
      },
      "ACP parent-stream": () => acp(target, "concurrent", "run-1"),
    };
    await mutations[kind]();
    expect(() => deletePlans(materialized, sessionKey)).toThrow(
      `SQLite session state changed before deletion for ${sessionId}`,
    );
    const table =
      kind === "trajectory"
        ? "trajectory_runtime_events"
        : kind === "ACP parent-stream"
          ? "acp_parent_stream_events"
          : "transcript_events";
    expect(
      rows(sql.selectFrom(table).select("seq").where("session_id", "=", sessionId)),
    ).toHaveLength(kind === "non-archive append" ? 2 : 1);
  });
  it("keeps a warm runtime archive worker isolated from readonly inspection", async () => {
    const sessionId = "runtime-inspection-isolation";
    await seed(sessionId);
    const db = database();
    const options = { agentId: db.agentId, path: db.path };
    const runtimeWorkers: Worker[] = [];
    const inspectionWorkers: Worker[] = [];
    const inspectionUnrefs: Array<() => number> = [];
    const createWorker = workerCpu.createCpuTrackedWorker;
    vi.spyOn(workerCpu, "createCpuTrackedWorker").mockImplementation((...args) => {
      const worker = createWorker(...args);
      const data: unknown = args[1]?.workerData;
      if (isRecord(data) && data.operation === "archive-session") {
        if (isRecord(data.inspection)) {
          inspectionWorkers.push(worker);
          const unref = vi.spyOn(worker, "unref");
          inspectionUnrefs.push(() => unref.mock.calls.length);
        } else {
          runtimeWorkers.push(worker);
        }
      }
      return worker;
    });
    const materialize = () =>
      withSqliteTranscriptArchiveSession(options, () =>
        materializeSessionStateDeletePlans([plan(sessionId)]),
      );
    expect(await materialize()).toHaveLength(1);
    expect(runtimeWorkers).toHaveLength(1);
    const warm = runtimeWorkers[0]!;
    expect(warm.threadId).toBeGreaterThan(0);
    const original = databaseQueries().rows(
      databaseQueries().query.selectFrom("transcript_events").selectAll().orderBy("seq"),
    );
    await withArtifactPreservingStateReads(
      async () => {
        const opened = openSqliteReadOnlyDatabaseWithSource(db.path);
        try {
          await withSqliteTranscriptArchiveInspection(opened.source, db.path, async () => {
            const before = inspectionWorkers.length;
            const refused = runScopedSqliteArchiveOperation(
              { operation: "publish", plans: [] },
              createSqliteTranscriptArchiveWorker,
              runExclusiveSqliteTranscriptArchiveWorker,
            );
            await expect(refused).rejects.toThrow(/only permits transcript inspection/u);
            expect(inspectionWorkers).toHaveLength(before);
            const reply = await runScopedSqliteArchiveOperation(
              { operation: "legacy-worker-prompt-snapshot", sessionId },
              (data) =>
                createSqliteTranscriptArchiveWorker(data, [opened.source.admission.canonicalPath]),
              runExclusiveSqliteTranscriptArchiveWorker,
            );
            expect(reply).toMatchObject({
              type: "legacy-prompt-snapshot",
              sessionId,
              result: { ok: true },
            });
            expect(runtimeWorkers).toEqual([warm]);
            expect(warm.threadId).toBeGreaterThan(0);
          });
          expect(inspectionWorkers).toHaveLength(1);
          expect(inspectionWorkers[0]!.threadId).toBe(-1);
          const snapshots = await readLegacyWorkerPromptRepairSnapshots({
            source: opened.source,
            sourceStorePath: db.path,
            sessionIds: [sessionId],
          });
          expect([...snapshots.keys()]).toEqual([sessionId]);
          const snapshot = snapshots.get(sessionId);
          expect(snapshot).toMatchObject({ ok: true });
          assert(snapshot);
          expect(Object.hasOwn(snapshot, "sessionId")).toBe(false);
          expect(inspectionWorkers).toHaveLength(2);
          expect(inspectionWorkers.every((worker) => worker.threadId === -1)).toBe(true);
          expect(inspectionUnrefs).toHaveLength(2);
          expect(inspectionUnrefs.every((calls) => calls() === 0)).toBe(true);
          expect(warm.threadId).toBeGreaterThan(0);
        } finally {
          opened.database.close();
        }
      },
      { agentDatabases: true },
    );
    expect(await materialize()).toHaveLength(1);
    expect(runtimeWorkers).toEqual([warm]);
    expect(warm.threadId).toBeGreaterThan(0);
    expect(
      databaseQueries().rows(
        databaseQueries().query.selectFrom("transcript_events").selectAll().orderBy("seq"),
      ),
    ).toEqual(original);
  });

  it("refuses mutation messages at the native inspection worker boundary", async ({ signal }) => {
    const sessionId = "native-inspection-readonly";
    await seed(sessionId);
    const db = database();
    let worker: Worker | undefined;
    const exited = createDeferred();
    const createWorker = workerCpu.createCpuTrackedWorker;
    vi.spyOn(workerCpu, "createCpuTrackedWorker").mockImplementation((...args) => {
      const created = createWorker(...args);
      const data: unknown = args[1]?.workerData;
      if (isRecord(data) && data.operation === "archive-session" && isRecord(data.inspection)) {
        worker = created;
        created.once("exit", () => exited.resolve());
      }
      return created;
    });
    const original = databaseQueries().rows(
      databaseQueries().query.selectFrom("transcript_events").selectAll().orderBy("seq"),
    );
    await expect(
      withArtifactPreservingStateReads(
        async () => {
          const opened = openSqliteReadOnlyDatabaseWithSource(db.path);
          try {
            await withSqliteTranscriptArchiveInspection(opened.source, db.path, async () => {
              const reply = await runScopedSqliteArchiveOperation(
                { operation: "legacy-worker-prompt-snapshot", sessionId },
                (data) =>
                  createSqliteTranscriptArchiveWorker(data, [
                    opened.source.admission.canonicalPath,
                  ]),
                runExclusiveSqliteTranscriptArchiveWorker,
              );
              expect(reply).toMatchObject({
                type: "legacy-prompt-snapshot",
                sessionId,
                result: { ok: true },
              });
              assert(worker);
              worker.postMessage(
                { type: "archive-operation", operation: "publish", plans: [] },
                [],
              );
              await withinTest(exited.promise, signal);
            });
          } finally {
            opened.database.close();
          }
        },
        { agentDatabases: true },
      ),
    ).rejects.toThrow(/only permits transcript inspection/u);
    expect(worker?.threadId).toBe(-1);
    expect(
      databaseQueries().rows(
        databaseQueries().query.selectFrom("transcript_events").selectAll().orderBy("seq"),
      ),
    ).toEqual(original);
  });

  it("retains inspection custody through failed close posting and rejected termination until exit", async ({
    signal,
  }) => {
    const sessionId = "inspection-retirement-failure";
    await seed(sessionId);
    const db = database();
    const closeFailure = new Error("synthetic inspection close post failure");
    const terminateFailure = new Error("synthetic inspection termination failure");
    const terminationAttempted = createDeferred();
    const exited = createDeferred();
    let worker: Worker | undefined;
    let allowNativeClose: (() => void) | undefined;
    let sourceLocation = "";
    let sourceCloseAttempted = false;
    let lastReplyObserved = false;
    let settled = false;
    const createWorker = workerCpu.createCpuTrackedWorker;
    vi.spyOn(workerCpu, "createCpuTrackedWorker").mockImplementation((...args) => {
      const created = createWorker(...args);
      const data: unknown = args[1]?.workerData;
      if (isRecord(data) && data.operation === "archive-session" && isRecord(data.inspection)) {
        worker = created;
        const post = created.postMessage.bind(created);
        allowNativeClose = () => post({ type: "close" });
        created.once("exit", () => exited.resolve());
        created.on("message", (message: unknown) => {
          if (
            isRecord(message) &&
            message.type === "legacy-prompt-snapshot" &&
            message.sessionId === sessionId
          ) {
            lastReplyObserved = true;
          }
        });
        vi.spyOn(created, "postMessage").mockImplementation((...values) => {
          const message: unknown = values[0];
          if (isRecord(message) && message.type === "close") {
            throw closeFailure;
          }
          return post(...values);
        });
        vi.spyOn(created, "terminate").mockImplementationOnce(() => {
          terminationAttempted.resolve();
          return Promise.reject(terminateFailure);
        });
      }
      return created;
    });
    const operation = withArtifactPreservingStateReads(
      async () => {
        const opened = openSqliteReadOnlyDatabaseWithSource(db.path);
        sourceLocation = opened.source.location;
        expect(sourceLocation).not.toBe(db.path);
        try {
          await withSqliteTranscriptArchiveInspection(opened.source, db.path, async () => {
            const reply = await runScopedSqliteArchiveOperation(
              { operation: "legacy-worker-prompt-snapshot", sessionId },
              (data) =>
                createSqliteTranscriptArchiveWorker(data, [opened.source.admission.canonicalPath]),
              runExclusiveSqliteTranscriptArchiveWorker,
            );
            expect(reply).toMatchObject({
              type: "legacy-prompt-snapshot",
              sessionId,
              result: { ok: true },
            });
          });
        } finally {
          sourceCloseAttempted = true;
          opened.database.close();
        }
      },
      { agentDatabases: true },
    );
    const outcome = operation.then(
      () => {
        settled = true;
        return { error: undefined };
      },
      (error: unknown) => {
        settled = true;
        return { error };
      },
    );
    try {
      await withinTest(
        awaitGateBeforeSettlement(
          terminationAttempted.promise,
          outcome,
          "inspection settled before the retirement fault",
        ),
        signal,
      );
      await nextEventLoopTurn();
      expect(lastReplyObserved).toBe(true);
      expect(settled).toBe(false);
      expect(sourceCloseAttempted).toBe(false);
      expect(fs.existsSync(sourceLocation)).toBe(true);
      expect(worker?.threadId).toBeGreaterThan(0);
    } finally {
      allowNativeClose?.();
      if (worker) {
        await exited.promise;
        await joinSqliteArchiveWorkerCleanup(worker);
      }
      await outcome;
    }
    const result = await outcome;
    expect(
      collectNestedErrorCandidates(result.error).some(
        (error) => error === closeFailure || error === terminateFailure,
      ),
    ).toBe(true);
    expect(worker?.threadId).toBe(-1);
    expect(sourceCloseAttempted).toBe(true);
    expect(fs.existsSync(sourceLocation)).toBe(false);
  });
});
