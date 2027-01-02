import { expect, it, vi } from "vitest";
import { augmentModelCatalogWithProviderPlugins } from "./provider-catalog-augment.js";
import { copyProviderCatalogOutcomes } from "./provider-catalog-result.js";
import type { ProviderPlugin } from "./types.js";

const fixture = vi.hoisted(() => ({ providers: [] as ProviderPlugin[] }));
// mock-isolation: select the fixture providers without loading the plugin registry.
vi.mock("./providers.js", () => ({
  resolveCatalogHookProviderPluginIds: () => fixture.providers.map((provider) => provider.id),
}));
// mock-isolation: return the fixture providers without loading plugin runtimes.
vi.mock("./provider-hook-runtime.js", () => ({
  resolveProviderPluginsForHooks: () => fixture.providers,
}));

const row = { provider: "healthy", id: "healthy-model", name: "Healthy Model" };

it("publishes discovery-only membership only with an expiry and preserves ordinary provider listings", () => {
  const ready = { provider: "healthy", status: "ready" as const };
  const listing = { ...ready, listedModelIds: [row.id] };
  const gated = { ...listing, listingScope: "discovery-only" as const };
  const listingValidUntil = Date.now() + 60_000;
  expect(
    copyProviderCatalogOutcomes({ outcomes: [listing, gated, { ...gated, listingValidUntil }] }),
  ).toEqual([listing, ready, { ...listing, listingValidUntil }]);
});

it("keeps other catalog augment rows when one provider's hook throws", async () => {
  fixture.providers = [
    {
      id: "broken",
      label: "broken",
      auth: [],
      augmentModelCatalog: () => {
        throw new Error("augment hook bug");
      },
    },
    { id: "healthy", label: "healthy", auth: [], augmentModelCatalog: () => [row] },
  ];

  await expect(
    augmentModelCatalogWithProviderPlugins({
      config: {},
      env: {},
      workspaceDir: "/tmp/workspace",
      context: { config: {}, env: {}, entries: [] },
    }),
  ).resolves.toEqual([row]);
});

it("passes the copied listing only to its provider during augmentation", async () => {
  const modelIdCatalog = {
    baseUrl: "https://example.com/v1",
    modelIds: ["one", "two"],
    chatExclusions: { requestScope: "scope", modelIds: ["one", "one"] },
  };
  const providerOutcomes = copyProviderCatalogOutcomes({
    outcomes: [{ provider: "sample", status: "ready", profileId: "profile", modelIdCatalog }],
  });
  modelIdCatalog.chatExclusions.modelIds.push("two");
  const observed = new Map<string, unknown>();
  fixture.providers = ["sample", "other"].map((id) => ({
    id,
    label: id,
    auth: [],
    augmentModelCatalog: (ctx) => {
      observed.set(id, ctx.modelIdCatalog);
      return [];
    },
  }));
  await augmentModelCatalogWithProviderPlugins({
    providerOutcomes,
    config: {},
    env: {},
    context: {
      env: {},
      entries: [],
      resolveProviderApiKey: () => ({ apiKey: undefined, profileId: "profile" }),
    },
  });
  expect(observed.get("sample")).toEqual({
    ...modelIdCatalog,
    chatExclusions: { requestScope: "scope", modelIds: ["one"] },
  });
  expect(observed.has("other")).toBe(true);
  expect(observed.get("other")).toBeUndefined();
  await augmentModelCatalogWithProviderPlugins({
    providerOutcomes,
    config: {},
    env: {},
    context: {
      env: {},
      entries: [],
      resolveProviderApiKey: () => ({ apiKey: undefined, profileId: "other" }),
    },
  });
  expect(observed.get("sample")).toBeUndefined();
});
