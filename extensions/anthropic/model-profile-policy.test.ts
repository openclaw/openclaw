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
    ["opus", "anthropic-opus-5-6"],
    ["anthropic/CLAUDE.OPUS.5.6", "anthropic-opus-5-6"],
    [" SONNET ", "anthropic-opus-sonnet-5-6-default"],
  ])("selects the 5.6 binding for %s and keeps its cohort class", (modelId, autoClass) => {
    expect(resolveModelProfileClasses({ ...context, classes: [], modelId })).toEqual([
      "openclaw:anthropic-opus-sonnet-5-6",
      `openclaw:${autoClass}`,
    ]);
  });

  it.each([
    ["claude-opus-5-5", "opus"],
    ["anthropic/CLAUDE.OPUS.5.5", "opus"],
    ["us.anthropic.claude-opus-5-5-v1:0", "opus"],
    ["claude-sonnet-5-5", "sonnet"],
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

describe("Anthropic Opus/Sonnet 5.0 profile identity", () => {
  const route = { ...context, classes: Object.freeze(["existing:class"]) };
  const classId = "openclaw:anthropic-opus-sonnet-5";
  const opusClass = "openclaw:anthropic-opus-5";
  const defaultClass = "openclaw:anthropic-opus-sonnet-5-default";

  it.each([
    ["claude-opus-5", opusClass],
    ["opus-5", opusClass],
    ["claude-sonnet-5", defaultClass],
    [" SONNET-5 ", defaultClass],
    ["anthropic/CLAUDE.OPUS.5", opusClass],
    ["claude-opus-5-20260724", opusClass],
    ["team/claude-sonnet-5-20261101", defaultClass],
    ["us.anthropic.claude-opus-5-v1:0", opusClass],
    ["global.anthropic.claude-sonnet-5-20261101-v1:0", defaultClass],
  ])("classifies the exact release %s", (modelId, autoClass) => {
    expect(resolveModelProfileClasses({ ...route, modelId })).toEqual([
      ...route.classes,
      classId,
      autoClass,
    ]);
    expect(route.classes).toEqual(["existing:class"]);
  });

  it.each([
    "opus",
    "sonnet",
    "claude-opus-5-5",
    "claude-sonnet-5-5",
    "claude-opus-5-1",
    "claude-sonnet-5-50",
    "claude-opus-50",
    "claude-sonnet-5x",
    "claude-opus-5-preview",
    "claude-sonnet-5-20261101-extra",
    "team/claude-opus-5/other",
  ])("does not claim another identity %s", (modelId) => {
    expect(resolveModelProfileClasses({ ...route, modelId }) ?? []).not.toContain(classId);
  });

  it.each([
    ["anthropic", "claude-cli"],
    ["claude-cli", "embedded"],
    ["amazon-bedrock", "embedded"],
    ["google-vertex", "embedded"],
    ["openrouter", "embedded"],
  ])("leaves %s/%s eligibility to profile applicability", (provider, runtime) => {
    expect(
      resolveModelProfileClasses({ ...route, provider, runtime, modelId: "claude-opus-5" }),
    ).toEqual([...route.classes, classId, opusClass]);
  });

  it("leaves task eligibility to profile applicability", () => {
    const input = { ...route, modelId: "claude-opus-5" };
    Object.assign(input, { task: "decision" });
    expect(resolveModelProfileClasses(input)).toEqual([...route.classes, classId, opusClass]);
  });

  it.each(["claude-opus-5", "claude-sonnet-5"])(
    "preserves shared GPT selection over the release identity %s",
    (modelId) => {
      expect(resolveModelProfileClasses({ ...context, modelId })).toBeUndefined();
      expect(context.classes).toEqual(["openclaw:gpt-5-prompt", "existing:class"]);
    },
  );

  it.each([
    ["opus-5", "anthropic/CLAUDE.OPUS.5", opusClass],
    ["global.anthropic.claude-sonnet-5-20261101-v1:0", "sonnet-5", defaultClass],
  ])("admits matching 5.0 identities %s and %s", (modelId, catalogCanonicalModelId, autoClass) => {
    expect(resolveModelProfileClasses({ ...route, modelId, catalogCanonicalModelId })).toEqual([
      ...route.classes,
      classId,
      autoClass,
    ]);
  });

  it.each([
    ["opus-5", "sonnet-5", "5"],
    ["sonnet-5", "opus-5", "5"],
    ["opus", "sonnet", "5-6"],
    ["sonnet", "opus", "5-6"],
  ])(
    "preserves the cohort default for conflicting identities %s and %s",
    (modelId, catalogCanonicalModelId, release) => {
      expect(resolveModelProfileClasses({ ...route, modelId, catalogCanonicalModelId })).toEqual([
        ...route.classes,
        `openclaw:anthropic-opus-sonnet-${release}`,
        `openclaw:anthropic-opus-sonnet-${release}-default`,
      ]);
    },
  );

  it.each([
    ["deployment", "claude-opus-5"],
    ["deployment", "claude-sonnet-5-20261101"],
    ["opus", "claude-opus-5"],
    ["sonnet", "sonnet-5"],
    ["claude-opus-5-1", "claude-opus-5"],
  ])("declines a 5.0 match from metadata alone for %s/%s", (modelId, catalogCanonicalModelId) => {
    expect(
      resolveModelProfileClasses({ ...route, modelId, catalogCanonicalModelId }),
    ).toBeUndefined();
  });

  it.each(["", "   ", "claude-opus-5-1", "claude-sonnet-5-5", "sonnet", "gpt-5.5"])(
    "does not fall back from declared identity %j to the 5.0 wire name",
    (catalogCanonicalModelId) => {
      expect(
        resolveModelProfileClasses({
          ...route,
          modelId: "claude-opus-5",
          catalogCanonicalModelId,
        }) ?? [],
      ).not.toContain(classId);
    },
  );

  it("preserves an existing class and the caller's source", () => {
    const classes = Object.freeze([...route.classes, classId, defaultClass]);
    expect(resolveModelProfileClasses({ ...route, modelId: "sonnet-5", classes })).toBe(classes);
  });
});
