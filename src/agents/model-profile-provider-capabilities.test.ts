import path from "node:path";
import { assert, beforeAll, expect, it } from "vitest";
import { loadBundledProviderPlugin } from "../../test/helpers/media-generation/bundled-provider-builders.js";
import { resolveThinkingSelectionForModel } from "../auto-reply/thinking.js";
import type { ThinkingCatalogEntry } from "../auto-reply/thinking.shared.js";
import { loadPluginManifest } from "../plugins/manifest.js";
import type { ProviderPlugin } from "../plugins/types.js";
import {
  registerProviderPlugins,
  requireRegisteredProvider,
} from "../test-utils/plugin-registration.js";
import { prepareCandidateModelProfile } from "./model-profile-selection.js";

let providers: ProviderPlugin[];
beforeAll(async () => {
  providers = await registerProviderPlugins(
    await loadBundledProviderPlugin("google"),
    await loadBundledProviderPlugin("openai"),
  );
});

function selector(provider: "google" | "openai", model: string) {
  const loaded = loadPluginManifest(path.resolve("extensions", provider));
  assert(loaded.ok);
  const catalog = loaded.manifest.modelCatalog?.providers?.[provider];
  const entry = catalog?.models.find(({ id }) => id === model);
  assert(catalog && entry, `Missing ${provider}/${model}`);
  const row: ThinkingCatalogEntry = {
    provider,
    id: model,
    api: entry.api ?? catalog.api,
    baseUrl: catalog.baseUrl,
    reasoning: entry.reasoning,
    compat: entry.compat,
    thinkingLevelMap: entry.thinkingLevelMap,
  };
  const preparedModelProfile = prepareCandidateModelProfile({
    provider,
    modelId: model,
    wireModelId: model,
    runtime: "openclaw",
    selectedModel: row,
    policy: requireRegisteredProvider(providers, provider),
  });
  const providerPolicySource = { providers: providers.map((plugin) => ({ provider: plugin })) };
  return (level?: "adaptive" | "high", compat?: ThinkingCatalogEntry["compat"]) =>
    resolveThinkingSelectionForModel({
      provider,
      model,
      agentRuntime: "openclaw",
      level,
      preparedModelProfile,
      providerPolicySource,
      catalog: [{ ...row, compat: { ...row.compat, ...compat } }],
    });
}

it.each([
  ["gemini-2.5-pro", true, "medium"],
  ["gemini-2.5-flash", true, "medium"],
  ["gemini-2.5-flash-lite", true, "medium"],
  ["gemini-3.5-flash", false, "medium"],
  ["gemini-3.6-flash", false, "medium"],
  ["gemini-3.7-flash", false, "medium"],
  ["gemini-3.8-flash", false, "medium"],
  ["gemini-4-argon", false, "medium"],
  ["gemini-4-hydrogen", false, "high"],
  ["gemini-helium", false, "high"],
] as const)("keeps %s adaptive support at %s with default %s", (id, supported, fallback) => {
  const select = selector("google", id);
  expect(select()).toMatchObject({ level: fallback });
  expect(select("adaptive")).toMatchObject({
    requestedLevel: "adaptive",
    supported,
    level: supported ? "adaptive" : fallback,
  });
});

it.each([
  "gpt-6-astra",
  "gpt-6.1-sol",
  "gpt-6-sol",
  "gpt-6-luna",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
])("uses each account's embedded %s capabilities after profile selection", (id) => {
  const select = selector("openai", id);
  const initial = select();
  expect(initial.level).toBe("medium");
  for (const [compat, automatic, high] of [
    [{ supportedReasoningEfforts: ["low"] }, "low", "low"],
    [{ supportsReasoningEffort: false, supportedReasoningEfforts: [] }, "off", "off"],
    [{ supportedReasoningEfforts: ["high"] }, "high", "high"],
    [{ supportedReasoningEfforts: ["low", "high"] }, "low", "high"],
    [{ supportedReasoningEfforts: undefined }, "medium", "high"],
  ] as const) {
    expect(select(undefined, compat).level).toBe(automatic);
    expect(select("high", compat)).toMatchObject({
      requestedLevel: "high",
      supported: high === "high",
      level: high,
    });
  }
  expect(select()).toEqual(initial);
});
