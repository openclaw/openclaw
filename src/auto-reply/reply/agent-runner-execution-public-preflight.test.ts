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
const recoveryAdvice =
  "couldn't send this reply with the tools allowed in this chat. Use /model to choose a model from another provider, then ask again. To keep this model, ask an admin to review the chat's reply settings.";
it.each([
  [false, true, "OpenCode", userMessage],
  [true, true, "OpenCode", `OpenCode ${recoveryAdvice}`],
  [true, true, undefined, `The selected model ${recoveryAdvice}`],
  [true, false, undefined, otherNotice],
] as const)("retry %s, policy %s, runtime %s", async (retry, toolPolicy, label, notice) => {
  const error = toolPolicy
    ? new AgentHarnessToolPolicyError("private-tool-policy-diagnostic", label)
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
    expect(JSON.stringify(terminalErrors)).not.toContain("private-");
    expect(result).toMatchObject({
      kind: "final",
      payload: {
        text: notice,
        isError: true,
        ...(retry && toolPolicy && { isStatusNotice: true }),
      },
    });
  } finally {
    unsubscribe();
  }
});
