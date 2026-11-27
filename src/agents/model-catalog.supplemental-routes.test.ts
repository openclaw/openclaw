import { expect, it, vi } from "vitest";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import * as providerRuntime from "../plugins/provider-runtime.runtime.js";
import { buildPreparedModelCatalogSnapshot } from "./model-catalog.js";
import type { ModelCatalogEntry } from "./model-catalog.types.js";

it.each(["openai-completions", "openai-responses"] as const)(
  "enriches only the exact supplemental route (%s sibling)",
  async (api) => {
    const first: ModelCatalogEntry = {
      provider: "router",
      id: "model",
      name: "First route",
      api: "openai-responses",
      baseUrl: "https://first.example/v1",
    };
    const sibling: ModelCatalogEntry = {
      ...first,
      name: "Sibling route",
      api,
      baseUrl: "https://second.example/v1",
      contextWindow: 32_000,
    };
    const supplement = { ...first, baseUrl: "https://first.example/v1/", contextWindow: 64_000 };
    using hook = vi
      .spyOn(providerRuntime, "augmentModelCatalogWithProviderPlugins")
      .mockResolvedValue([supplement]);
    const result = await buildPreparedModelCatalogSnapshot({
      config: { plugins: { enabled: false } },
      agentDir: "unused:catalog",
      authCredentials: {},
      metadataSnapshot: createPluginMetadataSnapshotFixture(),
      models: [first, sibling],
    });
    expect(hook).toHaveBeenCalledOnce();
    for (const catalog of [result.entries, result.routeVariants]) {
      expect(catalog).toHaveLength(2);
      expect(catalog.find((row) => row.name === first.name)).toMatchObject(supplement);
      expect(catalog.find((row) => row.name === sibling.name)).toMatchObject(sibling);
    }
  },
);
