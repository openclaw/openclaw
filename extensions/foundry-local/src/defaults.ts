import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-shared";
import type { LocalModelSummary } from "./models.js";

export const FOUNDRY_LOCAL_PROVIDER_ID = "foundry-local";
export const FOUNDRY_LOCAL_AUTH_MARKER = "foundry-local-local";
export const FOUNDRY_LOCAL_MAX_OUTPUT_TOKENS = 2_048;

export function foundryModelRef(id: string): string {
  return `${FOUNDRY_LOCAL_PROVIDER_ID}/${id}`;
}

/** Returns the Foundry model id for `foundry-local/<id>` refs, else undefined. */
export function parseFoundryModelRef(ref: string | undefined): string | undefined {
  const prefix = `${FOUNDRY_LOCAL_PROVIDER_ID}/`;
  return ref?.startsWith(prefix) && ref.length > prefix.length
    ? ref.slice(prefix.length)
    : undefined;
}

export function buildFoundryLocalProviderConfig(
  models: readonly LocalModelSummary[],
): ModelProviderConfig {
  return {
    // The SDK picks a dynamic loopback port per worker; the stream substitutes it per request.
    baseUrl: "http://127.0.0.1",
    api: "openai-completions",
    authHeader: false,
    timeoutSeconds: 120,
    models: models.map((model) => ({
      id: model.id,
      name: model.alias,
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: model.contextWindow,
      maxTokens: Math.min(model.maxOutputTokens, FOUNDRY_LOCAL_MAX_OUTPUT_TOKENS),
      compat: {
        // Tool calling and JSON schema were not proven per model on SDK 2.5.0.
        supportsTools: false,
        supportsJsonSchemaResponseFormat: false,
        supportsDeveloperRole: true,
        supportsUsageInStreaming: true,
      },
    })),
  };
}
