import { beforeAll, describe, expect, it } from "vitest";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import {
  resolveExtraParams,
  resolvePreparedExtraParams,
} from "./embedded-agent-runner/extra-params.js";
import type { ProviderModelProfilePolicy } from "./model-profile.types.js";
import {
  hasBuiltInReasoningDefault,
  resolveBuiltInModelProfile,
} from "./model-profiles/built-in.js";
import { buildAgentRuntimePlan } from "./runtime-plan/build.js";

let policy: ProviderModelProfilePolicy;
beforeAll(async () => {
  policy = await loadBundledPluginFacade({
    pluginId: "openai",
    artifactBasename: "provider-policy-api",
  });
});
const context = {
  providerId: "openai",
  canonicalModelId: "gpt-5.4",
  runtime: "embedded",
  task: "chat",
} as const;
const handle = {
  provider: "openai",
  modelId: "gpt-5.4",
  prepared: true as const,
  plugin: { id: "openai", label: "OpenAI", auth: [] },
};

describe("profile generation defaults", () => {
  it("checks automatic reasoning defaults against the selected runtime", () => {
    expect(hasBuiltInReasoningDefault("meta", "muse")).toBe(true);
    expect(hasBuiltInReasoningDefault("meta", "embedded")).toBe(true);
    expect(hasBuiltInReasoningDefault("meta", "google-gemini-cli")).toBe(false);
    expect(hasBuiltInReasoningDefault("unknown", "muse")).toBe(false);
    expect(hasBuiltInReasoningDefault("google", "embedded")).toBe(true);
    expect(hasBuiltInReasoningDefault("google", "google-gemini-cli")).toBe(false);
  });

  it("gives later GPT generations the OpenAI defaults without the GPT-5 prompt", () => {
    const profile = resolveBuiltInModelProfile(
      { ...context, canonicalModelId: "gpt-6.2-sol" },
      undefined,
      policy,
    );
    expect(profile.resolved.profileId).toBe("openclaw/openai");
    expect(profile.resolved.common?.behavior?.chat?.prompt?.instructions).toBeUndefined();
    expect(profile.resolved.common?.behavior?.chat?.defaults).toEqual({
      tools: { parallelCalls: true },
      generation: { verbosity: "low" },
    });
  });

  it("selects one leaf while inheriting the shared GPT prompt and unrelated classes", () => {
    const profile = resolveBuiltInModelProfile(
      { ...context, classes: ["caller-class"] },
      undefined,
      policy,
    );
    expect(profile.resolved.profileId).toBe("openclaw/openai-gpt-5");
    expect(profile.resolved.ancestry.map(({ profileId }) => profileId)).toEqual([
      "openclaw/base",
      "openclaw/gpt-5",
      "openclaw/openai-gpt-5",
    ]);
    expect(profile.resolved.context.classes).toEqual(["caller-class", "openclaw:openai-gpt-5"]);
    expect(profile.resolved.common?.behavior?.chat?.prompt?.instructions).toBeDefined();
    expect(profile.resolved.common?.behavior?.chat?.defaults).toEqual({
      tools: { parallelCalls: true },
      generation: { verbosity: "low" },
    });
  });

  it.each([
    [
      { parallelToolCalls: false, textVerbosity: "high" },
      { parallel_tool_calls: false, textVerbosity: "high" },
    ],
    [
      { parallel_tool_calls: false, text_verbosity: "high" },
      { parallel_tool_calls: false, text_verbosity: "high" },
    ],
    [
      { parallelToolCalls: null, textVerbosity: null },
      { parallel_tool_calls: null, textVerbosity: null },
    ],
    [
      { parallelToolCalls: undefined, textVerbosity: undefined },
      { parallelToolCalls: undefined, textVerbosity: undefined },
    ],
  ])("keeps configured own values before run overrides: %o", (params, expected) => {
    const modelProfile = resolveBuiltInModelProfile(context, undefined, policy);
    const config = { agents: { defaults: { params } } };
    expect(
      resolveExtraParams({
        cfg: config,
        provider: "openai",
        modelId: "gpt-5.4",
        modelProfile,
        profilePolicy: policy,
      }),
    ).toEqual(expected);
  });

  it("keeps the pre-override canonical defaults alongside a later alias", () => {
    const modelProfile = resolveBuiltInModelProfile(context, undefined, policy);
    expect(
      resolvePreparedExtraParams({
        cfg: undefined,
        provider: "openai",
        modelId: "gpt-5.4",
        modelProfile,
        profilePolicy: policy,
        providerRuntimeHandle: handle,
        extraParamsOverride: { parallelToolCalls: false, textVerbosity: "high" },
      }),
    ).toEqual({
      parallel_tool_calls: true,
      text_verbosity: "low",
      parallelToolCalls: false,
      textVerbosity: "high",
    });
  });

  it("treats an explicitly deferred profile as absent rather than resolving another", () => {
    expect(
      resolvePreparedExtraParams({
        cfg: undefined,
        provider: "openai",
        modelId: "gpt-5.4",
        modelProfile: undefined,
        profilePolicy: policy,
        providerRuntimeHandle: handle,
      }),
    ).toEqual({});
  });

  it("keeps the original transport profile when native prompt selection has another owner", () => {
    const plan = buildAgentRuntimePlan({
      provider: "openai",
      modelId: "gpt-5.4",
      harnessRuntime: "codex",
      harnessId: "codex",
      modelProfile: undefined,
      providerRuntimeHandle: handle,
    });
    const before = plan.transport.extraParams;
    const nativeProfile = resolveBuiltInModelProfile(
      {
        providerId: "openclaw_token_sharing",
        canonicalModelId: "gpt-5.4",
        runtime: "codex",
        task: "chat",
      },
      undefined,
      policy,
    );
    plan.prompt.resolveSystemPromptContribution(
      { provider: "openai", modelId: "gpt-5.4", promptMode: "full" },
      {
        modelProfile: nativeProfile,
      },
    );
    expect(plan.modelProfile).toBeUndefined();
    expect(plan.transport.extraParams).toEqual(before);
    expect(before).toMatchObject({ parallel_tool_calls: true, text_verbosity: "low" });
  });
});
