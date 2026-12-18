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
const userMessage = expect.stringMatching(/Choose a model from another provider.*tool settings/);
const workspaceRepair = {
  title: "The selected model cannot use this chat's workspace settings.",
  description: "Choose a model from another provider that supports these settings.",
  recoveries: ["choose_model"] as const,
};
const otherNotice = workspaceRepair.title + " " + workspaceRepair.description;
it.each([
  [false, true, "OpenCode", userMessage],
  [true, true, "OpenCode", userMessage],
  [true, true, undefined, userMessage],
  [true, false, undefined, otherNotice],
] as const)("retry %s, policy %s, runtime %s", async (retry, toolPolicy, label, notice) => {
  const error = toolPolicy
    ? new AgentHarnessToolPolicyError("private-tool-policy-diagnostic", label)
    : new AgentHarnessPreflightError("private-diagnostic-canary", {
        cause: new Error("private-cause-canary 529 overloaded"),
        scope: "harness",
        failurePresentation: workspaceRepair,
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
  const suppressions: unknown[] = [];
  const unsubscribe = onAgentRuntimeEvent((event) => {
    if (event.stream === "lifecycle" && event.data.phase === "error") {
      terminalErrors.push(resolveLifecycleFailureSummary(event));
      suppressions.push(event.data.suppressErrorNotice);
    }
  });
  try {
    const result = await executeAgentTurn(params);
    expect(state.runWithModelFallbackMock).toHaveBeenCalledOnce();
    expect(state.runEmbeddedAgentMock).toHaveBeenCalledOnce();
    expect(failMock).toHaveBeenCalledWith("run_failed", error);
    expect(terminalErrors).toEqual([notice]);
    expect(suppressions).toEqual([false]);
    expect(result).toMatchObject({
      kind: "final",
      payload: {
        text: notice,
        isError: true,
        ...(retry && toolPolicy && { isStatusNotice: true }),
      },
    });
    if (result.kind === "final") {
      expect(result.payload.text).not.toMatch(/OpenCode|private-/);
    }
  } finally {
    unsubscribe();
  }
});
