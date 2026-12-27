import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  listOpenClawRegisteredAgentDatabases,
  unregisterOpenClawAgentDatabase,
  unregisterOpenClawAgentDatabases,
} from "./openclaw-agent-db-registry.js";
import {
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
} from "./openclaw-agent-db.js";
import { closeOpenClawStateDatabaseForTest } from "./openclaw-state-db.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  closeOpenClawAgentDatabasesForTest();
  closeOpenClawStateDatabaseForTest();
});

function seed() {
  const root = fs.realpathSync.native(tempDirs.make("registry-freeze-"));
  const env = { OPENCLAW_STATE_DIR: root };
  const first = path.join(root, "one.sqlite");
  const second = path.join(root, "two.sqlite");
  openOpenClawAgentDatabase({ agentId: "a", env, path: first });
  openOpenClawAgentDatabase({ agentId: "a", env, path: second });
  closeOpenClawAgentDatabasesForTest();
  const paths = () =>
    listOpenClawRegisteredAgentDatabases({ env })
      .map((row) => row.path)
      .toSorted();
  return { env, first, second, paths };
}

describe("freeze: agent database registry", () => {
  it("keeps the file and the other registration when one is removed (holds steady)", () => {
    const { env, first, second, paths } = seed();
    unregisterOpenClawAgentDatabase({ agentId: "a", env, path: first });
    expect(paths()).toEqual([second]);
    expect(fs.existsSync(first)).toBe(true);
  });

  it("does not remove another agent's registration of the same path (holds steady)", () => {
    const { env, first, paths } = seed();
    unregisterOpenClawAgentDatabase({ agentId: "b", env, path: first });
    expect(paths()).toHaveLength(2);
  });

  it("removes every registration of one agent without deleting files (holds steady)", () => {
    const { env, first, paths } = seed();
    unregisterOpenClawAgentDatabases({ agentId: "a", env });
    expect(paths()).toEqual([]);
    expect(fs.existsSync(first)).toBe(true);
  });
});
