import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "../state/openclaw-agent-db-contract.js";
import { closeOpenClawAgentDatabasesAsync } from "../state/openclaw-agent-db.js";
import { OPENCLAW_AGENT_SCHEMA_V26_SQL } from "../state/openclaw-agent-schema-v25.test-support.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { prepareDoctorDatabaseMigrations } from "./doctor-schema-migrations.js";
import { withMaintenance } from "./doctor-schema-migrations.test-support.js";

afterEach(async () => {
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
});

function seed(pathname: string, owner: string) {
  fs.mkdirSync(path.dirname(pathname), { recursive: true });
  const database = new DatabaseSync(pathname);
  database.exec(OPENCLAW_AGENT_SCHEMA_V26_SQL);
  database.exec("PRAGMA user_version = 26");
  database
    .prepare(
      "INSERT INTO schema_meta (meta_key, role, schema_version, agent_id, created_at, updated_at) VALUES ('primary', 'agent', 26, ?, 1, 1)",
    )
    .run(owner);
  database.close();
}

function version(pathname: string) {
  const database = new DatabaseSync(pathname, { readOnly: true });
  try {
    return database.prepare("PRAGMA user_version").get()?.user_version;
  } finally {
    database.close();
  }
}

function params(env: NodeJS.ProcessEnv, pathname: string, withTarget = true) {
  return {
    env,
    pendingMigrations: [
      {
        kind: "agent" as const,
        agentId: "main",
        path: pathname,
        foundVersion: 26,
        supportedVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
      },
    ],
    pendingDatabasePaths: [pathname],
    databasePaths: [pathname],
    agentDatabaseTargets: withTarget
      ? [{ agentId: "main", path: pathname, realPath: pathname, source: "disk" as const }]
      : [],
  };
}

it("reports each upgraded agent database with both versions (holds steady)", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const pathname = state.statePath("agents", "main", "agent", "openclaw-agent.sqlite");
    seed(pathname, "main");
    await withMaintenance(async () => {
      const result = await prepareDoctorDatabaseMigrations(params(state.env, pathname));
      expect(result.changes).toContain(
        `Upgraded agent database schema in ${pathname}: v26 -> v${OPENCLAW_AGENT_SCHEMA_VERSION}.`,
      );
    });
    expect(version(pathname)).toBe(OPENCLAW_AGENT_SCHEMA_VERSION);
  });
});

it("refuses to upgrade a database owned by another agent (holds steady)", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const pathname = state.statePath("agents", "main", "agent", "openclaw-agent.sqlite");
    seed(pathname, "somebody-else");
    await withMaintenance(async () => {
      await expect(prepareDoctorDatabaseMigrations(params(state.env, pathname))).rejects.toThrow();
    });
    expect(version(pathname)).toBe(26);
  });
});
