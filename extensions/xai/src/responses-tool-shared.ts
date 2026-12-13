import { readProviderJsonObjectResponse } from "openclaw/plugin-sdk/provider-http";
import {
  buildResponsesSearchRequest,
  postTrustedWebToolsJson,
  resolveTimeoutSeconds,
  type ResponsesSearchResponse,
} from "openclaw/plugin-sdk/provider-web-search";
import { normalizeOptionalString as trimString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveXaiCatalogEntry } from "../model-definitions.js";
import { isXaiGrokReleaseAtLeast } from "../model-id.js";
import { applyXaiRuntimeModelCompat } from "../runtime-model-compat.js";

const XAI_RESPONSES_BASE_URL = "https://api.x.ai/v1";
export const XAI_RESPONSES_ENDPOINT = `${XAI_RESPONSES_BASE_URL}/responses`;
// Grok search answers routinely take 20-30 s, so a 30 s deadline cut off normal answers.
const XAI_RESPONSES_DEFAULT_TIMEOUT_SECONDS = 60;

export function resolveXaiResponsesTimeoutSeconds(configured: unknown): number {
  return resolveTimeoutSeconds(configured, XAI_RESPONSES_DEFAULT_TIMEOUT_SECONDS);
}

/** Typed deadline the tool boundary reports as a timeout. */
class XaiResponsesTimeoutError extends Error {
  override readonly name = "TimeoutError";
  readonly code = "ETIMEDOUT";
  readonly timeoutMs: number;

  constructor(label: string, timeoutSeconds: number, cause: Error) {
    super(`${label} timed out after ${timeoutSeconds}s. Try a simpler request.`, { cause });
    this.timeoutMs = timeoutSeconds * 1_000;
  }
}

export function wrapXaiResponsesTimeout(
  error: unknown,
  label: string,
  timeoutSeconds: number,
): never {
  if (
    error instanceof Error &&
    !(error instanceof XaiResponsesTimeoutError) &&
    (error.name === "AbortError" ||
      error.name === "TimeoutError" ||
      error.message === "This operation was aborted")
  ) {
    throw new XaiResponsesTimeoutError(label, timeoutSeconds, error);
  }
  throw error;
}

export function resolveXaiResponsesEndpoint(baseUrl?: unknown): string {
  return `${(trimString(baseUrl) ?? XAI_RESPONSES_BASE_URL).replace(/\/+$/, "")}/responses`;
}

export function resolveXaiToolDefaultReasoningEffort(
  model: string,
  preferred: "none" | "low",
): "none" | "low" | undefined {
  // Per-model tool defaults must survive changes to the setup default.
  return model === "grok-4.3" || isXaiGrokReleaseAtLeast(model, [4, 6]) ? preferred : undefined;
}

function buildXaiResponsesToolBody(params: {
  model: string;
  inputText: string;
  tools: Array<Record<string, unknown>>;
  maxTurns?: number;
  reasoningEffort?: "none" | "low" | "medium" | "high";
}): Record<string, unknown> {
  const requested = params.reasoningEffort;
  let reasoningEffort: string | undefined = requested;
  const model = requested ? resolveXaiCatalogEntry(params.model) : undefined;
  if (requested && model) {
    const levels = applyXaiRuntimeModelCompat(model).thinkingLevelMap;
    const level = requested === "none" ? "off" : requested;
    // Direct tools must obey the same supported efforts as agent requests.
    reasoningEffort = levels[level] ?? (level === "off" ? levels.minimal : undefined) ?? undefined;
  }
  return buildResponsesSearchRequest({ ...params, reasoningEffort });
}

export async function requestXaiResponsesTool<T>(
  params: Parameters<typeof buildXaiResponsesToolBody>[0] & {
    apiKey: string;
    endpoint: string;
    /** Operator-configured deadline; unset uses the xAI Responses default. */
    timeoutSeconds?: unknown;
    /** Tool name for errors, such as "xAI X search". */
    label: string;
    signal?: AbortSignal;
  },
  parseResponse: (data: ResponsesSearchResponse) => T,
): Promise<T> {
  const timeoutSeconds = resolveXaiResponsesTimeoutSeconds(params.timeoutSeconds);
  try {
    return await postTrustedWebToolsJson(
      {
        url: params.endpoint,
        timeoutSeconds,
        apiKey: params.apiKey,
        ...(params.signal ? { signal: params.signal } : {}),
        body: buildXaiResponsesToolBody(params),
        errorLabel: "xAI",
      },
      async (response) =>
        parseResponse(await readProviderJsonObjectResponse(response, `${params.label} failed`)),
    );
  } catch (error) {
    // The caller's own cancellation or deadline is not this request's timeout.
    if (params.signal?.aborted) {
      throw error;
    }
    return wrapXaiResponsesTimeout(error, params.label, timeoutSeconds);
  }
}
