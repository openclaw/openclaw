import { expect, it } from "vitest";
import { buildLlamaServerProviderConfig, mapLlamaServerModel } from "./models.js";

const row = (id: string) => ({ id, object: "model" });
const mapProps = (props: Parameters<typeof mapLlamaServerModel>[1]) =>
  mapLlamaServerModel(row("model"), props);

it("maps runtime context and chat-template capabilities", () => {
  const caps = { supports_tools: true, supports_tool_calls: true, supports_typed_content: true };
  expect(
    mapLlamaServerModel(
      { ...row("ggml-org/model:Q4_K_M"), status: { value: "loaded" } },
      {
        default_generation_settings: { n_ctx: 65536, params: { max_tokens: 4096 } },
        chat_template_caps: caps,
      },
    ),
  ).toMatchObject({
    status: "loaded",
    config: {
      id: "ggml-org/model:Q4_K_M",
      contextWindow: 65536,
      contextTokens: 65536,
      maxTokens: 4096,
      compat: {
        supportsTools: true,
        supportsUsageInStreaming: true,
        supportsJsonSchemaResponseFormat: true,
        requiresStringContent: false,
        maxTokensField: "max_tokens",
      },
    },
  });
});

it.each([
  [65_536, 32_768],
  [32_768, 16_384],
  [8_192, 8_192],
])("sizes the unadvertised output default to n_ctx %i", (nCtx, maxTokens) => {
  expect(mapProps({ default_generation_settings: { n_ctx: nCtx } })?.config.maxTokens).toBe(
    maxTokens,
  );
});

it("preserves image input advertised by router rows or runtime properties", () => {
  expect(
    mapLlamaServerModel({
      ...row("router-vision"),
      architecture: { input_modalities: ["text", "image"] },
    })?.config.input,
  ).toEqual(["text", "image"]);
  expect(mapProps({ modalities: { vision: true } })?.config.input).toEqual(["text", "image"]);
});

it("uses the tool-call capability for fallback tool descriptions", () => {
  const props = { chat_template_caps: { supports_tools: false, supports_tool_calls: true } };
  expect(mapProps(props)?.config.compat?.supportsTools).toBe(true);
});

it("rejects malformed and non-model rows", () => {
  expect(mapLlamaServerModel({ id: " " })).toBeNull();
  expect(mapLlamaServerModel({ id: "model", object: "collection" })).toBeNull();
});

it.each([
  ["https://models.example/proxy/v1/", true],
  ["https://MODELS.example:443/proxy/v1", true],
  ["https://models.example/proxy", false],
  ["https://models.example/proxy/v1?pool=other", false],
  ["https://models.example/proxy/V1", false],
])("keeps discovered facts on the model transport at %s", (baseUrl, matches) => {
  const discovered = mapLlamaServerModel(row("local"), {
    chat_template_caps: { supports_tool_calls: true },
  });
  if (!discovered) {
    throw new Error("expected a discovered model");
  }
  const { compat: _compat, ...configured } = discovered.config;
  const { models } = buildLlamaServerProviderConfig({
    configured: {
      baseUrl: "https://models.example/proxy",
      models: [{ ...configured, baseUrl }],
    },
    discoveredModels: [discovered],
  });
  expect(models).toHaveLength(1);
  expect(models[0]?.baseUrl).toBe(baseUrl);
  expect(models[0]?.compat?.supportsTools).toBe(matches ? true : undefined);
});

it("keeps explicit model rows ahead of discovered rows", () => {
  const explicit = {
    id: "model",
    name: "Configured model",
    compat: { toolSchemaProfile: "gemini" },
    reasoning: true,
    input: ["text"] as Array<"text" | "image">,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32768,
    maxTokens: 2048,
  };
  const discovered = mapLlamaServerModel(row("model"));
  const second = mapLlamaServerModel(row("other"));
  if (!discovered || !second) {
    throw new Error("expected model fixtures to map");
  }

  const provider = buildLlamaServerProviderConfig({
    configured: { baseUrl: "http://localhost:8080/v1", models: [explicit] },
    discoveredModels: [discovered, second],
  });

  expect(provider.models).toHaveLength(2);
  expect(provider.models[0]).toMatchObject(explicit);
  expect(provider.models[1]).toMatchObject({
    id: "other",
    compat: { toolSchemaProfile: "llamacpp" },
  });
  const differentRoute = buildLlamaServerProviderConfig({
    configured: {
      baseUrl: provider.baseUrl,
      models: [{ ...explicit, baseUrl: "http://localhost:9001/v1", compat: undefined }],
    },
    discoveredModels: [discovered],
  });
  expect(differentRoute.models[0]?.compat?.toolSchemaProfile).toBeUndefined();
});
