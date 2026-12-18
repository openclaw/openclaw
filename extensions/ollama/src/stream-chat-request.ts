import { normalizeOllamaWireModelId } from "./model-id.js";
import type { OllamaThinkValue } from "./stream-compat.js";
import type { OllamaChatMessage } from "./stream-messages.js";

interface OllamaChatRequest {
  model: string;
  messages: OllamaChatMessage[];
  stream: boolean;
  tools?: OllamaTool[];
  options?: Record<string, unknown>;
  think?: OllamaThinkValue;
  format?: "json" | Record<string, unknown>;
}

export interface OllamaTool {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

type OllamaChatRequestParams = {
  modelId: string;
  providerId?: string;
  messages: OllamaChatMessage[];
  tools?: OllamaTool[];
  options?: Record<string, unknown>;
  requestParams?: Record<string, unknown>;
  stream?: boolean;
};

export function buildOllamaChatRequest(params: OllamaChatRequestParams): OllamaChatRequest {
  return buildChatRequest(params, "reference");
}

export function buildChatRequest(
  params: OllamaChatRequestParams,
  source: "reference" | "selected",
): OllamaChatRequest {
  // A selected ID already excludes the provider. Its first segment can be
  // an installed namespace, even if it matches the configured provider key.
  return {
    model:
      source === "selected"
        ? params.modelId.trim()
        : normalizeOllamaWireModelId(params.modelId, params.providerId, "active"),
    messages: params.messages,
    stream: params.stream ?? true,
    ...(params.tools && params.tools.length > 0 ? { tools: params.tools } : {}),
    ...(params.options ? { options: params.options } : {}),
    ...params.requestParams,
  };
}
