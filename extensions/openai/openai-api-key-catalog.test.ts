import { clearLiveCatalogCacheForTests } from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import manifest from "./openclaw.plugin.json" with { type: "json" };
import discoveryProvider from "./provider-discovery.js";
import { resolveModelRoutes } from "./provider-policy-api.js";

type CatalogOptions = { apiKey?: string; baseUrl?: string; profileId?: string };
async function runCatalog(response: Response | undefined, options: CatalogOptions = {}) {
  const { apiKey = "sk-openai", baseUrl, profileId } = options;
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
    const result = await discoveryProvider.catalog?.run({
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

it("scopes the API-key instructions cache workaround to GPT-6.2", async () => {
  const affected = ["gpt-6.2-sol", "gpt-6.2-astra"];
  const unaffected = ["gpt-6-astra", "gpt-6.1-sol"];
  const { provider } = await runCatalog(
    Response.json({ data: modelRows([...affected, ...unaffected]) }),
  );
  for (const id of affected) {
    expect(provider.models.find((model) => model.id === id)?.compat).toMatchObject({
      cachesInstructions: false,
    });
  }
  for (const id of unaffected) {
    const model = provider.models.find((entry) => entry.id === id);
    expect(model).toBeDefined();
    expect(model?.compat?.cachesInstructions).toBeUndefined();
  }
});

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
  // Listed ids that often fail for the listing key or name a non-text family: absent from
  // default pickers, still runnable by typed or configured ref.
  const unlikelyIds = (
    "gpt-5.6-cyber gpt-unknown-cyber-fixture gpt-7-alpha codename-alpha " +
    "gpt-fixture-codex-exp-treatment gpt-fixture-exp-0101 gpt-live-fixture " +
    "gpt-image-2 gpt-realtime-2.1-mini gpt-audio-mini babbage-002 " +
    "text-embedding-3-small omni-moderation-latest tts-1-hd whisper-1 sora-2"
  ).split(" ");
  // Pre-GPT-5, subscription-only and Chat-Completions-only search families are not listed.
  const droppedIds = (
    "gpt-4-0613 gpt-4.1-mini o3 ft:gpt-4.1-mini:acme::abc123 gpt-5.3-codex-spark " +
    "gpt-4o-mini-search-preview gpt-5-search-api gpt-4o-transcribe-diarize gpt-3.5-turbo-instruct"
  ).split(" ");
  const data = [
    ...modelRows(["gpt-5.5", ...unlikelyIds, ...droppedIds]),
    ...admittedIds.map((id) => ({ id, object: "model", capabilities: { chat: true } })),
    // OpenAI keeps retired models listed with a past shutdown date; requests to them 404.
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

it("lists GPT-6.2 Cyber with its published limits but keeps it out of default pickers", async () => {
  const { provider } = await runCatalog(Response.json({ data: modelRows(["gpt-6.2-cyber"]) }));

  expect(provider.models.find((model) => model.id === "gpt-6.2-cyber")).toMatchObject({
    name: "GPT-6.2 Cyber",
    inference: { chat: true, chatEvidence: "unlikely" },
    input: ["text", "image"],
    contextWindow: 1_050_000,
    maxTokens: 128_000,
    contextTokens: 272_000,
    cost: {
      input: 40,
      output: 200,
      cacheRead: 2,
      cacheWrite: 50,
      tieredPricing: [
        { range: [0, 272001], input: 40, output: 200, cacheRead: 2, cacheWrite: 50 },
        { range: [272001], input: 80, output: 300, cacheRead: 4, cacheWrite: 100 },
      ],
    },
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
  // Picker-offered rows: an embedding-named bare row is unlikely chat, listed but not offered.
  expect(
    provider.models
      .filter((model) => model.inference?.chat !== false && !model.inference?.chatEvidence)
      .map((model) => model.id),
  ).toEqual(
    status === "unavailable"
      ? manifest.modelCatalog.providers.openai.models
          .map((model) => model.id)
          .filter((id) => id !== "gpt-6.2-cyber")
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
