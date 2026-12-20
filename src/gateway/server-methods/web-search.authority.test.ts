import "./web-search-runtime.test-support.js";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { PluginWebSearchProviderEntry, WebSearchProviderPlugin } from "../../plugins/types.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { holdPushStorage as holdAsyncBoundary } from "./push.test-support.js";
import type { GatewayRequestHandlerOptions } from "./types.js";
const { preparedWebSearchCatalog: preparedCatalog, webSearchRuntimeMocks: runtimeMocks } =
  await import("./web-search-runtime.test-support.js");

const mocks = vi.hoisted(() => ({
  providers: [] as PluginWebSearchProviderEntry[],
  beforeListing: vi.fn<() => Promise<void>>(),
  beforeDiscovery: vi.fn<() => Promise<void>>(),
  beforeImport: vi.fn<() => Promise<void>>(),
}));
// mock-isolation: Fix the admitted requester without querying a live identity database.
vi.mock("./users-profile-access.js", () => ({
  prepareAuthenticatedProfile: async () => ({ profileId: "original-profile" }),
}));
// mock-isolation: Expose the real provider facade as status input without setup discovery.
vi.mock("../../flows/search-setup.js", () => ({
  listSearchProviderOptions: () => mocks.providers,
}));
vi.mock("../../plugins/plugin-registry-contributions.js", () => ({
  resolveManifestContractOwnerPluginId: () => "parallel",
}));
// mock-isolation: Fixed providers keep installed plugin discovery out of authority checks.
vi.mock("../../plugins/web-search-providers.runtime.js", () => ({
  resolvePluginWebSearchProviders: () => mocks.providers,
  resolvePluginWebSearchProvidersAsync: async ({ providerId }: { providerId?: string }) => {
    // Status lists all providers before webSearch.test discovers the selected one.
    await (providerId ? mocks.beforeDiscovery() : mocks.beforeListing());
    return mocks.providers;
  },
}));
vi.mock("openclaw/plugin-sdk/lazy-runtime", () => ({
  createLazyRuntimeModule: (importer: () => Promise<unknown>) => async () => {
    await mocks.beforeImport();
    return await importer();
  },
}));
import { webSearchHandlers } from "./web-search.js";

let config: OpenClawConfig;

beforeAll(async () => {
  const { createParallelWebSearchProvider } = await loadBundledPluginFacade<{
    createParallelWebSearchProvider: () => WebSearchProviderPlugin;
  }>({ pluginId: "parallel", artifactBasename: "web-search-contract-api.js" });
  mocks.providers = [{ ...createParallelWebSearchProvider(), pluginId: "parallel" }];
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.beforeListing.mockResolvedValue(undefined);
  mocks.beforeDiscovery.mockResolvedValue(undefined);
  mocks.beforeImport.mockResolvedValue(undefined);
  config = {
    tools: { web: { search: { provider: "parallel", cacheTtlMinutes: 0 } } },
    plugins: { entries: { parallel: { config: { webSearch: { apiKey: "synthetic" } } } } },
  };
  runtimeMocks.catalog.mockImplementation(async () => preparedCatalog());
  runtimeMocks.runtime.mockReturnValue({ id: "openclaw" });
});

afterEach(() => vi.unstubAllGlobals());

it.each(["none", "client", "config"] as const)(
  "checks read authority after async search status listing with %s revocation",
  async (loss) => {
    const boundary = holdAsyncBoundary();
    mocks.beforeListing.mockImplementationOnce(() => boundary.wait());
    const options = {
      req: { type: "req", id: "search-status", method: "webSearch.status" },
      params: {},
      client: { connect: { scopes: ["operator.read"] } },
      context: { getRuntimeConfig: () => config },
      respond: vi.fn(),
    } as unknown as GatewayRequestHandlerOptions;
    const pending = webSearchHandlers["webSearch.status"]!(options);
    await boundary.settle(Promise.resolve(pending), () => {
      expect(options.respond).not.toHaveBeenCalled();
      if (loss === "client") {
        options.client!.invalidated = true;
      } else if (loss === "config") {
        config = { tools: { web: { search: { enabled: false } } } };
      }
    });
    const succeeded = loss === "none";
    expect(options.respond).toHaveBeenCalledExactlyOnceWith(
      succeeded,
      succeeded
        ? expect.objectContaining({
            route: expect.objectContaining({
              kind: "managed",
              provider: "parallel",
              testable: true,
            }),
          })
        : undefined,
      succeeded ? undefined : expect.objectContaining({ code: "UNAVAILABLE" }),
    );
    expect(mocks.beforeDiscovery).not.toHaveBeenCalled();
  },
);

it.each([
  ["discovery", "client"],
  ["discovery", "config"],
  ["lazy import", "client"],
  ["redirect", "config"],
  ["redirect", "none"],
] as const)("Search provider authority at %s with %s revocation", async (stage, loss) => {
  const boundary = holdAsyncBoundary();
  const fetch = vi.fn(async () =>
    Response.json({
      results: [{ title: "Source", url: "https://example.com", excerpts: ["text"] }],
    }),
  );
  if (stage === "discovery") {
    mocks.beforeDiscovery.mockImplementationOnce(() => boundary.wait());
  } else if (stage === "lazy import") {
    mocks.beforeImport.mockImplementationOnce(() => boundary.wait());
  } else {
    fetch.mockImplementationOnce(async () => {
      await boundary.wait();
      return new Response(null, {
        status: 307,
        headers: { location: "https://api.parallel.ai/v1/redirected-search" },
      });
    });
  }
  vi.stubGlobal("fetch", fetch);
  const options = {
    req: { type: "req", id: "search-authority", method: "webSearch.test" },
    params: { query: "synthetic authority probe" },
    client: { connect: { scopes: ["operator.admin"] } },
    context: { getRuntimeConfig: () => config },
    respond: vi.fn(),
  } as unknown as GatewayRequestHandlerOptions;
  const pending = webSearchHandlers["webSearch.test"]!(options);
  await boundary.settle(Promise.resolve(pending), () => {
    if (loss === "client") {
      options.client!.invalidated = true;
    } else if (loss === "config") {
      config = { tools: { web: { search: { enabled: false } } } };
    }
  });
  const succeeded = loss === "none";
  expect(fetch).toHaveBeenCalledTimes(stage !== "redirect" ? 0 : succeeded ? 2 : 1);
  expect(options.respond).toHaveBeenCalledWith(
    succeeded,
    succeeded ? expect.objectContaining({ status: "ok", provider: "parallel" }) : undefined,
    succeeded ? undefined : expect.objectContaining({ code: "UNAVAILABLE" }),
  );
});
