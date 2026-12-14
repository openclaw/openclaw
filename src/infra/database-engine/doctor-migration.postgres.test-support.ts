import fs from "node:fs";
import path from "node:path";
import type { Client } from "pg";
import { expect, vi } from "vitest";
import { repairLegacySessionEntryStates } from "../../commands/doctor-session-delivery-state.js";
import { verifyMatchedPostgresBackup } from "../../snapshot/database-backup.js";
import { agentEngineSchema } from "../../state/openclaw-agent-db-engine.js";
import { stateEngineSchema } from "../../state/openclaw-state-db-engine.js";
import { closeOpenClawStateDatabaseForTest } from "../../state/openclaw-state-db.js";
import { openNodeSqliteDatabase } from "../node-sqlite.js";
import { publishSqliteDatabaseSchemaChange } from "../sqlite-database-admission.js";
import { withEngineStoreAdmission } from "./admission-scope.js";
import type { StoreSchema } from "./contract.js";
import { openEngineStore } from "./open.js";
import { getPostgresPhysicalFacts } from "./physical-facts.js";

export function createDoctorAgentNamespace(
  agentPath: string,
  schema: StoreSchema,
  connection: string,
) {
  return withEngineStoreAdmission(() => {
    using anchor = openNodeSqliteDatabase(agentPath);
    const engine = openEngineStore({
      anchor,
      schema,
      input: { connection, schemaPrefix: "doctor_fixture" },
      inspectSqlite: () => ({ hasExistingData: false, hasEngineAnchor: false }),
      prepareAnchor() {},
      openSqlite() {
        throw new Error("Expected PostgreSQL");
      },
    });
    try {
      return getPostgresPhysicalFacts(engine)!.namespace;
    } finally {
      engine.close();
    }
  });
}

export async function checkSessionRepairBackup({
  client,
  connection,
  env,
  pathname,
  namespaces,
}: {
  client: Client;
  connection: string;
  env: NodeJS.ProcessEnv;
  pathname: string;
  namespaces: Set<string>;
}) {
  const config = { database: { engine: "postgres" as const, postgres: { connection } } };
  const rows = async (sql: string) => (await client.query(sql)).rows;
  closeOpenClawStateDatabaseForTest();
  vi.stubEnv("OPENCLAW_STATE_DIR", env.OPENCLAW_STATE_DIR);
  try {
    const agentPath = path.join(
      env.OPENCLAW_STATE_DIR!,
      "session-entry-repair",
      "agents",
      "main",
      "agent",
      "openclaw-agent.sqlite",
    );
    fs.mkdirSync(path.dirname(agentPath), { recursive: true });
    const agentNamespace = createDoctorAgentNamespace(agentPath, agentEngineSchema, connection);
    namespaces.add(agentNamespace);
    await client.query(`
        INSERT INTO "${agentNamespace}".schema_meta
          VALUES ('primary', 'agent', ${agentEngineSchema.version}, 'main', NULL, 1, 1);
        INSERT INTO "${agentNamespace}".session_key_contract (id, main_key, updated_at)
          VALUES (1, 'main', 0);
        INSERT INTO "${agentNamespace}".memory_index_state VALUES (1, 0);
        INSERT INTO "${agentNamespace}".session_nodes
          (session_key, current_session_id, entry_json, updated_at)
          VALUES ('agent:main:legacy', 'legacy-session',
            '{"sessionId":"legacy-session","status":"done","endedAt":"2026-06-11T17:50:58.538Z"}', 1),
          ('agent:main:clean', 'clean-session',
            '{"sessionId":"clean-session","status":"done","endedAt":1781200258538}', 1);
        INSERT INTO "${agentNamespace}".session_windows
          (session_id, session_key, created_at, updated_at, transcript_updated_at)
          VALUES ('legacy-session', 'agent:main:legacy', 1, 1, 1),
            ('clean-session', 'agent:main:clean', 1, 1, 1);
      `);
    {
      using anchor = openNodeSqliteDatabase(agentPath);
      publishSqliteDatabaseSchemaChange(anchor);
    }
    const stateArchives = () =>
      fs.readdirSync(path.dirname(pathname)).filter((name) => name.endsWith(".postgres.bak"));
    const agentArchives = () =>
      fs.readdirSync(path.dirname(agentPath)).filter((name) => name.endsWith(".postgres.bak"));
    const beforeState = new Set(stateArchives());
    const beforeAgent = new Set(agentArchives());
    const report = await repairLegacySessionEntryStates({
      apply: true,
      cfg: config,
      env,
      targets: [{ agentId: "main", storePath: agentPath, sqlitePath: agentPath }],
    });
    expect(report).toEqual({ found: 1, repaired: 1, scannedStores: 1 });
    const newStateArchive = stateArchives().find((entry) => !beforeState.has(entry));
    const newAgentArchive = agentArchives().find((entry) => !beforeAgent.has(entry));
    expect(newStateArchive).toBeDefined();
    expect(newAgentArchive).toBeDefined();
    const stateBackup = await verifyMatchedPostgresBackup(
      path.join(path.dirname(pathname), newStateArchive!),
      "exact",
    );
    expect(stateBackup.source).toMatchObject({
      owner: "state",
      schemaVersion: stateEngineSchema.version,
    });
    const agentBackupDirectory = path.join(path.dirname(agentPath), newAgentArchive!);
    const agentBackup = await verifyMatchedPostgresBackup(agentBackupDirectory, "exact");
    expect(agentBackup.source).toMatchObject({
      owner: "agent",
      schemaVersion: agentEngineSchema.version,
    });
    {
      using image = openNodeSqliteDatabase(path.join(agentBackupDirectory, "database.sqlite"));
      expect(
        image
          .prepare("SELECT entry_json FROM session_nodes WHERE session_key = 'agent:main:legacy'")
          .get(),
      ).toEqual({
        entry_json:
          '{"sessionId":"legacy-session","status":"done","endedAt":"2026-06-11T17:50:58.538Z"}',
      });
    }
    expect(
      await rows(
        `SELECT session_key, entry_json::json->>'endedAt' AS ended_at
           FROM "${agentNamespace}".session_nodes ORDER BY session_key`,
      ),
    ).toEqual([
      { session_key: "agent:main:clean", ended_at: "1781200258538" },
      { session_key: "agent:main:legacy", ended_at: "1781200258538" },
    ]);
    expect(
      await rows(
        `SELECT ended_at FROM "${agentNamespace}".session_windows WHERE session_id = 'legacy-session'`,
      ),
    ).toEqual([{ ended_at: "1781200258538" }]);
    const repeat = await repairLegacySessionEntryStates({
      apply: true,
      cfg: config,
      env,
      targets: [{ agentId: "main", storePath: agentPath, sqlitePath: agentPath }],
    });
    expect(repeat).toEqual({ found: 0, repaired: 0, scannedStores: 1 });
    expect(stateArchives().length).toBe(beforeState.size + 1);
    expect(agentArchives().length).toBe(beforeAgent.size + 1);
  } finally {
    closeOpenClawStateDatabaseForTest();
    vi.unstubAllEnvs();
  }
}
