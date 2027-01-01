import { redactIdentifier } from "@openclaw/normalization-core/node-crypto";
import { APIError } from "openai";
import { describe, expect, it, vi } from "vitest";
import {
  buildExternalRunFailureReply,
  buildKnownAgentRunFailureReplyPayload,
  resolveAgentRunFailure,
} from "../../../auto-reply/reply/agent-runner-failure-reply.js";
import { assertCurrentSessionTranscriptHeader } from "../../../config/sessions/session-entry-codec.js";
import { createPluginMetadataSnapshotFixture } from "../../../plugins/plugin-metadata.test-support.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import { buildAgentRunTerminalOutcomeFromLifecycleEvent } from "../../agent-run-terminal-outcome.js";
import { FailoverError } from "../../failover-error.js";
import { AgentHarnessPreflightError } from "../../harness/errors.js";
import { recordModelFallbackStop } from "../../model-fallback-stop.js";
import { createOperationalRunInstanceRef } from "../../operational-run-instance.js";
import { resolveAgentRunErrorLifecycleFields } from "../../run-termination.js";
import { buildAgentRuntimePlan } from "../../runtime-plan/build.js";
import { SessionManager } from "../../sessions/session-manager.js";
import { createEmptyPreparedModelRuntimeFixture } from "../model.fixture.test-support.js";
import { createEmptyAgentDiscoveryStores } from "../model.js";
import { beginThinkingAttempt } from "../provider-prompt-state.js";
import { prepareEmbeddedAccessProgramGuard } from "./access-program.js";
import {
  foregroundMessagesRetryCases,
  rejectMessagesPromptThinkingAttempt,
} from "./assistant-failure.test-support.js";
import { resolveAuthProfileFailureReason } from "./auth-profile-failure-policy.js";
import { handleEmbeddedPromptFailure } from "./prompt-failure.js";

type Params = Parameters<typeof handleEmbeddedPromptFailure>[0];

type FixtureOptions = Partial<
  Params["terminal"] &
    Pick<Params["runtime"], "pluginHarnessOwnsTransport" | "thinkLevel" | "attemptedThinking"> &
    Pick<
      Params["preparedRuntime"],
      "provider" | "modelId" | "maybeRefreshRuntimeAuthForAuthError"
    > &
    Pick<Params["runInput"], "fallbackConfigured"> &
    Pick<Params["normalizedAttempt"], "activeErrorContext">
> & { failover?: Partial<Params["failover"]> };

function makeParams(overrides: FixtureOptions = {}): Params {
  const provider = overrides.provider ?? "openai";
  const modelId = overrides.modelId ?? "gpt-5";
  return {
    runInput: {
      runParams: {
        config: undefined,
        runId: "run:prompt-failure-test",
      } as Params["runInput"]["runParams"],
      globalLane: "test",
      agentDir: "/tmp/openclaw-prompt-failure-test",
      suspendForFailure: vi.fn(),
      startedAtMs: 0,
      fallbackConfigured: overrides.fallbackConfigured ?? true,
    },
    normalizedAttempt: {
      attempt: {
        terminal: { kind: "ok" },
        replayMetadata: { replaySafe: true },
      } as Params["normalizedAttempt"]["attempt"],
      activeErrorContext: overrides.activeErrorContext ?? { provider, model: modelId },
      sessionIdUsed: "session:prompt-failure-test",
      resolveReplayInvalidForAttempt: vi.fn(() => false),
      setTerminalLifecycleMeta: vi.fn(),
    },
    terminal: {
      promptError: overrides.promptError ?? new Error("rate limit exceeded"),
      promptErrorSource: overrides.promptErrorSource ?? "prompt",
      aborted: overrides.aborted ?? false,
      externalAbort: overrides.externalAbort ?? false,
      timedOutByRunBudget: overrides.timedOutByRunBudget ?? false,
    },
    preparedRuntime: {
      provider,
      modelId,
      attemptAuthProfileStore: { version: 1, profiles: {} },
      maybeRefreshRuntimeAuthForAuthError:
        overrides.maybeRefreshRuntimeAuthForAuthError ?? vi.fn(async () => false),
    },
    runtime: {
      attemptedThinking: overrides.attemptedThinking ?? new Set(),
      lastProfileId: "openai:p1",
      thinkLevel: overrides.thinkLevel ?? "low",
      pluginHarnessOwnsTransport: overrides.pluginHarnessOwnsTransport ?? false,
    },
    suspensionSessionId: "session:prompt-failure-test",
    runtimeAuthRetry: false,
    buildErrorAgentMeta: vi.fn(),
    failover: {
      resolveAuthProfileFailureReason: vi.fn<Params["failover"]["resolveAuthProfileFailureReason"]>(
        () => "rate_limit",
      ),
      advanceAuthProfile: vi.fn(async () => true),
      maybeMarkAuthProfileFailure: vi.fn(async () => {}),
      transientRetryCount: 0,
      ...overrides.failover,
    },
    getThinkLevel: () => "low",
    traceAttempts: [],
    previousRetryFailoverReason: null,
  };
}

describe("handleEmbeddedPromptFailure", () => {
  it("admits current configured-key programs and rejects stale or foreign discovery at execution", async () => {
    let current = true;
    const modelRoute = {
      provider: "openai",
      modelId: "fixture",
      api: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      authRequirement: "api-key",
      requestTransportOverrides: "none",
    } as const;
    const runtime = {
      ...createEmptyPreparedModelRuntimeFixture({
        agentDir: "/fixture/agent",
        config: {},
        metadataSnapshot: createPluginMetadataSnapshotFixture({ plugins: [] }),
        createStores: createEmptyAgentDiscoveryStores,
      }),
      isCurrent: () => current,
    };
    runtime.modelCatalog.providerOutcomes = [
      {
        provider: "openai",
        status: "ready",
        modelAccessPrograms: [
          {
            modelId: "fixture",
            runtimeId: "openclaw",
            api: modelRoute.api,
            baseUrl: modelRoute.baseUrl,
            cyber: ["daybreak_blue"],
          },
        ],
      },
    ];
    const attempt = {
      provider: "openai",
      modelId: "fixture",
      cyberAccessProgram: "daybreak_blue" as const,
      admittedRunContext: {
        operationalRunInstance: createOperationalRunInstanceRef("prompt-failure-test"),
      },
      authProfileStore: { version: 1 as const, profiles: {} },
      preparedModelRuntime: runtime,
      runtimePlan: buildAgentRuntimePlan({
        provider: "openai",
        modelId: "fixture",
        metadataSnapshot: runtime.metadataSnapshot,
        preparedAuthPlan: {
          providerForAuth: "openai",
          authProfileProviderForAuth: "openai",
          selectedAuthMode: "api-key",
          modelRoute,
        },
      }),
    };
    const guard = await prepareEmbeddedAccessProgramGuard(attempt);
    expect(guard).toBeTypeOf("function");
    expect(() => guard?.()).not.toThrow();
    runtime.modelCatalog.providerOutcomes[0]!.profileId = "openai:other";
    expect(() => guard?.()).toThrow("not advertised");
    delete runtime.modelCatalog.providerOutcomes[0]!.profileId;
    current = false;
    expect(() => guard?.()).toThrow("not advertised");
  });
  it("keeps a stale session Access choice out of shared credential health", async () => {
    const attempt = {
      provider: "openai",
      modelId: "gpt-5",
      cyberAccessProgram: "daybreak_blue",
    } as Parameters<typeof prepareEmbeddedAccessProgramGuard>[0];
    const promptError = await prepareEmbeddedAccessProgramGuard(attempt).catch(
      (error: unknown) => error,
    );
    expect(promptError).toMatchObject({ code: "OPENAI_ACCESS_PROGRAM_UNAVAILABLE" });
    const params = makeParams({
      promptError,
      failover: {
        resolveAuthProfileFailureReason: (reason, opts) =>
          resolveAuthProfileFailureReason({
            failoverReason: reason,
            providerStarted: opts?.providerStarted,
            policy: "shared",
          }),
        advanceAuthProfile: vi.fn(async () => false),
      },
    });

    await expect(handleEmbeddedPromptFailure(params)).rejects.toMatchObject({
      code: "OPENAI_ACCESS_PROGRAM_UNAVAILABLE",
    });
    expect(params.failover.maybeMarkAuthProfileFailure).not.toHaveBeenCalled();
    expect(params.failover.advanceAuthProfile).not.toHaveBeenCalled();
  });

  it("explains retry exhaustion without changing structured provider facts", async () => {
    const providerError = "429 rate limit exceeded. Please try again in 221ms.";
    const original = new FailoverError(providerError, {
      reason: "rate_limit",
      status: 429,
      code: "rate_limit_exceeded",
      rawError: providerError,
      provider: "mock",
      model: "model",
      suspend: true,
    });
    const params = makeParams({
      promptError: original,
      failover: { advanceAuthProfile: vi.fn(async () => false) },
    });
    params.rateLimitRetriesExhausted = 9;
    const failure: unknown = await handleEmbeddedPromptFailure(params).catch(
      (error: unknown) => error,
    );
    expect(failure).toMatchObject({
      message: expect.stringContaining("9 automatic retries"),
      rateLimitRetriesExhausted: 9,
      reason: "rate_limit",
      status: 429,
      code: "rate_limit_exceeded",
      rawError: providerError,
      provider: "mock",
      model: "model",
      suspend: true,
    });
    expect(original.message).toBe(providerError);
    expect(
      buildKnownAgentRunFailureReplyPayload({
        err: failure,
        sessionCtx: {},
        resolvedVerboseLevel: "off",
      })?.text,
    ).toContain("9 automatic retries");
  });

  it("preserves terminal preflight identity and public copy despite a retryable diagnostic", async () => {
    const diagnostic = new Error("404 No managed agent resource found: session-fixture");
    const userMessage =
      "The saved session is unavailable. Check the API key's project permissions and retry.";
    const failure = new AgentHarnessPreflightError(diagnostic.message, {
      cause: diagnostic,
      userMessage,
    });
    const params = makeParams({ promptError: failure, pluginHarnessOwnsTransport: true });

    await expect(handleEmbeddedPromptFailure(params)).rejects.toBe(failure);

    expect(params.preparedRuntime.maybeRefreshRuntimeAuthForAuthError).not.toHaveBeenCalled();
    expect(params.failover.advanceAuthProfile).not.toHaveBeenCalled();
    expect(params.traceAttempts).toEqual([]);
    expect(buildExternalRunFailureReply({ message: failure.message, error: failure })).toEqual({
      text: userMessage,
      isGenericRunnerFailure: false,
    });
  });

  it("identifies the attempted account when a one-shot check rotates after a rate limit", async () => {
    const params = makeParams();
    params.runInput.runParams.modelRun = true;
    await handleEmbeddedPromptFailure(params);
    expect(params.traceAttempts).toMatchObject([
      {
        result: "rotate_profile",
        reason: "rate_limit",
        authProfileIdHash: redactIdentifier("openai:p1"),
      },
    ]);
  });

  it("records local profile absence without an HTTP status in the fallback trace", async () => {
    const code = "selected_auth_profile_unavailable";
    const message = 'Selected auth profile "openai:work" was not found in OpenClaw.';
    const params = makeParams({
      promptError: Object.assign(new Error(message), { code }),
      failover: {
        advanceAuthProfile: vi.fn(async () => false),
        resolveAuthProfileFailureReason: vi.fn(() => null),
      },
    });

    await expect(handleEmbeddedPromptFailure(params)).rejects.toMatchObject({
      code,
      message,
      status: undefined,
    });
    expect(params.traceAttempts).toEqual([
      expect.objectContaining({ result: "fallback_model", reason: "auth", stage: "prompt" }),
    ]);
    expect(params.traceAttempts[0]).not.toHaveProperty("status");
  });

  it("keeps the newly committed effort after a prompt auth refresh", async () => {
    const input = makeParams({
      promptError: new Error("401 invalid API key"),
      maybeRefreshRuntimeAuthForAuthError: vi.fn(async () => true),
    });
    input.runtime.thinkLevel = "high";
    input.getThinkLevel = () => "low";
    expect(await handleEmbeddedPromptFailure(input)).toMatchObject({
      action: "retry",
      authRetryPending: true,
      thinkLevel: "low",
    });
  });

  it.each(["direct", "direct-with-type", "body", "response.body", "response.data"] as const)(
    "keeps a thrown summary rejection out of effort recovery (%s)",
    async (shape) => {
      const error = { message: "Reasoning is required.", param: "reasoning.summary" };
      const message = "400 " + error.message;
      const fields = {
        direct: { param: error.param },
        "direct-with-type": {
          param: error.param,
          body: { type: "invalid_request_error", message: error.message },
        },
        body: { body: { error } },
        "response.body": { response: { status: 400, body: JSON.stringify({ error }) } },
        "response.data": { response: { status: 400, data: { error } } },
      }[shape];
      const input = makeParams({
        promptError: Object.assign(new Error(message), fields),
        attemptedThinking: new Set(["high"]),
        failover: { advanceAuthProfile: vi.fn(async () => false) },
      });
      await expect(handleEmbeddedPromptFailure(input)).rejects.toMatchObject({ message });
    },
  );

  it.each(foregroundMessagesRetryCases)(
    "compares foreground Messages prompt retries for $name (Gate 1 compaction excluded)",
    async ({ sentEffort, offered, allowed, retry }) => {
      const { model, error: promptError } = await rejectMessagesPromptThinkingAttempt({
        sentEffort,
        offered,
        allowed,
      });
      const input = makeParams({
        provider: model.provider,
        modelId: model.id,
        attemptedThinking: new Set(["off"]),
        thinkLevel: "off",
        promptError,
        failover: { resolveAuthProfileFailureReason: () => null },
      });
      input.runtime.effectiveModel = model;
      input.runtime.canRetryThinkingLevel = (level) => level === "off" || allowed.includes(level);
      input.runInput.runParams.thinkLevel = "off";

      if (retry === undefined) {
        await expect(handleEmbeddedPromptFailure(input)).rejects.toMatchObject({
          message: promptError.message,
        });
      } else {
        await expect(handleEmbeddedPromptFailure(input)).resolves.toMatchObject({
          action: "retry",
          thinkLevel: retry,
        });
      }
      expect(input.runInput.runParams.thinkLevel).toBe("off");
    },
  );

  it("keeps actual rejected efforts on the foreground prompt route (Gate 1 compaction excluded)", async () => {
    const allowed = ["medium", "high"] as const;
    const runId = "foreground-messages-prompt-route-history";
    const route = new Set<"off" | "medium">(["off"]);
    beginThinkingAttempt(runId, route, "off");
    const first = await rejectMessagesPromptThinkingAttempt({
      sentEffort: "high",
      offered: ["medium"],
      allowed,
    });
    const input = makeParams({
      provider: first.model.provider,
      modelId: first.model.id,
      attemptedThinking: route,
      thinkLevel: "off",
      promptError: first.error,
      failover: { resolveAuthProfileFailureReason: () => null },
    });
    input.runtime.effectiveModel = first.model;
    input.runInput.runParams.runId = runId;
    input.runInput.runParams.thinkLevel = "off";
    input.runtime.canRetryThinkingLevel = (level) => level === "medium" || level === "high";
    await expect(handleEmbeddedPromptFailure(input)).resolves.toMatchObject({
      action: "retry",
      thinkLevel: "medium",
    });

    beginThinkingAttempt(runId, route, "medium");
    const second = await rejectMessagesPromptThinkingAttempt({
      level: "medium",
      sentEffort: "medium",
      offered: ["high"],
      allowed,
    });
    const promptError = second.error;
    input.terminal.promptError = promptError;
    input.runtime.thinkLevel = "medium";
    route.add("medium");
    await expect(handleEmbeddedPromptFailure(input)).rejects.toMatchObject({
      message: promptError.message,
    });

    input.runtime.attemptedThinking = new Set(["medium"]);
    beginThinkingAttempt(runId, input.runtime.attemptedThinking, "medium");
    const rotated = await rejectMessagesPromptThinkingAttempt({
      level: "medium",
      sentEffort: "medium",
      offered: ["high"],
      allowed,
    });
    input.terminal.promptError = rotated.error;
    await expect(handleEmbeddedPromptFailure(input)).resolves.toMatchObject({
      action: "retry",
      thinkLevel: "high",
    });
    expect(input.runInput.runParams.thinkLevel).toBe("off");
  });

  it.each([{ code: "server_error" }, { type: "overloaded_error" }])(
    "pairs a matching field and transient label in either SDK location (%j)",
    async (labels) => {
      const message = "Reasoning is required.";
      const param = "reasoning.effort";
      for (const fields of [
        { ...labels, body: { error: { message, param } } },
        { param, response: { data: { error: { message, ...labels } } } },
      ]) {
        const input = makeParams({
          promptError: Object.assign(new Error(message), fields),
          attemptedThinking: new Set(["high"]),
          failover: { advanceAuthProfile: vi.fn(async () => false) },
        });
        await expect(handleEmbeddedPromptFailure(input)).rejects.toMatchObject({ message });
      }
    },
  );

  it.each([429, 503])(
    "respects a thrown HTTP %s with a separate validation label",
    async (status) => {
      const message = "Unsupported reasoning effort. Supported values are: low.";
      const input = makeParams({
        promptError: Object.assign(new Error(message), {
          status,
          code: "invalid_value",
          param: "reasoning.effort",
        }),
        attemptedThinking: new Set(["high"]),
        failover: { advanceAuthProfile: vi.fn(async () => false) },
      });
      await expect(handleEmbeddedPromptFailure(input)).rejects.toMatchObject({ message });
    },
  );

  it.each([400, 429])(
    "checks the complete SDK proxy offer before its clipped preview (%s)",
    async (status) => {
      const detail = {
        message: "Unsupported value. Supported values are: low.",
        param: "reasoning.effort",
        description: "x".repeat(570),
      };
      const error = new APIError(
        400,
        {
          message: "Proxy rejected request.",
          attempts: [{ status, details: { error: detail } }],
        },
        undefined,
        new Headers(),
      );
      const input = makeParams({
        promptError: error,
        attemptedThinking: new Set(["high"]),
        failover: { advanceAuthProfile: vi.fn(async () => false) },
      });
      const decision = handleEmbeddedPromptFailure(input);
      if (status === 400) {
        await expect(decision).resolves.toMatchObject({ action: "retry", thinkLevel: "low" });
      } else {
        await expect(decision).rejects.toMatchObject({ message: error.message });
      }
    },
  );

  it("honors the selected proxy status when a thrown message lacks the HTTP prefix", async () => {
    const message = "Unsupported reasoning_effort. Supported values are: low.";
    const error = {
      message,
      trace: "x".repeat(600),
      attempts: [{ status: 503, details: { message: "Invalid reasoning_effort" } }],
    };
    const input = makeParams({
      promptError: Object.assign(new Error(message), {
        response: { status: 400, data: { error } },
      }),
      attemptedThinking: new Set(["high"]),
      failover: { advanceAuthProfile: vi.fn(async () => false) },
    });
    await expect(handleEmbeddedPromptFailure(input)).rejects.toMatchObject({ message });
  });

  it("recovers an admitted effort from a matching SDK response body", async () => {
    const error = {
      message: "Unsupported value. Supported values are: low.",
      param: "reasoning.effort",
    };
    const input = makeParams({
      promptError: Object.assign(new Error(error.message), {
        response: { status: 400, data: { error } },
      }),
      attemptedThinking: new Set(["high"]),
    });
    await expect(handleEmbeddedPromptFailure(input)).resolves.toMatchObject({
      action: "retry",
      thinkLevel: "low",
    });
  });

  it("skips a disallowed effort suggested by a prompt failure", async () => {
    const input = makeParams({
      promptError: new Error(
        'Unsupported reasoning_effort. Supported values are: "high", "medium"',
      ),
      attemptedThinking: new Set(["low"]),
    });
    input.runtime.canRetryThinkingLevel = (level) => level !== "high";
    expect(await handleEmbeddedPromptFailure(input)).toMatchObject({
      action: "retry",
      thinkLevel: "medium",
    });
  });

  it.each([{ code: "server_error" }, { type: "overloaded_error" }])(
    "preserves normal failover for a transient prompt offer (%j)",
    async (labels) => {
      const message = "400 Unsupported reasoning_effort. Supported values are: low.";
      const input = makeParams({
        promptError: Object.assign(new Error(message), labels),
        attemptedThinking: new Set(["high"]),
        failover: { advanceAuthProfile: vi.fn(async () => false) },
      });
      await expect(handleEmbeddedPromptFailure(input)).rejects.toMatchObject({ message });
    },
  );

  it.each(["401 invalid API key", "Reasoning is mandatory for this endpoint"])(
    "does not recover a recorded terminal failure despite provider-shaped text: %s",
    async (message) => {
      const committed = Object.freeze(new Error(message));
      recordModelFallbackStop(committed);
      const failure = new Error("metadata view unavailable", { cause: committed });
      const params = makeParams({ promptError: failure });

      await expect(handleEmbeddedPromptFailure(params)).rejects.toBe(failure);

      expect(params.preparedRuntime.maybeRefreshRuntimeAuthForAuthError).not.toHaveBeenCalled();
      expect(params.runInput.suspendForFailure).not.toHaveBeenCalled();
      expect(params.failover.advanceAuthProfile).not.toHaveBeenCalled();
      expect(params.failover.maybeMarkAuthProfileFailure).not.toHaveBeenCalled();
      expect(params.runtime.attemptedThinking).toEqual(new Set());
      expect(params.traceAttempts).toEqual([]);
    },
  );

  it("retries a llama-server effort rejection with a level the server listed", async () => {
    const params = makeParams({
      provider: "llama-cpp",
      modelId: "local",
      promptError: new Error(
        '400 reasoning_effort "medium" is not supported by the chat template, supported levels: low, high, xhigh; recent stderr: srv load: spawning server instance',
      ),
      failover: {
        advanceAuthProfile: vi.fn(async () => false),
        resolveAuthProfileFailureReason: vi.fn(() => null),
      },
      thinkLevel: "medium",
      attemptedThinking: new Set(["medium"]),
    });

    await expect(handleEmbeddedPromptFailure(params)).resolves.toMatchObject({
      action: "retry",
      thinkLevel: "low",
    });
  });

  it.each([false, true])(
    "keeps account-restricted model errors on the model-failure path with fallback=%s",
    async (fallbackConfigured) => {
      const promptError = new Error(
        "400 The 'unavailable-thinking-model' model is not supported when using Codex with a ChatGPT account.",
      );
      const params = makeParams({
        promptError,
        fallbackConfigured,
        pluginHarnessOwnsTransport: true,
        failover: {
          advanceAuthProfile: vi.fn(async () => false),
          resolveAuthProfileFailureReason: vi.fn(() => null),
        },
        thinkLevel: "high",
        attemptedThinking: new Set(["high"]),
      });

      const error = await handleEmbeddedPromptFailure(params).catch((failure: unknown) => failure);

      expect(error).toBeInstanceOf(Error);
      expect(error).toHaveProperty("message", promptError.message);
      expect(params.traceAttempts).toEqual([
        expect.objectContaining({
          result: fallbackConfigured ? "fallback_model" : "surface_error",
          reason: "model_not_found",
        }),
      ]);
    },
  );

  it.each(
    (["prompt", "compaction", "tool_execution"] as const).flatMap((phase) =>
      [false, true].map((fallbackConfigured) => ({ phase, fallbackConfigured })),
    ),
  )(
    "preserves recorded $phase timeouts with fallback=$fallbackConfigured",
    async ({ phase, fallbackConfigured }) => {
      const params = makeParams({
        promptError: new FailoverError("Provider stopped responding", { reason: "timeout" }),
        fallbackConfigured,
        failover: {
          advanceAuthProfile: vi.fn(async () => false),
          resolveAuthProfileFailureReason: vi.fn(() => null),
        },
      });
      params.normalizedAttempt.attempt.terminal = { kind: "timeout", phase, source: "runtime" };

      const error = await handleEmbeddedPromptFailure(params).catch((failure: unknown) => failure);

      const fields = resolveAgentRunErrorLifecycleFields(error, undefined);
      expect(fields).toEqual({
        stopReason: "timeout",
        ...(phase === "prompt"
          ? { timeoutPhase: "provider", providerStarted: true }
          : phase === "tool_execution"
            ? { timeoutPhase: "tool_execution" }
            : {}),
      });
      expect(
        buildAgentRunTerminalOutcomeFromLifecycleEvent({ phase: "error", data: fields }).reason,
      ).toBe(phase === "compaction" ? "timed_out" : "hard_timeout");
    },
  );

  it("retains a harness's provider-started timeout without inventing its phase", async () => {
    const params = makeParams({
      promptError: new FailoverError("Harness deadline reached", { reason: "timeout" }),
      failover: {
        advanceAuthProfile: vi.fn(async () => false),
        resolveAuthProfileFailureReason: vi.fn(() => null),
      },
    });
    params.normalizedAttempt.attempt.terminal = {
      kind: "timeout",
      phase: "tool_execution",
      source: "runtime",
    };
    params.normalizedAttempt.attempt.promptTimeoutOutcome = { providerStarted: true };
    const error = await handleEmbeddedPromptFailure(params).catch((failure: unknown) => failure);
    const fields = resolveAgentRunErrorLifecycleFields(error, undefined);
    expect(fields).toEqual({
      stopReason: "timeout",
      timeoutPhase: "tool_execution",
      providerStarted: true,
    });
    expect(
      buildAgentRunTerminalOutcomeFromLifecycleEvent({ phase: "error", data: fields }).reason,
    ).toBe("hard_timeout");
  });

  it.each(["prompt", "compaction", "tool_execution"] as const)(
    "retains an opaque %s watchdog failure without changing its retry routing",
    async (phase) => {
      const params = makeParams({
        promptError: new Error("Opaque provider failure"),
        failover: { resolveAuthProfileFailureReason: vi.fn(() => null) },
      });
      params.normalizedAttempt.attempt.terminal = { kind: "timeout", phase, source: "runtime" };

      const error = await handleEmbeddedPromptFailure(params).catch((failure: unknown) => failure);

      expect(resolveAgentRunErrorLifecycleFields(error, undefined)).toEqual({
        stopReason: "timeout",
        ...(phase === "prompt"
          ? { timeoutPhase: "provider", providerStarted: true }
          : phase === "tool_execution"
            ? { timeoutPhase: "tool_execution" }
            : {}),
      });
      expect(params.failover.advanceAuthProfile).not.toHaveBeenCalled();
      expect(error).toHaveProperty("cause", params.terminal.promptError);
    },
  );

  it("never refreshes auth or retries a recorded CLI terminal stop, even with an auth-shaped reason", async () => {
    const promptError = new FailoverError(
      "Claude CLI ended the turn without a reply (terminal_reason: unauthorized, stop_reason: end_turn). " +
        "Tool actions may already have run; verify their effects before retrying.",
      { reason: "unknown", code: "cli_turn_stopped", provider: "claude-cli", model: "sonnet" },
    );
    const params = makeParams({
      promptError,
      provider: "claude-cli",
      modelId: "sonnet",
      activeErrorContext: { provider: "claude-cli", model: "sonnet" },
      maybeRefreshRuntimeAuthForAuthError: vi.fn(async () => true),
      failover: {
        resolveAuthProfileFailureReason: vi.fn(() => null),
      },
    });

    await expect(handleEmbeddedPromptFailure(params)).rejects.toMatchObject({
      code: "cli_turn_stopped",
    });

    for (const callback of [
      params.preparedRuntime.maybeRefreshRuntimeAuthForAuthError,
      params.failover.advanceAuthProfile,
    ]) {
      expect(callback).not.toHaveBeenCalled();
    }
    expect(params.traceAttempts).toEqual([
      expect.objectContaining({ result: "surface_error", stage: "prompt" }),
    ]);
  });

  it("returns the profile-rotation retry before failure marking finishes", async () => {
    const events: string[] = [];
    const rawError = "429 Workspace rate limit reached.";
    const { promise: markCanFinish, resolve: releaseMark } = createDeferredCore();
    const maybeMarkAuthProfileFailure = vi.fn(async () => {
      events.push("mark-start");
      await markCanFinish;
      events.push("mark-finish");
    });

    try {
      const outcome = await handleEmbeddedPromptFailure(
        makeParams({
          promptError: new FailoverError("Retry-After: 30", { reason: "rate_limit", rawError }),
          failover: {
            advanceAuthProfile: vi.fn(async () => {
              events.push("advance");
              return true;
            }),
            maybeMarkAuthProfileFailure,
          },
        }),
      );

      expect(outcome).toEqual({
        action: "retry",
        thinkLevel: "low",
        authRetryPending: false,
        lastRetryFailoverReason: "rate_limit",
      });
      expect(events).toEqual(["advance", "mark-start"]);
      expect(maybeMarkAuthProfileFailure).toHaveBeenCalledWith({
        profileId: "openai:p1",
        reason: "rate_limit",
        modelId: "gpt-5",
        message: rawError,
        retryAfterMs: 30_000,
      });
    } finally {
      releaseMark?.();
    }

    await vi.waitFor(() => expect(events).toEqual(["advance", "mark-start", "mark-finish"]));
  });

  it.each(["invalid entry", "missing header"])(
    "keeps %s history failures visible without harming shared credential health",
    async (historyFailure) => {
      let promptError: unknown;
      try {
        if (historyFailure === "invalid entry") {
          await SessionManager.inMemory("/tmp").appendModelChange("", "");
        } else {
          assertCurrentSessionTranscriptHeader(undefined);
        }
      } catch (error) {
        promptError = error;
      }
      expect(promptError).toBeInstanceOf(Error);

      const params = makeParams({
        promptError,
        provider: "openrouter",
        modelId: "gemini-2.5-flash",
        activeErrorContext: { provider: "openrouter", model: "gemini-2.5-flash" },
        failover: {
          resolveAuthProfileFailureReason: (reason, opts) =>
            resolveAuthProfileFailureReason({
              failoverReason: reason,
              providerStarted: opts?.providerStarted,
              transientRateLimit: opts?.transientRateLimit,
              policy: "shared",
            }),
          advanceAuthProfile: vi.fn(async () => false),
        },
      });

      const error = await handleEmbeddedPromptFailure(params).catch((failure: unknown) => failure);

      expect(error).toBe(promptError);
      expect(params.failover.maybeMarkAuthProfileFailure).not.toHaveBeenCalled();
      expect(params.failover.advanceAuthProfile).not.toHaveBeenCalled();
      expect(params.traceAttempts).toEqual([
        expect.objectContaining({
          provider: "openrouter",
          model: "gemini-2.5-flash",
          result: "surface_error",
          reason: "format",
          stage: "prompt",
        }),
      ]);
      expect(
        buildKnownAgentRunFailureReplyPayload({
          err: error,
          sessionCtx: { ChatType: "group" },
          resolvedVerboseLevel: "off",
        }),
      ).toMatchObject({
        text: "OpenClaw couldn't read this conversation's history. Ask the Gateway operator to try `openclaw doctor --fix`. If it still fails, preserve the history and contact support with the Gateway logs.",
        isError: true,
      });
      const reply = buildExternalRunFailureReply({ message: String(error), error });
      expect(
        resolveAgentRunFailure({
          ...reply,
          replyExpectation: "optional",
          visibleReplyDelivered: false,
        }),
      ).toEqual({ text: reply.text });
    },
  );
});
