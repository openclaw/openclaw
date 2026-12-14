import { performance } from "node:perf_hooks";
import { beforeEach, expect, it, vi } from "vitest";
import {
  isolatedCompletionMocks as mocks,
  isolatedReply,
  registerIsolatedHarness,
  resetIsolatedCompletionTestState,
} from "../../agents/isolated-completion.test-support.js";
import type { LlmIsolatedAgentRuntimeCompleteParams } from "./runtime-llm.types.js";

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
      execution: { mode: "isolated-agent-runtime", timeoutMs: 1000 },
      ...overrides,
    }),
  );
}

it("uses the remaining isolated budget on the authorized backup after a CLI weekly limit", async () => {
  using clock = vi.spyOn(performance, "now");
  clock.mockReturnValue(0);
  mocks.runCliAgent.mockImplementationOnce(async () => {
    clock.mockReturnValue(400);
    throw weeklyLimit();
  });
  const result = await complete();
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
  await expect(complete()).rejects.toMatchObject({ code: "LLM_COMPLETION_TIMEOUT" });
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
