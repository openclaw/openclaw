import { AcpRuntimeError } from "@openclaw/acp-core/runtime/errors";
import { assert, expect, it } from "vitest";
import { FailoverError } from "../../agents/failover-error.js";
import { getReplyPayloadMetadata } from "../reply-payload.js";
import {
  setupAgentRunnerExecutionTestState,
  makeTestModel,
  getExecuteAgentTurnForTest,
  createFollowupRun,
  initialFallbackAttemptOptions,
  createMockReplyOperation,
  requireRecord,
  expectRecordFields,
  createMinimalRunAgentTurnParams,
  makeTestSessionStorePath,
} from "./agent-runner-execution.test-support.js";
import type { FallbackRunnerParams } from "./agent-runner-execution.test-support.js";

const state = await setupAgentRunnerExecutionTestState();
const executeAgentTurn = await getExecuteAgentTurnForTest();

it.each([
  [
    "embedded overflow recovery",
    "400 The prompt is too long: 203557, model maximum context length: 196607",
  ],
  ["thrown compaction", "Auto-compaction failed: nothing to compact"],
])("preserves the active session when %s fails", async (failure, message) => {
  if (failure === "thrown compaction") {
    state.isCompactionFailureErrorMock.mockReturnValue(true);
    state.runEmbeddedAgentMock.mockRejectedValueOnce(new Error(message));
  } else {
    state.isContextOverflowErrorMock.mockReturnValue(true);
    state.runEmbeddedAgentMock.mockResolvedValueOnce({
      payloads: [],
      meta: { error: { message } },
    });
  }
  const activeSessionEntry = { sessionId: "session", updatedAt: 1 };
  const activeSessionStore = { "agent:main:main": activeSessionEntry };
  const followupRun = createFollowupRun();
  followupRun.run.agentId = "main";
  const { replyOperation, failMock, updateSessionIdMock } = createMockReplyOperation();
  const result = await executeAgentTurn({
    ...createMinimalRunAgentTurnParams({
      followupRun,
      sessionCtx: { Provider: "webchat", MessageSid: "msg" },
    }),
    replyOperation,
    sessionKey: "agent:main:main",
    getActiveSessionEntry: () => activeSessionEntry,
    activeSessionStore,
    storePath: makeTestSessionStorePath(),
  });

  assert(result.kind === "final");
  expect(result.payload.text).toBe(
    "⚠️ OpenClaw couldn’t shorten this chat enough to continue. The chat is still in the same session.\n\nSwitch to a model that can handle more chat history before sending another message.",
  );
  expectRecordFields(requireRecord(getReplyPayloadMetadata(result.payload), "reply metadata"), {
    deliverDespiteSourceReplySuppression: true,
  });
  expect(failMock).toHaveBeenCalledWith("run_failed", expect.objectContaining({ message }));
  expect(activeSessionStore["agent:main:main"]?.sessionId).toBe("session");
  expect(updateSessionIdMock).not.toHaveBeenCalled();
  expect(state.updateSessionStoreMock).not.toHaveBeenCalled();
});

const shorterMessage = " If your message is long, try a shorter version.";
const checkConversation = " Check the conversation for completed work before trying again.";

it.each([
  { source: "provider", chatType: "direct", toolStarted: false, suffix: shorterMessage },
  { source: "provider", chatType: "group", toolStarted: false, suffix: shorterMessage },
  { source: "provider", chatType: "direct", toolStarted: true, suffix: checkConversation },
  { source: "provider", chatType: "group", toolStarted: true, suffix: checkConversation },
  { source: "ACP", chatType: "direct", toolStarted: true, suffix: checkConversation },
  { source: "ACP", chatType: "group", toolStarted: true, suffix: checkConversation, owner: true },
] as const)(
  "explains $source overflow in a $chatType chat (tool started: $toolStarted)",
  async (testCase) => {
    const { source, chatType, toolStarted, suffix } = testCase;
    state.isLikelyContextOverflowErrorMock.mockReturnValue(false);
    const error =
      source === "ACP"
        ? new AcpRuntimeError(
            "ACP_TURN_FAILED",
            "host stderr PRIVATE_DIAGNOSTIC 401 Invalid API key",
            { agentResponse: { message: "Internal error: prompt is too long", code: -32603 } },
          )
        : new FailoverError("provider rejected the request payload", {
            reason: "context_overflow",
            provider: "anthropic",
            model: "claude",
          });
    state.runEmbeddedAgentMock.mockImplementationOnce(async (params) => {
      if (toolStarted) {
        params.onExecutionPhase?.({ phase: "tool_execution_started", tool: "read" });
      }
      throw error;
    });
    const { replyOperation, failMock } = createMockReplyOperation();
    const followupRun = createFollowupRun();
    followupRun.providerFailureAudience = "owner" in testCase ? "owner" : "member";

    const result = await executeAgentTurn(
      createMinimalRunAgentTurnParams({
        followupRun,
        replyOperation,
        sessionCtx: {
          Provider: "matrix",
          Surface: "matrix",
          ChatType: chatType,
          MessageSid: "msg",
        },
      }),
    );

    assert(result.kind === "final");
    const detail =
      source === "ACP" && chatType === "direct" ? "\n\nError details: prompt is too long" : "";
    expect(result.payload).toMatchObject({
      isError: true,
      text: `⚠️ This chat has more information than the model can accept at once.${suffix}${detail}`,
    });
    expect(failMock).toHaveBeenCalledWith("run_failed", error);
  },
);

it("uses the built-in compaction failure hint when the fallback candidate throws", async () => {
  state.isCompactionFailureErrorMock.mockReturnValue(true);
  state.runWithModelFallbackMock.mockImplementationOnce(async (params: FallbackRunnerParams) => {
    await params.run("custom", "uncataloged-32k", initialFallbackAttemptOptions(params));
    throw new Error("expected fallback candidate to throw");
  });
  state.runEmbeddedAgentMock.mockRejectedValueOnce(
    new Error("Auto-compaction failed: nothing to compact"),
  );

  const followupRun = createFollowupRun();
  followupRun.run.provider = "openrouter";
  followupRun.run.model = "qwen3.6-plus";
  followupRun.run.config = {
    models: {
      providers: {
        openrouter: {
          baseUrl: "https://openrouter.test",
          models: [makeTestModel("qwen3.6-plus", 1_000_000)],
        },
      },
    },
  };

  const result = await executeAgentTurn(createMinimalRunAgentTurnParams({ followupRun }));

  assert(result.kind === "final");
  expect(result.payload.text).toContain("Switch to a model that can handle more chat history");
});
