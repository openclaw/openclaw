import type { CreateSessionOptions } from "@microsoft/copilot-sdk";

const COPILOT_ISOLATED_EXCLUDED_TOOLS = ["builtin:*", "mcp:*", "custom:*"] as const;

export function createCopilotIsolatedSessionRestrictions() {
  return {
    enableConfigDiscovery: false,
    agents: { definitions: [], localDiscoveryOnly: true },
    canvases: { requestRenderer: false },
    events: { includeSubAgentStreamingEvents: false },
    extensions: { enabled: false },
    git: { coauthorEnabled: false, enableHostGitOperations: false },
    hooks: { enableRepositoryHooks: false, enableHostHooks: false },
    instructions: { directories: [], skipCustomInstructions: true, onDemandDiscovery: false },
    mcp: { oauthTokenStorage: "in-memory", servers: {} },
    plugins: { directories: [] },
    skills: { directories: [], enabled: false },
    state: {
      embeddingCacheStorage: "in-memory",
      enableCrossSessionStore: false,
      infiniteSessions: { enabled: false },
      memory: { enabled: false },
      skipEmbeddingRetrieval: true,
    },
    tools: {
      definitions: [],
      availableTools: [],
      excludedTools: [...COPILOT_ISOLATED_EXCLUDED_TOOLS],
      manageScheduleEnabled: false,
    },
  } satisfies CreateSessionOptions;
}
