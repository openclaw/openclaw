import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import {
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseForTest } from "../../state/openclaw-state-db.js";
import {
  resolveAllAgentSessionStoreCandidateTargetsSync,
  resolveAllAgentSessionStoreTargetsSync,
} from "./targets.js";

it("skips an unused folder whose database belongs to another agent", () => {
  const stateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-foreign-")));
  onTestFinished(() => {
    closeOpenClawAgentDatabasesForTest(stateDir);
    closeOpenClawStateDatabaseForTest();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
  const former = path.join(stateDir, "agents", "former", "agent", "openclaw-agent.sqlite");
  openOpenClawAgentDatabase({ agentId: "scribe", env, path: former });
  closeOpenClawAgentDatabasesForTest(stateDir);
  const config = { agents: { entries: { scribe: {} } } };

  for (const resolve of [
    resolveAllAgentSessionStoreTargetsSync,
    resolveAllAgentSessionStoreCandidateTargetsSync,
  ]) {
    expect(resolve(config, { env }).map((target) => target.agentId)).not.toContain("former");
  }
});
