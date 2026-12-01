import { resolveOpenAIRequestReasoning } from "openclaw/plugin-sdk/llm";
import { describe, expect, it } from "vitest";
import { resolveCodexImageReasoningEffort } from "./image-generation-request-options.js";

describe("resolveCodexImageReasoningEffort", () => {
  const baseUrl = "https://chatgpt.com/backend-api/codex";

  it("defaults mandatory-reasoning Codex models to low effort", () => {
    expect(
      resolveCodexImageReasoningEffort({
        responsesModel: "gpt-6-astra",
        baseUrl,
        resolveReasoning: resolveOpenAIRequestReasoning,
      }),
    ).toBe("low");
  });

  it("omits reasoning when the configured Codex responses model disables reasoning", () => {
    expect(
      resolveCodexImageReasoningEffort({
        responsesModel: "gpt-6-astra",
        baseUrl,
        providerConfig: {
          baseUrl,
          api: "openai-chatgpt-responses",
          models: [
            {
              id: "gpt-6-astra",
              name: "GPT-6 Astra",
              reasoning: false,
              input: ["text", "image"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 128_000,
              maxTokens: 16_384,
            },
          ],
        },
        resolveReasoning: resolveOpenAIRequestReasoning,
      }),
    ).toBeUndefined();
  });

  it("clamps Codex image reasoning to the lowest supported configured effort", () => {
    expect(
      resolveCodexImageReasoningEffort({
        responsesModel: "gpt-6-astra",
        baseUrl,
        providerConfig: {
          baseUrl,
          api: "openai-chatgpt-responses",
          models: [
            {
              id: "gpt-6-astra",
              name: "GPT-6 Astra",
              reasoning: true,
              input: ["text", "image"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 128_000,
              maxTokens: 16_384,
              compat: { supportedReasoningEfforts: ["medium", "high"] },
            },
          ],
        },
        resolveReasoning: resolveOpenAIRequestReasoning,
      }),
    ).toBe("medium");
  });
});
