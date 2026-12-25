import { Value } from "typebox/value";
import { afterEach, expect, it, vi } from "vitest";
import { PluginDiscoveryDetailSchema } from "../../packages/gateway-protocol/src/schema/plugins.js";
import { joinClawHubPluginDetail } from "../plugins/catalog-discovery.js";
import { jsonResponse } from "../test-helpers/http.js";
import { withEnvAsync } from "../test-utils/env.js";
import {
  fetchClawHubPluginCatalog,
  fetchClawHubPluginCategories,
  fetchClawHubPluginOverview,
  fetchClawHubPluginVersionCategories,
  fetchClawHubPluginDetail,
} from "./clawhub-plugin-catalog.js";
import { captureClawHubJson as mockResponse } from "./clawhub.test-support.js";

const registry = { baseUrl: "https://example.com" };
const remotePlugin = {
  name: "memory-plus",
  displayName: "Memory Plus",
  family: "code-plugin",
  isOfficial: false,
  summary: "Long-term memory",
  ownerHandle: "alice",
  categories: ["memory"],
  latestVersion: "1.2.3",
  runtimeId: "memory-plus",
  ownerImage: "https://cdn.example.com/alice.png",
  icon: `/api/v1/skill-icons/${"a".repeat(64)}`,
  stats: { downloads: 42, installs: 7 },
};

const remoteCategory = {
  slug: "models",
  label: "Models",
  description: "Model providers.",
  icon: "brain",
  order: 1,
};

async function catalog(
  options: Parameters<typeof fetchClawHubPluginCatalog>[0],
  response: unknown,
) {
  const fetchImpl = mockResponse(response);
  const result = await fetchClawHubPluginCatalog({ ...registry, ...options });
  return { result, url: fetchImpl.url() };
}

function readCategories(categories: unknown[]) {
  mockResponse({ categories });
  return fetchClawHubPluginCategories(registry);
}

function readDetail(value: Record<string, unknown>, version?: string) {
  mockResponse({ package: remotePlugin, versions: { items: [] }, ...value });
  return fetchClawHubPluginDetail({
    ...registry,
    packageName: "memory-plus",
    version,
    skipAuth: true,
  });
}

function joinDetail(remote: Awaited<ReturnType<typeof fetchClawHubPluginDetail>>) {
  return joinClawHubPluginDetail({
    remote,
    local: { plugins: [], diagnostics: [], mutationAllowed: true },
  }).detail;
}

afterEach(() => vi.restoreAllMocks());

it.each([false, true])(
  "attributes searches and retries only unrecorded requests: telemetry disabled=%s",
  async (disabled) => {
    await withEnvAsync({ CLAWHUB_DISABLE_TELEMETRY: String(disabled) }, async () => {
      const fetchImpl = vi
        .fn(async (_input: string | URL | Request) =>
          jsonResponse({
            results: [{ score: 9, package: { ...remotePlugin, capabilities: ["tools"] } }],
          }),
        )
        .mockRejectedValueOnce(new TypeError("fetch failed"));
      vi.spyOn(globalThis, "fetch").mockImplementation(fetchImpl);
      const result = fetchClawHubPluginCatalog({
        ...registry,
        query: "memory",
        searchSource: "openclaw-control-ui",
        category: "memory",
        capabilities: "tools",
        limit: 5,
      });
      if (disabled) {
        await expect(result).resolves.toMatchObject({ items: [{ packageName: "memory-plus" }] });
        expect(fetchImpl).toHaveBeenCalledTimes(2);
      } else {
        await expect(result).rejects.toThrow("fetch failed");
        expect(fetchImpl).toHaveBeenCalledOnce();
      }
      const input = fetchImpl.mock.calls[0]?.[0];
      if (!input) {
        throw new Error("Expected a catalog request");
      }
      const url = new URL(input instanceof Request ? input.url : input);
      expect(url.pathname).toBe("/api/v1/plugins/search");
      expect(Object.fromEntries(url.searchParams)).toEqual({
        q: "memory",
        category: "memory",
        capabilities: "tools",
        limit: "5",
        ...(disabled ? {} : { searchSource: "openclaw-control-ui" }),
      });
    });
  },
);

it.each([
  ["overview", fetchClawHubPluginOverview],
  ["categories", fetchClawHubPluginCategories],
  [
    "curated category",
    (options: Parameters<typeof fetchClawHubPluginOverview>[0]) =>
      fetchClawHubPluginCatalog({ ...options, category: "channels" }),
  ],
])("public %s omits ambient auth unless requested", async (_name, read) => {
  await withEnvAsync(
    {
      CLAWHUB_TOKEN: "ambient-test-token",
      OPENCLAW_CLAWHUB_URL: undefined,
      CLAWHUB_URL: undefined,
    },
    async () => {
      const authorization: Array<string | null> = [];
      const fetchImpl = async (_input: string | URL | Request, init?: RequestInit) => {
        authorization.push(new Headers(init?.headers).get("authorization"));
        return jsonResponse({ items: [remotePlugin], categories: [remoteCategory] });
      };
      vi.spyOn(globalThis, "fetch").mockImplementation(fetchImpl);
      await read({});
      await read({ skipAuth: false });
      await read({ token: "explicit-test-token" });
      await read({ baseUrl: "https://private.example/clawhub" });
      await read({ baseUrl: "https://private.example/clawhub", skipAuth: true });
      for (const key of ["OPENCLAW_CLAWHUB_URL", "CLAWHUB_URL"]) {
        await withEnvAsync({ [key]: "https://private.example/clawhub" }, async () => {
          await read({});
        });
      }
      expect(authorization).toEqual([
        null,
        "Bearer ambient-test-token",
        "Bearer explicit-test-token",
        null,
        null,
        "Bearer ambient-test-token",
        "Bearer ambient-test-token",
      ]);
    },
  );
});

it("keeps Official category authentication independent of the curated reader", async () => {
  await withEnvAsync(
    {
      CLAWHUB_TOKEN: "ambient-test-token",
      OPENCLAW_CLAWHUB_URL: undefined,
      CLAWHUB_URL: undefined,
    },
    async () => {
      const requests: Array<{ curated: boolean; authenticated: boolean }> = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input);
        requests.push({
          curated: url.searchParams.get("curated") === "true",
          authenticated: new Headers(init?.headers).has("authorization"),
        });
        return jsonResponse({ items: [] });
      });
      const official = { intent: "official", category: "web" } as const;
      await fetchClawHubPluginCatalog({ category: "web" });
      await fetchClawHubPluginCatalog(official);
      await fetchClawHubPluginCatalog({ ...official, cursor: "next-page" });
      await fetchClawHubPluginCatalog({ ...official, cursor: "pkgplugins:{opaque}" });
      await fetchClawHubPluginCatalog({ ...official, skipAuth: true });
      expect(requests).toEqual([
        { curated: true, authenticated: false },
        { curated: true, authenticated: true },
        { curated: true, authenticated: true },
        { curated: false, authenticated: true },
        { curated: true, authenticated: false },
      ]);
    },
  );
});

it("reads ranked plugins and categories from the overview", async () => {
  const ranking = { featured: true, trending: true, featuredRank: 1, trendingRank: 0 };
  const category = { ...remoteCategory, previewCursor: "opaque-english-preview" };
  const fetchImpl = mockResponse({
    categories: [category],
    items: [{ ...remotePlugin, ...ranking }],
  });
  const result = await fetchClawHubPluginOverview(registry);
  expect(fetchImpl.url().pathname).toBe("/api/v1/plugins/overview");
  expect(Object.fromEntries(fetchImpl.url().searchParams)).toEqual({ previewCursors: "true" });
  expect(result.categories).toEqual([category]);
  expect(result.items).toMatchObject([
    {
      packageName: "memory-plus",
      iconUrl: `https://example.com${remotePlugin.icon}`,
      ...ranking,
    },
  ]);
});

it.each(["overview", "browse", "search"])(
  "ignores extra capability metadata in unfiltered %s",
  async (surface) => {
    const rows = [
      { ...remotePlugin, capabilities: { webFetch: true } },
      { ...remotePlugin, name: "legacy", contracts: "old format" },
    ];
    mockResponse({ categories: [], items: rows, results: rows.map((pkg) => ({ package: pkg })) });
    const page =
      surface === "overview"
        ? await fetchClawHubPluginOverview(registry)
        : await fetchClawHubPluginCatalog({
            ...registry,
            query: surface === "search" ? "reader" : undefined,
          });
    expect(page.items.map((item) => item.packageName)).toEqual(["memory-plus", "legacy"]);
  },
);

it.each([false, true])(
  "keeps verified matches beside malformed declarations (search: %s)",
  async (search) => {
    const rows = [
      { ...remotePlugin, capabilities: ["web-fetch"] },
      { ...remotePlugin, name: "malformed-slugs", capabilities: { webFetch: true } },
      { ...remotePlugin, name: "malformed-contracts", contracts: "legacy" },
      { ...remotePlugin, name: "unlabelled" },
    ];
    const cursors: Array<string | null> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname.endsWith("/capabilities")) {
        return jsonResponse({
          capabilities: [{ contractKey: "webFetchProviders", slug: "web-fetch" }],
        });
      }
      const cursor = url.searchParams.get("cursor");
      cursors.push(cursor);
      return jsonResponse(
        search
          ? { results: rows.map((pkg) => ({ package: pkg })) }
          : cursor
            ? { items: [rows[0], rows[3]], nextCursor: "after-match" }
            : { items: rows.slice(1, 3), nextCursor: "after-invalid" },
      );
    });
    const page = await fetchClawHubPluginCatalog({
      baseUrl: "https://mixed.example",
      capabilities: "web-fetch",
      query: search ? "reader" : undefined,
    });
    expect(page.items.map((item) => item.packageName)).toEqual(["memory-plus", "unlabelled"]);
    expect(page.capabilityFilterIncomplete).toBe("unavailable");
    expect(page.nextCursor).toBe(search ? undefined : "after-match");
    expect(cursors).toEqual(search ? [null] : [null, "after-invalid"]);
  },
);

it("browses the combined plugin endpoint with an opaque cursor", async () => {
  const { result, url } = await catalog(
    {
      intent: "trending",
      category: "memory",
      capabilities: "tools,web-fetch",
      cursor: "pkgplugins:{opaque}",
      limit: 12,
    },
    {
      items: [
        {
          ...remotePlugin,
          contracts: { tools: ["recall"], webFetchProviders: ["pages"], webSearchProviders: [] },
        },
      ],
      nextCursor: "pkgplugins:{following}",
    },
  );
  expect(url.pathname).toBe("/api/v1/plugins");
  expect(Object.fromEntries(url.searchParams)).toEqual({
    category: "memory",
    capabilities: "tools,web-fetch",
    cursor: "pkgplugins:{opaque}",
    sort: "trending",
    limit: "12",
  });
  expect(result).toMatchObject({
    items: [
      {
        packageName: "memory-plus",
        downloads: 42,
        installs: 7,
        capabilities: ["tools", "web-fetch"],
      },
    ],
    nextCursor: "pkgplugins:{following}",
  });
});

it.each(["verified", "legacy", "partial"] as const)(
  "checks all slugs and trusts only a matching public vocabulary: %s",
  async (mode) => {
    const requested = ["web-fetch", "web-search"];
    const rows = [
      { ...remotePlugin, name: "matched", capabilities: requested },
      { ...remotePlugin, name: "nonmatching", capabilities: ["web-search"] },
      {
        ...remotePlugin,
        name: "empty",
        capabilities: [],
        contracts: { webFetchProviders: ["fetch"], webSearchProviders: ["search"] },
      },
      { ...remotePlugin, name: "server-filtered" },
    ];
    const urls: URL[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      urls.push(url);
      if (url.pathname.endsWith("/capabilities")) {
        expect(new Headers(init?.headers).has("authorization")).toBe(false);
        if (mode === "legacy") {
          return new Response("Not found", { status: 404 });
        }
        return jsonResponse({
          capabilities: [
            { contractKey: "webFetchProviders", slug: "web-fetch" },
            {
              contractKey: mode === "partial" ? "webFetchProviders" : "webSearchProviders",
              slug: "web-search",
            },
          ],
        });
      }
      expect(url.searchParams.get("capabilities")).toBe("web-fetch,web-search");
      return jsonResponse(
        url.pathname.endsWith("/search")
          ? { results: rows.map((pkg) => ({ package: pkg })) }
          : { items: rows },
      );
    });
    for (const query of [undefined, "reader"]) {
      const result = await fetchClawHubPluginCatalog({
        baseUrl: "https://" + mode + ".example",
        skipAuth: true,
        query,
        capabilities: requested.join(","),
      });
      expect(result.capabilityFilterIncomplete).toBe(
        mode === "verified" ? undefined : "unsupported",
      );
      expect(result.items.map((item) => item.packageName)).toEqual(
        mode === "verified" ? ["matched", "server-filtered"] : ["matched"],
      );
    }
    expect(urls.filter((url) => url.pathname.endsWith("/capabilities"))).toHaveLength(1);
  },
);

it("retries a failed vocabulary check and distinguishes incomplete ranked search from no matches", async () => {
  const source = {
    baseUrl: "https://recovering.example",
    query: "reader",
    capabilities: "web-fetch",
  };
  let probes = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname.endsWith("/capabilities")) {
      return ++probes === 1
        ? new Response("Unavailable", { status: 503 })
        : jsonResponse({ capabilities: [{ contractKey: "webFetchProviders", slug: "web-fetch" }] });
    }
    return jsonResponse({ results: [{ package: remotePlugin }] });
  });
  expect(await fetchClawHubPluginCatalog(source)).toEqual({
    items: [],
    capabilityFilterIncomplete: "unavailable",
  });
  const retry = await fetchClawHubPluginCatalog(source);
  expect(retry.capabilityFilterIncomplete).toBeUndefined();
  expect(retry.items.map((item) => item.packageName)).toEqual(["memory-plus"]);
  expect(probes).toBe(2);
});

it.each([false, true])(
  "requires user continuation at the sparse read limit even when the boundary page matches: %s",
  async (matchAtLimit) => {
    const cursors: Array<string | null> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const cursor = url.searchParams.get("cursor");
      cursors.push(cursor);
      expect(Object.fromEntries(url.searchParams)).toEqual({
        category: "web",
        curated: "true",
        sort: "downloads",
        capabilities: "web-fetch",
        limit: "5",
        ...(cursor ? { cursor } : {}),
      });
      const index = Number(cursor ?? 0);
      return jsonResponse(
        index === 9
          ? { items: [{ ...remotePlugin, capabilities: ["web-fetch"] }] }
          : {
              items:
                index % 2 === 0
                  ? []
                  : [
                      {
                        ...remotePlugin,
                        capabilities: index === 7 && matchAtLimit ? ["web-fetch"] : ["web-search"],
                      },
                    ],
              nextCursor: String(index + 1),
            },
      );
    });
    const options = { ...registry, category: "web", capabilities: "web-fetch", limit: 5 };
    const first = await fetchClawHubPluginCatalog(options);
    expect(first).toMatchObject({ nextCursor: "8", manualContinuation: true });
    expect(first.items.map((item) => item.packageName)).toEqual(
      matchAtLimit ? ["memory-plus"] : [],
    );
    const next = await fetchClawHubPluginCatalog({ ...options, cursor: first.nextCursor });
    expect(next.items.map((item) => item.packageName)).toEqual(["memory-plus"]);
    expect(next.nextCursor).toBeUndefined();
    expect(cursors).toEqual([null, "1", "2", "3", "4", "5", "6", "7", "8", "9"]);
  },
);

it.each(["rate limit", "not found", "network error"])(
  "resumes the first unfinished page after a later %s",
  async (failure) => {
    vi.spyOn(performance, "now").mockReturnValue(1000);
    const cursors: Array<string | null> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const cursor = url.searchParams.get("cursor");
      cursors.push(cursor);
      if (!cursor) {
        return jsonResponse({ items: [], nextCursor: "page-two" });
      }
      if (cursors.length === 2) {
        if (failure === "network error") {
          throw new Error("registry disconnected");
        }
        return failure === "rate limit"
          ? new Response("Limited", { status: 429, headers: { "Retry-After": "9" } })
          : new Response("Missing", { status: 404 });
      }
      return jsonResponse({ items: [{ ...remotePlugin, capabilities: ["web-fetch"] }] });
    });
    const options = { ...registry, category: "web", capabilities: "web-fetch" };
    const first = await fetchClawHubPluginCatalog(options);
    expect(first).toMatchObject({
      items: [],
      nextCursor: "page-two",
      manualContinuation: true,
      ...(failure === "rate limit" ? { retryAfterMs: 9000 } : {}),
      remoteError: expect.stringContaining(
        failure === "rate limit"
          ? "resets in 9s"
          : failure === "not found"
            ? "404"
            : "disconnected",
      ),
    });
    const next = await fetchClawHubPluginCatalog({ ...options, cursor: first.nextCursor });
    expect(next.items.map((item) => item.packageName)).toEqual(["memory-plus"]);
    expect(cursors).toEqual([null, "page-two", "page-two"]);
  },
);

it("stops scanning when an empty page repeats its input cursor", async () => {
  const fetch = mockResponse({ items: [], nextCursor: "repeat" });
  const result = await fetchClawHubPluginCatalog({
    ...registry,
    capabilities: "web-fetch",
    cursor: "repeat",
  });
  expect(result).toEqual({ items: [] });
  expect(fetch.fetch).toHaveBeenCalledOnce();
});

it.each([
  { category: "web", cursor: undefined, curated: true },
  { category: "web", cursor: "next-page", curated: true },
  { category: "web", cursor: "pkgplugins:{opaque}", curated: false },
  { category: "other", cursor: undefined, curated: false },
  { category: "tools", cursor: undefined, curated: false },
])(
  "keeps Official $category browse on its original route for cursor $cursor",
  async ({ category, cursor, curated }) => {
    const nextCursor = curated ? "more" : "pkgplugins:{following}";
    const { result, url } = await catalog(
      { intent: "official", category, cursor },
      { items: [{ ...remotePlugin, isOfficial: true }], nextCursor },
    );
    expect(url.pathname).toBe("/api/v1/plugins");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      category,
      ...(curated ? { curated: "true" } : {}),
      isOfficial: "true",
      sort: "downloads",
      ...(cursor ? { cursor } : {}),
    });
    expect(result.nextCursor).toBe(nextCursor);
  },
);

it("uses plugin search with a publisher icon fallback and no invented pagination", async () => {
  const { result, url } = await catalog(
    { query: "memory", intent: "official", limit: 5 },
    { results: [{ score: 9, package: { ...remotePlugin, icon: null } }] },
  );
  expect(url.pathname).toBe("/api/v1/plugins/search");
  expect(Object.fromEntries(url.searchParams)).toEqual({
    q: "memory",
    isOfficial: "true",
    limit: "5",
  });
  expect(result.nextCursor).toBeUndefined();
  expect(result.items).toHaveLength(1);
  expect(result.items[0]?.iconUrl).toBe(remotePlugin.ownerImage);
});

it("preserves plugin search results when app connections are absent, ambiguous, or malformed", async () => {
  const results = [{ package: remotePlugin }];
  const app = { slug: "mail", name: "Mail" };
  const { result: baseline } = await catalog({ query: "mail" }, { results });
  for (const connections of [
    false,
    [{ app: {}, connectors: [] }],
    [{ app, connectors: [{ id: "bridge" }] }],
    [
      { app, connectors: [] },
      { app, connectors: [] },
    ],
  ]) {
    const { result } = await catalog(
      { query: "mail" },
      { results, connections, connectionsIncomplete: "false" },
    );
    expect(result).toEqual(baseline);
  }
  const { result } = await catalog(
    { query: "mail" },
    { results, connections: [], connectionsIncomplete: true },
  );
  expect(result).toEqual({ ...baseline, connections: [], connectionsIncomplete: true });
  const knownApp = { app, connectors: [] };
  expect(
    (await catalog({ query: "mail" }, { results, connections: [knownApp] })).result.connections,
  ).toEqual([knownApp]);
});

it("reads only bounded, exact connector identities and public display fields from search", async () => {
  const app = { slug: "mail", name: "Example Mail" };
  const connector = {
    id: "bridge",
    name: "Bridge",
    packageName: "@verified/bridge",
    appId: "Mail_V2",
  };
  const iconUrl = "https://example.com/mail.png";
  const read = async (icon: string, connectors: unknown[]) =>
    (
      await catalog(
        { query: "mail" },
        {
          results: [{ package: remotePlugin }],
          connections: [{ app: { ...app, name: "  Example\n Mail  ", iconUrl: icon }, connectors }],
          connectionsIncomplete: false,
        },
      )
    ).result;
  const unscoped = { ...connector, packageName: "another-bridge", name: "b".repeat(119) };
  const valid = await read(iconUrl, [
    { ...connector, packageName: "bridge~variant" },
    { ...connector, ignored: "not projected" },
    { ...unscoped, name: `${unscoped.name}🦞` },
  ]);
  expect(valid.connections).toEqual([
    { app: { ...app, iconUrl }, connectors: [connector, unscoped] },
  ]);
  expect(valid.connectionsIncomplete).toBe(false);

  const mixed = await read("http://example.com/mail.png", [
    { ...connector, packageName: "file:../bridge" },
    { ...connector, packageName: "bridge@latest" },
    { ...connector, packageName: " @verified/padded" },
    connector,
    { ...connector, appId: "Duplicate" },
    { ...connector, packageName: "beyond-the-inspection-limit" },
  ]);
  expect(mixed.connections).toEqual([{ app, connectors: [connector] }]);
  expect(mixed.connectionsIncomplete).toBe(true);
});

it("validates and restores canonical category ordering", async () => {
  const categories = await readCategories([
    remoteCategory,
    { ...remoteCategory, slug: "channels", icon: "message-circle", order: 0 },
  ]);
  expect(categories.map((category) => category.slug)).toEqual(["channels", "models"]);
});

it.each([
  [{ pinnedPackages: ["@vendor/model", "@vendor/model"] }, "duplicate or invalid pinned package"],
  [{ icon: "lucide:wrench" }, "invalid icon key"],
])("rejects invalid category %j", async (fields, error) => {
  await expect(readCategories([{ ...remoteCategory, ...fields }])).rejects.toThrow(error);
});

it.each([
  { slug: "voice", icon: "mic", expected: "mic" },
  { slug: "models", icon: "new-upstream-icon", expected: "package" },
])("projects category icon $icon as $expected", async ({ slug, icon, expected }) => {
  await expect(readCategories([{ ...remoteCategory, slug, icon }])).resolves.toEqual([
    { ...remoteCategory, slug, icon: expected },
  ]);
});

it("batch-reads current and legacy categories for exact package versions", async () => {
  const packages = [
    { name: "@openclaw/memory", version: "1.2.3" },
    { name: "@openclaw/missing", version: "4.5.6" },
  ];
  const response = [
    { ...packages[0], categories: ["memory", "tools"] },
    { ...packages[1], categories: null },
  ];
  const request = mockResponse({ packages: response });
  const result = await fetchClawHubPluginVersionCategories({
    ...registry,
    token: "private-token",
    skipAuth: true,
    packages,
  });
  expect(request.init()?.method).toBe("POST");
  expect(new Headers(request.init()?.headers).has("authorization")).toBe(false);
  expect(request.url().pathname).toBe("/api/v1/packages/categories:batch");
  expect(request.body()).toEqual({ packages });
  expect(result).toEqual(response);
});

it.each([
  [
    ["widget", "page", "widget"],
    ["page", "widget"],
  ],
  [undefined, undefined],
  [[], []],
  ["page", undefined],
  [["page", "unknown"], undefined],
])("reads exact-version detail with UI metadata %j", async (ui, expected) => {
  const display = {
    topics: ["Retrieval"],
    tags: { latest: "1.2.3" },
    createdAt: 100,
    updatedAt: 300,
  };
  const owner = { handle: "alice", displayName: "Alice", official: true };
  const previous = { version: "1.2.2", createdAt: 200, changelog: "Previous release" };
  const current = { version: "1.2.3", createdAt: 300, changelog: "Current release" };
  const skills = [{ name: "Recall", description: "Recall saved knowledge" }];
  const configFields = [
    { name: "apiKey", description: "Service API key", required: true, sensitive: true },
  ];
  const mcpServers = [
    {
      name: "memory",
      url: "https://mcp.example.com/memory?mode=read",
      transport: "streamable-http",
      auth: "oauth",
      scope: "memory:read",
      setup: "Connect your account.",
    },
    { name: "legacy" },
  ];
  const capabilities = {
    contracts: { tools: ["memory_recall"], videoGenerationProviders: ["presenter"] },
    providers: ["memory-model"],
    channels: ["memory-chat"],
  };
  const verification = {
    tier: "source-linked",
    sourceRepo: "alice/memory-plus",
    scanStatus: "clean",
  };
  const security = {
    status: "review",
    verdict: "review",
    auditUrl: "https://example.com/alice/plugins/memory-plus/security-audit",
    summary: "No security analysis has been recorded yet.",
  };
  const fetchImpl = mockResponse({
    package: {
      ...remotePlugin,
      ...display,
      compatibility: { minGatewayVersion: ">=2.0.0" },
    },
    owner: { ...owner, image: "https://avatars.example.com/alice.png" },
    versions: {
      items: [
        { ...current, distTags: ["latest"] },
        { ...previous, distTags: [] },
      ],
    },
    version: {
      ...previous,
      pluginManifestSummary: {
        configFields,
        mcpServers,
        ...capabilities,
        uiCapabilities: ui,
        bundledSkills: skills,
        compatibility: { minGatewayVersion: ">=1.0.0" },
      },
      verification: { ...verification, scope: "artifact-only" },
    },
    security: {
      overview: security.summary,
      verdict: security.verdict,
      securityAuditUrl: security.auditUrl,
      trust: {
        scanStatus: "clean",
        moderationState: "approved",
        blockedFromDownload: false,
        reasons: [],
        pending: false,
        stale: false,
      },
    },
    readme: "# Memory Plus\n\nLong-term memory.",
  });
  const detail = await fetchClawHubPluginDetail({
    ...registry,
    packageName: "memory-plus",
    version: "1.2.2",
  });

  const url = fetchImpl.url();
  expect(`${url.pathname}${url.search}`).toBe("/api/v1/packages/memory-plus/detail?version=1.2.2");
  expect(detail).toMatchObject({
    packageName: "memory-plus",
    iconUrl: `https://example.com${remotePlugin.icon}`,
    owner: { ...owner, imageUrl: "https://avatars.example.com/alice.png" },
    ...display,
    registry: "https://example.com",
    selectedRelease: { ...previous, tags: [] },
    downloadability: { status: "unknown" },
    metadata: { manifest: "available", readme: "available", security: "available" },
    trust: { disposition: "review-required", pending: false, stale: false },
    readme: "# Memory Plus\n\nLong-term memory.",
    compatibility: { minGatewayVersion: ">=1.0.0" },
    configFields,
    mcpServers: ["memory", "legacy"],
    mcpServerDetails: mcpServers,
    ...capabilities,
    skills,
    versions: [
      { ...current, tags: ["latest"] },
      { ...previous, tags: [] },
    ],
    verification,
    security,
  });
  expect(detail.uiCapabilities).toEqual(expected);
  const joined = joinDetail(detail);
  expect(joined).toMatchObject({
    ...capabilities,
    mcpServers: ["memory", "legacy"],
    mcpServerDetails: mcpServers,
  });
  expect(joined.uiCapabilities).toEqual(expected);
  expect(Value.Check(PluginDiscoveryDetailSchema, joined)).toBe(true);
});

it("withholds unsafe MCP endpoints and only projects bounded public metadata", async () => {
  const credentialEndpoint = new URL("https://example.invalid/mcp");
  credentialEndpoint.username = "test-user";
  credentialEndpoint.password = "test-password";
  const unsafeUrls = [
    "not a URL",
    "javascript:alert(1)",
    "http://mcp.example.com/insecure",
    credentialEndpoint.href,
    "https://mcp.example.com/mcp?token=private-token",
    "https://mcp.example.com/mcp?callback=https%3A%2F%2Fexample.com%2F%3Fkey%3Dprivate-key",
    "https://mcp.example.com/mcp#private-fragment",
    "https://127.0.0.1/mcp",
    "https://[::1]/mcp",
    "https://tools.internal/mcp",
    "https://mcp.example.com:8443/mcp",
  ];
  const detail = await readDetail({
    version: {
      version: "1.2.3",
      createdAt: 100,
      pluginManifestSummary: {
        configFields: [],
        bundledSkills: [],
        mcpServers: [
          ...unsafeUrls.map((url, i) => ({ name: `unsafe-${i}`, url, auth: "api-key" })),
          { name: "withheld", url: "https://mcp.example.com/mcp", endpointRedacted: true },
          {
            name: "local-process",
            transport: "stdio",
            command: "private-command",
            args: ["private-argument"],
            env: { TOKEN: "private-env" },
            headers: { Authorization: "private-header" },
            scope: "s".repeat(1001),
            setup: "d".repeat(2001),
          },
          { name: "unknown", transport: "custom", auth: "custom" },
        ],
      },
    },
  });
  expect(detail.mcpServerDetails).toEqual([
    ...unsafeUrls.map((_, i) => ({
      name: `unsafe-${i}`,
      auth: "api-key",
      endpointRedacted: true,
    })),
    { name: "withheld", endpointRedacted: true },
    {
      name: "local-process",
      transport: "stdio",
      scope: "s".repeat(1000),
      setup: "d".repeat(2000),
    },
    { name: "unknown" },
  ]);
  expect(JSON.stringify(detail)).not.toContain("private-");
  expect(Value.Check(PluginDiscoveryDetailSchema, joinDetail(detail))).toBe(true);
});

it("keeps astral MCP display text whole at the metadata caps", async () => {
  const detail = await readDetail({
    version: {
      version: "1.2.3",
      createdAt: 100,
      pluginManifestSummary: {
        configFields: [],
        bundledSkills: [],
        mcpServers: [
          {
            name: "astral",
            transport: "stdio",
            scope: `${"s".repeat(999)}\u{1F600}scope tail`,
            setup: `${"d".repeat(1999)}\u{1F9DE}setup tail`,
          },
        ],
      },
    },
  });
  expect(detail.mcpServerDetails).toEqual([
    { name: "astral", transport: "stdio", scope: "s".repeat(999), setup: "d".repeat(1999) },
  ]);
});

it.each([undefined, {}])("keeps unreleased detail with optional security: %s", async (security) => {
  const detail = await readDetail({
    package: {
      ...remotePlugin,
      latestVersion: undefined,
      compatibility: { minGatewayVersion: ">=2.0.0" },
    },
    versions: { items: [] },
    version: null,
    readme: null,
    security,
  });
  expect(detail).toMatchObject({
    packageName: "memory-plus",
    versions: [],
    configFields: [],
    selectedRelease: null,
    downloadability: {
      status: "unavailable",
      reason: "The listing has no selected release.",
    },
    metadata: { manifest: "missing", readme: "missing", security: "missing" },
    compatibility: { minGatewayVersion: ">=2.0.0" },
  });
  expect([detail.readme, detail.security]).toEqual([undefined, undefined]);
});
it.each([
  { blocked: true, securityVersion: "1.0.0", expected: "unavailable" },
  { blocked: false, securityVersion: "1.0.0", expected: "unknown" },
  { blocked: true, securityVersion: "2.0.0", expected: "unknown" },
])(
  "separates download policy from bytes: $expected/$securityVersion",
  async ({ blocked, securityVersion, expected }) => {
    const detail = await readDetail(
      {
        version: { version: "1.0.0", createdAt: 100 },
        security: {
          package: { name: "memory-plus" },
          release: { version: securityVersion },
          overview: "Selected release policy",
          securityAuditUrl: "https://example.com/audit",
          trust: {
            blockedFromDownload: blocked,
            reasons: blocked ? ["scan:malicious"] : [],
            pending: false,
            stale: false,
          },
        },
      },
      "1.0.0",
    );
    expect(detail.selectedRelease?.version).toBe("1.0.0");
    expect(detail.downloadability.status).toBe(expected);
    if (detail.downloadability.status !== "downloadable") {
      expect(detail.downloadability.reason).toBeTruthy();
    }
    expect(detail.metadata.security).toBe(securityVersion === "1.0.0" ? "available" : "missing");
  },
);

it.each([
  { packageName: "@bob/memory-plus", version: "1.0.0" },
  { packageName: "memory-plus", version: "2.0.0" },
])("rejects identity substitution: $packageName/$version", async ({ packageName, version }) => {
  await expect(
    readDetail(
      {
        package: { ...remotePlugin, name: packageName },
        version: { version },
      },
      "1.0.0",
    ),
  ).rejects.toThrow(/identity|requested plugin release/);
});

it.each([
  [undefined, undefined],
  [[], []],
  [
    ["  Plan  my week.\nPrioritize commitments.  ", "Compare options.", "😀".repeat(128)],
    ["Plan my week. Prioritize commitments.", "Compare options.", "😀".repeat(128)],
  ],
  [["one", "two", "three", "four"], undefined],
  [["valid", " "], undefined],
  [["valid", false], undefined],
  [["valid", "😀".repeat(129)], undefined],
])(
  "transports third-party not-installed manifest recommendations without installation: %j",
  async (recommendedPrompts, expected) => {
    const remote = await readDetail({
      version: {
        version: "1.2.3",
        pluginManifestSummary: {
          configFields: [],
          mcpServers: [],
          bundledSkills: [],
          recommendedPrompts,
        },
      },
    });
    const result = joinClawHubPluginDetail({
      remote,
      local: { plugins: [], diagnostics: [], mutationAllowed: true },
    });
    expect(result.plugin.catalog.official).toBe(false);
    expect(result.plugin.local.installed).toBe(false);
    expect(result.detail.recommendedPrompts).toEqual(expected);
    expect(Value.Check(PluginDiscoveryDetailSchema, result.detail)).toBe(true);
  },
);
