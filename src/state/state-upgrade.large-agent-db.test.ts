import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { bindFreshClientCredentialStore } from "../infra/client-credential-migration.js";
import { openClientCredentialCustody } from "../infra/client-credential-store.js";
import { sha256File } from "../infra/crypto-digest.js";
import { acquireGatewayLock, type GatewayLockHandle } from "../infra/gateway-lock.js";
import {
  readSqliteDatabaseIntegrityVerification,
  retireSqliteDatabaseAdmissionForPath,
} from "../infra/sqlite-database-admission.js";
import { runSqliteImmediateTransactionSync } from "../infra/sqlite-transaction.js";
import { detectLegacyStateMigrations } from "../infra/state-migrations.doctor.js";
import { detectSharedAuthStoreMigration } from "../infra/state-migrations.shared-auth-store.js";
import { prepareLegacySessionSurfaces } from "../plugins/legacy-session-surfaces.js";
import { closeOpenClawAgentDatabasesAsync } from "./openclaw-agent-db-lifecycle.js";
import {
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
} from "./openclaw-agent-db.js";
import {
  AGENT_SEARCH_CASE_SCHEMA_VERSION,
  OPENCLAW_AGENT_SCHEMA_VERSION,
  OPENCLAW_STATE_SCHEMA_VERSION,
  agentReaderFloor,
} from "./openclaw-schema-versions.js";
import { closeOpenClawStateDatabaseAsync } from "./openclaw-state-db-cache.js";
import { getOpenClawStatePredecessorSchema } from "./openclaw-state-schema-runtime.js";
import {
  seedCurrentAgentDatabase,
  snapshotLogical,
  upgradeEnvironment,
} from "./state-upgrade-database.test-support.js";
import { withUpgradeLock } from "./state-upgrade-lock.test-support.js";
import { upgradeStateDirectory } from "./state-upgrade.js";

const locks: Array<GatewayLockHandle | null> = [];
const dirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    for (const lock of locks.splice(0)) {
      await lock?.release();
    }
    await closeOpenClawAgentDatabasesAsync();
    await closeOpenClawStateDatabaseAsync();
    vi.restoreAllMocks();
    cleanup();
  }),
);

describe("startup canonical ownership", () => {
  it("leaves large current registered agent databases in place while migrating shared state", async () => {
    const stateDir = dirs.make("openclaw-upgrade-registry-", os.tmpdir());
    const env = upgradeEnvironment(stateDir);
    openClientCredentialCustody(env, { createIfMissing: true })?.close();
    const agentPath = path.join(stateDir, "agents/main/agent/openclaw-agent.sqlite");
    fs.mkdirSync(path.dirname(agentPath), { recursive: true });
    {
      const seedDir = dirs.make("openclaw-current-agent-", os.tmpdir());
      await seedCurrentAgentDatabase(seedDir, agentPath, (agent) => {
        agent.exec(`PRAGMA user_version = ${OPENCLAW_AGENT_SCHEMA_VERSION}`);
        agent
          .prepare("INSERT INTO schema_meta VALUES ('primary', 'agent', ?, 'main', 'test', 1, 1)")
          .run(OPENCLAW_AGENT_SCHEMA_VERSION);
        agent.exec(`INSERT INTO session_nodes
          (session_key, current_session_id, entry_json, updated_at)
          VALUES ('agent:main:main', 'retained-session', '{"sessionId":"retained-session"}', 1)`);
      });
    }
    fs.truncateSync(agentPath, 64 * 1024 * 1024 + 4096);
    const statePath = path.join(stateDir, "state/openclaw.sqlite");
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    {
      using state = new DatabaseSync(statePath);
      state.exec(getOpenClawStatePredecessorSchema(41));
      state.exec(`PRAGMA user_version = 41;
        INSERT INTO schema_meta (meta_key, role, schema_version, created_at, updated_at)
          VALUES ('primary', 'global', 41, 1, 1);
        INSERT INTO config_machine_state VALUES ('state.schema.contentVersion', '41', 1);`);
      state
        .prepare("INSERT INTO agent_databases VALUES ('main', ?, ?, 1, ?)")
        .run(
          "agents/main/agent/openclaw-agent.sqlite",
          OPENCLAW_AGENT_SCHEMA_VERSION,
          fs.statSync(agentPath).size,
        );
      runSqliteImmediateTransactionSync(state, () =>
        bindFreshClientCredentialStore(state, { env, path: statePath }),
      );
    }
    fs.writeFileSync(path.join(stateDir, "openclaw.json"), "{}");
    const readRegistry = () => {
      using state = new DatabaseSync(statePath, { readOnly: true });
      return state
        .prepare(
          "SELECT agent_id, path, schema_version, size_bytes FROM agent_databases ORDER BY agent_id, path",
        )
        .all();
    };
    const registrations = readRegistry();
    const agentIdentity = fs.statSync(agentPath);
    const originalAgent = snapshotLogical(agentPath);
    const stateIdentity = fs.statSync(statePath);
    const log = { info: vi.fn(), warn: vi.fn() };
    const lock = await acquireGatewayLock({ env, role: "sqlite-maintenance", allowInTests: true });
    locks.push(lock);
    await lock!.run(async () => {
      const result = await upgradeStateDirectory({ env, log });
      await closeOpenClawAgentDatabasesAsync();
      expect(readRegistry()).toEqual(registrations);
      expect(result, JSON.stringify({ result, warnings: log.warn.mock.calls })).toEqual({
        status: "upgraded",
      });
      expect(fs.statSync(agentPath)).toMatchObject({
        dev: agentIdentity.dev,
        ino: agentIdentity.ino,
      });
      expect(snapshotLogical(agentPath)).toEqual(originalAgent);
      expect(fs.statSync(statePath)).toMatchObject({
        dev: stateIdentity.dev,
        ino: stateIdentity.ino,
      });
      expect(fs.readdirSync(stateDir).some((name) => name.startsWith(".upgrade-"))).toBe(false);
      expect(
        fs.readdirSync(path.dirname(agentPath)).filter((name) => name.includes(".pre-")),
      ).toEqual([]);
      {
        using state = new DatabaseSync(statePath, { readOnly: true });
        expect(state.prepare("PRAGMA user_version").get()).toEqual({
          user_version: OPENCLAW_STATE_SCHEMA_VERSION,
        });
        const ownership = state
          .prepare(
            "SELECT value_json FROM config_machine_state WHERE state_key = 'auth.sharedStore'",
          )
          .get();
        expect(JSON.parse(String(ownership?.value_json))).toEqual({ location: "state-db" });
      }
      const migratedState = snapshotLogical(statePath);
      const agentBytes = await sha256File(agentPath);
      const stateBytes = await sha256File(statePath);
      const currentAgentIdentity = fs.statSync(agentPath);
      const legacy = await detectSharedAuthStoreMigration({
        stateDir,
        env,
        config: {},
        doctorOnlyStateMigrations: true,
        artifactPreservingReadOnly: true,
      });
      expect(legacy.hasLegacy).toBe(false);
      const pending = await detectLegacyStateMigrations({
        cfg: {},
        env,
        doctorOnlyStateMigrations: true,
        artifactPreservingReadOnly: true,
        legacySessionSurfaces: await prepareLegacySessionSurfaces({ config: {}, env }),
      });
      expect(pending.preview).toEqual([]);
      const exec = vi.spyOn(DatabaseSync.prototype, "exec");
      await expect(upgradeStateDirectory({ env, log })).resolves.toEqual({
        status: "current",
      });
      await closeOpenClawAgentDatabasesAsync();
      expect(exec).not.toHaveBeenCalledWith(expect.stringMatching(/\bANALYZE\b/i));
      expect(await sha256File(agentPath)).toBe(agentBytes);
      expect(await sha256File(statePath)).toBe(stateBytes);
      expect(fs.statSync(agentPath)).toMatchObject({
        dev: currentAgentIdentity.dev,
        ino: currentAgentIdentity.ino,
        size: currentAgentIdentity.size,
      });
      expect(fs.statSync(statePath)).toMatchObject({
        dev: stateIdentity.dev,
        ino: stateIdentity.ino,
      });
      expect(snapshotLogical(agentPath)).toEqual(originalAgent);
      expect(snapshotLogical(statePath)).toEqual(migratedState);
      expect(readRegistry()).toEqual(registrations);
    });
  });

  it("does not carry full verification across an in-place agent version step", async () => {
    const stateDir = dirs.make("openclaw-upgrade-verification-", os.tmpdir());
    const env = upgradeEnvironment(stateDir);
    fs.writeFileSync(env.OPENCLAW_CONFIG_PATH, "{}");
    const options = { agentId: "main", env };
    const agentPath = openOpenClawAgentDatabase(options).path;
    closeOpenClawAgentDatabasesForTest();
    await closeOpenClawStateDatabaseAsync();
    retireSqliteDatabaseAdmissionForPath(agentPath);
    {
      using agent = new DatabaseSync(agentPath);
      // Continuation (karmaterminal): the fork's previous version published its own strict floor.
      agent.exec(`PRAGMA user_version = ${OPENCLAW_AGENT_SCHEMA_VERSION - 1};
        UPDATE schema_meta SET schema_version = ${OPENCLAW_AGENT_SCHEMA_VERSION - 1},
          min_reader = ${OPENCLAW_AGENT_SCHEMA_VERSION - 1};
        PRAGMA wal_checkpoint(TRUNCATE);`);
    }
    const log = { info: vi.fn(), warn: vi.fn() };
    await withUpgradeLock(env, async (lock) => {
      await expect(lock.run(() => upgradeStateDirectory({ env, log }))).resolves.toEqual({
        status: "upgraded",
      });
    });
    openOpenClawAgentDatabase(options);
    expect(readSqliteDatabaseIntegrityVerification(agentPath)).toBeUndefined();
    closeOpenClawAgentDatabasesForTest();
    retireSqliteDatabaseAdmissionForPath(agentPath);
    openOpenClawAgentDatabase(options);
    expect(readSqliteDatabaseIntegrityVerification(agentPath)).toBeUndefined();
  });

  it("does not carry full verification across the strict agent authority step", async () => {
    const stateDir = dirs.make("openclaw-upgrade-authority-verification-", os.tmpdir());
    const env = upgradeEnvironment(stateDir);
    fs.writeFileSync(env.OPENCLAW_CONFIG_PATH, "{}");
    const options = { agentId: "main", env };
    const agentPath = openOpenClawAgentDatabase(options).path;
    closeOpenClawAgentDatabasesForTest();
    await closeOpenClawStateDatabaseAsync();
    retireSqliteDatabaseAdmissionForPath(agentPath);
    {
      // Model the v47 file, including its reader floor and the absence of the authority table.
      using agent = new DatabaseSync(agentPath);
      agent.exec(`DROP TABLE session_recipient_authority;
        PRAGMA user_version = ${AGENT_SEARCH_CASE_SCHEMA_VERSION};
        UPDATE schema_meta SET schema_version = ${AGENT_SEARCH_CASE_SCHEMA_VERSION},
          min_reader = ${agentReaderFloor(undefined, AGENT_SEARCH_CASE_SCHEMA_VERSION)};
        PRAGMA wal_checkpoint(TRUNCATE);`);
    }
    const log = { info: vi.fn(), warn: vi.fn() };
    await withUpgradeLock(env, async (lock) => {
      await expect(lock.run(() => upgradeStateDirectory({ env, log }))).resolves.toEqual({
        status: "upgraded",
      });
    });
    const upgraded = openOpenClawAgentDatabase(options);
    expect(upgraded.db.prepare("PRAGMA user_version").get()).toEqual({
      user_version: OPENCLAW_AGENT_SCHEMA_VERSION,
    });
    expect(readSqliteDatabaseIntegrityVerification(agentPath)).toBeUndefined();
    closeOpenClawAgentDatabasesForTest();
    retireSqliteDatabaseAdmissionForPath(agentPath);
    openOpenClawAgentDatabase(options);
    expect(readSqliteDatabaseIntegrityVerification(agentPath)).toBeUndefined();
  });
});
