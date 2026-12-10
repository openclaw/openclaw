import "./doctor-health.test-support.js";
import fs from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { prepareDoctorDatabasePreflight } from "../commands/doctor-database-preflight.js";
import * as nocow from "../commands/doctor-sqlite-nocow.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import {
  createEvent,
  createLegacyDatabaseFixture,
} from "../infra/state-migrations.media-persistence.test-support.js";
import { readAgentDeletionRecoveryHolds } from "../state/agent-deletion-journal-recovery.kernel.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "../state/openclaw-agent-db-contract.js";
import { closeOpenClawAgentDatabasesAsync } from "../state/openclaw-agent-db-lifecycle.js";
import { unregisterOpenClawAgentDatabase } from "../state/openclaw-agent-db-registry.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
  runOpenClawStateWriteTransaction,
} from "../state/openclaw-state-db.js";
import { beginAgentDeletionJournal } from "../test-utils/agent-deletion-journal.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { runDoctorHealthFlow } from "./doctor-health.js";

const { mocks, createDoctorRuntime, createDoctorConfig } =
  await import("./doctor-health.test-support.js");
const repairOptions = { repair: true, nonInteractive: true };
function execState(sql: string, env: NodeJS.ProcessEnv) {
  runOpenClawStateWriteTransaction((database) => database.db.exec(sql), { env });
}

it("refreshes supplied missing-history discovery after maintenance admits a newer configured store", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const before: OpenClawConfig = { agents: { entries: { main: {} } } };
    await state.writeConfig(before);
    const legacy = { env: state.env, eventsBySession: {}, schemaVersion: 19 };
    const mainPath = createLegacyDatabaseFixture(legacy);
    const lateDir = state.path("external-agent");
    const latePath = createLegacyDatabaseFixture({
      agentId: "late",
      ...legacy,
      path: path.join(lateDir, "openclaw-agent.sqlite"),
    });
    unregisterOpenClawAgentDatabase({ agentId: "late", path: latePath, env: state.env });
    execState("DROP TABLE agent_deletion_journal", state.env);
    closeOpenClawStateDatabaseForTest();
    const prepared = await prepareDoctorDatabasePreflight({ cfg: before });
    const targets = prepared.agentDatabaseMigrationDiscovery?.discovery.unverifiedTargets;
    expect(targets?.map((target) => target.path)).toEqual([mainPath]);

    const after: OpenClawConfig = {
      agents: { ownership: "explicit", entries: { main: {}, late: { agentDir: lateDir } } },
    };
    await state.writeConfig(after);
    mocks.config.mockReturnValue(after);
    fs.writeFileSync(state.path("package.json"), '{"name":"openclaw"}');
    mocks.packageRoot.mockReturnValue(state.root);
    mocks.runContributions.mockReset();
    mocks.emulateNativeInstall = false;
    const configFlow = await import("../commands/doctor-config-flow.js");
    const loadConfig = vi.spyOn(configFlow, "loadAndMaybeMigrateDoctorConfig");
    const runtime = createDoctorRuntime();
    try {
      await runDoctorHealthFlow(runtime, repairOptions, undefined, prepared);
      expect(runtime.exit).not.toHaveBeenCalled();
      expect(loadConfig).toHaveBeenCalledOnce();
      expect(
        loadConfig.mock.calls[0]?.[0].agentDatabaseMigrationDiscovery?.discovery.targets
          .map(({ agentId, path: databasePath, source }) => ({
            agentId,
            path: databasePath,
            source,
          }))
          .toSorted((left, right) => left.agentId.localeCompare(right.agentId)),
      ).toEqual([
        { agentId: "late", path: latePath, source: "configured" },
        { agentId: "main", path: mainPath, source: "configured" },
      ]);
      for (const [agentId, pathname] of Object.entries({ main: mainPath, late: latePath })) {
        using database = openNodeSqliteDatabase(pathname, { readOnly: true });
        expect(database.prepare("PRAGMA user_version").get()?.user_version).toBe(
          OPENCLAW_AGENT_SCHEMA_VERSION,
        );
        expect(
          database.prepare("SELECT * FROM schema_meta WHERE meta_key = 'primary'").get(),
        ).toMatchObject({
          role: "agent",
          agent_id: agentId,
          schema_version: OPENCLAW_AGENT_SCHEMA_VERSION,
        });
      }
    } finally {
      loadConfig.mockRestore();
      mocks.emulateNativeInstall = true;
      closeOpenClawStateDatabaseForTest();
    }
  });
});

it("keeps a newly quarantined pending deletion out of update reclamation", async () => {
  await withOpenClawTestState(
    { scenario: "external-service", env: { OPENCLAW_UPDATE_IN_PROGRESS: "1" } },
    async (state) => {
      const cfg = createDoctorConfig(state);
      await state.writeConfig(cfg);
      const agentPath = openOpenClawAgentDatabase({ agentId: "main", env: state.env }).path;
      await closeOpenClawAgentDatabasesAsync(state.stateDir);
      await closeOpenClawStateDatabaseAsync();
      {
        using agent = openNodeSqliteDatabase(agentPath);
        agent.exec("PRAGMA auto_vacuum=NONE; VACUUM;");
        expect(agent.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum).toBe(0);
      }
      beginAgentDeletionJournal(
        {
          agentId: "main",
          operationId: "interrupted-deletion",
          agentDir: path.dirname(agentPath),
          workspaceDir: state.workspaceDir,
          sessionsDir: path.join(state.stateDir, "agents", "main", "sessions"),
          databasePaths: [agentPath],
          deleteFiles: false,
        },
        { env: state.env },
      );
      execState(
        "UPDATE agent_deletion_journal SET cleanup_paths_json = '[' WHERE agent_id = 'main'",
        state.env,
      );
      await closeOpenClawStateDatabaseAsync();
      const bytes = fs.readFileSync(agentPath);
      const inode = fs.statSync(agentPath).ino;
      mocks.config.mockReturnValue(cfg);
      mocks.packageRoot.mockReturnValue(process.cwd());
      mocks.runContributions.mockReset();
      const runtime = createDoctorRuntime();

      await runDoctorHealthFlow(runtime, repairOptions);

      expect(runtime.exit).not.toHaveBeenCalled();
      expect(readAgentDeletionRecoveryHolds(openOpenClawStateDatabase({ env: state.env }))).toEqual(
        [{ agentId: "main", path: agentPath }],
      );
      expect(runtime.log.mock.calls.flat().join("\n")).toContain(agentPath);
      expect(fs.readFileSync(agentPath)).toEqual(bytes);
      expect(fs.statSync(agentPath).ino).toBe(inode);
    },
  );
});

it("retries deferred missing-history ownership once config flow saves the migrated roster", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const event = createEvent({
      id: "kept",
      parentId: null,
      timestamp: 1000,
      message: { role: "user", content: "kept" },
    });
    const mainPath = createLegacyDatabaseFixture({
      env: state.env,
      eventsBySession: { kept: [event] },
      schemaVersion: 19,
    });
    execState("DROP TABLE agent_deletion_journal", state.env);
    closeOpenClawStateDatabaseForTest();
    // The legacy roster is invalid until Doctor's own config flow saves its migration.
    await state.writeConfig({ agents: { list: [{ id: "main", default: true }] } });
    const after: OpenClawConfig = { agents: { entries: { main: {} } } };
    mocks.config.mockReturnValue(after);
    fs.writeFileSync(state.path("package.json"), '{"name":"openclaw"}');
    mocks.packageRoot.mockReturnValue(state.root);
    mocks.runContributions.mockReset();
    mocks.emulateNativeInstall = false;
    const configFlow = await import("../commands/doctor-config-flow.js");
    const migrateConfig = configFlow.loadAndMaybeMigrateDoctorConfig;
    const loadConfig = vi
      .spyOn(configFlow, "loadAndMaybeMigrateDoctorConfig")
      .mockImplementation(async (params) => {
        await state.writeConfig(after);
        return await migrateConfig(params);
      });
    const inspectNoCow = vi.spyOn(nocow, "inspectDoctorSqliteNoCow");
    const runtime = createDoctorRuntime();
    try {
      await runDoctorHealthFlow(runtime, repairOptions);

      expect(runtime.exit).not.toHaveBeenCalled();
      const output = runtime.log.mock.calls.flat().join("\n");
      expect(output).toContain("Reconstructed the missing agent deletion journal");
      expect(output).not.toContain("ownership configuration could not be verified");
      expect(readAgentDeletionRecoveryHolds(openOpenClawStateDatabase({ env: state.env }))).toEqual(
        [],
      );
      {
        using database = openNodeSqliteDatabase(mainPath, { readOnly: true });
        expect(database.prepare("PRAGMA user_version").get()?.user_version).toBe(
          OPENCLAW_AGENT_SCHEMA_VERSION,
        );
      }
      // The restored store was unverified when the deferred pass inspected NOCOW.
      expect(inspectNoCow.mock.calls.flatMap(([paths]) => paths)).toContain(mainPath);
    } finally {
      loadConfig.mockRestore();
      inspectNoCow.mockRestore();
      mocks.emulateNativeInstall = true;
      closeOpenClawStateDatabaseForTest();
    }
  });
});
