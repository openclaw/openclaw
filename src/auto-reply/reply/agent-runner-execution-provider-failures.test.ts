import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import { createCliTimeoutError } from "../../agents/cli-runner/no-output-timeout-policy.js";
import type { RunEmbeddedAgentInternalParams } from "../../agents/embedded-agent-runner/run/internal-params.js";
import { FailoverError } from "../../agents/failover-error.js";
import { AgentHarnessPreflightError } from "../../agents/harness/errors.js";
import { LiveSessionModelSwitchError } from "../../agents/live-model-switch-error.js";
import { ProviderAuthError } from "../../agents/model-auth.js";
import * as profileSelection from "../../agents/model-profile-selection.js";
import { prepareThinkingProfileFixture } from "../../agents/model-profile-thinking.test-support.js";
import { resolveThinkingDefault } from "../../agents/model-thinking-default.js";
import { WorkerTaskError } from "../../infra/worker-task-pool.js";
import {
  PREPARED_THINKING_POLICY,
  type PreparedThinkingPolicy,
} from "../../plugins/provider-thinking-catalog.js";
import { getReplyPayloadMetadata } from "../reply-payload.js";
import type { TemplateContext } from "../templating.js";
import { SILENT_REPLY_TOKEN } from "../tokens.js";
import {
  PROVIDER_AUTHENTICATION_ERROR_USER_MESSAGE,
  PROVIDER_RATE_LIMIT_OR_QUOTA_ERROR_USER_MESSAGE,
  PROVIDER_INTERNAL_ERROR_USER_MESSAGE,
  setupAgentRunnerExecutionTestState,
  GENERIC_RUN_FAILURE_TEXT,
  getExecuteAgentTurnForTest,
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
  const runnerStarted = createDeferred();
  state.runEmbeddedAgentMock.mockImplementation(async () => {
    runnerStarted.resolve();
    throw error;
  });
  const controller = new AbortController();
  const { replyOperation } = createMockReplyOperation({ abortSignal: controller.signal });
  const onBlockReply = vi.fn();
  const pending = executeTestTurn({ replyOperation, opts: { ...opts, onBlockReply } });
  const started = awaitGateBeforeSettlement(
    runnerStarted.promise,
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
    { source: "queue-reset", explicit: undefined, expected: ["medium", "medium"] },
    { source: "queue-reset", explicit: "low", expected: ["low", "low"] },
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
        thinkingLevelMap: id === primary ? { high: null } : undefined,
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
        .spyOn(profileSelection, "prepareSessionCandidateModelProfile")
        .mockImplementation(({ modelId }) =>
          expectDefined(profiles.get(modelId), `prepared profile for ${modelId}`),
        );
      const requestedThinkLevel =
        source === "admission"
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
        thinkLevel: requestedThinkLevel,
        thinkingExplicit: explicit !== undefined,
        thinkLevelOverride: explicit ?? (source === "queue-reset" ? "default" : undefined),
      });
      followupRun.run.preparedModelProfile = initial;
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
      expect(seen.map(({ thinkLevel }) => thinkLevel)).toEqual(expected);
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
      text: PROVIDER_AUTHENTICATION_ERROR_USER_MESSAGE,
    });
    expect(payload.text).not.toBe(SILENT_REPLY_TOKEN);
    expect(payload.text).not.toContain(rawError);
  });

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
        expect(payload.text).toContain("Agent failed before reply:");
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
    const periodicLimitMessage = "You've hit your weekly limit · resets 6pm (UTC)";
    const payload = await rejectedPayload(
      new FailoverError(periodicLimitMessage, {
        reason: "rate_limit",
        provider: "anthropic",
        model: "claude-opus-4-1",
        rawError: periodicLimitMessage,
      }),
      4,
    );
    expect(payload.isError).toBe(true);
    expect(payload.text).not.toBe(SILENT_REPLY_TOKEN);
    expect(payload.text).toContain("weekly limit");
    expect(payload.text).toContain("resets 6pm");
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
    // ICU versions use different connectors between the localized date and time.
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
    "does not replay a CLI timeout after %s",
    async (phase) => {
      state.runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
        params.onExecutionPhase?.({ phase });
        throw createCliTimeoutError(
          { provider: "claude-cli" },
          {
            mode: "overall",
            timeoutSeconds: 600,
            observedActivity: true,
            activeToolCount: 0,
            backgroundTaskCount: 0,
          },
          "cli_overall_timeout",
        );
      });

      const result = await executeTestTurn();

      expect(state.runEmbeddedAgentMock).toHaveBeenCalledTimes(1);
      const payload = finalPayload(result);
      expect(payload.text).toContain("task took too long");
      expect(payload.text).toContain("Check its results before trying again");
    },
  );

  it("keeps overload failure handling terminal when the turn is aborted", async () => {
    vi.useFakeTimers();
    const failureReported = createDeferred();
    const onAgentRunTerminalOutcome = vi.fn(() => failureReported.resolve());
    const { controller, onBlockReply, pending, started } = startAbortedFailure(
      new Error("model is overloaded"),
      { onAgentRunTerminalOutcome },
    );
    await started;
    await awaitGateBeforeSettlement(
      failureReported.promise,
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
});
