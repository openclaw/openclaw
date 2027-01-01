import { performance } from "node:perf_hooks";
import { beforeEach, expect, it, vi } from "vitest";
import {
  isolatedAssistant,
  isolatedCompletionMocks as mocks,
  isolatedErrorReply,
  isolatedReply,
  registerIsolatedHarness,
  resetIsolatedCompletionTestState,
} from "../../agents/isolated-completion.test-support.js";
import { PROVIDER_FAILURE_WITH_OUTPUT_ERROR_CODE } from "../../llm/types.js";
import type { LlmIsolatedAgentRuntimeCompleteParams } from "./runtime-llm.types.js";

const classifyProviderFailure = vi.hoisted(() => vi.fn());
vi.mock("../provider-failover.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../provider-failover.js")>()),
  classifyProviderFailoverSignalWithPlugin: classifyProviderFailure,
}));

const { getPluginRuntimeGenerationRegistry } = await import("./generation-state.js");
const { createTestOperatorAuthority } =
  await import("../../agents/admitted-run-context.test-support.js");
const { withGatewayToolCallerIdentity } =
  await import("../../agents/tools/gateway-caller-context.js");
const { makeConfiguredModel } = await import("../../agents/test-helpers/provider-model-fixture.js");
const { recordModelFallbackStop } = await import("../../agents/model-fallback-stop.js");
const rateLimits = await import("../../llm/provider-rate-limit.js");
const { createCliExitFailoverError } = await import("../../agents/cli-runner/exit-error.js");
const { createRuntimeLlm } = await import("./runtime-llm.runtime.js");
const { withPluginRuntimePluginScope } = await import("./gateway-request-scope.js");
const primary = "anthropic/claude-opus-5-5";
const backup = "openai/gpt-test";
const harness = vi.fn(async () => isolatedReply("backup report"));

function weeklyLimit() {
  return createCliExitFailoverError({
    context: { provider: "claude-cli", model: "claude-opus-5-5" },
    candidates: ["You've hit your weekly limit · resets Dec 18 at 2am (UTC)"],
    retryEmptyFailure: false,
  });
}

beforeEach(() => {
  resetIsolatedCompletionTestState();
  mocks.runCliAgent.mockReset();
  classifyProviderFailure.mockReset();
  harness.mockReset().mockImplementation(async () => isolatedReply("backup report"));
  mocks.resolveCliRuntimeExecutionProvider.mockReturnValueOnce("claude-cli");
  registerIsolatedHarness({ id: "openclaw", runIsolatedCompletionV2: harness });
});

function complete(
  overrides: Partial<LlmIsolatedAgentRuntimeCompleteParams> = {},
  allowedCompletionModels = [primary, backup],
) {
  const llm = createRuntimeLlm({
    getConfig: () => ({
      agents: { defaults: { model: { primary, fallbacks: [backup] }, utilityModel: primary } },
      models: {
        providers: {
          anthropic: {
            baseUrl: "https://provider.invalid",
            api: "anthropic-messages",
            models: [makeConfiguredModel({ id: "claude-opus-5-5" })],
          },
        },
      },
      plugins: {
        entries: {
          reports: {
            llm: {
              allowedCompletionModels,
              allowModelOverride: true,
              allowedModels: [primary],
              allowAuthProfileOverride: true,
            },
          },
        },
      },
    }),
    authority: { allowComplete: true },
  });
  return withPluginRuntimePluginScope({ pluginId: "reports" }, () =>
    llm.complete({
      messages: [{ role: "user", content: "Return JSON" }],
      execution: { mode: "isolated-agent-runtime" },
      ...overrides,
    }),
  );
}

it("keeps a healthy isolated primary first despite a shared transport limit", async () => {
  using clock = vi.spyOn(performance, "now");
  clock.mockReturnValue(0);
  using gate = vi.spyOn(rateLimits, "getProviderRateLimitState");
  gate.mockReturnValueOnce({ retryAt: Date.now() + 1000, expiresAt: Date.now() + 2000 });
  mocks.runCliAgent.mockResolvedValueOnce({ payloads: [{ text: "primary report" }] });
  const answer = await complete();
  expect(answer).toMatchObject({ text: "primary report", provider: "anthropic" });
  expect(mocks.runCliAgent).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      requesterModel: { provider: "anthropic", model: "claude-opus-5-5" },
    }),
  );
  expect(harness).not.toHaveBeenCalled();
});

it("uses the remaining isolated budget on the authorized backup after a CLI weekly limit", async () => {
  using clock = vi.spyOn(performance, "now");
  clock.mockReturnValue(0);
  mocks.runCliAgent.mockImplementationOnce(async () => {
    clock.mockReturnValue(400);
    throw weeklyLimit();
  });
  const result = await complete({ execution: { mode: "isolated-agent-runtime", timeoutMs: 1000 } });
  expect(mocks.runCliAgent).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ provider: "claude-cli", model: "claude-opus-5-5" }),
  );
  expect(result).toMatchObject({
    text: "backup report",
    provider: "openai",
    model: "gpt-test",
    execution: { mode: "isolated-agent-runtime", owner: { kind: "harness", id: "openclaw" } },
  });
  expect(harness).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      provider: "openai",
      modelId: "gpt-test",
      prompt: "Return JSON",
      timeoutMs: 600,
    }),
  );
});

it("stops at the original deadline even if the CLI reports a weekly limit", async () => {
  using clock = vi.spyOn(performance, "now");
  clock.mockReturnValue(0);
  mocks.runCliAgent.mockImplementationOnce(async () => {
    clock.mockReturnValue(1000);
    throw weeklyLimit();
  });
  await expect(
    complete({ execution: { mode: "isolated-agent-runtime", timeoutMs: 1000 } }),
  ).rejects.toMatchObject({ code: "LLM_COMPLETION_TIMEOUT" });
  expect(harness).not.toHaveBeenCalled();
});

it("keeps one operator grant across fresh isolated CLI sessions", async () => {
  const operatorAuthority = createTestOperatorAuthority({
    profileId: "reporter",
    scopes: ["operator.write"],
  });
  mocks.resolveCliRuntimeExecutionProvider.mockReturnValueOnce("backup-cli");
  mocks.runCliAgent.mockImplementation(async ({ preparedRunAdmission, provider }) => {
    expect(preparedRunAdmission.readOperatorAuthority?.()).toBe(operatorAuthority);
    if (provider === "claude-cli") {
      throw weeklyLimit();
    }
    return { payloads: [{ text: "backup CLI report" }] };
  });
  await expect(
    withGatewayToolCallerIdentity(
      { agentId: "main", sessionKey: "agent:main:reports", operatorAuthority },
      () => complete(),
    ),
  ).resolves.toMatchObject({ text: "backup CLI report" });
  expect(mocks.runCliAgent).toHaveBeenCalledTimes(2);
  expect(mocks.runCliAgent.mock.calls[0]?.[0].sessionId).not.toBe(
    mocks.runCliAgent.mock.calls[1]?.[0].sessionId,
  );
});

it("honors the CLI's terminal stop even on a typed weekly limit", async () => {
  const error = weeklyLimit();
  recordModelFallbackStop(error);
  mocks.runCliAgent.mockRejectedValueOnce(error);
  await expect(complete()).rejects.toMatchObject({ code: "LLM_COMPLETION_FAILED", cause: error });
  expect(harness).not.toHaveBeenCalled();
});

it("keeps an explicit supported reasoning level on the backup", async () => {
  mocks.runCliAgent.mockRejectedValueOnce(weeklyLimit());
  await complete({ reasoning: "high" });
  expect(harness).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ thinkLevel: "high" }));
});

it("checks the plugin completion allowlist before contacting a backup", async () => {
  mocks.runCliAgent.mockRejectedValueOnce(weeklyLimit());
  await expect(complete({}, [primary])).rejects.toMatchObject({
    code: "LLM_COMPLETION_NOT_AUTHORIZED",
  });
  expect(mocks.runCliAgent).toHaveBeenCalledOnce();
  expect(harness).not.toHaveBeenCalled();
});

it.each([
  { model: primary },
  { useUtilityModel: true },
  { execution: { mode: "isolated-agent-runtime", authProfileId: "anthropic:work" } },
] as const)("does not retry a pinned request %j", async (request) => {
  mocks.runCliAgent.mockRejectedValueOnce(weeklyLimit());
  await expect(complete(request)).rejects.toMatchObject({ code: "LLM_COMPLETION_FAILED" });
  expect(mocks.runCliAgent).toHaveBeenCalledOnce();
  expect(harness).not.toHaveBeenCalled();
});

it.each([
  [new Error("429 rate limit exceeded"), "LLM_COMPLETION_FAILED"],
  ["429 rate limit exceeded", "LLM_COMPLETION_FAILED"],
  [
    Object.assign(new Error("429 rate limit exceeded"), { code: "output-rejected" }),
    "LLM_COMPLETION_OUTPUT_REJECTED",
  ],
] as const)("does not retry quota text in %j", async (error, code) => {
  mocks.runCliAgent.mockRejectedValueOnce(error);
  await expect(complete()).rejects.toMatchObject({ code, cause: error });
  expect(harness).not.toHaveBeenCalled();
});

it("does not start the backup after cancellation", async () => {
  const controller = new AbortController();
  mocks.runCliAgent.mockImplementationOnce(async () => {
    controller.abort();
    throw weeklyLimit();
  });
  await expect(complete({ signal: controller.signal })).rejects.toMatchObject({
    code: "LLM_COMPLETION_ABORTED",
  });
  expect(harness).not.toHaveBeenCalled();
});

it.each([
  "429 Too many requests",
  "You have hit your ChatGPT usage limit. Try again in 120 minutes.",
])(
  "uses the backup within the remaining budget after a live harness reply: %s",
  async (message) => {
    mocks.resolveCliRuntimeExecutionProvider.mockReset();
    using clock = vi.spyOn(performance, "now");
    clock.mockReturnValue(0);
    harness.mockImplementationOnce(async () => {
      clock.mockReturnValue(400);
      return isolatedErrorReply(message);
    });
    await expect(
      complete({ execution: { mode: "isolated-agent-runtime", timeoutMs: 1000 } }),
    ).resolves.toMatchObject({ text: "backup report", provider: "openai", model: "gpt-test" });
    expect(harness).toHaveBeenCalledTimes(2);
    expect(harness).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ provider: "anthropic", modelId: "claude-opus-5-5" }),
    );
    expect(harness).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ provider: "openai", modelId: "gpt-test", timeoutMs: 600 }),
    );
  },
);

it("keeps the primary's retry guidance after every model returns a live rate limit", async () => {
  mocks.resolveCliRuntimeExecutionProvider.mockReset();
  harness
    .mockResolvedValueOnce(isolatedErrorReply("429 primary limit; Retry-After: 30 seconds"))
    .mockResolvedValueOnce(isolatedErrorReply("429 backup limit; Retry-After: 60 seconds"));
  await expect(complete()).rejects.toMatchObject({
    code: "LLM_COMPLETION_OUTPUT_REJECTED",
    message: "429 primary limit; Retry-After: 30 seconds",
  });
  expect(harness).toHaveBeenCalledTimes(2);
});

it("keeps the primary's retry guidance when only the backup's plugin recognizes its limit", async () => {
  mocks.resolveCliRuntimeExecutionProvider.mockReset();
  classifyProviderFailure.mockImplementation(({ context }) =>
    context.errorType === "rate_limit_error" && getPluginRuntimeGenerationRegistry()
      ? "rate_limit"
      : undefined,
  );
  harness
    .mockResolvedValueOnce(isolatedErrorReply("429 primary limit; Retry-After: 30 seconds"))
    .mockResolvedValueOnce({
      assistant: { ...isolatedAssistant([], "error"), errorType: "rate_limit_error" },
    });
  await expect(complete()).rejects.toMatchObject({
    code: "LLM_COMPLETION_OUTPUT_REJECTED",
    message: "429 primary limit; Retry-After: 30 seconds",
  });
  expect(harness).toHaveBeenCalledTimes(2);
});

it("keeps the backup's live rate limit after a CLI weekly limit", async () => {
  mocks.runCliAgent.mockRejectedValueOnce(weeklyLimit());
  harness.mockResolvedValueOnce(isolatedErrorReply("429 backup limit; Retry-After: 60 seconds"));
  await expect(complete()).rejects.toMatchObject({
    code: "LLM_COMPLETION_OUTPUT_REJECTED",
    message: "429 backup limit; Retry-After: 60 seconds",
  });
  expect(harness).toHaveBeenCalledOnce();
});

it("keeps a CLI backup's terminal stop after a live primary rate limit", async () => {
  mocks.resolveCliRuntimeExecutionProvider
    .mockReset()
    .mockReturnValueOnce(undefined)
    .mockReturnValueOnce("backup-cli");
  harness.mockResolvedValueOnce(isolatedErrorReply("429 primary limit; Retry-After: 30 seconds"));
  const error = weeklyLimit();
  recordModelFallbackStop(error);
  mocks.runCliAgent.mockRejectedValueOnce(error);
  await expect(complete()).rejects.toMatchObject({ code: "LLM_COMPLETION_FAILED", cause: error });
  expect(harness).toHaveBeenCalledOnce();
  expect(mocks.runCliAgent).toHaveBeenCalledOnce();
});

it("reports the backup's own failure after a live primary rate limit", async () => {
  mocks.resolveCliRuntimeExecutionProvider.mockReset();
  harness
    .mockResolvedValueOnce(isolatedErrorReply("429 primary limit"))
    .mockResolvedValueOnce(isolatedErrorReply("403 Permission denied"));
  await expect(complete()).rejects.toMatchObject({
    code: "LLM_COMPLETION_OUTPUT_REJECTED",
    message: "403 Permission denied",
  });
  expect(harness).toHaveBeenCalledTimes(2);
});

it.each(["tool", "terminal", "authorization", "unknown"] as const)(
  "does not use the backup after a rejected %s reply",
  async (kind) => {
    mocks.resolveCliRuntimeExecutionProvider.mockReset();
    const assistant = isolatedAssistant(
      kind === "tool" ? [{ type: "toolCall", id: "call-1", name: "write", arguments: {} }] : [],
      "error",
    );
    assistant.errorMessage =
      kind === "authorization"
        ? "403 Permission denied"
        : kind === "unknown"
          ? "Unknown failure"
          : "429 Too many requests";
    if (kind === "terminal") {
      assistant.errorCode = PROVIDER_FAILURE_WITH_OUTPUT_ERROR_CODE;
    }
    harness.mockResolvedValueOnce({ assistant });
    await expect(complete()).rejects.toMatchObject({
      code: "LLM_COMPLETION_OUTPUT_REJECTED",
      message: assistant.errorMessage,
    });
    expect(harness).toHaveBeenCalledOnce();
  },
);

it("does not use the backup for a pinned model after a live rate limit", async () => {
  mocks.resolveCliRuntimeExecutionProvider.mockReset();
  harness.mockResolvedValueOnce(isolatedErrorReply("429 Too many requests"));
  await expect(complete({ model: primary })).rejects.toMatchObject({
    code: "LLM_COMPLETION_OUTPUT_REJECTED",
    message: "429 Too many requests",
  });
  expect(harness).toHaveBeenCalledOnce();
});
