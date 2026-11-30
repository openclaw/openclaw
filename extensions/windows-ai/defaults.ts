import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-shared";

export const WINDOWS_AI_PROVIDER_ID = "windows-ai";
const WINDOWS_AI_MODEL_ID = "aion-instruct-preview";
export const WINDOWS_AI_MODEL_REF = `${WINDOWS_AI_PROVIDER_ID}/${WINDOWS_AI_MODEL_ID}`;
export const WINDOWS_AI_LOCAL_AUTH_MARKER = "windows-ai-local";

export function buildWindowsAiProviderConfig(): ModelProviderConfig {
  return {
    // The shared model config requires an endpoint; helper inference never sends HTTP.
    baseUrl: "http://127.0.0.1",
    api: "openai-completions",
    authHeader: false,
    timeoutSeconds: 600,
    models: [
      {
        id: WINDOWS_AI_MODEL_ID,
        name: "Aion Instruct (preview)",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        // The helper reports neither limit. These are OpenClaw budgets for prompt assembly;
        // the helper cannot enforce maxTokens, so it is never sent.
        contextWindow: 4_096,
        maxTokens: 1_024,
        compat: {
          supportsTools: false,
          supportsJsonSchemaResponseFormat: false,
          supportsDeveloperRole: false,
          supportsUsageInStreaming: false,
        },
      },
    ],
  };
}
