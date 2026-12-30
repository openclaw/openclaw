import { describe, expect, it, vi } from "vitest";
import type { ProviderRuntimeModel } from "../plugins/provider-runtime-model.types.js";
import {
  shouldAllowProviderOwnedThinkingReplay,
  shouldMergeConsecutiveTurns,
  validateAnthropicTurns,
} from "./embedded-agent-helpers/turns.js";
import type { AgentMessage } from "./runtime/index.js";
import { makeProviderModelFixture } from "./test-helpers/provider-model-fixture.js";
import { resolveTranscriptPolicy } from "./transcript-policy.js";

// mock-isolation: Keep synthetic replay policies independent of plugin runtime discovery.
vi.mock("../plugins/provider-hook-runtime.js", async () => {
  const { buildAnthropicReplayPolicyForModel, buildGoogleGeminiReplayPolicy } =
    await vi.importActual<typeof import("../plugins/provider-replay-helpers.js")>(
      "../plugins/provider-replay-helpers.js",
    );
  type Context = {
    modelId?: string;
    modelApi?: string;
    env?: NodeJS.ProcessEnv;
  };
  const anthropic = (context: Context) =>
    buildAnthropicReplayPolicyForModel(context.modelId?.toLowerCase() ?? "");
  const fullReplay = {
    sanitizeMode: "full",
    preserveSignatures: true,
    repairToolUseResultPairing: true,
    validateAnthropicTurns: true,
    allowSyntheticToolResults: true,
  } as const;
  const nullReplay = {
    sanitizeMode: null,
    sanitizeToolCallIds: null,
    toolCallIdMode: null,
    applyAssistantFirstOrderingFix: null,
  };
  type Policy = ReturnType<typeof buildAnthropicReplayPolicyForModel> | typeof nullReplay;
  const policies: Array<[string, (context: Context) => Policy | undefined]> = [
    ["anthropic", anthropic],
    ["google", buildGoogleGeminiReplayPolicy],
    ["amazon-bedrock", anthropic],
    ["ollama", () => undefined],
    [
      "env-sensitive",
      ({ env }) => {
        const mode = env?.OPENCLAW_TEST_TRANSCRIPT_POLICY;
        return mode === "null"
          ? nullReplay
          : {
              sanitizeToolCallIds: mode === "strict",
              applyAssistantFirstOrderingFix: mode === "strict",
              ...(mode === "strict" ? { toolCallIdMode: "strict" } : {}),
            };
      },
    ],
    [
      "github-copilot",
      ({ modelApi }) =>
        modelApi === "anthropic-messages" ? { ...fullReplay, dropThinkingBlocks: true } : undefined,
    ],
  ];
  return {
    resolveProviderRuntimePlugin: vi.fn(({ provider }: { provider?: string }) => {
      if (provider === "vllm") {
        return {};
      }
      const buildReplayPolicy = policies.find(([id]) => id === provider)?.[1];
      return buildReplayPolicy ? { buildReplayPolicy } : undefined;
    }),
  };
});

describe("resolveTranscriptPolicy", () => {
  function resolve(
    provider: string,
    modelId: string,
    modelApi?: string,
    extra: Partial<Parameters<typeof resolveTranscriptPolicy>[0]> = {},
  ) {
    return resolveTranscriptPolicy({ provider, modelId, modelApi, ...extra });
  }

  function makeOpenAiCompatibleReasoningModel(
    overrides: Partial<ProviderRuntimeModel>,
  ): ProviderRuntimeModel {
    return makeProviderModelFixture({
      id: "qwen3.6-27b",
      provider: "custom-openai-proxy",
      api: "openai-completions",
      baseUrl: "https://example.invalid",
      ...overrides,
    });
  }

  it.each([
    [{ reasoning: false }, true],
    [{ reasoning: false, reasoningSource: "default" }, false],
    [{ reasoning: true }, false],
  ] as const)("keeps custom proxy reasoning only when it can be replayed (%o)", (fields, drops) => {
    const model = Object.assign(makeOpenAiCompatibleReasoningModel({}), fields);
    expect(resolve(model.provider, model.id, model.api, { model }).dropReasoningFromHistory).toBe(
      drops,
    );
  });

  it.each([
    ["google", "google-interactions", true],
    ["google", "google-generative-ai", true],
    ["unowned", "google-interactions", true],
    ["anthropic", "anthropic-messages", false],
    ["openai", "openai-responses", false],
    ["ollama", "ollama", false],
  ] as const)("resolves signed thinking retention for %s on %s", (provider, api, expected) => {
    expect(resolve(provider, "model", api).preserveSignedThinkingBeforeCompaction).toBe(expected);
  });

  it("opts only full-history transports into turn instruction references", () => {
    for (const [provider, api] of [
      ["custom-openai-proxy", "anthropic-messages"],
      ["custom-openai-proxy", "bedrock-converse-stream"],
      ["anthropic", "anthropic-messages"],
      ["amazon-bedrock", "bedrock-converse-stream"],
    ] as const) {
      expect(resolve(provider, "model", api).supportsTurnInstructionReferences).toBe(true);
    }
    for (const provider of ["custom-openai-proxy", "env-sensitive"]) {
      expect(
        resolve(provider, "model", "openai-completions").supportsTurnInstructionReferences,
      ).toBe(true);
      for (const api of [
        undefined,
        "custom",
        "openai-responses",
        "openai-chatgpt-responses",
        "azure-openai-responses",
      ]) {
        expect(resolve(provider, "model", api).supportsTurnInstructionReferences).toBe(false);
      }
    }
  });

  it("resolves replay policy from each supplied environment", () => {
    for (const mode of ["strict", "loose", "null"]) {
      const policy = resolve("env-sensitive", "env-demo", undefined, {
        config: {},
        env: { OPENCLAW_TEST_TRANSCRIPT_POLICY: mode },
      });
      expect(policy).toMatchObject({
        sanitizeMode: "images-only",
        sanitizeToolCallIds: mode === "strict",
        toolCallIdMode: mode === "strict" ? "strict" : undefined,
        applyGoogleTurnOrdering: mode === "strict",
      });
      expect(policy).not.toHaveProperty("applyAssistantFirstOrderingFix");
    }
  });

  it.each([
    ["anthropic-messages", true],
    ["bedrock-converse-stream", true],
    ["openai-responses", false],
  ])("repairs assistant-first history on %s when the provider policy does not", (api, expected) => {
    const env = { OPENCLAW_TEST_TRANSCRIPT_POLICY: "loose" };
    expect(resolve("env-sensitive", "model", api, { env }).applyGoogleTurnOrdering).toBe(expected);
  });

  it.each([
    [
      "custom-openai-proxy",
      "demo-model",
      "openai-completions",
      {
        sanitizeToolCallIds: true,
        toolCallIdMode: "strict",
        applyGoogleTurnOrdering: true,
        validateGeminiTurns: true,
        validateAnthropicTurns: true,
        dropReasoningFromHistory: true,
      },
    ],
    [
      "anthropic-foundry",
      "anthropic-foundry/claude-opus-4-7",
      "openai-responses",
      {
        sanitizeToolCallIds: true,
        toolCallIdMode: "strict",
        validateAnthropicTurns: true,
        validateGeminiTurns: false,
      },
    ],
    [
      "custom-openai-proxy",
      "gpt-5.4",
      "openai-responses",
      { validateAnthropicTurns: false, dropReasoningFromHistory: false },
    ],
    ["ollama", "llama3.2", "ollama", { preserveSignatures: false }],
    [
      "vllm",
      "gemma-3-27b",
      "openai-completions",
      {
        applyGoogleTurnOrdering: true,
        validateGeminiTurns: true,
        validateAnthropicTurns: true,
      },
    ],
  ] as const)("resolves %s/%s replay defaults with %s", (provider, modelId, modelApi, expected) => {
    expect(resolve(provider, modelId, modelApi)).toMatchObject(expected);
  });

  it.each([
    "deepseek-v4-pro",
    "moonshotai/kimi-k2.6",
    "hf:moonshotai/kimi-k2-thinking",
    "xiaomi/mimo-v2.6-pro:cloud",
  ])(
    "preserves historical reasoning for %s replay-required OpenAI-compatible models",
    (modelId) => {
      expect(
        resolve("custom-openai-proxy", modelId, "openai-completions").dropReasoningFromHistory,
      ).toBe(false);
    },
  );

  it("resolves unowned Anthropic policy from reasoning compatibility", () => {
    const model = makeOpenAiCompatibleReasoningModel({
      id: "moonshotai/kimi-k2.5",
      provider: "qiniu",
      api: "anthropic-messages",
      baseUrl: "https://api.qnaigc.com",
    });
    for (const supportsReasoningEffort of [undefined, false]) {
      expect(
        resolve(model.provider, model.id, model.api, {
          config: {},
          model:
            supportsReasoningEffort === undefined
              ? model
              : { ...model, compat: { supportsReasoningEffort } },
        }).dropThinkingBlocks,
      ).toBe(supportsReasoningEffort === false);
    }
  });

  it("resolves OpenAI-compatible reasoning metadata", () => {
    for (const reasoning of [false, true]) {
      const model = makeOpenAiCompatibleReasoningModel({ reasoning });
      expect(
        resolve(model.provider, model.id, model.api, { config: {}, model })
          .dropReasoningFromHistory,
      ).toBe(!reasoning);
    }
  });

  it.each(["anthropic-messages", "bedrock-converse-stream"])(
    "preserves the consecutive-turn contract for %s",
    (modelApi) => {
      const messages: AgentMessage[] = [
        { role: "user", content: "First request", timestamp: 1 },
        { role: "user", content: "Second request", timestamp: 2 },
      ];
      expect(
        validateAnthropicTurns(messages, {
          mergeConsecutiveTurns: shouldMergeConsecutiveTurns(modelApi),
        }),
      ).toEqual(
        modelApi === "anthropic-messages"
          ? messages
          : [
              {
                role: "user",
                content: [
                  { type: "text", text: "First request" },
                  { type: "text", text: "Second request" },
                ],
                timestamp: 2,
              },
            ],
      );
    },
  );

  it.each([
    ["anthropic", "claude-opus-4-6", "anthropic-messages", true],
    ["amazon-bedrock", "us.anthropic.claude-opus-4-6-v1", "bedrock-converse-stream", true],
    ["github-copilot", "claude-sonnet-4", "anthropic-messages", false],
    ["vllm", "gemma-3-27b", "openai-completions", false],
  ] as const)(
    "resolves immutable thinking replay for %s",
    (provider, modelId, modelApi, expected) => {
      const policy = resolve(provider, modelId, modelApi);
      expect(shouldAllowProviderOwnedThinkingReplay({ modelApi, policy })).toBe(expected);
    },
  );

  it.each(["anthropic", "amazon-bedrock"] as const)(
    "allows provider-owned thinking replay for signed-thinking %s recovery policies",
    (provider) => {
      expect(
        shouldAllowProviderOwnedThinkingReplay({
          provider,
          modelApi:
            provider === "amazon-bedrock" ? "bedrock-converse-stream" : "anthropic-messages",
          policy: {
            validateAnthropicTurns: true,
            preserveSignatures: false,
            dropThinkingBlocks: false,
          },
        }),
      ).toBe(true);
    },
  );
});
