import { afterEach, assert, beforeAll, expect, it, vi } from "vitest";
import { buildSourceModelFields, mergeProviders } from "../../src/agents/models-config.merge.js";
import { buildPluginCatalogConfig } from "../../src/agents/models-config.providers.catalog-context.js";
import { materializeConfiguredProviderCatalogModels } from "../../src/agents/models-config.providers.catalog.js";
import { validateConfigObjectRaw } from "../../src/config/validation-core.js";
import { withFetchPreconnect } from "../../src/test-utils/fetch-mock.js";
import { registerSingleProviderPlugin } from "../../src/test-utils/plugin-registration.js";
import { loadBundledProviderPlugin } from "../helpers/media-generation/bundled-provider-builders.js";

const baseUrl = "http://127.0.0.1:8000/v1";
const modelId = "vision";
const completions = "openai-completions";
const responses = "openai-responses";
const listed = { input: ["text", "image"], reasoning: true, maxTokens: 2048 };
const omitted = { input: undefined, reasoning: undefined, maxTokens: undefined };

let omlx: Awaited<ReturnType<typeof registerSingleProviderPlugin>>;
beforeAll(async () => {
  omlx = await registerSingleProviderPlugin(await loadBundledProviderPlugin("omlx"));
  expect(omlx.id).toBe("omlx");
});

afterEach(() => vi.unstubAllGlobals());

it.each([
  {
    label: "inherited Completions",
    providerApi: completions,
    modelApi: undefined,
    expectedApi: completions,
    facts: listed,
  },
  {
    label: "inherited Responses",
    providerApi: responses,
    modelApi: undefined,
    expectedApi: responses,
    facts: omitted,
  },
  {
    label: "redundant Responses",
    providerApi: responses,
    modelApi: responses,
    expectedApi: responses,
    facts: omitted,
  },
  {
    label: "Completions override",
    providerApi: responses,
    modelApi: completions,
    expectedApi: completions,
    facts: listed,
  },
  {
    label: "Responses override",
    providerApi: completions,
    modelApi: responses,
    expectedApi: responses,
    facts: omitted,
  },
])(
  "uses oMLX listing facts only on the matching transport: $label",
  async ({ providerApi, modelApi, expectedApi, facts }) => {
    const requests: string[] = [];
    vi.stubGlobal(
      "fetch",
      withFetchPreconnect(
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = input instanceof Request ? input.url : String(input);
          const method = init?.method ?? (input instanceof Request ? input.method : "GET");
          requests.push(`${method} ${url}`);
          if (url !== `${baseUrl}/models` || method !== "GET") {
            throw new Error(`Unexpected listing request: ${method} ${url}`);
          }
          return Response.json({
            data: [
              {
                id: modelId,
                model_type: "vlm",
                input_modalities: ["text", "image"],
                reasoning: true,
                max_model_len: 32768,
                max_output_tokens: 2048,
              },
            ],
          });
        }),
      ),
    );
    const authored = {
      id: modelId,
      name: modelId,
      ...(modelApi === undefined ? {} : { api: modelApi }),
    };
    const parsed = validateConfigObjectRaw({
      models: {
        mode: "merge",
        providers: { omlx: { api: providerApi, baseUrl, models: [authored] } },
      },
    });
    assert(parsed.ok, "expected a valid sparse oMLX model definition");
    const source = parsed.config.models?.providers;
    assert(source?.omlx);
    expect(source.omlx.models).toEqual([authored]);
    const explicit = materializeConfiguredProviderCatalogModels(source, {
      useListing: true,
      manifestPlugins: [],
    });
    const config = buildPluginCatalogConfig(
      { config: parsed.config, explicitProviders: explicit, discoveryAuthConfig: parsed.config },
      omlx,
    );
    assert(omlx.catalog);
    const result = await omlx.catalog.run({
      config,
      providerIds: ["omlx"],
      env: {},
      resolveProviderApiKey: () => ({ apiKey: undefined }),
      resolveProviderAuth: () => ({ apiKey: undefined, mode: "none", source: "none" }),
    });
    expect(requests).toEqual([`GET ${baseUrl}/models`]);
    assert(result && "provider" in result);
    expect(result.outcomes).toMatchObject([
      { provider: "omlx", status: "ready", modelIdCatalog: { baseUrl, modelIds: [modelId] } },
    ]);
    expect(result.provider.models.map(({ id }) => id)).toEqual([modelId]);
    const provider = mergeProviders({
      implicit: { omlx: result.provider },
      explicit,
      sourceModelFields: buildSourceModelFields(source),
    }).omlx;
    assert(provider);
    const model = provider.models.find(({ id }) => id === modelId);
    assert(model);
    expect({ api: model.api ?? provider.api, baseUrl: model.baseUrl ?? provider.baseUrl }).toEqual({
      api: expectedApi,
      baseUrl,
    });
    expect({
      input: model.input,
      reasoning: model.reasoning,
      maxTokens: model.maxTokens,
    }).toStrictEqual(facts);
  },
);
