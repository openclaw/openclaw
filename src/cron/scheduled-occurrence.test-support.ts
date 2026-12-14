import { buildScheduledExecutionContext } from "./execution-context.js";
import type { MintedScheduledExecution, ScheduledOccurrence } from "./scheduled-occurrence.js";

export const TEST_SCHEDULED_EXECUTION: MintedScheduledExecution = {
  result: buildScheduledExecutionContext(
    { id: "test-job", sessionTarget: "isolated", payload: { kind: "agentTurn", message: "test" } },
    {
      trigger: "cron",
      occurrence: { runId: "test-run", executionRevision: "" },
      agentId: "main",
      runSessionKey: "agent:main:cron:test-job",
      agentMainSessionKey: "agent:main:main",
      agentSandboxMode: "off",
    },
  ),
  bind() {},
  current: () => undefined,
  release() {},
};

export const TEST_SCHEDULED_OCCURRENCE: ScheduledOccurrence = {
  admitRequester: async () => {},
  mint: async () => TEST_SCHEDULED_EXECUTION,
  release() {},
};

export const TEST_SCHEDULED_TURN = {
  occurrence: TEST_SCHEDULED_OCCURRENCE,
  admissionSource: "operator-schedule",
  assertCurrent() {},
} as const;
