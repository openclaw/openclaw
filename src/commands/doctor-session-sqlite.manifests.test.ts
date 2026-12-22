import fs from "node:fs";
import path from "node:path";
import * as entryPublication from "@openclaw/fs-safe/advanced";
import * as replaceFile from "@openclaw/fs-safe/atomic";
import { FsSafeError } from "@openclaw/fs-safe/errors";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import {
  loadSessionEntry,
  loadSessionEntryReadOnly,
  upsertSessionEntryCore as upsertEntry,
} from "../config/sessions/session-accessor.sqlite-entry.js";
import { importSqliteSessionRows } from "../config/sessions/session-accessor.sqlite-import.test-support.js";
import { loadTranscriptReadSnapshotSync } from "../config/sessions/session-accessor.sqlite-read.js";
import { assertSessionStoreMigrationComplete as assertMigrated } from "../config/sessions/startup-migration.js";
import * as durability from "../infra/directory-durability.js";
import { readMigrationArtifactIdentity } from "../infra/session-sqlite-migration-artifact.js";
import {
  assertSafeSessionSqliteMigrationMove,
  createSessionSqliteMigrationRun,
  updateMigrationManifestTarget,
  writeSessionSqliteMigrationManifest,
  readSessionSqliteMigrationManifest,
  readSessionSqliteMigrationManifestStatus,
  resolveSessionSqliteMigrationRunsDir,
} from "../infra/session-sqlite-migration-manifest.js";
import {
  restoreSessionSqliteMigrationRun as restoreRun,
  restoreSessionSqliteMigrationRuns,
} from "./doctor-session-sqlite-restore.js";
import {
  messageEvent,
  writeJson,
  writePrivateFile,
  runStoreDoctor,
  sessionScope,
  importManifest,
  expectPresent,
} from "./doctor-session-sqlite.fixtures.test-support.js";
import { runDoctorSessionSqlite } from "./doctor-session-sqlite.js";
import {
  expectMissing,
  expectFiles,
  writeManifest,
  contains,
  containsObjects,
} from "./doctor-session-sqlite.publication-spies.test-support.js";
import {
  importLegacyStore,
  readMigrationManifest as readManifest,
  requireMigrationManifestPath,
  trustedMigrationTarget,
  canonicalTestPath,
  useDoctorSessionSqliteTestFixture,
  RECOVERY_TRANSCRIPT_LINES,
} from "./doctor-session-sqlite.test-support.js";
import { withDoctorSqliteMaintenanceLock } from "./doctor-sqlite-maintenance-lock.js";

const { createLegacyStore } = useDoctorSessionSqliteTestFixture();

vi.mock("@openclaw/fs-safe/advanced", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openclaw/fs-safe/advanced")>()),
}));

vi.mock("@openclaw/fs-safe/atomic", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openclaw/fs-safe/atomic")>()),
}));

async function createImportedManifest() {
  const store = createLegacyStore();
  return { store, ...(await importManifest(store)) };
}

function archiveFile(sessionsDir: string, name: string) {
  return path.join(path.dirname(sessionsDir), "session-sqlite-import-archive", name);
}

for (const change of ["none", "index", "transcript"] as const) {
  it(`restores a retried unpublished plan after changing ${change}`, async () => {
    const store = createLegacyStore({ transcriptLines: RECOVERY_TRANSCRIPT_LINES });
    const source = fs.realpathSync(store.sessionDir);
    const originals = new Map(
      fs.readdirSync(source).map((name) => [name, fs.readFileSync(path.join(source, name))]),
    );
    const snapshots: Array<{ file: string; json: string }> = [];
    const capturePlan = () => {
      const directory = resolveSessionSqliteMigrationRunsDir(store.env);
      if (snapshots.length === 0 && fs.existsSync(directory)) {
        for (const name of fs.readdirSync(directory).filter((entry) => entry.endsWith(".json"))) {
          const file = path.join(directory, name);
          const manifest = readSessionSqliteMigrationManifest(file);
          if (
            manifest?.targets.some(
              (target) =>
                path.dirname(target.storePath) === source &&
                target.plannedMoves.length > 0 &&
                target.completedMoves.length === 0,
            )
          ) {
            snapshots.push({ file, json: fs.readFileSync(file, "utf8") });
            break;
          }
        }
      }
      return snapshots.length > 0;
    };
    const runImport = () =>
      withDoctorSqliteMaintenanceLock({
        env: store.env,
        operation: "session SQLite import",
        run: (authority) =>
          runDoctorSessionSqlite(
            {
              cfg: {},
              env: store.env,
              allAgents: true,
              mode: "import",
              invocationPurpose: "startup",
            },
            authority,
          ),
      });
    const sync = durability.syncDirectorySync;
    const publish = durability.publishFileExclusive;
    {
      using syncSpy = vi.spyOn(durability, "syncDirectorySync");
      syncSpy.mockImplementation((...args) => {
        if (typeof args[0] === "string" && path.resolve(args[0]) === source && capturePlan()) {
          throw new Error("interrupted archive publication");
        }
        return sync(...args);
      });
      using publishSpy = vi.spyOn(durability, "publishFileExclusive");
      publishSpy.mockImplementation(async (...args) => {
        if (path.dirname(args[0].sourcePath) === source) {
          capturePlan();
          throw new Error("interrupted archive publication");
        }
        return publish(...args);
      });
      try {
        await runImport();
      } catch (error) {
        expect(String(error)).toContain("interrupted archive publication");
      }
    }
    expect(snapshots).toHaveLength(1);
    for (const [name, bytes] of originals) {
      expect(fs.readFileSync(path.join(source, name))).toEqual(bytes);
    }
    const snapshot = expectDefined(snapshots[0], "captured unpublished migration plan");
    fs.writeFileSync(snapshot.file, snapshot.json);
    if (change === "index") {
      fs.appendFileSync(store.storePath, "\n");
      originals.set("sessions.json", fs.readFileSync(store.storePath));
    } else if (change === "transcript") {
      fs.appendFileSync(
        store.transcriptPath,
        '\n{"type":"message","id":"resumed","parentId":"one","message":{"role":"assistant","content":"resumed after rollback"}}\n',
      );
      originals.set(path.basename(store.transcriptPath), fs.readFileSync(store.transcriptPath));
    }
    const now = Date.now;
    using clock = vi.spyOn(Date, "now");
    clock.mockImplementation(() => now() + 1000);
    const retried = await runImport();
    const manifestPath = requireMigrationManifestPath(retried.migrationRun?.manifestPath);
    const manifest = readManifest(manifestPath);
    const moves = expectDefined(manifest.targets[0], "retried migration target").completedMoves;
    expect(moves).toHaveLength(originals.size);
    for (const move of moves) {
      expect(fs.readFileSync(move.archivePath)).toEqual(
        originals.get(path.basename(move.sourcePath)),
      );
    }
    const restored = await restoreSessionSqliteMigrationRuns({
      env: store.env,
      trustedTargets: [trustedMigrationTarget(store)],
    });
    expect(restored.manifestPaths).toEqual(expect.arrayContaining([snapshot.file, manifestPath]));
    expect(restored.conflicts).toEqual([]);
    expect(readManifest(snapshot.file).targets[0]?.plannedMoves).toEqual([]);
    expect(restored.restoredFiles).toHaveLength(originals.size);
    for (const [name, bytes] of originals) {
      expect(fs.readFileSync(path.join(source, name))).toEqual(bytes);
    }
  });
}

it.runIf(process.platform === "linux").each(["native", "unsupported"] as const)(
  "archives separate verified stores through %s directory publication and restores from v3 plans",
  async (publicationMode) => {
    const transcriptLines = [
      ...RECOVERY_TRANSCRIPT_LINES,
      '{"type":"message","id":"two","parentId":"one","message":{"role":"assistant","content":[{"type":"text","text":"second message"}]}}',
    ];
    const store = createLegacyStore({ transcriptLines });
    const attemptedDirectories = new Set<string>();
    const directoryResults = new Map<string, entryPublication.EntryPublicationResult>();
    const retain = entryPublication.retainEntryForPublication;
    using directoryPublication = vi.spyOn(entryPublication, "retainEntryForPublication");
    directoryPublication.mockImplementation((options) => {
      const source = path.join(options.source.parent.path, options.source.basename);
      attemptedDirectories.add(source);
      if (publicationMode === "unsupported") {
        const result: entryPublication.EntryPublicationResult = {
          transition: "not-published",
          verification: "not-performed",
          resources: "closed",
          issues: [
            {
              phase: "native",
              cause: new FsSafeError("helper-unavailable", "no-replace is unsupported", {
                details: { capability: "rename-noreplace" },
              }),
            },
          ],
        };
        return {
          receipt: {
            source: options.source,
            destination: options.destination,
            capability: {
              destinationAbsence: "atomic",
              sourceIdentity: "observed-under-caller-exclusive-namespace",
              parentBinding: "retained-object",
              sourceFilesystem: "fixture",
              destinationFilesystem: "fixture",
            },
          },
          publish() {
            options.assertBeforeMutation();
            directoryResults.set(source, result);
            return result;
          },
          dispose: () => result,
          [Symbol.dispose]() {},
        };
      }
      const retained = retain(options);
      const publish = retained.publish.bind(retained);
      vi.spyOn(retained, "publish").mockImplementation(() => {
        const result = publish();
        directoryResults.set(source, result);
        return result;
      });
      return retained;
    });
    const agents = ["main", "alpha", "occupied", "unselected"];
    const originals = agents.map((agentId) => {
      const dir = path.join(store.stateDir, "agents", agentId, "sessions");
      if (dir !== store.sessionDir) {
        fs.cpSync(store.sessionDir, dir, { recursive: true });
      }
      const storePath = path.join(dir, "sessions.json");
      const sessionKey = `agent:${agentId}:main`;
      const entry = {
        sessionId: "session-1",
        sessionFile: "session-1.jsonl",
        updatedAt: 2000,
        label: agentId,
      };
      writeJson(storePath, { [sessionKey]: entry });
      const archive = path.dirname(archiveFile(dir, "sessions.json"));
      const entries = new Map(
        fs.readdirSync(dir).map((name) => [name, fs.readFileSync(path.join(dir, name))]),
      );
      return { agentId, dir, inode: fs.statSync(dir).ino, archive, storePath, sessionKey, entries };
    });
    const occupied = expectDefined(
      originals.find(({ agentId }) => agentId === "occupied"),
      "occupied archive fixture",
    );
    fs.mkdirSync(occupied.archive);
    const existing = path.join(occupied.archive, "sessions.json");
    writePrivateFile(existing, "existing archive bytes");
    const unselected = expectDefined(
      originals.find(({ agentId }) => agentId === "unselected"),
      "unselected source fixture",
    );
    const unrelated = path.join(unselected.dir, "notes.txt");
    writePrivateFile(unrelated, "unselected source bytes");

    using filePublications = vi.spyOn(durability, "publishFileExclusive");
    using archiveProbes = vi.spyOn(fs, "existsSync");
    const imported = await withDoctorSqliteMaintenanceLock({
      env: store.env,
      operation: "session SQLite import",
      run: (authority) =>
        runDoctorSessionSqlite(
          {
            cfg: {},
            env: store.env,
            allAgents: true,
            mode: "import",
            invocationPurpose: "startup",
          },
          authority,
        ),
    });
    const namedArchiveProbes = archiveProbes.mock.calls.flatMap(([file]) =>
      typeof file === "string" && /\.imported-\d/.test(file) ? [path.dirname(file)] : [],
    );
    const legacyPublications = filePublications.mock.calls.filter(([{ sourcePath }]) =>
      originals.some(({ dir }) => dir === path.dirname(sourcePath)),
    );
    expect(attemptedDirectories).toEqual(new Set(originals.slice(0, 2).map(({ dir }) => dir)));
    if (publicationMode === "unsupported") {
      expect(directoryResults.size).toBe(2);
    }
    const movedDirectories = [...directoryResults.values()].filter(
      ({ transition }) => transition === "committed",
    ).length;
    expect(legacyPublications).toHaveLength(16 - 4 * movedDirectories);
    expect(imported.totals).toMatchObject({
      issues: 0,
      importedEntries: 4,
      importedTranscriptEvents: 12,
    });
    expect(fs.readFileSync(existing, "utf8")).toBe("existing archive bytes");
    expect(fs.readFileSync(unrelated, "utf8")).toBe("unselected source bytes");

    const manifestPath = requireMigrationManifestPath(imported.migrationRun?.manifestPath);
    const manifest = expectDefined(
      readSessionSqliteMigrationManifest(manifestPath),
      "completed directory migration manifest",
    );
    expect(manifest.manifestVersion).toBe(3);
    for (const { agentId, dir, inode, archive, storePath, entries, sessionKey } of originals) {
      const target = expectDefined(
        manifest.targets.find((item) => item.agentId === agentId),
        "imported agent target",
      );
      const eligible = agentId === "main" || agentId === "alpha";
      const bulk = directoryResults.get(dir)?.transition === "committed";
      expect(fs.existsSync(dir)).toBe(!bulk);
      const destinationProbes = namedArchiveProbes.filter((directory) => directory === archive);
      if (directoryResults.has(dir)) {
        expect(destinationProbes).toHaveLength(0);
      } else {
        expect(destinationProbes.length).toBeGreaterThan(0);
      }
      if (bulk) {
        expect(fs.statSync(archive).ino).toBe(inode);
      }
      expect(target.completedMoves).toEqual(target.plannedMoves);
      expect(target.completedMoves).toHaveLength(entries.size);
      for (const move of target.completedMoves) {
        const name = path.basename(move.sourcePath);
        if (directoryResults.has(dir)) {
          expect(move.archivePath).toBe(path.join(archive, name));
        }
        expect(fs.readFileSync(move.archivePath)).toEqual(entries.get(name));
        expect(move.artifact?.identity).toEqual(readMigrationArtifactIdentity(move.archivePath));
      }
      const scope = { agentId, storePath, sessionKey, sessionId: "session-1", env: store.env };
      expect(loadSessionEntryReadOnly(scope)).toMatchObject({
        sessionId: "session-1",
        label: agentId,
        updatedAt: 2000,
      });
      expect(loadTranscriptReadSnapshotSync(scope, { readOnly: true }).events).toEqual(
        transcriptLines.map((line) => JSON.parse(line)),
      );
      if (eligible) {
        target.completedMoves = [];
      }
    }
    delete manifest.completedAt;
    writeManifest(manifestPath, manifest);
    const restored = await restoreRun({
      env: store.env,
      manifestPath,
      trustedTargets: manifest.targets,
    });
    expect(restored.conflicts).toEqual([]);
    expect(restored.restoredFiles).toHaveLength(16);
    for (const { dir, entries } of originals) {
      for (const [name, bytes] of entries) {
        expectFiles(bytes, path.join(dir, name));
      }
    }
  },
);

it.each(
  [70, 71, 72, 73].flatMap((keyLength) => [
    { keyLength, kind: "ascii", basename: `${"a".repeat(153)}.jsonl` },
    { keyLength, kind: "collision", basename: `${"a".repeat(159)}é.jsonl` },
  ]),
)("preserves archive byte bounds: $kind, key=$keyLength", async ({ keyLength, kind, basename }) => {
  const importedAt = 1788844747943;
  const clock = vi.spyOn(Date, "now").mockReturnValue(importedAt);
  try {
    const store = createLegacyStore({ transcriptLines: RECOVERY_TRANSCRIPT_LINES });
    const prefix = "agent:main:matrix:channel:";
    const keyTail = "r".repeat(keyLength - prefix.length);
    const sessionKey = `${prefix}${keyTail}`;
    expect(sessionKey).toHaveLength(keyLength);
    const transcriptPath = path.join(store.sessionDir, basename);
    const trajectoryPath = transcriptPath.replace(/\.jsonl$/, ".trajectory.jsonl");
    fs.renameSync(store.transcriptPath, transcriptPath);
    fs.renameSync(store.trajectoryPath, trajectoryPath);
    writeJson(store.storePath, {
      [sessionKey]: { sessionId: "session-1", updatedAt: 2000, sessionFile: transcriptPath },
    });
    const canonicalTranscriptPath = canonicalTestPath(transcriptPath);
    const originals = new Map(
      [transcriptPath, trajectoryPath, store.storePath].map((file) => [
        canonicalTestPath(file),
        fs.readFileSync(file),
      ]),
    );

    const { imported, manifestPath, target } = await importManifest(store);

    expect(imported.targets[0]?.issues).toEqual([]);
    for (const [sourcePath, bytes] of originals) {
      const moves = target.completedMoves.filter(
        (candidate) => candidate.sourcePath === sourcePath,
      );
      expect(moves).toHaveLength(1);
      const move = expectDefined(moves[0], "archived original");
      expect(fs.readFileSync(move.archivePath)).toEqual(bytes);
    }
    for (const move of target.completedMoves) {
      expect(Buffer.byteLength(path.basename(move.archivePath), "utf8")).toBeLessThanOrEqual(255);
    }
    expect(new Set(target.completedMoves.map((move) => move.archivePath)).size).toBe(
      target.completedMoves.length,
    );
    expect(target.completedMoves.filter((move) => move.sessionKey === sessionKey)).toHaveLength(2);
    if (kind === "ascii" && keyLength <= 72) {
      const transcript = expectDefined(
        target.completedMoves.find((move) => move.sourcePath === canonicalTranscriptPath),
        "short transcript archive",
      );
      expect(path.basename(transcript.archivePath)).toBe(
        `agent_main_matrix_channel_${keyTail}.${basename}.imported-${importedAt}`,
      );
    }
    expect((await importLegacyStore(store)).totals.importedTranscriptEvents).toBe(0);
    const restored = await restoreRun({
      manifestPath,
      trustedTargets: [trustedMigrationTarget(store)],
    });
    expect(restored.conflicts).toEqual([]);
    for (const [file, bytes] of originals) {
      expect(fs.readFileSync(file)).toEqual(bytes);
    }
  } finally {
    clock.mockRestore();
  }
});

it("repairs a retained receipt with an impossible 262-byte destination without losing originals", async () => {
  const store = createLegacyStore({ transcriptLines: RECOVERY_TRANSCRIPT_LINES });
  const sourcePath = fs.realpathSync.native(store.transcriptPath);
  const original = fs.readFileSync(sourcePath, "utf8");
  const move = {
    kind: "transcript",
    sessionKey: "agent:main:main",
    sourcePath,
    archivePath: archiveFile(
      path.dirname(sourcePath),
      `${"a".repeat(233)}.jsonl.imported-1788844747943`,
    ),
    artifact: {
      identity: readMigrationArtifactIdentity(sourcePath),
      classification: "imported",
      reason: "verified-import",
      dependencies: [],
      disposal: { state: "retained" },
    },
  };
  expect(Buffer.byteLength(path.basename(move.archivePath))).toBe(262);
  const receipt = {
    manifestVersion: 3,
    openClawVersion: "2026.10.8",
    runId: "session-sqlite-long-path",
    startedAt: "2026-10-08T00:00:00.000Z",
    targets: [
      {
        ...trustedMigrationTarget(store),
        storePath: fs.realpathSync.native(store.storePath),
        sqlitePath: canonicalTestPath(trustedMigrationTarget(store).sqlitePath),
        validationBeforeArchive: "passed",
        plannedMoves: [move],
        completedMoves: [],
        issues: [],
      },
    ],
  };
  const receiptPath = path.join(
    resolveSessionSqliteMigrationRunsDir(store.env),
    `${receipt.runId}.json`,
  );
  fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
  writeJson(receiptPath, receipt);
  const receiptBytes = fs.readFileSync(receiptPath, "utf8");
  expect(readSessionSqliteMigrationManifest(receiptPath)?.targets[0]?.plannedMoves).toHaveLength(1);

  expect((await runStoreDoctor(store, "dry-run")).totals.issues).toBe(0);
  expectFiles(original, sourcePath);
  const { imported, manifestPath, target } = await importManifest(store);
  expect(imported.targets[0]?.issues).toEqual([]);
  const archived = expectDefined(
    target.completedMoves.find((candidate) => candidate.sourcePath === sourcePath),
    "archived transcript",
  );
  expectFiles(original, archived.archivePath);
  expectFiles(receiptBytes, receiptPath);
  expect((await runStoreDoctor(store, "dry-run")).totals.issues).toBe(0);
  const restored = await restoreRun({
    manifestPath,
    trustedTargets: [trustedMigrationTarget(store)],
  });
  expect(restored.conflicts).toEqual([]);
  expectFiles(original, sourcePath);
});

it.each([
  ["missing row", undefined, 0, false, "sqlite_entry_missing", 0, 0],
  ["different session", "other", 2, false, "sqlite_entry_mismatch", 0, 0],
  ["short transcript", "session-1", 1, false, "sqlite_transcript_count_mismatch", 1, 0],
  ["longer transcript", "session-1", 3, false, undefined, 1, 3],
  ["missing source", "session-1", 2, true, undefined, 1, 2],
] as const)(
  "validates a %s against SQLite",
  async (
    _name,
    sessionId,
    eventCount,
    missingSource,
    issueCode,
    validatedEntries,
    validatedTranscriptEvents,
  ) => {
    const events = [
      { type: "session", id: "session-1", version: 3, timestamp: "", cwd: "" },
      messageEvent("one", "user", "source"),
      messageEvent("two", "assistant", "later", "one"),
    ];
    const store = createLegacyStore({
      transcriptLines: events.slice(0, 2).map((event) => JSON.stringify(event)),
    });
    if (sessionId) {
      await importSqliteSessionRows({
        ...sessionScope(store),
        entry: { sessionId, updatedAt: 2000 },
        readTranscriptEvents: (append) => events.slice(0, eventCount).forEach(append),
      });
    }
    if (missingSource) {
      fs.rmSync(store.transcriptPath);
    }

    const report = await runStoreDoctor(store, "validate");

    const expectedIssueCodes = [
      ...(issueCode ? [issueCode] : []),
      ...(sessionId === "session-1" && !missingSource ? ["active_sqlite_transcript_jsonl"] : []),
    ];
    expect(report.totals).toMatchObject({
      issues: expectedIssueCodes.length,
      sqliteEntries: sessionId ? 1 : 0,
      validatedEntries,
      validatedTranscriptEvents,
    });
    expect(report.targets[0]?.issues.map((issue) => issue.code)).toEqual(expectedIssueCodes);
    if (issueCode) {
      expect(report.targets[0]?.issues[0]?.sessionKey).toBe("agent:main:main");
    }
    expect(fs.existsSync(report.targets[0]?.sqlitePath ?? "")).toBe(Boolean(sessionId));
    if (eventCount === 3) {
      const imported = await importLegacyStore(store);
      expect(imported.targets[0]?.issues).toEqual([]);
      expectMissing(store.transcriptPath);
    }
  },
);

it("checkpoints bulk archive moves without per-file manifest rewrites", async () => {
  const store = createLegacyStore();
  const pointerPath = path.join(store.sessionDir, "session-1.trajectory-path.json");
  writeJson(pointerPath, {
    traceSchema: "openclaw-trajectory-pointer",
    schemaVersion: 1,
    sessionId: "session-1",
    runtimeFile: store.trajectoryPath,
  });
  const expectedPointerPath = canonicalTestPath(pointerPath);
  const expectedStorePath = fs.realpathSync.native(store.storePath);
  const sessions = JSON.parse(fs.readFileSync(store.storePath, "utf-8")) as Record<
    string,
    Record<string, unknown>
  >;
  for (let index = 0; index < 64; index += 1) {
    const sessionId = `bulk-session-${index}`;
    const sessionFile = `${sessionId}.jsonl`;
    sessions[`agent:main:bulk:${index}`] = { sessionId, updatedAt: 2000 + index };
    writeJson(path.join(store.sessionDir, sessionFile), { type: "session", sessionId });
    writePrivateFile(path.join(store.sessionDir, `orphan-${index}.jsonl`), "{}\n");
  }
  writeJson(store.storePath, sessions, 2);
  writePrivateFile(path.join(store.sessionDir, "orphan collision.jsonl"), "{}\n");
  writePrivateFile(path.join(store.sessionDir, "orphan_collision.jsonl"), "{}\n");
  const expectedSources = fs.readdirSync(store.sessionDir);
  const replaceFileAtomicSync = vi.spyOn(replaceFile, "replaceFileAtomicSync");
  const coldStorage = await import("../config/sessions/session-cold-storage.js");
  const restore = vi.spyOn(coldStorage, "restoreSessionColdTranscript");

  try {
    const { imported: report, manifest, target } = await importManifest(store);
    expect(restore).not.toHaveBeenCalled();
    const manifestWrites = replaceFileAtomicSync.mock.calls.filter(([options]) =>
      options.filePath.includes("session-sqlite-migration-runs"),
    ).length;
    const plannedUnreferencedMoves = target.plannedMoves.filter(
      (move) => move.kind === "unreferenced-jsonl",
    );

    expect(manifest).toMatchObject({ runId: report.migrationRun?.runId, manifestVersion: 3 });
    expect(target).toMatchObject({
      agentId: "main",
      storePath: expectedStorePath,
      validationBeforeArchive: "passed",
    });
    expect(target.plannedMoves.map((move) => path.basename(move.sourcePath)).toSorted()).toEqual(
      expectedSources.toSorted(),
    );
    expect(new Set(plannedUnreferencedMoves.map((move) => move.archivePath)).size).toBe(67);
    expect(target.completedMoves).toHaveLength(135);
    for (const moves of [target.plannedMoves, target.completedMoves]) {
      expect(moves.filter((move) => move.kind === "unreferenced-jsonl")).toHaveLength(67);
      expect(moves.filter((move) => move.kind === "transcript")).toHaveLength(65);
    }
    expect(manifestWrites).toBeLessThan(20);
    expect(replaceFileAtomicSync).toHaveBeenCalledWith(
      expect.objectContaining({ filePath: report.migrationRun?.manifestPath, mode: 0o600 }),
    );
    expectMissing(pointerPath);
    contains(
      report.targets[0]?.archivedTranscriptFiles.map((file) => path.basename(file)),
      expect.stringContaining("session-1.trajectory-path.json.imported-"),
    );
    containsObjects(target.plannedMoves, { kind: "trajectory", sourcePath: expectedPointerPath });
  } finally {
    restore.mockRestore();
    replaceFileAtomicSync.mockRestore();
  }
});

it("round-trips a large recovery manifest without allocating a manifest-sized string", () => {
  const store = createLegacyStore();
  const run = createSessionSqliteMigrationRun(store.env, [trustedMigrationTarget(store)]);
  const initial = JSON.stringify({
    ...run.manifest,
    targets: run.manifest.targets.map((target) => ({
      ...target,
      issues: [{ code: "import_failed", message: "x".repeat(64 * 1024) }],
    })),
  });
  const target = expectDefined(run.manifest.targets[0], "migration target");
  const sessionsDir = path.dirname(target.storePath);
  target.plannedMoves = Array.from({ length: 4096 }, (_, index) => ({
    kind: "transcript" as const,
    sessionKey: "agent:main:history:" + index,
    sourcePath: path.join(sessionsDir, "session-" + index + ".jsonl"),
    archivePath: archiveFile(sessionsDir, "session-" + index + ".jsonl.imported-1"),
  }));
  target.completedMoves = target.plannedMoves;
  target.issues = [{ code: "import_failed", message: 'Preserve "雪🦞"\\\n'.repeat(8192) }];
  const legacy = JSON.stringify(run.manifest, null, 2);
  const stringify = JSON.stringify;
  const parse = JSON.parse;
  let largestString = 0;
  let largestParsedString = 0;
  const observed = vi.spyOn(JSON, "stringify").mockImplementation((value, replacer, space) => {
    const result = stringify(value, replacer, space);
    largestString = Math.max(largestString, result?.length ?? 0);
    return result;
  });
  const parsed = vi.spyOn(JSON, "parse").mockImplementation((text, reviver) => {
    largestParsedString = Math.max(largestParsedString, text.length);
    return parse(text, reviver);
  });
  try {
    writeSessionSqliteMigrationManifest(run);
    expect(readSessionSqliteMigrationManifest(run.manifestPath)).toEqual(run.manifest);
    expect(readSessionSqliteMigrationManifestStatus(run.manifestPath)).toEqual({
      completedAt: run.manifest.completedAt,
      failedAt: run.manifest.failedAt,
      targets: [
        {
          agentId: target.agentId,
          storePath: target.storePath,
          sqlitePath: target.sqlitePath,
          issues: target.issues,
          validationBeforeArchive: target.validationBeforeArchive,
        },
      ],
    });
    expect(largestString).toBeLessThan(1024 * 1024);
    expect(largestParsedString).toBeLessThan(1024 * 1024);
  } finally {
    parsed.mockRestore();
    observed.mockRestore();
  }
  fs.writeFileSync(run.manifestPath, legacy);
  expect(readSessionSqliteMigrationManifest(run.manifestPath)).toEqual(run.manifest);
  {
    using publications = vi.spyOn(replaceFile, "replaceFileAtomicSync");
    updateMigrationManifestTarget(
      run,
      target,
      target.issues.map((issue) => ({ ...issue })),
      {
        validationBeforeArchive: target.validationBeforeArchive,
      },
    );
    expect(publications).not.toHaveBeenCalled();
    for (const issue of [
      { code: "import_failed", message: "Import interrupted" },
      { code: "archive_failed", message: "Import interrupted" },
      { code: "archive_failed", message: "Import interrupted", sessionKey: "agent:main:main" },
    ]) {
      updateMigrationManifestTarget(run, target, [issue], { validationBeforeArchive: "failed" });
      expect(readSessionSqliteMigrationManifest(run.manifestPath)).toEqual(run.manifest);
      expect(run.manifest.targets[0]).toMatchObject({
        issues: [issue],
        validationBeforeArchive: "failed",
      });
    }
  }
  for (const malformed of [
    initial + "{}",
    initial.slice(0, -1),
    initial.slice(0, -1) + ",}",
    initial.slice(0, -2) + ",]}",
    initial.slice(0, -2) + "}}",
    initial.replace('"manifestVersion":', '"manifestVersion" '),
    initial.replace(',"openClawVersion"', ' "openClawVersion"'),
    "\u00a0" + initial,
  ]) {
    fs.writeFileSync(run.manifestPath, malformed);
    expect(readSessionSqliteMigrationManifest(run.manifestPath)).toBeUndefined();
    expect(readSessionSqliteMigrationManifestStatus(run.manifestPath)).toBeUndefined();
  }
});

it("validates recovery artifacts and move relationships before returning migration status", () => {
  const store = createLegacyStore();
  const run = createSessionSqliteMigrationRun(store.env, [trustedMigrationTarget(store)]);
  const target = run.manifest.targets[0]!;
  const sourcePath = path.join(path.dirname(target.storePath), "session-1.jsonl");
  const move = {
    sourcePath,
    archivePath: archiveFile(path.dirname(target.storePath), "session-1.jsonl"),
    kind: "transcript" as const,
    artifact: {
      identity: { dev: "1", ino: "1", mtimeNs: "1", size: 0, sha256: "0".repeat(64) },
      classification: "imported" as const,
      reason: "verified transcript",
      dependencies: [sourcePath],
      disposal: { state: "retained" as const },
    },
  };
  target.plannedMoves = [move];
  target.completedMoves = [move];
  run.manifest.completedAt = run.manifest.startedAt;
  for (const manifestVersion of [1, 3] as const) {
    const { manifestVersion: _version, ...rest } = run.manifest;
    fs.writeFileSync(run.manifestPath, JSON.stringify({ ...rest, manifestVersion }));
    expect(readSessionSqliteMigrationManifestStatus(run.manifestPath)).toMatchObject({
      completedAt: run.manifest.startedAt,
      targets: [{ agentId: "main", issues: [] }],
    });
  }
  for (const invalid of [
    {
      ...move,
      artifact: {
        ...move.artifact,
        identity: { ...move.artifact.identity, sha256: "invalid" },
      },
    },
    {
      ...move,
      artifact: {
        ...move.artifact,
        dependencies: [path.join(store.tempDir, "outside.jsonl")],
      },
    },
  ]) {
    fs.writeFileSync(
      run.manifestPath,
      JSON.stringify({ ...run.manifest, targets: [{ ...target, plannedMoves: [invalid] }] }),
    );
    expect(readSessionSqliteMigrationManifestStatus(run.manifestPath)).toBeUndefined();
  }
  fs.writeFileSync(
    run.manifestPath,
    JSON.stringify({ ...run.manifest, targets: [{ ...target, plannedMoves: [] }] }),
  );
  expect(readSessionSqliteMigrationManifestStatus(run.manifestPath)).toBeUndefined();
});

it.each(["outside archive", "untrusted target"] as const)(
  "rejects a restore manifest with %s",
  async (fault) => {
    const { store, manifestPath, target, manifest } = await createImportedManifest();
    const outsideSessionsDir = path.join(store.tempDir, "outside-agent", "sessions");
    const outsideSourcePath =
      fault === "untrusted target"
        ? path.join(outsideSessionsDir, "outside.jsonl")
        : path.join(store.tempDir, "outside-source.jsonl");
    const outsideArchivePath =
      fault === "untrusted target"
        ? archiveFile(outsideSessionsDir, "outside.jsonl.imported-1")
        : path.join(store.tempDir, "outside-archive.jsonl");
    fs.mkdirSync(path.dirname(outsideArchivePath), { recursive: true });
    writePrivateFile(outsideArchivePath, '{"type":"outside"}\n');
    const move = {
      archivePath: outsideArchivePath,
      sourcePath: outsideSourcePath,
      kind: "transcript" as const,
    };
    if (fault === "untrusted target") {
      target.storePath = path.join(outsideSessionsDir, "sessions.json");
    }
    target.plannedMoves = [move];
    target.completedMoves = [move];
    writeManifest(manifestPath, manifest);
    const restore = await restoreRun({
      manifestPath,
      trustedTargets: [trustedMigrationTarget(store)],
    });
    expect(restore).toMatchObject({
      restoredFiles: [],
      skippedFiles: [],
      conflicts: [
        {
          archivePath: manifestPath,
          sourcePath: manifestPath,
          reason:
            fault === "untrusted target"
              ? "manifest does not match a trusted session target"
              : "manifest is missing or unreadable",
        },
      ],
    });
    expectMissing(outsideSourcePath);
    expectPresent(outsideArchivePath);
  },
);

it("rejects migration sources outside the target sessions directory", () => {
  const store = createLegacyStore();
  const outsideSourcePath = path.join(store.tempDir, "outside-source.jsonl");
  const archivePath = archiveFile(store.sessionDir, "outside-source.jsonl.imported-1");
  writePrivateFile(outsideSourcePath, '{"type":"outside"}\n');

  expect(() =>
    assertSafeSessionSqliteMigrationMove(
      { archivePath, kind: "transcript", sourcePath: outsideSourcePath },
      trustedMigrationTarget(store),
    ),
  ).toThrow("Migration source is outside the target sessions directory");
  expectPresent(outsideSourcePath);
});

it("rejects recovery manifests with a rewritten SQLite path", async () => {
  const { store, manifestPath, manifest, target } = await createImportedManifest();
  const outsideSqlitePath = path.join(store.tempDir, "outside.sqlite");
  manifest.failedAt = "2030-01-01T00:00:00.000Z";
  target.issues = [{ code: "startup_failure", message: "failed after archive" }];
  target.sqlitePath = outsideSqlitePath;
  writeManifest(manifestPath, manifest);

  const recover = await runStoreDoctor(store, "recover");

  expect(recover.migrationRun).toBeUndefined();
  expect(recover.targets[0]?.issues[0]?.code).toBe("recover_manifest_missing");
  expectMissing(outsideSqlitePath);
});
it.each([
  { archive: "different", existing: false },
  { archive: "different", existing: true },
  { archive: "identical", existing: true },
  { archive: "missing", existing: true },
])(
  "imports a V2 index with $archive archive (existing: $existing)",
  async ({ archive, existing }) => {
    const store = createLegacyStore({
      transcriptLines: RECOVERY_TRANSCRIPT_LINES,
      entryOverrides: { label: "Legacy metadata" },
    });
    const scope = sessionScope(store);
    if (existing) {
      await upsertEntry(scope, {
        sessionId: "session-1",
        updatedAt: 3000,
        label: "Current SQLite metadata",
      });
    }
    const currentIndex = fs.readFileSync(store.storePath, "utf8");
    const archivePath = archiveFile(store.sessionDir, "sessions.json.legacy.1785542400000");
    const archivedIndex =
      archive === "identical"
        ? currentIndex
        : JSON.stringify({ "agent:main:old": { sessionId: "older-session", updatedAt: 1 } });
    fs.mkdirSync(path.dirname(archivePath), { recursive: true });
    if (archive !== "missing") {
      fs.writeFileSync(archivePath, archivedIndex);
    }
    const move = { archivePath, sourcePath: store.storePath, kind: "legacy-store" };
    const receipt = {
      manifestVersion: 2,
      openClawVersion: "2026.8.1-beta.1",
      runId: "session-sqlite-1785542400000-pre-artifact",
      startedAt: "2026-08-01T00:00:00.000Z",
      completedAt: "2026-08-01T00:00:01.000Z",
      targets: [
        {
          ...trustedMigrationTarget(store),
          plannedMoves: [move],
          completedMoves: [move],
          validationBeforeArchive: "passed",
          issues: [],
        },
      ],
    };
    const manifestPath = path.join(
      resolveSessionSqliteMigrationRunsDir(store.env),
      `${receipt.runId}.json`,
    );
    fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
    const receiptBytes = JSON.stringify(receipt);
    fs.writeFileSync(manifestPath, receiptBytes);

    const imported = await importLegacyStore(store);

    expect(imported.targets.flatMap((target) => target.issues)).toEqual([]);
    expect(readManifest(imported.migrationRun?.manifestPath).completedAt).toBeDefined();
    expect(loadSessionEntry(scope)).toMatchObject({
      sessionId: "session-1",
      label: existing && archive !== "different" ? "Current SQLite metadata" : "Legacy metadata",
    });
    const currentArchive = expectDefined(
      imported.targets[0]?.archivedLegacyStoreFiles?.[0],
      "verified current index archive",
    );
    expect(currentArchive).not.toBe(archivePath);
    expectFiles(currentIndex, currentArchive);
    if (archive !== "missing") {
      expectFiles(archivedIndex, archivePath);
    } else {
      expectMissing(archivePath);
    }
    expectFiles(receiptBytes, manifestPath);
    expect(() => assertMigrated({ cfg: {}, env: store.env })).not.toThrow();
  },
);
