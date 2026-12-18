import { getEmbeddingProvider } from "openclaw/plugin-sdk/embedding-providers";
import {
  createEmptyPluginRegistry,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { afterEach, assert, expect, it } from "vitest";
import { geminiMemoryEmbeddingProviderAdapter } from "./memory-embedding-adapter.js";

afterEach(() => setActivePluginRegistry(createEmptyPluginRegistry()));

it("resolves google without changing the Gemini index identity", async () => {
  expect(geminiMemoryEmbeddingProviderAdapter.aliases).toContain("google");
  const registry = createEmptyPluginRegistry();
  registry.embeddingProviders.push({
    pluginId: "google",
    provider: geminiMemoryEmbeddingProviderAdapter,
    source: "test",
  });
  setActivePluginRegistry(registry);
  const config = {};
  const alias = getEmbeddingProvider("google", config);
  const canonical = getEmbeddingProvider("gemini", config);
  assert(alias, "google must resolve to the Gemini embedding adapter");
  assert(canonical);
  expect(alias).toBe(canonical);
  const options = {
    config,
    model: "gemini-embedding-001",
    remote: { apiKey: "synthetic-google-alias-key" },
  };
  const google = await alias.create({ ...options, provider: "google" });
  const gemini = await canonical.create({ ...options, provider: "gemini" });
  expect(google.provider?.id).toBe("gemini");
  expect(google.runtime?.id).toBe("gemini");
  expect(google.runtime?.cacheKeyData).toEqual(gemini.runtime?.cacheKeyData);

  const model = "models/google/gemini-embedding-2";
  const baseUrl = "https://embedding.example/v1beta";
  const create = (dimensions: number) =>
    alias.create({
      ...options,
      provider: "google",
      model,
      dimensions,
      remote: { ...options.remote, baseUrl },
    });
  const narrow = await create(768);
  expect(narrow.provider?.model).toBe("gemini-embedding-2");
  expect(alias.resolveIndexModel?.(model, "google")).toBe(narrow.provider?.model);
  expect(narrow.runtime?.cacheKeyData).toMatchObject({
    baseUrl,
    outputDimensionality: 768,
  });
  expect((await create(3072)).runtime?.cacheKeyData).not.toEqual(narrow.runtime?.cacheKeyData);
});
