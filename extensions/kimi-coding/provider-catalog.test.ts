import { clampThinkingLevel, type Model } from "openclaw/plugin-sdk/llm";
import { parseModelRef } from "openclaw/plugin-sdk/provider-model-shared";
import { expect, it } from "vitest";
import manifest from "./openclaw.plugin.json" with { type: "json" };
import { buildKimiCodingProvider, normalizeKimiCodingModelId } from "./provider-catalog.js";
import { isKimiEffortModelId } from "./provider-policy-api.js";

const catalog = manifest.modelCatalog.providers.kimi;

it.each(catalog.models.filter((model) => ["k3", "k3-256k"].includes(model.id)))(
  "keeps documented off thinking selectable for $id",
  (row) => {
    const model: Model<"anthropic-messages"> = {
      ...row,
      api: "anthropic-messages",
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      compat: undefined,
      provider: "kimi",
      baseUrl: catalog.baseUrl,
      input: ["text", "image"],
    };
    expect(clampThinkingLevel(model, "off")).toBe("off");
  },
);

it("builds the bundled Kimi coding defaults", () => {
  const provider = buildKimiCodingProvider();

  expect(provider).toMatchObject({
    api: "anthropic-messages",
    baseUrl: "https://api.kimi.com/coding/",
  });
  expect(provider.headers).toEqual({ "User-Agent": "claude-code/0.1.0" });
  for (const model of provider.models.slice(0, 2)) {
    expect(model).toMatchObject({
      thinkingLevelMap: {
        minimal: "low",
        low: "low",
        medium: "high",
        high: "high",
        xhigh: "max",
        max: "max",
      },
      cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 0 },
      compat: { codeMode: "preferred", defaultThinkingLevel: "high" },
    });
  }
  expect(provider.models.map((m) => [m.id, m.name, m.contextWindow, m.maxTokens])).toEqual([
    ["k3", "Kimi K3", 1_048_576, 131_072],
    ["k3-256k", "Kimi K3 (256k)", 262_144, 131_072],
    ["k3.1-pro", "Kimi K3.1 Pro", 1_048_576, 131_072],
    ["k3.1-pro-highspeed", "Kimi K3.1 Pro Highspeed", 1_048_576, 131_072],
    ["k3.2-flash", "Kimi K3.2 Flash", 1_048_576, 131_072],
    ["kimi-for-coding", "Kimi K2.8 Preview", 1_048_576, 32_768],
    ["kimi-for-coding-highspeed", "Kimi K2.7 Code HighSpeed", 262_144, 32_768],
  ]);
  expect(provider.models.every((m) => m.reasoning)).toBe(true);
  expect(provider.models.slice(2).map((model) => model.compat?.codeMode)).toEqual([
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
  ]);
});

it("uses the captured K3 default only for its exact row without mutating the manifest", () => {
  const defaults = {
    models: [
      { id: "k3[1m]", compat: { defaultThinkingLevel: "max" } },
      { id: "k3", compat: { defaultThinkingLevel: "low" } },
      { id: "k3-preview", compat: { defaultThinkingLevel: "off" } },
    ],
  } as const;
  const originalDefaults = structuredClone(defaults);
  const originalManifest = structuredClone(manifest);
  const provider = buildKimiCodingProvider(defaults);
  const standalone = buildKimiCodingProvider();
  const [k3, ...siblings] = provider.models;
  expect(k3).toMatchObject({
    id: "k3",
    compat: { codeMode: "preferred", defaultThinkingLevel: "low" },
  });
  expect(siblings).toStrictEqual(standalone.models.slice(1));
  expect(k3).toStrictEqual({
    ...standalone.models[0],
    compat: { ...standalone.models[0]?.compat, defaultThinkingLevel: "low" },
  });
  expect(standalone.models[0]?.compat?.defaultThinkingLevel).toBe("high");
  expect(Object.getOwnPropertySymbols(standalone.models[0]?.compat ?? {})).toEqual([]);
  expect(catalog.models[0]?.compat?.defaultThinkingLevel).toBe("high");
  expect(Object.getOwnPropertySymbols(catalog.models[0]?.compat ?? {})).toEqual([]);
  expect(defaults).toStrictEqual(originalDefaults);
  expect(manifest).toStrictEqual(originalManifest);
});

it("keeps the effort policy for IDs without a Kimi Code row", () => {
  expect(
    ["kimi-k3", "k3[1m]", "kimi-code", "k2p5"].filter((id) => !isKimiEffortModelId(id)),
  ).toEqual([]);
});

it.each([
  ["kimi-code", "kimi-for-coding"],
  ["k2p5", "kimi-for-coding"],
  ["kimi-for-coding", "kimi-for-coding"],
  ["k3[1m]", "k3"],
])("normalizes %s to %s through the helper and static manifest", (input, model) => {
  const options = { manifestPlugins: [manifest], allowPluginNormalization: false };
  expect(normalizeKimiCodingModelId(input)).toBe(model);
  expect(parseModelRef(`kimi/${input}`, "kimi", options)).toEqual({ provider: "kimi", model });
});
