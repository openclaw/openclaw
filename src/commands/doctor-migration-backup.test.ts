import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import * as sqliteVec from "../infra/database-engine/sqlite-vec.js";
import * as directoryDurability from "../infra/directory-durability.js";
import {
  listSessionSqliteMigrationManifestPaths,
  readSessionSqliteMigrationManifest,
} from "../infra/session-sqlite-migration-manifest.js";
import { installSqliteFtsTokenizerMismatch } from "../infra/sqlite-index-corruption.test-support.js";
import { SqliteSnapshotCleanupError } from "../infra/sqlite-lifecycle-errors.js";
import { inspectScopedMigrationSnapshot } from "../infra/sqlite-migration-scoped-snapshot.js";
import * as snapshotSource from "../infra/sqlite-snapshot-source.js";
import * as sqliteSnapshot from "../infra/sqlite-snapshot.js";
import { AGENT_FTS_SCHEMAS } from "../state/openclaw-agent-fts-schema.js";
import * as sessionWindowRepair from "../state/openclaw-agent-session-window-repair.js";
import { createOpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-db-async-lifecycle.js";
import * as stateFastPath from "../state/openclaw-state-db-fast-path.js";
import * as schemaScope from "../state/schema-migration-backup-scope.js";
import * as backupArtifacts from "./doctor-migration-backup-artifacts.js";
import { restoreDoctorMigrationBackup } from "./doctor-migration-backup-restore.js";
import {
  backupDoctorMigrationDatabases,
  backupDoctorSqliteDatabases,
} from "./doctor-migration-backup.js";
import { inspectSessionSqliteRecovery } from "./doctor-session-sqlite-recovery-inventory.js";
import { withDoctorSqliteMaintenanceLock } from "./doctor-sqlite-maintenance-lock.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.restoreAllMocks());
const protectedArchive = (pathname: string) =>
  expect.objectContaining({
    path: pathname,
    outcome: "protected",
    reason: "incomplete-recovery-operation",
  });

function createFixture(seed: (databasePath: string, value: string) => void, scoped = false) {
  const stateDir = tempDirs.make("openclaw-doctor-backup-");
  const shared = path.join(stateDir, "state", "openclaw.sqlite");
  const agent = path.join(stateDir, "agents", "main", "openclaw-agent.sqlite");
  seed(shared, "shared before migration");
  seed(agent, "agent before migration");
  const env: NodeJS.ProcessEnv = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
  if (scoped) {
    env.OPENCLAW_CONFIG_PATH = path.join(stateDir, "openclaw.json");
    fs.writeFileSync(env.OPENCLAW_CONFIG_PATH, "{}\n");
    env.OPENCLAW_UPDATE_IN_PROGRESS = undefined;
    env.OPENCLAW_UPDATE_POST_CORE_CONVERGENCE = undefined;
    env.OPENCLAW_UPDATE_PARENT_SUPPORTS_DOCTOR_CONFIG_WRITE = undefined;
  }
  return { shared, agent, env };
}

function listBackups(databasePath: string) {
  const directory = path.dirname(databasePath);
  return fs
    .readdirSync(directory)
    .filter(
      (name) =>
        name.startsWith(`${path.basename(databasePath)}.pre-startup-migration-`) &&
        name.endsWith(".bak"),
    )
    .map((name) => path.join(directory, name));
}

async function capture(params: Parameters<typeof backupDoctorMigrationDatabases>[0]) {
  const maintenance = createOpenClawDatabaseMaintenanceScope({
    schemaMaintenance: true,
    assertOwnerCurrent() {},
  });
  try {
    return await maintenance.run(() => backupDoctorMigrationDatabases(params));
  } finally {
    await maintenance.close();
  }
}

it.each([false, true])("preserves canonical FTS-only damage (mixed damage: %s)", async (mixed) => {
  const fixture = createFixture((pathname) => {
    fs.mkdirSync(path.dirname(pathname), { recursive: true });
    using database = new DatabaseSync(pathname);
    database.exec("CREATE TABLE preserved (value TEXT) STRICT;");
    if (path.basename(pathname) === "openclaw-agent.sqlite") {
      const ddl = AGENT_FTS_SCHEMAS[0]?.match(
        /CREATE VIRTUAL TABLE[^;]+session_transcript_fts USING fts5[^;]+;/u,
      )?.[0];
      expect(ddl).toBeDefined();
      database.exec(ddl!);
      database.exec("INSERT INTO session_transcript_fts(text) VALUES ('ab'||char(65534)||'cd');");
      if (mixed) {
        database.exec("CREATE TABLE damaged(value ANY) STRICT; INSERT INTO damaged VALUES (123);");
        database.enableDefensive?.(false);
        database.exec("PRAGMA writable_schema = ON;");
        database
          .prepare("UPDATE sqlite_schema SET sql = ? WHERE name = 'damaged'")
          .run("CREATE TABLE damaged(value TEXT) STRICT");
      }
    }
  });
  installSqliteFtsTokenizerMismatch(fixture.agent, "session_transcript_fts");

  const backup = capture({
    env: fixture.env,
    pendingDatabasePaths: [fixture.shared],
    databasePaths: [fixture.agent],
    versionMigrationsOnly: true,
  });
  if (mixed) {
    await expect(backup).rejects.toThrow(
      /non-TEXT value in damaged.value.*restore a verified backup/u,
    );
    expect(listBackups(fixture.agent)).toEqual([]);
    return;
  }
  await expect(backup).resolves.toMatchObject({ warnings: [] });
  const archives = listBackups(fixture.agent);
  expect(archives).toHaveLength(1);
  using preserved = new DatabaseSync(archives[0]!, { readOnly: true });
  expect(preserved.prepare("PRAGMA integrity_check").all()).toEqual([
    { integrity_check: "malformed inverted index for FTS5 table main.session_transcript_fts" },
  ]);
  expect(preserved.prepare("SELECT text FROM session_transcript_fts").all()).toEqual([
    { text: "ab￾cd" },
  ]);
});

describe("Doctor full migration backups", () => {
  let fixture: ReturnType<typeof createFixture>;
  beforeEach(() => {
    fixture = createFixture(seedDatabase);
  });

  function seedDatabase(databasePath: string, value: string) {
    fs.mkdirSync(path.dirname(databasePath), { recursive: true });
    using database = new DatabaseSync(databasePath);
    database.exec("PRAGMA user_version = 1; CREATE TABLE preserved (value TEXT NOT NULL);");
    database.prepare("INSERT INTO preserved VALUES (?)").run(value);
  }

  function readPreservedValue(databasePath: string) {
    using database = new DatabaseSync(databasePath, { readOnly: true });
    return database.prepare("SELECT value FROM preserved").get()?.value;
  }

  function addSecondAgent(first: ReturnType<typeof createFixture>) {
    const secondAgent = path.join(path.dirname(first.agent), "second.sqlite");
    seedDatabase(secondAgent, "second before migration");
    return { secondAgent, inventory: [first.agent, secondAgent] };
  }

  function partiallyMigrate(databasePath: string) {
    using database = new DatabaseSync(databasePath);
    database.exec("PRAGMA user_version = 24; UPDATE preserved SET value = 'partially migrated';");
  }

  function backup(pending = [fixture.agent], paths = [fixture.agent]) {
    return capture({ env: fixture.env, pendingDatabasePaths: pending, databasePaths: paths });
  }

  it("backs up the full inventory when only the shared database has a pending migration", async () => {
    await backup([fixture.shared]);
    expect(listBackups(fixture.shared)).toHaveLength(1);
    expect(listBackups(fixture.agent)).toHaveLength(1);
    expect(readPreservedValue(listBackups(fixture.agent)[0]!)).toBe("agent before migration");
    const preview = await inspectSessionSqliteRecovery({ cfg: {}, env: fixture.env });
    expect(preview.artifacts).toHaveLength(2);
    for (const database of [fixture.shared, fixture.agent]) {
      expect(preview.artifacts).toContainEqual(protectedArchive(listBackups(database)[0]!));
    }
  });

  it("does not reuse a completed group until capture-marker removal is durable", async () => {
    const syncDirectory = directoryDurability.syncDirectorySync;
    const failSync = () => {
      throw new Error("capture completion sync failed");
    };
    const sync = vi
      .spyOn(directoryDurability, "syncDirectorySync")
      .mockImplementationOnce(syncDirectory)
      .mockImplementationOnce(failSync)
      .mockImplementationOnce(failSync);
    await expect(backup()).rejects.toThrow("capture completion sync failed");
    await expect(backup()).rejects.toThrow("capture completion sync failed");
    sync.mockRestore();
    const originals = [fixture.agent, fixture.shared].flatMap(listBackups);
    await backup();
    expect([fixture.agent, fixture.shared].flatMap(listBackups)).toEqual(originals);
  });

  it("recaptures the entire incomplete group after interruption and intervening writes", async () => {
    const originalCreateSnapshot = sqliteSnapshot.createVerifiedSqliteSnapshot;
    const createSnapshot = vi
      .spyOn(sqliteSnapshot, "createVerifiedSqliteSnapshot")
      .mockImplementationOnce(originalCreateSnapshot)
      .mockRejectedValueOnce(new Error("interrupted backup"));
    await expect(backup()).rejects.toThrow("interrupted backup");
    createSnapshot.mockRestore();
    expect(listBackups(fixture.agent)).toHaveLength(1);
    expect(listBackups(fixture.shared)).toHaveLength(0);
    for (const source of [fixture.agent, fixture.shared]) {
      using database = new DatabaseSync(source);
      database.exec("UPDATE preserved SET value = 'after interruption';");
    }
    await backup();
    for (const source of [fixture.agent, fixture.shared]) {
      const backups = listBackups(source);
      expect(backups).toHaveLength(1);
      expect(readPreservedValue(backups[0]!)).toBe("after interruption");
    }
  });

  it("reuses the original rollback group after partial migration and repeated retries", async () => {
    const { secondAgent, inventory } = addSecondAgent(fixture);
    await backup(inventory, inventory);
    const originals = [fixture.shared, ...inventory].map((source) => listBackups(source)[0]!);
    expect(new Set(originals.map((name) => name.split(".pre-startup-migration-")[1])).size).toBe(1);

    partiallyMigrate(fixture.agent);
    const load = vi
      .spyOn(sqliteVec, "loadSqliteVecExtension")
      .mockRejectedValue(new Error("sqlite-vec cannot load on this CPU"));
    for (let attempt = 0; attempt < 4; attempt++) {
      await backup([secondAgent], inventory.toReversed());
    }
    expect(load).not.toHaveBeenCalled();

    expect([fixture.shared, ...inventory].flatMap(listBackups).toSorted()).toEqual(
      originals.toSorted(),
    );
    expect(readPreservedValue(listBackups(fixture.agent)[0]!)).toBe("agent before migration");
    expect(readPreservedValue(listBackups(fixture.shared)[0]!)).toBe("shared before migration");
    expect(readPreservedValue(fixture.agent)).toBe("partially migrated");
  });

  it.each(["symlink-agent", "missing-shared"] as const)(
    "preserves a completed rollback group when %s damage is discovered after partial migration",
    async (damage) => {
      const { secondAgent, inventory } = addSecondAgent(fixture);
      await backup(inventory, inventory);
      const originalAgent = listBackups(fixture.agent)[0]!;
      const originalShared = listBackups(fixture.shared)[0]!;
      const originalSecond = listBackups(secondAgent)[0]!;
      const originalBytes = fs.readFileSync(originalSecond);
      partiallyMigrate(fixture.agent);
      const damaged = damage === "missing-shared" ? originalShared : originalAgent;
      fs.unlinkSync(damaged);
      if (damage === "symlink-agent") {
        fs.symlinkSync(fixture.agent, damaged);
      }
      const remaining = [fixture.shared, ...inventory].flatMap(listBackups);

      await expect(backup([secondAgent], inventory)).rejects.toMatchObject({
        refusal: { kind: "data-at-risk", reason: "incomplete-migration" },
      });
      expect([fixture.shared, ...inventory].flatMap(listBackups)).toEqual(remaining);
      expect(fs.readFileSync(originalSecond)).toEqual(originalBytes);
      expect(readPreservedValue(fixture.agent)).toBe("partially migrated");
      if (damage === "missing-shared") {
        expect(readPreservedValue(originalAgent)).toBe("agent before migration");
      }
    },
  );

  it("starts a new coherent group for a replaced database without removing older backups", async () => {
    await backup();
    const originalSharedBackup = listBackups(fixture.shared)[0]!;
    const legacyBackup = `${fixture.shared}.pre-startup-migration-legacy-operator-copy.bak`;
    fs.copyFileSync(originalSharedBackup, legacyBackup);
    const originalBytes = fs.readFileSync(legacyBackup);
    const newAgent = path.join(path.dirname(fixture.agent), "replacement.sqlite");
    seedDatabase(newAgent, "new agent history");
    fs.renameSync(newAgent, fixture.agent);
    await backup();
    await backup();

    const newSharedBackups = listBackups(fixture.shared).filter(
      (pathname) => pathname !== originalSharedBackup && pathname !== legacyBackup,
    );
    expect(newSharedBackups).toHaveLength(1);
    const newId = newSharedBackups[0]!.split(".pre-startup-migration-")[1];
    const currentBackup = listBackups(fixture.agent).find((pathname) => pathname.endsWith(newId!));
    expect(currentBackup).toBeDefined();
    expect(readPreservedValue(currentBackup!)).toBe("new agent history");
    expect(fs.readFileSync(legacyBackup)).toEqual(originalBytes);
    expect(fs.existsSync(originalSharedBackup)).toBe(true);
  });
});

describe("Doctor table-scoped migration backup selection", () => {
  const declaredTables = ["schema_meta", "small"];
  let fixture: ReturnType<typeof createFixture>;

  beforeEach(() => {
    vi.spyOn(schemaScope, "resolveSchemaMigrationBackupTables").mockReturnValue(declaredTables);
    vi.spyOn(stateFastPath, "needsOpenClawStateDatabaseSchemaRepair").mockResolvedValue(false);
    fixture = createFixture(seedDatabase, true);
  });

  function seedDatabase(databasePath: string) {
    fs.mkdirSync(path.dirname(databasePath), { recursive: true });
    using database = new DatabaseSync(databasePath);
    database.exec(`
    PRAGMA user_version = 26;
    CREATE TABLE schema_meta (schema_version INTEGER NOT NULL) STRICT;
    CREATE TABLE small (value TEXT NOT NULL) STRICT;
    CREATE TABLE retained (value TEXT NOT NULL, payload BLOB) STRICT;
    INSERT INTO schema_meta VALUES (26);
    INSERT INTO small VALUES ('before migration');
    INSERT INTO retained VALUES ('untouched', zeroblob(32768));
  `);
  }

  function backup(
    scoped = true,
    pending = [fixture.agent],
    paths = pending,
    options: Partial<Parameters<typeof capture>[0]> & { supportedVersion?: number } = {},
  ) {
    const { supportedVersion = 27, ...overrides } = options;
    return capture({
      env: fixture.env,
      pendingDatabasePaths: pending,
      databasePaths: paths,
      versionMigrationsOnly: scoped,
      pendingMigrations: pending.map((pathname) => ({
        kind: "agent",
        path: pathname,
        foundVersion: 26,
        supportedVersion,
      })),
      ...overrides,
    });
  }

  function expectFullBackup(databasePath: string, earlierBackups: readonly string[] = []) {
    const backups = listBackups(databasePath).filter(
      (archive) => !earlierBackups.includes(archive),
    );
    expect(backups).toHaveLength(1);
    expect(backups[0]).not.toMatch(/\.scoped\.bak$/u);
    using saved = new DatabaseSync(backups[0]!, { readOnly: true });
    expect(saved.prepare("SELECT value, length(payload) AS bytes FROM retained").get()).toEqual({
      value: "untouched",
      bytes: 32768,
    });
  }

  function observeRegistration(
    before?: (
      inventory: Parameters<typeof backupArtifacts.recordDoctorMigrationBackups>[2],
    ) => void,
  ) {
    const reads = new Map<string, number>();
    let active = new Map<string, string>();
    const read = fs.readSync;
    vi.spyOn(fs, "readSync").mockImplementation((...args: Parameters<typeof read>) => {
      const count = read(...args);
      if (active.size > 0) {
        const stat = fs.fstatSync(args[0], { bigint: true });
        const archive = active.get(`${stat.dev}:${stat.ino}`);
        if (archive) {
          reads.set(archive, reads.get(archive)! + count);
        }
      }
      return count;
    });
    const record = backupArtifacts.recordDoctorMigrationBackups;
    vi.spyOn(backupArtifacts, "recordDoctorMigrationBackups").mockImplementation((...args) => {
      before?.(args[2]);
      active = new Map(
        args[2].map(({ archivePath }) => {
          const stat = fs.statSync(archivePath, { bigint: true });
          reads.set(archivePath, 0);
          return [`${stat.dev}:${stat.ino}`, archivePath];
        }),
      );
      try {
        return record(...args);
      } finally {
        active.clear();
      }
    });
    return reads;
  }

  function expectRegisteredContent(env: NodeJS.ProcessEnv) {
    const manifests = listSessionSqliteMigrationManifestPaths(env);
    expect(manifests).toHaveLength(1);
    const manifest = readSessionSqliteMigrationManifest(manifests[0]!)!;
    for (const move of manifest.targets.flatMap((target) => target.completedMoves)) {
      const bytes = fs.readFileSync(move.archivePath);
      const stat = fs.lstatSync(move.archivePath, { bigint: true });
      expect(move.artifact?.identity).toEqual({
        dev: String(stat.dev),
        ino: String(stat.ino),
        mtimeNs: String(stat.mtimeNs),
        size: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      });
    }
  }

  it.each([
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ])(
    "registers backups with publication caching (scoped=%s, retained=%s)",
    async (scoped, retained) => {
      const originals = [fixture.agent, fixture.shared].map((file) => fs.readFileSync(file));
      if (retained) {
        await backup(scoped);
        for (const manifest of listSessionSqliteMigrationManifestPaths(fixture.env)) {
          fs.unlinkSync(manifest);
        }
      }
      const reads = observeRegistration();
      const result = await backup(scoped);
      expect(result.warnings).toEqual([]);
      expect(reads.size).toBe(2);
      expectRegisteredContent(fixture.env);
      expect([fixture.agent, fixture.shared].map((file) => fs.readFileSync(file))).toEqual(
        originals,
      );
      if (!scoped && !retained) {
        expect(result.versionMigrations).toBeUndefined();
        expectFullBackup(fixture.agent);
        expectFullBackup(fixture.shared);
      }
      if (retained) {
        for (const [archive, bytes] of reads) {
          expect(bytes).toBe(fs.statSync(archive).size);
        }
        await backup(scoped);
      }
      expect([...reads.values()]).toEqual([0, 0]);
    },
  );

  it.each(["same-size edit", "replacement", "hard link", "symlink"] as const)(
    "does not reuse stale publication content after a %s before registration",
    async (change) => {
      let changedArchive = "";
      const reads = observeRegistration((inventory) => {
        changedArchive = inventory.find(
          ({ path: source }) => source === fixture.agent,
        )!.archivePath;
        const original = fs.statSync(changedArchive);
        const bytes = fs.readFileSync(changedArchive);
        const offset = bytes.indexOf("before migration");
        expect(offset).toBeGreaterThanOrEqual(0);
        bytes[offset] = "B".charCodeAt(0);
        if (change === "same-size edit") {
          fs.writeFileSync(changedArchive, bytes);
          fs.utimesSync(changedArchive, original.atime, original.mtime);
        } else if (change === "replacement") {
          const replacement = `${changedArchive}.replacement`;
          fs.writeFileSync(replacement, bytes);
          fs.renameSync(replacement, changedArchive);
        } else if (change === "hard link") {
          fs.linkSync(changedArchive, `${changedArchive}.alias`);
        } else {
          fs.renameSync(changedArchive, `${changedArchive}.original`);
          fs.symlinkSync(`${changedArchive}.original`, changedArchive);
        }
      });
      const result = await backup(false);
      if (change === "hard link" || change === "symlink") {
        expect(result.warnings).toHaveLength(1);
        expect(result.warnings[0]).toContain("not an unaliased regular file");
        expect(listSessionSqliteMigrationManifestPaths(fixture.env)).toEqual([]);
        expect(fs.lstatSync(changedArchive)).toBeDefined();
      } else {
        expect(result.warnings).toEqual([]);
        expect(reads.get(changedArchive)).toBe(fs.statSync(changedArchive).size);
        expectRegisteredContent(fixture.env);
      }
    },
  );

  it("restores a failed scoped migration through Doctor without overwriting unrelated writes", async () => {
    const result = await backup();
    expect(result.warnings).toEqual([]);
    const archives = listBackups(fixture.agent);
    expect(archives).toHaveLength(1);
    const archive = archives[0]!;
    expect(archive).toMatch(/\.scoped\.bak$/u);
    expect(inspectScopedMigrationSnapshot(archive).tables.map((table) => table.name)).toEqual(
      declaredTables,
    );
    expectFullBackup(fixture.shared);
    const recovery = await inspectSessionSqliteRecovery({ cfg: {}, env: fixture.env });
    expect(recovery.artifacts).toContainEqual(protectedArchive(archive));

    {
      using migrated = new DatabaseSync(fixture.agent);
      migrated.exec(`
        PRAGMA user_version = 27;
        UPDATE schema_meta SET schema_version = 27;
        UPDATE small SET value = 'after migration';
        UPDATE retained SET value = 'written after backup';
      `);
    }
    await restoreDoctorMigrationBackup({
      sourcePath: fixture.agent,
      backupPath: archive,
      env: fixture.env,
    });
    using restored = new DatabaseSync(fixture.agent, { readOnly: true });
    expect(restored.prepare("SELECT value FROM small").get()?.value).toBe("before migration");
    expect(restored.prepare("SELECT schema_version FROM schema_meta").get()?.schema_version).toBe(
      26,
    );
    expect(restored.prepare("PRAGMA user_version").get()?.user_version).toBe(26);
    expect(restored.prepare("SELECT value FROM retained").get()?.value).toBe(
      "written after backup",
    );
  });

  // Copies a database out from under an open writer, as a killed Gateway leaves it.
  function leaveUnappliedSidecar(databasePath: string, sidecar: "-wal" | "-journal") {
    const crashed = path.join(tempDirs.make("openclaw-doctor-crashed-"), "writer.sqlite");
    fs.copyFileSync(databasePath, crashed);
    using writer = new DatabaseSync(crashed);
    writer.exec(
      sidecar === "-wal"
        ? `PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;
           UPDATE small SET value = 'committed in the WAL';`
        : `PRAGMA journal_mode = DELETE; PRAGMA cache_size = 1; BEGIN IMMEDIATE;
           UPDATE small SET value = 'never committed';
           UPDATE retained SET payload = randomblob(4194304);`,
    );
    fs.copyFileSync(crashed, databasePath);
    fs.copyFileSync(`${crashed}${sidecar}`, `${databasePath}${sidecar}`);
  }

  function liveFamily(databasePath: string) {
    const directory = path.dirname(databasePath);
    const name = path.basename(databasePath);
    return fs
      .readdirSync(directory)
      .filter((entry) => entry === name || entry.startsWith(`${name}-`))
      .map((entry) => [entry, fs.readFileSync(path.join(directory, entry))]);
  }

  it.each([
    ["agent", "-wal", "committed in the WAL"],
    ["agent", "-journal", "before migration"],
    ["shared", "-wal", "committed in the WAL"],
    ["shared", "-journal", "before migration"],
  ] as const)(
    "takes a scoped image of a crashed %s store (%s) without touching it, and restores it",
    async (store, sidecar, committed) => {
      const databasePath = fixture[store];
      leaveUnappliedSidecar(databasePath, sidecar);
      const before = liveFamily(databasePath);
      expect(before.map(([entry]) => entry)).toEqual([
        path.basename(databasePath),
        `${path.basename(databasePath)}${sidecar}`,
      ]);

      const result = await backup(true, [databasePath]);

      expect(result.warnings).toEqual([]);
      expect(liveFamily(databasePath)).toEqual(before);
      const archives = listBackups(databasePath);
      expect(archives).toHaveLength(1);
      expect(archives[0]).toMatch(/\.scoped\.bak$/u);
      {
        using migrated = new DatabaseSync(databasePath);
        migrated.exec("PRAGMA user_version = 27; UPDATE small SET value = 'after migration';");
      }
      await restoreDoctorMigrationBackup({
        sourcePath: databasePath,
        backupPath: archives[0]!,
        env: fixture.env,
      });
      using restored = new DatabaseSync(databasePath, { readOnly: true });
      expect(restored.prepare("SELECT value FROM small").get()?.value).toBe(committed);
      expect(restored.prepare("PRAGMA user_version").get()?.user_version).toBe(26);
    },
  );

  it.each(["-wal", "-journal"] as const)(
    "looks for orphan windows in a crashed store (%s) without touching it",
    async (sidecar) => {
      {
        using database = new DatabaseSync(fixture.agent);
        database.exec(`
          CREATE TABLE session_nodes (session_key TEXT PRIMARY KEY) STRICT;
          CREATE TABLE session_windows (session_id TEXT, session_key TEXT) STRICT;
          INSERT INTO session_nodes VALUES ('kept');
          INSERT INTO session_windows VALUES ('kept', 'kept');
        `);
      }
      leaveUnappliedSidecar(fixture.agent, sidecar);
      const before = liveFamily(fixture.agent);
      const probe = vi.spyOn(sessionWindowRepair, "hasSessionWindowOrphans");

      const result = await backup(true, [fixture.agent], [fixture.agent], {
        supportedVersion: 29,
        agentDatabaseTargets: [
          {
            agentId: "main",
            path: fixture.agent,
            realPath: fixture.agent,
            source: "configured",
          },
        ],
      });

      expect(probe.mock.results).toEqual([{ type: "return", value: false }]);
      expect(result).toMatchObject({ warnings: [] });
      expect(liveFamily(fixture.agent)).toEqual(before);
      expect(listBackups(fixture.agent)).toHaveLength(1);
    },
  );

  it.each(["returns false", "throws"])(
    "fails when the private copy of a crashed store stays behind (cleanup %s)",
    async (outcome) => {
      leaveUnappliedSidecar(fixture.agent, "-wal");
      const prepare = snapshotSource.prepareSqliteReadOnlyLocation;
      vi.spyOn(snapshotSource, "prepareSqliteReadOnlyLocation").mockImplementation(
        async (pathname, options) => {
          const copy = await prepare(pathname, options);
          if (pathname !== fixture.agent) {
            return copy;
          }
          return {
            ...copy,
            cleanupAsync: async () => {
              await copy.cleanupAsync();
              if (outcome === "throws") {
                throw new SqliteSnapshotCleanupError("copy is busy");
              }
              return false;
            },
          };
        },
      );

      await expect(backup()).rejects.toThrow(SqliteSnapshotCleanupError);
    },
  );

  it("reuses the original scoped image after one database has already migrated", async () => {
    const secondAgent = path.join(path.dirname(fixture.agent), "second.sqlite");
    seedDatabase(secondAgent);
    const inventory = [fixture.agent, secondAgent];
    await backup(true, inventory);
    const original = listBackups(fixture.agent)[0]!;
    const originalBytes = fs.readFileSync(original);
    {
      using migrated = new DatabaseSync(fixture.agent);
      migrated.exec("PRAGMA user_version = 27; UPDATE small SET value = 'partially migrated'");
    }
    await backup(true, [secondAgent], inventory);
    expect(listBackups(fixture.agent)).toEqual([original]);
    expect(fs.readFileSync(original)).toEqual(originalBytes);
    using live = new DatabaseSync(fixture.agent, { readOnly: true });
    expect(live.prepare("SELECT value FROM small").get()?.value).toBe("partially migrated");
  });

  it.each(["undeclared", "virtual"])(
    "uses full images for the whole group with a %s table scope",
    async (kind) => {
      const secondAgent = path.join(path.dirname(fixture.agent), "second.sqlite");
      seedDatabase(secondAgent);
      if (kind === "undeclared") {
        vi.mocked(schemaScope.resolveSchemaMigrationBackupTables)
          .mockReturnValueOnce(declaredTables)
          .mockReturnValueOnce(undefined);
      } else {
        using virtual = new DatabaseSync(secondAgent);
        virtual.exec(`
        DROP TABLE small;
        CREATE VIRTUAL TABLE small USING fts5(value);
        INSERT INTO small VALUES ('searchable history');
      `);
      }
      await backup(true, [fixture.agent, secondAgent]);
      for (const database of [fixture.agent, secondAgent, fixture.shared]) {
        expectFullBackup(database);
      }
    },
  );

  it.each([
    "full-only repair",
    "undeclared",
    "OPENCLAW_UPDATE_IN_PROGRESS",
    "OPENCLAW_UPDATE_POST_CORE_CONVERGENCE",
    "OPENCLAW_UPDATE_PARENT_SUPPORTS_DOCTOR_CONFIG_WRITE",
  ])("replaces scoped images with full images for %s", async (marker) => {
    await backup();
    const earlierBackups = [fixture.agent, fixture.shared].flatMap(listBackups);
    expect(earlierBackups.some((archive) => archive.endsWith(".scoped.bak"))).toBe(true);
    if (marker === "full-only repair") {
      await withDoctorSqliteMaintenanceLock({
        env: fixture.env,
        operation: "test full-only repair backup",
        protectedPaths: [fixture.agent, fixture.shared],
        run: (authority) =>
          backupDoctorSqliteDatabases({
            env: fixture.env,
            pendingDatabasePaths: [fixture.agent],
            databasePaths: [fixture.agent],
            authority,
          }),
      });
    } else {
      if (marker === "undeclared") {
        vi.mocked(schemaScope.resolveSchemaMigrationBackupTables).mockReturnValue(undefined);
      } else {
        fixture.env[marker] = "1";
      }
      await backup();
    }
    expectFullBackup(fixture.agent, earlierBackups);
    expectFullBackup(fixture.shared, earlierBackups);
  });
});
