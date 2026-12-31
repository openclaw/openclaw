import "openclaw/plugin-sdk/compiled-subprocess-testing";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import * as providerAuthRuntime from "openclaw/plugin-sdk/provider-auth-runtime";
import * as providerWebSearch from "openclaw/plugin-sdk/provider-web-search";
import { withEnvAsync, withFetchPreconnect } from "openclaw/plugin-sdk/test-env";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createGeminiWebSearchProvider } from "./src/gemini-web-search-provider.js";

type TestModelProviderConfig = NonNullable<
  NonNullable<OpenClawConfig["models"]>["providers"]
>[string];

function geminiAnswer(text: string, groundingMetadata: object = {}) {
  return { candidates: [{ content: { parts: [{ text }] }, groundingMetadata }] };
}
function candidateResponse(candidate: unknown) {
  return { candidates: [candidate] };
}
function installGeminiResponse(body: string, init?: ResponseInit) {
  const mockFetch = vi.fn((_input?: RequestInfo | URL, _init?: RequestInit) =>
    Promise.resolve(new Response(body, init)),
  );
  vi.stubGlobal("fetch", withFetchPreconnect(mockFetch));
  return mockFetch;
}
function installGeminiFetch(
  body: unknown = geminiAnswer("Grounded answer", {
    groundingChunks: [{ web: { uri: "https://example.com", title: "Example" } }],
  }),
  init?: ResponseInit,
) {
  return installGeminiResponse(JSON.stringify(body), init);
}
function postedCalls(mockFetch: ReturnType<typeof installGeminiFetch>) {
  return mockFetch.mock.calls.filter(([, init]) => typeof init?.body === "string");
}

function withGoogleModel(
  config: OpenClawConfig,
  overrides: Partial<TestModelProviderConfig>,
): OpenClawConfig {
  return {
    ...config,
    models: {
      providers: {
        google: {
          baseUrl: "https://generativelanguage.googleapis.com/v1beta/",
          models: [],
          ...overrides,
        },
      },
    },
  };
}

function getFetchHeaders(mockFetch: ReturnType<typeof installGeminiFetch>): Record<string, string> {
  return Object.fromEntries(new Headers(postedCalls(mockFetch)[0]?.[1]?.headers).entries());
}

function createGeminiToolOptions(webSearch: Record<string, unknown> = {}) {
  return {
    config: {
      plugins: {
        entries: {
          google: {
            config: {
              webSearch: {
                apiKey: "AIza-plugin-test",
                ...webSearch,
              },
            },
          },
        },
      },
    },
    searchConfig: { provider: "gemini" },
  };
}

function createGeminiTool(
  webSearch: Record<string, unknown> = {},
  searchConfig: Record<string, unknown> = {},
) {
  const options = createGeminiToolOptions(webSearch);
  return createGeminiWebSearchProvider().createTool({
    ...options,
    searchConfig: { ...options.searchConfig, ...searchConfig },
  });
}
function createGeminiToolWithHeaders(headers: Record<string, unknown>) {
  return createGeminiTool({ headers });
}
function getGeminiFetchUrl(mockFetch: ReturnType<typeof installGeminiFetch>): string | undefined {
  const input = postedCalls(mockFetch)[0]?.[0];
  if (typeof input === "string") {
    return input;
  }
  if (input instanceof URL) {
    return input.toString();
  }
  return input?.url;
}

function parseGeminiFetchBody(
  mockFetch: ReturnType<typeof installGeminiFetch>,
  index = 0,
): {
  contents?: Array<{ parts?: Array<{ text?: string }> }>;
  tools?: Array<{ google_search?: { timeRangeFilter?: unknown } }>;
} {
  const body = postedCalls(mockFetch)[index]?.[1]?.body;
  if (typeof body !== "string") {
    throw new Error("Expected Gemini fetch body string");
  }
  return JSON.parse(body) as {
    contents?: Array<{ parts?: Array<{ text?: string }> }>;
    tools?: Array<{ google_search?: { timeRangeFilter?: unknown } }>;
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("google web search provider", () => {
  it("points missing-key users to fetch/browser alternatives", async () => {
    await withEnvAsync({ GEMINI_API_KEY: undefined }, async () => {
      vi.spyOn(providerAuthRuntime, "resolveApiKeyForProvider").mockResolvedValue({
        source: "none",
        mode: "api-key",
      });
      const provider = createGeminiWebSearchProvider();
      const tool = provider.createTool({ config: {}, searchConfig: {} });
      if (!tool) {
        throw new Error("Expected tool definition");
      }

      await expect(tool.execute({ query: "OpenClaw docs" })).resolves.toEqual({
        docs: "https://docs.openclaw.ai/tools/web",
        error: "missing_gemini_api_key",
        message:
          "web_search (gemini) needs a Google AI Ultra plan sign-in or Gemini API key. Sign in with Google, set GEMINI_API_KEY, or configure plugins.entries.google.config.webSearch.apiKey or models.providers.google.apiKey. Without search credentials, use web_fetch for a known URL or the browser tool if available.",
      });
    });
  });

  it("stores configured credentials at the canonical plugin config path", () => {
    const provider = createGeminiWebSearchProvider();
    const config = {} as OpenClawConfig;

    provider.setConfiguredCredentialValue?.(config, "AIza-plugin-test");

    expect(provider.credentialPath).toBe("plugins.entries.google.config.webSearch.apiKey");
    expect(provider.getConfiguredCredentialValue?.(config)).toBe("AIza-plugin-test");
  });

  it.each([
    [undefined, "gemini-3.6-flash"],
    ["  ", "gemini-3.6-flash"],
    [" gemini-3.5-flash ", "gemini-3.5-flash"],
  ])("selects model %j as %s through plugin config", async (model, expectedModel) => {
    const mockFetch = installGeminiFetch();
    const tool = createGeminiTool({ model }, { cacheTtlMinutes: 0 });

    const result = await tool?.execute({ query: "OpenClaw model selection" });

    expect(getGeminiFetchUrl(mockFetch)).toBe(
      `https://generativelanguage.googleapis.com/v1beta/models/${expectedModel}:generateContent`,
    );
    expect(result).toMatchObject({ provider: "gemini", model: expectedModel });
    expect(parseGeminiFetchBody(mockFetch).tools).toEqual([{ google_search: {} }]);
  });

  it.each([undefined, "https://ai-gateway.vercel.sh/v1beta"])(
    "sends operator headers while keeping provider-owned headers authoritative at %s",
    async (baseUrl) => {
      const mockFetch = installGeminiFetch();
      const tool = createGeminiTool({
        baseUrl,
        headers: {
          "X-Routing-Target": "staging",
          "X-Gateway-Token": "resolved-gateway-token",
          "X-Goog-Api-Key": "operator-value",
          "X-Title": "operator-title",
          "HTTP-Referer": "https://operator.example/",
        },
      });

      await tool?.execute({ query: "OpenClaw operator headers" });

      expect(getFetchHeaders(mockFetch)).toMatchObject({
        "content-type": "application/json",
        "x-gateway-token": "resolved-gateway-token",
        "x-goog-api-key": "AIza-plugin-test",
        "x-routing-target": "staging",
        "x-title": baseUrl ? "OpenClaw" : "operator-title",
        "http-referer": baseUrl ? "https://openclaw.ai" : "https://operator.example/",
      });
    },
  );

  it("partitions cached Gemini results by operator headers", async () => {
    const mockFetch = installGeminiFetch();

    await createGeminiToolWithHeaders({ "X-Routing-Target": "staging" })?.execute({
      query: "OpenClaw header cache partition",
    });
    await createGeminiToolWithHeaders({ "X-Routing-Target": "production" })?.execute({
      query: "OpenClaw header cache partition",
    });

    const postCalls = postedCalls(mockFetch);
    expect(postCalls).toHaveLength(2);
  });

  it("reuses cached Gemini answers across ignored result counts while rejecting invalid counts", async () => {
    const mockFetch = installGeminiFetch();
    const tool = createGeminiToolWithHeaders({});
    const query = "unique Gemini ignored result count cache regression";

    await tool?.execute({ query, count: 1 });
    await tool?.execute({ query, count: 10 });
    await tool?.execute({ query });

    await expect(tool?.execute({ query, count: 0 })).rejects.toThrow(
      "count must be an integer from 1 to 10.",
    );
    const postCalls = postedCalls(mockFetch);
    expect(postCalls).toHaveLength(1);
  });

  it.each([0, 1])("honors the current Gemini cache TTL of %s minutes", async (cacheTtlMinutes) => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    let content = "Original grounded answer";
    const mockFetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: content }] } }] })),
    );
    vi.stubGlobal("fetch", withFetchPreconnect(mockFetch));
    const createTool = (ttl: number) => createGeminiTool({}, { cacheTtlMinutes: ttl });
    const query = `Gemini current request cache TTL ${cacheTtlMinutes}`;
    const cachedTool = createTool(15);
    await cachedTool?.execute({ query });
    await expect(cachedTool?.execute({ query })).resolves.toMatchObject({
      cached: true,
      content: expect.stringContaining("Original grounded answer"),
    });
    expect(mockFetch).toHaveBeenCalledOnce();

    now.mockReturnValue(1_060_000);
    content = "Fresh grounded answer";
    const currentTool = createTool(cacheTtlMinutes);
    const fresh = await currentTool?.execute({ query });
    expect(fresh).not.toHaveProperty("cached");
    expect(fresh).toMatchObject({ content: expect.stringContaining("Fresh grounded answer") });
    expect(mockFetch).toHaveBeenCalledTimes(2);

    if (cacheTtlMinutes === 0) {
      await expect(currentTool?.execute({ query })).resolves.not.toHaveProperty("cached");
      expect(mockFetch).toHaveBeenCalledTimes(3);
      await expect(cachedTool?.execute({ query })).resolves.toMatchObject({
        cached: true,
        content: expect.stringContaining("Original grounded answer"),
      });
      expect(mockFetch).toHaveBeenCalledTimes(3);
    } else {
      await expect(currentTool?.execute({ query })).resolves.toEqual({ ...fresh, cached: true });
      expect(mockFetch).toHaveBeenCalledTimes(2);
    }
  });

  it("does not partition cached results by overwritten provider-owned headers", async () => {
    const mockFetch = installGeminiFetch();

    await createGeminiToolWithHeaders({ "X-Goog-Api-Key": "operator-one" })?.execute({
      query: "OpenClaw provider-owned header cache",
    });
    await createGeminiToolWithHeaders({ "x-goog-api-key": "operator-two" })?.execute({
      query: "OpenClaw provider-owned header cache",
    });

    const postCalls = postedCalls(mockFetch);
    expect(postCalls).toHaveLength(1);
    expect(getFetchHeaders(mockFetch)["x-goog-api-key"]).toBe("AIza-plugin-test");
  });

  it("normalizes case collisions before sending and partitioning the cache", async () => {
    const mockFetch = installGeminiFetch();

    await createGeminiToolWithHeaders({
      "X-Routing-Target": "stale",
      "x-routing-target": "production",
    })?.execute({ query: "OpenClaw case-colliding header cache" });
    await createGeminiToolWithHeaders({ "X-Routing-Target": "production" })?.execute({
      query: "OpenClaw case-colliding header cache",
    });

    const postCalls = postedCalls(mockFetch);
    expect(postCalls).toHaveLength(1);
    expect(getFetchHeaders(mockFetch)["x-routing-target"]).toBe("production");
  });

  it("preserves legal empty literal header values", async () => {
    const mockFetch = installGeminiFetch();
    const tool = createGeminiToolWithHeaders({ "X-Optional-Metadata": " \t " });

    await tool?.execute({ query: "OpenClaw empty operator header" });

    expect(getFetchHeaders(mockFetch)["x-optional-metadata"]).toBe("");
  });

  it("rejects malformed operator headers before sending a request", async () => {
    const mockFetch = installGeminiFetch();
    const tool = createGeminiToolWithHeaders({ "Bad Header": "value" });

    await expect(tool?.execute({ query: "OpenClaw malformed header" })).rejects.toThrow(
      'plugins.entries.google.config.webSearch.headers["Bad Header"] is not a valid HTTP header',
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it.each(["Connection", "Content-Length"])(
    "rejects reserved or framing operator header %s before fetch",
    async (name) => {
      const mockFetch = installGeminiFetch();
      const tool = createGeminiToolWithHeaders({ [name]: "configured-value" });

      await expect(tool?.execute({ query: `OpenClaw rejects ${name}` })).rejects.toThrow(
        `plugins.entries.google.config.webSearch.headers["${name}"] uses a reserved or framing HTTP header`,
      );
      expect(mockFetch).not.toHaveBeenCalled();
    },
  );

  it("keeps unresolved explicit header SecretRefs strict", async () => {
    const mockFetch = installGeminiFetch();
    const tool = createGeminiToolWithHeaders({
      "X-Gateway-Token": {
        source: "env",
        provider: "default",
        id: "GEMINI_GATEWAY_TOKEN",
      },
    });

    await expect(
      tool?.execute({ query: "OpenClaw unresolved header SecretRef" }),
    ).rejects.toMatchObject({
      name: "UnresolvedSecretInputError",
      path: 'plugins.entries.google.config.webSearch.headers["X-Gateway-Token"]',
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("accepts Gemini success JSON with empty grounding metadata", async () => {
    installGeminiFetch(geminiAnswer("Today's date is Sunday, June 7, 2026."));
    const tool = createGeminiTool();

    const result = await tool?.execute({ query: "current date today" });

    expect(result).toMatchObject({
      citations: [],
      model: "gemini-3.6-flash",
      provider: "gemini",
      content: expect.stringContaining("Today's date is Sunday, June 7, 2026."),
    });
  });

  it.each([
    { httpStatus: 401, embedded: false },
    { httpStatus: 403, embedded: false },
    { httpStatus: 429, embedded: false },
    { httpStatus: 403, embedded: true },
  ])(
    "preserves typed status $httpStatus (embedded=$embedded)",
    async ({ httpStatus, embedded }) => {
      installGeminiFetch(
        { error: { code: httpStatus, message: "denied key=AIza-plugin-test" } },
        { status: embedded ? 200 : httpStatus },
      );
      const tool = createGeminiTool();
      await expect(
        tool?.execute({ query: `synthetic-http-${embedded}-${httpStatus}` }),
      ).rejects.toMatchObject({
        status: httpStatus,
        statusCode: httpStatus,
        message: expect.not.stringContaining("AIza-plugin-test"),
      });
    },
  );

  it.each([
    ["empty parts", candidateResponse({ content: { parts: [] }, finishReason: "STOP" }), " (STOP)"],
    [
      "missing parts",
      candidateResponse({ content: { role: "model" }, finishReason: "STOP" }),
      " (STOP)",
    ],
    ["missing content", candidateResponse({ finishReason: "STOP" }), " (STOP)"],
    [
      "nontext part",
      candidateResponse({ content: { parts: [{ functionCall: {} }] }, finishReason: "STOP" }),
      " (STOP)",
    ],
    ["empty candidates", { candidates: [] }, ""],
    ["missing candidates", {}, ""],
    ["blocked prompt", { promptFeedback: { blockReason: "SAFETY" } }, " (SAFETY)"],
    ["blank reason", candidateResponse({ finishReason: "  " }), ""],
  ])(
    "reports no final answer for %s without inventing search results",
    async (_name, body, reason) => {
      installGeminiFetch(body);
      const tool = createGeminiToolWithHeaders({});

      await expect(tool?.execute({ query: "OpenClaw empty answer" })).rejects.toThrow(
        `Gemini search returned no final answer${reason}.`,
      );
    },
  );

  it.each([
    ["JSON syntax", "{ nope"],
    ["array root", []],
    ["non-array candidates", { candidates: {} }],
    ["null candidate", candidateResponse(null)],
    ["non-record content", candidateResponse({ content: "invalid" })],
    ["null part", candidateResponse({ content: { parts: [null] } })],
    ["non-string part text", candidateResponse({ content: { parts: [{ text: 7 }] } })],
    ["non-array parts", candidateResponse({ content: { parts: {} } })],
    ["non-record prompt feedback", { promptFeedback: [] }],
    ["non-string block reason", { promptFeedback: { blockReason: {} } }],
    ["non-string finish reason", candidateResponse({ finishReason: 1 })],
    ["non-record grounding metadata", candidateResponse({ groundingMetadata: [] })],
    [
      "non-array grounding chunks",
      candidateResponse({ groundingMetadata: { groundingChunks: {} } }),
    ],
    ["non-record error", { error: "invalid" }],
  ])("keeps malformed %s distinct from an absent answer", async (_name, body) => {
    installGeminiResponse(typeof body === "string" ? body : JSON.stringify(body));
    const tool = createGeminiToolWithHeaders({});

    await expect(tool?.execute({ query: "OpenClaw malformed answer" })).rejects.toThrow(
      "Gemini API error: malformed JSON response",
    );
  });

  it("bounds the provider reason in an empty-answer diagnostic", async () => {
    installGeminiFetch({ candidates: [{ finishReason: "X".repeat(1_000) }] });
    const tool = createGeminiToolWithHeaders({});

    await expect(tool?.execute({ query: "OpenClaw bounded reason" })).rejects.toThrow(
      `Gemini search returned no final answer (${"X".repeat(119)}…).`,
    );
  });

  it("preserves text-bearing partial answers with malformed sibling parts", async () => {
    const parts = [null, { text: 7 }, { text: "Partial answer" }];
    installGeminiFetch({
      candidates: [{ content: { parts }, finishReason: "MAX_TOKENS" }],
    });
    const tool = createGeminiToolWithHeaders({});

    await expect(
      tool?.execute({ query: `OpenClaw partial answer with ${parts.length} parts` }),
    ).resolves.toMatchObject({
      content: expect.stringContaining("Partial answer"),
    });
  });

  it("does not contact Gemini for an already-cancelled search", async () => {
    const mockFetch = installGeminiFetch();
    const controller = new AbortController();
    const reason = new Error("Gemini search cancelled before billing");
    controller.abort(reason);
    const tool = createGeminiTool();

    await expect(
      tool?.execute({ query: "OpenClaw cancelled docs" }, { signal: controller.signal }),
    ).rejects.toBe(reason);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("does not cache a Gemini result completed after caller cancellation", async () => {
    const controller = new AbortController();
    const reason = new Error("Gemini search cancelled after response");
    const mockFetch = installGeminiFetch();
    mockFetch.mockImplementationOnce(async () => {
      controller.abort(reason);
      return new Response(
        JSON.stringify(
          geminiAnswer("Cancelled grounded answer", {
            groundingChunks: [{ web: { uri: "https://example.com/cancelled" } }],
          }),
        ),
      );
    });
    const tool = createGeminiTool();
    const query = "OpenClaw late-cancel Gemini cache";

    await expect(tool?.execute({ query }, { signal: controller.signal })).rejects.toBe(reason);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    await tool?.execute({ query });

    const postCalls = postedCalls(mockFetch);
    expect(postCalls).toHaveLength(2);
  });

  it("cancels active citation requests without starting another batch", async () => {
    const controller = new AbortController();
    const reason = new Error("Gemini search cancelled during citation resolution");
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const redirects: RequestInit[] = [];
    const body = JSON.stringify(
      geminiAnswer("Grounded answer", {
        groundingChunks: Array.from({ length: 25 }, (_, index) => ({
          web: { uri: `https://example.com/source-${index}` },
        })),
      }),
    );
    const mockFetch = installGeminiResponse(body);
    mockFetch.mockImplementation(async (_input, init) => {
      if (init?.method !== "HEAD") {
        return new Response(body);
      }
      redirects.push(init);
      if (redirects.length === 10) {
        started.resolve();
      }
      await release.promise;
      init.signal?.throwIfAborted();
      return new Response(null);
    });
    const tool = createGeminiTool();
    const query = "OpenClaw cancel citation batch";
    const result = expect(tool?.execute({ query }, { signal: controller.signal })).rejects.toBe(
      reason,
    );
    try {
      await started.promise;
      controller.abort(reason);
    } finally {
      release.resolve();
    }
    await result;
    expect(redirects).toHaveLength(10);
    expect(redirects.every((init) => init.signal?.aborted)).toBe(true);

    await tool?.execute({ query });
    expect(postedCalls(mockFetch)).toHaveLength(2);
    expect(redirects).toHaveLength(35);
  });

  it.each([
    ["provider key fallback", undefined, {}, "AIza-provider-test"],
    [
      "plugin key precedence",
      "AIza-env-test",
      createGeminiToolOptions().config,
      "AIza-plugin-test",
    ],
  ] as const)("resolves %s", async (label, envKey, config, expectedKey) => {
    await withEnvAsync({ GEMINI_API_KEY: envKey }, async () => {
      const mockFetch = installGeminiFetch();
      const tool = createGeminiWebSearchProvider().createTool({
        config: withGoogleModel(config, { apiKey: "AIza-provider-test" }),
        searchConfig: { provider: "gemini" },
      });
      await tool?.execute({ query: `OpenClaw ${label}` });
      expect(getFetchHeaders(mockFetch)["x-goog-api-key"]).toBe(expectedKey);
      expect(getFetchHeaders(mockFetch)["x-goog-api-client"]).toMatch(/^openclaw\//u);
    });
  });

  it.each([undefined, "https://generativelanguage.googleapis.com/plugin/v1beta/"])(
    "uses plugin baseUrl %s ahead of the provider fallback",
    async (baseUrl) => {
      const mockFetch = installGeminiFetch();
      const tool = createGeminiWebSearchProvider().createTool({
        config: withGoogleModel(createGeminiToolOptions({ baseUrl }).config, {
          baseUrl: "https://generativelanguage.googleapis.com/provider/v1beta/",
        }),
        searchConfig: { provider: "gemini" },
      });
      await tool?.execute({ query: `OpenClaw baseUrl ${baseUrl}` });
      expect(getGeminiFetchUrl(mockFetch)).toBe(
        `${baseUrl ?? "https://generativelanguage.googleapis.com/provider/v1beta/"}models/gemini-3.6-flash:generateContent`,
      );
    },
  );

  it("partitions Gemini cache entries for soft day freshness, hard week freshness, and no freshness", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-04-15T12:00:00.123Z"));
    const mockFetch = installGeminiFetch();
    const tool = createGeminiTool();

    await tool?.execute({ query: "same query cache partition", freshness: "pd" });
    await tool?.execute({ query: "same query cache partition", freshness: "week" });
    await tool?.execute({ query: "same query cache partition" });

    const postCalls = postedCalls(mockFetch);
    expect(postCalls).toHaveLength(3);
    const firstBody = parseGeminiFetchBody(mockFetch, 0);
    const secondBody = parseGeminiFetchBody(mockFetch, 1);
    const thirdBody = parseGeminiFetchBody(mockFetch, 2);
    expect(firstBody.tools?.[0]?.google_search?.timeRangeFilter).toBeUndefined();
    expect(firstBody.contents?.[0]?.parts?.[0]?.text).toContain(
      "Prioritize web sources published in the last 24 hours.",
    );
    expect(secondBody.tools?.[0]?.google_search?.timeRangeFilter).toEqual({
      startTime: "2026-04-08T12:00:00Z",
      endTime: "2026-04-15T12:00:00Z",
    });
    expect(secondBody.contents?.[0]?.parts?.[0]?.text).toBe("same query cache partition");
    expect(thirdBody.tools?.[0]?.google_search?.timeRangeFilter).toBeUndefined();
    expect(thirdBody.contents?.[0]?.parts?.[0]?.text).toBe("same query cache partition");
  });

  it.each([
    {
      label: "relative freshness",
      filter: { freshness: "week" },
      equivalentFilter: { freshness: "pw" },
      distinctFilter: { freshness: "month" },
      initialTimeRange: {
        startTime: "2026-04-08T12:00:00Z",
        endTime: "2026-04-15T12:00:00Z",
      },
    },
    {
      label: "open-ended date ranges",
      filter: { date_after: "2026-04-01" },
      equivalentFilter: { date_after: "2026-04-01" },
      distinctFilter: { date_after: "2026-04-02" },
      initialTimeRange: {
        startTime: "2026-04-01T00:00:00Z",
        endTime: "2026-04-15T12:00:00Z",
      },
    },
  ])(
    "reuses Gemini $label cache entries as the clock advances without merging distinct filters",
    async ({ label, filter, equivalentFilter, distinctFilter, initialTimeRange }) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-04-15T12:00:00.123Z"));
      const mockFetch = installGeminiFetch();
      const tool = createGeminiToolWithHeaders({});
      const query = `unique Gemini ${label} moving-clock cache regression`;

      await tool?.execute({ query, ...filter });
      vi.setSystemTime(new Date("2026-04-15T12:00:02.123Z"));
      const cached = await tool?.execute({ query, ...equivalentFilter });

      expect(cached).toMatchObject({ cached: true });
      expect(parseGeminiFetchBody(mockFetch).tools?.[0]?.google_search?.timeRangeFilter).toEqual(
        initialTimeRange,
      );

      await tool?.execute({ query, ...distinctFilter });
      const postCalls = postedCalls(mockFetch);
      expect(postCalls).toHaveLength(2);
    },
  );

  it("passes date ranges to Gemini Google Search grounding", async () => {
    const mockFetch = installGeminiFetch();
    const tool = createGeminiTool();

    await tool?.execute({
      query: "OpenClaw release notes",
      date_after: "2026-04-01",
      date_before: "2026-04-30",
    });

    const body = parseGeminiFetchBody(mockFetch);
    expect(body.tools?.[0]?.google_search?.timeRangeFilter).toEqual({
      startTime: "2026-04-01T00:00:00Z",
      endTime: "2026-05-01T00:00:00Z",
    });
  });

  it("returns validation errors for invalid Gemini time filters before fetch", async () => {
    const mockFetch = installGeminiFetch();
    const tool = createGeminiTool();

    await expect(
      tool?.execute({
        query: "OpenClaw release notes",
        freshness: "week",
        date_after: "2026-04-01",
      }),
    ).resolves.toEqual({
      docs: "https://docs.openclaw.ai/tools/web",
      error: "conflicting_time_filters",
      message:
        "freshness and date_after/date_before cannot be used together. Use either freshness (day/week/month/year) or a date range (date_after/date_before), not both.",
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe("Google plan grounding", () => {
  const planAuth = (profileId = "google:search-plan", token = "synthetic-plan-token") => ({
    apiKey: JSON.stringify({ token }),
    profileId,
    accountId: "synthetic-google-account",
    source: `oauth:${profileId}`,
    mode: "oauth" as const,
  });
  const response = {
    status: "completed",
    steps: [
      { type: "thought", content: [{ text: "Private reasoning" }] },
      {
        type: "model_output",
        content: [
          {
            type: "text",
            text: "Superseded draft answer",
            annotations: [
              { type: "url_citation", url: "https://example.com/draft", title: "Draft" },
            ],
          },
        ],
      },
      { type: "google_search_call", arguments: { queries: ["OpenClaw news"] } },
      {
        type: "model_output",
        content: [
          {
            type: "text",
            text: "Grounded plan answer",
            annotations: [{ type: "url_citation", url: "https://example.com/news", title: "News" }],
          },
        ],
      },
    ],
  };
  beforeEach(() => {
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("GOOGLE_API_KEY", "");
    vi.spyOn(providerAuthRuntime, "resolveApiKeyForProvider").mockResolvedValue(planAuth());
  });

  it.each([
    [undefined, "gemini-4-hydrogen"],
    ["gemini-3.6-flash", "gemini-4-hydrogen"],
    ["gemini-4-neon", "gemini-4-neon"],
  ])("searches over the plan with configured model %s", async (model, expected) => {
    const fetch = installGeminiFetch(response);
    const tool = createGeminiTool(
      {
        apiKey: undefined,
        model,
        headers: {
          Authorization: "operator-bearer",
          "X-Goog-User-Project": "operator-billing",
          DPoP: "operator-proof",
          "User-Agent": "operator-agent",
          "X-Trace": "keep",
        },
      },
      { cacheTtlMinutes: 0 },
    );
    const result = await tool?.execute({ query: "OpenClaw news", freshness: "pd" });
    expect(result).toMatchObject({
      provider: "gemini",
      model: expected,
      content: expect.stringContaining("Grounded plan answer"),
      citations: [{ url: "https://example.com/news", title: "News" }],
    });
    expect(result?.content).not.toContain("Private reasoning");
    expect(result?.content).not.toContain("Superseded draft answer");
    expect(getGeminiFetchUrl(fetch)).toBe(
      "https://generativelanguage.googleapis.com/v1beta/interactions:createPerUserQuota",
    );
    expect(parseGeminiFetchBody(fetch)).toEqual({
      model: expected,
      input: expect.stringContaining("Prioritize web sources published in the last 24 hours."),
      tools: [{ type: "google_search" }],
      generation_config: {
        thinking_level: "low",
      },
      stream: false,
      store: false,
    });
    const headers = getFetchHeaders(fetch);
    expect(headers.authorization).toBe("Bearer synthetic-plan-token");
    expect(headers["user-agent"]).toMatch(/^openclaw\//);
    expect(headers["x-trace"]).toBe("keep");
    for (const name of ["x-goog-api-key", "x-goog-user-project", "dpop"]) {
      expect(headers).not.toHaveProperty(name);
    }
  });

  it("uses a raw OAuth access token for plan search", async () => {
    vi.mocked(providerAuthRuntime.resolveApiKeyForProvider).mockResolvedValue({
      ...planAuth(),
      apiKey: "synthetic-raw-token",
    });
    const fetch = installGeminiFetch(response);
    await createGeminiTool({ apiKey: undefined }, { cacheTtlMinutes: 0 })?.execute({
      query: "Raw plan token",
    });
    expect(getFetchHeaders(fetch).authorization).toBe("Bearer synthetic-raw-token");
    expect(getFetchHeaders(fetch)).not.toHaveProperty("x-goog-api-key");
  });

  it("deduplicates repeated citation annotations before resolving redirects", async () => {
    const redirectA = "https://vertexaisearch.cloud.google.com/grounding-api-redirect/dup-a";
    const redirectB = "https://vertexaisearch.cloud.google.com/grounding-api-redirect/dup-b";
    const resolveRedirect = vi
      .spyOn(providerWebSearch, "resolveCitationRedirectUrl")
      .mockImplementation(async (url) => url);
    installGeminiFetch({
      status: "completed",
      steps: [
        {
          type: "model_output",
          content: [
            {
              type: "text",
              text: "Grounded answer with repeated citations",
              annotations: [
                { type: "url_citation", url: redirectA, title: "   " },
                { type: "url_citation", url: redirectA, title: "Docs A" },
                { type: "url_citation", url: redirectB, title: "Docs B" },
                { type: "url_citation", url: redirectA, title: "Ignored later title" },
              ],
            },
          ],
        },
      ],
    });
    const result = await createGeminiTool({ apiKey: undefined }, { cacheTtlMinutes: 0 })?.execute({
      query: "Dedupe repeated plan citations",
    });
    expect(resolveRedirect).toHaveBeenCalledTimes(2);
    expect(result?.citations).toEqual([
      { url: redirectA, title: "Docs A" },
      { url: redirectB, title: "Docs B" },
    ]);
  });

  it("deduplicates citations that resolve to the same destination URL", async () => {
    const redirectA = "https://vertexaisearch.cloud.google.com/grounding-api-redirect/alias-a";
    const redirectB = "https://vertexaisearch.cloud.google.com/grounding-api-redirect/alias-b";
    const finalUrl = "https://example.com/canonical-doc";
    vi.spyOn(providerWebSearch, "resolveCitationRedirectUrl").mockResolvedValue(finalUrl);
    installGeminiFetch({
      status: "completed",
      steps: [
        {
          type: "model_output",
          content: [
            {
              type: "text",
              text: "Grounded answer with aliased redirects",
              annotations: [
                { type: "url_citation", url: redirectA },
                { type: "url_citation", url: redirectB, title: "Canonical Doc" },
              ],
            },
          ],
        },
      ],
    });
    const result = await createGeminiTool({ apiKey: undefined }, { cacheTtlMinutes: 0 })?.execute({
      query: "Dedupe resolved alias citations",
    });
    expect(result?.citations).toEqual([{ url: finalUrl, title: "Canonical Doc" }]);
  });

  it("deduplicates repeated API-key grounding chunks before resolving redirects", async () => {
    const redirectA = "https://vertexaisearch.cloud.google.com/grounding-api-redirect/key-a";
    const resolveRedirect = vi
      .spyOn(providerWebSearch, "resolveCitationRedirectUrl")
      .mockResolvedValue("https://example.com/key-doc");
    installGeminiFetch(
      geminiAnswer("Grounded key answer", {
        groundingChunks: [
          { web: { uri: redirectA, title: "  " } },
          { web: { uri: redirectA, title: "Key Doc" } },
        ],
      }),
    );
    const result = await createGeminiTool({}, { cacheTtlMinutes: 0 })?.execute({
      query: "Dedupe API-key grounding chunks",
    });
    expect(resolveRedirect).toHaveBeenCalledTimes(1);
    expect(result?.citations).toEqual([{ url: "https://example.com/key-doc", title: "Key Doc" }]);
  });

  it("rejects a malformed OAuth wrapper before sending a plan request", async () => {
    vi.mocked(providerAuthRuntime.resolveApiKeyForProvider).mockResolvedValue({
      ...planAuth(),
      apiKey: '{"token":null}',
    });
    const fetch = installGeminiFetch(response);
    await expect(
      createGeminiTool({ apiKey: undefined })?.execute({
        query: "Invalid plan wrapper",
      }),
    ).rejects.toThrow("plan sign-in is unavailable");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps a configured key on GenerateContent even with a plan sign-in", async () => {
    const fetch = installGeminiFetch();
    await createGeminiTool({}, { cacheTtlMinutes: 0 })?.execute({ query: "Key wins" });
    expect(getGeminiFetchUrl(fetch)).toContain("/models/gemini-3.6-flash:generateContent");
    expect(getFetchHeaders(fetch)["x-goog-api-key"]).toBe("AIza-plugin-test");
    expect(getFetchHeaders(fetch)).not.toHaveProperty("authorization");
    expect(providerAuthRuntime.resolveApiKeyForProvider).not.toHaveBeenCalled();
  });

  it("shares cached results across token renewal, but isolates different plan accounts", async () => {
    const fetch = installGeminiFetch(response);
    const auth = vi.mocked(providerAuthRuntime.resolveApiKeyForProvider);
    const tool = createGeminiTool({ apiKey: undefined });
    const args = { query: "unique plan identity cache regression" };
    await tool?.execute(args);
    auth.mockResolvedValue(planAuth("google:search-plan", "renewed-token"));
    await expect(tool?.execute(args)).resolves.toMatchObject({ cached: true });
    auth.mockResolvedValue(planAuth("google:other-plan", "other-token"));
    await expect(tool?.execute(args)).resolves.not.toHaveProperty("cached");
    auth.mockResolvedValue(planAuth("google:search-plan", "renewed-again"));
    await expect(tool?.execute(args)).resolves.toMatchObject({ cached: true });
    auth.mockResolvedValue({ ...planAuth(), accountId: "replacement-google-account" });
    await expect(tool?.execute(args)).resolves.not.toHaveProperty("cached");
    auth.mockResolvedValue(planAuth());
    await expect(tool?.execute(args)).resolves.toMatchObject({ cached: true });
    const otherAgent = createGeminiWebSearchProvider().createTool({
      ...createGeminiToolOptions({ apiKey: undefined }),
      agentDir: "/tmp/other-google-search-agent",
    });
    await expect(otherAgent?.execute(args)).resolves.not.toHaveProperty("cached");
    expect(postedCalls(fetch)).toHaveLength(4);
  });

  it("does not reuse plan results without a stable account identity", async () => {
    const fetch = installGeminiFetch(response);
    vi.mocked(providerAuthRuntime.resolveApiKeyForProvider).mockResolvedValue({
      ...planAuth(),
      accountId: undefined,
    });
    const tool = createGeminiTool({ apiKey: undefined });
    const args = { query: "Plan search with imported account metadata missing" };
    await tool?.execute(args);
    await tool?.execute(args);
    expect(postedCalls(fetch)).toHaveLength(2);
  });

  it.each([
    { freshness: "week" },
    { freshness: "month" },
    { freshness: "year" },
    { date_after: "2026-01-01" },
    { date_before: "2026-12-01" },
  ])("rejects unsupported hard plan date filters without paying for a search: %j", async (args) => {
    const fetch = installGeminiFetch(response);
    const tool = createGeminiTool({ apiKey: undefined });
    await expect(tool?.execute({ query: "News", ...args })).resolves.toMatchObject({
      error: expect.stringMatching(/^unsupported_/),
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not retry plan search with a non-OAuth credential", async () => {
    const fetch = installGeminiFetch(response);
    fetch.mockResolvedValueOnce(
      Response.json({ error: { message: "Expired access token" } }, { status: 401 }),
    );
    vi.mocked(providerAuthRuntime.resolveApiKeyForProvider)
      .mockResolvedValueOnce(planAuth())
      .mockResolvedValueOnce({ ...planAuth(), mode: "api-key", apiKey: "synthetic-key" });
    const tool = createGeminiTool({ apiKey: undefined }, { cacheTtlMinutes: 0 });
    await expect(tool?.execute({ query: "Plan credential changed" })).rejects.toThrow();
    expect(postedCalls(fetch)).toHaveLength(1);
  });

  it("renews a rejected plan token through the auth owner and retries the same search", async () => {
    const fetch = installGeminiFetch(response);
    fetch.mockResolvedValueOnce(
      Response.json({ error: { message: "Expired access token" } }, { status: 401 }),
    );
    vi.mocked(providerAuthRuntime.resolveApiKeyForProvider)
      .mockResolvedValueOnce(planAuth())
      .mockResolvedValueOnce(planAuth("google:search-plan", "fresh-token"));
    const tool = createGeminiTool({ apiKey: undefined }, { cacheTtlMinutes: 0 });
    await expect(
      tool?.execute(
        { query: "Search after token expiry" },
        {
          modelSelection: {
            provider: "google",
            model: "gemini-4-neon",
            authProfileId: "google:search-plan",
          },
        },
      ),
    ).resolves.toMatchObject({
      citations: [{ url: "https://example.com/news", title: "News" }],
    });
    const requests = postedCalls(fetch);
    expect(requests).toHaveLength(2);
    expect(new Headers(requests[1]?.[1]?.headers).get("authorization")).toBe("Bearer fresh-token");
    expect(parseGeminiFetchBody(fetch, 1)).toEqual(parseGeminiFetchBody(fetch));
    expect(providerAuthRuntime.resolveApiKeyForProvider).toHaveBeenLastCalledWith(
      expect.objectContaining({
        capability: "web-search",
        profileId: "google:search-plan",
        lockedProfile: true,
        forceRefresh: true,
      }),
    );
  });

  it.each([
    [
      400,
      {
        code: "invalid_request",
        message: "Model gemini-4-hydrogen is not supported for per-user quota requests.",
      },
      "google_plan_not_on_plan",
      "isn't included",
    ],
    [
      400,
      { code: "failed_precondition", message: "User location is not supported" },
      "google_plan_region_unsupported",
      "region",
    ],
    [
      429,
      { message: "Google AI Ultra monthly allowance limit reached" },
      "google_plan_allowance_exhausted",
      "allowance",
    ],
    [
      403,
      { message: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" },
      "google_plan_scope_missing",
      "Sign in again",
    ],
    [403, { message: "SERVICE_DISABLED" }, "google_plan_client_disabled", "API key"],
    [403, { message: "OAuth client is not authorized" }, "google_plan_client_disabled", "API key"],
    [
      403,
      { message: "Propagation of the new permission may take a few minutes." },
      "google_plan_permission_propagating",
      "few minutes",
    ],
  ])(
    "preserves plan error cause and recovery for HTTP %s (%s)",
    async (status, error, code, text) => {
      installGeminiFetch({ error }, { status });
      const tool = createGeminiTool(
        { apiKey: undefined, headers: { "X-Proxy-Auth": "Key OAuth client" } },
        { cacheTtlMinutes: 0 },
      );
      await expect(tool?.execute({ query: "Plan error recovery" })).rejects.toMatchObject({
        status,
        code,
        message: expect.stringContaining(text),
      });
    },
  );

  it.each([
    { status: "failed", steps: [] },
    { status: "completed", steps: [] },
    { status: "completed", steps: "malformed" },
  ])("does not cache unsuccessful plan searches: %j", async (body) => {
    const fetch = installGeminiFetch(body);
    const tool = createGeminiTool({ apiKey: undefined });
    const args = { query: `Unsuccessful plan search ${JSON.stringify(body)}` };
    await expect(tool?.execute(args)).rejects.toThrow();
    fetch.mockImplementation(async () => Response.json(response));
    await expect(tool?.execute(args)).resolves.toMatchObject({
      content: expect.stringContaining("Grounded plan answer"),
      citations: [{ url: "https://example.com/news", title: "News" }],
    });
    expect(postedCalls(fetch)).toHaveLength(2);
  });
});
