import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import {
  createWebSearchProviderContractFields,
  type WebSearchProviderPlugin,
} from "openclaw/plugin-sdk/provider-web-search-contract";
import { PARALLEL_FREE_SESSION_ID_MAX_LENGTH } from "./parallel-free-web-search-provider.shared.js";
import { ParallelSearchSchema } from "./parallel-web-search-provider.js";

const ParallelFreeSearchSchema = {
  ...ParallelSearchSchema,
  properties: {
    ...ParallelSearchSchema.properties,
    session_id: {
      ...ParallelSearchSchema.properties.session_id,
      maxLength: PARALLEL_FREE_SESSION_ID_MAX_LENGTH,
    },
  },
} satisfies Record<string, unknown>;

const loadParallelFreeWebSearchRuntime = createLazyRuntimeModule(
  () => import("./parallel-free-web-search-provider.runtime.js"),
);

export function createParallelFreeWebSearchProvider(): WebSearchProviderPlugin {
  return {
    id: "parallel-free",
    label: "Parallel Search (Free)",
    hint: "Free web search via Parallel's hosted Search MCP — no API key required",
    configPath: null,
    onboardingScopes: ["text-inference"],
    requiresCredential: false,
    envVars: [],
    placeholder: "(no key needed)",
    signupUrl: "https://parallel.ai",
    docsUrl: "https://docs.openclaw.ai/tools/parallel-search",
    credentialPath: "",
    ...createWebSearchProviderContractFields({
      credentialPath: "",
      searchCredential: { type: "scoped", scopeId: "parallel-free" },
      selectionPluginId: "parallel",
    }),
    createTool: (ctx) => ({
      description:
        "Search the web using Parallel's free Search MCP (no API key). Returns ranked, LLM-optimized dense excerpts from web sources. Pass an `objective` describing the underlying question along with 2-3 short keyword `search_queries` (Parallel's recommended pairing). For multi-step research, thread the prior result's `sessionId` back in as `session_id` to keep Parallel's context grouped.",
      parameters: ParallelFreeSearchSchema,
      execute: async (args, context) => {
        const { executeParallelFreeWebSearchProviderTool } =
          await loadParallelFreeWebSearchRuntime();
        return await executeParallelFreeWebSearchProviderTool(ctx, args, context?.signal);
      },
    }),
  };
}
