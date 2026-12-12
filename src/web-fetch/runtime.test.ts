import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.js";
import type { PluginWebFetchProviderEntry } from "../plugins/types.js";
import { setActiveDegradedSecretOwners } from "../secrets/runtime-degraded-state.js";
import type { RuntimeWebFetchMetadata } from "../secrets/runtime-web-tools.types.js";
import { clearSecretsRuntimeSnapshot } from "../secrets/runtime.js";
import { withEnv } from "../test-utils/env.js";
import {
  createWebFetchTestProvider,
  type WebFetchTestProviderParams,
} from "../test-utils/web-provider-runtime.test-helpers.js";

const firecrawlCredential = { getConfiguredCredentialValue: () => "firecrawl-key" };

const { pluginProviders } = vi.hoisted(() => ({
  pluginProviders: vi.fn<() => PluginWebFetchProviderEntry[]>(() => []),
}));

vi.mock("../plugins/web-fetch-providers.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/web-fetch-providers.runtime.js")>()),
  resolvePluginWebFetchProviders: pluginProviders,
}));

function createProvider(
  id: "firecrawl" | "thirdparty" = "firecrawl",
  overrides: Partial<WebFetchTestProviderParams> = {},
): PluginWebFetchProviderEntry {
  const pluginId = id === "firecrawl" ? id : "third-party-fetch";
  return createWebFetchTestProvider({
    pluginId,
    id,
    credentialPath: `plugins.entries.${pluginId}.config.webFetch.apiKey`,
    autoDetectOrder: id === "firecrawl" ? 1 : 0,
    ...(id === "thirdparty" ? { getConfiguredCredentialValue: () => "runtime-key" } : {}),
    ...overrides,
  });
}

function selectedProviderConfig(provider: string) {
  return { tools: { web: { fetch: { provider } } } };
}

function runtimeOptions(config: OpenClawConfig = {}, selectedProvider = "firecrawl") {
  return {
    config,
    runtimeWebFetch: {
      providerSource: "auto-detect",
      selectedProvider,
      selectedProviderKeySource: "env",
      diagnostics: [],
    } satisfies RuntimeWebFetchMetadata,
  };
}

describe("web fetch runtime", () => {
  let resolveWebFetchDefinition: typeof import("./runtime.js").resolveWebFetchDefinition;

  function expectProvider(
    options: Parameters<typeof resolveWebFetchDefinition>[0],
    id = "firecrawl",
  ) {
    expect(resolveWebFetchDefinition(options)?.provider.id).toBe(id);
  }

  function useFirecrawl(overrides: Partial<WebFetchTestProviderParams> = {}) {
    pluginProviders.mockReturnValue([createProvider("firecrawl", overrides)]);
  }

  beforeAll(async () => {
    ({ resolveWebFetchDefinition } = await import("./runtime.js"));
  });

  beforeEach(() => {
    pluginProviders.mockReset().mockReturnValue([]);
  });

  afterEach(clearSecretsRuntimeSnapshot);

  it("does not auto-detect providers from plugin-owned env SecretRefs without runtime metadata", () => {
    useFirecrawl({
      getConfiguredCredentialValue: () => ({
        source: "env",
        provider: "default",
        id: "AWS_SECRET_ACCESS_KEY",
      }),
    });

    withEnv({ FIRECRAWL_API_KEY: "" }, () => {
      expect(resolveWebFetchDefinition({ config: {} })).toBeNull();
    });
  });

  it.each([
    { selection: "runtime", config: {}, expected: "firecrawl" },
    {
      selection: "configured",
      config: selectedProviderConfig("thirdparty"),
      expected: "thirdparty",
    },
  ])("prefers $selection selection without probing credentials", ({ config, expected }) => {
    const unrelated = createProvider("thirdparty", {
      getConfiguredCredentialValue: () => {
        throw new Error("selected provider resolution probed unrelated credentials");
      },
    });
    const provider = createProvider();
    pluginProviders.mockReturnValue([unrelated, provider]);

    expectProvider({ ...runtimeOptions(config), sandboxed: false }, expected);
  });

  it("auto-detects providers from provider-declared env vars", () => {
    useFirecrawl();
    withEnv({ FIRECRAWL_API_KEY: "firecrawl-env-key" }, () => {
      expectProvider({ config: {} });
    });
  });

  it("uses an explicitly configured keyless provider without an API key", () => {
    useFirecrawl({ requiresCredential: false });
    expectProvider({ config: selectedProviderConfig("firecrawl") });
  });

  it("does not auto-detect a keyless provider without a credential", () => {
    useFirecrawl({ requiresCredential: false });
    expect(resolveWebFetchDefinition({ config: {} })).toBeNull();
  });

  it("retries provider discovery after an empty plugin snapshot", () => {
    const provider = createProvider("firecrawl", firecrawlCredential);
    const config = {};
    pluginProviders.mockReturnValueOnce([]).mockReturnValueOnce([provider]);

    expect(resolveWebFetchDefinition({ config })).toBeNull();
    expectProvider({ config });
  });

  it("auto-detects fallback credentials when the primary fetch key is blank", () => {
    useFirecrawl({
      getConfiguredCredentialValue: () => "",
      getConfiguredCredentialFallback: () => ({
        path: "plugins.entries.firecrawl.config.webSearch.apiKey",
        value: "shared-firecrawl-key",
      }),
    });
    expectProvider({ config: {} });
  });

  it("falls back to auto-detect when the configured provider is invalid", () => {
    useFirecrawl(firecrawlCredential);
    expectProvider({ config: selectedProviderConfig("does-not-exist") });
  });

  it("falls back only within sandbox candidates when startup selected a host provider", () => {
    useFirecrawl(firecrawlCredential);
    const options = {
      ...runtimeOptions(selectedProviderConfig("thirdparty"), "thirdparty"),
      sandboxed: true,
    };
    expectProvider(options);
    expect(pluginProviders).toHaveBeenCalledWith({ config: options.config, sandboxed: true });
    expect(resolveWebFetchDefinition({ ...options, providerId: "thirdparty" })).toBeNull();
    expect(resolveWebFetchDefinition({ ...options, sandboxed: false })).toBeNull();
  });

  it("uses the prepared sandbox winner and its metadata without probing a skipped file ref", () => {
    const read = vi.fn(() => ({ source: "file", provider: "default", id: "/missing" }));
    const early = createProvider("thirdparty", { getConfiguredCredentialValue: read });
    const winner = createProvider();
    const createTool = vi.spyOn(winner, "createTool");
    const sandbox = {
      providerSource: "auto-detect",
      selectedProvider: "firecrawl",
      selectedProviderKeySource: "secretRef",
      diagnostics: [],
    } satisfies RuntimeWebFetchMetadata;
    const options = {
      config: selectedProviderConfig("host"),
      runtimeWebFetch: { ...runtimeOptions({}, "host").runtimeWebFetch, sandbox },
      sandboxed: true,
    };
    pluginProviders.mockReturnValue([early, winner]);
    expectProvider(options);
    expect(createTool).toHaveBeenCalledWith(expect.objectContaining({ runtimeMetadata: sandbox }));

    const createEarly = vi.spyOn(early, "createTool");
    expectProvider({ ...options, providerId: "thirdparty" }, "thirdparty");
    expect(createEarly).toHaveBeenCalledWith(
      expect.objectContaining({ runtimeMetadata: undefined }),
    );

    pluginProviders.mockReturnValue([early]);
    expect(resolveWebFetchDefinition(options)).toBeNull();
    expect(read).not.toHaveBeenCalled();

    const host = { ...early, id: "host", createTool: vi.fn(early.createTool) };
    pluginProviders.mockReturnValue([host]);
    expectProvider({ ...options, sandboxed: false }, "host");
    expect(host.createTool).toHaveBeenCalledWith(
      expect.objectContaining({ runtimeMetadata: runtimeOptions({}, "host").runtimeWebFetch }),
    );
  });

  it("skips sandbox provider discovery for invalid URLs, direct responses, cache hits and host policies", async () => {
    const { createWebFetchTool } = await import("../agents/tools/web-fetch.js");
    const guard = await import("../agents/tools/web-guarded-fetch.js");
    const direct = vi
      .spyOn(guard, "fetchWithWebToolsNetworkGuard")
      .mockImplementation(async ({ url }) => ({
        response: url.endsWith("/direct")
          ? new Response("# direct", { headers: { "content-type": "text/markdown" } })
          : new Response("<html></html>", { headers: { "content-type": "text/html" } }),
        finalUrl: url,
        release: async () => {},
      }));
    const hostnameAllowlistRef: { value?: string[] } = {};
    const options = {
      sandboxed: true,
      agentSessionKey: "sandbox-lazy-discovery",
      hostnameAllowlistRef,
      ...runtimeOptions(selectedProviderConfig("firecrawl")),
    };
    const tool = createWebFetchTool(options)!;
    const run = (url: string) => tool.execute("lazy", { url });
    try {
      await expect(run("ftp://example.com")).rejects.toThrow("Invalid URL");
      const url = "https://example.com/direct";
      await expect(run(url)).resolves.toMatchObject({ details: { extractor: "cf-markdown" } });
      await expect(run(url)).resolves.toMatchObject({ details: { cached: true } });
      // A new explicit pin overrides the previous prepared selection, including for cache scope.
      const pinned = createWebFetchTool({
        ...options,
        config: selectedProviderConfig("thirdparty"),
      })!;
      await pinned.execute("override", { url });
      expect(direct).toHaveBeenCalledTimes(2);
      hostnameAllowlistRef.value = ["example.com"];
      await expect(run("https://example.com/empty")).rejects.toThrow("no content");
      expect(direct).toHaveBeenCalledTimes(3);
      expect(pluginProviders).not.toHaveBeenCalled();
    } finally {
      direct.mockRestore();
    }
  });

  it("checks the sandbox fallback owner instead of a cold host owner before construction", async () => {
    const { createWebFetchTool } = await import("../agents/tools/web-fetch.js");
    const guard = await import("../agents/tools/web-guarded-fetch.js");
    const response = (body: string, type: string) => ({
      response: new Response(body, { headers: { "content-type": type } }),
      finalUrl: "https://example.com/",
      release: async () => {},
    });
    const direct = vi
      .spyOn(guard, "fetchWithWebToolsNetworkGuard")
      .mockImplementation(async () => response("<html>fixture</html>", "text/html"));
    const createTool = vi.fn(() => ({
      description: "fixture",
      parameters: {},
      execute: async () => ({ text: "fixture-scrape-ok", extractor: "firecrawl" }),
    }));
    useFirecrawl({ ...firecrawlCredential, createTool });
    const cold = (id: string) =>
      setActiveDegradedSecretOwners([
        {
          ownerKind: "capability",
          ownerId: `web-fetch:${id}`,
          state: "unavailable",
          degradationState: "cold",
          paths: [`plugins.entries.${id}.config.webFetch.apiKey`],
          refKeys: ["file:fixture:/missing"],
          reason: "missing test ref",
        },
      ]);
    const run = (sandboxed: boolean, provider = "thirdparty") =>
      createWebFetchTool({
        sandboxed,
        config: { tools: { web: { fetch: { provider, readability: false } } } },
        runtimeWebFetch: {
          providerConfigured: provider,
          selectedProvider: provider === "thirdparty" ? undefined : provider,
          sandbox:
            provider === "thirdparty" ? { providerSource: "none", diagnostics: [] } : undefined,
          providerSource: "configured",
          diagnostics: [],
        },
      })!.execute("fixture", { url: "https://example.com/" });
    try {
      cold("thirdparty");
      await expect(run(false)).rejects.toMatchObject({ ownerId: "web-fetch:thirdparty" });
      await expect(run(true)).resolves.toMatchObject({
        details: { extractor: "firecrawl", text: expect.stringContaining("fixture-scrape-ok") },
      });
      expect(pluginProviders).toHaveBeenCalledWith(expect.objectContaining({ sandboxed: true }));
      expect(createTool).toHaveBeenCalledWith(
        expect.objectContaining({ runtimeMetadata: undefined }),
      );
      cold("firecrawl");
      const unavailable = { code: "SECRET_SURFACE_UNAVAILABLE", ownerId: "web-fetch:firecrawl" };
      await expect(run(true, "firecrawl")).rejects.toMatchObject(unavailable);
      expect(direct).toHaveBeenCalledTimes(1);

      direct.mockResolvedValueOnce(response("# direct-ok", "text/markdown"));
      await expect(run(true)).resolves.toMatchObject({
        details: { extractor: "cf-markdown", text: expect.stringContaining("direct-ok") },
      });
      await expect(run(true)).rejects.toMatchObject(unavailable);
      expect(direct).toHaveBeenCalledTimes(3);
      expect(createTool).toHaveBeenCalledTimes(1);
    } finally {
      direct.mockRestore();
      setActiveDegradedSecretOwners([]);
    }
  });

  it("keeps sandboxed web fetch on trusted providers", () => {
    useFirecrawl({ getConfiguredCredentialValue: () => "bundled-key" });

    expectProvider({ config: {}, sandboxed: true });
    expect(pluginProviders).toHaveBeenCalledWith({
      config: {},
      sandboxed: true,
    });
  });
});
