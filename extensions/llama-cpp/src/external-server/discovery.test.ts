import type { IncomingMessage, ServerResponse } from "node:http";
import type { ProviderCatalogContext } from "openclaw/plugin-sdk/plugin-entry";
import { applyProviderAuthConfigPatch } from "openclaw/plugin-sdk/provider-auth";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { expect, it } from "vitest";
import { llamaCppProviderDiscovery } from "../../provider-discovery.js";
import { LLAMA_APP_SERVER } from "./defaults.js";
import { discoverLlamaServer } from "./discovery.js";
import { modelConfig } from "./external-server.test-support.js";
import {
  detectLlamaServerSetup,
  prepareLlamaServerSetup,
  validateLlamaServerNonInteractive,
} from "./setup.js";

function withDiscovery(
  reply: (request: IncomingMessage, response: ServerResponse) => unknown,
  run: (baseUrl: string) => Promise<void>,
) {
  return withServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    const body = reply(request, response);
    response.end(typeof body === "string" ? body : JSON.stringify(body));
  }, run);
}

const result = (id: string) => ({
  kind: "success",
  models: [{ config: { id, compat: { toolSchemaProfile: "llamacpp" } } }],
});

it.each([
  ["<!doctype html><html></html>", true],
  [JSON.stringify({ app: "local-models" }), false],
  [undefined, undefined],
])("discovers rows behind %s with reasoning=%s", async (body, capability) => {
  const requests: string[] = [];
  await withDiscovery(
    ({ url }) => {
      requests.push(url ?? "");
      if (url === "/models" && body) {
        return body;
      }
      if (url?.endsWith("/models")) {
        return {
          data: [{ id: "qwen/model:Q4_K_M", object: "model", status: { value: "sleeping" } }],
        };
      }
      return url?.startsWith("/props")
        ? {
            chat_template_caps: {
              supports_reasoning_effort: capability,
              supports_tool_calls: true,
            },
          }
        : {};
    },
    async (baseUrl) => {
      await expect(discoverLlamaServer({ baseUrl: `${baseUrl}/v1` })).resolves.toMatchObject({
        kind: "success",
        endpoint: { origin: baseUrl, inferenceBaseUrl: `${baseUrl}/v1` },
        models: [
          {
            status: "sleeping",
            config: {
              id: "qwen/model:Q4_K_M",
              reasoning: capability === true,
              compat: { supportsReasoningEffort: capability === true },
            },
          },
        ],
      });
      expect(requests).toEqual([
        "/health",
        "/models",
        ...(body ? ["/v1/models"] : []),
        "/props?model=qwen%2Fmodel%3AQ4_K_M&autoload=false",
      ]);
    },
  );
});

it("keeps an ordinary listener generic while allowing explicit Llama setup on the same server", async () => {
  await withDiscovery(
    ({ url }) => (url === "/models" ? { data: [{ id: "local-chat" }] } : {}),
    async (baseUrl) => {
      const app = { baseUrl, server: LLAMA_APP_SERVER };
      await expect(
        discoverLlamaServer({ ...app, requireAppListener: true }),
      ).resolves.toMatchObject({ kind: "unreachable" });
      await expect(discoverLlamaServer(app)).resolves.toMatchObject(result("local-chat"));
      await expect(discoverLlamaServer({ baseUrl })).resolves.toMatchObject(result("local-chat"));
    },
  );
});

it("keeps Llama and llama.cpp counts on their own ready rows", async () => {
  await withDiscovery(
    ({ url }) =>
      url === "/models"
        ? {
            data: [
              { id: "alpha", meta: { n_params: 596_049_920 } },
              { id: "alpha-alt", status: { value: "sleeping" }, parameterCount: 8_000_000_000 },
              { id: "alpha-preview" },
              { id: "loading", status: { value: "loading" }, meta: { n_params: 99 } },
              { id: "failed", status: { value: "unloaded", failed: true }, meta: { n_params: 99 } },
            ],
          }
        : {},
    async (baseUrl) => {
      for (const server of [undefined, LLAMA_APP_SERVER]) {
        const listing = await discoverLlamaServer({ baseUrl, server });
        expect(
          listing.kind === "success" &&
            listing.models.map(({ config }) => [config.id, config.parameterCount]),
        ).toEqual([
          ["alpha", 596_049_920],
          ["alpha-alt", 8_000_000_000],
          ["alpha-preview", undefined],
          ["loading", undefined],
          ["failed", undefined],
        ]);
      }
    },
  );
});

it.each([false, true])(
  "separates compatible context fields from active slots (defaults: %s)",
  async (useRuntimeDefaults) => {
    const props: string[] = [];
    await withDiscovery(
      ({ url }) => {
        if (url === "/models") {
          const status = { value: "unloaded" };
          return {
            data: [
              { id: "ready", context_window: 40960, status: { value: "loaded" } },
              { id: "cold", context_size: 32768, status },
              { id: "trained", meta: { n_ctx_train: 16384 }, context_window: 4096, status },
              { id: "native", context_length: 65536, context_size: 8192, status },
            ],
          };
        }
        if (url?.startsWith("/props?")) {
          props.push(url);
          return { n_ctx: 4096 };
        }
        return {};
      },
      async (baseUrl) => {
        for (const server of [undefined, LLAMA_APP_SERVER]) {
          props.length = 0;
          const listing = await discoverLlamaServer({ baseUrl, server, useRuntimeDefaults });
          expect(
            listing.kind === "success" &&
              Object.fromEntries(
                listing.models.map(({ config }) => [
                  config.id,
                  [config.contextWindow, config.contextTokens],
                ]),
              ),
          ).toEqual({
            ready: [40960, 4096],
            cold: [32768, undefined],
            trained: [16384, undefined],
            native: [65536, undefined],
          });
          expect(props).toEqual(["/props?model=ready&autoload=false"]);
        }
      },
    );
  },
);

it.each([false, true])(
  "uses one ready chat row per Llama route (reversed: %s)",
  async (reverse) => {
    const chat = {
      id: "local",
      status: { value: "loaded" },
      model_type: "llm",
      meta: { n_params: 596_049_920 },
    };
    const rows = [
      { ...chat, model_type: "embedding", meta: { n_params: 70_000_000_000 } },
      { ...chat, status: { value: "downloading" } },
      chat,
      { id: chat.id, status: chat.status, model_type: "llm", parameterCount: 596_049_920 },
      { ...chat, id: "ambiguous", meta: { n_params: 70_000_000_000 } },
      { ...chat, id: "ambiguous" },
      { id: "cold", context_length: 32768, status: { value: "unloaded" } },
      { ...chat, id: "cold", status: { value: "incomplete" } },
      { ...chat, id: "cold", object: "collection" },
    ];
    const props: string[] = [];
    await withDiscovery(
      ({ url }) => {
        if (url === "/models") {
          return { data: reverse ? rows.toReversed() : rows };
        }
        if (url?.startsWith("/props?")) {
          props.push(url);
          return { n_ctx: 8_192 };
        }
        return {};
      },
      async (baseUrl) => {
        for (const server of [undefined, LLAMA_APP_SERVER]) {
          props.length = 0;
          const listing = await discoverLlamaServer({ baseUrl, server });
          expect(
            listing.kind === "success" &&
              listing.models
                .toSorted((a, b) => a.config.id.localeCompare(b.config.id))
                .map(({ config }) => [
                  config.id,
                  config.parameterCount,
                  config.contextTokens,
                  config.inference?.chat,
                ]),
          ).toEqual([
            ["ambiguous", undefined, 8_192, undefined],
            ["cold", undefined, undefined, undefined],
            ["local", 596_049_920, 8_192, undefined],
          ]);
          expect(props.toSorted()).toEqual([
            "/props?model=ambiguous&autoload=false",
            "/props?model=local&autoload=false",
          ]);
        }
      },
    );
  },
);

it("selects a cold chat model instead of unfinished downloads and non-text router models", async () => {
  const rows = [
    ["interrupted", "incomplete", "text"],
    ["pending", "downloading", "text"],
    ["judge", "loaded", "decisions"],
    ["voice", "loaded", "audio"],
    ["ready", "unloaded", "text"],
  ].map(([id, value, output]) => ({
    id,
    status: { value },
    architecture: { output_modalities: [output] },
  }));
  await withDiscovery(
    ({ url }) => (url === "/models" ? { data: rows } : {}),
    async (baseUrl) => {
      const config = { models: { providers: { "llama-cpp": { baseUrl, models: [] } } } };
      await expect(detectLlamaServerSetup({ config, env: {} })).resolves.toMatchObject({
        modelRef: "llama-cpp/ready",
      });
      const catalog = await refresh(config);
      expect(catalog.map(({ id }) => id)).toEqual(["judge", "voice", "ready"]);
      expect(catalog.slice(0, 2).map(({ inference }) => inference?.chat)).toEqual([false, false]);
      for (const id of ["judge", "interrupted"]) {
        await expect(
          prepareLlamaServerSetup({ config, env: {}, modelRef: `llama-cpp/${id}` }),
        ).resolves.toBeNull();
        await expect(
          validateLlamaServerNonInteractive({
            authChoice: "llama-cpp-existing-server",
            config,
            baseConfig: config,
            opts: { customModelId: id },
            resolveApiKey: async () => null,
            runtime: {
              log() {},
              error() {},
              exit: () => {
                throw new Error("unexpected exit");
              },
            },
          }),
        ).rejects.toThrow("Available models: ready");
      }
    },
  );
});

it("attaches the normalized endpoint to shared discovery failures", async () => {
  await withDiscovery(
    () => ({}),
    async (baseUrl) => {
      await expect(discoverLlamaServer({ baseUrl: `${baseUrl}/v1` })).resolves.toMatchObject({
        kind: "invalid-response",
        path: "/v1/models",
        endpoint: { origin: baseUrl, inferenceBaseUrl: `${baseUrl}/v1` },
      });
    },
  );
});

it.each([
  { name: "API key", access: { apiKey: "endpoint-key" } },
  { name: "authorization header", access: { headers: { Authorization: "Bearer endpoint-key" } } },
])("fetches fresh discovery for $name and subsequent anonymous requests", async ({ access }) => {
  let modelId = "initial";
  const modelRequests: Array<string | undefined> = [];
  await withDiscovery(
    (request) => {
      if (request.url === "/models") {
        modelRequests.push(request.headers.authorization);
        return { data: [{ id: modelId, status: { value: "unloaded" } }] };
      }
      return {};
    },
    async (baseUrl) => {
      await expect(discoverLlamaServer({ baseUrl })).resolves.toMatchObject(result("initial"));
      modelId = "fresh";
      await expect(discoverLlamaServer({ baseUrl, ...access })).resolves.toMatchObject(
        result("fresh"),
      );
      await expect(discoverLlamaServer({ baseUrl })).resolves.toMatchObject(result("fresh"));
      expect(modelRequests).toEqual([undefined, "Bearer endpoint-key", undefined]);
    },
  );
});

async function refresh(config: ProviderCatalogContext["config"]) {
  const catalog = await llamaCppProviderDiscovery.catalog.run({
    config,
    env: {},
    resolveProviderApiKey: () => ({ apiKey: undefined }),
    resolveProviderAuth: () => ({ apiKey: undefined, mode: "none", source: "none" }),
  });
  if (!catalog || !("provider" in catalog)) {
    throw new Error("Expected a successful llama-server catalog refresh");
  }
  return catalog.provider.models;
}

it("keeps existing configured thinking defaults and transport when a switch is discovered", async () => {
  const models = [false, true].map((reasoning) =>
    modelConfig({ id: String(reasoning), reasoning }),
  );
  await withDiscovery(
    ({ url }) =>
      url === "/models"
        ? { data: models.map(({ id }) => ({ id })) }
        : {
            chat_template: "{% if enable_thinking %}<think>{% endif %}",
          },
    async (baseUrl) => {
      const rows = await refresh({ models: { providers: { "llama-cpp": { baseUrl, models } } } });
      expect(rows.map(({ reasoning }) => reasoning)).toEqual([false, true]);
      for (const { compat } of rows) {
        expect(compat).not.toHaveProperty("defaultThinkingLevel");
        expect(compat).not.toHaveProperty("thinkingLevels");
        expect(compat).not.toHaveProperty("thinkingFormat");
      }
    },
  );
});

it("fills missing reasoning efforts on configured rows without replacing authored thinking settings", async () => {
  const models = [
    modelConfig({ id: "plain", reasoning: true }),
    modelConfig({
      id: "authored-efforts",
      reasoning: true,
      compat: { supportedReasoningEfforts: ["high"] },
    }),
    modelConfig({
      id: "authored-map",
      reasoning: true,
      compat: { reasoningEffortMap: { medium: "max" } },
    }),
    modelConfig({
      id: "authored-level-map",
      reasoning: true,
      thinkingLevelMap: { minimal: "off" },
    }),
    modelConfig({
      id: "authored-switch",
      reasoning: true,
      compat: { thinkingFormat: "qwen-chat-template" },
    }),
  ];
  await withDiscovery(
    ({ url }) =>
      url === "/models"
        ? { data: models.map(({ id }) => ({ id })) }
        : {
            chat_template_caps: {
              supports_reasoning_effort: true,
              reasoning_effort_levels: ["low", "high", "xhigh"],
              reasoning_effort_rejected: ["minimal", "medium", "max"],
            },
          },
    async (baseUrl) => {
      const rows = await refresh({ models: { providers: { "llama-cpp": { baseUrl, models } } } });
      expect(rows.map(({ id, compat }) => [id, compat?.supportedReasoningEfforts])).toEqual([
        ["plain", ["low", "high", "xhigh"]],
        ["authored-efforts", ["high"]],
        ["authored-map", undefined],
        ["authored-level-map", undefined],
        ["authored-switch", undefined],
      ]);
    },
  );
});

const facts = (contextWindow: number, supportsTools: boolean, contextTokens = contextWindow) => ({
  contextWindow,
  contextTokens,
  compat: { supportsTools },
});
const absentFacts = /"(?:contextWindow|contextTokens|supportsTools)"/u;

it("seeds verified router facts only in explicit replace mode and refreshes without replacing authored values", async () => {
  let loadedModel = "model-a";
  const propsRequests: string[] = [];
  await withDiscovery(
    (request, response) => {
      const url = new URL(request.url ?? "/", "http://localhost");
      if (url.pathname === "/health") {
        return {};
      }
      if (url.pathname === "/models") {
        return {
          data: ["model-a", "model-b"].map((id) => ({
            id,
            status: { value: id === loadedModel ? "loaded" : "unloaded" },
            meta: { n_params: id === "model-a" ? 7_000_000_000 : 12_000_000_000 },
          })),
        };
      }
      if (url.pathname === "/props") {
        propsRequests.push(url.search);
        return {
          default_generation_settings: { n_ctx: 32768 },
          chat_template_caps: { supports_tool_calls: true },
        };
      }
      response.statusCode = 404;
      return {};
    },
    async (baseUrl) => {
      const configured = {
        baseUrl,
        headers: { Authorization: "Bearer router-fixture" },
        models: [],
      };
      const setup = await prepareLlamaServerSetup({
        config: { models: { mode: "replace", providers: { "llama-cpp": configured } } },
        env: {},
        modelRef: "llama-cpp/model-a",
      });
      const saved = setup ? applyProviderAuthConfigPatch({}, setup.configPatch, setup) : undefined;
      const provider = saved?.models?.providers?.["llama-cpp"];
      if (!saved || !provider) {
        throw new Error("Expected a llama-server setup config patch");
      }
      expect(provider.models.find((model) => model.id === "model-a")).toMatchObject(
        facts(32768, true),
      );
      expect(JSON.stringify(saved)).not.toContain('"parameterCount"');
      const unloaded = provider.models.find((model) => model.id === "model-b");
      expect(unloaded).toMatchObject({ id: "model-b" });
      expect(JSON.stringify(unloaded)).not.toMatch(absentFacts);

      const refreshModel = async () =>
        (await refresh(saved)).find((model) => model.id === "model-b");
      const cold = await refreshModel();
      expect(JSON.stringify(cold)).not.toMatch(absentFacts);
      expect(cold).not.toHaveProperty("parameterCount");
      loadedModel = "model-b";
      expect(await refreshModel()).toMatchObject({
        ...facts(32768, true),
        parameterCount: 12_000_000_000,
      });

      const savedModels = provider.models;
      for (const route of [
        { baseUrl },
        { baseUrl: `${baseUrl}/v1?pool=other` },
        { baseUrl: `${baseUrl}/other/v1` },
        { api: "openai-responses" as const },
      ]) {
        provider.models = savedModels.map((model) =>
          model.id === "model-b" ? Object.assign({}, model, route) : model,
        );
        const otherRoute = await refreshModel();
        expect(otherRoute).toMatchObject(route);
        expect(otherRoute).not.toHaveProperty("parameterCount");
        expect(JSON.stringify(otherRoute)).not.toMatch(absentFacts);
      }
      provider.models = savedModels.map((model) =>
        model.id === "model-b" ? Object.assign({}, model, facts(24000, false, 16000)) : model,
      );
      expect(await refreshModel()).toMatchObject(facts(24000, false, 16000));
      expect(propsRequests).toEqual(
        ["a", "a", "b", "b", "b", "b", "b", "b"].map((id) => `?model=model-${id}&autoload=false`),
      );
    },
  );
});
