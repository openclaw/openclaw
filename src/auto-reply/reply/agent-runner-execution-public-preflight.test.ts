import { expect, it } from "vitest";
import {
  AgentHarnessPreflightError,
  AgentHarnessToolPolicyError,
} from "../../agents/harness/errors.js";
import { resolveLifecycleFailureSummary } from "../../gateway/session-lifecycle-projection.js";
import { onAgentRuntimeEvent } from "../../infra/agent-events.js";
import {
  createMinimalRunAgentTurnParams,
  createMockReplyOperation,
  getExecuteAgentTurnForTest,
  setupAgentRunnerExecutionTestState,
} from "./agent-runner-execution.test-support.js";

const state = await setupAgentRunnerExecutionTestState();
const userMessage =
  "OpenCode cannot run with this chat's tool restrictions. Choose a different model provider or update the tool settings.";
const otherNotice = "Choose a runtime that supports this chat's workspace settings.";
const missingNotice = "No answer was returned. Ask again if you still need one.";
it.each([
  [false, true, userMessage],
  [true, true, missingNotice],
  [true, false, otherNotice],
] as const)("shows preflight notice (retry=%s, policy=%s)", async (retry, toolPolicy, notice) => {
  const error = toolPolicy
    ? new AgentHarnessToolPolicyError("private-tool-policy-diagnostic", { userMessage })
    : new AgentHarnessPreflightError("private-diagnostic-canary", {
        cause: new Error("private-cause-canary 529 overloaded"),
        scope: "harness",
        userMessage: otherNotice,
      });
  state.runEmbeddedAgentMock.mockRejectedValueOnce(error);
  state.isInternalMessageChannelMock.mockReturnValue(false);
  const { replyOperation, failMock } = createMockReplyOperation();
  const params = createMinimalRunAgentTurnParams({ replyOperation });
  params.followupRun.strandedReplyRetry = retry;
  params.sessionCtx = {
    ...params.sessionCtx,
    Provider: "telegram",
    Surface: "telegram",
    ChatType: "direct",
  };
  params.resolvedVerboseLevel = "on";
  const executeAgentTurn = await getExecuteAgentTurnForTest();
  const terminalErrors: unknown[] = [];
  const unsubscribe = onAgentRuntimeEvent((event) => {
    if (event.stream === "lifecycle" && event.data.phase === "error") {
      terminalErrors.push(resolveLifecycleFailureSummary(event));
    }
  });
  try {
    const result = await executeAgentTurn(params);
    expect(state.runWithModelFallbackMock).toHaveBeenCalledOnce();
    expect(state.runEmbeddedAgentMock).toHaveBeenCalledOnce();
    expect(failMock).toHaveBeenCalledWith("run_failed", error);
    expect(terminalErrors).toEqual([notice]);
    expect(result).toMatchObject({
      kind: "final",
      payload: {
        text: notice,
        isError: true,
        ...(notice === missingNotice && { isStatusNotice: true }),
      },
    });
  } finally {
    unsubscribe();
  }
});
