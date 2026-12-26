import path from "node:path";
import { normalizeToolParameterSchema } from "@openclaw/ai/internal/tool-schema";
import { afterAll, assert, beforeAll, describe, expect, it, vi } from "vitest";
import { buildAnthropicRequest } from "../../../packages/ai/src/transports/anthropic-messages.js";
import { resolveAnthropicTransportOptions } from "../../../packages/ai/src/transports/anthropic-transport-options.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { Model } from "../../llm/types.js";
import { normalizeGeminiToolSchemas } from "../../plugin-sdk/provider-tools.js";
import { setCurrentPluginMetadataSnapshot } from "../../plugins/current-plugin-metadata.test-support.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import { extractModelCompat } from "../../plugins/provider-model-compat.js";
import type { ProviderRuntimeModel } from "../../plugins/provider-runtime-model.types.js";
import { applyPreparedRuntimeAuthToModel } from "../provider-request-config.js";
import { makeProviderModelFixture } from "../test-helpers/provider-model-fixture.js";
import { createToolSearchTools } from "../tool-search.js";
import {
  normalizeResolvedModel,
  resolveRuntimeHooks,
  type ProviderRuntimeHooks,
} from "./model.provider-hooks.js";

vi.mock("../../plugins/provider-runtime.js", () => ({
  applyProviderResolvedTransportWithPlugin: () => undefined,
  buildProviderUnknownModelHintWithPlugin: () => undefined,
  normalizeProviderResolvedModelWithPlugin: () => undefined,
  normalizeProviderTransportWithPlugin: () => undefined,
  prepareProviderDynamicModel: async () => {},
  runProviderDynamicModel: () => undefined,
  shouldPreferProviderRuntimeResolvedModel: () => false,
}));

function resolve(
  overrides: Partial<Model & ProviderRuntimeModel> = {},
  cfg?: OpenClawConfig,
  hooks: Partial<ProviderRuntimeHooks> = {},
): Model {
  const model = makeProviderModelFixture({
    id: "small-model",
    provider: "custom-host",
    api: "ollama",
    baseUrl: "http://model-host.example:11434",
    ...overrides,
  });
  return normalizeResolvedModel({
    provider: model.provider,
    model,
    cfg,
    runtimeHooks: { ...resolveRuntimeHooks(), ...hooks },
  });
}

it.each([
  ["configured", false, false, 65_536, 65_536],
  ["configured", true, false, 65_536, 65_536],
  ["configured", false, true, 32_000, 48_384],
  ["configured", true, true, 32_000, 48_384],
  ["discovered", false, false, 65_536, 65_536],
  ["discovered", true, false, 65_536, 65_536],
  ["discovered", false, true, 32_000, 48_384],
  ["discovered", true, true, 32_000, 48_384],
] as const)(
  "honors producer output provenance for %s (in-place: %s, defaulted: %s)",
  async (maxTokensSource, inPlace, maxTokensDefaulted, off, thinking) => {
    const model = resolve(
      {
        api: "anthropic-messages",
        reasoning: true,
        contextWindow: 262_144,
        maxTokens: 200_000,
        maxTokensSource,
        maxTokensDefaulted: true,
      },
      undefined,
      {
        normalizeProviderResolvedModelWithPlugin: ({ context }) => {
          const replacement = { maxTokens: 65_536, maxTokensDefaulted };
          return inPlace
            ? Object.assign(context.model, replacement)
            : { ...context.model, ...replacement };
        },
      },
    );
    expect(model).toMatchObject({ api: "anthropic-messages", maxTokensSource, maxTokens: 65_536 });
    const anthropic = { ...model, api: "anthropic-messages" as const };
    for (const [reasoning, expected] of [
      ["off", off],
      ["max", thinking],
    ] as const) {
      const options = resolveAnthropicTransportOptions(anthropic, { reasoning });
      const { params } = await buildAnthropicRequest(
        anthropic,
        { messages: [] },
        options,
        "transport",
        false,
        false,
      );
      expect(params.max_tokens).toBe(expected);
    }
  },
);

it.each([true, false])("takes required thinking from the final transport (%s)", (required) => {
  const resolved = resolve({ reasoning: false }, undefined, {
    applyProviderResolvedTransportWithPlugin: ({ context }) => ({
      ...context.model,
      compat: { ...context.model.compat, thinkingRequired: required },
    }),
  });
  expect(resolved.reasoning).toBe(required);
});

it("marks an explicitly hosted relay on the resolved model", () => {
  const baseUrl = "http://localhost:8080/v1";
  const model = resolve(
    { provider: "llama-cpp", baseUrl },
    {
      models: { providers: { "llama-cpp": { baseUrl, remote: true, models: [] } } },
    },
  );
  expect(model.remote).toBe(true);
});

describe("resolved model Tool Search policy", () => {
  beforeAll(() => {
    vi.stubEnv("OPENCLAW_BUNDLED_PLUGINS_DIR", path.resolve("extensions"));
    setCurrentPluginMetadataSnapshot(createPluginMetadataSnapshotFixture());
  });
  afterAll(() => {
    setCurrentPluginMetadataSnapshot(undefined);
    vi.unstubAllEnvs();
  });

  it.each([
    { provider: "lmstudio", api: "openai-completions", id: "small-model", expected: "tools" },
    { provider: "custom-host", api: "ollama", id: "model:cloud", expected: false },
  ] as const)("prepares $provider/$id using its $api policy", ({ expected, ...route }) => {
    const config: OpenClawConfig = {
      agents: { defaults: { experimental: { localModelLean: false } } },
    };
    const resolved = resolve(route, config);
    expect(resolved).toHaveProperty("toolSearchMode", expected);
  });

  it("scrubs dispatch arguments on a custom Google proxy in both schema passes", () => {
    const provider = "google";
    const native = resolve({
      provider,
      api: "google-generative-ai",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    });
    const baseUrl = "https://gemini-proxy.example/v1beta";
    const proxy = resolve({ ...native, baseUrl });
    const authProxy = applyPreparedRuntimeAuthToModel(native, { baseUrl });
    const dispatch = createToolSearchTools({}).find((tool) => tool.name === "dispatch_action");
    assert(dispatch);
    for (const model of [native, proxy, authProxy]) {
      const prepared = normalizeToolParameterSchema(dispatch.parameters, {
        modelProvider: provider,
        modelCompat: extractModelCompat(model),
      });
      const [normalized] = normalizeGeminiToolSchemas({ provider, model, tools: [dispatch] });
      for (const parameters of [prepared, normalized?.parameters]) {
        expect(parameters).toHaveProperty("properties.args.type", "object");
        if (model === native) {
          expect(parameters).toHaveProperty("properties.args.additionalProperties", true);
        } else {
          expect(parameters).not.toHaveProperty("properties.args.additionalProperties");
        }
      }
    }
  });

  it("uses the final transport and clears a previous attempt's preference", () => {
    const local = resolve();
    const baseUrl = "https://hosted.example/v1";
    const hosted = normalizeResolvedModel({
      provider: local.provider,
      model: local,
      runtimeHooks: {
        ...resolveRuntimeHooks(),
        normalizeProviderTransportWithPlugin: () => ({ api: "openai-responses", baseUrl }),
      },
    });
    expect(hosted).toMatchObject({ baseUrl, toolSearchMode: undefined });
    expect(local).toHaveProperty("toolSearchMode", "tools");
  });

  it("uses in-place model normalization for transport routing", () => {
    const resolved = resolve({}, undefined, {
      normalizeProviderResolvedModelWithPlugin: ({ context }) => {
        context.model.id = "normalized-model";
        return context.model;
      },
      applyProviderResolvedTransportWithPlugin: ({ context }) => ({
        ...context.model,
        baseUrl: `https://transport.example/v1/${context.modelId}`,
      }),
    });
    expect(resolved).toMatchObject({
      id: "normalized-model",
      baseUrl: "https://transport.example/v1/normalized-model",
    });
  });

  it.each([
    ["http://managed.example:8080/v1/", "tools"],
    ["https://hosted.example/v1", undefined],
  ] as const)("limits managed inference defaults to %s", (finalBaseUrl, expected) => {
    const api = "openai-completions" as const;
    const providerConfig = {
      baseUrl: "http://managed.example:8080/v1",
      api,
      models: [],
      localService: { command: "/fixture/server" },
    };
    const cfg: OpenClawConfig = { models: { providers: { " CUSTOM-HOST ": providerConfig } } };
    const resolved = resolve({ api, baseUrl: finalBaseUrl }, cfg);
    expect(resolved).toHaveProperty("toolSearchMode", expected);
  });
});
