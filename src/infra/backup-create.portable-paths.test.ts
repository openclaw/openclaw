import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { verifyBackupArchive } from "../commands/backup-verify.js";
import * as databaseBackup from "../snapshot/database-backup.js";
import { unregisterOpenClawAgentDatabase } from "../state/openclaw-agent-db-registry.js";
import {
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
} from "../state/openclaw-agent-db.js";
import {
  closeOpenClawStateDatabase,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import type { OpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { buildBackupArchivePath } from "./backup-archive-path-policy.js";
import { declarePluginSqliteResources } from "./backup-create-family.test-support.js";
import { createBackupArchive } from "./backup-create.js";
import { listArchiveEntries, withIsolatedBackupState } from "./backup-create.test-support.js";
import * as backupSqliteSnapshot from "./backup-sqlite-snapshot.js";
import * as backupTarWalk from "./backup-tar-walk.js";
import { hasErrnoCode } from "./errno.js";
import { requireNodeSqlite } from "./node-sqlite.js";
import * as sqliteSnapshotSource from "./sqlite-snapshot-source.js";

const nowMs = Date.UTC(2026, 10, 20, 8, 0, 0);

async function writeCaseOnlyPair(
  dir: string,
  skip: (note: string) => never,
  names = ["Example_0.json", "example_0.json"],
): Promise<{ upper: string; lower: string }> {
  await fs.mkdir(dir, { recursive: true });
  const upper = path.join(dir, names[0]);
  const lower = path.join(dir, names[1]);
  await fs.writeFile(upper, '{"variant":"upper"}\n');
  try {
    await fs.writeFile(lower, '{"variant":"lower"}\n', { flag: "wx" });
  } catch (error) {
    if (hasErrnoCode(error, "EEXIST")) {
      skip("requires a case-sensitive filesystem");
    }
    throw error;
  }
  return { upper, lower };
}

function withWorkspaceState(
  run: (state: OpenClawTestState, outputDir: string) => Promise<void>,
  workspaceDir = (state: OpenClawTestState) => state.workspaceDir,
) {
  return withIsolatedBackupState(
    { layout: "split", prefix: "openclaw-backup-portable-", scenario: "minimal" },
    async (state) => {
      await state.writeConfig({
        agents: { entries: { main: { workspace: workspaceDir(state) } } },
      });
      const outputDir = state.path("backups");
      await fs.mkdir(outputDir, { recursive: true });
      await run(state, outputDir);
    },
  );
}

it("rejects included case-only path collisions before capture or archive writes", async ({
  skip,
}) => {
  await withWorkspaceState(async (state, outputDir) => {
    const { upper, lower } = await writeCaseOnlyPair(
      path.join(state.workspaceDir, "artifacts"),
      skip,
    );
    using snapshots = vi.spyOn(backupSqliteSnapshot, "createBackupSqliteSnapshotPlan");
    using walk = vi.spyOn(backupTarWalk, "walkBackupTar");

    const error = await createBackupArchive({
      output: outputDir,
      includeWorkspace: true,
      nowMs,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toMatch(/differ only by letter case or Unicode normalization/u);
    expect(message).toContain(upper);
    expect(message).toContain(lower);
    expect(message).toContain("--no-include-workspace");
    expect(snapshots).not.toHaveBeenCalled();
    expect(walk).not.toHaveBeenCalled();
    expect(await fs.readdir(outputDir)).toEqual([]);
    expect(await fs.readFile(upper, "utf8")).toBe('{"variant":"upper"}\n');
    expect(await fs.readFile(lower, "utf8")).toBe('{"variant":"lower"}\n');
  });
});

it("rejects names that differ only by Unicode normalization", async () => {
  await withWorkspaceState(async (state, outputDir) => {
    const composed = path.join(state.workspaceDir, "caf\u00e9.md");
    const decomposed = path.join(state.workspaceDir, "cafe\u0301.md");
    await fs.writeFile(composed, "composed\n");
    await fs.writeFile(decomposed, "decomposed\n", { flag: "a" });
    const names = await fs.readdir(state.workspaceDir);
    // Normalizing filesystems store both spellings as one file.
    const distinct = names.includes("caf\u00e9.md") && names.includes("cafe\u0301.md");

    const created = createBackupArchive({ output: outputDir, includeWorkspace: true, nowMs });
    if (distinct) {
      await expect(created).rejects.toThrow(/differ only by letter case or Unicode normalization/u);
      expect(await fs.readdir(outputDir)).toEqual([]);
    } else {
      await expect(created).resolves.toMatchObject({ dryRun: false });
    }
  });
});

it("does not reject collisions inside excluded workspaces", async ({ skip }) => {
  await withWorkspaceState(async (state, outputDir) => {
    await writeCaseOnlyPair(path.join(state.workspaceDir, "artifacts"), skip);

    const result = await createBackupArchive({
      output: outputDir,
      includeWorkspace: false,
      nowMs,
    });

    await expect(verifyBackupArchive(result.archivePath)).resolves.toMatchObject({
      ok: true,
    });
  });
});

it("suggests --no-include-workspace for a workspace nested in the state directory", async ({
  skip,
}) => {
  await withWorkspaceState(
    async (state, outputDir) => {
      await writeCaseOnlyPair(state.statePath("workspace", "artifacts"), skip);

      await expect(
        createBackupArchive({ output: outputDir, includeWorkspace: true, nowMs }),
      ).rejects.toThrow(/Rename or move one of them or pass --no-include-workspace/u);
      expect(await fs.readdir(outputDir)).toEqual([]);
    },
    (state) => state.statePath("workspace"),
  );
});

it("ignores collisions between transient SQLite files the archive omits", async ({ skip }) => {
  await withWorkspaceState(async (state, outputDir) => {
    await writeCaseOnlyPair(state.statePath("memory"), skip, [
      "main.sqlite.reindex-lock.sqlite",
      "Main.sqlite.reindex-lock.sqlite",
    ]);

    const result = await createBackupArchive({ output: outputDir, includeWorkspace: true, nowMs });

    await expect(verifyBackupArchive(result.archivePath)).resolves.toMatchObject({ ok: true });
  });
});

it.skipIf(process.platform === "win32")(
  "ignores an unmanaged SQLite link loop the archive omits beside a case-only twin",
  async ({ skip }) => {
    await withWorkspaceState(async (state, outputDir) => {
      const dir = state.statePath("foreign");
      await fs.mkdir(dir, { recursive: true });
      const regular = path.join(dir, "Cycle.sqlite");
      const loop = path.join(dir, "cycle.sqlite");
      await fs.writeFile(regular, "not a database\n");
      try {
        await fs.symlink("cycle.sqlite", loop);
      } catch (error) {
        if (hasErrnoCode(error, "EEXIST")) {
          skip("requires a case-sensitive filesystem");
        }
        throw error;
      }

      const result = await createBackupArchive({
        output: outputDir,
        includeWorkspace: true,
        nowMs,
      });

      await expect(verifyBackupArchive(result.archivePath)).resolves.toMatchObject({ ok: true });
      expect(await fs.readlink(loop)).toBe("cycle.sqlite");
    });
  },
);

it("ignores collisions inside managed agent trajectory directories the archive omits", async ({
  skip,
}) => {
  await withWorkspaceState(async (state, outputDir) => {
    const mainPath = path.join(state.agentDir(), "openclaw-agent.sqlite");
    const registeredPath = state.statePath("registered", "openclaw-agent.sqlite");
    openOpenClawAgentDatabase({ agentId: "main", path: mainPath, env: state.env });
    openOpenClawAgentDatabase({ agentId: "registered", path: registeredPath, env: state.env });
    closeOpenClawAgentDatabasesForTest();
    // Only discovery of the default agent layout can find this one.
    unregisterOpenClawAgentDatabase({ agentId: "main", path: mainPath, env: state.env });
    closeOpenClawStateDatabase();
    for (const databasePath of [mainPath, registeredPath]) {
      await writeCaseOnlyPair(`${databasePath}.trajectories`, skip, [
        "Example.json",
        "example.json",
      ]);
    }

    const result = await createBackupArchive({ output: outputDir, includeWorkspace: true, nowMs });

    await expect(verifyBackupArchive(result.archivePath)).resolves.toMatchObject({ ok: true });
  });
});

it("still rejects collisions in trajectory directories without a managed database", async ({
  skip,
}) => {
  await withWorkspaceState(async (state, outputDir) => {
    const { upper, lower } = await writeCaseOnlyPair(
      state.statePath("foreign", "openclaw-agent.sqlite.trajectories"),
      skip,
      ["Example.json", "example.json"],
    );

    const error = await createBackupArchive({
      output: outputDir,
      includeWorkspace: true,
      nowMs,
    }).catch((caught: unknown) => caught);

    expect((error as Error).message).toContain(upper);
    expect((error as Error).message).toContain(lower);
    expect(await fs.readdir(outputDir)).toEqual([]);
  });
});

it("finds collisions in a trajectory directory kept beside a PostgreSQL anchor before archiving", async ({
  skip,
}) => {
  await withWorkspaceState(async (state, outputDir) => {
    const agentPath = path.join(state.agentDir(), "openclaw-agent.sqlite");
    const agent = openOpenClawAgentDatabase({ agentId: "main", path: agentPath, env: state.env });
    agent.db.exec(`
      CREATE TABLE openclaw_engine_anchor (store_id TEXT, engine TEXT, schema TEXT);
      INSERT INTO openclaw_engine_anchor VALUES ('store', 'postgres', 'openclaw_main');
    `);
    closeOpenClawAgentDatabasesForTest();
    closeOpenClawStateDatabase();
    const { upper, lower } = await writeCaseOnlyPair(`${agentPath}.trajectories`, skip, [
      "Example.json",
      "example.json",
    ]);
    using postgresExport = vi
      .spyOn(databaseBackup, "capturePostgresBackup")
      .mockImplementation(async ({ directory }) => {
        await fs.mkdir(directory, { recursive: true });
        for (const name of ["anchor.sqlite", "database.sqlite", "manifest.json"]) {
          await fs.writeFile(path.join(directory, name), name);
        }
      });
    using walk = vi.spyOn(backupTarWalk, "walkBackupTar");

    const error = await createBackupArchive({
      output: outputDir,
      includeWorkspace: true,
      nowMs,
    }).catch((caught: unknown) => caught);

    expect((error as Error).message).toMatch(/differ only by letter case/u);
    expect((error as Error).message).toContain(upper);
    expect((error as Error).message).toContain(lower);
    expect(postgresExport).toHaveBeenCalledOnce();
    expect(walk).not.toHaveBeenCalled();
    expect(await fs.readdir(outputDir)).toEqual([]);
  });
});

it("ignores an ordinary file that collides with a live plugin WAL the archive folds in", async ({
  skip,
}) => {
  await withWorkspaceState(async (state, outputDir) => {
    await declarePluginSqliteResources(state);
    const databasePath = state.statePath("plugins", "dedicated", "cache.lock.sqlite");
    await fs.mkdir(path.dirname(databasePath), { recursive: true });
    const writer = new (requireNodeSqlite().DatabaseSync)(databasePath);
    try {
      writer.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA wal_autocheckpoint = 0;
        CREATE TABLE rows (value TEXT NOT NULL);
        INSERT INTO rows VALUES ('only-in-wal');
      `);
      expect((await fs.stat(`${databasePath}-wal`)).size).toBeGreaterThan(0);
      const ordinary = `${databasePath}-WAL`;
      try {
        await fs.writeFile(ordinary, "ordinary file\n", { flag: "wx" });
      } catch (error) {
        if (hasErrnoCode(error, "EEXIST")) {
          skip("requires a case-sensitive filesystem");
        }
        throw error;
      }

      const result = await createBackupArchive({ output: outputDir, nowMs });

      await expect(verifyBackupArchive(result.archivePath)).resolves.toMatchObject({ ok: true });
      const entries = await listArchiveEntries(result.archivePath);
      expect(entries).toContain(buildBackupArchivePath(result.archiveRoot, ordinary));
      expect(entries).not.toContain(
        buildBackupArchivePath(result.archiveRoot, `${databasePath}-wal`),
      );
    } finally {
      writer.close();
    }
  });
});

it("rejects an included collision without copying the shared database", async ({ skip }) => {
  await withWorkspaceState(async (state, outputDir) => {
    openOpenClawStateDatabase({ env: state.env });
    closeOpenClawStateDatabase();
    await writeCaseOnlyPair(path.join(state.workspaceDir, "artifacts"), skip);
    using copies = vi.spyOn(sqliteSnapshotSource, "prepareSqliteReadOnlyLocation");

    await expect(
      createBackupArchive({ output: outputDir, includeWorkspace: true, nowMs }),
    ).rejects.toThrow(/differ only by letter case/u);
    // Recording the failed run reads state normally; only artifact-preserving reads copy it.
    expect(copies.mock.calls.filter(([, options]) => options?.preserveSourceArtifacts)).toEqual([]);
    expect(await fs.readdir(outputDir)).toEqual([]);
  });
});
