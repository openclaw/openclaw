import type { Model } from "openclaw/plugin-sdk/llm";
import { describe, expect, it } from "vitest";
import type { ProviderRuntimeModel } from "../plugins/provider-runtime-model.types.js";
import { resolveLiveTestReasoning } from "./live-test-reasoning.js";
import { makeProviderModelFixture } from "./test-helpers/provider-model-fixture.js";

describe("resolveLiveTestReasoning", () => {
  it("uses a model-owned default when the preferred live effort is excluded", () => {
    const model: ProviderRuntimeModel = {
      ...makeProviderModelFixture({
        provider: "test-provider",
        id: "high-only",
        api: "openai-responses",
        baseUrl: "https://provider.example/v1",
        reasoning: true,
      }),
      compat: { thinkingLevels: ["high"], defaultThinkingLevel: "high" },
    };
    expect(resolveLiveTestReasoning(model)).toBe("high");
  });

  it("honors the prepared OpenCode Go transport profile", () => {
    const model = {
      provider: "opencode-go",
      id: "glm-5",
      reasoning: true,
    } as Model;

    expect(resolveLiveTestReasoning(model)).toBe("low");
    expect(
      resolveLiveTestReasoning({ ...model, api: "openai-completions" } as Model),
    ).toBeUndefined();
  });

  it("honors prepared OpenCode Go effort metadata", () => {
    const model = {
      provider: "opencode-go",
      id: "deepseek-v4-flash",
      api: "openai-completions",
      reasoning: true,
      compat: {
        supportedReasoningEfforts: ["low", "high", "max"],
      },
    } as Model;

    expect(resolveLiveTestReasoning(model)).toBe("low");
  });
});
