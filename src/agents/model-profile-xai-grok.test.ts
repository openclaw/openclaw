import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { parseAgentProfileV2Yaml } from "agentprofiles";
import { beforeAll, describe, expect, it } from "vitest";
import { loadBundledProviderPlugin } from "../../test/helpers/media-generation/bundled-provider-builders.js";
import { resolveThinkingSelectionForModel } from "../auto-reply/thinking.js";
import { streamSimple } from "../llm/stream.js";
import { buildOpenAICompatibleLiveModels } from "../plugin-sdk/provider-catalog-live-runtime.js";
import { discoverOpenClawPlugins } from "../plugins/discovery.js";
import { loadPluginManifestRegistryCore } from "../plugins/manifest-registry.js";
import { createPluginCache, withPluginCache } from "../plugins/plugin-cache.js";
import { runProviderStaticCatalog } from "../plugins/provider-discovery.js";
import {
  bindProviderManifestModelDefaults,
  captureProfileDefaultSources,
  hasProfileDefaultOrigin,
} from "../plugins/provider-manifest-defaults.js";
import { registerSingleProviderPlugin } from "../test-utils/plugin-registration.js";
import {
  buildInlineProviderModels,
  completeInlineProviderModel,
} from "./embedded-agent-runner/model.inline-provider.js";
import { resolveInitialThinkLevel } from "./embedded-agent-runner/run/runtime-resolution.js";
import { prepareCandidateModelProfile } from "./model-profile-selection.js";
import { prepareThinkingProfileFixture } from "./model-profile-thinking.test-support.js";

const pluginRoot = path.resolve(import.meta.dirname, "../../extensions/xai");
const modelId = "grok-4.3";
const profileId = "openclaw/xai-grok-4-3";
const route = { provider: "xai", modelId, wireModelId: modelId, runtime: "openclaw" };
const low = { requestedLevel: "low", level: "low", supported: true };

async function loadXaiCatalog() {
  await using cache = createPluginCache();
  return await withPluginCache(cache, async () => {
    const discovery = discoverOpenClawPlugins({
      rootScope: "bundled",
      bundledRoot: path.dirname(pluginRoot),
      installRecords: {},
    });
    const candidate = discovery.candidates.find(
      (entry) => path.resolve(entry.rootDir) === pluginRoot,
    );
    assert(candidate?.origin === "bundled");
    const registry = loadPluginManifestRegistryCore({
      installRecords: {},
      candidates: [candidate],
    });
    const defaults = expectDefined(registry.plugins[0]?.manifestModelDefaults, "xAI defaults");
    const admitted = expectDefined(
      defaults.xai?.models.find((entry) => entry.id === modelId),
      "Grok 4.3 default",
    );
    const plugin = await loadBundledProviderPlugin("xai");
    const plain = await registerSingleProviderPlugin(plugin);
    const provider = bindProviderManifestModelDefaults(plain, defaults);
    const result = await runProviderStaticCatalog({ provider });
    assert(result && "provider" in result, "expected xAI static catalog");
    const catalog = result.provider;
    const model = expectDefined(
      buildInlineProviderModels({ xai: catalog }).find((entry) => entry.id === modelId),
      "Grok 4.3 row",
    );
    const row = completeInlineProviderModel(model, catalog);
    const standalone = await runProviderStaticCatalog({ provider: plain });
    assert(standalone && "provider" in standalone, "expected standalone xAI catalog");
    return { admitted, catalog, provider, row, standalone: standalone.provider };
  });
}

let fixture: Awaited<ReturnType<typeof loadXaiCatalog>>;

beforeAll(async () => {
  fixture = await loadXaiCatalog();
});

function select(options: Parameters<typeof resolveThinkingSelectionForModel>[0] = {}) {
  return resolveThinkingSelectionForModel({
    provider: route.provider,
    model: modelId,
    catalog: [fixture.row],
    providerPolicySource: { providers: [{ provider: fixture.provider }] },
    agentRuntime: route.runtime,
    preparedModelProfile: prepareCandidateModelProfile(route),
    ...options,
  });
}

describe("Grok 4.3 profile ownership", () => {
  it("authors the embedded Grok 4.3 default without restricting the wire ID", () => {
    const profile = parseAgentProfileV2Yaml(
      readFileSync(path.join(pluginRoot, "model-profiles/grok-4-3.yml"), "utf8"),
    );
    expect(profile.metadata.namespace).toBe("openclaw");
    expect(profile.metadata.name).toBe("xai-grok-4-3");
    expect(profile.extends).toBe("openclaw/base");
    expect(profile.appliesTo).toStrictEqual({
      providers: ["xai"],
      runtimes: ["embedded"],
      tasks: ["chat"],
    });
    expect(profile.spec).toStrictEqual({
      common: { behavior: { chat: { defaults: { reasoning: { level: "low" } } } } },
    });
  });

  it("binds the canonical model independently of the physical alias", () => {
    const alias = prepareCandidateModelProfile({ ...route, wireModelId: "grok-4.3-latest" });
    const { resolved } = alias.modelProfile;
    expect(resolved.profileId).toBe(profileId);
    expect(resolved.selection.source).toBe("model");
    expect(resolved.ancestry.map((entry) => entry.profileId)).toStrictEqual([
      "openclaw/base",
      profileId,
    ]);
    expect(resolved.origins["/behavior/chat/defaults/reasoning/level"]).toMatchObject({
      profileId,
      packIdentity: "openclaw/built-in",
      inherited: false,
    });
    expect(select({ preparedModelProfile: alias })).toStrictEqual(low);
    expect(select({ agentRuntime: "claude-cli" })).toStrictEqual(low);
    const changed = { ...fixture.row, params: { canonicalModelId: "grok-4.7" } };
    expect(select({ catalog: [changed] })).toStrictEqual(low);
  });

  it.each([
    { provider: "openrouter" },
    { runtime: "claude-cli" },
    { modelId: "grok-4.3-preview" },
    { modelId: "grok-latest" },
    { modelId: "grok-4.7" },
  ])("does not claim a different route %j", (overrides) => {
    const candidate = prepareCandidateModelProfile({ ...route, ...overrides });
    expect(candidate.modelProfile.resolved.profileId).toBe("openclaw/base");
  });

  it("uses the admitted source and distinguishes equal defaults from explicit choices", () => {
    const { admitted, row } = fixture;
    expect(hasProfileDefaultOrigin(row.compat)).toBe(true);
    expect(captureProfileDefaultSources([row.compat])[0]).toBe(
      captureProfileDefaultSources([admitted.compat])[0],
    );
    expect(select()).toStrictEqual({ ...low, requestedProfileDefault: true });
    expect(select({ preparedModelProfile: undefined })).toStrictEqual(low);
    expect(select({ level: "low" })).toStrictEqual(low);
    expect(select({ level: "off" })).toStrictEqual({
      requestedLevel: "off",
      level: "off",
      supported: true,
    });
    const alternate = prepareThinkingProfileFixture({
      ...route,
      runtime: "embedded",
      level: "high",
    });
    expect(select({ preparedModelProfile: alternate })).toStrictEqual({
      requestedLevel: "high",
      level: "high",
      supported: true,
      requestedProfileDefault: true,
    });
    expect(
      select({ preparedModelProfile: alternate, catalog: [structuredClone(row)] }),
    ).toStrictEqual(low);
    const start = { ...route, agentRuntime: route.runtime, model: row };
    const standalone = resolveInitialThinkLevel(start);
    expect(
      resolveInitialThinkLevel({
        ...start,
        preparedModelProfile: prepareCandidateModelProfile(route),
      }),
    ).toBe(standalone);
    expect(
      resolveInitialThinkLevel({ ...start, requested: "off", preparedModelProfile: alternate }),
    ).toBe("off");
    expect(row.compat?.defaultThinkingLevel).toBe("low");
    const restricted = { ...row, thinkingLevelMap: { low: null } };
    expect(select({ catalog: [restricted] })).toStrictEqual({
      requestedLevel: "medium",
      level: "medium",
      supported: true,
    });
  });

  it("preserves the complete standalone catalog while marking only the admitted row", () => {
    expect(JSON.parse(JSON.stringify(fixture.catalog))).toEqual(fixture.standalone);
    expect(fixture.standalone.models.find((row) => row.id === modelId)?.compat).toEqual({
      thinkingLevels: ["off", "minimal", "low", "medium", "high"],
      defaultThinkingLevel: "low",
    });
    for (const row of fixture.standalone.models) {
      expect(hasProfileDefaultOrigin(row.compat)).toBe(false);
    }
    for (const row of fixture.catalog.models) {
      expect(hasProfileDefaultOrigin(row.compat)).toBe(row.id === modelId);
    }
  });

  describe.each(["wrapStreamFn", "wrapSimpleCompletionStreamFn"] as const)(
    "%s profile requests",
    (hook) => {
      it.each([
        [undefined, "low", "low"],
        [undefined, "high", "high"],
        ["low", "high", "low"],
        ["off", "high", "none"],
      ] as const)(
        "serializes explicit %s with profile %s as %s",
        async (level, profileDefault, effort) => {
          const before = JSON.stringify(fixture.catalog);
          const selection = select({
            level,
            preparedModelProfile:
              profileDefault === "low"
                ? prepareCandidateModelProfile(route)
                : prepareThinkingProfileFixture({
                    ...route,
                    runtime: "embedded",
                    level: profileDefault,
                  }),
          });
          const reasoning = selection.level;
          assert(reasoning === "low" || reasoning === "high" || reasoning === "off");
          const model = expectDefined(
            fixture.provider.normalizeResolvedModel?.({
              provider: "xai",
              modelId,
              model: fixture.row,
            }),
            "normalized Grok model",
          );
          const wrapped = expectDefined(
            fixture.provider[hook]?.({ provider: "xai", modelId, model, streamFn: streamSimple }),
            "registered xAI stream wrapper",
          );
          let captured: Record<string, unknown> | undefined;
          const stream = await wrapped(
            model,
            { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
            {
              apiKey: "fixture",
              cacheRetention: "none",
              reasoning,
              onPayload: (payload) => {
                captured = asOptionalRecord(structuredClone(payload));
                throw new Error("stop after payload capture");
              },
            },
          );
          await stream.result();
          expect(captured).toMatchObject({ model: modelId, stream: true, store: false });
          expect(captured?.reasoning).toEqual(
            effort === "none" ? { effort } : { effort, summary: "auto" },
          );
          expect(captured?.include).toEqual(["reasoning.encrypted_content"]);
          expect(JSON.stringify(captured)).not.toContain(profileId);
          expect(JSON.stringify(fixture.catalog)).toBe(before);
        },
      );
    },
  );

  it("keeps live template values without promoting the preview to a profile owner", () => {
    const previewId = "grok-4.3-preview";
    const rows = buildOpenAICompatibleLiveModels(
      [{ id: modelId }, { id: previewId }],
      fixture.catalog,
    );
    const exact = expectDefined(
      rows.find((row) => row.id === modelId),
      "Grok 4.3",
    );
    const preview = expectDefined(
      rows.find((row) => row.id === previewId),
      "preview",
    );
    expect(hasProfileDefaultOrigin(exact.compat)).toBe(true);
    expect(preview.compat?.defaultThinkingLevel).toBe("low");
    expect(hasProfileDefaultOrigin(preview.compat)).toBe(false);
  });

  it("honors listed efforts and disabled reasoning over the prepared profile", () => {
    const compat = { supportedReasoningEfforts: ["none", "high"] };
    expect(select({ catalog: [{ ...fixture.row, compat }] })).toStrictEqual({
      requestedLevel: "high",
      level: "high",
      supported: true,
    });
    const stamped = { supportedReasoningEfforts: ["none", "low", "medium", "high"] };
    expect(select({ catalog: [{ ...fixture.row, compat: stamped }] })).toStrictEqual(low);
    expect(select({ catalog: [{ ...fixture.row, reasoning: false }] })).toStrictEqual({
      requestedLevel: "off",
      level: "off",
      supported: true,
    });
  });
});
