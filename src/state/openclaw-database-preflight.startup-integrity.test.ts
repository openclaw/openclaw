import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import * as integrity from "../infra/sqlite-integrity.js";
import * as snapshots from "../infra/sqlite-snapshot-source.js";
import { readAgentDatabaseAdmissionRefusal } from "./agent-database-admission.js";
import { OpenClawAgentDatabaseMediaMigrationRequiredError } from "./openclaw-agent-db-migration-required.js";
import {
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
} from "./openclaw-agent-db.js";
import { assertOpenClawDatabasesReady } from "./openclaw-database-preflight.js";
import { snapshotPreflightSourceManifest } from "./openclaw-database-preflight.test-support.js";
import {
  clearOpenClawAgentIntegrityVerification,
  readOpenClawAgentIntegrityVerification,
} from "./openclaw-quarantine-store.js";
import { closeOpenClawStateDatabaseForTest } from "./openclaw-state-db.js";
import { resolveQuarantineStorePath } from "./openclaw-state-db.paths.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  vi.restoreAllMocks();
  closeOpenClawAgentDatabasesForTest();
  closeOpenClawStateDatabaseForTest();
});

it.each([false, true])(
  "reuses a clean closed-WAL receipt without a copy (legacy device: %s)",
  async (legacy) => {
    const env = { OPENCLAW_STATE_DIR: tempDirs.make("openclaw-clean-startup-") };
    const { path: agentPath } = openOpenClawAgentDatabase({ agentId: "main", env });
    closeOpenClawAgentDatabasesForTest();
    closeOpenClawStateDatabaseForTest();
    expect(readOpenClawAgentIntegrityVerification(agentPath, env)?.clean_close).toBe(1);
    expect(fs.existsSync(`${agentPath}-wal`)).toBe(false);
    expect(fs.existsSync(`${agentPath}-shm`)).toBe(false);
    if (legacy) {
      const store = new (requireNodeSqlite().DatabaseSync)(resolveQuarantineStorePath(env));
      try {
        // A previously installed gateway only recorded the local device number.
        store
          .prepare("UPDATE agent_integrity_verifications SET dev=?")
          .run(String(fs.statSync(agentPath, { bigint: true }).dev));
      } finally {
        store.close();
      }
    }
    const verifiedAt = readOpenClawAgentIntegrityVerification(agentPath, env)?.verified_at;
    const before = fs.readFileSync(agentPath);
    const prepare = snapshots.prepareSqliteReadOnlyLocation;
    vi.spyOn(snapshots, "prepareSqliteReadOnlyLocation").mockImplementation((pathname, options) => {
      if (pathname === agentPath) {
        throw new Error("No space for a full agent database snapshot");
      }
      return prepare(pathname, options);
    });
    const onAgentInspection = vi.fn();
    await expect(
      assertOpenClawDatabasesReady({
        env,
        operation: "gateway-startup",
        config: {},
        onAgentInspection,
      }),
    ).resolves.toBeUndefined();
    expect(onAgentInspection).toHaveBeenLastCalledWith(
      expect.objectContaining({ schemaSnapshotCount: 0 }),
    );
    expect(fs.readFileSync(agentPath)).toEqual(before);
    expect(readOpenClawAgentIntegrityVerification(agentPath, env)?.clean_close).toBe(1);
    openOpenClawAgentDatabase({ agentId: "main", env });
    closeOpenClawAgentDatabasesForTest();
    expect(readOpenClawAgentIntegrityVerification(agentPath, env)).toMatchObject({
      clean_close: 1,
      verified_at: verifiedAt,
      dev: String(fs.statSync(agentPath, { bigint: true }).dev),
    });
  },
);

it.each(["DELETE", "WAL", "closed WAL"])(
  "freshly checks startup integrity off the main thread and preserves %s source artifacts",
  async (mode) => {
    const stateDir = tempDirs.make("openclaw-startup-integrity-");
    const env = { OPENCLAW_STATE_DIR: stateDir };
    const agentPath = path.join(stateDir, "agents/main/agent/openclaw-agent.sqlite");
    openOpenClawAgentDatabase({ agentId: "main", path: agentPath, env });
    closeOpenClawAgentDatabasesForTest();
    closeOpenClawStateDatabaseForTest();
    // These raw writers model unclean external mutation, outside the lease owner.
    clearOpenClawAgentIntegrityVerification(agentPath, env);
    const { DatabaseSync } = requireNodeSqlite();
    const writer = mode === "closed WAL" ? undefined : new DatabaseSync(agentPath);
    writer?.exec(`PRAGMA journal_mode=${mode}; PRAGMA wal_autocheckpoint=0;`);
    const prepare = snapshots.prepareSqliteReadOnlyLocation;
    vi.spyOn(snapshots, "prepareSqliteReadOnlyLocation").mockImplementation((pathname, options) => {
      if (pathname === agentPath && mode !== "closed WAL") {
        throw new Error("No space for a full agent database snapshot");
      }
      return prepare(pathname, options);
    });
    const check = integrity.assertSqliteIntegrity;
    const mainThreadAgentChecks: string[] = [];
    vi.spyOn(integrity, "assertSqliteIntegrity").mockImplementation((database, label) => {
      if (label === agentPath) {
        mainThreadAgentChecks.push(label);
      }
      return check(database, label);
    });
    try {
      for (const damaged of [false, true]) {
        if (damaged) {
          const mutation = writer ?? new DatabaseSync(agentPath);
          try {
            mutation.exec(
              `PRAGMA foreign_keys = OFF; CREATE TABLE integrity_probe_parent(id INTEGER ${mode === "DELETE" ? "" : "PRIMARY KEY"}); CREATE TABLE integrity_probe_child(parent_id INTEGER REFERENCES integrity_probe_parent(id)); INSERT INTO integrity_probe_child VALUES (42);`,
            );
          } finally {
            if (!writer) {
              mutation.close();
            }
          }
        }
        const before = snapshotPreflightSourceManifest(
          stateDir,
          mode === "WAL" ? agentPath : undefined,
        );
        const readiness = assertOpenClawDatabasesReady({
          env,
          operation: "gateway-startup",
          config: {},
        });
        if (damaged) {
          await expect(readiness).rejects.toMatchObject({
            name: "SqliteIntegrityError",
            message: expect.stringContaining(`foreign_key_check failed for ${agentPath}`),
            ...(mode === "DELETE"
              ? {
                  cause: {
                    code: "ERR_SQLITE_ERROR",
                    errcode: 1,
                    message: expect.stringContaining("foreign key mismatch"),
                  },
                }
              : {}),
          });
        } else {
          await expect(readiness).resolves.toBeUndefined();
        }
        expect(mainThreadAgentChecks).toEqual([]);
        expect(
          snapshotPreflightSourceManifest(stateDir, mode === "WAL" ? agentPath : undefined),
        ).toEqual(before);
      }
    } finally {
      writer?.close();
    }
  },
);

it("isolates a corrupt foreign secondary before reporting its integrity failure", async () => {
  const env = { OPENCLAW_STATE_DIR: tempDirs.make("openclaw-startup-foreign-") };
  const agentPath = openOpenClawAgentDatabase({ agentId: "worker", env }).path;
  closeOpenClawAgentDatabasesForTest();
  closeOpenClawStateDatabaseForTest();
  const writer = new (requireNodeSqlite().DatabaseSync)(agentPath);
  try {
    writer.exec(
      "PRAGMA journal_mode=DELETE; PRAGMA foreign_keys=OFF; UPDATE schema_meta SET agent_id='foreign'; CREATE TABLE probe_parent(id INTEGER PRIMARY KEY); CREATE TABLE probe_child(parent_id REFERENCES probe_parent(id)); INSERT INTO probe_child VALUES (42);",
    );
    await expect(
      assertOpenClawDatabasesReady({
        env,
        operation: "gateway-startup",
        config: {
          agents: {
            entries: { main: {}, worker: {} },
            defaults: { systemAgent: { agentId: "main" } },
          },
        },
      }),
    ).resolves.toBeUndefined();
    expect(readAgentDatabaseAdmissionRefusal("worker", { env })).toMatchObject({
      embeddedOwnerId: "foreign",
    });
  } finally {
    writer.close();
  }
});

it("preserves the startup maintenance-required error class across the direct child", async () => {
  const env = { OPENCLAW_STATE_DIR: tempDirs.make("openclaw-startup-legacy-") };
  const agentPath = openOpenClawAgentDatabase({ agentId: "main", env }).path;
  closeOpenClawAgentDatabasesForTest();
  closeOpenClawStateDatabaseForTest();
  const writer = new (requireNodeSqlite().DatabaseSync)(agentPath);
  try {
    writer.exec(
      "PRAGMA journal_mode=DELETE; PRAGMA user_version=1; UPDATE schema_meta SET schema_version=1;",
    );
    await expect(
      assertOpenClawDatabasesReady({ env, operation: "gateway-startup", config: {} }),
    ).rejects.toBeInstanceOf(OpenClawAgentDatabaseMediaMigrationRequiredError);
  } finally {
    writer.close();
  }
});
