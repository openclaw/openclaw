import { describe, expect, it } from "vitest";
import {
  prepareModelProfileExtraParams,
  resolveModelProfileClasses,
} from "./model-profile-policy.js";

describe("model profile policy", () => {
  it.each(["gpt-5", "gpt-5.4", "GPT-5-custom"])("selects the direct leaf for %s", (modelId) => {
    expect(
      resolveModelProfileClasses({
        provider: "openai",
        modelId,
        runtime: "embedded",
        task: "chat",
        classes: ["caller-class", "openclaw:gpt-5-prompt"],
      }),
    ).toEqual(["caller-class", "openclaw:openai-gpt-5"]);
  });

  it.each(["gpt-6", "gpt-6.2-sol-preview", "gpt-6.9-astra", "gpt-50"])(
    "keeps the broad OpenAI leaf for %s",
    (modelId) => {
      expect(
        resolveModelProfileClasses({
          provider: "openai",
          modelId,
          runtime: "embedded",
          task: "chat",
          classes: ["caller-class"],
        }),
      ).toEqual(["caller-class", "openclaw:openai"]);
    },
  );

  it("replaces the broad class on a catalog flagship while preserving unrelated classes", () => {
    expect(
      resolveModelProfileClasses({
        provider: "openai",
        modelId: "GPT-6.2-SOL",
        runtime: "embedded",
        task: "chat",
        classes: ["caller-class", "openclaw:openai"],
      }),
    ).toEqual(["caller-class", "openclaw:openai-gpt-6-sol"]);
  });

  it.each([
    ["openrouter", "gpt-5.4"],
    ["clawrouter", "gpt-6.2-sol"],
    ["OpenAI", "gpt-5.4"],
    ["openai", " gpt-5.4"],
    ["openai", "vendor/gpt-5.4"],
    ["openai", "gpt-4.1"],
  ])("keeps shared selection for %s/%s", (provider, modelId) => {
    expect(
      resolveModelProfileClasses({
        provider,
        modelId,
        runtime: "codex",
        task: "chat",
        classes: ["caller-class"],
      }),
    ).toBeUndefined();
  });

  it("lowers authored defaults rather than hardcoded values", () => {
    expect(
      prepareModelProfileExtraParams({
        defaults: { tools: { parallelCalls: false }, generation: { verbosity: "high" } },
        extraParams: { temperature: 0.2 },
      }),
    ).toEqual({ temperature: 0.2, parallel_tool_calls: false, text_verbosity: "high" });
    expect(prepareModelProfileExtraParams({ extraParams: { temperature: 0.2 } })).toEqual({
      temperature: 0.2,
    });
  });

  it.each([undefined, null, false, "invalid"])("preserves own alias presence (%s)", (value) => {
    const extraParams = { parallelToolCalls: value, textVerbosity: value };
    expect(
      prepareModelProfileExtraParams({
        defaults: { tools: { parallelCalls: true }, generation: { verbosity: "low" } },
        extraParams,
      }),
    ).toEqual(extraParams);
  });
});
