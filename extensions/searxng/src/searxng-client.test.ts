import type { LookupAddress, LookupAllOptions } from "node:dns";
import dns from "node:dns/promises";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { installPinnedHostnameTestHooks } from "openclaw/plugin-sdk/test-media-understanding";
import { afterEach, expect, it, vi } from "vitest";
import { runSearxngSearch } from "./searxng-client.js";

installPinnedHostnameTestHooks();
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const baseUrl = "http://127.0.0.1:8888";
const requestUrl = `${baseUrl}/search?q=openclaw&format=json`;
function searchConfig(endpoint: unknown, categories?: string, language?: string) {
  const webSearch = { baseUrl: endpoint, categories, language };
  return { plugins: { entries: { searxng: { config: { webSearch } } } } };
}

function search(params: Partial<Parameters<typeof runSearxngSearch>[0]> = {}) {
  params.config ??= searchConfig(baseUrl);
  params.config.tools = { web: { search: { cacheTtlMinutes: 0 } } };
  return runSearxngSearch({ query: "openclaw", ...params });
}

function mockFetch(...bodies: (Response | unknown[])[]) {
  const fetch = vi.spyOn(globalThis, "fetch");
  for (const body of bodies) {
    fetch.mockResolvedValueOnce(body instanceof Response ? body : Response.json({ results: body }));
  }
  return fetch;
}

function expectRequests(fetch: ReturnType<typeof mockFetch>, ...urls: string[]) {
  expect(fetch.mock.calls).toEqual(urls.map((url) => [url, expect.anything()]));
}

function row(path: string, fields: Record<string, unknown> = {}) {
  return { title: path, url: `https://example.com/${path}`, ...fields };
}

const envRef = { source: "env", provider: "default", id: "SEARXNG_BASE_URL" };

it.each([
  ["http://localhost:8888/", "http://localhost:8888", searchConfig(envRef)],
  ["https://search.local/searxng///", "https://search.local/searxng", {}],
] as const)("resolves endpoint %s", async (endpoint, target, config) => {
  vi.stubEnv("SEARXNG_BASE_URL", endpoint);
  const fetch = mockFetch([]);
  await search({ config, categories: "general" });
  expectRequests(fetch, `${target}/search?q=openclaw&format=json&categories=general`);
});

const blockedConfig: OpenClawConfig = {
  ...searchConfig({ ...envRef, provider: "restricted" }),
  secrets: { providers: { restricted: { source: "env", allowlist: [] } } },
};
it.each([
  [{}, "", "SearXNG base URL is not configured."],
  [blockedConfig, "https://ambient.example/", "SearXNG base URL is not configured."],
  [searchConfig("http://example.com"), "", "must target a trusted private or loopback host"],
] as const)("rejects unsafe or missing config %j", async (config, ambient, error) => {
  vi.stubEnv("SEARXNG_BASE_URL", ambient);
  const fetch = mockFetch([]);
  await expect(search({ config })).rejects.toThrow(error);
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  [{ country: "DE" }, "unsupported_country"],
  [{ freshness: "week" }, "unsupported_freshness"],
  [{ date_after: "2026-01-01" }, "unsupported_date_filter"],
] as const)(
  "reports unsupported filter %j instead of searching unfiltered",
  async (filter, error) => {
    const fetch = mockFetch([]);
    await expect(search({ ...filter })).resolves.toMatchObject({ error });
    expect(fetch).not.toHaveBeenCalled();
  },
);

it("builds the configured request and normalizes, filters, and caps its results", async () => {
  const fetch = mockFetch([
    row("cat", {
      content: "Meow",
      img_src: "https://img.test/cat.jpg",
      publishedDate: "2026-11-27T09:15:00",
    }),
    row("bad-title", { title: { text: "bad" } }),
    row("bad-url", { url: 3 }),
    row("text", { content: { text: "bad" } }),
    row("capped"),
  ]);

  const config = searchConfig(`${baseUrl}/search/`, "general,news", "en");
  expect(await search({ config, count: 2 })).toMatchObject({
    count: 2,
    results: [
      {
        url: "https://example.com/cat",
        title: expect.stringContaining("cat"),
        snippet: expect.stringContaining("Meow"),
        img_src: "https://img.test/cat.jpg",
        published: "2026-11-27T09:15:00",
        siteName: "example.com",
      },
      { url: "https://example.com/text" },
    ],
  });
  expectRequests(fetch, `${requestUrl}&categories=general%2Cnews&language=en`);
});

it("retries an empty category search with general results", async () => {
  const fetch = mockFetch([], [row("rain")]);
  const result = await search({ categories: "weather,news" });

  const urls = ["weather%2Cnews", "general"].map((v) => `${requestUrl}&categories=${v}`);
  expectRequests(fetch, ...urls);
  expect(result).toMatchObject({ count: 1, results: [{ url: "https://example.com/rain" }] });
});

it.each([
  { reason: "timeout", hasHits: false },
  { reason: "délai dépassé", hasHits: false },
  { reason: "délai dépassé", hasHits: true },
  { reason: "timeout", hasHits: true },
])("preserves a category timeout unless general returns hits %j", async ({ reason, hasHits }) => {
  const fetch = mockFetch(
    Response.json({ results: [], unresponsive_engines: [["news-engine", reason]] }),
    hasHits ? [row("report")] : [],
  );
  const result = search({ categories: "news" });
  if (hasHits) {
    await expect(result).resolves.toMatchObject({
      results: [{ url: "https://example.com/report" }],
    });
  } else {
    await expect(result).rejects.toMatchObject({
      name: "TimeoutError",
      message: expect.stringContaining(`news-engine (${reason})`),
    });
  }
  expectRequests(fetch, `${requestUrl}&categories=news`, `${requestUrl}&categories=general`);
});

it("caches an empty general fallback after a non-timeout category error", async () => {
  const fetch = mockFetch(
    Response.json({ results: [], unresponsive_engines: [["news-engine", "access denied"]] }),
    [],
  );
  const params = { config: searchConfig(baseUrl), query: "empty fallback", categories: "news" };
  await expect(runSearxngSearch(params)).resolves.toMatchObject({ count: 0, results: [] });
  await expect(runSearxngSearch(params)).resolves.toMatchObject({ cached: true, results: [] });
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("reports both failed engines when general is blocked after a category timeout", async () => {
  mockFetch(
    Response.json({ results: [], unresponsive_engines: [["news-engine", "timeout"]] }),
    Response.json({ results: [], unresponsive_engines: [["general-engine", "access denied"]] }),
  );
  await expect(search({ categories: "news" })).rejects.toMatchObject({
    name: "TimeoutError",
    message: expect.stringContaining("news-engine (timeout), general-engine (access denied)"),
  });
});

it("preserves the upstream HTTP error status", async () => {
  mockFetch(new Response("upstream rejected search", { status: 429 }));
  await expect(search()).rejects.toMatchObject({ status: 429, statusCode: 429 });
});

it("rejects invalid, incomplete, and failed-engine responses", async () => {
  const fetch = mockFetch(new Response("{"));
  await expect(search()).rejects.toThrow("SearXNG returned invalid JSON.");

  let pulls = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulls++ === 0) {
        return controller.enqueue(new TextEncoder().encode("partial"));
      }
      controller.error(new Error("stream reset"));
    },
  });
  fetch.mockResolvedValueOnce(new Response(stream));
  await expect(search()).rejects.toThrow("SearXNG response incomplete after 7 bytes.");
});

it.each([
  ["timeout", "TimeoutError"],
  ["délai dépassé", "TimeoutError"],
  ["Zeitüberschreitung", "TimeoutError"],
  ["超时", "TimeoutError"],
  ["accès refusé", "Error"],
  ["access denied", "Error"],
])("preserves the failed engine reason %s", async (reason, name) => {
  mockFetch(Response.json({ results: [], unresponsive_engines: [["engine", reason]] }));
  await expect(search()).rejects.toMatchObject({
    name,
    message: expect.stringContaining(`engine (${reason})`),
  });
});

it.each([
  ["example.com", "127.0.0.1", false],
  ["internal", "127.0.0.1", false],
  ["internal", "search.internal", true],
] as const)("gates redirects from search.%s to %s", async (host, redirectHost, allowed) => {
  const redirect = `https://${redirectHost}/search`;
  const fetch = mockFetch(Response.redirect(redirect), [row("local")]);
  const endpoint = `https://search.${host}/searxng`;
  const pending = search({ config: searchConfig(endpoint) });
  if (allowed) {
    await expect(pending).resolves.toMatchObject({ count: 1 });
  } else {
    await expect(pending).rejects.toMatchObject({ name: "SsrFBlockedError" });
  }
  expect(fetch).toHaveBeenCalledTimes(allowed ? 2 : 1);
});

it.each([
  { protocol: "http", mode: "cancel" },
  { protocol: "https", mode: "cancel" },
  { protocol: "http", mode: "timeout" },
  { protocol: "https", mode: "timeout" },
] as const)(
  "stops waiting on stalled $protocol preflight DNS on $mode without starting HTTP",
  async ({ protocol, mode }) => {
    vi.restoreAllMocks();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const privateAddresses: LookupAddress[] = [{ address: "10.20.30.40", family: 4 }];
    const pendingLookup = createDeferred<LookupAddress[]>();
    const lookupEntered = createDeferred<void>();
    const lookupModule: {
      lookup: (hostname: string, options: LookupAllOptions) => Promise<LookupAddress[]>;
    } = dns;
    const lookupSpy = vi.spyOn(lookupModule, "lookup");
    lookupSpy.mockImplementationOnce(async () => {
      lookupEntered.resolve();
      return await pendingLookup.promise;
    });

    const fetch = mockFetch([row("after-dns")]);
    const config: OpenClawConfig = {
      ...searchConfig(`${protocol}://search.example.test`),
      tools: { web: { search: { cacheTtlMinutes: 0, timeoutSeconds: 1 } } },
    };
    const controller = new AbortController();
    const abortReason = new Error("caller canceled during preflight DNS");
    const pending = runSearxngSearch({
      config,
      query: `preflight-${protocol}-${mode}`,
      signal: controller.signal,
    });
    const settled = pending.then(
      (value) => ({ status: "fulfilled" as const, value }),
      (error: unknown) => ({ status: "rejected" as const, error }),
    );

    await lookupEntered.promise;
    if (mode === "cancel") {
      controller.abort(abortReason);
    } else {
      await vi.advanceTimersByTimeAsync(1_000);
    }

    const outcome = await settled;
    expect(outcome).toEqual({
      status: "rejected",
      error: mode === "timeout" ? expect.objectContaining({ name: "TimeoutError" }) : abortReason,
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    pendingLookup.resolve(privateAddresses);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).not.toHaveBeenCalled();
  },
);
