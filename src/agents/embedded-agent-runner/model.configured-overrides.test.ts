import { describe, expect, it } from "vitest";
import { resolveAnthropicTransportOptions } from "../../../packages/ai/src/transports/anthropic-transport-options.js";
import { applyModelDefaults } from "../../config/defaults.js";
import { parseConfigJson5 } from "../../config/io.read-helpers.js";
import {
  materializeConfiguredProviderModelRows,
  mergeProviderModelRows,
  recordModelThinkingDefaults,
} from "../../config/model-provider-rows.js";
import { captureRuntimeConfigWithSource } from "../../config/runtime-config-capture-state.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { validateConfigObjectRaw } from "../../config/validation-core.js";
import { buildOpenAICompatibleLiveModels } from "../../plugin-sdk/provider-catalog-live-normalize.internal.js";
import { applyProviderConnectionConfig } from "../../plugin-sdk/provider-onboard.js";
import { makeEmptyPluginMetadataOwners } from "../../plugins/plugin-metadata-empty.test-support.js";
import type { PluginMetadataSnapshotOwnerMaps } from "../../plugins/plugin-metadata-snapshot.types.js";
import { applyProviderAuthConfigPatchWithNormalization } from "../../plugins/provider-auth-choice-helpers.js";
import type { ProviderRuntimeModel } from "../../plugins/provider-runtime-model.types.js";
import { applyConfiguredProviderOverrides } from "./model.configured-overrides.js";
import { completeInlineProviderModel } from "./model.inline-provider.js";
import { createProviderRuntimeTestMock } from "./model.provider-runtime.test-support.js";

const providerMetadataOwners: PluginMetadataSnapshotOwnerMaps = {
  ...makeEmptyPluginMetadataOwners(),
  providerEndpoints: [
    { endpointClass: "anthropic-public", hosts: ["api.anthropic.com"] },
    { endpointClass: "vercel-ai-gateway", hosts: ["ai-gateway.vercel.sh"] },
  ],
};
const catalogModel: ProviderRuntimeModel = {
  id: "claude-sonnet-4-6",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1,
  maxTokens: 1,
  name: "Claude Sonnet 4.6",
  provider: "anthropic",
  api: "anthropic-messages",
  baseUrl: "https://api.anthropic.com",
};

function resolveRoute(baseUrl: string) {
  return applyConfiguredProviderOverrides({
    provider: "anthropic",
    modelId: catalogModel.id,
    discoveredModel: catalogModel,
    providerConfig: { api: "anthropic-messages", baseUrl, models: [] },
    manifestAlias: { provider: "anthropic" },
    providerMetadataOwners,
    runtimeHooks: createProviderRuntimeTestMock({ handledDynamicProviders: [] }),
  });
}

function outputModel(limit: number | undefined) {
  const row = {
    id: "custom-model",
    name: "Custom model",
    reasoning: true,
    input: catalogModel.input,
    cost: catalogModel.cost,
    contextWindow: 1_000_000,
    maxTokens: limit ?? 32_768,
  };
  if (limit === undefined) {
    Reflect.deleteProperty(row, "maxTokens");
  }
  return row;
}

it.each<
  [
    number | undefined,
    "direct" | "alias" | "projected" | "merged" | "onboard" | "auth",
    number,
    number,
    number?,
  ]
>([
  [undefined, "direct", 32_000, 32_768],
  [undefined, "alias", 32_000, 32_768],
  [undefined, "projected", 32_000, 32_768],
  [32_768, "direct", 32_768, 32_768],
  [65_536, "direct", 65_536, 65_536],
  [65_536, "merged", 65_536, 65_536],
  [undefined, "onboard", 32_000, 32_768],
  [32_768, "onboard", 32_768, 32_768],
  [undefined, "auth", 32_000, 32_768],
  [undefined, "auth", 16_384, 16_384, 32_768],
  [65_536, "auth", 65_536, 65_536],
])("preserves output budget %s through %s rows", (limit, variant, off, max, contextWindow) => {
  const row = outputModel(limit);
  row.contextWindow = contextWindow ?? row.contextWindow;
  let source: OpenClawConfig = {
    models: {
      providers: {
        custom: {
          api: "anthropic-messages",
          baseUrl: "https://provider.example.test",
          models: [row],
        },
      },
    },
  };
  if (variant === "onboard" || variant === "auth") {
    const provider = source.models!.providers!.custom!;
    const models = buildOpenAICompatibleLiveModels(
      [
        {
          id: row.id,
          object: "model",
          capabilities: { chat: true },
          reasoning: true,
          context_window: row.contextWindow,
          ...(limit === undefined ? {} : { max_tokens: limit }),
        },
      ],
      { ...provider, models: [] },
      undefined,
      undefined,
      "account",
    );
    const saved =
      variant === "onboard"
        ? applyProviderConnectionConfig(
            { models: { mode: "replace" } },
            {
              providerId: "custom",
              api: "anthropic-messages",
              baseUrl: provider.baseUrl,
              catalogModels: models,
            },
          )
        : applyProviderAuthConfigPatchWithNormalization(
            {},
            { models: { providers: { custom: { ...provider, models } } } },
          );
    const parsed = parseConfigJson5(JSON.stringify(saved));
    if (!parsed.ok) {
      throw new Error("Expected serialized provider configuration");
    }
    const validated = validateConfigObjectRaw(parsed.parsed);
    if (!validated.ok) {
      throw new Error("Expected valid saved provider configuration");
    }
    source = validated.config;
  }
  const runtime = applyModelDefaults(source);
  const provider = runtime.models?.providers?.custom;
  if (!provider) {
    throw new Error("Expected a configured provider");
  }
  let modelId = row.id;
  if (variant === "alias") {
    provider.models = materializeConfiguredProviderModelRows(
      provider,
      (id) => `normalized-${id}`,
    ).models;
    modelId = `normalized-${modelId}`;
  } else if (variant === "projected") {
    const model = provider.models[0]!;
    model.compat = { supportsTools: true };
    recordModelThinkingDefaults({}, model, "custom", provider);
    provider.baseUrl = "https://other.example.test";
    provider.models = materializeConfiguredProviderModelRows(provider, (id) => id, "custom").models;
  } else if (variant === "merged") {
    const model = provider.models[0]!;
    provider.models = [
      mergeProviderModelRows(model, { ...model, maxTokens: 32_768, maxTokensDefaulted: true }),
    ];
  }
  const cfg = captureRuntimeConfigWithSource(runtime, source);
  const resolved = applyConfiguredProviderOverrides({
    cfg,
    provider: "custom",
    modelId,
    manifestAlias: { provider: "custom" },
    providerMetadataOwners,
    runtimeHooks: createProviderRuntimeTestMock({ handledDynamicProviders: [] }),
  });
  if (!resolved) {
    throw new Error("Expected a configured model");
  }
  const model = { ...resolved, api: "anthropic-messages" as const };
  expect(resolveAnthropicTransportOptions(model, { reasoning: "off" }).maxTokens).toBe(off);
  expect(resolveAnthropicTransportOptions(model, { reasoning: "max" }).maxTokens).toBe(max);
});

it.each([undefined, 65_536])(
  "preserves inline output limits through an API override (%s)",
  (limit) => {
    const row = outputModel(limit);
    const model = completeInlineProviderModel(
      { ...row, provider: "custom", api: "openai-completions" },
      { api: "openai-completions", baseUrl: "https://provider.example.test", models: [row] },
    );
    const resolved = applyConfiguredProviderOverrides({
      provider: "custom",
      modelId: row.id,
      discoveredModel: model,
      providerConfig: {
        api: "anthropic-messages",
        baseUrl: "https://provider.example.test",
        models: [],
      },
      manifestAlias: { provider: "custom" },
      providerMetadataOwners,
      runtimeHooks: createProviderRuntimeTestMock({ handledDynamicProviders: [] }),
    });
    if (!resolved) {
      throw new Error("Expected an overridden inline model");
    }
    expect(resolved.api).toBe("anthropic-messages");
    const anthropic = { ...resolved, api: "anthropic-messages" as const };
    expect(resolveAnthropicTransportOptions(anthropic, { reasoning: "off" }).maxTokens).toBe(
      limit ?? 32_000,
    );
    expect(resolveAnthropicTransportOptions(anthropic, { reasoning: "max" }).maxTokens).toBe(
      limit ?? 48_384,
    );
  },
);

describe("configured model proxy routing", () => {
  it.each([
    ["https://api.anthropic.com", "preferred"],
    ["https://proxy.example.com", undefined],
  ])(
    "resolves catalog capabilities independently of configured output limits at %s",
    (baseUrl, expectedCodeMode) => {
      const staticCatalogModel: ProviderRuntimeModel = {
        ...catalogModel,
        contextWindow: 32_000,
        maxTokens: 2048,
        compat: { codeMode: "preferred", supportsTemperature: false },
      };
      const resolved = applyConfiguredProviderOverrides({
        provider: "anthropic",
        modelId: catalogModel.id,
        discoveredModel: {
          ...staticCatalogModel,
          maxTokens: 512,
          maxTokensSource: "configured",
          compat: { codeMode: "capable" },
        },
        providerConfig: { api: "anthropic-messages", baseUrl, models: [] },
        manifestAlias: { provider: "anthropic" },
        providerMetadataOwners,
        getStaticCatalogModel: () => staticCatalogModel,
        runtimeHooks: createProviderRuntimeTestMock({ handledDynamicProviders: [] }),
      });
      expect(resolved?.maxTokens).toBe(512);
      expect(resolved?.maxTokensSource).toBe("configured");
      expect(resolved?.compat?.codeMode).toBe(expectedCodeMode);
      expect(resolved?.compat?.supportsTemperature).toBe(expectedCodeMode ? false : undefined);
    },
  );

  it("keeps catalog models routed through Vercel AI Gateway as operator proxy routes", () => {
    expect(resolveRoute("https://ai-gateway.vercel.sh")?.baseUrl).toBe(
      "https://ai-gateway.vercel.sh",
    );
    expect(resolveRoute("https://proxy.example.com")?.baseUrl).toBe("https://proxy.example.com");
  });
});

it.each(["provider", "model"] as const)(
  "honors an explicit %s GenerateContent override over Flash's catalog route",
  (scope) => {
    const model: ProviderRuntimeModel = {
      ...catalogModel,
      provider: "google",
      id: "gemini-3.8-flash",
      name: "Gemini Flash",
      api: "google-interactions",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    };
    const resolved = applyConfiguredProviderOverrides({
      provider: "google",
      modelId: model.id,
      discoveredModel: model,
      providerConfig: {
        baseUrl: model.baseUrl,
        ...(scope === "provider" ? { api: "google-generative-ai" as const } : {}),
        models:
          scope === "model"
            ? [
                {
                  id: model.id,
                  name: model.name,
                  api: "google-generative-ai" as const,
                  reasoning: false,
                  input: ["text" as const],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 1,
                  maxTokens: 1,
                },
              ]
            : [],
      },
      manifestAlias: { provider: "google" },
      providerMetadataOwners,
      runtimeHooks: createProviderRuntimeTestMock({ handledDynamicProviders: [] }),
    });
    expect(resolved).toMatchObject({
      id: model.id,
      api: "google-generative-ai",
      baseUrl: model.baseUrl,
    });
  },
);
