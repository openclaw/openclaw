import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import {
  createWebSearchProviderContractFields,
  WEB_SEARCH_QUERY_COUNT_PROPERTIES,
  type WebSearchProviderPlugin,
} from "openclaw/plugin-sdk/provider-web-search-contract";

const loadRuntime = createLazyRuntimeModule(() => import("./web-search-runtime.js"));

export function createOpenAIWebSearchProvider(): WebSearchProviderPlugin {
  return {
    id: "openai",
    label: "OpenAI Responses Search",
    hint: "Search with the conversation's OpenAI API model",
    requiresCredential: false,
    envVars: [],
    placeholder: "(uses the selected OpenAI account)",
    signupUrl: "https://platform.openai.com",
    credentialPath: "",
    ...createWebSearchProviderContractFields({
      credentialPath: "",
      searchCredential: { type: "none" },
      selectionPluginId: "openai",
    }),
    createTool: (ctx) => ({
      description: "Search the web through the selected OpenAI Responses model.",
      parameters: {
        type: "object",
        properties: WEB_SEARCH_QUERY_COUNT_PROPERTIES,
        required: ["query"],
        additionalProperties: false,
      },
      execute: async (args, execution) => (await loadRuntime()).searchOpenAI(ctx, args, execution),
    }),
  };
}
