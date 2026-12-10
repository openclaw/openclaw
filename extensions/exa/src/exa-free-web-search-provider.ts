import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import {
  createWebSearchProviderContractFields,
  type WebSearchProviderPlugin,
} from "openclaw/plugin-sdk/provider-web-search-contract";

const loadRuntime = createLazyRuntimeModule(
  () => import("./exa-free-web-search-provider.runtime.js"),
);

export function createExaFreeWebSearchProvider(): WebSearchProviderPlugin {
  return {
    id: "exa-free",
    label: "Exa Search (Free)",
    hint: "General web search without an API key",
    configPath: null,
    onboardingScopes: ["text-inference"],
    requiresCredential: false,
    envVars: [],
    placeholder: "(no key needed)",
    signupUrl: "https://exa.ai/",
    docsUrl: "https://docs.openclaw.ai/tools/exa-search",
    credentialPath: "",
    ...createWebSearchProviderContractFields({
      credentialPath: "",
      searchCredential: { type: "scoped", scopeId: "exa-free" },
      selectionPluginId: "exa",
    }),
    createTool: ({ searchConfig }) => ({
      description: "Search the web using Exa's free hosted service.",
      parameters: {
        type: "object",
        required: ["query"],
        properties: {
          query: { type: "string", description: "Search query." },
          count: { type: "integer", description: "Result count." },
        },
        additionalProperties: false,
      },
      execute: async (args, context) => {
        const { executeExaFreeSearch } = await loadRuntime();
        return await executeExaFreeSearch(searchConfig, args, context?.signal);
      },
    }),
  };
}
