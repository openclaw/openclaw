import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  listSessionSqliteMigrationManifestPaths,
  readSessionSqliteMigrationManifest,
  writeSessionSqliteMigrationManifest,
} from "../infra/session-sqlite-migration-manifest.js";
import { defaultRuntime } from "../runtime.js";
import { closeOpenClawAgentDatabasesAsync } from "../state/openclaw-agent-db-lifecycle.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import {
  type OpenClawTestState,
  withOpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { recordDoctorMigrationBackups } from "./doctor-migration-backup-artifacts.js";
import { doctorMigrationBackupPath } from "./doctor-migration-backup-names.js";
import { releaseSupersededDoctorMigrationBackups } from "./doctor-migration-backup-release.js";
import { inspectSessionSqliteRecovery } from "./doctor-session-sqlite-recovery-inventory.js";
import { retireSessionSqliteRecovery } from "./doctor-session-sqlite-retirement.js";
import { withDoctorSqliteMaintenanceLock } from "./doctor-sqlite-maintenance-lock.js";

// Installs that move between releases without `openclaw update` (a container image swap,
// for one) still run Doctor's startup migration, which keeps a full image of each database
// it migrates. Those images must not pile up beside the live database forever.

afterEach(() => {
  vi.restoreAllMocks();
});

function withState(run: (state: OpenClawTestState) => Promise<void>) {
  vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
  vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
  vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
  return withOpenClawTestState(
    { layout: "split", prefix: "migration-backup-retention-", scenario: "minimal" },
    async (state) => {
      try {
        await run(state);
      } finally {
        await closeOpenClawAgentDatabasesAsync(state.stateDir);
        await closeOpenClawStateDatabaseAsync();
      }
    },
  );
}

function agentPath(state: OpenClawTestState) {
  return path.join(state.agentDir(), "openclaw-agent.sqlite");
}

/**
 * One startup migration outside any update: Doctor keeps a verified image, migrates, and
 * records the migrated database as verified. Nothing tags it with an update run.
 */
async function startupMigration(state: OpenClawTestState, at: number) {
  const database = agentPath(state);
  openOpenClawAgentDatabase({ agentId: "main", path: database, env: state.env });
  await closeOpenClawAgentDatabasesAsync(state.stateDir);
  await closeOpenClawStateDatabaseAsync();
  const backupId = randomUUID();
  const archivePath = doctorMigrationBackupPath(database, backupId, "full");
  const before = new Set(listSessionSqliteMigrationManifestPaths(state.env));
  await withDoctorSqliteMaintenanceLock({
    env: state.env,
    operation: "fixture migration",
    run: () => {
      fs.copyFileSync(database, archivePath);
      using clock = vi.spyOn(Date, "now");
      clock.mockReturnValue(at);
      recordDoctorMigrationBackups(state.env, backupId, [
        { path: database, identity: fs.statSync(database, { bigint: true }), archivePath },
      ]);
    },
  });
  const manifestPath = listSessionSqliteMigrationManifestPaths(state.env).find(
    (candidate) => !before.has(candidate),
  );
  // What completeDoctorMigrationBackups records once the migrated database verifies.
  const manifest = readSessionSqliteMigrationManifest(manifestPath!)!;
  expect(manifest.updateRunId).toBeUndefined();
  for (const target of manifest.targets) {
    target.validationBeforeArchive = "passed";
  }
  manifest.completedAt = new Date(at + 1_000).toISOString();
  writeSessionSqliteMigrationManifest({ manifest, manifestPath: manifestPath! });
  return archivePath;
}

async function cleanUp(state: OpenClawTestState) {
  await closeOpenClawAgentDatabasesAsync(state.stateDir);
  await closeOpenClawStateDatabaseAsync();
  return retireSessionSqliteRecovery({
    env: state.env,
    preview: await inspectSessionSqliteRecovery({ cfg: {}, env: state.env }),
    readConfig: async () => ({}),
    confirm: async () => true,
  });
}

it("releases a superseded startup-migration backup once a newer verified one exists", async () => {
  await withState(async (state) => {
    const now = Date.now();
    const older = await startupMigration(state, now - 60_000);
    const newer = await startupMigration(state, now);
    const preview = await inspectSessionSqliteRecovery({ cfg: {}, env: state.env });
    expect(preview.artifacts.find((item) => item.path === older)).toMatchObject({
      outcome: "candidate",
      reason: "superseded-by-newer-verified-backup",
    });
    const report = await cleanUp(state);
    const outcome = (file: string) => report.artifacts.find((item) => item.path === file);
    expect(outcome(older)).toMatchObject({ outcome: "removed" });
    expect(fs.existsSync(older)).toBe(false);
    // The newest verified image stays as the rollback point.
    expect(fs.existsSync(newer)).toBe(true);
    expect(outcome(newer)?.outcome).toBe("protected");
  });
});

it("releases the superseded backup automatically under Doctor's own custody", async () => {
  await withState(async (state) => {
    const now = Date.now();
    const older = await startupMigration(state, now - 60_000);
    const newer = await startupMigration(state, now);
    const log: string[] = [];
    const released = await withDoctorSqliteMaintenanceLock({
      env: state.env,
      operation: "fixture release",
      run: (authority) =>
        releaseSupersededDoctorMigrationBackups({
          cfg: {},
          env: state.env,
          authority,
          log: (message) => log.push(message),
        }),
    });
    expect(released).toBe(1);
    expect(fs.existsSync(older)).toBe(false);
    expect(fs.existsSync(newer)).toBe(true);
    expect(log).toEqual([expect.stringContaining(older)]);
  });
});

it("keeps the only verified backup of a database", async () => {
  await withState(async (state) => {
    const only = await startupMigration(state, Date.now());
    await cleanUp(state);
    expect(fs.existsSync(only)).toBe(true);
  });
});

it("keeps an older backup when the newer one no longer matches its recorded content", async () => {
  await withState(async (state) => {
    const now = Date.now();
    const older = await startupMigration(state, now - 60_000);
    const newer = await startupMigration(state, now);
    // Same length and times, different bytes: the newer image cannot stand in.
    const stat = fs.statSync(newer);
    const bytes = fs.readFileSync(newer);
    const last = bytes.length - 1;
    bytes.writeUInt8(bytes.readUInt8(last) ^ 0xff, last);
    fs.writeFileSync(newer, bytes);
    fs.utimesSync(newer, stat.atime, stat.mtime);
    await cleanUp(state);
    expect(fs.existsSync(older)).toBe(true);
  });
});
