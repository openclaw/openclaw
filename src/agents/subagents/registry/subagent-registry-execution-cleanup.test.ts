import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSubagentRunRecord } from "../../subagent-test-fixtures.test-helpers.js";
import { describeEndedSubagentCommands } from "./subagent-registry-execution-cleanup.js";
import { subagentRuns } from "./subagent-registry-memory.js";

vi.mock("../../bash-process-observation.js", () => ({
  describeEndedTaskCommands: vi.fn(() => "ended-task-commands"),
}));

describe("describeEndedSubagentCommands", () => {
  beforeEach(() => {
    subagentRuns.clear();
  });

  afterEach(() => {
    subagentRuns.clear();
  });

  it("reports ended task commands for a one-shot subagent run", () => {
    const run = createSubagentRunRecord({
      runId: "run-ended-task",
      childSessionKey: "agent:work:subagent:ended-task",
      childAgentId: "work",
      startedAt: 1_000,
      endedAt: 2_000,
    });
    subagentRuns.set(run.runId, run);

    expect(describeEndedSubagentCommands(run.childSessionKey, "work")).toBe("ended-task-commands");
  });

  it.each([
    ["run-plugin-label", { label: "plugin:workflow" }],
    [
      "run-plugin-owner",
      {
        execution: {
          status: "terminal" as const,
          startedAt: 1_000,
          endedAt: 2_000,
          startedByPluginId: "workflow",
        },
      },
    ],
  ])("leaves background exec alone for a plugin-started turn (%s)", (runId, overrides) => {
    const childSessionKey = `agent:work:subagent:${runId}`;
    const run = createSubagentRunRecord({
      runId,
      childSessionKey,
      childAgentId: "work",
      startedAt: 1_000,
      endedAt: 2_000,
      spawnMode: "run",
      ...overrides,
    });
    subagentRuns.set(run.runId, run);

    expect(describeEndedSubagentCommands(childSessionKey, "work")).toBeUndefined();
  });
});
