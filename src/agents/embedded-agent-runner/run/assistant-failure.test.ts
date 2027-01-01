import http from "node:http";
import type { AddressInfo } from "node:net";
import { onLlmRequestActivity } from "@openclaw/ai/internal/runtime";
import { createOpenClawTransportStreamFnForModel } from "@openclaw/ai/transports";
import { assert, beforeEach, describe, expect, it, vi } from "vitest";
import type { Context } from "../../../../packages/ai/src/types.js";
import { projectProviderError } from "../../../../packages/ai/src/utils/provider-error.js";
import { readRejectedMessagesRequest } from "../../../../packages/ai/src/utils/provider-failure.js";
import {
  closeHttpServer,
  listenLoopback,
} from "../../../../test/helpers/gateway-integration-fixtures.js";
import {
  buildExternalRunFailureReply,
  resolveReplyFailureSummary,
} from "../../../auto-reply/reply/agent-runner-failure-reply.js";
import type { ThinkLevel } from "../../../auto-reply/thinking.shared.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { formatErrorMessage } from "../../../infra/errors.js";
import {
  type AssistantMessage,
  PROVIDER_FAILURE_WITH_OUTPUT_ERROR_CODE,
  PROVIDER_POST_DISPATCH_AMBIGUITY_ERROR_CODE,
} from "../../../llm/types.js";
import type { OpenClawPluginDefinition } from "../../../plugins/types.js";
import { captureApiRejection } from "../../../shared/assistant-error-format.js";
import { HISTORY_SUMMARY_FAILED_MESSAGE } from "../../../shared/run-failure-notice.js";
import { buildRealtimeVoiceAgentErrorProviderResult } from "../../../talk/agent-run-control.js";
import { loadBundledPluginFacade } from "../../../test-utils/bundled-plugin-public-surface.js";
import { withEnvAsync } from "../../../test-utils/env.js";
import { createCapturedPluginRegistration } from "../../../test-utils/plugin-registration.js";
import { buildAgentRunTerminalOutcomeFromLifecycleEvent } from "../../agent-run-terminal-outcome.js";
import { createApiKeyCredential } from "../../auth-profiles/credential-fixtures.test-support.js";
import {
  buildAssistantFailoverSignal,
  classifyAssistantFailoverReason,
} from "../../embedded-agent-helpers/assistant-message-failures.js";
import { resolveThinkingRetry } from "../../embedded-agent-helpers/thinking.js";
import { FailoverError } from "../../failover-error.js";
import { classifyFailoverSignal } from "../../failover/classify.js";
import { resolveReplyFailoverFacts } from "../../failover/request-error-facts.js";
import { runWithModelFallback } from "../../model-fallback-runner.js";
import { resolveAgentRunErrorLifecycleFields } from "../../run-termination.js";
import { completeWithPreparedSimpleCompletionModel } from "../../simple-completion-execution.js";
import {
  buildEmbeddedRunnerAssistant,
  createMockUsage,
  makeEmbeddedRunnerAttempt,
} from "../../test-helpers/embedded-agent-runner-e2e-fixtures.js";
import { createModelFallbackConfig } from "../../test-helpers/model-fallback-config-fixture.js";
import { makeProviderModelFixture } from "../../test-helpers/provider-model-fixture.js";
import { log } from "../logger.js";
import { beginThinkingAttempt } from "../provider-prompt-state.js";
import { handleEmbeddedAssistantFailure } from "./assistant-failure.js";
import {
  createForegroundMessagesRetryFixture,
  foregroundMessagesRetryCases,
  makeAssistantFailureInput,
  rejectMessagesThinkingAttempt,
  type AssistantFailureInput,
} from "./assistant-failure.test-support.js";
import { resolveAuthProfileFailureReason } from "./auth-profile-failure-policy.js";
import { createRetryController } from "./failover-retry-controller.test-support.js";
import { resolveEmbeddedRunAttemptTerminalState } from "./terminal-outcome.js";

const providerRuntimeMocks = vi.hoisted(() => ({
  classifyProviderFailoverSignalWithPlugin: vi.fn(),
}));

vi.mock("../../../plugins/provider-failover.js", () => providerRuntimeMocks);

const CREDENTIAL_FILE_ENOENT_MESSAGE =
  "ENOENT: no such file or directory, open '/home/operator/.claude/.credentials.json'";
const INCOMPLETE_TERMINAL_STREAM_MESSAGE = "Bedrock stream ended before messageStop";

function makeExhaustedCredentialFailureInput() {
  const assistant = buildEmbeddedRunnerAssistant({
    provider: "anthropic",
    model: "mock-1",
    stopReason: "error",
    errorMessage: CREDENTIAL_FILE_ENOENT_MESSAGE,
  });
  const input = makeAssistantFailureInput(assistant);
  Object.assign(input.runInput.runParams, {
    sessionId: "session:credential-enoent",
    runId: "run:credential-enoent",
  });
  input.runInput.agentDir = "/tmp/openclaw-assistant-failure-test";
  input.runtime.attemptedThinking = new Set(["off"]);
  input.preparedRuntime.attemptAuthProfileStore = {
    version: 1,
    profiles: {
      "anthropic:p1": createApiKeyCredential("anthropic", "test-key"),
    },
  };
  input.runtime.thinkLevel = "off";
  input.runtime.lastProfileId = "anthropic:p1";
  input.getThinkLevel = () => "off";
  input.emptyErrorRetries = 3;
  input.failover.advanceAuthProfile = vi.fn(async () => true);
  input.failover.overloadProfileRotationLimit = 1;
  input.suspensionSessionId = "session:credential-enoent";
  return {
    input,
    advanceAuthProfile: input.failover.advanceAuthProfile,
    maybeMarkAuthProfileFailure: input.failover.maybeMarkAuthProfileFailure,
    traceAttempts: input.traceAttempts,
  };
}

function setAttempt(
  input: AssistantFailureInput,
  assistant: AssistantMessage,
  overrides: Parameters<typeof makeEmbeddedRunnerAttempt>[0] = {
    currentAttemptReplayMetadata: { hadPotentialSideEffects: false, replaySafe: true },
  },
) {
  const attempt = makeEmbeddedRunnerAttempt({
    lastAssistant: assistant,
    currentAttemptAssistant: assistant,
    ...overrides,
  });
  Object.assign(input.normalizedAttempt, {
    attempt,
    attemptAssistant: assistant,
    currentAttemptAssistant: assistant,
    terminalState: resolveEmbeddedRunAttemptTerminalState({ attempt, assistant }),
  });
}

function makeToolRejectionInput(model: string) {
  const fixture = makeExhaustedCredentialFailureInput();
  setAttempt(
    fixture.input,
    buildEmbeddedRunnerAssistant({
      api: "anthropic-messages",
      provider: "anthropic",
      model,
      stopReason: "error",
      errorMessage: "Provider completed tool call with malformed JSON arguments",
      content: [],
      usage: createMockUsage(640, 1329),
    }),
  );
  return fixture;
}

function expectNoRecovery(fixture: ReturnType<typeof makeExhaustedCredentialFailureInput>) {
  expect(fixture.input.preparedRuntime.maybeRefreshRuntimeAuthForAuthError).not.toHaveBeenCalled();
  expect(fixture.advanceAuthProfile).not.toHaveBeenCalled();
  expect(fixture.traceAttempts).toEqual([]);
}

function setRuntimeModel(input: AssistantFailureInput, provider: string, model: string) {
  input.preparedRuntime.provider = provider;
  input.preparedRuntime.modelId = model;
  input.preparedRuntime.model.id = model;
  input.normalizedAttempt.activeErrorContext = { provider, model };
}

function makeIdleTimeoutFailureInput(options?: { replaySafe?: boolean }) {
  const fixture = makeExhaustedCredentialFailureInput();
  const replaySafe = options?.replaySafe === true;
  const assistant = buildEmbeddedRunnerAssistant({
    provider: "anthropic",
    model: "mock-1",
    stopReason: "aborted",
  });
  const replayMetadata = {
    hadPotentialSideEffects: !replaySafe,
    replaySafe,
  };
  setAttempt(fixture.input, assistant, {
    terminal: { kind: "timeout", phase: "prompt", source: "idle" },
    toolMetas: replaySafe ? [] : [{ toolName: "write", replaySafe: false }],
    replayMetadata,
    currentAttemptReplayMetadata: replayMetadata,
  });
  fixture.input.emptyErrorRetries = 0;
  fixture.input.preparedRuntime.maybeRefreshRuntimeAuthForAuthError = vi.fn(async () => true);
  return fixture;
}

function makeTerminalStreamFailureInput(assistant: AssistantMessage) {
  const fixture = makeExhaustedCredentialFailureInput();
  const assistantText = assistant.content.find((part) => part.type === "text")?.text;
  setAttempt(fixture.input, assistant, {
    assistantTexts: assistantText ? [assistantText] : [],
    currentAttemptReplayMetadata: { hadPotentialSideEffects: false, replaySafe: true },
  });
  setRuntimeModel(fixture.input, assistant.provider, assistant.model);
  fixture.input.runtime.lastProfileId = undefined;
  fixture.input.emptyErrorRetries = 0;
  fixture.input.failover.advanceAuthProfile = vi.fn(async () => false);
  return fixture;
}

async function streamIncompleteMistralResponseOverLoopback() {
  const { streamMistral } = await import("../../../../packages/ai/src/providers/mistral.js");
  const partialText = "Safe partial answer";
  const server = http.createServer((request, response) => {
    request.resume();
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(
      `data: ${JSON.stringify({
        id: "terminal-stream-recovery-proof",
        object: "chat.completion.chunk",
        created: 1,
        model: "mistral-large-latest",
        choices: [{ index: 0, delta: { content: partialText }, finish_reason: null }],
        usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
      })}\n\n`,
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;
  const model = makeProviderModelFixture<"mistral-conversations">({
    id: "mistral-large-latest",
    name: "Mistral terminal recovery proof",
    api: "mistral-conversations",
    provider: "mistral",
    baseUrl: `http://127.0.0.1:${port}`,
    contextWindow: 128_000,
    maxTokens: 8192,
  });
  const context = {
    messages: [{ role: "user", content: "Inspect only", timestamp: 1 }],
  } satisfies Context;

  try {
    const stream = streamMistral(model, context, { apiKey: "redacted-fixture-token" });
    for await (const event of stream) {
      void event;
    }
    return { assistant: await stream.result(), partialText };
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

describe("handleEmbeddedAssistantFailure", () => {
  it.each([
    "404 model not found",
    "404 model_not_found",
    "model-not-found",
    "unknown model: mock-1",
    "models/gemini-missing is not found for API version v1beta",
    "mock-1 was retired at 2026-09-25 00:00:00 -0700 PDT (ref: synthetic-retirement)",
    "No endpoints found for synthetic/missing",
    "The model mock-1 has been deprecated.",
  ])("advances to the fallback model without rotating credentials for %s", async (errorMessage) => {
    const fixture = makeExhaustedCredentialFailureInput();
    setAttempt(fixture.input, buildEmbeddedRunnerAssistant({ stopReason: "error", errorMessage }));
    const requests: string[] = [];
    let profile = 0;
    fixture.input.failover.advanceAuthProfile = vi.fn(async () => ++profile < 3);
    const result = await runWithModelFallback({
      cfg: createModelFallbackConfig("anthropic/mock-1", ["google/mock-2"]),
      provider: "anthropic",
      model: "mock-1",
      sessionId: `session:missing-${errorMessage}`,
      skipAuthProfileRuntime: true,
      run: async (provider, model) => {
        if (provider === "anthropic") {
          for (;;) {
            requests.push(`${provider}/${model}/profile-${profile}`);
            await handleEmbeddedAssistantFailure(fixture.input);
          }
        }
        requests.push(`${provider}/${model}`);
        return "fallback complete";
      },
    });
    expect(result.result).toBe("fallback complete");
    expect(requests).toEqual(["anthropic/mock-1/profile-0", "google/mock-2"]);
    expect(fixture.input.failover.advanceAuthProfile).not.toHaveBeenCalled();
    expect(fixture.maybeMarkAuthProfileFailure).not.toHaveBeenCalled();
  });

  it.each([
    "401 unauthorized",
    "429 quota exceeded",
    "The model does not exist or you do not have access",
    "model not found for this plan",
    "404 page not found",
    "not_found_error",
    "HTTP 400 not_found_error: model: mock-1 (request_id: synthetic)",
    "unknown model: permission denied",
  ])("retains profile recovery for %s", async (errorMessage) => {
    const fixture = makeExhaustedCredentialFailureInput();
    setAttempt(fixture.input, buildEmbeddedRunnerAssistant({ stopReason: "error", errorMessage }));
    await expect(handleEmbeddedAssistantFailure(fixture.input)).resolves.toMatchObject({
      action: "retry",
    });
    expect(fixture.advanceAuthProfile).toHaveBeenCalledOnce();
  });

  it("surfaces a missing model without rotating when no fallback is configured", async () => {
    const fixture = makeExhaustedCredentialFailureInput();
    fixture.input.runInput.fallbackConfigured = false;
    setAttempt(
      fixture.input,
      buildEmbeddedRunnerAssistant({ stopReason: "error", errorMessage: "unknown model: mock-1" }),
    );
    await expect(handleEmbeddedAssistantFailure(fixture.input)).rejects.toMatchObject({
      reason: "model_not_found",
    });
    expect(fixture.advanceAuthProfile).not.toHaveBeenCalled();
    expect(fixture.maybeMarkAuthProfileFailure).not.toHaveBeenCalled();
  });

  it("shows a refused local Ollama as not responding in the reply", async () => {
    const input = makeAssistantFailureInput(
      {
        provider: "ollama",
        model: "local-test",
        content: [],
        errorMessage: "connect ECONNREFUSED",
        errorCode: "ECONNREFUSED",
        errorType: "local_daemon_connection_refused",
      },
      { fallbackConfigured: false },
    );
    input.providerOwner = {
      id: "ollama",
      classifyFailoverReason: (error) =>
        error.errorType === "local_daemon_connection_refused" ? "route_unavailable" : undefined,
    };
    const error = await runWithModelFallback({
      cfg: {},
      provider: "ollama",
      model: "local-test",
      skipAuthProfileRuntime: true,
      run: async () => {
        await handleEmbeddedAssistantFailure(input);
        throw new Error("expected the refused route to surface");
      },
    }).catch((err: unknown) => err);
    const message = formatErrorMessage(error);
    const failoverFacts = resolveReplyFailoverFacts(error, message);
    expect(
      buildExternalRunFailureReply(
        { message, error },
        {
          failoverFacts,
          failureSummary: resolveReplyFailureSummary({ error, message, facts: failoverFacts }),
        },
      ).text,
    ).toBe("Ollama isn’t responding. Check that it’s running.");
  });

  it.each([
    ["tagged tier", "unsupported_service_tier", true, true],
    ["tier without fallback", "unsupported_service_tier", false, false],
    ["untagged tier", undefined, true, false],
    ["schema", "invalid_schema", true, false],
  ] as const)(
    "handles a rejected %s without same-model retries or credential cooldown",
    async (kind, errorCode, fallbackConfigured, shouldFallback) => {
      const errorMessage =
        kind === "schema"
          ? "Tool schema is invalid."
          : "gpt-test does not support Ultrafast. Choose a supported speed.";
      const input = makeAssistantFailureInput(
        {
          provider: "openai",
          model: "gpt-test",
          content: [],
          errorMessage,
          errorCode,
          errorType: "invalid_request_error",
        },
        { fallbackConfigured, profileId: "openai:primary" },
      );
      input.failover.resolveAuthProfileFailureReason = (failoverReason, options) =>
        resolveAuthProfileFailureReason({ failoverReason, ...options });
      input.failover.advanceAuthProfile = vi.fn(async () => true);
      const run = vi.fn(async (_provider: string, model: string) => {
        if (model === "gpt-backup") {
          return "Fallback answered";
        }
        await handleEmbeddedAssistantFailure(input);
        throw new Error("Expected the rejected request to leave the current model immediately");
      });
      const result = await runWithModelFallback({
        cfg: {},
        provider: "openai",
        model: "gpt-test",
        fallbacksOverride: fallbackConfigured ? ["openai/gpt-backup"] : [],
        skipAuthProfileRuntime: true,
        run,
      }).catch((error: unknown) => error);
      expect(run.mock.calls.map(([provider, model]) => provider + "/" + model)).toEqual(
        shouldFallback ? ["openai/gpt-test", "openai/gpt-backup"] : ["openai/gpt-test"],
      );
      expect(input.emptyErrorRetries).toBe(0);
      expect(input.failover.advanceAuthProfile).not.toHaveBeenCalled();
      expect(input.failover.maybeMarkAuthProfileFailure).not.toHaveBeenCalled();
      if (shouldFallback) {
        expect(result).toMatchObject({
          outcome: "completed",
          provider: "openai",
          model: "gpt-backup",
          result: "Fallback answered",
        });
        return;
      }
      expect(result).toBeInstanceOf(FailoverError);
      expect(result).toMatchObject({ reason: "format" });
      const message = formatErrorMessage(result);
      const failoverFacts = resolveReplyFailoverFacts(result, message);
      expect(
        buildExternalRunFailureReply(
          { message, error: result },
          {
            failoverFacts,
            failureSummary: resolveReplyFailureSummary({
              error: result,
              message,
              facts: failoverFacts,
            }),
          },
        ).text,
      ).toBe(
        kind === "schema"
          ? String.raw`LLM request rejected: Tool schema is invalid\.`
          : String.raw`LLM request rejected: gpt\-test does not support Ultrafast\. Choose a supported speed\.`,
      );
    },
  );

  it.each(["none", "succeeds", "fails"] as const)(
    "surfaces model memory failure or falls back without rotating or cooling credentials (fallback=%s)",
    async (fallback) => {
      const fallbackConfigured = fallback !== "none";
      const input = makeAssistantFailureInput(
        {
          provider: "ollama",
          model: "local-test",
          content: [],
          errorMessage: "500 Internal Server Error",
          errorBody: JSON.stringify({
            error: "model requires more system memory (10.2 GiB) than is available (5.1 GiB)",
            private: "PRIVATE_MEMORY_CANARY",
          }),
        },
        { fallbackConfigured, profileId: "ollama:primary" },
      );
      input.failover.resolveAuthProfileFailureReason = (failoverReason, options) =>
        resolveAuthProfileFailureReason({ failoverReason, ...options });
      input.failover.advanceAuthProfile = vi.fn(async () => true);
      const candidates: string[] = [];
      const result = await runWithModelFallback({
        cfg: {},
        provider: "ollama",
        model: "local-test",
        fallbacksOverride: fallbackConfigured ? ["fallback/small"] : [],
        skipAuthProfileRuntime: true,
        run: async (provider, model) => {
          candidates.push(`${provider}/${model}`);
          if (provider === "fallback") {
            if (fallback === "fails") {
              throw new FailoverError("503 FALLBACK_RAW_CANARY", {
                provider,
                model,
                reason: "server_error",
                status: 503,
                userMessage: "FALLBACK_COPY_CANARY",
                providerAuthoredUserMessage: true,
              });
            }
            return "Fallback answered";
          }
          await handleEmbeddedAssistantFailure(input);
          throw new Error("Expected memory failure to leave the current model immediately");
        },
      }).catch((error: unknown) => error);
      expect(input.failover.advanceAuthProfile).not.toHaveBeenCalled();
      expect(input.failover.maybeMarkAuthProfileFailure).not.toHaveBeenCalled();
      expect(candidates).toEqual(
        fallbackConfigured ? ["ollama/local-test", "fallback/small"] : ["ollama/local-test"],
      );
      if (fallback === "succeeds") {
        expect(result).toMatchObject({
          outcome: "completed",
          provider: "fallback",
          model: "small",
          result: "Fallback answered",
        });
        return;
      }
      expect(result).toBeInstanceOf(FailoverError);
      if (!(result instanceof FailoverError)) {
        throw new Error("Expected a classified failure");
      }
      expect(result.reason).toBe(fallback === "fails" ? "server_error" : "route_unavailable");
      const reply = buildExternalRunFailureReply({ message: result.message, error: result });
      expect(reply.text).toContain("ran out of memory");
      expect(reply.text).toContain("smaller model");
      expect(reply.text).not.toMatch(/10\.2|5\.1|CANARY|Internal Server Error/);
    },
  );

  it("surfaces storage failure without replaying the run or rotating credentials", async () => {
    const fixture = makeExhaustedCredentialFailureInput();
    fixture.input.normalizedAttempt.attemptAssistant = buildEmbeddedRunnerAssistant({
      provider: "mock",
      model: "model",
      stopReason: "error",
      errorMessage: "database is locked",
    });
    fixture.input.emptyErrorRetries = 0;
    expect(await handleEmbeddedAssistantFailure(fixture.input)).toMatchObject({
      action: "proceed",
      assistantProfileFailureReason: null,
      emptyErrorRetries: 0,
      authRetryPending: false,
      lastRetryFailoverReason: null,
    });
    expect(
      fixture.input.preparedRuntime.maybeRefreshRuntimeAuthForAuthError,
    ).not.toHaveBeenCalled();
    expect(fixture.advanceAuthProfile).not.toHaveBeenCalled();
    expect(fixture.maybeMarkAuthProfileFailure).not.toHaveBeenCalled();
    expect(fixture.traceAttempts).toEqual([]);
  });
  beforeEach(() => {
    providerRuntimeMocks.classifyProviderFailoverSignalWithPlugin.mockReset();
  });

  it.each(["auth", "auth_permanent"] as const)(
    "carries %s profile failures into terminal resolution",
    async (reason) => {
      const fixture = makeExhaustedCredentialFailureInput();
      fixture.input.normalizedAttempt.attemptAssistant.provider = "openai";
      fixture.input.normalizedAttempt.attemptAssistant.model = "gpt-5.6-luna";
      fixture.input.normalizedAttempt.attemptAssistant.errorMessage = undefined;
      setRuntimeModel(fixture.input, "openai", "gpt-5.6-luna");
      fixture.input.runInput.fallbackConfigured = false;
      fixture.input.runtime.lastProfileId = undefined;
      fixture.input.failover.resolveAuthProfileFailureReason = vi.fn(() => reason);
      const outcome = await handleEmbeddedAssistantFailure(fixture.input);

      expect(outcome).toMatchObject({
        action: "proceed",
        assistantProfileFailureReason: reason,
      });
    },
  );

  it("does not renew a provider-declared permanent auth refusal", async () => {
    const fixture = makeExhaustedCredentialFailureInput();
    const assistant = buildEmbeddedRunnerAssistant({
      provider: "fixture",
      model: "fixture-model",
      stopReason: "error",
      errorMessage: "HTTP 403: OAuth client is not authorized",
      errorCode: "fixture_client_disabled",
    });
    setAttempt(fixture.input, assistant);
    setRuntimeModel(fixture.input, "fixture", "fixture-model");
    fixture.input.runInput.fallbackConfigured = false;
    fixture.input.runtime.lastProfileId = undefined;
    fixture.input.providerOwner = {
      id: "fixture",
      classifyFailoverReason: ({ code }) =>
        code === "fixture_client_disabled" ? "auth_permanent" : undefined,
    };
    fixture.input.preparedRuntime.maybeRefreshRuntimeAuthForAuthError = vi.fn(async () => true);

    const outcome = await handleEmbeddedAssistantFailure(fixture.input);

    expect(outcome).toMatchObject({ authRetryPending: false });
    expect(
      fixture.input.preparedRuntime.maybeRefreshRuntimeAuthForAuthError,
    ).not.toHaveBeenCalled();
  });

  it("uses prepared OpenRouter ownership for custom-provider billing failures", async () => {
    const fixture = makeExhaustedCredentialFailureInput();
    const provider = "custom-openrouter";
    const modelId = "anthropic/claude-sonnet-4";
    const errorMessage = "HTTP 403: API key budget limit exceeded";
    const assistant = buildEmbeddedRunnerAssistant({
      provider,
      model: modelId,
      stopReason: "error",
      errorMessage,
    });
    fixture.input.normalizedAttempt.attemptAssistant = assistant;
    fixture.input.normalizedAttempt.currentAttemptAssistant = assistant;
    setRuntimeModel(fixture.input, provider, modelId);
    fixture.input.runtime.lastProfileId = undefined;
    fixture.input.providerOwner = {
      id: "openrouter",
      classifyFailoverReason: ({ errorMessage: classifiedError }) =>
        classifiedError === errorMessage ? "billing" : undefined,
    };
    fixture.input.failover.resolveAuthProfileFailureReason = vi.fn((reason) =>
      reason === "billing" ? "billing" : null,
    );
    const outcome = await handleEmbeddedAssistantFailure(fixture.input);

    expect(outcome).toMatchObject({
      action: "retry",
      lastRetryFailoverReason: "billing",
    });
    expect(fixture.traceAttempts).toEqual([
      {
        provider,
        model: modelId,
        result: "rotate_profile",
        reason: "billing",
        stage: "assistant",
      },
    ]);
  });

  it("keeps the newly committed effort after an assistant auth refresh", async () => {
    const input = makeAssistantFailureInput(
      buildEmbeddedRunnerAssistant({
        provider: "fixture",
        model: "primary",
        stopReason: "error",
        errorMessage: "401 invalid API key",
      }),
    );
    input.runtime.thinkLevel = "high";
    input.getThinkLevel = () => "low";
    input.preparedRuntime.maybeRefreshRuntimeAuthForAuthError = vi.fn(async () => true);
    expect(await handleEmbeddedAssistantFailure(input)).toMatchObject({
      action: "retry",
      authRetryPending: true,
      thinkLevel: "low",
    });
  });

  it("uses the responding API for an effort retry after a native tool redirect", async () => {
    const model = makeProviderModelFixture({
      provider: "openai",
      id: "gpt-6.2-astra",
      api: "openai-completions",
      baseUrl: "https://api.openai.com/v1",
      reasoning: true,
      compat: { supportedReasoningEfforts: ["xhigh", "max"] },
    });
    const input = makeAssistantFailureInput({
      provider: model.provider,
      model: model.id,
      api: "openai-responses",
      errorMessage: "Unsupported reasoning_effort. Supported values are: xhigh.",
    });
    input.runtime.effectiveModel = model;
    input.runtime.attemptedThinking = new Set(["max"]);
    input.runtime.canRetryThinkingLevel = (level) => level === "xhigh" || level === "max";
    expect(await handleEmbeddedAssistantFailure(input)).toMatchObject({
      action: "retry",
      thinkLevel: "xhigh",
    });
  });

  it("skips a disallowed effort suggested by an assistant failure", async () => {
    const input = makeAssistantFailureInput(
      buildEmbeddedRunnerAssistant({
        provider: "fixture",
        model: "primary",
        stopReason: "error",
        errorMessage: 'Unsupported reasoning_effort. Supported values are: "high", "medium"',
      }),
    );
    input.runtime.attemptedThinking = new Set(["low"]);
    input.runtime.canRetryThinkingLevel = (level) => level !== "high";
    expect(await handleEmbeddedAssistantFailure(input)).toMatchObject({
      action: "retry",
      thinkLevel: "medium",
    });
  });

  it.each(foregroundMessagesRetryCases)(
    "compares foreground Messages assistant retries for $name (Gate 1 compaction excluded)",
    async ({ sentEffort, offered, allowed, retry }) => {
      const { model, assistant } = await rejectMessagesThinkingAttempt({
        sentEffort,
        offered,
        allowed,
      });
      const input = makeAssistantFailureInput(assistant);
      setAttempt(input, assistant);
      input.preparedRuntime.model = model;
      input.runtime.effectiveModel = model;
      input.runtime.thinkLevel = "off";
      input.runtime.attemptedThinking = new Set(["off"]);
      input.runtime.canRetryThinkingLevel = (level) => level === "off" || allowed.includes(level);
      input.runInput.runParams.thinkLevel = "off";

      const rejection = captureApiRejection(assistant.errorMessage, assistant);
      const receipt = Reflect.get(rejection, Symbol.for("openclaw.ai.selectedMessagesRequest"));
      expect(receipt).toMatchObject(
        sentEffort ? { thinking: "adaptive", effort: sentEffort } : { thinking: "disabled" },
      );
      expect(
        resolveThinkingRetry({
          ...rejection,
          attempted: input.runtime.attemptedThinking,
          model,
          canRetry: input.runtime.canRetryThinkingLevel,
        }),
      ).toEqual({ level: allowed[0] });

      if (retry === undefined) {
        await expect(handleEmbeddedAssistantFailure(input)).rejects.toMatchObject({
          name: "FailoverError",
          reason: "format",
          status: 400,
        });
      } else {
        await expect(handleEmbeddedAssistantFailure(input)).resolves.toMatchObject({
          action: "retry",
          thinkLevel: retry,
        });
      }
      expect(input.runInput.runParams.thinkLevel).toBe("off");
    },
  );

  it("keeps actual rejected efforts on the foreground assistant route (Gate 1 compaction excluded)", async () => {
    const allowed = ["medium", "high"] as const;
    const runId = "foreground-messages-assistant-route-history";
    const route = new Set<"off" | "medium">(["off"]);
    beginThinkingAttempt(runId, route, "off");
    const first = await rejectMessagesThinkingAttempt({
      sentEffort: "high",
      offered: ["medium"],
      allowed,
    });
    const input = makeAssistantFailureInput(first.assistant);
    setAttempt(input, first.assistant);
    input.preparedRuntime.model = first.model;
    input.runtime.effectiveModel = first.model;
    input.runtime.thinkLevel = "off";
    input.runInput.runParams.thinkLevel = "off";
    input.runtime.canRetryThinkingLevel = (level) => level === "medium" || level === "high";
    input.runtime.attemptedThinking = route;
    input.runInput.runParams.runId = runId;
    await expect(handleEmbeddedAssistantFailure(input)).resolves.toMatchObject({
      action: "retry",
      thinkLevel: "medium",
    });

    beginThinkingAttempt(runId, route, "medium");
    const second = await rejectMessagesThinkingAttempt({
      level: "medium",
      sentEffort: "medium",
      offered: ["high"],
      allowed,
    });
    setAttempt(input, second.assistant);
    input.runtime.thinkLevel = "medium";
    input.runtime.attemptedThinking.add("medium");
    await expect(handleEmbeddedAssistantFailure(input)).rejects.toMatchObject({
      name: "FailoverError",
      reason: "format",
      status: 400,
    });

    input.runtime.attemptedThinking = new Set(["medium"]);
    beginThinkingAttempt(runId, input.runtime.attemptedThinking, "medium");
    const rotated = await rejectMessagesThinkingAttempt({
      level: "medium",
      sentEffort: "medium",
      offered: ["high"],
      allowed,
    });
    setAttempt(input, rotated.assistant);
    await expect(handleEmbeddedAssistantFailure(input)).resolves.toMatchObject({
      action: "retry",
      thinkLevel: "high",
    });
    expect(input.runInput.runParams.thinkLevel).toBe("off");
  });

  it.each(["managed", "sdk", "vertex"] as const)(
    "blocks an identical serialized %s retry and can send the next distinct effort",
    async (adapter) => {
      const route = new Set<ThinkLevel>();
      const runId = "foreground-messages-" + adapter;
      const fixture = createForegroundMessagesRetryFixture({ adapter, runId, route });
      const first = await fixture.dispatch("off");
      expect(fixture.forkContext().preparedRequest?.model.id).toBe(fixture.model.id);
      const input = makeAssistantFailureInput(first);
      setAttempt(input, first);
      input.preparedRuntime.model = fixture.model;
      input.runtime.effectiveModel = fixture.model;
      input.runtime.thinkLevel = "off";
      input.runtime.attemptedThinking = route;
      input.runtime.canRetryThinkingLevel = (level) => level === "minimal" || level === "high";
      input.runInput.runParams.runId = runId;
      input.runInput.runParams.thinkLevel = "off";
      await expect(handleEmbeddedAssistantFailure(input)).resolves.toMatchObject({
        action: "retry",
        thinkLevel: "minimal",
      });

      const repeated = await fixture.dispatch("minimal");
      expect(await fixture.requests()).toEqual([{ model: fixture.model.id, effort: "low" }]);
      expect(fixture.forkContext().preparedRequest).toBeUndefined();
      expect(repeated.errorMessage).toBe(first.errorMessage);
      expect(captureApiRejection(repeated.errorMessage, repeated).status).toBe(400);
      expect(repeated.retryAfterMs).toBe(250);
      const repeatedRejection = captureApiRejection(repeated.errorMessage, repeated);
      expect(
        Reflect.get(repeatedRejection, Symbol.for("openclaw.ai.selectedProviderRequestCredential")),
      ).toBe(true);
      expect(
        Reflect.get(repeatedRejection, Symbol.for("openclaw.ai.selectedMessagesRequest")),
      ).toBeUndefined();
      setAttempt(input, repeated);
      input.runtime.thinkLevel = "minimal";
      await expect(handleEmbeddedAssistantFailure(input)).resolves.toMatchObject({
        action: "retry",
        thinkLevel: "high",
      });

      const distinct = await fixture.dispatch("high");
      expect(fixture.forkContext().preparedRequest?.model.id).toBe(fixture.model.id);
      expect(await fixture.requests()).toEqual([
        { model: fixture.model.id, effort: "low" },
        { model: fixture.model.id, effort: "high" },
      ]);
      setAttempt(input, distinct);
      input.runtime.thinkLevel = "high";
      await expect(handleEmbeddedAssistantFailure(input)).rejects.toMatchObject({
        name: "FailoverError",
        reason: "format",
        status: 400,
      });
      expect(input.runInput.runParams.thinkLevel).toBe("off");
    },
  );

  it.each(["managed", "sdk"] as const)(
    "forwards actual %s retry activity to the original caller signal",
    async (adapter) => {
      const route = new Set<ThinkLevel>();
      const runId = "foreground-messages-activity-" + adapter;
      const fixture = createForegroundMessagesRetryFixture({
        adapter,
        runId,
        route,
        offered: ["high"],
        pingOnHigh: true,
      });
      const first = await fixture.dispatch("off");
      const input = makeAssistantFailureInput(first);
      setAttempt(input, first);
      input.preparedRuntime.model = fixture.model;
      input.runtime.effectiveModel = fixture.model;
      input.runtime.thinkLevel = "off";
      input.runtime.attemptedThinking = route;
      input.runtime.canRetryThinkingLevel = (level) => level === "high";
      input.runInput.runParams.runId = runId;
      input.runInput.runParams.thinkLevel = "off";
      await expect(handleEmbeddedAssistantFailure(input)).resolves.toMatchObject({
        action: "retry",
        thinkLevel: "high",
      });

      const caller = new AbortController();
      const activity = vi.fn();
      const unsubscribe = onLlmRequestActivity(caller.signal, activity);
      try {
        const result = await fixture.dispatch("high", { signal: caller.signal });
        expect(result.errorMessage).toContain("Fixture terminal");
        expect(activity).toHaveBeenCalledWith(true, undefined);
        expect(await fixture.requests()).toEqual([
          { model: fixture.model.id, effort: "low" },
          { model: fixture.model.id, effort: "high" },
        ]);
      } finally {
        unsubscribe();
      }
    },
  );

  it("keeps cancellation ahead of a pending foreground Messages replay", async () => {
    const route = new Set<ThinkLevel>();
    const runId = "foreground-messages-abort";
    const fixture = createForegroundMessagesRetryFixture({ adapter: "sdk", runId, route });
    const first = await fixture.dispatch("off");
    const input = makeAssistantFailureInput(first);
    setAttempt(input, first);
    input.preparedRuntime.model = fixture.model;
    input.runtime.effectiveModel = fixture.model;
    input.runtime.thinkLevel = "off";
    input.runtime.attemptedThinking = route;
    input.runtime.canRetryThinkingLevel = (level) => level === "minimal";
    input.runInput.runParams.runId = runId;
    input.runInput.runParams.thinkLevel = "off";
    await expect(handleEmbeddedAssistantFailure(input)).resolves.toMatchObject({
      action: "retry",
      thinkLevel: "minimal",
    });
    const cancellation = new Error("Cancelled foreground Messages fixture");
    await expect(
      fixture.dispatch("minimal", {
        signal: AbortSignal.abort(cancellation),
      }),
    ).rejects.toBe(cancellation);
    expect(await fixture.requests()).toEqual([{ model: fixture.model.id, effort: "low" }]);
  });

  it("keeps a retry to the original endpoint after a body-preserving redirect rejection", async () => {
    const route = new Set<ThinkLevel>();
    const runId = "foreground-messages-redirect";
    const fixture = createForegroundMessagesRetryFixture({
      adapter: "managed",
      runId,
      route,
      offered: ["minimal"],
      firstResponsePath: "/redirected/messages",
    });
    const first = await fixture.dispatch("off");
    const rejection = captureApiRejection(first.errorMessage, first);
    expect(readRejectedMessagesRequest(rejection)).toMatchObject({
      effort: "low",
      canonicalProjection: true,
      dispatchKey: undefined,
    });
    const input = makeAssistantFailureInput(first);
    setAttempt(input, first);
    input.preparedRuntime.model = fixture.model;
    input.runtime.effectiveModel = fixture.model;
    input.runtime.thinkLevel = "off";
    input.runtime.attemptedThinking = route;
    input.runtime.canRetryThinkingLevel = (level) => level === "minimal";
    input.runInput.runParams.runId = runId;
    input.runInput.runParams.thinkLevel = "off";

    await expect(handleEmbeddedAssistantFailure(input)).resolves.toMatchObject({
      action: "retry",
      thinkLevel: "minimal",
    });
    const second = await fixture.dispatch("minimal");
    expect(
      readRejectedMessagesRequest(captureApiRejection(second.errorMessage, second))?.dispatchKey,
    ).toMatch(/^[a-f0-9]{64}$/);
    expect(await fixture.requests()).toEqual([
      { model: fixture.model.id, effort: "low" },
      { model: fixture.model.id, effort: "low" },
    ]);
  });

  it("does not replay a Messages rejection for a different wire model at the same endpoint", async () => {
    const route = new Set<ThinkLevel>();
    const runId = "foreground-messages-different-wire-model";
    const fixture = createForegroundMessagesRetryFixture({
      adapter: "managed",
      runId,
      route,
      offered: ["low"],
    });
    const first = await fixture.dispatch("off");
    const input = makeAssistantFailureInput(first);
    setAttempt(input, first);
    input.preparedRuntime.model = fixture.model;
    input.runtime.effectiveModel = fixture.model;
    input.runtime.thinkLevel = "off";
    input.runtime.attemptedThinking = route;
    input.runtime.canRetryThinkingLevel = (level) => level === "low";
    input.runInput.runParams.runId = runId;
    input.runInput.runParams.thinkLevel = "off";
    await expect(handleEmbeddedAssistantFailure(input)).resolves.toMatchObject({
      action: "retry",
      thinkLevel: "low",
    });
    await fixture.dispatch("low", { wireModel: "second-wire-model" });
    await fixture.dispatch("off");
    expect(await fixture.requests()).toEqual([
      { model: fixture.model.id, effort: "low" },
      { model: "second-wire-model", effort: "low" },
      { model: fixture.model.id, effort: "low" },
    ]);
  });

  it.each([{ errorCode: "server_error" }, { errorType: "overloaded_error" }])(
    "preserves normal failover for a transient assistant offer (%j)",
    async (labels) => {
      const input = makeAssistantFailureInput({
        errorMessage: "400 Unsupported reasoning_effort. Supported values are: low.",
        ...labels,
      });
      await expect(handleEmbeddedAssistantFailure(input)).rejects.toMatchObject({
        name: "FailoverError",
      });
    },
  );

  it("uses the prepared OpenAI owner for structured Responses failures", async () => {
    const fixture = makeExhaustedCredentialFailureInput();
    const assistant = buildEmbeddedRunnerAssistant({
      provider: "openai",
      model: "gpt-5.6-luna",
      stopReason: "error",
      errorMessage: "server_error: provider failed",
      errorCode: "server_error",
    });
    setAttempt(fixture.input, assistant, {});
    setRuntimeModel(fixture.input, "openai", "gpt-5.6-luna");
    fixture.input.providerOwner = {
      id: "openai",
      classifyFailoverReason: ({ code }) =>
        code?.toUpperCase() === "SERVER_ERROR" ? "server_error" : undefined,
    };

    fixture.input.runtime.lastProfileId = undefined;
    fixture.input.failover.advanceAuthProfile = vi.fn(async () => false);

    await expect(handleEmbeddedAssistantFailure(fixture.input)).rejects.toMatchObject({
      reason: "server_error",
      status: 500,
    });
  });

  it.each([PROVIDER_FAILURE_WITH_OUTPUT_ERROR_CODE, PROVIDER_POST_DISPATCH_AMBIGUITY_ERROR_CODE])(
    "does not rotate profiles or models after replay-unsafe failure %s",
    async (errorCode) => {
      const fixture = makeExhaustedCredentialFailureInput();
      fixture.input.emptyErrorRetries = 0;
      fixture.input.normalizedAttempt.attemptAssistant.errorCode = errorCode;
      fixture.input.normalizedAttempt.attemptAssistant.errorMessage = "reasoning is required";
      fixture.input.failover.resolveAuthProfileFailureReason = vi.fn(() => "timeout" as const);

      const outcome = await handleEmbeddedAssistantFailure(fixture.input);

      expect(outcome).toMatchObject({ action: "proceed", assistantProfileFailureReason: null });
      expect(fixture.advanceAuthProfile).not.toHaveBeenCalled();
      expect(fixture.maybeMarkAuthProfileFailure).not.toHaveBeenCalled();
      expect(fixture.traceAttempts).toEqual([]);
    },
  );

  it("reserves fallback time after malformed Google Interactions streams", async () => {
    const provider = "google";
    const modelId = "gemini-3-flash-preview";
    const fallback = "google/gemini-3.5-flash-lite";
    const { default: plugin } = await loadBundledPluginFacade<{
      default: OpenClawPluginDefinition;
    }>({
      pluginId: provider,
      artifactBasename: "index.js",
    });
    const { api, providers } = createCapturedPluginRegistration({ id: provider });
    plugin.register?.(api);
    const owner = providers.find((candidate) => candidate.id === provider);
    const server = http.createServer((request, response) => {
      request.resume();
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(
        'data: {"event_type":"error","error":{"code":"malformed_response","message":"The model returned a malformed response."}}\n\n',
      );
    });
    try {
      const model = makeProviderModelFixture({
        provider,
        id: modelId,
        api: "google-interactions",
        baseUrl: await listenLoopback(server),
      });
      const stream = owner?.createStreamFn?.({ provider, modelId, model });
      assert(stream);
      const context = {
        messages: [{ role: "user", content: "hello", timestamp: 0 }],
      } satisfies Context;
      const assistant = await (await stream(model, context, { apiKey: "synthetic-key" })).result();
      expect(assistant).toMatchObject({
        stopReason: "error",
        errorCode: "malformed_response",
        errorType: "google_interactions_stream_error",
      });
      vi.useFakeTimers();
      const startedAt = Date.now();
      let failure: unknown;
      let retries: boolean[] = [];
      let transientRetryCount = -1;
      let fallbackElapsedMs = -1;
      const result = await runWithModelFallback({
        cfg: createModelFallbackConfig(`${provider}/${modelId}`, [fallback]),
        provider,
        model: modelId,
        skipAuthProfileRuntime: true,
        run: async (current, id) => {
          if (id === modelId) {
            const controller = createRetryController({
              fallbackConfigured: true,
              runParams: { timeoutMs: 300_000, authProfileStateMode: "read-only" },
              runtime: {
                provider,
                modelId,
                snapshot: () => ({
                  lastProfileId: undefined,
                  pluginHarnessOwnsTransport: false,
                  agentHarness: { id: "embedded" },
                }),
              },
            });
            const classification = classifyFailoverSignal(buildAssistantFailoverSignal(assistant), {
              providerPlugin: owner,
            });
            assert(classification?.kind === "reason" && classification.reason === "timeout");
            vi.advanceTimersByTime(75_000);
            const firstRetry = controller.maybeRetryTransient(classification);
            await vi.advanceTimersByTimeAsync(75_000);
            retries = [await firstRetry, await controller.maybeRetryTransient(classification)];
            transientRetryCount = controller.transientRetryCount;
            const input = makeAssistantFailureInput(assistant);
            input.runInput.runParams.timeoutMs = 300_000;
            input.providerOwner = owner;
            input.failover = controller;
            await handleEmbeddedAssistantFailure(input).catch((error: unknown) => {
              failure = error;
              throw error;
            });
          }
          fallbackElapsedMs = Date.now() - startedAt;
          return `${current}/${id}`;
        },
      });
      expect(retries).toEqual([true, false]);
      expect(transientRetryCount).toBe(1);
      expect(failure).toBeInstanceOf(FailoverError);
      expect(failure).toMatchObject({ reason: "timeout", code: "malformed_response", status: 408 });
      expect(fallbackElapsedMs).toBe(150_000);
      expect(fallbackElapsedMs).toBeLessThan(300_000);
      expect(result.result).toBe(fallback);
    } finally {
      vi.useRealTimers();
      await closeHttpServer(server);
    }
  });

  it("recovers a real loopback Mistral partial EOF through embedded model fallback", async () => {
    const { assistant, partialText } = await streamIncompleteMistralResponseOverLoopback();
    const classification = classifyAssistantFailoverReason(assistant);
    const config = createModelFallbackConfig("mistral/mistral-large-latest", [
      "google/mock-2",
    ]) satisfies OpenClawConfig;
    const calls: string[] = [];
    let embeddedFailure: { reason: string; rawError?: string } | undefined;
    let embeddedTrace: AssistantFailureInput["traceAttempts"] = [];

    const result = await runWithModelFallback({
      cfg: config,
      provider: "mistral",
      model: "mistral-large-latest",
      sessionId: "session:mistral-terminal-recovery-proof",
      skipAuthProfileRuntime: true,
      run: async (provider, model) => {
        calls.push(`${provider}/${model}`);
        if (provider === "mistral") {
          const fixture = makeTerminalStreamFailureInput(assistant);
          embeddedTrace = fixture.traceAttempts;
          try {
            await handleEmbeddedAssistantFailure(fixture.input);
          } catch (error) {
            if (error instanceof FailoverError) {
              embeddedFailure = { reason: error.reason, rawError: error.rawError };
            }
            throw error;
          }
        }
        return "fallback complete";
      },
    });

    expect(assistant).toMatchObject({
      stopReason: "error",
      errorMessage: "Mistral stream ended without a terminal finish reason",
    });
    expect(assistant.content).toContainEqual({ type: "text", text: partialText });
    expect(classification).toBe("timeout");
    expect(embeddedFailure).toEqual({
      reason: "timeout",
      rawError: "Mistral stream ended without a terminal finish reason",
    });
    expect(embeddedTrace).toEqual([
      {
        provider: "mistral",
        model: "mistral-large-latest",
        result: "timeout",
        reason: "timeout",
        stage: "assistant",
        status: 408,
      },
    ]);
    expect(calls).toEqual(["mistral/mistral-large-latest", "google/mock-2"]);
    expect(result.result).toBe("fallback complete");
    expect(result.result).not.toContain(partialText);
  });

  it("closes every failover retry after an idle timeout commits a write", async () => {
    const fixture = makeIdleTimeoutFailureInput();

    const outcome = await handleEmbeddedAssistantFailure(fixture.input);

    expect(outcome.action).toBe("proceed");
    expectNoRecovery(fixture);
  });

  it.each([
    ["prompt", false, { timeoutPhase: "provider", providerStarted: false }],
    ["compaction", true, { providerStarted: true }],
  ] as const)(
    "preserves canonical provider-start attribution through %s idle-timeout fallback",
    async (phase, providerStarted, expectedTimeout) => {
      const fixture = makeIdleTimeoutFailureInput({ replaySafe: true });
      fixture.input.normalizedAttempt.attempt.terminal = { kind: "timeout", phase, source: "idle" };
      fixture.input.normalizedAttempt.attempt.promptTimeoutOutcome = { providerStarted };
      fixture.input.failover = { ...fixture.input.failover, transientRetryCount: 6 };
      fixture.input.normalizedAttempt.terminalState = resolveEmbeddedRunAttemptTerminalState({
        attempt: fixture.input.normalizedAttempt.attempt,
        assistant: fixture.input.normalizedAttempt.currentAttemptAssistant,
      });
      fixture.input.preparedRuntime.maybeRefreshRuntimeAuthForAuthError = vi.fn(async () => false);
      fixture.input.failover.advanceAuthProfile = vi.fn(async () => false);

      expect(fixture.input.normalizedAttempt.terminalState.outcome).toMatchObject({
        status: "timeout",
        reason: "hard_timeout",
        ...expectedTimeout,
      });

      const failure = await handleEmbeddedAssistantFailure(fixture.input).catch(
        (error: unknown) => error,
      );

      expect(failure).toBeInstanceOf(FailoverError);
      expect(fixture.input.failover.advanceAuthProfile).toHaveBeenCalledOnce();
      expect(failure).toMatchObject({ timeout: { ...expectedTimeout, retryCount: 6 } });
      const lifecycleFields = resolveAgentRunErrorLifecycleFields(failure, undefined);
      expect(lifecycleFields).toEqual({ stopReason: "timeout", ...expectedTimeout });
      expect(
        buildAgentRunTerminalOutcomeFromLifecycleEvent({
          phase: "error",
          data: lifecycleFields,
        }).reason,
      ).toBe("hard_timeout");
    },
  );

  it.each(["HTTP 429 Too Many Requests", INCOMPLETE_TERMINAL_STREAM_MESSAGE])(
    "does not route a caller timeout with %s through failover",
    async (errorMessage) => {
      const fixture = makeExhaustedCredentialFailureInput();
      const assistant = buildEmbeddedRunnerAssistant({
        stopReason: "error",
        errorMessage,
      });
      setAttempt(fixture.input, assistant, {
        terminal: { kind: "timeout", phase: "prompt", source: "external" },
        currentAttemptReplayMetadata: { hadPotentialSideEffects: false, replaySafe: true },
      });
      fixture.input.emptyErrorRetries = 0;
      fixture.input.preparedRuntime.maybeRefreshRuntimeAuthForAuthError = vi.fn(async () => true);

      const outcome = await handleEmbeddedAssistantFailure(fixture.input);

      expect(outcome.action).toBe("proceed");
      expectNoRecovery(fixture);
    },
  );

  it("retries a replay-safe reasoning-only assistant error before failover", async () => {
    const fixture = makeExhaustedCredentialFailureInput();
    const assistant = buildEmbeddedRunnerAssistant({
      provider: "openai",
      model: "gpt-5.6-luna",
      stopReason: "error",
      errorMessage: "provider failed after emitting reasoning",
      content: [
        {
          type: "thinking",
          thinking: "internal reasoning",
          thinkingSignature: JSON.stringify({ id: "rs_error_turn", type: "reasoning" }),
        },
      ],
    });
    setAttempt(fixture.input, assistant);
    fixture.input.emptyErrorRetries = 0;
    fixture.input.preparedRuntime.maybeRefreshRuntimeAuthForAuthError = vi.fn(async () => true);

    const outcome = await handleEmbeddedAssistantFailure(fixture.input);

    expect(outcome).toMatchObject({
      action: "retry",
      emptyErrorRetries: 1,
    });
    expectNoRecovery(fixture);
  });

  const blankFailure = (errorMessage: string) =>
    buildEmbeddedRunnerAssistant({
      api: "github-copilot",
      provider: "anthropic",
      model: "mock-1",
      stopReason: "error",
      errorMessage,
      content: [{ type: "text", text: "" }],
      usage: createMockUsage(0, 0),
    });

  it("retries a blank runtime failure and advances to fallback when its budget is spent", async () => {
    const fixture = makeExhaustedCredentialFailureInput();
    const assistant = blankFailure("No API provider registered for api: github-copilot");
    setAttempt(fixture.input, assistant);
    fixture.input.emptyErrorRetries = 0;

    await expect(handleEmbeddedAssistantFailure(fixture.input)).resolves.toMatchObject({
      action: "retry",
      emptyErrorRetries: 1,
    });

    fixture.input.emptyErrorRetries = 3;
    await expect(handleEmbeddedAssistantFailure(fixture.input)).rejects.toMatchObject({
      reason: "unknown",
      provider: "anthropic",
      model: "mock-1",
      rawError: assistant.errorMessage,
    });
    expect(fixture.advanceAuthProfile).not.toHaveBeenCalled();
  });

  it("moves a failed history summary to the fallback without retrying it", async () => {
    const fixture = makeExhaustedCredentialFailureInput();
    setAttempt(fixture.input, blankFailure(HISTORY_SUMMARY_FAILED_MESSAGE));
    fixture.input.emptyErrorRetries = 0;

    await expect(handleEmbeddedAssistantFailure(fixture.input)).rejects.toMatchObject({
      reason: "unknown",
      rawError: HISTORY_SUMMARY_FAILED_MESSAGE,
    });

    fixture.input.runInput.fallbackConfigured = false;
    await expect(handleEmbeddedAssistantFailure(fixture.input)).resolves.toMatchObject({
      action: "proceed",
      emptyErrorRetries: 0,
    });
  });

  it.each([
    ["retries discarded content", 0, true, "claude-opus-5", true],
    ["surfaces the exhausted rejection", 3, false, "claude-opus-5", true],
    ["falls back after exhausting retries", 3, true, "mock-1", false],
  ] as const)(
    "%s for a pre-dispatch tool-call rejection",
    async (_name, retries, fallback, model, refresh) => {
      const fixture = makeToolRejectionInput(model);
      fixture.input.emptyErrorRetries = retries;
      fixture.input.runInput.fallbackConfigured = fallback;
      if (refresh) {
        fixture.input.preparedRuntime.maybeRefreshRuntimeAuthForAuthError = vi.fn(async () => true);
      }
      if (retries === 0) {
        expect(await handleEmbeddedAssistantFailure(fixture.input)).toMatchObject({
          action: "retry",
          emptyErrorRetries: 1,
        });
        expectNoRecovery(fixture);
      } else if (!fallback) {
        expect(await handleEmbeddedAssistantFailure(fixture.input)).toMatchObject({
          action: "proceed",
          emptyErrorRetries: 3,
        });
      } else {
        await expect(handleEmbeddedAssistantFailure(fixture.input)).rejects.toMatchObject({
          reason: "unknown",
          provider: "anthropic",
          model: "mock-1",
          rawError: "Provider completed tool call with malformed JSON arguments",
        });
        expect(fixture.advanceAuthProfile).not.toHaveBeenCalled();
        expect(fixture.traceAttempts).toEqual([
          {
            provider: "anthropic",
            model: "mock-1",
            result: "fallback_model",
            reason: "unknown",
            stage: "assistant",
          },
        ]);
      }
    },
  );

  it("does not cache an exact credential-file failure from a fallback candidate", async () => {
    await withEnvAsync({ OPENCLAW_FALLBACK_SKIP_TTL_MS: "60000" }, async () => {
      const config = createModelFallbackConfig("openai/mock-0", [
        "anthropic/mock-1",
        "groq/mock-2",
      ]) satisfies OpenClawConfig;
      const calls: string[] = [];
      const run = async (provider: string, model: string) => {
        calls.push(`${provider}/${model}`);
        if (provider === "openai") {
          throw new FailoverError("primary rate limited", {
            provider,
            model,
            reason: "rate_limit",
          });
        }
        if (provider === "anthropic") {
          await handleEmbeddedAssistantFailure(makeExhaustedCredentialFailureInput().input);
        }
        return "ok";
      };

      for (let turn = 0; turn < 2; turn += 1) {
        const result = await runWithModelFallback({
          cfg: config,
          provider: "openai",
          model: "mock-0",
          sessionId: "session:credential-enoent-no-skip",
          skipAuthProfileRuntime: true,
          run,
        });
        expect(result.result).toBe("ok");
      }

      expect(calls).toEqual([
        "openai/mock-0",
        "anthropic/mock-1",
        "groq/mock-2",
        "openai/mock-0",
        "anthropic/mock-1",
        "groq/mock-2",
      ]);
    });
  });
});

describe("assistant failure fallback guards", () => {
  beforeEach(() => {
    providerRuntimeMocks.classifyProviderFailoverSignalWithPlugin.mockReset();
  });

  const degradedMessage =
    "Function id '00000000-0000-4000-8000-000000000001': DEGRADED function cannot be invoked";
  it.each([
    ["nvidia", { detail: degradedMessage }, true, false],
    ["nvidia", { detail: degradedMessage }, true, true],
    [
      "nvidia",
      { detail: "Invalid schema for function 'lookup': parameters must be an object" },
      false,
      false,
    ],
    ["nvidia", { detail: `Invalid value "${degradedMessage}" for parameter 'mode'` }, false, false],
    ["nvidia", { error: { code: "unknown_parameter", detail: degradedMessage } }, false, false],
    ["nvidia", { error: { type: "invalid_request_error", detail: degradedMessage } }, false, false],
    ["nvidia", { error: { detail: degradedMessage, param: "mode" } }, false, false],
    [
      "nvidia",
      { error: { message: JSON.stringify({ detail: degradedMessage }), param: "mode" } },
      false,
      false,
    ],
    [
      "nvidia",
      {
        error: {
          message: "Unknown parameter",
          param: `400 ${JSON.stringify({ detail: degradedMessage })}`,
        },
      },
      false,
      false,
    ],
    ["openai", { detail: degradedMessage }, false, false],
  ] as const)(
    "handles %s HTTP 400: %j (fallback=%s, simple=%s)",
    async (provider, body, shouldFallback, simple) => {
      const { default: plugin } = await loadBundledPluginFacade<{
        default: OpenClawPluginDefinition;
      }>({ pluginId: "nvidia", artifactBasename: "index.js" });
      const { api, providers } = createCapturedPluginRegistration({ id: "nvidia" });
      plugin.register?.(api);
      const server = http.createServer((request, response) => {
        request.resume();
        response.writeHead(400, {
          "content-type": "application/problem+json",
          ...(simple ? { "retry-after": "1" } : {}),
        });
        response.end(JSON.stringify({ title: "Bad Request", status: 400, ...body }));
      });
      try {
        const model = makeProviderModelFixture<"openai-completions">({
          provider,
          id: simple
            ? "nvidia/nemotron-3.5-lightning-30b-a3b"
            : "nvidia/nemotron-3-ultra-550b-a55b",
          api: "openai-completions",
          baseUrl: await listenLoopback(server),
        });
        const owner = providers.find((candidate) => candidate.id === provider);
        const context: Context = {
          messages: [{ role: "user", content: "Hello", timestamp: 0 }],
        };
        let assistant: AssistantMessage | undefined;
        if (simple) {
          assistant = await completeWithPreparedSimpleCompletionModel({
            model,
            auth: { apiKey: "synthetic-key", mode: "api-key", source: "test" },
            cfg: { plugins: { allow: ["nvidia"] } },
            context,
          });
          expect(assistant.retryAfterMs).toBe(1_000);
        } else {
          const base = createOpenClawTransportStreamFnForModel(model);
          assert(base);
          const stream =
            owner?.wrapStreamFn?.({
              provider,
              modelId: model.id,
              model,
              sourceApi: model.api,
              streamFn: base,
            }) ?? base;
          const response = await stream(model, context, { apiKey: "synthetic-key" });
          for await (const event of response) {
            if (event.type === "error") {
              assistant = event.error;
            }
          }
        }
        assert(assistant);
        const input = makeAssistantFailureInput(assistant);
        input.providerOwner = owner;
        const run = vi.fn(async (current: string) => {
          if (current === "google") {
            return "Fallback answered";
          }
          await handleEmbeddedAssistantFailure(input);
          throw new Error("Expected the failed request to leave the current model");
        });
        const result = await runWithModelFallback({
          cfg: createModelFallbackConfig(`${provider}/${model.id}`, ["google/fallback-model"]),
          provider,
          model: model.id,
          skipAuthProfileRuntime: true,
          run,
        }).catch((error: unknown) => error);
        if (shouldFallback) {
          expect(result).toMatchObject({
            outcome: "completed",
            result: "Fallback answered",
            attempts: [{ provider, reason: "server_error", status: 400 }],
          });
        } else {
          expect(result).toBeInstanceOf(FailoverError);
          expect(result).toMatchObject({
            reason: "format",
            status: 400,
            code: "error" in body && "code" in body.error ? body.error.code : "400",
          });
          expect(run).toHaveBeenCalledOnce();
        }
      } finally {
        await closeHttpServer(server);
      }
    },
  );

  it.each(["Model is not cached at", "Model file is damaged or incomplete at"])(
    "surfaces llama.cpp cache repair once without empty-error retries: %s",
    async (problem) => {
      const { default: plugin } = await loadBundledPluginFacade<{
        default: OpenClawPluginDefinition;
      }>({ pluginId: "llama-cpp", artifactBasename: "index.js" });
      const { api, providers } = createCapturedPluginRegistration({ id: "llama-cpp" });
      plugin.register?.(api);
      const errorMessage =
        `${problem} /models/chat.gguf. ` +
        "Run openclaw models auth login --provider llama-cpp --method local to download and verify the model.";
      const input = makeAssistantFailureInput(
        {
          provider: "llama-cpp",
          model: "qwen3.5-4b-q4_k_m",
          content: [],
          errorMessage,
        },
        { fallbackConfigured: false },
      );
      input.providerOwner = providers.find((provider) => provider.id === "llama-cpp");
      expect(input.providerOwner).toBeDefined();
      providerRuntimeMocks.classifyProviderFailoverSignalWithPlugin.mockImplementation(
        ({ context }) => input.providerOwner?.classifyFailoverReason?.(context),
      );
      await expect(handleEmbeddedAssistantFailure(input)).rejects.toMatchObject({
        reason: "model_not_found",
        userMessage: errorMessage,
        providerAuthoredUserMessage: true,
      });
      expect(input.traceAttempts).toEqual([
        {
          provider: "llama-cpp",
          model: "qwen3.5-4b-q4_k_m",
          result: "error",
          reason: "model_not_found",
          stage: "assistant",
          status: 404,
        },
      ]);
      expect(input.preparedRuntime.maybeRefreshRuntimeAuthForAuthError).not.toHaveBeenCalled();
      expect(input.failover.maybeMarkAuthProfileFailure).not.toHaveBeenCalled();
    },
  );

  async function failureFor(input: AssistantFailureInput): Promise<FailoverError> {
    const failure: unknown = await handleEmbeddedAssistantFailure(input).catch(
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(FailoverError);
    if (!(failure instanceof FailoverError)) {
      throw new Error("Expected an assistant failover error");
    }
    return failure;
  }

  it("keeps a provider abort retryable without turning the formatted reply into HTTP 408", async () => {
    const input = makeAssistantFailureInput({
      errorMessage: "This operation was aborted",
      content: [],
    });
    const failure = await failureFor(input);
    expect(failure.reason).toBe("timeout");
    expect(failure.status).toBeUndefined();
  });

  it.each([
    { errorMessage: "Model prompt projection lost its canonical user turn" },
    { errorMessage: "Request rejected by content policy", errorType: "invalid_request_error" },
  ])("stops unchanged retries and model fallback for $errorMessage", async (fields) => {
    let attempts = 0;
    const run = vi.fn(async () => {
      const input = makeAssistantFailureInput({ ...fields, content: [] });
      for (;;) {
        attempts++;
        const outcome = await handleEmbeddedAssistantFailure(input);
        if (outcome.action !== "retry") {
          throw new Error("failure was not surfaced");
        }
        input.emptyErrorRetries = outcome.emptyErrorRetries;
      }
    });
    await expect(
      runWithModelFallback({
        cfg: undefined,
        provider: "anthropic",
        model: "test-model",
        manifestPlugins: [],
        fallbacksOverride: ["openai/fixture-next", "groq/fixture-last"],
        skipAuthProfileRuntime: true,
        run,
      }),
    ).rejects.toThrow();
    expect(run).toHaveBeenCalledOnce();
    expect(attempts).toBe(1);
  });
  it("preserves redacted plugin copy or generic advice at the overload cap", async () => {
    for (const copy of [
      "Contact support. api_key=sk-fixture1234567890abcdefghijklmnop",
      undefined,
    ]) {
      const input = makeAssistantFailureInput({ errorMessage: "HTTP 503 overloaded" });
      input.overloadProfileRotations = 1;
      input.failover.overloadProfileRotationLimit = 1;
      input.providerOwner = { id: "fixture", formatUserFacingError: () => copy };
      const failure = await failureFor(input);
      expect(failure).toMatchObject({ reason: "overloaded", status: 503 });
      expect(input.failover.advanceAuthProfile).not.toHaveBeenCalled();
      expect(failure.message).toBe(
        "The AI service is temporarily overloaded. Please try again in a moment.",
      );
      if (copy) {
        expect(failure.userMessage).toEqual(expect.stringContaining("Contact support."));
        expect(failure.userMessage).not.toContain("sk-fixture1234567890abcdefghijklmnop");
      } else {
        expect(failure.userMessage).toBeUndefined();
      }
    }
  });
  it("preserves billing failures when bookkeeping rejects=true", async () => {
    using warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    const input = makeAssistantFailureInput({ errorMessage: "credit balance is too low" });
    input.failover.resolveAuthProfileFailureReason = () => "billing";
    input.failover.maybeMarkAuthProfileFailure = vi.fn(async () => {
      throw new Error("storage unavailable");
    });
    expect(await failureFor(input)).toMatchObject({ reason: "billing", status: 402 });
    expect(warn).toHaveBeenCalledWith("profile failure mark failed: Error: storage unavailable");
  });
  it("keeps provider Error failures visible to realtime voice", async () => {
    const error = new Error("provider connection failed"),
      signal = new AbortController().signal;
    const input = makeAssistantFailureInput({ errorMessage: error.message });
    Object.assign(input.normalizedAttempt.attemptAssistant, projectProviderError(error, signal));
    input.normalizedAttempt.attemptAssistant.content = [];
    input.emptyErrorRetries = 3;
    const failure = await failureFor(input);
    expect(failure.rawError).toBe(error.message);
    expect(buildRealtimeVoiceAgentErrorProviderResult(failure)).toEqual({ error: failure.message });
    expect(signal.aborted).toBe(false);
  });
});
