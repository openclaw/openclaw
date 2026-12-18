import fs from "node:fs";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  closeOpenClawAgentDatabasesAsync,
  openOpenClawAgentDatabase,
} from "./openclaw-agent-db.js";
import {
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "./openclaw-state-db.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it("writes no clean-close sidecar when agent and state databases close cleanly", async () => {
  const env = { OPENCLAW_STATE_DIR: tempDirs.make("agent-no-seal-") };
  const agent = openOpenClawAgentDatabase({ agentId: "main", env });
  agent.db.exec("INSERT INTO auth_profile_state VALUES ('kept', '{}', 1)");
  openOpenClawStateDatabase({ env });
  await closeOpenClawAgentDatabasesAsync();
  closeOpenClawStateDatabaseForTest();

  const files = fs.readdirSync(env.OPENCLAW_STATE_DIR, { recursive: true }).map(String);
  expect(files.filter((file) => file.endsWith("openclaw-agent.sqlite"))).toHaveLength(1);
  expect(files.filter((file) => file.endsWith(".seal"))).toEqual([]);
});
