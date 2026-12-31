import * as claude from "openclaw/plugin-sdk/claude-model-runtime";
import type { CliBackendPlugin } from "openclaw/plugin-sdk/cli-backend";

const ZAI_CLAUDE_AGENT_SDK_BACKEND_ID = "zai-claude-agent-sdk";
const ZAI_ANTHROPIC_BASE_URL = "https://api.z.ai/api/anthropic";

function loadZaiClaudeBackend(): CliBackendPlugin {
  if (typeof claude.buildClaudeAgentSdkCliBackend !== "function") {
    throw new Error("This OpenClaw host does not support the optional Z.AI Claude Code runtime");
  }
  const backend = claude.buildClaudeAgentSdkCliBackend({
    backendId: ZAI_CLAUDE_AGENT_SDK_BACKEND_ID,
    modelProvider: "zai",
    defaultModelRef: "zai/glm-4.7",
    endpoint: ZAI_ANTHROPIC_BASE_URL,
    apiKeyAsAuthToken: true,
    modelAliases: {},
    supportsOneMillionModelSuffix: false,
    subscriptionAuthDispatch: false,
  });
  return {
    ...backend,
    config: {
      ...backend.config,
      clearEnv: [...(backend.config.clearEnv ?? []), "ZAI_API_KEY", "Z_AI_API_KEY"],
    },
  };
}
export function buildZaiClaudeAgentSdkBackend(): CliBackendPlugin {
  let runtime: CliBackendPlugin | undefined;
  const loadRuntime = () => (runtime ??= loadZaiClaudeBackend());
  return {
    id: ZAI_CLAUDE_AGENT_SDK_BACKEND_ID,
    modelProvider: "zai",
    subscriptionAuthDispatch: false,
    config: { command: "" },
    loadRuntime,
    prepareExecution: (context) => loadRuntime().prepareExecution?.(context),
  };
}
