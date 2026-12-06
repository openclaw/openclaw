import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "../state/openclaw-agent-db-contract.js";
import {
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
} from "../state/openclaw-agent-db.js";
import {
  readOpenClawAgentIntegrityVerification,
  recordOpenClawAgentIntegrityVerification,
} from "../state/openclaw-quarantine-store.js";
import {
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { prepareDoctorDatabasePreflight } from "./doctor-database-preflight.js";
import { isGatewayInitAlreadyCurrent } from "./doctor-maintenance-inspection.js";

it("leaves a same-version dirty store to gateway admission, but never skips migration", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const env = state.env;
    expect(await isGatewayInitAlreadyCurrent(env)).toBe(false);
    openOpenClawStateDatabase({ env });
    const databasePath = openOpenClawAgentDatabase({ agentId: "main", env }).path;
    closeOpenClawAgentDatabasesForTest();
    closeOpenClawStateDatabaseForTest();
    const identity = fs.statSync(databasePath, { bigint: true });
    recordOpenClawAgentIntegrityVerification(databasePath, env, `${identity.dev}:${identity.ino}`);
    const before = readOpenClawAgentIntegrityVerification(databasePath, env);
    expect(before?.clean_close).toBe(0);
    expect(await isGatewayInitAlreadyCurrent(env)).toBe(true);
    // The independent full-check requirement is still outstanding.
    expect(readOpenClawAgentIntegrityVerification(databasePath, env)).toEqual(before);
    const db = new DatabaseSync(databasePath);
    try {
      db.exec(`PRAGMA user_version = ${OPENCLAW_AGENT_SCHEMA_VERSION - 1}`);
    } finally {
      db.close();
    }
    expect(await isGatewayInitAlreadyCurrent(env)).toBe(false);
  });
});

it.each([true, false])(
  "preserves an unregistered custom WAL store before repair (known history: %s)",
  async (knownHistory) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const sharedStatePath = knownHistory
        ? openOpenClawStateDatabase({ env: state.env }).path
        : undefined;
      closeOpenClawStateDatabaseForTest();
      const storeDir = state.path("custom-store");
      fs.mkdirSync(storeDir);
      const pathname = path.join(storeDir, "sessions.sqlite");
      const writer = new DatabaseSync(state.path("fixture-writer.sqlite"));
      try {
        writer.exec(`
        PRAGMA journal_mode=WAL;
        PRAGMA wal_autocheckpoint=0;
        CREATE TABLE schema_meta (
          meta_key TEXT PRIMARY KEY, role TEXT, schema_version INTEGER, agent_id TEXT,
          app_version TEXT, created_at INTEGER, updated_at INTEGER
        );
        INSERT INTO schema_meta VALUES ('primary', 'agent', ${OPENCLAW_AGENT_SCHEMA_VERSION - 1}, 'retired-owner', 'fixture', 1, 1);
        PRAGMA user_version=${OPENCLAW_AGENT_SCHEMA_VERSION - 1};
      `);
        fs.copyFileSync(state.path("fixture-writer.sqlite"), pathname);
        fs.copyFileSync(state.path("fixture-writer.sqlite-wal"), `${pathname}-wal`);
      } finally {
        writer.close();
      }
      await state.writeConfig({
        agents: { entries: { main: {} } },
        session: { store: pathname },
      });
      const sourceFiles = [
        pathname,
        `${pathname}-wal`,
        state.configPath,
        ...(sharedStatePath ? [sharedStatePath] : []),
      ];
      const before = sourceFiles.map((file) => fs.readFileSync(file));
      const sharedStateDir = state.statePath("state");
      expect(fs.existsSync(sharedStateDir)).toBe(knownHistory);

      const result = await prepareDoctorDatabasePreflight();

      expect(result).toMatchObject({
        incompatible: [],
        indeterminate: [],
      });
      expect(result.pendingMigrations ?? []).toEqual(
        knownHistory
          ? [
              expect.objectContaining({
                kind: "agent",
                path: pathname,
                foundVersion: OPENCLAW_AGENT_SCHEMA_VERSION - 1,
              }),
            ]
          : [],
      );
      if (!knownHistory) {
        expect(result.agentDatabaseMigrationDiscovery?.discovery).toMatchObject({
          deletionJournal: {
            status: "unavailable",
            reason: "shared state database missing",
          },
          targets: [],
          retainedTargets: [],
          unverifiedTargets: [
            {
              agentId: "retired-owner",
              path: pathname,
              realPath: fs.realpathSync.native(pathname),
              source: "configured",
            },
          ],
          registryRemovals: [],
          failures: [],
        });
      }
      expect(result.agentRefusals ?? []).toEqual([]);
      expect(fs.readdirSync(storeDir).toSorted()).toEqual([
        "sessions.sqlite",
        "sessions.sqlite-wal",
      ]);
      expect(sourceFiles.map((file) => fs.readFileSync(file))).toEqual(before);
      expect(fs.existsSync(sharedStateDir)).toBe(knownHistory);
    });
  },
);
