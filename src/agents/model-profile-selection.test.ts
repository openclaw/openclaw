import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createOwnedTestInstance } from "../plugins/plugin-instance.test-support.js";
import {
  prepareCandidateModelProfile,
  prepareProvisionalModelProfile,
} from "./model-profile-selection.js";
import type { ProviderModelProfilePolicy } from "./model-profile.types.js";
import { buildModelProfileReport } from "./system-prompt-profile-report.js";

const selected = {
  provider: "openai",
  modelId: "gpt-5.4",
  wireModelId: "gpt-5.4",
  runtime: "openclaw",
};

describe("candidate model profile preparation", () => {
  it.each([
    { defaults: undefined, agent: undefined, id: "openclaw/gpt-5", source: "class" },
    { defaults: "auto", agent: undefined, id: "openclaw/gpt-5", source: "class" },
    {
      defaults: "openclaw/base",
      agent: undefined,
      id: "openclaw/base",
      source: "defaults-explicit",
    },
    { defaults: "openclaw/base", agent: "auto", id: "openclaw/gpt-5", source: "class" },
    { defaults: "auto", agent: "openclaw/base", id: "openclaw/base", source: "agent-explicit" },
    {
      defaults: "openclaw/gpt-5",
      agent: "openclaw/base",
      id: "openclaw/base",
      source: "agent-explicit",
    },
  ])("selects $id from agent=$agent/defaults=$defaults", ({ defaults, agent, id, source }) => {
    const config: OpenClawConfig = {
      agents: { defaults: { modelProfile: defaults }, entries: { main: { modelProfile: agent } } },
    };
    const prepared = prepareCandidateModelProfile({ ...selected, config, agentId: "MAIN" });
    expect(prepared.modelProfile.resolved.profileId).toBe(id);
    expect(prepared.modelProfile.resolved.selection.source).toBe(source);
  });

  it.each([
    [1, "tiny"],
    [1_000_000_000, "tiny"],
    [1_000_000_001, "small"],
    [20_000_000_000, "small"],
    [20_000_000_001, "medium"],
    [50_000_000_000, "medium"],
    [50_000_000_001, "large"],
  ] as const)("classifies %d total parameters as %s", (parameterCount, modelSizeClass) => {
    const { modelProfile } = prepareCandidateModelProfile({
      ...selected,
      selectedModel: { parameterCount },
    });
    expect(modelProfile.resolved.context.modelSizeClass).toBe(modelSizeClass);
    expect(modelProfile.resolved.selection.source).toBe("class");
    expect(modelProfile.resolved.profileId).toBe("openclaw/gpt-5");
  });

  it.each([
    undefined,
    0,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
  ])("leaves size absent for an unknown or invalid total (%s)", (parameterCount) => {
    const { modelProfile } = prepareCandidateModelProfile({
      provider: "fixture",
      modelId: "fixture-70b",
      runtime: "embedded",
      selectedModel: { parameterCount },
      modelParams: { parameterCount: 70_000_000_000, activeParameters: 2_000_000_000 },
    });
    expect(modelProfile.resolved.context).not.toHaveProperty("modelSizeClass");
    expect(modelProfile.resolved.selection.source).toBe("baseline");
  });

  it.each([
    { runtime: "openclaw", nativeRuntime: "fixture-native" },
    { runtime: "fixture-native", nativeRuntime: undefined },
  ])("does not classify native routes for embedded profiles: %j", ({ runtime, nativeRuntime }) => {
    const { modelProfile } = prepareCandidateModelProfile({
      ...selected,
      runtime,
      selectedModel: { nativeRuntime, parameterCount: 20_000_000_000 },
    });
    expect(modelProfile.resolved.context).not.toHaveProperty("modelSizeClass");
  });

  it.each([
    [1, undefined, undefined, "small", "size"],
    [1_000_000_000, "auto", undefined, "small", "size"],
    [1_000_000_001, "openclaw/base", "auto", "small", "size"],
    [20_000_000_000, undefined, undefined, "small", "size"],
    [20_000_000_001, undefined, undefined, "base", "baseline"],
    [596_049_920, "openclaw/base", undefined, "base", "defaults-explicit"],
    [596_049_920, "openclaw/small", "openclaw/base", "base", "agent-explicit"],
    [undefined, "openclaw/small", undefined, "small", "defaults-explicit"],
  ] as const)(
    "selects by trusted total %s and overrides %s / %s",
    (parameterCount, defaults, agent, id, source) => {
      const { modelProfile } = prepareCandidateModelProfile({
        config: {
          agents: {
            defaults: { modelProfile: defaults },
            entries: { main: { modelProfile: agent } },
          },
        },
        agentId: "main",
        provider: "fixture",
        modelId: "unnamed",
        runtime: "openclaw",
        selectedModel: { parameterCount },
      });
      expect(modelProfile.resolved).toMatchObject({
        profileId: "openclaw/" + id,
        selection: { source },
      });
      if (id === "small") {
        expect(modelProfile.toolCatalog).toMatchObject({
          mode: "compact",
          origin: { profileId: "openclaw/small" },
        });
        expect(modelProfile.workspaceContext?.origin.profileId).toBe("openclaw/small");
        expect(Object.isFrozen(modelProfile.workspaceContext?.defaults.files)).toBe(true);
        expect(modelProfile.codeMode?.origins.enabled?.profileId).toBe("openclaw/base");
      } else {
        expect(modelProfile.toolCatalog).toBeUndefined();
        expect(modelProfile.workspaceContext).toBeUndefined();
      }
    },
  );

  it("refreshes the presentation on size transitions and excludes native runtimes", () => {
    const route = { provider: "fixture", modelId: "unnamed", runtime: "embedded" };
    const large = prepareCandidateModelProfile({
      ...route,
      selectedModel: { parameterCount: 21_000_000_000 },
    });
    const tiny = prepareCandidateModelProfile({
      ...route,
      previous: large,
      selectedModel: { parameterCount: 596_049_920 },
    });
    expect(tiny.modelProfile.resolved.profileId).toBe("openclaw/small");
    expect(
      prepareCandidateModelProfile({ ...route, previous: tiny }).modelProfile.resolved.profileId,
    ).toBe("openclaw/base");
    expect(
      prepareCandidateModelProfile({
        ...route,
        previous: tiny,
        selectedModel: { parameterCount: 990_000_000 },
      }),
    ).toBe(tiny);
    const native = { ...route, runtime: "fixture-native", agentId: "main" };
    const inherited = buildModelProfileReport(
      prepareCandidateModelProfile({
        ...native,
        config: { agents: { defaults: { modelProfile: "openclaw/small" } } },
      }).modelProfile,
    );
    expect(inherited).toMatchObject({ profileId: "openclaw/base", selectionSource: "baseline" });
    expect(inherited.diagnostics[0]).toEqual({
      profileId: "openclaw/small",
      reason: "openclaw/small:mismatch:runtime",
    });
    expect(() =>
      prepareCandidateModelProfile({
        ...native,
        config: {
          agents: {
            defaults: { modelProfile: "openclaw/small" },
            entries: { main: { modelProfile: "openclaw/small" } },
          },
        },
      }),
    ).toThrow("Explicit profile does not apply");
  });

  it("invalidates captured selection values and preserves the prior profile", () => {
    const agent: { modelProfile?: string } = {};
    const config: OpenClawConfig = {
      agents: { defaults: { modelProfile: "openclaw/base" }, entries: { main: agent } },
    };
    const first = prepareCandidateModelProfile({ ...selected, config, agentId: "main" });
    expect(
      prepareCandidateModelProfile({ ...selected, config, agentId: "main", previous: first }),
    ).toBe(first);
    agent.modelProfile = "auto";
    const automatic = prepareCandidateModelProfile({
      ...selected,
      config,
      agentId: "main",
      previous: first,
    });
    expect(automatic).not.toBe(first);
    expect(automatic.modelProfile.resolved.profileId).toBe("openclaw/gpt-5");
    expect(first.selection).toEqual({ defaults: "openclaw/base", agent: undefined });
    expect(first.modelProfile.resolved.selection.source).toBe("defaults-explicit");
    agent.modelProfile = "openclaw/base";
    const authored = prepareCandidateModelProfile({
      ...selected,
      config,
      agentId: "main",
      previous: automatic,
    });
    expect(authored.modelProfile.resolved.selection.source).toBe("agent-explicit");
    expect(Object.isFrozen(authored.selection)).toBe(true);
  });

  it.each([
    ["unknown/missing", "Unknown profile: unknown/missing"],
    ["openclaw/google-gemini-3-5-flash", "Explicit profile does not apply"],
  ])("keeps canonical missing/incompatible errors for %s", (modelProfile, message) => {
    expect(() =>
      prepareCandidateModelProfile({
        ...selected,
        config: { agents: { defaults: { modelProfile } } },
      }),
    ).toThrow(message);
  });

  it("reuses one immutable profile for unchanged selected facts and policy", () => {
    const policy: ProviderModelProfilePolicy = {
      resolveModelProfileClasses: ({ classes }) => classes,
    };
    const first = prepareCandidateModelProfile({ ...selected, policy });
    const next = prepareCandidateModelProfile({
      ...selected,
      runtime: "embedded",
      policy: { ...policy },
      previous: first,
    });
    expect(next).toBe(first);
    expect(next.modelProfile).toBe(first.modelProfile);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.modelProfile)).toBe(true);
    expect(Object.isFrozen(first.modelProfile.resolved.context)).toBe(true);
    expect(Object.isFrozen(first.policy)).toBe(true);
    expect(first.modelProfile.resolved.context).toEqual({
      providerId: "openai",
      canonicalModelId: "gpt-5.4",
      wireModelId: "gpt-5.4",
      runtime: "embedded",
      task: "chat",
      classes: ["openclaw:gpt-5-prompt"],
    });
  });

  it.each([
    { provider: "openrouter" },
    { modelId: "gpt-5.5" },
    { wireModelId: "gpt-5.4-revision" },
    { runtime: "codex" },
  ])("replaces the profile when selected facts change: %o", (replacement) => {
    const first = prepareCandidateModelProfile(selected);
    const next = prepareCandidateModelProfile({ ...selected, ...replacement, previous: first });
    expect(next).not.toBe(first);
    expect(next.modelProfile).not.toBe(first.modelProfile);
    expect(first.modelProfile.resolved.context.canonicalModelId).toBe("gpt-5.4");
    expect(first.modelProfile.resolved.context.runtime).toBe("embedded");
  });

  it("preserves the declared backing bytes and invalidates reuse when they change", () => {
    const seen: Array<string | undefined> = [];
    const policy: ProviderModelProfilePolicy = {
      resolveModelProfileClasses: ({ catalogCanonicalModelId, classes }) => {
        seen.push(catalogCanonicalModelId);
        return classes;
      },
    };
    const modelParams = { canonicalModelId: "" };
    const first = prepareCandidateModelProfile({ ...selected, policy, modelParams });
    modelParams.canonicalModelId = " backing-model ";
    const next = prepareCandidateModelProfile({
      ...selected,
      policy,
      modelParams,
      previous: first,
    });
    expect(first.catalogCanonicalModelId).toBe("");
    expect(next.catalogCanonicalModelId).toBe(" backing-model ");
    expect(next).not.toBe(first);
    expect(prepareCandidateModelProfile({ ...selected, policy, modelParams, previous: next })).toBe(
      next,
    );
    const undeclared = prepareCandidateModelProfile({
      ...selected,
      policy,
      modelParams: { canonicalModelId: 5 },
      previous: next,
    });
    expect(undeclared.catalogCanonicalModelId).toBeUndefined();
    expect(seen).toEqual(["", " backing-model ", undefined]);
  });

  it("replaces a profile when the selected owner policy changes", () => {
    const first = prepareCandidateModelProfile(selected);
    const next = prepareCandidateModelProfile({
      ...selected,
      previous: first,
      policy: { resolveModelProfileClasses: () => [] },
    });
    expect(next).not.toBe(first);
    expect(next.modelProfile.resolved.profileId).toBe("openclaw/base");
    expect(first.modelProfile.resolved.profileId).toBe("openclaw/gpt-5");
  });

  it("keeps the prepared policy identity when its input object is later changed", () => {
    const policy: ProviderModelProfilePolicy = {
      resolveModelProfileClasses: ({ classes }) => classes,
    };
    const first = prepareCandidateModelProfile({ ...selected, policy });
    policy.resolveModelProfileClasses = () => [];
    const next = prepareCandidateModelProfile({ ...selected, policy, previous: first });
    expect(next).not.toBe(first);
    expect(first.modelProfile.resolved.profileId).toBe("openclaw/gpt-5");
    expect(next.modelProfile.resolved.profileId).toBe("openclaw/base");
  });

  it("replaces a managed artifact binding and reuses the captured runtime binding", () => {
    const instance = createOwnedTestInstance("profile-policy", "bundled");
    let selections = 0;
    const resolveModelProfileClasses: NonNullable<
      ProviderModelProfilePolicy["resolveModelProfileClasses"]
    > = ({ classes }) => {
      expect(instance.hasActiveCall).toBe(true);
      selections += 1;
      return classes;
    };
    const artifact = instance.wrap({ resolveModelProfileClasses });
    const runtime = instance.wrap({ id: "profile-policy", resolveModelProfileClasses });
    expect(runtime.resolveModelProfileClasses).not.toBe(artifact.resolveModelProfileClasses);
    const early = prepareCandidateModelProfile({ ...selected, policy: artifact });
    const capturedPolicy = { resolveModelProfileClasses: runtime.resolveModelProfileClasses };
    const materialized = prepareCandidateModelProfile({
      ...selected,
      policy: capturedPolicy,
      previous: early,
    });
    expect(materialized).not.toBe(early);
    expect(selections).toBe(2);
    expect(
      prepareCandidateModelProfile({
        ...selected,
        policy: capturedPolicy,
        previous: materialized,
      }),
    ).toBe(materialized);
    expect(selections).toBe(2);
  });
});

describe("provisional model profile preparation", () => {
  const config: OpenClawConfig = {
    agents: { defaults: { modelProfile: "openclaw/openai-gpt-5" } },
  };
  const outer = { provider: "anthropic", modelId: "claude-opus-4-1", runtime: "codex" };

  it("defers a pinned native identity without validating its outer route", () => {
    expect(
      prepareProvisionalModelProfile({
        ...outer,
        config,
        sessionEntry: { agentHarnessId: "codex", modelSelectionLocked: true },
      }),
    ).toBeUndefined();
  });

  it.each([
    undefined,
    { agentHarnessId: "codex" },
    {
      agentHarnessId: "codex",
      modelSelectionLocked: true,
      pluginOwnerId: "other-owner",
    },
  ])("defers an inapplicable profile before route selection: %o", (sessionEntry) => {
    expect(prepareProvisionalModelProfile({ ...outer, config, sessionEntry })).toBeUndefined();
  });

  it("keeps unknown profile errors before route selection", () => {
    expect(() =>
      prepareProvisionalModelProfile({
        ...selected,
        config: { agents: { defaults: { modelProfile: "fixture/missing" } } },
      }),
    ).toThrow("Unknown profile: fixture/missing");
  });

  it("validates the actual native model at its prompt boundary", () => {
    expect(
      prepareCandidateModelProfile({ ...selected, runtime: "codex", config }).modelProfile.resolved
        .profileId,
    ).toBe("openclaw/openai-gpt-5");
    expect(() => prepareCandidateModelProfile({ ...outer, config })).toThrow(
      "Explicit profile does not apply",
    );
  });
});
