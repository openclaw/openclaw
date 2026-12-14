import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { ResponseFormatTextConfig } from "openai/resources/responses/responses.js";

const JSON_SCHEMA_RESPONSE_FORMAT_NAME = "openclaw_response";
const OLLAMA_CLOUD_ORIGIN = "https://ollama.com";

export function lacksOpenAIJsonSchemaSupport(rawModelId: string | undefined): boolean {
  if (typeof rawModelId !== "string") {
    return true;
  }
  const modelId = rawModelId.startsWith("ft:") ? (rawModelId.split(":")[1] ?? "") : rawModelId;
  if (
    /^(?:gpt-3\.5|gpt-4(?:-|$)|o1-mini|o1-preview|chatgpt-|gpt-4o-(?:mini-)?(?:audio|realtime|search))/i.test(
      modelId,
    )
  ) {
    return true;
  }
  const [, mini, snapshot] = /^gpt-4o(-mini)?-(\d{4}-\d{2}-\d{2})$/i.exec(modelId) ?? [];
  return snapshot !== undefined && snapshot < (mini ? "2024-07-18" : "2024-08-06");
}

export function shouldOmitOllamaCompatResponseFormat(params: {
  provider: string;
  baseUrl: string;
  hasTools: () => boolean;
}): boolean {
  if (!params.provider.includes("ollama")) {
    return false;
  }
  if (params.hasTools()) {
    return true;
  }
  return URL.parse(params.baseUrl)?.origin === OLLAMA_CLOUD_ORIGIN;
}

/**
 * Maps the shared JSON Schema option to Chat Completions while preserving the
 * older provider-shaped json_object/json_schema inputs accepted by model params.
 */
export function resolveOpenAICompletionsResponseFormat(
  responseFormat: Record<string, unknown> | undefined,
  supportsJsonSchemaResponseFormat: boolean,
): Record<string, unknown> | undefined {
  if (!responseFormat) {
    return undefined;
  }
  if (
    responseFormat.type === "json_object" ||
    responseFormat.type === "text" ||
    (responseFormat.type === "json_schema" && isRecord(responseFormat.json_schema))
  ) {
    return responseFormat;
  }
  if (!supportsJsonSchemaResponseFormat) {
    return undefined;
  }
  return {
    type: "json_schema",
    json_schema: {
      name: JSON_SCHEMA_RESPONSE_FORMAT_NAME,
      schema: responseFormat,
    },
  };
}

/** Maps shared or provider-shaped structured-output options to the Responses API text format. */
export function resolveOpenAIResponsesTextFormat(
  responseFormat: Record<string, unknown>,
): ResponseFormatTextConfig {
  if (responseFormat.type === "json_schema") {
    const descriptor = isRecord(responseFormat.json_schema)
      ? responseFormat.json_schema
      : responseFormat;
    // SAFETY: Caller-authored native name/schema fields pass through for provider validation.
    return { ...descriptor, type: "json_schema" } as ResponseFormatTextConfig;
  }
  if (responseFormat.type === "json_object" || responseFormat.type === "text") {
    return { ...responseFormat, type: responseFormat.type };
  }
  return {
    type: "json_schema",
    name: JSON_SCHEMA_RESPONSE_FORMAT_NAME,
    schema: responseFormat,
  };
}
