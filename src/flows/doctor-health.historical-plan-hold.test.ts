import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { prepareCliDatabaseEngine } from "../cli/database-engine-selection.js";
import { runDoctorLintCli } from "../commands/doctor-lint.js";
import { runDoctorSessionSqlite } from "../commands/doctor-session-sqlite.js";
import { runDoctorStateSqliteCompact } from "../commands/doctor-state-sqlite-compact.js";
import { doctorCommand } from "../commands/doctor.js";
import { prepareStartupClientCredentials } from "../commands/startup-client-credentials.js";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { registerOpenClawAgentDatabase } from "../state/openclaw-agent-db-registry.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import { agentV19Schema } from "../state/openclaw-historical-imports.test-support.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db-cache.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { UPGRADE_WORK_PREFIX } from "../state/state-upgrade-receipts.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { runDoctorHealthFlow } from "./doctor-health.js";
import { createDoctorConfig, createDoctorRuntime, mocks } from "./doctor-health.test-support.js";

vi.doUnmock("../commands/doctor-config-flow.js");
vi.doUnmock("../commands/doctor-prompter.js");
vi.doUnmock("../commands/doctor/shared/plugin-runtime-symlinks.js");

beforeEach(() => {
  mocks.packageRoot.mockReturnValue(undefined);
  mocks.outro.mockClear();
  mocks.runContributions.mockReset();
});
afterEach(() => vi.restoreAllMocks());

function executeSql(file: string, sql: string) {
  const { DatabaseSync } = requireNodeSqlite();
  using db = new DatabaseSync(file);
  db.exec(sql);
}

function countOrphanDeliveries(file: string): number {
  const { DatabaseSync } = requireNodeSqlite();
  using db = new DatabaseSync(file, { readOnly: true });
  const row = db
    .prepare(
      "SELECT COUNT(*) AS count FROM task_delivery_state WHERE NOT EXISTS (SELECT 1 FROM task_runs WHERE task_runs.task_id = task_delivery_state.task_id)",
    )
    .get() as { count: number };
  return row.count;
}

function snapshotFamily(dbPath: string): Record<string, Buffer | null> {
  const result: Record<string, Buffer | null> = {};
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const file = `${dbPath}${suffix}`;
    result[file] = fs.existsSync(file) ? fs.readFileSync(file) : null;
  }
  return result;
}

it("refuses with HOLD before orphan repair across every public Doctor entry point, leaving live families byte-identical", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    await state.writeConfig({
      ...createDoctorConfig(state),
      plugins: { enabled: false },
    });
    const database = openOpenClawStateDatabase({ env: state.env });
    const stateDbPath = database.path;
    const agentPath = resolveOpenClawAgentSqlitePath({ agentId: "main", env: state.env });
    fs.mkdirSync(path.dirname(agentPath), { recursive: true });
    executeSql(
      agentPath,
      `${agentV19Schema()}
      PRAGMA user_version = 19;
      INSERT INTO schema_meta
        (meta_key, role, schema_version, agent_id, app_version, created_at, updated_at)
        VALUES ('primary', 'agent', 19, 'main', '2026.9.4', 1, 1);
    `,
    );
    registerOpenClawAgentDatabase({
      agentId: "main",
      path: agentPath,
      env: state.env,
      schemaVersion: 19,
    });
    database.db.exec(`
      PRAGMA foreign_keys = OFF;
      INSERT INTO task_delivery_state (task_id, requester_origin_json)
        VALUES ('orphan-preserved', 'preserve orphan payload');
      PRAGMA foreign_keys = ON;
    `);
    await closeOpenClawStateDatabaseAsync();

    const workDir = path.join(state.stateDir, `${UPGRADE_WORK_PREFIX}2026.11.10-fleet`);
    fs.mkdirSync(workDir, { recursive: true });
    const planPath = path.join(workDir, "plan.json");
    fs.writeFileSync(
      planPath,
      JSON.stringify({
        appVersion: "2026.11.10",
        ops: [
          { live: stateDbPath, next: path.join(workDir, "openclaw.sqlite"), kind: "replace" },
          { live: agentPath, next: path.join(workDir, "openclaw-agent.sqlite"), kind: "replace" },
        ],
      }),
    );

    const stateFamilyBefore = snapshotFamily(stateDbPath);
    const agentFamilyBefore = snapshotFamily(agentPath);
    const planBefore = fs.readFileSync(planPath);

    const assertUntouched = () => {
      expect(snapshotFamily(stateDbPath)).toEqual(stateFamilyBefore);
      expect(snapshotFamily(agentPath)).toEqual(agentFamilyBefore);
      expect(fs.readFileSync(planPath)).toEqual(planBefore);
    };

    // 1. Public `openclaw doctor --fix --non-interactive`
    await expect(
      doctorCommand(createDoctorRuntime(), { repair: true, nonInteractive: true }),
    ).rejects.toThrow(/HOLD:.*2026\.11\.10/u);
    assertUntouched();

    // 2. Public diagnostic (non-fix) `openclaw doctor --non-interactive`
    await expect(doctorCommand(createDoctorRuntime(), { nonInteractive: true })).rejects.toThrow(
      /HOLD:.*2026\.11\.10/u,
    );
    assertUntouched();

    // 3. Direct `runDoctorHealthFlow` repair caller
    await expect(
      runDoctorHealthFlow(createDoctorRuntime(), { repair: true, nonInteractive: true }),
    ).rejects.toThrow(/HOLD:.*2026\.11\.10/u);
    assertUntouched();

    // 4. Public `openclaw doctor --state-sqlite compact` and direct `runDoctorStateSqliteCompact`
    await expect(doctorCommand(createDoctorRuntime(), { stateSqlite: "compact" })).rejects.toThrow(
      /HOLD:.*2026\.11\.10/u,
    );
    await expect(runDoctorStateSqliteCompact({ env: state.env })).rejects.toThrow(
      /HOLD:.*2026\.11\.10/u,
    );
    assertUntouched();

    // 5. Public `openclaw doctor --session-sqlite inspect` and direct `runDoctorSessionSqlite`
    await expect(
      doctorCommand(createDoctorRuntime(), { sessionSqlite: "inspect" }),
    ).rejects.toThrow(/HOLD:.*2026\.11\.10/u);
    await expect(runDoctorSessionSqlite({ mode: "inspect" })).rejects.toThrow(
      /HOLD:.*2026\.11\.10/u,
    );
    assertUntouched();

    // 6. Public `openclaw doctor --post-upgrade`
    await expect(doctorCommand(createDoctorRuntime(), { postUpgrade: true })).rejects.toThrow(
      /HOLD:.*2026\.11\.10/u,
    );
    assertUntouched();

    // 7. Public `openclaw doctor --lint`
    await expect(
      runDoctorLintCli(createDoctorRuntime(), {
        json: true,
        includeAllChecks: false,
        skipIds: [],
        onlyIds: [],
        allowExec: false,
        deep: false,
      }),
    ).rejects.toThrow(/HOLD:.*2026\.11\.10/u);
    assertUntouched();

    // 8. Public `openclaw doctor --client-credentials`
    await expect(
      prepareStartupClientCredentials({
        env: state.env,
        runtime: createDoctorRuntime(),
        prepareRuntimePins: true,
      }),
    ).rejects.toThrow(/HOLD:.*2026\.11\.10/u);
    assertUntouched();

    // Verify orphan delivery row is still intact after all 8 refused Doctor entry points.
    expect(countOrphanDeliveries(stateDbPath)).toBe(1);
  });
});

it.runIf(
  process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0,
)(
  "refuses with named HOLD on EACCES across public Doctor repair and diagnostic paths without rewriting to a storage probe error",
  async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const lockedParent = path.join(path.dirname(state.stateDir), "locked-parent");
      const lockedStateDir = path.join(lockedParent, "state-root");
      const workDir = path.join(lockedStateDir, `${UPGRADE_WORK_PREFIX}2026.11.10-eacces`);
      fs.mkdirSync(workDir, { recursive: true });
      fs.writeFileSync(
        path.join(workDir, "plan.json"),
        JSON.stringify({ appVersion: "2026.11.10", ops: [] }),
      );
      const prevStateDir = process.env.OPENCLAW_STATE_DIR;
      process.env.OPENCLAW_STATE_DIR = lockedStateDir;
      fs.chmodSync(lockedParent, 0o000);
      try {
        await expect(
          doctorCommand(createDoctorRuntime(), { repair: true, nonInteractive: true }),
        ).rejects.toThrow(/HOLD:.*Cannot inspect/u);
        await expect(
          doctorCommand(createDoctorRuntime(), { nonInteractive: true }),
        ).rejects.toThrow(/HOLD:.*Cannot inspect/u);
      } finally {
        fs.chmodSync(lockedParent, 0o700);
        if (prevStateDir === undefined) {
          delete process.env.OPENCLAW_STATE_DIR;
        } else {
          process.env.OPENCLAW_STATE_DIR = prevStateDir;
        }
      }
    });
  },
);

it("refuses CLI doctor --fix and diagnostic doctor with HOLD before pre-dispatch config recovery rewrites a malformed openclaw.json", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const database = openOpenClawStateDatabase({ env: state.env });
    const stateDbPath = database.path;
    await closeOpenClawStateDatabaseAsync();

    // Seed a malformed-but-recoverable openclaw.json (non-JSON prefix before valid JSON)
    // included in the staged historical replacement plan.
    const rawConfig = `openclaw setup notice\n${JSON.stringify({ ...createDoctorConfig(state), plugins: { enabled: false } }, null, 2)}\n`;
    fs.writeFileSync(state.configPath, rawConfig, "utf8");

    const workDir = path.join(state.stateDir, `${UPGRADE_WORK_PREFIX}2026.11.10-cfg`);
    fs.mkdirSync(workDir, { recursive: true });
    const planPath = path.join(workDir, "plan.json");
    fs.writeFileSync(
      planPath,
      JSON.stringify({
        appVersion: "2026.11.10",
        ops: [
          { live: state.configPath, next: path.join(workDir, "openclaw.json"), kind: "replace" },
          { live: stateDbPath, next: path.join(workDir, "openclaw.sqlite"), kind: "replace" },
        ],
      }),
    );

    const configBefore = fs.readFileSync(state.configPath);
    const stateFamilyBefore = snapshotFamily(stateDbPath);
    const planBefore = fs.readFileSync(planPath);

    // Public CLI `openclaw doctor --fix --non-interactive` pre-dispatch engine selection MUST refuse with HOLD before config recovery.
    await expect(
      prepareCliDatabaseEngine(["node", "openclaw", "doctor", "--fix", "--non-interactive"]),
    ).rejects.toThrow(/HOLD:.*2026\.11\.10/u);
    expect(fs.readFileSync(state.configPath)).toEqual(configBefore);
    expect(snapshotFamily(stateDbPath)).toEqual(stateFamilyBefore);
    expect(fs.readFileSync(planPath)).toEqual(planBefore);

    // Diagnostic CLI `openclaw doctor --non-interactive` MUST also surface HOLD (not unresolved-config advice).
    await expect(
      prepareCliDatabaseEngine(["node", "openclaw", "doctor", "--non-interactive"]),
    ).rejects.toThrow(/HOLD:.*2026\.11\.10/u);
    expect(fs.readFileSync(state.configPath)).toEqual(configBefore);
    expect(snapshotFamily(stateDbPath)).toEqual(stateFamilyBefore);
  });
});
