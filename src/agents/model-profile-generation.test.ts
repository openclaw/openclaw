import { beforeAll, describe, expect, it } from "vitest";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import {
  resolveExtraParams,
  resolvePreparedExtraParams,
} from "./embedded-agent-runner/extra-params.js";
import { prepareModelProfilePrompt, resolveModelProfilePrompt } from "./model-profile-prompt.js";
import { prepareCandidateModelProfile } from "./model-profile-selection.js";
import type { ProviderModelProfilePolicy } from "./model-profile.types.js";
import {
  hasBuiltInReasoningDefault,
  resolveBuiltInModelProfile,
} from "./model-profiles/built-in.js";
import { buildAgentRuntimePlan } from "./runtime-plan/build.js";
import { buildAgentSystemPrompt } from "./system-prompt.js";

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
  it.each([
    ["gpt-6-astra", "openai-gpt-6-astra", "openai"],
    ["gpt-6.2-astra", "openai-gpt-6-astra", "openai"],
    ["gpt-6.3-astra", "openai-gpt-6-astra", "openai"],
    ["gpt-6-sol", "openai-gpt-6-sol", "openai"],
    ["gpt-6.1-sol", "openai-gpt-6-sol", "openai"],
    ["gpt-6.2-sol", "openai-gpt-6-sol", "openai"],
    ["gpt-5.6-sol", "openai-gpt-5-6-sol", "openai-gpt-5"],
  ])("selects the %s family with its previous prompt and defaults", (modelId, leaf, parent) => {
    const route = { ...context, canonicalModelId: modelId };
    const profile = resolveBuiltInModelProfile(route, undefined, policy);
    const previous = resolveBuiltInModelProfile(route, { defaults: `openclaw/${parent}` }, policy);
    expect(profile.resolved.profileId).toBe(`openclaw/${leaf}`);
    expect(previous.resolved.profileId).toBe(`openclaw/${parent}`);
    expect(previous.resolved.selection.source).toBe("defaults-explicit");
    expect(profile.resolved.common).toEqual(previous.resolved.common);
    expect(profile.toolSearch).toEqual(previous.toolSearch);
    expect(profile.codeMode).toEqual(previous.codeMode);
    for (const personality of ["friendly", "off"] as const) {
      const config = { plugins: { entries: { openai: { config: { personality } } } } };
      const render = (prepared: typeof profile) =>
        buildAgentSystemPrompt({
          workspaceDir: "/workspace/flagship-profile-fixture",
          promptContribution: resolveModelProfilePrompt(
            prepareModelProfilePrompt(prepared.resolved),
            config,
            "openai",
          ),
        });
      expect(render(profile)).toBe(render(previous));
    }
    const extraParams = (modelProfile: typeof profile) =>
      resolveExtraParams({
        cfg: undefined,
        provider: "openai",
        modelId,
        modelProfile,
        profilePolicy: policy,
      });
    expect(extraParams(profile)).toEqual(extraParams(previous));
    expect(extraParams(profile)).toEqual({ parallel_tool_calls: true, text_verbosity: "low" });
  });

  it.each([
    ["gpt-6-astra", "openclaw/openai-gpt-6-astra"],
    ["gpt-6.2-astra", "openclaw/openai-gpt-6-astra"],
    ["gpt-6.3-astra", "openclaw/openai-gpt-6-astra"],
    ["gpt-6-sol", "openclaw/openai-gpt-6-sol"],
    ["gpt-6.1-sol", "openclaw/openai-gpt-6-sol"],
    ["gpt-6.2-sol", "openclaw/openai-gpt-6-sol"],
    ["gpt-5.6-sol", "openclaw/openai-gpt-5-6-sol"],
  ])("preserves configured and automatic profile selection for %s", (modelId, profileId) => {
    for (const runtime of ["embedded", "codex"] as const) {
      const route = { ...context, canonicalModelId: modelId, wireModelId: modelId, runtime };
      const select = (selection: { agent?: string; defaults?: string }) =>
        resolveBuiltInModelProfile(route, selection, policy).resolved;
      expect(select({ agent: profileId, defaults: "openclaw/base" })).toMatchObject({
        profileId,
        selection: { source: "agent-explicit" },
      });
      expect(select({ defaults: profileId })).toMatchObject({
        profileId,
        selection: { source: "defaults-explicit" },
      });
      expect(select({ agent: "auto", defaults: "openclaw/base" })).toMatchObject({
        profileId,
        selection: { source: "class" },
      });
      expect(() =>
        resolveBuiltInModelProfile(
          { ...route, providerId: "clawrouter", classes: [profileId.replace("/", ":")] },
          { agent: profileId },
          policy,
        ),
      ).toThrow(expect.objectContaining({ issues: [profileId + ":mismatch:providerId"] }));
    }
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
    const packIdentity = "openclaw/built-in";
    expect(profile.toolSearch.origins.searchDefaultLimit).toMatchObject({
      profileId: "openclaw/base",
      kind: "base",
      packIdentity,
      inherited: true,
    });
    expect(profile.resolved.origins).toMatchObject({
      "/behavior/chat/prompt/instructions": { profileId: "openclaw/gpt-5", packIdentity },
      "/behavior/chat/defaults/generation/verbosity": {
        profileId: "openclaw/openai-gpt-5",
        packIdentity,
      },
    });
    expect(profile.resolved.context.classes).toEqual(["caller-class", "openclaw:openai-gpt-5"]);
    expect(profile.resolved.common?.behavior?.chat?.prompt?.instructions).toBeDefined();
    expect(profile.resolved.common?.behavior?.chat?.defaults).toEqual({
      tools: { parallelCalls: true },
      generation: { verbosity: "low" },
    });
  });

  it("tracks Foundry backing models without changing deployment ids or OpenAI request defaults", async () => {
    const foundry: ProviderModelProfilePolicy = await loadBundledPluginFacade({
      pluginId: "microsoft-foundry",
      artifactBasename: "provider-policy-api",
    });
    const selected = {
      provider: "microsoft-foundry",
      runtime: "openclaw",
      modelId: "deployment",
      wireModelId: "deployment",
      policy: foundry,
    };
    const first = prepareCandidateModelProfile({
      ...selected,
      modelParams: { canonicalModelId: "gpt-5.4" },
    });
    const second = prepareCandidateModelProfile({
      ...selected,
      modelParams: { canonicalModelId: "gpt-4o" },
      previous: first,
    });
    const restored = prepareCandidateModelProfile({
      ...selected,
      modelParams: { canonicalModelId: "gpt-5.4" },
      previous: second,
    });
    const explicit = prepareCandidateModelProfile({
      ...selected,
      modelParams: { canonicalModelId: "gpt-5.4" },
      config: { agents: { defaults: { modelProfile: "openclaw/base" } } },
      previous: restored,
    });
    for (const [prepared, gpt] of [
      [first, true],
      [second, false],
      [restored, true],
      [explicit, false],
    ] as const) {
      const { resolved } = prepared.modelProfile;
      expect(resolved.profileId).toBe(gpt ? "openclaw/gpt-5" : "openclaw/base");
      expect(resolved.context).toMatchObject({
        canonicalModelId: "deployment",
        wireModelId: "deployment",
      });
      const projected = resolveModelProfilePrompt(
        prepareModelProfilePrompt(resolved),
        undefined,
        selected.provider,
      );
      expect(Boolean(projected?.sectionOverrides?.interaction_style)).toBe(gpt);
      expect(resolved.common?.behavior?.chat?.defaults?.generation?.verbosity).toBeUndefined();
      expect(resolved.common?.behavior?.chat?.defaults?.tools?.parallelCalls).toBeUndefined();
    }
  });

  it("preserves the order of rejected bindings in selection diagnostics", () => {
    const { resolved } = resolveBuiltInModelProfile({ ...context, canonicalModelId: "unknown" });
    const ids = resolved.diagnostics.map(({ profileId }) => profileId);
    const sample = [
      "openclaw/gpt-5",
      "openclaw/openai-gpt-5",
      "openclaw/openai",
      "openclaw/google-gemini-3-5-flash",
      "openclaw/moonshot-kimi-k3",
      "openclaw/particle-1",
      "openclaw/kimi-k3",
      "openclaw/openrouter-deepseek-v4",
      "openclaw/deepseek-v4-flash",
    ];
    expect(ids.filter((id) => sample.includes(id))).toEqual(sample);
    expect(ids.filter((id) => id === "openclaw/meta-muse-spark-standard")).toHaveLength(4);
    const qwen = ids.indexOf("openclaw/qwen-4-max");
    expect(qwen).toBeGreaterThanOrEqual(0);
    expect(ids.indexOf("openclaw/meta-muse-spark-1-3")).toBeGreaterThan(qwen);
  });

  it("finds native reasoning defaults without treating shared prompt profiles as defaults", () => {
    expect(hasBuiltInReasoningDefault("meta", "muse")).toBe(true);
    expect(hasBuiltInReasoningDefault("meta", "embedded")).toBe(true);
    expect(hasBuiltInReasoningDefault("unknown", "muse")).toBe(false);
    expect(hasBuiltInReasoningDefault("google", "embedded")).toBe(true);
    expect(hasBuiltInReasoningDefault("google", "google-gemini-cli")).toBe(false);
    const { resolved } = resolveBuiltInModelProfile({
      providerId: "meta",
      canonicalModelId: "muse-spark-1.3",
      runtime: "muse",
      task: "chat",
    });
    expect(resolved.selection.source).toBe("model");
    expect(resolved.origins["/behavior/chat/defaults/reasoning/level"]).toMatchObject({
      profileId: "openclaw/meta-muse-spark-1-3",
      packIdentity: "openclaw/built-in",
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
