import fs from "node:fs/promises";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import { SessionManager } from "../agents/sessions/session-manager.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { loadSessionEntry, replaceSessionEntrySync } from "../config/sessions/session-accessor.js";
import { readSessionTranscriptBoundedMessageTailPage } from "../config/sessions/session-accessor.sqlite-active-events.js";
import { readTranscriptEventRows } from "../config/sessions/session-accessor.sqlite-read.js";
import * as transcriptOwner from "../config/sessions/session-accessor.sqlite-transcript-store.js";
import { appendTranscriptEventsInTransaction } from "../config/sessions/session-accessor.sqlite-transcript-store.js";
import { iterateSessionColdRecords } from "../config/sessions/session-cold-storage-chunks.js";
import { resolveSessionColdArchivePath } from "../config/sessions/session-cold-storage-codec.js";
import * as mutationOwner from "../config/sessions/session-cold-storage-mutation.js";
import { readSessionColdTranscript } from "../config/sessions/session-cold-storage-state.js";
import { runSessionColdStorageMaintenance } from "../config/sessions/session-cold-storage.js";
import {
  createSessionColdStorageFixture,
  currentId,
  historicalId,
  maintenanceConfig,
  setTranscriptActivity,
} from "../config/sessions/session-cold-storage.test-support.js";
import { waitForSessionTranscriptIndexReconcile } from "../config/sessions/session-transcript-reconcile.js";
import * as historyReaders from "../config/sessions/session-transcript-worker-readers.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { createSqliteReadOnlyWorkerScope } from "../infra/sqlite-readonly-worker-context.js";
import { createDeferredCore } from "../shared/deferred.js";
import { withArtifactPreservingStateReads } from "../state/artifact-preserving-state-reads.js";
import type { DB } from "../state/openclaw-agent-db.generated.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../state/openclaw-agent-db.js";
import { createOpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-db-async-lifecycle.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { repairSessionLegacyWorkerPrompts } from "./doctor-session-legacy-worker-prompts.js";
import { createLegacyWorkerPromptFixture } from "./doctor-session-legacy-worker-prompts.test-support.js";
import { planDoctorStartupMigrations } from "./doctor-startup-migrations.js";

afterEach(() => vi.restoreAllMocks());

it.each(["sqlite", "file"] as const)(
  "repairs only affected cold %s history and retains a self-contained original backup",
  async (storage) => {
    await withOpenClawTestState(
      { label: `legacy-worker-cold-${storage}`, scenario: "minimal" },
      async (state) => {
        const fixture = await createSessionColdStorageFixture(state.statePath("cold.sqlite"));
        const cfg = { ...maintenanceConfig(fixture.options.path), plugins: { enabled: false } };
        setRuntimeConfigSnapshot(cfg);
        const scope = { ...fixture.scope, env: state.env };
        const { user, metadata, events } = createLegacyWorkerPromptFixture({
          text: "Describe the attachment.",
          imageData: "image-bytes",
          parentId: "history-assistant",
        });
        runOpenClawAgentWriteTransaction(
          (database) => appendTranscriptEventsInTransaction(database, scope, events),
          fixture.options,
        );
        await waitForSessionTranscriptIndexReconcile(fixture.options);
        replaceSessionEntrySync(scope, { sessionId: currentId, updatedAt: 1, archivedAt: 100 });
        setTranscriptActivity(fixture.options, historicalId);
        setTranscriptActivity(fixture.options, currentId);
        const database = () => openOpenClawAgentDatabase(fixture.options);
        const canonical = readTranscriptEventRows(database(), historicalId);
        const entry = loadSessionEntry(scope);
        const history = () =>
          readSessionTranscriptBoundedMessageTailPage(scope, {
            maxMessages: 10,
            maxBytes: 1_000_000,
            offset: 0,
          });
        const generation = history().snapshot.generation;
        const archiveResult = await runSessionColdStorageMaintenance({ config: cfg });
        expect(archiveResult.archivedTranscripts).toBe(2);
        const affectedArchive = readSessionColdTranscript(fixture.database(), historicalId)!;
        const unaffectedArchive = readSessionColdTranscript(fixture.database(), currentId)!;
        const files = await Promise.all(
          [affectedArchive, unaffectedArchive].map(async (archive) => {
            const file = resolveSessionColdArchivePath(scope.storePath, archive.archive_name);
            return { archive, file, bytes: await fs.readFile(file) };
          }),
        );
        if (storage === "sqlite") {
          runOpenClawAgentWriteTransaction(({ db }) => {
            const query = getNodeSqliteKysely<DB>(db);
            for (const { archive, bytes } of files) {
              executeSqliteQuerySync(
                db,
                query
                  .updateTable("session_transcript_cold_archives")
                  .set({ storage: "sqlite", archive_blob: bytes })
                  .where("session_id", "=", archive.session_id),
              );
            }
          }, fixture.options);
          await Promise.all(files.map(({ file }) => fs.unlink(file)));
        }
        runOpenClawAgentWriteTransaction(({ db }) => {
          executeSqliteQuerySync(
            db,
            getNodeSqliteKysely<DB>(db)
              .deleteFrom("transcript_events")
              .where("session_id", "=", historicalId),
          );
        }, fixture.options);
        const coldState = fixture.snapshot();
        const coldArchives = [historicalId, currentId].map((id) =>
          readSessionColdTranscript(fixture.database(), id),
        );
        const originalRecords = [
          ...iterateSessionColdRecords(fixture.database(), scope.storePath, coldArchives[0]!),
        ];
        const unaffectedRecords = [
          ...iterateSessionColdRecords(fixture.database(), scope.storePath, coldArchives[1]!),
        ];
        const backups = async () =>
          (await fs.readdir(path.dirname(database().path))).filter((name) =>
            name.startsWith("openclaw-transcript-directives-recovery-"),
          );
        if (storage === "file") {
          const { file, bytes } = files[0]!;
          await fs.writeFile(file, Buffer.alloc(bytes.length));
          try {
            const refused = await withArtifactPreservingStateReads(() =>
              planDoctorStartupMigrations({ cfg, env: state.env }),
            );
            const migration = refused.find((item) => item.id === "session-legacy-worker-prompts")!;
            expect(migration.pending).toBe("work");
            await expect(migration.apply()).rejects.toThrow();
            expect(fixture.snapshot()).toEqual(coldState);
            expect(await backups()).toEqual([]);
          } finally {
            await fs.writeFile(file, bytes);
          }
        }
        const owners = await withArtifactPreservingStateReads(() =>
          planDoctorStartupMigrations({ cfg, env: state.env }),
        );
        const owner = owners.find((migration) => migration.id === "session-legacy-worker-prompts")!;
        expect(owner.pending).toBe("work");
        expect(owner.databasePaths).toEqual([database().path]);
        expect(fixture.snapshot()).toEqual(coldState);
        expect(
          [historicalId, currentId].map((id) => readSessionColdTranscript(fixture.database(), id)),
        ).toEqual(coldArchives);
        expect(await backups()).toEqual([]);
        const result = await owner.apply();
        expect(result.warnings).toEqual([]);
        expect(readSessionColdTranscript(fixture.database(), historicalId)).toBeUndefined();
        expect(readSessionColdTranscript(fixture.database(), currentId)).toEqual(coldArchives[1]);
        expect([
          ...iterateSessionColdRecords(fixture.database(), scope.storePath, coldArchives[1]!),
        ]).toEqual(unaffectedRecords);
        expect(loadSessionEntry(scope)).toEqual(entry);
        const backupDirectories = await backups();
        expect(backupDirectories).toHaveLength(1);
        if (storage === "file") {
          for (const { file, bytes } of files) {
            expect(await fs.readFile(file)).toEqual(bytes);
            await fs.unlink(file);
          }
        }
        try {
          const backupPath = path.join(
            path.dirname(database().path),
            backupDirectories[0]!,
            "database.sqlite",
          );
          using backup = openNodeSqliteDatabase(backupPath, { readOnly: true });
          const original = readSessionColdTranscript(backup, historicalId)!;
          expect(original.storage).toBe("sqlite");
          expect([...iterateSessionColdRecords(backup, backupPath, original)]).toEqual(
            originalRecords,
          );
          expect([
            ...iterateSessionColdRecords(
              backup,
              backupPath,
              readSessionColdTranscript(backup, currentId)!,
            ),
          ]).toEqual(unaffectedRecords);
        } finally {
          if (storage === "file") {
            await Promise.all(files.map(({ file, bytes }) => fs.writeFile(file, bytes)));
          }
        }
        await waitForSessionTranscriptIndexReconcile(fixture.options);
        const repaired = readTranscriptEventRows(database(), historicalId);
        expect(repaired.map(({ seq }) => seq)).toEqual(canonical.map(({ seq }) => seq));
        expect(repaired.slice(0, 3)).toEqual(canonical.slice(0, 3));
        const after = history();
        expect(after.snapshot.generation).not.toBe(generation);
        expect(
          after.events.find(({ event }) => isRecord(event) && event.id === "legacy-user")?.event,
        ).toEqual({
          ...user,
          message: { ...user.message, __openclaw: metadata },
        });
        const manager = await SessionManager.openModelContextAsync(scope);
        expect(manager.buildSessionContext().messages).toContainEqual({
          ...user.message,
          __openclaw: metadata,
        });
        const repeated = await planDoctorStartupMigrations({ cfg, env: state.env });
        const repeatOwner = repeated.find((migration) => migration.id === owner.id)!;
        expect(repeatOwner.pending).toBe("none");
        expect(await repeatOwner.apply()).toMatchObject({ changes: [], warnings: [] });
        expect(readTranscriptEventRows(database(), historicalId)).toEqual(repaired);
        expect(history().snapshot.generation).toBe(after.snapshot.generation);
        expect(readSessionColdTranscript(fixture.database(), currentId)).toEqual(coldArchives[1]);
        expect(loadSessionEntry(scope)).toEqual(entry);
        expect(await backups()).toEqual(backupDirectories);
      },
    );
  },
);

it("cancels cold repair during queued metadata before restore admission", async () => {
  await withOpenClawTestState(
    { label: "legacy-worker-cold-cancel", scenario: "minimal" },
    async (state) => {
      const fixture = await createSessionColdStorageFixture(state.statePath("cold.sqlite"));
      const cfg = { ...maintenanceConfig(fixture.options.path), plugins: { enabled: false } };
      setRuntimeConfigSnapshot(cfg);
      const scope = { ...fixture.scope, env: state.env };
      const legacy = createLegacyWorkerPromptFixture({
        text: "Retain cold instructions.",
        parentId: "history-assistant",
      });
      runOpenClawAgentWriteTransaction(
        (database) => appendTranscriptEventsInTransaction(database, scope, legacy.events),
        fixture.options,
      );
      await waitForSessionTranscriptIndexReconcile(fixture.options);
      setTranscriptActivity(fixture.options, historicalId);
      expect((await runSessionColdStorageMaintenance({ config: cfg })).archivedTranscripts).toBe(1);
      runOpenClawAgentWriteTransaction(({ db }) => {
        executeSqliteQuerySync(
          db,
          getNodeSqliteKysely<DB>(db)
            .deleteFrom("transcript_events")
            .where("session_id", "=", historicalId),
        );
      }, fixture.options);
      const before = fixture.snapshot();
      const archive = readSessionColdTranscript(fixture.database(), historicalId)!;
      expect(archive).toBeDefined();
      const archiveFile = resolveSessionColdArchivePath(scope.storePath, archive.archive_name);
      const archiveBytes = await fs.readFile(archiveFile);
      const mutation = vi.spyOn(mutationOwner, "runColdMutation");
      const rewrite = vi.spyOn(transcriptOwner, "updateSqliteTranscriptEventJsonInTransaction");
      const entered = createDeferredCore();
      const release = createDeferredCore();
      let metadataReads = 0;
      const createReaders = historyReaders.createSessionHistoryWorkerReaders;
      vi.spyOn(historyReaders, "createSessionHistoryWorkerReaders").mockImplementation(
        (...args) => {
          const readers = createReaders(...args);
          const read = readers.readColdMetadata.bind(readers);
          vi.spyOn(readers, "readColdMetadata").mockImplementation(async (...values) => {
            const metadata = await read(...values);
            if (values[0].sessionId === historicalId) {
              metadataReads += 1;
              if (metadataReads === 2) {
                entered.resolve();
                await release.promise;
              }
            }
            return metadata;
          });
          return readers;
        },
      );
      const controller = new AbortController();
      const refusal = new Error("cold repair cancelled before restore admission");
      const stateOwnerPath = resolveOpenClawStateSqlitePath(state.env);
      let admissionChecks = 0;
      const maintenance = createOpenClawDatabaseMaintenanceScope({
        assertOwnerCurrent: () => {},
        assertDatabaseAccess: (databasePath) => {
          if (databasePath !== stateOwnerPath) {
            throw new Error("Unexpected fixture state database");
          }
          admissionChecks += 1;
        },
      });
      const inspection = createSqliteReadOnlyWorkerScope({
        signal: controller.signal,
        deadlineOwnedByCaller: true,
      });
      let settled = false;
      const completed = maintenance
        .run(() =>
          inspection.run(() =>
            repairSessionLegacyWorkerPrompts({ cfg, env: state.env, shouldRepair: true }),
          ),
        )
        .then(
          () => ({ rejected: false }),
          (error: unknown) => ({ rejected: true, error }),
        )
        .finally(() => {
          settled = true;
        });
      try {
        await Promise.race([
          entered.promise,
          completed.then(() => {
            throw new Error("Queued cold metadata was not reached");
          }),
        ]);
        expect(metadataReads).toBe(2);
        expect(settled).toBe(false);
        expect(admissionChecks).toBeGreaterThan(0);
        expect(mutation).not.toHaveBeenCalled();
        expect(rewrite).not.toHaveBeenCalled();
        controller.abort(refusal);
        expect(() => maintenance.assertDatabaseAccess(stateOwnerPath)).not.toThrow();
        release.resolve();
        const outcome = await completed;
        expect("error" in outcome && outcome.error).toBe(refusal);
        expect(metadataReads).toBe(2);
        expect.soft(mutation).not.toHaveBeenCalled();
        expect.soft(readSessionColdTranscript(fixture.database(), historicalId)).toEqual(archive);
        expect.soft(fixture.snapshot()).toEqual(before);
        expect(rewrite).not.toHaveBeenCalled();
        expect(await fs.readFile(archiveFile)).toEqual(archiveBytes);
        expect(
          (await fs.readdir(path.dirname(fixture.options.path))).filter((name) =>
            name.startsWith("openclaw-transcript-directives-recovery-"),
          ),
        ).toHaveLength(1);
      } finally {
        release.resolve();
        await completed;
        await inspection.close();
        await maintenance.close();
      }
    },
  );
});
