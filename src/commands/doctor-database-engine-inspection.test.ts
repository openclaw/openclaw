import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { hasLocalAuthProfileStoreSourceAsync } from "../agents/auth-profiles/source-check.js";
import { writeFixtureJsonSync } from "../cli/cli-fixtures.test-support.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { cleanupSnapshotOperations } from "../infra/sqlite-readonly-location-cleanup.js";
import * as sqliteWorker from "../infra/sqlite-readonly-worker.js";
import { withSqliteSnapshotReuse } from "../infra/sqlite-snapshot-reuse.js";
import {
  getArtifactPreservingSqliteRead,
  prepareArtifactPreservingSqliteRead,
} from "../infra/sqlite-snapshot-source.js";
import * as staging from "../infra/sqlite-snapshot-staging.js";
import { resolvePluginSourceCaptureFallbackPrefix } from "../plugins/plugin-source-capture-path.js";
import { seedInstalledPluginIndex } from "../plugins/test-helpers/installed-plugin-index.js";
import { writeManagedNpmPlugin } from "../plugins/test-helpers/managed-npm-plugin.js";
import { withArtifactPreservingStateReads } from "../state/artifact-preserving-state-reads.js";
import {
  closeOpenClawAgentDatabasesAsync,
  openOpenClawAgentDatabase,
} from "../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  inspectDoctorDatabaseEngines,
  type DoctorDatabaseEngineInspection,
} from "./doctor-database-engine-inspection.js";

const tempDirs = useAutoCleanupTempDirTracker(afterAll);
let root: string;
let inspection: DoctorDatabaseEngineInspection;
const config = { database: { engine: "postgres" as const } };

beforeAll(async () => {
  root = tempDirs.make("doctor-engine-inspection-");
  for (const engine of ["sqlite", "postgres"] as const) {
    const directory = path.join(root, ...(engine === "postgres" ? ["voice-calls"] : []), "state");
    fs.mkdirSync(directory, { recursive: true });
    using db = openNodeSqliteDatabase(path.join(directory, "openclaw.sqlite"));
    if (engine === "postgres") {
      db.exec(
        "CREATE TABLE openclaw_engine_anchor(store_id TEXT, engine TEXT, schema TEXT); INSERT INTO openclaw_engine_anchor VALUES ('fixture-store', 'postgres', 'fixture_namespace')",
      );
    } else {
      db.exec("CREATE TABLE fixture(value TEXT)");
    }
  }
  inspection = await inspectDoctorDatabaseEngines({
    config,
    stateDir: root,
    env: { OPENCLAW_STATE_DIR: root },
  });
});

describe("Doctor physical engine inspection", () => {
  it("does not require optional plugin port descriptors when their stores are absent", async () => {
    const stateDir = tempDirs.make("doctor-engine-absent-stores-");
    vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_PLUGINS", "1");
    try {
      const absent = await inspectDoctorDatabaseEngines({
        config: {},
        stateDir,
        env: {
          OPENCLAW_STATE_DIR: stateDir,
          HOME: stateDir,
          OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
        },
      });
      expect(absent.discoveryFailed).toBe(false);
      expect(absent.stores).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ family: "team-reports", path: null, issues: [] }),
        ]),
      );
      expect(fs.readdirSync(stateDir)).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("reports all physical state engines despite incompatible configuration without changing artifacts", () => {
    expect(inspection.observed.state).toEqual(["sqlite", "postgres"]);
    expect(inspection.stateRoots.map(({ physical }) => physical.engine)).toEqual([
      "sqlite",
      "postgres",
    ]);
    expect(inspection.discoveryFailed).toBe(true);
    expect(fs.readdirSync(path.join(root, "state"))).toEqual(["openclaw.sqlite"]);
    expect(fs.readdirSync(path.join(root, "voice-calls", "state"))).toEqual(["openclaw.sqlite"]);
  });

  it.each(["unchanged", "linked", "stale", "unused", "auth-first", "stale-auth", "settled-auth"])(
    "hands off the %s agent image and awaits retirement",
    (scenario) =>
      withOpenClawTestState(
        { label: "doctor-engine-image", env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } },
        async ({ env, stateDir }) => {
          const source = openOpenClawAgentDatabase({ agentId: "main", env }).path;
          await closeOpenClawAgentDatabasesAsync();
          const aged = new Date(Date.now() - 60_000);
          fs.utimesSync(source, aged, aged);
          const profileRoot =
            scenario === "linked" ? path.join(path.dirname(stateDir), "linked-state") : stateDir;
          if (scenario === "linked") {
            fs.symlinkSync(stateDir, profileRoot, "junction");
          }
          const allocate = vi.spyOn(staging, "createSqliteSnapshotStagingDirectorySync");
          const removeSync = vi.spyOn(fs, "rmSync");
          try {
            const location = await withSqliteSnapshotReuse(() =>
              withArtifactPreservingStateReads(
                async () => {
                  const result = await inspectDoctorDatabaseEngines({
                    config: {},
                    env,
                    stateDir: profileRoot,
                  });
                  expect(
                    result.stores?.find(
                      (store) => store.family === "agent" && store.path === fs.realpathSync(source),
                    ),
                  ).toMatchObject({ observed: "sqlite", issues: [] });
                  const image = path.join(allocate.mock.results[0]!.value, "database.sqlite");
                  expect(fs.existsSync(image)).toBe(true);
                  if (scenario === "unused") {
                    return image;
                  }
                  if (scenario === "stale-auth" || scenario === "settled-auth") {
                    {
                      using db = openNodeSqliteDatabase(source);
                      db.exec(
                        `INSERT INTO auth_profile_store (store_key, store_json, updated_at) VALUES ('primary', '{"version":1,"profiles":{}}', 1)`,
                      );
                    }
                    if (scenario === "settled-auth") {
                      fs.utimesSync(source, aged, aged);
                    }
                    const create = staging.createSqliteSnapshotStagingDirectory;
                    const stage = vi
                      .spyOn(staging, "createSqliteSnapshotStagingDirectory")
                      .mockImplementation((...args) => {
                        expect(fs.existsSync(image)).toBe(false);
                        return create(...args);
                      });
                    try {
                      expect(await hasLocalAuthProfileStoreSourceAsync(path.dirname(source))).toBe(
                        true,
                      );
                      expect(stage).toHaveBeenCalledOnce();
                    } finally {
                      stage.mockRestore();
                    }
                    expect(removeSync.mock.calls.map(([file]) => file)).not.toContain(image);
                    const replacement = getArtifactPreservingSqliteRead(source)?.canonicalPath;
                    expect(replacement).toBeDefined();
                    expect(replacement).not.toBe(image);
                    return replacement!;
                  }
                  if (scenario === "auth-first") {
                    const read = vi.spyOn(sqliteWorker, "runSqliteReadOnlyWorker");
                    try {
                      expect(await hasLocalAuthProfileStoreSourceAsync(path.dirname(source))).toBe(
                        false,
                      );
                      expect(
                        read.mock.calls.map(([file, options]) => [file, options.mode]),
                      ).toEqual([[fs.realpathSync(image), "auth-profile-rows"]]);
                    } finally {
                      read.mockRestore();
                    }
                  }
                  if (scenario === "stale") {
                    using db = openNodeSqliteDatabase(source);
                    db.exec("CREATE TABLE changed_after_inspection (id INTEGER)");
                  }
                  await prepareArtifactPreservingSqliteRead(source);
                  const selected = getArtifactPreservingSqliteRead(source)?.canonicalPath;
                  if (scenario === "stale") {
                    expect(fs.existsSync(image)).toBe(false);
                    expect(selected).toBeDefined();
                    expect(selected).not.toBe(image);
                  } else {
                    expect(selected).toBe(fs.realpathSync(image));
                  }
                  return image;
                },
                { agentDatabases: true },
              ),
            );
            expect(fs.existsSync(location)).toBe(false);
            expect(removeSync.mock.calls.map(([file]) => file)).not.toContain(location);
          } finally {
            allocate.mockRestore();
            removeSync.mockRestore();
          }
        },
      ),
  );

  it.each(["EBUSY", "EACCES", "payload", "stale"])("keeps results on %s failure", (failure) =>
    withOpenClawTestState(
      { label: "doctor-engine-busy", env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } },
      async ({ env, stateDir }) => {
        const source = openOpenClawAgentDatabase({ agentId: "main", env }).path;
        await closeOpenClawAgentDatabasesAsync();
        const aged = new Date(Date.now() - 60_000);
        fs.utimesSync(source, aged, aged);
        using allocate = vi.spyOn(staging, "createSqliteSnapshotStagingDirectorySync");
        const remove = fs.promises.rm;
        const payload = failure === "payload" || failure === "stale";
        try {
          using _ = vi.spyOn(fs.promises, "rm").mockImplementation(async (target, options) => {
            const directory = allocate.mock.results[0]?.value;
            if (
              directory &&
              target === (payload ? path.join(directory, "database.sqlite") : directory)
            ) {
              throw Object.assign(new Error("snapshot removal failed"), {
                code: payload ? "EBUSY" : failure,
                syscall: payload ? "unlink" : "rmdir",
              });
            }
            return remove(target, options);
          });
          const report = await withSqliteSnapshotReuse(() =>
            withArtifactPreservingStateReads(
              async () => {
                const result = await inspectDoctorDatabaseEngines({ config: {}, env, stateDir });
                if (failure === "stale") {
                  fs.utimesSync(source, new Date(), new Date());
                  using stage = vi.spyOn(staging, "createSqliteSnapshotStagingDirectory");
                  await expect(prepareArtifactPreservingSqliteRead(source)).rejects.toThrow(
                    "SQLite inspection snapshot cleanup failed. The previous temporary copy blocked a fresh read. Retry `openclaw doctor --lint` once the temporary file is released.",
                  );
                  expect(stage).not.toHaveBeenCalled();
                }
                return result;
              },
              { agentDatabases: true },
            ),
          );
          expect(report.observed.agent).toEqual(["sqlite"]);
          const directory = allocate.mock.results[0]!.value;
          expect(fs.existsSync(directory)).toBe(true);
          expect(fs.existsSync(path.join(directory, "database.sqlite"))).toBe(payload);
        } finally {
          await cleanupSnapshotOperations();
        }
        expect(fs.existsSync(allocate.mock.results[0]!.value)).toBe(false);
      },
    ),
  );

  it("removes an installed plugin's Doctor contract capture when inspection ends", () =>
    withOpenClawTestState(
      { label: "doctor-engine-contract-capture", env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } },
      async (state) => {
        const pluginId = "inactive-memory";
        const packageDir = writeManagedNpmPlugin({
          stateDir: state.stateDir,
          packageName: "inactive-memory-package",
          pluginId,
          version: "1.0.0",
        });
        writeFixtureJsonSync(path.join(packageDir, "openclaw.plugin.json"), {
          id: pluginId,
          kind: "memory",
          doctorContract: { stateMigrations: [{ id: "inactive-memory-rows" }] },
          configSchema: { type: "object" },
        });
        fs.writeFileSync(
          path.join(packageDir, "dist", "doctor-contract-api.js"),
          `export const stateMigrations = [{
  id: "inactive-memory-rows",
  label: "Inactive memory rows",
  detectLegacyState: async () => null,
  migrateLegacyState: async () => ({ changes: [], warnings: [] }),
}];
`,
        );
        const pluginConfig = {
          plugins: { entries: { [pluginId]: { enabled: true } }, slots: { memory: "memory-core" } },
        };
        await state.writeConfig(pluginConfig);
        await seedInstalledPluginIndex(
          { [pluginId]: { source: "npm", installPath: packageDir } },
          { config: pluginConfig, env: state.env },
        );
        const prefix = resolvePluginSourceCaptureFallbackPrefix(state.stateDir);

        const inspected = await inspectDoctorDatabaseEngines({
          config: pluginConfig,
          stateDir: state.stateDir,
          env: state.env,
        });

        expect(new Set(inspected.stores?.map((store) => store.legacyMigrations?.state))).toEqual(
          new Set(["none"]),
        );
        expect(fs.readdirSync(tmpdir()).filter((name) => name.startsWith(prefix))).toEqual([]);
      },
    ));
});
