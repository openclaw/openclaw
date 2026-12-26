import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { sha256Hex } from "openclaw/plugin-sdk/node-crypto-runtime";
import {
  parseDateStringTimestampMs,
  resolveIntegerOption,
} from "openclaw/plugin-sdk/number-runtime";
import { readProviderJsonResponse } from "openclaw/plugin-sdk/provider-http";
import { markdownToText, truncateText } from "openclaw/plugin-sdk/provider-web-fetch";
import {
  externalContentStamp,
  normalizeCacheKey,
  postPinnedTrustedHostWebToolsJson,
  postTrustedWebToolsJson,
  readCache,
  readCachedSearchPayload,
  resolvePositiveTimeoutSeconds,
  resolveSearchCacheTtlMs,
  writeCache,
  writeCachedSearchPayload,
} from "openclaw/plugin-sdk/provider-web-search";
import { resolveProviderWebSearchPluginConfig } from "openclaw/plugin-sdk/provider-web-search-config-contract";
import { normalizeSecretInput } from "openclaw/plugin-sdk/secret-input";
import { assertPluginCapabilitySecretAvailable } from "openclaw/plugin-sdk/secret-input-runtime";
import { resolveReadOnlyEnvSecretRef } from "openclaw/plugin-sdk/secret-ref-readonly";
import {
  truncateSanitizedExternalContent,
  wrapExternalContent,
  wrapWebContent,
} from "openclaw/plugin-sdk/security-runtime";
import { SsrFBlockedError, isBlockedHostnameOrIp } from "openclaw/plugin-sdk/ssrf-runtime";
import { isRecord, normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";

const DEFAULT_TAVILY_BASE_URL = "https://api.tavily.com";
const DEFAULT_TAVILY_SEARCH_TIMEOUT_SECONDS = 30;
const DEFAULT_TAVILY_EXTRACT_TIMEOUT_SECONDS = 60;
const TAVILY_API_KEY_ENV_VAR = "TAVILY_API_KEY";
const TAVILY_API_KEY_CONFIG_PATH = "plugins.entries.tavily.config.webSearch.apiKey";

function requireTavilyApiKey(cfg: OpenClawConfig | undefined, tool: string): string {
  assertPluginCapabilitySecretAvailable(TAVILY_API_KEY_CONFIG_PATH);
  const search = resolveProviderWebSearchPluginConfig(cfg, "tavily");
  const resolved = resolveReadOnlyEnvSecretRef({
    value: search?.apiKey,
    path: TAVILY_API_KEY_CONFIG_PATH,
    cfg,
    expectedEnvId: TAVILY_API_KEY_ENV_VAR,
    normalizeValue: normalizeSecretInput,
  });
  const apiKey =
    resolved.status === "available"
      ? resolved.value
      : resolved.status === "blocked"
        ? undefined
        : normalizeSecretInput(process.env.TAVILY_API_KEY);
  if (!apiKey) {
    throw new Error(
      `${tool} needs a Tavily API key. Set TAVILY_API_KEY in the Gateway environment, or configure plugins.entries.tavily.config.webSearch.apiKey.`,
    );
  }
  return apiKey;
}

function resolveTavilyBaseUrl(cfg?: OpenClawConfig): string {
  const search = resolveProviderWebSearchPluginConfig(cfg, "tavily");
  const configured =
    (normalizeOptionalString(search?.baseUrl) ?? "") ||
    normalizeSecretInput(process.env.TAVILY_BASE_URL) ||
    "";
  return configured || DEFAULT_TAVILY_BASE_URL;
}

const EXTRACT_CACHE = new Map<
  string,
  { value: Record<string, unknown>; expiresAt: number; insertedAt: number }
>();
const DEFAULT_SEARCH_COUNT = 5;
const TAVILY_SEARCH_MAX_CONTENT_CHARS = 20_000;
const TAVILY_EXTRACT_RESPONSE_MAX_BYTES = 64 * 1024 * 1024;
const TAVILY_EXTRACT_MAX_CONTENT_CHARS = 20_000;
const TAVILY_EXTRACT_MAX_ERROR_CHARS = 4_000;
const TAVILY_EXTRACT_MAX_RESULTS = 20;
const TAVILY_RESULT_URL_MAX_CHARS = 2_048;
const TAVILY_PUBLISHED_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ][\d:.+Z-]{0,20})?$/u;

function normalizeTavilyResultUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > TAVILY_RESULT_URL_MAX_CHARS) {
    return undefined;
  }
  try {
    const url = new URL(value);
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.href.length > TAVILY_RESULT_URL_MAX_CHARS
    ) {
      return undefined;
    }
    return url.href === `${value}/` ? value : url.href;
  } catch {
    return undefined;
  }
}

function normalizeTavilyPublishedDate(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 31) {
    return undefined;
  }
  if (TAVILY_PUBLISHED_DATE_RE.test(value)) {
    const calendarDate = value.slice(0, 10);
    const timestamp = parseDateStringTimestampMs(calendarDate);
    return timestamp !== undefined && new Date(timestamp).toISOString().startsWith(calendarDate)
      ? value
      : undefined;
  }
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toUTCString() === value
    ? date.toISOString()
    : undefined;
}

function resolveEndpoint(baseUrl: string, pathname: string): string {
  const url = new URL(baseUrl);
  url.pathname = url.pathname.replace(/\/$/, "") + pathname;
  return url.toString();
}

function usesDefaultTavilyHost(baseUrl: string): boolean {
  return new URL(baseUrl).hostname === new URL(DEFAULT_TAVILY_BASE_URL).hostname;
}

async function postTavilyJson(params: {
  baseUrl: string;
  pathname: "/extract" | "/search";
  timeoutSeconds: number;
  apiKey: string;
  body: Record<string, unknown>;
  errorLabel: string;
  responseMaxBytes?: number;
  signal?: AbortSignal;
}): Promise<Record<string, unknown>> {
  const postJson = usesDefaultTavilyHost(params.baseUrl)
    ? postTrustedWebToolsJson
    : postPinnedTrustedHostWebToolsJson;
  return postJson(
    {
      url: resolveEndpoint(params.baseUrl, params.pathname),
      timeoutSeconds: params.timeoutSeconds,
      apiKey: params.apiKey,
      body: params.body,
      errorLabel: params.errorLabel,
      extraHeaders: { "X-Client-Source": "openclaw" },
      ...(params.signal ? { signal: params.signal } : {}),
    },
    async (response) =>
      readProviderJsonResponse<Record<string, unknown>>(response, params.errorLabel, {
        maxBytes: params.responseMaxBytes,
      }),
  );
}

export async function runTavilySearch(params: {
  cfg?: OpenClawConfig;
  query: string;
  searchDepth?: string;
  topic?: string;
  maxResults?: number;
  includeAnswer?: boolean;
  timeRange?: string;
  includeDomains?: string[];
  excludeDomains?: string[];
  timeoutSeconds?: number;
  signal?: AbortSignal;
}): Promise<Record<string, unknown>> {
  params.signal?.throwIfAborted();
  const apiKey = requireTavilyApiKey(params.cfg, "web_search (tavily)");
  const count = resolveIntegerOption(params.maxResults, DEFAULT_SEARCH_COUNT, { min: 1, max: 20 });
  const timeoutSeconds = resolvePositiveTimeoutSeconds(
    params.timeoutSeconds,
    DEFAULT_TAVILY_SEARCH_TIMEOUT_SECONDS,
  );
  const baseUrl = resolveTavilyBaseUrl(params.cfg);

  const cacheKey = normalizeCacheKey(
    JSON.stringify({
      type: "tavily-search",
      credential: sha256Hex(apiKey),
      q: params.query,
      count,
      baseUrl,
      searchDepth: params.searchDepth,
      topic: params.topic,
      includeAnswer: params.includeAnswer,
      timeRange: params.timeRange,
      includeDomains: params.includeDomains,
      excludeDomains: params.excludeDomains,
    }),
  );
  const cacheTtlMs = resolveSearchCacheTtlMs(params.cfg?.tools?.web?.search);
  const cached = readCachedSearchPayload(cacheKey, cacheTtlMs);
  if (cached) {
    return cached;
  }

  const body: Record<string, unknown> = {
    query: params.query,
    max_results: count,
    ...(params.searchDepth ? { search_depth: params.searchDepth } : {}),
    ...(params.topic ? { topic: params.topic } : {}),
    ...(params.includeAnswer ? { include_answer: true } : {}),
    ...(params.timeRange ? { time_range: params.timeRange } : {}),
    ...(params.includeDomains?.length ? { include_domains: params.includeDomains } : {}),
    ...(params.excludeDomains?.length ? { exclude_domains: params.excludeDomains } : {}),
  };

  const start = Date.now();
  const payload = await postTavilyJson({
    baseUrl,
    pathname: "/search",
    timeoutSeconds,
    apiKey,
    body,
    errorLabel: "Tavily Search",
    ...(params.signal ? { signal: params.signal } : {}),
  });
  params.signal?.throwIfAborted();

  const rawResults = Array.isArray(payload.results) ? payload.results : [];
  let remainingSearchContentChars = TAVILY_SEARCH_MAX_CONTENT_CHARS;
  let searchTruncated = rawResults.length > count;
  const wrapBoundedSearchContent = (value: string): string => {
    const bounded = truncateSanitizedExternalContent(value, remainingSearchContentChars);
    searchTruncated ||= bounded.truncated;
    remainingSearchContentChars -= bounded.text.length;
    return wrapWebContent(bounded.text, "web_search");
  };
  const results = rawResults.slice(0, count).flatMap((entry: unknown) => {
    if (!isRecord(entry)) {
      return [];
    }
    const url = normalizeTavilyResultUrl(entry.url);
    if (!url) {
      return [];
    }
    const published = normalizeTavilyPublishedDate(entry.published_date);
    return [
      {
        title: typeof entry.title === "string" ? wrapBoundedSearchContent(entry.title) : "",
        url,
        snippet: typeof entry.content === "string" ? wrapBoundedSearchContent(entry.content) : "",
        score: typeof entry.score === "number" ? entry.score : undefined,
        ...(published ? { published } : {}),
      },
    ];
  });

  const result: Record<string, unknown> = {
    query: params.query,
    provider: "tavily",
    count: results.length,
    tookMs: Date.now() - start,
    externalContent: externalContentStamp("tavily"),
    results,
  };
  if (typeof payload.answer === "string" && payload.answer) {
    result.answer = wrapBoundedSearchContent(payload.answer);
  }
  if (searchTruncated) {
    result.truncated = true;
  }

  writeCachedSearchPayload(cacheKey, result, cacheTtlMs);
  return result;
}

function assertTavilyFetchTargetAllowed(url: string): void {
  const parsed = URL.parse(url);
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
    throw new SsrFBlockedError("Tavily fetch needs an HTTP or HTTPS URL.");
  }
  if (parsed.username || parsed.password) {
    throw new SsrFBlockedError("Tavily fetch does not accept URLs with embedded credentials.");
  }
  if (isBlockedHostnameOrIp(parsed.hostname)) {
    throw new SsrFBlockedError(
      `Blocked hostname or private/internal IP in Tavily fetch URL: ${parsed.hostname}`,
    );
  }
}

export async function runTavilyFetch(params: {
  cfg?: OpenClawConfig;
  url: string;
  extractMode: "markdown" | "text";
  maxChars?: number;
  sourceMaxChars?: number;
  signal?: AbortSignal;
}): Promise<Record<string, unknown>> {
  params.signal?.throwIfAborted();
  assertTavilyFetchTargetAllowed(params.url);
  const payload = await postTavilyJson({
    baseUrl: resolveTavilyBaseUrl(params.cfg),
    pathname: "/extract",
    timeoutSeconds: DEFAULT_TAVILY_EXTRACT_TIMEOUT_SECONDS,
    apiKey: requireTavilyApiKey(params.cfg, "web_fetch (tavily)"),
    body: { urls: [params.url], extract_depth: "advanced" },
    errorLabel: "Tavily Extract",
    responseMaxBytes: TAVILY_EXTRACT_RESPONSE_MAX_BYTES,
    ...(params.signal ? { signal: params.signal } : {}),
  });
  params.signal?.throwIfAborted();

  const page = Array.isArray(payload.results) ? payload.results.find(isRecord) : undefined;
  const markdown = typeof page?.raw_content === "string" ? page.raw_content : "";
  if (!markdown) {
    const failure = Array.isArray(payload.failed_results)
      ? payload.failed_results.find(isRecord)
      : undefined;
    const detail =
      typeof failure?.error === "string"
        ? truncateSanitizedExternalContent(failure.error, TAVILY_EXTRACT_MAX_ERROR_CHARS).text
        : "";
    throw new Error(
      detail
        ? `Tavily fetch failed: ${wrapWebContent(detail, "web_fetch")}`
        : "Tavily fetch returned no content.",
    );
  }
  const text = params.extractMode === "text" ? markdownToText(markdown) : markdown;
  const pageInfo = { extractor: "tavily", rawLength: text.length };
  if (params.sourceMaxChars !== undefined) {
    return { ...pageInfo, ...truncateText(text, params.sourceMaxChars) };
  }
  const bounded = truncateSanitizedExternalContent(
    text,
    Math.min(params.maxChars ?? TAVILY_EXTRACT_MAX_CONTENT_CHARS, TAVILY_EXTRACT_MAX_CONTENT_CHARS),
  );
  const wrapped = wrapExternalContent(bounded.text, { source: "web_fetch", includeWarning: false });
  return {
    ...pageInfo,
    externalContent: { untrusted: true, source: "web_fetch", wrapped: true },
    truncated: bounded.truncated,
    length: wrapped.length,
    text: wrapped,
  };
}

export async function runTavilyExtract(params: {
  cfg?: OpenClawConfig;
  urls: string[];
  query?: string;
  extractDepth?: string;
  chunksPerSource?: number;
  includeImages?: boolean;
  timeoutSeconds?: number;
  signal?: AbortSignal;
}): Promise<Record<string, unknown>> {
  params.signal?.throwIfAborted();
  const apiKey = requireTavilyApiKey(params.cfg, "tavily_extract");
  const baseUrl = resolveTavilyBaseUrl(params.cfg);
  const timeoutSeconds = resolvePositiveTimeoutSeconds(
    params.timeoutSeconds,
    DEFAULT_TAVILY_EXTRACT_TIMEOUT_SECONDS,
  );

  const cacheKey = normalizeCacheKey(
    JSON.stringify({
      type: "tavily-extract",
      credential: sha256Hex(apiKey),
      urls: params.urls,
      baseUrl,
      query: params.query,
      extractDepth: params.extractDepth,
      chunksPerSource: params.chunksPerSource,
      includeImages: params.includeImages,
    }),
  );
  const cached = readCache(EXTRACT_CACHE, cacheKey);
  if (cached) {
    return { ...cached.value, cached: true };
  }

  const body: Record<string, unknown> = {
    urls: params.urls,
    ...(params.query ? { query: params.query } : {}),
    ...(params.extractDepth ? { extract_depth: params.extractDepth } : {}),
    ...(params.chunksPerSource ? { chunks_per_source: params.chunksPerSource } : {}),
    ...(params.includeImages ? { include_images: true } : {}),
  };

  const start = Date.now();
  const payload = await postTavilyJson({
    baseUrl,
    pathname: "/extract",
    timeoutSeconds,
    apiKey,
    body,
    errorLabel: "Tavily Extract",
    responseMaxBytes: TAVILY_EXTRACT_RESPONSE_MAX_BYTES,
    ...(params.signal ? { signal: params.signal } : {}),
  });
  params.signal?.throwIfAborted();

  const rawResults = Array.isArray(payload.results) ? payload.results : [];
  let remainingContentChars = TAVILY_EXTRACT_MAX_CONTENT_CHARS;
  let remainingErrorChars = TAVILY_EXTRACT_MAX_ERROR_CHARS;
  let remainingImages = TAVILY_EXTRACT_MAX_RESULTS;
  let truncated = rawResults.length > TAVILY_EXTRACT_MAX_RESULTS;
  const wrapBoundedContent = (value: string, budget: "content" | "error"): string => {
    const available = budget === "content" ? remainingContentChars : remainingErrorChars;
    const bounded = truncateSanitizedExternalContent(value, available);
    truncated ||= bounded.truncated;
    if (budget === "content") {
      remainingContentChars -= bounded.text.length;
    } else {
      remainingErrorChars -= bounded.text.length;
    }
    return wrapExternalContent(bounded.text, { source: "web_fetch", includeWarning: false });
  };
  const results = rawResults.slice(0, TAVILY_EXTRACT_MAX_RESULTS).flatMap((entry: unknown) => {
    if (!isRecord(entry)) {
      return [];
    }
    const url = normalizeTavilyResultUrl(entry.url);
    if (!url) {
      return [];
    }
    const rawImages = Array.isArray(entry.images) ? entry.images : undefined;
    const images = rawImages?.slice(0, remainingImages).flatMap((image: unknown) => {
      const imageUrl = normalizeTavilyResultUrl(image);
      return imageUrl
        ? [wrapExternalContent(imageUrl, { source: "web_fetch", includeWarning: false })]
        : [];
    });
    if (rawImages && images) {
      truncated ||= rawImages.length > remainingImages;
      remainingImages -= images.length;
    }
    return [
      {
        url,
        rawContent:
          typeof entry.raw_content === "string"
            ? wrapBoundedContent(entry.raw_content, "content")
            : "",
        ...(typeof entry.content === "string"
          ? { content: wrapBoundedContent(entry.content, "content") }
          : {}),
        ...(images ? { images } : {}),
      },
    ];
  });
  const rawFailedResults = Array.isArray(payload.failed_results) ? payload.failed_results : [];
  truncated ||= rawFailedResults.length > TAVILY_EXTRACT_MAX_RESULTS;
  const failedResults = rawFailedResults
    .slice(0, TAVILY_EXTRACT_MAX_RESULTS)
    .flatMap((entry: unknown) => {
      if (!isRecord(entry)) {
        return [];
      }
      const url = normalizeTavilyResultUrl(entry.url);
      return url && typeof entry.error === "string"
        ? [{ url, error: wrapBoundedContent(entry.error, "error") }]
        : [];
    });

  const result: Record<string, unknown> = {
    provider: "tavily",
    count: results.length,
    tookMs: Date.now() - start,
    externalContent: {
      untrusted: true,
      source: "web_fetch",
      provider: "tavily",
      wrapped: true,
    },
    results,
    ...(failedResults.length > 0 ? { failedResults } : {}),
    ...(truncated ? { truncated: true } : {}),
  };

  writeCache(EXTRACT_CACHE, cacheKey, result, resolveSearchCacheTtlMs());
  return result;
}
