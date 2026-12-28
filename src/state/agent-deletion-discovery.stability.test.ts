import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createAgentDatabaseDeletionClassifier,
  createRetainedAgentDatabaseMatcherFromSnapshot,
} from "./agent-deletion-discovery.js";

const env = { OPENCLAW_STATE_DIR: path.resolve("/tmp/openclaw-freeze-deletion") };
const database = path.join(env.OPENCLAW_STATE_DIR, "agents/old/agent/openclaw-agent.sqlite");

describe("freeze: deleted agent databases", () => {
  it("calls everything unavailable for maintenance without a journal (holds steady)", () => {
    const match = createRetainedAgentDatabaseMatcherFromSnapshot(env, () => [], undefined);
    expect(match(database, "old")).toBe("unavailable");
  });

  it("holds nothing when the journal is present and empty (holds steady)", () => {
    const classify = createAgentDatabaseDeletionClassifier({
      env,
      retainedDeletions: { status: "present", entries: [], held: [] },
      configuredAgentDatabaseTargets: [],
      registeredAgentDatabases: [],
    });
    expect(classify(database, "old")).toBeUndefined();
  });

  it("returns the deletion record for the deleted agent (holds steady)", () => {
    const entry = {
      agentId: "old",
      databasePaths: [database],
      agentDir: path.dirname(database),
      cleanupCompleted: false,
    };
    const classify = createAgentDatabaseDeletionClassifier({
      env,
      retainedDeletions: { status: "present", entries: [entry], held: [] },
      configuredAgentDatabaseTargets: [],
      registeredAgentDatabases: [],
    });
    expect(classify(database, "old")).toBe(entry);
  });

  it("holds a held database whatever agent asks (holds steady)", () => {
    const classify = createAgentDatabaseDeletionClassifier({
      env,
      retainedDeletions: {
        status: "present",
        entries: [],
        held: [{ agentId: "old", path: database }],
      },
      configuredAgentDatabaseTargets: [],
      registeredAgentDatabases: [],
    });
    expect(classify(database, "other")).toBe("held");
  });
});
