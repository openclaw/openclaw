import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveDefaultAgentDir } from "../agents/agent-scope-config.js";
import { noteCommittedSharedAuthStoreOwnership } from "../agents/auth-profiles/path-resolve.js";
import { authProfileRuntimeMode } from "../agents/auth-profiles/runtime-scope.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  setRuntimeAuthProfileStoreSnapshot,
} from "../agents/auth-profiles/runtime-snapshots.js";
import * as authProfileSource from "../agents/auth-profiles/source-check.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { clearRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { clearActiveRuntimeWebToolsMetadata } from "../secrets/runtime-web-tools-state.js";
import {
  createOAuthAuthProfileStore,
  createWebSearchTestProvider,
} from "../test-utils/web-provider-runtime.test-helpers.js";
import {
  hasConfiguredWebSearchProvider as isConfigured,
  prepareWebSearchConfiguration as prepareConfiguration,
} from "./runtime.js";

// mock-isolation: Use fixed discovery policy without opening machine state for provider fixtures.
vi.mock("../plugins/bundled-discovery-state.js", () => ({
  prepareBundledDiscoveryMode: async () => () => {},
  readBundledDiscoveryModeMemoized: () => undefined,
}));

const { providersMock, asyncProvidersMock } = vi.hoisted(() => ({
  providersMock: vi.fn<() => ReturnType<typeof createWebSearchTestProvider>[]>(() => []),
  asyncProvidersMock: vi.fn<() => Promise<ReturnType<typeof createWebSearchTestProvider>[]>>(),
}));
// mock-isolation: Only local provider descriptors participate in this configuration-presence matrix.
vi.mock("../plugins/web-search-providers.runtime.js", () => ({
  resolvePluginWebSearchProviders: providersMock,
  resolveRuntimeWebSearchProviders: providersMock,
  resolveRuntimeWebSearchProvidersAsync: asyncProvidersMock,
}));

const provider = createWebSearchTestProvider({
  pluginId: "custom-search",
  id: "custom",
  credentialPath: "plugins.entries.custom-search.config.webSearch.apiKey",
  createTool: () => {
    throw new Error("Configuration checks must not construct provider tools");
  },
});
function useProvider(overrides: Partial<typeof provider> = {}) {
  const providers = [{ ...provider, ...overrides }];
  providersMock.mockReturnValue(providers);
  asyncProvidersMock.mockResolvedValue(providers);
}

const emptyStore = (): AuthProfileStore => ({ version: 1, profiles: {} });
const prepare = (authStore?: AuthProfileStore) => prepareConfiguration({ config: {}, authStore });
const agentDir = () => resolveDefaultAgentDir({});
const publish = (store: AuthProfileStore) => setRuntimeAuthProfileStoreSnapshot(store, agentDir());
const oauth = { provider: "xai", profileId: "xai:test", access: "access", refresh: "refresh" };
const oauthStore = () => createOAuthAuthProfileStore(oauth);

beforeEach(() => {
  noteCommittedSharedAuthStoreOwnership({ location: "legacy-main" });
  clearRuntimeConfigSnapshot();
  clearActiveRuntimeWebToolsMetadata();
  providersMock.mockReset();
  asyncProvidersMock.mockReset().mockResolvedValue([]);
});
afterEach(() => {
  vi.restoreAllMocks();
  clearRuntimeAuthProfileStoreSnapshots();
  vi.unstubAllEnvs();
});

it.each([
  ["empty", emptyStore, false],
  ["OAuth", oauthStore, true],
] as const)(
  "reuses the provider inventory across %s auth preparation",
  async (_label, store, configured) => {
    vi.spyOn(authProfileSource, "hasAnyAuthProfileStoreSourceAsync").mockRejectedValue(
      new Error("Unexpected standalone auth admission"),
    );
    const prepareAuthSource = vi.fn(async () => store());
    useProvider({ authProviderId: "xai", envVars: [] });

    await expect(prepareConfiguration({ config: {} }, prepareAuthSource)).resolves.toBe(configured);
    expect(prepareAuthSource).toHaveBeenCalledExactlyOnceWith(agentDir());
    expect(asyncProvidersMock).toHaveBeenCalledOnce();
    expect(providersMock).not.toHaveBeenCalled();
  },
);

it("uses published auth stores without cold admission", async () => {
  const sourceProbe = vi.spyOn(authProfileSource, "hasAnyAuthProfileStoreSourceAsync");
  useProvider({ authProviderId: "xai", envVars: [] });
  publish(oauthStore());
  await expect(prepare()).resolves.toBe(true);
  expect(sourceProbe).not.toHaveBeenCalled();
  await expect(authProfileRuntimeMode.run({ kind: "env-only" }, () => prepare())).resolves.toBe(
    false,
  );
  sourceProbe.mockClear();
  publish(emptyStore());
  await expect(prepare()).resolves.toBe(false);
  expect(sourceProbe).not.toHaveBeenCalled();
});

it.each([
  ["absent", undefined, false],
  ["empty", "  ", false],
  ["inline", "test-search-key", true],
  ["unresolved env ref", { source: "env", provider: "default", id: "UNSET_KEY" }, true],
  ["unresolved file ref", { source: "file", provider: "default", id: "/search/key" }, true],
] as const)(
  "distinguishes %s configuration from provider health",
  async (_name, value, configured) => {
    useProvider({ envVars: [], getConfiguredCredentialValue: () => value });
    const options = { config: {}, authStore: emptyStore() };
    expect(isConfigured(options)).toBe(configured);
    await expect(prepareConfiguration(options)).resolves.toBe(configured);
  },
);

it("detects provider-owned env, fallback, and agent OAuth without executing providers", async () => {
  vi.stubEnv("CUSTOM_API_KEY", "test-search-key");
  useProvider();
  expect(await prepare()).toBe(true);
  vi.unstubAllEnvs();
  useProvider({
    getConfiguredCredentialFallback: () => ({ value: "key", path: "fallback.apiKey" }),
  });
  expect(await prepare()).toBe(true);
  useProvider({ authProviderId: "xai", envVars: [] });
  expect(await prepare(oauthStore())).toBe(true);
});

it("does not auto-select key-free providers", async () => {
  useProvider({ requiresCredential: false });
  expect(isConfigured({ config: {} })).toBe(false);
  await expect(prepare()).resolves.toBe(false);
});

type ConfigurationOptions = NonNullable<Parameters<typeof prepareConfiguration>[0]>;

it.each([
  ["pinned", { config: { tools: { web: { search: { provider: "uninstalled-provider" } } } } }],
  [
    "selected",
    {
      runtimeWebSearch: {
        providerSource: "auto-detect",
        selectedProvider: "custom",
        diagnostics: [],
      },
    },
  ],
  [
    "configured",
    {
      runtimeWebSearch: {
        providerSource: "configured",
        providerConfigured: "custom",
        diagnostics: [],
      },
    },
  ],
  [
    "degraded",
    {
      runtimeWebSearch: {
        providerSource: "none",
        diagnostics: [{ code: "WEB_SEARCH_KEY_UNRESOLVED_NO_FALLBACK", message: "Missing key" }],
      },
    },
  ],
] satisfies [string, ConfigurationOptions][])(
  "preserves %s setup without resolving providers or auth",
  async (_label, options) => {
    const prepareAuthSource = vi.fn(async () => emptyStore());

    expect(isConfigured(options)).toBe(true);
    await expect(prepareConfiguration(options, prepareAuthSource)).resolves.toBe(true);
    expect(providersMock).not.toHaveBeenCalled();
    expect(asyncProvidersMock).not.toHaveBeenCalled();
    expect(prepareAuthSource).not.toHaveBeenCalled();
  },
);
