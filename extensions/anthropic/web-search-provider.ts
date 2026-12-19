import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import {
  WEB_SEARCH_QUERY_COUNT_PROPERTIES,
  type WebSearchProviderPlugin,
} from "openclaw/plugin-sdk/provider-web-search-contract";
import { createClaudeCliWebSearchProvider as createContract } from "./web-search-contract-api.js";

const loadWebSearchRuntime = createLazyRuntimeModule(
  () => import("./web-search-provider.runtime.js"),
);

export function createClaudeCliWebSearchProvider(): WebSearchProviderPlugin {
  return {
    ...createContract(),
    createTool: (ctx) => ({
      description:
        "Search the web using the host-prepared Claude CLI session selection and return native source URLs. No standalone account or model fallback.",
      parameters: {
        type: "object",
        properties: WEB_SEARCH_QUERY_COUNT_PROPERTIES,
        required: ["query"],
        additionalProperties: false,
      },
      execute: async (args, executionContext) => {
        const { executeClaudeCliWebSearchProviderTool } = await loadWebSearchRuntime();
        return await executeClaudeCliWebSearchProviderTool(ctx, args, executionContext);
      },
    }),
  };
}
