import { describe, expect, it } from "vitest";
import { isResponseModelEquivalent, resolveThinkingProfile } from "./provider-policy-api.js";

describe("github-copilot provider-policy-api", () => {
  it.each([{ supportsReasoningEffort: false, supportedReasoningEfforts: ["xhigh", "max"] }])(
    "honors explicit catalog limits before static GPT metadata: %j",
    (compat) => {
      expect(
        resolveThinkingProfile({
          provider: "github-copilot",
          modelId: "gpt-5.6-luna",
          compat,
        })?.levels.map(({ id }) => id),
      ).toEqual(["off", "minimal", "low", "medium", "high"]);
    },
  );

  it.each([
    ["github-copilot", "gpt-5.6-sol-fast", "gpt-5.6-sol", true],
    ["github-copilot", "gpt-5.6-sol", "gpt-5.6-sol-fast", false],
    ["github-copilot", "gpt-5.6-sol-fast", "gpt-5.6-luna", false],
    ["github-copilot", "gpt-5.6-luna-fast", "gpt-5.6-luna", false],
    ["openai", "gpt-5.6-sol-fast", "gpt-5.6-sol", false],
  ])(
    "declares response-model equivalence for %s/%s -> %s as %s",
    (provider, requestedModelId, responseModelId, expected) => {
      expect(isResponseModelEquivalent({ provider, requestedModelId, responseModelId })).toBe(
        expected,
      );
    },
  );

  it("returns null for non-GitHub Copilot providers", () => {
    expect(
      resolveThinkingProfile({
        provider: "openai",
        modelId: "gpt-5.4",
      }),
    ).toBeNull();
  });
});
