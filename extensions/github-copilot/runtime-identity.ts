import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { ModelRequestHeaders } from "openclaw/plugin-sdk/llm";
import { buildCopilotIdeHeaders } from "openclaw/plugin-sdk/provider-auth";
import { normalizeResolvedSecretInputString } from "openclaw/plugin-sdk/secret-input";

const COPILOT_RUNTIME_INTEGRATION_ID = "copilot-developer-cli";

export function buildCopilotRuntimeHeaders(params?: {
  config?: OpenClawConfig;
  headers?: Record<string, string>;
}): Record<string, string>;
export function buildCopilotRuntimeHeaders(params: {
  config?: OpenClawConfig;
  headers?: ModelRequestHeaders;
}): ModelRequestHeaders;
export function buildCopilotRuntimeHeaders(params?: {
  config?: OpenClawConfig;
  headers?: ModelRequestHeaders;
}): ModelRequestHeaders {
  const provider = params?.config?.models?.providers?.["github-copilot"];
  let integrationId = COPILOT_RUNTIME_INTEGRATION_ID;
  for (const headers of [provider?.headers, provider?.request?.headers, params?.headers]) {
    for (const [name, value] of Object.entries(headers ?? {})) {
      if (name.toLowerCase() === "copilot-integration-id") {
        integrationId =
          normalizeResolvedSecretInputString({
            value,
            path: "models.providers.github-copilot.headers.Copilot-Integration-Id",
          }) ?? integrationId;
      }
    }
  }
  const headers = Object.fromEntries(
    Object.entries(params?.headers ?? {}).filter(
      ([name]) => name.toLowerCase() !== "copilot-integration-id",
    ),
  );
  return {
    ...buildCopilotIdeHeaders(),
    "Openai-Organization": "github-copilot",
    ...headers,
    "Copilot-Integration-Id": integrationId,
  };
}
