import { describe, expect, it } from "vitest";
import { recordCliRunFailedTurnProgress } from "../../agents/cli-runner/failed-turn-progress.js";
import { FailoverError } from "../../agents/failover-error.js";
import {
  createAgentTurnExecutionDefaults,
  createCliFollowupRun,
  createMockTypingSignaler,
  getExecuteAgentTurnForTest,
  setupAgentRunnerExecutionTestState,
} from "./agent-runner-execution.test-support.js";

const state = await setupAgentRunnerExecutionTestState();
const executeAgentTurn = await getExecuteAgentTurnForTest();
const WEEKLY_LIMIT = "You've hit your weekly limit · resets Dec 4 at 2am (Europe/Warsaw)";

function weeklyLimitError() {
  return new FailoverError(WEEKLY_LIMIT, {
    reason: "rate_limit",
    provider: "claude-cli",
    model: "claude-opus-4-7",
    rawError: WEEKLY_LIMIT,
  });
}

async function runFailingCliTurn(progress?: string) {
  state.runCliAgentMock.mockImplementationOnce(async (params: { runId: string }) => {
    if (progress) {
      // What CLI recovery records once the attempt that streamed narration gives up.
      recordCliRunFailedTurnProgress(params.runId, progress);
    }
    throw weeklyLimitError();
  });
  const result = await executeAgentTurn({
    commandBody: "set up the company",
    followupRun: createCliFollowupRun("claude-cli", "claude-opus-4-7"),
    sessionCtx: { Provider: "telegram", MessageSid: "msg", ChatType: "direct" },
    opts: {},
    typingSignals: createMockTypingSignaler(),
    ...createAgentTurnExecutionDefaults(),
  });
  expect(result.kind).toBe("final");
  if (result.kind !== "final") {
    throw new Error(`Expected final result, got ${result.kind}`);
  }
  return result.payload;
}

describe("CLI turn interrupted by a usage limit", () => {
  it("delivers the progress streamed before the limit together with the failure", async () => {
    const payload = await runFailingCliTurn("Server bought.\n\nForgejo is up.");
    expect(payload.isError).toBe(true);
    expect(payload.text).toMatch(
      /^Progress before the turn was interrupted:\nServer bought\.\n\nForgejo is up\.\n\n/,
    );
    expect(payload.text).toContain("is rate-limited");
  });

  it("keeps the plain failure when nothing was streamed", async () => {
    const payload = await runFailingCliTurn();
    expect(payload.isError).toBe(true);
    expect(payload.text).not.toContain("Progress before the turn was interrupted");
    expect(payload.text).toContain("is rate-limited");
  });
});
