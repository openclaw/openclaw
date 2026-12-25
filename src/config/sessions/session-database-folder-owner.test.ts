import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { listExistingAgentDatabaseTargets } from "../../infra/session-sqlite-migration-readers.js";
import {
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseForTest } from "../../state/openclaw-state-db-cache.js";

it("uses the registered owner for a database in a former agent folder", () => {
  const stateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-owner-")));
  onTestFinished(() => {
    closeOpenClawAgentDatabasesForTest(stateDir);
    closeOpenClawStateDatabaseForTest();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
  const former = path.join(stateDir, "agents", "former", "agent", "openclaw-agent.sqlite");
  openOpenClawAgentDatabase({ agentId: "scribe", env, path: former });
  closeOpenClawAgentDatabasesForTest(stateDir);

  const cfg = { agents: { entries: { scribe: {} } } };
  expect(listExistingAgentDatabaseTargets(cfg, env)).toEqual([]);
  expect(listExistingAgentDatabaseTargets(cfg, env, { includeFormerOwners: true })).toEqual([
    { agentId: "scribe", sqlitePath: former, storePath: former },
  ]);
});
