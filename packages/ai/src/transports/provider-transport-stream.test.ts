import type { Api, Model } from "@openclaw/llm-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { configureAiTransportHost, getAiTransportHost } from "../host.js";
import { makeProviderModel } from "../providers/provider-model.test-support.js";
import {
  buildTransportAwareSimpleStreamFn,
  createBoundaryAwareStreamFnForModel,
  createTransportAwareStreamFnForModel,
  prepareTransportAwareSimpleModel,
  resolvePromptCachePrewarmRefusal,
  resolveTransportAwareSimpleApi,
} from "./provider-transport-stream.js";

const managedTransportModels = new WeakSet<object>();
const initialHost = getAiTransportHost();

beforeAll(() => {
  configureAiTransportHost({
    requiresManagedTransport: (model) => managedTransportModels.has(model),
    inheritManagedTransport: (source, target) => {
      if (managedTransportModels.has(source)) {
        managedTransportModels.add(target);
      }
      return target;
    },
  });
});

afterAll(() => {
  configureAiTransportHost(initialHost);
});

function buildModel<TApi extends Api>(api: TApi, id: string, provider: string) {
  const model = makeProviderModel(api, provider, id);
  managedTransportModels.add(model);
  return model;
}

describe("provider transport stream contracts", () => {
  it("covers the supported transport api alias matrix", () => {
    const cases: [Model, string][] = [
      [buildModel("openai-responses", "gpt-5.4", "openai"), "openclaw-openai-responses-transport"],
      [
        buildModel("openai-chatgpt-responses", "codex-mini-latest", "openai"),
        "openclaw-openai-chatgpt-responses-transport",
      ],
      [buildModel("openai-completions", "grok-4", "xai"), "openclaw-openai-completions-transport"],
      [
        buildModel("azure-openai-responses", "gpt-5.4", "azure-openai-responses"),
        "openclaw-azure-openai-responses-transport",
      ],
      [
        buildModel("anthropic-messages", "claude-sonnet-4.6", "anthropic"),
        "openclaw-anthropic-messages-transport",
      ],
      [
        buildModel("google-generative-ai", "gemini-3.1-pro-preview", "google"),
        "openclaw-google-generative-ai-transport",
      ],
    ];

    for (const [model, alias] of cases) {
      expect(resolveTransportAwareSimpleApi(model.api)).toBe(alias);
      if (model.api === "google-generative-ai") {
        continue;
      }
      expect(createBoundaryAwareStreamFnForModel(model)).toBeTypeOf("function");
      expect(createTransportAwareStreamFnForModel(model)).toBeTypeOf("function");
      expect(buildTransportAwareSimpleStreamFn(model)).toBeTypeOf("function");
      const { provider, id } = model;
      const preparedModel = prepareTransportAwareSimpleModel(model);
      expect(preparedModel).toMatchObject({ api: alias, provider, id });
      expect(managedTransportModels.has(preparedModel)).toBe(true);
    }
  });

  it("fails closed when a required Google transport is unavailable", () => {
    const model = buildModel("google-generative-ai", "gemini-3.1-pro-preview", "google");

    expect(() => createTransportAwareStreamFnForModel(model)).toThrow(
      'Managed transport stream is unavailable for api "google-generative-ai"',
    );
  });

  it("fails closed when unsupported apis carry transport overrides", () => {
    const model = buildModel("ollama", "qwen3:32b", "ollama");

    expect(resolveTransportAwareSimpleApi(model.api)).toBeUndefined();
    expect(createBoundaryAwareStreamFnForModel(model)).toBeUndefined();
    for (const prepare of [
      createTransportAwareStreamFnForModel,
      buildTransportAwareSimpleStreamFn,
      prepareTransportAwareSimpleModel,
    ]) {
      expect(() => prepare(model)).toThrow(
        'Model-provider request.proxy/request.tls/localService is not yet supported for api "ollama"',
      );
    }
  });
});

const nativeOpenAI = { baseUrl: "https://api.openai.com/v1" };
const ultrafastRequest = { fastMode: "ultrafast" };

it.each([
  [
    "Anthropic Messages",
    makeProviderModel("anthropic-messages", "anthropic", "claude-test"),
    ultrafastRequest,
    undefined,
  ],
  [
    "OpenAI Responses",
    makeProviderModel("openai-responses", "openai", "gpt-5.6", nativeOpenAI),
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
  // Chat Completions and Gemini have no zero-output request; their transports cap the prewarm at
  // one output token. Whether the route is worth warming is the lifetime's call.
  [
    "Chat Completions",
    makeProviderModel("openai-completions", "openrouter", "anthropic/claude-test"),
    undefined,
    undefined,
  ],
  [
    "Gemini generateContent",
    makeProviderModel("google-generative-ai", "google", "gemini-test"),
    undefined,
    undefined,
  ],
  [
    "Gemini Interactions",
    makeProviderModel("google-interactions", "google", "gemini-test"),
    undefined,
    undefined,
  ],
  // OpenAI keeps the cache, but fails a reasoning reply cut short by a one-token cap.
  [
    "native OpenAI Chat Completions",
    makeProviderModel("openai-completions", "openai", "gpt-5.6", nativeOpenAI),
    undefined,
    "prewarm unsupported on this route",
  ],
  // A caller-managed explicit cache keeps its own expiry; reading it does not extend it.
  [
    "explicit cached content",
    makeProviderModel("google-generative-ai", "google", "gemini-test"),
    { cachedContent: "cachedContents/abc" },
    "explicit cached content",
  ],
  [
    "the ultrafast tier",
    makeProviderModel("openai-responses", "openai", "gpt-5.6", nativeOpenAI),
    ultrafastRequest,
    "prewarm unsupported on the ultrafast tier",
  ],
  // The request wrapper refuses Ultrafast on this model instead of sending Fast.
  [
    "the ultrafast tier on a model without it",
    makeProviderModel("openai-responses", "openai", "gpt-5.6", {
      ...nativeOpenAI,
      compat: { supportedServiceTiers: ["default", "priority"] },
    }),
    ultrafastRequest,
    "prewarm unsupported on the ultrafast tier",
  ],
  // A Responses-compatible route sends no OpenAI service tier: ultrafast is ordinary fast mode.
  [
    "ultrafast on a route without service tiers",
    makeProviderModel("openai-responses", "example-proxy", "gpt-5.6"),
    ultrafastRequest,
    undefined,
  ],
])("prewarm refusal on %s", (_label, model, requestParams, expected) => {
  expect(resolvePromptCachePrewarmRefusal(model, requestParams)).toBe(expected);
});
