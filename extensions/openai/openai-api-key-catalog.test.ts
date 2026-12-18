import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { clearLiveCatalogCacheForTests } from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import type { ProviderCatalogContext } from "openclaw/plugin-sdk/provider-catalog-shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import manifest from "./openclaw.plugin.json" with { type: "json" };
import discoveryProvider from "./provider-discovery.js";
import { resolveModelRoutes } from "./provider-policy-api.js";

type CatalogOptions = {
  apiKey?: string;
  baseUrl?: string;
  profileId?: string;
  manifestModelDefaults?: ProviderCatalogContext["manifestModelDefaults"];
};
async function runCatalog(
  response: Response | undefined,
  options: CatalogOptions = {},
  provider = discoveryProvider,
) {
  const { apiKey = "sk-openai", baseUrl, profileId, ...defaults } = options;
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith("https://chatgpt.com/backend-api/codex/models?")) {
      return Response.json({ models: [] });
    }
    if (!response) {
      throw new Error("unexpected OpenAI live discovery request");
    }
    return response;
  });
  try {
    const result = await provider.catalog?.run({
      ...defaults,
      resolveProviderAuth: () => ({ mode: "api_key", apiKey, profileId, source: "profile" }),
      resolveProviderApiKey: () => ({ apiKey }),
      config: baseUrl
        ? { models: { providers: { openai: { baseUrl, models: [] } } } }
        : { auth: { profiles: {} } },
      env: process.env,
      agentDir: "/tmp/openai-agent",
      workspaceDir: "/tmp/openai-workspace",
    });
    if (!result || "provider" in result || !result.providers.openai) {
      throw new Error("expected OpenAI live provider catalog");
    }
    return {
      provider: result.providers.openai,
      outcomes: result.outcomes ?? [],
      requests: [...fetch.mock.calls],
    };
  } finally {
    fetch.mockRestore();
  }
}

beforeEach(clearLiveCatalogCacheForTests);
afterEach(() => {
  vi.doUnmock("openclaw/plugin-sdk/provider-auth");
  vi.doUnmock("openclaw/plugin-sdk/provider-auth-runtime");
});
const modelRows = (ids: string[]) => ids.map((id) => ({ id, object: "model" }));

it("lists configured API-key models without loading profile auth runtimes", async () => {
  // mock-isolation: Prepared credentials must not load either broad auth owner.
  vi.doMock("openclaw/plugin-sdk/provider-auth", () => {
    throw new Error("Configured API-key catalogs must not load broad auth helpers");
  });
  // mock-isolation: Prepared credentials must not initialize profile auth runtimes.
  vi.doMock("openclaw/plugin-sdk/provider-auth-runtime", () => {
    throw new Error("Configured API-key catalogs must not load profile auth runtime");
  });
  const admittedIds = ["gpt-5.3-codex", "gpt-5.5-2026-04-23", "gpt-6.2"];
  const unlikelyIds = (
    "gpt-5.6-cyber gpt-unknown-cyber-fixture gpt-7-alpha codename-alpha " +
    "gpt-fixture-codex-exp-treatment gpt-fixture-exp-0101 gpt-live-fixture " +
    "gpt-image-2 gpt-realtime-2.1-mini gpt-audio-mini babbage-002 " +
    "text-embedding-3-small omni-moderation-latest tts-1-hd whisper-1 sora-2"
  ).split(" ");
  const droppedIds = (
    "gpt-4-0613 gpt-4.1-mini o3 ft:gpt-4.1-mini:acme::abc123 gpt-5.3-codex-spark " +
    "gpt-4o-mini-search-preview gpt-5-search-api gpt-4o-transcribe-diarize gpt-3.5-turbo-instruct"
  ).split(" ");
  const data = [
    ...modelRows(["gpt-5.5", ...unlikelyIds, ...droppedIds]),
    ...admittedIds.map((id) => ({ id, object: "model", capabilities: { chat: true } })),
    { id: "gpt-5.2-chat-latest", object: "model", shutdown_date: "2026-01-01" },
  ];
  const { provider } = await runCatalog(Response.json({ data }));

  const ids = (keep: (model: (typeof provider.models)[number]) => boolean) =>
    provider.models
      .filter(keep)
      .map((model) => model.id)
      .toSorted();
  expect(ids((model) => model.inference === undefined)).toEqual(
    ["gpt-5.5", ...admittedIds].toSorted(),
  );
  expect(ids((model) => model.inference?.chatEvidence === "unlikely")).toEqual(
    unlikelyIds.toSorted(),
  );
  expect(provider.models).toHaveLength(1 + admittedIds.length + unlikelyIds.length);
  expect(provider.models.find((model) => model.id === "tts-1-hd")?.inference).toEqual({
    chat: true,
    chatEvidence: "unlikely",
  });
  for (const id of ["gpt-5.3-codex", "gpt-6.2"]) {
    expect(provider.models.find((model) => model.id === id)).toEqual({
      id,
      name: id,
      reasoning: true,
      api: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 16_384,
    });
  }
  expect(provider.models.find((model) => model.id === "gpt-5.5")).toMatchObject({
    contextWindow: 1_050_000,
    cost: { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 0 },
  });
});

it.each([
  ["only unsupported models", 200, "sk-openai", "ready"],
  ["a SecretRef marker", 401, "secretref-managed", "unavailable"],
  ["an unauthorized key", 401, "sk-openai", "auth-rejected"],
  ["a forbidden key", 403, "sk-openai", "auth-rejected"],
  ["a temporary failure", 503, "sk-openai", "unavailable"],
  ["a transport failure", undefined, "sk-openai", "unavailable"],
] as const)("scopes the selected profile for %s", async (_label, httpStatus, apiKey, status) => {
  const { provider, outcomes, requests } = await runCatalog(
    httpStatus === undefined
      ? undefined
      : Response.json({ data: modelRows(["text-embedding-3-small"]) }, { status: httpStatus }),
    { apiKey, profileId: "openai:api-key" },
  );
  expect(
    provider.models
      .filter((model) => model.inference?.chat !== false && !model.inference?.chatEvidence)
      .map((model) => model.id),
  ).toEqual(
    status === "unavailable"
      ? manifest.modelCatalog.providers.openai.models.map((model) => model.id)
      : [],
  );
  expect(outcomes).toEqual([
    {
      provider: "openai",
      profileId: "openai:api-key",
      ...(apiKey === "secretref-managed" ? { rejectionScope: "catalog" } : {}),
      status,
      ...(status === "ready"
        ? {
            modelIdCatalog: {
              baseUrl: "https://api.openai.com/v1",
              modelIds: ["text-embedding-3-small"],
            },
          }
        : {}),
    },
  ]);
  if (apiKey === "secretref-managed") {
    expect(requests).toEqual([]);
  } else {
    expect(requests).toHaveLength(status === "ready" ? 2 : 1);
    expect(requests[0]?.[0]).toBe("https://api.openai.com/v1/models");
    expect(new Headers(requests[0]?.[1]?.headers).get("Authorization")).toBe(`Bearer ${apiKey}`);
  }
});

it("skips OpenAI live discovery for custom OpenAI-compatible base URLs", async () => {
  const customBaseUrl = "https://example-proxy.invalid/v1";
  const { provider, requests } = await runCatalog(undefined, {
    apiKey: "sk-custom-openai-compatible",
    baseUrl: customBaseUrl,
  });
  expect(requests).toEqual([]);
  expect(provider).toMatchObject({
    baseUrl: customBaseUrl,
    api: "openai-responses",
    apiKey: "sk-custom-openai-compatible",
  });
  const apiModel = provider.models.find((model) => model.api !== "openai-chatgpt-responses");
  expect(apiModel?.baseUrl).toBe(customBaseUrl);
  expect(
    resolveModelRoutes({
      provider: "openai",
      modelId: apiModel?.id,
      configuredProvider: { api: provider.api, baseUrl: customBaseUrl },
      observedRoutes: apiModel ? [{ api: apiModel.api, baseUrl: apiModel.baseUrl }] : [],
    }),
  ).toMatchObject({
    kind: "routes",
    routes: [{ api: provider.api, baseUrl: customBaseUrl }],
  });
});

const modelId = "gpt-6.2-sol";
const profileOrigin = Symbol("profile");
const manifestModelDefaults = {
  models: [
    { id: modelId, compat: { defaultThinkingLevel: "high", [profileOrigin]: true } },
    { id: "gpt-6.2-astra", compat: { defaultThinkingLevel: "low" } },
  ],
} as const;

it("applies platform defaults per static catalog without changing the manifest", async () => {
  const { buildOpenAIProvider } = await import("./openai-provider.js");
  const ctx = {
    config: {},
    env: {},
    resolveProviderAuth: vi.fn<ProviderCatalogContext["resolveProviderAuth"]>(),
    resolveProviderApiKey: vi.fn<ProviderCatalogContext["resolveProviderApiKey"]>(),
  };
  for (const provider of [discoveryProvider, buildOpenAIProvider()]) {
    const read = async (defaults?: ProviderCatalogContext["manifestModelDefaults"]) => {
      const result = await provider.staticCatalog?.run({ ...ctx, manifestModelDefaults: defaults });
      if (!result || !("providers" in result)) {
        throw new Error("expected OpenAI static catalog");
      }
      return result.providers.openai?.models.find((row) => row.id === modelId);
    };
    const original = await read();
    const projected = await read(manifestModelDefaults);
    expect(projected).toStrictEqual({
      ...original,
      compat: { ...original?.compat, ...manifestModelDefaults.models[0].compat },
    });
    expect((await read())?.compat?.defaultThinkingLevel).toBe("medium");
  }
  expect(ctx.resolveProviderAuth).not.toHaveBeenCalled();
  expect(ctx.resolveProviderApiKey).not.toHaveBeenCalled();
});

it("projects exact chat defaults independently for each caller of a cached listing", async () => {
  const { buildOpenAIProvider } = await import("./openai-provider.js");
  const preview = `${modelId}-preview`;
  const data = [
    ...modelRows([modelId, preview, "gpt-6.1-terra"]),
    { id: "gpt-6.2-astra", capabilities: { chat: false } },
  ];
  const first = await runCatalog(Response.json({ data }), { manifestModelDefaults });
  const alternate = { models: [{ id: modelId, compat: { defaultThinkingLevel: "low" } }] } as const;
  const second = await runCatalog(
    undefined,
    { manifestModelDefaults: alternate },
    buildOpenAIProvider(),
  );
  const plain = await runCatalog(undefined);
  expect(second.requests).toEqual([]);
  expect(plain.requests).toEqual([]);
  expect(second.provider.models.find((model) => model.id === modelId)?.compat).toMatchObject({
    defaultThinkingLevel: "low",
  });
  expect(first.outcomes).toEqual(plain.outcomes);
  expect(first.outcomes).toMatchObject([{ status: "ready" }]);
  const row = first.provider.models.find((model) => model.id === modelId);
  expect(row?.compat).toMatchObject({ defaultThinkingLevel: "high", codeMode: "preferred" });
  expect(Object.getOwnPropertySymbols(row?.compat ?? {})).toContain(profileOrigin);
  expect(row?.compat?.supportedReasoningEfforts).toBeUndefined();
  const variant = first.provider.models.find((model) => model.id === preview);
  expect(variant).toBeDefined();
  expect(variant?.compat).toBeUndefined();
  expect(first.provider.models.find((model) => model.id === "gpt-6.2-astra")).toMatchObject({
    inference: { chat: false },
    compat: { defaultThinkingLevel: "medium" },
  });
  expect(first.provider).toStrictEqual({
    ...plain.provider,
    models: plain.provider.models.map((model) =>
      model.id === modelId
        ? { ...model, compat: { ...model.compat, ...manifestModelDefaults.models[0].compat } }
        : model,
    ),
  });
  const original = plain.provider.models.find((model) => model.id === modelId);
  expect(original?.compat?.defaultThinkingLevel).toBe("medium");
});

it.each([
  ["secretref-managed", undefined, "unavailable", "high"],
  ["sk-fixture", 503, "unavailable", "high"],
  ["sk-fixture", 403, "auth-rejected", undefined],
] as const)("keeps fallback ownership for %s and %s", async (apiKey, status, outcome, level) => {
  const { provider, outcomes } = await runCatalog(
    status ? new Response(null, { status }) : undefined,
    { apiKey, manifestModelDefaults },
  );
  expect(outcomes).toMatchObject([{ status: outcome }]);
  const model = provider.models.find((row) => row.id === modelId);
  expect(model?.compat?.defaultThinkingLevel).toBe(level);
});

it("leaves custom platform lookalikes on their original defaults", async () => {
  const { provider, requests } = await runCatalog(undefined, {
    baseUrl: "https://api.openai.com.example.invalid/v1",
    manifestModelDefaults,
  });
  expect(requests).toEqual([]);
  const model = provider.models.find((row) => row.id === modelId);
  expect(model?.compat?.defaultThinkingLevel).toBe("medium");
});

it.each([
  ["openai-chatgpt-responses", undefined],
  ["openai-responses", "chatgpt-token-sharing"],
] as const)("keeps %s account listings outside API-key defaults", async (api, authFlow) => {
  using fetch = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(Response.json({ models: [{ slug: modelId, visibility: "list" }] }));
  const result = await discoveryProvider.catalog?.run({
    config: {},
    env: {},
    manifestModelDefaults,
    resolveProviderAuth: () => ({ mode: "oauth", authFlow, apiKey: "fixture", source: "profile" }),
    resolveProviderApiKey: () => ({ apiKey: undefined }),
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(result).toMatchObject({
    providers: {
      openai: {
        api,
        models: [{ id: modelId, compat: { defaultThinkingLevel: "medium" } }],
      },
    },
    outcomes: [{ status: "ready" }],
  });
});

const whisper = "https://whisper.example.invalid/v1";
const audio = { provider: "openai", profile: "openai:audio" };
type MediaSetup = NonNullable<OpenClawConfig["tools"]>["media"] & {
  apiKey?: string;
  agents?: OpenClawConfig["agents"];
};
it.each<[string, MediaSetup, string]>([
  [
    "an audio profile pinned to its own server",
    { models: [{ ...audio, baseUrl: whisper }] },
    "sk-main",
  ],
  [
    "an audio profile whose media sections send it to its own server",
    { models: [audio], image: { baseUrl: whisper }, audio: { baseUrl: whisper } },
    "sk-main",
  ],
  [
    "an audio profile also sent to OpenAI",
    {
      models: [
        { ...audio, baseUrl: whisper },
        { ...audio, capabilities: ["audio"] },
      ],
    },
    "sk-audio",
  ],
  [
    "an audio profile pinned to OpenAI",
    { models: [{ ...audio, baseUrl: "https://api.openai.com/v1/" }] },
    "sk-audio",
  ],
  [
    "an audio profile bound as the OpenAI provider key",
    { models: [{ ...audio, baseUrl: whisper }], apiKey: "openai:audio" },
    "sk-audio",
  ],
  [
    "an audio profile the default chat model selects",
    {
      models: [{ ...audio, baseUrl: whisper }],
      agents: { defaults: { model: "openai/gpt-5.5@openai:audio" } },
    },
    "sk-audio",
  ],
  [
    "an audio profile an agent's fallback utility model selects",
    {
      models: [{ ...audio, baseUrl: whisper }],
      agents: {
        entries: {
          ops: {
            utilityModel: { primary: "openai/gpt-5.5", fallbacks: ["openai/gpt-5.4@openai:audio"] },
          },
        },
      },
    },
    "sk-audio",
  ],
])("sends discovery the OpenAI key for %s", async (_label, setup, key) => {
  using fetch = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(Response.json({ data: modelRows(["gpt-5.5"]) }));
  const profiles = [
    ["openai:audio", "sk-audio"],
    ["openai:main", "sk-main"],
  ] as const;
  const { models = [], apiKey: boundKey, agents, ...sections } = setup;
  await discoveryProvider.catalog?.run({
    config: {
      ...(agents ? { agents } : {}),
      ...(boundKey
        ? {
            models: {
              providers: {
                openai: { baseUrl: "https://api.openai.com/v1", apiKey: boundKey, models: [] },
              },
            },
          }
        : {}),
      tools: {
        media: {
          ...sections,
          models,
        },
      },
    },
    env: {},
    resolveProviderAuth: (_provider, options) => {
      const [profileId, apiKey] =
        profiles.find(([id]) => !options?.excludeProfileIds?.includes(id)) ?? [];
      return { mode: "api_key", apiKey, discoveryApiKey: apiKey, profileId, source: "profile" };
    },
    resolveProviderApiKey: () => ({ apiKey: undefined }),
  });
  expect(fetch.mock.calls[0]?.[0]).toBe("https://api.openai.com/v1/models");
  expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get("Authorization")).toBe(`Bearer ${key}`);
});
