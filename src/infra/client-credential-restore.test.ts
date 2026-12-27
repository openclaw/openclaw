import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { StatementSync } from "node:sqlite";
import * as tar from "tar/raw";
import { describe, expect, it, vi } from "vitest";
import { backupRestoreCommand } from "../commands/backup-restore.js";
import { parseBackupManifest, type BackupManifest } from "../commands/backup-verify-manifest.js";
import { beginDoctorMaintenance } from "../commands/doctor-maintenance.js";
import { backupDoctorMigrationDatabases } from "../commands/doctor-migration-backup.js";
import { createDoctorOriginalCaptureHook } from "../commands/doctor-original-capture-admission.js";
import { createTestRuntime } from "../commands/test-runtime-config-helpers.js";
import {
  executeCanonicalStateSchema,
  writeCurrentStateSchemaMetadata,
} from "../state/openclaw-state-db-maintenance.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { getOpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-maintenance-context.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { buildBackupArchivePath } from "./backup-archive-path-policy.js";
import { createBackupArchive } from "./backup-create.js";
import {
  bindFreshClientCredentialStore,
  prepareClientCredentialMigration,
  recoverClientCredentialStore,
} from "./client-credential-migration.js";
import { openMigrationCredentials } from "./client-credential-migration.test-support.js";
import {
  readClientCredentialReceipt,
  writeClientCredentialReceipt,
} from "./client-credential-readiness.js";
import {
  readClientCredentialFileIdentity,
  type ClientCredentialReceipt,
} from "./client-credential-receipt.js";
import {
  capturePortClientCredentialBinding,
  prepareRestoredClientCredentials,
} from "./client-credential-restore.js";
import { CLIENT_CREDENTIAL_SCHEMA_SQL } from "./client-credential-schema.js";
import {
  openClientCredentialCustody,
  runClientCredentialOperation,
} from "./client-credential-store.js";
import {
  generateStoredDeviceIdentity,
  storedDeviceIdentityToRow,
} from "./device-identity-material.js";
import { openNodeSqliteDatabase, requireNodeSqlite } from "./node-sqlite.js";
import { runSqliteImmediateTransactionSync } from "./sqlite-transaction.js";
import {
  readUpdateCandidateStateInventoryInProcess,
  snapshotUpdateCandidateState,
} from "./update-candidate-state.js";

function createIdentity(env: NodeJS.ProcessEnv, timestamp: number) {
  const identity = generateStoredDeviceIdentity(timestamp);
  runClientCredentialOperation(env, {
    kind: "identity.create",
    identity: storedDeviceIdentityToRow("primary", identity, timestamp),
  });
  return identity;
}

describe("whole-archive credential relocation", () => {
  it.each(["drive", "UNC", "absolute", "mismatch"])("restores archived paths %s", async (kind) => {
    await withOpenClawTestState(
      { layout: "split", scenario: "external-service", label: "credential-paths" },
      async (state) => {
        const sourcePath = kind === "UNC" ? "\\\\server\\share\\state" : "C:\\User Data\\.openclaw";
        const original = path.win32.join(sourcePath, "state", "openclaw.sqlite");
        const archiveRoot = "backup";
        const archivePath = buildBackupArchivePath(archiveRoot, sourcePath);
        const targetPath = state.path("target");
        const env = { ...state.env, OPENCLAW_STATE_DIR: path.join(targetPath, archivePath) };
        const sharedPath = path.join(env.OPENCLAW_STATE_DIR, "state", "openclaw.sqlite");
        fs.mkdirSync(path.dirname(sharedPath), { recursive: true, mode: 0o700 });
        createIdentity(env, 23);
        {
          using shared = openNodeSqliteDatabase(sharedPath);
          runSqliteImmediateTransactionSync(shared, () => {
            executeCanonicalStateSchema(shared, { includeVersionLazyAdditiveTables: true });
            writeCurrentStateSchemaMetadata(shared, 23);
            bindFreshClientCredentialStore(shared, { path: sharedPath, env });
          });
        }
        if (kind === "absolute") {
          using local = openMigrationCredentials(env);
          const { receipt } = readClientCredentialReceipt(local.database)!;
          receipt.sharedFile!.path = original;
          receipt.source!.identity = `${original}:23`;
          local.database
            .prepare("UPDATE client_credential_migration SET source_store = ?")
            .run(JSON.stringify(receipt));
        }
        const manifest: BackupManifest = {
          schemaVersion: 1,
          createdAt: "2026-10-16T00:00:00.000Z",
          archiveRoot,
          runtimeVersion: "test",
          platform: "win32",
          nodeVersion: process.version,
          assets: [{ kind: "state", sourcePath, archivePath }],
          sqliteSnapshots: [{ role: "global", sourcePath: original }],
          paths:
            kind === "UNC"
              ? undefined
              : {
                  stateDir: sourcePath,
                  sharedDatabaseSourcePath: kind === "mismatch" ? original + ".other" : original,
                },
        };
        const prepare = () => prepareRestoredClientCredentials({ manifest, targetPath });
        if (kind === "mismatch") {
          expect(prepare).toThrow("do not match the captured shared database");
          return;
        }
        prepare()!();
        using local = openMigrationCredentials(env);
        const { receipt } = readClientCredentialReceipt(local.database)!;
        expect(receipt.sharedFile).toEqual(readClientCredentialFileIdentity(sharedPath));
        expect(receipt.source?.identity).toBe(`${fs.realpathSync.native(sharedPath)}:23`);
      },
    );
  });

  it("preserves interrupted completion through rehearsal until the copied owner recovers", async () => {
    await withOpenClawTestState(
      { layout: "split", scenario: "external-service", label: "credential-rehearsal" },
      async (state) => {
        const identity = createIdentity(state.env, 23);
        const sharedPath = state.statePath("state", "openclaw.sqlite");
        fs.mkdirSync(path.dirname(sharedPath), { recursive: true, mode: 0o700 });
        {
          using source = openNodeSqliteDatabase(sharedPath);
          const prototype = requireNodeSqlite().StatementSync.prototype;
          // oxlint-disable-next-line typescript/unbound-method -- Forwarded with its native statement receiver.
          const originalRun = prototype.run;
          let interruptedAfterSourceCommit = false;
          const completion = vi.spyOn(prototype, "run").mockImplementation(
            new Proxy(originalRun, {
              apply(run, statement: StatementSync, args) {
                if (
                  statement.sourceSQL.startsWith('insert into "client_credential_migration"') &&
                  args.includes("complete")
                ) {
                  interruptedAfterSourceCommit = !source.isTransaction;
                  throw new Error("fixture completion interrupted");
                }
                return Reflect.apply(run, statement, args);
              },
            }),
          );
          try {
            runSqliteImmediateTransactionSync(source, () => {
              executeCanonicalStateSchema(source, { includeVersionLazyAdditiveTables: true });
              writeCurrentStateSchemaMetadata(source, 23);
              bindFreshClientCredentialStore(source, { path: sharedPath, env: state.env });
            });
          } finally {
            completion.mockRestore();
          }
          expect(interruptedAfterSourceCommit).toBe(true);
        }
        {
          using local = openMigrationCredentials(state.env);
          expect(readClientCredentialReceipt(local.database)?.phase).toBe("copied");
        }
        const archive = await createBackupArchive({
          output: state.path("interrupted.tar.gz"),
          includeWorkspace: false,
        });
        const archiveTarget = state.path("archive-restore");
        await expect(
          backupRestoreCommand(createTestRuntime(), {
            archive: archive.archivePath,
            target: archiveTarget,
          }),
        ).rejects.toThrow("Backup restore failed; the incomplete target was cleaned");
        expect(fs.existsSync(archiveTarget)).toBe(false);
        const localPath = state.statePath("client", "credentials.sqlite");
        const original = fs.readFileSync(localPath);
        const targetStateDir = state.path("rehearsal");
        const input = {
          stateDir: state.stateDir,
          targetStateDir,
          candidateRoot: process.cwd(),
          config: { plugins: { enabled: false } },
          env: state.env,
          additionalPaths: [],
        };
        const inventory = await readUpdateCandidateStateInventoryInProcess(input);
        await snapshotUpdateCandidateState({
          ...input,
          pluginPlanPath: path.join(targetStateDir, inventory.pluginPlan),
          databaseInventory: [...inventory.databases.keys()],
        });
        const copiedEnv = { ...state.env, OPENCLAW_STATE_DIR: targetStateDir };
        {
          using local = openMigrationCredentials(copiedEnv);
          expect(readClientCredentialReceipt(local.database)?.phase).toBe("copied");
        }
        const readIdentity = () =>
          runClientCredentialOperation(copiedEnv, {
            kind: "identity.read",
            identity_key: "primary",
          });
        expect(readIdentity).toThrow("migration is incomplete or stale");
        const copiedSharedPath = path.join(targetStateDir, "state", "openclaw.sqlite");
        {
          using copiedShared = openNodeSqliteDatabase(copiedSharedPath);
          recoverClientCredentialStore(copiedShared, {
            path: copiedSharedPath,
            env: copiedEnv,
          });
        }
        expect(readIdentity()).toMatchObject({
          kind: "identity",
          identity: { device_id: identity.deviceId, private_key_pem: identity.privateKeyPem },
        });
        expect(fs.readFileSync(localPath)).toEqual(original);
      },
    );
  });

  it("binds restored credentials when the restore target is reached through a symlink", async () => {
    await withOpenClawTestState(
      { layout: "split", scenario: "external-service", label: "credential-alias-restore" },
      async (state) => {
        const identity = createIdentity(state.env, 23);
        const sharedPath = state.statePath("state", "openclaw.sqlite");
        fs.mkdirSync(path.dirname(sharedPath), { recursive: true, mode: 0o700 });
        {
          using source = openNodeSqliteDatabase(sharedPath);
          runSqliteImmediateTransactionSync(source, () => {
            executeCanonicalStateSchema(source, { includeVersionLazyAdditiveTables: true });
            writeCurrentStateSchemaMetadata(source, 23);
            bindFreshClientCredentialStore(source, { path: sharedPath, env: state.env });
          });
        }
        const archive = await createBackupArchive({
          output: state.path("alias.tar.gz"),
          includeWorkspace: false,
        });
        fs.mkdirSync(state.path("real"), { mode: 0o700 });
        fs.symlinkSync(state.path("real"), state.path("alias"));
        const target = path.join(state.path("alias"), "restored");
        await backupRestoreCommand(createTestRuntime(), {
          archive: archive.archivePath,
          target,
        });
        const restoredStateDir = path.join(
          target,
          buildBackupArchivePath(archive.archiveRoot, state.stateDir),
        );
        expect(
          runClientCredentialOperation(
            { ...state.env, OPENCLAW_STATE_DIR: restoredStateDir },
            { kind: "identity.read", identity_key: "primary" },
          ),
        ).toMatchObject({
          kind: "identity",
          identity: { device_id: identity.deviceId, private_key_pem: identity.privateKeyPem },
        });
      },
    );
  });

  it.each([false, true])(
    "keeps old exports fenced and rebinds local companions without PostgreSQL contact (companion=%s)",
    async (companion) => {
      await withOpenClawTestState(
        { layout: "split", scenario: "external-service", label: "credential-pg-restore" },
        async (state) => {
          const device = createIdentity(state.env, 7);
          const sharedPath = state.statePath("state", "openclaw.sqlite");
          fs.mkdirSync(path.dirname(sharedPath), { recursive: true, mode: 0o700 });
          {
            using anchor = openNodeSqliteDatabase(sharedPath);
            anchor.exec(
              "CREATE TABLE openclaw_engine_anchor (store_id TEXT, engine TEXT, schema TEXT);" +
                "INSERT INTO openclaw_engine_anchor VALUES ('b3046bb3-bca5-444e-a760-7e6190afc0fd', 'postgres', 'synthetic_state');",
            );
            runSqliteImmediateTransactionSync(anchor, () =>
              bindFreshClientCredentialStore(anchor, { path: sharedPath, env: state.env }),
            );
          }
          {
            using local = openMigrationCredentials(state.env);
            const sharedIdentity = fs.statSync(sharedPath, { bigint: true });
            expect(readClientCredentialReceipt(local.database)).toEqual({
              phase: "complete",
              receipt: {
                format: 1,
                source: {
                  kind: "canonical",
                  engine: "postgres",
                  identity: "b3046bb3-bca5-444e-a760-7e6190afc0fd",
                  generation: "bootstrap:b3046bb3-bca5-444e-a760-7e6190afc0fd",
                  sha256: "2a7509c68153d6badd47f49bb24209c90adbaee4793ad36669984982f8711ec1",
                  destinationVersion: 1,
                },
                sharedFile: {
                  path: fs.realpathSync.native(sharedPath),
                  dev: String(sharedIdentity.dev),
                  ino: String(sharedIdentity.ino),
                },
                legacyImports: {
                  "identity:primary": { sha256: null },
                  "identity:node": { sha256: null },
                  "identity:shareExtension": { sha256: null },
                  "auth:primary": { sha256: null },
                  "auth:node": { sha256: null },
                  "auth:shareExtension": { sha256: null },
                },
              },
            });
          }
          const original = fs.readFileSync(state.statePath("client", "credentials.sqlite"));
          const targetPath = state.path("restored");
          const archiveRoot = "synthetic-archive";
          const stateArchivePath = buildBackupArchivePath(archiveRoot, state.stateDir);
          const restoredStateDir = path.join(targetPath, stateArchivePath);
          const restoredSharedPath = path.join(
            targetPath,
            buildBackupArchivePath(archiveRoot, sharedPath),
          );
          fs.mkdirSync(path.dirname(restoredSharedPath), { recursive: true, mode: 0o700 });
          fs.mkdirSync(path.join(restoredStateDir, "client"), { mode: 0o700 });
          fs.copyFileSync(sharedPath, restoredSharedPath);
          fs.copyFileSync(
            state.statePath("client", "credentials.sqlite"),
            path.join(restoredStateDir, "client", "credentials.sqlite"),
          );
          const exportDirectory = `${restoredSharedPath}.postgres`;
          fs.mkdirSync(exportDirectory, { mode: 0o700 });
          fs.copyFileSync(sharedPath, path.join(exportDirectory, "anchor.sqlite"));
          {
            using image = openNodeSqliteDatabase(path.join(exportDirectory, "database.sqlite"));
            image.exec("PRAGMA user_version = 25");
          }
          const manifest: BackupManifest = {
            schemaVersion: 1,
            createdAt: "2026-10-16T00:00:00.000Z",
            archiveRoot,
            runtimeVersion: "test",
            platform: process.platform,
            nodeVersion: process.version,
            assets: [{ kind: "state", sourcePath: state.stateDir, archivePath: stateArchivePath }],
            sqliteSnapshots: [{ role: "global", sourcePath: sharedPath }],
          };
          if (companion) {
            manifest.profile = "local-companion";
            manifest.postgresSnapshots = [];
            manifest.postgresAnchors = [
              {
                sourcePath: sharedPath,
                storeId: "b3046bb3-bca5-444e-a760-7e6190afc0fd",
                namespace: "synthetic_state",
              },
            ];
            fs.rmSync(exportDirectory, { recursive: true });
          }
          prepareRestoredClientCredentials({ manifest, targetPath })?.();
          const restoredEnv = { ...state.env, OPENCLAW_STATE_DIR: restoredStateDir };
          if (companion) {
            {
              using local = openMigrationCredentials(restoredEnv);
              const receipt = readClientCredentialReceipt(local.database);
              const identity = fs.statSync(restoredSharedPath, { bigint: true });
              expect(receipt?.phase).toBe("complete");
              expect(receipt?.receipt.sharedFile).toEqual({
                path: fs.realpathSync.native(restoredSharedPath),
                dev: String(identity.dev),
                ino: String(identity.ino),
              });
              expect(receipt?.receipt.source).toMatchObject({
                engine: "postgres",
                identity: "b3046bb3-bca5-444e-a760-7e6190afc0fd",
              });
            }
            const promotedState = state.path("promoted-state");
            fs.renameSync(restoredStateDir, promotedState);
            const promotedEnv = { ...state.env, OPENCLAW_STATE_DIR: promotedState };
            const promotedShared = path.join(promotedState, "state/openclaw.sqlite");
            const promotedFile = readClientCredentialFileIdentity(promotedShared);
            if (!promotedFile) {
              throw new Error("Promoted synthetic PostgreSQL anchor is missing");
            }
            expect(
              runClientCredentialOperation(promotedEnv, {
                kind: "identity.read",
                identity_key: "primary",
              }),
            ).toMatchObject({
              kind: "identity",
              identity: { device_id: device.deviceId, private_key_pem: device.privateKeyPem },
            });
            expect(
              capturePortClientCredentialBinding({
                env: promotedEnv,
                sourcePath: promotedShared,
                sourceFile: promotedFile,
              }),
            ).not.toBeNull();
            using admitted = openClientCredentialCustody(promotedEnv, { readOnly: true });
            expect(readClientCredentialReceipt(admitted!.database)?.receipt.sharedFile).toEqual(
              promotedFile,
            );
            return;
          }
          expect(
            fs.readFileSync(path.join(restoredStateDir, "client", "credentials.sqlite")),
          ).toEqual(original);
          expect(() =>
            runClientCredentialOperation(restoredEnv, {
              kind: "identity.read",
              identity_key: "primary",
            }),
          ).toThrow("migration is incomplete or stale");
        },
      );
    },
  );

  it.each([
    { alias: false, mismatch: "none" },
    { alias: false, mismatch: "generation" },
    ...(process.platform === "win32"
      ? []
      : [
          { alias: true, mismatch: "none" },
          { alias: true, mismatch: "capture" },
        ]),
  ])(
    "requires the matched archived shared identity (alias=$alias, mismatch=$mismatch)",
    async ({ alias, mismatch }) => {
      await withOpenClawTestState(
        { layout: "split", scenario: "external-service", label: "credential-restore" },
        async (state) => {
          const identity = generateStoredDeviceIdentity(41);
          const sharedPath = state.statePath("state", "openclaw.sqlite");
          const physicalSharedPath = alias
            ? state.statePath("state", "shared-source.sqlite")
            : sharedPath;
          fs.mkdirSync(path.dirname(sharedPath), { recursive: true, mode: 0o700 });
          if (alias) {
            fs.symlinkSync(path.basename(physicalSharedPath), sharedPath);
          }
          {
            using native = openNodeSqliteDatabase(physicalSharedPath);
            native.exec(
              CLIENT_CREDENTIAL_SCHEMA_SQL.slice(
                0,
                CLIENT_CREDENTIAL_SCHEMA_SQL.indexOf("CREATE TABLE gateway_origin_device_tokens"),
              ),
            );
            native
              .prepare("INSERT INTO device_identities VALUES (?,?,?,?,?,?)")
              .run(
                "primary",
                identity.deviceId,
                identity.publicKeyPem,
                identity.privateKeyPem,
                41,
                41,
              );
          }
          const runtime = createTestRuntime();
          const maintenance = await beginDoctorMaintenance({
            root: process.cwd(),
            options: { repair: true, nonInteractive: true },
            runtime,
            beforeStateMutation: createDoctorOriginalCaptureHook({
              root: process.cwd(),
              runtime,
              reportFindings: () => {},
            }),
          });
          try {
            await maintenance!.run(() =>
              backupDoctorMigrationDatabases({
                env: state.env,
                pendingDatabasePaths: [sharedPath],
                databasePaths: [sharedPath],
              }),
            );
            const originalName = fs
              .readdirSync(path.dirname(sharedPath))
              .find((name) => name.endsWith(".bak"));
            expect(originalName).toBeDefined();
            using original = openNodeSqliteDatabase(
              path.join(path.dirname(sharedPath), originalName!),
              { readOnly: true },
            );
            expect(original.prepare("SELECT device_id FROM device_identities").get()).toEqual({
              device_id: identity.deviceId,
            });
            maintenance!.run(() => {
              const scope = getOpenClawDatabaseMaintenanceScope();
              if (!scope) {
                throw new Error("Expected captured fixture maintenance scope.");
              }
              using source = openNodeSqliteDatabase(sharedPath);
              runSqliteImmediateTransactionSync(source, () => {
                prepareClientCredentialMigration(source, {
                  path: sharedPath,
                  env: state.env,
                  fromVersion: 0,
                  capture: {
                    path: sharedPath,
                    generation: createHash("sha256")
                      .update(fs.readFileSync(path.join(path.dirname(sharedPath), originalName!)))
                      .digest("hex"),
                    assertCurrent: scope.assertAdmission,
                  },
                });
                executeCanonicalStateSchema(source, { includeVersionLazyAdditiveTables: true });
                writeCurrentStateSchemaMetadata(source, 42);
              });
            });
            maintenance!.run(() => openOpenClawStateDatabase({ env: state.env }));
          } finally {
            await closeOpenClawStateDatabaseAsync();
            await maintenance!.releaseState();
            await maintenance!.release();
          }
          let expectedSource: ClientCredentialReceipt["source"];
          {
            using local = openMigrationCredentials(state.env);
            const stored = readClientCredentialReceipt(local.database)!;
            expect(stored.receipt.source?.engine).toBe("sqlite");
            expectedSource = stored.receipt.source;
            if (mismatch === "generation") {
              stored.receipt.source!.identity = `${sharedPath}:different-generation`;
              runSqliteImmediateTransactionSync(local.database, () =>
                writeClientCredentialReceipt(local.database, stored.receipt, "complete"),
              );
            }
          }
          const backup = await createBackupArchive({
            output: state.path("credentials.tar.gz"),
            includeWorkspace: false,
          });
          let archivePath = backup.archivePath;
          if (mismatch === "capture") {
            const extracted = state.path("mismatched-capture");
            fs.mkdirSync(extracted);
            await tar.x({ file: archivePath, cwd: extracted });
            const manifestPath = path.join(extracted, backup.archiveRoot, "manifest.json");
            const manifest = parseBackupManifest(fs.readFileSync(manifestPath, "utf8"));
            manifest.paths = {
              ...manifest.paths,
              sharedDatabaseSourcePath: state.path("different-shared.sqlite"),
            };
            fs.writeFileSync(manifestPath, JSON.stringify(manifest));
            archivePath = state.path("mismatched.tar.gz");
            await tar.c({ file: archivePath, gzip: true, cwd: extracted }, [backup.archiveRoot]);
          }
          if (alias) {
            fs.unlinkSync(sharedPath);
            fs.unlinkSync(physicalSharedPath);
            expect(fs.existsSync(sharedPath)).toBe(false);
            expect(fs.existsSync(physicalSharedPath)).toBe(false);
          }
          const target = state.path("relocated");
          const restore = backupRestoreCommand(runtime, { archive: archivePath, target });
          if (mismatch !== "none") {
            await expect(restore).rejects.toThrow(
              mismatch === "capture"
                ? "Restored client credentials do not match the captured shared database"
                : "Restored client credentials have a different shared database identity",
            );
            expect(fs.existsSync(target)).toBe(false);
            return;
          }
          const restored = await restore;
          const asset = backup.assets.find((entry) => entry.kind === "state")!;
          const activatedStateDir = state.path("activated-state");
          fs.renameSync(path.join(restored.targetPath, asset.archivePath), activatedStateDir);
          const restoredEnv = {
            ...state.env,
            OPENCLAW_STATE_DIR: activatedStateDir,
          };
          const activatedSharedPath = path.join(activatedStateDir, "state", "openclaw.sqlite");
          {
            using shared = openNodeSqliteDatabase(activatedSharedPath);
            recoverClientCredentialStore(shared, { path: activatedSharedPath, env: restoredEnv });
          }
          expect(
            runClientCredentialOperation(restoredEnv, {
              kind: "identity.read",
              identity_key: "primary",
            }),
          ).toEqual({
            kind: "identity",
            identity: storedDeviceIdentityToRow("primary", identity, 41),
          });
          using local = openMigrationCredentials(restoredEnv);
          const relocated = readClientCredentialReceipt(local.database)!;
          expect(relocated.receipt.source).toMatchObject({
            generation: expectedSource!.generation,
            sha256: expectedSource!.sha256,
          });
          expect(relocated.receipt.sharedFile?.path).not.toBe(sharedPath);
          const restoredSharedPath = path.join(
            restoredEnv.OPENCLAW_STATE_DIR,
            "state",
            "openclaw.sqlite",
          );
          const restoredIdentity = fs.statSync(restoredSharedPath, { bigint: true });
          expect(relocated.receipt.sharedFile).toEqual({
            path: fs.realpathSync.native(restoredSharedPath),
            dev: String(restoredIdentity.dev),
            ino: String(restoredIdentity.ino),
          });
        },
      );
    },
  );
});
