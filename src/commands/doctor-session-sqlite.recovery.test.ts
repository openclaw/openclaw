import fs from "node:fs";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, vi } from "vitest";
import { upsertSessionEntryCore as upsertEntry } from "../config/sessions/session-accessor.sqlite-entry.js";
import { importSqliteSessionRows } from "../config/sessions/session-accessor.sqlite-import.test-support.js";
import { loadTranscriptEventsSync as readEvents } from "../config/sessions/session-accessor.sqlite-read.js";
import { assertSessionStoreMigrationComplete as assertMigrated } from "../config/sessions/startup-migration.js";
import * as nodeSqlite from "../infra/node-sqlite.js";
import { isSessionSqliteMigrationWarning } from "../infra/session-sqlite-migration-issues.js";
import { createTranscriptEventReader } from "../infra/session-sqlite-migration-readers.js";
import {
  messageEvent,
  writePrivateFile,
  runStoreDoctor,
  sessionScope,
} from "./doctor-session-sqlite.fixtures.test-support.js";
import {
  expectMissing,
  expectFiles,
  containsObjects,
} from "./doctor-session-sqlite.publication-spies.test-support.js";
import {
  importLegacyStore,
  readMigrationManifest as readManifest,
  useDoctorSessionSqliteTestFixture,
} from "./doctor-session-sqlite.test-support.js";

const { createLegacyStore } = useDoctorSessionSqliteTestFixture();

describe("runDoctorSessionSqlite", () => {
  it.each(["fresh", "prefix", "complete", "unindexed"] as const)(
    "archives redundant session headers after a %s import",
    async (state) => {
      const header = {
        type: "session",
        version: 3,
        id: "session-1",
        cwd: "/fixture",
        timestamp: "2026-09-01T00:00:05Z",
      };
      const lines = [
        header,
        messageEvent("one", "user", "first"),
        { ...header, timestamp: "2026-09-01T00:00:00Z" },
        messageEvent("two", "assistant", "second", "one"),
      ].map((event) => JSON.stringify(event));
      const store = createLegacyStore({ transcriptLines: lines });
      const original = fs.readFileSync(store.transcriptPath);
      if (state === "unindexed") {
        fs.writeFileSync(store.storePath, "{}\n");
      }
      const scope = {
        ...sessionScope(store),
        sessionKey: state === "unindexed" ? "agent:main:recovered:session-1" : "agent:main:main",
      };
      if (state === "prefix" || state === "complete") {
        const prefix = path.join(store.tempDir, "prefix.jsonl");
        fs.writeFileSync(
          prefix,
          `${(state === "prefix" ? lines.slice(0, 2) : lines).join("\n")}\n`,
        );
        await importSqliteSessionRows({
          ...scope,
          entry: { sessionId: "session-1", updatedAt: 2000 },
          readTranscriptEvents: createTranscriptEventReader(prefix, "session-1"),
        });
        const validation = await runStoreDoctor(store, "validate");
        expect(
          validation.targets[0]?.issues.some(
            (issue) => issue.code === "sqlite_transcript_count_mismatch",
          ),
        ).toBe(state === "prefix");
      }

      const report = await importLegacyStore(store);
      expect(report.targets[0]?.issues).toEqual([]);
      expect(report.totals).toMatchObject({
        archivedLegacyStoreFiles: 1,
        archivedTranscriptFiles: 2,
      });
      const manifest = readManifest(report.migrationRun?.manifestPath);
      expect(manifest.targets[0]?.validationBeforeArchive).toBe("passed");
      const archived = expectDefined(
        manifest.targets[0]?.completedMoves.find((move) => move.kind === "transcript"),
        "archived transcript",
      );
      expectFiles(original, archived.archivePath);
      expectMissing(store.storePath);
      expectMissing(store.transcriptPath);
      expect(readEvents(scope)).toMatchObject([header, { id: "one" }, { id: "two" }]);
      expect(() => assertMigrated({ cfg: {}, env: store.env, operation: "doctor" })).not.toThrow();
    },
  );

  it.each(
    [{ cwd: "/other" }, { version: 2 }, { extra: "different" }].flatMap((difference) =>
      [false, true].map((unindexed) => ({ difference, unindexed })),
    ),
  )("retains a conflicting same-id session header (%j)", async ({ difference, unindexed }) => {
    const header = {
      type: "session",
      version: 3,
      id: "session-1",
      cwd: "/fixture",
      timestamp: "",
    };
    const store = createLegacyStore({
      transcriptLines: [
        JSON.stringify(header),
        JSON.stringify(messageEvent("one", "user", "first")),
        JSON.stringify({ ...header, ...difference }),
      ],
    });
    if (unindexed) {
      fs.writeFileSync(store.storePath, "{}\n");
    }
    const original = fs.readFileSync(store.transcriptPath);
    const report = await importLegacyStore(store);
    containsObjects(report.targets[0]?.issues, {
      code: unindexed ? "historical_transcript_deferred" : "sqlite_transcript_count_mismatch",
    });
    let retainedTranscriptPath = store.transcriptPath;
    if (unindexed) {
      const archive = expectDefined(
        readManifest(report.migrationRun?.manifestPath).targets[0]?.completedMoves.find(
          (move) => move.sourcePath === store.transcriptPath,
        ),
        "protected conflicting transcript",
      );
      expect(archive.artifact?.classification).toBe("protected");
      retainedTranscriptPath = archive.archivePath;
    } else {
      expect(
        readManifest(report.migrationRun?.manifestPath).targets[0]?.validationBeforeArchive,
      ).toBe("failed");
      expect(report.totals.archivedLegacyStoreFiles).toBe(0);
      expect(fs.existsSync(store.storePath)).toBe(true);
    }
    expectFiles(original, retainedTranscriptPath);
  });

  it.each(["orphaned", "rename-failure"] as const)(
    "recovers the complete SQLite file set (%s)",
    async (state) => {
      const { sqlitePath, recover } = createRecoveryStore();
      const files = new Map([
        [sqlitePath, "not a sqlite database\n"],
        [`${sqlitePath}-wal`, "wal"],
        [`${sqlitePath}-shm`, "shm"],
        [`${sqlitePath}-journal`, "journal"],
      ]);
      if (state === "orphaned") {
        files.delete(sqlitePath);
        files.delete(`${sqlitePath}-shm`);
      }
      for (const [file, contents] of files) {
        writePrivateFile(file, contents);
      }
      const rename = fs.renameSync;
      let calls = 0;
      const spy =
        state === "rename-failure"
          ? vi.spyOn(fs, "renameSync").mockImplementation((source, destination) => {
              if (++calls === 2) {
                throw new Error("forced corrupt recovery rename failure");
              }
              rename(source, destination);
            })
          : undefined;
      let report;
      try {
        report = await recover();
      } finally {
        spy?.mockRestore();
      }
      if (state === "rename-failure") {
        expect(report.totals.issues).toBe(1);
        expect(report.targets[0]?.corruptRecovery).toBeUndefined();
        expect(report.targets[0]?.issues[0]).toMatchObject({
          code: "sqlite_corrupt_recovery_failed",
          message: expect.stringContaining("forced corrupt recovery rename failure"),
        });
        for (const [file, contents] of files) {
          expectFiles(contents, file);
        }
        expect(
          fs.readdirSync(path.dirname(sqlitePath)).filter((entry) => entry.includes(".corrupt-")),
        ).toEqual([]);
      } else {
        expect(report.totals.issues).toBe(0);
        expect(report.targets[0]?.corruptRecovery?.movedFiles).toHaveLength(files.size);
        expect(report.targets[0]?.corruptRecovery?.skippedFiles).toEqual(
          state === "orphaned" ? [sqlitePath, `${sqlitePath}-shm`] : [],
        );
        for (const file of files.keys()) {
          expectMissing(file);
          expect(
            report.targets[0]?.corruptRecovery?.movedFiles.some((moved) =>
              moved.startsWith(`${file}.corrupt-`),
            ),
          ).toBe(true);
        }
      }
    },
  );

  it("recovers a zero-length agent database when no sidecar holds data", async () => {
    const { sqlitePath, recover } = createRecoveryStore();
    writePrivateFile(sqlitePath, "");
    const report = await recover();
    expect(report.totals.issues).toBe(0);
    expect(report.targets[0]?.corruptRecovery?.movedFiles).toEqual([
      expect.stringMatching(
        new RegExp(`^${sqlitePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.corrupt-`),
      ),
    ]);
    expectMissing(sqlitePath);
    expect(
      fs.readdirSync(path.dirname(sqlitePath)).filter((entry) => entry.includes(".corrupt-")),
    ).toHaveLength(1);
  });

  it.each(["-wal", "-shm"] as const)(
    "recovers a zero-length agent database with empty %s sidecars",
    async (suffix) => {
      const { sqlitePath, recover } = createRecoveryStore();
      const sidecarPath = `${sqlitePath}${suffix}`;
      writePrivateFile(sqlitePath, "");
      writePrivateFile(sidecarPath, "");
      const report = await recover();
      expect(report.totals.issues).toBe(0);
      expect(report.targets[0]?.corruptRecovery?.movedFiles).toHaveLength(2);
      expectMissing(sqlitePath);
      expectMissing(sidecarPath);
      expect(
        report.targets[0]?.corruptRecovery?.movedFiles.some((moved) =>
          moved.startsWith(`${sidecarPath}.corrupt-`),
        ),
      ).toBe(true);
    },
  );

  it("recovers a zero-length agent database with a non-empty -shm sidecar and no data sidecar", async () => {
    const { sqlitePath, recover } = createRecoveryStore();
    writePrivateFile(sqlitePath, "");
    writePrivateFile(`${sqlitePath}-shm`, "shared memory index");
    const report = await recover();
    expect(report.totals.issues).toBe(0);
    expect(report.targets[0]?.corruptRecovery?.movedFiles).toHaveLength(2);
    expectMissing(sqlitePath);
    expectMissing(`${sqlitePath}-shm`);
  });

  it.each(["-wal", "-journal"] as const)(
    "refuses to move a zero-length agent database with a non-empty %s sidecar",
    async (suffix) => {
      const { sqlitePath, recover } = createRecoveryStore();
      writePrivateFile(sqlitePath, "");
      const sidecarPath = `${sqlitePath}${suffix}`;
      writePrivateFile(sidecarPath, "recoverable sidecar bytes");
      const report = await recover();
      expect(report.totals.issues).toBe(1);
      expect(report.targets[0]?.corruptRecovery).toBeUndefined();
      expect(report.targets[0]?.issues[0]).toMatchObject({
        code: "sqlite_empty_database_sidecars_present",
        message: expect.stringContaining(sidecarPath),
      });
      expect(report.targets[0]?.issues[0]?.message).toContain(
        "Preserve and back up the current file set",
      );
      expect(report.targets[0]?.issues[0]?.message).toContain(
        "restore a verified matching database and sidecar set together",
      );
      expect(fs.readFileSync(sqlitePath)).toEqual(Buffer.alloc(0));
      expect(fs.readFileSync(sidecarPath, "utf8")).toBe("recoverable sidecar bytes");
      expect(
        fs.readdirSync(path.dirname(sqlitePath)).filter((entry) => entry.includes(".corrupt-")),
      ).toEqual([]);
    },
  );

  it.each(["directory", "maintenance", "inspection"] as const)(
    "preserves recovery state when inspection fails (%s)",
    async (failure) => {
      const { sqlitePath, recover } = createRecoveryStore();
      if (failure === "directory") {
        fs.mkdirSync(sqlitePath, { recursive: true });
      } else {
        writePrivateFile(sqlitePath, "not a sqlite database\n");
      }
      const openDatabase = nodeSqlite.openNodeSqliteDatabase;
      const spy =
        failure === "directory"
          ? undefined
          : vi
              .spyOn(nodeSqlite, "openNodeSqliteDatabase")
              .mockImplementation((pathname, options) => {
                if (
                  failure === "maintenance" ||
                  path.basename(pathname) === path.basename(sqlitePath)
                ) {
                  throw new Error("node:sqlite unavailable");
                }
                return openDatabase(pathname, options);
              });
      try {
        const recovery = recover();
        if (failure === "maintenance") {
          await expect(recovery).rejects.toThrow(
            "failed to acquire agent database maintenance lease",
          );
          expect(fs.readFileSync(sqlitePath, "utf8")).toBe("not a sqlite database\n");
          return;
        }
        const report = await recovery;
        expect(report.totals.issues).toBe(1);
        expect(report.targets[0]?.corruptRecovery).toBeUndefined();
        expect(report.targets[0]?.issues[0]?.code).toBe("sqlite_recovery_inspect_failed");
        if (failure === "directory") {
          expect(fs.statSync(sqlitePath).isDirectory()).toBe(true);
        } else {
          expect(report.targets[0]?.issues[0]?.message).toContain("node:sqlite unavailable");
          expect(fs.existsSync(sqlitePath)).toBe(true);
        }
      } finally {
        spy?.mockRestore();
      }
    },
  );

  it("does not truncate existing SQLite transcript rows when re-importing a duplicate fragment", async () => {
    const store = createLegacyStore({
      transcriptLines: [
        '{"type":"session","sessionId":"session-1"}',
        '{"type":"message","id":"msg-1","message":{"role":"user","content":"first"}}',
        '{"type":"message","id":"msg-2","message":{"role":"assistant","content":"second"}}',
      ],
    });

    await importLegacyStore(store);
    writePrivateFile(
      store.transcriptPath,
      '{"type":"message","id":"msg-2","message":{"role":"assistant","content":"second"}}\n',
    );
    writePrivateFile(store.trajectoryPath, `${JSON.stringify({ type: "trajectory" })}\n`);

    const report = await importLegacyStore(store);

    expect(report.totals).toMatchObject({
      archivedTranscriptFiles: 0,
      importedEntries: 0,
      importedTranscriptEvents: 0,
      issues: 0,
    });
    expect(readEvents(sessionScope(store))).toHaveLength(3);
  });

  it("reports malformed transcripts while importing an entry with an existing prefix", async () => {
    const store = createLegacyStore({
      agentDirName: "token=supersecret",
      transcriptLines: ['{"type":"session","sessionId":"session-1"}', "{bad"],
    });
    const original = fs.readFileSync(store.transcriptPath);

    await importSqliteSessionRows({
      ...sessionScope(store, "token-supersecret"),
      entry: { sessionId: "session-1", updatedAt: 2000 },
      readTranscriptEvents: createTranscriptEventReader(store.transcriptPath, "session-1", true),
    });

    const report = await importLegacyStore(store);
    const inspect = await runStoreDoctor(store, "inspect");
    expect(report.totals).toMatchObject({
      issues: 1,
      archivedTranscriptFiles: 2,
      archivedUnreferencedJsonlFiles: 1,
      importedEntries: 1,
      importedTranscriptEvents: 0,
      sqliteEntries: 1,
      unreferencedJsonlFiles: 0,
    });
    expect(report.targets[0]?.issues[0]?.code).toBe("transcript_malformed");
    expect(report.targets[0]?.issues.every(isSessionSqliteMigrationWarning)).toBe(true);
    expectMissing(store.transcriptPath);
    expectMissing(store.unreferencedJsonlPath);
    expect(inspect.totals.sqliteEntries).toBe(1);
    expect(readEvents(sessionScope(store, "token-supersecret"))).toHaveLength(1);
    const manifest = readManifest(report.migrationRun?.manifestPath);
    const transcriptMove = expectDefined(
      manifest.targets[0]?.completedMoves.find((move) => move.kind === "transcript"),
      "protected malformed transcript archive",
    );
    expect(transcriptMove.artifact?.classification).toBe("protected");
    expectFiles(original, transcriptMove.archivePath);
    expect(
      manifest.targets[0]?.completedMoves.some((move) => move.kind === "unreferenced-jsonl"),
    ).toBe(true);
    expect(manifest.failedAt).toBeUndefined();
    expect(manifest.failureReports).toBeUndefined();
    expect(report.migrationRun?.failureReportMarkdownPath).toBeUndefined();
    expect(() => assertMigrated({ cfg: {}, env: store.env, operation: "doctor" })).not.toThrow();
  });

  it("reports malformed selected legacy transcripts during validation", async () => {
    const store = createLegacyStore({ transcriptLines: ['{"type":"session"}', "{bad"] });
    await upsertEntry(sessionScope(store), { sessionId: "session-1", updatedAt: 2000 });

    const report = await runStoreDoctor(store, "validate");

    expect(report.totals).toMatchObject({
      issues: 2,
      sqliteEntries: 1,
      validatedEntries: 1,
      validatedTranscriptEvents: 0,
    });
    expect(report.targets[0]?.issues[0]).toMatchObject({
      code: "transcript_malformed",
      sessionKey: "agent:main:main",
    });
  });
});

function createRecoveryStore() {
  const store = createLegacyStore();
  const sqlitePath = path.join(store.stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  fs.mkdirSync(path.dirname(sqlitePath), { recursive: true });
  return {
    sqlitePath,
    recover: () => runStoreDoctor(store, "recover"),
  };
}
