import assert from "node:assert/strict";
import { runWithAiTransportHost } from "@openclaw/ai";
import { streamSimpleOpenAICompletions } from "@openclaw/ai/internal/openai";
import { buildOpenAICompletionsParams } from "@openclaw/ai/transports";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  expectedThinking,
  expectedProfileThinking,
} from "../../../test/helpers/expected-thinking-selection.js";
import { resolveSupportedThinkingLevel } from "../../auto-reply/thinking.js";
import type { LiveModelCatalogFetchGuard } from "../../plugin-sdk/provider-catalog-live-runtime.js";
import { createPluginRuntimeMock } from "../../plugin-sdk/test-helpers/plugin-runtime-mock.js";
import { getGatewayPluginMetadataSnapshot } from "../../plugins/current-plugin-metadata-state.js";
import { createPluginRecord } from "../../plugins/loader-records.js";
import { resolvePluginCapabilityCatalogContext } from "../../plugins/loader-runtime-load.js";
import { loadBundledPluginManifestRegistry } from "../../plugins/manifest-registry-build.js";
import {
  normalizePluginDiscoveryResult,
  runProviderStaticCatalog,
} from "../../plugins/provider-discovery.js";
import {
  captureProfileDefaultSources,
  hasProfileDefaultOrigin,
} from "../../plugins/provider-manifest-defaults.js";
import * as providerThinking from "../../plugins/provider-thinking.js";
import { createPluginRegistry } from "../../plugins/registry.js";
import { disposePluginRegistryInstances } from "../../plugins/runtime.js";
import type { OpenClawPluginApi } from "../../plugins/types.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import {
  model as configuredModel,
  providerConfig,
} from "../model-catalog-fixtures.test-support.js";
import { prepareCandidateModelProfile } from "../model-profile-selection.js";
import {
  prepareThinkingAttemptFixture,
  prepareThinkingProfileFixture,
} from "../model-profile-thinking.test-support.js";
import { resolveModelRefWithConfiguredAliases } from "../model-selection-shared.js";
import {
  buildThinkingCatalog,
  resolveThinkingSelectionCore,
} from "../model-thinking-default-core.js";
import { resolveThinkingDefault } from "../model-thinking-default.js";
import {
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
} from "../sessions/agent-session-loop-correctness.test-support.js";
import { resolveBundledStaticCatalogModel } from "./model.static-catalog.js";
import {
  createProfileTransport,
  useProfileCatalog,
} from "./model.static-catalog.profile.test-support.js";
import { resolveAttemptThinkLevel } from "./run/runtime-resolution.js";
import { prepareEmbeddedThinking } from "./utils.js";

const catalogFetch = vi.hoisted(() => vi.fn<LiveModelCatalogFetchGuard>());
vi.mock("../../plugin-sdk/ssrf-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugin-sdk/ssrf-runtime.js")>()),
  fetchWithSsrFGuard: catalogFetch,
}));

const provider = "mistral";
const profiles = (
  [
    {
      modelId: "mistral-5-flash",
      profileId: "openclaw/mistral-5",
      alias: "my-mistral-5-flash",
      defaultLevel: "high",
    },
    {
      modelId: "mistral-5-0-flash",
      profileId: "openclaw/mistral-5",
      alias: "my-mistral-5-0-flash",
      defaultLevel: "high",
    },
    {
      modelId: "mistral-5-nano",
      profileId: "openclaw/mistral-5",
      alias: "my-mistral-5-nano",
      defaultLevel: "high",
    },
    {
      modelId: "mistral-5-0-nano",
      profileId: "openclaw/mistral-5",
      alias: "my-mistral-5-0-nano",
      defaultLevel: "high",
    },
    {
      modelId: "mistral-medium-3-5",
      profileId: "openclaw/mistral-medium-3-5",
      alias: "my-medium",
      defaultLevel: "off",
    },
    {
      modelId: "mistral-small-latest",
      profileId: "openclaw/mistral-small-4",
      alias: "my-small",
      defaultLevel: "off",
    },
    {
      modelId: "mistral-small-2603",
      profileId: "openclaw/mistral-small-4",
      alias: "my-pinned",
      defaultLevel: "off",
    },
    {
      modelId: "mistral-large-latest",
      profileId: "openclaw/mistral-large-4",
      alias: "my-large-latest",
      defaultLevel: "high",
    },
    {
      modelId: "mistral-large-4",
      profileId: "openclaw/mistral-large-4",
      alias: "my-large",
      defaultLevel: "high",
    },
    {
      modelId: "mistral-large-4-0",
      profileId: "openclaw/mistral-large-4",
      alias: "my-large-pinned",
      defaultLevel: "high",
    },
    {
      modelId: "zai-glm-5-3",
      profileId: "openclaw/mistral-zai-glm-5-3",
      alias: "my-glm",
      defaultLevel: "high",
    },
    {
      modelId: "zai-glm-5",
      profileId: "openclaw/mistral-zai-glm-5-3",
      alias: "my-glm-5",
      defaultLevel: "high",
    },
    {
      modelId: "zai-glm-latest",
      profileId: "openclaw/mistral-zai-glm-5-3",
      alias: "my-glm-latest",
      defaultLevel: "high",
    },
    {
      modelId: "glm-5-latest",
      profileId: "openclaw/mistral-zai-glm-5-3",
      alias: "my-glm-5-latest",
      defaultLevel: "high",
    },
    {
      modelId: "glm-5-latest-short",
      profileId: "openclaw/mistral-zai-glm-5-3",
      alias: "my-glm-5-latest-short",
      defaultLevel: "high",
    },
    {
      modelId: "zai-glm-5-3-flash",
      profileId: "openclaw/mistral-zai-glm-5-3",
      alias: "my-glm-flash",
      defaultLevel: "high",
    },
  ] as const
).map(({ modelId, profileId, alias, defaultLevel }) => ({
  defaultLevel,
  modelId,
  profileId,
  alias,
  route: { provider, model: modelId, agentRuntime: "openclaw" },
  identity: { provider, modelId, wireModelId: modelId },
}));
registerAgentSessionLoopTestLifecycle();
const { installColdManifest, runtimeRows, listModels, accountOptOutRows } = useProfileCatalog(
  provider,
  catalogFetch,
  ["index.ts", "capability-catalog.ts"],
);

async function registerMistral(bundledRoot: string) {
  const registry = loadBundledPluginManifestRegistry({ bundledRoot });
  const record = expectDefined(
    registry.plugins.find((plugin) => plugin.id === provider),
    "bundled Mistral manifest",
  );
  expect(record.origin).toBe("bundled");
  expect(record.providerDiscoverySource).toBeUndefined();
  const defaults = expectDefined(record.manifestModelDefaults, "admitted Mistral defaults");
  const { default: plugin } = await loadBundledPluginFacade<{
    default: { register(api: OpenClawPluginApi): void };
  }>({ pluginId: provider, artifactBasename: "index.js" });
  const fixture = createPluginRegistry({
    logger: { info() {}, warn() {}, error() {} },
    runtime: createPluginRuntimeMock(),
    resolveCapabilityCatalogContext: resolvePluginCapabilityCatalogContext,
    activateGlobalSideEffects: false,
  });
  onTestFinished(async () => {
    await disposePluginRegistryInstances(fixture.registry);
  });
  const loaded = createPluginRecord({
    ...record,
    enabled: true,
    providerIds: record.providers,
    configSchema: Boolean(record.configSchema),
  });
  fixture.registry.plugins.push(loaded);
  plugin.register(fixture.createApi(loaded, { config: {} }));
  const owner = expectDefined(
    fixture.registry.providers.find((entry) => entry.provider.id === provider)?.provider,
    "registered Mistral provider",
  );
  const result = await runProviderStaticCatalog({ provider: owner });
  if (!result || !("provider" in result)) {
    throw new Error("Missing Mistral static catalog");
  }
  return { owner, defaults, result, registered: runtimeRows(result.provider) };
}

it.each(profiles)(
  "inherits $defaultLevel only if $modelId omits its configured default",
  (target) => {
    const { modelId, route, identity, defaultLevel } = target;
    installColdManifest();
    const preparedModelProfile = prepareCandidateModelProfile({ ...identity, runtime: "openclaw" });
    const overrides =
      defaultLevel === "high"
        ? ([undefined, "low", "high"] as const)
        : ([undefined, "off", "high"] as const);
    for (const level of overrides) {
      const cfg = providerConfig(provider, {
        api: "openai-completions",
        baseUrl: "https://api.mistral.ai/v1",
        models: [
          configuredModel(modelId, "Configured Mistral", {
            reasoning: true,
            ...(level === undefined ? {} : { compat: { defaultThinkingLevel: level } }),
          }),
        ],
      });
      const [row] = buildThinkingCatalog({ ...route, cfg });
      expect(row?.compat?.defaultThinkingLevel).toBe(level ?? defaultLevel);
      expect(hasProfileDefaultOrigin(row?.compat)).toBe(level === undefined);
      const selection = resolveThinkingSelectionCore({ ...route, cfg, preparedModelProfile });
      expect(selection).toStrictEqual({
        requestedLevel: level ?? defaultLevel,
        level: level ?? defaultLevel,
        supported: true,
        ...(level === undefined ? { requestedProfileDefault: true } : {}),
      });
    }
  },
);

it.each(profiles)("resolves $modelId aliases and reselects on model changes", (target) => {
  const { modelId, profileId, alias, identity } = target;
  const cfg = { agents: { defaults: { models: { [`${provider}/${modelId}`]: { alias } } } } };
  const resolved = resolveModelRefWithConfiguredAliases({
    cfg,
    defaultProvider: provider,
    manifestPlugins: loadBundledPluginManifestRegistry({ bundledRoot: installColdManifest() })
      .plugins,
    raw: alias,
  });
  expect(resolved).toEqual({ ref: { provider, model: modelId }, alias });
  assert(resolved);
  const selected = prepareCandidateModelProfile({
    provider: resolved.ref.provider,
    modelId: resolved.ref.model,
    wireModelId: modelId,
    runtime: "openclaw",
  });
  expect(selected.modelProfile.resolved.profileId).toBe(profileId);
  for (const sibling of profiles) {
    const next = prepareCandidateModelProfile({
      ...sibling.identity,
      runtime: "openclaw",
      previous: selected,
    });
    expect(next.modelProfile.resolved.profileId).toBe(sibling.profileId);
    expect(next.modelProfile.resolved.context.wireModelId).toBe(sibling.modelId);
  }
  for (const other of [
    { modelId: alias },
    { modelId: modelId.toUpperCase() },
    { modelId: "mistral-large-latest-preview" },
    { modelId: "mistral-5-flash-preview" },
    { modelId: "zai-glm-5-4-preview" },
    { modelId: "deepseek-v4-1-flash-1017-preview" },
    { provider: "other" },
  ]) {
    const candidate = prepareCandidateModelProfile({
      ...identity,
      ...other,
      runtime: "openclaw",
      previous: selected,
    });
    expect(candidate.modelProfile.resolved.profileId).toBe("openclaw/base");
  }
});

it.each(["zai-glm-5-4", "deepseek-v4-1-flash-1017"])(
  "selects Mistral policy without owning the catalog for %s",
  async (modelId) => {
    const { owner, registered } = await registerMistral(installColdManifest());
    const identity = { provider, modelId, wireModelId: modelId };
    const prepared = prepareCandidateModelProfile({ ...identity, runtime: "openclaw" });
    expect(prepared.modelProfile.resolved.profileId).toBe("openclaw/mistral-api-reasoning");
    const row = expectDefined(
      registered.find((entry) => entry.id === modelId),
      "registered model",
    );
    expect(hasProfileDefaultOrigin(row.compat)).toBe(false);
    const params = {
      provider,
      model: modelId,
      cfg: {},
      agentRuntime: "openclaw",
      catalog: registered,
      providerPolicySource: { providers: [{ provider: owner }] },
    };
    expect(resolveThinkingSelectionCore(params)).toStrictEqual(
      expectedThinking("high", "high", true),
    );
    for (const [preparedModelProfile, level] of [
      [prepared, "high"],
      [prepareThinkingProfileFixture({ ...identity, level: "low" }), "low"],
    ] as const) {
      expect(resolveThinkingSelectionCore({ ...params, preparedModelProfile })).toStrictEqual(
        expectedProfileThinking(level, level, true),
      );
    }
    expect(
      resolveThinkingSelectionCore({ ...params, preparedModelProfile: prepared, level: "max" }),
    ).toStrictEqual({ requestedLevel: "max", level: "max", supported: true });
    const restricted = { ...row, thinkingLevelMap: { ...row.thinkingLevelMap, high: null } };
    expect(
      resolveThinkingSelectionCore({
        ...params,
        preparedModelProfile: prepared,
        catalog: [restricted],
      }),
    ).toStrictEqual({ requestedLevel: "max", level: "max", supported: true });
  },
);

it.each(profiles)("sends $modelId effort from cold, static and live catalogs", async (target) => {
  const { modelId, profileId, route, identity, defaultLevel } = target;
  const required = defaultLevel === "high";
  const alternateLevel = required ? "low" : "high";
  const bundledRoot = installColdManifest();
  const preparedModelProfile = prepareCandidateModelProfile({ ...identity, runtime: "openclaw" });
  const { resolved } = preparedModelProfile.modelProfile;
  expect(resolved.profileId).toBe(profileId);
  expect(resolved.selection.source).toBe("model");
  expect(resolved.ancestry.map((entry) => entry.profileId)).toEqual(["openclaw/base", profileId]);
  expect(resolved.common?.behavior?.chat?.defaults?.reasoning).toEqual({ level: defaultLevel });
  expect(resolved.origins["/behavior/chat/defaults/reasoning/level"]).toMatchObject({
    profileId,
    packIdentity: "openclaw/built-in",
    inherited: false,
  });
  const vibe = prepareCandidateModelProfile({ ...identity, runtime: "acp-vibe" });
  expect(vibe.modelProfile.resolved.profileId).toBe("openclaw/base");
  const alternate = prepareThinkingProfileFixture({ ...identity, level: alternateLevel });
  const cold = buildThinkingCatalog({ ...route, cfg: {} });
  expect(cold[0]?.id).toBe(modelId);
  const coldModel = resolveBundledStaticCatalogModel({
    provider,
    modelId,
    includeRuntimeDiscovery: true,
  });
  expect(getGatewayPluginMetadataSnapshot()).toBeUndefined();
  const { owner, defaults, result, registered } = await registerMistral(bundledRoot);
  const sources = captureProfileDefaultSources(registered.map((row) => row.compat));
  expect(sources).toHaveLength(profiles.length);
  const source = expectDefined(
    sources.find((entry) => entry.model === modelId),
    "model source",
  );
  expect(source).toEqual({
    profileId,
    pluginId: provider,
    provider,
    model: modelId,
    scope: "catalog",
    defaultThinkingLevel: defaultLevel,
  });
  const defaultRow = expectDefined(
    defaults.mistral?.models.find((row) => row.id === modelId),
    "captured Mistral default",
  );
  expect(source).toBe(captureProfileDefaultSources([defaultRow.compat])[0]);
  for (const row of registered) {
    expect(hasProfileDefaultOrigin(row.compat), row.id).toBe(
      profiles.some((entry) => entry.modelId === row.id),
    );
  }
  const preview = `${modelId}-preview`;
  const listing = await listModels(owner, result.provider.baseUrl, modelId, preview);
  const listed = normalizePluginDiscoveryResult({ provider: owner, result: listing });
  const live = runtimeRows(expectDefined(listed[provider], "live Mistral catalog"));
  expect(live.map((row) => row.id)).toEqual([modelId, preview]);
  const listedModel = expectDefined(live[0], "listed Mistral model");
  expect(captureProfileDefaultSources([listedModel.compat])[0]).toBe(source);
  expect(hasProfileDefaultOrigin(live[1]?.compat)).toBe(false);
  expect(
    resolveThinkingSelectionCore({
      ...route,
      cfg: {},
      catalogResolver: () => ({ ...listedModel, id: "changed-wire-id" }),
      preparedModelProfile: alternate,
    }),
  ).toStrictEqual({ requestedLevel: defaultLevel, level: defaultLevel, supported: true });
  const previewIdentity = { provider, modelId: preview, wireModelId: preview };
  const previewProfile = prepareCandidateModelProfile({
    ...previewIdentity,
    runtime: "openclaw",
    previous: preparedModelProfile,
  });
  expect(previewProfile.modelProfile.resolved.profileId).toBe("openclaw/base");
  const previewDefaultLevel = preview === "zai-glm-5-preview" ? "medium" : defaultLevel;
  expect(
    resolveThinkingSelectionCore({
      ...route,
      cfg: {},
      model: preview,
      catalog: live,
      preparedModelProfile: prepareThinkingProfileFixture({
        ...previewIdentity,
        level: alternateLevel,
      }),
    }),
  ).toStrictEqual({
    requestedLevel: previewDefaultLevel,
    level: previewDefaultLevel,
    supported: true,
  });

  const wireContext = {
    systemPrompt: "Stable Mistral fixture.",
    messages: [{ role: "user" as const, content: "Hello", timestamp: 0 }],
  };
  const promptBytes = JSON.stringify([
    { role: "developer", content: wireContext.systemPrompt },
    { role: "user", content: wireContext.messages[0]!.content },
  ]);
  for (const [catalog, runtimeModel] of [
    [cold, coldModel],
    [registered, registered.find((row) => row.id === modelId)],
    [live, live.find((row) => row.id === modelId)],
  ] as const) {
    const model = expectDefined(runtimeModel, "Mistral runtime model");
    const normalized = expectDefined(
      owner.normalizeResolvedModel?.({ provider, modelId, model }),
      "registered Mistral transport",
    );
    expect(normalized.api).toBe("openai-completions");
    expect(normalized.thinkingLevelMap).toMatchObject({
      off: required ? "low" : "none",
      high: "high",
    });
    expect(hasProfileDefaultOrigin(normalized.compat)).toBe(true);
    expect(captureProfileDefaultSources([normalized.compat])).toEqual([source]);
    expect(captureProfileDefaultSources([normalized.compat])[0]).toBe(
      captureProfileDefaultSources([model.compat])[0],
    );
    for (const [profile, override, level, effort] of [
      [preparedModelProfile, undefined, defaultLevel, required ? "high" : "none"],
      [alternate, undefined, alternateLevel, alternateLevel],
      [preparedModelProfile, "high", "high", "high"],
      [alternate, "off", required ? "low" : "off", required ? "low" : "none"],
    ] as const) {
      const selected = resolveThinkingSelectionCore({
        ...route,
        cfg: {},
        catalog,
        level: override,
        preparedModelProfile: profile,
      });
      expect(selected).toStrictEqual({
        requestedLevel: override ?? level,
        level,
        supported: override === undefined || override === level,
        ...(override === undefined ? { requestedProfileDefault: true } : {}),
      });
      const reasoning = prepareEmbeddedThinking(selected.level, normalized).agentCoreThinkingLevel;
      const request = buildOpenAICompletionsParams(normalized, wireContext, {
        reasoning,
        temperature: 0,
      });
      expect(request).toMatchObject({ model: modelId, reasoning_effort: effort });
      if (profileId === "openclaw/mistral-5") {
        expect(request).not.toHaveProperty("temperature");
      }
      const wire = JSON.stringify(request);
      expect(wire).toContain(`"model":"${modelId}"`);
      expect(wire).toContain(`"messages":${promptBytes}`);
      expect(wire).toContain(`"reasoning_effort":"${effort}"`);
      expect(wire).not.toMatch(/"(?:thinking|reasoning|reasoningEffort|defaultThinkingLevel)":/u);
      expect(wire).not.toContain(profileId);
    }
    const row = catalog.find((entry) => entry.id === modelId);
    expect(row?.compat?.defaultThinkingLevel).toBe(defaultLevel);
    expect(hasProfileDefaultOrigin(row?.compat)).toBe(true);
  }
});

it.each(profiles)("honors $modelId opt-out and leaves previews unowned", async (target) => {
  const { modelId, route, identity } = target;
  const { owner, result } = await registerMistral(installColdManifest());
  const preview = `${modelId}-preview`;
  const [disabled, sibling] = accountOptOutRows(result.provider, modelId, preview);
  assert(disabled && sibling);
  expect(disabled.id).toBe(modelId);
  expect(disabled.reasoning).toBe(false);
  expect(hasProfileDefaultOrigin(disabled.compat)).toBe(true);
  expect(sibling.id).toBe(preview);
  expect(sibling.compat?.defaultThinkingLevel).toBeUndefined();
  expect(hasProfileDefaultOrigin(sibling.compat)).toBe(false);
  const selected = resolveThinkingSelectionCore({
    ...route,
    cfg: {},
    catalog: [disabled],
    preparedModelProfile: prepareThinkingProfileFixture({ ...identity, level: "high" }),
  });
  if (target.defaultLevel === "off") {
    expect(selected).toStrictEqual({ requestedLevel: "off", level: "off", supported: true });
  } else {
    expect(selected).toStrictEqual(expectedProfileThinking("high", "high", true));
  }
  const normalized = expectDefined(
    owner.normalizeResolvedModel?.({ provider, modelId, model: disabled }),
    "account model",
  );
  const reasoning = prepareEmbeddedThinking(selected.level, normalized).agentCoreThinkingLevel;
  expect(
    buildOpenAICompletionsParams(
      normalized,
      { messages: [{ role: "user", content: "Hello", timestamp: 0 }] },
      { reasoning },
    ),
  ).not.toHaveProperty("reasoning_effort");
});

it.each(profiles)("records $modelId session levels and sends mapped efforts", async (target) => {
  const { modelId, profileId, route, identity, defaultLevel } = target;
  const required = defaultLevel === "high";
  const { owner, registered } = await registerMistral(installColdManifest());
  const registeredModel = expectDefined(
    registered.find((row) => row.id === modelId),
    "registered Mistral model",
  );
  const normalized = expectDefined(
    owner.normalizeResolvedModel?.({ provider, modelId, model: registeredModel }),
    "Mistral transport",
  );
  const prepared = prepareCandidateModelProfile({
    ...identity,
    selectedModel: normalized,
    modelParams: normalized.params,
    runtime: route.agentRuntime,
  });
  const alternate = prepareThinkingProfileFixture({
    ...identity,
    level: required ? "low" : "high",
  });
  const restricted = {
    ...normalized,
    thinkingLevelMap: {
      ...normalized.thinkingLevelMap,
      ...(required ? { high: null } : { off: null }),
    },
  };
  const named = { modelProfile: profileId };
  const defaults = prepareCandidateModelProfile({
    ...identity,
    runtime: route.agentRuntime,
    config: { agents: { defaults: named } },
  });
  const masked = prepareCandidateModelProfile({
    ...identity,
    runtime: route.agentRuntime,
    agentId: "main",
    config: { agents: { defaults: named, entries: { main: { modelProfile: "auto" } } } },
  });
  const select = (preparedModelProfile: typeof prepared, level?: "off") =>
    resolveThinkingSelectionCore({
      ...route,
      cfg: {},
      catalog: [restricted],
      preparedModelProfile,
      level,
    });
  const legacy = resolveThinkingSelectionCore({
    ...route,
    cfg: {},
    catalog: [{ ...restricted, compat: structuredClone(restricted.compat) }],
  });
  // Only Large 4 offers medium below high on the required-reasoning routes.
  const belowHigh = required && profileId !== "openclaw/mistral-large-4" ? "low" : "medium";
  expect(legacy).toStrictEqual({ requestedLevel: belowHigh, level: belowHigh, supported: true });
  if (required) {
    expect(select(prepared)).toStrictEqual(expectedProfileThinking("high", belowHigh, false));
    expect(select(masked)).toStrictEqual(select(prepared));
    expect(select(defaults)).toStrictEqual(select(prepared));
    expect(select(prepared, "off")).toStrictEqual(expectedThinking("off", "low", false));
  } else {
    expect(select(prepared)).toStrictEqual(legacy);
    expect(select(masked)).toStrictEqual(legacy);
    expect(select(defaults)).toStrictEqual(expectedProfileThinking("off", "minimal", false));
    expect(select(prepared, "off")).toStrictEqual(expectedThinking("off", "minimal", false));
  }
  {
    using policy = vi.spyOn(providerThinking, "resolveEffectiveThinkingProfile");
    for (const available of [true, false]) {
      policy.mockImplementation(({ context }) =>
        available ? owner.resolveThinkingProfile?.(context) : undefined,
      );
      for (const model of [normalized, restricted]) {
        const input = { provider, modelId, model, agentRuntime: route.agentRuntime };
        const rawDefault = resolveThinkingDefault({
          cfg: {},
          provider,
          model: modelId,
          catalog: [{ provider, id: modelId, reasoning: model.reasoning }],
        });
        expect(rawDefault).toBe(available ? defaultLevel : "medium");
        const restrictedLevel = required ? belowHigh : "minimal";
        const policyLevel = model === restricted ? restrictedLevel : defaultLevel;
        const expectedLevel = available ? policyLevel : belowHigh;
        expect(resolveAttemptThinkLevel(prepareThinkingAttemptFixture(input))).toBe(expectedLevel);
        for (const preparedModelProfile of [prepared, alternate, masked]) {
          expect(
            resolveAttemptThinkLevel(
              prepareThinkingAttemptFixture({ ...input, preparedModelProfile }),
            ),
          ).toBe(expectedLevel);
        }
        expect(
          resolveSupportedThinkingLevel({
            ...route,
            catalogResolver: () => model,
            level: rawDefault,
            preparedModelProfile: prepared,
          }),
        ).toBe(available ? policyLevel : belowHigh);
      }
    }
  }
  const { host, requests } = createProfileTransport(modelId);
  streamMocks.streamSimple.mockImplementation((wireModel, context, options) => {
    assert(wireModel.api === "openai-completions");
    return runWithAiTransportHost(host, () =>
      streamSimpleOpenAICompletions({ ...wireModel, api: "openai-completions" }, context, options),
    );
  });
  if (required) {
    // The direct client maps omission through the provider's off policy.
    // Only a managed turn has selected the catalog's high default here.
    const stream = runWithAiTransportHost(host, () =>
      streamSimpleOpenAICompletions(
        { ...normalized, api: "openai-completions" },
        { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
        { apiKey: "fixture" },
      ),
    );
    expect((await stream.result()).stopReason).toBe("stop");
    expect(requests).toHaveLength(1);
    const request = expectDefined(requests.shift(), "direct Mistral request");
    expect(await request.json()).toMatchObject({
      model: modelId,
      reasoning_effort: "low",
      stream: true,
    });
  }
  const sessions = required
    ? ([
        [normalized, prepared, undefined, "high", "high"],
        ...(profileId === "openclaw/mistral-5"
          ? ([[normalized, prepared, "max", "max", "max"]] as const)
          : []),
        [normalized, alternate, undefined, "low", "low"],
        [normalized, alternate, "off", "low", "low"],
        [restricted, prepared, undefined, belowHigh, belowHigh],
        [restricted, defaults, undefined, belowHigh, belowHigh],
        [restricted, prepared, "off", "low", "low"],
      ] as const)
    : ([
        [normalized, prepared, undefined, "off", "none"],
        [normalized, alternate, undefined, "high", "high"],
        [normalized, alternate, "off", "off", "none"],
        [restricted, prepared, undefined, "medium", "high"],
        [restricted, defaults, undefined, "minimal", "none"],
        [restricted, prepared, "off", "minimal", "none"],
      ] as const);
  for (const [candidate, preparedModelProfile, requested, level, effort] of sessions) {
    const selected = resolveThinkingSelectionCore({
      ...route,
      cfg: {},
      catalog: [candidate],
      preparedModelProfile,
      level: requested,
    });
    expect(selected.level).toBe(level);
    const initial = resolveAttemptThinkLevel(
      prepareThinkingAttemptFixture({
        admittedLevel: selected.level,
        provider,
        modelId,
        model: candidate,
        agentRuntime: route.agentRuntime,
        preparedModelProfile,
      }),
    );
    expect(initial).toBe(level);
    const admitted = resolveSupportedThinkingLevel({
      ...route,
      catalogResolver: () => candidate,
      preparedModelProfile,
      level: initial,
    });
    expect(admitted).toBe(level);
    const thinkingLevel = prepareEmbeddedThinking(admitted, candidate).agentCoreThinkingLevel;
    const { session, sessionManager } = await createTestSession({
      model: candidate,
      thinkingLevel,
    });
    await session.prompt("hello");
    expect(session.thinkingLevel).toBe(level);
    expect(
      sessionManager
        .getEntries()
        .filter((entry) => entry.type === "thinking_level_change")
        .map((entry) => entry.thinkingLevel),
    ).toEqual([level]);
    expect(session.agent.state.messages.at(-1)).toMatchObject({
      role: "assistant",
      stopReason: "stop",
    });
    expect(streamMocks.streamSimple.mock.lastCall?.[2]?.reasoning).toBe(level);
    expect(requests).toHaveLength(1);
    const request = expectDefined(requests.shift(), "Mistral request");
    expect(request.method).toBe("POST");
    expect(request.url).toBe(`${candidate.baseUrl}/chat/completions`);
    const body: unknown = await request.json();
    expect(body).toMatchObject({ model: modelId, reasoning_effort: effort, stream: true });
    expect(body).not.toHaveProperty("thinking");
    expect(body).not.toHaveProperty("reasoning");
  }
});
