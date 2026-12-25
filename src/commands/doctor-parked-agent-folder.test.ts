import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import {
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
} from "../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db-cache.js";
import { parkForeignAgentFolders } from "./doctor-parked-agent-folder.js";

it("moves a former folder of a configured agent out of agents/", () => {
  const stateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-parked-")));
  onTestFinished(() => {
    closeOpenClawAgentDatabasesForTest(stateDir);
    closeOpenClawStateDatabaseForTest();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
  const former = path.join(stateDir, "agents", "former", "agent", "openclaw-agent.sqlite");
  openOpenClawAgentDatabase({ agentId: "scribe", env, path: former });
  closeOpenClawAgentDatabasesForTest(stateDir);

  parkForeignAgentFolders({ agents: { entries: { scribe: {} } } }, env);

  expect(fs.existsSync(former)).toBe(false);
  expect(
    fs.existsSync(path.join(stateDir, "parked-agents", "former", "agent", "openclaw-agent.sqlite")),
  ).toBe(true);
});
