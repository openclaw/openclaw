import type { ProviderModelProfileClassesContext } from "openclaw/plugin-sdk/plugin-entry";
import { describe, expect, it } from "vitest";
import { resolveModelProfileClasses } from "./model-profile-policy.js";
import { resolveModelProfileClasses as resolveArtifactClasses } from "./provider-policy-api.js";

const context: ProviderModelProfileClassesContext = Object.freeze({
  provider: "anthropic",
  modelId: "",
  runtime: "embedded",
  task: "chat",
  classes: Object.freeze(["openclaw:gpt-5-prompt", "existing:class"]),
});

describe("Anthropic model profile identity classes", () => {
  it.each([
    ["claude-opus-5-5", "opus"],
    ["opus", "opus"],
    ["anthropic/CLAUDE.OPUS.5.5", "opus"],
    ["us.anthropic.claude-opus-5-5-v1:0", "opus"],
    ["claude-sonnet-5-5", "sonnet"],
    [" SONNET ", "sonnet"],
    ["sonnet-5.5", "sonnet"],
    ["routing-claude-sonnet-5-5", "sonnet"],
    ["team/claude-sonnet-5-5-20261101", "sonnet"],
    ["claude-haiku-5-5", "haiku"],
    ["haiku", "haiku"],
    ["haiku-5.5", "haiku"],
    ["global.anthropic.claude-haiku-5-5-v1:0", "haiku"],
  ])("classifies %s without losing shared facts", (modelId, family) => {
    expect(resolveModelProfileClasses({ ...context, modelId })).toEqual([
      ...context.classes,
      `openclaw:anthropic-${family}-5-5`,
    ]);
    expect(context.classes).toEqual(["openclaw:gpt-5-prompt", "existing:class"]);
  });

  it.each([
    "claude-opus-5",
    "opus-5",
    "claude-sonnet-5",
    "claude-haiku-4-5",
    "claude-opus-5-50",
    "claude-sonnet-5-5x",
    "claude-haiku-5-50",
    "team/claude-sonnet-5-5/other",
    "gpt-5.5",
    "",
  ])("preserves shared selection for unrelated identity %s", (modelId) => {
    expect(resolveModelProfileClasses({ ...context, modelId })).toBeUndefined();
  });

  it.each([
    ["claude-opus-5-5", "opus"],
    ["claude-sonnet-5-5", "sonnet"],
    ["claude-haiku-5-5", "haiku"],
  ])("uses declared backing identity %s over the wire name", (catalogCanonicalModelId, family) => {
    expect(
      resolveModelProfileClasses({
        ...context,
        modelId: "claude-opus-5-5-deployment",
        catalogCanonicalModelId,
      }),
    ).toEqual([...context.classes, `openclaw:anthropic-${family}-5-5`]);
  });

  it.each(["", "   ", "claude-opus-5", "gpt-5.5"])(
    "does not fall back from declared nonmatching identity %j",
    (catalogCanonicalModelId) => {
      expect(
        resolveModelProfileClasses({
          ...context,
          modelId: "claude-sonnet-5-5",
          catalogCanonicalModelId,
        }),
      ).toBeUndefined();
    },
  );

  it("keeps an existing identity class without duplication or mutation", () => {
    const classes = Object.freeze([...context.classes, "openclaw:anthropic-haiku-5-5"]);
    expect(resolveModelProfileClasses({ ...context, modelId: "haiku", classes })).toBe(classes);
  });

  it.each([
    ["anthropic", "embedded"],
    ["claude-cli", "claude-cli"],
    ["amazon-bedrock", "embedded"],
    ["google-vertex", "embedded"],
  ])("leaves %s/%s eligibility to profile applicability", (provider, runtime) => {
    expect(
      resolveModelProfileClasses({ ...context, provider, runtime, modelId: "claude-sonnet-5-5" }),
    ).toEqual([...context.classes, "openclaw:anthropic-sonnet-5-5"]);
  });

  it("publishes the same pure classifier through the policy artifact", () => {
    expect(resolveArtifactClasses).toBe(resolveModelProfileClasses);
  });
});
