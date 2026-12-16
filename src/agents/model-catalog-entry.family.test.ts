import { expect, it } from "vitest";
import type { ModelProviderConfig } from "../config/types.models.js";
import { configuredModelCatalogEntry } from "./model-catalog-entry.js";
import { model } from "./model-catalog-fixtures.test-support.js";

// A self-hosted proxy speaking the Anthropic API, configured like any custom provider.
const proxy: ModelProviderConfig = {
  baseUrl: "https://proxy.example.test",
  api: "anthropic-messages",
  models: [],
};
const familyOf = (id: string, extra = {}) =>
  configuredModelCatalogEntry({
    provider: "cliproxy",
    id,
    model: model(id, id, extra),
    providerConfig: proxy,
  }).family;

it("publishes the maker of a custom provider's model from its well-known id", () => {
  expect(familyOf("claude-opus-5-5")).toBe("anthropic");
  expect(familyOf("Claude-Sonnet-5")).toBe("anthropic");
  expect(familyOf("gpt-6.3-astra")).toBe("openai");
  expect(familyOf("o4-mini")).toBe("openai");
  expect(familyOf("gemini-3-7-flash")).toBe("google");
  expect(familyOf("grok-5")).toBe("xai");
  expect(familyOf("muse-spark")).toBe("meta");
});

it("leaves an unknown id without a family, whatever API its provider speaks", () => {
  expect(familyOf("kimi-k3")).toBeUndefined();
  expect(familyOf("glm-5-4")).toBeUndefined();
  expect(familyOf("ollama")).toBeUndefined();
  expect(familyOf("my-claude-finetune")).toBeUndefined();
});

it("never overrides a family the configuration already declares", () => {
  expect(familyOf("claude-compatible", { family: "zai" })).toBe("zai");
});
