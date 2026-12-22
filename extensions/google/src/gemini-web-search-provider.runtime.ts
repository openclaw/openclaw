import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { sha256Hex } from "openclaw/plugin-sdk/node-crypto-runtime";
import {
  isProviderAuthError,
  resolveApiKeyForProvider,
  type ResolvedProviderAuth,
} from "openclaw/plugin-sdk/provider-auth-runtime";
import {
  createProviderHttpError,
  formatProviderHttpErrorMessage,
  ProviderHttpError,
  redactProviderResponseErrorText,
  readProviderJsonObjectResponse,
  truncateErrorDetail,
} from "openclaw/plugin-sdk/provider-http";
import {
  externalContentStamp,
  buildSearchCacheKey,
  buildUnsupportedSearchFilterResponse,
  MAX_SEARCH_COUNT,
  parseWebSearchTimeFilters,
  readCachedSearchPayload,
  readConfiguredSecretString,
  readPositiveIntegerParam,
  readProviderEnvValue,
  readStringParam,
  resolveCitationRedirectUrl,
  resolveSearchCacheTtlMs,
  resolveSearchTimeoutSeconds,
  type SearchConfigRecord,
  withTrustedWebSearchEndpoint,
  wrapWebContent,
  writeCachedSearchPayload,
} from "openclaw/plugin-sdk/provider-web-search";
import type { WebSearchProviderToolDefinition } from "openclaw/plugin-sdk/provider-web-search-config-contract";
import { normalizeResolvedSecretInputString } from "openclaw/plugin-sdk/secret-input-runtime";
import { isRecord, normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveGoogleApiClientHeaders } from "../google-api-client-header.js";
import { GOOGLE_PLAN_SEARCH_DEFAULT_MODEL_ID, GOOGLE_PLAN_MODEL_IDS } from "../plan-models.js";
import { executeGeminiPlanSearch } from "./gemini-web-search-plan.js";
import {
  isOfficialGoogleAiStudioBaseUrl,
  normalizeGoogleApiBaseUrl,
} from "./google-api-base-url.js";

const DEFAULT_GEMINI_WEB_SEARCH_MODEL = "gemini-3.6-flash";

type GeminiConfig = {
  apiKey?: unknown;
  baseUrl?: unknown;
  headers?: unknown;
  model?: unknown;
  providerApiKey?: unknown;
  providerBaseUrl?: unknown;
};

type GeminiFreshness = "day" | "week" | "month" | "year";

type GeminiTimeRangeFilter = {
  startTime: string;
  endTime: string;
};

const GEMINI_PROVIDER_OWNED_HEADER_NAMES = new Set([
  "content-type",
  "x-goog-api-client",
  "x-goog-api-key",
]);

// Headers validates field syntax, but Undici does not implement Fetch's
// forbidden-request-header checks. These names can otherwise be consumed,
// ignored, or rejected only after the request reaches the transport.
const GEMINI_UNSAFE_REQUEST_HEADER_NAMES = new Set([
  "connection",
  "content-length",
  "expect",
  "host",
  "keep-alive",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function throwMalformedGeminiResponse(): never {
  throw new Error("Gemini API error: malformed JSON response");
}

const GEMINI_FRESHNESS_DAYS: Record<GeminiFreshness, number> = {
  day: 1,
  week: 7,
  month: 30,
  year: 365,
};

const GEMINI_DAY_FRESHNESS_HINT = "Prioritize web sources published in the last 24 hours.";

// Gemini's google_search.time_range_filter accepts second-precision RFC 3339
// only. Despite the underlying google.protobuf.Timestamp type accepting "0, 3,
// 6 or 9 fractional digits", the Search grounding endpoint rejects any
// non-zero fractional component with
//   "[FIELD_INVALID] Granularity of nano is not supported".
// Strip the fractional-second component before serializing.
function toGeminiTimeRangeTimestamp(date: Date): string {
  return date.toISOString().replace(/\.\d+Z$/, "Z");
}

function isoDateExclusiveEnd(value: string): string {
  const end = new Date(`${value}T00:00:00Z`);
  end.setUTCDate(end.getUTCDate() + 1);
  return toGeminiTimeRangeTimestamp(end);
}

function resolveGeminiRuntimeApiKey(gemini?: GeminiConfig): string | undefined {
  return (
    readConfiguredSecretString(gemini?.apiKey, "plugins.entries.google.config.webSearch.apiKey") ??
    readProviderEnvValue(["GEMINI_API_KEY"]) ??
    readConfiguredSecretString(gemini?.providerApiKey, "models.providers.google.apiKey")
  );
}

function resolveGeminiWebSearchHeaders(gemini?: GeminiConfig): Record<string, string> | undefined {
  if (!isRecord(gemini?.headers)) {
    return undefined;
  }
  const headers = new Headers();
  for (const [name, input] of Object.entries(gemini.headers)) {
    const path = `plugins.entries.google.config.webSearch.headers[${JSON.stringify(name)}]`;
    const value =
      typeof input === "string"
        ? input
        : normalizeResolvedSecretInputString({ value: input, path });
    if (value === undefined) {
      throw new Error(`${path} must be a string or resolved SecretRef.`);
    }
    let normalizedName: string;
    let normalizedValue: string;
    try {
      const candidate = new Headers([[name, value]]);
      const [entry] = candidate.entries();
      if (!entry) {
        throw new Error("missing normalized header entry");
      }
      [normalizedName, normalizedValue] = entry;
    } catch {
      throw new Error(`${path} is not a valid HTTP header.`);
    }
    if (GEMINI_UNSAFE_REQUEST_HEADER_NAMES.has(normalizedName)) {
      throw new Error(`${path} uses a reserved or framing HTTP header.`);
    }
    if (GEMINI_PROVIDER_OWNED_HEADER_NAMES.has(normalizedName)) {
      continue;
    }
    headers.set(normalizedName, normalizedValue);
  }
  const entries = [...headers.entries()];
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

export async function executeGeminiSearch(
  args: Record<string, unknown>,
  searchConfig?: SearchConfigRecord,
  context?: Parameters<WebSearchProviderToolDefinition["execute"]>[1],
  authContext?: { config?: OpenClawConfig; agentDir?: string },
): Promise<Record<string, unknown>> {
  context?.signal?.throwIfAborted();
  const unsupportedResponse = buildUnsupportedSearchFilterResponse(
    {
      country: args.country,
      language: args.language,
    },
    "gemini",
  );
  if (unsupportedResponse) {
    return unsupportedResponse;
  }

  const now = new Date();
  const rawFreshness = readStringParam(args, "freshness");
  const rawDateAfter = readStringParam(args, "date_after");
  const rawDateBefore = readStringParam(args, "date_before");
  const parsedTimeFilters = parseWebSearchTimeFilters({
    rawDateAfter,
    rawDateBefore,
    rawFreshness,
    freshnessProvider: "perplexity",
    invalidFreshnessMessage:
      "freshness must be day, week, month, year, or the shortcuts pd, pw, pm, py.",
    invalidDateAfterMessage: "date_after must be YYYY-MM-DD format.",
    invalidDateBeforeMessage: "date_before must be YYYY-MM-DD format.",
    invalidDateRangeMessage: "date_after must be before date_before.",
  });
  if ("error" in parsedTimeFilters) {
    return parsedTimeFilters;
  }

  const { freshness, dateAfter, dateBefore } = parsedTimeFilters;
  let timeRangeFilter: GeminiTimeRangeFilter | undefined;
  // Gemini rejects 24-hour google_search.timeRangeFilter windows, while
  // wider freshness windows still preserve the hard grounding contract.
  if (freshness && freshness !== "day") {
    const freshnessStart = new Date(now);
    freshnessStart.setUTCDate(freshnessStart.getUTCDate() - GEMINI_FRESHNESS_DAYS[freshness]);
    timeRangeFilter = {
      startTime: toGeminiTimeRangeTimestamp(freshnessStart),
      endTime: toGeminiTimeRangeTimestamp(now),
    };
  } else if (!freshness && (dateAfter || dateBefore)) {
    timeRangeFilter = {
      startTime: dateAfter ? `${dateAfter}T00:00:00Z` : "1970-01-01T00:00:00Z",
      endTime: dateBefore ? isoDateExclusiveEnd(dateBefore) : toGeminiTimeRangeTimestamp(now),
    };
  }

  const gemini = searchConfig?.gemini;
  const geminiConfig: GeminiConfig = isRecord(gemini) ? gemini : {};
  let apiKey = resolveGeminiRuntimeApiKey(geminiConfig);
  let auth: ResolvedProviderAuth | undefined;
  const profileId =
    context?.modelSelection?.provider === "google"
      ? context.modelSelection.authProfileId
      : undefined;
  if (!apiKey) {
    try {
      auth = await resolveApiKeyForProvider({
        provider: "google",
        cfg: authContext?.config,
        agentDir: authContext?.agentDir,
        capability: "web-search",
        signal: context?.signal,
        ...(profileId ? { profileId, lockedProfile: true } : {}),
      });
      apiKey = auth.apiKey;
    } catch (error) {
      if (!isProviderAuthError(error, "missing-provider-auth") || error.providerGuidance) {
        throw error;
      }
    }
  }
  if (!apiKey) {
    return {
      error: "missing_gemini_api_key",
      message:
        "web_search (gemini) needs a Google AI Ultra plan sign-in or Gemini API key. Sign in with Google, set GEMINI_API_KEY, or configure plugins.entries.google.config.webSearch.apiKey or models.providers.google.apiKey. Without search credentials, use web_fetch for a known URL or the browser tool if available.",
      docs: "https://docs.openclaw.ai/tools/web",
    };
  }

  const query = readStringParam(args, "query", { required: true });
  void readPositiveIntegerParam(args, "count", {
    max: MAX_SEARCH_COUNT,
    message: `count must be an integer from 1 to ${MAX_SEARCH_COUNT}.`,
  });
  const planAuth = auth?.mode === "oauth" ? auth : undefined;
  if (planAuth) {
    const unsupported = buildUnsupportedSearchFilterResponse(
      {
        freshness: freshness === "day" ? undefined : freshness,
        date_after: dateAfter,
        date_before: dateBefore,
      },
      "gemini (Google AI Ultra plan)",
    );
    if (unsupported) {
      return unsupported;
    }
  }
  const configuredModel = normalizeOptionalString(geminiConfig?.model);
  const model = planAuth
    ? configuredModel && GOOGLE_PLAN_MODEL_IDS.has(configuredModel)
      ? configuredModel
      : GOOGLE_PLAN_SEARCH_DEFAULT_MODEL_ID
    : (configuredModel ?? DEFAULT_GEMINI_WEB_SEARCH_MODEL);
  const baseUrl = normalizeGoogleApiBaseUrl(
    normalizeOptionalString(geminiConfig?.baseUrl) ??
      normalizeOptionalString(geminiConfig?.providerBaseUrl),
  );
  if (planAuth && !isOfficialGoogleAiStudioBaseUrl(baseUrl)) {
    throw new Error("Google AI Ultra plan search requires the official Google AI Studio endpoint.");
  }
  const operatorHeaders = resolveGeminiWebSearchHeaders(geminiConfig);
  const cacheKey = buildSearchCacheKey([
    "gemini",
    query,
    baseUrl,
    model,
    freshness,
    dateAfter,
    dateBefore,
    sha256Hex(
      JSON.stringify([
        planAuth
          ? [
              "oauth",
              authContext?.agentDir,
              planAuth.profileId ?? planAuth.source,
              planAuth.accountId,
            ]
          : ["api-key", apiKey],
        operatorHeaders,
      ]),
    ),
  ]);
  const cacheTtlMs = planAuth && !planAuth.accountId ? 0 : resolveSearchCacheTtlMs(searchConfig);
  const cached = readCachedSearchPayload(cacheKey, cacheTtlMs);
  if (cached) {
    return cached;
  }

  const start = Date.now();
  const searchQuery =
    freshness === "day"
      ? `${query}\n\nSearch recency instruction: ${GEMINI_DAY_FRESHNESS_HINT} If no matching recent sources are available, state that limitation and use the most relevant available sources.`
      : query;
  const timeoutSeconds = resolveSearchTimeoutSeconds(searchConfig);
  const signal = context?.signal;

  let result: {
    content: string;
    citations: { url: string; title?: string }[];
  };
  if (planAuth) {
    const request = {
      apiKey,
      model,
      baseUrl,
      headers: operatorHeaders,
      query: searchQuery,
      timeoutSeconds,
      signal,
    };
    try {
      result = await executeGeminiPlanSearch(request);
    } catch (error) {
      if (!(error instanceof ProviderHttpError) || error.status !== 401 || !planAuth.profileId) {
        throw error;
      }
      const refreshed = await resolveApiKeyForProvider({
        provider: "google",
        cfg: authContext?.config,
        agentDir: authContext?.agentDir,
        capability: "web-search",
        signal,
        profileId: planAuth.profileId,
        lockedProfile: true,
        forceRefresh: true,
      });
      if (
        refreshed.mode !== "oauth" ||
        !refreshed.apiKey ||
        refreshed.profileId !== planAuth.profileId ||
        refreshed.accountId !== planAuth.accountId
      ) {
        throw error;
      }
      result = await executeGeminiPlanSearch({ ...request, apiKey: refreshed.apiKey });
    }
  } else {
    const endpoint = `${baseUrl}/models/${model}:generateContent`;
    const googleSearch = timeRangeFilter === undefined ? {} : { timeRangeFilter };
    const providerHeaders = {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey,
      ...resolveGoogleApiClientHeaders({
        baseUrl,
        api: "google-generative-ai",
        capability: "other",
        transport: "http",
      }),
    };
    const requestHeaders = new Headers(operatorHeaders);
    for (const [name, value] of Object.entries(providerHeaders)) {
      requestHeaders.set(name, value);
    }
    result = await withTrustedWebSearchEndpoint(
      {
        url: endpoint,
        timeoutSeconds,
        signal,
        init: {
          method: "POST",
          headers: requestHeaders,
          body: JSON.stringify({
            contents: [{ parts: [{ text: searchQuery }] }],
            tools: [{ google_search: googleSearch }],
          }),
        },
      },
      async (res) => {
        if (!res.ok) {
          const error = await createProviderHttpError(res, "Gemini API error", {
            signal,
            requestHeaders,
          });
          error.message = error.message.replace(/key=[^&\s]+/giu, "key=***");
          throw error;
        }

        const data = await readProviderJsonObjectResponse(res, "Gemini API error");

        if (data.error !== undefined) {
          if (!isRecord(data.error)) {
            throwMalformedGeminiResponse();
          }
          const rawMessage =
            normalizeOptionalString(data.error.message) ??
            normalizeOptionalString(data.error.status) ??
            "unknown";
          const status = typeof data.error.code === "number" ? data.error.code : 0;
          throw new ProviderHttpError(
            formatProviderHttpErrorMessage({
              label: "Gemini API error",
              status,
              detail: redactProviderResponseErrorText(rawMessage, requestHeaders).replace(
                /key=[^&\s]+/giu,
                "key=***",
              ),
            }),
            { status },
          );
        }

        if (
          (data.candidates !== undefined && !Array.isArray(data.candidates)) ||
          (data.promptFeedback !== undefined && !isRecord(data.promptFeedback))
        ) {
          throwMalformedGeminiResponse();
        }
        const candidate: unknown = data.candidates?.[0];
        if (candidate !== undefined && !isRecord(candidate)) {
          throwMalformedGeminiResponse();
        }
        const candidateContent = candidate?.content;
        if (candidateContent !== undefined && !isRecord(candidateContent)) {
          throwMalformedGeminiResponse();
        }
        const parts = candidateContent?.parts;
        if (parts !== undefined && !Array.isArray(parts)) {
          throwMalformedGeminiResponse();
        }
        const content = (parts ?? [])
          .map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : undefined))
          .filter((text): text is string => Boolean(text))
          .join("\n");
        const groundingMetadata = candidate?.groundingMetadata;
        if (groundingMetadata !== undefined && !isRecord(groundingMetadata)) {
          throwMalformedGeminiResponse();
        }
        const groundingChunks = groundingMetadata?.groundingChunks;
        if (groundingChunks !== undefined && !Array.isArray(groundingChunks)) {
          throwMalformedGeminiResponse();
        }
        if (!content) {
          const reasons = [data.promptFeedback?.blockReason, candidate?.finishReason];
          if (
            reasons.some((reason) => reason !== undefined && typeof reason !== "string") ||
            parts?.some(
              (part) =>
                !isRecord(part) || (part.text !== undefined && typeof part.text !== "string"),
            )
          ) {
            throwMalformedGeminiResponse();
          }
          // No answer is not proof of zero search matches. Keep the thrown seam
          // so explicit selection and automatic fallback retain their behavior.
          const reason = reasons.map((value) => normalizeOptionalString(value)).find(Boolean);
          const detail = reason ? ` (${truncateErrorDetail(reason, 120)})` : "";
          throw new Error(`Gemini search returned no final answer${detail}.`);
        }
        const citations = (groundingChunks ?? []).flatMap((chunk) => {
          if (!isRecord(chunk) || !isRecord(chunk.web) || typeof chunk.web.uri !== "string") {
            return [];
          }
          return [
            {
              url: chunk.web.uri,
              title: typeof chunk.web.title === "string" ? chunk.web.title : undefined,
            },
          ];
        });

        return { content, citations };
      },
    );
  }
  for (let index = 0; index < result.citations.length; index += 10) {
    await Promise.all(
      result.citations.slice(index, index + 10).map(async (citation) => {
        citation.url = await resolveCitationRedirectUrl(citation.url, signal);
      }),
    );
  }
  context?.signal?.throwIfAborted();
  const payload = {
    query,
    provider: "gemini",
    model,
    tookMs: Date.now() - start,
    externalContent: externalContentStamp("gemini"),
    content: wrapWebContent(result.content),
    citations: result.citations,
  };
  writeCachedSearchPayload(cacheKey, payload, cacheTtlMs);
  return payload;
}
