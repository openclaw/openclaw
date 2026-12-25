import { describe, expect, it } from "vitest";
import type { Model } from "../../llm/types.js";
import { mapThinkingLevel, prepareEmbeddedThinking } from "./utils.js";

describe("mapThinkingLevel", () => {
  it("maps adaptive to the provider-owned high effort default", () => {
    expect(mapThinkingLevel("adaptive")).toBe("high");
  });

  it("maps logical Ultra to provider max effort", () => {
    const { providerThinkingLevel: level, agentCoreThinkingLevel } = prepareEmbeddedThinking(
      "ultra",
      {
        provider: "custom",
        id: "max-model",
        reasoning: true,
        thinkingLevelMap: { max: "max" },
      },
    );
    expect(level).toBe("max");
    expect(agentCoreThinkingLevel).toBe("max");
  });

  it("accepts transport-only compat without losing Anthropic effort support", () => {
    const model: Model<"anthropic-messages"> = {
      provider: "anthropic",
      id: "claude-sonnet-4-5",
      name: "Sonnet",
      api: "anthropic-messages",
      baseUrl: "https://api.anthropic.com",
      reasoning: true,
      input: ["text"],
      maxTokens: 4096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      compat: { supportsEagerToolInputStreaming: false },
    };
    expect(prepareEmbeddedThinking("ultra", model).providerThinkingLevel).toBe("high");
  });

  it("preserves provider-native adaptive outside agent-core", () => {
    expect(
      prepareEmbeddedThinking("adaptive", { provider: "custom", id: "adaptive-model" })
        .providerThinkingLevel,
    ).toBe("adaptive");
  });
});
