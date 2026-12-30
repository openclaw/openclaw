import { streamSimpleAnthropic } from "@openclaw/ai/internal/anthropic";
import { createOpenClawTransportStreamFnForModel } from "@openclaw/ai/transports";
import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import { createAssistantMessageEventStream, type Model } from "openclaw/plugin-sdk/llm";
import type { ProviderCatalogContext } from "openclaw/plugin-sdk/plugin-entry";
import {
  registerProviderPlugin,
  requireRegisteredProvider,
  runProviderCatalog,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { MINIMAX_OAUTH_MARKER } from "openclaw/plugin-sdk/provider-auth";
import { clearLiveCatalogCacheForTests } from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import type {
  ModelProviderConfig,
  ProviderPlugin,
} from "openclaw/plugin-sdk/provider-model-shared";
import { makeAgentAssistantMessage } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import minimaxPlugin from "./index.js";
import { MINIMAX_M3_DEFAULT_THINKING_LEVELS } from "./model-profiles/m3.generated.js";
import { MINIMAX_M31_FLASH_DEFAULT_THINKING_LEVELS } from "./model-profiles/m31-flash.generated.js";
import { resolveThinkingProfile } from "./provider-policy-api.js";

const m31Model: Model<"anthropic-messages"> = {
  id: "MiniMax-M3.1-Flash",
  name: "MiniMax M3.1 Flash",
  provider: "minimax",
  api: "anthropic-messages",
  baseUrl: "https://api.minimaxi.com/anthropic",
  reasoning: true,
  input: ["text", "image"],
  contextWindow: 1_000_000,
  maxTokens: 131072,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

vi.mock("./oauth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./oauth.js")>()),
  loginMiniMaxPortalOAuth: vi.fn(async () => ({
    access: "minimax-oauth-access-token",
    refresh: "minimax-oauth-refresh-token",
    expires: Date.now() + 60_000,
    resourceUrl: "https://api.minimax.io/anthropic",
    tokenEndpoint: "https://account.minimax.io/oauth2/token",
  })),
}));

const globalApi = "https://api.minimax.io/anthropic";
const cnApi = "https://api.minimaxi.com/anthropic";
const currentCnApi = "https://api.minimax.cn/anthropic";
const globalToken = "https://account.minimax.io/oauth2/token";
const cnToken = "https://account.minimaxi.com/oauth2/token";
function usageRequestUrl(input: string | URL | Request): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

function modelConfig(
  baseUrl: string,
  provider = "minimax-portal",
  extra: Partial<ModelProviderConfig> = {},
) {
  return { models: { providers: { [provider]: { baseUrl, models: [], ...extra } } } };
}
const portalOutcome = (profileId: string | undefined, status: "ready" | "unavailable") => [
  { provider: "minimax-portal", profileId, status },
];
function catalogContext(overrides: Partial<ProviderCatalogContext> = {}): ProviderCatalogContext {
  return {
    config: {},
    env: {},
    resolveProviderApiKey: () => ({ apiKey: undefined }),
    resolveProviderAuth: () => ({ apiKey: undefined, mode: "none", source: "none" }),
    ...overrides,
  };
}

function runCatalog(provider: ProviderPlugin, overrides: Partial<ProviderCatalogContext>) {
  return runProviderCatalog({ provider, ...catalogContext(overrides) });
}

function expectCatalogHeaders(key: string | null, bearer: string | null) {
  const headers = new Headers(vi.mocked(fetch).mock.calls[0]?.[1]?.headers);
  expect([headers.get("x-api-key"), headers.get("authorization")]).toEqual([key, bearer]);
}

async function registeredProviders(baseUrl?: string) {
  const { providers } = await registerProviderPlugin({
    plugin: {
      register(api) {
        const config =
          baseUrl === undefined
            ? api.runtime.config
            : {
                ...api.runtime.config,
                current: () => modelConfig(baseUrl),
              };
        minimaxPlugin.register({ ...api, runtime: { ...api.runtime, config } });
      },
    },
    id: "minimax",
    name: "MiniMax Provider",
  });
  return {
    apiProvider: requireRegisteredProvider(providers, "minimax"),
    portalProvider: requireRegisteredProvider(providers, "minimax-portal"),
  };
}

function payloadStream(payload: Record<string, unknown>): StreamFn {
  return (model, _context, options) => {
    options?.onPayload?.(payload, model);
    return createAssistantMessageEventStream();
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  clearLiveCatalogCacheForTests();
});

describe("minimax provider hooks", () => {
  let apiProvider: ProviderPlugin;
  let portalProvider: ProviderPlugin;
  beforeEach(async () => {
    ({ apiProvider, portalProvider } = await registeredProviders());
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ data: [{ id: "MiniMax-M3" }] })),
    );
  });

  it.each(["minimax", "minimax-portal"])(
    "uses the accepted account row on %s",
    async (providerId) => {
      const provider = providerId === "minimax" ? apiProvider : portalProvider;
      vi.mocked(fetch).mockResolvedValueOnce(
        Response.json({
          data: [
            {
              id: "MiniMax-M3",
              reasoning: true,
              capabilities: { image_input: { supported: false }, thinking: { supported: false } },
              architecture: { input_modalities: ["text", "image"] },
              top_provider: { context_length: 8192, max_completion_tokens: 512 },
            },
            { id: "MiniMax-M3", deprecated: true, context_length: 64000 },
            {
              id: "minimax-test-fixture",
              reasoning: true,
              architecture: { input_modalities: ["text"] },
              model_info: { context_length: 4096, output_token_limit: 256 },
            },
            {
              id: "sample-media",
              capabilities: { image_input: { supported: true }, thinking: { supported: true } },
            },
            { id: "retired-fixture", archived: true },
          ],
        }),
      );
      const result = await runCatalog(provider, {
        resolveProviderApiKey: () => ({ apiKey: "synthetic-key" }),
      });
      const models = result && "provider" in result ? result.provider.models : [];
      expect(models.map(({ id }) => id).toSorted()).toEqual([
        "MiniMax-M3",
        "minimax-test-fixture",
        "sample-media",
      ]);
      expect(models.find(({ id }) => id === "sample-media")).toMatchObject({
        reasoning: true,
        input: ["text", "image"],
      });
      expect(models.find(({ id }) => id === "MiniMax-M3")).toMatchObject({
        reasoning: false,
        input: ["text"],
        contextWindow: 8192,
        maxTokens: 512,
      });
      expect(models.find(({ id }) => id === "minimax-test-fixture")).toMatchObject({
        reasoning: true,
        input: ["text"],
        contextWindow: 4096,
        maxTokens: 256,
      });
      expect(models.find(({ id }) => id === "minimax-test-fixture")?.compat).not.toHaveProperty(
        "codeMode",
      );
    },
  );

  it("does not use anonymous discovery when a selected API secret is unresolved", async () => {
    const result = await runCatalog(apiProvider, {
      resolveProviderApiKey: () => ({ apiKey: "MINIMAX_API_KEY", profileId: "minimax:test" }),
    });
    expect(result).toMatchObject({
      providers: {},
      outcomes: [{ status: "unavailable", profileId: "minimax:test" }],
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    [" ", undefined, "https://api.minimaxi.com/anthropic/v1/models"],
    ["https://api.minimax.io/v1", "openai-completions", "https://api.minimax.io/v1/models"],
  ] as const)(
    "discovers configured endpoint %s/%s ahead of the CN environment",
    async (baseUrl, api, expectedEndpoint) => {
      const expectedBaseUrl = baseUrl.trim() || cnApi;
      const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) =>
        input === expectedEndpoint
          ? Response.json({ data: [{ id: "MiniMax-M3" }] })
          : new Response(null, { status: 401 }),
      );
      vi.stubGlobal("fetch", fetchMock);
      const result = await runCatalog(apiProvider, {
        config: {
          models: {
            providers: {
              ...modelConfig(baseUrl, "minimax", { api }).models.providers,
              ...modelConfig("https://other-account.example.com/anthropic").models.providers,
            },
          },
        },
        env: { MINIMAX_API_HOST: "https://api.minimaxi.com" },
        resolveProviderApiKey: () => ({
          apiKey: "MINIMAX_API_KEY",
          discoveryApiKey: "selected-api-key",
          profileId: "minimax:selected",
        }),
      });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0]?.[0]).toBe(expectedEndpoint);
      expectCatalogHeaders(api ? null : "selected-api-key", api ? "Bearer selected-api-key" : null);
      expect(result).toMatchObject({
        provider: {
          baseUrl: expectedBaseUrl,
          api: api ?? "anthropic-messages",
          authHeader: true,
          apiKey: "MINIMAX_API_KEY",
          models: [expect.objectContaining({ id: "MiniMax-M3" })],
        },
        outcomes: [{ provider: "minimax", profileId: "minimax:selected", status: "ready" }],
      });
    },
  );

  it("keeps explicit portal API keys ahead of stored OAuth profiles", async () => {
    const fetchMock = vi.mocked(fetch);

    const catalog = await portalProvider.catalog?.run(
      catalogContext({
        config: modelConfig(globalApi, "minimax-portal", { apiKey: "explicit-key" }),
        resolveProviderAuth: () => ({
          apiKey: MINIMAX_OAUTH_MARKER,
          discoveryApiKey: "oauth-token",
          mode: "oauth",
          source: "profile",
        }),
      }),
    );

    const provider = catalog && "provider" in catalog ? catalog.provider : undefined;
    expect(provider?.apiKey).toBe("explicit-key");
    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://api.minimax.io/anthropic/v1/models");
    expectCatalogHeaders("explicit-key", null);
  });

  it.each([undefined, "oauth"] as const)(
    "keeps selected profile mode %s coherent through the shared catalog wrapper",
    async (mode) => {
      const legacyToken = mode === undefined;
      const apiKey = mode === "oauth" ? MINIMAX_OAUTH_MARKER : "MINIMAX_API_KEY";

      const result = await runCatalog(portalProvider, {
        resolveProviderApiKey: () => ({
          apiKey,
          discoveryApiKey: legacyToken ? undefined : "selected-profile-credential",
          profileId: "minimax-portal:selected",
          ...(mode ? { mode } : {}),
        }),
        resolveProviderAuth: () => ({
          apiKey: legacyToken ? apiKey : MINIMAX_OAUTH_MARKER,
          discoveryApiKey: legacyToken ? "selected-profile-credential" : "other-oauth-credential",
          mode: legacyToken ? "token" : "oauth",
          profileId: legacyToken ? "minimax-portal:selected" : "minimax-portal:other-oauth",
          source: "profile",
        }),
      });

      expect(result?.outcomes).toMatchObject(portalOutcome("minimax-portal:selected", "ready"));
      const provider = result && "provider" in result ? result.provider : undefined;
      expect(provider?.apiKey).toBe(apiKey);
      expectCatalogHeaders(null, "Bearer selected-profile-credential");
    },
  );

  it.each([
    ["different profiles", "minimax-portal:selected", "minimax-portal:other", "token"],
    ["unknown profiles", undefined, undefined, undefined],
    ["different credential modes", "minimax-portal:selected", "minimax-portal:selected", "api_key"],
  ] as const)(
    "does not complete matching markers with %s",
    async (_name, selectedProfileId, resolvedProfileId, mode) => {
      const result = await runCatalog(portalProvider, {
        resolveProviderApiKey: () => ({
          apiKey: "MINIMAX_OAUTH_TOKEN",
          profileId: selectedProfileId,
          mode,
        }),
        resolveProviderAuth: () => ({
          apiKey: "MINIMAX_OAUTH_TOKEN",
          discoveryApiKey: "other-profile-token",
          mode: "token",
          source: "profile",
          profileId: resolvedProfileId,
        }),
      });

      expect(result).toEqual({
        providers: {},
        outcomes: portalOutcome(selectedProfileId, "unavailable"),
      });
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["minimax", "MiniMax-M3", "adaptive"],
    ["minimax-portal", "MiniMax-M3", "adaptive"],
    ["minimax", "MiniMax-M4", "max"],
    ["minimax", "MiniMax-M3.1-Flash-BOGUS", "adaptive"],
  ])("defaults %s/%s thinking to %s", (providerId, modelId, defaultLevel) => {
    const provider = providerId === "minimax" ? apiProvider : portalProvider;
    expect(provider.resolveThinkingProfile?.({ provider: provider.id, modelId })).toMatchObject({
      defaultLevel,
    });
  });

  it("admits the exact M3 preference only while its generated default applies", () => {
    using lookup = vi.spyOn(MINIMAX_M3_DEFAULT_THINKING_LEVELS, "get").mockReturnValue(undefined);
    for (const resolve of [resolveThinkingProfile, apiProvider.resolveThinkingProfile]) {
      const profile = resolve?.({
        provider: "minimax",
        modelId: "MiniMax-M3",
        agentRuntime: "openclaw",
        modelProfileDefaultThinkingLevel: "adaptive",
      });
      expect(profile?.defaultLevel).toBe("adaptive");
      expect(profile).not.toHaveProperty("requestedDefaultLevel");
    }
    expect(lookup).toHaveBeenCalledWith("MiniMax-M3");
  });
  it("accepts the adaptive M3 profile default through the cold and registered policies", () => {
    for (const resolve of [resolveThinkingProfile, apiProvider.resolveThinkingProfile]) {
      expect(
        resolve?.({
          provider: "minimax",
          modelId: "MiniMax-M3",
          agentRuntime: "openclaw",
          modelProfileDefaultThinkingLevel: "adaptive",
        }),
      ).toStrictEqual({
        levels: [{ id: "off" }, { id: "adaptive" }],
        defaultLevel: "adaptive",
        requestedDefaultLevel: "adaptive",
      });
    }
  });

  it.each([
    ["minimax", "MiniMax-M3", "openclaw", "adaptive"],
    ["minimax", "MiniMax-M3", undefined, "adaptive"],
    ["minimax", "MiniMax-M3", "native-fixture", "adaptive"],
    ["minimax-portal", "MiniMax-M3", "openclaw", "adaptive"],
    ["minimax-cn", "MiniMax-M3", "openclaw", "adaptive"],
    ["minimax", "minimax-m3", "openclaw", "adaptive"],
    ["minimax", "MiniMax-M3-preview", "openclaw", "adaptive"],
    ["minimax", "MiniMax-M3.1-Flash-Preview", "openclaw", "max"],
    ["minimax", "MiniMax-M3.1-Flash-Future", "openclaw", "adaptive"],
    ["minimax", "MiniMax-M3.2", "openclaw", "adaptive"],
  ] as const)(
    "does not apply an off profile default to %s/%s on %s",
    (provider, modelId, agentRuntime, defaultLevel) => {
      const registered = provider === "minimax-portal" ? portalProvider : apiProvider;
      for (const resolve of [resolveThinkingProfile, registered.resolveThinkingProfile]) {
        const profile = resolve?.({
          provider,
          modelId,
          agentRuntime,
          modelProfileDefaultThinkingLevel: "off",
        });
        expect(profile?.defaultLevel).toBe(defaultLevel);
        expect(profile).not.toHaveProperty("requestedDefaultLevel");
      }
    },
  );

  it.each(["low", "medium", "max"] as const)(
    "accepts profile %s through both cold and registered MiniMax policies",
    (requestedDefaultLevel) => {
      for (const modelId of [m31Model.id, " minimax-m3.1-flash "]) {
        for (const resolve of [resolveThinkingProfile, apiProvider.resolveThinkingProfile]) {
          expect(
            resolve?.({
              provider: "minimax",
              modelId,
              agentRuntime: "openclaw",
              modelProfileDefaultThinkingLevel: requestedDefaultLevel,
            }),
          ).toEqual({
            levels: [
              { id: "low" },
              { id: "medium" },
              { id: "high" },
              { id: "xhigh" },
              { id: "max" },
            ],
            defaultLevel: "max",
            requestedDefaultLevel,
          });
        }
      }
    },
  );

  it.each([
    ["minimax-portal", "MiniMax-M3.1-Flash", "openclaw", "max"],
    ["minimax", "MiniMax-M3.1-Flash-Preview", "openclaw", "max"],
    ["minimax", "MiniMax-M3", "openclaw", "adaptive"],
    ["minimax", "MiniMax-M3.1-Flash", "codex", "max"],
    ["minimax", "MiniMax-M3.1-Flash", undefined, "max"],
  ] as const)(
    "keeps the legacy profile for %s/%s on %s",
    (provider, modelId, agentRuntime, defaultLevel) => {
      const registered = provider === "minimax" ? apiProvider : portalProvider;
      for (const resolve of [resolveThinkingProfile, registered.resolveThinkingProfile]) {
        const profile = resolve?.({
          provider,
          modelId,
          agentRuntime,
          modelProfileDefaultThinkingLevel: "low",
        });
        expect(profile).toMatchObject({ defaultLevel });
        expect(profile ?? {}).not.toHaveProperty("requestedDefaultLevel");
      }
    },
  );

  it.each([
    ["MiniMax-M3.1-Flash", { input: 0.15, output: 0.6, cacheRead: 0.015, cacheWrite: 0 }],
    ["MiniMax-M3.1-Flash-Preview", { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }],
  ] as const)(
    "discovers %s with its mandatory five-level thinking profile on both auth routes",
    async (modelId, cost) => {
      for (const provider of [apiProvider, portalProvider]) {
        const ref = { provider: provider.id, modelId };
        const catalog = await provider.staticCatalog?.run({ env: {}, config: {} } as never);
        const models =
          catalog && "providers" in catalog ? catalog.providers[provider.id]?.models : [];
        expect(models?.find((model) => model.id === modelId)).toEqual(
          expect.objectContaining({
            id: modelId,
            input: ["text", "image"],
            contextWindow: 1_000_000,
            reasoning: true,
            compat: { codeMode: "preferred", supportsTemperature: false },
            cost,
          }),
        );
        expect(provider.resolveThinkingProfile?.(ref)).toEqual({
          levels: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }, { id: "max" }],
          defaultLevel: "max",
        });
        expect(
          provider.resolveDynamicModel?.({
            ...ref,
            modelId: ref.modelId.toLowerCase(),
            providerConfig: {},
          } as never),
        ).toMatchObject({ id: modelId, api: "anthropic-messages" });
      }
    },
  );

  it.each([
    [undefined, "max", m31Model.maxTokens, 500, m31Model.id, undefined],
    ["low", "low", m31Model.maxTokens, 500, m31Model.id, undefined],
    ["high", "high", 128, 500, m31Model.id, undefined],
    ["adaptive", "max", 128, undefined, m31Model.id, undefined],
    [undefined, "max", m31Model.maxTokens, 500, "MiniMax-M3.1-Flash-Preview", undefined],
    ["low", "low", m31Model.maxTokens, 500, "MiniMax-M3.1-Flash-Preview", undefined],
    [undefined, "low", 128, 500, m31Model.id, "low"],
    [undefined, "medium", 128, 500, m31Model.id, "medium"],
    [undefined, "max", 128, 500, m31Model.id, "max"],
    ["high", "high", 128, 500, m31Model.id, "low"],
  ] as const)(
    "sends M3.1 effort %s as %s (model cap: %s, request cap: %s)",
    async (thinkingLevel, effort, modelMaxTokens, requestedMaxTokens, modelId, profileDefault) => {
      for (const provider of [apiProvider, portalProvider]) {
        const profile =
          profileDefault === undefined
            ? undefined
            : provider.resolveThinkingProfile?.({
                provider: provider.id,
                modelId,
                agentRuntime: "openclaw",
                modelProfileDefaultThinkingLevel: profileDefault,
              });
        const selectedThinkingLevel =
          thinkingLevel ?? profile?.requestedDefaultLevel ?? profile?.defaultLevel ?? undefined;
        if (selectedThinkingLevel === "ultra" || selectedThinkingLevel === "persistent") {
          throw new Error(`MiniMax does not expose ${selectedThinkingLevel} mode`);
        }
        const expectedEffort =
          profileDefault !== undefined && provider.id === "minimax-portal" && !thinkingLevel
            ? "max"
            : effort;
        for (const hook of ["wrapStreamFn", "wrapSimpleCompletionStreamFn"] as const) {
          const model = {
            ...m31Model,
            id: modelId,
            maxTokens: modelMaxTokens,
            provider: provider.id,
            api:
              hook === "wrapStreamFn" ? "anthropic-messages" : "openclaw-provider-simple:synthetic",
          };
          let payload: unknown;
          const wrapped = provider[hook]?.({
            provider: provider.id,
            modelId: model.id,
            sourceApi: "anthropic-messages",
            thinkingLevel: selectedThinkingLevel,
            streamFn: (runtimeModel, context, options) =>
              streamSimpleAnthropic(
                { ...runtimeModel, api: "anthropic-messages" },
                context,
                options,
              ),
          });
          if (!wrapped) {
            throw new Error(`MiniMax did not register ${hook}`);
          }
          const stream = await wrapped(
            model,
            {
              messages: [
                { role: "user", content: "Hi", timestamp: 0 },
                makeAgentAssistantMessage({
                  api: "anthropic-messages",
                  provider: provider.id,
                  model: modelId,
                  content: [
                    {
                      type: "thinking",
                      thinking: "Earlier reasoning.",
                      thinkingSignature: "synthetic-thinking-signature",
                    },
                    { type: "text", text: "Hello." },
                  ],
                  timestamp: 1,
                }),
                { role: "user", content: "Continue.", timestamp: 2 },
              ],
            },
            {
              apiKey: "synthetic-minimax-key",
              maxTokens: requestedMaxTokens,
              reasoning: selectedThinkingLevel === "adaptive" ? undefined : selectedThinkingLevel,
              thinkingBudgets:
                modelMaxTokens === m31Model.maxTokens
                  ? { low: 0, medium: 0, high: 0, max: 0 }
                  : undefined,
              onPayload: (value) => {
                payload = value;
                throw new Error("stop before network");
              },
            },
          );
          expect(await stream.result()).toMatchObject({ errorMessage: "stop before network" });
          expect(payload).toMatchObject({
            thinking: { type: "adaptive" },
            max_tokens: Math.min(requestedMaxTokens ?? m31Model.maxTokens, modelMaxTokens),
            output_config: { effort: expectedEffort },
          });
          expect(payload).not.toHaveProperty("thinking.budget_tokens");
          expect(payload).toHaveProperty("messages.1.content.0", {
            type: "thinking",
            thinking: "Earlier reasoning.",
            signature: "synthetic-thinking-signature",
          });
        }
      }
    },
  );

  it("keeps the configured M3.1 output budget with managed adaptive thinking", async () => {
    const model = { ...m31Model, maxTokens: 65_536 };
    const ref = { provider: model.provider, modelId: model.id, model };
    const extraParams = apiProvider.prepareExtraParams?.({ ...ref, extraParams: {} });
    const transport = createOpenClawTransportStreamFnForModel(model);
    if (!transport) {
      throw new Error("Anthropic Messages transport is unavailable");
    }
    const wrapped = apiProvider.wrapStreamFn?.({
      ...ref,
      thinkingLevel: "max",
      streamFn: transport,
    });
    if (!wrapped) {
      throw new Error("MiniMax did not register its stream hook");
    }
    let payload: unknown;
    const stream = await wrapped(
      model,
      { messages: [{ role: "user", content: "Hi", timestamp: 0 }] },
      {
        ...extraParams,
        apiKey: "synthetic-minimax-key",
        reasoning: "max",
        onPayload: (value) => {
          payload = value;
          throw new Error("stop before network");
        },
      },
    );
    expect(await stream.result()).toMatchObject({ errorMessage: "stop before network" });
    expect(payload).toMatchObject({
      max_tokens: 65_536,
      thinking: { type: "adaptive" },
      output_config: { effort: "max" },
    });
    expect(payload).not.toHaveProperty("thinking.budget_tokens");
    expect(
      await apiProvider.resolveRequestOutputTokens?.(model, {
        maxTokens: typeof extraParams?.maxTokens === "number" ? extraParams.maxTokens : undefined,
        reasoning: "max",
      }),
    ).toBe(65_536);
    expect(
      await apiProvider.resolveRequestOutputTokens?.(
        { ...m31Model, id: "MiniMax-M4" },
        { reasoning: "max" },
        48_384,
      ),
    ).toBeUndefined();
  });

  it("uses the generated Flash fallback for policy and both request hooks", () => {
    using fallback = vi
      .spyOn(MINIMAX_M31_FLASH_DEFAULT_THINKING_LEVELS, "get")
      .mockReturnValue("medium");
    for (const provider of [apiProvider, portalProvider]) {
      for (const id of [m31Model.id, "MiniMax-M3.1-Flash-Preview"]) {
        const ref = { provider: provider.id, modelId: id };
        expect(provider.resolveThinkingProfile?.(ref)?.defaultLevel).toBe("medium");
        for (const hook of ["wrapStreamFn", "wrapSimpleCompletionStreamFn"] as const) {
          const payload: Record<string, unknown> = {};
          const wrapped = provider[hook]?.({
            ...ref,
            sourceApi: "anthropic-messages",
            streamFn: payloadStream(payload),
          });
          void wrapped?.({ ...m31Model, id, provider: provider.id }, { messages: [] }, {});
          expect(payload.output_config).toEqual({ effort: "medium" });
        }
      }
    }
    expect(fallback).toHaveBeenCalledWith(m31Model.id);
  });

  it("preserves M3.1 output configuration and resolves effort per call", async () => {
    const payload: Record<string, unknown> = { output_config: { format: { type: "json_schema" } } };
    const wrapped = apiProvider.wrapStreamFn?.({
      provider: "minimax",
      modelId: m31Model.id,
      thinkingLevel: "high",
      streamFn: payloadStream(payload),
    });
    for (const reasoning of ["low", "max", undefined] as const) {
      void wrapped?.(m31Model, { messages: [] }, { reasoning });
      expect(payload.output_config).toEqual({
        format: { type: "json_schema" },
        effort: reasoning ?? "high",
      });
    }
  });

  it.each(["xhigh", "max"] as const)(
    "keeps session M3.1 effort %s when the runtime caps reasoning at high",
    async (thinkingLevel) => {
      const payload: Record<string, unknown> = {};
      const wrapped = apiProvider.wrapStreamFn?.({
        provider: "minimax",
        modelId: m31Model.id,
        thinkingLevel,
        streamFn: payloadStream(payload),
      });
      void wrapped?.(m31Model, { messages: [] }, { reasoning: "high" });
      expect(payload.output_config).toEqual({ effort: thinkingLevel });
    },
  );

  it("keeps M3.1 request shaping away from openai-completions", async () => {
    const payload = { thinking: { type: "disabled" } };
    const wrapped = apiProvider.wrapStreamFn?.({
      provider: "minimax",
      modelId: m31Model.id,
      thinkingLevel: "low",
      streamFn: payloadStream(payload),
    });
    void wrapped?.({ ...m31Model, api: "openai-completions" }, { messages: [] }, {});
    expect(payload).toEqual({ thinking: { type: "disabled" } });
  });

  it("prefers minimax-portal oauth when resolving MiniMax usage auth", async () => {
    const resolveOAuthToken = vi.fn(async (params?: { provider?: string }) =>
      params?.provider === "minimax-portal" ? { token: "portal-oauth-token" } : null,
    );
    const resolveApiKeyCandidatesFromConfigAndStore = vi.fn(async () => []);

    await expect(
      apiProvider.resolveUsageAuth?.({
        provider: "minimax",
        config: {},
        env: {},
        resolveOAuthToken,
        resolveApiKeyCandidatesFromConfigAndStore,
      } as never),
    ).resolves.toEqual({ token: "portal-oauth-token" });

    expect(resolveOAuthToken).toHaveBeenCalledWith({ provider: "minimax-portal" });
    expect(resolveApiKeyCandidatesFromConfigAndStore).not.toHaveBeenCalled();
  });

  it.each([
    ["minimax:global", cnApi, "https://api.minimax.io"],
    ["minimax:cn", globalApi, "https://api.minimaxi.com"],
    ["minimax:cn", currentCnApi, "https://api.minimax.cn"],
    ["minimax:global", undefined, "https://api.minimax.io"],
    [
      "minimax:global",
      undefined,
      "https://proxy.example.invalid",
      "https://proxy.example.invalid/v1",
    ],
    [
      "minimax:global",
      globalApi,
      "https://proxy.example.invalid",
      "https://proxy.example.invalid/v1",
    ],
    ["minimax:cn", "https://proxy.example.invalid/v1", "https://proxy.example.invalid"],
    [
      "minimax:cn",
      "https://key.example.invalid/v1",
      "https://key.example.invalid",
      "https://proxy.example.invalid/v1",
    ],
    ["team:cn", globalApi, "https://api.minimax.io"],
  ] as const)(
    "preserves the saved setup route for %s with base %s",
    async (id, base, origin, portal?: string) => {
      const fetchFn = vi.fn(async (_input: string | URL | Request) =>
        Response.json({ data: { used_percent: 13 } }),
      );
      const snapshot = await apiProvider.fetchUsageSnapshot?.({
        provider: "minimax",
        config: {
          models: {
            providers: {
              ...(base ? modelConfig(base, "minimax").models.providers : {}),
              ...(portal ? modelConfig(portal).models.providers : {}),
            },
          },
        },
        env: {},
        token: "fixture",
        authProfileId: id,
        requiredAuthProfileId: id,
        authProfileProvider: "minimax",
        timeoutMs: 5000,
        fetchFn: fetchFn as typeof fetch,
      });
      expect(snapshot?.windows[0]?.usedPercent).toBe(13);
      expect(fetchFn.mock.calls.map(([input]) => usageRequestUrl(input))).toEqual([
        origin + "/v1/token_plan/remains",
      ]);
    },
  );

  it.each([
    ["minimax", globalApi, cnApi, undefined, "https://api.minimax.io"],
    ["minimax", undefined, globalApi, undefined, "https://api.minimax.io"],
    ["minimax-portal", cnApi, undefined, globalToken, "https://api.minimax.io"],
    [
      "minimax-portal",
      "https://proxy.example.invalid/v1",
      undefined,
      globalToken,
      "https://proxy.example.invalid",
    ],
    [
      "minimax-portal",
      "https://key.example.invalid/v1",
      globalApi,
      globalToken,
      "https://api.minimax.io",
    ],
    ["minimax-portal", "https://key.example.invalid/v1", globalApi, cnToken, undefined],
    ["minimax-portal", globalApi, undefined, undefined, "https://api.minimax.io"],
    ["minimax", cnApi, globalApi, undefined, "https://api.minimaxi.com"],
    ["minimax-portal", globalApi, cnApi, cnToken, "https://api.minimaxi.com"],
    ["minimax-portal", cnApi, globalApi, globalToken, "https://api.minimax.io"],
    ["minimax-portal", globalApi, globalApi, cnToken, undefined],
    [
      "minimax-portal-cn",
      globalApi,
      "https://proxy.example.invalid/v1",
      cnToken,
      "https://proxy.example.invalid",
    ],
    ["minimax-portal-cn", globalApi, globalApi, cnToken, undefined],
    ["minimax-cn", undefined, globalApi, undefined, "https://api.minimaxi.com"],
    [
      "minimax-cn",
      "https://proxy.example.invalid/v1",
      globalApi,
      undefined,
      "https://proxy.example.invalid",
    ],
    [
      "minimax-portal-cn",
      globalApi,
      cnApi,
      cnToken,
      "https://alias.example.invalid",
      "https://alias.example.invalid/portal",
    ],
  ] as const)(
    "uses the selected %s account route with API %s and portal %s",
    async (provider, api, portal, tokenEndpoint, origin, aliasBase?: string) => {
      const fetchFn = vi.fn(async (_input: string | URL | Request) =>
        Response.json({ data: { used_percent: 13 } }),
      );
      await apiProvider.fetchUsageSnapshot?.({
        provider: "minimax",
        config: {
          models: {
            providers: {
              ...(api ? modelConfig(api, "minimax").models.providers : {}),
              ...(portal ? modelConfig(portal).models.providers : {}),
              ...(aliasBase ? modelConfig(aliasBase, provider).models.providers : {}),
            },
          },
        },
        env: {},
        token: "fixture",
        authProfileId: "saved",
        requiredAuthProfileId: "saved",
        authProfileProvider: provider,
        authProfileTokenEndpoint: tokenEndpoint,
        timeoutMs: 5000,
        fetchFn: fetchFn as typeof fetch,
      });
      expect(fetchFn.mock.calls.map(([input]) => usageRequestUrl(input))).toEqual(
        origin ? [origin + "/v1/token_plan/remains"] : [],
      );
    },
  );

  it.each([
    ["MINIMAX_CODE_PLAN_KEY", {}, "https://api.minimaxi.com"],
    ["MINIMAX_CODING_API_KEY", modelConfig("invalid", "minimax"), "https://api.minimaxi.com"],
    [
      "MINIMAX_OAUTH_TOKEN",
      {
        models: {
          providers: {
            ...modelConfig(globalApi, "minimax").models.providers,
            ...modelConfig(cnApi).models.providers,
          },
        },
      },
      "https://api.minimaxi.com",
    ],
  ] as const)("keeps the provider usage route for %s", async (key, config, origin) => {
    const fetchFn = vi.fn(async (_input: string | URL | Request) =>
      Response.json({ data: { used_percent: 13 } }),
    );
    const reading = await apiProvider.fetchUsageSnapshot?.({
      provider: "minimax",
      config,
      env: { [key]: "fixture" },
      token: "fixture",
      timeoutMs: 5000,
      fetchFn: fetchFn as typeof fetch,
    });
    expect(fetchFn.mock.calls.map(([input]) => usageRequestUrl(input))).toEqual([
      origin + "/v1/token_plan/remains",
    ]);
    expect(reading?.usageSource).toBe("provider");
  });

  it("uses the configured MiniMax base URL for usage snapshots", async () => {
    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      expect(usageRequestUrl(input)).toBe("https://api.minimax.io/v1/token_plan/remains");
      return Response.json({
        data: { current_interval_total_count: 100, current_interval_usage_count: 98 },
      });
    });

    const result = await apiProvider.fetchUsageSnapshot?.({
      provider: "minimax",
      config: modelConfig(globalApi, "minimax"),
      env: {},
      token: "key",
      timeoutMs: 5000,
      fetchFn: fetchFn as typeof fetch,
    } as never);

    expect(result?.windows).toEqual([{ label: "5h", usedPercent: 2, resetAt: undefined }]);
  });

  it("writes api and authHeader into the MiniMax portal OAuth config patch", async () => {
    const oauthMethod = portalProvider.auth.find((method) => method.id === "oauth");

    if (!oauthMethod) {
      throw new Error("expected minimax portal oauth auth method");
    }

    const assertCurrent = vi.fn();
    const result = await oauthMethod.run({
      prompter: {
        progress: () => ({ stop: vi.fn() }),
        note: vi.fn(async () => undefined),
      },
      openUrl: vi.fn(async () => undefined),
      assertCurrent,
    } as never);

    const { loginMiniMaxPortalOAuth } = await import("./oauth.js");
    expect(vi.mocked(loginMiniMaxPortalOAuth)).toHaveBeenCalledWith(
      expect.objectContaining({ assertCurrent }),
    );

    expect(result?.configPatch?.models?.providers?.["minimax-portal"]).toEqual({
      baseUrl: "https://api.minimax.io/anthropic",
      api: "anthropic-messages",
      authHeader: true,
      models: [],
    });
    expect(result?.profiles[0]?.credential).toMatchObject({
      type: "oauth",
      provider: "minimax-portal",
      authFlow: "device-code",
      tokenEndpoint: "https://account.minimax.io/oauth2/token",
    });
  });

  it.each([
    [cnApi, globalApi, cnToken, true],
    [currentCnApi, globalApi, cnToken, true],
    [globalApi, undefined, globalToken, true],
    ["https://proxy.example.com/anthropic", undefined, globalToken, true],
    [globalApi, undefined, undefined, false],
    [cnApi, globalApi, globalToken, false],
    [currentCnApi, globalApi, globalToken, false],
    [globalApi, cnApi, cnToken, false],
  ] as const)(
    "binds portal OAuth refresh for %s (runtime: %s, issuer: %s, allowed: %s)",
    async (baseUrl, runtimeBaseUrl, tokenEndpoint, allowed) => {
      const scoped = await registeredProviders(runtimeBaseUrl ?? baseUrl);
      vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
      const fetchMock = vi.fn(async () =>
        Response.json({
          status: "success",
          access_token: allowed ? "fresh-access" : "unexpected-access",
          ...(allowed ? { refresh_token: "rotated-refresh" } : {}),
          expired_in: 7200,
        }),
      );
      vi.stubGlobal("fetch", fetchMock);

      const result = scoped.portalProvider.refreshOAuth?.(
        expiredPortalCredential(tokenEndpoint),
        runtimeBaseUrl ? modelConfig(baseUrl) : undefined,
      );
      if (!allowed) {
        await expect(result).rejects.toMatchObject({
          name: "ProviderAuthFailure",
          reason: "refresh_rejected",
        });
        expect(fetchMock).not.toHaveBeenCalled();
        return;
      }
      await expect(result).resolves.toEqual({
        ...expiredPortalCredential(tokenEndpoint),
        access: "fresh-access",
        refresh: "rotated-refresh",
        expires: 1_700_007_200_000,
      });
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, { body: string }];
      expect(url).toBe(tokenEndpoint);
      expect(Object.fromEntries(new URLSearchParams(init.body))).toEqual({
        grant_type: "refresh_token",
        client_id: "78257093-7e40-4613-99e0-527b14b39113",
        refresh_token: "stored-refresh",
      });
    },
  );
});

function expiredPortalCredential(tokenEndpoint: string | undefined) {
  return {
    type: "oauth" as const,
    provider: "minimax-portal",
    access: "expired-access",
    refresh: "stored-refresh",
    expires: 1,
    authFlow: "device-code",
    ...(tokenEndpoint ? { tokenEndpoint } : {}),
  };
}
