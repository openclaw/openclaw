import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { repairLegacySessionEntryStates } from "../../commands/doctor-session-delivery-state.js";
import { deferFormerStoreImports } from "../../commands/doctor-session-sqlite-targets.js";
import { listExistingAgentDatabaseTargets } from "../../infra/session-sqlite-migration-readers.js";
import {
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseForTest } from "../../state/openclaw-state-db-cache.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";

function createFormerDatabase(folder = "former") {
  const stateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-owner-")));
  onTestFinished(() => {
    closeOpenClawAgentDatabasesForTest(stateDir);
    closeOpenClawStateDatabaseForTest();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
  const former = path.join(stateDir, "agents", folder, "agent", "openclaw-agent.sqlite");
  openOpenClawAgentDatabase({ agentId: "scribe", env, path: former });
  closeOpenClawAgentDatabasesForTest(stateDir);
  return { env, former, stateDir };
}

const scribeOnly = { agents: { entries: { scribe: {} } } };
const includeFormer = { includeFormerOwners: true };

it("takes the owner of a former folder from its database and registry", () => {
  const { env, former } = createFormerDatabase();

  expect(listExistingAgentDatabaseTargets(scribeOnly, env)).toEqual([]);
  expect(listExistingAgentDatabaseTargets(scribeOnly, env, includeFormer)).toEqual([
    { agentId: "scribe", sqlitePath: former, storePath: former },
  ]);
});

it("skips a main folder that belongs to another agent and lets repairs continue", async () => {
  const { env } = createFormerDatabase("main");

  await expect(
    repairLegacySessionEntryStates({ apply: true, cfg: scribeOnly, env }),
  ).resolves.toBeDefined();
  expect(listExistingAgentDatabaseTargets(scribeOnly, env, includeFormer)).toEqual([]);
});

it("skips the JSON store when the database owner is not configured", () => {
  const { env, stateDir } = createFormerDatabase();
  const storePath = path.join(stateDir, "agents", "former", "sessions", "sessions.json");
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  fs.writeFileSync(storePath, "{}");
  const cfg = { agents: { entries: { research: {} } } };

  expect(
    deferFormerStoreImports([{ agentId: "former", storePath }], { cfg, env, mode: "import" })
      .targets,
  ).toEqual([]);
});

it("leaves a database whose owner is not configured", () => {
  const { env } = createFormerDatabase();
  const cfg = { agents: { entries: { research: {} } } };

  expect(listExistingAgentDatabaseTargets(cfg, env, includeFormer)).toEqual([]);
});

it.each([true, false])("repairs entries with the registration present: %s", async (registered) => {
  const { env, former } = createFormerDatabase();
  if (!registered) {
    openOpenClawStateDatabase({ env }).db.exec("DELETE FROM agent_databases");
    closeOpenClawStateDatabaseForTest();
  }

  await expect(
    repairLegacySessionEntryStates({ apply: true, cfg: scribeOnly, env }),
  ).resolves.toBeDefined();
  expect(listExistingAgentDatabaseTargets(scribeOnly, env, includeFormer)).toEqual(
    registered ? [{ agentId: "scribe", sqlitePath: former, storePath: former }] : [],
  );
});

it("ignores a broken registry row when there is no former database", () => {
  const { env, former } = createFormerDatabase("scribe");
  openOpenClawStateDatabase({ env })
    .db.prepare(
      "INSERT INTO agent_databases (agent_id, path, schema_version, last_seen_at) VALUES ('old', ?, 1, 1)",
    )
    .run(path.join(former, "child"));
  closeOpenClawStateDatabaseForTest();

  expect(listExistingAgentDatabaseTargets(scribeOnly, env)).toEqual([
    expect.objectContaining({ agentId: "scribe", sqlitePath: former }),
  ]);
});

it("leaves former databases alone during an update", () => {
  const { env } = createFormerDatabase();
  const updating = { ...env, OPENCLAW_UPDATE_IN_PROGRESS: "1" };

  expect(listExistingAgentDatabaseTargets(scribeOnly, updating, includeFormer)).toEqual([]);
});

it.each([
  ["import", 0],
  ["recover", 0],
  ["restore", 1],
] as const)("limits the JSON store next to a former database for %s", (mode, kept) => {
  const { env, stateDir } = createFormerDatabase();
  const storePath = path.join(stateDir, "agents", "former", "sessions", "sessions.json");
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  fs.writeFileSync(storePath, "{}");

  expect(
    deferFormerStoreImports([{ agentId: "former", storePath }], { cfg: scribeOnly, env, mode })
      .targets,
  ).toHaveLength(kept);
});
