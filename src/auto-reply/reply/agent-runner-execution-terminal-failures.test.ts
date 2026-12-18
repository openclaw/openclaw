import { assert, expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../test/helpers/promise.js";
import { OAuthRefreshFailureError } from "../../agents/auth-profiles/oauth-refresh-failure.js";
import { CliCredentialRemovedError } from "../../agents/cli-runner/auth-profile-preparation-error.js";
import { createCliTimeoutError } from "../../agents/cli-runner/no-output-timeout-policy.js";
import { buildPayloads } from "../../agents/embedded-agent-runner/run/payloads.test-helpers.js";
import { FailoverError } from "../../agents/failover-error.js";
import { MODEL_CHAT_REJECTED_CODE } from "../../agents/failover/error.js";
import { formatBillingErrorMessage } from "../../agents/failover/user-copy.js";
import {
  AgentHarnessModelRequestPolicyError,
  AgentHarnessPreflightError,
  AgentHarnessToolPolicyError,
  SessionControllerAdmissionRequiredError,
} from "../../agents/harness/errors.js";
import {
  INTERNAL_RUNTIME_CONTEXT_BEGIN,
  INTERNAL_RUNTIME_CONTEXT_END,
} from "../../agents/internal-runtime-context.js";
import {
  assertParticipationRuntime,
  assertParticipationWorkerExecution,
} from "../../agents/participation-ceiling.js";
import {
  createMissingReplyNotice,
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
import { loadSessionEntry, patchSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { projectChatDisplayMessages } from "../../gateway/chat-display-projection.core.js";
import { OperatorRefusalError } from "../../gateway/operator-refusal.js";
import { createAgentEventTestHarness } from "../../gateway/server-chat.agent-events.test-harness.js";
import { deriveGatewaySessionLifecycleProjectionPatch } from "../../gateway/session-lifecycle-projection.js";
import { reports, seed, target } from "../../gateway/session-lifecycle-run-failure.test-support.js";
import { persistGatewaySessionLifecycleEvent } from "../../gateway/session-lifecycle-state.js";
import { readSessionMessagesAsync } from "../../gateway/session-transcript-readers.js";
import { attachErrorDiagnostic } from "../../infra/error-diagnostics.js";
import { GatewayDrainingError } from "../../process/command-queue.js";
import {
  markGatewayRestartDraining,
  resetGatewayWorkAdmission,
} from "../../process/gateway-work-admission.js";
import { markReplyOperationUserReplyAccepted } from "../../sessions/reply-operation-accepted-reply.js";
import { createReplyOperation } from "../../sessions/session-controller.js";
import { readRunFailureNotice } from "../../shared/run-failure-notice.js";
import { SkillResourceDeliveryLimitError } from "../../skills/runtime/resource-delivery-error.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { WorkerNodeLostError } from "../../worker/worker-node-loss.js";
import { getReplyPayloadMetadata, setReplyPayloadMetadata } from "../reply-payload.js";
import { setupExecutionSuite } from "./agent-runner-execution-suite.test-support.js";
import {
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

it.each(
  [
    ...(["timeout", "billing"] as const).map((reason) => ({
      name: reason,
      failure: new FailoverError("PRIVATE_PROVIDER_FAILURE", {
        provider: "fixture",
        model: "fixture-model",
        reason,
      }),
      visible: reason !== "timeout",
    })),
    ...[
      { name: "unknown rate-limit wait", resetAfter: undefined, visible: false },
      { name: "brief rate-limit wait", resetAfter: 30_000, visible: false },
      { name: "one-minute rate-limit wait", resetAfter: 60_000, visible: false },
      { name: "long rate-limit wait", resetAfter: 120_000, visible: true },
    ].map(({ name, resetAfter, visible }) => ({
      name,
      bothPaths: true,
      failure: () =>
        new FailoverError("PRIVATE_RATE_LIMIT", {
          provider: "fixture",
          model: "fixture-model",
          reason: "rate_limit",
          status: 429,
          rateLimitResetAt: resetAfter === undefined ? undefined : Date.now() + resetAfter,
        }),
      visible,
    })),
    {
      name: "periodic account limit",
      bothPaths: true,
      decidedNotice: "Your account has reached its weekly limit. Choose another model.",
      failure: new FailoverError("You've hit your weekly limit · resets 6pm (UTC)", {
        provider: "fixture",
        reason: "rate_limit",
      }),
      visible: true,
    },
    {
      name: "long overload wait",
      bothPaths: true,
      failure: () =>
        new FailoverError("PRIVATE_BUSY", {
          provider: "fixture",
          reason: "overloaded",
          rateLimitResetAt: Date.now() + 120_000,
        }),
      visible: true,
    },
    {
      name: "rate-limited restricted model",
      failure: new FailoverError("PRIVATE_RESTRICTION", {
        provider: "fixture",
        reason: "rate_limit",
        status: 403,
        rawError: JSON.stringify({
          error: {
            type: "FreeTierError",
            message: "This free tier is limited to the provider app.",
          },
        }),
      }),
      visible: true,
    },
    {
      name: "retry-disabled rate limit",
      bothPaths: true,
      failure: new FailoverError("PRIVATE_RATE_LIMIT", {
        provider: "fixture",
        reason: "rate_limit",
        rateLimitRetriesExhausted: 0,
      }),
      visible: true,
    },
    {
      name: "overloaded provider",
      bothPaths: true,
      failure: new FailoverError("PRIVATE_BUSY", { provider: "fixture", reason: "overloaded" }),
      visible: false,
    },
    ...(["role-denies", "sandbox-required", "access-check-unavailable"] as const).map(
      (refusal) => ({
        name: refusal,
        failure:
          refusal === "role-denies"
            ? new Error("PRIVATE_ROLE_WRAPPER", { cause: new OperatorRefusalError(refusal) })
            : new OperatorRefusalError(refusal),
        visible: refusal !== "access-check-unavailable",
      }),
    ),
    ...(["runtime", "worker"] as const).map((mode) => ({
      name: "participation " + mode,
      expectedStep:
        mode === "runtime" ? /Choose an OpenClaw model/ : /Open a local OpenClaw session/,
      expectedRecovery: mode === "runtime" ? "choose_model" : undefined,
      failure: () => {
        const ceiling = {
          kind: "send" as const,
          profileId: "fixture-participant",
          sessionKey: target.sessionKey,
        };
        try {
          if (mode === "runtime") {
            assertParticipationRuntime(ceiling, "fixture-native");
          } else {
            assertParticipationWorkerExecution(ceiling);
          }
        } catch (error) {
          if (error instanceof Error) {
            return error;
          }
          throw error;
        }
        throw new Error("Participation guard did not reject the unsupported execution");
      },
      visible: true,
    })),
    {
      name: "skill resource size repair",
      failure: new SkillResourceDeliveryLimitError(),
      visible: true,
    },
    {
      name: "unclassified preflight",
      failure: new AgentHarnessPreflightError("PRIVATE_PREFLIGHT: Please try again."),
      visible: false,
    },
    ...([true, undefined] as const).map((summaryAsTitle) => ({
      name: "legacy public preflight title=" + Boolean(summaryAsTitle),
      failure: new AgentHarnessPreflightError("PRIVATE_SDK_DIAGNOSTIC", {
        userMessage: [
          INTERNAL_RUNTIME_CONTEXT_BEGIN,
          "PRIVATE_SDK_CONTEXT",
          INTERNAL_RUNTIME_CONTEXT_END,
          "Reconnect the original conversation before continuing.",
        ].join("\n"),
        summaryAsTitle,
      }),
      visible: true,
      expectedTitleOptIn: summaryAsTitle === true,
      expectedDiagnostic: "PRIVATE_SDK_DIAGNOSTIC",
    })),
    {
      name: "ordinary context repair after fallback",
      failure: attachErrorDiagnostic(
        new Error("PRIVATE_CONTEXT_DIAGNOSTIC"),
        "This model cannot use the configured context engine. Choose a model that supports it.",
        { userMessage: true },
      ),
      expectedStep: /configured context engine.*Choose a model/,
      visible: true,
    },
    {
      name: "SDK admission invariant",
      failure: new SessionControllerAdmissionRequiredError(),
      visible: false,
    },
    {
      name: "busy worktree",
      failure: new Error(
        "The worktree is in use; wait for its current run or publication to finish.",
      ),
      visible: false,
    },
    {
      name: "wrapped OAuth repair",
      failure: createTestFallbackSummaryError({
        message: "All models failed",
        cause: new OAuthRefreshFailureError({ provider: "openai", message: "invalid_grant" }),
        attempts: [{ provider: "openai", model: "fixture", error: "login failed", reason: "auth" }],
        soonestCooldownExpiry: null,
      }),
      visible: true,
    },
    {
      name: "mixed billing repair",
      failure: new FailoverError("All models failed", {
        reason: "format",
        attempts: [
          { provider: "fixture", model: "first", error: "billing failed", reason: "billing" },
          { provider: "fixture", model: "last", error: "format failed", reason: "format" },
        ],
      }),
      visible: true,
    },
    {
      name: "model access policy repair",
      failure: new AgentHarnessModelRequestPolicyError(),
      expectedStep: /administrator.*model access policy and request settings/i,
      visible: true,
    },
    {
      name: "certificate repair",
      failure: new FailoverError("PRIVATE_CERTIFICATE_FAILURE", {
        provider: "fixture",
        model: "fixture-model",
        reason: "tls_certificate",
      }),
      expectedInlineStep: /administrator.*certificate/i,
      visible: true,
    },
    {
      name: "tool policy repair",
      failure: new AgentHarnessToolPolicyError("PRIVATE_TOOL_POLICY", "PRIVATE_RUNTIME_LABEL"),
      visible: true,
    },
    {
      name: "removed account repair",
      failure: new Error("PRIVATE_WRAPPER", {
        cause: new CliCredentialRemovedError("PRIVATE_ACCOUNT_ID"),
      }),
      visible: true,
    },
  ].flatMap((testCase) =>
    ("bothPaths" in testCase ? [false, true] : [false]).map((returned) => ({
      failure: testCase.failure,
      visible: testCase.visible,
      decidedNotice: "decidedNotice" in testCase ? testCase.decidedNotice : undefined,
      expectedStep: "expectedStep" in testCase ? testCase.expectedStep : undefined,
      expectedRecovery: "expectedRecovery" in testCase ? testCase.expectedRecovery : undefined,
      expectedInlineStep:
        "expectedInlineStep" in testCase ? testCase.expectedInlineStep : undefined,
      expectedTitleOptIn:
        "expectedTitleOptIn" in testCase ? testCase.expectedTitleOptIn : undefined,
      expectedDiagnostic:
        "expectedDiagnostic" in testCase ? testCase.expectedDiagnostic : undefined,
      returned,
      name: (returned ? "returned " : "thrown ") + testCase.name,
    })),
  ),
)(
  "requires user action before surfacing a settled $name failure",
  async ({
    failure: input,
    visible,
    returned,
    decidedNotice,
    expectedStep,
    expectedRecovery,
    expectedInlineStep,
    expectedTitleOptIn,
    expectedDiagnostic,
  }) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const failure = typeof input === "function" ? input() : input;
      setRuntimeConfigSnapshot({});
      await seed("commentary");
      const followup = createFollowupRun(target);
      const partial = { text: "Work already completed." };
      const warning = setReplyPayloadMetadata(
        { text: "A tool could not read one file.", isError: true },
        { toolErrorWarning: { toolName: "read" } },
      );
      const rawError =
        failure instanceof FailoverError ? (failure.rawError ?? failure.message) : failure.message;
      if (returned) {
        assert(failure instanceof FailoverError);
        const payload = setReplyPayloadMetadata(
          { text: decidedNotice ?? "Provider failure", isError: true },
          {
            providerFailure: {
              reason: failure.reason,
              rawError,
              rateLimitResetAt: failure.rateLimitResetAt,
              rateLimitRetriesExhausted: failure.rateLimitRetriesExhausted,
            },
          },
        );
        state.runWithModelFallbackMock.mockResolvedValueOnce({
          result: {
            payloads: [partial, warning, payload],
            meta: {
              error: {
                kind: "incomplete_turn",
                message: rawError,
                fallbackSafe: false,
                ...(decidedNotice ? { notice: decidedNotice } : {}),
              },
              continuationPending: true,
              replayInvalid: true,
            },
          },
          provider: failure.provider ?? followup.run.provider,
          model: failure.model ?? followup.run.model,
          attempts: [],
        });
      } else {
        state.runEmbeddedAgentMock.mockRejectedValueOnce(failure);
      }
      const result = await runRawTurn({
        ...createRunAgentTurnParams(followup),
        sessionKey: target.sessionKey,
      });
      if (returned) {
        assert(result.outcome.kind === "settled");
        expect(result.outcome.status).toBe("failed");
        expect(result.outcome.result.meta).toMatchObject({
          error: { message: rawError, fallbackSafe: false },
          continuationPending: true,
          replayInvalid: true,
        });
        expect(result.outcome.result.payloads).toEqual(expect.arrayContaining([partial, warning]));
        const errorPayload = result.outcome.result.payloads?.find(
          (payload) => getReplyPayloadMetadata(payload)?.providerFailure,
        );
        const output = errorPayload?.text ?? result.outcome.terminalFailurePayload?.text;
        expect(Boolean(output)).toBe(visible);
        expect(output ?? "").not.toContain("PRIVATE_");
        if (decidedNotice) {
          expect(output).toBe(decidedNotice);
          expect(result.outcome.result.meta.error?.notice).toBe(decidedNotice);
        }
      } else {
        assert(result.outcome.kind === "rejected");
        expect(Boolean(result.outcome.payload.text)).toBe(visible);
        expect(result.outcome.payload.text).not.toContain("PRIVATE_");
        if (failure instanceof AgentHarnessModelRequestPolicyError) {
          expect(result.outcome.payload.text).toMatch(/administrator.*model access policy/i);
        }
        if (expectedInlineStep) {
          expect(result.outcome.payload.text).toMatch(/check.*certificate/i);
        }
      }
      const [terminal] = terminalEvents(result.runId);
      assert(terminal);
      expect(terminal.data).toMatchObject({ phase: "error", suppressErrorNotice: !visible });
      await patchSessionEntryCore(target, () => ({
        lifecycleRunId: result.runId,
        activeWriterRunId: result.runId,
      }));
      await persistGatewaySessionLifecycleEvent({ ...target, event: { ...terminal, ts: 2_000 } });
      expect(await reports()).toEqual([
        expect.objectContaining({
          display: visible,
          details: expect.objectContaining({ runId: result.runId, error: expect.any(String) }),
        }),
      ]);
      if (expectedDiagnostic) {
        expect(terminal.data.error).toContain(expectedDiagnostic);
        expect(terminal.data.errorNotice).toBe(
          "Reconnect the original conversation before continuing.",
        );
        expect((await reports())[0]).toMatchObject({
          details: { error: expect.stringContaining(expectedDiagnostic) },
        });
        expect(loadSessionEntry(target)?.lastRunError).toBe(terminal.data.errorNotice);
        const live = createAgentEventTestHarness({ lifecycleErrorRetryGraceMs: 0 });
        try {
          live.register(result.runId, target.sessionKey, result.runId);
          await live.emit(result.runId, "lifecycle", terminal.data);
          expect(live.chat().at(-1)?.[1]).toMatchObject({
            state: "error",
            errorMessage: terminal.data.errorNotice,
          });
          expect(live.agent().at(-1)?.[1]).toMatchObject({
            data: { error: terminal.data.errorNotice, summaryAsTitle: expectedTitleOptIn },
          });
          expect(JSON.stringify([live.chat(), live.agent()])).not.toContain("PRIVATE_");
        } finally {
          await live.handler.dispose();
        }
      }
      const history = projectChatDisplayMessages(
        await readSessionMessagesAsync(target, {
          mode: "full",
          reason: "settled failure recovery",
        }),
        { includeCommentaryFallbacks: true },
      );
      expect(history.some((message) => message.openclawRunError !== undefined)).toBe(visible);
      if (visible) {
        const notice = readRunFailureNotice(history.at(-1));
        assert(notice);
        expect(
          notice.presentation?.requiresUserAction === true ||
            notice.presentation?.recoveries?.some(
              (recovery) => recovery !== "retry" && recovery !== "refresh",
            ),
        ).toBe(true);
        if (
          failure instanceof FailoverError &&
          (failure.reason === "rate_limit" || failure.reason === "overloaded")
        ) {
          expect(notice.presentation?.recoveries).toContain("choose_model");
        }
        if (expectedTitleOptIn !== undefined) {
          expect(Boolean(notice.summaryAsTitle)).toBe(expectedTitleOptIn);
          expect(JSON.stringify(notice)).not.toContain("PRIVATE_SDK_CONTEXT");
          expect(
            expectedTitleOptIn ? notice.presentation?.title : notice.presentation?.description,
          ).toBe("Reconnect the original conversation before continuing.");
        }
        if (expectedInlineStep) {
          expect(notice.presentation?.title).toMatch(expectedInlineStep);
          expect(notice.presentation?.description).toBeUndefined();
          expect(notice.presentation?.requiresUserAction).toBe(true);
        }
        if (expectedStep) {
          expect(notice.presentation?.description).toMatch(expectedStep);
          if (expectedRecovery) {
            expect(notice.presentation?.recoveries).toContain(expectedRecovery);
          } else {
            expect(notice.presentation?.requiresUserAction).toBe(true);
          }
        }
        if (failure instanceof Error && failure.cause instanceof CliCredentialRemovedError) {
          expect(notice).toMatchObject({
            cause: { provider: followup.run.provider, model: followup.run.model },
            presentation: { recoveries: ["open_models"] },
          });
          expect(notice.cause).not.toHaveProperty("failoverReason");
        }
      }
      expect(JSON.stringify(history)).toContain("Running it now.");
    });
  },
);

it.each([
  {
    name: "unclassified harness failure",
    message: "internal harness detail",
    notice: "Fixture ACP could not complete this turn because permission was not granted.",
    payload: { text: "The run failed after some work.", isError: true },
  },
  {
    name: "missing reply",
    message: MISSING_REPLY_NOTICE_TEXT,
    notice: MISSING_REPLY_NOTICE_TEXT,
    payload: createMissingReplyNotice(),
  },
])(
  "retains a $name without exposing a non-actionable notice",
  async ({ message, notice, payload }) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      setRuntimeConfigSnapshot({});
      await seed();
      const toolWarning = setReplyPayloadMetadata(
        { text: "A tool could not read one file.", isError: true },
        { toolErrorWarning: { toolName: "read" } },
      );
      state.runWithModelFallbackMock.mockResolvedValueOnce({
        result: {
          payloads: [{ text: "Work already completed." }, toolWarning, payload],
          meta: {
            error: { kind: "incomplete_turn", message, notice },
            continuationPending: true,
          },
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
      assert(result.outcome.kind === "settled");
      expect(result.outcome.status).toBe("failed");
      expect(result.outcome.result.meta.error).toMatchObject({ message });
      expect(result.outcome.terminalFailurePayload?.text).toBe("");
      expect(result.outcome.result.payloads).toEqual([
        { text: "Work already completed." },
        toolWarning,
      ]);
      expect(result.outcome.result.meta.continuationPending).toBe(true);
      expect(await reports()).toEqual([
        expect.objectContaining({
          display: false,
          content: notice,
          details: expect.objectContaining({ runId: result.runId }),
        }),
      ]);
      expect(history.some((entry) => entry.openclawRunError !== undefined)).toBe(false);
    });
  },
);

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
  expect(text).toContain("Automatic retries are turned off");
  assert(result.kind === "success");
  expect(result.runResult.payloads?.[0]?.text).toMatch(/Choose another model.*allow retries/);
  expect(result.runResult.payloads?.[0]?.text).not.toContain("retry.provider.maxRetries");
  expect(result.runResult.meta.error?.message).toBe(rawError);
});

it("keeps a brief exhausted rate limit internal without restarting it", async () => {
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
  expect(payload.text).toBe("");
  expect(state.runWithModelFallbackMock).toHaveBeenCalledOnce();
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
        text: "",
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

it.for([false, true])(
  "preserves the prior terminal row when cancellation precedes execution (started=%s)",
  async (started, { signal }) => {
    const reachedBoundary = createDeferred();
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
      await withinTest(
        awaitGateBeforeSettlement(
          reachedBoundary.promise,
          pending,
          "Candidate never reached cancellation boundary",
        ),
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

  const result = await runRawTurn();

  assert(result.outcome.kind === "rejected");
  expect(result.outcome.payload).toMatchObject({
    isError: true,
    text: expect.stringMatching(/work limit.*Narrow the task or increase the turn limit/),
  });
  expect(result.outcome.payload.text).not.toMatch(/run-max-turns|session-1|Claude CLI/);
  expect(terminalEvents(result.runId)[0]?.data.error).toContain(recoveryText);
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

it("retains an unconfirmed bridge failure without a non-actionable reply", async () => {
  const diagnostic = "codex app-server turn idle timed out waiting for turn/completed";
  state.runWithModelFallbackMock.mockRejectedValueOnce(new Error(diagnostic));

  const result = await runRawTurn({});

  assert(result.outcome.kind === "rejected");
  expect(result.outcome.payload.text).toBe("");
  expect(terminalEvents(result.runId)).toMatchObject([
    { data: { phase: "error", error: diagnostic, suppressErrorNotice: true } },
  ]);
});

it.each(["off", "on", "full", "control-ui"] as const)(
  "keeps unclassified failure notices out of replies at every verbosity (%s)",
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
    expect(payload.text).toBe("");
  },
);
