import { describe, expect, it } from "vitest";
import { resolveThinkingProfile } from "./provider-policy-api.js";

function profile(overrides: Partial<Parameters<typeof resolveThinkingProfile>[0]>) {
  return resolveThinkingProfile({ provider: "vllm", modelId: "qwen3:8b", ...overrides });
}

const binaryProfile = {
  levels: [{ id: "off" }, { id: "low", label: "on" }],
  defaultLevel: "off",
};

describe("vLLM provider thinking policy", () => {
  it.each(["qwen", "qwen-chat-template"])("uses %s efforts", (thinkingFormat) => {
    expect(
      profile({
        reasoning: true,
        compat: {
          thinkingFormat,
          supportedReasoningEfforts: ["xhigh", " low ", "medium", "low"],
        },
      }),
    ).toEqual({
      levels: [{ id: "off" }, { id: "low" }, { id: "medium" }, { id: "xhigh" }],
      defaultLevel: "off",
    });
  });

  it.each(["compat", "model"] as const)("maps %s keys to wire labels", (source) => {
    const mapping = { low: "LOW", high: "HIGH", max: "UNSUPPORTED" };
    expect(
      profile({
        ...(source === "model" ? { thinkingLevelMap: { ...mapping, off: null } } : {}),
        compat: {
          thinkingFormat: "qwen-chat-template",
          supportedReasoningEfforts: [" LOW ", "HIGH"],
          ...(source === "compat" ? { reasoningEffortMap: mapping } : {}),
        },
      }),
    ).toEqual({ levels: [{ id: "off" }, { id: "low" }, { id: "high" }], defaultLevel: "off" });
  });

  it.each([
    { supportedReasoningEfforts: [] },
    { supportedReasoningEfforts: ["LOW", "HIGH"] },
    { supportsReasoningEffort: false, supportedReasoningEfforts: ["low", "high"] },
  ])("keeps binary thinking without selectable efforts: %j", (compat) => {
    expect(profile({ compat: { thinkingFormat: "qwen-chat-template", ...compat } })).toEqual(
      binaryProfile,
    );
  });

  it("uses configured Qwen compat even when catalog reasoning metadata is absent", () => {
    expect(
      profile({
        modelId: "Qwen/Qwen3-8B",
        compat: { thinkingFormat: "qwen-chat-template" },
      }),
    ).toEqual(binaryProfile);
  });

  it.each(["nemotron-3-super", "yk_nemotron-3-super"])("uses binary thinking for %s", (modelId) => {
    expect(profile({ modelId, reasoning: true })).toEqual(binaryProfile);
  });

  const supplied = {
    modelId: "nemotron-3-super",
    api: "openai-completions",
    agentRuntime: "openclaw",
    reasoning: true,
    modelProfileDefaultThinkingLevel: "low",
  } as const;

  it("accepts a supplied default for the exact Nemotron Super completions route", () => {
    expect(profile(supplied)).toStrictEqual({
      ...binaryProfile,
      defaultLevel: "low",
      requestedDefaultLevel: "low",
    });
  });

  it("keeps disabled and unsupported levels subject to ordinary default normalization", () => {
    expect(profile({ ...supplied, thinkingLevelMap: { low: null } })).toStrictEqual({
      ...binaryProfile,
      defaultLevel: "low",
    });
    expect(profile({ ...supplied, modelProfileDefaultThinkingLevel: "high" })).toStrictEqual({
      ...binaryProfile,
      defaultLevel: "high",
    });
  });

  it.each([
    { api: undefined },
    { api: "openai-responses" },
    { modelId: "yk_nemotron-3-super" },
    { modelId: "nemotron-3-nano" },
  ])("retains the binary default outside the admitted route %j", (override) => {
    expect(profile({ ...supplied, ...override })).toStrictEqual(binaryProfile);
  });

  it.each(["openai", "openrouter", "deepseek", "together", "qwen", "qwen-chat-template", "zai"])(
    "preserves explicit %s format policy over the supplied default",
    (thinkingFormat) => {
      expect(profile({ ...supplied, compat: { thinkingFormat } })).toStrictEqual(binaryProfile);
    },
  );

  it.each([
    { modelId: "nemotron-3-super" },
    { modelId: "yk_nemotron-3-super", reasoning: false },
    { modelId: "yk_deepseek_v4", reasoning: false },
    { modelId: "Qwen/Qwen3-8B", reasoning: true },
    {
      modelId: "Qwen/Qwen3-8B",
      reasoning: false,
      compat: { thinkingFormat: "qwen-chat-template" },
    },
  ])("returns no profile for %j", (context) => {
    expect(profile(context)).toBeNull();
  });
});
