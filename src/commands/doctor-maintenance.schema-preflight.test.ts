import "../flows/doctor-health.test-support.js";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runCommandWithRuntime } from "../cli/cli-utils.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { runDoctorHealthFlow } from "../flows/doctor-health.js";
import { buildSqliteMemoryBodyFtsSchema } from "../infra/database-engine/sqlite-memory-search-fragments.js";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import {
  corruptSqliteIndexKey,
  installSqliteFtsTokenizerMismatch,
} from "../infra/sqlite-index-corruption.test-support.js";
import { extractSqliteTableSchema } from "../infra/sqlite-schema-sql.js";
import { createLegacyDatabaseFixture } from "../infra/state-migrations.media-persistence.test-support.js";
import { readAgentDeletionRecoveryHolds } from "../state/agent-deletion-journal-recovery.kernel.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "../state/openclaw-agent-db-contract.js";
import { unregisterOpenClawAgentDatabase } from "../state/openclaw-agent-db-registry.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import {
  readPersistedQuarantineRow,
  seedOpenClawDatabaseQuarantine,
} from "../state/openclaw-quarantine-store.test-support.js";
import {
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { claimOpenClawStateOwnership } from "../state/openclaw-state-ownership-operations.js";
import { STATE_SUPERVISION_KEY } from "../state/openclaw-state-ownership.js";
import { OPENCLAW_STATE_SCHEMA_SQL } from "../state/openclaw-state-schema.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";

const withState = (run: (state: OpenClawTestState) => Promise<void>) =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    fs.writeFileSync(state.path("package.json"), '{"name":"openclaw"}');
    mocks.packageRoot.mockReturnValue(state.root);
    await run(state);
  });
const { mocks } = await import("../flows/doctor-health.test-support.js");
beforeEach(() => {
  mocks.config.mockReturnValue({});
  mocks.packageRoot.mockReturnValue(undefined);
  mocks.outro.mockClear();
  mocks.runContributions.mockReset();
});

afterEach(() => vi.unstubAllEnvs());

const auditRows = "SELECT * FROM audit_events NOT INDEXED";
const integrity = "PRAGMA integrity_check";
const runtimeMock = () => ({ log: vi.fn(), error: vi.fn(), exit: vi.fn() });
const runRepair = (runtime: ReturnType<typeof runtimeMock>) =>
  runCommandWithRuntime(runtime, () =>
    runDoctorHealthFlow(runtime, { repair: true, nonInteractive: true }),
  );
const outputOf = (runtime: ReturnType<typeof runtimeMock>) =>
  [...runtime.log.mock.calls, ...runtime.error.mock.calls].flat().join("\n");

function readRows(pathname: string, sql: string, ...params: string[]) {
  const { DatabaseSync } = requireNodeSqlite();
  using db = new DatabaseSync(pathname, { readOnly: true });
  return db.prepare(sql).all(...params);
}

function writeDatabase(pathname: string, sql: string) {
  fs.mkdirSync(path.dirname(pathname), { recursive: true });
  const { DatabaseSync } = requireNodeSqlite();
  using database = new DatabaseSync(pathname);
  database.exec(sql);
}

it("fails repair for an old configured agentDir schema", async () => {
  await withState(async (state) => {
    const agentDir = state.statePath(".openclaw", "agents", "worker", "agent");
    const config: OpenClawConfig = {
      agents: { ownership: "explicit", entries: { worker: { agentDir } } },
    };
    await state.writeConfig(config);
    mocks.config.mockReturnValue(config);
    const databasePath = createLegacyDatabaseFixture({
      agentId: "worker",
      env: state.env,
      eventsBySession: {},
      path: path.join(agentDir, "openclaw-agent.sqlite"),
      schemaVersion: 19,
    });
    unregisterOpenClawAgentDatabase({ agentId: "worker", env: state.env, path: databasePath });
    mocks.runContributions.mockImplementation(async (ctx) => {
      ctx.runtime.log("Migration refused; configured database left unchanged.");
    });
    const runtime = runtimeMock();
    await runRepair(runtime);

    expect(mocks.runContributions).toHaveBeenCalledOnce();
    expect(runtime.exit).toHaveBeenCalledExactlyOnceWith(1);
    const errors = runtime.error.mock.calls.flat().join("\n");
    expect(errors).toContain(databasePath);
    expect(errors).toContain("uses schema version 19");
    expect(mocks.outro).not.toHaveBeenCalledWith("Doctor complete.");
    expect(readRows(databasePath, "PRAGMA user_version")).toEqual([{ user_version: 19 }]);
  });
});

it("refuses newer agent schemas before repairing the registry", async () => {
  await withState(async (state) => {
    const agentPath = state.path("custom", "sessions.sqlite");
    const databasePath = state.statePath("state", "openclaw.sqlite");
    await state.writeConfig({
      agents: { ownership: "explicit", entries: { main: {} } },
      session: { store: agentPath },
    });
    writeDatabase(
      databasePath,
      `
      PRAGMA user_version = 8;
      CREATE TABLE agent_databases (
        agent_id TEXT NOT NULL, path TEXT NOT NULL, schema_version INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL, size_bytes INTEGER, PRIMARY KEY (agent_id, path)
      );
      ${extractSqliteTableSchema(OPENCLAW_STATE_SCHEMA_SQL, "agent_deletion_journal")}
      ${extractSqliteTableSchema(OPENCLAW_STATE_SCHEMA_SQL, "migration_sources")}
    `,
    );
    writeDatabase(
      agentPath,
      `
      PRAGMA user_version = ${OPENCLAW_AGENT_SCHEMA_VERSION + 1};
      CREATE TABLE schema_meta (meta_key TEXT PRIMARY KEY, agent_id TEXT, role TEXT, schema_version INTEGER);
      INSERT INTO schema_meta VALUES ('primary', 'main', 'agent', ${OPENCLAW_AGENT_SCHEMA_VERSION + 1});
    `,
    );
    const paths = [state.configPath, databasePath, agentPath];
    const before = paths.map((pathname) => fs.readFileSync(pathname));

    await expect(
      runDoctorHealthFlow(runtimeMock(), { repair: true, nonInteractive: true }),
    ).rejects.toThrow("newer than this build");
    expect(paths.map((pathname) => fs.readFileSync(pathname))).toEqual(before);
  });
});

it("preserves audit rows and missing deletion history through index repair", async () => {
  await withState(async (state) => {
    const heldPath = createLegacyDatabaseFixture({
      agentId: "retained",
      env: state.env,
      eventsBySession: {},
      schemaVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
      path: state.path("external-agent", "openclaw-agent.sqlite"),
    });
    const heldBytes = fs.readFileSync(heldPath);
    const resultPath = state.path("doctor-result.json");
    vi.stubEnv("OPENCLAW_UPDATE_POST_INSTALL_DOCTOR_RESULT_PATH", resultPath);
    const initial = openOpenClawStateDatabase({ env: state.env });
    initial.db.exec("DROP TABLE agent_deletion_journal");
    initial.db.exec(`INSERT INTO audit_events
      (event_id, source_id, source_sequence, occurred_at, kind, action, status, actor_type, actor_id)
      VALUES ('index-original', 'fixture-source', 1, 1, 'message', 'received', 'ok', 'system', 'fixture')`);
    const rows = initial.db.prepare(auditRows).all();
    closeOpenClawStateDatabaseForTest();
    const index = "sqlite_autoindex_audit_events_1";
    corruptSqliteIndexKey(initial.path, index, "index-original", "index-damaged!");
    expect(readRows(initial.path, auditRows)).toEqual(rows);
    const findings = readRows(initial.path, integrity);
    expect(findings).toContainEqual({ integrity_check: `row 1 missing from index ${index}` });
    const quarantine = () =>
      seedOpenClawDatabaseQuarantine({
        env: state.env,
        kind: "state",
        path: initial.path,
        reason: `row 1 missing from index ${index}`,
      });
    quarantine();
    const runtime = runtimeMock();
    await runRepair(runtime);

    const output = outputOf(runtime);
    expect(runtime.exit, output).not.toHaveBeenCalled();
    expect(mocks.outro).toHaveBeenCalledWith("Doctor complete.");
    expect(mocks.writeUpdatePostInstallDoctorResult).toHaveBeenCalledWith({
      resultPath,
      result: expect.objectContaining({
        status: "ok",
        warnings: expect.arrayContaining([expect.stringContaining(heldPath)]),
      }),
    });
    expect(output).toContain(`Warning: Rebuilt corrupt shared-state SQLite indexes: ${index}`);
    const backupPrefix = "Saved pre-repair SQLite backup: ";
    const backupLine = runtime.log.mock.calls
      .flat()
      .find((line) => String(line).startsWith(backupPrefix));
    expect(backupLine).toBeTypeOf("string");
    const backupPath = String(backupLine).slice(backupPrefix.length);
    expect(readRows(backupPath, integrity)).toEqual(findings);
    expect(readRows(backupPath, auditRows)).toEqual(rows);
    const repaired = openOpenClawStateDatabase({ env: state.env });
    expect(repaired.db.prepare(integrity).all()).toEqual([{ integrity_check: "ok" }]);
    const expectRetained = () => {
      const current = openOpenClawStateDatabase({ env: state.env });
      expect(current.db.prepare(auditRows).all()).toEqual(rows);
      expect(readAgentDeletionRecoveryHolds(current)).toEqual([
        { agentId: "retained", path: heldPath },
      ]);
      expect(fs.readFileSync(heldPath)).toEqual(heldBytes);
    };
    expectRetained();
    expect(output).toContain("recorded a Doctor receipt");

    closeOpenClawStateDatabaseForTest();
    quarantine();
    runtime.exit.mockClear();
    runtime.error.mockClear();
    await runRepair(runtime);
    expect(runtime.exit, runtime.error.mock.calls.flat().join("\n")).not.toHaveBeenCalled();
    expectRetained();
  });
});

it("doctor --fix rebuilds FTS-only agent corruption and clears its quarantine", async () => {
  await withState(async (state) => {
    const agentPath = createLegacyDatabaseFixture({
      env: state.env,
      eventsBySession: { s1: [{ type: "message", timestamp: 1, message: { content: "kept" } }] },
      schemaVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
    });
    const ftsTables = ["memory_index_chunks_fts", "session_transcript_fts"] as const;
    const [memoryFts, transcriptFts] = ftsTables;
    writeDatabase(
      agentPath,
      `${buildSqliteMemoryBodyFtsSchema({ tableName: memoryFts, tokenizer: "unicode61" })}
      INSERT INTO ${memoryFts}(text, id, path, source, model, start_line, end_line)
        VALUES ('kept ab'||char(65534)||'cd', 'chunk', 'notes.md', 'memory', 'model', 1, 1);
      INSERT INTO ${transcriptFts}(text) VALUES ('kept ab'||char(65534)||'cd');`,
    );
    const transcript = readRows(agentPath, "SELECT * FROM transcript_events");
    for (const table of ftsTables) {
      installSqliteFtsTokenizerMismatch(agentPath, table);
    }
    const findings = ftsTables.map((table) => ({
      quick_check: `malformed inverted index for FTS5 table main.${table}`,
    }));
    expect(readRows(agentPath, "PRAGMA quick_check")).toEqual(findings);
    seedOpenClawDatabaseQuarantine({
      env: state.env,
      kind: "agent",
      path: agentPath,
      reason: `malformed inverted index for FTS5 table main.${memoryFts}`,
    });
    fs.writeFileSync(state.path("package.json"), '{"name":"openclaw"}');
    mocks.packageRoot.mockReturnValue(state.root);
    mocks.emulateNativeInstall = false;
    const configFlow = await import("./doctor-config-flow.js");
    const { loadAndMaybeMigrateDoctorConfig } =
      await vi.importActual<typeof configFlow>("./doctor-config-flow.js");
    const loadConfig = vi
      .spyOn(configFlow, "loadAndMaybeMigrateDoctorConfig")
      .mockImplementation(loadAndMaybeMigrateDoctorConfig);
    const { note } = await import("@clack/prompts");
    vi.mocked(note).mockClear();
    const runtime = runtimeMock();
    try {
      await runCommandWithRuntime(runtime, () =>
        runDoctorHealthFlow(runtime, {
          repair: true,
          nonInteractive: true,
          integrityCheck: "quick",
        }),
      );
    } finally {
      loadConfig.mockRestore();
      mocks.emulateNativeInstall = true;
    }

    const output = outputOf(runtime);
    expect(runtime.exit, output).not.toHaveBeenCalled();
    expect(mocks.outro).toHaveBeenCalledWith("Doctor complete.");
    const notes = vi
      .mocked(note)
      .mock.calls.map(([message]) => message ?? "")
      .join(" ");
    expect(notes.replace(/\s+/gu, " ")).toContain(
      `Rebuilt corrupt agent main SQLite indexes: ${ftsTables.join(", ")}. No table rows were removed.`,
    );
    expect(readPersistedQuarantineRow(agentPath, { env: state.env })).toBeUndefined();
    expect(readRows(agentPath, integrity)).toEqual([{ integrity_check: "ok" }]);
    for (const table of ftsTables) {
      expect(readRows(agentPath, `SELECT text FROM ${table} WHERE ${table} MATCH 'kept'`)).toEqual([
        { text: "kept ab\ufffecd" },
      ]);
    }
    expect(readRows(agentPath, "SELECT * FROM transcript_events")).toEqual(transcript);
    expect(
      fs.readdirSync(path.dirname(agentPath)).filter((name) => name.includes(".corrupt-")),
    ).toEqual([]);
    expect(openOpenClawAgentDatabase({ agentId: "main", env: state.env }).db.isOpen).toBe(true);
  });
});

it("Doctor refuses to rebuild an index that hides the external state owner", async () => {
  await withOpenClawTestState(
    { scenario: "minimal", env: { OPENCLAW_SUPERVISOR_MODE: undefined } },
    async (state) => {
      fs.writeFileSync(state.path("package.json"), '{"name":"openclaw"}');
      mocks.packageRoot.mockReturnValue(state.root);
      const externalEnv = { ...state.env, OPENCLAW_SUPERVISOR_MODE: "external" };
      const ownership = claimOpenClawStateOwnership("fixture-supervisor", { env: externalEnv });
      const databasePath = openOpenClawStateDatabase({ env: externalEnv }).path;
      closeOpenClawStateDatabaseForTest();
      const index = "sqlite_autoindex_config_machine_state_1";
      corruptSqliteIndexKey(databasePath, index, STATE_SUPERVISION_KEY, "gateway.supervisioX");
      const before = fs.readFileSync(databasePath);
      const readOwner = (scan: string) =>
        readRows(
          databasePath,
          `SELECT value_json FROM config_machine_state ${scan} WHERE state_key = ?`,
          STATE_SUPERVISION_KEY,
        );
      expect(readOwner("")).toEqual([]);
      expect(readOwner("NOT INDEXED")).toEqual([{ value_json: JSON.stringify(ownership) }]);
      const findings = readRows(databasePath, integrity);
      expect(findings).toContainEqual({
        integrity_check: expect.stringContaining(`missing from index ${index}`),
      });
      const runtime = runtimeMock();
      await runRepair(runtime);

      expect(runtime.exit).toHaveBeenCalledExactlyOnceWith(1);
      expect(runtime.error.mock.calls.flat().join("\n")).toContain(
        "externally supervised by fixture-supervisor",
      );
      expect(
        fs.readFileSync(databasePath).equals(before),
        "Doctor must refuse before changing the owner index",
      ).toBe(true);
      expect(
        fs
          .readdirSync(path.dirname(databasePath))
          .filter((name) => name.startsWith("openclaw-index-recovery-")),
      ).toEqual([]);
      expect(readRows(databasePath, integrity)).toEqual(findings);
    },
  );
});
