import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import {
  enablePluginInConfig,
  type WebFetchProviderPlugin,
} from "openclaw/plugin-sdk/provider-web-fetch-contract";
import {
  getScopedCredentialValue,
  resolveProviderWebSearchPluginConfig,
  setProviderWebSearchPluginConfigValue,
  setScopedCredentialValue,
} from "openclaw/plugin-sdk/provider-web-search-contract";

const TAVILY_CREDENTIAL_PATH = "plugins.entries.tavily.config.webSearch.apiKey";

const loadTavilyClientModule = createLazyRuntimeModule(() => import("./tavily-client.js"));

export function createTavilyWebFetchProvider(): WebFetchProviderPlugin {
  return {
    id: "tavily",
    label: "Tavily Extract",
    hint: "Reads pages web_fetch cannot read itself, using your Tavily API key",
    credentialLabel: "Tavily API key",
    envVars: ["TAVILY_API_KEY"],
    placeholder: "tvly-...",
    signupUrl: "https://tavily.com/",
    docsUrl: "https://docs.openclaw.ai/tools/tavily",
    autoDetectOrder: 70,
    credentialPath: TAVILY_CREDENTIAL_PATH,
    getCredentialValue: (fetchConfig) => getScopedCredentialValue(fetchConfig, "tavily"),
    setCredentialValue: (fetchConfigTarget, value) =>
      setScopedCredentialValue(fetchConfigTarget, "tavily", value),
    getConfiguredCredentialFallback: (config) => {
      const value = resolveProviderWebSearchPluginConfig(config, "tavily")?.apiKey;
      return value === undefined ? undefined : { path: TAVILY_CREDENTIAL_PATH, value };
    },
    setConfiguredCredentialValue: (configTarget, value) =>
      setProviderWebSearchPluginConfigValue(configTarget, "tavily", "apiKey", value),
    applySelectionConfig: (config) => enablePluginInConfig(config, "tavily").config,
    createTool: ({ config }) => ({
      description: "Fetch a page using Tavily Extract.",
      parameters: {},
      execute: async (args, executionContext) => {
        executionContext?.signal?.throwIfAborted();
        const { runTavilyFetch } = await loadTavilyClientModule();
        return await runTavilyFetch({
          cfg: config,
          url: typeof args.url === "string" ? args.url : "",
          extractMode: args.extractMode === "text" ? "text" : "markdown",
          sourceMaxChars: executionContext?.sourceMaxChars,
          ...(executionContext?.signal ? { signal: executionContext.signal } : {}),
        });
      },
    }),
  };
}
