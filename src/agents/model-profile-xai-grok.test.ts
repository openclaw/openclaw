import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { parseAgentProfileV2Yaml } from "agentprofiles";
import { beforeAll, describe, expect, it } from "vitest";
import {
  expectedThinking,
  expectedProfileThinking,
} from "../../test/helpers/expected-thinking-selection.js";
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
import { resolveAttemptThinkLevel } from "./embedded-agent-runner/run/runtime-resolution.js";
import { prepareCandidateModelProfile } from "./model-profile-selection.js";
import {
  prepareThinkingAttemptFixture,
  prepareThinkingProfileFixture,
} from "./model-profile-thinking.test-support.js";

const pluginRoot = path.resolve(import.meta.dirname, "../../extensions/xai");
const modelId = "grok-4.3";
const profileId = "openclaw/xai-grok-4-3";
const route = { provider: "xai", modelId, wireModelId: modelId, runtime: "openclaw" };
const frontierIds = ["grok-4.5", "grok-4.6", "grok-4.7"];
const frontierProfileId = "openclaw/xai-grok-frontier";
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

describe("Grok catalog profile ownership", () => {
  it("authors the embedded Grok 4.3 default without restricting the wire ID", () => {
    const profile = parseAgentProfileV2Yaml(
      readFileSync(path.join(pluginRoot, "model-profiles/grok-4-3.yml"), "utf8"),
    );
    const alias = prepareCandidateModelProfile({ ...route, wireModelId: "grok-4.3-latest" });
    expect(alias.modelProfile.resolved.profileId).toBe(
      `${profile.metadata.namespace}/${profile.metadata.name}`,
    );
    expect(select({ preparedModelProfile: alias, level: "off" })).toStrictEqual(
      expectedThinking("off", "off", true),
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
    { modelId: "grok-4.5-latest" },
    { modelId: "grok-build-latest" },
    { modelId: "grok-4.6-latest" },
    { modelId: "grok-4.7-latest" },
    { modelId: "grok-4.7-preview" },
    { modelId: "grok-4.8" },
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
    expect(select({ level: "off" })).toStrictEqual(expectedThinking("off", "off", true));
    const alternate = prepareThinkingProfileFixture({
      ...route,
      runtime: "embedded",
      level: "high",
    });
    expect(select({ preparedModelProfile: alternate })).toStrictEqual(
      expectedProfileThinking("high", "high", true),
    );
    expect(
      select({ preparedModelProfile: alternate, catalog: [structuredClone(row)] }),
    ).toStrictEqual(low);
    const start = { ...route, agentRuntime: route.runtime, model: row };
    const standalone = resolveAttemptThinkLevel(prepareThinkingAttemptFixture(start));
    expect(
      resolveAttemptThinkLevel(
        prepareThinkingAttemptFixture({
          ...start,
          preparedModelProfile: prepareCandidateModelProfile(route),
        }),
      ),
    ).toBe(standalone);
    expect(
      resolveAttemptThinkLevel(
        prepareThinkingAttemptFixture({
          ...start,
          requested: "off",
          preparedModelProfile: alternate,
        }),
      ),
    ).toBe("off");
    expect(row.compat?.defaultThinkingLevel).toBe("low");
    const restricted = { ...row, thinkingLevelMap: { low: null } };
    expect(select({ catalog: [restricted] })).toStrictEqual(
      expectedThinking("medium", "medium", true),
    );
  });

  it("preserves the complete standalone catalog while marking only the admitted rows", () => {
    expect(structuredClone(fixture.catalog)).toEqual(fixture.standalone);
    expect(fixture.standalone.models.find((row) => row.id === modelId)?.compat).toEqual({
      thinkingLevels: ["off", "minimal", "low", "medium", "high"],
      defaultThinkingLevel: "low",
    });
    for (const row of fixture.standalone.models) {
      expect(hasProfileDefaultOrigin(row.compat)).toBe(false);
    }
    for (const row of fixture.catalog.models) {
      expect(hasProfileDefaultOrigin(row.compat)).toBe(
        row.id === modelId || frontierIds.includes(row.id),
      );
    }
  });

  describe.each(["wrapStreamFn", "wrapSimpleCompletionStreamFn"] as const)(
    "%s profile requests",
    (hook) => {
      async function expectRequest(
        row: typeof fixture.row,
        reasoning: "off" | "low" | "medium" | "high",
        effort: "none" | "low" | "medium" | "high",
      ) {
        const before = JSON.stringify(fixture.catalog);
        const id = row.id;
        const model = expectDefined(
          fixture.provider.normalizeResolvedModel?.({
            provider: "xai",
            modelId: id,
            model: row,
          }),
          "normalized Grok model",
        );
        const wrapped = expectDefined(
          fixture.provider[hook]?.({ provider: "xai", modelId: id, model, streamFn: streamSimple }),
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
        expect(captured).toMatchObject({ model: id, stream: true, store: false });
        expect(captured?.reasoning).toEqual(
          effort === "none" ? { effort } : { effort, summary: "auto" },
        );
        expect(captured?.include).toEqual(["reasoning.encrypted_content"]);
        expect(JSON.stringify(captured)).not.toContain("openclaw/xai-");
        expect(JSON.stringify(fixture.catalog)).toBe(before);
      }

      it.each(frontierIds)(
        "sends the catalog default for %s only on an admitted row",
        async (id) => {
          const inline = expectDefined(
            buildInlineProviderModels({ xai: fixture.catalog }).find((entry) => entry.id === id),
            id,
          );
          const row = completeInlineProviderModel(inline, fixture.catalog);
          const target = { ...route, modelId: id, wireModelId: id };
          const preparedModelProfile = prepareCandidateModelProfile(target);
          const { resolved } = preparedModelProfile.modelProfile;
          expect(resolved.profileId).toBe(frontierProfileId);
          expect(resolved.origins["/behavior/chat/defaults/reasoning/level"]).toMatchObject({
            profileId: frontierProfileId,
            inherited: false,
          });
          const crossing = prepareCandidateModelProfile({ ...route, modelId: id });
          expect(crossing.modelProfile.resolved.profileId).toBe(frontierProfileId);
          const input = { model: id, catalog: [row], preparedModelProfile };
          const high = { requestedLevel: "high", level: "high", supported: true };
          expect(select(input)).toStrictEqual({ ...high, requestedProfileDefault: true });
          expect(select({ ...input, preparedModelProfile: undefined })).toStrictEqual(high);
          const alternate = prepareThinkingProfileFixture({
            ...target,
            runtime: "embedded",
            level: "medium",
          });
          const selected = { ...input, preparedModelProfile: alternate };
          expect(select({ ...selected, catalog: [structuredClone(row)] })).toStrictEqual(high);
          expect(select({ ...selected, agentRuntime: "claude-cli" })).toStrictEqual(high);
          expect(
            select({
              ...input,
              preparedModelProfile: prepareCandidateModelProfile({
                ...target,
                wireModelId: id + "-latest",
              }),
            }),
          ).toStrictEqual(high);
          const listed = { ...row, compat: { supportedReasoningEfforts: ["low", "high"] } };
          expect(select({ ...selected, catalog: [listed] })).toStrictEqual(high);
          const changed = select(selected);
          expect(changed).toStrictEqual(expectedProfileThinking("medium", "medium", true));
          const explicit = select({ ...selected, level: "low" });
          expect(explicit).toStrictEqual(low);
          for (const [choice, effort] of [
            [select(input), "high"],
            [changed, "medium"],
            [explicit, "low"],
          ] as const) {
            const reasoning = choice.level;
            assert(reasoning === "low" || reasoning === "medium" || reasoning === "high");
            await expectRequest(row, reasoning, effort);
          }
        },
      );

      it.each([
        [undefined, "low", "low"],
        [undefined, "high", "high"],
        ["low", "high", "low"],
        ["off", "high", "none"],
      ] as const)(
        "serializes explicit %s with profile %s as %s",
        async (level, profileDefault, effort) => {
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
          await expectRequest(fixture.row, reasoning, effort);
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
    expect(select({ catalog: [{ ...fixture.row, compat }] })).toStrictEqual(
      expectedThinking("high", "high", true),
    );
    const stamped = { supportedReasoningEfforts: ["none", "low", "medium", "high"] };
    expect(select({ catalog: [{ ...fixture.row, compat: stamped }] })).toStrictEqual(low);
    expect(select({ catalog: [{ ...fixture.row, reasoning: false }] })).toStrictEqual(
      expectedThinking("off", "off", true),
    );
  });
});
