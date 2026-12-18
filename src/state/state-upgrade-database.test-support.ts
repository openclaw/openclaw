import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { noteSessionTranscriptHealth } from "../commands/doctor-session-transcripts.js";
import { quoteSqliteIdentifier } from "../infra/sqlite-schema-sql.js";
import { autoMigrateLegacyState } from "../infra/state-migrations.doctor.js";
import { throwIfDoctorStateMigrationRefused } from "../infra/state-migrations.messages.js";
import { closeOpenClawAgentDatabasesAsync } from "./openclaw-agent-db-lifecycle.js";
import { OPENCLAW_AGENT_SCHEMA_SQL } from "./openclaw-agent-schema.js";
import { closeOpenClawStateDatabaseAsync } from "./openclaw-state-db-cache.js";
import { openOpenClawStateDatabase } from "./openclaw-state-db.js";

export function upgradeEnvironment(stateDir: string) {
  return {
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_CONFIG_PATH: path.join(stateDir, "openclaw.json"),
  };
}

export async function seedCurrentAgentDatabase(
  seedDir: string,
  target: string,
  populate: (agent: DatabaseSync) => void,
) {
  const seedPath = path.join(seedDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  openOpenClawStateDatabase({ env: { OPENCLAW_STATE_DIR: seedDir } });
  fs.mkdirSync(path.dirname(seedPath), { recursive: true });
  {
    using agent = new DatabaseSync(seedPath);
    agent.exec(OPENCLAW_AGENT_SCHEMA_SQL);
    populate(agent);
  }
  const prepared = await autoMigrateLegacyState({
    cfg: {},
    env: { OPENCLAW_STATE_DIR: seedDir },
    doctorOnlyStateMigrations: true,
  });
  throwIfDoctorStateMigrationRefused(prepared.stepReceipts);
  await noteSessionTranscriptHealth({
    cfg: {},
    env: { OPENCLAW_STATE_DIR: seedDir },
    shouldRepair: true,
    ...(prepared.postSessionPluginMigration
      ? { postSessionPluginMigration: prepared.postSessionPluginMigration }
      : {}),
    postSessionPluginMigrationPlanBound: true,
    onStepReceipt: (receipt) => throwIfDoctorStateMigrationRefused([receipt]),
  });
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
  fs.renameSync(seedPath, target);
}

export function snapshotLogical(file: string) {
  using database = new DatabaseSync(file, { readOnly: true });
  const schema = database
    .prepare(
      `SELECT type, name, tbl_name, sql FROM sqlite_schema
       WHERE name NOT IN ('sqlite_stat1', 'sqlite_stat2', 'sqlite_stat3', 'sqlite_stat4')
       ORDER BY type, name`,
    )
    .all();
  return {
    userVersion: database.prepare("PRAGMA user_version").get(),
    applicationId: database.prepare("PRAGMA application_id").get(),
    schema,
    tables: schema
      .filter((entry) => entry.type === "table")
      .map((entry) => {
        const name = String(entry.name);
        const withoutRowid =
          database
            .prepare("SELECT wr FROM pragma_table_list WHERE schema = 'main' AND name = ?")
            .get(name)?.wr === 1;
        const sql = `SELECT ${withoutRowid ? "" : "rowid, "}* FROM ${quoteSqliteIdentifier(name)}`;
        const order = database
          .prepare(sql)
          .columns()
          .map((_, index) => index + 1)
          .join(", ");
        const rows = database.prepare(`${sql} ORDER BY ${order}`);
        rows.setReadBigInts(true);
        return { name, rows: rows.all() };
      }),
  };
}
