import { resolveIntegerOption } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { normalizeResolvedSecretInputString } from "../../config/types.secrets.js";
import { readProviderEnvValue } from "../../secrets/provider-credential-values.js";
import { createLazyPromise } from "../../shared/lazy-promise.js";
import { normalizeSecretInput } from "../../utils/normalize-secret-input.js";
import { createProviderErrorTextRedactor, ProviderHttpError } from "../provider-http-errors.js";
import { readPositiveIntegerParam, readToolStringParam } from "./common.js";
import {
  mergeScopedSearchConfig,
  resolveProviderWebSearchPluginConfig,
} from "./web-search-provider-config.js";
import {
  DEFAULT_CACHE_TTL_MINUTES,
  DEFAULT_TIMEOUT_SECONDS,
  normalizeCacheKey,
  readCache,
  readResponseText,
  resolveCacheTtlMs,
  resolveTimeoutSeconds,
  writeCache,
} from "./web-shared.js";
import type { CacheEntry } from "./web-shared.js";

const loadWebGuardedFetch = createLazyPromise(() => import("./web-guarded-fetch.js"));

type WebSearchEndpointOptions = {
  url: string;
  timeoutSeconds: number;
  init: RequestInit;
  signal?: AbortSignal;
};

type WebSearchEndpointRunner = <T>(
  params: WebSearchEndpointOptions,
  run: (response: Response) => Promise<T>,
) => Promise<T>;

type PostWebToolsJsonParams = {
  url: string;
  timeoutSeconds: number;
  apiKey: string;
  body: Record<string, unknown>;
  errorLabel: string;
  maxErrorBytes?: number;
  extraHeaders?: Record<string, string>;
  signal?: AbortSignal;
};

export type SearchConfigRecord = NonNullable<
  NonNullable<OpenClawConfig["tools"]>["web"]
>["search"] &
  Record<string, unknown>;

export const DEFAULT_SEARCH_COUNT = 5;
export const MAX_SEARCH_COUNT = 10;
const SEARCH_CACHE = new Map<string, CacheEntry<Record<string, unknown>>>();

export function externalContentStamp(provider: string): {
  untrusted: true;
  source: "web_search";
  wrapped: true;
  provider: string;
} {
  return { untrusted: true, source: "web_search", wrapped: true, provider };
}

export function resolveSearchTimeoutSeconds(searchConfig?: SearchConfigRecord): number {
  return resolveTimeoutSeconds(searchConfig?.timeoutSeconds, DEFAULT_TIMEOUT_SECONDS);
}

export function resolveSearchCacheTtlMs(searchConfig?: SearchConfigRecord): number {
  return resolveCacheTtlMs(searchConfig?.cacheTtlMinutes, DEFAULT_CACHE_TTL_MINUTES);
}

export function resolveSearchCount(value: unknown, fallback: number): number {
  return resolveIntegerOption(value, fallback, { min: 1, max: MAX_SEARCH_COUNT });
}

export function readConfiguredSecretString(value: unknown, path: string): string | undefined {
  return normalizeSecretInput(normalizeResolvedSecretInputString({ value, path })) || undefined;
}

export function readWebSearchApiKey(
  value: unknown,
  path: string,
  envVars: string[],
): string | undefined {
  return readConfiguredSecretString(value, path) ?? readProviderEnvValue(envVars);
}

export function readWebSearchQueryAndCount(
  args: Record<string, unknown>,
  searchConfig?: SearchConfigRecord,
): { query: string; count: number | undefined } {
  return {
    query: readToolStringParam(args, "query", { required: true }),
    count:
      readPositiveIntegerParam(args, "count", {
        max: MAX_SEARCH_COUNT,
        message: `count must be an integer from 1 to ${MAX_SEARCH_COUNT}.`,
      }) ?? searchConfig?.maxResults,
  };
}

export async function withTrustedWebSearchEndpoint<T>(
  params: WebSearchEndpointOptions,
  run: (response: Response) => Promise<T>,
): Promise<T> {
  const { withTrustedWebToolsEndpoint } = await loadWebGuardedFetch();
  return withTrustedWebToolsEndpoint(params, async ({ response }) => run(response));
}

export async function withSelfHostedWebSearchEndpoint<T>(
  params: WebSearchEndpointOptions,
  run: (response: Response) => Promise<T>,
): Promise<T> {
  const { withSelfHostedWebToolsEndpoint } = await loadWebGuardedFetch();
  return withSelfHostedWebToolsEndpoint(params, async ({ response }) => run(response));
}

async function withPinnedTrustedHostWebSearchEndpoint<T>(
  params: WebSearchEndpointOptions,
  run: (response: Response) => Promise<T>,
): Promise<T> {
  const { withPinnedTrustedHostWebToolsEndpoint } = await loadWebGuardedFetch();
  return withPinnedTrustedHostWebToolsEndpoint(params, async ({ response }) => run(response));
}

export async function postTrustedWebToolsJson<T>(
  params: PostWebToolsJsonParams,
  parseResponse: (response: Response) => Promise<T>,
): Promise<T> {
  return postWebToolsJson(withTrustedWebSearchEndpoint, params, parseResponse);
}

export async function postPinnedTrustedHostWebToolsJson<T>(
  params: PostWebToolsJsonParams,
  parseResponse: (response: Response) => Promise<T>,
): Promise<T> {
  return postWebToolsJson(withPinnedTrustedHostWebSearchEndpoint, params, parseResponse);
}

async function postWebToolsJson<T>(
  withEndpoint: WebSearchEndpointRunner,
  params: PostWebToolsJsonParams,
  parseResponse: (response: Response) => Promise<T>,
): Promise<T> {
  const headers = new Headers(params.extraHeaders);
  headers.set("Accept", "application/json");
  headers.set("Authorization", `Bearer ${params.apiKey}`);
  headers.set("Content-Type", "application/json");
  return withEndpoint(
    {
      url: params.url,
      timeoutSeconds: params.timeoutSeconds,
      signal: params.signal,
      init: {
        method: "POST",
        headers,
        body: JSON.stringify(params.body),
      },
    },
    async (response) => {
      if (!response.ok) {
        return await throwWebSearchApiError(response, params.errorLabel, {
          headers,
          maxBytes: params.maxErrorBytes,
          signal: params.signal,
        });
      }
      return await parseResponse(response);
    },
  );
}

export async function throwWebSearchApiError(
  res: Response,
  providerLabel: string,
  request?: { headers: HeadersInit; maxBytes?: number; signal?: AbortSignal },
): Promise<never> {
  const detail = await readResponseText(res, { maxBytes: request?.maxBytes ?? 64_000 });
  request?.signal?.throwIfAborted();
  const redact = createProviderErrorTextRedactor({
    headers: new Headers(request?.headers),
    defaultAuthHeader: "Authorization",
    defaultAuthPrefix: "Bearer ",
  });
  const message = redact(detail.text || res.statusText, {
    truncated: Boolean(detail.text) && detail.truncated,
  });
  throw new ProviderHttpError(`${providerLabel} API error (${res.status}): ${message}`, {
    status: res.status,
  });
}

export function resolveSiteName(url: string | undefined): string | undefined {
  return URL.parse(url ?? "")?.hostname;
}

const BRAVE_FRESHNESS_RANGE = /^(\d{4}-\d{2}-\d{2})to(\d{4}-\d{2}-\d{2})$/;

type WebSearchFreshnessProvider = "brave" | "perplexity";
type WebSearchRecencyFreshness = "day" | "week" | "month" | "year";
type ParsedWebSearchFreshness<Provider extends WebSearchFreshnessProvider> =
  Provider extends "perplexity" ? WebSearchRecencyFreshness : string;

export const FRESHNESS_TO_RECENCY: Record<string, string> = {
  pd: "day",
  pw: "week",
  pm: "month",
  py: "year",
};
const RECENCY_TO_FRESHNESS: Record<string, string> = Object.fromEntries(
  Object.entries(FRESHNESS_TO_RECENCY).map(([freshness, recency]) => [recency, freshness]),
);
const BRAVE_FRESHNESS_SHORTCUTS = new Set(Object.keys(FRESHNESS_TO_RECENCY));
const PERPLEXITY_RECENCY_VALUES = new Set(Object.values(FRESHNESS_TO_RECENCY));

const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const PERPLEXITY_DATE_PATTERN = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/;

function isValidIsoDate(value: string): boolean {
  if (!ISO_DATE_PATTERN.test(value)) {
    return false;
  }
  const [year, month, day] = value.split("-").map((part) => Number.parseInt(part, 10));
  if (year === undefined || month === undefined || day === undefined) {
    return false;
  }

  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

export function isoToPerplexityDate(iso: string): string | undefined {
  const match = iso.match(ISO_DATE_PATTERN);
  if (!match) {
    return undefined;
  }
  const [, year, month, day] = match;
  if (year === undefined || month === undefined || day === undefined) {
    return undefined;
  }
  return `${Number.parseInt(month, 10)}/${Number.parseInt(day, 10)}/${year}`;
}

export function normalizeToIsoDate(value: string): string | undefined {
  const trimmed = value.trim();
  const match = trimmed.match(PERPLEXITY_DATE_PATTERN);
  if (!match) {
    return isValidIsoDate(trimmed) ? trimmed : undefined;
  }
  const [, month, day, year] = match;
  if (year === undefined || month === undefined || day === undefined) {
    return undefined;
  }
  const iso = `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
  return isValidIsoDate(iso) ? iso : undefined;
}

export function parseIsoDateRange(params: {
  rawDateAfter?: string;
  rawDateBefore?: string;
  invalidDateAfterMessage: string;
  invalidDateBeforeMessage: string;
  invalidDateRangeMessage: string;
  docs?: string;
}):
  | { dateAfter?: string; dateBefore?: string }
  | {
      error: "invalid_date" | "invalid_date_range";
      message: string;
      docs: string;
    } {
  const docs = params.docs ?? "https://docs.openclaw.ai/tools/web";
  const dateAfter = params.rawDateAfter ? normalizeToIsoDate(params.rawDateAfter) : undefined;
  if (params.rawDateAfter && !dateAfter) {
    return {
      error: "invalid_date",
      message: params.invalidDateAfterMessage,
      docs,
    };
  }

  const dateBefore = params.rawDateBefore ? normalizeToIsoDate(params.rawDateBefore) : undefined;
  if (params.rawDateBefore && !dateBefore) {
    return {
      error: "invalid_date",
      message: params.invalidDateBeforeMessage,
      docs,
    };
  }

  if (dateAfter && dateBefore && dateAfter > dateBefore) {
    return {
      error: "invalid_date_range",
      message: params.invalidDateRangeMessage,
      docs,
    };
  }

  return { dateAfter, dateBefore };
}

export function normalizeFreshness(
  value: string | undefined,
  provider: WebSearchFreshnessProvider,
): string | undefined {
  if (!value) {
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }

  const lower = normalizeLowercaseStringOrEmpty(trimmed);
  if (BRAVE_FRESHNESS_SHORTCUTS.has(lower)) {
    const recency = FRESHNESS_TO_RECENCY[lower];
    return provider === "brave" ? lower : recency;
  }
  if (PERPLEXITY_RECENCY_VALUES.has(lower)) {
    const freshness = RECENCY_TO_FRESHNESS[lower];
    return provider === "perplexity" ? lower : freshness;
  }
  if (provider === "brave") {
    const match = trimmed.match(BRAVE_FRESHNESS_RANGE);
    if (match) {
      const [, start, end] = match;
      if (start && end && isValidIsoDate(start) && isValidIsoDate(end) && start <= end) {
        return `${start}to${end}`;
      }
    }
  }

  return undefined;
}

export function parseWebSearchTimeFilters<Provider extends WebSearchFreshnessProvider>(params: {
  rawFreshness?: string;
  rawDateAfter?: string;
  rawDateBefore?: string;
  freshnessProvider: Provider;
  invalidFreshnessMessage: string;
  invalidDateAfterMessage: string;
  invalidDateBeforeMessage: string;
  invalidDateRangeMessage: string;
  conflictingTimeFiltersMessage?: string;
  docs?: string;
}):
  | {
      freshness?: ParsedWebSearchFreshness<Provider>;
      dateAfter?: string;
      dateBefore?: string;
    }
  | {
      error:
        | "invalid_freshness"
        | "invalid_date"
        | "invalid_date_range"
        | "conflicting_time_filters";
      message: string;
      docs: string;
    } {
  const docs = params.docs ?? "https://docs.openclaw.ai/tools/web";
  const freshness = params.rawFreshness
    ? normalizeFreshness(params.rawFreshness, params.freshnessProvider)
    : undefined;
  if (params.rawFreshness && !freshness) {
    return {
      error: "invalid_freshness",
      message: params.invalidFreshnessMessage,
      docs,
    };
  }

  if (params.rawFreshness && (params.rawDateAfter || params.rawDateBefore)) {
    return {
      error: "conflicting_time_filters",
      message:
        params.conflictingTimeFiltersMessage ??
        "freshness and date_after/date_before cannot be used together. Use either freshness (day/week/month/year) or a date range (date_after/date_before), not both.",
      docs,
    };
  }

  const parsedDateRange = parseIsoDateRange(params);
  if ("error" in parsedDateRange) {
    return parsedDateRange;
  }

  return freshness
    ? {
        freshness: freshness as ParsedWebSearchFreshness<Provider>,
        ...parsedDateRange,
      }
    : parsedDateRange;
}

export function readCachedSearchPayload(
  cacheKey: string,
  ttlMs?: number,
): Record<string, unknown> | undefined {
  const cached = readCache(SEARCH_CACHE, cacheKey, ttlMs);
  return cached ? { ...cached.value, cached: true } : undefined;
}

export function buildSearchCacheKey(parts: Array<string | number | boolean | undefined>): string {
  return normalizeCacheKey(
    parts.map((part) => (part === undefined ? "default" : String(part))).join(":"),
  );
}

export function writeCachedSearchPayload(
  cacheKey: string,
  payload: Record<string, unknown>,
  ttlMs: number,
): void {
  writeCache(SEARCH_CACHE, cacheKey, payload, ttlMs);
}

export function buildUnsupportedSearchFilterResponse(
  params: Record<string, unknown>,
  provider: string,
  docs = "https://docs.openclaw.ai/tools/web",
):
  | {
      error: string;
      message: string;
      docs: string;
    }
  | undefined {
  const unsupported = ["country", "language", "freshness", "date_after", "date_before"].find(
    (name) => typeof params[name] === "string" && params[name].trim(),
  );
  if (!unsupported) {
    return undefined;
  }

  const isDateFilter = unsupported === "date_after" || unsupported === "date_before";
  const label = isDateFilter ? "date_after/date_before filtering" : `${unsupported} filtering`;
  const supportedLabel = isDateFilter ? "date filtering" : label;

  return {
    error: unsupported.startsWith("date_")
      ? "unsupported_date_filter"
      : `unsupported_${unsupported}`,
    message: `${label} is not supported by the ${provider} provider. Only Brave and Perplexity support ${supportedLabel}.`,
    docs,
  };
}

export function resolveScopedWebSearchEndpointConfig(params: {
  config?: Record<string, unknown>;
  searchConfig?: SearchConfigRecord;
  providerId: string;
  apiKeyNoun: string;
  envVar: string;
  docs: string;
  missingApiKeyDocs?: string;
  defaultEndpoint: string;
  endpointPathname: string;
}):
  | { errorPayload: { error: string; message: string; docs: string } }
  | { searchConfig: SearchConfigRecord | undefined; apiKey: string; endpoint: string } {
  const { providerId, envVar, endpointPathname } = params;
  const mergedSearchConfig = mergeScopedSearchConfig(
    params.searchConfig,
    providerId,
    resolveProviderWebSearchPluginConfig(params.config, providerId),
  );
  // SAFETY: mergeScopedSearchConfig returns the same search config record shape when defined.
  const searchConfig = mergedSearchConfig as SearchConfigRecord | undefined;
  const providerConfig = asOptionalRecord(searchConfig?.[providerId]);
  const apiKey = readWebSearchApiKey(
    providerConfig?.apiKey,
    `plugins.entries.${providerId}.config.webSearch.apiKey`,
    [envVar],
  );
  if (!apiKey) {
    return {
      errorPayload: {
        error: `missing_${providerId}_api_key`,
        message: `web_search (${providerId}) needs ${params.apiKeyNoun}. Set ${envVar} in the Gateway environment, or configure plugins.entries.${providerId}.config.webSearch.apiKey.`,
        docs: params.missingApiKeyDocs ?? params.docs,
      },
    };
  }
  const configured = normalizeOptionalString(providerConfig?.baseUrl);
  if (!configured) {
    return { searchConfig, apiKey, endpoint: params.defaultEndpoint };
  }
  const invalidBaseUrl = {
    errorPayload: {
      error: "invalid_base_url",
      message: `plugins.entries.${providerId}.config.webSearch.baseUrl must be a valid http(s) URL.`,
      docs: params.docs,
    },
  };
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(configured) && !/^https?:\/\//i.test(configured)) {
    return invalidBaseUrl;
  }
  let parsed: URL;
  try {
    parsed = new URL(/^https?:\/\//i.test(configured) ? configured : `https://${configured}`);
  } catch {
    return invalidBaseUrl;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return invalidBaseUrl;
  }
  const pathname = parsed.pathname.replace(/\/+$/, "");
  parsed.pathname = pathname.endsWith(endpointPathname)
    ? pathname
    : `${pathname}${endpointPathname}`;
  parsed.hash = "";
  return { searchConfig, apiKey, endpoint: parsed.toString() };
}
