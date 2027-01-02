import { registerSingleProviderPlugin } from "openclaw/plugin-sdk/plugin-test-runtime";
import { clearLiveCatalogCacheForTests } from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import * as ssrfRuntime from "openclaw/plugin-sdk/ssrf-runtime";
import { afterEach, expect, it, vi } from "vitest";
import plugin from "./index.js";

vi.mock("openclaw/plugin-sdk/channel-entry-contract", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/channel-entry-contract")>()),
  loadBundledEntryExportSync: () => {
    throw new Error("An unused stream hook loaded a companion");
  },
}));
// mock-isolation: cold registration must fail if it initializes stream transports.
vi.mock("openclaw/plugin-sdk/provider-stream-family", () => {
  throw new Error("Registering ClawRouter loaded stream transports");
});
// mock-isolation: cold registration must fail if it initializes the shared stream wrappers.
vi.mock("openclaw/plugin-sdk/provider-stream-shared", () => {
  throw new Error("Registering ClawRouter loaded stream wrappers");
});

afterEach(() => {
  clearLiveCatalogCacheForTests();
  vi.restoreAllMocks();
});

it("registers the catalog and declines empty stream hooks without loading transports", async () => {
  const provider = await registerSingleProviderPlugin(plugin);
  expect(provider.catalog?.run).toBeTypeOf("function");
  const ctx = { provider: "clawrouter", modelId: "openai/test", turnId: "cold-turn" };
  expect(
    provider.createStreamFn?.({
      ...ctx,
      model: {
        id: ctx.modelId,
        name: "Test",
        api: "openai-responses",
        provider: ctx.provider,
        baseUrl: "https://clawrouter.invalid",
        input: ["text"],
        reasoning: false,
        contextWindow: 8192,
        maxTokens: 1024,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    }),
  ).toBeUndefined();
  expect(provider.wrapStreamFn?.(ctx)).toBeUndefined();
  expect(provider.wrapSimpleCompletionStreamFn?.(ctx)).toBeUndefined();
  expect(provider.resolveTransportTurnState).toBeTypeOf("function");
  expect(
    provider.resolveTransportTurnState?.({ ...ctx, attempt: 0, transport: "stream" }),
  ).toBeUndefined();
});

it("resolves a qualified OpenCode catalog row without loading stream transports", async () => {
  const network = vi
    .spyOn(globalThis, "fetch")
    .mockRejectedValue(new Error("Unexpected stream I/O"));
  const catalog = vi.spyOn(ssrfRuntime, "fetchWithSsrFGuard").mockResolvedValue({
    response: Response.json({
      version: "clawrouter.client-catalog.v1",
      providers: [
        {
          id: "opencode",
          allowed: true,
          executable: true,
          nativeBaseUrl: "/v1/native/opencode",
          routes: [
            {
              endpoint: "responses",
              path: "/responses",
              methods: ["POST"],
              requestFormat: "openai.responses",
              responseFormat: "openai.responses",
            },
          ],
          models: [
            {
              id: "opencode/gpt-5.6-sol",
              upstream: "gpt-5.6-sol",
              capabilities: ["llm.responses"],
            },
          ],
          offers: [
            {
              endpoint: "responses",
              modelId: "opencode/gpt-5.6-sol",
              transport: "http",
              routeKind: "native",
              route: "/v1/native/opencode/responses",
              eligible: true,
              affordability: "request-dependent",
            },
          ],
        },
      ],
    }),
    finalUrl: "https://clawrouter.example/v1/catalog",
    release: async () => undefined,
  });
  const provider = await registerSingleProviderPlugin(plugin);
  const result = await provider.catalog!.run({
    config: {
      models: {
        providers: {
          clawrouter: {
            apiKey: "synthetic-cold-key",
            baseUrl: "https://clawrouter.example/v1",
            models: [],
          },
        },
      },
    },
    env: {},
    resolveProviderAuth: () => ({
      apiKey: "synthetic-cold-key",
      discoveryApiKey: "synthetic-cold-key",
      mode: "api_key",
      source: "profile",
    }),
    resolveProviderApiKey: () => ({
      apiKey: "synthetic-cold-key",
      discoveryApiKey: "synthetic-cold-key",
    }),
  });
  if (!result || !("provider" in result) || !result.provider) {
    throw new Error("Missing registered ClawRouter catalog");
  }
  expect(result.provider.models).toHaveLength(1);
  const model = result.provider.models[0]!;
  expect(model).toMatchObject({
    id: "opencode/gpt-5.6-sol",
    api: "openai-responses",
    baseUrl: "https://clawrouter.example/v1/native/opencode",
  });
  expect(model.params?.clawrouterRoute).toEqual({
    api: "openai-responses",
    baseUrl: "https://clawrouter.example/v1/native/opencode",
    upstreamModel: "gpt-5.6-sol",
    openCode: {
      providerId: "opencode",
      modelId: "opencode/gpt-5.6-sol",
      upstream: "gpt-5.6-sol",
      api: "openai-responses",
      endpoint: "responses",
      routeKind: "native",
      url: "https://clawrouter.example/v1/native/opencode/responses",
      baseUrl: "https://clawrouter.example/v1/native/opencode",
    },
  });
  expect(catalog).toHaveBeenCalledOnce();
  expect(catalog.mock.calls[0]?.[0].url).toBe("https://clawrouter.example/v1/catalog");
  expect(new Headers(catalog.mock.calls[0]?.[0].init?.headers).get("authorization")).toBe(
    "Bearer synthetic-cold-key",
  );
  expect(network).not.toHaveBeenCalled();
});
