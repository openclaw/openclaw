// Synthetic auth and endpoint configuration for OpenAI image provider tests.
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-shared";

export function openAIImageConfig(provider: Omit<ModelProviderConfig, "models">): OpenClawConfig {
  return { models: { providers: { openai: { ...provider, models: [] } } } };
}

function createOpenAIOAuthProfile(access = "codex-access", refresh = "codex-refresh") {
  return {
    type: "oauth" as const,
    provider: "openai",
    access,
    refresh,
    expires: Date.now() + 60_000,
  };
}

export function createCodexOAuthAuthStore() {
  return {
    version: 1 as const,
    profiles: {
      "openai:default": createOpenAIOAuthProfile(),
    },
  };
}

export function createCodexApiKeyAuthStore() {
  return {
    version: 1 as const,
    profiles: {
      "openai:manual": {
        type: "api_key" as const,
        provider: "openai",
        key: "codex-api-key",
      },
    },
  };
}

export function createCodexTokenAuthStore() {
  return {
    version: 1 as const,
    profiles: {
      "openai:token": {
        type: "token" as const,
        provider: "openai",
        token: "codex-token",
      },
    },
  };
}

export function createMixedCodexAuthStore() {
  return {
    version: 1 as const,
    profiles: {
      ...createCodexTokenAuthStore().profiles,
      ...createCodexApiKeyAuthStore().profiles,
    },
  };
}

export function createMixedOpenAIAuthStore() {
  return {
    version: 1 as const,
    profiles: {
      "openai:chatgpt": createOpenAIOAuthProfile(),
      "openai:default": {
        type: "api_key" as const,
        provider: "openai",
        key: "openai-key",
      },
    },
  };
}

export const noopRelease = async () => {};
export const generatedPngRequest = {
  response: {
    json: async () => ({ data: [{ b64_json: Buffer.from("png-bytes").toString("base64") }] }),
  },
  release: noopRelease,
};

export function imageItem(
  result: string | null = Buffer.from("codex-image").toString("base64"),
  status?: string,
) {
  return { type: "image_generation_call", result, ...(status ? { status } : {}) };
}

export function done(item = imageItem()) {
  return { type: "response.output_item.done", item };
}

export function completed(output: unknown[] = []) {
  return { type: "response.completed", response: { output } };
}

export const imageCredentialCases = [
  ["https://myresource.openai.azure.com/v1", "configured-key", "api-key", "configured-key"],
  ["https://api.openai.com/v1", "configured-key", "authorization", "Bearer environment-key"],
  ["https://myresource.openai.azure.com/v1", undefined, "api-key", "environment-key"],
  ["https://myresource.openai.azure.com/v1", "", "api-key", "environment-key"],
] as const;

type ProviderHttp = typeof import("openclaw/plugin-sdk/provider-http");
export type RequestCall = Parameters<ProviderHttp["postJsonRequest"]>[0];
export type AuthResolutionCall = Parameters<
  typeof import("openclaw/plugin-sdk/provider-auth-runtime").resolveApiKeyForProvider
>[0];
