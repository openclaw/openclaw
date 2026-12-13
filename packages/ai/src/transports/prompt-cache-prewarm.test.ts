import { expect, it } from "vitest";
import { makeProviderModel } from "../providers/provider-model.test-support.js";
import { resolvePromptCachePrewarmRefusal } from "./prompt-cache-prewarm.js";

const native = { baseUrl: "https://api.openai.com/v1" };
const ultrafast = { fastMode: "ultrafast" };

it.each([
  [
    "Anthropic Messages",
    makeProviderModel("anthropic-messages", "anthropic", "claude-test"),
    ultrafast,
    undefined,
  ],
  [
    "OpenAI Responses",
    makeProviderModel("openai-responses", "openai", "gpt-5.6", native),
    undefined,
    undefined,
  ],
  // Without cache markers there is nothing to renew, even where earlier writes are on record.
  [
    "disabled retention",
    makeProviderModel("anthropic-messages", "anthropic", "claude-test"),
    { cacheRetention: "none" },
    "no known warmable lifetime",
  ],
  // Bedrock Converse reports cache-write tiers, but a prewarm there would generate a reply.
  [
    "Bedrock Converse",
    makeProviderModel("bedrock-converse-stream", "amazon-bedrock", "anthropic.claude-test"),
    undefined,
    "no known warmable lifetime",
  ],
  [
    "Chat Completions",
    makeProviderModel("openai-completions", "openai", "gpt-5.6", native),
    undefined,
    "no known warmable lifetime",
  ],
  [
    "the ultrafast tier",
    makeProviderModel("openai-responses", "openai", "gpt-5.6", native),
    ultrafast,
    "prewarm unsupported on the ultrafast tier",
  ],
  // The request wrapper refuses Ultrafast on this model instead of sending Fast.
  [
    "the ultrafast tier on a model without it",
    makeProviderModel("openai-responses", "openai", "gpt-5.6", {
      ...native,
      compat: { supportedServiceTiers: ["default", "priority"] },
    }),
    ultrafast,
    "prewarm unsupported on the ultrafast tier",
  ],
  // A Responses-compatible route sends no OpenAI service tier: ultrafast is ordinary fast mode.
  [
    "ultrafast on a route without service tiers",
    makeProviderModel("openai-responses", "example-proxy", "gpt-5.6"),
    ultrafast,
    undefined,
  ],
])("prewarm refusal on %s", (_label, model, requestParams, expected) => {
  expect(resolvePromptCachePrewarmRefusal(model, requestParams)).toBe(expected);
});
