import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  isNonSecretApiKeyMarker,
  normalizeOptionalSecretInput,
} from "openclaw/plugin-sdk/provider-auth";
import { resolveEnvApiKey } from "openclaw/plugin-sdk/provider-auth-runtime";
import {
  ProviderHttpError,
  readProviderJsonResponse,
  redactProviderResponseErrorText,
} from "openclaw/plugin-sdk/provider-http";
import {
  externalContentStamp,
  readPositiveIntegerParam,
  readResponseText,
  readStringParam,
  resolveProviderWebSearchPluginConfig,
  resolveSearchCount,
  resolveSiteName,
  resolveTimeoutSeconds,
  resolveWebSearchProviderCredential,
  truncateText,
  wrapWebContent,
  type SearchConfigRecord,
  type WebSearchProviderPlugin,
} from "openclaw/plugin-sdk/provider-web-search";
import { coerceSecretRef } from "openclaw/plugin-sdk/secret-input";
import { fetchWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { OLLAMA_CLOUD_BASE_URL, OLLAMA_DEFAULT_BASE_URL } from "./defaults.js";
import { readProviderBaseUrl } from "./provider-base-url.js";
import {
  buildOllamaBaseUrlSsrFPolicy,
  fetchOllamaModels,
  resolveOllamaApiBase,
} from "./provider-models.js";
import {
  OLLAMA_WEB_SEARCH_TOOL_DESCRIPTION,
  OLLAMA_WEB_SEARCH_TOOL_PARAMETERS,
} from "./web-search-contract.js";

const OLLAMA_HOSTED_WEB_SEARCH_PATH = "/api/web_search";
const OLLAMA_LOCAL_WEB_SEARCH_PROXY_PATH = "/api/experimental/web_search";
const DEFAULT_OLLAMA_WEB_SEARCH_COUNT = 5;
const DEFAULT_OLLAMA_WEB_SEARCH_TIMEOUT_SECONDS = 15;
const OLLAMA_WEB_SEARCH_SNIPPET_MAX_CHARS = 300;
const OLLAMA_CLOUD_WEB_SEARCH_AUTH_ERROR =
  "Hosted Ollama Web Search requires an API key. Set OLLAMA_API_KEY or configure models.providers.ollama.apiKey.";

type OllamaWebSearchResult = {
  title?: string;
  url?: string;
  content?: string;
};

type OllamaWebSearchResponse = {
  results?: OllamaWebSearchResult[];
};

type OllamaWebSearchAttempt = {
  baseUrl: string;
  path: string;
  apiKey?: string;
};

function isOllamaCloudBaseUrl(baseUrl: string): boolean {
  const parsed = URL.parse(baseUrl);
  return parsed?.protocol === "https:" && parsed.hostname === "ollama.com";
}

function normalizeOllamaWebSearchApiKey(value: unknown): string | undefined {
  const apiKey = normalizeOptionalSecretInput(value);
  return apiKey && !isNonSecretApiKeyMarker(apiKey) ? apiKey : undefined;
}

function resolveEnvOllamaWebSearchApiKey(): string | undefined {
  return normalizeOllamaWebSearchApiKey(resolveEnvApiKey("ollama")?.apiKey);
}

function createOllamaWebSearchCredentialError(ref: { source: string; id: string }): Error {
  return new Error(
    ref.source === "env"
      ? `models.providers.ollama.apiKey env SecretRef ${ref.id} is not available for Ollama web search.`
      : "models.providers.ollama.apiKey SecretRef cannot be resolved by Ollama web search. Use an env SecretRef for this path.",
  );
}

// Delegate configured-key resolution (literal value or env-backed SecretRef) to the shared
// web-search resolver, then apply Ollama's marker filter so persisted non-secret placeholders
// (e.g. the OAuth/signin marker) fall through to the ambient OLLAMA_API_KEY instead of being sent.
function resolveConfiguredOllamaWebSearchApiKey(config?: OpenClawConfig): string | undefined {
  const credentialValue = config?.models?.providers?.ollama?.apiKey;
  const credentialRef = coerceSecretRef(credentialValue);
  const resolvedValue = normalizeOllamaWebSearchApiKey(
    resolveWebSearchProviderCredential({
      credentialValue,
      path: "models.providers.ollama.apiKey",
      envVars: [],
    }),
  );
  // An explicit ref selects one credential. Do not reinterpret an unavailable ref as no config,
  // which would permit an unrelated ambient key and potentially route the query to Ollama Cloud.
  if (credentialRef && !resolvedValue) {
    throw createOllamaWebSearchCredentialError(credentialRef);
  }
  return resolvedValue;
}

function resolveOllamaWebSearchBaseUrl(config?: OpenClawConfig): string {
  const pluginBaseUrl = normalizeOptionalString(
    resolveProviderWebSearchPluginConfig(config, "ollama")?.baseUrl,
  );
  if (pluginBaseUrl) {
    return resolveOllamaApiBase(pluginBaseUrl);
  }
  const configuredBaseUrl = readProviderBaseUrl(config?.models?.providers?.ollama);
  if (configuredBaseUrl) {
    return resolveOllamaApiBase(configuredBaseUrl);
  }
  return OLLAMA_DEFAULT_BASE_URL;
}

function normalizeOllamaWebSearchResult(
  result: OllamaWebSearchResult,
): { title: string; url: string; content: string } | null {
  const url = normalizeOptionalString(result.url) ?? "";
  if (!url) {
    return null;
  }
  return {
    title: normalizeOptionalString(result.title) ?? "",
    url,
    content: normalizeOptionalString(result.content) ?? "",
  };
}

async function warnOllamaWebSearchPrereqs(params: {
  config: OpenClawConfig;
  prompter: {
    note: (message: string, title?: string) => Promise<void>;
  };
}): Promise<OpenClawConfig> {
  const baseUrl = resolveOllamaWebSearchBaseUrl(params.config);
  if (isOllamaCloudBaseUrl(baseUrl)) {
    if (
      !resolveConfiguredOllamaWebSearchApiKey(params.config) &&
      !resolveEnvOllamaWebSearchApiKey()
    ) {
      await params.prompter.note(OLLAMA_CLOUD_WEB_SEARCH_AUTH_ERROR, "Ollama Web Search");
    }
    return params.config;
  }

  const { reachable } = await fetchOllamaModels(baseUrl);
  if (!reachable) {
    await params.prompter.note(
      `Ollama Web Search requires Ollama to be running.\nExpected host: ${baseUrl}\nStart Ollama before using this provider.`,
      "Ollama Web Search",
    );
    return params.config;
  }

  const { checkOllamaCloudAuth, OLLAMA_CLOUD_AUTH_UNAVAILABLE } =
    await import("./setup.runtime.js");
  const auth = await checkOllamaCloudAuth(baseUrl);
  if (auth.status === "unavailable") {
    await params.prompter.note(OLLAMA_CLOUD_AUTH_UNAVAILABLE, "Ollama Web Search");
  } else if (auth.status === "signed-out") {
    await params.prompter.note(
      `Ollama Web Search requires \`ollama signin\`.\n${auth.signinUrl ?? "Run `ollama signin`."}`,
      "Ollama Web Search",
    );
  }

  return params.config;
}

export function createOllamaWebSearchProvider(): Pick<
  WebSearchProviderPlugin,
  "runSetup" | "createTool"
> {
  return {
    runSetup: warnOllamaWebSearchPrereqs,
    createTool: (ctx) => ({
      description: OLLAMA_WEB_SEARCH_TOOL_DESCRIPTION,
      parameters: OLLAMA_WEB_SEARCH_TOOL_PARAMETERS,
      execute: async (args, context) => {
        context?.signal?.throwIfAborted();
        const config = ctx.config;
        // SAFETY: tools.web.search is config-schema-validated upstream of this cast.
        const searchConfig = ctx.searchConfig as SearchConfigRecord | undefined;
        const query = readStringParam(args, "query", { required: true });
        const requestedCount = readPositiveIntegerParam(args, "count", {
          max: 10,
          message: "count must be an integer from 1 to 10.",
        });
        const signal = context?.signal;
        const baseUrl = resolveOllamaWebSearchBaseUrl(config);
        const configuredApiKey = resolveConfiguredOllamaWebSearchApiKey(config);
        // Resolve the ambient cloud key independently of the configured selected-host key so a mixed
        // setup still reaches the Ollama Cloud fallback with OLLAMA_API_KEY after the selected-host
        // attempts fail. Gating this on configuredApiKey would drop that final authenticated attempt.
        const envApiKey = resolveEnvOllamaWebSearchApiKey();
        const count = resolveSearchCount(
          requestedCount ?? searchConfig?.maxResults,
          DEFAULT_OLLAMA_WEB_SEARCH_COUNT,
        );
        const timeoutMs =
          resolveTimeoutSeconds(
            searchConfig?.timeoutSeconds,
            DEFAULT_OLLAMA_WEB_SEARCH_TIMEOUT_SECONDS,
          ) * 1_000;
        const startedAt = Date.now();
        const body = JSON.stringify({ query, max_results: count });
        const hosted = isOllamaCloudBaseUrl(baseUrl);
        const attempts: OllamaWebSearchAttempt[] = hosted
          ? [
              {
                baseUrl,
                path: OLLAMA_HOSTED_WEB_SEARCH_PATH,
                apiKey: configuredApiKey ?? envApiKey,
              },
            ]
          : [
              { baseUrl, path: OLLAMA_LOCAL_WEB_SEARCH_PROXY_PATH, apiKey: configuredApiKey },
              { baseUrl, path: OLLAMA_HOSTED_WEB_SEARCH_PATH, apiKey: configuredApiKey },
            ];
        if (!hosted && envApiKey) {
          attempts.push({
            baseUrl: OLLAMA_CLOUD_BASE_URL,
            path: OLLAMA_HOSTED_WEB_SEARCH_PATH,
            apiKey: envApiKey,
          });
        }

        let payload: OllamaWebSearchResponse | undefined;
        let lastError: Error | undefined;
        for (const attempt of attempts) {
          signal?.throwIfAborted();
          const headers: Record<string, string> = { "Content-Type": "application/json" };
          if (attempt.apiKey) {
            headers.Authorization = `Bearer ${attempt.apiKey}`;
          }
          const { response, release } = await fetchWithSsrFGuard({
            url: `${attempt.baseUrl}${attempt.path}`,
            init: {
              method: "POST",
              headers,
              body,
            },
            // Guard-owned timeoutMs also bounds DNS/proxy preflight; init.signal does not.
            timeoutMs,
            ...(signal ? { signal } : {}),
            policy: buildOllamaBaseUrlSsrFPolicy(attempt.baseUrl),
            auditContext: "ollama-web-search.search",
          });

          try {
            if (response.status === 401) {
              throw new ProviderHttpError(
                isOllamaCloudBaseUrl(attempt.baseUrl)
                  ? OLLAMA_CLOUD_WEB_SEARCH_AUTH_ERROR
                  : "Ollama web search authentication failed. Run `ollama signin`.",
                { status: response.status },
              );
            }
            if (response.status === 403) {
              throw new ProviderHttpError(
                "Ollama web search is unavailable. Check that cloud-backed web search is enabled on the Ollama host.",
                { status: response.status },
              );
            }
            if (!response.ok) {
              const detail = await readResponseText(response, { maxBytes: 64_000 });
              const detailText = redactProviderResponseErrorText(detail.text, headers, {
                sourceTruncated: detail.truncated,
              });
              const message = `Ollama web search failed (${response.status}): ${detailText}`.trim();
              const error = new ProviderHttpError(message, { status: response.status });
              if (response.status === 404) {
                lastError = error;
                continue;
              }
              throw error;
            }
            payload = await readProviderJsonResponse<OllamaWebSearchResponse>(
              response,
              "Ollama web search",
            );
            signal?.throwIfAborted();
            break;
          } finally {
            // The 401/403 branches throw before the stream is touched, leaving release
            // to force-close the active dispatcher. Start cancellation first; awaiting
            // it can deadlock when capture tees the stream.
            if (!response.bodyUsed) {
              void response.body?.cancel().catch(() => undefined);
            }
            await release();
          }
        }

        if (!payload) {
          throw lastError ?? new Error("Ollama web search failed");
        }

        const results = Array.isArray(payload.results)
          ? payload.results
              .map(normalizeOllamaWebSearchResult)
              .filter((result): result is NonNullable<typeof result> => result !== null)
              .slice(0, count)
          : [];

        return {
          query,
          provider: "ollama",
          count: results.length,
          tookMs: Date.now() - startedAt,
          externalContent: externalContentStamp("ollama"),
          results: results.map((result) => {
            const snippet = truncateText(result.content, OLLAMA_WEB_SEARCH_SNIPPET_MAX_CHARS).text;
            return {
              title: result.title ? wrapWebContent(result.title, "web_search") : "",
              url: result.url,
              snippet: snippet ? wrapWebContent(snippet, "web_search") : "",
              siteName: resolveSiteName(result.url) || undefined,
            };
          }),
        };
      },
    }),
  };
}
