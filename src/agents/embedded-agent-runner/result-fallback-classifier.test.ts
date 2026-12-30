import { describe, expect, it } from "vitest";
import { setReplyPayloadMetadata } from "../../auto-reply/reply-payload.js";
import { buildKnownAgentRunFailureReplyPayload } from "../../auto-reply/reply/agent-runner-failure-reply.js";
import { PROVIDER_REFUSAL_NOTICE } from "../../shared/provider-refusal-notice.test-support.js";
import { FailoverError } from "../failover-error.js";
import { appendFailoverErrorDetail } from "../failover/assistant-request-failure-copy.js";
import { LEGACY_EXTERNAL_RUN_FAILURE_TEXT } from "../failover/user-copy.js";
import { runWithModelFallback } from "../model-fallback-runner.js";
import { makeAssistantMessageFixture } from "../test-helpers/assistant-message-fixtures.js";
import { resolveEmbeddedCyberFailoverConfig } from "./embedded-cyber-failover.js";
import {
  classifyEmbeddedAgentRunResultForModelFallback,
  classifyEmbeddedRunnerResultForModelFallback,
} from "./result-fallback-classifier.js";
import { buildPayloads } from "./run/payloads.test-helpers.js";

const supplementalSpeechPayload = {
  mediaUrl: "file:///tmp/answer.mp3",
  ttsSupplement: { spokenText: "answer", visibleTextAlreadyDelivered: true },
};

function classifyErrorPayload(provider: string, model: string, text: string) {
  return classifyEmbeddedAgentRunResultForModelFallback({
    provider,
    model,
    result: { payloads: [{ isError: true, text }], meta: { durationMs: 42 } },
  });
}

function classifyResult(
  provider: string,
  model: string,
  result: Parameters<typeof classifyEmbeddedAgentRunResultForModelFallback>[0]["result"],
) {
  return classifyEmbeddedAgentRunResultForModelFallback({ provider, model, result });
}

describe("classifyEmbeddedAgentRunResultForModelFallback", () => {
  it.each([false, true])(
    "retains retry exhaustion across fallback aggregation (billing=%s)",
    async (billing) => {
      const rawError = "429 rate limit exceeded. Please try again in 221ms.";
      const runs: string[] = [];
      const failure: unknown = await runWithModelFallback({
        cfg: undefined,
        provider: "external",
        model: "primary",
        fallbacksOverride: ["external/fallback"],
        skipAuthProfileRuntime: true,
        run: async (provider, model) => {
          runs.push(model);
          const errorMessage =
            billing && model === "fallback" ? "402 Insufficient credits" : rawError;
          return {
            payloads: buildPayloads({
              provider,
              lastAssistant: makeAssistantMessageFixture({ provider, model, errorMessage }),
              rateLimitRetriesExhausted: billing && model === "fallback" ? undefined : 9,
            }),
            meta: { durationMs: 1 },
          };
        },
        classifyResult: classifyEmbeddedAgentRunResultForModelFallback,
      }).catch((error: unknown) => error);
      expect(runs).toEqual(["primary", "fallback"]);
      expect(failure).toBeInstanceOf(FailoverError);
      if (!(failure instanceof FailoverError)) {
        throw new Error("expected failover error");
      }
      expect(failure.attempts?.[0]).toMatchObject({
        error: rawError,
        rateLimitRetriesExhausted: 9,
      });
      const payload = buildKnownAgentRunFailureReplyPayload({
        err: failure,
        sessionCtx: {},
        resolvedVerboseLevel: "off",
      });
      expect(payload?.text).toContain(
        billing ? "billing" : "on the final model after 9 automatic retries",
      );
      expect(payload?.text?.split("\n\nError details: ")[1]).toBe(
        "rate limit exceeded. Please try again in 221ms.",
      );
      if (billing) {
        expect(payload?.text).not.toContain("automatic retries");
      }
    },
  );

  it("keeps the requested model's reason when its fallback times out", async () => {
    const failure: unknown = await runWithModelFallback({
      cfg: undefined,
      provider: "external",
      model: "primary",
      fallbacksOverride: ["external/fallback"],
      skipAuthProfileRuntime: true,
      run: async (provider, model) => ({
        payloads: buildPayloads({
          provider,
          lastAssistant: makeAssistantMessageFixture({
            provider,
            model,
            errorMessage:
              model === "primary"
                ? '502 {"error":{"message":"Upstream gateway failed"}}'
                : "Request timed out.",
          }),
        }),
        meta: { durationMs: 1 },
      }),
      classifyResult: classifyEmbeddedAgentRunResultForModelFallback,
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(FailoverError);
    expect(appendFailoverErrorDetail("⚠️ Failed.", failure)).toBe(
      "⚠️ Failed.\n\nError details: Upstream gateway failed",
    );
  });

  it("defaults embedded cyber failover to automatic same-model retry", () => {
    expect(resolveEmbeddedCyberFailoverConfig(undefined)).toEqual({
      mode: "auto",
      cooloffMs: 600_000,
    });
  });

  it("preserves explicit embedded cyber failover disablement and cooloff", () => {
    expect(
      resolveEmbeddedCyberFailoverConfig({
        agents: {
          defaults: {
            embeddedAgent: {
              cyberFailover: {
                mode: "off",
                cooloffMs: 30_000,
              },
            },
          },
        },
      }),
    ).toEqual({
      mode: "off",
      cooloffMs: 30_000,
    });
  });

  const cyberRefusalResult = () => ({
    payloads: [
      {
        isError: true,
        text: PROVIDER_REFUSAL_NOTICE,
      },
    ],
    meta: {
      durationMs: 1,
      agentMeta: {
        sessionId: "session-cyber",
        provider: "openai",
        model: "gpt-general",
        agentHarnessId: "openclaw",
        providerRefusal: { provider: "openai", category: "cyber" },
      },
      error: {
        kind: "incomplete_turn" as const,
        message: "provider refusal",
        fallbackSafe: false,
      },
    },
  });

  it("classifies a replay-safe embedded OpenAI cyber refusal for policy failover", () => {
    expect(
      classifyEmbeddedAgentRunResultForModelFallback({
        provider: "openai",
        model: "gpt-general",
        result: cyberRefusalResult(),
      }),
    ).toMatchObject({
      reason: "unknown",
      code: "OPENAI_CYBER_POLICY_REFUSAL",
      preserveResultOnExhaustion: true,
    });
  });

  it("keeps an explicit misalignment refusal terminal despite a fallback-safe error projection", () => {
    const result = cyberRefusalResult();
    result.meta.agentMeta.providerRefusal.category = "misalignment";
    result.meta.error.fallbackSafe = true;
    expect(
      classifyEmbeddedAgentRunResultForModelFallback({
        provider: "openai",
        model: "gpt-general",
        result,
      }),
    ).toBeNull();
  });

  it.each([
    { label: "another provider", provider: "anthropic", harness: "openclaw", replayInvalid: false },
    { label: "another harness", provider: "openai", harness: "codex", replayInvalid: false },
    { label: "replay-unsafe work", provider: "openai", harness: "openclaw", replayInvalid: true },
  ])(
    "keeps $label out of embedded cyber policy failover",
    ({ provider, harness, replayInvalid }) => {
      const result = cyberRefusalResult();
      result.meta.agentMeta.provider = provider;
      result.meta.agentMeta.agentHarnessId = harness;
      Object.assign(result.meta, replayInvalid ? { replayInvalid: true } : {});
      expect(
        classifyEmbeddedAgentRunResultForModelFallback({
          provider,
          model: "gpt-general",
          result,
        }),
      ).toBeNull();
    },
  );

  it("does not fallback when sessions_spawn accepted a child session", () => {
    expect(
      classifyEmbeddedAgentRunResultForModelFallback({
        provider: "mock-openai",
        model: "gpt-5.5",
        result: {
          meta: { durationMs: 1 },
          acceptedSessionSpawns: [
            {
              runId: "run-child",
              childSessionKey: "agent:qa:subagent:child",
            },
          ],
        },
      }),
    ).toBeNull();
  });

  it.each([
    {
      name: "classifies provider business-denial error payloads as fallback-worthy",
      provider: "zai",
      model: "glm-5.1",
      rawError: '{"success":false,"code":"CE-011","message":"当前ak因违规请求被禁止访问该模型"}',
      reason: "auth",
      message:
        'zai/glm-5.1 ended with a provider error: {"success":false,"code":"CE-011","message":"当前ak因违规请求被禁止访问该模型"}',
    },
    {
      name: "classifies Google invalid-key result payloads before fallback settlement",
      provider: "google",
      model: "gemini-3.1-pro-preview",
      rawError:
        "Google Generative AI API error (400): API key not valid. Please pass a valid API key. [code=INVALID_ARGUMENT]",
      reason: "auth",
      message:
        "google/gemini-3.1-pro-preview ended with a provider error: Google Generative AI API error (400): API key not valid. Please pass a valid API key. [code=INVALID_ARGUMENT]",
    },
    {
      name: "classifies structured provider upstream_error payloads as fallback-worthy",
      provider: "openai-compatible",
      model: "primary-model",
      rawError:
        '{"error":{"message":"Upstream request failed","type":"upstream_error","param":"","code":null}}',
      reason: "server_error",
      message:
        'openai-compatible/primary-model ended with a provider error: {"error":{"message":"Upstream request failed","type":"upstream_error","param":"","code":null}}',
    },
    {
      name: "classifies structured provider overloaded_error payloads as fallback-worthy",
      provider: "openai-compatible",
      model: "primary-model",
      rawError:
        '{"error":{"message":"Provider overloaded","type":"overloaded_error","param":"","code":null}}',
      reason: "overloaded",
      message:
        'openai-compatible/primary-model ended with a provider error: {"error":{"message":"Provider overloaded","type":"overloaded_error","param":"","code":null}}',
    },
    {
      name: "classifies Codex subscription usage-limit payloads as rate-limit fallback",
      provider: "openai",
      model: "gpt-5.5",
      rawError:
        "You've reached your Codex subscription usage limit. Next reset in 32 minutes, Jun 20 at 3:44 PM EDT. Wait until the reset time, use another Codex account if available, or switch to another configured model/provider.",
      reason: "rate_limit",
      message:
        "openai/gpt-5.5 ended with a provider error: You've reached your Codex subscription usage limit. Next reset in 32 minutes, Jun 20 at 3:44 PM EDT. Wait until the reset time, use another Codex account if available, or switch to another configured model/provider.",
    },
    {
      name: "keeps model memory failures eligible for a different model",
      provider: "ollama",
      model: "qwen3:8b",
      rawError: "500 model requires more system memory (10.2 GiB) than is available (5.1 GiB)",
      reason: "route_unavailable",
      message:
        "ollama/qwen3:8b ended with a provider error: 500 model requires more system memory (10.2 GiB) than is available (5.1 GiB)",
    },
    {
      name: "treats a provider 500 error payload as a fallback-eligible server_error",
      provider: "custom",
      model: "llama-3.1",
      rawError: "HTTP 500: internal server error",
      reason: "server_error",
      message: "custom/llama-3.1 ended with a provider error: HTTP 500: internal server error",
    },
    {
      name: "classifies generic 'LLM request failed.' payloads as timeout fallback (#138531)",
      provider: "custom",
      model: "llama-3.1",
      rawError: "LLM request failed.",
      reason: "timeout",
      message: "custom/llama-3.1 ended with a provider error: LLM request failed.",
    },
  ])("$name", ({ provider, model, rawError, reason, message }) => {
    expect(classifyErrorPayload(provider, model, rawError)).toEqual({
      message,
      reason,
      code: "embedded_error_payload",
      rawError,
    });
  });

  it.each([
    {
      name: "a status-less serialized Google 503 error",
      createPayloads: () => [
        {
          isError: true,
          text: "Google Generative AI API error (503): The service is currently unavailable. [code=UNAVAILABLE]",
        },
      ],
      code: "embedded_error_payload",
      reason: "server_error",
    },
    {
      name: "a generic external runner failure",
      createPayloads: () => [{ text: LEGACY_EXTERNAL_RUN_FAILURE_TEXT }],
      code: "generic_external_run_failure",
      reason: "format",
    },
    {
      name: "a transient status notice without a final reply",
      createPayloads: () => [{ text: "Still working", isStatusNotice: true }],
      code: "empty_result",
      reason: "format",
    },
    {
      name: "supplemental speech without a final reply",
      createPayloads: () => [supplementalSpeechPayload],
      code: "empty_result",
      reason: "format",
    },
    ...[
      {
        name: "a concise rate-limit reply",
        errorMessage: "429 Too Many Requests PRIVATE_CANARY",
        reason: "rate_limit",
      },
      {
        name: "a concise sign-in reply",
        errorMessage: "401 Unauthorized: invalid api key PRIVATE_CANARY",
        reason: "auth",
      },
    ].map(({ name, errorMessage, reason }) => ({
      name,
      reason,
      code: "embedded_error_payload",
      createPayloads: () =>
        buildPayloads({
          provider: "external",
          providerOwner: { id: "external" },
          lastAssistant: makeAssistantMessageFixture({
            provider: "external",
            model: "primary",
            errorMessage,
          }),
        }),
    })),
  ])(
    "advances to the configured fallback after $name",
    async ({ createPayloads, code, reason }) => {
      const runs: Array<{ provider: string; model: string }> = [];
      const result = await runWithModelFallback({
        cfg: undefined,
        provider: "external",
        model: "primary",
        fallbacksOverride: ["external/fallback"],
        skipAuthProfileRuntime: true,
        run: async (provider, model) => {
          runs.push({ provider, model });
          return runs.length === 1
            ? {
                payloads: createPayloads(),
                meta: { durationMs: 1 },
              }
            : { payloads: [{ text: "fallback ok" }], meta: { durationMs: 1 } };
        },
        classifyResult: ({ provider, model, result: runResult }) =>
          classifyEmbeddedAgentRunResultForModelFallback({
            provider,
            model,
            result: runResult,
          }),
      });

      expect(runs).toEqual([
        { provider: "external", model: "primary" },
        { provider: "external", model: "fallback" },
      ]);
      expect(result.result.payloads).toEqual([{ text: "fallback ok" }]);
      expect(result.attempts[0]).toMatchObject({
        provider: "external",
        model: "primary",
        reason,
        code,
      });
      if (code === "generic_external_run_failure") {
        expect(result.attempts[0]?.error).toBe(LEGACY_EXTERNAL_RUN_FAILURE_TEXT);
      }
    },
  );

  it.each([
    {
      name: "only the ordinary short sentence",
      payload: { text: "OpenClaw couldn’t finish this reply." },
    },
    {
      name: "non-text visible content",
      payload: {
        text: LEGACY_EXTERNAL_RUN_FAILURE_TEXT,
        mediaUrl: "https://example.com/failure-screenshot.png",
        channelData: { delivered: true },
      },
    },
    {
      name: "interactive content",
      payload: {
        text: LEGACY_EXTERNAL_RUN_FAILURE_TEXT,
        interactive: { type: "button", label: "Retry" },
      },
    },
  ])("does not retry generic external runner failure text with $name", ({ payload }) => {
    expect(
      classifyEmbeddedAgentRunResultForModelFallback({
        provider: "external",
        model: "primary",
        result: { payloads: [payload], meta: { durationMs: 42 } },
      }),
    ).toBeNull();
  });

  it("does not retry generic external runner failure text after committed delivery", () => {
    expect(
      classifyResult("external", "primary", {
        payloads: [{ text: LEGACY_EXTERNAL_RUN_FAILURE_TEXT }],
        messagingToolSentTexts: ["already delivered"],
        meta: { durationMs: 42 },
      }),
    ).toBeNull();
  });

  it("preserves hook blocks with generic external runner failure text", () => {
    expect(
      classifyResult("external", "primary", {
        payloads: [{ text: LEGACY_EXTERNAL_RUN_FAILURE_TEXT }],
        meta: {
          durationMs: 42,
          error: { kind: "hook_block", message: LEGACY_EXTERNAL_RUN_FAILURE_TEXT },
        },
      }),
    ).toBeNull();
  });

  it("preserves hook block results with auth-like error payload text", () => {
    const result = classifyEmbeddedAgentRunResultForModelFallback({
      provider: "custom",
      model: "gpt-5.5",
      result: {
        payloads: [
          {
            isError: true,
            text: "Access denied by policy",
          },
        ],
        meta: {
          durationMs: 42,
          error: {
            kind: "hook_block",
            message: "Access denied by policy",
          },
        },
      },
    });

    expect(result).toBeNull();
  });

  it.each([
    [
      "does not retry unclassified non-GPT error payloads",
      "the model produced an application-level error",
    ],
    [
      "does not retry non-business transport error payloads",
      "connection closed before a response arrived",
    ],
  ])("%s", (_name, text) => {
    expect(classifyErrorPayload("custom", "llama-3.1", text)).toBeNull();
  });

  it("keeps tool-authored incomplete summaries fallback-eligible", () => {
    const result = classifyEmbeddedAgentRunResultForModelFallback({
      provider: "openai",
      model: "gpt-5.5",
      result: {
        payloads: [
          {
            isError: true,
            text:
              "Web fetch completed.\nOrigin: https://example.com\nStatus: 200\n\n" +
              "⚠️ Agent couldn't generate a response. Please try again.",
          },
        ],
        meta: {
          durationMs: 42,
          replayInvalid: true,
          agentHarnessResultClassification: "empty",
          toolSummary: {
            calls: 1,
          },
          error: {
            kind: "incomplete_turn",
            message: "Agent couldn't generate a response.",
            fallbackSafe: true,
            terminalPresentation: true,
          },
        },
      },
    });

    expect(result).toEqual({
      message:
        "Web fetch completed.\nOrigin: https://example.com\nStatus: 200\n\n" +
        "⚠️ Agent couldn't generate a response. Please try again.",
      reason: "format",
      code: "incomplete_result",
      preserveResultOnExhaustion: true,
      preserveResultPriority: 1,
    });
  });

  it.each([
    {
      label: "normal visible assistant output",
      payloads: [{ text: "Here is the requested answer." }],
      meta: {},
    },
    {
      label: "a yielded reasoning-only result retains its continuation",
      payloads: [{ isReasoning: true, text: "Checking the result" }],
      meta: { yielded: true },
    },
    {
      label: "an exact terminal tool batch intentionally completes the turn",
      meta: { intentionalTerminalCompletion: "tool-batch" as const },
    },
    {
      label: "an optional empty result completes without a reply",
      meta: {
        terminalReply: { disposition: "empty" as const },
        terminalReplyExpectation: "optional" as const,
      },
    },
    {
      label: "a deliberate silent terminal reply after payload filtering",
      payloads: [],
      meta: {
        terminalReply: { disposition: "silent" },
        finalAssistantRawText: "NO_REPLY",
        finalAssistantVisibleText: "NO_REPLY",
      },
    },
  ])("does not fallback after $label", ({ meta, payloads }) => {
    const result = classifyEmbeddedAgentRunResultForModelFallback({
      provider: "openai",
      model: "gpt-5.5",
      result: {
        payloads,
        meta: { durationMs: 42, ...meta },
      },
    });

    expect(result).toBeNull();
  });

  it.each([undefined, "required", "result-required"] as const)(
    "keeps a clean empty %s turn fallback-eligible",
    (terminalReplyExpectation) => {
      expect(
        classifyEmbeddedAgentRunResultForModelFallback({
          provider: "openai",
          model: "gpt-5.5",
          result: {
            payloads: [],
            meta: {
              durationMs: 42,
              terminalReply: { disposition: "empty" },
              terminalReplyExpectation,
            },
          },
        }),
      ).toMatchObject({ reason: "format", code: "empty_result" });
    },
  );

  function classifyCompletion(payloads: unknown[]) {
    return classifyResult("zai", "glm-5.2", { payloads, meta: { durationMs: 42 } });
  }

  function emptyCompletion(name: string, payloads: unknown[]) {
    return { name, payloads, code: "empty_result", suffix: "without a visible assistant reply" };
  }

  it.each([
    emptyCompletion("empty", []),
    emptyCompletion("whitespace-only", [{ text: "   " }]),
    {
      name: "reasoning-only",
      payloads: [{ isReasoning: true, text: "thinking about the answer" }],
      code: "reasoning_only_result",
      suffix: "with reasoning only",
    },
    emptyCompletion("mixed reasoning-plus-blank", [
      { isReasoning: true, text: "thinking about the answer" },
      { text: "   " },
    ]),
    emptyCompletion("commentary-only", [{ isCommentary: true, text: "progress only" }]),
    emptyCompletion("compaction-notice-only", [
      { isCompactionNotice: true, text: "Compacting context" },
    ]),
    emptyCompletion("fallback-notice-only", [
      { isFallbackNotice: true, text: "Switching providers" },
    ]),
    emptyCompletion("explicitly hidden", [{ visible: false, text: "internal" }]),
    emptyCompletion("blank error", [{ isError: true, text: " " }]),
  ])("classifies $name non-GPT completions as fallback-worthy", ({ payloads, code, suffix }) => {
    const result = classifyCompletion(payloads);

    expect(result).toEqual({
      message: `zai/glm-5.2 ended ${suffix}`,
      reason: "format",
      code,
    });
  });

  it.each([
    {
      name: "mixed reasoning-plus-visible text",
      payloads: [{ isReasoning: true, text: "thinking" }, { text: "Here is the answer" }],
    },
    { name: "media-only", payloads: [{ mediaUrl: "https://example.test/result.png" }] },
    {
      name: "speech-only before synthesis",
      payloads: [
        setReplyPayloadMetadata({ text: "" }, { tts: { tagged: true, text: "Spoken answer." } }),
      ],
    },
    {
      name: "rich error",
      payloads: [{ isError: true, mediaUrl: "https://example.test/error.png" }],
    },
  ])("keeps $name completions successful", ({ payloads }) => {
    const result = classifyCompletion(payloads);

    expect(result).toBeNull();
  });

  it("keeps side-effecting incomplete tool turns out of fallback before harness classification", () => {
    const result = classifyEmbeddedAgentRunResultForModelFallback({
      provider: "openai",
      model: "gpt-5.5",
      result: {
        payloads: [{ isError: true, text: "Agent couldn't generate a response." }],
        meta: {
          durationMs: 42,
          agentHarnessResultClassification: "empty",
          toolSummary: {
            calls: 1,
          },
          error: {
            kind: "incomplete_turn",
            message: "Agent couldn't generate a response.",
            fallbackSafe: false,
          },
        },
      },
    });

    expect(result).toBeNull();
  });

  it("does not trust fallback-safe metadata over concrete outbound delivery evidence", () => {
    const result = classifyEmbeddedAgentRunResultForModelFallback({
      provider: "openai",
      model: "gpt-5.5",
      result: {
        payloads: [{ isError: true, text: "Agent couldn't generate a response." }],
        messagingToolSentTexts: ["already delivered"],
        meta: {
          durationMs: 42,
          error: {
            kind: "incomplete_turn",
            message: "Agent couldn't generate a response.",
            fallbackSafe: true,
          },
        },
      },
    });

    expect(result).toBeNull();
  });

  it("sends partial visible text from a fallback-safe incomplete turn to the next model", () => {
    const text = "⚠️ The model wrote a tool call as text. Please try again.";
    const result = classifyResult("custom", "relay", {
      payloads: [{ isError: true, text }],
      meta: {
        durationMs: 42,
        replayInvalid: true,
        finalAssistantVisibleText: "Working on it",
        terminalReply: { disposition: "visible", text },
        error: { kind: "incomplete_turn", message: text, fallbackSafe: true },
      },
    });

    expect(result).toMatchObject({
      reason: "format",
      code: "incomplete_result",
      preserveResultOnExhaustion: true,
    });
  });
});

describe("classifyEmbeddedRunnerResultForModelFallback", () => {
  const safetyRefusalResult = (
    refusal: { provider?: string; category?: string },
    overrides: { harness?: string; replayInvalid?: boolean } = {},
  ) => ({
    payloads: [{ isError: true, text: "The provider refused this request." }],
    meta: {
      durationMs: 1,
      ...(overrides.replayInvalid ? { replayInvalid: true } : {}),
      agentMeta: {
        sessionId: "session-refusal",
        provider: "claude-proxy",
        model: "claude-opus",
        agentHarnessId: overrides.harness ?? "openclaw",
        providerRefusal: refusal,
      },
      error: { kind: "incomplete_turn" as const, message: "provider refusal", fallbackSafe: false },
    },
  });
  const classify = (
    classifier: typeof classifyEmbeddedAgentRunResultForModelFallback,
    result: ReturnType<typeof safetyRefusalResult>,
  ) => classifier({ provider: "claude-proxy", model: "claude-opus", result });

  it.each([
    { label: "a bio", refusal: { provider: "claude-proxy", category: "bio" } },
    { label: "a cyber", refusal: { provider: "claude-proxy", category: "cyber" } },
    { label: "an uncategorized", refusal: { provider: "claude-proxy" } },
  ])("sends $label replay-safe safety refusal to the next model", ({ refusal }) => {
    expect(
      classify(classifyEmbeddedRunnerResultForModelFallback, safetyRefusalResult(refusal)),
    ).toMatchObject({
      reason: "unknown",
      code: "PROVIDER_REFUSAL",
      preserveResultOnExhaustion: true,
    });
  });

  it("sends a refusal after settled tools to the next model despite delivered progress", () => {
    const refused = safetyRefusalResult({ category: "bio" }, { replayInvalid: true });
    const result = {
      ...refused,
      messagingToolSentTexts: ["Still working on it."],
      meta: { ...refused.meta, providerRefusalHandoff: true as const },
    };
    const params = {
      provider: "claude-proxy",
      model: "claude-opus",
      hasDirectlySentBlockReply: true,
      hasBlockReplyPipelineOutput: true,
    };
    expect(classifyEmbeddedRunnerResultForModelFallback({ ...params, result })).toMatchObject({
      code: "PROVIDER_REFUSAL",
      preserveResultOnExhaustion: true,
    });
    expect(
      classifyEmbeddedRunnerResultForModelFallback({
        ...params,
        result: { ...result, meta: { ...result.meta, aborted: true } },
      }),
    ).toBeNull();
  });

  it("leaves the exported harness classifier's terminal refusal contract unchanged", () => {
    expect(
      classify(
        classifyEmbeddedAgentRunResultForModelFallback,
        safetyRefusalResult({ provider: "claude-proxy", category: "bio" }),
      ),
    ).toBeNull();
  });

  it.each([
    { label: "misalignment", category: "misalignment" },
    { label: "reasoning_extraction", category: "reasoning_extraction" },
    { label: "a model-authored refusal", category: "refusal" },
    { label: "another harness", category: "bio", harness: "codex" },
    { label: "replay-unsafe work", category: "bio", replayInvalid: true },
  ])("keeps $label out of safety refusal failover", ({ category, ...overrides }) => {
    expect(
      classify(
        classifyEmbeddedRunnerResultForModelFallback,
        safetyRefusalResult({ provider: "claude-proxy", category }, overrides),
      ),
    ).toBeNull();
  });
});
