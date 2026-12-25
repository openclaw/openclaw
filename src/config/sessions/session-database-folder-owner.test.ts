import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { deferFormerStoreImports } from "../../commands/doctor-session-sqlite-targets.js";
import { listExistingAgentDatabaseTargets } from "../../infra/session-sqlite-migration-readers.js";
import {
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseForTest } from "../../state/openclaw-state-db-cache.js";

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

it("takes the owner of a former folder from its database", () => {
  const { env, former } = createFormerDatabase();

  expect(listExistingAgentDatabaseTargets(scribeOnly, env)).toEqual([]);
  expect(listExistingAgentDatabaseTargets(scribeOnly, env, includeFormer)).toEqual([
    { agentId: "scribe", sqlitePath: former, storePath: former },
  ]);
});

it("reads the owner of a main folder when main is not configured", () => {
  const { env, former } = createFormerDatabase("main");

  expect(listExistingAgentDatabaseTargets(scribeOnly, env, includeFormer)).toEqual([
    { agentId: "scribe", sqlitePath: former, storePath: former },
  ]);
});

it("skips the JSON store when the database owner is not configured", () => {
  const { env, stateDir } = createFormerDatabase();
  const storePath = path.join(stateDir, "agents", "former", "sessions", "sessions.json");
  const cfg = { agents: { entries: { research: {} } } };

  expect(
    deferFormerStoreImports([{ agentId: "former", storePath }], { cfg, env, mode: "import" }),
  ).toEqual([]);
});

it("leaves a database whose owner is not configured", () => {
  const { env } = createFormerDatabase();
  const cfg = { agents: { entries: { research: {} } } };

  expect(listExistingAgentDatabaseTargets(cfg, env, includeFormer)).toEqual([]);
});

it("leaves former databases alone during an update", () => {
  const { env } = createFormerDatabase();
  const updating = { ...env, OPENCLAW_UPDATE_IN_PROGRESS: "1" };

  expect(listExistingAgentDatabaseTargets(scribeOnly, updating, includeFormer)).toEqual([]);
});

it.each([
  ["import", 0],
  ["restore", 1],
] as const)("limits the JSON store next to a former database for %s", (mode, kept) => {
  const { env, stateDir } = createFormerDatabase();
  const storePath = path.join(stateDir, "agents", "former", "sessions", "sessions.json");

  expect(
    deferFormerStoreImports([{ agentId: "former", storePath }], { cfg: scribeOnly, env, mode }),
  ).toHaveLength(kept);
});
