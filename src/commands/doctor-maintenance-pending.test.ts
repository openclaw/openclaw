import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { checkDoctorStateSchemaPending } from "../flows/doctor-health-startup.js";
import * as integrityWorker from "../infra/sqlite-integrity-worker.js";
import * as integrity from "../infra/sqlite-integrity.js";
import { createLegacyDatabaseFixture } from "../infra/state-migrations.media-persistence.test-support.js";
import { resolvePendingLegacyStateDirMigrationPaths } from "../infra/state-migrations.state-dir.js";
import {
  closeDatabases,
  databaseFixture,
  supportedVersions,
} from "../state/database-preflight-fixtures.test-support.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "../state/openclaw-agent-db-contract.js";
import * as agentSchema from "../state/openclaw-agent-db-schema.js";
import { closeOpenClawAgentDatabasesAsync } from "../state/openclaw-agent-db.js";
import { getOpenClawAgentMigrationSchema } from "../state/openclaw-agent-schema-history.js";
import { OPENCLAW_AGENT_SCHEMA_V26_SQL } from "../state/openclaw-agent-schema-v25.test-support.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { beginAgentDeletionJournal } from "../test-utils/agent-deletion-journal.js";
import {
  checkDoctorAgentDeletionJournalPending,
  repairDoctorAgentDeletionJournal,
} from "./doctor-agent-deletion-journal.js";
import { prepareDoctorDatabasePreflight } from "./doctor-database-preflight.js";
import {
  checkDoctorDatabaseMigrationsPending,
  prepareDoctorMigrationBackups,
} from "./doctor-heartbeat-migration-backup.js";
import { traceDoctorMaintenancePending } from "./doctor-maintenance-pending.js";
import { withMaintenance } from "./doctor-schema-migrations.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

afterEach(async () => {
  closeDatabases();
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function capturePendingTrace() {
  vi.stubEnv("OPENCLAW_GATEWAY_STARTUP_TRACE", "1");
  const lines: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    lines.push(String(chunk));
    return true;
  });
  return () =>
    lines.filter((line) => line.includes("doctor.pending.") && line.includes("pending="));
}

function snapshotTree(root: string): Array<[string, string, bigint]> {
  const entries: Array<[string, string, bigint]> = [];
  const visit = (pathname: string) => {
    const stat = fs.lstatSync(pathname, { bigint: true });
    const bytes = stat.isFile() ? fs.readFileSync(pathname).toString("base64") : "";
    entries.push([path.relative(root, pathname), bytes, stat.mtimeNs]);
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(pathname).toSorted()) {
        visit(path.join(pathname, name));
      }
    }
  };
  visit(root);
  return entries;
}

describe("Doctor maintenance pending contract", () => {
  it("treats a step without a check as work and traces the default", async () => {
    const trace = capturePendingTrace();

    await expect(traceDoctorMaintenancePending("config-flow")).resolves.toBe(true);

    expect(trace()).toEqual([
      expect.stringMatching(/doctor\.pending\.config-flow .* pending=work check=default /u),
    ]);
  });

  it.each([
    ["none", false],
    ["work", true],
    ["undecidable", true],
  ] as const)("reports an owner answer of %s as work=%s", async (answer, work) => {
    const trace = capturePendingTrace();

    await expect(traceDoctorMaintenancePending("state-schema", () => answer)).resolves.toBe(work);

    expect(trace()).toEqual([
      expect.stringMatching(new RegExp(`pending=${answer} check=owner `, "u")),
    ]);
  });

  it("counts a failing check as undecidable work", async () => {
    const trace = capturePendingTrace();

    await expect(
      traceDoctorMaintenancePending("sqlite-nocow", async () => {
        throw new Error("probe failed");
      }),
    ).resolves.toBe(true);

    expect(trace()).toEqual([expect.stringMatching(/pending=undecidable check=owner /u)]);
  });
});

describe("legacy state directory check", () => {
  it("finds a pending move from path metadata without touching either root", () => {
    const home = tempDirs.make("doctor-pending-legacy-");
    const legacy = path.join(home, ".clawdbot");
    fs.mkdirSync(path.join(legacy, "agents"), { recursive: true });
    fs.writeFileSync(path.join(legacy, "clawdbot.json"), '{"gateway":{}}');
    const env = { HOME: home };
    const before = snapshotTree(home);

    expect(resolvePendingLegacyStateDirMigrationPaths({ env })).toEqual({
      source: legacy,
      target: path.join(home, ".openclaw"),
    });
    expect(snapshotTree(home)).toEqual(before);

    fs.mkdirSync(path.join(home, ".openclaw"));
    const moved = snapshotTree(home);
    expect(resolvePendingLegacyStateDirMigrationPaths({ env })).toBeUndefined();
    expect(snapshotTree(home)).toEqual(moved);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "cannot decide when the home cannot be inspected",
    async () => {
      const home = tempDirs.make("doctor-pending-legacy-unreadable-");
      fs.chmodSync(home, 0o000);
      try {
        const trace = capturePendingTrace();
        await expect(
          traceDoctorMaintenancePending("legacy-state-dir", () =>
            resolvePendingLegacyStateDirMigrationPaths({ env: { HOME: home } }) ? "work" : "none",
          ),
        ).resolves.toBe(true);
        expect(trace()).toEqual([expect.stringMatching(/pending=undecidable check=owner /u)]);
      } finally {
        fs.chmodSync(home, 0o700);
      }
    },
  );
});

describe("state schema check", () => {
  it("reads the prepared preflight and leaves the state database unchanged", async () => {
    const fixture = databaseFixture(tempDirs.make("doctor-pending-state-schema-"));
    fixture.state();
    closeDatabases();
    const before = snapshotTree(fixture.dir);

    expect(checkDoctorStateSchemaPending(await fixture.inspect({ scope: "state" }))).toBe("none");
    const newerRelease = await fixture.inspect({
      scope: "state",
      supportedVersions: { state: supportedVersions.state + 1, agent: supportedVersions.agent },
    });
    expect(checkDoctorStateSchemaPending(newerRelease)).toBe("work");

    expect(snapshotTree(fixture.dir)).toEqual(before);
  });
});

function snapshotStores(paths: readonly string[]) {
  return paths.flatMap((pathname) =>
    ["", "-wal", "-shm"].map((suffix) => {
      const file = `${pathname}${suffix}`;
      if (!fs.existsSync(file)) {
        return [file];
      }
      const stat = fs.statSync(file, { bigint: true });
      return suffix === "-shm"
        ? [file, stat.ino]
        : [file, fs.readFileSync(file).toString("base64"), stat.mtimeNs, stat.ino];
    }),
  );
}

function holdOpen(pathname: string) {
  const database = new DatabaseSync(pathname);
  database.prepare("SELECT count(*) FROM sqlite_schema").get();
  return database;
}

describe("database migrations check", () => {
  it.each([
    { version: 26, busy: undefined },
    { version: 49, busy: undefined },
    { version: 49, busy: 225 },
  ])(
    "reports a pending agent schema migration as work until the step migrates it (v$version, busy $busy)",
    async ({ version, busy }) => {
      const env = { OPENCLAW_STATE_DIR: tempDirs.make("doctor-pending-migrations-") };
      vi.stubEnv("OPENCLAW_STATE_DIR", env.OPENCLAW_STATE_DIR);
      const configPath = path.join(env.OPENCLAW_STATE_DIR, "openclaw.json");
      vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
      vi.stubEnv("OPENCLAW_TIMEOUTS", undefined);
      if (busy !== undefined) {
        fs.writeFileSync(
          configPath,
          JSON.stringify({ timeouts: { "database.sqlite.busy": busy } }),
        );
      }
      const statePath = openOpenClawStateDatabase({ env }).path;
      const agentPath = path.join(
        env.OPENCLAW_STATE_DIR,
        "agents/main/agent/openclaw-agent.sqlite",
      );
      fs.mkdirSync(path.dirname(agentPath), { recursive: true });
      {
        using legacy = new DatabaseSync(agentPath);
        legacy.exec(
          version === 26 ? OPENCLAW_AGENT_SCHEMA_V26_SQL : getOpenClawAgentMigrationSchema(49),
        );
        legacy.exec(`PRAGMA user_version = ${version}`);
        legacy
          .prepare(
            "INSERT INTO schema_meta (meta_key, role, schema_version, agent_id, created_at, updated_at) VALUES ('primary', 'agent', ?, 'main', 1, 1)",
          )
          .run(version);
      }
      const check = (schemas: Awaited<ReturnType<typeof prepareDoctorDatabasePreflight>>) =>
        checkDoctorDatabaseMigrationsPending({ schemas, env, automaticRepair: false });
      const preflight = await prepareDoctorDatabasePreflight();
      expect(preflight.pendingMigrations).toEqual([
        expect.objectContaining({ kind: "agent", path: agentPath }),
      ]);

      const gateway = holdOpen(agentPath);
      const pendingBefore = snapshotStores([statePath, agentPath]);
      await expect(check(preflight)).resolves.toBe("work");
      expect(snapshotStores([statePath, agentPath])).toEqual(pendingBefore);
      gateway.close();
      const readWait = (db: DatabaseSync) => db.prepare("PRAGMA busy_timeout").get()?.timeout;
      const readerWaits: unknown[] = [];
      const writerWaits: unknown[] = [];
      const integritySteps = integrity.sqliteIntegrityCheckSteps;
      vi.spyOn(integrity, "sqliteIntegrityCheckSteps").mockImplementation((db, label, ...args) => {
        if (label === agentPath) {
          readerWaits.push(readWait(db));
        }
        return integritySteps(db, label, ...args);
      });
      const worker = vi.spyOn(integrityWorker, "assertSqliteIntegrityInWorker");
      const ensureSchema = agentSchema.ensureOpenClawAgentDatabaseSchemaSteps;
      vi.spyOn(agentSchema, "ensureOpenClawAgentDatabaseSchemaSteps").mockImplementation(
        function* (db, options) {
          if (options.path !== agentPath || !options.versionMigrationOnly) {
            yield* ensureSchema(db, options);
            return;
          }
          writerWaits.push(readWait(db));
          yield* ensureSchema(db, options);
          writerWaits.push(readWait(db));
        },
      );
      await withMaintenance(() =>
        prepareDoctorMigrationBackups({
          schemas: preflight,
          env,
          check: "quick",
          verifiedSnapshots: [],
          automaticRepair: false,
          runtime: { log: () => {} },
          measure: (_name, run) => Promise.resolve(run()),
        }),
      );
      if (version === 49) {
        expect({
          reader: readerWaits,
          worker: worker.mock.calls.filter(([file]) => file === agentPath).map(([, wait]) => wait),
          writer: writerWaits,
        }).toEqual({
          reader: [busy ?? 0],
          worker: [busy ?? 5_000],
          writer: [busy ?? 0, busy ?? 5_000],
        });
      }
      {
        using migrated = new DatabaseSync(agentPath, { readOnly: true });
        expect(migrated.prepare("PRAGMA user_version").get()?.user_version).toBe(
          OPENCLAW_AGENT_SCHEMA_VERSION,
        );
      }

      const current = await prepareDoctorDatabasePreflight();
      const restarted = holdOpen(agentPath);
      const before = snapshotStores([statePath, agentPath]);
      const files = fs.readdirSync(path.dirname(agentPath)).toSorted();
      await expect(check(current)).resolves.toBe("none");
      expect(snapshotStores([statePath, agentPath])).toEqual(before);
      expect(fs.readdirSync(path.dirname(agentPath)).toSorted()).toEqual(files);
      restarted.close();
    },
  );
});

describe("agent deletion journal check", () => {
  it("reports unusable journal history as work until Doctor quarantines it", async () => {
    const env = { OPENCLAW_STATE_DIR: fs.realpathSync(tempDirs.make("doctor-pending-journal-")) };
    vi.stubEnv("OPENCLAW_STATE_DIR", env.OPENCLAW_STATE_DIR);
    const agentPath = createLegacyDatabaseFixture({
      agentId: "openclaw",
      env,
      eventsBySession: {},
    });
    beginAgentDeletionJournal(
      {
        agentId: "openclaw",
        operationId: "unusable-deletion",
        agentDir: path.dirname(agentPath),
        workspaceDir: path.join(env.OPENCLAW_STATE_DIR, "workspace-openclaw"),
        sessionsDir: path.join(env.OPENCLAW_STATE_DIR, "agents", "openclaw", "sessions"),
        deleteFiles: false,
        databasePaths: [],
      },
      { env },
    );
    const statePath = openOpenClawStateDatabase({ env }).path;
    const cfg = { agents: { entries: { main: {} } }, plugins: { enabled: false } };
    const preflight = await prepareDoctorDatabasePreflight({ cfg });
    const before = snapshotStores([statePath]);

    expect(checkDoctorAgentDeletionJournalPending({ preflight, env })).toBe("work");
    expect(snapshotStores([statePath])).toEqual(before);

    const repaired = await repairDoctorAgentDeletionJournal({ preflight, shouldRepair: true, env });
    expect(repaired.changes.join("\n")).toContain("Quarantined unusable agent deletion journal");
    const next = await prepareDoctorDatabasePreflight({ cfg });
    const settled = snapshotStores([statePath]);
    expect(checkDoctorAgentDeletionJournalPending({ preflight: next, env })).toBe("none");
    expect(snapshotStores([statePath])).toEqual(settled);
    expect(
      (await repairDoctorAgentDeletionJournal({ preflight: next, shouldRepair: true, env }))
        .changes,
    ).toEqual([]);
  });
});
