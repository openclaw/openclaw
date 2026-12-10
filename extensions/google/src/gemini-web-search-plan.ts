import {
  formatProviderHttpErrorMessage,
  ProviderHttpError,
  readProviderJsonObjectResponse,
  readProviderResponseErrorText,
  truncateErrorDetail,
} from "openclaw/plugin-sdk/provider-http";
import {
  buildGooglePerUserQuotaRequest,
  readGooglePlanErrorCode,
} from "openclaw/plugin-sdk/provider-transport-runtime";
import { withTrustedWebSearchEndpoint } from "openclaw/plugin-sdk/provider-web-search";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { parseGeminiAuth } from "../gemini-auth.js";
import { resolveGoogleApiClientHeaders } from "../google-api-client-header.js";
import { formatGooglePlanError, readGooglePlanAuthError } from "../plan-errors.js";
import { requestGooglePlanReconsent } from "../plan-oauth.js";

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
  const bearer = parseGeminiAuth(params.apiKey).headers.Authorization;
  if (!bearer) {
    throw new Error("Google AI Ultra plan sign-in is unavailable. Sign in again with Google.");
  }
  const request = buildGooglePerUserQuotaRequest({
    baseUrl: params.baseUrl,
    accessToken: bearer.slice("Bearer ".length),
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
          stream: false,
          store: false,
        }),
      },
    },
    async (response) => {
      if (!response.ok) {
        const errorText = await readProviderResponseErrorText(
          response,
          16 * 1024,
          requestHeaders,
          params.signal,
        );
        const authError = readGooglePlanAuthError(errorText, response.status);
        const code = authError
          ? authError === "scope-missing"
            ? "google_plan_scope_missing"
            : "google_plan_client_disabled"
          : readGooglePlanErrorCode(errorText, response.status, params.model);
        if (authError === "scope-missing") {
          await requestGooglePlanReconsent();
        }
        const errorMessage = formatProviderHttpErrorMessage({
          label: "Google Interactions API error",
          status: response.status,
          detail: truncateErrorDetail(errorText),
        });
        const retryAfter = response.headers.get("retry-after");
        const message = formatGooglePlanError({
          errorMessage: retryAfter ? `${errorText}; Retry-After: ${retryAfter} seconds` : errorText,
          status: response.status,
          code,
        });
        throw new ProviderHttpError(
          message ??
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
      for (const step of data.steps) {
        if (!isRecord(step)) {
          throw new Error("Gemini API error: malformed JSON response");
        }
        if (step.type !== "model_output" || !Array.isArray(step.content)) {
          continue;
        }
        for (const part of step.content) {
          if (!isRecord(part) || part.type !== "text" || typeof part.text !== "string") {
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
      }
      const content = texts.join("\n");
      if (!content) {
        throw new Error("Gemini search returned no final answer.");
      }
      return { content, citations };
    },
  );
}
