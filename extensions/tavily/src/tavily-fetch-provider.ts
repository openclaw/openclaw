import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import { readPositiveIntegerParam } from "openclaw/plugin-sdk/param-readers";
import type { WebFetchProviderPlugin } from "openclaw/plugin-sdk/provider-web-fetch-contract";
import { createWebSearchProviderContractFields } from "openclaw/plugin-sdk/provider-web-search-contract";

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
    ...createWebSearchProviderContractFields({
      credentialPath: TAVILY_CREDENTIAL_PATH,
      searchCredential: { type: "scoped", scopeId: "tavily" },
      configuredCredential: { pluginId: "tavily" },
      selectionPluginId: "tavily",
    }),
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
          ...(executionContext?.sourceMaxChars !== undefined
            ? { sourceMaxChars: executionContext.sourceMaxChars }
            : { maxChars: readPositiveIntegerParam(args, "maxChars") }),
          ...(executionContext?.signal ? { signal: executionContext.signal } : {}),
        });
      },
    }),
  };
}
