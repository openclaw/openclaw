import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { observeSettlement as trackSettlement } from "../agents/promise-settlement.test-support.js";
import { prepareGatewayStartupSessions } from "../gateway/server-startup-session-migration.js";
import { openNodeSqliteDatabase, requireNodeSqlite } from "../infra/node-sqlite.js";
import {
  publishSqliteDatabaseAdmission,
  revokeSqliteDatabaseAdmissionsForPath,
} from "../infra/sqlite-database-admission.js";
import { captureSqliteSchemaFacts, schemaAdmission } from "../infra/sqlite-schema-admission.js";
import * as snapshots from "../infra/sqlite-snapshot-source.js";
import { recordLegacyMigrationReceipt } from "../infra/state-migrations.receipts.js";
import { readAgentDatabaseAdmissionRefusal } from "./agent-database-admission.js";
import { withAgentDatabaseStartupAdmission } from "./agent-database-startup.js";
import {
  supportedVersions,
  compatible,
  databaseFixture,
  agentConfig,
  versionRow,
  closeDatabases,
  execSql,
} from "./database-preflight-fixtures.test-support.js";
import { getOpenClawAgentMigrationSchema } from "./openclaw-agent-schema-history.js";
import * as schemaInspection from "./openclaw-agent-schema-inspection-worker.js";
import { AGENT_SEARCH_CASE_SCHEMA_VERSION, agentReaderFloor } from "./openclaw-schema-versions.js";
import { runOpenClawStateWriteTransaction } from "./openclaw-state-db.js";

const tempDirs = useAutoCleanupTempDirTracker((cleanup) => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    closeDatabases();
    cleanup();
  });
});

function createFleet() {
  const base = databaseFixture(tempDirs.make("preflight-startup-prepared-"));
  const agentIds = ["first", "second", "third"];
  const config = agentConfig(agentIds, "first");
  const paths = agentIds.map((agentId) => base.agent(agentId).path);
  closeDatabases();
  for (const pathname of paths) {
    execSql(pathname, "PRAGMA journal_mode=DELETE;");
  }
  const onAgentInspection = vi.fn();
  const onRegisteredAgentDatabases = vi.fn();
  return {
    ...base,
    config,
    paths,
    agentIds,
    onAgentInspection,
    onRegisteredAgentDatabases,
    expectInspections: (count: number) =>
      expect(onAgentInspection).toHaveBeenLastCalledWith(
        count === 0
          ? expect.objectContaining({
              schemaInspectionCount: 0,
              schemaProcessCount: 0,
              schemaSnapshotCount: 0,
            })
          : expect.objectContaining({ schemaInspectionCount: count }),
      ),
    ready: () =>
      base.ready(config, "gateway-startup", { onAgentInspection, onRegisteredAgentDatabases }),
    inspect: (
      overrides: Parameters<typeof base.inspect>[0] = {},
      purpose?: Parameters<typeof base.inspect>[1],
    ) =>
      base.inspect(
        { reuseStartupSchemaPreparation: true, onAgentInspection, ...overrides },
        purpose,
      ),
  };
}

function withImmediateAdmission(run: Parameters<typeof withAgentDatabaseStartupAdmission>[0]) {
  return withAgentDatabaseStartupAdmission(run, { deferInspections: false });
}

it.each([
  { agentId: "openclaw", ownerId: "openclaw" },
  { agentId: "crestodian", ownerId: "crestodian" },
  { agentId: "worker", ownerId: "worker" },
  { agentId: "openclaw", ownerId: "foreign" },
  { agentId: "main", ownerId: "main", schemaVersion: supportedVersions.agent },
])(
  "skips a held $agentId store with owner $ownerId before schema inspection and refuses direct runtime access",
  async ({ agentId, ownerId, schemaVersion = supportedVersions.agent - 1 }) => {
    const fleet = databaseFixture(tempDirs.make("startup-held-schema-"));
    const config = agentConfig(["main", "worker"], "main");
    const healthyPath = fleet.agent(agentId === "main" ? "worker" : "main").path;
    const heldPath = fleet.agent(agentId).path;
    runOpenClawStateWriteTransaction(
      ({ db, path: statePath }) =>
        recordLegacyMigrationReceipt(db, {
          sourceKey: "agent-deletion-journal-reconstruction",
          migrationKind: "agent-deletion-journal-reconstruction",
          sourcePath: statePath,
          targetTable: "agent_deletion_journal",
          sourceSha256: null,
          sourceSizeBytes: null,
          sourceRecordCount: null,
          runId: "held-startup-fixture",
          now: 1,
          reportJson: JSON.stringify({
            description:
              "Quarantined unusable agent deletion records; stores remain held for explicit recovery",
            held: [{ agentId, path: heldPath }],
          }),
        }),
      { env: fleet.env },
    );
    closeDatabases();
    execSql(
      heldPath,
      `PRAGMA user_version=${schemaVersion}; UPDATE schema_meta SET schema_version=${schemaVersion}, agent_id='${ownerId}' WHERE meta_key='primary';`,
    );
    const before = fs.readFileSync(heldPath);
    const mtime = fs.statSync(heldPath).mtimeMs;
    const log = { info: vi.fn(), warn: vi.fn() };
    const inspected: string[] = [];
    const createReader = schemaInspection.createAgentSchemaInspectionWorker;
    vi.spyOn(schemaInspection, "createAgentSchemaInspectionWorker").mockImplementation(() => {
      const reader = createReader();
      const inspect = reader.inspect;
      return Object.assign(reader, {
        inspect: (...args: Parameters<typeof inspect>) => {
          inspected.push(args[0].pathname);
          return inspect(...args);
        },
      });
    });
    await withImmediateAdmission(async () => {
      await expect(fleet.ready(config)).resolves.toBeUndefined();
      expect(readAgentDatabaseAdmissionRefusal(agentId, { env: fleet.env })).toMatchObject({
        code: "agent-database-held",
        paths: [heldPath],
      });
      const prepared = await prepareGatewayStartupSessions({ cfg: config, env: fleet.env, log });
      expect(prepared.map(({ database }) => database.path)).toEqual([healthyPath]);
      expect(() => fleet.agent(agentId)).toThrow("held for explicit restoration");
    });
    expect(inspected).not.toContain(heldPath);
    expect(fs.readFileSync(heldPath)).toEqual(before);
    expect(fs.statSync(heldPath).mtimeMs).toBe(mtime);
  },
);

it("still refuses a synthetic stamped-current unmigrated reserved store without a recovery hold", async () => {
  const fleet = databaseFixture(tempDirs.make("startup-unheld-schema-"));
  const pathname = fleet.agent("openclaw").path;
  closeDatabases();
  revokeSqliteDatabaseAdmissionsForPath(pathname);
  execSql(
    pathname,
    `BEGIN IMMEDIATE;
    DROP TABLE session_recipient_authority;
    PRAGMA user_version=${AGENT_SEARCH_CASE_SCHEMA_VERSION};
    UPDATE schema_meta SET schema_version=${AGENT_SEARCH_CASE_SCHEMA_VERSION},
      min_reader=${agentReaderFloor(undefined, AGENT_SEARCH_CASE_SCHEMA_VERSION)}
      WHERE meta_key='primary';
    COMMIT;`,
  );
  await withImmediateAdmission(async () => {
    await expect(fleet.ready(agentConfig(["main"], "main"))).rejects.toThrow(
      `uses schema version ${AGENT_SEARCH_CASE_SCHEMA_VERSION}`,
    );
  });
});

it("refuses a physical v47 reserved store without changing its bytes", async () => {
  const fleet = databaseFixture(tempDirs.make("startup-historical-v47-"));
  fleet.state();
  closeDatabases();
  const pathname = fleet.agentPath("openclaw");
  fs.mkdirSync(path.dirname(pathname), { recursive: true });
  execSql(
    pathname,
    `${getOpenClawAgentMigrationSchema(AGENT_SEARCH_CASE_SCHEMA_VERSION)}
     PRAGMA user_version = ${AGENT_SEARCH_CASE_SCHEMA_VERSION};
     INSERT INTO schema_meta (meta_key, role, schema_version, agent_id, created_at, updated_at)
     VALUES ('primary', 'agent', ${AGENT_SEARCH_CASE_SCHEMA_VERSION}, 'openclaw', 1, 1);`,
  );
  {
    using historical = new (requireNodeSqlite().DatabaseSync)(pathname, { readOnly: true });
    expect(historical.prepare("PRAGMA user_version").get()).toEqual({ user_version: 47 });
    expect(historical.prepare("SELECT schema_version FROM schema_meta").get()).toEqual({
      schema_version: 47,
    });
    expect(
      historical
        .prepare("SELECT name FROM pragma_table_info('schema_meta') WHERE name = 'min_reader'")
        .get(),
    ).toBeUndefined();
    expect(
      historical
        .prepare("SELECT name FROM sqlite_schema WHERE name = 'session_recipient_authority'")
        .get(),
    ).toBeUndefined();
  }
  const hash = () => createHash("sha256").update(fs.readFileSync(pathname)).digest("hex");
  const before = hash();
  await withImmediateAdmission(async () => {
    await expect(fleet.ready(agentConfig(["main"], "main"))).rejects.toThrow(
      `uses schema version ${AGENT_SEARCH_CASE_SCHEMA_VERSION}`,
    );
  });
  expect(hash()).toBe(before);
});

it("skips an unowned non-reserved database across startup passes while keeping Doctor strict", async () => {
  const fleet = createFleet();
  const leftover = fleet.agent("unowned").path;
  closeDatabases();
  fs.writeFileSync(leftover, "not a configured database");
  const before = fs.readFileSync(leftover);
  await withImmediateAdmission(async () => {
    await expect(fleet.ready()).resolves.toBeUndefined();
    fleet.expectInspections(fleet.paths.length);
    await expect(fleet.inspect({ agentAdmissionConfig: fleet.config })).resolves.toEqual(
      compatible,
    );
    fleet.expectInspections(0);
    expect(readAgentDatabaseAdmissionRefusal("unowned", { env: fleet.env })).toBeUndefined();
  });
  await expect(fleet.doctor([], fleet.config)).rejects.toThrow();
  expect(fs.readFileSync(leftover)).toEqual(before);
});

it.each(["historical", "retired shared"] as const)(
  "does not activate %s database owners",
  async (kind) => {
    const fleet = createFleet();
    const historyPath = path.join(
      fleet.env.OPENCLAW_STATE_DIR,
      "rollback-drill",
      "openclaw-agent.sqlite",
    );
    const agentId = kind === "retired shared" ? "retired" : "first";
    if (kind === "retired shared") {
      fleet.config.session = { store: historyPath };
    }
    fleet.agent(agentId, historyPath);
    closeDatabases();
    revokeSqliteDatabaseAdmissionsForPath(historyPath);
    execSql(historyPath, "PRAGMA journal_mode=DELETE;");
    await withImmediateAdmission(async () => {
      await fleet.ready();
      expect(readAgentDatabaseAdmissionRefusal("first", { env: fleet.env })).toBeUndefined();
      expect(readAgentDatabaseAdmissionRefusal(agentId, { env: fleet.env })).toBeUndefined();
    });
  },
);

it("isolates an unreadable configured path while inspecting healthy agents", async () => {
  const fleet = createFleet();
  fleet.config.agents!.entries = { broken: {}, ...fleet.config.agents!.entries };
  fs.writeFileSync(path.join(fleet.env.OPENCLAW_STATE_DIR, "agents", "broken"), "not a directory");
  await withImmediateAdmission(async () => {
    await fleet.ready();
    expect(readAgentDatabaseAdmissionRefusal("first", { env: fleet.env })).toBeUndefined();
    expect(readAgentDatabaseAdmissionRefusal("broken", { env: fleet.env })).toMatchObject({
      code: "agent-database-inspection-failed",
      reason: expect.stringMatching(/ENOTDIR|not a directory/i),
    });
  });
});

it.for(["native", "ACP-only"] as const)(
  "keeps pending %s stores fenced without inspecting or copying them again in bootstrap",
  async (kind) => {
    const fleet = createFleet();
    if (kind === "ACP-only") {
      fleet.config.acp = { enabled: true, allowedAgents: ["codex"] };
    }
    const agentId = kind === "ACP-only" ? "codex" : "first";
    const pathname = kind === "ACP-only" ? fleet.agent(agentId).path : fleet.paths[0]!;
    closeDatabases();
    execSql(pathname, "PRAGMA journal_mode=WAL;");
    const entered = createDeferred();
    const release = createDeferred();
    const createReader = schemaInspection.createAgentSchemaInspectionWorker;
    let paused = false;
    let selectedInspections = 0;
    vi.spyOn(schemaInspection, "createAgentSchemaInspectionWorker").mockImplementation(() => {
      const reader = createReader();
      const inspect = reader.inspect;
      return Object.assign(reader, {
        inspect: async (...args: Parameters<typeof inspect>) => {
          if (args[0].pathname === pathname) {
            selectedInspections += 1;
            if (!paused) {
              paused = true;
              entered.resolve();
              await release.promise;
            }
          }
          return inspect(...args);
        },
      });
    });
    const prepare = vi.spyOn(snapshots, "prepareSqliteReadOnlyLocation");
    await withAgentDatabaseStartupAdmission(async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      const readiness = fleet.ready();
      const settled = trackSettlement(readiness);
      try {
        await entered.promise;
        await vi.advanceTimersByTimeAsync(5_000);
        expect(settled()).toBe(true);
        await readiness;
        vi.useRealTimers();
        const refusal = readAgentDatabaseAdmissionRefusal(agentId, { env: fleet.env });
        expect(refusal?.code).toBe("agent-database-inspection-pending");
        expect(selectedInspections).toBe(1);

        const bootstrap = await fleet.inspect();
        expect(bootstrap.agentRefusals).toContain(refusal);
        expect(readAgentDatabaseAdmissionRefusal(agentId, { env: fleet.env })).toBe(refusal);
        expect(selectedInspections).toBe(1);
        expect(prepare.mock.calls.filter(([source]) => source === pathname)).toEqual([]);
      } finally {
        vi.useRealTimers();
        release.resolve();
        await Promise.allSettled([readiness]);
      }
    });
  },
);

it("carries fleet compatibility once into bootstrap while readiness always inspects fresh", async () => {
  const fleet = createFleet();
  await withImmediateAdmission(async () => {
    await fleet.ready();
    fleet.expectInspections(fleet.paths.length);
    await fleet.ready();
    fleet.expectInspections(fleet.paths.length);
    expect(await fleet.inspect()).toEqual(compatible);
    fleet.expectInspections(0);
    await fleet.inspect();
    fleet.expectInspections(fleet.paths.length);
  });
  expect(await fleet.inspect()).toEqual(compatible);
  fleet.expectInspections(fleet.paths.length);
});

it("preserves configured ownership when reusing an unchanged inspected database", async () => {
  const fleet = createFleet();
  await withImmediateAdmission(async () => {
    await fleet.ready();
    const inspected = await fleet.inspect(
      {
        agentAdmissionConfig: agentConfig([...fleet.agentIds, "alias"], "first"),
        configuredAgentDatabaseTargets: [{ agentId: "alias", path: fleet.paths[0]! }],
      },
      "runtime",
    );
    expect(inspected).toMatchObject({ incompatible: [], indeterminate: [] });
    expect(inspected.agentRefusals).toEqual([
      expect.objectContaining({
        agentId: "alias",
        embeddedOwnerId: "first",
        code: "agent-database-ownership-mismatch",
        paths: [fleet.paths[0]],
      }),
    ]);
    fleet.expectInspections(0);
  });
});

it("reads unsealed state for runtime preflight without a private snapshot", async () => {
  const fleet = databaseFixture(tempDirs.make("preflight-live-state-"));
  fleet.state();
  closeDatabases();
  revokeSqliteDatabaseAdmissionsForPath(fleet.statePath);
  const prepare = vi.spyOn(snapshots, "prepareSqliteReadOnlyLocation");
  expect(await fleet.inspect({ scope: "state" }, "runtime")).toEqual(compatible);
  expect(prepare).not.toHaveBeenCalled();
});

it("reads newly registered stores without copying admitted state after startup writes", async () => {
  const fleet = createFleet();
  await withImmediateAdmission(async () => {
    await fleet.ready();
    expect(fleet.onRegisteredAgentDatabases).toHaveBeenLastCalledWith(
      fleet.paths.map((pathname, index) => ({
        agentId: ["first", "second", "third"][index],
        path: pathname,
      })),
    );
    const changedPath = fleet.agent("newcomer").path;
    closeDatabases();
    execSql(
      changedPath,
      `PRAGMA journal_mode=DELETE; PRAGMA user_version=${supportedVersions.agent + 1};`,
    );
    const prepare = vi.spyOn(snapshots, "prepareSqliteReadOnlyLocation");
    const exec = vi.spyOn(requireNodeSqlite().DatabaseSync.prototype, "exec");
    expect(await fleet.inspect()).toMatchObject({
      incompatible: [versionRow("agent", changedPath, supportedVersions.agent + 1)],
      indeterminate: [],
    });
    expect(exec.mock.calls.filter(([sql]) => /PRAGMA busy_timeout/iu.test(sql))).toEqual([]);
    exec.mockRestore();
    const statePath = fs.realpathSync.native(
      path.join(fleet.env.OPENCLAW_STATE_DIR, "state", "openclaw.sqlite"),
    );
    expect(prepare.mock.calls.filter(([pathname]) => pathname === statePath)).toHaveLength(0);
    fleet.expectInspections(1);
    await fleet.ready();
    expect(fleet.onRegisteredAgentDatabases).toHaveBeenLastCalledWith(
      expect.arrayContaining([{ agentId: "newcomer", path: changedPath }]),
    );
  });
});

it("reuses the prepared state schema after another reader republishes it, but not after the Gateway changes it", async () => {
  const fleet = createFleet();
  const takeStateSchemaReader = vi.fn();
  const inspectState = () => fleet.inspect({ scope: "state", takeStateSchemaReader }, "runtime");
  const republish = () => {
    using reader = openNodeSqliteDatabase(fleet.statePath, { readOnly: true });
    publishSqliteDatabaseAdmission(reader, schemaAdmission, captureSqliteSchemaFacts(reader));
  };
  await withImmediateAdmission(async () => {
    await fleet.ready();
    republish();
    expect(await inspectState()).toEqual(compatible);
    expect(takeStateSchemaReader).not.toHaveBeenCalled();

    for (const change of [
      "CREATE TABLE changed_between_checks (id INTEGER);",
      `PRAGMA user_version = ${supportedVersions.state + 1};`,
    ]) {
      takeStateSchemaReader.mockClear();
      await fleet.ready();
      fleet.state().db.exec(change);
      republish();
      await inspectState();
      expect(takeStateSchemaReader, change).toHaveBeenCalledOnce();
    }
  });
});

it("does not let prepared compatibility bypass cancellation or survive startup retirement", async () => {
  const fleet = createFleet();
  await withImmediateAdmission(async (admission) => {
    await fleet.ready();
    const controller = new AbortController();
    const cancellation = new Error("startup cancelled after fleet admission");
    controller.abort(cancellation);
    fleet.onAgentInspection.mockClear();
    await expect(fleet.inspect({ signal: controller.signal })).rejects.toBe(cancellation);
    expect(fleet.onAgentInspection).not.toHaveBeenCalled();
    await admission.stop();
    expect(await fleet.inspect()).toEqual(compatible);
    fleet.expectInspections(fleet.paths.length);
  });
});
