import { parseAgentProfileV2Yaml, type AgentProfileV2Resource } from "agentprofiles";
import { assert, describe, expect, it, vi } from "vitest";
import {
  expectedThinking,
  expectedProfileThinking,
} from "../../test/helpers/expected-thinking-selection.js";
import { isProviderThinkLevel, type ThinkLevel } from "../auto-reply/thinking.shared.js";
import type { OpenClawConfig } from "../config/types.js";
import type { Model } from "../llm/types.js";
import { createAssistantMessageEventStream } from "../llm/utils/event-stream.js";
import { loadPluginRegistryHandle } from "../plugins/loader.js";
import { loadPluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { resolveDirectBundledProviderPolicySurface } from "../plugins/provider-policy-surface.js";
import { disposePluginRegistryInstances } from "../plugins/runtime.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { resolveAttemptThinkLevel } from "./embedded-agent-runner/run/runtime-resolution.js";
import { configFor, modelDefinition } from "./model-auth.fixtures.test-support.js";
import type { ModelCatalogEntry } from "./model-catalog.types.js";
import { prepareCandidateModelProfile } from "./model-profile-selection.js";
import {
  prepareThinkingAttemptFixture,
  prepareThinkingProfileFixture,
} from "./model-profile-thinking.test-support.js";
import { prepareOpenClawModelProfiles } from "./model-profile.js";
import { BASE_MODEL_PROFILE_YAML } from "./model-profiles/base.generated.js";
import { PLUGIN_MODEL_PROFILE_BINDINGS } from "./model-profiles/plugin-bindings.generated.js";
import { resolveThinkingDefault, resolveThinkingSelection } from "./model-thinking-default.js";
import type { StreamFn } from "./runtime/index.js";

const metadataSnapshot = createPluginMetadataSnapshotFixture({ plugins: [] });
type Agents = NonNullable<OpenClawConfig["agents"]>;
const config = (
  defaults: Agents["defaults"],
  alpha?: NonNullable<Agents["entries"]>[string],
): OpenClawConfig => ({ agents: { defaults, ...(alpha ? { entries: { alpha } } : {}) } });
const modelThinking = (key: string, thinking?: string | boolean) => ({
  [key]: { params: { thinking } },
});
const resolveFor =
  (
    provider: string,
    model: string,
    options: Partial<Parameters<typeof resolveThinkingDefault>[0]> = {},
  ) =>
  (cfg: OpenClawConfig) =>
    resolveThinkingDefault({ ...options, cfg, provider, model });

vi.mock("../plugins/current-plugin-metadata-snapshot.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/current-plugin-metadata-snapshot.js")>()),
  getCurrentPluginMetadataSnapshot: () => metadataSnapshot,
}));

function policyResolver(provider: string, model: string, agentId?: string, agentRuntime?: string) {
  const resolveThinkingProfile = resolveDirectBundledProviderPolicySurface(
    provider === "kimi" ? "kimi-coding" : provider,
  )?.resolveThinkingProfile;
  if (!resolveThinkingProfile) {
    throw new Error(`Missing thinking policy for ${provider}`);
  }
  return resolveFor(provider, model, {
    agentId,
    agentRuntime,
    catalog: [{ provider, id: model, reasoning: true }],
    providerPolicySource: { providers: [{ provider: { id: provider, resolveThinkingProfile } }] },
  });
}

describe("resolveThinkingDefault", () => {
  it.each([
    [false, undefined, "off"],
    ["high", "minimal", "minimal"],
  ] as const)("agent precedence (%s, %s)", (thinking, agentDefault, expected) => {
    const key = "fixture/reasoning-model";
    const cfg = config(
      { thinkingDefault: "low", models: modelThinking(key, "high") },
      { thinkingDefault: agentDefault, models: modelThinking(key, thinking) },
    );
    expect(resolveFor("fixture", "reasoning-model", { agentId: "alpha" })(cfg)).toBe(expected);
  });

  it.each([
    [false, "off"],
    [undefined, "high"],
  ] as const)("isolates a declared fallback's thinking override (%s)", (thinking, expected) => {
    const cfg = {
      ...configFor("custom", "https://custom.example/v1", {
        models: [modelDefinition("model"), modelDefinition("custom/model")],
      }),
      ...config(
        { models: modelThinking("custom/custom/model", "high") },
        {
          model: { primary: "custom/model", fallbacks: ["custom/custom/model"] },
          models: {
            ...modelThinking("custom/model", "low"),
            ...(thinking === undefined ? {} : modelThinking("custom/custom/model", thinking)),
          },
        },
      ),
    };
    const agent = { agentId: "alpha" };
    expect(resolveFor("custom", "model", agent)(cfg)).toBe("low");
    expect(resolveFor("custom", "custom/model", agent)(cfg)).toBe(expected);
  });

  it("accepts legacy duplicated OpenRouter keys for per-model thinking", () => {
    const model = "openrouter/hunter-alpha";
    const cfg = config({ models: modelThinking(`openrouter/${model}`, "high") });
    expect(resolveFor("openrouter", model)(cfg)).toBe("high");
  });

  it("honors configured anthropic/claude-opus-5 policy with reasoning=true", () => {
    const provider = "anthropic",
      model = "claude-opus-5";
    const resolve = policyResolver(provider, model, undefined, "openclaw");
    expect(resolve(config({ model: { primary: `${provider}/${model}` } }))).toBe("high");
  });

  it.each([
    ["Kimi-K3", undefined, undefined, "off"],
    ["Kimi-K3", "max", undefined, "max"],
    ["Kimi-K3", "low", "medium", "medium"],
    ["k3", undefined, undefined, "high"],
    ["k3-256k", undefined, undefined, "high"],
  ] as const)(
    "preserves fresh and serialized Kimi defaults (%s, thinking=%s, agent=%s)",
    (model, thinking, agentDefault, expected) => {
      const resolve = policyResolver("kimi", model, "alpha");
      const fresh = config(
        {
          model: { primary: `kimi/${model}` },
          models: modelThinking(`kimi/${model}`, thinking),
        },
        { thinkingDefault: agentDefault },
      );
      expect(resolve(fresh), "fresh").toBe(expected);
      // oxlint-disable-next-line unicorn/prefer-structured-clone -- Persisted JSON omits undefined preferences.
      expect(resolve(JSON.parse(JSON.stringify(fresh))), "serialized existing").toBe(expected);
    },
  );

  it("honors configured provider models that disable reasoning", () => {
    const cfg = configFor("google", "https://generativelanguage.googleapis.com/v1beta", {
      api: "google-generative-ai",
      models: [modelDefinition("gemma-4-26b-a4b-it", { reasoning: false })],
    });
    expect(resolveFor("google", "gemma-4-26b-a4b-it")(cfg)).toBe("off");
  });
});

describe.each([
  { provider: "google", modelId: "gemini-4-hydrogen" },
  { provider: "google-vertex", modelId: "gemini-4-hydrogen" },
  { provider: "google-gemini-cli", modelId: "gemini-4-hydrogen" },
  { provider: "google", modelId: "gemini-helium" },
  { provider: "google-vertex", modelId: "gemini-helium" },
  { provider: "google-gemini-cli", modelId: "gemini-helium" },
])("$provider/$modelId thinking default", ({ provider, modelId }) => {
  const agentRuntime = "openclaw";
  const resolveThinkingProfile =
    resolveDirectBundledProviderPolicySurface("google")?.resolveThinkingProfile;
  assert(resolveThinkingProfile);
  const providerPolicySource =
    provider === "google"
      ? undefined
      : { providers: [{ provider: { id: provider, resolveThinkingProfile } }] };
  const model = { provider, id: modelId, name: modelId, reasoning: true };
  const preparedModelProfile = prepareCandidateModelProfile({
    provider,
    modelId,
    wireModelId: modelId,
    runtime: agentRuntime,
  });
  const session = {
    provider,
    model: modelId,
    agentRuntime,
    catalog: [model],
    cfg: {},
    ...(providerPolicySource ? { providerPolicySource } : {}),
  };
  const run = { provider, modelId, agentRuntime, model };

  it("selects high in a new session and a standalone run", () => {
    expect.soft(resolveThinkingSelection(session).level).toBe("high");
    expect.soft(resolveThinkingSelection({ ...session, preparedModelProfile })).toMatchObject({
      level: "high",
      requestedProfileDefault: true,
    });
    if (provider === "google") {
      expect.soft(resolveAttemptThinkLevel(prepareThinkingAttemptFixture(run))).toBe("high");
      expect
        .soft(
          resolveAttemptThinkLevel(prepareThinkingAttemptFixture({ ...run, preparedModelProfile })),
        )
        .toBe("high");
    }
  });

  it("respects a per-model preference with no session override", () => {
    const cfg = config({ models: modelThinking(`${provider}/${modelId}`, "low") });
    expect(resolveThinkingSelection({ ...session, preparedModelProfile, cfg }).level).toBe("low");
    expect(
      resolveAttemptThinkLevel(
        prepareThinkingAttemptFixture({ ...run, preparedModelProfile, config: cfg }),
      ),
    ).toBe("low");
  });

  it.each(["low", "medium", "high"] as const)("honors explicit %s", (level) => {
    expect(resolveThinkingSelection({ ...session, preparedModelProfile, level }).level).toBe(level);
    expect(
      resolveAttemptThinkLevel(
        prepareThinkingAttemptFixture({ ...run, preparedModelProfile, requested: level }),
      ),
    ).toBe(level);
  });

  it("maps legacy saved adaptive onto high", () => {
    expect(
      resolveThinkingSelection({ ...session, preparedModelProfile, level: "adaptive" }),
    ).toMatchObject({
      requestedLevel: "adaptive",
      level: "high",
      supported: false,
    });
  });
});

describe.each(["google", "google-vertex", "google-gemini-cli"])(
  "%s/gemini-4-neon thinking default",
  (provider) => {
    const modelId = "gemini-4-neon";
    const agentRuntime = "openclaw";
    const resolveThinkingProfile =
      resolveDirectBundledProviderPolicySurface("google")?.resolveThinkingProfile;
    assert(resolveThinkingProfile);
    const providerPolicySource =
      provider === "google"
        ? undefined
        : { providers: [{ provider: { id: provider, resolveThinkingProfile } }] };
    const model = { provider, id: modelId, name: modelId, reasoning: true };
    const preparedModelProfile = prepareCandidateModelProfile({
      provider,
      modelId,
      wireModelId: modelId,
      runtime: agentRuntime,
    });
    const session = {
      provider,
      model: modelId,
      agentRuntime,
      catalog: [model],
      cfg: {},
      ...(providerPolicySource ? { providerPolicySource } : {}),
    };
    const run = { provider, modelId, agentRuntime, model };

    it("keeps medium in a new session and a standalone run", () => {
      expect.soft(resolveThinkingSelection(session).level).toBe("medium");
      expect
        .soft(resolveThinkingSelection({ ...session, preparedModelProfile }).level)
        .toBe("medium");
      expect.soft(resolveAttemptThinkLevel(prepareThinkingAttemptFixture(run))).toBe("medium");
      expect
        .soft(
          resolveAttemptThinkLevel(prepareThinkingAttemptFixture({ ...run, preparedModelProfile })),
        )
        .toBe("medium");
    });
  },
);

describe("Gemini 3.5 Flash profile default", () => {
  const modelId = "gemini-3.5-flash";
  const studio = "https://generativelanguage.googleapis.com/v1beta";
  const routes = [
    { name: "official Interactions", api: "google-interactions", baseUrl: studio },
    { name: "authored GenerateContent", api: "google-generative-ai", baseUrl: studio },
    {
      name: "authored proxy",
      api: "google-generative-ai",
      baseUrl: "https://proxy.example.test/v1beta",
    },
    {
      name: "authored Vertex transport on logical Google",
      api: "google-vertex",
      baseUrl: "https://us-central1-aiplatform.googleapis.com",
    },
  ] as const;
  const cases: Array<{
    name: string;
    row: Partial<ModelCatalogEntry>;
    cfg?: OpenClawConfig;
    level?: ThinkLevel;
    reply: ThinkLevel;
    standalone: ThinkLevel;
    accepted?: true;
  }> = [
    ...routes.map(({ name, api, baseUrl }) => ({
      name,
      row: { api, baseUrl },
      reply: "medium" as const,
      standalone: "medium" as const,
      accepted: true as const,
    })),
    {
      name: "reasoning disabled in catalog",
      row: { reasoning: false },
      reply: "off",
      standalone: "off",
    },
    {
      name: "reasoning unreported in catalog",
      row: { reasoning: undefined },
      reply: "off",
      standalone: "off",
    },
    {
      name: "Medium unavailable on the wire row",
      row: { thinkingLevelMap: { medium: null } },
      reply: "low",
      standalone: "medium",
    },
    {
      name: "authored catalog ladder and default",
      row: { compat: { defaultThinkingLevel: "low", thinkingLevels: ["off", "low", "high"] } },
      reply: "low",
      standalone: "medium",
    },
    {
      name: "explicit Off",
      row: {},
      level: "off",
      reply: "off",
      standalone: "off",
    },
    {
      name: "operator thinking=false",
      row: {},
      cfg: config({ models: modelThinking("google/gemini-3.5-flash", false) }),
      reply: "off",
      standalone: "off",
    },
  ];

  it.each(cases)(
    "preserves raw defaults and supported attempts for $name",
    ({ row, cfg = {}, level, reply, standalone, accepted }) => {
      const model: ModelCatalogEntry = {
        provider: "google",
        id: modelId,
        name: "Gemini 3.5 Flash",
        api: "google-interactions",
        baseUrl: studio,
        reasoning: true,
        ...row,
      };
      const preparedModelProfile = prepareCandidateModelProfile({
        provider: model.provider,
        modelId,
        wireModelId: model.id,
        runtime: "openclaw",
      });
      expect(preparedModelProfile.modelProfile.resolved).toMatchObject({
        profileId: "openclaw/google-gemini-3-5-flash",
        selection: { source: "model" },
        context: {
          providerId: "google",
          canonicalModelId: modelId,
          wireModelId: model.id,
          runtime: "embedded",
        },
      });

      const input = {
        cfg,
        provider: model.provider,
        model: modelId,
        catalog: [model],
        agentRuntime: "openclaw",
        level,
      };
      const expected = { requestedLevel: reply, level: reply, supported: true };
      expect(resolveThinkingSelection(input)).toEqual(expected);
      expect(resolveThinkingSelection({ ...input, preparedModelProfile })).toEqual({
        ...expected,
        ...(accepted ? { requestedProfileDefault: true } : {}),
      });

      const attempt = {
        config: cfg,
        provider: model.provider,
        modelId,
        model,
        agentRuntime: "openclaw",
        requested: level,
      };
      if (level === undefined) {
        expect(
          resolveThinkingDefault({
            cfg,
            provider: model.provider,
            model: modelId,
            catalog: [{ provider: model.provider, id: modelId, reasoning: model.reasoning }],
          }),
        ).toBe(standalone);
      }
      expect(resolveAttemptThinkLevel(prepareThinkingAttemptFixture(attempt))).toBe(reply);
      expect(
        resolveAttemptThinkLevel(
          prepareThinkingAttemptFixture({ ...attempt, preparedModelProfile }),
        ),
      ).toBe(reply);
    },
  );

  it.each([
    ["google", "gemini-3.5-flash-lite", "openclaw"],
    ["google", "gemini-3.5-flash-preview-06-17", "openclaw"],
    ["google", "gemini-flash-latest", "openclaw"],
    ["google-vertex", modelId, "openclaw"],
    ["google-gemini-cli", modelId, "cli"],
    ["google", modelId, "codex"],
  ] as const)("keeps %s/%s on %s outside the profile", (provider, id, runtime) => {
    const profile = prepareCandidateModelProfile({
      provider,
      modelId: id,
      wireModelId: id,
      runtime,
    });
    expect(profile.modelProfile.resolved.profileId).toBe("openclaw/base");
    expect(profile.modelProfile.resolved.context.wireModelId).toBe(id);
  });
});

describe.each(["glm-5.3", "glm-5.3-flash", "glm-5.3-flashx", "glm-5.3-flashx-legal"])(
  "%s profile default",
  (modelId) => {
    const resolveThinkingProfile =
      resolveDirectBundledProviderPolicySurface("zai")?.resolveThinkingProfile;
    if (!resolveThinkingProfile) {
      throw new Error("Missing Z.AI thinking policy");
    }
    const providerPolicySource = {
      providers: [{ provider: { id: "zai", resolveThinkingProfile } }],
    };
    const cases: Array<{
      name: string;
      row?: Partial<ModelCatalogEntry>;
      cfg?: OpenClawConfig;
      level?: ThinkLevel;
      wireModelId?: string;
      expected: { requestedLevel: ThinkLevel; level: ThinkLevel; supported: boolean };
      withoutProfile?: { requestedLevel: ThinkLevel; level: ThinkLevel; supported: boolean };
      accepted?: true;
    }> = [
      {
        name: "implicit max",
        expected: { requestedLevel: "max", level: "max", supported: true },
        accepted: true,
      },
      {
        name: "explicit low",
        level: "low",
        expected: { requestedLevel: "low", level: "low", supported: true },
      },
      {
        name: "explicit off still lowers to low",
        level: "off",
        expected: { requestedLevel: "off", level: "low", supported: false },
      },
      {
        name: "configured thinking false",
        cfg: config({ models: modelThinking(`zai/${modelId}`, false) }),
        expected: { requestedLevel: "off", level: "low", supported: false },
      },
      {
        name: "reasoning disabled",
        row: { reasoning: false },
        expected: { requestedLevel: "off", level: "off", supported: true },
      },
      {
        name: "reasoning unreported",
        row: { reasoning: undefined },
        expected: { requestedLevel: "max", level: "max", supported: true },
        accepted: true,
      },
      {
        name: "max unavailable",
        row: { thinkingLevelMap: { max: null } },
        expected:
          modelId === "glm-5.3"
            ? { requestedLevel: "max", level: "high", supported: false }
            : { requestedLevel: "low", level: "low", supported: true },
        withoutProfile: { requestedLevel: "low", level: "low", supported: true },
        ...(modelId === "glm-5.3" ? { accepted: true as const } : {}),
      },
      {
        name: "catalog-owned ladder and default",
        row: { compat: { defaultThinkingLevel: "low", thinkingLevels: ["low", "high", "max"] } },
        expected: { requestedLevel: "low", level: "low", supported: true },
      },
      {
        name: "different wire identity",
        wireModelId: "glm-5.3-other",
        expected: { requestedLevel: "max", level: "max", supported: true },
      },
      {
        name: "different backing identity",
        row: { params: { canonicalModelId: "other-model" } },
        expected: { requestedLevel: "max", level: "max", supported: true },
      },
    ];

    it.each(cases)(
      "resolves $name",
      ({ row, cfg = {}, level, wireModelId, expected, withoutProfile, accepted }) => {
        const model: ModelCatalogEntry = {
          provider: "zai",
          id: modelId,
          name: "GLM-5.3",
          api: "openai-completions",
          baseUrl: "https://api.z.ai/api/paas/v4",
          reasoning: true,
          ...row,
        };
        const preparedModelProfile = prepareCandidateModelProfile({
          provider: "zai",
          modelId,
          wireModelId: wireModelId ?? model.id,
          runtime: "openclaw",
        });
        const input = {
          cfg,
          provider: "zai",
          model: modelId,
          catalog: [model],
          agentRuntime: "openclaw",
          providerPolicySource,
          level,
        };
        expect(resolveThinkingSelection(input)).toEqual(withoutProfile ?? expected);
        expect(resolveThinkingSelection({ ...input, preparedModelProfile })).toEqual({
          ...expected,
          ...(accepted ? { requestedProfileDefault: true } : {}),
        });
      },
    );
  },
);

it("keeps the Meta owner's Muse Spark default and existing precedence", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const cfg: OpenClawConfig = {
      plugins: {
        enabled: true,
        allow: ["meta"],
        entries: { meta: { enabled: true } },
        slots: { memory: "none" },
      },
    };
    const loaderOptions = { config: cfg, env: state.env, workspaceDir: state.workspaceDir };
    const metadata = loadPluginMetadataSnapshot({
      ...loaderOptions,
      pluginIds: ["meta"],
      allowCurrent: false,
      preferPersisted: false,
    });
    const registry = loadPluginRegistryHandle({
      ...loaderOptions,
      manifestRegistry: metadata.manifestRegistry,
      onlyPluginIds: ["meta"],
      cache: false,
      throwOnLoadError: true,
    });
    try {
      expect(
        registry.providers.find(
          ({ pluginId, provider }) => pluginId === "meta" && provider.id === "meta",
        )?.provider.resolveThinkingProfile,
      ).toBeTypeOf("function");
      const provider = "meta";
      const model = "muse-spark-1.3";
      const agentRuntime = "muse";
      const nativeRow: ModelCatalogEntry = {
        provider,
        id: model,
        name: "Muse Spark 1.3",
        nativeRuntime: "muse",
      };
      const preparedModelProfile = prepareCandidateModelProfile({
        provider,
        modelId: model,
        wireModelId: nativeRow.id,
        runtime: agentRuntime,
      });
      expect(preparedModelProfile.modelProfile.resolved).toMatchObject({
        profileId: "openclaw/meta-muse-spark-1-3",
        selection: { source: "model" },
        common: { behavior: { chat: { defaults: { reasoning: { level: "high" } } } } },
      });
      const cases: Array<{
        name: string;
        row?: Partial<ModelCatalogEntry>;
        cfg?: OpenClawConfig;
        level?: ThinkLevel;
        requested: ThinkLevel;
        effective: ThinkLevel;
        accepted?: true;
      }> = [
        { name: "sparse native inventory", requested: "high", effective: "high", accepted: true },
        {
          name: "reasoning disabled",
          row: { reasoning: false },
          requested: "off",
          effective: "off",
        },
        {
          name: "High unavailable",
          row: { reasoning: true, thinkingLevelMap: { high: null } },
          requested: "medium",
          effective: "medium",
        },
        {
          name: "High missing from the declared efforts",
          row: { compat: { supportedReasoningEfforts: ["medium"] } },
          requested: "high",
          effective: "high",
        },
        {
          name: "row-owned default",
          row: { compat: { defaultThinkingLevel: "low", thinkingLevels: ["off", "low", "high"] } },
          requested: "low",
          effective: "low",
        },
        { name: "explicit Off", level: "off", requested: "off", effective: "off" },
        { name: "explicit Adaptive", level: "adaptive", requested: "adaptive", effective: "high" },
        {
          name: "operator thinking=false",
          cfg: config({ models: modelThinking(`${provider}/${model}`, false) }),
          requested: "off",
          effective: "off",
        },
      ];
      for (const testCase of cases) {
        const input = {
          cfg: testCase.cfg ?? cfg,
          provider,
          model,
          agentRuntime,
          catalog: [{ ...nativeRow, ...testCase.row }],
          level: testCase.level,
          providerPolicySource: registry,
        };
        const expected = expectedThinking(
          testCase.requested,
          testCase.effective,
          testCase.level !== "adaptive",
        );
        expect(resolveThinkingSelection(input), testCase.name).toEqual(expected);
        expect(resolveThinkingSelection({ ...input, preparedModelProfile }), testCase.name).toEqual(
          {
            ...expected,
            ...(testCase.accepted ? { requestedProfileDefault: true } : {}),
          },
        );
      }
      for (const modelId of ["muse-spark-1.3-contributor", "muse-spark-1.2"]) {
        const sibling = prepareCandidateModelProfile({
          provider,
          modelId,
          wireModelId: modelId,
          runtime: agentRuntime,
        });
        expect(sibling.modelProfile.resolved.profileId, modelId).toBe(
          "openclaw/meta-muse-spark-standard",
        );
      }
      for (const route of [
        { provider, modelId: "muse-spark-1.3-preview", runtime: agentRuntime },
        { provider: "other", modelId: model, runtime: agentRuntime },
      ]) {
        const profile = prepareCandidateModelProfile({ ...route, wireModelId: route.modelId });
        expect(profile.modelProfile.resolved.profileId, JSON.stringify(route)).toBe(
          "openclaw/base",
        );
      }
    } finally {
      await disposePluginRegistryInstances(registry);
    }
  });
});

describe("GLM 5.2 profile default", () => {
  const modelId = "glm-5.2";
  const resolveThinkingProfile =
    resolveDirectBundledProviderPolicySurface("zai")?.resolveThinkingProfile;
  if (!resolveThinkingProfile) {
    throw new Error("Missing Z.AI thinking policy");
  }
  const providerPolicySource = {
    providers: [{ provider: { id: "zai", resolveThinkingProfile } }],
  };
  const cases: Array<{
    name: string;
    row?: Partial<ModelCatalogEntry>;
    cfg?: OpenClawConfig;
    explicit?: ThinkLevel;
    profileLevel?: "low";
    wireModelId?: string;
    runtime?: string;
    requested: ThinkLevel;
    effective: ThinkLevel;
    accepted?: true;
  }> = [
    { name: "authored off", requested: "off", effective: "off", accepted: true },
    {
      name: "alternate low profile",
      profileLevel: "low",
      requested: "low",
      effective: "low",
      accepted: true,
    },
    { name: "explicit high", explicit: "high", requested: "high", effective: "high" },
    {
      name: "configured thinking false",
      cfg: config({ models: modelThinking("zai/glm-5.2", false) }),
      requested: "off",
      effective: "off",
    },
    { name: "reasoning disabled", row: { reasoning: false }, requested: "off", effective: "off" },
    {
      name: "off unavailable",
      row: { thinkingLevelMap: { off: null } },
      requested: "off",
      effective: "low",
      accepted: true,
    },
    {
      name: "catalog-owned default",
      row: {
        compat: { defaultThinkingLevel: "high", thinkingLevels: ["off", "low", "high", "max"] },
      },
      requested: "high",
      effective: "high",
    },
    {
      name: "selected alternate wire ID",
      row: { id: "proxy/glm-selected" },
      wireModelId: "proxy/glm-selected",
      requested: "off",
      effective: "off",
      accepted: true,
    },
    {
      name: "stale captured wire ID",
      wireModelId: "proxy/stale-glm",
      requested: "off",
      effective: "off",
    },
    {
      name: "stale captured backing ID",
      row: { params: { canonicalModelId: "other-model" } },
      requested: "off",
      effective: "off",
    },
    { name: "native runtime", runtime: "codex", requested: "off", effective: "off" },
  ];

  it.each(cases)(
    "resolves $name through the selected owner",
    ({
      row,
      cfg = {},
      explicit,
      profileLevel,
      wireModelId,
      runtime = "openclaw",
      requested,
      effective,
      accepted,
    }) => {
      const model: ModelCatalogEntry = {
        provider: "zai",
        id: modelId,
        name: "GLM-5.2",
        api: "openai-completions",
        baseUrl: "https://api.z.ai/api/paas/v4",
        reasoning: true,
        ...row,
      };
      const preparedModelProfile = profileLevel
        ? prepareThinkingProfileFixture({
            provider: "zai",
            modelId,
            wireModelId: wireModelId ?? model.id,
            level: profileLevel,
          })
        : prepareCandidateModelProfile({
            provider: "zai",
            modelId,
            wireModelId: wireModelId ?? model.id,
            runtime,
          });
      expect(
        resolveThinkingSelection({
          cfg,
          provider: "zai",
          model: modelId,
          catalogResolver: () => model,
          agentRuntime: runtime,
          providerPolicySource,
          preparedModelProfile,
          level: explicit,
        }),
      ).toEqual({
        requestedLevel: requested,
        level: effective,
        supported: requested === effective,
        ...(accepted ? { requestedProfileDefault: true } : {}),
      });
    },
  );
});

it("uses the registered Qwen owner for the selected profile defaults", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const cfg: OpenClawConfig = {
      plugins: { enabled: true, allow: ["qwen"], entries: { qwen: { enabled: true } } },
    };
    const loaderOptions = { config: cfg, env: state.env, workspaceDir: state.workspaceDir };
    const metadata = loadPluginMetadataSnapshot({
      ...loaderOptions,
      pluginIds: ["qwen"],
      allowCurrent: false,
      preferPersisted: false,
    });
    const registry = loadPluginRegistryHandle({
      ...loaderOptions,
      manifestRegistry: metadata.manifestRegistry,
      onlyPluginIds: ["qwen"],
      cache: false,
      throwOnLoadError: true,
    });
    try {
      expect(
        registry.providers.find(({ provider }) => provider.id === "qwen")?.provider
          .resolveThinkingProfile,
      ).toBeTypeOf("function");
      const cases: Array<{
        name: string;
        provider?: string;
        runtime?: string;
        row?: Partial<ModelCatalogEntry>;
        explicit?: ThinkLevel;
        configured?: false;
        alternate?: "low";
        wireModelId?: string;
        wireEffort?: "low" | "high";
        requested: ThinkLevel;
        effective: ThinkLevel;
        accepted?: true;
      }> = [
        { name: "authored xhigh", requested: "xhigh", effective: "xhigh", accepted: true },
        {
          name: "alternate low",
          alternate: "low",
          requested: "low",
          effective: "low",
          accepted: true,
        },
        { name: "explicit off", explicit: "off", requested: "off", effective: "off" },
        { name: "configured false", configured: false, requested: "off", effective: "off" },
        {
          name: "catalog reasoning false",
          row: { reasoning: false },
          requested: "off",
          effective: "off",
        },
        {
          name: "xhigh unavailable",
          row: { thinkingLevelMap: { xhigh: null } },
          requested: "xhigh",
          effective: "medium",
          accepted: true,
        },
        {
          name: "catalog-owned default",
          row: {
            compat: {
              defaultThinkingLevel: "medium",
              thinkingLevels: ["off", "low", "medium", "xhigh"],
            },
          },
          requested: "medium",
          effective: "medium",
        },
        { name: "native runtime", runtime: "codex", requested: "xhigh", effective: "xhigh" },
      ];
      const scenarios = ["qwen3.8-flash", "qwen3.8-max"].flatMap((modelId) =>
        cases.map((testCase) => Object.assign({ modelId }, testCase)),
      );
      const modelCases: Array<(typeof cases)[number] & { modelId: string }> = [
        {
          modelId: "qwen3.8-flash",
          name: "Token Plan",
          provider: "qwen-token-plan",
          requested: "xhigh",
          effective: "xhigh",
          accepted: true,
        },
        {
          modelId: "qwen3.8-max",
          name: "Token Plan",
          provider: "qwen-token-plan",
          requested: "xhigh",
          effective: "xhigh",
          accepted: true,
        },
        {
          modelId: "qwen4-max",
          name: "authored high",
          requested: "high",
          effective: "high",
          accepted: true,
        },
        {
          modelId: "qwen4-max",
          name: "alternate low",
          alternate: "low",
          requested: "low",
          effective: "low",
          accepted: true,
        },
        {
          modelId: "qwen4-max",
          name: "explicit off",
          explicit: "off",
          requested: "off",
          effective: "off",
        },
        {
          modelId: "qwen4-max",
          name: "configured false",
          configured: false,
          requested: "off",
          effective: "off",
        },
        {
          modelId: "qwen4-max",
          name: "catalog reasoning false",
          row: { reasoning: false },
          requested: "off",
          effective: "off",
        },
        {
          modelId: "qwen4-max",
          name: "high unavailable",
          row: { thinkingLevelMap: { high: null } },
          requested: "high",
          effective: "medium",
          wireEffort: "high",
          accepted: true,
        },
        {
          modelId: "qwen4-max",
          name: "catalog-owned default",
          row: {
            compat: {
              defaultThinkingLevel: "low",
              thinkingLevels: ["off", "low", "medium", "high"],
            },
          },
          requested: "low",
          effective: "low",
        },
        {
          modelId: "qwen4-max",
          name: "native runtime",
          runtime: "codex",
          requested: "high",
          effective: "high",
        },
        {
          modelId: "qwen4-max",
          name: "Token Plan",
          provider: "qwen-token-plan",
          requested: "high",
          effective: "high",
          accepted: true,
        },
        {
          modelId: "qwen4-max",
          name: "selected alternate wire ID",
          row: { id: "proxy/selected-qwen4" },
          requested: "high",
          effective: "high",
          accepted: true,
        },
        {
          modelId: "qwen4-max",
          name: "stale captured wire ID",
          wireModelId: "proxy/stale-qwen4",
          requested: "high",
          effective: "high",
        },
        {
          modelId: "qwen4-max",
          name: "stale captured backing ID",
          row: { params: { canonicalModelId: "other-model" } },
          requested: "high",
          effective: "high",
        },
      ];
      for (const { modelId, ...testCase } of [...scenarios, ...modelCases]) {
        const provider = testCase.provider ?? "qwen";
        const runtime = testCase.runtime ?? "openclaw";
        const row: ModelCatalogEntry = {
          provider,
          id: modelId,
          name: modelId,
          reasoning: true,
          api: "openai-completions",
          ...(modelId === "qwen4-max"
            ? {}
            : { thinkingLevelMap: { minimal: "low", high: "xhigh", max: "xhigh" } }),
          ...testCase.row,
        };
        const preparedModelProfile = testCase.alternate
          ? prepareThinkingProfileFixture({
              provider,
              modelId,
              wireModelId: testCase.wireModelId ?? row.id,
              level: testCase.alternate,
            })
          : prepareCandidateModelProfile({
              provider,
              modelId,
              wireModelId: testCase.wireModelId ?? row.id,
              runtime,
            });
        const selection = resolveThinkingSelection({
          cfg:
            testCase.configured === false
              ? config({ models: modelThinking(`${provider}/${modelId}`, false) })
              : cfg,
          provider,
          model: modelId,
          catalogResolver: () => row,
          agentRuntime: runtime,
          providerPolicySource: registry,
          preparedModelProfile,
          level: testCase.explicit,
        });
        expect(selection, testCase.name).toEqual({
          requestedLevel: testCase.requested,
          level: testCase.effective,
          supported: testCase.requested === testCase.effective,
          ...(testCase.accepted ? { requestedProfileDefault: true } : {}),
        });
        if (runtime === "openclaw" && row.reasoning) {
          const wrap = registry.providers.find(({ provider: entry }) => entry.id === provider)
            ?.provider.wrapStreamFn;
          assert(wrap, "Missing registered Qwen stream wrapper");
          const model: Model<"openai-completions"> = {
            provider,
            id: row.id,
            name: modelId,
            api: "openai-completions",
            baseUrl: "https://example.test/v1",
            reasoning: true,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 1_000_000,
            maxTokens: 131_072,
          };
          const payload: Record<string, unknown> = { messages: [] };
          const streamFn: StreamFn = async (wireModel, _context, options) => {
            await options?.onPayload?.(payload, wireModel);
            return createAssistantMessageEventStream();
          };
          assert(isProviderThinkLevel(selection.level), "Qwen profiles select provider levels");
          const wrapped = wrap({
            provider,
            modelId,
            model,
            thinkingLevel: selection.level,
            streamFn,
          });
          assert(wrapped, "Qwen wrapper declined its selected model");
          await wrapped(model, { messages: [] }, {});
          expect(payload, testCase.name).toEqual({
            messages: [],
            enable_thinking: testCase.effective !== "off",
            ...(testCase.effective !== "off"
              ? { reasoning_effort: testCase.wireEffort ?? testCase.effective }
              : {}),
          });
        }
      }

      const modelId = "qwen3.8-max";
      const physicalModelId = "proxy/selected-qwen";
      const profileId = "openclaw/qwen-3-8-max";
      const authoredProfile = PLUGIN_MODEL_PROFILE_BINDINGS.find(
        ([resource]) => `${resource.metadata.namespace}/${resource.metadata.name}` === profileId,
      )?.[0];
      assert(authoredProfile, "Missing authored Qwen Max profile");
      const profileSpec = authoredProfile.spec;
      const profileCommon = profileSpec.common;
      const profileBehavior = profileCommon?.behavior;
      const profileChat = profileBehavior?.chat;
      const profileDefaults = profileChat?.defaults;
      const reasoning = profileDefaults?.reasoning;
      assert(reasoning, "Missing authored Qwen Max reasoning default");
      expect(reasoning.level).toBe("xhigh");
      const profile: AgentProfileV2Resource = {
        ...authoredProfile,
        spec: {
          ...profileSpec,
          common: {
            ...profileCommon,
            behavior: {
              ...profileBehavior,
              chat: {
                ...profileChat,
                defaults: {
                  ...profileDefaults,
                  reasoning: { ...reasoning, level: "low" },
                },
              },
            },
          },
        },
      };
      const resolveProfile = prepareOpenClawModelProfiles(
        {
          schemaVersion: 2,
          profiles: [parseAgentProfileV2Yaml(BASE_MODEL_PROFILE_YAML), profile],
          bindings: [{ selector: { canonicalModelId: modelId }, profileId }],
        },
        { fallbackProfileId: "openclaw/base", baseProfileIds: ["openclaw/base"] },
      );
      const preparedModelProfile = {
        modelProfile: resolveProfile({
          providerId: "qwen",
          canonicalModelId: modelId,
          wireModelId: physicalModelId,
          runtime: "embedded",
          task: "chat",
        }),
        policy: undefined,
      };
      expect(preparedModelProfile.modelProfile.resolved.profileId).toBe(profileId);
      expect(preparedModelProfile.modelProfile.resolved.context).toMatchObject({
        providerId: "qwen",
        canonicalModelId: modelId,
        wireModelId: physicalModelId,
        runtime: "embedded",
        task: "chat",
      });
      expect(
        preparedModelProfile.modelProfile.resolved.common?.behavior?.chat?.defaults?.reasoning,
      ).toEqual({ level: "low" });
      expect(
        preparedModelProfile.modelProfile.resolved.origins[
          "/behavior/chat/defaults/reasoning/level"
        ],
      ).toMatchObject({ profileId, inherited: false });
      expect(authoredProfile.spec.common?.behavior?.chat?.defaults?.reasoning?.level).toBe("xhigh");
      const row: ModelCatalogEntry = {
        provider: "qwen",
        id: physicalModelId,
        name: modelId,
        reasoning: true,
        api: "openai-completions",
        thinkingLevelMap: { minimal: "low", high: "xhigh", max: "xhigh" },
      };
      const selection = resolveThinkingSelection({
        cfg,
        provider: "qwen",
        model: modelId,
        catalogResolver: () => row,
        agentRuntime: "openclaw",
        providerPolicySource: registry,
        preparedModelProfile,
      });
      expect(selection).toEqual(expectedProfileThinking("low", "low", true));
      const wrap = registry.providers.find(({ provider }) => provider.id === "qwen")?.provider
        .wrapStreamFn;
      assert(wrap, "Missing registered Qwen stream wrapper");
      const model: Model<"openai-completions"> = {
        provider: "qwen",
        id: physicalModelId,
        name: modelId,
        api: "openai-completions",
        baseUrl: "https://example.test/v1",
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 1_000_000,
        maxTokens: 131_072,
      };
      const payload: Record<string, unknown> = { messages: [] };
      const streamFn: StreamFn = async (wireModel, _context, options) => {
        expect(wireModel.id).toBe(physicalModelId);
        await options?.onPayload?.(payload, wireModel);
        return createAssistantMessageEventStream();
      };
      assert(isProviderThinkLevel(selection.level), "Qwen profiles select provider levels");
      const wrapped = wrap({
        provider: "qwen",
        modelId,
        model,
        thinkingLevel: selection.level,
        streamFn,
      });
      assert(wrapped, "Qwen wrapper declined its selected model");
      await wrapped(model, { messages: [] }, {});
      expect(payload).toEqual({
        messages: [],
        enable_thinking: true,
        reasoning_effort: "low",
      });
      expect(model.id).toBe(physicalModelId);

      {
        const qwen4ModelId = "qwen4-max";
        const qwen4PhysicalModelId = "proxy/selected-qwen4";
        const qwen4ProfileId = "openclaw/qwen-4-max";
        const authoredQwen4Profile = PLUGIN_MODEL_PROFILE_BINDINGS.find(
          ([resource]) =>
            `${resource.metadata.namespace}/${resource.metadata.name}` === qwen4ProfileId,
        )?.[0];
        assert(authoredQwen4Profile, "Missing authored Qwen4 Max profile");
        const qwen4ProfileSpec = authoredQwen4Profile.spec;
        const qwen4ProfileCommon = qwen4ProfileSpec.common;
        const qwen4ProfileBehavior = qwen4ProfileCommon?.behavior;
        const qwen4ProfileChat = qwen4ProfileBehavior?.chat;
        const qwen4ProfileDefaults = qwen4ProfileChat?.defaults;
        const qwen4Reasoning = qwen4ProfileDefaults?.reasoning;
        assert(qwen4Reasoning, "Missing authored Qwen4 Max reasoning default");
        expect(qwen4Reasoning.level).toBe("high");
        const qwen4Profile: AgentProfileV2Resource = {
          ...authoredQwen4Profile,
          spec: {
            ...qwen4ProfileSpec,
            common: {
              ...qwen4ProfileCommon,
              behavior: {
                ...qwen4ProfileBehavior,
                chat: {
                  ...qwen4ProfileChat,
                  defaults: {
                    ...qwen4ProfileDefaults,
                    reasoning: { ...qwen4Reasoning, level: "low" },
                  },
                },
              },
            },
          },
        };
        const resolveQwen4Profile = prepareOpenClawModelProfiles(
          {
            schemaVersion: 2,
            profiles: [parseAgentProfileV2Yaml(BASE_MODEL_PROFILE_YAML), qwen4Profile],
            bindings: [{ selector: { canonicalModelId: qwen4ModelId }, profileId: qwen4ProfileId }],
          },
          { fallbackProfileId: "openclaw/base", baseProfileIds: ["openclaw/base"] },
        );
        const qwen4PreparedModelProfile = {
          modelProfile: resolveQwen4Profile({
            providerId: "qwen",
            canonicalModelId: qwen4ModelId,
            wireModelId: qwen4PhysicalModelId,
            runtime: "embedded",
            task: "chat",
          }),
          policy: undefined,
        };
        expect(qwen4PreparedModelProfile.modelProfile.resolved.profileId).toBe(qwen4ProfileId);
        expect(qwen4PreparedModelProfile.modelProfile.resolved.context).toMatchObject({
          providerId: "qwen",
          canonicalModelId: qwen4ModelId,
          wireModelId: qwen4PhysicalModelId,
          runtime: "embedded",
          task: "chat",
        });
        expect(
          qwen4PreparedModelProfile.modelProfile.resolved.common?.behavior?.chat?.defaults
            ?.reasoning,
        ).toEqual({ level: "low" });
        expect(
          qwen4PreparedModelProfile.modelProfile.resolved.origins[
            "/behavior/chat/defaults/reasoning/level"
          ],
        ).toMatchObject({ profileId: qwen4ProfileId, inherited: false });
        expect(authoredQwen4Profile.spec.common?.behavior?.chat?.defaults?.reasoning?.level).toBe(
          "high",
        );
        const qwen4Row: ModelCatalogEntry = {
          provider: "qwen",
          id: qwen4PhysicalModelId,
          name: qwen4ModelId,
          reasoning: true,
          api: "openai-completions",
        };
        const qwen4Selection = resolveThinkingSelection({
          cfg,
          provider: "qwen",
          model: qwen4ModelId,
          catalogResolver: () => qwen4Row,
          agentRuntime: "openclaw",
          providerPolicySource: registry,
          preparedModelProfile: qwen4PreparedModelProfile,
        });
        expect(qwen4Selection).toEqual(expectedProfileThinking("low", "low", true));
        const wrapQwen4 = registry.providers.find(({ provider }) => provider.id === "qwen")
          ?.provider.wrapStreamFn;
        assert(wrapQwen4, "Missing registered Qwen stream wrapper");
        const qwen4Model: Model<"openai-completions"> = {
          provider: "qwen",
          id: qwen4PhysicalModelId,
          name: qwen4ModelId,
          api: "openai-completions",
          baseUrl: "https://example.test/v1",
          reasoning: true,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 1_000_000,
          maxTokens: 131_072,
        };
        const qwen4Payload: Record<string, unknown> = { messages: [] };
        const qwen4StreamFn: StreamFn = async (wireModel, _context, options) => {
          expect(wireModel.id).toBe(qwen4PhysicalModelId);
          await options?.onPayload?.(qwen4Payload, wireModel);
          return createAssistantMessageEventStream();
        };
        assert(isProviderThinkLevel(qwen4Selection.level), "Qwen profiles select provider levels");
        const wrappedQwen4 = wrapQwen4({
          provider: "qwen",
          modelId: qwen4ModelId,
          model: qwen4Model,
          thinkingLevel: qwen4Selection.level,
          streamFn: qwen4StreamFn,
        });
        assert(wrappedQwen4, "Qwen wrapper declined its selected model");
        await wrappedQwen4(qwen4Model, { messages: [] }, {});
        expect(qwen4Payload).toEqual({
          messages: [],
          enable_thinking: true,
          reasoning_effort: "low",
        });
        expect(qwen4Model.id).toBe(qwen4PhysicalModelId);
      }
    } finally {
      await disposePluginRegistryInstances(registry);
    }
  });
});
