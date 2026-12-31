import {
  formatProviderHttpErrorMessage,
  ProviderHttpError,
  readProviderJsonObjectResponse,
  redactProviderResponseErrorText,
  truncateErrorDetail,
} from "openclaw/plugin-sdk/provider-http";
import {
  buildGooglePerUserQuotaRequest,
  readGooglePlanErrorCode,
} from "openclaw/plugin-sdk/provider-transport-runtime";
import { withTrustedWebSearchEndpoint } from "openclaw/plugin-sdk/provider-web-search";
import { readResponseTextPrefix } from "openclaw/plugin-sdk/response-limit-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveGoogleApiClientHeaders } from "../google-api-client-header.js";
import { parseGoogleOauthApiKey } from "../oauth-token-shared.js";
import { formatGooglePlanError, readGooglePlanAuthError } from "../plan-errors.js";
import { finalResearchOutput } from "../research-output.js";

const GEMINI_PLAN_SEARCH_GENERATION_CONFIG = {
  thinking_level: "low",
} as const;

export async function executeGeminiPlanSearch(params: {
  apiKey: string;
  model: string;
  baseUrl: string;
  headers?: Record<string, string>;
  query: string;
  timeoutSeconds: number;
  signal?: AbortSignal;
}): Promise<{
  content: string;
  citations: { url: string; title?: string }[];
}> {
  const clientHeaders = resolveGoogleApiClientHeaders({
    baseUrl: params.baseUrl,
    api: "google-interactions",
    capability: "other",
    transport: "http",
  });
  const credential = params.apiKey.trim();
  const accessToken = credential.startsWith("{")
    ? parseGoogleOauthApiKey(credential)?.token
    : credential;
  if (!accessToken) {
    throw new Error("Google AI Ultra plan sign-in is unavailable. Sign in again with Google.");
  }
  const request = buildGooglePerUserQuotaRequest({
    baseUrl: params.baseUrl,
    accessToken,
    headers: { ...params.headers, ...clientHeaders, "Api-Revision": "2026-05-20" },
    userAgent: clientHeaders["x-goog-api-client"] ?? null,
  });
  const requestHeaders = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (value !== null && value !== undefined) {
      requestHeaders.set(name, value);
    }
  }
  return withTrustedWebSearchEndpoint(
    {
      url: request.url,
      timeoutSeconds: params.timeoutSeconds,
      signal: params.signal,
      init: {
        method: "POST",
        headers: requestHeaders,
        body: JSON.stringify({
          model: params.model,
          input: params.query,
          tools: [{ type: "google_search" }],
          generation_config: GEMINI_PLAN_SEARCH_GENERATION_CONFIG,
          stream: false,
          store: false,
        }),
      },
    },
    async (response) => {
      if (!response.ok) {
        const prefix = await readResponseTextPrefix(response, 16 * 1024, {
          signal: params.signal,
          chunkTimeoutMs: 10_000,
          onIdleTimeout: ({ chunkTimeoutMs }) =>
            new Error(`error body read stalled for ${chunkTimeoutMs}ms`),
        });
        const errorText = prefix.text;
        const authError = readGooglePlanAuthError(errorText, response.status);
        const code = authError
          ? authError === "scope-missing"
            ? "google_plan_scope_missing"
            : "google_plan_client_disabled"
          : readGooglePlanErrorCode(errorText, response.status, params.model);
        const errorMessage = formatProviderHttpErrorMessage({
          label: "Google Interactions API error",
          status: response.status,
          detail: truncateErrorDetail(
            redactProviderResponseErrorText(errorText, requestHeaders, {
              sourceTruncated: prefix.truncated,
            }),
          ),
        });
        const retryAfter = response.headers.get("retry-after");
        const message = formatGooglePlanError({
          errorMessage: retryAfter ? `${errorText}; Retry-After: ${retryAfter} seconds` : errorText,
          status: response.status,
          code,
        });
        throw new ProviderHttpError(
          (message && redactProviderResponseErrorText(message, requestHeaders)) ??
            (response.status === 401
              ? "Google rejected your Google AI Ultra plan sign-in. Sign in again with Google."
              : errorMessage),
          { status: response.status, code },
        );
      }
      const data = await readProviderJsonObjectResponse(response, "Google Interactions API error");
      if (data.status !== "completed") {
        throw new Error(`Google Interactions API completed with status: ${String(data.status)}.`);
      }
      if (!Array.isArray(data.steps)) {
        throw new Error("Gemini API error: malformed JSON response");
      }
      const texts: string[] = [];
      const citations: { url: string; title?: string }[] = [];
      for (const part of finalResearchOutput(data.steps)) {
        if (typeof part.text !== "string") {
          continue;
        }
        if (part.text) {
          texts.push(part.text);
        }
        for (const annotation of Array.isArray(part.annotations) ? part.annotations : []) {
          if (
            isRecord(annotation) &&
            annotation.type === "url_citation" &&
            typeof annotation.url === "string"
          ) {
            citations.push({
              url: annotation.url,
              title: typeof annotation.title === "string" ? annotation.title : undefined,
            });
          }
        }
      }
      const content = texts.join("\n");
      if (!content) {
        throw new Error("Gemini search returned no final answer.");
      }
      return { content, citations };
    },
  );
}
