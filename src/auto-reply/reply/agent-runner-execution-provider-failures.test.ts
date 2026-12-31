import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createSelectedAuthProfileUnavailableError } from "../../agents/auth-profiles/selection-error.js";
import { createCliTimeoutError } from "../../agents/cli-runner/no-output-timeout-policy.js";
import type { RunEmbeddedAgentInternalParams } from "../../agents/embedded-agent-runner/run/internal-params.js";
import { prepareAttempt } from "../../agents/embedded-agent-runner/run/terminal-preparation.test-support.js";
import { createTestCheckpoint } from "../../agents/entered-gate.test-support.js";
import { FailoverError } from "../../agents/failover-error.js";
import { AgentHarnessPreflightError } from "../../agents/harness/errors.js";
import { LiveSessionModelSwitchError } from "../../agents/live-model-switch-error.js";
import { ProviderAuthError } from "../../agents/model-auth.js";
import { MODEL_FALLBACK_SKIPPED_CODE } from "../../agents/model-fallback.types.js";
import * as profileSelection from "../../agents/model-profile-selection.js";
import { prepareThinkingProfileFixture } from "../../agents/model-profile-thinking.test-support.js";
import { resolveThinkingDefault } from "../../agents/model-thinking-default.js";
import { makeEmbeddedRunnerAttempt } from "../../agents/test-helpers/embedded-agent-runner-e2e-fixtures.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { projectChatDisplayMessages } from "../../gateway/chat-display-projection.core.js";
import { createAgentEventTestHarness } from "../../gateway/server-chat.agent-events.test-harness.js";
import { seed, runId, target } from "../../gateway/session-lifecycle-run-failure.test-support.js";
import { persistGatewaySessionLifecycleEvent } from "../../gateway/session-lifecycle-state.js";
import { readSessionMessagesAsync } from "../../gateway/session-transcript-readers.js";
import { WorkerTaskError } from "../../infra/worker-task-pool.js";
import {
  PREPARED_THINKING_POLICY,
  type PreparedThinkingPolicy,
} from "../../plugins/provider-thinking-catalog.js";
import { readProviderRunFailurePresentation } from "../../shared/provider-run-failure-presentation.js";
import { readRunFailureNotice } from "../../shared/run-failure-notice.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { getReplyPayloadMetadata, setReplyPayloadMetadata } from "../reply-payload.js";
import type { TemplateContext } from "../templating.js";
import { SILENT_REPLY_TOKEN } from "../tokens.js";
import type { ReplyPayload } from "../types.js";
import {
  PROVIDER_RATE_LIMIT_OR_QUOTA_ERROR_USER_MESSAGE,
  PROVIDER_INTERNAL_ERROR_USER_MESSAGE,
  setupAgentRunnerExecutionTestState,
  GENERIC_RUN_FAILURE_TEXT,
  getExecuteAgentTurnForTest,
  getRawExecuteAgentTurnForTest,
  initialFallbackAttemptOptions,
  runFallbackCandidate,
  createMockReplyOperation,
  createMinimalRunAgentTurnParams,
  createFollowupRun,
  NON_DIRECT_FAILURE_SURFACE_CASES,
  createNonDirectFailureSessionCtx,
  type EmbeddedAgentParams,
  type FallbackRunnerParams,
  createTestFallbackSummaryError,
} from "./agent-runner-execution.test-support.js";
import type { AgentTurnParams } from "./agent-runner-execution.types.js";
import { buildKnownAgentRunFailureReplyPayload } from "./agent-runner-failure-reply.js";
import type { InternalFollowupRun } from "./queue/types.js";

const state = await setupAgentRunnerExecutionTestState();

async function executeTestTurn(
  params?: Parameters<typeof createMinimalRunAgentTurnParams>[0],
  overrides?: Partial<AgentTurnParams>,
) {
  const executeAgentTurn = await getExecuteAgentTurnForTest();
  return executeAgentTurn({ ...createMinimalRunAgentTurnParams(params), ...overrides });
}

function finalPayload(result: Awaited<ReturnType<typeof executeTestTurn>>) {
  expect(result.kind).toBe("final");
  if (result.kind !== "final") {
    throw new Error(`Expected final result, got ${result.kind}`);
  }
  return result.payload;
}

async function rejectedPayload(error: Error, surfaceIndex?: number) {
  state.runEmbeddedAgentMock.mockRejectedValueOnce(error);
  return finalPayload(
    await executeTestTurn({
      sessionCtx:
        surfaceIndex === undefined
          ? createDirectFailureSessionCtx()
          : createNonDirectFailureSessionCtx(
              expectDefined(NON_DIRECT_FAILURE_SURFACE_CASES[surfaceIndex], "failure surface"),
            ),
    }),
  );
}

function startAbortedFailure(error: Error, opts: AgentTurnParams["opts"] = {}) {
  const runnerStarted = createTestCheckpoint();
  state.runEmbeddedAgentMock.mockImplementation(async () => {
    runnerStarted.resolve();
    throw error;
  });
  const controller = new AbortController();
  const { replyOperation } = createMockReplyOperation({ abortSignal: controller.signal });
  const onBlockReply = vi.fn();
  const pending = executeTestTurn({ replyOperation, opts: { ...opts, onBlockReply } });
  const started = runnerStarted.waitBefore(
    pending,
    "provider failure fixture did not reach the runner",
  );
  return { controller, onBlockReply, pending, started };
}

function createDirectFailureSessionCtx(provider: "discord" | "telegram" = "discord") {
  return {
    Provider: provider,
    Surface: provider,
    ChatType: "direct",
    MessageSid: "msg",
  } as unknown as TemplateContext;
}

function createOverloadSummaryError() {
  return createTestFallbackSummaryError({
    message: "All models failed (1): anthropic/claude-opus-4-1: overloaded",
    attempts: [
      {
        provider: "anthropic",
        model: "claude-opus-4-1",
        error: "overloaded",
        reason: "overloaded",
        status: 529,
      },
    ],
    soonestCooldownExpiry: null,
  });
}

const OPENAI_SERVICE_UNAVAILABLE_MESSAGE =
  "unexpected status 503 Service Unavailable: Service Unavailable, url: https://chatgpt.com/backend-api/codex/responses, cf-ray: qa-test-AMS, auth error: 503, auth error code: biscuit_baker_service_me_circuit_open";

function createOpenAiServiceUnavailableError() {
  return new FailoverError("LLM request timed out.", {
    reason: "timeout",
    provider: "openai",
    model: "gpt-5.6",
    status: 408,
    rawError: OPENAI_SERVICE_UNAVAILABLE_MESSAGE,
  });
}

describe("executeAgentTurn: provider failures", () => {
  it.each([false, true])(
    "retains missing usage from a discarded returned failure: %s",
    async (started) => {
      const followupRun = createFollowupRun();
      state.runEmbeddedAgentMock.mockResolvedValueOnce({
        payloads: [{ text: "Synthetic returned failure", isError: true }],
        meta: {
          durationMs: 1,
          providerStarted: started,
          error: {
            kind: "context_overflow",
            message: "prompt is too long: 250000 tokens > 200000 maximum",
          },
          agentMeta: {
            sessionId: followupRun.run.sessionId,
            provider: followupRun.run.provider,
            model: followupRun.run.model,
            agentHarnessId: "openclaw",
          },
        },
      });
      state.runEmbeddedAgentMock.mockResolvedValueOnce({
        payloads: [{ text: "Recovered reply" }],
        meta: {
          durationMs: 1,
          providerStarted: true,
          agentMeta: {
            sessionId: followupRun.run.sessionId,
            provider: followupRun.run.provider,
            model: followupRun.run.model,
            agentHarnessId: "openclaw",
            usage: { input: 10, output: 2 },
          },
        },
      });
      state.runWithModelFallbackMock.mockImplementationOnce(
        async (params: FallbackRunnerParams) => {
          const options = initialFallbackAttemptOptions(params);
          const failed = await params.run(followupRun.run.provider, followupRun.run.model, options);
          expect(failed).toMatchObject({
            result: { meta: { error: { kind: "context_overflow" } } },
          });
          return runFallbackCandidate(
            params,
            followupRun.run.provider,
            followupRun.run.model,
            options,
          );
        },
      );
      const execute = await getRawExecuteAgentTurnForTest();
      const result = await execute(createMinimalRunAgentTurnParams({ followupRun }));
      expect(result.outcome.kind).toBe("settled");
      expect(
        "goalUsageUnavailable" in result.outcome ? result.outcome.goalUsageUnavailable : undefined,
      ).toBe(started ? true : undefined);
    },
  );

  it.each(["context_overflow", "role_ordering"] as const)(
    "retains missing usage when returned %s becomes a rejected turn",
    async (kind) => {
      state.isContextOverflowErrorMock.mockReturnValue(kind === "context_overflow");
      state.runEmbeddedAgentMock.mockResolvedValueOnce({
        payloads: [{ text: "Synthetic returned failure", isError: true }],
        meta: {
          durationMs: 1,
          providerStarted: true,
          error: {
            kind,
            message:
              kind === "context_overflow"
                ? "prompt is too long: 250000 tokens > 200000 maximum"
                : "invalid message role order",
          },
        },
      });
      const execute = await getRawExecuteAgentTurnForTest();
      const result = await execute(createMinimalRunAgentTurnParams());
      expect(result.outcome.kind).toBe("rejected");
      expect(
        "goalUsageUnavailable" in result.outcome ? result.outcome.goalUsageUnavailable : undefined,
      ).toBe(true);
    },
  );

  it.each([
    { kind: "context_overflow", providerStarted: true },
    { kind: "role_ordering", providerStarted: true },
    { kind: "role_ordering", providerStarted: false },
  ] as const)(
    "preserves measured usage when returned $kind becomes a rejection (last attempt started=$providerStarted)",
    async ({ kind, providerStarted }) => {
      const followupRun = createFollowupRun();
      state.isContextOverflowErrorMock.mockReturnValue(kind === "context_overflow");
      state.runEmbeddedAgentMock.mockResolvedValueOnce({
        payloads: [{ text: "Synthetic measured failure", isError: true }],
        meta: {
          durationMs: 1,
          providerStarted,
          error: {
            kind,
            message:
              kind === "context_overflow"
                ? "prompt is too long: 250000 tokens > 200000 maximum"
                : "invalid message role order",
          },
          agentMeta: {
            sessionId: followupRun.run.sessionId,
            provider: followupRun.run.provider,
            model: followupRun.run.model,
            agentHarnessId: "openclaw",
            usage: { input: 10, output: 2 },
          },
        },
      });
      const execute = await getRawExecuteAgentTurnForTest();
      const result = await execute(createMinimalRunAgentTurnParams({ followupRun }));
      expect(result.outcome).toMatchObject({ kind: "rejected", goalTokens: 12 });
      expect(result.outcome).not.toHaveProperty("goalUsageUnavailable");
    },
  );

  it("does not treat a CLI launch-attempt marker as confirmed work", async () => {
    state.runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
      params.onExecutionPhase?.({ phase: "process_spawned" });
      throw new Error("Synthetic launch refused before process creation");
    });
    const execute = await getRawExecuteAgentTurnForTest();
    const result = await execute(createMinimalRunAgentTurnParams());
    expect(result.outcome.kind).toBe("rejected");
    expect(
      "goalUsageUnavailable" in result.outcome ? result.outcome.goalUsageUnavailable : undefined,
    ).toBeUndefined();
  });

  it.each([false, true])(
    "carries only started-work gaps across a successful retry: %s",
    async (started) => {
      const followupRun = createFollowupRun();
      state.runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
        if (started) {
          params.onExecutionPhase?.({ phase: "model_call_started" });
        }
        throw new Error("Synthetic failed attempt");
      });
      state.runEmbeddedAgentMock.mockResolvedValueOnce({
        payloads: [{ text: "Recovered reply" }],
        meta: {
          durationMs: 1,
          providerStarted: true,
          agentMeta: {
            sessionId: followupRun.run.sessionId,
            provider: followupRun.run.provider,
            model: followupRun.run.model,
            agentHarnessId: "openclaw",
            usage: { input: 10, output: 2 },
          },
        },
      });
      state.runWithModelFallbackMock.mockImplementationOnce(
        async (params: FallbackRunnerParams) => {
          const options = initialFallbackAttemptOptions(params);
          await expect(
            params.run(followupRun.run.provider, followupRun.run.model, options),
          ).rejects.toThrow("Synthetic failed attempt");
          return runFallbackCandidate(
            params,
            followupRun.run.provider,
            followupRun.run.model,
            options,
          );
        },
      );
      const execute = await getRawExecuteAgentTurnForTest();
      const result = await execute(createMinimalRunAgentTurnParams({ followupRun }));
      expect(result.outcome.kind).toBe("settled");
      expect(
        "goalUsageUnavailable" in result.outcome ? result.outcome.goalUsageUnavailable : undefined,
      ).toBe(started ? true : undefined);
    },
  );

  it.each([
    undefined,
    "before_agent_reply",
    "process_spawned",
    "model_call_started",
    "assistant_output_started",
  ] as const)(
    "retains metered failure evidence without treating preflight as work: %s",
    async (phase) => {
      state.runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
        if (phase) {
          params.onExecutionPhase?.({ phase });
        }
        throw new Error("Synthetic provider execution failure");
      });
      const execute = await getRawExecuteAgentTurnForTest();
      const result = await execute(createMinimalRunAgentTurnParams());
      expect(result.outcome.kind).toBe("rejected");
      expect(
        "goalUsageUnavailable" in result.outcome ? result.outcome.goalUsageUnavailable : undefined,
      ).toBe(
        phase && phase !== "before_agent_reply" && phase !== "process_spawned" ? true : undefined,
      );
    },
  );

  it.each([undefined, "auto"])(
    "rechecks configured profile selection for actual fallback candidates (%s)",
    async (agentProfile) => {
      const provider = "openai";
      const primary = "gpt-5.4";
      const fallback = "alternate";
      const original = profileSelection.prepareCandidateModelProfile({
        provider,
        modelId: primary,
        runtime: "openclaw",
      });
      const followupRun: InternalFollowupRun = createFollowupRun({
        provider,
        model: primary,
        agentId: "main",
        thinkingCatalog: [primary, fallback].map((id) => ({
          provider,
          id,
          input: ["text"],
          reasoning: true,
        })),
        config: {
          agents: {
            defaults: { modelProfile: "openclaw/base" },
            entries: { main: { modelProfile: agentProfile } },
          },
        },
      });
      followupRun.run.preparedModelProfile = original;
      const seen: RunEmbeddedAgentInternalParams[] = [];
      state.runEmbeddedAgentMock.mockImplementation(async (params) => {
        seen.push(params);
        if (params.model === primary) {
          throw new FailoverError("fixture overload", { reason: "overloaded" });
        }
        return { payloads: [{ text: "fallback answer" }], meta: {} };
      });
      state.runWithModelFallbackMock.mockImplementation(async (params: FallbackRunnerParams) => {
        const options = initialFallbackAttemptOptions(params);
        await expect(params.run(provider, primary, options)).rejects.toThrow("fixture overload");
        return {
          result: await params.run(provider, fallback, options),
          provider,
          model: fallback,
          attempts: [],
        };
      });
      await executeTestTurn({ followupRun });
      expect(seen.map(({ model }) => model)).toEqual([primary, fallback]);
      expect(
        seen.map(
          ({ preparedModelProfile }) => preparedModelProfile?.modelProfile.resolved.profileId,
        ),
      ).toEqual([
        agentProfile === "auto" ? "openclaw/openai-gpt-5" : "openclaw/base",
        "openclaw/base",
      ]);
      expect(original.modelProfile.resolved.profileId).toBe("openclaw/gpt-5");
    },
  );

  it.each([
    { source: "admission", explicit: undefined, expected: ["medium", "medium"] },
    { source: "admission", explicit: "high", expected: ["medium", "high"] },
    { source: "session", explicit: "high", expected: ["medium", "high"] },
    { source: "queue-reset", explicit: undefined, expected: ["medium", "medium"] },
    { source: "queue-reset", explicit: "low", expected: ["low", "low"] },
    { source: "live-switch", explicit: undefined, expected: ["high", "medium"] },
    { source: "live-switch", explicit: "high", expected: ["high", "high"] },
  ] as const)(
    "carries selected profiles and thinking intent through fallback ($source, $explicit)",
    async ({ source, explicit, expected }) => {
      const provider = "anthropic";
      const primary = "claude";
      const fallback = "claude-sonnet-4-6";
      const owner: PreparedThinkingPolicy = {
        resolve: (context) => ({
          levels: [{ id: "low" }, { id: "medium" }, { id: "high" }],
          defaultLevel: context.modelProfileDefaultThinkingLevel ?? "medium",
          requestedDefaultLevel: context.modelProfileDefaultThinkingLevel,
        }),
      };
      const thinkingCatalog = [primary, fallback].map((id) => ({
        provider,
        id,
        input: ["text"] as const,
        reasoning: true,
        thinkingLevelMap: id === primary && source !== "live-switch" ? { high: null } : undefined,
        [PREPARED_THINKING_POLICY]: owner,
      }));
      const profile = (modelId: string, level: "high" | "medium") =>
        prepareThinkingProfileFixture({ provider, modelId, wireModelId: modelId, level });
      const initial = profile(primary, "high");
      const profiles = new Map([
        [primary, initial],
        [fallback, profile(fallback, "medium")],
      ]);
      using _ = vi
        .spyOn(profileSelection, "prepareProvisionalModelProfile")
        .mockImplementation(({ modelId }) =>
          expectDefined(profiles.get(modelId), `prepared profile for ${modelId}`),
        );
      const requestedThinkLevel =
        source !== "queue-reset" && explicit === undefined
          ? resolveThinkingDefault({
              cfg: {},
              provider,
              model: primary,
              agentRuntime: "openclaw",
              catalog: thinkingCatalog,
              preparedModelProfile: initial,
            })
          : explicit;
      const followupRun: InternalFollowupRun = createFollowupRun({
        provider,
        model: primary,
        thinkingCatalog,
        ...(source === "session"
          ? {}
          : {
              thinkLevel: requestedThinkLevel,
              thinkingExplicit: explicit !== undefined,
              thinkLevelOverride: explicit ?? (source === "queue-reset" ? "default" : undefined),
            }),
      });
      followupRun.run.preparedModelProfile = initial;
      const seen: RunEmbeddedAgentInternalParams[] = [];
      state.runEmbeddedAgentMock.mockImplementation(async (params) => {
        seen.push(params);
        if (params.model === primary) {
          if (source === "live-switch") {
            throw new LiveSessionModelSwitchError({ provider, model: fallback });
          }
          throw new FailoverError("fixture overload", { reason: "overloaded" });
        }
        return { payloads: [{ text: "fallback answer" }], meta: {} };
      });
      state.runWithModelFallbackMock.mockImplementation(async (params: FallbackRunnerParams) => {
        if (source === "live-switch") {
          return runFallbackCandidate(params);
        }
        const options = initialFallbackAttemptOptions(params);
        await expect(params.run(provider, primary, options)).rejects.toThrow("fixture overload");
        return {
          result: await params.run(provider, fallback, options),
          provider,
          model: fallback,
          attempts: [],
        };
      });
      const session =
        source === "session"
          ? { sessionId: "session", updatedAt: 1, thinkingLevel: explicit }
          : undefined;
      await executeTestTurn({ followupRun }, { getActiveSessionEntry: () => session });
      expect(seen.map(({ thinkLevel }) => thinkLevel)).toEqual(expected);
      if (explicit !== undefined) {
        expect(seen.map((attempt) => attempt.requestedThinkLevel)).toEqual([explicit, explicit]);
      }
      expect(seen.map(({ thinkingExplicit }) => thinkingExplicit)).toEqual([
        explicit !== undefined,
        explicit !== undefined,
      ]);
      expect(seen.map(({ model }) => model)).toEqual([primary, fallback]);
      expect(seen.map(({ preparedModelProfile }) => preparedModelProfile)).toEqual([
        initial,
        profiles.get(fallback),
      ]);
      expect(followupRun.run.preparedModelProfile).toBe(initial);
    },
  );

  it.each([
    { explicit: undefined, expected: ["off", "medium"] },
    { explicit: "high", expected: ["off", "high"] },
  ] as const)(
    "uses the fallback default unless thinking was pinned on the non-reasoning candidate ($explicit)",
    async ({ explicit, expected }) => {
      const provider = "openai";
      const primary = "non-reasoner";
      const fallback = "reasoner";
      const followupRun = createFollowupRun({
        provider,
        model: primary,
        thinkLevel: explicit,
        thinkingExplicit: explicit !== undefined,
        thinkLevelOverride: explicit ?? "default",
        thinkingCatalog: [primary, fallback].map((id) => ({
          provider,
          id,
          input: ["text"] as const,
          reasoning: id === fallback,
        })),
      });
      const seen: RunEmbeddedAgentInternalParams[] = [];
      state.runEmbeddedAgentMock.mockImplementation(
        async (params: RunEmbeddedAgentInternalParams) => {
          seen.push(params);
          if (params.model === primary) {
            throw new FailoverError("fixture overload", { reason: "overloaded" });
          }
          return { payloads: [{ text: "fallback answer" }], meta: {} };
        },
      );
      state.runWithModelFallbackMock.mockImplementationOnce(
        async (params: FallbackRunnerParams) => {
          const options = initialFallbackAttemptOptions(params);
          await expect(params.run(provider, primary, options)).rejects.toThrow("fixture overload");
          return runFallbackCandidate(params, provider, fallback, options);
        },
      );

      await executeTestTurn({ followupRun });

      expect(seen.map(({ model }) => model)).toEqual([primary, fallback]);
      expect(seen.map(({ thinkLevel }) => thinkLevel)).toEqual(expected);
      expect(
        seen.map(
          ({ model, preparedModelProfile }) =>
            expectDefined(preparedModelProfile, `prepared profile for ${model}`).modelProfile
              .resolved.common?.behavior?.chat?.defaults?.reasoning?.level,
        ),
      ).toEqual([undefined, undefined]);
    },
  );

  it("preserves item-conflict recovery in the Control UI reply and saved notice", async () => {
    const expected =
      "⚠️ The AI service could not recover saved conversation state (item_conflict). Retry this turn. If it still fails, run /compact or choose another model, and share the Gateway logs with the operator.";
    state.isInternalMessageChannelMock.mockReturnValue(true);
    const payload = await rejectedPayload(
      new FailoverError(expected, {
        reason: "format",
        provider: "openai",
        code: "item_conflict",
        rawError: "An input item conflicts with an existing record.",
      }),
    );
    expect(payload).toMatchObject({ isError: true, text: expected });
    const agentEvents = await import("../../infra/agent-events.js");
    expect(vi.mocked(agentEvents.emitAgentEvent)).toHaveBeenCalledWith(
      expect.objectContaining({
        stream: "lifecycle",
        data: expect.objectContaining({ phase: "error", errorNotice: expected }),
      }),
    );
    expect(state.runEmbeddedAgentMock).toHaveBeenCalledOnce();
  });

  it("surfaces provider authentication failures in non-direct chats", async () => {
    const rawError =
      "unexpected status 401 Unauthorized: Missing bearer or basic authentication in header, url: https://api.openai.com/v1/responses";
    const payload = await rejectedPayload(
      new FailoverError("LLM request unauthorized.", {
        reason: "auth",
        provider: "openai",
        model: "gpt-5.5",
        status: 401,
        rawError,
      }),
      0,
    );
    expect(payload).toMatchObject({
      isError: true,
      text: "⚠️ Couldn't sign in to openai. Sign in again with /login openai or under Models in the OpenClaw app. For now, switch to a working model with /model.",
      failure: { provider: "openai", model: "gpt-5.5", failoverReason: "auth" },
    });
    // Chat channels also get tappable sign-in buttons, not just the command.
    const buttons = payload.presentation?.blocks.flatMap((block) =>
      block.type === "buttons" ? block.buttons : [],
    );
    expect(buttons?.length).toBeGreaterThan(0);
    expect(payload.text).not.toBe(SILENT_REPLY_TOKEN);
    expect(payload.text).not.toContain(rawError);
  });

  it.each(["channel", "control UI"] as const)(
    "keeps the missing saved login guidance and does not publish a provider rejection on %s",
    async (surface) => {
      const error = createSelectedAuthProfileUnavailableError({
        profileId: "fixture:missing",
        provider: "openai",
        modelId: "fixture-model",
      });
      const guidance =
        "This saved login isn't available. Choose another login under Models in the OpenClaw app or run `openclaw configure`.";
      const onTerminalEvent = vi.fn();
      state.isInternalMessageChannelMock.mockReturnValue(surface === "control UI");
      state.runEmbeddedAgentMock.mockRejectedValueOnce(error);
      const payload = finalPayload(
        await executeTestTurn({
          followupRun: createFollowupRun({
            internalEventExecution: { onStarted: vi.fn(), onTerminal: vi.fn(), onTerminalEvent },
          }),
          sessionCtx: createDirectFailureSessionCtx(),
        }),
      );
      expect(payload.text).toBe(guidance);
      expect(payload.failure).toBeUndefined();
      expect(onTerminalEvent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          data: expect.objectContaining({ phase: "error", errorNotice: guidance }),
        }),
      );
      expect(onTerminalEvent.mock.calls[0]?.[0].data.errorObservation).toBeUndefined();
    },
  );

  it.each([
    ["Connection error.", "EAI_AGAIN", true, "Couldn't connect to the AI service."],
    ["Connection error.", "ECONNRESET", true, "Couldn't connect to the AI service."],
    ["Request timed out.", undefined, true, "The request took too long."],
    ["408 Request Timeout", undefined, true, "The request took too long."],
    ["Connection error.", undefined, false, "The request took too long."],
  ] as const)(
    "preserves selected transport facts after fallback exhaustion: %s / %s / %s",
    async (diagnostic, code, providerDiagnostic, title) => {
      await withOpenClawTestState({ scenario: "minimal" }, async () => {
        setRuntimeConfigSnapshot({});
        await seed();
        const requested = { provider: "fixture", model: "requested" };
        const fallback = { provider: "other", model: "fallback" };
        const attempts = [
          {
            ...requested,
            reason: "timeout" as const,
            status: 408,
            error: diagnostic,
            code,
            ...(providerDiagnostic ? { errorIsProviderDiagnostic: true as const } : {}),
          },
          { ...fallback, reason: "timeout" as const, status: 408, error: "Request timed out." },
        ];
        for (const attempt of attempts) {
          state.runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
            await params.onAgentEvent?.({
              stream: "lifecycle",
              data: {
                phase: "finishing",
                error: attempt.error,
                errorObservation: { ...attempt, failoverReason: "timeout" },
              },
            });
            throw new FailoverError(attempt.error, { ...attempt, reason: "timeout" });
          });
        }
        state.runWithModelFallbackMock.mockImplementationOnce(
          async (params: FallbackRunnerParams) => {
            for (const { provider, model } of attempts) {
              await expect(
                params.run(provider, model, initialFallbackAttemptOptions(params)),
              ).rejects.toBeInstanceOf(FailoverError);
            }
            throw new FailoverError("All models failed", {
              ...fallback,
              reason: "timeout",
              status: 408,
              attempts,
              requested,
            });
          },
        );
        let persistence: Promise<void> | undefined;
        const h = createAgentEventTestHarness({
          lifecycleErrorRetryGraceMs: 0,
          persistGatewaySessionLifecycleEventForEvent: (params) =>
            persistGatewaySessionLifecycleEvent({ ...params, ...target }),
          trackTrackedRunTerminalPersistence: (params) => {
            persistence = params.persistence;
          },
        });
        onTestFinished(() => h.handler.dispose());
        h.register(runId, target.sessionKey, runId, { agentId: target.agentId });
        const terminalEvents: Array<Promise<void>> = [];
        state.isInternalMessageChannelMock.mockReturnValue(true);
        const result = await executeTestTurn(
          {
            opts: { runId },
            followupRun: createFollowupRun({
              ...requested,
              sessionId: target.sessionId,
              internalEventExecution: {
                onStarted: vi.fn(),
                onTerminal: vi.fn(),
                onTerminalEvent: (event) => {
                  terminalEvents.push(
                    Promise.resolve(
                      h.emit(event.runId, event.stream, event.data, { ...target, seq: 2 }),
                    ),
                  );
                },
              },
            }),
          },
          { sessionKey: target.sessionKey },
        );
        await Promise.all(terminalEvents);
        await expectDefined(persistence, "terminal history persistence");
        finalPayload(result);
        const frame = h.chat().at(-1)?.[1];
        expect(frame?.errorDetail).toMatchObject({ ...requested, failoverReason: "timeout" });
        expect(readProviderRunFailurePresentation(frame?.errorDetail)?.title).toBe(title);
        const history = projectChatDisplayMessages(
          await readSessionMessagesAsync(target, { mode: "recent", maxMessages: 10 }),
        );
        expect(
          readProviderRunFailurePresentation(readRunFailureNotice(history.at(-1))?.cause)?.title,
        ).toBe(title);
      });
    },
  );

  it.each([true, false])(
    "settles the unchanged requested route in chat and history, requested reset known: %s",
    async (requestedResetKnown) => {
      await withOpenClawTestState({ scenario: "minimal" }, async () => {
        setRuntimeConfigSnapshot({});
        await seed();
        const requested = { provider: "anthropic", model: "claude" };
        const fallback = { provider: "anthropic", model: "claude-opus-4-7" };
        const requestedReset = Date.now() + 120_000;
        const fallbackReset = requestedReset + 120_000;
        const attempts = [
          { ...requested, rateLimitResetAt: requestedReset + 60_000 },
          { ...requested, rateLimitResetAt: requestedResetKnown ? requestedReset : undefined },
          { ...fallback, rateLimitResetAt: fallbackReset },
        ].map(({ provider, model, rateLimitResetAt }) => ({
          provider,
          model,
          rateLimitResetAt,
          reason: "rate_limit" as const,
          status: 429,
          error: "Rate limit",
        }));
        for (const { reason, status, error, ...attempt } of attempts) {
          state.runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
            await params.onAgentEvent?.({
              stream: "lifecycle",
              data: {
                phase: "finishing",
                error,
                errorObservation: { ...attempt, failoverReason: reason, httpStatus: status },
              },
            });
            throw new FailoverError(error, { ...attempt, reason, status });
          });
        }
        state.runWithModelFallbackMock.mockImplementationOnce(
          async (params: FallbackRunnerParams) => {
            for (const { provider, model } of attempts) {
              await expect(
                params.run(provider, model, initialFallbackAttemptOptions(params)),
              ).rejects.toThrow("Rate limit");
            }
            throw new FailoverError("All models failed", {
              ...fallback,
              reason: "rate_limit",
              status: 429,
              rateLimitResetAt: fallbackReset,
              attempts,
              requested,
            });
          },
        );
        let persistence: Promise<void> | undefined;
        const h = createAgentEventTestHarness({
          lifecycleErrorRetryGraceMs: 0,
          persistGatewaySessionLifecycleEventForEvent: (params) =>
            persistGatewaySessionLifecycleEvent({ ...params, ...target }),
          trackTrackedRunTerminalPersistence: (params) => {
            persistence = params.persistence;
          },
        });
        onTestFinished(() => h.handler.dispose());
        h.register(runId, target.sessionKey, runId, { agentId: target.agentId });
        const terminalEvents: Array<Promise<void>> = [];
        state.isInternalMessageChannelMock.mockReturnValue(true);
        const result = await executeTestTurn(
          {
            opts: { runId },
            followupRun: createFollowupRun({
              ...requested,
              sessionId: target.sessionId,
              internalEventExecution: {
                onStarted: vi.fn(),
                onTerminal: vi.fn(),
                onTerminalEvent: (event) => {
                  terminalEvents.push(
                    Promise.resolve(
                      h.emit(event.runId, event.stream, event.data, { ...target, seq: 2 }),
                    ),
                  );
                },
              },
            }),
          },
          { sessionKey: target.sessionKey },
        );
        await Promise.all(terminalEvents);
        await expectDefined(persistence, "terminal history persistence");

        const failure = {
          ...requested,
          failoverReason: "rate_limit",
          ...(requestedResetKnown ? { rateLimitResetAt: requestedReset } : {}),
        };
        const payload = finalPayload(result);
        expect(payload.failure).toStrictEqual(failure);
        const frames = h.chat().map(([, frame]) => frame);
        expect(frames).toMatchObject([{ state: "error", errorDetail: failure }]);
        if (!requestedResetKnown) {
          expect(frames[0]?.errorDetail?.rateLimitResetAt).toBeUndefined();
        }
        const history = projectChatDisplayMessages(
          await readSessionMessagesAsync(target, { mode: "recent", maxMessages: 10 }),
        );
        expect(readRunFailureNotice(history.at(-1))?.cause).toStrictEqual(failure);
      });
    },
  );

  it.each(["latest requested attempt", "requested skip", "filtered before attempt"] as const)(
    "projects the recorded route, not the aggregate or last fallback: %s",
    async (scenario) => {
      const requested = { provider: "fixture", model: "requested" };
      const other = { provider: "other", model: "fallback" };
      const latestReset = Date.parse("2026-12-03T12:02:00Z");
      state.runWithModelFallbackMock.mockRejectedValueOnce(
        new FailoverError("All models failed", {
          ...other,
          requested,
          reason: "billing",
          rawError: "429 Too Many Requests; retry after 30 seconds",
          rateLimitResetAt: latestReset + 30_000,
          cause: Object.assign(new Error("Fallback quota"), {
            headers: new Headers({ "Retry-After": "45" }),
          }),
          attempts: [
            ...(scenario === "filtered before attempt"
              ? []
              : [
                  { ...requested, reason: "auth" as const, error: "401 invalid token" },
                  scenario === "requested skip"
                    ? {
                        ...requested,
                        reason: "rate_limit" as const,
                        code: MODEL_FALLBACK_SKIPPED_CODE,
                        error: "requested model is unavailable",
                      }
                    : {
                        ...requested,
                        reason: "rate_limit" as const,
                        error: "429 Too Many Requests",
                        rateLimitResetAt: latestReset,
                      },
                ]),
            { ...other, reason: "billing", error: "402 account balance exhausted" },
          ],
        }),
      );
      const payload = finalPayload(await executeTestTurn());
      expect(payload.failure).toStrictEqual({
        ...(scenario === "filtered before attempt" ? other : requested),
        failoverReason: scenario === "filtered before attempt" ? "billing" : "rate_limit",
        ...(scenario === "latest requested attempt" ? { rateLimitResetAt: latestReset } : {}),
      });
    },
  );

  it.each([
    {
      rawError: '401 {"error":{"code":"invalid_api_key","message":"Incorrect API key"}}',
      status: 401,
    },
    {
      rawError: '401 {"error":{"code":"api_key_expired","message":"This key expired"}}',
      status: 401,
      copy: "Your API key has expired",
    },
    {
      rawError: '403 {"error":{"type":"FreeTierError","message":"Free tier restriction"}}',
      status: 403,
      copy: "free tier only in the model provider’s own app",
    },
  ])(
    "keeps a specific provider access error out of generic sign-in: $rawError",
    async ({ rawError, status, copy }) => {
      const payload = await rejectedPayload(
        new FailoverError("Provider rejected the request", {
          reason: "auth",
          provider: "fixture",
          model: "requested",
          rawError,
          status,
        }),
      );
      expect(payload.failure).toBeUndefined();
      if (copy) {
        expect(payload.text).toContain(copy);
      }
    },
  );

  it.each(["replace inline error", "keep partial output", "successful fallback"] as const)(
    "preserves the producer's failure facts without promoting recovered attempts: %s",
    async (scenario) => {
      const failure = {
        provider: "fixture",
        model: "requested",
        failoverReason: "rate_limit",
        rateLimitResetAt: Date.parse("2026-12-03T12:02:00Z"),
      } as const;
      const inline = setReplyPayloadMetadata<ReplyPayload>(
        { isError: true, text: "Inline provider error", failure },
        {
          providerFailure: { reason: "rate_limit", rawError: "429", rateLimitRetriesExhausted: 2 },
        },
      );
      const answer = { text: "An answer is already available." };
      state.runWithModelFallbackMock.mockResolvedValueOnce({
        result: {
          payloads:
            scenario === "successful fallback"
              ? [answer]
              : scenario === "keep partial output"
                ? [answer, inline]
                : [inline],
          meta: { durationMs: 0 },
        },
        provider: "other",
        model: "fallback",
        attempts: [{ ...failure, reason: failure.failoverReason, error: "429" }],
      });
      const result = await executeTestTurn();
      expect(result.kind).toBe("success");
      if (result.kind !== "success") {
        throw new Error("Expected a returned fallback outcome");
      }
      if (scenario === "replace inline error") {
        expect(result.runResult.payloads).toHaveLength(1);
        const payload = result.runResult.payloads?.[0];
        expect(payload?.text).not.toBe(inline.text);
        expect(payload?.failure).toStrictEqual(failure);
      } else {
        expect(result.runResult.payloads).toEqual(
          scenario === "successful fallback" ? [answer] : [answer, inline],
        );
      }
    },
  );

  it("surfaces provider quota guidance for generic HTTP 429 failures before reply", async () => {
    const error = new Error(
      "Something went wrong while processing your request. Please try again.",
    );
    Object.assign(error, { status: 429 });
    const payload = await rejectedPayload(error);
    expect(payload.text).toBe(PROVIDER_RATE_LIMIT_OR_QUOTA_ERROR_USER_MESSAGE);
    expect(payload.text).not.toBe(GENERIC_RUN_FAILURE_TEXT);
  });

  it.each(["partial", "control UI"])(
    "settles preflight diagnostics without replay: %s",
    async (surface) => {
      vi.useFakeTimers();
      const error = new AgentHarnessPreflightError(
        `Handoff refused after 529 OVERLOADED; reconnect before continuing. diagnostic-canary ${"x".repeat(1500)}`,
        {
          cause: { status: 529, code: "OVERLOADED" },
        },
      );
      const { replyOperation, failMock } = createMockReplyOperation();
      const onBlockReply = vi.fn();
      let partialAccepted = false;
      state.isInternalMessageChannelMock.mockReturnValue(surface === "control UI");
      state.runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
        await params.onPartialReply?.({ text: "accepted partial" });
        throw error;
      });
      state.runWithModelFallbackMock
        .mockImplementationOnce(async (params: FallbackRunnerParams) => {
          if (surface === "partial") {
            return await params.run("anthropic", "claude", initialFallbackAttemptOptions(params));
          }
          throw error;
        })
        .mockResolvedValueOnce({
          result: { payloads: [{ text: "unexpected retry" }], meta: {} },
          provider: "fixture",
          model: "fixture",
          attempts: [],
        });
      const pending = executeTestTurn(
        {
          replyOperation,
          opts: {
            onBlockReply,
            onPartialReply: () => {
              partialAccepted = true;
              return true;
            },
          },
          sessionCtx:
            surface === "partial"
              ? createNonDirectFailureSessionCtx(NON_DIRECT_FAILURE_SURFACE_CASES[0])
              : createDirectFailureSessionCtx(),
        },
        { resolvedVerboseLevel: surface === "partial" ? "on" : "off" },
      );
      await vi.advanceTimersByTimeAsync(30_000);
      const result = await pending;
      expect(state.runWithModelFallbackMock).toHaveBeenCalledOnce();
      expect(failMock).toHaveBeenCalledWith("run_failed", error);
      const payload = finalPayload(result);
      expect(payload.isError).toBe(true);
      if (surface === "control UI") {
        expect(payload.text).toContain("Check the conversation before trying again");
        expect(payload.text).toContain("openclaw logs --follow");
        expect(payload.text).not.toContain("diagnostic-canary");
      } else {
        expect(payload.text).toContain(
          "⚠️ OpenClaw couldn’t finish this reply. Check the conversation before trying again.\n\nError details: ",
        );
        expect(payload.text).toContain("reconnect before continuing");
        expect(payload.text!.length).toBeLessThanOrEqual(1020);
      }
      expect(partialAccepted).toBe(surface === "partial");
      expect(onBlockReply).not.toHaveBeenCalled();
    },
  );
  it("reports the terminal provider failure to the dispatch owner", async () => {
    const onAgentRunTerminalOutcome = vi.fn();
    state.runEmbeddedAgentMock.mockRejectedValueOnce(new Error("provider returned HTTP 500"));

    const result = await executeTestTurn({ opts: { onAgentRunTerminalOutcome } });

    expect(result.kind).toBe("final");
    expect(onAgentRunTerminalOutcome).toHaveBeenCalledOnce();
    expect(onAgentRunTerminalOutcome).toHaveBeenCalledWith("failed");
  });

  it.each([NON_DIRECT_FAILURE_SURFACE_CASES[4]])(
    "surfaces live model switch failure after an accepted partial in $label chats",
    async (testCase) => {
      let partialDelivered = false;
      state.runEmbeddedAgentMock.mockImplementation(async (params: EmbeddedAgentParams) => {
        await params.onPartialReply?.({ text: "partial answer" });
        throw new LiveSessionModelSwitchError({ provider: "openai", model: "gpt-5.4" });
      });

      const result = await executeTestTurn(
        {
          sessionCtx: createNonDirectFailureSessionCtx(testCase),
          opts: {
            onPartialReply: () => {
              partialDelivered = true;
              return true;
            },
          },
        },
        { resolveVisibleReplyDelivery: async () => partialDelivered },
      );

      expect(result).toMatchObject({
        kind: "final",
        payload: {
          text: expect.stringContaining("Model switch could not be completed"),
          isError: true,
        },
      });
      expect(state.runEmbeddedAgentMock).toHaveBeenCalledTimes(3);
    },
  );

  it("keeps classified non-transient failures visible in non-direct chats", async () => {
    const payload = await rejectedPayload(
      new ProviderAuthError(
        "missing-provider-auth",
        "openai",
        'No API key found for provider "openai"',
      ),
      2,
    );
    expect(payload.text).not.toBe(SILENT_REPLY_TOKEN);
    expect(payload.text).toContain("openclaw doctor --fix");
  });

  it("keeps the completed-work warning for a provider HTTP 408 after tool execution", async () => {
    const followupRun = createFollowupRun({});
    followupRun.providerFailureAudience = "member";
    state.runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
      params.onExecutionPhase?.({ phase: "tool_execution_started", tool: "read" });
      throw new FailoverError("LLM request timed out.", { reason: "timeout", status: 408 });
    });
    const result = await executeTestTurn({
      sessionCtx: createNonDirectFailureSessionCtx(NON_DIRECT_FAILURE_SURFACE_CASES[0]),
      followupRun,
    });
    expect(finalPayload(result)).toMatchObject({
      isError: true,
      text: "⚠️ The request to this assistant’s AI service timed out. Check the conversation for completed work before trying again.",
    });
    expect(state.runEmbeddedAgentMock).toHaveBeenCalledOnce();
  });

  it("keeps the completed-work warning when a 503 wraps local worker overload", async () => {
    const err = new FailoverError("503 service unavailable", {
      reason: "overloaded",
      status: 503,
      cause: new WorkerTaskError("private-capacity-detail", "overloaded"),
    });
    const sessionCtx = createNonDirectFailureSessionCtx(NON_DIRECT_FAILURE_SURFACE_CASES[0]);
    const followupRun = createFollowupRun({
      senderIsOwner: false,
      ownerNumbers: ["discord:owner"],
    });
    followupRun.providerFailureAudience = "member";
    state.runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
      params.onExecutionPhase?.({ phase: "tool_execution_started", tool: "exec" });
      throw err;
    });
    const expected = {
      isError: true,
      text: "OpenClaw's local workers are at capacity. Check the conversation for completed work before trying again.",
    };
    const result = await executeTestTurn({ sessionCtx, followupRun });
    expect(finalPayload(result)).toMatchObject(expected);
    expect(state.runEmbeddedAgentMock).toHaveBeenCalledOnce();
    expect(
      buildKnownAgentRunFailureReplyPayload({
        err,
        sessionCtx,
        audience: followupRun.providerFailureAudience,
        resolvedVerboseLevel: "off",
      }),
    ).toMatchObject(expected);
  });

  it.each(["group"] as const)(
    "surfaces provider HTTP 503 failures in Discord %s chats without replaying after tool execution",
    async (chatType) => {
      state.runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
        params.onExecutionPhase?.({ phase: "tool_execution_started", tool: "exec" });
        throw createOpenAiServiceUnavailableError();
      });

      const result = await executeTestTurn({
        sessionCtx: {
          Provider: "discord",
          Surface: "discord",
          ChatType: chatType,
          GroupSubject: "agent group",
          GroupChannel: "#general",
          MessageSid: "msg",
        } as unknown as TemplateContext,
      });

      expect(state.runEmbeddedAgentMock).toHaveBeenCalledTimes(1);
      const payload = finalPayload(result);
      expect(payload).toMatchObject({ isError: true, text: PROVIDER_INTERNAL_ERROR_USER_MESSAGE });
      expect(payload.text).not.toBe(SILENT_REPLY_TOKEN);
      expect(payload.text).not.toContain(OPENAI_SERVICE_UNAVAILABLE_MESSAGE);
      expect(getReplyPayloadMetadata(payload)).toMatchObject({
        deliverDespiteSourceReplySuppression: true,
      });
    },
  );

  it("surfaces typed periodic rate-limit details in non-direct chats", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-26T00:00:00Z"));
    const periodicLimitMessage = "You've hit your weekly limit · resets 6pm (UTC)";
    state.runEmbeddedAgentMock.mockRejectedValueOnce(
      new FailoverError(periodicLimitMessage, {
        reason: "rate_limit",
        provider: "anthropic",
        model: "claude-opus-4-1",
        rawError: periodicLimitMessage,
      }),
    );
    const payload = finalPayload(
      await executeTestTurn({
        sessionCtx: createNonDirectFailureSessionCtx(
          expectDefined(NON_DIRECT_FAILURE_SURFACE_CASES[4], "failure surface"),
        ),
        followupRun: createFollowupRun({
          config: {
            ui: { prefs: { locale: "en" } },
            agents: { defaults: { userTimezone: "UTC" } },
          },
        }),
      }),
    );
    expect(payload.isError).toBe(true);
    expect(payload.text).not.toBe(SILENT_REPLY_TOKEN);
    expect(payload.text).toContain("retry in 18 hours");
    expect(payload.text).toContain("Nov 26, 2026");
    expect(payload.text).toContain("6:00 PM UTC");
    expect(payload.text).not.toContain("few minutes");
  });

  it("keeps the configured locale and time zone after rate-limited fallbacks without a hook", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-26T00:00:00Z"));
    const rateLimitResetAt = Date.parse("2026-11-26T02:00:00Z");
    state.runWithModelFallbackMock.mockRejectedValueOnce(
      new FailoverError("All models failed (2): rate limited", {
        reason: "rate_limit",
        status: 429,
        rawError: "Something went wrong while processing your request.",
        rateLimitResetAt,
        attempts: ["first", "second"].map((model) => ({
          provider: "fixture",
          model,
          error: "rate limited",
          reason: "rate_limit",
          status: 429,
          rateLimitResetAt,
        })),
      }),
    );
    const payload = finalPayload(
      await executeTestTurn({
        sessionCtx: createDirectFailureSessionCtx(),
        followupRun: createFollowupRun({
          config: {
            ui: { prefs: { locale: "fr" } },
            agents: { defaults: { userTimezone: "Asia/Tokyo" } },
          },
        }),
      }),
    );
    expect(payload.text).toContain("dans 2 heures (");
    expect(payload.text).toContain("26 nov. 2026");
    expect(payload.text).toContain("11:00 UTC+9)");
    expect(payload.text).toContain("fixture (first)");
    const agentEvents = await import("../../infra/agent-events.js");
    expect(vi.mocked(agentEvents.emitAgentEvent)).toHaveBeenCalledWith(
      expect.objectContaining({
        stream: "lifecycle",
        data: expect.objectContaining({
          phase: "error",
          errorNotice: payload.text,
        }),
      }),
    );
    expect(payload.presentation).toBeUndefined();
  });

  it("gives the provider's stated wait when every model is overloaded", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-26T00:00:00Z"));
    const rateLimitResetAt = Date.parse("2026-11-26T00:02:00Z");
    state.runWithModelFallbackMock.mockRejectedValueOnce(
      new FailoverError("All models failed (1): fixture/primary: overloaded", {
        reason: "overloaded",
        status: 503,
        rawError: "server_is_overloaded",
        rateLimitResetAt,
        requested: { provider: "fixture", model: "primary" },
        attempts: [
          {
            provider: "fixture",
            model: "primary",
            error: "server_is_overloaded",
            reason: "overloaded",
            status: 503,
            rateLimitResetAt,
          },
        ],
      }),
    );
    const payload = finalPayload(
      await executeTestTurn({ sessionCtx: createDirectFailureSessionCtx() }),
    );
    expect(payload.text).toMatch(
      /fixture \(primary\) is overloaded\. The provider says to retry in 2 minutes/,
    );
    expect(payload.text).not.toContain("in a moment");
  });

  it("scopes fallback exhaustion copy to the attempted models", () => {
    const payload = buildKnownAgentRunFailureReplyPayload({
      err: createTestFallbackSummaryError({
        message: "fallback exhausted",
        attempts: [
          {
            provider: "anthropic",
            model: "claude-opus-4-1",
            error: "rate limited",
            reason: "rate_limit",
          },
          {
            provider: "openai",
            model: "gpt-5.5",
            error: "overloaded",
            reason: "overloaded",
          },
        ],
        soonestCooldownExpiry: null,
      }),
      sessionCtx: createMinimalRunAgentTurnParams().sessionCtx,
      resolvedVerboseLevel: "off",
    });

    expect(payload?.text).toBe("⚠️ The AI services are busy. Please try again in a few minutes.");
  });

  it("does not send an overload status notice from the outer reply layer", async () => {
    vi.useFakeTimers();
    state.runWithModelFallbackMock.mockRejectedValueOnce(createOverloadSummaryError());
    const onBlockReply = vi.fn();

    const result = await executeTestTurn({ opts: { onBlockReply } });

    expect(state.runWithModelFallbackMock).toHaveBeenCalledTimes(1);
    expect(result.kind).toBe("final");
    expect(onBlockReply).not.toHaveBeenCalled();
  });

  it.each(["tool_execution_started"] as const)(
    "does not replay an overloaded turn after %s",
    async (phase) => {
      state.runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
        params.onExecutionPhase?.({ phase });
        throw new Error("model is overloaded");
      });

      const result = await executeTestTurn();

      expect(state.runEmbeddedAgentMock).toHaveBeenCalledTimes(1);
      expect(finalPayload(result).text).toContain("overloaded");
    },
  );

  it.each(["assistant_output_started"] as const)(
    "keeps CLI timeout guidance without replay after %s with a pending command",
    async (phase) => {
      const outcome = await import("./agent-runner-execution-outcome.js");
      using _ = vi.spyOn(outcome, "suppressPendingExecFailureNotice").mockReturnValue(true);
      state.runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
        params.onExecutionPhase?.({ phase });
        throw createCliTimeoutError(
          { provider: "claude-cli" },
          {
            mode: "overall",
            timeoutSeconds: 600,
            observedActivity: true,
            activeToolCount: 0,
            backgroundTaskCount: 1,
          },
          "cli_overall_timeout",
        );
      });

      const result = await executeTestTurn();

      expect(state.runEmbeddedAgentMock).toHaveBeenCalledTimes(1);
      const payload = finalPayload(result);
      expect(payload.text).toContain("task took too long");
      expect(payload.text).toContain("Check its results before trying again");
      expect(payload.text).toContain("task time limit");
    },
  );

  it("keeps overload failure handling terminal when the turn is aborted", async () => {
    vi.useFakeTimers();
    const failureReported = createTestCheckpoint();
    const onAgentRunTerminalOutcome = vi.fn(() => failureReported.resolve());
    const { controller, onBlockReply, pending, started } = startAbortedFailure(
      new Error("model is overloaded"),
      { onAgentRunTerminalOutcome },
    );
    await started;
    await failureReported.waitBefore(
      pending,
      "provider failure fixture did not report its terminal outcome",
    );
    controller.abort();
    await expect(pending).resolves.toMatchObject({
      kind: "final",
    });
    expect(state.runEmbeddedAgentMock).toHaveBeenCalledTimes(1);
    expect(onAgentRunTerminalOutcome).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(onBlockReply).not.toHaveBeenCalled();
    const agentEvents = await import("../../infra/agent-events.js");
    expect(vi.mocked(agentEvents.emitAgentEvent)).toHaveBeenCalledWith(
      expect.objectContaining({
        stream: "lifecycle",
        data: expect.objectContaining({ phase: "error", executionSettled: true }),
      }),
    );
  });

  it("keeps transient HTTP failure handling terminal when the turn is aborted", async () => {
    vi.useFakeTimers();
    const { controller, onBlockReply, pending, started } = startAbortedFailure(
      new FailoverError("provider request timed out", {
        reason: "timeout",
        provider: "anthropic",
        model: "claude-opus-4-1",
      }),
    );
    await started;
    controller.abort();
    await expect(pending).resolves.toMatchObject({
      kind: "final",
    });
    expect(state.runEmbeddedAgentMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(state.runEmbeddedAgentMock).toHaveBeenCalledTimes(1);
    expect(onBlockReply).not.toHaveBeenCalled();
  });

  it("redacts classified raw Codex API payloads in verbose external errors", async () => {
    const raw =
      'Codex error: {"type":"error","error":{"type":"server_error","message":"Something exploded"},"sequence_number":2}';
    state.runEmbeddedAgentMock.mockRejectedValueOnce(new Error(raw));
    const payload = finalPayload(
      await executeTestTurn(undefined, {
        commandBody: "hello",
        resolvedVerboseLevel: "on",
      }),
    );

    expect(payload.text).toBe("⚠️ The AI service is having trouble. Please try again in a moment.");
    expect(payload.text).not.toContain("Something exploded");
  });

  const groupDetailConfig = { messages: { groupChat: { providerErrorDetails: true } } };
  const groupTurn = async (error: unknown, enabled: boolean) => {
    const followupRun = createFollowupRun(enabled ? { config: groupDetailConfig } : {});
    followupRun.providerFailureAudience = "member";
    state.runEmbeddedAgentMock.mockRejectedValueOnce(error);
    return finalPayload(
      await executeTestTurn({
        sessionCtx: createNonDirectFailureSessionCtx(NON_DIRECT_FAILURE_SURFACE_CASES[0]),
        followupRun,
      }),
    ).text;
  };
  const directTurn = async (error: unknown) => {
    state.runEmbeddedAgentMock.mockRejectedValueOnce(error);
    return finalPayload(await executeTestTurn()).text;
  };

  it("tells direct chats the provider's reason and keeps groups generic by default", async () => {
    const error = () =>
      new FailoverError("LLM request failed.", {
        reason: "server_error",
        provider: "openai",
        status: 502,
        rawError:
          '502 {"error":{"message":"Upstream provider openai returned 429: Rate limit reached","type":"upstream_error"}}',
      });
    const detail = "\n\nError details: Upstream provider openai returned 429: Rate limit reached";
    expect(await directTurn(error())).toBe(
      `⚠️ The AI service is having trouble. Please try again in a moment.${detail}`,
    );
    const generic =
      "⚠️ This assistant’s AI service couldn’t complete the request. Try again later.";
    expect(await groupTurn(error(), false)).toBe(generic);
    expect(await groupTurn(error(), true)).toBe(`${generic}${detail}`);
  });

  it("uses the audience toggles for returned and thrown failures, with the new group key winning", async () => {
    const rawError = '502 {"error":{"message":"Upstream refused this request"}}';
    for (const returned of [false, true]) {
      for (const shared of [false, true]) {
        const config = {
          messages: {
            providerErrorDetails: { direct: false, group: false },
            groupChat: { providerErrorDetails: true },
          },
        };
        const followupRun = createFollowupRun({ config });
        followupRun.providerFailureAudience = "member";
        if (returned) {
          state.runEmbeddedAgentMock.mockResolvedValueOnce({
            payloads: [
              { text: "Failed.\n\nError details: Upstream refused this request", isError: true },
            ],
            meta: { durationMs: 1, error: { kind: "server_error", message: rawError } },
          });
        } else {
          state.runEmbeddedAgentMock.mockRejectedValueOnce(
            new FailoverError("LLM request failed.", { reason: "server_error", rawError }),
          );
        }
        const result = await executeTestTurn({
          followupRun,
          ...(shared
            ? { sessionCtx: createNonDirectFailureSessionCtx(NON_DIRECT_FAILURE_SURFACE_CASES[0]) }
            : {}),
        });
        const payload =
          result.kind === "success"
            ? expectDefined(result.runResult.payloads?.[0], "returned failure")
            : finalPayload(result);
        expect(payload.text).not.toContain("Error details:");
        expect(payload.text).not.toContain("Upstream refused");
      }
    }
  });

  it.each([
    {
      detail:
        "Execution time limit reached; elapsed: 1200.004s; limit: 1200s; pending stage: saving conversation progress.",
      code: undefined,
    },
    {
      detail: "Model response headers timed out after 2000ms (retry.provider.timeoutMs).",
      code: "openclaw.provider_headers_timeout",
    },
  ])(
    "filters appended timeout details for direct and group delivery: $detail",
    async ({ detail, code }) => {
      for (const shared of [false, true]) {
        for (const enabled of [false, true]) {
          const text = "The request timed out.\n\nError details: " + detail;
          const payload: ReplyPayload = { text, isError: true };
          setReplyPayloadMetadata(payload, {
            providerFailure: { reason: "timeout", rawError: detail, code },
          });
          state.runEmbeddedAgentMock.mockResolvedValueOnce({
            payloads: [payload],
            meta: { durationMs: 1 },
          });
          const followupRun = createFollowupRun({
            config: { messages: { providerErrorDetails: { direct: enabled, group: enabled } } },
          });
          const result = await executeTestTurn({
            followupRun,
            ...(shared
              ? {
                  sessionCtx: createNonDirectFailureSessionCtx(NON_DIRECT_FAILURE_SURFACE_CASES[0]),
                }
              : {}),
          });
          expect(result.kind).toBe("success");
          if (result.kind !== "success") {
            throw new Error("Expected returned native timeout payload");
          }
          expect(result.runResult.payloads?.[0]?.text).toBe(
            enabled ? text : "The request timed out.",
          );
        }
      }
    },
  );

  it.each([
    { audience: "direct", shared: false, showDetail: true },
    { audience: "direct with details off", shared: false, showDetail: false },
    { audience: "group", shared: true, showDetail: false },
  ])(
    "shows an unclassified terminal error before the tool warning ($audience)",
    async ({ shared, showDetail }) => {
      const rawError =
        "We couldn't read the audio input. Please remove or replace the affected audio attachment and try again.";
      const { payloads } = await prepareAttempt({
        attempt: makeEmbeddedRunnerAttempt({
          terminal: { kind: "failed", source: "prompt", error: rawError },
          lastToolError: { toolName: "remote_exec", error: "exit code 1" },
        }),
        terminalState: {
          outcome: { reason: "failed", status: "error", error: rawError },
          signalOwnedInterruption: false,
        },
      });
      state.runEmbeddedAgentMock.mockResolvedValueOnce({
        payloads,
        meta: { durationMs: 1, error: { kind: "incomplete_turn", message: rawError } },
      });
      const result = await executeTestTurn({
        followupRun: createFollowupRun({
          config: shared ? {} : { messages: { providerErrorDetails: { direct: showDetail } } },
        }),
        sessionCtx: shared
          ? createNonDirectFailureSessionCtx(NON_DIRECT_FAILURE_SURFACE_CASES[0])
          : createDirectFailureSessionCtx("telegram"),
      });
      if (result.kind !== "success") {
        throw new Error("Expected the returned terminal error to settle");
      }
      expect(result.runResult.payloads?.map(({ text }) => text)).toEqual([
        `⚠️ OpenClaw couldn’t finish this reply.${showDetail ? `\n\nError details: ${rawError}` : ""}`,
        "⚠️ Remote Exec failed",
      ]);
    },
  );

  it("strips personal details from the opted-in group reason", async () => {
    const error = () =>
      new FailoverError("LLM request failed.", {
        reason: "server_error",
        provider: "openai",
        status: 502,
        rawError:
          '502 {"error":{"message":"Upstream openai failed for org-abc12345 user ops@example.com at https://gw.example.com/v1 host api.example.net ip 10.1.2.3 file /srv/app/key.txt id 123456789012 echo `cat notes`"}}',
      });
    expect(await directTurn(error())).toContain(
      "Error details: Upstream openai failed for [id] user [email] at [url] host [host] ip [ip] file [path] id [id] echo `cat notes`",
    );
    expect((await groupTurn(error(), true))?.split("\n\nError details: ")[1]).toBe(
      "Upstream openai failed for [id] user [email] at [url] host [host] ip [ip] file [path] id [id] echo [output]",
    );
  });

  it("never sends echoed tool output to groups", async () => {
    const error = (rawError: string) =>
      new FailoverError("LLM request failed.", { reason: "server_error", rawError });
    const echo = "Upstream failed synthetic-private-tool-output x-api-key: abc123";
    expect(await directTurn(error(echo))).toContain(
      "Error details: Upstream failed synthetic-private-tool-output",
    );
    for (const enabled of [false, true]) {
      const text = await groupTurn(error(echo), enabled);
      expect(text).not.toContain("Error details:");
      expect(text).not.toContain("synthetic-private-tool-output");
    }
    const enveloped = await groupTurn(
      error(
        '500 {"error":{"message":"Upstream failed. Tool said: synthetic-private-tool-output\\nmore"}}',
      ),
      true,
    );
    expect(enveloped?.split("\n\nError details: ")[1]).toBe("Upstream failed.");
  });

  it("adds the provider's reason to rate-limit replies", async () => {
    const error = () =>
      new FailoverError(
        "⚠️ The AI service needs a short break. Please try again in a few minutes.",
        {
          reason: "rate_limit",
          provider: "openai",
          status: 429,
          rawError:
            '429 {"error":{"type":"rate_limit_error","message":"Rate limit reached for requests"}}',
        },
      );
    expect(await directTurn(error())).toBe(
      "⚠️ The AI service needs a short break. Please try again in a few minutes.\n\nError details: Rate limit reached for requests",
    );
    expect(await groupTurn(error(), false)).not.toContain("Error details:");
    expect(await groupTurn(error(), true)).toMatch(
      /\n\nError details: Rate limit reached for requests$/u,
    );
  });

  it("keeps emitted notices audience-neutral while filtering delivered failures", async () => {
    const agentEvents = await import("../../infra/agent-events.js");
    const notices = () =>
      vi
        .mocked(agentEvents.emitAgentEvent)
        .mock.calls.map(([event]) => (event.data as { errorNotice?: string }).errorNotice)
        .filter((notice): notice is string => typeof notice === "string");
    const error = () =>
      new FailoverError("LLM request failed.", {
        reason: "server_error",
        rawError: "Upstream failed synthetic-private-tool-output",
      });
    vi.mocked(agentEvents.emitAgentEvent).mockClear();
    await groupTurn(error(), false);
    expect(notices().at(-1)).toBeDefined();
    expect(notices().at(-1)).toContain(
      "Error details: Upstream failed synthetic-private-tool-output",
    );
    vi.mocked(agentEvents.emitAgentEvent).mockClear();
    state.runEmbeddedAgentMock.mockRejectedValueOnce(error());
    const result = await executeTestTurn({
      followupRun: createFollowupRun({
        config: { messages: { providerErrorDetails: { direct: false, history: true } } },
      }),
    });
    expect(finalPayload(result).text).not.toContain("synthetic-private-tool-output");
    expect(notices().at(-1)).toContain(
      "Error details: Upstream failed synthetic-private-tool-output",
    );
    vi.mocked(agentEvents.emitAgentEvent).mockClear();
    await directTurn(error());
    expect(notices().at(-1)).toContain(
      "Error details: Upstream failed synthetic-private-tool-output",
    );
  });

  it("keeps the provider's reason on a returned rate-limit reply", async () => {
    state.runEmbeddedAgentMock.mockResolvedValueOnce({
      payloads: [
        {
          isError: true,
          text: '429 {"error":{"type":"rate_limit_error","message":"Rate limit reached for requests"}}',
        },
      ],
      meta: { durationMs: 0 },
    });
    const result = await executeTestTurn();
    if (result.kind !== "success") {
      throw new Error("Expected the returned rate limit to settle");
    }
    expect(result.runResult.payloads?.map((payload) => payload.text)).toEqual([
      "⚠️ The AI service needs a short break. Please try again in a few minutes.\n\nError details: Rate limit reached for requests",
    ]);
  });
});
