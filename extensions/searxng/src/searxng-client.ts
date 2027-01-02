import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { buildTimeoutAbortSignal } from "openclaw/plugin-sdk/extension-shared";
import { ProviderHttpError } from "openclaw/plugin-sdk/provider-http";
import {
  buildUnsupportedSearchFilterResponse,
  externalContentStamp,
  nativeWebSearchCodecs,
  DEFAULT_CACHE_TTL_MINUTES,
  DEFAULT_SEARCH_COUNT,
  readCachedSearchPayload,
  readResponseText,
  resolveCacheTtlMs,
  resolveSearchCount,
  resolveTimeoutSeconds,
  withSelfHostedWebSearchEndpoint,
  withTrustedWebSearchEndpoint,
  writeCachedSearchPayload,
} from "openclaw/plugin-sdk/provider-web-search";
import { resolveProviderWebSearchPluginConfig } from "openclaw/plugin-sdk/provider-web-search-config-contract";
import { normalizeSecretInput } from "openclaw/plugin-sdk/secret-input";
import { resolveReadOnlyEnvSecretRef } from "openclaw/plugin-sdk/secret-ref-readonly";
import {
  assertHttpUrlTargetsPrivateNetwork,
  isBlockedHostnameOrIp,
  isPrivateIpAddress,
  resolvePinnedHostnameWithPolicy,
} from "openclaw/plugin-sdk/ssrf-runtime";
import {
  asOptionalObjectRecord,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";

const SEARXNG_BASE_URL_ENV_VAR = "SEARXNG_BASE_URL";
const SEARXNG_BASE_URL_PATH = "plugins.entries.searxng.config.webSearch.baseUrl";
const DEFAULT_TIMEOUT_SECONDS = 20;
const MAX_RESPONSE_BYTES = 1_000_000;
function readUnresponsiveEngines(parsed: unknown) {
  const raw = asOptionalObjectRecord(parsed)?.unresponsive_engines;
  const engines: string[] = [];
  let timedOut = false;
  for (const entry of Array.isArray(raw) ? raw : []) {
    const [engine, reason] = Array.isArray(entry) ? entry : [entry];
    if (typeof engine !== "string" || engine.length === 0) {
      continue;
    }
    timedOut ||= typeof reason === "string" && SEARXNG_TIMEOUT_LABELS.has(reason);
    engines.push(typeof reason === "string" && reason !== "" ? `${engine} (${reason})` : engine);
  }
  return { engines, timedOut };
}

function normalizeBaseUrl(value: unknown): string | undefined {
  return normalizeSecretInput(value)?.replace(/\/+$/u, "") || undefined;
}

function resolveSearxngBaseUrl(config?: OpenClawConfig): string | undefined {
  const webSearch = resolveProviderWebSearchPluginConfig(config, "searxng");
  const resolved = resolveReadOnlyEnvSecretRef({
    value: webSearch?.baseUrl,
    path: SEARXNG_BASE_URL_PATH,
    cfg: config,
    expectedEnvId: SEARXNG_BASE_URL_ENV_VAR,
    normalizeValue: normalizeBaseUrl,
  });
  if (resolved.status === "available") {
    return resolved.value;
  }
  if (resolved.status === "blocked") {
    return undefined;
  }
  return normalizeBaseUrl(process.env[SEARXNG_BASE_URL_ENV_VAR]);
}

async function searxngEndpointTargetsPrivateNetwork(
  url: URL,
  signal?: AbortSignal,
): Promise<boolean> {
  if (isBlockedHostnameOrIp(url.hostname)) {
    return true;
  }
  try {
    const pinned = await resolvePinnedHostnameWithPolicy(url.hostname, {
      signal,
      policy: {
        allowPrivateNetwork: true,
        allowRfc2544BenchmarkRange: true,
      },
    });
    return pinned.addresses.every((address) => isPrivateIpAddress(address));
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}

async function validateSearxngBaseUrl(
  baseUrl: string,
  signal?: AbortSignal,
): Promise<"selfHosted" | "strict"> {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error("SearXNG base URL must be a valid http:// or https:// URL.");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("SearXNG base URL must use http:// or https://.");
  }

  if (parsed.protocol === "http:") {
    await assertHttpUrlTargetsPrivateNetwork(parsed.toString(), {
      signal,
      dangerouslyAllowPrivateNetwork: true,
      errorMessage:
        "SearXNG HTTP base URL must target a trusted private or loopback host. Use https:// for public hosts.",
    });
    return "selfHosted";
  }

  return (await searxngEndpointTargetsPrivateNetwork(parsed, signal)) ? "selfHosted" : "strict";
}

export async function runSearxngSearch(params: {
  config?: OpenClawConfig;
  query: string;
  count?: number;
  categories?: string;
  language?: string;
  country?: string;
  freshness?: string;
  date_after?: string;
  date_before?: string;
  signal?: AbortSignal;
}): Promise<Record<string, unknown>> {
  params.signal?.throwIfAborted();
  const unsupportedResponse = buildUnsupportedSearchFilterResponse(
    {
      country: params.country,
      freshness: params.freshness,
      date_after: params.date_after,
      date_before: params.date_before,
    },
    "searxng",
  );
  if (unsupportedResponse) {
    return unsupportedResponse;
  }
  const count = resolveSearchCount(
    params.count ?? params.config?.tools?.web?.search?.maxResults,
    DEFAULT_SEARCH_COUNT,
  );
  const categories =
    params.categories ??
    normalizeOptionalString(
      resolveProviderWebSearchPluginConfig(params.config, "searxng")?.categories,
    );
  const language =
    params.language ??
    normalizeOptionalString(
      resolveProviderWebSearchPluginConfig(params.config, "searxng")?.language,
    );
  const baseUrl = resolveSearxngBaseUrl(params.config);
  const timeoutSeconds = resolveTimeoutSeconds(
    params.config?.tools?.web?.search?.timeoutSeconds,
    DEFAULT_TIMEOUT_SECONDS,
  );
  const cacheTtlMs = resolveCacheTtlMs(
    params.config?.tools?.web?.search?.cacheTtlMinutes,
    DEFAULT_CACHE_TTL_MINUTES,
  );

  if (!baseUrl) {
    throw new Error(
      "SearXNG base URL is not configured. Set SEARXNG_BASE_URL or configure plugins.entries.searxng.config.webSearch.baseUrl.",
    );
  }
  const { signal, cleanup } = buildTimeoutAbortSignal({
    timeoutMs: timeoutSeconds * 1_000,
    signal: params.signal,
    operation: "searxng.web_search",
    url: baseUrl,
  });
  try {
    signal?.throwIfAborted();
    const endpointMode = await validateSearxngBaseUrl(baseUrl, signal);
    signal?.throwIfAborted();

    const cacheKey = JSON.stringify({
      provider: "searxng",
      query: params.query,
      count,
      categories: categories ?? "",
      language: language ?? "",
      baseUrl,
    });
    const cached = readCachedSearchPayload(cacheKey, cacheTtlMs);
    if (cached) {
      return cached;
    }

    const startedAt = Date.now();
    const query = params.query;
    const fetchSearxngResults = async (searchCategories: string | undefined) => {
      let url = new URL(baseUrl);
      const basePathname = url.pathname.replace(/\/+$/u, "");
      url.pathname = basePathname.endsWith("/search") ? basePathname : `${basePathname}/search`;
      url.search = "";
      url = new URL(nativeWebSearchCodecs["searxng.search"].request(url.href, query, count).url);
      if (searchCategories) {
        url.searchParams.set("categories", searchCategories);
      }
      if (language) {
        url.searchParams.set("language", language);
      }

      const withEndpoint =
        endpointMode === "selfHosted"
          ? withSelfHostedWebSearchEndpoint
          : withTrustedWebSearchEndpoint;
      return await withEndpoint(
        {
          url: url.toString(),
          timeoutSeconds,
          signal,
          init: {
            method: "GET",
            headers: {
              Accept: "application/json",
            },
          },
        },
        async (response) => {
          if (!response.ok) {
            const detail = (await readResponseText(response, { maxBytes: 64_000 })).text;
            throw new ProviderHttpError(
              `SearXNG search error (${response.status}): ${detail || response.statusText}`,
              { status: response.status },
            );
          }

          const body = await readResponseText(response, { maxBytes: MAX_RESPONSE_BYTES });
          if (body.truncated) {
            throw new Error(`SearXNG response incomplete after ${body.bytesRead} bytes.`);
          }
          const text = body.text;
          let parsed: unknown;
          try {
            parsed = JSON.parse(text);
          } catch {
            throw new Error("SearXNG returned invalid JSON.");
          }

          return {
            results: nativeWebSearchCodecs["searxng.search"].results(parsed, count),
            unresponsiveEngines: readUnresponsiveEngines(parsed),
          };
        },
      );
    };
    let page = await fetchSearxngResults(categories);
    signal?.throwIfAborted();
    if (page.results.length === 0 && categories) {
      const normalized = categories
        .split(",")
        .map((category) => category.trim().toLowerCase())
        .filter((category) => category.length > 0);
      if (normalized.length > 0 && !normalized.includes("general")) {
        const fallback = await fetchSearxngResults("general");
        signal?.throwIfAborted();
        if (
          fallback.results.length > 0 ||
          (fallback.unresponsiveEngines.engines.length === 0 && !page.unresponsiveEngines.timedOut)
        ) {
          page = fallback;
        } else {
          const { engines, timedOut } = fallback.unresponsiveEngines;
          page.unresponsiveEngines.engines = page.unresponsiveEngines.engines.concat(engines);
          page.unresponsiveEngines.timedOut ||= timedOut;
        }
      }
    }
    const {
      results,
      unresponsiveEngines: { engines, timedOut },
    } = page;
    if (results.length === 0 && engines.length > 0) {
      const message = `SearXNG returned no results and reported unresponsive engines: ${engines.join(", ")}.`;
      throw timedOut ? new DOMException(message, "TimeoutError") : new Error(message);
    }

    signal?.throwIfAborted();
    const payload = {
      query: params.query,
      provider: "searxng",
      count: results.length,
      tookMs: Date.now() - startedAt,
      externalContent: externalContentStamp("searxng"),
      results,
    } satisfies Record<string, unknown>;

    writeCachedSearchPayload(cacheKey, payload, cacheTtlMs);
    return payload;
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  } finally {
    cleanup();
  }
}

const SEARXNG_TIMEOUT_LABELS = new Set([
  "aikakatkaistu",
  "amuigh",
  "avbrott",
  "čas vypršel",
  "časový limit",
  "délai dépassé",
  "eltempiĝo",
  "expirado",
  "expirat",
  "hết thời gian",
  "időtúllépés",
  "itxarote-denbora",
  "kōniec czasu",
  "laikas baigėsi",
  "masa tamat",
  "noildze",
  "odmor",
  "panandaliang pagtigil",
  "päring aegus",
  "pauza",
  "przekroczenie czasu",
  "tempo esgotado",
  "tempo máximo",
  "tempo scaduto",
  "terfyn amser",
  "tidsavbrudd",
  "timeout",
  "tydsverloop",
  "udløbstid",
  "verlopen",
  "waktu habis",
  "zaman aşımı",
  "Zeitüberschreitung",
  "Λήξη χρόνου",
  "вакыт бетте",
  "изчакване",
  "истекло время ожидания",
  "тайм-аут",
  "тајмаут",
  "פקיעת זמן",
  "انتهت المهلة",
  "مهلت پاسخ‌دهی به پایان رسید",
  "সময় শেষ",
  "நேரம் முடிந்தது",
  "సమయం ముగిసినది",
  "වෙලාව අවසන්",
  "หมดเวลา",
  "대기 시간",
  "タイムアウト",
  "超时",
  "逾時",
]);
