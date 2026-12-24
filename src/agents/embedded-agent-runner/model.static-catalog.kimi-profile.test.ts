import fs from "node:fs";
import path from "node:path";
import { createAiTransportHost, getAiTransportHost, runWithAiTransportHost } from "@openclaw/ai";
import { streamSimpleAnthropic } from "@openclaw/ai/internal/anthropic";
import { afterEach, assert, expect, it, onTestFinished, vi } from "vitest";
import {
  anthropicEvents,
  createAnthropicResponse,
} from "../../../packages/ai/src/provider-transport-parity.test-support.js";
import {
  expectedProfileThinking,
  expectedThinking,
} from "../../../test/helpers/expected-thinking-selection.js";
import { getGatewayPluginMetadataSnapshot } from "../../plugins/current-plugin-metadata-state.js";
import { loadBundledPluginManifestRegistry } from "../../plugins/manifest-registry-build.js";
import { clearPluginMetadataLifecycleCaches } from "../../plugins/plugin-metadata-lifecycle.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import { normalizePluginDiscoveryResult } from "../../plugins/provider-discovery.js";
import {
  captureProfileDefaultSources,
  hasProfileDefaultOrigin,
} from "../../plugins/provider-manifest-defaults.js";
import * as providerThinking from "../../plugins/provider-thinking.js";
import { loadPluginPublicArtifactModuleSync } from "../../plugins/public-surface-loader.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { withPluginRuntimeGenerationScope } from "../../plugins/runtime/generation-scope.js";
import { registerSingleProviderPlugin } from "../../test-utils/plugin-registration.js";
import { useStateDatabaseTempDirs } from "../../test-utils/state-database-temp-dirs.js";
import { resolveEmbeddedModelSelection } from "../command/model-selection.js";
import { configuredModelCatalogEntry } from "../model-catalog-entry.js";
import { model, providerConfig } from "../model-catalog-fixtures.test-support.js";
import { loadProviderScopedThinkingCatalog } from "../model-catalog.runtime.js";
import { prepareCandidateModelProfile } from "../model-profile-selection.js";
import {
  prepareThinkingAttemptFixture,
  prepareThinkingProfileFixture,
} from "../model-profile-thinking.test-support.js";
import { parseModelRef } from "../model-selection-normalize.js";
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
import { createBundledStaticCatalogModelResolver } from "./model.static-catalog.js";
import { resolveAttemptThinkLevel } from "./run/runtime-resolution.js";
import { mapThinkingLevel, mapThinkingLevelForProvider } from "./utils.js";

vi.mock("../model-catalog.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../model-catalog.runtime.js")>()),
  loadProviderScopedThinkingCatalog: vi.fn(async () => []),
}));

registerAgentSessionLoopTestLifecycle();
const tempDirs = useStateDatabaseTempDirs();
afterEach(() => {
  vi.unstubAllEnvs();
  clearPluginMetadataLifecycleCaches();
});

const k3Profiles = [
  {
    modelId: "k3",
    input: "k3[1m]",
    profileId: "openclaw/kimi-k3",
    contextWindow: 1048576,
    enabledOnly: false,
  },
  {
    modelId: "k3-256k",
    input: "k3-256k",
    profileId: "openclaw/kimi-k3-256k",
    contextWindow: 262144,
    enabledOnly: false,
  },
  ...["k3.1-pro", "k3.1-pro-highspeed"].map((id) => ({
    modelId: id,
    input: id,
    profileId: "openclaw/kimi-k3-1-pro",
    contextWindow: 1048576,
    enabledOnly: true,
  })),
  {
    modelId: "k3.2-flash",
    input: "k3.2-flash",
    profileId: "openclaw/kimi-k3-2-flash",
    contextWindow: 1048576,
    enabledOnly: true,
  },
  {
    modelId: "kimi-for-coding",
    input: "kimi-code",
    profileId: "openclaw/kimi-k2-8-preview",
    contextWindow: 1048576,
    enabledOnly: true,
  },
] as const;

it.each([
  { provider: "kimi", modelId: "k3-256k", runtime: "native-fixture" },
  { provider: "kimi", modelId: "k3.1-pro-preview", runtime: "openclaw" },
  { provider: "kimi-code", modelId: "k3.1-pro", runtime: "native-fixture" },
  { provider: "kimi", modelId: "k3.1-pro-highspeed", runtime: "native-fixture" },
  { provider: "moonshot", modelId: "k3.1-pro", runtime: "openclaw" },
  { provider: "kimi", modelId: "k3.2-flash", runtime: "native-fixture" },
  { provider: "moonshot", modelId: "k3.2-flash", runtime: "openclaw" },
  { provider: "kimi", modelId: "kimi-k3", runtime: "openclaw" },
  { provider: "kimi", modelId: "k3-preview", runtime: "openclaw" },
  { provider: "kimi-code", modelId: "k3-preview", runtime: "openclaw" },
  { provider: "kimi-coding", modelId: "k3-256k", runtime: "native-fixture" },
  { provider: "moonshot", modelId: "k3", runtime: "openclaw" },
  { provider: "moonshot", modelId: "k3-256k", runtime: "openclaw" },
  { provider: "custom-kimi", modelId: "k3", runtime: "openclaw" },
  { provider: "kimi", modelId: "k3", runtime: "native-fixture" },
  { provider: "kimi-code", modelId: "k3", runtime: "native-fixture" },
  { provider: "kimi-coding", modelId: "k3", runtime: "native-fixture" },
])("leaves $provider/$modelId on $runtime outside the K3 profile", (route) => {
  const prepared = prepareCandidateModelProfile({ ...route, wireModelId: route.modelId });
  expect(prepared.modelProfile.resolved.profileId).toBe("openclaw/base");
});

function prepareColdKimiCatalog() {
  const root = tempDirs.make("openclaw-kimi-profile-");
  const bundled = path.join(root, "bundled");
  const plugin = path.join(bundled, "kimi-coding");
  const source = path.resolve(import.meta.dirname, "../../../extensions/kimi-coding");
  fs.mkdirSync(plugin, { recursive: true });
  for (const file of ["openclaw.plugin.json", "package.json"]) {
    fs.copyFileSync(path.join(source, file), path.join(plugin, file));
  }
  const activationKey = `kimi-cold-runtime:${root}`;
  onTestFinished(() => {
    Reflect.deleteProperty(globalThis, activationKey);
  });
  fs.writeFileSync(
    path.join(plugin, "index.ts"),
    `Reflect.set(globalThis, ${JSON.stringify(activationKey)}, true);\n` +
      'throw new Error("cold lookup loaded runtime");\n',
  );
  vi.stubEnv("HOME", root);
  vi.stubEnv("OPENCLAW_HOME", root);
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
  vi.stubEnv("OPENCLAW_BUNDLED_PLUGINS_DIR", bundled);
  vi.stubEnv("OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR", "1");
  vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_PLUGINS", "0");
  vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_SOURCE_OVERLAYS", "1");
  clearPluginMetadataLifecycleCaches();
  expect(getGatewayPluginMetadataSnapshot()).toBeUndefined();
  return { activationKey, root, source };
}

async function registerKimi(source: string) {
  const entry = loadPluginPublicArtifactModuleSync<{
    default: Parameters<typeof registerSingleProviderPlugin>[0];
  }>({ pluginRoot: source, origin: "bundled", artifactBasename: "index.js" });
  return registerSingleProviderPlugin(entry.default);
}

it.each(["kimi-for-coding-highspeed"])(
  "keeps the %s on-only policy separate from catalog defaults",
  async (modelId) => {
    const { source, activationKey } = prepareColdKimiCatalog();
    const provider = "kimi";
    const route = { provider, modelId, wireModelId: modelId, runtime: "openclaw" };
    const row = createBundledStaticCatalogModelResolver()(route);
    assert(row);
    expect(row).toMatchObject({
      id: modelId,
      reasoning: true,
      api: "anthropic-messages",
      contextWindow: 262144,
    });
    expect(row.compat ?? {}).not.toHaveProperty("defaultThinkingLevel");
    expect(hasProfileDefaultOrigin(row.compat)).toBe(false);
    const prepared = prepareCandidateModelProfile(route);
    const profileId = "openclaw/kimi-coding";
    const resolved = prepared.modelProfile.resolved;
    expect(resolved.profileId).toBe(profileId);
    expect(resolved.ancestry.map((r) => r.profileId)).toEqual(["openclaw/base", profileId]);
    expect(resolved.origins["/behavior/chat/defaults/reasoning/level"]).toMatchObject({
      profileId,
      inherited: false,
    });
    const named = prepareCandidateModelProfile({
      ...route,
      config: { agents: { defaults: { modelProfile: profileId } } },
    });
    for (const other of [
      { provider: "moonshot" },
      { runtime: "native-fixture" },
      { modelId: "kimi-code" },
      { modelId: "k2p5" },
      { modelId: modelId + "-preview" },
    ]) {
      expect(
        prepareCandidateModelProfile({ ...route, ...other, previous: prepared }).modelProfile
          .resolved.profileId,
      ).toBe("openclaw/base");
    }
    expect(Reflect.has(globalThis, activationKey)).toBe(false);
    const owner = await registerKimi(source);
    using policy = vi.spyOn(providerThinking, "resolveEffectiveThinkingProfile");
    const initial = { provider, modelId, agentRuntime: "openclaw", model: row };
    const query = {
      provider,
      model: modelId,
      cfg: {},
      catalog: [row],
      agentRuntime: "openclaw",
      preparedModelProfile: prepared,
    };
    const low = { requestedLevel: "low", level: "low", supported: true };
    const medium = { requestedLevel: "medium", level: "medium", supported: true };
    for (const available of [false, true]) {
      policy.mockImplementation(({ context }) =>
        available ? owner.resolveThinkingProfile?.(context) : undefined,
      );
      const ordinary = available ? low : medium;
      expect(
        resolveThinkingSelectionCore({ ...query, preparedModelProfile: undefined }),
      ).toStrictEqual(ordinary);
      for (const preparedModelProfile of [prepared, named]) {
        expect(resolveThinkingSelectionCore({ ...query, preparedModelProfile })).toStrictEqual(
          available ? { ...low, requestedProfileDefault: true } : medium,
        );
        expect(
          resolveAttemptThinkLevel(
            prepareThinkingAttemptFixture({ ...initial, preparedModelProfile }),
          ),
        ).toBe(ordinary.level);
      }
      const stale = prepareCandidateModelProfile({ ...route, wireModelId: "other" });
      expect(resolveThinkingSelectionCore({ ...query, preparedModelProfile: stale })).toStrictEqual(
        ordinary,
      );
    }
    const off = { requestedLevel: "off", level: "low", supported: false };
    expect(resolveThinkingSelectionCore({ ...query, level: "off" })).toStrictEqual(off);
    expect(
      resolveThinkingSelectionCore({
        ...query,
        cfg: { agents: { defaults: { thinkingDefault: "off" } } },
      }),
    ).toStrictEqual(off);
    expect(
      resolveThinkingSelectionCore({
        ...query,
        catalog: [{ ...row, compat: { defaultThinkingLevel: "high" } }],
      }),
    ).toStrictEqual({ requestedLevel: "high", level: "high", supported: true });
    expect(Reflect.has(globalThis, activationKey)).toBe(false);
  },
);

it.each(k3Profiles)("respects configured levels over cold $modelId defaults", (leaf) => {
  const { modelId, profileId, contextWindow } = leaf;
  const { activationKey } = prepareColdKimiCatalog();
  const route = { provider: "kimi", modelId, wireModelId: modelId };
  const target = { provider: "kimi", model: modelId, agentRuntime: "openclaw" };
  const staticRow = createBundledStaticCatalogModelResolver()(route);
  expect(staticRow).toMatchObject({
    provider: "kimi",
    id: modelId,
    contextWindow,
    api: "anthropic-messages",
    compat: { defaultThinkingLevel: "high" },
  });
  expect(staticRow?.compat?.codeMode).toBe(leaf.enabledOnly ? undefined : "preferred");
  expect(staticRow?.thinkingLevelMap?.off).toBe(leaf.enabledOnly ? null : undefined);
  expect(hasProfileDefaultOrigin(staticRow?.compat)).toBe(true);
  const [coldRow] = buildThinkingCatalog({ ...target, cfg: {} });
  const origins = captureProfileDefaultSources([coldRow?.compat]);
  expect(origins).toStrictEqual([
    {
      profileId,
      scope: "catalog",
      pluginId: "kimi",
      provider: "kimi",
      model: modelId,
      defaultThinkingLevel: "high",
    },
  ]);
  const authored = prepareCandidateModelProfile({ ...route, runtime: "openclaw" });
  const alternate = prepareThinkingProfileFixture({ ...route, level: "low" });
  const { resolved } = authored.modelProfile;
  expect(resolved.profileId).toBe(profileId);
  expect(resolved.selection.source).toBe("model");
  expect(resolved.ancestry.map((item) => item.profileId)).toEqual(["openclaw/base", profileId]);
  expect(resolved.origins["/behavior/chat/defaults/reasoning/level"]).toMatchObject({
    profileId,
    packIdentity: "openclaw/built-in",
    inherited: false,
  });
  const cold = resolveThinkingSelectionCore({ ...target, cfg: {}, preparedModelProfile: authored });
  expect(cold).toStrictEqual(expectedProfileThinking("high", "high", true));
  expect(
    resolveThinkingSelectionCore({
      ...target,
      cfg: {},
      preparedModelProfile: authored,
      level: "off",
    }),
  ).toStrictEqual(expectedThinking("off", leaf.enabledOnly ? "minimal" : "off", !leaf.enabledOnly));
  expect(
    resolveThinkingSelectionCore({ ...target, cfg: {}, preparedModelProfile: alternate }),
  ).toStrictEqual(expectedProfileThinking("low", "low", true));
  const retargeted = prepareThinkingProfileFixture({
    ...route,
    wireModelId: modelId === "k3" ? "k3-256k" : "k3",
    level: "low",
  });
  expect(
    resolveThinkingSelectionCore({ ...target, cfg: {}, preparedModelProfile: retargeted }),
  ).toStrictEqual({ requestedLevel: "high", level: "high", supported: true });
  const otherProvider = prepareThinkingProfileFixture({
    ...route,
    provider: "kimi-code",
    level: "off",
  });
  expect(
    resolveThinkingSelectionCore({ ...target, cfg: {}, preparedModelProfile: otherProvider }),
  ).toStrictEqual({ requestedLevel: "high", level: "high", supported: true });
  for (const [id, expected] of [
    ["k3", "high"],
    ["k3-256k", "high"],
    ["k3.1-pro", "high"],
    ["k3.1-pro-highspeed", "high"],
    ["k3.2-flash", "high"],
    ["kimi-for-coding", "high"],
    ["kimi-for-coding-highspeed", undefined],
  ] as const) {
    const [sibling] = buildThinkingCatalog({ cfg: {}, provider: "kimi", model: id });
    expect(sibling?.id).toBe(id);
    expect(sibling?.compat?.defaultThinkingLevel).toBe(expected);
    const siblingProfile = k3Profiles.find((entry) => entry.modelId === id);
    expect(hasProfileDefaultOrigin(sibling?.compat)).toBe(Boolean(siblingProfile));
    expect(captureProfileDefaultSources([sibling?.compat])[0]?.profileId).toBe(
      siblingProfile?.profileId,
    );
  }
  for (const provider of ["kimi-code", "kimi-coding"]) {
    expect(buildThinkingCatalog({ cfg: {}, provider, model: modelId })).toEqual([]);
  }

  for (const level of [undefined, leaf.enabledOnly ? "max" : "off", "high"] as const) {
    const cfg = providerConfig("kimi", {
      api: "anthropic-messages",
      baseUrl: "https://api.kimi.com/coding/",
      models: [
        model(modelId, "Configured K3", {
          reasoning: true,
          ...(level === undefined ? {} : { compat: { defaultThinkingLevel: level } }),
        }),
      ],
    });
    const [row] = buildThinkingCatalog({ ...target, cfg });
    expect(row?.compat?.defaultThinkingLevel).toBe(level ?? "high");
    expect(hasProfileDefaultOrigin(row?.compat)).toBe(level === undefined);
    expect(captureProfileDefaultSources([row?.compat])).toStrictEqual(
      level === undefined ? origins : [],
    );
    const selected = resolveThinkingSelectionCore({
      ...target,
      cfg,
      preparedModelProfile: alternate,
    });
    expect(selected).toStrictEqual({
      requestedLevel: level ?? "low",
      level: level ?? "low",
      supported: true,
      ...(level === undefined ? { requestedProfileDefault: true } : {}),
    });
  }
  expect(staticRow?.compat?.defaultThinkingLevel).toBe("high");
  expect(Reflect.has(globalThis, activationKey)).toBe(false);
  expect(getGatewayPluginMetadataSnapshot()).toBeUndefined();
});

it.each(k3Profiles)("resolves $input on cold and active routes", async (leaf) => {
  const { modelId, profileId, input: rawModelId } = leaf;
  const { activationKey, root, source } = prepareColdKimiCatalog();
  const metadataSnapshot = createPluginMetadataSnapshotFixture(loadBundledPluginManifestRegistry());
  const select = async (provider: string, pluginRegistry = createEmptyPluginRegistry()) => {
    const generation = { metadataSnapshot, pluginRegistry };
    const selection = await withPluginRuntimeGenerationScope(generation, () =>
      resolveEmbeddedModelSelection({
        cfg: { agents: { defaults: { model: `${provider}/${rawModelId}` } } },
        opts: { message: "Use the configured K3 model" },
        sessionStore: {},
        sessionId: "kimi-selection",
        storePath: path.join(root, "sessions.json"),
        sessionAgentId: "main",
        workspaceDir: root,
        pluginsEnabled: true,
        manifestMetadataSnapshot: metadataSnapshot,
        modelManifestContext: { manifestPlugins: metadataSnapshot },
        configuredThinkingCatalog: [],
        isSubagentLane: false,
        suppressVisibleSessionEffects: true,
        runContext: {},
      }),
    );
    expect(selection).toMatchObject({ provider, model: modelId, effectiveTurnThinkLevel: "high" });
    expect(selection.immutableThinkLevel).toBeUndefined();
    const { preparedModelProfile } = selection;
    expect(preparedModelProfile?.modelProfile.resolved).toMatchObject({
      profileId,
      context: {
        providerId: provider,
        canonicalModelId: modelId,
        wireModelId: modelId,
        runtime: "embedded",
      },
    });
    const row = selection.thinkingCatalog?.find(
      (item) => item.provider === provider && item.id === modelId,
    );
    assert(row);
    expect(hasProfileDefaultOrigin(row.compat)).toBe(true);
    const input = { provider, modelId: selection.model, model: row, agentRuntime: "openclaw" };
    expect(
      resolveAttemptThinkLevel(
        prepareThinkingAttemptFixture({
          ...input,
          preparedModelProfile,
          admittedLevel: selection.effectiveTurnThinkLevel,
        }),
      ),
    ).toBe("high");
    const alternate = prepareThinkingProfileFixture({
      provider,
      modelId: selection.model,
      wireModelId: row.id,
      level: "low",
    });
    const changed = { ...input, preparedModelProfile: alternate };
    const selected = resolveThinkingSelectionCore({
      provider,
      model: selection.model,
      agentRuntime: input.agentRuntime,
      cfg: {},
      catalog: [row],
      preparedModelProfile: alternate,
    });
    expect(selected).toStrictEqual(expectedProfileThinking("low", "low", true));
    expect(
      resolveAttemptThinkLevel(
        prepareThinkingAttemptFixture({ ...changed, admittedLevel: selected.level }),
      ),
    ).toBe("low");
    expect(
      resolveThinkingSelectionCore({
        provider,
        model: selection.model,
        agentRuntime: input.agentRuntime,
        cfg: {},
        catalog: [row],
        preparedModelProfile: alternate,
        level: "off",
      }),
    ).toMatchObject({
      requestedLevel: "off",
      level: leaf.enabledOnly ? "minimal" : "off",
      supported: !leaf.enabledOnly,
    });
    expect(
      resolveAttemptThinkLevel(prepareThinkingAttemptFixture({ ...changed, requested: "off" })),
    ).toBe(leaf.enabledOnly ? "minimal" : "off");
    expect(
      resolveAttemptThinkLevel(
        prepareThinkingAttemptFixture({
          ...changed,
          config: { agents: { defaults: { thinkingDefault: "high" } } },
        }),
      ),
    ).toBe("high");
  };
  await select("kimi");
  expect(Reflect.has(globalThis, activationKey)).toBe(false);

  const provider = await registerKimi(source);
  const pluginRegistry = createEmptyPluginRegistry();
  pluginRegistry.providers.push({ pluginId: "kimi", provider, source });
  const result = await provider.catalog?.run({
    config: {},
    env: {},
    manifestModelDefaults: metadataSnapshot.byPluginId.get("kimi")?.manifestModelDefaults?.kimi,
    resolveProviderApiKey: () => ({ apiKey: "synthetic-kimi-key" }),
    resolveProviderAuth: () => ({ apiKey: undefined, mode: "none", source: "none" }),
  });
  const catalogs = normalizePluginDiscoveryResult({ provider, result });
  for (const alias of ["kimi-code", "kimi-coding"]) {
    expect(
      parseModelRef(`${alias}/${rawModelId}`, "kimi", {
        manifestPlugins: metadataSnapshot,
        allowPluginNormalization: false,
      }),
    ).toEqual({ provider: alias, model: rawModelId });
    const catalog = catalogs[alias];
    assert(catalog);
    const row = catalog.models.find((item) => item.id === modelId);
    assert(row);
    vi.mocked(loadProviderScopedThinkingCatalog).mockResolvedValueOnce([
      configuredModelCatalogEntry({
        provider: alias,
        id: row.id,
        model: row,
        providerConfig: catalog,
      }),
    ]);
    await select(alias, pluginRegistry);
  }
  expect(Reflect.has(globalThis, activationKey)).toBe(false);
});

it.each(k3Profiles)("separates $modelId session intent from wire effort", async (leaf) => {
  const { modelId, profileId } = leaf;
  const { source } = prepareColdKimiCatalog();
  const provider = "kimi";
  const route = { provider, model: modelId, agentRuntime: "openclaw" };
  const identity = { provider, modelId, wireModelId: modelId };
  const row = createBundledStaticCatalogModelResolver()(identity);
  assert(row);
  const owner = await registerKimi(source);
  const normalized = owner.normalizeResolvedModel?.({ provider, modelId, model: row });
  assert(normalized);
  expect(captureProfileDefaultSources([normalized.compat])[0]?.scope).toBe("catalog");
  const input = { provider, modelId, model: normalized, agentRuntime: route.agentRuntime };
  const candidate = { ...identity, selectedModel: normalized, runtime: route.agentRuntime };
  const prepared = prepareCandidateModelProfile(candidate);
  const alternate = prepareThinkingProfileFixture({ ...identity, level: "low" });
  const defaults = { modelProfile: profileId };
  const named = prepareCandidateModelProfile({ ...candidate, config: { agents: { defaults } } });
  const masked = prepareCandidateModelProfile({
    ...candidate,
    agentId: "main",
    config: { agents: { defaults, entries: { main: { modelProfile: "auto" } } } },
  });
  const requests: Request[] = [];
  const host = createAiTransportHost({
    ...getAiTransportHost(),
    buildModelFetch: () => async (target, init) => {
      requests.push(new Request(target, init));
      return createAnthropicResponse(anthropicEvents);
    },
  });
  streamMocks.streamSimple.mockImplementation((wireModel, context, options) => {
    assert(wireModel.api === "anthropic-messages");
    return runWithAiTransportHost(host, () =>
      streamSimpleAnthropic({ ...wireModel, api: "anthropic-messages" }, context, options),
    );
  });

  using policy = vi.spyOn(providerThinking, "resolveEffectiveThinkingProfile");
  for (const available of [false, true]) {
    policy.mockImplementation(({ context }) =>
      available ? owner.resolveThinkingProfile?.(context) : undefined,
    );
    const standalone = resolveAttemptThinkLevel(prepareThinkingAttemptFixture(input));
    expect(standalone).toBe(available ? "high" : "medium");
    for (const preparedModelProfile of [prepared, alternate, masked]) {
      expect(
        resolveAttemptThinkLevel(prepareThinkingAttemptFixture({ ...input, preparedModelProfile })),
      ).toBe(standalone);
    }
    expect(
      resolveAttemptThinkLevel(
        prepareThinkingAttemptFixture({ ...input, preparedModelProfile: named }),
      ),
    ).toBe("high");
    const offConfig = { agents: { defaults: { thinkingDefault: "off" as const } } };
    expect(
      resolveThinkingDefault({
        cfg: offConfig,
        provider,
        model: modelId,
        catalog: [{ provider, id: modelId, reasoning: normalized.reasoning }],
      }),
    ).toBe("off");
    expect(
      resolveAttemptThinkLevel(
        prepareThinkingAttemptFixture({ ...input, preparedModelProfile: named, config: offConfig }),
      ),
    ).toBe(leaf.enabledOnly ? "minimal" : "off");
    const selected = (preparedModelProfile: typeof prepared) =>
      resolveThinkingSelectionCore({
        ...route,
        cfg: {},
        catalog: [normalized],
        preparedModelProfile,
      }).level;
    for (const [preparedModelProfile, admittedLevel, requested, expected, effort] of [
      [prepared, undefined, undefined, standalone, "high"],
      [prepared, selected(prepared), undefined, "high", "high"],
      [alternate, selected(alternate), undefined, "low", "low"],
      [alternate, undefined, "off", "off", leaf.enabledOnly ? "low" : undefined],
    ] as const) {
      const admitted = resolveAttemptThinkLevel(
        prepareThinkingAttemptFixture({ ...input, preparedModelProfile, admittedLevel, requested }),
      );
      // Pro cannot disable reasoning. Record the admitted session level before the wrapper maps it to low.
      const sessionLevel = leaf.enabledOnly && expected === "off" ? "minimal" : expected;
      expect(admitted).toBe(sessionLevel);
      const thinkingLevel = mapThinkingLevel(mapThinkingLevelForProvider(admitted, normalized));
      const { session, sessionManager } = await createTestSession({
        model: normalized,
        thinkingLevel,
      });
      const wrapped = owner.wrapStreamFn?.({
        provider,
        modelId,
        model: normalized,
        thinkingLevel,
        streamFn: session.agent.streamFn,
      });
      assert(wrapped);
      session.agent.streamFn = wrapped;
      await session.prompt("hello");
      expect(session.thinkingLevel).toBe(sessionLevel);
      expect(
        sessionManager
          .getEntries()
          .filter((entry) => entry.type === "thinking_level_change")
          .map((entry) => entry.thinkingLevel),
      ).toEqual([sessionLevel]);
      expect(session.agent.state.messages.at(-1)).toMatchObject({
        role: "assistant",
        stopReason: "stop",
      });
      expect(requests).toHaveLength(1);
      const request = requests.shift();
      assert(request);
      expect(request.method).toBe("POST");
      expect(request.url).toBe("https://api.kimi.com/coding/v1/messages");
      const body: unknown = await request.json();
      expect(body).toMatchObject({ model: modelId, stream: true });
      expect(body).not.toHaveProperty("thinking.budget_tokens");
      expect(body).not.toHaveProperty("reasoning_effort");
      if (effort) {
        expect(body).toMatchObject({
          thinking: { type: "adaptive", display: "summarized" },
          output_config: { effort },
        });
      } else {
        expect(body).toMatchObject({ thinking: { type: "disabled" } });
        expect(body).not.toHaveProperty("output_config.effort");
      }
    }
  }
});
