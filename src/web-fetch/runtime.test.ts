import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.js";
import type { PluginWebFetchProviderEntry } from "../plugins/types.js";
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

  it("keeps sandboxed web fetch on trusted providers", () => {
    useFirecrawl({ getConfiguredCredentialValue: () => "bundled-key" });

    expectProvider({ config: {}, sandboxed: true });
    expect(pluginProviders).toHaveBeenCalledWith({
      config: {},
      sandboxed: true,
    });
  });
});
