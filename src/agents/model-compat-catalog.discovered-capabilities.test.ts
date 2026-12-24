import { describe, expect, it } from "vitest";
import "../plugins/current-plugin-metadata-snapshot.js";
import type { ModelDefinitionConfig } from "../config/types.models.js";
import type { ModelCompatConfig } from "../config/zod-schema.model-compat.js";
import { makeEmptyPluginMetadataOwners } from "../plugins/plugin-metadata-empty.test-support.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import type { ProviderRuntimeModel } from "../plugins/provider-runtime-model.types.js";
import { withPluginRuntimeGenerationScope } from "../plugins/runtime/generation-scope.js";
import { applyConfiguredProviderOverrides } from "./embedded-agent-runner/model.configured-overrides.js";
import { createProviderRuntimeTestMock } from "./embedded-agent-runner/model.provider-runtime.test-support.js";
import { resolveExplicitModelWithRegistry } from "./embedded-agent-runner/model.registry-resolution.js";
import { mergeProviderModels } from "./models-config.merge.js";

type Route = { provider: string; api: "openai-completions"; baseUrl: string };
const proxy: Route = {
  provider: "litellm",
  api: "openai-completions",
  baseUrl: "https://proxy.example.com",
};
const chutes: Route = {
  provider: "chutes",
  api: "openai-completions",
  baseUrl: "https://llm.chutes.ai/v1",
};
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const listed = {
  id: "gpt-proxy",
  name: "gpt-proxy",
  reasoning: true,
  input: ["text"],
  cost,
  contextWindow: 128_000,
  maxTokens: 16_384,
} satisfies ModelDefinitionConfig;
const runtimeHooks = createProviderRuntimeTestMock({ handledDynamicProviders: [] });

function authored(compat: ModelCompatConfig): ModelDefinitionConfig {
  return { ...listed, compat };
}

function liveRow(route: Route, compat?: ModelCompatConfig): ProviderRuntimeModel {
  return { ...listed, ...route, ...(compat ? { compat } : {}) };
}

type Resolve = (configured: ModelDefinitionConfig, live: ProviderRuntimeModel) => unknown;

const entryPoints: Record<string, Resolve> = {
  "generated provider merge": (configured, live) => {
    const { provider, api, baseUrl, ...row } = live;
    return mergeProviderModels(
      { api, baseUrl, models: [row] },
      { api, baseUrl, apiKey: "key", models: [configured] },
      { providerId: provider },
    ).models[0]?.compat?.supportsUsageInStreaming;
  },
  "inline registry resolution": (configured, live) => {
    const { provider, api, baseUrl } = live;
    const resolved = resolveExplicitModelWithRegistry({
      provider,
      modelId: listed.id,
      cfg: { models: { providers: { [provider]: { api, baseUrl, models: [configured] } } } },
      modelRegistry: {
        find: () => live,
        getProviderMetadataOwners: makeEmptyPluginMetadataOwners,
      } as unknown as Parameters<typeof resolveExplicitModelWithRegistry>[0]["modelRegistry"],
      manifestAlias: { provider },
      runtimeHooks,
    });
    return resolved?.kind === "resolved"
      ? resolved.model.compat?.supportsUsageInStreaming
      : resolved?.kind;
  },
  "discovered row override": (configured, live) =>
    applyConfiguredProviderOverrides({
      provider: live.provider,
      modelId: listed.id,
      discoveredModel: live,
      providerConfig: { api: live.api, baseUrl: live.baseUrl, models: [configured] },
      manifestAlias: { provider: live.provider },
      providerMetadataOwners: makeEmptyPluginMetadataOwners(),
      runtimeHooks,
    })?.compat?.supportsUsageInStreaming,
};

function withMetadata(run: () => unknown) {
  const metadataSnapshot = createPluginMetadataSnapshotFixture();
  return withPluginRuntimeGenerationScope({ metadataSnapshot }, run);
}

describe.each(Object.entries(entryPoints))("operator transport capabilities: %s", (_, resolve) => {
  const optIn = authored({ supportsUsageInStreaming: true });

  it("keeps the configured streaming-usage opt-in over a live inventory row", () => {
    expect(withMetadata(() => resolve(optIn, liveRow(proxy)))).toBe(true);
  });

  it("keeps a capability the live row declares", () => {
    const live = liveRow(proxy, { supportsUsageInStreaming: false });

    expect(withMetadata(() => resolve(optIn, live))).not.toBe(true);
  });

  it("leaves catalog compat in charge on a provider-declared endpoint", () => {
    expect(withMetadata(() => resolve(optIn, liveRow(chutes)))).not.toBe(true);
  });
});
