import { ensureRecord } from "@openclaw/normalization-core/record-coerce";
import type { OpenClawConfig } from "../config/config.js";
import type {
  PluginWebFetchProviderEntry,
  PluginWebSearchProviderEntry,
} from "../plugins/types.js";
import { getPath } from "./path-utils.js";

export type ProviderUnderTest = "brave" | "gemini" | "grok" | "kimi" | "perplexity" | "duckduckgo";
type Surface = "webSearch" | "webFetch";
export { ensureRecord };

export function createWebCredentialEntry(
  surface: Surface,
  apiKey: unknown,
  options: { enabled?: boolean } = {},
) {
  return { ...options, config: { [surface]: { apiKey } } };
}

export function providerPluginId(provider: ProviderUnderTest): string {
  const aliases: Partial<Record<ProviderUnderTest, string>> = {
    gemini: "google",
    grok: "xai",
    kimi: "moonshot",
  };
  return aliases[provider] ?? provider;
}

function fallback(config: OpenClawConfig | undefined, path: string[]) {
  const value = getPath(config, path);
  return value === undefined ? undefined : { path: path.join("."), value };
}

function baseProvider(id: string, pluginId: string, surface: Surface) {
  const credentialPath = `plugins.entries.${pluginId}.config.${surface}.apiKey`;
  return {
    id,
    pluginId,
    label: id,
    hint: `${id} test provider`,
    envVars: [`${id.toUpperCase()}_API_KEY`],
    placeholder: `${id}-...`,
    signupUrl: `https://example.com/${id}`,
    credentialPath,
    inactiveSecretPaths: [credentialPath],
    getCredentialValue: (config?: Record<string, unknown>) => config?.apiKey,
    setCredentialValue: (config: Record<string, unknown>, value: unknown) => {
      config.apiKey = value;
    },
    getConfiguredCredentialValue: (config?: OpenClawConfig) =>
      getPath(config, ["plugins", "entries", pluginId, "config", surface, "apiKey"]),
    setConfiguredCredentialValue: (config: OpenClawConfig, value: unknown) => {
      const plugins = ensureRecord(config as Record<string, unknown>, "plugins");
      const entries = ensureRecord(plugins, "entries");
      const entry = ensureRecord(entries, pluginId);
      ensureRecord(ensureRecord(entry, "config"), surface).apiKey = value;
    },
    createTool: () => null,
  };
}

export function createTestProvider(params: {
  provider: ProviderUnderTest;
  pluginId: string;
  order: number;
}): PluginWebSearchProviderEntry {
  const { provider, pluginId, order } = params;
  return {
    ...baseProvider(provider, pluginId, "webSearch"),
    autoDetectOrder: order,
    ...(provider === "duckduckgo"
      ? {
          requiresCredential: false,
          envVars: [],
          placeholder: "(no key needed)",
          credentialPath: "",
          inactiveSecretPaths: [],
          getCredentialValue: () => "duckduckgo-no-key-needed",
        }
      : { requiresCredential: undefined }),
    getConfiguredCredentialFallback: (config) =>
      provider === "gemini"
        ? fallback(config, ["models", "providers", "google", "apiKey"])
        : undefined,
    resolveRuntimeMetadata:
      provider === "perplexity"
        ? () => ({ perplexityTransport: "search_api" as const })
        : undefined,
  };
}

export function buildTestWebSearchProviders(): PluginWebSearchProviderEntry[] {
  return (["brave", "gemini", "grok", "kimi", "perplexity", "duckduckgo"] as const).map(
    (provider, index) =>
      createTestProvider({
        provider,
        pluginId: providerPluginId(provider),
        order: provider === "duckduckgo" ? 100 : (index + 1) * 10,
      }),
  );
}

export function createTestFetchProvider(id: string, pluginId: string): PluginWebFetchProviderEntry {
  return baseProvider(id, pluginId, "webFetch");
}

export function buildTestWebFetchProviders(): PluginWebFetchProviderEntry[] {
  return [
    {
      ...createTestFetchProvider("firecrawl", "firecrawl"),
      requiresCredential: false,
      placeholder: "fc-...",
      getConfiguredCredentialFallback: (config) =>
        fallback(config, ["plugins", "entries", "firecrawl", "config", "webSearch", "apiKey"]),
    },
  ];
}
