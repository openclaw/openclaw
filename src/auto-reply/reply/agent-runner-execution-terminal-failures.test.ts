import { assert, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { createCliTimeoutError } from "../../agents/cli-runner/no-output-timeout-policy.js";
import { buildPayloads } from "../../agents/embedded-agent-runner/run/payloads.test-helpers.js";
import { resolveEmbeddedRunTerminal } from "../../agents/embedded-agent-runner/run/terminal-resolution.js";
import {
  expectComplete,
  makeTerminalInput,
  textAssistant,
} from "../../agents/embedded-agent-runner/run/terminal-resolution.test-support.js";
import { createTestCheckpoint } from "../../agents/entered-gate.test-support.js";
import { FailoverError } from "../../agents/failover-error.js";
import { renderStorageFailureSummary } from "../../agents/failover/assistant-request-failure-copy.js";
import { MODEL_CHAT_REJECTED_CODE } from "../../agents/failover/error.js";
import { formatBillingErrorMessage } from "../../agents/failover/user-copy.js";
import { AgentHarnessPreflightError } from "../../agents/harness/errors.js";
import {
  CUT_OFF_SUMMARY_NOTICE_TEXT,
  MISSING_REPLY_NOTICE_TEXT,
  MISSING_REPLY_SIDE_EFFECT_NOTICE_TEXT,
} from "../../agents/reply-completion.js";
import {
  createAgentRunDirectAbortError,
  createAgentRunRestartAbortError,
} from "../../agents/run-termination.js";
import { makeAssistantMessageFixture } from "../../agents/test-helpers/assistant-message-fixtures.js";
import { ChannelRunAuthorizationError } from "../../channels/message-access/run-authorization-error.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { patchSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { projectChatDisplayMessages } from "../../gateway/chat-display-projection.core.js";
import { deriveGatewaySessionLifecycleProjectionPatch } from "../../gateway/session-lifecycle-projection.js";
import { reports, seed, target } from "../../gateway/session-lifecycle-run-failure.test-support.js";
import { persistGatewaySessionLifecycleEvent } from "../../gateway/session-lifecycle-state.js";
import { readSessionMessagesAsync } from "../../gateway/session-transcript-readers.js";
import { WorkerRunnerUnavailableError } from "../../gateway/worker-environments/tunnel-contract.js";
import { onAgentEvent } from "../../infra/agent-events.js";
import { classifyGatewayStorageFailure } from "../../infra/sqlite-error-diagnostics.js";
import { GatewayDrainingError } from "../../process/command-queue.js";
import {
  markGatewayRestartDraining,
  resetGatewayWorkAdmission,
} from "../../process/gateway-work-admission.js";
import { markReplyOperationUserReplyAccepted } from "../../sessions/reply-operation-accepted-reply.js";
import { trackSteeredRecording } from "../../sessions/reply-operation-steered-input.js";
import { createReplyOperation } from "../../sessions/session-controller.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import {
  createSqliteTranscriptTarget,
  readTranscriptMessages,
} from "../../sessions/user-turn-transcript.test-support.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { WorkerNodeLostError } from "../../worker/worker-node-loss.js";
import { getReplyPayloadMetadata } from "../reply-payload.js";
import { setupExecutionSuite } from "./agent-runner-execution-suite.test-support.js";
import {
  GENERIC_RUN_FAILURE_TEXT,
  createRunAgentTurnParams,
  createFollowupRun,
  createMinimalRunAgentTurnParams,
  createTestFallbackSummaryError,
  type EmbeddedAgentParams,
} from "./agent-runner-execution.test-support.js";
import { buildKnownAgentRunFailureReplyPayload } from "./agent-runner-failure-reply.js";
import { resolveFollowupDeliveryDecision } from "./followup-delivery.js";
import { createTurn } from "./followup-delivery.test-helpers.js";
import { createReplyDispatcher } from "./reply-dispatcher.js";
import {
  REPLY_OPERATION_RUN_STATE,
  type ReplyOperationRunState,
} from "./reply-operation-run-state.js";
import { createMockReplyOperation } from "./test-helpers.js";

const { state, runTurn, runRawTurn, terminalEvents } = await setupExecutionSuite();

function runningOperation(name: string, sessionId = name, upstreamAbortSignal?: AbortSignal) {
  const operation = createReplyOperation({
    sessionKey: `agent:main:${name}`,
    sessionId,
    resetTriggered: false,
    upstreamAbortSignal,
  });
  operation.setPhase("running");
  return operation;
}

function exhausted(cause: Error, error: string) {
  return createTestFallbackSummaryError({
    message: "fallback exhausted",
    soonestCooldownExpiry: null,
    cause,
    attempts: [{ provider: "anthropic", model: "claude", error, reason: "unknown" }],
  });
}

async function finalPayload(params: Parameters<typeof runTurn>[0] = {}) {
  const result = await runTurn(params);
  assert(result.kind === "final");
  return result.payload;
}

it.each([
  { reason: "billing", message: "Insufficient credits", visible: /billing|credit|balance/i },
  { reason: "auth", message: "Invalid API key", visible: /sign in/i },
  {
    reason: "context_overflow",
    message: "Context window exceeded",
    visible: /more information than the model can accept at once/i,
  },
] as const)("delivers a steered internal run's rejected $reason failure", async (failure) => {
  const { replyOperation } = createMockReplyOperation();
  state.runEmbeddedAgentMock.mockImplementationOnce(async () => {
    markReplyOperationUserReplyAccepted(replyOperation, "result-required");
    throw new FailoverError(failure.message, { reason: failure.reason });
  });
  const followupRun = createFollowupRun({
    inputProvenance: { kind: "internal_system", sourceTool: "session_goal_continue" },
    terminalReplyExpectation: "optional",
    suppressNextUserMessagePersistence: true,
  });
  const execution = await runRawTurn(
    createMinimalRunAgentTurnParams({ followupRun, replyOperation }),
  );
  assert(execution.outcome.kind === "rejected");
  const decision = await resolveFollowupDeliveryDecision({
    turn: createTurn({ runId: execution.runId, queued: followupRun, operation: replyOperation }),
    execution,
  });
  expect(decision).toMatchObject({
    kind: "deliver",
    payloads: [{ text: expect.stringMatching(failure.visible), isError: true }],
  });
});

it.each([
  { message: MISSING_REPLY_NOTICE_TEXT, expected: MISSING_REPLY_NOTICE_TEXT },
  {
    message: MISSING_REPLY_SIDE_EFFECT_NOTICE_TEXT,
    expected: MISSING_REPLY_SIDE_EFFECT_NOTICE_TEXT,
  },
  { message: "private provider detail", expected: "Agent run failed" },
])(
  "egresses only host missing-reply copy from an incomplete turn",
  async ({ message, expected }) => {
    state.runWithModelFallbackMock.mockResolvedValueOnce({
      result: {
        payloads: [],
        meta: {
          error: { kind: "incomplete_turn", message, fallbackSafe: false },
          terminalReply: { disposition: "empty" },
          terminalReplyExpectation: "result-required",
        },
      },
      provider: "openai",
      model: "test-model",
      attempts: [],
    });

    const result = await runRawTurn(createRunAgentTurnParams(createFollowupRun()));

    expect(terminalEvents(result.runId)).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({ phase: "error", error: expected }),
      }),
    ]);
  },
);

it.each([
  ["internal_system", "session_state", false, "", true],
  ["internal_system", "session_state", true, GENERIC_RUN_FAILURE_TEXT, undefined],
  ["inter_session", "subagent_settle", false, "", undefined],
] as const)(
  "reports an optional %s %s failure (delivered: %s)",
  async (kind, sourceTool, delivered, text, suppressed) => {
    state.runEmbeddedAgentMock.mockRejectedValueOnce(new Error("Backend unavailable"));
    const { runId, outcome } = await runRawTurn({
      followupRun: createFollowupRun({
        inputProvenance: { kind, sourceTool },
        terminalReplyExpectation: "optional",
      }),
      resolveVisibleReplyDelivery: async () => delivered,
    });
    expect(outcome).toMatchObject({ kind: "rejected", payload: { text, isError: true } });
    const terminals = terminalEvents(runId);
    expect(terminals).toMatchObject([{ data: { phase: "error" } }]);
    expect(terminals[0]?.data.suppressErrorNotice).toBe(suppressed);
  },
);

it("keeps the unfinished-work warning when a tool-free summary follows a length stop", async () => {
  const notice = CUT_OFF_SUMMARY_NOTICE_TEXT;
  const summary = "The first file was saved.";
  state.runWithModelFallbackMock.mockResolvedValueOnce({
    result: {
      payloads: [{ text: summary }, { text: notice }],
      meta: {
        stopReason: "length",
        error: { kind: "incomplete_turn", message: notice, fallbackSafe: false },
        terminalReply: { disposition: "visible", text: summary },
      },
    },
    provider: "openai",
    model: "test-model",
    attempts: [],
  });

  const result = await runRawTurn(createRunAgentTurnParams(createFollowupRun()));
  expect(terminalEvents(result.runId)).toMatchObject([
    {
      data: {
        phase: "error",
        stopReason: "length",
        error: notice,
        errorNotice: notice,
        summaryAsTitle: true,
      },
    },
  ]);
});

it("records a started harness failure's own explanation in chat history", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({});
    await seed();
    const notice = "Fixture ACP could not complete this turn because permission was not granted.";
    state.runWithModelFallbackMock.mockResolvedValueOnce({
      result: {
        payloads: [
          {
            text: `${notice} Note: some tool actions may have already been executed.`,
            isError: true,
          },
        ],
        meta: { error: { kind: "incomplete_turn", message: "internal harness detail", notice } },
      },
      provider: "acp-fixture",
      model: "fixture-model",
      attempts: [],
    });
    const result = await runRawTurn({
      ...createRunAgentTurnParams(createFollowupRun(target)),
      sessionKey: target.sessionKey,
    });
    const [terminal] = terminalEvents(result.runId);
    assert(terminal);
    await patchSessionEntryCore(target, () => ({
      lifecycleRunId: result.runId,
      activeWriterRunId: result.runId,
    }));
    await persistGatewaySessionLifecycleEvent({ ...target, event: { ...terminal, ts: 2_000 } });
    const history = projectChatDisplayMessages(
      await readSessionMessagesAsync(target, { mode: "full", reason: "started harness failure" }),
    );
    expect(history.at(-1)).toMatchObject({
      openclawRunError: { runId: result.runId, summary: notice },
    });
    expect(history.at(-1)?.openclawRunError).not.toHaveProperty("summaryAsTitle");
  });
});

it("records a repeated text tool call warning as a title notice in chat history", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({});
    await seed();
    const notice =
      "⚠️ The model wrote a tool call as text instead of calling the tool. No tool ran for that call. Please try again or use a model with native tool calling.";
    state.runWithModelFallbackMock.mockResolvedValueOnce({
      result: {
        payloads: [{ text: notice, isError: true }],
        meta: { error: { kind: "incomplete_turn", message: notice, notice } },
      },
      provider: "ollama",
      model: "qwen2.5:3b",
      attempts: [],
    });
    const result = await runRawTurn({
      ...createRunAgentTurnParams(createFollowupRun(target)),
      sessionKey: target.sessionKey,
    });
    const [terminal] = terminalEvents(result.runId);
    assert(terminal);
    expect(terminal.data).toMatchObject({
      phase: "error",
      error: notice,
      errorNotice: notice,
      summaryAsTitle: true,
    });
    await patchSessionEntryCore(target, () => ({
      lifecycleRunId: result.runId,
      activeWriterRunId: result.runId,
    }));
    await persistGatewaySessionLifecycleEvent({ ...target, event: { ...terminal, ts: 2_000 } });
    const history = projectChatDisplayMessages(
      await readSessionMessagesAsync(target, { mode: "full", reason: "text tool call warning" }),
    );
    expect(history.at(-1)).toMatchObject({
      openclawRunError: {
        runId: result.runId,
        summary: notice,
        summaryAsTitle: true,
        presentation: { title: notice },
      },
    });
  });
});

it.each(["storage", "preflight"] as const)(
  "persists the real %s explanation in chat history when a text-tool-call corrective retry fails",
  async (kind) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      setRuntimeConfigSnapshot({});
      await seed();
      const printedCall = '```json\n{"name":"write","arguments":{"path":"proof.txt"}}\n```';
      const first = makeTerminalInput({
        assistant: textAssistant(printedCall, { stopReason: "stop" }),
        attemptOverrides: {
          assistantTexts: [printedCall],
          textToolCallAttempt: true,
          textToolCallName: "write",
        },
        payloadsWithToolMedia: [{ text: printedCall }],
        replyDeliveryState: "delivered",
        runParams: { messageChannel: "webchat" },
      });
      first.resolveDeliveredTextToolCallIntent = async () => "execute";
      await expect(resolveEmbeddedRunTerminal(first)).resolves.toEqual({ action: "retry" });

      const storageError = Object.assign(new Error("SQLITE_FULL: database or disk is full"), {
        code: "SQLITE_FULL",
      });
      const expectedSummary =
        kind === "storage"
          ? renderStorageFailureSummary(classifyGatewayStorageFailure(storageError))!
          : "Fixture ACP could not complete this turn because permission was not granted.";
      const retryError =
        kind === "storage"
          ? storageError
          : new AgentHarnessPreflightError("403 permission denied", {
              userMessage: expectedSummary,
            });
      const second = makeTerminalInput({
        assistant: undefined,
        attemptOverrides: {
          assistantTexts: [],
          textToolCallAttempt: false,
          terminal: { kind: "failed", error: retryError, source: "prompt" },
        },
        payloadsWithToolMedia: [],
        replyDeliveryState: "missing",
        runParams: { messageChannel: "webchat" },
        retryState: { ...first.retryState },
      });
      const resolved = await resolveEmbeddedRunTerminal(second);
      expectComplete(resolved);

      state.runWithModelFallbackMock.mockResolvedValueOnce({
        result: resolved.result,
        provider: "ollama",
        model: "qwen2.5:3b",
        attempts: [],
      });
      const result = await runRawTurn({
        ...createRunAgentTurnParams(createFollowupRun(target)),
        sessionKey: target.sessionKey,
      });
      const [terminal] = terminalEvents(result.runId);
      assert(terminal);
      expect(terminal.data).toMatchObject({
        phase: "error",
        error: expectedSummary,
      });
      expect(terminal.data).not.toHaveProperty("summaryAsTitle");

      await patchSessionEntryCore(target, () => ({
        lifecycleRunId: result.runId,
        activeWriterRunId: result.runId,
      }));
      await persistGatewaySessionLifecycleEvent({ ...target, event: { ...terminal, ts: 2_000 } });
      const history = projectChatDisplayMessages(
        await readSessionMessagesAsync(target, {
          mode: "full",
          reason: `corrective retry ${kind} failure`,
        }),
      );
      expect(history.at(-1)).toMatchObject({
        openclawRunError: { runId: result.runId, summary: expectedSummary },
      });
      expect(history.at(-1)?.openclawRunError).not.toHaveProperty("summaryAsTitle");
    });
  },
);

it.each([
  {
    name: "a message to an offline device",
    error: new WorkerRunnerUnavailableError(),
    saved: true,
  },
  {
    name: "a background event for an offline device",
    error: new WorkerRunnerUnavailableError(),
    inputProvenance: { kind: "internal_system" as const },
    saved: false,
  },
  { name: "another failure", error: new Error("provider failed"), saved: false },
])("saves only a person's device message before its failure ($name)", async (scenario) => {
  await withOpenClawTestState({ label: "offline-device" }, async ({ workspaceDir }) => {
    const recorder = createUserTurnTranscriptRecorder({
      target: createSqliteTranscriptTarget({ dir: workspaceDir }),
      message: { role: "user", content: "Add a second note", timestamp: 1 },
    });
    state.isInternalMessageChannelMock.mockReturnValue(true);
    state.runEmbeddedAgentMock.mockRejectedValueOnce(scenario.error);
    const savedAtFailure: boolean[] = [];
    const stopListening = onAgentEvent((event) => {
      if (event.stream === "lifecycle" && event.data.phase === "error") {
        savedAtFailure.push(recorder.hasPersisted());
      }
    });
    try {
      await runRawTurn({
        followupRun: createFollowupRun({ inputProvenance: scenario.inputProvenance }),
        opts: { userTurnTranscriptRecorder: recorder },
      });
      expect(savedAtFailure).toEqual([scenario.saved]);
    } finally {
      stopListening();
    }
  });
});

it("records a revoked queued request for the owner without channel delivery", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({});
    await seed();
    const secret = "synthetic-revoked-request-secret";
    const notice =
      "OpenClaw did not start this request. The sender no longer has access to this channel. Review the channel access settings, then ask the sender to send it again.";
    state.runWithModelFallbackMock.mockRejectedValueOnce(
      new ChannelRunAuthorizationError(
        new Error("private policy detail", { cause: new Error(secret) }),
      ),
    );
    const deliver = vi.fn(async () => {});
    const deliverPrepared = vi.fn(async () => {});
    const dispatcher = createReplyDispatcher({ deliver, deliverPrepared });
    const result = await runRawTurn({
      sessionKey: target.sessionKey,
      followupRun: createFollowupRun(target),
      sessionCtx: { Provider: "discord", ChatType: "channel", MessageSid: "queued-request" },
      opts: {
        onBlockReply: async (payload) => {
          dispatcher.sendBlockReply(payload);
        },
        onPreparedBlockReply: async (plan) => {
          dispatcher.sendPreparedReply("block", plan);
        },
        onToolResult: async (payload) => {
          dispatcher.sendToolResult(payload);
        },
      },
    });
    assert(result.outcome.kind === "rejected");
    const terminals = terminalEvents(result.runId);
    expect(terminals).toHaveLength(1);
    const terminal = { ...terminals[0]!, ts: 2_000 };
    expect(terminal.data).toMatchObject({ phase: "error", errorNotice: notice });
    dispatcher.sendFinalReply(result.outcome.payload);
    await dispatcher.waitForIdle();

    await patchSessionEntryCore(target, () => ({
      lifecycleRunId: result.runId,
      activeWriterRunId: result.runId,
    }));
    await persistGatewaySessionLifecycleEvent({ ...target, event: terminal });
    expect(await reports()).toHaveLength(1);
    await persistGatewaySessionLifecycleEvent({ ...target, event: terminal });
    expect(await reports()).toEqual([
      expect.objectContaining({
        customType: "run-failed-before-reply",
        display: true,
        content: notice,
        details: expect.objectContaining({ runId: result.runId }),
      }),
    ]);
    const history = projectChatDisplayMessages(
      await readSessionMessagesAsync(target, { mode: "full", reason: "revoked channel refusal" }),
    );
    expect(history.at(-1)).toMatchObject({
      openclawRunError: { runId: result.runId, summary: notice },
    });
    expect(terminal.data.errorNotice).not.toContain(secret);
    expect(JSON.stringify(history)).not.toContain(secret);
    expect(deliver).not.toHaveBeenCalled();
    expect(deliverPrepared).not.toHaveBeenCalled();
  });
});

it("preserves disabled retry exhaustion through returned provider payloads", async () => {
  const rawError = "429 rate limit exceeded. Please try again in 221ms.";
  const payloads = buildPayloads({
    provider: "external",
    lastAssistant: makeAssistantMessageFixture({
      provider: "external",
      model: "primary",
      errorMessage: rawError,
    }),
    rateLimitRetriesExhausted: 0,
  });
  expect(getReplyPayloadMetadata(payloads[0]!)?.providerFailure).toMatchObject({
    rawError,
    rateLimitRetriesExhausted: 0,
  });
  state.runWithModelFallbackMock.mockResolvedValueOnce({
    result: {
      payloads,
      meta: {
        replayInvalid: true,
        error: { kind: "incomplete_turn", message: rawError, fallbackSafe: false },
      },
    },
    provider: "external",
    model: "primary",
    attempts: [],
  });
  const result = await runTurn(createRunAgentTurnParams(createFollowupRun()));
  const text = JSON.stringify(result);
  expect(text).toContain("recovery is disabled");
  assert(result.kind === "success");
  expect(result.runResult.payloads?.[0]?.text).toMatch(
    /\n\nError details: rate limit exceeded\. Please try again in 221ms\.$/u,
  );
});

it("preserves retry exhaustion through external thrown failures", async () => {
  const rawError = "HTTP 429: An error occurred while processing your request. Try again in 221ms.";
  state.runWithModelFallbackMock.mockRejectedValueOnce(
    new FailoverError(rawError, {
      rawError,
      status: 429,
      reason: "rate_limit",
      rateLimitRetriesExhausted: 9,
    }),
  );
  const payload = await finalPayload({
    ...createRunAgentTurnParams(createFollowupRun()),
    sessionCtx: { Provider: "whatsapp", MessageSid: "message" },
  });
  expect(payload.text).toContain("9 automatic retries");
});

it.each([
  ["rate limit then billing", "rate_limit", "billing", undefined],
  ["billing then listed-model rejection", "billing", "format", MODEL_CHAT_REJECTED_CODE],
] as const)(
  "surfaces billing guidance for mixed-cause fallback exhaustion: %s",
  async (_label, firstReason, lastReason, code) => {
    state.runWithModelFallbackMock.mockRejectedValueOnce(
      new FailoverError(`All models failed (2): first (${firstReason}) | last (${lastReason})`, {
        reason: lastReason,
        code,
        attempts: [
          { provider: "anthropic", model: "claude", error: "first failure", reason: firstReason },
          { provider: "openai", model: "gpt-5.4", error: "last failure", reason: lastReason, code },
        ],
        soonestCooldownExpiry: Date.now() + 60_000,
      }),
    );

    const payload = await finalPayload(createRunAgentTurnParams(createFollowupRun()));

    expect(payload.text).toBe(formatBillingErrorMessage());
    expect(payload.text).not.toContain("All models failed");
    expect(payload.text).not.toContain("last failure");
    expect(payload.text).not.toContain("Rate-limited");
  },
);

it("keeps the provider reset hint when the chain summary exceeds the length guard", async () => {
  const hint = "You've hit your session limit \u00b7 resets 6:20pm (Europe/London)";
  const message =
    `All models failed (3): anthropic/claude-opus-5: ${hint} (unknown) | ` +
    `claude-cli/claude-sonnet-5: ${hint} (unknown) | ` +
    "openai/gpt-5.6-sol: Codex error: The usage limit has been reached (rate_limit)";
  expect(message.length).toBeGreaterThan(300);
  state.runWithModelFallbackMock.mockResolvedValueOnce({
    result: { payloads: [], meta: { error: new Error(message) } },
    provider: "anthropic",
    model: "claude-opus-5",
    attempts: [],
  });

  const result = await runTurn(createRunAgentTurnParams(createFollowupRun()));

  const rendered = JSON.stringify(result);
  expect(rendered).toContain("resets 6:20pm (Europe/London)");
  expect(rendered).not.toContain("API rate limit reached. Please try again later.");
});

it("ends quietly when fallback exhaustion wraps a drain error", async () => {
  const replyOperation = runningOperation("wrapped-drain-error");
  state.runWithModelFallbackMock.mockImplementationOnce(async () => {
    markGatewayRestartDraining();
    throw exhausted(new GatewayDrainingError(), "gateway draining");
  });

  try {
    const result = await runRawTurn({ replyOperation });
    expect(result.outcome).toEqual({ kind: "aborted", reason: "restart" });
    expect(replyOperation.result).toEqual({ kind: "aborted", code: "aborted_for_restart" });
  } finally {
    resetGatewayWorkAdmission();
    replyOperation.complete();
  }
});

it("preserves controller restart cancellation when fallback exhaustion wraps its abort", async () => {
  const replyOperation = runningOperation("wrapped-restart-abort");
  const failMock = vi.spyOn(replyOperation, "fail");
  state.runWithModelFallbackMock.mockImplementationOnce(async () => {
    const reason = createAgentRunRestartAbortError();
    expect(replyOperation.abortForRestart()).toBe(true);
    throw exhausted(reason, "agent run aborted for restart");
  });

  try {
    const result = await runRawTurn({ replyOperation });
    expect(result.outcome).toEqual({ kind: "aborted", reason: "restart" });
    expect(replyOperation.result).toEqual({ kind: "aborted", code: "aborted_for_restart" });
    expect(failMock).not.toHaveBeenCalled();
  } finally {
    replyOperation.complete();
  }
});

it("quietly cancels when restart admission refuses an active turn", async () => {
  const replyOperation = runningOperation("restart-refusal");
  state.runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
    await params.onAgentEvent?.({ stream: "lifecycle", data: { phase: "start" } });
    params.onExecutionPhase?.({
      phase: "model_call_started",
      provider: "openai",
      model: "fixture",
    });
    markGatewayRestartDraining();
    throw new GatewayDrainingError();
  });
  try {
    const result = await runRawTurn({ replyOperation });
    expect(result.outcome).toEqual({ kind: "aborted", reason: "restart" });
    expect(replyOperation.result).toEqual({ kind: "aborted", code: "aborted_for_restart" });
    const terminals = terminalEvents(result.runId);
    expect(terminals).toHaveLength(1);
    expect(terminals[0]?.data).toMatchObject({
      phase: "end",
      aborted: true,
      stopReason: "restart",
    });
    expect(
      deriveGatewaySessionLifecycleProjectionPatch({
        entry: { updatedAt: 1, startedAt: 1 },
        event: { ...terminals[0]!, ts: 2 },
      }),
    ).toMatchObject({
      status: "killed",
      abortedLastRun: true,
      suppressErrorNotice: true,
      lastRunError: undefined,
    });
  } finally {
    resetGatewayWorkAdmission();
    replyOperation.complete();
  }
});

it.each([
  { label: "reconnected first interruption", continuing: true },
  { label: "second interruption", continuing: false },
])("settles $label through the node-loss continuation owner", async ({ continuing }) => {
  const replyOperation = runningOperation("node-loss-terminal", "session");
  const loss = new WorkerNodeLostError();
  loss.canContinue = true;
  state.runEmbeddedAgentMock.mockRejectedValueOnce(loss);
  const continueStalledTurn = vi.fn(() => continuing);
  const runState: ReplyOperationRunState = {
    continueStalledTurn,
    ...(!continuing
      ? { replyCompletion: { expectation: "required" as const, outcome: "pending" as const } }
      : {}),
  };
  const onAgentRunTerminalOutcome = vi.fn();
  const params = createMinimalRunAgentTurnParams({ replyOperation });
  params.opts = { [REPLY_OPERATION_RUN_STATE]: runState, onAgentRunTerminalOutcome };
  try {
    const result = await runRawTurn(params);
    expect(result.outcome).toMatchObject({
      kind: "rejected",
      payload: {
        text: continuing ? "" : `${loss.message} This turn will not be continued automatically.`,
      },
    });
    expect(state.runEmbeddedAgentMock).toHaveBeenCalledOnce();
    if (continuing) {
      expect(runState.replyCompletion?.outcome).toBe("pending");
      expect(replyOperation.result).toBeNull();
      expect(onAgentRunTerminalOutcome).not.toHaveBeenCalled();
    } else {
      expect(replyOperation.result).toMatchObject({ kind: "failed", code: "run_failed" });
      expect(onAgentRunTerminalOutcome).toHaveBeenCalledExactlyOnceWith("failed");
    }
    expect(continueStalledTurn).toHaveBeenCalledExactlyOnceWith(expect.any(String), replyOperation);
    const terminals = terminalEvents(result.runId);
    expect(terminals).toHaveLength(1);
    expect(terminals[0]?.data).toMatchObject(
      continuing
        ? { phase: "end", yielded: true, terminalReply: { disposition: "empty" } }
        : { phase: "error" },
    );
  } finally {
    replyOperation.complete();
  }
});

it.each([
  { reason: "restart", code: "aborted_for_restart", phase: "end", stopReason: "restart" },
  { reason: "user", code: "aborted_for_restart", phase: "error", stopReason: "aborted" },
  {
    reason: "restart",
    code: "aborted_for_restart",
    phase: "end",
    stopReason: "restart",
    backendOwned: true,
    restartError: true,
  },
  {
    reason: "superseded",
    code: "aborted_for_supersession",
    phase: "error",
    stopReason: "superseded",
  },
] as const)(
  "records one $stopReason abort terminal event without returning a reply ($restartError)",
  async (testCase) => {
    const { reason, code, phase, stopReason } = testCase;
    const upstreamAbort = new AbortController();
    const replyOperation = runningOperation("abort-terminal", "session", upstreamAbort.signal);
    const failMock = vi.spyOn(replyOperation, "fail");
    state.runEmbeddedAgentMock.mockImplementationOnce(async () => {
      if (reason === "superseded") {
        replyOperation.supersede();
      } else if (reason === "user") {
        upstreamAbort.abort(
          Object.assign(createAgentRunRestartAbortError(), { abortCause: "reset" }),
        );
      } else if (!("backendOwned" in testCase)) {
        upstreamAbort.abort(createAgentRunRestartAbortError());
      }
      if ("restartError" in testCase) {
        throw createAgentRunRestartAbortError();
      }
      throw Object.assign(new Error("aborted"), { name: "AbortError" });
    });

    try {
      const result = await runRawTurn({
        replyOperation,
        opts: { abortSignal: upstreamAbort.signal },
      });

      expect(result.outcome).toEqual({ kind: "aborted", reason });
      expect(replyOperation.result).toEqual({ kind: "aborted", code });
      expect(failMock).not.toHaveBeenCalled();
      expect(state.runEmbeddedAgentMock).toHaveBeenCalledOnce();
      const terminals = terminalEvents(result.runId);
      expect(terminals).toHaveLength(1);
      expect(terminals[0]?.data).toMatchObject({ phase, aborted: true, stopReason });
    } finally {
      replyOperation.complete();
      failMock.mockRestore();
    }
  },
);

it.each([
  { reason: "user", steered: false, confirmed: false },
  { reason: "user", steered: false, confirmed: true },
  { reason: "user", steered: true, confirmed: false },
  { reason: "user", steered: true, confirmed: true },
  { reason: "restart", steered: false, confirmed: false },
  { reason: "restart", steered: true, confirmed: false },
  { reason: "restart", steered: false, confirmed: true },
])(
  "settles a stopped recording without losing the clip ($reason, steered: $steered, confirmed: $confirmed)",
  async ({ reason, steered, confirmed }) => {
    await withOpenClawTestState({ label: "recording-stop" }, async ({ workspaceDir }) => {
      const transcript = createSqliteTranscriptTarget({ dir: workspaceDir });
      const media = [{ url: "media://inbound/clip.wav", nativeAudio: true as const }];
      const recorder = createUserTurnTranscriptRecorder({
        target: transcript,
        message: {
          role: "user",
          content: "",
          timestamp: 1,
          idempotencyKey: "recording:stop",
          __openclaw: { media, chatSendRuntime: { recordingRevision: "selected" } },
        },
      });
      await recorder.persistApproved();
      const replyOperation = runningOperation("main", transcript.sessionId);
      state.runEmbeddedAgentMock.mockImplementationOnce(async () => {
        if (steered) {
          trackSteeredRecording(replyOperation, recorder);
        }
        if (confirmed) {
          recorder.markSentToProvider?.();
        }
        if (reason === "restart") {
          replyOperation.abortForRestart();
        } else {
          replyOperation.abortByUser();
        }
        return { payloads: [], meta: { aborted: true } };
      });
      try {
        const { outcome } = await runRawTurn({
          replyOperation,
          opts: steered ? {} : { userTurnTranscriptRecorder: recorder },
        });
        expect(outcome).toMatchObject({ kind: "aborted", reason });
        expect(replyOperation.result).toEqual({
          kind: "aborted",
          code: reason === "restart" ? "aborted_for_restart" : "aborted_by_user",
        });
        const messages = await readTranscriptMessages(transcript);
        expect(messages).toMatchObject([{ role: "user", __openclaw: { media } }]);
        expect(messages[0]?.excludeFromContext).toBe(confirmed ? undefined : true);
      } finally {
        replyOperation.complete();
      }
    });
  },
);

it.for([false, true])(
  "preserves the prior terminal row when cancellation precedes execution (started=%s)",
  async (started, { signal }) => {
    const reachedBoundary = createTestCheckpoint();
    const release = createDeferred();
    const upstreamAbort = new AbortController();
    const replyOperation = createReplyOperation({
      sessionKey: "agent:main:cancel-boundary",
      sessionId: "cancel-boundary",
      resetTriggered: false,
      upstreamAbortSignal: upstreamAbort.signal,
    });
    state.runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
      if (started) {
        await params.onAgentEvent?.({ stream: "lifecycle", data: { phase: "start" } });
        params.onExecutionPhase?.({
          phase: "model_call_started",
          provider: "openai",
          model: "gpt-5.4",
        });
      }
      reachedBoundary.resolve();
      await release.promise;
      upstreamAbort.signal.throwIfAborted();
      throw new Error("Cancellation must stop this candidate");
    });
    const pending = runRawTurn({ replyOperation, opts: { abortSignal: upstreamAbort.signal } });
    try {
      await reachedBoundary.waitBefore(
        pending,
        "Candidate never reached cancellation boundary",
        signal,
      );
      upstreamAbort.abort(createAgentRunDirectAbortError("rpc"));
      release.resolve();
      const result = await pending;
      expect(result.outcome).toMatchObject({ kind: "aborted", reason: "user" });
      const terminals = terminalEvents(result.runId).filter(
        (event) => event.data.phase === "error",
      );
      expect(terminals).toHaveLength(1);
      const terminal = terminals[0]!;
      const patch = deriveGatewaySessionLifecycleProjectionPatch({
        entry: {
          updatedAt: 2,
          startedAt: 1,
          endedAt: 2,
          lastRunId: "prior-completed-run",
          lastRunError: "prior timeout",
        },
        event: { ...terminal, ts: 3 },
      });
      if (started) {
        expect(terminal.data.executionStarted).not.toBe(false);
        expect(patch).toMatchObject({ status: "killed", abortedLastRun: true });
      } else {
        expect(patch).toEqual({});
        expect(terminal.data).toMatchObject({ executionStarted: false, providerStarted: false });
      }
    } finally {
      release.resolve();
      await pending.catch(() => undefined);
      replyOperation.complete();
    }
  },
);

it("surfaces CLI max-turn recovery context at normal verbosity", async () => {
  const recoveryText =
    "Claude CLI stopped after reaching the maximum number of turns (limit: 1). " +
    "OpenClaw run: run-max-turns. OpenClaw session: session-1. Claude session: claude-session-1. " +
    "Tool actions may already have run; verify their effects before retrying. " +
    "Retry with a higher --max-turns value or a narrower task.";
  const terminalStop = new FailoverError(recoveryText, {
    reason: "unknown",
    code: "cli_max_turns",
    provider: "claude-cli",
    model: "sonnet",
  });
  state.runEmbeddedAgentMock.mockRejectedValueOnce(
    new AggregateError(
      [terminalStop, new Error("fork successor persistence failed")],
      "CLI turn failed and its fork successor could not be persisted",
    ),
  );

  const payload = await finalPayload();

  expect(payload).toMatchObject({ isError: true, text: recoveryText });
  expect(payload.text).not.toBe(GENERIC_RUN_FAILURE_TEXT);
});

it("warns that interrupted CLI background work may have completed", () => {
  const payload = buildKnownAgentRunFailureReplyPayload({
    err: createCliTimeoutError(
      { provider: "claude-cli" },
      {
        mode: "overall",
        timeoutSeconds: 600,
        observedActivity: true,
        activeToolCount: 1,
        backgroundTaskCount: 1,
      },
      "cli_overall_timeout",
    ),
    sessionCtx: createMinimalRunAgentTurnParams().sessionCtx,
    resolvedVerboseLevel: "off",
  });

  expect(payload?.text).toContain("Some work may have completed");
  expect(payload?.text).toContain("Check its results before trying again");
  expect(payload?.text).toContain("task time limit in the OpenClaw app settings");
});

it("surfaces Codex app-server bridge failures instead of generic copy", async () => {
  state.runWithModelFallbackMock.mockRejectedValueOnce(
    new Error("codex app-server turn idle timed out waiting for turn/completed"),
  );

  const payload = await finalPayload({});

  expect(payload.text).not.toBe(GENERIC_RUN_FAILURE_TEXT);
  expect(payload.text).toContain("may still be running");
  expect(payload.text).toContain("hasn't confirmed whether the task finished");
});

it.each(["off", "on", "full", "control-ui"] as const)(
  "keeps unclassified failure detail separate and verbose-gated (%s)",
  async (surface) => {
    const controlUi = surface === "control-ui";
    state.isInternalMessageChannelMock.mockReturnValue(controlUi);
    state.runEmbeddedAgentMock.mockRejectedValueOnce(
      new Error("INVALID_ARGUMENT: synthetic model failure\n  with more detail"),
    );

    const channel = controlUi ? "webchat" : "matrix";
    const payload = await finalPayload({
      sessionCtx: { Provider: channel, Surface: channel, ChatType: "direct", MessageSid: "msg" },
      resolvedVerboseLevel: controlUi ? "full" : surface,
    });

    expect(payload.isError).toBe(true);
    expect(payload.text).toBe(
      controlUi
        ? "⚠️ OpenClaw couldn't finish this reply. Check the conversation before trying again. For details, open Settings → Logs in the OpenClaw app or run `openclaw logs --follow` in your terminal."
        : surface === "off"
          ? GENERIC_RUN_FAILURE_TEXT
          : "⚠️ OpenClaw couldn’t finish this reply. Check the conversation before trying again.\n\nError details: INVALID_ARGUMENT: synthetic model failure with more detail",
    );
  },
);
