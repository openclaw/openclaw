import { assert, beforeAll, describe, expect, it, vi } from "vitest";
import { buildAnthropicRequest } from "../../packages/ai/src/transports/anthropic-messages.js";
import { resolveAnthropicTransportOptions } from "../../packages/ai/src/transports/anthropic-transport-options.js";
import { modelOutputLimitSource, recordModelOutputLimit } from "../config/model-provider-rows.js";
import { buildOpenAICompatibleLiveModels } from "../plugin-sdk/provider-catalog-live-normalize.internal.js";
import type { ProviderRuntimeModel } from "../plugins/provider-runtime-model.types.js";
import { NON_ENV_SECRETREF_MARKER } from "../secrets/provider-credential-values.js";
import { modelDefinition } from "./model-auth.fixtures.test-support.js";
import "../test-utils/prepare-compiled-subprocesses.js";
import type { ExistingProviderConfig, ProviderModelCatalog } from "./models-config.merge.js";
import { parseRegistryRuntimeModels } from "./sessions/model-registry-runtime-model.js";
import { captureProviderSource } from "./sessions/model-registry-sources.js";

let merge: typeof import("./models-config.merge.js");
beforeAll(async () => {
  vi.doUnmock("../plugins/manifest-registry.js");
  merge = await import("./models-config.merge.js");
});

const model = (overrides: Partial<ExistingProviderConfig["models"][number]> = {}) =>
  modelDefinition("model", overrides);
const agentUrl = "https://agent.example/v1";
const configUrl = "https://config.example/v1";
type ProviderOverrides = Partial<ExistingProviderConfig>;
const provider = (overrides: ProviderOverrides = {}): ExistingProviderConfig => ({
  baseUrl: configUrl,
  api: "openai-responses",
  apiKey: "CONFIG_KEY",
  models: [model()],
  ...overrides,
});
type Providers = Record<string, ExistingProviderConfig>;
function mergeSecrets(
  nextProviders: Parameters<typeof merge.mergeWithExistingProviderSecrets>[0]["nextProviders"],
  existingProviders: Providers,
) {
  return merge.mergeWithExistingProviderSecrets({
    declarations: nextProviders,
    nextProviders,
    existingProviders,
    secretRefManagedProviders: new Set(),
  });
}
function mergeCustom(next: ProviderOverrides, existing: ProviderOverrides) {
  return mergeSecrets({ custom: provider(next) }, { custom: provider(existing) }).custom;
}

describe("models-config merge", () => {
  it("merges headers and refreshes metadata while preserving authored fields", () => {
    const { input: _input, ...authored } = model({
      reasoning: false,
      cost: { input: 123, output: 456, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 2_000_000,
      maxTokens: 200_000,
    });
    const merged = merge.mergeProviderModels<ProviderModelCatalog>(
      { models: [model({ reasoning: true })], headers: { "User-Agent": "catalog" } },
      { models: [authored], headers: { "X-Tenant": "configured" } },
    );
    expect(merged.models).toEqual([{ ...authored, input: ["text"] }]);
    expect(merged.headers).toEqual({ "User-Agent": "catalog", "X-Tenant": "configured" });
  });

  const catalogCompat = { supportsTools: true, supportsTemperature: false };
  const configuredCompat = { supportsTools: false, supportsTemperature: true };
  it.each<[ProviderOverrides, string | undefined, typeof catalogCompat]>([
    [{}, "meta", catalogCompat],
    [{ baseUrl: "http://127.0.0.1:9000/v1" }, undefined, configuredCompat],
    [{ api: "openai-completions" }, undefined, configuredCompat],
    [{ models: [] }, "meta", catalogCompat],
  ])("keeps metadata with its route owner: %j", (overrides, family, compat) => {
    const catalog = provider({
      models: [model({ family: "meta", compat: catalogCompat, catalogReasoningEfforts: true })],
    });
    const merged = merge.mergeProviderModels(
      catalog,
      provider({ models: [model({ compat: configuredCompat })], ...overrides }),
    );
    expect([merged.models[0]?.family, merged.models[0]?.compat]).toEqual([family, compat]);
    expect(merged.models[0]?.catalogReasoningEfforts).toBe(family ? true : undefined);
    if (overrides.models) {
      expect(merged.models).toEqual(catalog.models);
    }
  });

  it.each([
    { name: "inherited API", route: { baseUrl: agentUrl }, matches: false },
    { name: "explicit API", route: { baseUrl: agentUrl, api: "openai-responses" }, matches: false },
    { name: "API swap", route: { baseUrl: configUrl, api: "openai-completions" }, matches: false },
    { name: "same route", route: { baseUrl: configUrl }, matches: true },
  ] as const)("scopes inherited thinking maps by route for $name", ({ route, matches }) => {
    const thinkingLevelMap = { xhigh: "xhigh", max: "max" };
    const catalog = provider({
      models: [model({ thinkingLevelMap, compat: { defaultThinkingLevel: "high" } })],
    });
    const resolve = (row: ReturnType<typeof model>) => {
      const merged = merge.mergeProviders({
        implicit: { custom: catalog },
        explicit: { custom: { ...route, models: [row] } },
      }).custom?.models[0];
      assert(merged, "Missing configured model");
      return merged;
    };
    const inherited = resolve(model());
    expect(inherited.thinkingLevelMap).toEqual(matches ? thinkingLevelMap : undefined);
    expect(Object.hasOwn(inherited, "thinkingLevelMap")).toBe(matches);
    const authored = { xhigh: null, high: "low" };
    expect(resolve(model({ thinkingLevelMap: authored })).thinkingLevelMap).toEqual(
      matches ? { ...authored, max: "max" } : authored,
    );
    const added = resolve(model({ metadataSource: "models-add", thinkingLevelMap: authored }));
    expect(added.thinkingLevelMap).toEqual(authored);
  });

  it("scopes unlisted audio to the serving URL while retaining unrelated facts", () => {
    const rows = merge.mergeProviderModels(
      provider({
        models: [
          model({ id: "voice", input: ["text", "image", "audio"] }),
          model({
            id: "denied",
            inference: { chat: true, audioInput: false, chatEvidence: "unlikely" },
          }),
          model({ id: "owned", baseUrl: configUrl, input: ["text", "audio"] }),
        ],
      }),
      provider({ baseUrl: agentUrl, models: [] }),
    ).models;
    expect(rows[0]?.input).toEqual(["text", "image"]);
    expect(rows[2]?.input).toEqual(["text", "audio"]);
    expect(rows[1]?.inference).toEqual({ chat: true, chatEvidence: "unlikely" });
  });

  it("keeps catalog facts across regions in one declared endpoint class", async () => {
    const { createPluginMetadataSnapshotFixture } =
      await import("../plugins/plugin-metadata.test-support.js");
    const { withPluginRuntimeGenerationScope } =
      await import("../plugins/runtime/generation-scope.js");
    const metadataSnapshot = createPluginMetadataSnapshotFixture({
      plugins: [
        {
          id: "fixture",
          providers: ["fixture"],
          providerEndpoints: [
            { endpointClass: "modelstudio-native", baseUrls: [configUrl, agentUrl] },
          ],
        },
      ],
    });
    const facts = { parameterCount: 4_000_000_000, family: "meta" };
    const catalog = provider({ models: [model(facts)] });
    const { owners } = metadataSnapshot;
    withPluginRuntimeGenerationScope(
      { metadataSnapshot: createPluginMetadataSnapshotFixture({ plugins: [] }) },
      () => {
        for (const models of [[], [model()]]) {
          const regional = provider({ baseUrl: agentUrl, models });
          expect(
            merge.mergeProviders({
              implicit: { fixture: catalog },
              explicit: { fixture: regional },
              owners,
            }).fixture?.models[0],
          ).toMatchObject(facts);
          const moved = merge.mergeProviderModels(
            provider({
              models: [
                model({
                  ...facts,
                  input: ["text", "image", "audio"],
                  inference: { chat: true, audioInput: false },
                }),
              ],
            }),
            regional,
            { providerId: "fixture", owners },
          ).models[0];
          expect(moved?.inference?.audioInput).toBeUndefined();
          expect(moved?.input).not.toContain("audio");
          expect(moved).toMatchObject(facts);
          const saved = merge.mergeWithExistingProviderSecrets({
            declarations: { fixture: provider({ models }) },
            nextProviders: { fixture: catalog },
            existingProviders: { fixture: regional },
            owners,
            secretRefManagedProviders: new Set(),
          }).fixture;
          expect(saved?.baseUrl).toBe(agentUrl);
          expect(saved?.models[0]).toMatchObject(facts);
        }
      },
    );
  });

  it.each([{ baseUrl: agentUrl }, { api: "openai-completions" }] as const)(
    "drops discovered model facts when a provider override moves an unlisted row %j",
    (route) => {
      const policy = {
        compat: { supportsTools: false },
        thinkingLevelMap: { high: "high" },
        catalogReasoningEfforts: true,
      } as const;
      const facts = { parameterCount: 4_000_000_000, family: "meta", ...policy };
      const fixed = model({ ...facts, id: "fixed", baseUrl: configUrl, api: "openai-responses" });
      const catalog = provider({ models: [model(facts), fixed] });
      const merged = merge.mergeProviderModels(catalog, provider({ ...route, models: [] }));
      expect(merged.models).toEqual([model(policy), fixed]);
      expect(merge.mergeProviderModels(merged, provider({ ...route, models: [] }))).toEqual(merged);
      expect(catalog.models[0]).toEqual(model(facts));
      const same = provider({ baseUrl: configUrl + "/", models: [] });
      expect(merge.mergeProviderModels(catalog, same).models).toEqual(catalog.models);
    },
  );

  it.each([undefined, 7_000_000_000])(
    "retains only declared totals when restoring a saved endpoint (declared %s)",
    (parameterCount) => {
      const listed = model({ parameterCount: 4_000_000_000, family: "meta" });
      const fixed = model({ ...listed, id: "fixed", baseUrl: configUrl });
      const merged = merge.mergeWithExistingProviderSecrets({
        declarations: { custom: provider({ models: [model({ parameterCount })] }) },
        nextProviders: { custom: provider({ models: [listed, fixed] }) },
        existingProviders: { custom: provider({ baseUrl: agentUrl }) },
        secretRefManagedProviders: new Set(),
      }).custom;
      expect(merged?.baseUrl).toBe(agentUrl);
      expect(merged?.models[0]?.parameterCount).toBe(parameterCount);
      expect(merged?.models[0]?.family).toBeUndefined();
      expect(merged?.models[1]).toEqual(fixed);
    },
  );

  it("scopes seeded fields even without a matching catalog row", async () => {
    const { recordModelThinkingDefaults } = await import("../config/model-provider-rows.js");
    const row = model({
      thinkingLevelMap: { off: null, high: "medium" },
      compat: { defaultThinkingLevel: "high" },
    });
    const original = provider({ models: [row] });
    recordModelThinkingDefaults({}, row, "custom", original);
    for (const implicit of [
      undefined,
      provider({ models: [] }),
      provider({ models: [model({ id: "other" })] }),
    ]) {
      const publish = (baseUrl: string) =>
        merge.mergeProviders({
          implicit: implicit && { custom: implicit },
          explicit: { custom: { ...original, baseUrl } },
        }).custom?.models[0];
      expect(publish(configUrl)).toStrictEqual(row);
      const moved = publish(agentUrl);
      expect(moved?.id).toBe(row.id);
      expect(moved).not.toHaveProperty("thinkingLevelMap");
      expect(moved).not.toHaveProperty("compat");
    }
    assert(row.thinkingLevelMap);
    row.thinkingLevelMap.high = "low";
    const other = merge.mergeProviders({ explicit: { other: original } });
    expect(other.other?.models[0]?.thinkingLevelMap).toStrictEqual({ high: "low" });
    expect(other.other?.models[0]).not.toHaveProperty("compat");
    expect(row.thinkingLevelMap).toStrictEqual({ off: null, high: "low" });
  });

  it("publishes translations of offered levels and preserves unrelated aliases", () => {
    const catalog = model({
      thinkingLevelMap: { off: null, xhigh: "xhigh" },
      compat: {
        defaultThinkingLevel: "high",
        thinkingLevels: ["low", "high", "xhigh"],
        reasoningEffortMap: { " High ": "high", high: "high", low: "low" },
      },
    });
    const authored = model({
      thinkingLevelMap: { off: "none", medium: "low", high: "low", xhigh: null, max: "high" },
    });
    const result = merge.mergeProviderModels(
      provider({ models: [catalog] }),
      provider({ models: [authored] }),
    ).models[0];
    expect(result?.thinkingLevelMap).toEqual({ off: null, high: "low", xhigh: null });
    expect(result?.compat?.reasoningEffortMap).toEqual({ low: "low" });
    expect(catalog.compat?.reasoningEffortMap).toEqual({
      " High ": "high",
      high: "high",
      low: "low",
    });
  });

  it("publishes an offered xhigh level translated to an accepted low effort", () => {
    const listed = model({
      compat: { thinkingLevels: ["high", "xhigh"], supportedReasoningEfforts: ["low", "high"] },
    });
    const authored = model({ thinkingLevelMap: { xhigh: "low" } });
    const merged = merge.mergeProviderModels(
      provider({ models: [listed] }),
      provider({ models: [authored] }),
    );
    expect(merged.models[0]?.thinkingLevelMap).toEqual({ xhigh: "low" });
    expect(merged.models[0]?.compat).toEqual(listed.compat);
  });

  it("publishes the xhigh translation when configured efforts replace a catalog ladder", () => {
    const listed = model({ compat: { thinkingLevels: ["high"] } });
    const supportedReasoningEfforts = ["low", "high", "xhigh"];
    const authored = model({
      compat: { supportedReasoningEfforts },
      thinkingLevelMap: { xhigh: "low" },
    });
    const merged = merge.mergeProviderModels(
      provider({ models: [listed] }),
      provider({ models: [authored] }),
    );
    expect(merged.models[0]?.compat?.thinkingLevels).toBeUndefined();
    expect(merged.models[0]?.compat?.supportedReasoningEfforts).toEqual(supportedReasoningEfforts);
    expect(merged.models[0]?.thinkingLevelMap).toEqual({ xhigh: "low" });
  });

  it.each([
    { id: "model", limits: { supportedReasoningEfforts: ["low", "medium", "high"] } },
    { id: "gpt-5.1", limits: {} },
  ])("keeps the inherited high alias when $id does not support max", ({ id, limits }) => {
    const listed = model({ id, compat: { ...limits, reasoningEffortMap: { high: "medium" } } });
    const authored = model({ id, thinkingLevelMap: { high: "max" } });
    const merged = merge.mergeProviderModels(
      provider({ models: [listed] }),
      provider({ models: [authored] }),
    );
    expect(merged.models[0]?.compat?.reasoningEffortMap).toEqual({ high: "medium" });
  });

  it.each([
    ["medium", "max", "medium"],
    ["medium", "low", "low"],
    ["medium", null, null],
    ["retired", "max", "max"],
  ] as const)(
    "checks inherited model mapping %s before applying %s",
    (previous, replacement, expected) => {
      const id = "gpt-5.1";
      const listed = model({
        id,
        compat: {
          thinkingLevels: ["high", "max"],
          supportedReasoningEfforts: ["low", "medium", "high"],
        },
        thinkingLevelMap: { high: previous, max: previous },
      });
      const authored = model({ id, thinkingLevelMap: { high: replacement, max: replacement } });
      const merged = merge.mergeProviderModels(
        provider({ models: [listed] }),
        provider({ models: [authored] }),
      );
      expect(merged.models[0]?.thinkingLevelMap).toEqual({ high: expected, max: expected });
      expect(listed.thinkingLevelMap).toEqual({ high: previous, max: previous });
    },
  );

  const completions = { api: "openai-completions" } as const;
  it.each<[string, ProviderOverrides, ReturnType<typeof model>["compat"], boolean]>([
    ["custom Responses", {}, {}, true],
    ["custom Completions", completions, {}, true],
    ["native Responses", { baseUrl: "https://api.openai.com/v1" }, {}, false],
    ["Azure endpoint", { baseUrl: "https://example.openai.azure.com" }, {}, false],
    ["ChatGPT", { api: "openai-chatgpt-responses" }, {}, false],
    ["listed efforts", {}, { supportedReasoningEfforts: ["none", "medium", "high"] }, false],
    ["scalar OpenRouter", completions, { thinkingFormat: "openrouter" }, true],
    [
      "binary OpenRouter",
      completions,
      { thinkingFormat: "openrouter", supportedReasoningEfforts: [] },
      false,
    ],
    ["binary Qwen", completions, { thinkingFormat: "qwen" }, false],
    ["Qwen chat template", completions, { thinkingFormat: "qwen-chat-template" }, false],
  ])("publishes the accepted GPT-5.1 translations for %s", (_name, route, compat, acceptsOff) => {
    const id = "gpt-5.1";
    const reasoningEffortMap = { off: "none", high: "medium" };
    const listed = model({ id, compat: { ...compat, reasoningEffortMap } });
    const authored = model({ id, thinkingLevelMap: { off: "disabled", high: "max" } });
    const merged = merge.mergeProviderModels(
      provider({ ...route, models: [listed] }),
      provider({ ...route, models: [authored] }),
      { providerId: "custom" },
    ).models[0];
    expect(merged?.thinkingLevelMap?.off).toBe("disabled");
    expect(merged?.compat?.reasoningEffortMap?.off).toBe(acceptsOff ? undefined : "none");
    expect(merged?.compat?.reasoningEffortMap?.high).toBe("medium");
  });

  it.each([undefined, { high: "high" }, { xhigh: null }])(
    "publishes only allowed inherited translations with a configured ladder and map %j",
    (thinkingLevelMap) => {
      const listed = model({
        thinkingLevelMap: { off: null, high: "strong", xhigh: "xhigh", max: "max" },
      });
      const declared = model({
        compat: { thinkingLevels: ["off", "high"] },
        ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
      });
      const merged = merge.mergeProviderModels(
        provider({ models: [listed] }),
        provider({ models: [declared] }),
      );
      expect(merged.models[0]?.thinkingLevelMap).toEqual({
        off: null,
        high: "strong",
        ...thinkingLevelMap,
      });
      expect(listed.thinkingLevelMap?.max).toBe("max");
    },
  );

  it("drops catalog effort provenance when config authors effort metadata", () => {
    const discovered = model({
      id: "acme/effort-model",
      catalogReasoningEfforts: true,
      thinkingLevelMap: { off: null },
      compat: { supportedReasoningEfforts: ["xhigh", "high", "medium", "low"] },
    });
    const catalog = { baseUrl: configUrl, api: "openai-responses", models: [discovered] };

    const authored = merge.mergeProviderModels(
      catalog,
      {
        baseUrl: configUrl,
        api: "openai-responses",
        models: [
          model({ id: "acme/effort-model", thinkingLevelMap: { off: "none", high: "high" } }),
        ],
      },
      { providerId: "custom" },
    );
    expect(authored.models[0]?.thinkingLevelMap).toEqual({ off: "none", high: "high" });
    expect(authored.models[0]?.catalogReasoningEfforts).toBeUndefined();

    const declaredEfforts = merge.mergeProviderModels(
      catalog,
      {
        baseUrl: configUrl,
        api: "openai-responses",
        models: [
          model({
            id: "acme/effort-model",
            compat: { supportedReasoningEfforts: ["high", "low"] },
          }),
        ],
      },
      { providerId: "custom" },
    );
    expect(declaredEfforts.models[0]?.catalogReasoningEfforts).toBeUndefined();

    const mapped = merge.mergeProviderModels(
      catalog,
      {
        baseUrl: configUrl,
        api: "openai-responses",
        models: [
          model({
            id: "acme/effort-model",
            compat: { reasoningEffortMap: { high: "medium" } },
          }),
        ],
      },
      { providerId: "custom" },
    );
    expect(mapped.models[0]?.compat?.reasoningEffortMap).toEqual({ high: "medium" });
    expect(mapped.models[0]?.catalogReasoningEfforts).toBeUndefined();

    const renamed = merge.mergeProviderModels(
      catalog,
      {
        baseUrl: configUrl,
        api: "openai-responses",
        models: [model({ id: "acme/effort-model", name: "Renamed" })],
      },
      { providerId: "custom" },
    );
    expect(renamed.models[0]?.catalogReasoningEfforts).toBe(true);
  });

  it("normalizes providers, retaining valid secrets and dropping invalid stale catalogs", () => {
    const merged = mergeSecrets(merge.mergeProviders({ explicit: { openai: provider() } }), {
      invalid: provider({ baseUrl: undefined }),
      "auth-only": provider({ models: [], apiKey: "AGENT_KEY" }),
      " OpenAI ": provider({ baseUrl: agentUrl, apiKey: "AGENT_KEY" }),
    });
    expect(Object.keys(merged).toSorted()).toEqual(["auth-only", "openai"]);
    expect(merged["auth-only"]?.apiKey).toBe("AGENT_KEY");
    expect(merged.openai).toMatchObject({ apiKey: "AGENT_KEY", baseUrl: agentUrl });
  });

  it("replaces a stale baseUrl when the model API surface changes", () => {
    const merged = mergeCustom(
      { api: undefined, models: [model({ api: "openai-responses" })] },
      {
        baseUrl: agentUrl,
        apiKey: "AGENT_KEY",
        api: undefined,
        models: [model({ api: "openai-completions" })],
      },
    );
    expect(merged).toMatchObject({ apiKey: "AGENT_KEY", baseUrl: configUrl });
  });

  it.each([
    ["plaintext to env marker", "AGENT_KEY", "GOOGLE_API_KEY", agentUrl],
    ["non-env marker to plaintext", NON_ENV_SECRETREF_MARKER, "ALLCAPS_SAMPLE", agentUrl],
    ["empty existing values", "", "CONFIG_KEY", ""],
  ])("uses current credentials for %s", (_name, oldKey, nextKey, oldUrl) => {
    const merged = mergeCustom({ apiKey: nextKey }, { apiKey: oldKey, baseUrl: oldUrl });
    expect(merged).toMatchObject({ apiKey: nextKey, baseUrl: oldUrl || configUrl });
  });

  it("clears inherited audio grants and denials when restoring a different saved baseUrl while preserving model-owned URLs and declared destination input", () => {
    const merged = merge.mergeWithExistingProviderSecrets({
      declarations: {
        chutes: provider({
          baseUrl: agentUrl,
          models: [model({ id: "declared-audio", input: ["text", "audio"] })],
        }),
      },
      nextProviders: {
        chutes: provider({
          baseUrl: configUrl,
          models: [
            model({ id: "inherited-audio", input: ["text", "image", "audio"] }),
            model({
              id: "inherited-denied",
              input: ["text", "image"],
              inference: { chat: true, audioInput: false },
            }),
            model({
              id: "declared-audio",
              input: ["text"],
              inference: { chat: true, audioInput: false },
            }),
            model({
              id: "own-url-audio",
              baseUrl: "https://dedicated.example/v1",
              input: ["text", "audio"],
              inference: { chat: true, audioInput: false },
            }),
          ],
        }),
      },
      existingProviders: {
        chutes: provider({ baseUrl: agentUrl, apiKey: "AGENT_KEY" }),
      },
      secretRefManagedProviders: new Set(),
    });
    const byId = new Map(merged.chutes?.models.map((entry) => [entry.id, entry]));
    expect(merged.chutes?.baseUrl).toBe(agentUrl);
    expect(byId.get("inherited-audio")?.input).toEqual(["text", "image"]);
    expect(byId.get("inherited-denied")?.inference?.audioInput).toBeUndefined();
    expect(byId.get("declared-audio")?.input).toEqual(["text", "audio"]);
    expect(byId.get("declared-audio")?.inference?.audioInput).toBeUndefined();
    expect(byId.get("own-url-audio")?.baseUrl).toBe("https://dedicated.example/v1");
    expect(byId.get("own-url-audio")?.input).toEqual(["text", "audio"]);
    expect(byId.get("own-url-audio")?.inference).toEqual({ chat: true, audioInput: false });
  });

  it("keeps inherited audio on the physical endpoint that advertised it when per-model baseUrl overrides it", async () => {
    const { applyModelDefaults } = await import("../config/defaults.js");
    const materialized = applyModelDefaults({
      models: {
        providers: {
          custom: {
            api: "openai-completions",
            baseUrl: "https://a.example/v1",
            models: [
              { id: "local-voice", name: "Override Endpoint", baseUrl: "https://b.example/v1" },
              { id: "same-endpoint", name: "Same Endpoint" },
              {
                id: "declared-dest",
                name: "Declared Destination",
                baseUrl: "https://b.example/v1",
                input: ["text", "image", "audio"],
              },
            ],
          },
        },
      },
    } as unknown as import("../config/types.openclaw.js").OpenClawConfig);
    const merged = merge.mergeProviderModels(
      provider({
        api: "openai-completions",
        baseUrl: "https://a.example/v1",
        models: [
          model({ id: "local-voice", input: ["text", "audio"] }),
          model({ id: "same-endpoint", input: ["text", "audio"] }),
          model({ id: "declared-dest", input: ["text"] }),
        ],
      }),
      materialized.models!.providers!.custom!,
    );
    const byId = new Map(merged.models.map((entry) => [entry.id, entry]));
    expect(byId.get("local-voice")?.input).toEqual(["text"]);
    expect(byId.get("same-endpoint")?.input).toEqual(["text", "audio"]);
    expect(byId.get("declared-dest")?.input).toEqual(["text", "image", "audio"]);
  });
});

it.each([
  {
    label: "other provider route",
    to: "https://other.example.test/v1",
    modelRoute: false,
    expected: [32_000, 48_384],
  },
  {
    label: "same provider route",
    to: "https://catalog.example.test/v1",
    modelRoute: false,
    expected: [65_536, 65_536],
  },
  {
    label: "model route wins",
    to: "https://other.example.test/v1",
    modelRoute: true,
    expected: [65_536, 65_536],
  },
])("keeps implicit-only output ownership on $label", async ({ to, modelRoute, expected }) => {
  const api = "anthropic-messages" as const;
  const baseUrl = "https://catalog.example.test/v1";
  const original: ProviderModelCatalog = {
    api,
    baseUrl,
    models: [
      {
        id: "implicit-model",
        contextWindow: 128_000,
        maxTokens: 65_536,
        reasoning: true,
        input: ["text"],
        ...(modelRoute ? { api, baseUrl } : {}),
      },
    ],
  };
  const bytes = JSON.stringify(original);
  const moved = merge.mergeProviderModels(original, { baseUrl: to, models: [] });
  const back = merge.mergeProviderModels(moved, { baseUrl, models: [] });
  for (const [catalog, url, budgets] of [
    [moved, modelRoute ? baseUrl : to, expected],
    [original, baseUrl, [65_536, 65_536]],
    [back, baseUrl, [65_536, 65_536]],
  ] as const) {
    const [selected] = parseRegistryRuntimeModels(
      { custom: captureProviderSource(catalog, "static") },
      new Map(),
    );
    assert(selected);
    expect(selected).toMatchObject({ api, baseUrl: url, maxTokens: 65_536 });
    const actual: number[] = [];
    for (const reasoning of ["off", "max"] as const) {
      expect(selected.api).toBe(api);
      const requestModel = { ...selected, api };
      const { params } = await buildAnthropicRequest(
        requestModel,
        { messages: [] },
        resolveAnthropicTransportOptions(requestModel, { reasoning }),
        "transport",
        false,
        false,
      );
      assert(params.max_tokens !== undefined);
      actual.push(params.max_tokens);
    }
    expect(actual).toEqual(budgets);
  }
  expect(JSON.stringify(original)).toBe(bytes);
});

it.each([
  ["equal saved catalog", "discovered", 128000, "https://origin.example.test/v1", [128000, 128000]],
  [
    "different saved catalog",
    "discovered",
    65536,
    "https://origin.example.test/v1",
    [32000, 48384],
  ],
  ["foreign saved catalog", "discovered", 128000, "https://other.example.test/v1", [32000, 48384]],
  ["authored saved cap", "configured", 128000, "https://other.example.test/v1", [128000, 128000]],
] as const)(
  "preserves only the selected eligible %s",
  async (_label, source, savedLimit, targetUrl, expected) => {
    const api = "anthropic-messages" as const;
    const fresh = recordModelOutputLimit(
      model({ maxTokens: 128000, contextWindow: 200000, reasoning: true }),
      {},
    );
    const next = provider({ api, baseUrl: targetUrl, models: [fresh] });
    const saved = provider({
      api,
      baseUrl: "https://origin.example.test/v1",
      models: [model({ maxTokens: savedLimit })],
    });
    const bytes = JSON.stringify(next);
    const retained = merge.preserveSavedOutputLimits({ custom: next }, { custom: saved }, source);
    expect(JSON.stringify(retained.custom)).toBe(bytes);
    expect(modelOutputLimitSource(fresh).maxTokens).toBeUndefined();
    const result = retained.custom;
    assert(result);
    const [selected] = parseRegistryRuntimeModels(
      { custom: captureProviderSource(result, "static") },
      new Map(),
    );
    assert(selected);
    assert(selected.api === api);
    expect(selected.baseUrl).toBe(targetUrl);
    expect(selected.maxTokens).toBe(128000);
    const actual: number[] = [];
    for (const reasoning of ["off", "max"] as const) {
      const requestModel = { ...selected, api };
      const { params } = await buildAnthropicRequest(
        requestModel,
        { messages: [] },
        resolveAnthropicTransportOptions(requestModel, { reasoning }),
        "transport",
        false,
        false,
      );
      assert(params.max_tokens !== undefined);
      actual.push(params.max_tokens);
    }
    expect(actual).toEqual(expected);
  },
);

it.each([65536, 128000])(
  "preserves live defaults when retaining a saved endpoint (%s)",
  async (savedLimit) => {
    const api = "anthropic-messages" as const;
    const source = provider({
      api,
      baseUrl: "https://live.example.test/v1",
      models: [model({ id: "model-template", maxTokens: 128000 })],
    });
    const live = {
      ...source,
      models: buildOpenAICompatibleLiveModels([{ id: "model-template-next" }], source),
    };
    const saved = provider({
      api,
      baseUrl: "https://retained.example.test/v1",
      models: [model({ id: "model-template-next", maxTokens: savedLimit })],
    });
    const bytes = JSON.stringify(saved);
    const next = merge.mergeWithExistingProviderSecrets({
      declarations: {},
      nextProviders: { custom: live },
      existingProviders: { custom: saved },
      secretRefManagedProviders: new Set(),
    });
    const retained = merge.preserveSavedOutputLimits(next, { custom: saved }, "discovered");
    const [selected] = parseRegistryRuntimeModels(
      { custom: captureProviderSource(retained.custom!, "static") },
      new Map(),
    );
    assert(selected);
    expect(selected).toMatchObject({
      api,
      baseUrl: "https://retained.example.test/v1",
      maxTokens: 128000,
    });
    const classified: ProviderRuntimeModel = selected;
    expect(classified.maxTokensSource).toBe(savedLimit === 128000 ? "discovered" : undefined);
    const limits: number[] = [];
    for (const reasoning of ["off", "max"] as const) {
      assert(selected.api === api);
      const request = { ...selected, api };
      const { params } = await buildAnthropicRequest(
        request,
        { messages: [] },
        resolveAnthropicTransportOptions(request, { reasoning }),
        "transport",
        false,
        false,
      );
      assert(params.max_tokens !== undefined);
      limits.push(params.max_tokens);
    }
    expect(limits).toEqual(savedLimit === 128000 ? [128000, 128000] : [32000, 48384]);
    expect(JSON.stringify(saved)).toBe(bytes);
  },
);
